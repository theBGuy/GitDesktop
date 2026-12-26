import { QueryClient } from "@tanstack/react-query";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { unmockedCommands } from "./setup";

// The real review-notes store and relocate migration, in both modes, over one
// fake file per store name, answered at the IPC layer the store plugin calls. The
// `load` spy is the oracle for which files the plugin opened; `invoke` stands in
// for the Rust commands.
const ID = "C:/repo/.git";
const WT_A = "C:/repo";
const WT_B = "C:/repo-wt";
const OLD = "C:/old";
const SEEDED = { body: "Seeded note", savedAt: "2026-01-01T00:00:00Z" };
const FRESH = { body: "New note", savedAt: "2026-01-02T00:00:00Z" };
const FILE = "review-notes.json";
const COLD_FILE = `coldstart-${FILE}`;
const MISSING = "No such file or directory (os error 2)";
const ZERO_BYTE =
  "Failed to deserialize store. EOF while parsing a value at line 1 column 0";

const h = vi.hoisted(() => ({
  files: new Map<
    string,
    { disk: Record<string, unknown>; memory: Record<string, unknown> }
  >(),
  state: { reloadErrors: [] as string[] },
  load: vi.fn<(path: string) => void>(),
  saves: vi.fn<(path: string) => void>(),
  plugin: vi.fn<(cmd: string) => void>(),
  peek: vi.fn<(path: string) => string | undefined>(),
  invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(),
  rehomeTaskScopes: vi.fn(async (_old: string, _key: string) => undefined),
}));

function file(path: string) {
  let f = h.files.get(path);
  if (f === undefined) {
    f = { disk: {}, memory: {} };
    h.files.set(path, f);
  }
  return f;
}

/** The store plugin's commands over `h.files`, one resource id per load. A load
 *  reads the file into memory; a reload fails with the next queued error. */
function mockStorePlugin() {
  const byRid = new Map<number, string>();
  mockIPC((cmd, payload) => {
    h.plugin(cmd);
    const args = (payload ?? {}) as {
      path?: string;
      rid?: number;
      key?: string;
      value?: unknown;
    };
    if (cmd === "plugin:store|load") {
      const path = args.path ?? "";
      h.load(path);
      file(path).memory = structuredClone(file(path).disk);
      const rid = byRid.size + 1;
      byRid.set(rid, path);
      return rid;
    }
    const path = byRid.get(args.rid ?? -1);
    if (path === undefined) throw new Error(`no store for ${cmd}`);
    const f = file(path);
    const key = args.key ?? "";
    switch (cmd) {
      case "plugin:store|get":
        return [structuredClone(f.memory[key]), key in f.memory];
      case "plugin:store|set":
        f.memory[key] = structuredClone(args.value);
        return null;
      case "plugin:store|delete": {
        const had = key in f.memory;
        delete f.memory[key];
        return had;
      }
      case "plugin:store|length":
        return Object.keys(f.memory).length;
      case "plugin:store|keys":
        return Object.keys(f.memory);
      case "plugin:store|entries":
        return Object.entries(structuredClone(f.memory));
      case "plugin:store|clear":
        f.memory = {};
        return null;
      case "plugin:store|save":
        h.saves(path);
        f.disk = structuredClone(f.memory);
        return null;
      case "plugin:store|reload": {
        const error = h.state.reloadErrors.shift();
        if (error !== undefined) throw new Error(error);
        f.memory = structuredClone(f.disk);
        return null;
      }
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  });
}

vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: (cmd: string, args: unknown) => h.invoke(cmd, args),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async () => ID,
  peekRepoIdentity: (path: string) => h.peek(path),
}));
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/scripts/store", () => ({
  rehomeTaskScopes: h.rehomeTaskScopes,
}));
vi.mock("@/lib/repo-tabs/store", () => ({
  getRepoTabs: () => [],
  repoTabsRead: () => true,
  rehomeRepoTabs: async () => undefined,
}));

const flush = () => new Promise((r) => setTimeout(r, 0));
const commands = () => h.invoke.mock.calls.map(([cmd]) => cmd);
/** The one Rust command in cold-start mode: whether a missing file is really gone. */
const LOOKED_FOR = [
  "app_store_set_aside",
  { store: COLD_FILE, markUnchecked: false },
];
const opened = () => h.load.mock.calls.map(([name]) => name);

/** A fresh module graph (empty queue, unopened store) in the given mode. */
async function session(cold: boolean) {
  vi.resetModules();
  vi.doMock("@/lib/test-mode", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/test-mode")>()),
    COLD_START: cold,
    storeName: (name: string) => (cold ? `coldstart-${name}` : name),
  }));
  const [store, queries, migration] = await Promise.all([
    import("@/lib/review-notes/store"),
    import("@/lib/review-notes/queries"),
    import("@/lib/repo-data-migration"),
  ]);
  return { ...store, ...queries, ...migration };
}

