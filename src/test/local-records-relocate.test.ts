// A relocate over the files of the local pull requests and issues, which it opens and saves
// itself: every save goes the one way their files are saved, and memory never stands in for an
// approval. Neither a list nor a re-read nor a write of this window lands inside its moves of
// these two, which run on the store their module has open; the other stores it moves keep their
// values whatever re-reads them meanwhile, and an open that goes on beside a move leaves what
// that has staged.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Disk,
  heldFromSaveToRollback,
  isRollingBack,
  putFile,
  resetDisk,
} from "./fixtures/settings-disk";

const h = vi.hoisted(() => ({
  /** What each refused save said: a relocate keeps its first round's error to itself. */
  refusals: [] as string[],
  /** Waited for ahead of a command to the store under test. */
  before: null as ((step: string) => Promise<void>) | null,
  /** Each store lock as it is taken and let go. */
  locks: [] as string[],
}));

const REPO = "C:/repos/shop";
const ID = `${REPO}/.git`;
const OLD = "C:/repos/old";
const OLD_ID = `${OLD}/.git`;
const OTHER = "C:/repos/other/.git";
const TIP = "e".repeat(40);

vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (file: string, fn: () => Promise<unknown>) => {
    h.locks.push(`enter ${file}`);
    try {
      return await fn();
    } finally {
      h.locks.push(`leave ${file}`);
    }
  },
}));
vi.mock("@/lib/tauri/invoke", async (original) => {
  const real = await original<typeof import("@/lib/tauri/invoke")>();
  const app = (await import("./fixtures/settings-disk")).withStoreStep({
    ...real,
    invoke: (async (command: string, args: { repoPath?: string }) => {
      if (command === "git_repo_identity") return `${args.repoPath}/.git`;
      if (command === "review_notes_relocate") return undefined;
      throw new Error(`unexpected ${command}`);
    }) as typeof real.invoke,
  });
  return {
    ...app,
    invoke: async (command: string, args?: Record<string, unknown>) => {
      if (command === "app_store_save") await h.before?.("save");
      try {
        return await app.invoke(command, args);
      } catch (e) {
        if (command === "app_store_save")
          h.refusals.push((e as { message: string }).message);
        throw e;
      }
    },
  };
});

const approved = (id: string) => ({
  id,
  approved: true,
  approvedCommit: TIP,
});
const withdrawn = (id: string) => ({ id, approved: false });
const RECORDS = {
  [OLD_ID]: [approved("a"), { id: "c", approved: false }],
  [OTHER]: [approved("b")],
};
const COMMENT = { id: "note", body: "Looks good", createdAt: "x" };
const parsed = (text: string | null) => JSON.parse(text ?? "");

/** The page with the store open, and its file. */
async function opened(name: string, records: object = RECORDS) {
  const page = await unopened(name, records);
  await page.list();
  return page;
}

/** The page before it has read its first list, and the store's file. */
async function unopened(name: string, records: object) {
  const file = putFile(name, JSON.stringify(records));
  const prs = await import("@/lib/pulls/local");
  const issues = await import("@/lib/issues/local");
  const isPrs = name === "local-prs.json";
  const { migrateRepoData } = await import("@/lib/repo-data-migration");
  const text = { title: "New", body: "" };
  return {
    file,
    relocate: () => migrateRepoData(OLD, REPO),
    reread: () => (isPrs ? prs.reloadLocalPrs() : issues.reloadLocalIssues()),
    list: (): Promise<object[]> =>
      isPrs ? prs.listLocalPrs(REPO) : issues.listLocalIssues(REPO),
    comment: (repo: string, id: string): Promise<unknown> => {
      const comments = [COMMENT];
      return isPrs
        ? prs.updateLocalPr(repo, id, (pr) => ({ ...pr, comments }))
        : issues.updateLocalIssue(repo, id, (one) => ({ ...one, comments }));
    },
    create: (): Promise<{ id: string }> =>
      isPrs
        ? prs.createLocalPr(REPO, { ...text, base: "main", head: "new" })
        : issues.createLocalIssue(REPO, text),
  };
}

