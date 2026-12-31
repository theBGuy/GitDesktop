import type { FitAddon } from "@xterm/addon-fit";
import type { ITerminalOptions, Terminal as XTerm } from "@xterm/xterm";
import { toast } from "sonner";
import { folderKey } from "@/lib/git/worktree-default-path";
import {
  hasChordModifier,
  isImeKeydown,
  isWindows,
} from "@/lib/hotkeys/binding";
import {
  type PtyEvent,
  type PtyOpts,
  ptyClose,
  ptyOpen,
  ptyResize,
  ptyWrite,
} from "@/lib/pty";
import { errorMessage, invoke } from "@/lib/tauri/invoke";

/**
 * The terminal session registry: each process, its output channel, its xterm
 * instance and its buffer live here, outside React, for as long as the session
 * is remembered. A view only attaches and detaches; processes open and close
 * only through the explicit calls below, so no mount or unmount can start or
 * kill one. Promises returned here never reject.
 */

/** What a session runs, minus the grid size (the registry supplies it). */
export type TerminalStartOpts = Omit<PtyOpts, "cols" | "rows">;

/** How a stop ended: `ok` once the backend's teardown finished in time (its
 *  close resolved) or the session's open was never sent; otherwise the close's
 *  rejection, a missed deadline included, which every caller joined to that
 *  close receives. A resolved close is the only witness that the process is
 *  gone: the exit event can land before a teardown that then fails, or after an
 *  `ok`, so neither "exited" nor "still running" is read as a result. */
export type StopResult = { ok: true } | { ok: false; error: unknown };

const STOPPED: StopResult = { ok: true };

type Grid = { cols: number; rows: number };

/** What a view shows for its session: the terminal, or the display-load
 *  failure with its Retry ("retrying" while that Retry's load runs). */
export type TerminalDisplay = "ok" | "failed" | "retrying";

/** Output kept while xterm isn't loaded, oldest dropped first: 1 MiB is far
 *  more than xterm's default 1000-line scrollback would show of it. It counts
 *  `chunk.length` (bytes for output, UTF-16 units for status lines), and a cut
 *  can split an escape or UTF-8 sequence, garbling the first kept line. */
export const QUEUED_OUTPUT_CAP = 1024 * 1024;

// xterm's JS loads on demand, so importers of this module (the boot-path task
// store) keep it out of the startup bundle; its stylesheet stays with the view
// (Terminal.tsx), the one place an element reaches the screen.
type XtermModules = { Terminal: typeof XTerm; FitAddon: typeof FitAddon };

interface Attach {
  host: HTMLElement;
  ro: ResizeObserver | null;
  live: boolean;
}

interface Session {
  id: string;
  opts: TerminalStartOpts;
  onExit?: (code: number | null) => void;
  /** The grid sent in the open; the xterm instance starts at it too. */
  grid: Grid;
  /** Display state: "exited" can sit over a live process whose teardown
   *  failed after its reader ended, so no close is gated on it. */
  status: "running" | "exited";
  disposing: boolean;
  /** Set once `ptyOpen` is sent; a session never sent has nothing to close. */
  sent: boolean;
  /** Settles (never rejects) once `ptyOpen` has settled, or once the open
   *  gate decided it is never sent. */
  opened: Promise<void>;
  /** The one close, whatever the status: in flight, or resolved (kept, so
   *  later closes issue nothing). A rejected close is cleared so the next one
   *  sends `ptyClose` again. */
  close: Promise<StopResult> | null;
  /** Set once a close resolved: the process is gone, its exit line or not. */
  closed: boolean;
  /** Resolves once a dispose's close settled and the id is forgotten. */
  disposed: Promise<void> | null;
  term: XTerm | null;
  fit: FitAddon | null;
  /** Output and status lines that arrived before xterm loaded, in order,
   *  newest kept up to `QUEUED_OUTPUT_CAP`. */
  queued: (Uint8Array | string)[];
  /** The summed length of `queued`. */
  queuedSize: number;
  /** Whether xterm's chunk failed to load for this session and nothing has
   *  loaded it since; "retrying" while a Retry's load runs. */
  display: TerminalDisplay;
  /** The latest attach not yet detached; a chunk load places only this one. */
  attach: Attach | null;
  /** One-shot focus request, consumed by the next placement in a host. */
  focusArmed: boolean;
}

