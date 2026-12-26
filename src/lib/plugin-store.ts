import { load, type Store } from "@tauri-apps/plugin-store";
import { type AppError, invoke } from "@/lib/tauri/invoke";
import { storeName } from "@/lib/test-mode";

// The two mechanics every `@tauri-apps/plugin-store`-backed app-data store shares:
// opening its file once per session, and re-reading it before a read-modify-write.
// Nothing here writes a store: what replaces a damaged file is written by the Rust step
// that moves it aside.

/** Stores whose writes `set` without a `save()` by design, persisted by the
 *  plugin's ~100 ms autosave debounce. Every other store's writes force-save
 *  (inside the cross-process lock where they take it) with autosave off, since a
 *  debounce armed by a failed write would fire later, outside that lock. */
const AUTOSAVE_STORES: ReadonlySet<string> = new Set([
  "analytics.json",
  "notifications.json",
]);

/** Stores whose file says so when its values were lost, by their bare names: defaults are
 *  a danger there, so an empty file counts as a loss like a damaged one. */
const MARKS_LOSS: ReadonlySet<string> = new Set(["settings.json"]);

/**
 * The load options for one store file, keyed on its BARE name (before `storeName`
 * wraps it). The plugin keeps one instance per file and a later `load` returns it
 * ignoring its options, so every opener of a file passes these. Autosave must be an
 * explicit `false`: an omitted or `true` value keeps the plugin's debounce.
 */
export function storeLoadOptions(file: string): {
  autoSave: boolean;
  defaults: Record<string, never>;
} {
  return { autoSave: AUTOSAVE_STORES.has(file), defaults: {} };
}

/**
 * A memoized opener for one app-data store file, routed through `storeName` so a
 * cold-start/test instance never reads or writes real data.
 *
 * A REJECTED load is deliberately NOT memoized. One unreadable file would otherwise
 * pin the failure for the rest of the session and leave that store dead until the
 * app restarts — the notification emit gate, for one, reads its store on every
 * notification, so a pinned failure would silently ignore every preference. Clearing
 * the memo is safe against its own assignment because rejection handlers run in a
 * later microtask: `??=` has already stored the promise by the time `.catch` runs,
 * so the reset can never erase a NEWER memo, and the next call retries the load.
 *
 * The plugin drops the error of its own first load, so a store that opens with nothing in
 * memory is read once more here. One with values isn't: they prove that the file was read,
 * and a re-read could drop what the relocate migration has staged in the same instance.
 *
 * `onOpen` hears how the file was, before anybody gets the store. When it rejects, or when
 * the file still can't be read, so does the open, and the store is closed, so the next call
 * reads the file again. An empty store in its place would pass for an answer: readers keep
 * it, and a form saves its whole record over the real one.
 */
export function memoizedStoreLoader(
  file: string,
  onOpen?: (store: Store, read: StoreOpenRead) => void | Promise<void>,
): () => Promise<Store> {
  let opened: Promise<Store> | null = null;
  const open = async () => {
    const store = await load(storeName(file), storeLoadOptions(file));
    openedAs.set(store, { file, name: storeName(file) });
    try {
      const read = await readAtOpen(store);
      await onOpen?.(store, read);
      if ("cause" in read) throw read.cause;
    } catch (e) {
      await store.close().catch(() => undefined);
      throw e;
    }
    return store;
  };
  return () => {
    opened ??= open().catch((e: unknown) => {
      opened = null;
      throw e;
    });
    return opened;
  };
}

/** How the open found the file: an answer, or why it still couldn't be read. */
export type StoreOpenRead = { found: StoreFile } | { cause: unknown };

/** Another instance's save empties the file before it fills it, and a scanner or a backup
 *  can hold it for a moment. */
const SAVE_PAUSE_MS = 150;

