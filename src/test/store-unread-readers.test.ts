// What runs without a form over a store whose file is held: a review goes on without its
// optional context, an automation keeps its head for later, a relocate tries again.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AutomationEvent } from "@/lib/automations/runner";
import type { ExternalReviewsOut } from "@/lib/git/types";
import { putFile, putSettings, resetDisk } from "./fixtures/settings-disk";

const REPO = "C:/repos/shop";
const ID = `${REPO}/.git`;
const h = vi.hoisted(() => ({
  invoked: [] as string[],
  distill: vi.fn(),
  relocateNotes: vi.fn(async () => undefined),
  failed: vi.fn(),
  /** A migration waits here for the store's lock. */
  gate: null as Promise<void> | null,
}));
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (_file: string, fn: () => Promise<unknown>) => {
    await h.gate;
    return fn();
  },
}));
vi.mock("@/lib/tauri/invoke", async (original) => {
  const real = await original<typeof import("@/lib/tauri/invoke")>();
  return (await import("./fixtures/settings-disk")).withStoreStep({
    ...real,
    invoke: (async (command: string, args: { repoPath?: string }) => {
      h.invoked.push(command);
      if (command === "git_repo_identity") return `${args.repoPath}/.git`;
      // Another window has the run, so no review starts.
      if (command === "claim_automation_run") return false;
      if (command === "review_notes_relocate") return h.relocateNotes();
      throw new Error(`unexpected ${command}`);
    }) as typeof real.invoke,
  });
});
vi.mock("@/lib/ai/own-distill", () => ({ distillOwnComments: h.distill }));
vi.mock("@/lib/toast", async (original) => ({
  ...(await original<object>()),
  toastComposedError: h.failed,
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<object>()),
  gitBranchTips: async () => ({ topic: "a".repeat(40) }),
}));

/** The plugin has one resource per file, so closing one handle closes every handle on that
 *  file. Called once the modules are loaded, since the disk installs its own half then. */
function shareHandles() {
  const internals = (
    window as unknown as {
      __TAURI_INTERNALS__: {
        invoke: (command: string, args?: unknown) => Promise<unknown>;
      };
    }
  ).__TAURI_INTERNALS__;
  const plugin = internals.invoke;
  const paths = new Map<number, string>();
  internals.invoke = async (command, args) => {
    const { rid = -1, path = "" } = args as { rid?: number; path?: string };
    if (command === "plugin:store|load") {
      const opened = (await plugin(command, args)) as number;
      paths.set(opened, path);
      return opened;
    }
    const of = paths.get(rid);
    if (of === undefined) throw `The resource id ${rid} is invalid.`;
    if (command === "plugin:resources|close")
      for (const [one, its] of paths) if (its === of) paths.delete(one);
    if (command === "plugin:store|keys") {
      const entries = await plugin("plugin:store|entries", args);
      return (entries as [string, unknown][]).map(([key]) => key);
    }
    return plugin(command, args);
  };
}

const RULES = {
  config: {
    schemaVersion: 2,
    lifecycles: {
      "pr-sync": { actions: { general: { enabled: true } } },
      "pr-open": { actions: { general: { enabled: true } } },
    },
  },
};
const claims = () =>
  h.invoked.filter((command) => command === "claim_automation_run").length;
