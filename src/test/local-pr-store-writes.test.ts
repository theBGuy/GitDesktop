// The real local pull request store over its file: what a check of a record waits for, and
// which updates reach the file.
import { QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { clearApproval, setApproval } from "@/lib/pulls/approval";
import type { LocalPr, PendingMerge, PendingUpdate } from "@/lib/pulls/local";
import {
  heldFromSaveToRollback,
  putFile,
  resetDisk,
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

/** What a save rejects with on a full disk. */
const DISK_FULL = {
  kind: "command",
  message: expect.stringMatching(/^Couldn't save local-prs\.json: .*space/),
};

beforeEach(() => {
  resetDisk();
  h.events.length = 0;
  h.held = Promise.resolve();
  h.identity.mockReset();
  h.identity.mockResolvedValue(ID);
});

const UNREADABLE =
  "This pull request's saved record couldn't be read, so nothing was merged, updated or published. Try again. If that doesn't help, edit the title or description, which saves the record again.";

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

describe("the records under every key", () => {
  const OLD_ID = "C:/repos/before/.git";
  const B: LocalPr = { ...PR, id: "b" };
  const idsOf = (prs: LocalPr[]) => prs.map((p) => p.id);

  it("are read without git, a lock or a write, and without what is no record", async () => {
    const { file, store } = await opened(
      JSON.stringify({
        [ID]: [PR],
        [OLD_ID]: [null, "x", { ...B, labels: undefined }],
        text: "x",
        object: { id: "c" },
        nothing: null,
      }),
    );
    expect(await store.listEveryLocalPr()).toEqual([PR, B]);
    expect(h.identity).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
    expect(file.writes).toEqual([]);
    expect(file.reads).toBe(0);
  });

  it("are read once a delete that is under way is over, so one that is refused hides none", async () => {
    const { file, store } = await opened(fileWith(PR, B));
    const refused = deferred<void>();
    file.saveWait = refused.promise;
    file.nextSaves = ["fails"];
    const removed = store.deleteLocalPr(REPO, "a").catch((e: unknown) => e);
    await vi.waitFor(() => expect(file.writes).toContain("save"));
    const read = store.listEveryLocalPr();
    await settle();
    refused.resolve();
    expect(await removed).toEqual(DISK_FULL);
    expect(idsOf(await read)).toEqual(["a", "b"]);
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
  /** Every record of `TWO` whole, without its approval. */
  const WITHDRAWN = parsed(
    JSON.stringify({
      [ID]: [OPEN, { ...OPEN, id: "c" }],
      [OTHER]: [{ ...B, approved: false, approvedCommit: undefined }],
    }),
  );
  /** The same once `c` has the comment. */
  const COMMENTED = {
    ...WITHDRAWN,
    [ID]: [WITHDRAWN[ID][0], { ...WITHDRAWN[ID][1], comments: [comment] }],
  };
  const addComment = (cur: LocalPr) => ({ ...cur, comments: [comment] });

  it.each(UNPROVEN)(
    "a comment over a file that is %s keeps every record and no approval",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      const written = await store.updateLocalPr(REPO, "a", addComment);
      expect(written.approved).toBe(false);
      // The approvals leave with the comment's own save.
      expect(saves(file)).toBe(1);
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
  /** Has the file gone once the page's save has failed, so the rollback can't read it back. */
  const goneAfterSave = (file: ReturnType<typeof putFile>) => {
    file.nextSaves = ["fails"];
    Object.defineProperty(file, "wait", {
      configurable: true,
      get: () => {
        if (saves(file) === 1) file.text = null;
        return null;
      },
    });
  };

  const input = { title: "New", body: "", base: "main", head: "new" };
  type Store = typeof import("@/lib/pulls/local");
  const WRITES = {
    comment: (store: Store) => store.updateLocalPr(REPO, "a", addComment),
    create: (store: Store) => store.createLocalPr(REPO, input),
    delete: (store: Store) => store.deleteLocalPr(REPO, "c"),
  };
  const BY_EACH = UNPROVEN.flatMap(([name, text]) =>
    (["comment", "create", "delete"] as const).map(
      (by) => [by, name, text] as const,
    ),
  );

  it.each(BY_EACH)(
    "a %s over a file that is %s, whose save fails, costs nothing, and the next write saves every record and no approval",
    async (by, _name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      file.nextSaves = ["fails"];
      await expect(WRITES[by](store)).rejects.toEqual(DISK_FULL);
      expect(saves(file)).toBe(1);
      const memory = JSON.stringify(file.memory);
      if (text === DAMAGED) {
        // The step has saved memory by then.
        expect(parsed(file.text)).toEqual(WITHDRAWN);
        expect(parsed(memory)).toEqual(WITHDRAWN);
      } else {
        expect(file.text).toBe(text);
        expect(parsed(memory)).toEqual(parsed(TWO));
      }
      await store.updateLocalPr(REPO, "c", addComment);
      expect(parsed(file.text)).toEqual(COMMENTED);
      expect(await looks(store)).toEqual([false, false]);
    },
  );

  it.each(["comment", "create", "delete"] as const)(
    "a %s over a readable file that is gone once its save has failed leaves it gone and memory as it was, and the next write puts back every record and no approval",
    async (by) => {
      const { file, store } = await opened(TWO);
      goneAfterSave(file);
      await expect(WRITES[by](store)).rejects.toEqual(DISK_FULL);
      expect(file.text).toBeNull();
      expect(saves(file)).toBe(1);
      expect(parsed(JSON.stringify(file.memory))).toEqual(parsed(TWO));
      expect((await store.listLocalPrs(REPO))[0]).toEqual(PR);
      await store.updateLocalPr(REPO, "c", addComment);
      expect(parsed(file.text)).toEqual(COMMENTED);
    },
  );

  it.each(["comment", "create", "delete"] as const)(
    "a %s whose save is refused while another program holds the whole file costs that file nothing",
    async (by) => {
      // Not as a save of ours would write it, so that one shows.
      const theirs = JSON.stringify(JSON.parse(TWO), null, 1);
      const { file, store } = await opened(theirs);
      heldFromSaveToRollback(file);
      await expect(WRITES[by](store)).rejects.toEqual({
        kind: "command",
        message: "Couldn't save local-prs.json: Access is denied. (os error 5)",
      });
      expect(saves(file)).toBe(1);
      expect(file.text).toBe(theirs);
      expect(parsed(JSON.stringify(file.memory))).toEqual(parsed(TWO));
      expect(file.isLocked).toBe(false);
      expect(await looks(store)).toEqual([true, true]);
      expect(file.text).toBe(theirs);
    },
  );

  it.each(UNPROVEN.slice(0, 2))(
    "a withdrawal over a file that is %s reaches the file, and every other approval goes too",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      const written = await store.updateLocalPr(REPO, "a", clearApproval);
      expect(written.approved).toBe(false);
      expect(saves(file)).toBe(1);
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
      expect(await looks(store)).toEqual([false, false]);
    },
  );

  it.each(UNPROVEN.slice(0, 2))(
    "a withdrawal over a file that is %s holds when the old file is back before its save",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      await store.updateLocalPr(REPO, "a", (cur) => {
        file.text = TWO;
        return clearApproval(cur);
      });
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
      expect(await looks(store)).toEqual([false, false]);
    },
  );

  it.each(UNPROVEN.slice(0, 2))(
    "with no approval in memory, a callback that changes nothing writes a file that is %s from memory",
    async (_name, text) => {
      const { file, store } = await opened(fileWith(OPEN));
      file.text = text;
      await store.updateLocalPr(REPO, "a", clearApproval);
      expect(parsed(file.text)).toEqual(parsed(fileWith(OPEN)));
      expect(saves(file)).toBe(1);
    },
  );

  it("a withdrawal reaches the file when a repair that failed took the approvals out of memory and the file is gone since", async () => {
    const { file, store } = await opened(TWO);
    file.text = DAMAGED;
    file.isSaveFailing = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(store.reloadLocalPrs()).rejects.toMatch(
      "Failed to deserialize store.",
    );
    warn.mockRestore();
    expect(approvals(JSON.stringify(file.memory))).toEqual([]);
    file.isSaveFailing = false;
    file.text = null;
    await store.updateLocalPr(REPO, "a", clearApproval);
    expect(saves(file)).toBe(1);
    expect(parsed(file.text)).toEqual(WITHDRAWN);
  });

  it("a damaged file that comes while a comment's save fails stays for the next re-read, which keeps its bytes", async () => {
    const { file, store } = await opened(TWO);
    file.nextSaves = ["fails"];
    Object.defineProperty(file, "wait", {
      configurable: true,
      get: () => {
        if (saves(file) === 1) file.text = DAMAGED;
        return null;
      },
    });
    await expect(store.updateLocalPr(REPO, "a", addComment)).rejects.toEqual(
      DISK_FULL,
    );
    expect(file.text).toBe(DAMAGED);
    expect(step.kept).toEqual({});
    await store.reloadLocalPrs();
    expect(Object.values(step.kept)).toEqual([DAMAGED]);
    expect(ids(file.text)).toEqual(EVERY_RECORD);
    expect(approvals(file.text)).toEqual([]);
  });

  it.each(["look", "reload"] as const)(
    "a %s over a damaged file that can't be repaired fails, leaves the file, and brings no approval back later",
    async (by) => {
      const { file, store } = await opened(TWO);
      file.text = DAMAGED;
      file.isSaveFailing = true;
      const run = {
        reload: () => store.reloadLocalPrs(),
        look: () => store.readLocalPrFromDisk(REPO, "a"),
      }[by]();
      await expect(run).rejects.toMatch("Failed to deserialize store.");
      expect(file.text).toBe(DAMAGED);
      expect(file.writes).toEqual([]);
      file.isSaveFailing = false;
      await store.updateLocalPr(REPO, "a", addComment);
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
    "a %s keeps every approval in another window's newer whole file, also one that memory held too",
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
      expect(approvals(file.text)).toEqual(["a", "b"]);
      expect(await looks(store)).toEqual([true, true]);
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

  it.each(["comment", "look"] as const)(
    "a %s takes a file for gone whose replacement went again before it was read, and no approval stands in for it",
    async (by) => {
      const { file, store } = await opened(TWO);
      file.text = DAMAGED;
      step.onMoved = () => {
        step.onMoved = null;
        file.text = TWO;
        queueMicrotask(() => {
          file.text = null;
        });
      };
      if (by === "comment") await store.updateLocalPr(REPO, "a", addComment);
      else {
        await expect(store.readLocalPrFromDisk(REPO, "a")).rejects.toThrow(
          UNREADABLE,
        );
        expect(file.text).toBeNull();
        expect(file.writes).toEqual([]);
        await store.updateLocalPr(REPO, "a", addComment);
      }
      expect(Object.keys(step.kept)).toHaveLength(1);
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it.each(["comment", "look"] as const)(
    "a %s takes a file for gone that is damaged twice in a row, each replacement gone again, and no approval stands in for it",
    async (by) => {
      const { file, store } = await opened(TWO);
      file.text = DAMAGED;
      step.onMoved = () => {
        file.text = TWO;
        queueMicrotask(() => {
          file.text = null;
        });
      };
      Object.defineProperty(file, "wait", {
        configurable: true,
        get: () => {
          // The first find's own two reads are over.
          if (file.reads === 2) file.text = DAMAGED;
          return null;
        },
      });
      if (by === "comment") await store.updateLocalPr(REPO, "a", addComment);
      else {
        await expect(store.readLocalPrFromDisk(REPO, "a")).rejects.toThrow(
          UNREADABLE,
        );
        // Four for the two finds, then two more looks at a missing file.
        expect(file.reads).toBe(8);
        expect(file.text).toBeNull();
        expect(file.writes).toEqual([]);
        await store.updateLocalPr(REPO, "a", addComment);
      }
      expect(Object.keys(step.kept)).toHaveLength(2);
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
    },
  );

  it("a readable file keeps every approval through a save that fails", async () => {
    const { file, store } = await opened(TWO);
    file.nextSaves = ["fails", "works"];
    await expect(store.updateLocalPr(REPO, "a", addComment)).rejects.toEqual(
      DISK_FULL,
    );
    expect(parsed(file.text)).toEqual(parsed(TWO));
    expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(PR);
  });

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
    "a write that is given up over a file that is %s saves nothing, and the next one no approval",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      await expect(
        store.updateLocalPr(REPO, "gone", addComment),
      ).rejects.toThrow("no local PR with id gone");
      expect(saves(file)).toBe(0);
      if (text === DAMAGED) expect(approvals(file.text)).toEqual([]);
      else expect(file.text).toBe(text);
      await store.updateLocalPr(REPO, "c", addComment);
      expect(ids(file.text)).toEqual(EVERY_RECORD);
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
    // The step saved it; the look writes nothing itself.
    expect(file.writes).toEqual([]);
    expect((await store.readLocalPrFromDisk(REPO, "a"))?.approved).toBe(false);
  });

  it("the list's reload over a damaged file leaves them out, and asks for the lock once", async () => {
    const { file, store } = await opened(TWO);
    file.text = DAMAGED;
    await store.reloadLocalPrs();
    expect(approvals(file.text)).toEqual([]);
    expect((await store.listLocalPrs(REPO))[0].approved).toBe(false);
    expect(h.events).toEqual(["lock local-prs.json", "release"]);
    expect(file.writes).toEqual([]);
  });

  it.each([
    ["empty", "", []],
    ["missing", null, ["lock local-prs.json", "step", "release"]],
  ])(
    "the list's reload over a file another window has %s for a moment costs no approval",
    async (_name, text, events) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      step.onStart = () => h.events.push("step");
      await store.reloadLocalPrs();
      expect(h.events).toEqual(events);
      // What the list shows until the file is back.
      expect((await store.listLocalPrs(REPO))[0]).toEqual(PR);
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

  it("an approval that another window gives after the repair stays, the one from before included", async () => {
    const { file, store } = await opened(TWO);
    file.text = DAMAGED;
    await store.reloadLocalPrs();
    const newer = { ...PR, approvedCommit: "d".repeat(40) };
    file.text = JSON.stringify({ [ID]: [newer], [OTHER]: [B] });
    await store.reloadLocalPrs();
    await store.updateLocalPr(REPO, "a", addComment);
    expect(parsed(file.text)[ID][0].approvedCommit).toBe(newer.approvedCommit);
    expect(approvals(file.text)).toEqual(["a", "b"]);
  });

  it.each(UNPROVEN.slice(0, 2))(
    "the list's reload leaves a file alone that is %s for a moment after the repair",
    async (_name, text) => {
      const { file, store } = await opened(TWO);
      file.text = DAMAGED;
      await store.reloadLocalPrs();
      // Another window is saving: it has emptied the file and not filled it yet.
      file.text = text;
      await store.reloadLocalPrs();
      expect(file.text).toBe(text);
      expect(file.writes).toEqual([]);
      const theirs = { ...PR, approvedCommit: "d".repeat(40) };
      file.text = fileWith(theirs);
      expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(theirs);
    },
  );

  it("an open that finds a damaged file under a filled memory leaves them out too", async () => {
    // A page that loads again finds the values that the last one left in memory.
    const { file } = await opened(TWO);
    file.text = DAMAGED;
    file.isLengthFailing = true;
    vi.resetModules();
    const store = await import("@/lib/pulls/local");
    await store.listLocalPrs(REPO);
    expect(approvals(file.text)).toEqual([]);
    expect((await store.readLocalPrFromDisk(REPO, "a"))?.approved).toBe(false);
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
      // The step's own writes aren't in that list. It moves a damaged file, and has nothing to
      // put in its place.
      const isDamaged = text === DAMAGED;
      expect(file.text).toBe(isDamaged ? null : text);
      expect(Object.values(step.kept)).toEqual(isDamaged ? [DAMAGED] : []);
    },
  );

  it.each(["[]", "null"])(
    "a file that holds %s is damaged: it is kept, and memory's records take its place",
    async (text) => {
      const { file, store } = await opened(TWO);
      file.text = text;
      await store.reloadLocalPrs();
      expect(Object.values(step.kept)).toEqual([text]);
      expect(ids(file.text)).toEqual(EVERY_RECORD);
      expect(approvals(file.text)).toEqual([]);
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

  it("takes an odd mark for an approval too, and a commit without a mark", async () => {
    const marks = [
      { ...OPEN, id: "m", approved: "yes" },
      { ...OPEN, id: "n", approvedCommit: TIP },
      { ...OPEN, id: "o", approved: null },
    ];
    const { file, store } = await opened(
      JSON.stringify({ [ID]: [PR], [OTHER]: marks }),
    );
    file.text = "";
    await store.updateLocalPr(REPO, "a", addComment);
    expect(approvals(file.text)).toEqual([]);
    expect(parsed(file.text)[OTHER].map((p) => p.approved)).toEqual([
      false,
      false,
      null,
    ]);
  });

  describe("and the lists of the other repositories", () => {
    const ACTS = {
      ...WRITES,
      look: (store: Store) => store.readLocalPrFromDisk(REPO, "a"),
      reload: (store: Store) => store.reloadLocalPrs(),
      act: (store: Store) =>
        store.updateLocalPr(REPO, "a", addComment, { fromFile: true }),
      "comment on none": (store: Store) =>
        store.updateLocalPr(REPO, "gone", addComment),
    };
    type Act = keyof typeof ACTS;
    const NONE = "no local PR with id gone";

    /** The store with the other repository's list on screen. */
    async function listed() {
      const { file, store } = await opened(TWO);
      h.identity.mockImplementation(async (repo) =>
        repo === OTHER_REPO ? OTHER : ID,
      );
      const { queryClient } = await import("@/lib/query-client");
      const read = vi.fn(() => store.listLocalPrs(OTHER_REPO));
      const observer = new QueryObserver(queryClient, {
        queryKey: ["local-prs", OTHER_REPO],
        queryFn: read,
        networkMode: "always",
      });
      onTestFinished(observer.subscribe(() => undefined));
      await vi.waitFor(() =>
        expect(observer.getCurrentResult().data).toEqual([B]),
      );
      read.mockClear();
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");
      const shown = () =>
        observer.getCurrentResult().data?.map((p) => p.approved);
      return { file, store, read, invalidate, shown };
    }

    /** What the file is, the act, the file's text, and what the act rejects with. */
    type Row = [string, Act, string | null, string | null];
    const CHANGING: Row[] = [
      ...UNPROVEN.flatMap<Row>(([name, text]) => [
        [name, "comment", text, null],
        [name, "create", text, null],
        [name, "delete", text, null],
      ]),
      ["damaged", "comment on none", DAMAGED, NONE],
      ["damaged", "reload", DAMAGED, null],
      ["damaged", "look", DAMAGED, UNREADABLE],
      ["damaged", "act", DAMAGED, UNREADABLE],
    ];
    it.each(CHANGING)(
      "over a file that is %s, a %s has them read again, once",
      async (_name, by, text, refusal) => {
        const { file, store, read, invalidate, shown } = await listed();
        file.text = text;
        const run = ACTS[by](store);
        if (refusal === null) await run;
        else await expect(run).rejects.toThrow(refusal);
        await vi.waitFor(() => expect(shown()).toEqual([false]));
        expect(read).toHaveBeenCalledTimes(1);
        expect(invalidate.mock.calls).toEqual([[{ queryKey: ["local-prs"] }]]);
      },
    );

    it.each([
      ["empty", "look", "", UNREADABLE],
      ["missing", "look", null, UNREADABLE],
      ["empty", "act", "", UNREADABLE],
      ["missing", "act", null, UNREADABLE],
      ["empty", "comment on none", "", NONE],
      ["missing", "comment on none", null, NONE],
      ["readable", "comment on none", TWO, NONE],
    ] as [string, Act, string | null, string][])(
      "over a file that is %s, a %s that rejects has them read again, once, and they keep their approvals",
      async (_name, by, text, refusal) => {
        const { file, store, read, invalidate, shown } = await listed();
        file.text = text;
        await expect(ACTS[by](store)).rejects.toThrow(refusal);
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        await settle();
        expect(invalidate).toHaveBeenCalledTimes(1);
        expect(shown()).toEqual([true]);
      },
    );

    it("a repair whose save fails has them read again, since memory lost the approvals", async () => {
      const { file, store, shown } = await listed();
      file.text = DAMAGED;
      file.isSaveFailing = true;
      await expect(store.reloadLocalPrs()).rejects.toMatch(
        "Failed to deserialize store.",
      );
      await vi.waitFor(() => expect(shown()).toEqual([false]));
    });

    it("another window's newer file has them read again too", async () => {
      const { file, store, shown } = await listed();
      file.text = DAMAGED;
      step.onMoved = () => {
        file.text = JSON.stringify({ [ID]: [PR], [OTHER]: [B, B] });
      };
      await store.reloadLocalPrs();
      await vi.waitFor(() => expect(shown()).toEqual([true, true]));
    });

    it.each(["comment", "create", "delete", "look", "reload", "act"] as const)(
      "over a readable file, a %s leaves them alone",
      async (by) => {
        const { store, read, invalidate } = await listed();
        await ACTS[by](store);
        await settle();
        expect(invalidate).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
      },
    );

    it.each(UNPROVEN.slice(0, 2))(
      "a reload over a file that is %s for a moment leaves them alone, since nothing was lost",
      async (_name, text) => {
        const { file, store, read, invalidate, shown } = await listed();
        file.text = text;
        await Promise.all([store.reloadLocalPrs(), store.reloadLocalPrs()]);
        await settle();
        expect(invalidate).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(shown()).toEqual([true]);
      },
    );

    it.each([
      ["never ends", () => new Promise<void>(() => undefined)],
      ["fails", () => Promise.reject(new Error("no lists"))],
      [
        "throws",
        () => {
          throw new Error("no lists");
        },
      ],
    ] as [string, () => Promise<void>][])(
      "a re-read that %s changes neither the result nor the error",
      async (_how, how) => {
        const { file, store, invalidate } = await listed();
        invalidate.mockImplementation(how);
        file.text = "";
        const written = await store.updateLocalPr(REPO, "a", addComment);
        expect(written.comments).toEqual([comment]);
        file.text = null;
        await expect(store.readLocalPrFromDisk(REPO, "a")).rejects.toThrow(
          UNREADABLE,
        );
        await expect(ACTS["comment on none"](store)).rejects.toThrow(NONE);
        expect(invalidate).toHaveBeenCalledTimes(3);
      },
    );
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

  it("over a file set aside whose replacement is gone again rejects, and never calls back", async () => {
    const { file, store } = await opened(fileWith(PR));
    file.text = DAMAGED;
    step.onMoved = () => {
      step.onMoved = null;
      file.text = fileWith(PR);
      queueMicrotask(() => {
        file.text = null;
      });
    };
    const mutate = vi.fn(close);
    await expect(strict(store, mutate)).rejects.toThrow(UNREADABLE);
    expect(mutate).not.toHaveBeenCalled();
    expect(file.text).toBeNull();
    expect(file.writes).toEqual([]);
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

describe("createResumedLocalPr", () => {
  const OTHER = "C:/repos/before/.git";
  const UPDATE: PendingUpdate = {
    base: "main",
    head: "feat",
    worktreePath: "C:/data/wt/gd-resolve-000000000001",
    worktreeId: "000000000001",
    opId: "op-1",
    journalRepo: REPO,
    startedAt: "2026-11-02T00:00:00.000Z",
  };
  const mergeBy = (strategy: PendingMerge["strategy"]): PendingMerge => ({
    ...UPDATE,
    strategy,
    message: "New\n\nText",
  });
  const input = { title: "New", body: "Text", base: "main", head: "feat" };
  const parsed = (text: string | null) =>
    JSON.parse(text ?? "") as Record<string, LocalPr[]>;

  it.each([
    ["update", { pendingUpdate: UPDATE }],
    ["merge", { pendingMerge: mergeBy("merge") }],
    ["squash", { pendingMerge: mergeBy("squash") }],
    ["rebase", { pendingMerge: mergeBy("rebase") }],
  ] as const)(
    "writes one open record that carries the %s, ahead of the others, in one save",
    async (_kind, pending) => {
      const { file, store } = await opened(fileWith(PR));
      const answer = await store.createResumedLocalPr(REPO, {
        ...input,
        ...pending,
      });
      const written = "pr" in answer ? answer.pr : undefined;
      expect(parsed(file.text)).toEqual({
        [ID]: [
          {
            ...input,
            id: expect.stringMatching(/^[0-9a-f-]{36}$/),
            status: "open",
            approved: false,
            labels: [],
            comments: [],
            createdAt: expect.stringMatching(/^\d{4}-.*Z$/),
            ...pending,
          },
          PR,
        ],
      });
      expect(written).toEqual(parsed(file.text)[ID][0]);
      expect(file.writes).toEqual([`set ${ID}`, "save"]);
      expect(h.events).toEqual(["lock local-prs.json", "release"]);
      expect(store.openPendingUpdate(written)).toEqual(
        "pendingUpdate" in pending ? UPDATE : undefined,
      );
    },
  );

  const elsewhere = { worktreePath: "C:/elsewhere", opId: "op-else" };
  const backslashed = UPDATE.worktreePath.replaceAll("/", "\\");
  it.each([
    ["an open update's path", { pendingUpdate: { ...UPDATE, opId: "x" } }],
    [
      "a closed update's path, spelled with backslashes",
      { status: "closed", pendingUpdate: { worktreePath: backslashed } },
    ],
    [
      "a merged merge's path",
      { status: "merged", pendingMerge: { ...mergeBy("merge"), opId: null } },
    ],
    [
      "only the op id, of a closed update",
      { status: "closed", pendingUpdate: { ...elsewhere, opId: "op-1" } },
    ],
    [
      "only the op id, of a merge",
      { pendingMerge: { worktreePath: 7, opId: "op-1" } },
    ],
  ])(
    "writes nothing when a record under another key names %s",
    async (_what, over) => {
      const text = JSON.stringify({
        [ID]: [PR],
        text: "x",
        [OTHER]: [null, { ...PR, id: "b", ...over }],
      });
      const { file, store } = await opened(text);
      expect(
        await store.createResumedLocalPr(REPO, {
          ...input,
          pendingUpdate: UPDATE,
        }),
      ).toEqual({
        namedBy: {
          title: PR.title,
          status: "status" in over ? over.status : PR.status,
        },
      });
      expect(file.writes).toEqual([]);
      expect(file.text).toBe(text);
    },
  );

  it.each([
    ["an object", { text: "x" }],
    ["a number", 7],
    ["missing", undefined],
    ["blank text", " \n"],
  ])("names a record whose title is %s by words", async (_what, title) => {
    const { store } = await opened(
      JSON.stringify({
        [OTHER]: [{ ...PR, title, status: "closed", pendingUpdate: UPDATE }],
      }),
    );
    expect(
      await store.createResumedLocalPr(REPO, {
        ...input,
        pendingUpdate: UPDATE,
      }),
    ).toEqual({ namedBy: { title: "Untitled", status: "closed" } });
  });

  it.each([
    ["an unknown word", "draft"],
    ["a name that every object has", "constructor"],
    ["no text", { text: "closed" }],
    ["missing", undefined],
  ])(
    "takes a record whose status is %s for one that isn't over",
    async (_what, status) => {
      const { store } = await opened(
        JSON.stringify({ [OTHER]: [{ ...PR, status, pendingUpdate: UPDATE }] }),
      );
      expect(
        await store.createResumedLocalPr(REPO, {
          ...input,
          pendingUpdate: UPDATE,
        }),
      ).toEqual({ namedBy: { title: PR.title, status: "open" } });
    },
  );

  it("names a record of unknown status ahead of a closed one", async () => {
    const closed = { ...PR, status: "closed", title: "Over" };
    const { store } = await opened(
      fileWith(
        { ...closed, pendingUpdate: UPDATE },
        { ...PR, id: "another", status: "draft", pendingUpdate: UPDATE },
      ),
    );
    expect(
      await store.createResumedLocalPr(REPO, {
        ...input,
        pendingUpdate: UPDATE,
      }),
    ).toEqual({ namedBy: { title: PR.title, status: "open" } });
  });

  it("goes by what another window saved since this one last read", async () => {
    const { file, store } = await opened(fileWith(PR));
    file.text = fileWith({ ...PR, pendingUpdate: UPDATE });
    expect(
      await store.createResumedLocalPr(REPO, {
        ...input,
        pendingUpdate: UPDATE,
      }),
    ).toEqual({ namedBy: { title: PR.title, status: "open" } });
    expect(file.writes).toEqual([]);
  });

  it("answers the open one of several records that name it", async () => {
    const named = { ...PR, pendingUpdate: UPDATE };
    const { store } = await opened(
      JSON.stringify({
        [OTHER]: [{ ...named, id: "a", title: "Ended", status: "closed" }],
        [ID]: [{ ...named, title: "Live" }],
      }),
    );
    expect(
      await store.createResumedLocalPr(REPO, {
        ...input,
        pendingUpdate: UPDATE,
      }),
    ).toEqual({ namedBy: { title: "Live", status: "open" } });
  });

  it("writes beside records that name other work, or nothing that is text", async () => {
    const { file, store } = await opened(
      JSON.stringify({
        [OTHER]: [
          null,
          { ...PR, pendingMerge: elsewhere, pendingUpdate: 7 },
          { ...PR, pendingUpdate: { worktreePath: 7, opId: null } },
        ],
        text: "x",
      }),
    );
    const written = await store.createResumedLocalPr(REPO, {
      ...input,
      pendingUpdate: UPDATE,
    });
    expect(written).toEqual({ pr: parsed(file.text)[ID][0] });
    expect(parsed(file.text)[ID]).toHaveLength(1);
  });

  it.each([
    ["empty", ""],
    ["missing", null],
    ["damaged", fileWith(PR).slice(0, -3)],
  ])(
    "writes over a file that is %s, and keeps no approval of the other records",
    async (_name, text) => {
      const { file, store } = await opened(fileWith(PR));
      file.text = text;
      const written = await store.createResumedLocalPr(REPO, {
        ...input,
        pendingUpdate: UPDATE,
      });
      const { approvedCommit: _, ...unapproved } = { ...PR, approved: false };
      expect(parsed(file.text)).toEqual({
        [ID]: ["pr" in written && written.pr, unapproved],
      });
    },
  );

  it("a save that fails leaves no record behind, in memory either", async () => {
    const { file, store } = await opened(fileWith(PR));
    file.nextSaves = ["fails"];
    await expect(
      store.createResumedLocalPr(REPO, { ...input, pendingUpdate: UPDATE }),
    ).rejects.toEqual(DISK_FULL);
    expect(await store.listLocalPrs(REPO)).toEqual([PR]);
    expect(file.text).toBe(fileWith(PR));
  });
});