async function readAtOpen(store: Store): Promise<StoreOpenRead> {
  if ((await store.length().catch(() => 0)) > 0)
    return { found: withOwedLoss(store, "read") };
  const first = await reloadToleratingEmptyStore(store).catch(() => null);
  if (first !== null && first !== "empty") return { found: first };
  await new Promise((resolve) => setTimeout(resolve, SAVE_PAUSE_MS));
  try {
    return { found: await reloadToleratingEmptyStore(store) };
  } catch (cause) {
    return { cause };
  }
}

interface OpenedStore {
  /** Its bare name. */
  file: string;
  /** The name the plugin opened it with. */
  name: string;
}

/** The plugin's store object doesn't know its own file. One that isn't in here was opened
 *  elsewhere, and its damaged file is left alone. */
const openedAs = new WeakMap<Store, OpenedStore>();

/** Where each store's damaged file was last kept in this run, by the opened name: a store
 *  that is closed and opened again is another object. */
const keptCopies = new Map<string, string>();

/** Stores whose values the step found lost while the re-read after it failed. The file reads
 *  as healthy from then on, so the next answer has to say it. */
const owedLosses = new Set<string>();

function withOwedLoss(store: Store, found: StoreFile): StoreFile {
  const name = openedAs.get(store)?.name;
  return name !== undefined && owedLosses.delete(name) ? "set-aside" : found;
}

/** Where this store's damaged file was last kept in this run, if it was. */
export function keptCopyOf(store: Store): string | null {
  return keptCopies.get(openedAs.get(store)?.name ?? "") ?? null;
}

/** Raises the notice for this store's kept file; nothing when none was kept. */
export function noticeKeptCopy(store: Store, saved: boolean): void {
  const name = openedAs.get(store)?.name;
  const keptAt = keptCopyOf(store);
  if (name === undefined || keptAt === null) return;
  // On demand: every store module's import graph would carry the toaster otherwise.
  void import("@/lib/store-set-aside-notice")
    .then(({ noticeStoreSetAside }) =>
      noticeStoreSetAside({ name, keptAt, saved }),
    )
    .catch((e: unknown) =>
      console.warn("[store] couldn't show where a damaged file was kept", e),
    );
}

/**
 * The `(os error N)` codes a MISSING store file surfaces as. The prose differs per
 * platform ("The system cannot find the file specified." on Windows, measured on the
 * first-ever Save 2026-07-10; "No such file or directory" elsewhere), so the numeric
 * code is the only stable part: 2 is ENOENT / ERROR_FILE_NOT_FOUND, and 3 is
 * Windows' ERROR_PATH_NOT_FOUND, which is what a not-yet-created app-data DIRECTORY
 * answers (unix errno 3 is ESRCH, which `fs::read` cannot produce).
 *
 * Matching on the message is what the plugin leaves us: its `reload` is `fs::read` +
 * deserialize, and `Error::Io` is `#[error(transparent)]`, so a raw `std::io::Error`
 * Display crosses the IPC boundary verbatim while a corrupt file arrives as
 * "Failed to deserialize store. …" (tauri-plugin-store 2.4.4, `src/store.rs`
 * `load_ignore_defaults` + `src/error.rs`). An existence probe would be cleaner, but
 * `@tauri-apps/plugin-fs` is not a dependency of this app.
 */
const MISSING_FILE_IO_CODES = ["(os error 2)", "(os error 3)"];

