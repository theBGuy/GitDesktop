// The real local pull request store over its file: what a check of a record waits for, and
// which updates reach the file.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setApproval } from "@/lib/pulls/approval";
import type { LocalPr } from "@/lib/pulls/local";
import {
  putFile,
  resetDisk,
  type SaveEnd,
  step,
} from "./fixtures/settings-disk";

const h = vi.hoisted(() => ({
  events: [] as string[],
  /** The lock is free once this settles. */
  held: Promise.resolve() as Promise<void>,
  identity: vi.fn<(repo: string) => Promise<string>>(),
}));

vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (file: string, fn: () => Promise<unknown>) => {
    h.events.push(`lock ${file}`);
    await h.held;
    try {
      return await fn();
    } finally {
      h.events.push("release");
    }
  },
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: (repo: string) => h.identity(repo),
}));

const REPO = "C:/repos/demo";
const ID = "C:/repos/demo/.git";
const TIP = "e".repeat(40);

const PR: LocalPr = {
  id: "a",
  title: "PR A",
  body: "",
  base: "main",
  head: "feat",
  status: "open",
  approved: true,
  approvedCommit: TIP,
  labels: [],
  comments: [],
  createdAt: "2026-01-01T00:00:00Z",
};
const fileWith = (...prs: object[]) => JSON.stringify({ [ID]: prs });

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const settle = () => new Promise((r) => setTimeout(r, 10));

/** The module over a store file it has already read once. */
async function opened(text: string) {
  vi.resetModules();
  const file = putFile("local-prs.json", text);
  const store = await import("@/lib/pulls/local");
  await store.listLocalPrs(REPO);
  h.events.length = 0;
  h.identity.mockClear();
  file.reads = 0;
  return { file, store };
}

beforeEach(() => {
  resetDisk();
  h.events.length = 0;
  h.held = Promise.resolve();
  h.identity.mockReset();
  h.identity.mockResolvedValue(ID);
});

const UNREADABLE =
  "This pull request's saved record couldn't be read, so nothing was merged, updated or published. Try again. If that doesn't help, press Approve, which saves the record again.";

describe("readLocalPrFromDisk", () => {
  it("waits for a save that has the file empty, and answers what that save wrote", async () => {
    const { file, store } = await opened(fileWith(PR));
    const saved = deferred<void>();
    h.held = saved.promise;
    file.text = "";
    const answer = store.readLocalPrFromDisk(REPO, "a");
    await settle();
    expect(h.events).toEqual(["lock local-prs.json"]);
    expect(file.reads).toBe(0);
    file.text = fileWith({ ...PR, approved: false, approvedCommit: undefined });
    saved.resolve();
    expect((await answer)?.approved).toBe(false);
    expect(h.events).toEqual(["lock local-prs.json", "release"]);
    expect(file.reads).toBe(1);
    expect(file.writes).toEqual([]);
  });

  it("looks the record up before it lets the lock go", async () => {
    const { file, store } = await opened(fileWith(PR));
    const lookup = deferred<void>();
    file.onGet = () => lookup.promise;
    const answer = store.readLocalPrFromDisk(REPO, "a");
    await settle();
    expect(file.reads).toBe(1);
    expect(h.events).toEqual(["lock local-prs.json"]);
    lookup.resolve();
    expect(await answer).toEqual(PR);
    expect(h.events).toEqual(["lock local-prs.json", "release"]);
  });

  it("asks which repository it is before it takes the lock, and not again under it", async () => {
    const { store } = await opened(fileWith(PR));
    const identity = deferred<string>();
    h.identity.mockReturnValue(identity.promise);
    const answer = store.readLocalPrFromDisk(REPO, "a");
    await settle();
    expect(h.identity).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual([]);
    identity.resolve(ID);
    expect(await answer).toEqual(PR);
    expect(h.identity).toHaveBeenCalledTimes(1);
  });

  // The step that looks after a missing file has it read once more each time.
  const WITHOUT_RECORDS: [string, string | null, number][] = [
    ["empty", "", 1],
    ["missing", null, 2],
  ];

  it.each(WITHOUT_RECORDS)(
    "rejects over a file that stays %s after three looks, and writes nothing",
    async (_name, text, readsPerLook) => {
      const { file, store } = await opened(fileWith(PR));
      file.text = text;
      await expect(store.readLocalPrFromDisk(REPO, "a")).rejects.toThrow(
        UNREADABLE,
      );
      expect(file.reads).toBe(3 * readsPerLook);
      expect(file.text).toBe(text);
      expect(file.writes).toEqual([]);
      expect(h.events).toEqual(["lock local-prs.json", "release"]);
    },
  );

  it.each([
    ["empty", 1, ""],
    ["empty", 2, ""],
    ["missing", 1, null],
    ["missing", 2, null],
  ] as const)(
    "answers the file once it is filled again: %s for %i looks",
    async (name, looks, text) => {
      const { file, store } = await opened(fileWith(PR));
      const saved = fileWith({
        ...PR,
        approved: false,
        approvedCommit: undefined,
      });
      file.text = text;
      const answer = store.readLocalPrFromDisk(REPO, "a");
      const reads = looks * (name === "empty" ? 1 : 2);
      await vi.waitFor(() => expect(file.reads).toBe(reads), { interval: 1 });
      file.text = saved;
      expect((await answer)?.approved).toBe(false);
      expect(file.reads).toBe(reads + 1);
      expect(file.text).toBe(saved);
    },
  );

  it.each(WITHOUT_RECORDS)(
    "answers again once an approval was saved over a file that is %s",
    async (_name, text) => {
      const { file, store } = await opened(fileWith(PR));
      file.text = text;
      await expect(store.readLocalPrFromDisk(REPO, "a")).rejects.toThrow(
        UNREADABLE,
      );
      await store.updateLocalPr(REPO, "a", (cur) => setApproval(cur, TIP));
      expect(JSON.parse(file.text ?? "")).toEqual({ [ID]: [PR] });
      expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(PR);
    },
  );

  it.each(WITHOUT_RECORDS)(
    "the list still answers over a file that is %s",
    async (_name, text) => {
      const { file, store } = await opened(fileWith(PR));
      file.text = text;
      await store.reloadLocalPrs();
      expect(await store.listLocalPrs(REPO)).toEqual([PR]);
    },
  );

  it("still finds a record kept under the checkout's own path", async () => {
    const { store } = await opened(JSON.stringify({ [REPO]: [PR] }));
    expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(PR);
    expect(await store.readLocalPrFromDisk(REPO, "b")).toBeUndefined();
  });
});