const sessions = new Map<string, Session>();

const DEFAULT_GRID: Grid = { cols: 80, rows: 24 };
/** The last grid a view measured, per kind: a new session starts at it. */
const lastGrid: Partial<Record<PtyOpts["kind"], Grid>> = {};

const TERMINAL_OPTIONS: ITerminalOptions = {
  fontFamily:
    'ui-monospace, "Cascadia Code", "JetBrains Mono", Menlo, Consolas, monospace',
  fontSize: 12,
  cursorBlink: true,
  // A terminal stays dark regardless of app theme (conventional + readable).
  theme: {
    background: "#0b0b0c",
    foreground: "#e4e4e7",
    cursor: "#a1a1aa",
    selectionBackground: "#3f3f46",
  },
};

let xtermLoad: Promise<XtermModules> | null = null;

/** Memoized only on success: a failed chunk load is retried by the next start,
 *  attach or Retry. */
function loadXterm(): Promise<XtermModules> {
  if (!xtermLoad) {
    const load = Promise.all([
      import("@xterm/xterm"),
      import("@xterm/addon-fit"),
    ]).then(([xterm, fit]) => ({
      Terminal: xterm.Terminal,
      FitAddon: fit.FitAddon,
    }));
    xtermLoad = load;
    load.catch(() => {
      if (xtermLoad === load) xtermLoad = null;
    });
  }
  return xtermLoad;
}

/** Decode a base64 PTY chunk to bytes for `term.write` (xterm reassembles any
 *  partial UTF-8 across chunks itself). */
function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function write(s: Session, chunk: Uint8Array | string): void {
  if (s.term) {
    s.term.write(chunk);
    return;
  }
  s.queued.push(chunk);
  s.queuedSize += chunk.length;
  while (s.queuedSize > QUEUED_OUTPUT_CAP) {
    const head = s.queued[0];
    const over = s.queuedSize - QUEUED_OUTPUT_CAP;
    if (head.length <= over) {
      s.queued.shift();
      s.queuedSize -= head.length;
    } else {
      s.queued[0] = head.slice(over);
      s.queuedSize -= over;
    }
  }
}

const displayListeners = new Set<() => void>();

function notifyDisplay(): void {
  for (const listener of displayListeners) listener();
}

function setDisplay(s: Session, display: TerminalDisplay): void {
  if (s.display === display) return;
  s.display = display;
  notifyDisplay();
}

/** Marks the session exited once: its status line, then `onExit`. */
function finish(s: Session, line: string, code: number | null): void {
  if (s.disposing || s.status === "exited") return;
  s.status = "exited";
  notifyDisplay();
  write(s, line);
  s.onExit?.(code);
}

function onEvent(s: Session, e: PtyEvent): void {
  if (s.disposing) return;
  if (e.type === "output") {
    write(s, decodeBase64(e.data));
  } else {
    finish(s, exitLine(e.code), e.code);
  }
}

/** The backend's close of every PTY it holds; this module is its one caller. */
const closeAllPtys = () => invoke<void>("pty_close_all");

let leftoversClosed = false;
let leftoversClose: Promise<StopResult> | null = null;

/** Closes every PTY the backend still holds, latched only on success: a
 *  reloaded page can neither show nor stop the processes an earlier page
 *  started (their output channels went with it). Callers during an attempt
 *  join it; a failed attempt logs, is cleared, and the next caller retries.
 *  No open of this page is sent before a success, so a retry can only reach
 *  leftovers. Never rejects. */
