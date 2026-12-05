import type { FitAddon } from "@xterm/addon-fit";
import type { ITerminalOptions, Terminal as XTerm } from "@xterm/xterm";
import { folderKey } from "@/lib/git/worktree-default-path";
import {
  type PtyEvent,
  type PtyOpts,
  ptyClose,
  ptyOpen,
  ptyResize,
  ptyWrite,
} from "@/lib/pty";
import { errorMessage } from "@/lib/tauri/invoke";

/**
 * The terminal session registry: each process, its output channel, its xterm
 * instance and its buffer live here, outside React, for as long as the session
 * is remembered. A view only attaches and detaches; processes open and close
 * only through the explicit calls below, so no mount or unmount can start or
 * kill one. Promises returned here never reject.
 */

/** What a session runs, minus the grid size (the registry supplies it). */
export type TerminalStartOpts = Omit<PtyOpts, "cols" | "rows">;

/** How a stop ended: `ok` once the backend tore the process down or there was
 *  nothing to close; otherwise the close's rejection, which every caller joined
 *  to that close receives. The exit event can land after an `ok`, so "still
 *  running" is never read as a failure. */
export type StopResult = { ok: true } | { ok: false; error: unknown };

const STOPPED: StopResult = { ok: true };

type Grid = { cols: number; rows: number };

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
  status: "running" | "exited";
  disposing: boolean;
  /** Settles (never rejects) once `ptyOpen` has settled. */
  opened: Promise<void>;
  /** The one close: in flight, or resolved (kept, so later closes issue
   *  nothing). A rejected close is cleared so the next one may try again. */
  close: Promise<StopResult> | null;
  /** Resolves once a dispose's close settled and the id is forgotten. */
  disposed: Promise<void> | null;
  term: XTerm | null;
  fit: FitAddon | null;
  /** Output and status lines that arrived before xterm loaded, in order. */
  queued: (Uint8Array | string)[];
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

/** Memoized only on success: a failed chunk load is retried by the next start
 *  or attach. */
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
  if (s.term) s.term.write(chunk);
  else s.queued.push(chunk);
}

/** Marks the session exited once: its status line, then `onExit`. */
function finish(s: Session, line: string, code: number | null): void {
  if (s.disposing || s.status === "exited") return;
  s.status = "exited";
  write(s, line);
  s.onExit?.(code);
}

function onEvent(s: Session, e: PtyEvent): void {
  if (s.disposing) return;
  if (e.type === "output") {
    write(s, decodeBase64(e.data));
  } else {
    const code = e.code != null ? ` (code ${e.code})` : "";
    finish(s, `\r\n\x1b[2m[process exited${code}]\x1b[0m\r\n`, e.code);
  }
}

/** The registry's only call to the backend's open. */
function openProcess(s: Session): void {
  s.opened = ptyOpen(s.id, { ...s.opts, ...s.grid }, (e) => onEvent(s, e)).then(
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
}

function loadTerminal(s: Session): void {
  loadXterm().then(
    (x) => materialize(s, x),
    () => undefined,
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
  if (s.attach) place(s, s.attach);
}

/** Fits the terminal to `host` when the host has a size; reports whether it
 *  did. A zero-size host (a collapsed dock, a hidden tab) has no grid to fit. */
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

/** Puts the session's one element into the attach's host. FitAddon sizes to
 *  the element's parent, so the host holds it directly; xterm's `open` runs
 *  once per instance (a second call never re-parents). */
function place(s: Session, a: Attach): void {
  const term = s.term;
  if (!term) return;
  const el = term.element;
  if (!el) term.open(a.host);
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
 *  remembers it (returns false, does nothing). `onExit` fires once (null = killed or
 *  failed to spawn). */
export function startTerminalSession(
  id: string,
  opts: TerminalStartOpts,
  onExit?: (code: number | null) => void,
): boolean {
  if (sessions.has(id)) return false;
  const s: Session = {
    id,
    opts,
    onExit,
    grid: { ...(lastGrid[opts.kind] ?? DEFAULT_GRID) },
    status: "running",
    disposing: false,
    opened: Promise.resolve(),
    close: null,
    disposed: null,
    term: null,
    fit: null,
    queued: [],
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
 *  already issued; an exited session with none issued has nothing to close. */
function closeOnce(s: Session): Promise<StopResult> {
  if (s.close) return s.close;
  if (s.status !== "running") return Promise.resolve(STOPPED);
  const close: Promise<StopResult> = s.opened
    .then(() => ptyClose(s.id))
    .then(
      () => STOPPED,
      (error: unknown) => {
        if (s.close === close) s.close = null;
        return { ok: false, error };
      },
    );
  s.close = close;
  return close;
}

/** Kills the process and resolves once the backend has torn it down (`ptyClose`);
 *  the output stays for a later attach. No-op when not running. A stop or dispose
 *  arriving while a close is in flight joins it: one `ptyClose` per close. */
export function stopTerminalSession(id: string): Promise<StopResult> {
  const s = sessions.get(id);
  return s ? closeOnce(s) : Promise.resolve(STOPPED);
}

/** Stops it if running, disposes the terminal, and forgets `id`. */
export function disposeTerminalSession(id: string): Promise<void> {
  const s = sessions.get(id);
  if (!s) return Promise.resolve();
  if (s.disposed) return s.disposed;
  s.disposing = true;
  s.focusArmed = false;
  s.queued = [];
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
  const disposed = closeOnce(s).then(() => {
    if (sessions.get(id) === s) sessions.delete(id);
  });
  s.disposed = disposed;
  return disposed;
}

/** Disposes every session whose cwd is `folder` or inside it (`isPathUnderFolder`), resolving
 *  once every process is gone. */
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

/** Comparison key for a checkout folder: `normPath` with trailing separators dropped,
 *  the worktree dialogs' one folder key. Never shown, stored or handed to git.
 *  `isPathUnderFolder` compares two of these: equal, or the path's key starts with the
 *  folder's key plus "/". */
export { folderKey };

/** THE containment predicate (single definition; every "inside this folder" check imports
 *  it): true when `path` is `folder` or inside it, compared through the repo's `normPath`
 *  (which lower-cases on every platform: two folders differing only in case share a slot on
 *  a case-sensitive filesystem, an accepted edge). */
export function isPathUnderFolder(path: string, folder: string): boolean {
  const p = folderKey(path);
  const f = folderKey(folder);
  return p === f || p.startsWith(`${f}/`);
}