/** Every Rust delete waits for `release(i)`; every other command answers null. */
function holdDeletes() {
  const held: Array<() => void> = [];
  h.invoke.mockImplementation((cmd: string) =>
    cmd === "review_notes_delete_branch"
      ? new Promise<null>((resolve) => held.push(() => resolve(null)))
      : Promise.resolve(null),
  );
  return {
    count: () => held.length,
    release: async (i: number) => {
      held[i]();
      await flush();
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(null);
  h.files.clear();
  h.state.reloadErrors = [];
  h.peek.mockImplementation(() => ID);
  mockStorePlugin();
});

afterEach(() => {
  clearMocks();
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("review-notes store outside cold-start", () => {
  it("reads through the Rust command and never opens the plugin store", async () => {
    const { getReviewNote } = await session(false);
    h.invoke.mockResolvedValue(SEEDED);
    expect(await getReviewNote(WT_A, "feat")).toEqual(SEEDED);
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith(
      "review_notes_get_branch",
      {
        repoPath: WT_A,
        branch: "feat",
      },
    );
    expect(h.load).not.toHaveBeenCalled();
  });

  // Control: restore the pre-delete reload; first failure A1.
  it("deletes through the Rust command with no reload", async () => {
    const { deleteReviewNote } = await session(false);
    await deleteReviewNote(WT_A, "feat");
    // A1
    expect(h.load).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith(
      "review_notes_delete_branch",
      { repoPath: WT_A, branch: "feat" },
    );
  });

  // Control: make the reload open the store; first failure A1.
  it("resolves a reload without touching IPC or the plugin store", async () => {
    const { reloadReviewNotes } = await session(false);
    await reloadReviewNotes();
    // A1
    expect(h.load).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  // Control: read outside `serialize`; first failure A1.
  it("reads only after a delete queued from another checkout settled", async () => {
    const { deleteReviewNote, getReviewNote } = await session(false);
    const deletes = holdDeletes();
    const deleted = deleteReviewNote(WT_A, "feat");
    const read = getReviewNote(WT_B, "feat");
    await flush();
    // A1
    expect(commands()).toEqual(["review_notes_delete_branch"]);
    await deletes.release(0);
    await deleted;
    expect(await read).toBeNull();
    expect(commands()).toEqual([
      "review_notes_delete_branch",
      "review_notes_get_branch",
    ]);
  });

  // Control: drop the pre-queue identity await; first failure A1.
  it("reads after both of two back-to-back consumes around it", async () => {
    const { consumeReviewNote, getReviewNote } = await session(false);
    const client = new QueryClient();
    const deletes = holdDeletes();
    consumeReviewNote(client, WT_A, "feat");
    const read = getReviewNote(WT_A, "feat");
    consumeReviewNote(client, WT_A, "feat");
    await flush();
    await deletes.release(0);
    // A1
    expect(commands()).toEqual([
      "review_notes_delete_branch",
      "review_notes_delete_branch",
    ]);
    await deletes.release(1);
    expect(await read).toBeNull();
    expect(commands()).toEqual([
      "review_notes_delete_branch",
      "review_notes_delete_branch",
      "review_notes_get_branch",
    ]);
  });

  // Control: catch the read and answer null; first failure A1.
  it("rejects a failed read with the command's error and keeps the queue", async () => {
    const { getReviewNote } = await session(false);
    const wire = {
      kind: "command",
      message:
        "review-notes store at C:/data/review-notes.json is not valid JSON: EOF while parsing a value at line 1 column 0",
    };
    h.invoke.mockRejectedValueOnce(wire);
    // A1
    await expect(getReviewNote(WT_A, "feat")).rejects.toBe(wire);
    h.invoke.mockResolvedValueOnce(FRESH);
    expect(await getReviewNote(WT_B, "feat")).toEqual(FRESH);
  });
});

describe("review-notes store in cold-start mode", () => {
  // Control: drop the cold arm of the read; first failure A1.
  it("reads the aliased file through the plugin store", async () => {
    file(COLD_FILE).disk = { [ID]: { feat: SEEDED } };
    const { getReviewNote } = await session(true);
    const note = await getReviewNote(WT_B, "feat");
    // A1
    expect(h.invoke).not.toHaveBeenCalled();
    expect(note).toEqual(SEEDED);
    expect(opened()).toEqual([COLD_FILE]);
  });

  // Control: drop the cold delete's reload; first failure A1.
  it.each([
    ["missing", [MISSING, MISSING], [LOOKED_FOR]],
    ["zero-byte", [ZERO_BYTE], []],
  ])("deletes over a tolerated %s file", async (_kind, messages, asked) => {
    file(COLD_FILE).disk = { [ID]: { feat: SEEDED, other: FRESH } };
    const { deleteReviewNote, getReviewNote } = await session(true);
    // Opened and read first, so the delete's own reload is the only one.
    expect(await getReviewNote(WT_A, "feat")).toEqual(SEEDED);
    h.plugin.mockClear();
    h.state.reloadErrors = [...messages];
    await deleteReviewNote(WT_A, "feat");
    const cmds = h.plugin.mock.calls.map(([cmd]) => cmd);
    // A1
    expect(cmds).toContain("plugin:store|reload");
    expect(cmds.indexOf("plugin:store|reload")).toBeLessThan(
      cmds.indexOf("plugin:store|save"),
    );
    expect(h.state.reloadErrors).toEqual([]);
    expect(h.invoke.mock.calls).toEqual(asked);
    expect(file(COLD_FILE).disk).toEqual({ [ID]: { other: FRESH } });
    expect(opened()).toEqual([COLD_FILE]);
  });

  // Control: swallow every cold reload failure; first failure A1.
  it("rejects a delete whose reload fails otherwise, writing nothing", async () => {
    file(COLD_FILE).disk = { [ID]: { feat: SEEDED } };
    const { deleteReviewNote } = await session(true);
    h.state.reloadErrors = ["sharing violation"];
    // A1
    await expect(deleteReviewNote(WT_A, "feat")).rejects.toThrow(
      "sharing violation",
    );
    expect(h.saves).not.toHaveBeenCalled();
    expect(file(COLD_FILE).disk).toEqual({ [ID]: { feat: SEEDED } });
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("reloads the aliased file, rejecting a failure it does not tolerate", async () => {
    file(COLD_FILE).disk = { [ID]: { feat: SEEDED } };
    const { getReviewNote, reloadReviewNotes } = await session(true);
    expect(await getReviewNote(WT_A, "feat")).toEqual(SEEDED);
    file(COLD_FILE).disk = { [ID]: { feat: FRESH } };
    await reloadReviewNotes();
    expect(await getReviewNote(WT_A, "feat")).toEqual(FRESH);
    h.state.reloadErrors = ["sharing violation"];
    await expect(reloadReviewNotes()).rejects.toThrow("sharing violation");
    h.state.reloadErrors = [MISSING, MISSING];
    await reloadReviewNotes();
    expect(await getReviewNote(WT_A, "feat")).toEqual(FRESH);
    expect(h.invoke.mock.calls).toEqual([LOOKED_FOR]);
    expect(opened()).toEqual([COLD_FILE]);
  });
});

describe("relocate migration of review notes", () => {
  // Control: put review-notes.json back in IDENTITY_STORES; first failure A1.
  it("asks Rust to re-home them outside cold-start and opens no plugin copy", async () => {
    file("plans.json").disk = { plans: [{ id: "p1", repoPath: OLD }] };
    const { migrateRepoData } = await session(false);
    h.invoke.mockRejectedValue({ kind: "io", message: "denied" });
    await migrateRepoData(OLD, WT_A);
    // A1
    expect(opened()).not.toContain(FILE);
    // Both rounds: a file that was held can be read by the second.
    const ask = [
      "review_notes_relocate",
      { oldPath: OLD, newPath: WT_A, newKey: ID },
    ];
    expect(h.invoke.mock.calls).toEqual([ask, ask]);
    // A rejected relocate leaves the later stores to migrate.
    expect(file("plans.json").disk).toEqual({
      plans: [{ id: "p1", repoPath: WT_A }],
    });
    expect(h.rehomeTaskScopes).toHaveBeenCalledWith(OLD, ID);
  });

  // Controls: always send the peek, first failure A1 (both cases); always send
  // null, first failure A1 of the test above.
  it.each([
    ["never resolved", undefined],
    ["memoized as its raw path", WT_A],
  ])("lets Rust resolve a new path %s", async (_kind, memo) => {
    h.peek.mockImplementation(() => memo);
    const { migrateRepoData } = await session(false);
    await migrateRepoData(OLD, WT_A);
    // A1
    expect(h.invoke).toHaveBeenCalledWith("review_notes_relocate", {
      oldPath: OLD,
      newPath: WT_A,
      newKey: null,
    });
  });

  // Control: drop the migration's cold arm; first failure A1.
  it("walks the aliased file through the plugin store in cold-start mode", async () => {
    file(COLD_FILE).disk = {
      [`${OLD}/.git`]: { feat: SEEDED, gone: SEEDED },
      [ID]: { feat: FRESH },
      "C:/elsewhere/.git": { feat: SEEDED },
    };
    const { migrateRepoData } = await session(true);
    await migrateRepoData(OLD, WT_A);
    // A1
    expect(h.invoke).not.toHaveBeenCalled();
    expect(file(COLD_FILE).disk).toEqual({
      [ID]: { feat: FRESH, gone: SEEDED },
      "C:/elsewhere/.git": { feat: SEEDED },
    });
    expect(opened()).toContain(COLD_FILE);
    expect(opened()).not.toContain(FILE);
  });
});
