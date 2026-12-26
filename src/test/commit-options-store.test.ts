import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadCommitOptions,
  normalizeCommitOptions,
  saveCommitOption,
} from "@/lib/commit-options/store";

// One in-memory map stands in for the store file AND its cache: a reload runs
// `onReload` once, which is how a test plays another window writing between this
// one's loads. Rollback restores the map as it was before the write.
const h = vi.hoisted(() => ({
  data: new Map<string, unknown>(),
  onReload: null as (() => void) | null,
  failSave: false,
  failReload: false,
  /** What a reload finds on disk. */
  file: "read" as "read" | "missing" | "empty",
  identity: vi.fn<(repo: string) => Promise<string>>(),
}));

vi.mock("@/lib/plugin-store", () => {
  const store = {
    get: async (key: string) => structuredClone(h.data.get(key)),
    set: async (key: string, value: unknown) => {
      h.data.set(key, structuredClone(value));
    },
    delete: async (key: string) => h.data.delete(key),
    clear: async () => h.data.clear(),
    save: async () => {
      if (h.failSave) throw new Error("disk full");
    },
  };
  return {
    memoizedStoreLoader: () => async () => store,
    reloadToleratingEmptyStore: async () => {
      if (h.failReload) throw new Error("unreadable");
      const external = h.onReload;
      h.onReload = null;
      external?.();
      return h.file;
    },
  };
});
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/plugin-store-rollback", () => ({
  writeWithRollback: async (_store: unknown, fn: () => Promise<unknown>) => {
    const before = new Map(h.data);
    try {
      return await fn();
    } catch (e) {
      h.data.clear();
      for (const [k, v] of before) h.data.set(k, v);
      throw e;
    }
  },
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: (repo: string) => h.identity(repo),
}));

const MAIN = "C:/repos/demo";
const LINKED = "C:/repos/demo-wt";
const OTHER = "C:/repos/other";
const ID = `${MAIN}/.git`;

beforeEach(() => {
  h.data.clear();
  h.onReload = null;
  h.failSave = false;
  h.failReload = false;
  h.file = "read";
  h.identity.mockReset();
  h.identity.mockImplementation(async (repo) =>
    repo === OTHER ? `${OTHER}/.git` : ID,
  );
});