/**
 * The deserialize error a ZERO-BYTE store file produces — reachable because the
 * plugin's `save()` is `fs::write` (truncate in place, not an atomic rename), so a
 * crash mid-save can leave the file empty. An empty file has nothing left to
 * preserve, so tolerating it restores the self-heal the catch-everything used to
 * give: the mutation proceeds and the next `save()` rewrites the file. A TRUNCATED
 * but non-empty file counts as damaged instead, and is kept aside, because its bytes may
 * still hold recoverable content — and it can't reach this string anyway: `default_serialize` is
 * `to_vec_pretty`, so any non-zero prefix opens with `{` and parses as "EOF while
 * parsing an OBJECT".
 *
 * Measured against the exact call the plugin makes —
 * `serde_json::from_slice::<HashMap<String, JsonValue>>` (tauri-plugin-store 2.4.4
 * `src/lib.rs` `default_deserialize`), serde_json 1.0.151, run in a scratch crate
 * 2026-09-13: `""` → this string; `"{"` → "EOF while parsing an object at line 1
 * column 1"; `"{\"a\": 1"` → "…an object at line 1 column 7"; `"not json"` →
 * "expected ident at line 1 column 2". Only the serde TAIL is matched, never the
 * plugin's "Failed to deserialize store. " prefix. A whitespace-only file misses by
 * position ("line 2 column 0" for a lone newline) and so counts as damaged — the safe
 * direction, and unreachable from a truncated write of `{`-leading JSON.
 */
const EMPTY_FILE_PARSE_ERROR = "EOF while parsing a value at line 1 column 0";

/** Whether a re-read failed on what the file holds, by the plugin's own words, and not on
 *  the way to it. */
export const isDamagedStore = (e: unknown): boolean =>
  (e instanceof Error ? e.message : String(e)).startsWith(
    "Failed to deserialize store.",
  );

/** What a re-read found. "rewritten": the file was damaged or empty, and holds the values in
 *  memory again. "set-aside": the file was damaged, or a store that marks a loss had an empty
 *  one or only a kept copy, and memory now holds what the file does. That can be nothing, a
 *  newer save of another instance, or this run's own values beside a kept file that may be newer.
 *  Whether anything was lost, only the mark in the file tells. */
export type StoreFile =
  "read" | "missing" | "empty" | "set-aside" | "rewritten";

/** The two signatures above are every reload failure with provably nothing on disk left
 *  to preserve. Anything unmatched is never tolerated: it is damage to set aside, or it
 *  rethrows.
 *
 *  The match modes differ on purpose. An io code sits MID-string by construction (the
 *  OS prose precedes it, and the plugin may frame it), so it can only be a substring
 *  test. The parse signature is the message's TAIL, so anchoring it at the end is what
 *  keeps an error that merely QUOTES the string — a wrapper appending context, a future
 *  plugin message naming the case — from being read as the case itself. */
export function nothingToPreserve(e: unknown): "missing" | "empty" | null {
  const text = e instanceof Error ? e.message : String(e);
  if (MISSING_FILE_IO_CODES.some((code) => text.includes(code)))
    return "missing";
  return text.endsWith(EMPTY_FILE_PARSE_ERROR) ? "empty" : null;
}

/**
 * Re-read a store's file into its in-memory cache, tolerating an EMPTY store — one
 * whose file is missing entirely, or is zero-byte from a crash mid-save — and
 * rethrowing on everything else. Its job is the reload that precedes a
 * read-modify-write, so the write is based on current disk state rather than this
 * process's launch-time snapshot; `ignoreDefaults: true` matches the cache to disk
 * exactly, so a key deleted out of process drops instead of lingering.
 *
 * Asymmetry this exists for: `load()` tolerates a missing file but `reload()` rejects
 * with a raw io error until the first `save()` creates it, so an unguarded reload
 * makes the first-ever mutation throw before reaching `save()` and the store can
 * never bootstrap (live-hit 2026-07-10); an external delete of the file breaks every
 * mutation until restart the same way. Either empty form therefore returns normally —
 * the in-memory state stands and the next `save()` writes the file (the zero-byte arm
 * is {@link EMPTY_FILE_PARSE_ERROR}).
 *
 * A DAMAGED file of a store {@link memoizedStoreLoader} opened is moved aside, and what
 * replaces it is written, by one Rust step ({@link setAside}), for readers and writers alike
 * and without a lock of its own here: the caller can hold the store's, which isn't
 * re-entrant. For a store that marks a loss, a zero-byte or missing file goes the same way: a
 * kept copy beside a missing one tells a loss from a first run.
 *
 * EVERY other failure rethrows unchanged, which aborts the caller's read-modify-write. That
 * is the point: after a transient io error we do not know what is on disk, and saving the
 * in-memory cache over it would destroy whatever we failed to read.
 */