/** Longer than an open takes to give up on a held file, on an idle machine. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 400));

// Each case loads the runner and its imports afresh.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  resetDisk();
  vi.resetModules();
  vi.clearAllMocks();
  h.invoked.length = 0;
  h.gate = null;
  putSettings({});
});

afterEach(() => {
  vi.useRealTimers();
});

it("a review goes on without the findings before it", async () => {
  const stored = {
    kind: "remote",
    ref: "7",
    mode: "general",
    text: "Old finding",
    finishedAt: 5,
    headSha: "abc",
  };
  const file = putFile("pr-reviews.json", JSON.stringify({ [ID]: [stored] }));
  file.isLocked = true;
  const { resolvePriorContext } = await import("@/lib/ai/prior-context");
  const read = () =>
    resolvePriorContext(REPO, "origin", "remote", "7", "general", "abc", []);
  expect(await read()).toEqual({});
  file.isLocked = false;
  expect(await read()).toMatchObject({ priorFindings: "Old finding" });
});

it("a digest that can't be read is no failed distill, and none is paid for", async () => {
  const file = putFile("own-comments-digest.json", null);
  const comment = (body: string) => ({
    kind: "comment",
    author: "me",
    isBot: false,
    body: `${body.repeat(3_000)}\n\nhttps://gitdesktop.app`,
    path: "",
    line: 0,
    createdAt: "2026-12-01T00:00:00Z",
  });
  const reviews = async () =>
    ({
      items: [comment("a "), comment("b ")],
      itemsTruncated: false,
    }) as unknown as ExternalReviewsOut;
  const start = async () => {
    vi.resetModules();
    const { resolveOwnCommentsContext } = await import("@/lib/ai/own-context");
    return () =>
      resolveOwnCommentsContext(REPO, "origin", "remote", "7", "github", {
        distill: true,
        ownBudgetChars: 2_000,
        reviews,
      });
  };
  h.distill.mockResolvedValueOnce("The ledger");
  expect(await (await start())()).toMatchObject({ ownItems: ["The ledger"] });
  await vi.waitFor(() => expect(file.text).toContain("The ledger"));
  const stored = file.text;

  const read = await start();
  file.isLocked = true;
  file.isOpen = false;
  const raw = await read();
  expect(raw.ownDistilled).toBeUndefined();
  expect(raw.ownItems?.join()).toContain("a a a");
  file.isLocked = false;
  await settled();
  expect(file.text).toBe(stored);
  expect(await read()).toMatchObject({ ownItems: ["The ledger"] });
  expect(h.distill).toHaveBeenCalledTimes(1);
});

it("a head that the pollers saw while the rules were held is looked at again", async () => {
  const rules = putFile("automations.json", JSON.stringify(RULES));
  const history = putFile("automation-history.json", null);
  rules.isLocked = true;
  const { maybeFireSync, maybeCatchUpMissedOpen } = await import(
    "@/lib/automations/sync"
  );
  const pr = {
    ref: "7",
    currentHeadSha: "b".repeat(40),
    base: "main",
    head: "topic",
    title: "T",
  };
  const poll = () => {
    maybeFireSync({
      ...pr,
      repoPath: REPO,
      kind: "remote",
      body: "",
      commitSubjects: [],
    });
    maybeCatchUpMissedOpen(
      REPO,
      [
        {
          ...pr,
          author: "me",
          createdAt: new Date().toISOString(),
          isDraft: false,
        },
      ],
      "me",
      false,
    );
  };
  poll();
  await settled();
  poll();
  await settled();
  expect(claims()).toBe(0);
  expect(history.text).toBeNull();

  rules.isLocked = false;
  await vi.waitFor(
    () => {
      poll();
      expect(claims()).toBe(1);
      // The sync's own answer for a pull request that has no review yet.
      expect(history.text).toContain("needs-first-review");
    },
    { timeout: 10_000, interval: 100 },
  );
  // Looked at now, so it is spent.
  poll();
  await settled();
  expect(claims()).toBe(1);
});

it("Re-run and Run now say that the rules couldn't be read", async () => {
  const rules = putFile("automations.json", JSON.stringify(RULES));
  putFile(
    "local-prs.json",
    JSON.stringify({
      [ID]: [{ id: "p1", head: "topic", base: "main", status: "open" }],
    }),
  );
  const { rerunAutomation, runAutomationNow } = await import(
    "@/lib/automations/runner"
  );
  const { useConfirm } = await import("@/lib/stores/confirm");
  const commit: AutomationEvent = {
    kind: "commit",
    repoPath: REPO,
    hash: "abcdef1234567",
    title: "t",
    branch: "main",
  };
  rules.isLocked = true;
  rerunAutomation(commit, "general", "stale");
  await vi.waitFor(() => expect(h.failed).toHaveBeenCalledTimes(1));
  const [{ title, errors }] = h.failed.mock.calls[0];
  expect(title).toMatch(/^Couldn't re-run the review: /);
  expect(errors).toEqual([expect.stringContaining("os error 32")]);

  // Held only once the user was asked.
  rules.isLocked = false;
  runAutomationNow(REPO, { kind: "local", id: "p1" });
  await vi.waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
  rules.isLocked = true;
  useConfirm.getState().request?.resolve(true, false);
  await vi.waitFor(() => expect(h.failed).toHaveBeenCalledTimes(2));
  expect(claims()).toBe(0);
});

it("a choice isn't saved over a file that is out of reach", async () => {
  const lenses = JSON.stringify({ "C:/repos/other/.git": "upstream" });
  const file = putFile("repo-lens.json", lenses);
  const { loadRepoLens, saveRepoLens } = await import("@/lib/repo-lens/store");
  const fails = async () => {
    file.isAway = true;
    await expect(saveRepoLens(REPO, "upstream")).rejects.toMatchObject({
      kind: "command",
    });
    file.isAway = false;
    expect(file.writes).toEqual([]);
    expect(file.text).toBe(lenses);
  };
  await fails();
  // And with the store open.
  expect(await loadRepoLens(REPO)).toBe("origin");
  await fails();
  await saveRepoLens(REPO, "upstream");
  expect(JSON.parse(file.text ?? "")).toEqual({
    ...JSON.parse(lenses),
    [ID]: "upstream",
  });
});

it("a relocate tries the tasks again when their file was out of reach", async () => {
  const OLD = "C:/repos/old";
  const task = { id: "t", interpreter: "bash", scope: `${OLD}/.git` };
  const file = putFile(
    "scripts.json",
    JSON.stringify({ config: { tasks: [task] } }),
  );
  file.isAway = true;
  const { migrateRepoData } = await import("@/lib/repo-data-migration");
  shareHandles();
  const moving = migrateRepoData(OLD, REPO);
  await vi.waitFor(() => expect(file.reads).toBeGreaterThanOrEqual(3));
  await vi.waitFor(() => expect(file.isOpen).toBe(false));
  file.isAway = false;
  await moving;
  expect(JSON.parse(file.text ?? "").config.tasks).toMatchObject([
    { id: "t", scope: ID },
  ]);
});

it("a relocate moves the records though another open closed its store", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const OLD = "C:/repos/old";
  const prs = putFile(
    "local-prs.json",
    JSON.stringify({ [`${OLD}/.git`]: [{ id: "p1" }] }),
  );
  prs.isLocked = true;
  const { listLocalPrs } = await import("@/lib/pulls/local");
  const { migrateRepoData } = await import("@/lib/repo-data-migration");
  shareHandles();
  const opening = listLocalPrs(REPO).catch(() => "failed");
  let lockFreed = () => undefined as void;
  h.gate = new Promise((resolve) => {
    lockFreed = resolve;
  });
  const moving = migrateRepoData(OLD, REPO);
  expect(await opening).toBe("failed");
  prs.isLocked = false;
  lockFreed();
  await moving;
  expect(JSON.parse(prs.text ?? "")).toEqual({ [ID]: [{ id: "p1" }] });
});

it("a relocate waits once for all the held files, and not for a damaged or missing one", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const OLD = "C:/repos/old";
  const HELD = ["local-prs", "local-issues", "jira-links", "last-checkout"];
  const held = HELD.map((name) =>
    putFile(
      `${name}.json`,
      JSON.stringify({ [`${OLD}/.git`]: [{ id: name }] }),
    ),
  );
  const damaged = putFile("pr-reviews.json", "{");
  const { migrateRepoData } = await import("@/lib/repo-data-migration");
  shareHandles();
  vi.useFakeTimers();
  const migrated = async () => {
    const done = vi.fn();
    void migrateRepoData(OLD, REPO).then(done);
    await vi.advanceTimersByTimeAsync(0);
    return done;
  };
  for (const file of held) file.isLocked = true;
  h.relocateNotes.mockRejectedValueOnce({ kind: "io", message: "held" });
  const done = await migrated();
  // The opens of the two queued stores pause for 150 ms each ahead of the one wait for all.
  await vi.advanceTimersByTimeAsync(599);
  expect(done).not.toHaveBeenCalled();
  for (const file of held) file.isLocked = false;
  await vi.advanceTimersByTimeAsync(1);
  expect(done).toHaveBeenCalled();
  held.forEach((file, i) => {
    expect(JSON.parse(file.text ?? "")).toEqual({ [ID]: [{ id: HELD[i] }] });
  });
  expect(h.relocateNotes).toHaveBeenCalledTimes(2);
  // Its open and one re-read, in the first round only.
  expect(damaged.reads).toBe(2);
  // With none held there is nothing to wait for.
  expect(await migrated()).toHaveBeenCalled();
});