describe("the remembered commit options", () => {
  it("reads both off for a repository with no record", async () => {
    await expect(loadCommitOptions(MAIN)).resolves.toEqual({
      signoff: false,
      pushAfterCommit: false,
    });
  });

  it("shares one record between a main checkout and its linked worktree, and none with another repository", async () => {
    await saveCommitOption(LINKED, "signoff", true);
    expect([...h.data.keys()]).toEqual([ID]);
    await expect(loadCommitOptions(MAIN)).resolves.toEqual({
      signoff: true,
      pushAfterCommit: false,
    });
    await expect(loadCommitOptions(OTHER)).resolves.toEqual({
      signoff: false,
      pushAfterCommit: false,
    });
  });

  it("keeps both of two overlapping writes", async () => {
    await Promise.all([
      saveCommitOption(MAIN, "signoff", true),
      saveCommitOption(LINKED, "pushAfterCommit", true),
    ]);
    expect(h.data.get(ID)).toEqual({ signoff: true, pushAfterCommit: true });
  });

  it("keeps the option another window saved since this one's last read", async () => {
    await loadCommitOptions(MAIN);
    h.onReload = () => h.data.set(ID, { signoff: true });
    await saveCommitOption(MAIN, "pushAfterCommit", true);
    expect(h.data.get(ID)).toEqual({ signoff: true, pushAfterCommit: true });
  });

  it("reads another window's write from disk", async () => {
    await loadCommitOptions(MAIN);
    h.onReload = () => h.data.set(ID, { signoff: true });
    await expect(loadCommitOptions(MAIN)).resolves.toMatchObject({
      signoff: true,
    });
  });

  it("rejects a failed save, leaves the record alone and saves again after it", async () => {
    await saveCommitOption(MAIN, "signoff", true);
    h.failSave = true;
    await expect(
      saveCommitOption(MAIN, "pushAfterCommit", true),
    ).rejects.toThrow("disk full");
    expect(h.data.get(ID)).toEqual({ signoff: true, pushAfterCommit: false });
    h.failSave = false;
    await saveCommitOption(MAIN, "pushAfterCommit", true);
    expect(h.data.get(ID)).toEqual({ signoff: true, pushAfterCommit: true });
  });

  it.each([
    [
      "the store can't be read",
      () => {
        h.failReload = true;
      },
    ],
    [
      "the identity can't be resolved",
      () => {
        h.identity.mockRejectedValue(new Error("ipc down"));
      },
    ],
    [
      "the resolver answers the path itself",
      () => {
        h.identity.mockImplementation(async (repo) => repo);
      },
    ],
  ])("rejects the read and the write when %s", async (_label, fail) => {
    fail();
    await expect(loadCommitOptions(MAIN)).rejects.toThrow();
    await expect(saveCommitOption(MAIN, "signoff", true)).rejects.toThrow();
    expect(h.data.size).toBe(0);
  });

  it("reads both off once the settings file was deleted, and saves over that alone", async () => {
    const theirs = { signoff: true, pushAfterCommit: false };
    h.data.set(ID, { signoff: true, pushAfterCommit: true });
    h.data.set(`${OTHER}/.git`, theirs);
    h.file = "missing";
    await expect(loadCommitOptions(MAIN)).resolves.toEqual({
      signoff: false,
      pushAfterCommit: false,
    });
    expect(h.data.size).toBe(2);
    await saveCommitOption(MAIN, "signoff", true);
    expect([...h.data]).toEqual([
      [ID, { signoff: true, pushAfterCommit: false }],
    ]);
  });

  it("puts memory back when the save after a deleted file fails", async () => {
    const before: [string, unknown][] = [
      [ID, { signoff: true, pushAfterCommit: true }],
      [`${OTHER}/.git`, { signoff: true, pushAfterCommit: false }],
    ];
    for (const [key, value] of before) h.data.set(key, value);
    h.file = "missing";
    h.failSave = true;
    await expect(saveCommitOption(MAIN, "signoff", false)).rejects.toThrow(
      "disk full",
    );
    expect([...h.data]).toEqual(before);
  });

  it("keeps what memory holds over an emptied file", async () => {
    h.data.set(ID, { signoff: true, pushAfterCommit: true });
    h.file = "empty";
    await expect(loadCommitOptions(MAIN)).resolves.toEqual({
      signoff: true,
      pushAfterCommit: true,
    });
    await saveCommitOption(MAIN, "signoff", false);
    expect(h.data.get(ID)).toEqual({ signoff: false, pushAfterCommit: true });
  });

  describe("a record filed under the folder's path", () => {
    const both = { signoff: true, pushAfterCommit: true };

    it("is read, and stays there until a save moves it", async () => {
      h.data.set(MAIN, both);
      await expect(loadCommitOptions(MAIN)).resolves.toEqual(both);
      await expect(loadCommitOptions(MAIN)).resolves.toEqual(both);
      expect([...h.data]).toEqual([[MAIN, both]]);
      await saveCommitOption(MAIN, "signoff", false);
      expect([...h.data]).toEqual([
        [ID, { signoff: false, pushAfterCommit: true }],
      ]);
    });

    it("gives way to the identity's own", async () => {
      const own = { signoff: false, pushAfterCommit: true };
      h.data.set(MAIN, both);
      h.data.set(ID, own);
      await expect(loadCommitOptions(MAIN)).resolves.toEqual(own);
      await saveCommitOption(MAIN, "pushAfterCommit", false);
      expect([...h.data]).toEqual([
        [ID, { signoff: false, pushAfterCommit: false }],
      ]);
    });

    it("stays there when the save fails", async () => {
      h.data.set(MAIN, both);
      h.failSave = true;
      await expect(saveCommitOption(MAIN, "signoff", false)).rejects.toThrow(
        "disk full",
      );
      expect([...h.data]).toEqual([[MAIN, both]]);
      await expect(loadCommitOptions(MAIN)).resolves.toEqual(both);
    });

    it("is read each time a relocation files one", async () => {
      h.data.set(MAIN, both);
      await saveCommitOption(MAIN, "signoff", false);
      const again = { signoff: true, pushAfterCommit: false };
      h.data.clear();
      h.data.set(MAIN, again);
      await expect(loadCommitOptions(MAIN)).resolves.toEqual(again);
    });
  });

  it("reads each field by itself, on only for a stored true", () => {
    const off = { signoff: false, pushAfterCommit: false };
    expect(
      normalizeCommitOptions({ signoff: "yes", pushAfterCommit: true }),
    ).toEqual({ signoff: false, pushAfterCommit: true });
    for (const bad of [undefined, null, 7, "on", []])
      expect(normalizeCommitOptions(bad)).toEqual(off);
  });
});
