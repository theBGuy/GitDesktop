import { QueryClient } from "@tanstack/react-query";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { unmockedCommands } from "./setup";

const ID = "C:/repo/.git";
const WT_A = "C:/repo";
const WT_B = "C:/repo-wt";
const SEEDED = { body: "Seeded note", savedAt: "2026-01-01T00:00:00Z" };
const FRESH = { body: "New note", savedAt: "2026-01-02T00:00:00Z" };

type Disk = Record<string, Record<string, typeof SEEDED>>;

const h = vi.hoisted(() => {
  const state = {
    disk: {} as Record<string, unknown>,
    memory: {} as Record<string, unknown>,
    reloadFails: 0,
    nextReloadError: null as string | null,
  };
  const store = {
    get: vi.fn(async (key: string) => state.memory[key]),
    reload: vi.fn(async () => {
      const tolerated = state.nextReloadError;
      if (tolerated !== null) {
        state.nextReloadError = null;
        throw new Error(tolerated);
      }
      if (state.reloadFails > 0) {
        state.reloadFails--;
        throw new Error("sharing violation");
      }
      state.memory = structuredClone(state.disk);
    }),
    clear: vi.fn(async () => {
      state.memory = {};
    }),
  };
  return { state, store, invoke: vi.fn() };
});

vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: () => async () => h.store,
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: (cmd: string, args: unknown) => h.invoke(cmd, args),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async () => ID,
  peekRepoIdentity: () => ID,
}));

const flush = () => new Promise((r) => setTimeout(r, 0));

/** Every store delete waits for `land(i, disk)`, which writes the disk the
 *  Rust writer leaves and answers the i-th delete. */
function holdDeletes() {
  const held: Array<() => void> = [];
  h.invoke.mockImplementation(
    (cmd: string) =>
      new Promise<void>((resolve, reject) => {
        if (cmd !== "review_notes_delete_branch")
          reject(new Error(`unexpected ${cmd}`));
        else held.push(resolve);
      }),
  );
  return {
    count: () => held.length,
    land: async (i: number, disk: Disk) => {
      h.state.disk = disk;
      held[i]();
      await flush();
    },
  };
}