describe("an approval that only memory holds", () => {
  const OTHER = "C:/repos/other/.git";
  const B: LocalPr = { ...PR, id: "b", approvedCommit: "f".repeat(40) };
  const OPEN = { ...PR, approved: false, approvedCommit: undefined };
  /** Two repositories, an approved record in each, and one that was never approved. */
  const TWO = JSON.stringify({
    [ID]: [PR, { ...OPEN, id: "c" }],
    [OTHER]: [B],
  });
  /** The file as another window left it: it stopped as it withdrew the approval. */
  const DAMAGED = JSON.stringify({ [ID]: [OPEN] }).slice(0, -3);
  const UNPROVEN: [string, string | null][] = [
    ["empty", ""],
    ["missing", null],
    ["damaged", DAMAGED],
  ];
  const parsed = (text: string | null) =>
    JSON.parse(text ?? "") as Record<string, LocalPr[]>;
  /** The approved records by id, and every record that still names a commit. */
  const approvals = (text: string | null) =>
    Object.values(parsed(text))
      .flat()
      .filter((p) => p.approved || p.approvedCommit !== undefined)
      .map((p) => p.id);
  const ids = (text: string | null) =>
    Object.fromEntries(
      Object.entries(parsed(text)).map(([key, prs]) => [
        key,
        prs.map((p) => p.id),
      ]),
    );
  const saves = (file: { writes: string[] }) =>
    file.writes.filter((write) => write === "save").length;
  const comment = { id: "n", body: "note", createdAt: PR.createdAt };
  const addComment = (cur: LocalPr) => ({ ...cur, comments: [comment] });

  it.each(UNPROVEN)(
    "a comment over a file that is %s keeps every record and no approval",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      const written = await store.updateLocalPr(REPO, "a", addComment);
      expect(written.approved).toBe(false);
      // The withdrawal has a save of its own, ahead of the comment's.
      expect(saves(file)).toBe(2);
      expect(ids(file.text)).toEqual({ [ID]: ["a", "c"], [OTHER]: ["b"] });
      expect(parsed(file.text)[ID][0].comments).toEqual([comment]);
      expect(approvals(file.text)).toEqual([]);
      expect((await store.readLocalPrFromDisk(REPO, "a"))?.approved).toBe(
        false,
      );
    },
  );

  it.each(UNPROVEN)(
    "with no approval in memory, a comment over a file that is %s takes one save",
    async (_name, text) => {
      const { file, store } = await opened(fileWith(OPEN));
      file.text = text;
      await store.updateLocalPr(REPO, "a", addComment);
      expect(saves(file)).toBe(1);
    },
  );

  it.each(UNPROVEN)(
    "a withdrawal over a file that is %s, whose save fails but not its rollback's, is made by the next look",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      // The page's first save fails, not one that the step makes before it, and the re-read
      // of the rollback ends that.
      const save = deferred<void>();
      file.saveWait = save.promise;
      Object.defineProperty(file, "wait", {
        configurable: true,
        get: () => {
          if (saves(file) > 0) file.isSaveFailing = false;
          return null;
        },
      });
      const failed = expect(
        store.updateLocalPr(REPO, "a", addComment),
      ).rejects.toMatch("not enough space");
      await vi.waitFor(() => expect(saves(file)).toBe(1));
      file.isSaveFailing = true;
      save.resolve();
      await failed;
      expect(file.isSaveFailing).toBe(false);
      expect(saves(file)).toBe(2);
      expect((await store.readLocalPrFromDisk(REPO, "a"))?.approved).toBe(
        false,
      );
      expect(approvals(file.text)).toEqual([]);
    },
  );

  const EVERY_RECORD = { [ID]: ["a", "c"], [OTHER]: ["b"] };
  const OTHER_REPO = "C:/repos/other";
  /** Both approved records, as the next look answers them. */
  const looks = async (store: typeof import("@/lib/pulls/local")) => {
    h.identity.mockImplementation(async (repo) =>
      repo === OTHER_REPO ? OTHER : ID,
    );
    return [
      (await store.readLocalPrFromDisk(REPO, "a"))?.approved,
      (await store.readLocalPrFromDisk(OTHER_REPO, "b"))?.approved,
    ];
  };
  const UNPROVEN_BY_END = UNPROVEN.flatMap(([name, text]) =>
    (["empties", "cuts"] as const).map((end) => [name, end, text] as const),
  );

  it.each(UNPROVEN_BY_END)(
    "over a file that is %s, a comment whose save ends as '%s' leaves every record and no approval",
    async (_name, end, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      // The withdrawal's save, the comment's, the rollback's.
      file.nextSaves = ["works", end, "works"];
      await expect(store.updateLocalPr(REPO, "a", addComment)).rejects.toMatch(
        "not enough space",
      );
      expect(saves(file)).toBe(3);
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
      expect(await looks(store)).toEqual([false, false]);
    },
  );

  it.each([
    ...UNPROVEN_BY_END,
    // Over a damaged file the step has saved memory by then, and this save leaves that.
    ["empty", "fails", ""] as const,
    ["missing", "fails", null] as const,
  ])(
    "over a file that is %s, a withdrawal whose own save ends as '%s' leaves no approval behind its rollback",
    async (_name, end, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      file.nextSaves = [end, "works"];
      await expect(store.updateLocalPr(REPO, "a", addComment)).rejects.toMatch(
        "not enough space",
      );
      expect(saves(file)).toBe(2);
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it.each(UNPROVEN)(
    "over a file that is %s, memory holds no approval after two saves that empty the file",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      file.nextSaves = ["empties", "empties"];
      await expect(store.updateLocalPr(REPO, "a", addComment)).rejects.toMatch(
        "not enough space",
      );
      expect(file.text).toBe("");
      expect(approvals(JSON.stringify(file.memory))).toEqual([]);
      await store.updateLocalPr(REPO, "c", addComment);
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it.each([
    ["a new pull request", "create"],
    ["a delete", "delete"],
  ] as const)(
    "%s over an empty file, whose save empties it again and fails, leaves no approval",
    async (_name, by) => {
      const { file, store } = await opened(TWO);
      file.text = "";
      file.nextSaves = ["works", "empties", "works"];
      const input = { title: "New", body: "", base: "main", head: "new" };
      const run = {
        create: () => store.createLocalPr(REPO, input),
        delete: () => store.deleteLocalPr(REPO, "c"),
      }[by]();
      await expect(run).rejects.toMatch("not enough space");
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it.each([
    ["look", "empties"],
    ["look", "cuts"],
    ["reload", "empties"],
    ["reload", "cuts"],
  ] as const)(
    "a %s over a damaged file, whose save ends as '%s', leaves no approval behind its rollback",
    async (by, end) => {
      const { file, store } = await opened(TWO);
      file.text = DAMAGED;
      file.nextSaves = [end, "works"];
      const run = {
        reload: () => store.reloadLocalPrs(),
        look: () => store.readLocalPrFromDisk(REPO, "a"),
      }[by]();
      await expect(run).rejects.toMatch("not enough space");
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it.each(["reload", "look"] as const)(
    "the values the step saved over another window's whole save hold none after a %s",
    async (by) => {
      const { file, store } = await opened(TWO);
      file.text = DAMAGED;
      step.movedText = fileWith(OPEN);
      if (by === "reload") await store.reloadLocalPrs();
      else
        await expect(store.readLocalPrFromDisk(REPO, "a")).rejects.toThrow(
          UNREADABLE,
        );
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
      expect(await looks(store)).toEqual([false, false]);
    },
  );

  it.each(["reload", "look", "comment"] as const)(
    "a %s keeps the approval that only another window's newer file holds, and takes back the one memory held too",
    async (by) => {
      const { file, store } = await opened(TWO);
      const newer = { ...PR, approvedCommit: "d".repeat(40) };
      file.text = DAMAGED;
      step.onMoved = () => {
        step.onMoved = null;
        file.text = JSON.stringify({ [ID]: [newer], [OTHER]: [B] });
      };
      await {
        reload: () => store.reloadLocalPrs(),
        look: () => store.readLocalPrFromDisk(REPO, "a").catch(() => undefined),
        comment: () => store.updateLocalPr(REPO, "a", addComment),
      }[by]();
      expect(parsed(file.text)[ID][0].approvedCommit).toBe(
        newer.approvedCommit,
      );
      expect(approvals(file.text)).toEqual(["a"]);
      expect(await looks(store)).toEqual([true, false]);
    },
  );

  it("a first open over a damaged file keeps the approval in the whole file another window saves meanwhile", async () => {
    vi.resetModules();
    const file = putFile("local-prs.json", DAMAGED);
    step.onMoved = () => {
      file.text = TWO;
    };
    const store = await import("@/lib/pulls/local");
    expect(await store.listLocalPrs(REPO)).toContainEqual(PR);
    expect(step.calls).toHaveLength(1);
    expect(approvals(file.text)).toEqual(["a", "b"]);
    expect(await looks(store)).toEqual([true, true]);
    await store.updateLocalPr(REPO, "a", addComment);
    expect(approvals(file.text)).toEqual(["a", "b"]);
  });

  it.each(["empties", "cuts"] satisfies SaveEnd[])(
    "a readable file keeps every approval through a save that %s it and fails",
    async (end) => {
      const { file, store } = await opened(TWO);
      file.nextSaves = [end, "works"];
      await expect(store.updateLocalPr(REPO, "a", addComment)).rejects.toMatch(
        "not enough space",
      );
      expect(parsed(file.text)).toEqual(parsed(TWO));
      expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(PR);
    },
  );

  it.each(UNPROVEN)(
    "a new pull request over a file that is %s brings none back",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      const made = await store.createLocalPr(REPO, {
        title: "New",
        body: "",
        base: "main",
        head: "new",
      });
      expect(ids(file.text)[ID]).toEqual([made.id, "a", "c"]);
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it.each(UNPROVEN)(
    "a delete over a file that is %s brings none back",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      await store.deleteLocalPr(REPO, "c");
      expect(ids(file.text)).toEqual({ [ID]: ["a"], [OTHER]: ["b"] });
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it.each(UNPROVEN)(
    "a write that is given up over a file that is %s puts none back",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      await expect(
        store.updateLocalPr(REPO, "gone", addComment),
      ).rejects.toThrow("no local PR with id gone");
      expect(ids(file.text)).toEqual({ [ID]: ["a", "c"], [OTHER]: ["b"] });
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it.each(UNPROVEN)(
    "a save that fails over a file that is %s rolls none back",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      // The step's own save, over a damaged file, still works.
      const failed = store.updateLocalPr(REPO, "a", (cur) => {
        file.isSaveFailing = true;
        return addComment(cur);
      });
      await expect(failed).rejects.toMatch("not enough space");
      file.isSaveFailing = false;
      await store.updateLocalPr(REPO, "c", addComment);
      expect(ids(file.text)).toEqual({ [ID]: ["a", "c"], [OTHER]: ["b"] });
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it("a look at a damaged file rejects, and the next one answers a record that isn't approved", async () => {
    const { file, store } = await opened(TWO);
    file.text = DAMAGED;
    await expect(store.readLocalPrFromDisk(REPO, "a")).rejects.toThrow(
      "saved record couldn't be read, so nothing was merged",
    );
    expect(ids(file.text)).toEqual({ [ID]: ["a", "c"], [OTHER]: ["b"] });
    expect(approvals(file.text)).toEqual([]);
    // The rejection rolls nothing back, which would be a second save.
    expect(saves(file)).toBe(1);
    expect((await store.readLocalPrFromDisk(REPO, "a"))?.approved).toBe(false);
  });

  it("the list's reload over a damaged file takes them back, under the lock", async () => {
    const { file, store } = await opened(TWO);
    file.text = DAMAGED;
    await store.reloadLocalPrs();
    expect(h.events).toEqual(["lock local-prs.json", "release"]);
    expect(approvals(file.text)).toEqual([]);
    expect((await store.listLocalPrs(REPO))[0].approved).toBe(false);
    // Nothing is left to take back.
    h.events.length = 0;
    await store.reloadLocalPrs();
    expect(h.events).toEqual([]);
  });

  it.each(UNPROVEN.slice(0, 2))(
    "the list's reload over a file another window has %s for a moment costs no approval",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      await store.reloadLocalPrs();
      expect(h.events).toEqual([]);
      file.text = TWO;
      await store.reloadLocalPrs();
      expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(PR);
      expect(file.writes).toEqual([]);
    },
  );

  it.each(UNPROVEN.slice(0, 2))(
    "a look that gives up over a file that is %s costs no approval once the file is back",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      await expect(store.readLocalPrFromDisk(REPO, "a")).rejects.toThrow(
        "saved record couldn't be read",
      );
      file.text = TWO;
      expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(PR);
      expect(file.writes).toEqual([]);
    },
  );

  it("the list's reload keeps what another window approved before the lock was free", async () => {
    const { file, store } = await opened(TWO);
    const freed = deferred<void>();
    h.held = freed.promise;
    file.text = DAMAGED;
    const reload = store.reloadLocalPrs();
    await vi.waitFor(() => expect(h.events).toEqual(["lock local-prs.json"]));
    const newer = { ...PR, approvedCommit: "d".repeat(40) };
    file.text = JSON.stringify({ [ID]: [newer], [OTHER]: [B] });
    freed.resolve();
    await reload;
    expect(parsed(file.text)[ID]).toEqual([newer]);
    expect(approvals(file.text)).toEqual(["a"]);
  });

  it.each(UNPROVEN.slice(0, 2))(
    "the list's reload leaves a file alone that is %s by the time it has the lock",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      const freed = deferred<void>();
      h.held = freed.promise;
      file.text = DAMAGED;
      const reload = store.reloadLocalPrs();
      await vi.waitFor(() => expect(h.events).toEqual(["lock local-prs.json"]));
      // Another window is saving: it has emptied the file and not filled it yet.
      file.text = text;
      freed.resolve();
      await reload;
      expect(file.text).toBe(text);
      expect(file.writes).toEqual([]);
      const theirs = { ...PR, approvedCommit: "d".repeat(40) };
      file.text = fileWith(theirs);
      expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(theirs);
    },
  );

  it.each([
    ["the list's reload", "reload"],
    ["a look", "look"],
    ["a comment", "comment"],
  ] as const)(
    "%s that couldn't save the withdrawal is made up for by the next look",
    async (_name, by) => {
      const { file, store } = await opened(TWO);
      file.text = DAMAGED;
      // The step's save works, and the page's right after it doesn't.
      const save = deferred<void>();
      file.saveWait = save.promise;
      const run = {
        reload: () => store.reloadLocalPrs(),
        look: () => store.readLocalPrFromDisk(REPO, "a"),
        comment: () => store.updateLocalPr(REPO, "a", addComment),
      }[by]();
      const failed = expect(run).rejects.toMatch("not enough space");
      await vi.waitFor(() => expect(file.writes).toContain("save"));
      expect(approvals(file.text)).toEqual(["a", "b"]);
      file.isSaveFailing = true;
      save.resolve();
      await failed;
      file.isSaveFailing = false;
      expect(approvals(file.text)).toEqual(["a", "b"]);
      expect((await store.readLocalPrFromDisk(REPO, "a"))?.approved).toBe(
        false,
      );
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it("an open that finds a damaged file under a filled memory has them taken back too", async () => {
    // A page that loads again finds the values that the last one left in memory.
    const { file } = await opened(TWO);
    file.text = DAMAGED;
    file.isLengthFailing = true;
    vi.resetModules();
    const store = await import("@/lib/pulls/local");
    await store.listLocalPrs(REPO);
    expect(approvals(file.text)).toEqual(["a", "b"]);
    expect((await store.readLocalPrFromDisk(REPO, "a"))?.approved).toBe(false);
    expect(approvals(file.text)).toEqual([]);
  });

  it("a readable file keeps every approval through all of them", async () => {
    const { file, store } = await opened(TWO);
    await store.reloadLocalPrs();
    expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(PR);
    expect(file.writes).toEqual([]);
    await store.updateLocalPr(REPO, "a", addComment);
    await store.createLocalPr(REPO, {
      title: "New",
      body: "",
      base: "main",
      head: "new",
    });
    await store.deleteLocalPr(REPO, "c");
    expect(approvals(file.text)).toEqual(["a", "b"]);
  });

  it.each(UNPROVEN)(
    "approving over a file that is %s approves exactly that one",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      await store.updateLocalPr(REPO, "c", (cur) => setApproval(cur, TIP));
      expect(approvals(file.text)).toEqual(["c"]);
    },
  );

  it.each(UNPROVEN)(
    "with nothing in memory, a file that is %s is written by none of the reads",
    async (_name, text) => {
      const { file, store } = await opened("{}");
      file.text = text;
      await store.reloadLocalPrs();
      await store.readLocalPrFromDisk(REPO, "a").catch(() => undefined);
      expect(file.writes).toEqual([]);
    },
  );

  it("an odd entry beside the records stops no write", async () => {
    const odd = { [ID]: [PR], x: [null, 7, PR], y: 3 };
    const { file, store } = await opened(JSON.stringify(odd));
    file.text = "";
    await store.updateLocalPr(REPO, "a", addComment);
    const now = JSON.parse(file.text) as Record<string, unknown>;
    expect(now.x).toEqual([null, 7, { ...OPEN, approvedCommit: undefined }]);
    expect(now.y).toBe(3);
  });
});

describe("a write that rests on the file's record", () => {
  const close = (cur: LocalPr): LocalPr => ({ ...cur, status: "closed" });
  const strict = (
    store: typeof import("@/lib/pulls/local"),
    mutate: (cur: LocalPr) => LocalPr = close,
  ) => store.updateLocalPr(REPO, "a", mutate, { fromFile: true });
  const DAMAGED = fileWith(PR).slice(0, -3);

  it("is the ordinary write over a file it can read", async () => {
    const { file, store } = await opened(fileWith(PR));
    expect(await strict(store)).toEqual(close(PR));
    expect(JSON.parse(file.text ?? "")).toEqual({ [ID]: [close(PR)] });
    expect(file.writes).toEqual([`set ${ID}`, "save"]);
    expect(h.events).toEqual(["lock local-prs.json", "release"]);
  });

  it.each([
    ["empty", 1, ""],
    ["empty", 2, ""],
    ["missing", 1, null],
    ["missing", 2, null],
  ] as const)(
    "goes by what the file says once it is filled again: %s for %i looks",
    async (name, looks, text) => {
      const { file, store } = await opened(fileWith(PR));
      file.text = text;
      const written = strict(store);
      const reads = looks * (name === "empty" ? 1 : 2);
      await vi.waitFor(() => expect(file.reads).toBe(reads), { interval: 1 });
      const theirs = {
        ...PR,
        title: "Renamed",
        approvedCommit: "d".repeat(40),
      };
      file.text = fileWith(theirs);
      expect(await written).toEqual(close(theirs));
      expect(JSON.parse(file.text)).toEqual({ [ID]: [close(theirs)] });
      expect(h.events).toEqual(["lock local-prs.json", "release"]);
    },
  );

  it.each([
    ["empty", ""],
    ["missing", null],
  ])(
    "rejects over a file that stays %s, and writes nothing",
    async (_name, text) => {
      const { file, store } = await opened(fileWith(PR));
      file.text = text;
      const mutate = vi.fn(close);
      await expect(strict(store, mutate)).rejects.toThrow(UNREADABLE);
      expect(mutate).not.toHaveBeenCalled();
      expect(file.text).toBe(text);
      expect(file.writes).toEqual([]);
      // The approval was never in doubt.
      file.text = fileWith(PR);
      expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(PR);
    },
  );

  it("over a damaged file saves the records without their approvals, rejects, and goes through the next time", async () => {
    const { file, store } = await opened(fileWith(PR));
    file.text = DAMAGED;
    const mutate = vi.fn(close);
    await expect(strict(store, mutate)).rejects.toThrow(UNREADABLE);
    expect(mutate).not.toHaveBeenCalled();
    const open = { ...PR, approved: false, approvedCommit: undefined };
    expect(JSON.parse(file.text ?? "")).toEqual(JSON.parse(fileWith(open)));
    expect(await strict(store)).toEqual(
      JSON.parse(JSON.stringify(close(open))),
    );
  });

  const THEIRS: LocalPr = { ...PR, title: "Theirs", status: "merged" };
  it.each([
    ["look", "memory's values", PR.title],
    ["write", "memory's values", PR.title],
    ["look", "another window's newer save", THEIRS.title],
    ["write", "another window's newer save", THEIRS.title],
  ] as const)(
    "a %s rejects over a file set aside with %s in its place, and the next one answers the file",
    async (by, _what, title) => {
      const { file, store } = await opened(fileWith(PR));
      file.text = DAMAGED;
      // Either memory over another window's whole save, or that save came a moment later.
      if (title === PR.title) step.movedText = fileWith(THEIRS);
      else
        step.onMoved = () => {
          file.text = fileWith(THEIRS);
        };
      const mutate = vi.fn((cur: LocalPr) => cur);
      const run = () =>
        by === "look"
          ? store.readLocalPrFromDisk(REPO, "a")
          : strict(store, mutate);
      await expect(run()).rejects.toThrow(UNREADABLE);
      expect(mutate).not.toHaveBeenCalled();
      expect((await run())?.title).toBe(title);
    },
  );
});

describe("updateLocalPr", () => {
  it("saves nothing when the callback returns the record it was given", async () => {
    // No labels: the record handed over is one the store filled in.
    const { labels: _, ...old } = PR;
    const { file, store } = await opened(fileWith(old, { ...PR, id: "b" }));
    const before = file.text;
    let given: LocalPr | undefined;
    const written = await store.updateLocalPr(REPO, "a", (cur) => {
      given = cur;
      return cur;
    });
    expect(written).toBe(given);
    expect(written).toEqual(PR);
    expect(file.writes).toEqual([]);
    expect(file.text).toBe(before);
  });

  it("saves a changed record once, beside the others", async () => {
    const { file, store } = await opened(fileWith(PR, { ...PR, id: "b" }));
    const written = await store.updateLocalPr(REPO, "a", (cur) => ({
      ...cur,
      title: "Renamed",
    }));
    expect(written).toEqual({ ...PR, title: "Renamed" });
    expect(file.writes).toEqual([`set ${ID}`, "save"]);
    expect(JSON.parse(file.text ?? "")).toEqual({
      [ID]: [written, { ...PR, id: "b" }],
    });
  });

  it("still moves records off the checkout's own path when the callback changes nothing", async () => {
    // A checkout of its own: the move runs once per path for the whole file.
    const old = "C:/repos/demo-wt";
    const { file, store } = await opened(JSON.stringify({ [old]: [PR] }));
    expect(await store.updateLocalPr(old, "a", (cur) => cur)).toEqual(PR);
    expect(JSON.parse(file.text ?? "")).toEqual({ [ID]: [PR] });
    expect(file.writes).toEqual([`set ${ID}`, `delete ${old}`, "save"]);
  });

  it("rejects for a record that is gone and leaves the others as they were", async () => {
    const { file, store } = await opened(fileWith(PR));
    await expect(store.updateLocalPr(REPO, "b", (cur) => cur)).rejects.toThrow(
      "no local PR with id b",
    );
    expect(JSON.parse(file.text ?? "")).toEqual({ [ID]: [PR] });
  });
});
