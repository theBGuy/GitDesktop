// The real local issue store over its file: which updates reach it, and how a save ends.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalIssue } from "@/lib/issues/local";
import {
  heldFromSaveToRollback,
  putFile,
  quit,
  resetDisk,
} from "./fixtures/settings-disk";

vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async () => ID,
}));

const REPO = "C:/repos/demo";
const ID = "C:/repos/demo/.git";
const ISSUE: LocalIssue = {
  id: "a",
  title: "Issue A",
  body: "",
  status: "open",
  labels: [],
  comments: [],
  createdAt: "2026-01-01T00:00:00Z",
};
const fileWith = (...issues: object[]) => JSON.stringify({ [ID]: issues });

async function opened(text: string) {
  vi.resetModules();
  const file = putFile("local-issues.json", text);
  const store = await import("@/lib/issues/local");
  await store.listLocalIssues(REPO);
  return { file, store };
}

beforeEach(resetDisk);
afterEach(() => vi.restoreAllMocks());

it.each(["update", "create", "delete"] as const)(
  "costs the whole file nothing when the save of its %s is refused while another program holds it",
  async (by) => {
    // Not as a save of ours would write it, so that one shows.
    const theirs = JSON.stringify({ [ID]: [ISSUE] }, null, 1);
    const { file, store } = await opened(theirs);
    heldFromSaveToRollback(file);
    const run = {
      update: () =>
        store.updateLocalIssue(REPO, "a", (cur) => ({ ...cur, title: "New" })),
      create: () => store.createLocalIssue(REPO, { title: "New", body: "" }),
      delete: () => store.deleteLocalIssue(REPO, "a"),
    }[by]();
    await expect(run).rejects.toEqual({
      kind: "command",
      message:
        "Couldn't save local-issues.json: Access is denied. (os error 5)",
    });
    expect(file.isLocked).toBe(false);
    expect(file.text).toBe(theirs);
    expect(file.writes.filter((write) => write === "save")).toHaveLength(1);
    // A list alone answers from memory.
    expect(await store.listLocalIssues(REPO)).toEqual([ISSUE]);
    await store.reloadLocalIssues();
    expect(await store.listLocalIssues(REPO)).toEqual([ISSUE]);
  },
);

describe("a rollback over an empty file", () => {
  const OTHERS = {
    "C:/repos/b/.git": [{ ...ISSUE, id: "b" }],
    "C:/repos/c/.git": [{ ...ISSUE, id: "c" }],
  };
  const OLD_KEY = REPO;
  const OLD = { [OLD_KEY]: [{ ...ISSUE, id: "old" }] };
  const HELD = {
    // This one adds the repository's key.
    create: OTHERS,
    delete: { [ID]: [ISSUE], ...OTHERS },
    // These two move the old key's issues under the repository's.
    "move, that key first": { [ID]: [ISSUE], ...OLD, ...OTHERS },
    "move, the old key first": { ...OLD, [ID]: [ISSUE], ...OTHERS },
  };

  /** A write whose save fails, with `beforeWrite` ahead of each command of its rollback that
   *  changes the memory. */
  async function failed(
    by: keyof typeof HELD,
    beforeWrite: (nth: number) => void,
  ) {
    const { file, store } = await opened(JSON.stringify(HELD[by]));
    file.text = "";
    file.nextSaves = ["fails"];
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (command: string, args?: object) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__;
    const real = internals.invoke;
    let nth = 0;
    vi.spyOn(internals, "invoke").mockImplementation((command, args) => {
      const isWrite = /[|](set|delete|clear)$/.test(command);
      if (isWrite && file.writes.includes("save")) beforeWrite(++nth);
      return real(command, args);
    });
    await expect(
      by === "delete"
        ? store.deleteLocalIssue(REPO, "a")
        : store.createLocalIssue(REPO, { title: "New", body: "" }),
    ).rejects.toEqual({
      kind: "command",
      message: expect.stringContaining("Couldn't save local-issues.json: "),
    });
    return { file, writes: nth };
  }

  it.each(["create", "delete"] as const)(
    "of a %s leaves the memory as it was, with no key that the write added",
    async (by) => {
      const { file, writes } = await failed(by, () => undefined);
      expect(file.memory).toEqual(HELD[by]);
      expect(file.text).toBe("");
      // Each of them is a row below.
      expect(writes).toBe(3);
    },
  );

  it.each([
    ["create", 1],
    ["create", 2],
    ["create", 3],
    ["delete", 1],
    ["delete", 2],
    ["delete", 3],
  ] as const)(
    "of a %s saves every other repository's issues when the app quits ahead of its write %i",
    async (by, at) => {
      const { file } = await failed(by, (nth) => {
        if (nth === at) quit();
      });
      expect(JSON.parse(file.text ?? "")).toMatchObject(OTHERS);
    },
  );

  it.each(
    (["move, that key first", "move, the old key first"] as const).flatMap(
      (by) => [1, 2, 3, 4].map((at) => [by, at] as const),
    ),
  )(
    "of a %s, saves every issue when the app quits ahead of its write %i",
    async (by, at) => {
      const { file, writes } = await failed(by, (nth) => {
        if (nth === at) quit();
      });
      expect(writes).toBe(at);
      const {
        [ID]: ours = [],
        [OLD_KEY]: old = [],
        ...rest
      } = JSON.parse(file.text ?? "") as Record<string, LocalIssue[]>;
      const ids = [...ours, ...old].map(({ id }) => id);
      expect(ids).toEqual(expect.arrayContaining(["a", "old"]));
      expect(rest).toEqual(OTHERS);
    },
  );
});

