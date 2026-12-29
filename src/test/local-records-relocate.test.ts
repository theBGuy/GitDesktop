// A relocate over the files of the local pull requests and issues, which it opens and saves
// itself: every save goes the one way their files are saved, and memory never stands in for an
// approval. Neither a list nor a re-read nor a write of this window lands inside its moves of
// these two, which run on the store their module has open; the other stores it moves keep their
// values whatever re-reads them meanwhile, and an open that goes on beside a move leaves what
// that has staged.
// Its first part also says when a damaged or missing file of these two is repaired, by a relocate
// or by any other read: under the store's lock, never asked for again from inside it.
import { QueryObserver } from "@tanstack/react-query";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  type Disk,
  heldFromSaveToRollback,
  isRollingBack,
  putFile,
  putSettings,
  resetDisk,
  step as setAside,
} from "./fixtures/settings-disk";

const h = vi.hoisted(() => ({
  /** What each refused save said: a relocate keeps its first round's error to itself. */
  refusals: [] as string[],
  /** Waited for ahead of a command to the store under test. */
  before: null as ((step: string) => Promise<void>) | null,
  /** Each store lock as it is taken and let go, and each call of the step for a damaged file. */
  locks: [] as string[],
  /** Waited for ahead of an identity that git is asked for. */
  gitWait: null as Promise<void> | null,
  /** Runs once, between asking for that file's lock and having it. */
  whileAsking: null as { file: string; run: () => void } | null,
  /** What is at each place that git is asked about: a repository, where nothing is said. */
  at: new Map<string, Place>(),
  /** The next answers about the old place, ahead of what `at` says. */
  nextAtOld: [] as (Place | Promise<Place>)[],
  /** Every question to git. */
  asked: [] as string[],
  /** The identity of a path, where it isn't the usual one. */
  identities: new Map<string, string>(),
}));
type Place = "nothing" | "repository" | "unknown";

const REPO = "C:/repos/shop";
const ID = `${REPO}/.git`;
const OLD = "C:/repos/old";
const OLD_ID = `${OLD}/.git`;
const OTHER = "C:/repos/other/.git";
/** A linked worktree of the repository at its new location. */
const WORKTREE = "C:/repos/shop-wt";
const TIP = "e".repeat(40);

vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (file: string, fn: () => Promise<unknown>) => {
    h.locks.push(`enter ${file}`);
    if (h.whileAsking?.file === file) {
      h.whileAsking.run();
      h.whileAsking = null;
    }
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
    invoke: (async (
      command: string,
      args: { repoPath?: string; path?: string },
    ) => {
      h.asked.push(command);
      if (command === "git_repo_identity") await h.gitWait;
      if (command === "git_repo_identity") {
        const usual = args.repoPath === WORKTREE ? ID : `${args.repoPath}/.git`;
        return h.identities.get(args.repoPath ?? "") ?? usual;
      }
      if (command === "review_notes_relocate") return undefined;
      if (command === "validate_repo") {
        const path = args.path ?? "";
        const next = path === OLD ? h.nextAtOld.shift() : undefined;
        const place = (await next) ?? h.at.get(path) ?? "repository";
        if (place === "repository") return { root: path, name: "shop" };
        throw place === "nothing"
          ? { kind: "notARepo", message: path }
          : { kind: "git", message: "git timed out" };
      }
      if (command === "git_fast_forward_behind")
        return { moved: 0, approvalsCleared: false };
      throw new Error(`unexpected ${command}`);
    }) as typeof real.invoke,
  });
  return {
    ...app,
    invoke: async (command: string, args?: Record<string, unknown>) => {
      if (command === "app_store_save") await h.before?.("save");
      if (command === "app_store_set_aside")
        h.locks.push(`step ${args?.store}`);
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
    list: (repo = REPO): Promise<object[]> =>
      isPrs ? prs.listLocalPrs(repo) : issues.listLocalIssues(repo),
    comment: (repo: string, id: string): Promise<unknown> => {
      const comments = [COMMENT];
      return isPrs
        ? prs.updateLocalPr(repo, id, (pr) => ({ ...pr, comments }))
        : issues.updateLocalIssue(repo, id, (one) => ({ ...one, comments }));
    },
    create: (repo = REPO): Promise<{ id: string }> =>
      isPrs
        ? prs.createLocalPr(repo, { ...text, base: "main", head: "new" })
        : issues.createLocalIssue(repo, text),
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

// The first import of these modules can take longer than one row may.
beforeAll(async () => {
  await import("@/lib/repo-data-migration");
}, 60_000);
beforeEach(() => {
  resetDisk();
  vi.resetModules();
  h.refusals.length = 0;
  h.locks.length = 0;
  h.before = null;
  h.gitWait = null;
  h.whileAsking = null;
  h.at.clear();
  h.at.set(OLD, "nothing");
  h.nextAtOld.length = 0;
  h.asked.length = 0;
  h.identities.clear();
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

describe.each(["local-prs.json", "local-issues.json"])(
  "a file of %s",
  (name) => {
    const DAMAGED = JSON.stringify(RECORDS).slice(0, -5);
    const [enter, step, leave] = ["enter", "step", "leave"].map(
      (event) => `${event} ${name}`,
    );
    const REPAIR = [enter, step, leave];
    const events = () => h.locks.filter((one) => one.endsWith(name));

    /** The page with `text` in the file: before its open, or since. */
    async function over(text: string | null, isOpen: boolean) {
      const page = isOpen ? await opened(name) : await unopened(name, RECORDS);
      page.file.text = text;
      h.locks.length = 0;
      return page;
    }

    it.each([
      ["a refresh", true, "reread", REPAIR],
      // The open repairs it, and leaves a missing file to the re-read.
      ["a first refresh", false, "reread", [...REPAIR, ...REPAIR]],
      ["a first list", false, "list", REPAIR],
      // The move's own lock, over a file that is gone by then.
      [
        "the first open of a relocate",
        false,
        "relocate",
        [...REPAIR, enter, leave],
      ],
      ["a write", true, "create", REPAIR],
      // The write's own re-read asks the step about the missing file.
      ["a first write", false, "create", [...REPAIR, ...REPAIR]],
    ] as const)(
      "that is damaged is replaced by %s under the lock, which nobody asks for from inside it",
      async (_by, isOpen, act, expected) => {
        const page = await over(DAMAGED, isOpen);
        await page[act]();
        expect(events()).toEqual(expected);
      },
    );

    const READERS = [
      ["a refresh", true, "reread"],
      ["a first list", false, "list"],
      ["the first open of a relocate", false, "relocate"],
    ] as const;

    it.each(READERS)(
      "that is missing, and damaged again once %s has the lock, is replaced under it",
      async (_by, isOpen, act) => {
        const page = await over(null, isOpen);
        const run = () => {
          page.file.text = DAMAGED;
        };
        h.whileAsking = { file: name, run };
        await page[act]();
        expect(events().slice(0, 3)).toEqual(REPAIR);
        expect(events().filter((one) => one === step)).toHaveLength(1);
        expect(Object.values(setAside.kept)).toEqual([DAMAGED]);
      },
    );

    it.each(
      READERS.flatMap(([by, ...reader]) => [
        ["damaged", by, DAMAGED, ...reader] as const,
        ["missing", by, null, ...reader] as const,
      ]),
    )(
      "that is %s, and that another process saves while %s asks for the lock, is kept",
      async (_state, _by, text, isOpen, act) => {
        const page = await over(text, isOpen);
        const theirs = { [OTHER]: [{ id: "theirs" }] };
        const run = () => {
          page.file.text = JSON.stringify(theirs);
        };
        h.whileAsking = { file: name, run };
        await page[act]();
        expect(events()).not.toContain(step);
        expect(events().slice(0, 2)).toEqual([enter, leave]);
        expect(parsed(page.file.text)).toEqual(theirs);
        expect(page.file.memory).toEqual(theirs);
      },
    );

    it.each([
      ["whole", JSON.stringify(RECORDS)],
      ["empty", ""],
    ])(
      "that is %s has neither a refresh nor a list ask for the lock",
      async (_state, text) => {
        const page = await over(text, true);
        await page.reread();
        await page.list();
        expect(events()).toEqual([]);
        vi.resetModules();
        resetDisk();
        const first = await over(text, false);
        await first.list();
        expect(events()).toEqual([]);
      },
    );

    // The step tells one that is out of reach from one that never was.
    it("that is missing goes to the step under the lock, from a refresh and from a first list", async () => {
      const page = await over(null, true);
      await page.reread();
      await page.list();
      expect(events()).toEqual(REPAIR);
      expect(page.file.text).toBeNull();
      vi.resetModules();
      resetDisk();
      const first = await over(null, false);
      await first.list();
      expect(events()).toEqual(REPAIR);
      expect(first.file.text).toBeNull();
    });

    it("ends up whole in the new location's lists when the relocate's first try fails, and the old one's isn't read after the move", async () => {
      const page = await opened(name, { ...RECORDS, [ID]: [{ id: "e" }] });
      const { queryClient } = await import("@/lib/query-client");
      const family = name.replace(".json", "");
      /** The list of `repo` on screen, and how often it was read. */
      const onScreen = (repo: string) => {
        const read = vi.fn(() => page.list(repo));
        const observer = new QueryObserver(queryClient, {
          queryKey: [family, repo],
          queryFn: read,
          networkMode: "always",
        });
        onTestFinished(observer.subscribe(() => undefined));
        const shown = () =>
          observer
            .getCurrentResult()
            .data?.map((one) => (one as { id: string }).id);
        return { read, shown };
      };
      const old = onScreen(OLD);
      const lists = [REPO, WORKTREE].map(onScreen);
      await vi.waitFor(() => {
        expect(old.shown()).toEqual(["a", "c"]);
        for (const { shown } of lists) expect(shown()).toEqual(["e"]);
      });
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");
      page.file.nextSaves = ["fails"];
      await page.relocate();
      expect(h.refusals).toHaveLength(1);
      await vi.waitFor(() => {
        for (const { shown } of lists) expect(shown()).toEqual(["e", "a", "c"]);
      });
      // A read of the old location's would be over by the end of this one.
      await page.list(OLD);
      expect(old.read).toHaveBeenCalledTimes(2);
      expect(old.shown()).toEqual(["a", "c"]);
      // Once for each try.
      const ours = invalidate.mock.calls.filter(
        ([filters]) => filters?.queryKey?.[0] === family,
      );
      expect(ours).toEqual([
        [{ queryKey: [family] }],
        [{ queryKey: [family], predicate: expect.any(Function) }],
      ]);
    });
  },
);

it("a list reads under its repository's identity once that is known, and always under its own path", async () => {
  const { readsUnder, repoIdentity } = await import("@/lib/git/repo-identity");
  const reads = (key: string) =>
    readsUnder(key)({ queryKey: ["local-prs", REPO] });
  expect([REPO, ID, OLD_ID].map(reads)).toEqual([true, false, false]);
  await repoIdentity(REPO);
  expect([REPO, ID, OLD_ID].map(reads)).toEqual([true, true, false]);
});

it("a refresh of local-prs.json asks for the lock again when the newer file it finds is damaged by its second look", async () => {
  const name = "local-prs.json";
  const { file, reread } = await opened(name);
  const damaged = JSON.stringify(RECORDS).slice(0, -5);
  const theirs = { [OTHER]: [{ id: "theirs" }] };
  file.text = damaged;
  file.reads = 0;
  setAside.onMoved = () => {
    file.text = JSON.stringify(theirs);
    setAside.onMoved = null;
  };
  Object.defineProperty(file, "wait", {
    configurable: true,
    get: () => {
      // The first look's reads are over: without the lock, under it, and of the newer file.
      if (file.reads === 3) file.text = damaged;
      return null;
    },
  });
  await reread();
  const repair = ["enter", "step", "leave"].map((event) => `${event} ${name}`);
  expect(h.locks).toEqual([...repair, ...repair]);
  expect(Object.values(setAside.kept)).toEqual([damaged, damaged]);
  expect(parsed(file.text)).toEqual(theirs);
});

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
    vi.useFakeTimers();
    const relocate = page.relocate();
    await vi.advanceTimersByTimeAsync(1000);
    await relocate;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(parsed(page.file.text)).toEqual(before);
    await page.comment(REPO, "e");
    const e = { ...approved("e"), labels: [], comments: [COMMENT] };
    expect(parsed(page.file.text)).toEqual({ ...before, [ID]: [e] });
    await vi.advanceTimersByTimeAsync(72_000);
    expect(parsed(page.file.text)).toEqual({
      ...after,
      [ID]: [e, ...moved.slice(1)],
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

describe.each(["local-prs.json", "local-issues.json"])(
  "a move of %s that was refused in both rounds",
  (name) => {
    const THIRD = "C:/repos/third";
    const [ours, theirs] = [RECORDS[OLD_ID], RECORDS[OTHER]];

    /** The page after a relocate whose two rounds found the file held, with the clock just past
     *  the second. */
    async function refused(records: object = RECORDS) {
      const page = await opened(name, records);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.useFakeTimers();
      page.file.isLocked = true;
      let isOver = false;
      void page.relocate().then(() => {
        isOver = true;
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(isOver).toBe(true);
      expect(parsed(page.file.text)).toEqual(records);
      return page;
    }

    /** How often a move got as far as the store's lock. */
    const tries = () => h.locks.filter((one) => one === `enter ${name}`).length;

    it("is made two seconds later, onto what the new location has got meanwhile, and shows in its list", async () => {
      const page = await refused();
      const { queryClient } = await import("@/lib/query-client");
      const observer = new QueryObserver(queryClient, {
        queryKey: [name.replace(".json", ""), REPO],
        queryFn: () => page.list(),
        networkMode: "always",
      });
      onTestFinished(observer.subscribe(() => undefined));
      page.file.isLocked = false;
      const { id } = await page.create();
      await vi.advanceTimersByTimeAsync(0);
      expect(parsed(page.file.text)[OLD_ID]).toEqual(ours);
      await vi.advanceTimersByTimeAsync(2000);
      const all = [expect.objectContaining({ id }), ...ours];
      expect(parsed(page.file.text)).toEqual({ [ID]: all, [OTHER]: theirs });
      const shown = observer.getCurrentResult().data as { id: string }[];
      expect(shown.map((one) => one.id)).toEqual([id, "a", "c"]);
      const before = tries();
      await vi.advanceTimersByTimeAsync(72_000);
      expect(tries()).toBe(before);
    });

    it.each([
      [2, 12_000],
      [3, 72_000],
    ])(
      "is made at later try %i when the file is held until then",
      async (_nth, at) => {
        const { file } = await refused();
        await vi.advanceTimersByTimeAsync(at - 1500);
        expect(parsed(file.text)).toEqual(RECORDS);
        file.isLocked = false;
        await vi.advanceTimersByTimeAsync(1500);
        expect(parsed(file.text)).toEqual({ [ID]: ours, [OTHER]: theirs });
      },
    );

    it("is given up after the third later try, with one line in the log", async () => {
      const { file } = await refused();
      const made = [tries()];
      for (const pause of [2000, 10_000, 60_000]) {
        await vi.advanceTimersByTimeAsync(pause);
        made.push(tries());
      }
      expect(made).toEqual([2, 3, 4, 5]);
      expect(vi.getTimerCount()).toBe(0);
      expect(console.warn).toHaveBeenCalledTimes(1);
      file.isLocked = false;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(tries()).toBe(5);
      expect(parsed(file.text)).toEqual(RECORDS);
    });

    it.each([
      [1, 0, 2000, 10_000],
      [2, 2000, 10_000, 60_000],
    ])(
      "goes on when later try %i finds the file damaged, and is made once a refresh has repaired that",
      async (nth, wait, pause, nextPause) => {
        const { file, reread } = await refused();
        await vi.advanceTimersByTimeAsync(wait);
        file.isLocked = false;
        file.text = "{";
        await vi.advanceTimersByTimeAsync(pause);
        expect(tries()).toBe(2 + nth);
        expect(file.text).toBe("{");
        await reread();
        const [old, others] =
          name === "local-prs.json"
            ? [[withdrawn("a"), withdrawn("c")], [withdrawn("b")]]
            : [ours, theirs];
        expect(parsed(file.text)).toEqual({ [OLD_ID]: old, [OTHER]: others });
        await vi.advanceTimersByTimeAsync(nextPause);
        expect(parsed(file.text)).toEqual({ [ID]: old, [OTHER]: others });
      },
    );

    it("runs out of tries over a file that is missing, and writes none", async () => {
      const { file } = await refused();
      file.isLocked = false;
      file.text = null;
      const writes = [...file.writes];
      await vi.advanceTimersByTimeAsync(72_000);
      expect(tries()).toBe(5);
      expect(vi.getTimerCount()).toBe(0);
      expect(file.writes).toEqual(writes);
      expect(file.text).toBeNull();
    });

    it.each([
      ["back", [[REPO, OLD]], { [OLD_ID]: ours }],
      ["on", [[REPO, THIRD]], { [`${THIRD}/.git`]: ours }],
      [
        "on and back",
        [
          [REPO, THIRD],
          [THIRD, REPO],
        ],
        { [ID]: ours },
      ],
    ] as const)(
      "ends where the repository is by then, relocated %s meanwhile",
      async (_where, relocates, after) => {
        const { file } = await refused();
        const { migrateRepoData } = await import("@/lib/repo-data-migration");
        file.isLocked = false;
        for (const [from, to] of relocates) await migrateRepoData(from, to);
        expect(parsed(file.text)).toEqual(RECORDS);
        await vi.advanceTimersByTimeAsync(2000);
        expect(parsed(file.text)).toEqual({ ...after, [OTHER]: theirs });
      },
    );

    const ELSEWHERE = OTHER.replace("/.git", "");
    it.each([
      [
        "the old one, and takes nothing from there",
        [[ELSEWHERE, OLD]],
        { [OLD_ID]: [...ours, ...theirs] },
      ],
      [
        "the one it has left again, and follows its own",
        [
          [REPO, THIRD],
          [ELSEWHERE, REPO],
        ],
        { [`${THIRD}/.git`]: ours, [ID]: theirs },
      ],
    ] as const)(
      "tells its repository from another one that is relocated meanwhile to %s",
      async (_where, relocates, after) => {
        const { file } = await refused();
        const { migrateRepoData } = await import("@/lib/repo-data-migration");
        file.isLocked = false;
        for (const [from, to] of relocates) await migrateRepoData(from, to);
        await vi.advanceTimersByTimeAsync(72_000);
        expect(parsed(file.text)).toEqual(after);
      },
    );

    it.each([
      ["on", [REPO, THIRD], { [`${THIRD}/.git`]: ours, [OTHER]: theirs }],
      ["back", [REPO, OLD], { [OLD_ID]: ours, [OTHER]: theirs }],
    ] as const)(
      "ends where the repository is, relocated %s while a later try waits for git",
      async (_where, [from, to], after) => {
        const { file } = await refused();
        const { migrateRepoData } = await import("@/lib/repo-data-migration");
        file.isLocked = false;
        // Past the time for which an identity is known without git.
        vi.spyOn(performance, "now").mockReturnValue(1e9);
        let answer!: () => void;
        h.gitWait = new Promise<void>((resolve) => {
          answer = resolve;
        });
        await vi.advanceTimersByTimeAsync(2000);
        h.gitWait = null;
        await migrateRepoData(from, to);
        expect(parsed(file.text)).toEqual(RECORDS);
        answer();
        await vi.advanceTimersByTimeAsync(0);
        expect(parsed(file.text)).toEqual(after);
      },
    );

    it("ends for good once there is a repository at the old place again, which keeps its own record", async () => {
      const page = await refused();
      page.file.isLocked = false;
      h.at.set(OLD, "repository");
      const { id } = await page.create(OLD);
      const kept = {
        [OLD_ID]: [
          expect.objectContaining({ id }),
          ...ours.map((one) => ({ ...one, labels: [] })),
        ],
        [OTHER]: theirs,
      };
      expect(parsed(page.file.text)).toEqual(kept);
      const before = tries();
      await vi.advanceTimersByTimeAsync(2000);
      expect(vi.getTimerCount()).toBe(0);
      h.at.set(OLD, "nothing");
      await vi.advanceTimersByTimeAsync(72_000);
      expect(tries()).toBe(before);
      expect(parsed(page.file.text)).toEqual(kept);
      expect(console.warn).toHaveBeenCalledTimes(1);
    });

    it("ends for both stores by one answer that there is a repository at the old place", async () => {
      const names = ["local-prs.json", "local-issues.json"];
      const other = putFile(
        names[1 - names.indexOf(name)],
        JSON.stringify(RECORDS),
      );
      other.isLocked = true;
      const { file } = await refused();
      file.isLocked = false;
      other.isLocked = false;
      h.nextAtOld.push("repository");
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.nextAtOld).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      expect(parsed(file.text)).toEqual(RECORDS);
      expect(parsed(other.text)).toEqual(RECORDS);
    });

    it("skips a try while nobody can tell what is at the old place, and is made at the next one", async () => {
      const { file } = await refused();
      file.isLocked = false;
      h.at.set(OLD, "unknown");
      const before = tries();
      await vi.advanceTimersByTimeAsync(2000);
      expect(tries()).toBe(before);
      expect(parsed(file.text)).toEqual(RECORDS);
      h.at.set(OLD, "nothing");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(parsed(file.text)).toEqual({ [ID]: ours, [OTHER]: theirs });
      expect(vi.getTimerCount()).toBe(0);
    });

    /** Has the first later try wait in its store's queue, behind a re-read that is held until
     *  `letGo`. */
    async function waitsInQueue(page: Awaited<ReturnType<typeof refused>>) {
      page.file.isLocked = false;
      let letGo!: () => void;
      page.file.wait = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      const ahead = page.reread();
      await vi.advanceTimersByTimeAsync(2000);
      const before = tries();
      return async () => {
        // It got no further than the queue until then, and does now.
        expect(tries()).toBe(before);
        letGo();
        await vi.advanceTimersByTimeAsync(1000);
        await ahead;
        expect(tries()).toBeGreaterThan(before);
      };
    }

    it("moves nothing when the other store's look ends it while the try waits in the queue", async () => {
      const names = ["local-prs.json", "local-issues.json"];
      const other = putFile(
        names[1 - names.indexOf(name)],
        JSON.stringify(RECORDS),
      );
      other.isLocked = true;
      const page = await refused();
      other.isLocked = false;
      let look!: (place: Place) => void;
      const later = new Promise<Place>((resolve) => {
        look = resolve;
      });
      // The pull requests' try asks first.
      h.nextAtOld.push("nothing", later);
      if (name !== names[0]) h.nextAtOld.reverse();
      const goOn = await waitsInQueue(page);
      expect(h.nextAtOld).toEqual([]);
      look("repository");
      await vi.advanceTimersByTimeAsync(0);
      await goOn();
      await vi.advanceTimersByTimeAsync(72_000);
      expect(parsed(page.file.text)).toEqual(RECORDS);
      expect(parsed(other.text)).toEqual(RECORDS);
    });

    it("moves nothing when a relocate to the old place ends it while the try waits in the queue", async () => {
      const page = await refused();
      const { migrateRepoData } = await import("@/lib/repo-data-migration");
      const goOn = await waitsInQueue(page);
      const taken = migrateRepoData(ELSEWHERE, OLD);
      await goOn();
      await taken;
      const after = { [OLD_ID]: [...ours, ...theirs] };
      expect(parsed(page.file.text)).toEqual(after);
      await vi.advanceTimersByTimeAsync(72_000);
      expect(parsed(page.file.text)).toEqual(after);
    });

    it("leaves it to the next try when the repository is relocated on while the try waits in the queue", async () => {
      const page = await refused();
      const { migrateRepoData } = await import("@/lib/repo-data-migration");
      const goOn = await waitsInQueue(page);
      const goneOn = migrateRepoData(REPO, THIRD);
      await goOn();
      await goneOn;
      expect(parsed(page.file.text)).toEqual(RECORDS);
      await vi.advanceTimersByTimeAsync(10_000);
      const after = { [`${THIRD}/.git`]: ours, [OTHER]: theirs };
      expect(parsed(page.file.text)).toEqual(after);
    });

    it.each([
      ["until both relocates are over", 1000, 4],
      // That one finds nothing to move then, and gets no later try of its own.
      ["until the second one's last round", 250, 3],
    ])(
      "ends at the last place when the repository is relocated on between the two rounds, with the file held %s",
      async (_until, held, refusals) => {
        const { file, relocate } = await opened(name);
        const { migrateRepoData } = await import("@/lib/repo-data-migration");
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.useFakeTimers();
        file.isLocked = true;
        const first = relocate();
        await vi.advanceTimersByTimeAsync(100);
        expect(tries()).toBe(1);
        const second = migrateRepoData(REPO, THIRD);
        h.at.set(REPO, "nothing");
        await vi.advanceTimersByTimeAsync(held);
        expect(tries()).toBe(refusals);
        file.isLocked = false;
        await vi.advanceTimersByTimeAsync(1000 - held);
        await Promise.all([first, second]);
        expect(parsed(file.text)).toEqual(RECORDS);
        await vi.advanceTimersByTimeAsync(72_000);
        const after = { [`${THIRD}/.git`]: ours, [OTHER]: theirs };
        expect(parsed(file.text)).toEqual(after);
      },
    );

    it("moves nothing and asks nothing more when the repository is back before a try has its answer about the old place", async () => {
      const { file } = await refused();
      const { migrateRepoData } = await import("@/lib/repo-data-migration");
      file.isLocked = false;
      // Past the time for which an identity is known without git.
      vi.spyOn(performance, "now").mockReturnValue(1e9);
      let look!: (place: Place) => void;
      h.nextAtOld.push(
        new Promise<Place>((resolve) => {
          look = resolve;
        }),
      );
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.asked.at(-1)).toBe("validate_repo");
      await migrateRepoData(REPO, OLD);
      h.asked.length = 0;
      look("nothing");
      await vi.advanceTimersByTimeAsync(72_000);
      expect(h.asked).toEqual([]);
      expect(parsed(file.text)).toEqual(RECORDS);
    });

    it("asks git nothing once it has ended", async () => {
      const { file } = await refused();
      const { migrateRepoData } = await import("@/lib/repo-data-migration");
      file.isLocked = false;
      await migrateRepoData(REPO, OLD);
      h.asked.length = 0;
      await vi.advanceTimersByTimeAsync(2000);
      expect(vi.getTimerCount()).toBe(0);
      expect(h.asked).toEqual([]);
      expect(parsed(file.text)).toEqual(RECORDS);
    });

    it.each(["reload", "entries", "keys", `get ${OLD_ID}`, `get ${ID}`])(
      "moves nothing when another relocate from the old place begins ahead of the try's %s",
      async (step) => {
        const { file } = await refused();
        const { migrateRepoData } = await import("@/lib/repo-data-migration");
        file.isLocked = false;
        const begun = startAhead([name, file], [step, 1], () =>
          migrateRepoData(OLD, THIRD),
        );
        await vi.advanceTimersByTimeAsync(2000);
        expect(begun.run).not.toBeNull();
        await vi.advanceTimersByTimeAsync(1000);
        await begun.run;
        const after = { [`${THIRD}/.git`]: ours, [OTHER]: theirs };
        expect(parsed(file.text)).toEqual(after);
        await vi.advanceTimersByTimeAsync(72_000);
        expect(parsed(file.text)).toEqual(after);
      },
    );

    it("leaves everything to a later relocate from the same old place, a new repository's record included", async () => {
      const page = await refused();
      const { migrateRepoData } = await import("@/lib/repo-data-migration");
      page.file.isLocked = false;
      const { id } = await page.create(OLD);
      page.file.isLocked = true;
      const again = migrateRepoData(OLD, THIRD);
      await vi.advanceTimersByTimeAsync(1000);
      await again;
      expect(console.warn).toHaveBeenCalledTimes(2);
      page.file.isLocked = false;
      await vi.advanceTimersByTimeAsync(72_000);
      expect(parsed(page.file.text)).toEqual({
        [`${THIRD}/.git`]: [
          expect.objectContaining({ id }),
          ...ours.map((one) => ({ ...one, labels: [] })),
        ],
        [OTHER]: theirs,
      });
    });

    it("is made later too when the file could be read, and only its save was refused", async () => {
      const { file, relocate } = await opened(name);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.useFakeTimers();
      file.nextSaves = ["fails", "fails"];
      const moved = relocate();
      await vi.advanceTimersByTimeAsync(1000);
      await moved;
      expect(h.refusals).toHaveLength(2);
      expect(parsed(file.text)).toEqual(RECORDS);
      await vi.advanceTimersByTimeAsync(2000);
      expect(parsed(file.text)).toEqual({ [ID]: ours, [OTHER]: theirs });
    });

    describe("meanwhile, the automatic fast-forward", () => {
      const UNRELATED = "C:/repos/unrelated";
      const EVERYWHERE = [REPO, WORKTREE, UNRELATED];

      const learn = async (...paths: string[]) => {
        const { repoIdentity } = await import("@/lib/git/repo-identity");
        for (const path of paths) await repoIdentity(path);
      };

      /** Which of `repos` a fast-forward goes ahead in, with the setting on. */
      async function forwarded(repos = EVERYWHERE) {
        putSettings({ fastForwardBehind: true });
        const { gitFastForwardBehind } = await import("@/lib/git/api");
        const went: string[] = [];
        for (const repo of repos) {
          h.asked.length = 0;
          const over = gitFastForwardBehind(repo);
          await vi.advanceTimersByTimeAsync(0);
          await over;
          if (h.asked.includes("git_fast_forward_behind")) went.push(repo);
        }
        return went;
      }

      it("skips the repository and its worktree until a later try works", async () => {
        const { file } = await refused();
        await learn(WORKTREE, UNRELATED);
        expect(await forwarded()).toEqual([UNRELATED]);
        file.isLocked = false;
        await vi.advanceTimersByTimeAsync(2000);
        expect(parsed(file.text)).toEqual({ [ID]: ours, [OTHER]: theirs });
        expect(await forwarded()).toEqual(EVERYWHERE);
      });

      it("goes on once the last later try is over, with the file still held", async () => {
        await refused();
        await learn(WORKTREE, UNRELATED);
        await vi.advanceTimersByTimeAsync(71_000);
        expect(await forwarded()).toEqual([UNRELATED]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(await forwarded()).toEqual(EVERYWHERE);
      });

      it.each([
        ["whose identity isn't known", WORKTREE, null],
        ["that was known at the old place", WORKTREE, OLD_ID],
        ["whose identity is its raw path", WORKTREE, WORKTREE],
        [
          "that is the new one, known as what was there before",
          `${REPO}/`,
          "C:/repos/before/.git",
        ],
      ])("skips a place %s", async (_which, place, identity) => {
        if (identity !== null) {
          h.identities.set(place, identity);
          await learn(place);
        }
        const { file } = await refused();
        await learn(UNRELATED);
        const { peekRepoIdentity } = await import("@/lib/git/repo-identity");
        expect(peekRepoIdentity(place) ?? null).toBe(identity);
        const both = [place, UNRELATED];
        expect(await forwarded(both)).toEqual([UNRELATED]);
        file.isLocked = false;
        await vi.advanceTimersByTimeAsync(2000);
        expect(await forwarded(both)).toEqual(both);
      });

      it("skips a bare repository, which is its own identity, and its worktree", async () => {
        h.identities.set(REPO, REPO);
        h.identities.set(WORKTREE, REPO);
        const { file } = await refused();
        await learn(WORKTREE, UNRELATED);
        expect(await forwarded()).toEqual([UNRELATED]);
        file.isLocked = false;
        await vi.advanceTimersByTimeAsync(2000);
        expect(parsed(file.text)).toEqual({ [REPO]: ours, [OTHER]: theirs });
        expect(await forwarded()).toEqual(EVERYWHERE);
      });

      it("skips a worktree known by the new place's Git folder while that place is known by its raw path", async () => {
        h.identities.set(REPO, REPO);
        const { file } = await refused();
        await learn(WORKTREE, UNRELATED);
        const { peekRepoIdentity } = await import("@/lib/git/repo-identity");
        expect([REPO, WORKTREE].map(peekRepoIdentity)).toEqual([REPO, ID]);
        expect(await forwarded()).toEqual([UNRELATED]);
        file.isLocked = false;
        await vi.advanceTimersByTimeAsync(2000);
        expect(await forwarded()).toEqual(EVERYWHERE);
      });

      it("skips the third place and not the second once the repository is relocated on", async () => {
        const { file } = await refused();
        const { migrateRepoData } = await import("@/lib/repo-data-migration");
        file.isLocked = false;
        await migrateRepoData(REPO, THIRD);
        expect(parsed(file.text)).toEqual(RECORDS);
        expect(await forwarded([REPO, THIRD])).toEqual([REPO]);
        await vi.advanceTimersByTimeAsync(2000);
        expect(await forwarded([REPO, THIRD])).toEqual([REPO, THIRD]);
      });
    });

    it("leaves the other store's still following its repository when it is made first", async () => {
      const names = ["local-prs.json", "local-issues.json"];
      const other = putFile(
        names[1 - names.indexOf(name)],
        JSON.stringify(RECORDS),
      );
      other.isLocked = true;
      const { file } = await refused();
      file.isLocked = false;
      await vi.advanceTimersByTimeAsync(2000);
      expect(parsed(file.text)).toEqual({ [ID]: ours, [OTHER]: theirs });
      const { migrateRepoData } = await import("@/lib/repo-data-migration");
      const goneOn = migrateRepoData(REPO, THIRD);
      h.at.set(REPO, "nothing");
      await vi.advanceTimersByTimeAsync(1000);
      await goneOn;
      expect(parsed(other.text)).toEqual(RECORDS);
      other.isLocked = false;
      await vi.advanceTimersByTimeAsync(72_000);
      const after = { [`${THIRD}/.git`]: ours, [OTHER]: theirs };
      expect(parsed(file.text)).toEqual(after);
      expect(parsed(other.text)).toEqual(after);
    });
  },
);

it.each([
  ["pr-reviews.json", (file: Disk) => file.text],
  ["local-prs.json", () => "{"],
  ["local-issues.json", () => "{"],
])(
  "tries no move of %s again after a second round that can't be made up for",
  async (name, atSecondRound) => {
    const { file, relocate } = await opened(name, RECORDS);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers();
    file.isLocked = true;
    const moved = relocate();
    await vi.advanceTimersByTimeAsync(PAUSE_MS + 100);
    const text = atSecondRound(file);
    file.isLocked = text === file.text;
    file.text = text;
    await vi.advanceTimersByTimeAsync(1000);
    await moved;
    expect(vi.getTimerCount()).toBe(0);
    if (file.isLocked) expect(console.warn).toHaveBeenCalledTimes(1);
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
const ADDS = "adds to the new key stays there";
const REMOVES = "removes from the new key stays gone";
const REMOVES_SHARED =
  "removes from the new key stays gone, though the old key held one of that name";
it.each([
  [
    "pr-reviews.json",
    ADDS,
    { [OLD_ID]: [{ id: "a" }], [ID]: [{ id: "b" }] },
    (now: unknown) => [{ id: "theirs" }, ...(now as object[])],
    [{ id: "theirs" }, { id: "b" }, { id: "a" }],
  ],
  [
    "pr-reviews.json",
    REMOVES_SHARED,
    {
      [OLD_ID]: [{ id: "a", from: "old" }, { id: "c" }],
      [ID]: [{ id: "a" }, { id: "b" }],
    },
    (now: unknown) => (now as { id: string }[]).filter(({ id }) => id !== "a"),
    [{ id: "b" }, { id: "c" }],
  ],
  [
    "pr-reviews.json",
    REMOVES,
    { [OLD_ID]: [{ id: "a" }], [ID]: [{ id: "b" }] },
    (now: unknown) => (now as { id: string }[]).filter(({ id }) => id !== "b"),
    [{ id: "a" }],
  ],
  [
    "pr-review-drafts.json",
    ADDS,
    { [OLD_ID]: { a: ["ours"] }, [ID]: { b: ["ours"] } },
    (now: unknown) => ({ ...(now as object), a: ["theirs"], c: ["theirs"] }),
    { a: ["theirs"], b: ["ours"], c: ["theirs"] },
  ],
  [
    "pr-review-drafts.json",
    REMOVES_SHARED,
    {
      [OLD_ID]: { a: ["old"], c: ["old"] },
      [ID]: { a: ["ours"], b: ["ours"] },
    },
    (now: unknown) => ({ ...(now as object), a: undefined }),
    { b: ["ours"], c: ["old"] },
  ],
  [
    "pr-review-drafts.json",
    REMOVES,
    { [OLD_ID]: { a: ["ours"] }, [ID]: { b: ["ours"] } },
    (now: unknown) => ({ ...(now as object), b: undefined }),
    { a: ["ours"] },
  ],
  [
    "jira-links.json",
    ADDS,
    { [OLD_ID]: { projectKey: "SHOP" } },
    () => ({ projectKey: "THEIRS" }),
    { projectKey: "THEIRS" },
  ],
  [
    "jira-links.json",
    REMOVES,
    { [OLD_ID]: { projectKey: "SHOP" }, [ID]: { projectKey: "OWN" } },
    () => undefined,
    undefined,
  ],
])(
  "in %s, what another write between the delete and the read behind it %s",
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