/** A store module with an empty queue and a fresh memory mark. */
async function freshStore(disk: Disk) {
  vi.resetModules();
  h.state.disk = structuredClone(disk);
  h.state.memory = structuredClone(disk);
  h.state.reloadFails = 0;
  h.state.nextReloadError = null;
  return import("@/lib/review-notes/store");
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("review-notes store: reads run behind queued writes", () => {
  // Control: read outside `serialize`; first failure A1.
  it("answers after a delete queued from another checkout of the repo", async () => {
    const { deleteReviewNote, getReviewNote } = await freshStore({
      [ID]: { feat: SEEDED },
    });
    const deletes = holdDeletes();
    const deleted = deleteReviewNote(WT_A, "feat");
    const read = getReviewNote(WT_B, "feat");
    await flush();
    await deletes.land(0, {});
    await deleted;
    // A1
    expect(await read).toBeNull();
  });

  // Control: read outside `serialize`; first failure A1.
  it("leaves the store unread while a delete queued before it is pending", async () => {
    const { deleteReviewNote, getReviewNote } = await freshStore({
      [ID]: { feat: SEEDED },
    });
    const deletes = holdDeletes();
    const deleted = deleteReviewNote(WT_A, "feat");
    const read = getReviewNote(WT_B, "feat");
    await flush();
    expect(deletes.count()).toBe(1);
    // A1
    expect(h.store.get).not.toHaveBeenCalled();
    await deletes.land(0, { [ID]: { feat: FRESH } });
    await deleted;
    expect(await read).toEqual(FRESH);
    expect(h.store.get).toHaveBeenCalledTimes(1);
  });

  // Control: read outside `serialize`; first failure A1.
  it("answers after both of two back-to-back consumes around it", async () => {
    const { getReviewNote } = await freshStore({ [ID]: { feat: SEEDED } });
    const { consumeReviewNote } = await import("@/lib/review-notes/queries");
    const client = new QueryClient();
    const deletes = holdDeletes();
    consumeReviewNote(client, WT_A, "feat");
    const read = getReviewNote(WT_A, "feat");
    consumeReviewNote(client, WT_A, "feat");
    await flush();
    // A deposit lands between the two deletes.
    await deletes.land(0, { [ID]: { feat: FRESH } });
    await flush();
    // A1
    expect(h.store.get).not.toHaveBeenCalled();
    expect(deletes.count()).toBe(2);
    await deletes.land(1, {});
    expect(await read).toBeNull();
    expect(h.store.get).toHaveBeenCalledTimes(1);
  });
});

describe("review-notes store: a failed refresh after a write", () => {
  /** A delete whose write lands and whose refresh after it fails. */
  async function deleteWithFailedRefresh() {
    const store = await freshStore({ [ID]: { feat: SEEDED } });
    h.invoke.mockImplementation(async () => {
      h.state.disk = {};
      h.state.reloadFails = 1;
    });
    await store.deleteReviewNote(WT_A, "feat");
    expect(h.store.reload).toHaveBeenCalledTimes(2);
    return store;
  }

  // Control: never set the stale mark; first failure A1.
  it("reloads before the next read, and rejects that read when the reload fails", async () => {
    const { getReviewNote } = await deleteWithFailedRefresh();
    h.state.reloadFails = 1;
    // A1
    await expect(getReviewNote(WT_A, "feat")).rejects.toThrow(
      "sharing violation",
    );
    expect(h.store.get).not.toHaveBeenCalled();
    expect(await getReviewNote(WT_A, "feat")).toBeNull();
    expect(h.store.reload).toHaveBeenCalledTimes(4);
    // A successful reload cleared the mark.
    expect(await getReviewNote(WT_A, "feat")).toBeNull();
    expect(h.store.reload).toHaveBeenCalledTimes(4);
  });

  it("lets the reconcile reload clear the mark", async () => {
    const { getReviewNote, reloadReviewNotes } =
      await deleteWithFailedRefresh();
    await reloadReviewNotes();
    expect(h.store.reload).toHaveBeenCalledTimes(3);
    expect(await getReviewNote(WT_A, "feat")).toBeNull();
    expect(h.store.reload).toHaveBeenCalledTimes(3);
  });
});

describe("review-notes store: a tolerated empty file", () => {
  const TOLERATED = [
    ["missing", "No such file or directory (os error 2)"],
    [
      "zero-byte",
      "Failed to deserialize store. EOF while parsing a value at line 1 column 0",
    ],
  ] as const;

  // Control: keep memory on a tolerated reload while stale; first failure A1.
  it.each(TOLERATED)(
    "drops a stale copy when the reload finds a %s file",
    async (_kind, message) => {
      const store = await freshStore({ [ID]: { feat: SEEDED } });
      h.invoke.mockImplementation(async () => {
        h.state.disk = {};
        h.state.reloadFails = 1;
      });
      await store.deleteReviewNote(WT_A, "feat");
      expect(h.state.memory).toEqual({ [ID]: { feat: SEEDED } });
      h.state.nextReloadError = message;
      // A1
      expect(await store.getReviewNote(WT_A, "feat")).toBeNull();
      expect(h.store.clear).toHaveBeenCalledTimes(1);
    },
  );

  it.each(TOLERATED)(
    "keeps memory when a %s file is tolerated with nothing stale",
    async (_kind, message) => {
      const store = await freshStore({ [ID]: { feat: SEEDED } });
      h.state.nextReloadError = message;
      await store.reloadReviewNotes();
      expect(await store.getReviewNote(WT_A, "feat")).toEqual(SEEDED);
      expect(h.store.clear).not.toHaveBeenCalled();
    },
  );
});