describe("updateLocalIssue", () => {
  it("saves nothing when the callback returns the issue it was given", async () => {
    // No labels: the issue handed over is one the store filled in.
    const { labels: _, ...old } = ISSUE;
    const { file, store } = await opened(fileWith(old, { ...ISSUE, id: "b" }));
    const before = file.text;
    let given: LocalIssue | undefined;
    const written = await store.updateLocalIssue(REPO, "a", (cur) => {
      given = cur;
      return cur;
    });
    expect(written).toBe(given);
    expect(written).toEqual(ISSUE);
    expect(file.writes).toEqual([]);
    expect(file.text).toBe(before);
  });

  it("saves a changed issue once, beside the others", async () => {
    const { file, store } = await opened(
      fileWith(ISSUE, { ...ISSUE, id: "b" }),
    );
    const written = await store.updateLocalIssue(REPO, "a", (cur) => ({
      ...cur,
      title: "Renamed",
    }));
    expect(written).toEqual({ ...ISSUE, title: "Renamed" });
    expect(file.writes).toEqual([`set ${ID}`, "save"]);
    expect(JSON.parse(file.text ?? "")).toEqual({
      [ID]: [written, { ...ISSUE, id: "b" }],
    });
  });

  it("still moves issues off the checkout's own path when the callback changes nothing", async () => {
    const old = "C:/repos/demo-wt";
    const { file, store } = await opened(JSON.stringify({ [old]: [ISSUE] }));
    expect(await store.updateLocalIssue(old, "a", (cur) => cur)).toEqual(ISSUE);
    expect(JSON.parse(file.text ?? "")).toEqual({ [ID]: [ISSUE] });
    expect(file.writes).toEqual([`set ${ID}`, `delete ${old}`, "save"]);
  });

  it("whose save fails leaves the file and the list as they were", async () => {
    const { file, store } = await opened(fileWith(ISSUE));
    file.isSaveFailing = true;
    await expect(
      store.updateLocalIssue(REPO, "a", (cur) => ({ ...cur, title: "New" })),
    ).rejects.toEqual({
      kind: "command",
      message: expect.stringMatching(/^Couldn't save local-issues\.json: /),
    });
    expect(file.text).toBe(fileWith(ISSUE));
    expect(await store.listLocalIssues(REPO)).toEqual([ISSUE]);
    await store.reloadLocalIssues();
    expect(await store.listLocalIssues(REPO)).toEqual([ISSUE]);
  });
});