/** Has `start` run ahead of the `nth` command `step` that the relocate sends to the store
 *  `name`, and get as far as it can by itself before that command goes on: one that waits for
 *  the relocate never ends there. */
function startAhead(
  [name, file]: [name: string, file: Disk],
  [step, nth]: [step: string, nth: number],
  start: () => Promise<unknown>,
) {
  const begun = {
    /** The relocate's commands up to that one. */
    steps: [] as string[],
    run: null as Promise<unknown> | null,
  };
  h.before = async (command) => {
    begun.steps.push(command);
    if (begun.steps.filter((one) => one === step).length < nth) return;
    h.before = null;
    begun.run = start();
    begun.run.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  watchCommands(name, file);
  return begun;
}

/** Has `h.before` hear of every command to the store `name` that goes through the plugin. */
function watchCommands(name: string, file: Disk) {
  const internals = (
    window as unknown as {
      __TAURI_INTERNALS__: {
        invoke: (command: string, args?: object) => Promise<unknown>;
      };
    }
  ).__TAURI_INTERNALS__;
  const real = internals.invoke;
  vi.spyOn(internals, "invoke").mockImplementation(async (command, args) => {
    const { path, rid, key } = (args ?? {}) as Record<string, unknown>;
    const isOurs = command.endsWith("|load") ? path === name : rid === file.rid;
    const bare = command.replace("plugin:store|", "");
    if (isOurs) await h.before?.(key === undefined ? bare : `${bare} ${key}`);
    return real(command, args);
  });
}

/** What a relocate sends to a store that holds values under `old`, in its order, once it has
 *  the store. */
const steps = (...old: string[]) => [
  "reload",
  "entries",
  "keys",
  ...old.map((key) => `get ${key}`),
  `get ${ID}`,
  `set ${ID}`,
  ...old.map((key) => `delete ${key}`),
  `get ${ID}`,
  "save",
];
/** The same when its queue opens the store ahead of it. */
const firstSteps = (...old: string[]) => ["load", "length", ...steps(...old)];
/** The same of a store that it opens itself. */
const loadedSteps = (...old: string[]) => ["load", ...steps(...old)];
/** Each command, its number among the ones like it, and its place among all. */
const numbered = (commands: string[]) =>
  commands.map((step, at, all) => {
    const nth = all.slice(0, at + 1).filter((one) => one === step).length;
    return [step, nth, at] as const;
  });
const points = (...old: string[]) => numbered(steps(...old));
const loadedPoints = (...old: string[]) => numbered(loadedSteps(...old));

beforeEach(() => {
  resetDisk();
  vi.resetModules();
  h.refusals.length = 0;
  h.locks.length = 0;
  h.before = null;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["local-prs.json", "local-issues.json"])(
  "moves the records of %s with one save, approvals and all",
  async (name) => {
    const { file, relocate } = await opened(name);
    await relocate();
    expect(parsed(file.text)).toEqual({
      [ID]: RECORDS[OLD_ID],
      [OTHER]: RECORDS[OTHER],
    });
    expect(file.writes).toEqual([`set ${ID}`, `delete ${OLD_ID}`, "save"]);
  },
);

it.each(["local-prs.json", "local-issues.json"])(
  "brings no key of %s back that another window has moved or folded away",
  async (name) => {
    const { file, relocate } = await opened(name);
    file.text = JSON.stringify({ [OLD_ID]: RECORDS[OLD_ID] });
    await relocate();
    expect(parsed(file.text)).toEqual({ [ID]: RECORDS[OLD_ID] });
    expect(Object.keys(file.memory)).toEqual([ID]);
  },
);

it.each(["local-prs.json", "local-issues.json"])(
  "costs %s nothing when its save is refused while another program holds the whole file",
  async (name) => {
    const { file, relocate } = await opened(name);
    // Not as a save of ours would write it, so that one shows.
    const theirs = JSON.stringify(RECORDS, null, 1);
    file.text = theirs;
    heldFromSaveToRollback(file);
    let atSecondRound: string | null = null;
    Object.defineProperty(file, "wait", {
      configurable: true,
      get: () => {
        if (isRollingBack(file)) atSecondRound ??= file.text;
        return null;
      },
    });
    await relocate();
    expect(h.refusals).toEqual([
      `Couldn't save ${name}: Access is denied. (os error 5)`,
    ]);
    expect(atSecondRound).toBe(theirs);
    expect(parsed(file.text)).toEqual({
      [ID]: RECORDS[OLD_ID],
      [OTHER]: RECORDS[OTHER],
    });
  },
);

it.each([
  ["local-prs.json", [withdrawn("a"), withdrawn("c")], [withdrawn("b")]],
  // The mark is a pull request's alone.
  ["local-issues.json", RECORDS[OLD_ID], RECORDS[OTHER]],
] as const)(
  "leaves %s gone when a save fails and its file is gone then, and the next write puts it back from memory, with no approval of a pull request",
  async (name, old, others) => {
    const { file, relocate, create } = await opened(name);
    file.nextSaves = ["fails"];
    const saves = () => file.writes.filter((write) => write === "save").length;
    Object.defineProperty(file, "wait", {
      configurable: true,
      get: () => {
        if (saves() === 1) file.text = null;
        return null;
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await relocate();
    expect(h.refusals).toEqual([
      `Couldn't save ${name}: There is not enough space on the disk. (os error 112)`,
    ]);
    // The second round's own answer.
    expect(warn.mock.calls.map(([, error]) => error)).toEqual([
      expect.stringContaining("(os error 2)"),
    ]);
    warn.mockRestore();
    expect(file.text).toBeNull();
    expect(saves()).toBe(1);
    expect(file.memory).toEqual(RECORDS);
    const { id } = await create();
    expect(parsed(file.text)).toEqual({
      [OLD_ID]: old,
      [OTHER]: others,
      [ID]: [expect.objectContaining({ id })],
    });
  },
);

it.each(["local-prs.json", "local-issues.json"])(
  "opens %s, and every store the relocate opens itself, with the plugin's own save off",
  async (name) => {
    const page = await unopened(name, RECORDS);
    const reviews = putFile("pr-reviews.json", JSON.stringify(RECORDS));
    const loads = new Map<string, object>();
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (command: string, args?: object) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__;
    const real = internals.invoke;
    vi.spyOn(internals, "invoke").mockImplementation((command, args) => {
      if (command === "plugin:store|load") {
        const { path, options } = args as { path: string; options: object };
        loads.set(path, options);
      }
      return real(command, args);
    });
    // Through the module's own opener.
    await page.list();
    expect([...loads.keys()]).toEqual([name]);
    await page.relocate();
    expect(Object.keys(parsed(reviews.text))).toContain(ID);
    expect([...loads.keys()]).toContain("pr-reviews.json");
    // Left out or under another spelling, it is on. Only plugin-store.ts may spell it.
    const option = ["auto", "Save"].join("");
    for (const options of loads.values())
      expect(options).toEqual({ [option]: false, defaults: {} });
  },
);

describe.each(["local-prs.json", "local-issues.json"])("%s", (name) => {
  // Under both forms of the old location's key, and some under the new one already.
  const before = {
    [OLD_ID]: RECORDS[OLD_ID],
    [OLD]: [approved("d")],
    [ID]: [approved("e")],
    [OTHER]: RECORDS[OTHER],
  };
  const moved = [approved("e"), ...RECORDS[OLD_ID], approved("d")];
  const after = { [ID]: moved, [OTHER]: RECORDS[OTHER] };
  const listed = moved.map((one) => ({ ...one, labels: [] }));

  it.each(points(OLD_ID, OLD))(
    "moves every record with a re-read ahead of the relocate's %s, number %i",
    async (step, nth, at) => {
      const page = await opened(name, before);
      const begun = startAhead([name, page.file], [step, nth], page.reread);
      await page.relocate();
      await begun.run;
      expect(parsed(page.file.text)).toEqual(after);
      expect(await page.list()).toEqual(listed);
      expect(begun.steps).toEqual(steps(OLD_ID, OLD).slice(0, at + 1));
    },
  );

  it.each(numbered(firstSteps(OLD_ID)))(
    "moves every record with the first list ever read ahead of the relocate's %s, number %i, when the file holds nothing else",
    async (step, nth, at) => {
      const page = await unopened(name, { [OLD_ID]: RECORDS[OLD_ID] });
      const all = RECORDS[OLD_ID].map((one) => ({ ...one, labels: [] }));
      let textAtAnswer: string | null = null;
      const begun = startAhead([name, page.file], [step, nth], async () => {
        const list = await page.list();
        textAtAnswer = page.file.text;
        return list;
      });
      await page.relocate();
      expect(begun.run).not.toBeNull();
      expect(await begun.run).toEqual(all);
      // The move had ended by then: its save is its last step.
      expect(parsed(textAtAnswer)).toEqual({ [ID]: RECORDS[OLD_ID] });
      expect(parsed(page.file.text)).toEqual({ [ID]: RECORDS[OLD_ID] });
      expect(await page.list()).toEqual(all);
      expect(begun.steps).toEqual(firstSteps(OLD_ID).slice(0, at + 1));
      // The plugin's first load and the relocate's own re-read: the list waits, and opens nothing.
      expect(page.file.reads).toBe(2);
    },
  );

  it("takes the store lock only once the queue has got to the relocate", async () => {
    const page = await opened(name, before);
    let letGo!: () => void;
    page.file.wait = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    // It waits for the file without a lock of its own.
    const ahead = page.reread();
    const relocate = page.relocate();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const ours = () => h.locks.filter((one) => one.endsWith(name));
    expect(ours()).toEqual([]);
    letGo();
    await Promise.all([ahead, relocate]);
    expect(ours()).toEqual([`enter ${name}`, `leave ${name}`]);
    expect(parsed(page.file.text)).toEqual(after);
  });

  it("moves every record in the second round, with a re-read ahead of its save", async () => {
    const page = await opened(name, before);
    page.file.nextSaves = ["fails"];
    const begun = startAhead([name, page.file], ["save", 2], page.reread);
    await page.relocate();
    expect(h.refusals).toHaveLength(1);
    expect(begun.run).not.toBeNull();
    await begun.run;
    expect(parsed(page.file.text)).toEqual(after);
    expect(await page.list()).toEqual(listed);
  });

  const commented = (id: string) =>
    moved.map((one) =>
      one.id === id
        ? { ...one, labels: [], comments: [COMMENT] }
        : expect.objectContaining(one),
    );

  it("brings along a comment that was started just before the relocate", async () => {
    const page = await opened(name, before);
    const comment = page.comment(OLD, "a");
    await Promise.all([page.relocate(), comment]);
    expect(parsed(page.file.text)).toEqual({ ...after, [ID]: commented("a") });
  });

  it.each(points(OLD_ID, OLD))(
    "lands a comment on a moved record that was started ahead of the relocate's %s, number %i",
    async (step, nth) => {
      const page = await opened(name, before);
      const begun = startAhead([name, page.file], [step, nth], () =>
        page.comment(REPO, "a"),
      );
      await page.relocate();
      await begun.run;
      expect(parsed(page.file.text)).toEqual({
        ...after,
        [ID]: commented("a"),
      });
    },
  );

  it("takes the next write after a relocate that failed twice", async () => {
    const page = await opened(name, before);
    page.file.nextSaves = ["fails", "fails"];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await page.relocate();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(parsed(page.file.text)).toEqual(before);
    await page.comment(REPO, "e");
    expect(parsed(page.file.text)).toEqual({
      ...before,
      [ID]: [{ ...approved("e"), labels: [], comments: [COMMENT] }],
    });
  });
});

const PAUSE_MS = 150;

// Its open looks at the file twice, and the second look can come while the relocate moves.
describe.each([
  ["local-prs.json", true],
  ["local-issues.json", true],
  // Moves beside its module's queue.
  ["pr-reviews.json", false],
])("an open of %s that found its file held", (name, isQueued) => {
  const after = { [ID]: RECORDS[OLD_ID], [OTHER]: RECORDS[OTHER] };

  /** The open in the pause between its two looks, with the file free again. */
  async function pausedOpen() {
    const page = await unopened(name, RECORDS);
    // Renamed: scripts/app-store-lock.test.mjs takes any file that calls it by its own name
    // for a store module.
    const { memoizedStoreLoader: openerOf } = await import(
      "@/lib/plugin-store"
    );
    vi.useFakeTimers();
    page.file.isLocked = true;
    const open = isQueued ? page.list() : openerOf(name)();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.file.reads).toBe(2);
    page.file.isLocked = false;
    let isOver = false;
    const endPause = async () => {
      if (isOver) return;
      isOver = true;
      await vi.advanceTimersByTimeAsync(PAUSE_MS);
    };
    return { ...page, open, endPause };
  }

  const sends = isQueued ? steps : loadedSteps;
  it.each(numbered(sends(OLD_ID)))(
    "moves every record with the second look ahead of the relocate's %s, number %i",
    async (step, nth, at) => {
      const { file, relocate, open, endPause } = await pausedOpen();
      const sent: string[] = [];
      h.before = async (command) => {
        sent.push(command);
        if (sent.filter((one) => one === step).length < nth) return;
        h.before = null;
        await endPause();
      };
      watchCommands(name, file);
      const moved = relocate();
      await vi.advanceTimersByTimeAsync(0);
      // A queued move sends nothing before the open has ended.
      expect(sent).toEqual(isQueued ? [] : sends(OLD_ID).slice(0, at + 1));
      await endPause();
      await Promise.all([moved, open]);
      expect(parsed(file.text)).toEqual(after);
      expect(file.memory).toEqual(after);
    },
  );

  it("moves every record when the relocate starts after its second look", async () => {
    const { file, relocate, open, endPause } = await pausedOpen();
    await endPause();
    await open;
    await relocate();
    expect(parsed(file.text)).toEqual(after);
  });
});

it.each(["local-prs.json", "local-issues.json"])(
  "moves the records of %s in the second round after an open of its own that failed",
  async (name) => {
    const { file, list, relocate } = await unopened(name, RECORDS);
    vi.useFakeTimers();
    file.isLocked = true;
    const open = list().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    const moved = relocate();
    await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(await open).toMatch("os error 32");
    // The relocate's turn: it opens the file anew, and doesn't move past that.
    await vi.advanceTimersByTimeAsync(PAUSE_MS);
    file.isLocked = false;
    await vi.advanceTimersByTimeAsync(0);
    expect(file.writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    await moved;
    expect(parsed(file.text)).toEqual({
      [ID]: RECORDS[OLD_ID],
      [OTHER]: RECORDS[OTHER],
    });
  },
);

it.each(["local-prs.json", "local-issues.json"])(
  "leaves %s as it is when its file is held through both rounds",
  async (name) => {
    const { file, list, relocate, comment } = await unopened(name, RECORDS);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers();
    file.isLocked = true;
    const failed = list().catch((e: unknown) => e);
    const moved = relocate();
    await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(await failed).toMatch("os error 32");
    const again = list().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await again).toMatch("os error 32");
    await moved;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(file.writes).toEqual([]);
    expect(parsed(file.text)).toEqual(RECORDS);
    file.isLocked = false;
    await comment(OLD, "a");
    expect(parsed(file.text)).toMatchObject({
      [OLD_ID]: [{ id: "a" }, { id: "c" }],
      [OTHER]: RECORDS[OTHER],
    });
  },
);

/** A store that moves beside its module's queue, as its module has it open. */
async function openedBeside(name: string, before: object) {
  const file = putFile(name, JSON.stringify(before));
  // Renamed: scripts/app-store-lock.test.mjs takes any file that calls it by its own name
  // for a store module.
  const { memoizedStoreLoader: openerOf, reloadToleratingEmptyStore } =
    await import("@/lib/plugin-store");
  const store = await openerOf(name)();
  const { migrateRepoData } = await import("@/lib/repo-data-migration");
  return {
    file,
    store,
    reread: () => reloadToleratingEmptyStore(store),
    relocate: () => migrateRepoData(OLD, REPO),
  };
}

it.each([
  ["pr-reviews.json", { [OLD_ID]: [{ id: "a" }], [ID]: [{ id: "b" }] }],
  ["pr-review-drafts.json", { [OLD_ID]: { a: ["x"] }, [ID]: { b: ["y"] } }],
  ["jira-links.json", { [OLD_ID]: { projectKey: "SHOP" } }],
  ["jira-links.json", { [OLD_ID]: { projectKey: "SHOP" }, [ID]: { x: "OWN" } }],
])(
  "sets, deletes and saves %s once each while nothing re-reads it",
  async (name, before) => {
    const { file, relocate } = await openedBeside(name, before);
    await relocate();
    expect(file.writes).toEqual([`set ${ID}`, `delete ${OLD_ID}`, "save"]);
  },
);

// Each way in which such a store's old and new values combine, with a write that adds and one
// that takes out the new location's own.
it.each([
  [
    "pr-reviews.json",
    "adds",
    { [OLD_ID]: [{ id: "a" }], [ID]: [{ id: "b" }] },
    (now: unknown) => [{ id: "theirs" }, ...(now as object[])],
    [{ id: "theirs" }, { id: "b" }, { id: "a" }],
  ],
  [
    "pr-reviews.json",
    "removes",
    { [OLD_ID]: [{ id: "a" }], [ID]: [{ id: "b" }] },
    (now: unknown) => (now as { id: string }[]).filter(({ id }) => id !== "b"),
    [{ id: "a" }],
  ],
  [
    "pr-review-drafts.json",
    "adds",
    { [OLD_ID]: { a: ["ours"] }, [ID]: { b: ["ours"] } },
    (now: unknown) => ({ ...(now as object), a: ["theirs"], c: ["theirs"] }),
    { a: ["theirs"], b: ["ours"], c: ["theirs"] },
  ],
  [
    "pr-review-drafts.json",
    "removes",
    { [OLD_ID]: { a: ["ours"] }, [ID]: { b: ["ours"] } },
    (now: unknown) => ({ ...(now as object), b: undefined }),
    { a: ["ours"] },
  ],
  [
    "jira-links.json",
    "adds",
    { [OLD_ID]: { projectKey: "SHOP" } },
    () => ({ projectKey: "THEIRS" }),
    { projectKey: "THEIRS" },
  ],
  [
    "jira-links.json",
    "removes",
    { [OLD_ID]: { projectKey: "SHOP" }, [ID]: { projectKey: "OWN" } },
    () => undefined,
    undefined,
  ],
])(
  "leaves in %s what another write %s under the new key between the delete and the read behind it",
  async (name, _does, before, theirs, after) => {
    const { file, store, relocate } = await openedBeside(name, before);
    let isDeleted = false;
    h.before = async (command) => {
      if (!isDeleted) {
        isDeleted = command.startsWith("delete");
        return;
      }
      h.before = null;
      const value = theirs(await store.get(ID));
      if (value === undefined) await store.delete(ID);
      else await store.set(ID, value);
      await store.save();
    };
    watchCommands(name, file);
    await relocate();
    expect(h.before).toBeNull();
    expect(parsed(file.text)).toEqual({ [ID]: after });
  },
);

// These move beside their module's queue: a re-read can cost the move, never a value.
describe.each<[string, object, unknown[], (value: object) => unknown[]]>([
  [
    "pr-reviews.json",
    { [OLD_ID]: [{ id: "a" }], [ID]: [{ id: "b" }] },
    [{ id: "a" }, { id: "b" }],
    (list) => list as unknown[],
  ],
  [
    "pr-review-drafts.json",
    { [OLD_ID]: { a: ["ours"] }, [ID]: { b: ["ours"] } },
    [
      ["a", ["ours"]],
      ["b", ["ours"]],
    ],
    Object.entries,
  ],
  [
    "jira-links.json",
    { [OLD_ID]: { projectKey: "SHOP" } },
    [{ projectKey: "SHOP" }],
    (link) => [link],
  ],
])("%s", (name, before, values, partsOf) => {
  const openedStore = () => openedBeside(name, before);
  /** Every value is under one of the two keys, and beside them there is only `others`. */
  function expectKept(text: string | null, others: object = {}) {
    const { [OLD_ID]: old, [ID]: now, ...rest } = parsed(text);
    const parts = [old, now].flatMap((one) => (one ? partsOf(one) : []));
    expect(parts).toEqual(expect.arrayContaining(values));
    expect(rest).toEqual(others);
  }

  it.each(loadedPoints(OLD_ID))(
    "keeps every value with a re-read ahead of the relocate's %s, number %i",
    async (step, nth, at) => {
      const { file, reread, relocate } = await openedStore();
      const begun = startAhead([name, file], [step, nth], reread);
      await relocate();
      await begun.run;
      expect(file.writes).toContain("save");
      expectKept(file.text);
      expect(begun.steps).toEqual(loadedSteps(OLD_ID).slice(0, at + 1));
    },
  );

  // Another write that got no lock: its re-read lands ahead of one step, its save ahead of the
  // same or a later one.
  const [DELETE, READ] = [`delete ${OLD_ID}`, `get ${ID}`].map((step) =>
    loadedSteps(OLD_ID).lastIndexOf(step),
  );
  /** How many steps there are: a re-read ahead of one of these two brings the second set. */
  const stepsAfter = (from: number) =>
    loadedSteps(OLD_ID).length + (from === DELETE || from === READ ? 1 : 0);
  const spans = loadedPoints(OLD_ID).flatMap(([, , from]) =>
    Array.from(
      { length: stepsAfter(from) - from },
      (_, more) => [from, from + more] as const,
    ),
  );
  const others = { [OTHER]: ["theirs"] };

  it.each([
    ...spans.map((span) => ["works", ...span] as const),
    // Without the ones that the residuals in repo-data-migration.ts name: a save ahead of the
    // second set, or of the read ahead of that.
    ...spans
      .filter(([from, to]) => from !== DELETE || to <= from || to > READ + 1)
      .map((span) => ["fails", ...span] as const),
  ])(
    "keeps every value when the relocate's save %s and another write re-reads ahead of its step %i and saves ahead of its step %i",
    async (ending, from, to) => {
      const { file, store, reread, relocate } = await openedStore();
      file.nextSaves = ["works", ending];
      const saveTheirs = async () => {
        await store.set(OTHER, others[OTHER]);
        await store.save();
      };
      watchCommands(name, file);
      let at = 0;
      const beside = async () => {
        const step = at++;
        // Their own commands count for no step.
        h.before = null;
        if (step === from) await reread();
        if (step === to) await saveTheirs();
        h.before = beside;
      };
      h.before = beside;
      await relocate();
      expectKept(file.text, others);
      expect(file.nextSaves).toEqual([]);
      expect(at).toBeGreaterThanOrEqual(stepsAfter(from));
    },
  );
});
