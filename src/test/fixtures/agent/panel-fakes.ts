// What the side panel's tests answer for the app around it. Imports nothing of the app, so
// a test file's own `vi.mock` factories can load it.
import { useSyncExternalStore } from "react";
import { vi } from "vitest";

/** A value a test sets, read by a mocked hook. */
function setting<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next: T) => {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The measured width of every pane that measures itself. */
export const paneWidth = setting<number | null>(470);
export const containerWidthMock = {
  useContainerWidth: () => [
    () => undefined,
    useSyncExternalStore(paneWidth.subscribe, paneWidth.get),
  ],
};

/** The git reads, each a mock a test answers. */
export const git = {
  gitRangeFiles: vi.fn(),
  gitRangeFileDiff: vi.fn(),
  gitStatus: vi.fn(),
  gitObjectsPresent: vi.fn(),
  pathIsDir: vi.fn(),
  gitFileBase64: vi.fn(),
};

/** What the panel handed the two range reads, last call last. */
export const reads = {
  files: [] as { from: string | null; to: string | null; opts: ReadOpts }[],
  diff: [] as { path: string; opts: ReadOpts }[],
};
interface ReadOpts {
  enabled: boolean;
  poll: number | false;
}

export const opened = {
  openWithDefault: vi.fn(async () => undefined),
  openWithProgram: vi.fn(async () => undefined),
};