export function closeLeftoverTerminals(): Promise<StopResult> {
  if (leftoversClosed) return Promise.resolve(STOPPED);
  if (leftoversClose) return leftoversClose;
  const attempt: Promise<StopResult> = closeAllPtys().then(
    () => {
      leftoversClosed = true;
      return STOPPED;
    },
    (error: unknown) => {
      if (leftoversClose === attempt) leftoversClose = null;
      console.warn(
        `Couldn't close terminals left from before the app reloaded: ${errorMessage(error)}`,
      );
      return { ok: false, error };
    },
  );
  leftoversClose = attempt;
  return attempt;
}

/** Set while an update install holds new opens; see `holdTerminalOpens`. */
let openHold: Promise<void> | null = null;
/** Opens sent to the backend and not settled yet. */
const opensInFlight = new Set<Promise<void>>();

/** Resolves once nothing holds a new open back (with the page-load close's
 *  failure when its one attempt for this caller failed), or null when nothing
 *  does. */
function openGate(): Promise<StopResult> | null {
  if (!leftoversClosed)
    return closeLeftoverTerminals().then((r) =>
      r.ok ? (openGate() ?? STOPPED) : r,
    );
  return openHold ? openHold.then(() => openGate() ?? STOPPED) : null;
}

/** The registry's only call path to the backend's open: waits on the gate,
 *  and a session stopped or disposed while it waited, or whose page-load close
 *  failed, never opens. */
function openProcess(s: Session): void {
  const gate = openGate();
  s.opened = gate
    ? gate.then((r) => {
        if (s.close || s.disposing) finish(s, exitLine(null), null);
        else if (!r.ok) finish(s, startBlockedLine(r.error), null);
        else return sendOpen(s);
      })
    : sendOpen(s);
}

function exitLine(code: number | null): string {
  const shown = code != null ? ` (code ${code})` : "";
  return `\r\n\x1b[2m[process exited${shown}]\x1b[0m\r\n`;
}

function startBlockedLine(error: unknown): string {
  return `\r\n\x1b[31mCouldn't start: terminals from before the app reloaded are still running and didn't stop. Start again to retry, or quit the app to stop them. ${errorMessage(error)}\x1b[0m\r\n`;
}

function sendOpen(s: Session): Promise<void> {
  s.sent = true;
  const opened = ptyOpen(s.id, { ...s.opts, ...s.grid }, (e) =>
    onEvent(s, e),
  ).then(
    () => {
      // `pty_resize` ignores an id it doesn't know yet, so a view that
      // measured before the open settled is caught up here.
      const term = s.term;
      if (s.disposing || s.status !== "running" || !term) return;
      if (term.cols !== s.grid.cols || term.rows !== s.grid.rows) {
        ptyResize(s.id, term.cols, term.rows).catch(() => undefined);
      }
    },
    (err) => {
      // `invoke` rejects with a plain AppError object, which stringifies to
      // "[object Object]"; a spawn failure is a terminal exit too.
      finish(s, `\r\n\x1b[31m${errorMessage(err)}\x1b[0m\r\n`, null);
    },
  );
  opensInFlight.add(opened);
  void opened.then(() => opensInFlight.delete(opened));
  return opened;
}

/** Holds back every open not sent yet and resolves, once the opens already
 *  sent have settled, with the release that lets the held ones go. An update
 *  install takes it before closing every PTY, so no open lands after the close;
 *  one install runs at a time, so holds never nest. */
export async function holdTerminalOpens(): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  openHold = held;
  await Promise.all(opensInFlight);
  return () => {
    if (openHold === held) openHold = null;
    release();
  };
}

/** Closes every PTY the backend holds, independent of the page-load latch (an
 *  update install's close before it exits). `wasRunning` is read before the
 *  close: whether a session whose open was sent still read running. Never
 *  rejects. */
export async function closeAllTerminals(): Promise<
  { ok: true; wasRunning: boolean } | { ok: false; error: unknown }
> {
  const wasRunning = [...sessions.values()].some(
    (s) => s.sent && s.status === "running",
  );
  try {
    await closeAllPtys();
  } catch (error) {
    return { ok: false, error };
  }
  return { ok: true, wasRunning };
}