export async function reloadToleratingEmptyStore(
  store: Store,
): Promise<StoreFile> {
  return withOwedLoss(store, await reread(store));
}

async function reread(store: Store): Promise<StoreFile> {
  try {
    await store.reload({ ignoreDefaults: true });
    return "read";
  } catch (e) {
    const nothing = nothingToPreserve(e);
    const opened = openedAs.get(store);
    const marksLoss = opened !== undefined && MARKS_LOSS.has(opened.file);
    if (nothing !== null && !marksLoss) return nothing;
    if (opened === undefined || (nothing === null && !isDamagedStore(e)))
      throw e;
    return setAside(store, opened.name, marksLoss, { nothing, error: e });
  }
}

/** What the Rust step answers; null when it had nothing to do. */
interface SetAside {
  keptAt: string | null;
  restored: boolean;
  /** Why the save failed and the damaged file couldn't go back either: it is only at `keptAt`
   *  now. Null otherwise. */
  failure: string | null;
}

/** The re-read before the step: what it found of a file without bytes, null for a damaged one. */
interface Seen {
  nothing: "missing" | "empty" | null;
  error: unknown;
}

/** What a caller hears of a step that failed: for a damaged file the re-read's own error, since
 *  the relocate migration goes by it. */
function stepFailed(cause: unknown, seen: Seen): unknown {
  if (seen.nothing !== null) return cause;
  console.warn("[store] couldn't set a damaged file aside", cause);
  return seen.error;
}

/** Hands a damaged, empty or missing file to the Rust step, then goes by what it answers. After
 *  an error the file isn't read again: another instance may be between its move and its save,
 *  and "missing" would read as a first run. */
async function setAside(
  store: Store,
  name: string,
  marksLoss: boolean,
  seen: Seen,
): Promise<StoreFile> {
  const step = await invoke<SetAside | null>("app_store_set_aside", {
    store: name,
    markUnchecked: marksLoss,
  }).catch((e: unknown) => {
    throw stepFailed(e, seen);
  });
  if (step === null) {
    // It is whole, or missing with no loss behind it. Read in either case, since another
    // instance can have finished it only after our read. Anything else now is a writer in
    // mid-save; where a loss is marked, so is a file that is gone only now.
    try {
      await store.reload({ ignoreDefaults: true });
      return "read";
    } catch (e) {
      const nothing = nothingToPreserve(e);
      const isFirstRun = nothing === "missing" && seen.nothing === "missing";
      if (nothing === null || (marksLoss && !isFirstRun)) throw e;
      return nothing;
    }
  }
  if (step.keptAt === null) keptCopies.delete(name);
  else {
    keptCopies.set(name, step.keptAt);
    // A lost file of a store that marks it is its owner's to tell. After a failure no answer
    // gets to that owner.
    if (step.restored || !marksLoss || step.failure !== null)
      noticeKeptCopy(store, step.restored);
  }
  if (step.failure !== null)
    throw stepFailed(
      { kind: "command", message: step.failure } satisfies AppError,
      seen,
    );
  // No re-read: memory and file are the same, and it could drop what a writer beside this
  // one has just staged.
  if (step.restored) return "rewritten";
  // Until an answer gets out: withOwedLoss clears it.
  if (marksLoss) owedLosses.add(name);
  try {
    await store.reload({ ignoreDefaults: true });
  } catch (e) {
    // The step marks no file that another instance wrote. With that one gone, memory can hold
    // defaults that nothing calls lost; the next read finds the kept copy and has them marked.
    if (marksLoss || nothingToPreserve(e) !== "missing") throw e;
  }
  return "set-aside";
}
