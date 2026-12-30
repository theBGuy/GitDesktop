// A local record that is back under its checkout's own path after this window has moved it to the
// repository's key: the page lists it from there, so every write must reach it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { putFile, resetDisk } from "./fixtures/settings-disk";

vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) => {
  const real = await original<typeof import("@/lib/tauri/invoke")>();
  return (await import("./fixtures/settings-disk")).withStoreStep({
    ...real,
    invoke: (async (command: string) => {
      if (command === "git_repo_identity") return ID;
      throw new Error(`unexpected ${command}`);
    }) as typeof real.invoke,
  });
});

const REPO = "C:/repos/shop";
const ID = `${REPO}/.git`;
const RECORDS = [
  { id: "a", labels: [], comments: [] },
  { id: "b", labels: [], comments: [] },
];
const COMMENT = { id: "note", body: "Looks good", createdAt: "x" };
const parsed = (text: string | null) => JSON.parse(text ?? "");

/** The page with the store open, whose records are all under the checkout's own path. */
async function opened(name: string) {
  const file = putFile(name, JSON.stringify({ [REPO]: RECORDS }));
  const prs = await import("@/lib/pulls/local");
  const issues = await import("@/lib/issues/local");
  const isPrs = name === "local-prs.json";
  const list = (): Promise<object[]> =>
    isPrs ? prs.listLocalPrs(REPO) : issues.listLocalIssues(REPO);
  await list();
  const comments = [COMMENT];
  return {
    file,
    list,
    comment: (id: string): Promise<unknown> =>
      isPrs
        ? prs.updateLocalPr(REPO, id, (pr) => ({ ...pr, comments }))
        : issues.updateLocalIssue(REPO, id, (one) => ({ ...one, comments })),
    remove: (id: string) =>
      isPrs ? prs.deleteLocalPr(REPO, id) : issues.deleteLocalIssue(REPO, id),
  };
}

beforeEach(() => {
  resetDisk();
  vi.resetModules();
});

describe.each(["local-prs.json", "local-issues.json"])("%s", (name) => {
  /** By a rollback, after a comment whose own save was refused behind the move's. */
  async function backByRollback() {
    const page = await opened(name);
    const { file } = page;
    const saves = () => file.writes.filter((write) => write === "save").length;
    file.nextSaves = ["works", "fails"];
    Object.defineProperty(file, "wait", {
      configurable: true,
      get: () => {
        if (saves() === 2) file.text = null;
        return null;
      },
    });
    await expect(page.comment("a")).rejects.toMatchObject({ kind: "command" });
    expect(file.text).toBeNull();
    expect(Object.keys(file.memory)).toEqual([REPO]);
    return page;
  }
  /** By another window, which writes the file as it had read it. */
  async function backByAnotherWindow() {
    const page = await opened(name);
    const before = page.file.text;
    await page.comment("a");
    expect(Object.keys(parsed(page.file.text))).toEqual([ID]);
    page.file.text = before;
    return page;
  }

  describe.each([
    ["a rollback", backByRollback],
    ["another window's write", backByAnotherWindow],
  ])("brought back by %s", (_by, back) => {
    it("is gone from the file and the list once it is deleted", async () => {
      const { file, list, remove } = await back();
      await remove("a");
      expect(parsed(file.text)).toEqual({
        [ID]: [expect.objectContaining({ id: "b" })],
      });
      expect(await list()).toEqual([expect.objectContaining({ id: "b" })]);
    });

    it("takes a comment", async () => {
      const { file, list, comment } = await back();
      await comment("b");
      const now = [
        expect.objectContaining({ id: "a", comments: [] }),
        expect.objectContaining({ id: "b", comments: [COMMENT] }),
      ];
      expect(parsed(file.text)).toEqual({ [ID]: now });
      expect(await list()).toEqual(now);
    });
  });
});