function loadTerminal(s: Session): void {
  loadXterm().then(
    (x) => materialize(s, x),
    () => {
      if (s.term || s.disposing) return;
      // The failure first showing retires a focus request armed before it (a
      // launch's): a later load lands after the user may have moved on. One
      // armed while it shows (a Retry's handoff, a pane gesture) is kept.
      if (s.display === "ok") s.focusArmed = false;
      setDisplay(s, "failed");
    },
  );
}

function materialize(s: Session, x: XtermModules): void {
  if (s.term || s.disposing) return;
  const term = new x.Terminal({ ...TERMINAL_OPTIONS, ...s.grid });
  const fit = new x.FitAddon();
  term.loadAddon(fit);
  term.onData((d) => {
    if (s.status === "running" && !s.disposing) {
      ptyWrite(s.id, d).catch(() => undefined);
    }
  });
  s.term = term;
  s.fit = fit;
  for (const chunk of s.queued) term.write(chunk);
  s.queued = [];
  s.queuedSize = 0;
  if (s.attach) place(s, s.attach);
  setDisplay(s, "ok");
}

/** Fits the terminal to `host` when the host has a size; reports whether it
 *  did. A zero-size host (a hidden tab) has no grid to fit. */
function fitTo(s: Session, host: HTMLElement): boolean {
  const term = s.term;
  if (s.disposing || !term || !s.fit) return false;
  if (host.clientWidth === 0 || host.clientHeight === 0) return false;
  s.fit.fit();
  lastGrid[s.opts.kind] = { cols: term.cols, rows: term.rows };
  if (s.status === "running") {
    ptyResize(s.id, term.cols, term.rows).catch(() => undefined);
  }
  return true;
}

/** Opens xterm in `host`, and marks F1 to F12 as taken when xterm lets one through:
 *  after AltGr pressed alone, or an accent key still waiting for its letter, it drops
 *  the next key, neither sending nor preventing it, and an app shortcut would run on a
 *  key meant for the program. Shift+F10, which none runs on from here, keeps its menu. */
function openIn(host: HTMLElement, term: XTerm): void {
  term.open(host);
  term.element?.addEventListener("keydown", (e) => {
    if (isImeKeydown(e) || hasChordModifier(e)) return;
    if (/^F(?:[1-9]|1[0-2])$/.test(e.key) && !(e.shiftKey && e.key === "F10"))
      e.preventDefault();
  });
}

/** Puts the session's one element into the attach's host. FitAddon sizes to
 *  the element's parent, so the host holds it directly; xterm's `open` runs
 *  once per instance (a second call never re-parents). */
function place(s: Session, a: Attach): void {
  const term = s.term;
  if (!term) return;
  const el = term.element;
  if (!el) openIn(a.host, term);
  else if (el.parentElement !== a.host) a.host.appendChild(el);
  a.ro = new ResizeObserver(() => {
    if (term.element?.parentElement === a.host) fitTo(s, a.host);
  });
  a.ro.observe(a.host);
  // xterm pauses rendering while its element is off screen; repaint what
  // arrived meanwhile without waiting on its visibility callback.
  if (fitTo(s, a.host)) term.refresh(0, term.rows - 1);
  if (s.focusArmed) {
    s.focusArmed = false;
    term.focus();
  }
}

/** Starts the process for `id` and keeps it, its channel and its output outside React.
 *  Idempotent: an id that was ever started is never started again while the registry
 *  remembers it (returns false, does nothing). A `cwd` under a folder a release holds
 *  is refused the same way, remembering nothing (callers toast via `refuseHeldStart`).
 *  `onExit` fires at most once, never after a dispose began (null = killed, failed to
 *  spawn, stopped before its open went, or blocked by a failed page-load close). */
export function startTerminalSession(
  id: string,
  opts: TerminalStartOpts,
  onExit?: (code: number | null) => void,
): boolean {
  if (sessions.has(id) || folderHeld(opts.cwd)) return false;
  const s: Session = {
    id,
    opts,
    onExit,
    grid: { ...(lastGrid[opts.kind] ?? DEFAULT_GRID) },
    status: "running",
    disposing: false,
    sent: false,
    opened: Promise.resolve(),
    close: null,
    closed: false,
    disposed: null,
    term: null,
    fit: null,
    queued: [],
    queuedSize: 0,
    display: "ok",
    attach: null,
    focusArmed: false,
  };
  sessions.set(id, s);
  openProcess(s);
  loadTerminal(s);
  return true;
}

