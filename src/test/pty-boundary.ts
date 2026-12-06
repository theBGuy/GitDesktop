import { vi } from "vitest";

/** The backend's answer to a close that missed its deadline (pty.rs
 *  `CloseFailure::Deadline`). */
export const STOP_DEADLINE = {
  kind: "command",
  message: "The process didn't exit within 2 seconds.",
} as const;

/** The PTY seam under the REAL session registry, task store and agent-shell
 *  module, for the folder-release route tests: an open settles at once, and a
 *  close rejects while `closeFails` is set or its id is in `failingCloses`.
 *  Imports no app module, so the `vi.mock` factories can load it without
 *  reaching the module they replace. */
export const pty = {
  closeFails: false,
  failingCloses: new Set<string>(),
  ptyOpen: vi.fn(async (..._args: unknown[]): Promise<void> => undefined),
  ptyClose: vi.fn(async (id: string): Promise<void> => {
    if (pty.closeFails || pty.failingCloses.has(id)) throw STOP_DEADLINE;
  }),
  ptyWrite: vi.fn(async (..._args: unknown[]): Promise<void> => undefined),
  ptyResize: vi.fn(async (..._args: unknown[]): Promise<void> => undefined),
};

/** Stands in for xterm's chunk: no route test attaches a view. */
export class FakeTerminal {
  element: HTMLElement | undefined = undefined;
  cols: number;
  rows: number;
  constructor(options: { cols: number; rows: number }) {
    this.cols = options.cols;
    this.rows = options.rows;
  }
  open = vi.fn();
  write = vi.fn();
  onData = vi.fn(() => ({ dispose: () => undefined }));
  loadAddon = vi.fn();
  focus = vi.fn();
  refresh = vi.fn();
  resize = vi.fn();
  dispose = vi.fn();
}

export class FakeFit {
  activate = () => undefined;
  fit = vi.fn();
  dispose = () => undefined;
}
