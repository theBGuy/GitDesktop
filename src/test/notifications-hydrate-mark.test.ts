// A clicked OS notification can start the app, so its row may be marked read before the
// inbox has been read from disk. The store reads it on import, so each case imports afresh.
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  read: null as (() => Promise<unknown>) | null,
  written: [] as { id: string; read: boolean }[][],
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: (file: string) => async () => ({
    get: async () =>
      file === "notifications.json" ? await h.read?.() : undefined,
    set: async (_key: string, items: { id: string; read: boolean }[]) => {
      if (file === "notifications.json") h.written.push(items);
    },
  }),
}));

const stored = (id: string) => ({
  id,
  kind: "ci-run",
  tone: "info",
  title: id,
  ts: 1,
  read: false,
  repoPath: "C:/repos/beta",
  repoName: "beta",
});
const flush = () =>
  act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  });

/** The store freshly imported, its first read of the disk still waiting. */
async function start() {
  let resolve!: (rows: unknown) => void;
  let reject!: (error: Error) => void;
  h.read = () =>
    new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
  vi.resetModules();
  const store = await import("@/lib/stores/notifications");
  const { result } = renderHook(() => store.useNotifications());
  await flush();
  return {
    store,
    load: (rows: unknown) => resolve(rows),
    fail: () => reject(new Error("unreadable")),
    marks: () => result.current.map((n) => [n.id, n.read]),
  };
}
const lastWritten = () => h.written.at(-1)?.map((n) => [n.id, n.read]);

beforeEach(() => {
  h.written.length = 0;
});

describe("a read mark made before the inbox is read from disk", () => {
  it("holds for the loaded row, on screen and on disk", async () => {
    const inbox = await start();
    inbox.store.markNotificationRead("a");
    expect(inbox.marks()).toEqual([]);
    inbox.load([stored("a"), stored("b")]);
    await flush();
    const marks = [
      ["a", true],
      ["b", false],
    ];
    expect(inbox.marks()).toEqual(marks);
    expect(lastWritten()).toEqual(marks);
  });

  it("changes nothing for an id that is nowhere", async () => {
    const inbox = await start();
    inbox.store.markNotificationRead("gone");
    inbox.load([stored("a")]);
    await flush();
    expect(inbox.marks()).toEqual([["a", false]]);
    // The load's own write alone.
    expect(h.written).toHaveLength(1);
    expect(lastWritten()).toEqual([["a", false]]);
  });

  it("raises nothing when the read fails; no later read has to know the mark", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const error = vi.spyOn(console, "error");
    try {
      const inbox = await start();
      inbox.store.markNotificationRead("a");
      inbox.fail();
      await flush();
      expect(inbox.marks()).toEqual([]);
      expect(h.written).toEqual([]);
      expect(unhandled).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      error.mockRestore();
    }
  });
});