/** Shows session `id` in `host` and returns its detach. Never opens or closes a
 *  process. Unknown id → returns a no-op detach. A detach whose host no longer holds the
 *  terminal is a no-op (StrictMode setup→cleanup→setup and Activity hide/show orders). */
export function attachTerminalSession(
  id: string,
  host: HTMLElement,
): () => void {
  const s = sessions.get(id);
  if (!s || s.disposing) return () => undefined;
  const a: Attach = { host, ro: null, live: true };
  s.attach = a;
  if (s.term) place(s, a);
  else loadTerminal(s);
  return () => {
    if (!a.live) return;
    a.live = false;
    a.ro?.disconnect();
    if (s.attach === a) s.attach = null;
    const el = s.term?.element;
    if (el && el.parentElement === host) host.removeChild(el);
  };
}

/** Issues the session's one close after its open settled, or joins the close
 *  already issued, whatever the session's status: only a session whose open
 *  was never sent resolves without `ptyClose`. */
function closeOnce(s: Session): Promise<StopResult> {
  if (s.close) return s.close;
  const close: Promise<StopResult> = s.opened
    .then(() => (s.sent ? ptyClose(s.id) : undefined))
    .then(
      () => {
        if (s.disposing) forget(s);
        else if (!s.closed) {
          s.closed = true;
          notifyDisplay();
        }
        return STOPPED;
      },
      (error: unknown) => {
        if (s.close === close) s.close = null;
        return { ok: false, error };
      },
    );
  s.close = close;
  return close;
}

/** Kills the process and resolves once the backend has torn it down (`ptyClose`);
 *  the output stays for a later attach. An exited session is closed too (its exit
 *  can precede a failed teardown); a resolved close is kept, so later stops issue
 *  nothing. A stop or dispose arriving while a close is in flight joins it: one
 *  `ptyClose` per close. */
export function stopTerminalSession(id: string): Promise<StopResult> {
  const s = sessions.get(id);
  return s ? closeOnce(s) : Promise.resolve(STOPPED);
}

function forget(s: Session): void {
  if (sessions.get(s.id) === s) sessions.delete(s.id);
}

/** Disposes the terminal at once (no attach, output or exit lands after), closes
 *  the process whatever its status (`closeOnce`), and forgets `id` once that close
 *  succeeds. A failed close keeps the id remembered with its process and no
 *  view, so a later stop, dispose or folder release retries the close and
 *  forgets it then. */
export function disposeTerminalSession(id: string): Promise<void> {
  const s = sessions.get(id);
  if (!s) return Promise.resolve();
  if (s.disposed) return s.disposed;
  s.disposing = true;
  s.focusArmed = false;
  s.queued = [];
  s.queuedSize = 0;
  setDisplay(s, "ok");
  if (s.attach) {
    s.attach.ro?.disconnect();
    s.attach = null;
  }
  if (s.term) {
    s.term.element?.remove();
    s.term.dispose();
    s.term = null;
    s.fit = null;
  }
  const disposed: Promise<void> = closeOnce(s).then((result) => {
    if (result.ok) forget(s);
    else if (s.disposed === disposed) s.disposed = null;
  });
  s.disposed = disposed;
  return disposed;
}

/** Ids of every remembered session whose cwd is `folder` or inside it. */
export function terminalSessionsUnder(folder: string): string[] {
  return [...sessions.values()]
    .filter((s) => isPathUnderFolder(s.opts.cwd, folder))
    .map((s) => s.id);
}

/** Folders a removal or move is releasing, each held once per release. */
const heldFolders: string[] = [];

/** Holds starts under `folder` until the returned release runs (idempotent). */
export function holdFolderStarts(folder: string): () => void {
  heldFolders.push(folder);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    heldFolders.splice(heldFolders.indexOf(folder), 1);
  };
}

