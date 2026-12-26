// A submitted review's clear removes only the drafts it sent, matched on id AND
// body. The real drafts store runs over one fake file, answered at the IPC layer
// the store plugin calls.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  clearSentDrafts,
  listDrafts,
  type ReviewDraft,
  type SentReviewDraft,
  updateDraft,
  useClearReviewDrafts,
} from "@/lib/pulls/review-drafts";
import { unmockedCommands } from "./setup";

const REPO = "C:/repos/review";
// Used by the checkout-path fold test only: the fold runs once per path per file.
const PATH_KEYED_REPO = "C:/repos/review-path-keyed";
const ID = "C:/repos/review/.git";
const FILE = "pr-review-drafts.json";

const D1: ReviewDraft = {
  id: "d1",
  path: "src/a.ts",
  line: 3,
  side: "new",
  body: "Rename this.",
  createdAt: "2026-11-01T00:00:00Z",
};
const D2: ReviewDraft = {
  id: "d2",
  path: "src/b.ts",
  line: 9,
  side: "new",
  body: "Added after the press.",
  createdAt: "2026-11-01T00:05:00Z",
};
const EDITED = "Rename this, and its callers.";
const sentOf = (d: ReviewDraft): SentReviewDraft => ({
  id: d.id,
  body: d.body,
});

// One fake file per store name. The resource map outlives each test because the
// store module memoizes its opened store for the whole file.
const h = vi.hoisted(() => ({
  files: new Map<
    string,
    { disk: Record<string, unknown>; memory: Record<string, unknown> }
  >(),
  byRid: new Map<number, string>(),
  commands: [] as string[],
  saveGate: null as null | {
    reached: boolean;
    release: () => void;
    open: Promise<void>;
  },
  // Every gate armed in the current test, reached or not, for afterEach to release.
  armedReleases: [] as Array<() => void>,
}));

function file(path: string) {
  let f = h.files.get(path);
  if (f === undefined) {
    f = { disk: {}, memory: {} };
    h.files.set(path, f);
  }
  return f;
}

/** Holds the next `plugin:store|save` until `release`; later saves pass. */
function armSaveGate() {
  let release: () => void = () => undefined;
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gate = { reached: false, release: () => release(), open };
  h.saveGate = gate;
  h.armedReleases.push(gate.release);
  return gate;
}

/** The store plugin's commands over `h.files`, one resource id per load. */
function mockStorePlugin() {
  mockIPC(async (cmd, payload) => {
    h.commands.push(cmd);
    const args = (payload ?? {}) as {
      path?: string;
      rid?: number;
      key?: string;
      value?: unknown;
    };
    if (cmd === "plugin:store|load") {
      const path = args.path ?? "";
      file(path).memory = structuredClone(file(path).disk);
      const rid = h.byRid.size + 1;
      h.byRid.set(rid, path);
      return rid;
    }
    const path = h.byRid.get(args.rid ?? -1);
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
      case "plugin:store|save": {
        const gate = h.saveGate;
        if (gate !== null) {
          h.saveGate = null;
          gate.reached = true;
          await gate.open;
        }
        f.disk = structuredClone(f.memory);
        return null;
      }
      case "plugin:store|reload":
        f.memory = structuredClone(f.disk);
        return null;
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  });
}

vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async () => ID,
  repoIdentityStrict: async () => ID,
}));
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (_file: string, fn: () => Promise<unknown>) => fn(),
}));

/** Seeds disk and memory alike: the opened store is never re-loaded in a file. */
function seed(data: Record<string, unknown>) {
  h.files.set(FILE, {
    disk: structuredClone(data),
    memory: structuredClone(data),
  });
}

const disk = () => file(FILE).disk;
const repoOnDisk = () => disk()[ID] as Record<string, ReviewDraft[]>;

/** Lets every pending task run, so an unqueued writer would reach its save. */
async function flushTasks(n = 5) {
  for (let i = 0; i < n; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

beforeEach(() => {
  h.files.clear();
  h.commands.length = 0;
  h.saveGate = null;
  seed({ [ID]: { "origin#7": [D1, D2] } });
  mockStorePlugin();
});

afterEach(() => {
  // A failed assertion must not leave the store's queue waiting on a held save.
  for (const release of h.armedReleases) release();
  h.armedReleases.length = 0;
  h.saveGate = null;
  clearMocks();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("clearSentDrafts", () => {
  it("keeps a draft that was never sent", async () => {
    await clearSentDrafts(REPO, "origin", 7, [sentOf(D1)]);
    expect(repoOnDisk()).toEqual({ "origin#7": [D2] });
  });

  it("keeps a sent draft whose body changed, with the new body", async () => {
    seed({ [ID]: { "origin#7": [{ ...D1, body: EDITED }, D2] } });
    await clearSentDrafts(REPO, "origin", 7, [sentOf(D1), sentOf(D2)]);
    expect(repoOnDisk()).toEqual({ "origin#7": [{ ...D1, body: EDITED }] });
  });

  it("keeps a different draft with the same body as a sent one", async () => {
    const twin: ReviewDraft = { ...D2, body: D1.body };
    seed({ [ID]: { "origin#7": [D1, twin] } });
    await clearSentDrafts(REPO, "origin", 7, [sentOf(D1)]);
    expect(repoOnDisk()).toEqual({ "origin#7": [twin] });
  });

  it("deletes the pull request's key when everything was sent", async () => {
    seed({ [ID]: { "origin#7": [D1, D2], "origin#8": [D1] } });
    await clearSentDrafts(REPO, "origin", 7, [sentOf(D1), sentOf(D2)]);
    expect(repoOnDisk()).toEqual({ "origin#8": [D1] });
    expect(await listDrafts(REPO, "origin", 7)).toEqual([]);
  });

  it("leaves the other lens's key and the bare-number key alone on an upstream clear", async () => {
    seed({
      [ID]: { "origin#7": [D1], "7": [D2], "upstream#7": [D1, D2] },
    });
    await clearSentDrafts(REPO, "upstream", 7, [sentOf(D1)]);
    expect(repoOnDisk()).toEqual({
      "origin#7": [D1],
      "7": [D2],
      "upstream#7": [D2],
    });
  });

  it("folds the pre-lens bare-number key on an origin clear", async () => {
    seed({ [ID]: { "7": [D1], "origin#7": [D2] } });
    await clearSentDrafts(REPO, "origin", 7, [sentOf(D1)]);
    expect(repoOnDisk()).toEqual({ "origin#7": [D2] });

    seed({ [ID]: { "7": [D1] } });
    await clearSentDrafts(REPO, "origin", 7, [sentOf(D1)]);
    expect(repoOnDisk()).toEqual({});
    expect(await listDrafts(REPO, "origin", 7)).toEqual([]);
  });

  it("compares against the store as reloaded, not a stale memory copy", async () => {
    // Opens the store first, so its memory copy is the seed however the file runs.
    await listDrafts(REPO, "origin", 7);
    // Another window saved an edit of d1 and a new draft; memory still holds the seed.
    file(FILE).disk = {
      [ID]: { "origin#7": [{ ...D1, body: EDITED }, D2] },
    };
    await clearSentDrafts(REPO, "origin", 7, [sentOf(D1), sentOf(D2)]);
    expect(repoOnDisk()).toEqual({ "origin#7": [{ ...D1, body: EDITED }] });
  });

  it("writes nothing when no stored draft matches", async () => {
    seed({ [ID]: { "origin#7": [{ ...D1, body: EDITED }] } });
    await clearSentDrafts(REPO, "origin", 7, [sentOf(D1)]);
    expect(h.commands).toContain("plugin:store|reload");
    expect(h.commands).toContain("plugin:store|get");
    expect(h.commands).not.toContain("plugin:store|set");
    expect(h.commands).not.toContain("plugin:store|save");
    expect(repoOnDisk()).toEqual({ "origin#7": [{ ...D1, body: EDITED }] });
  });

  it("leaves an unmatched bare-number key unfolded on disk", async () => {
    seed({ [ID]: { "7": [{ ...D1, body: EDITED }] } });
    await clearSentDrafts(REPO, "origin", 7, [sentOf(D1)]);
    expect(h.commands).not.toContain("plugin:store|save");
    expect(repoOnDisk()).toEqual({ "7": [{ ...D1, body: EDITED }] });
    expect(await listDrafts(REPO, "origin", 7)).toEqual([
      { ...D1, body: EDITED },
    ]);
  });

  it("makes no store call when nothing was sent", async () => {
    await clearSentDrafts(REPO, "origin", 7, []);
    expect(h.commands).toEqual([]);
    expect(repoOnDisk()).toEqual({ "origin#7": [D1, D2] });
  });

  it("folds a checkout-path key onto the identity key", async () => {
    seed({ [PATH_KEYED_REPO]: { "origin#7": [D1, D2] } });
    await clearSentDrafts(PATH_KEYED_REPO, "origin", 7, [sentOf(D1)]);
    expect(disk()).toEqual({ [ID]: { "origin#7": [D2] } });
  });

  it("runs after a write queued before it", async () => {
    seed({ [ID]: { "origin#7": [D1] } });
    const gate = armSaveGate();
    const update = updateDraft(REPO, "origin", 7, "d1", EDITED);
    // The clear starts once the edit sits in memory, held at its save: started
    // together, an unqueued clear reloads before the edit's set and then reads it.
    await waitFor(() => expect(gate.reached).toBe(true));
    const clear = clearSentDrafts(REPO, "origin", 7, [sentOf(D1)]);
    // An unqueued clear would reload the pre-edit disk and save its result here.
    await flushTasks();
    gate.release();
    await Promise.all([update, clear]);
    expect(repoOnDisk()).toEqual({ "origin#7": [{ ...D1, body: EDITED }] });
  });

  // Unreachable in the app (every add mints a fresh uuid); pinned as the rule decides it.
  it("clears a draft removed and re-added with the same id and body", async () => {
    seed({ [ID]: { "origin#7": [D2, { ...D1 }] } });
    await clearSentDrafts(REPO, "origin", 7, [sentOf(D1)]);
    expect(repoOnDisk()).toEqual({ "origin#7": [D2] });
  });
});

describe("useClearReviewDrafts", () => {
  function hook() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return renderHook(
      () => useClearReviewDrafts(REPO, "origin", { silent: true }),
      { wrapper },
    );
  }

  it("clears the whole list when no sent set is given", async () => {
    const { result } = hook();
    await act(() => result.current.mutateAsync({ number: 7 }));
    expect(repoOnDisk()).toEqual({});
  });

  it("clears only the sent drafts when a sent set is given", async () => {
    const { result } = hook();
    await act(() => result.current.mutateAsync({ number: 7, sent: [D1] }));
    expect(repoOnDisk()).toEqual({ "origin#7": [D2] });
  });
});