/** Whether a release holds starts in `cwd`: a process started there could hold
 *  the folder or run on through its removal. */
function folderHeld(cwd: string): boolean {
  return heldFolders.some((folder) => isPathUnderFolder(cwd, folder));
}

/** Refuses, with a toast naming `label` (quoted already, or a phrase such as
 *  "the terminal") after `verb`, a start in `cwd` while a release covers it;
 *  the registry's own start refuses the same cwd silently. */
export function refuseHeldStart(
  cwd: string,
  label: string,
  verb = "run",
): boolean {
  if (!folderHeld(cwd)) return false;
  toast.error(
    `Can't ${verb} ${label} while its folder is being removed or moved.`,
  );
  return true;
}

/** Disposes every session whose cwd is `folder` or inside it (`isPathUnderFolder`), picked
 *  when called; resolves once every close settled, a failed one leaving its id remembered
 *  (`disposeTerminalSession`). No app route calls it: tests tear their sessions down with it. */
export function disposeTerminalSessionsUnder(folder: string): Promise<void> {
  const ids = [...sessions.values()]
    .filter((s) => isPathUnderFolder(s.opts.cwd, folder))
    .map((s) => s.id);
  return Promise.all(ids.map(disposeTerminalSession)).then(() => undefined);
}

/** Focuses session `id`'s terminal now if it is attached, otherwise at its NEXT attach
 *  (one-shot). Attach itself never focuses. */
export function requestTerminalFocus(id: string): void {
  const s = sessions.get(id);
  if (!s || s.disposing) return;
  if (s.term?.element?.parentElement) s.term.focus();
  else s.focusArmed = true;
}

/** Drops session `id`'s armed focus request: a view hidden before its next
 *  placement (a closed pane) doesn't take focus from it (a request armed
 *  later still can), and a request that predates a display failure
 *  (LazyTerminal's chunk load) never lands after it. */
export function cancelTerminalFocus(id: string): void {
  const s = sessions.get(id);
  if (s) s.focusArmed = false;
}

/** Calls `listener` whenever any session's `terminalDisplay` or
 *  `terminalProcessLive` answer changes. */
export function subscribeTerminalDisplay(listener: () => void): () => void {
  displayListeners.add(listener);
  return () => {
    displayListeners.delete(listener);
  };
}

/** What a view of session `id` shows; "ok" for an unknown or disposing id. */
export function terminalDisplay(id: string): TerminalDisplay {
  const s = sessions.get(id);
  return s && !s.disposing ? s.display : "ok";
}

/** Whether session `id`'s process may still be running: neither exited nor
 *  closed (a resolved close). False for an unknown or disposing id. */
export function terminalProcessLive(id: string): boolean {
  const s = sessions.get(id);
  return !!s && !s.disposing && s.status === "running" && !s.closed;
}

/** Loads xterm again for a session whose load failed. The process is left
 *  alone: only its display reloads, showing the kept output once it loads. */
export function retryTerminalDisplay(id: string): void {
  const s = sessions.get(id);
  if (!s || s.disposing || s.term || s.display !== "failed") return;
  setDisplay(s, "retrying");
  loadTerminal(s);
}

/** Comparison key for a checkout folder: `normPath` with trailing separators dropped,
 *  the worktree dialogs' one folder key. Never shown, stored or handed to git. */
export { folderKey };

/** A containment key: `\` separates only on Windows (elsewhere it is part of a name),
 *  and case folds on every platform, so two folders differing only in case share a
 *  slot on a case-sensitive filesystem (an accepted edge). */
function containmentKey(p: string): string {
  return (isWindows ? p.replace(/\\/g, "/") : p)
    .toLowerCase()
    .replace(/\/+$/, "");
}

/** The one containment predicate for task-run and terminal folder checks: true when
 *  `path` is `folder` or inside it, by `containmentKey`. */
export function isPathUnderFolder(path: string, folder: string): boolean {
  const p = containmentKey(path);
  const f = containmentKey(folder);
  return p === f || p.startsWith(`${f}/`);
}
