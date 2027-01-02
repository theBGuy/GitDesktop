// A store whose file is held at its first read: nobody takes that for an answer, the next
// read answers what is stored, and the file keeps everything.
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  disk,
  putFile,
  putSettings,
  resetDisk,
} from "./fixtures/settings-disk";

vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
const REPO = "C:/repos/shop";
const ID = `${REPO}/.git`;
vi.mock("@/lib/tauri/invoke", async (original) => {
  const real = await original<typeof import("@/lib/tauri/invoke")>();
  return (await import("./fixtures/settings-disk")).withStoreStep({
    ...real,
    invoke: (async (command: string) => {
      if (command === "git_repo_identity") return `${REPO}/.git`;
      throw new Error(`unexpected ${command}`);
    }) as typeof real.invoke,
  });
});
const h = vi.hoisted(() => ({ init: vi.fn(), info: vi.fn() }));
vi.mock("posthog-js", () => ({ default: { init: h.init } }));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    info: h.info,
    warning: vi.fn(),
  }),
}));

const entry = {
  id: "e1",
  ts: "2026-12-01T00:00:00Z",
  trigger: "pr-sync",
  targetKind: "remote",
  ref: "7",
  title: "Kept",
  headSha: "abc",
  outcomes: [{ action: "general", code: "delivered" }],
};
const review = { id: "r1", kind: "remote", ref: "7", mode: "general" };
const digest = { key: "origin#remote#7", fingerprint: "f", ledger: "kept" };
const branch = {
  id: "b1",
  name: "topic",
  tip: "a".repeat(40),
  deletedAt: 1,
  keptLocal: false,
  upstream: null,
  session: null,
};
const tab = { identity: ID, path: REPO, name: "shop" };
const checkout = { path: REPO, mainPath: REPO, at: 5 };
const link = { siteHost: "a.example", projectKey: "P", projectName: "Shop" };
const note = { body: "Look here", updatedAt: "2026-12-01T00:00:00Z" };
const result = {
  id: "a1",
  text: "Fine",
  subject: "s",
  createdAt: "2026-12-01T00:00:00Z",
  hash: "abc",
};
const inboxRow = {
  id: "n1",
  kind: "pr-opened",
  tone: "info",
  title: "Kept",
  repoPath: REPO,
  repoName: "shop",
  ts: 1,
  read: false,
};
const cell = { actions: { general: { enabled: true } } };

interface Row {
  file: string;
  /** What the file holds. */
  stored: Record<string, unknown>;
  /** Reads it as the app does; a rejection is a failed read. */
  read: () => Promise<unknown>;
  /** Part of what the read answers once the file is free. */
  answer: unknown;
  /** What it answers for the held file instead of failing. */
  held?: unknown;
}

const none = (): never => {
  throw new Error("nothing was read");
};

/** By module. A store that isn't in here fails the last test. */
const STORES: Record<string, Row> = {
  "src/features/agent/agentNumber.ts": {
    file: "agent-numbers.json",
    stored: { numbers: { s1: 4 }, counter: 5 },
    read: async () => {
      const { useAgentNumbers } = await import("@/features/agent/agentNumber");
      await useAgentNumbers.getState().hydrate();
      useAgentNumbers.getState().ensure(["s1", "s2"]);
      return useAgentNumbers.getState().numbers;
    },
    answer: { s1: 4, s2: 5 },
  },
  "src/lib/ai/own-digest-store.ts": {
    file: "own-comments-digest.json",
    stored: { [ID]: { [digest.key]: digest } },
    read: async () =>
      (await import("@/lib/ai/own-digest-store")).getDigest(
        REPO,
        "origin",
        "remote",
        "7",
      ),
    answer: digest,
  },
  "src/lib/analytics/posthog.ts": {
    file: "analytics.json",
    stored: { distinct_id: "me" },
    read: async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { initAnalytics } = await import("@/lib/analytics/posthog");
      await initAnalytics(true, false);
      const [, options] = h.init.mock.calls.at(-1) ?? none();
      return options;
    },
    answer: { bootstrap: { distinctID: "me" } },
  },
  "src/lib/automations/dismissals.ts": {
    file: "automation-dismissals.json",
    stored: { [ID]: { "origin#remote#7#general": "abc" } },
    read: async () =>
      (await import("@/lib/automations/dismissals")).getDismissedHeadMap(
        REPO,
        "origin",
        "remote",
        "7",
      ),
    answer: { general: "abc" },
  },
  "src/lib/automations/history.ts": {
    file: "automation-history.json",
    stored: { [ID]: [entry] },
    read: async () =>
      (await import("@/lib/automations/history")).listAutomationHistory(REPO),
    answer: [entry],
  },
  "src/lib/automations/results.ts": {
    file: "automation-results.json",
    stored: { [ID]: [result] },
    read: async () => {
      const { openAutomationResult, useAutomationResults } = await import(
        "@/lib/automations/results"
      );
      await openAutomationResult(REPO, result.id);
      // Never "no longer available" for one that is only out of reach.
      expect(h.info).not.toHaveBeenCalled();
      if (useAutomationResults.getState().openId === null) none();
      return useAutomationResults.getState().results;
    },
    answer: [result],
  },
  "src/lib/automations/store.ts": {
    file: "automations.json",
    stored: { config: { schemaVersion: 2, lifecycles: { commit: cell } } },
    read: async () =>
      (await import("@/lib/automations/store")).loadAutomations(),
    answer: { lifecycles: { commit: cell } },
  },
  "src/lib/branch-rules/store.ts": {
    file: "branch-rules.json",
    stored: { [ID]: { promotionBranches: ["staging"] } },
    read: async () =>
      (await import("@/lib/branch-rules/store")).loadBranchRules(REPO),
    answer: { promotionBranches: ["staging"] },
  },
  "src/lib/commit-options/store.ts": {
    file: "commit-options.json",
    stored: { [ID]: { signoff: true, pushAfterCommit: false } },
    read: async () =>
      (await import("@/lib/commit-options/store")).loadCommitOptions(REPO),
    answer: { signoff: true, pushAfterCommit: false },
  },
  "src/lib/conversation-filters/store.ts": {
    file: "conversation-filters.json",
    stored: { [ID]: { issues: { assignedToMe: true } } },
    read: async () =>
      (
        await import("@/lib/conversation-filters/store")
      ).loadConversationFilterPrefs(REPO),
    answer: { issues: { assignedToMe: true } },
  },
  "src/lib/deleted-branches/store.ts": {
    file: "deleted-branches.json",
    stored: { [ID]: [branch] },
    read: async () =>
      (await import("@/lib/deleted-branches/store")).loadDeletedBranches(ID),
    answer: [branch],
  },
  "src/lib/issues/local.ts": {
    file: "local-issues.json",
    stored: { [ID]: [{ id: "i1" }] },
    read: async () =>
      (await import("@/lib/issues/local")).listLocalIssues(REPO),
    answer: [{ id: "i1" }],
  },
  "src/lib/jira/store.ts": {
    file: "jira-links.json",
    stored: { [ID]: link },
    read: async () => (await import("@/lib/jira/store")).getJiraLink(REPO),
    answer: link,
  },
  "src/lib/last-checkout/store.ts": {
    file: "last-checkout.json",
    stored: { [ID]: checkout },
    read: async () => {
      const store = await import("@/lib/last-checkout/store");
      if (!(await store.prewarmLastCheckout())) none();
      return store.getLastCheckoutSnapshot();
    },
    answer: [{ identity: ID, ...checkout }],
  },
  "src/lib/notifications/overrides.ts": {
    file: "notification-overrides.json",
    stored: { overrides: { [ID]: { muted: true } } },
    read: async () =>
      (
        await import("@/lib/notifications/overrides")
      ).loadNotificationOverrides(),
    answer: { [ID]: { muted: true } },
  },
  "src/lib/pulls/local.ts": {
    file: "local-prs.json",
    stored: { [ID]: [{ id: "p1" }] },
    read: async () => (await import("@/lib/pulls/local")).listLocalPrs(REPO),
    answer: [{ id: "p1" }],
  },
  "src/lib/pulls/review-drafts.ts": {
    file: "pr-review-drafts.json",
    stored: { [ID]: { "origin#7": [{ id: "d1" }] } },
    read: async () =>
      (await import("@/lib/pulls/review-drafts")).listDrafts(REPO, "origin", 7),
    answer: [{ id: "d1" }],
  },
  "src/lib/pulls/reviews-history.ts": {
    file: "pr-reviews.json",
    stored: { [ID]: [review] },
    read: async () =>
      (await import("@/lib/pulls/reviews-history")).listReviews(
        REPO,
        "origin",
        "remote",
        "7",
      ),
    answer: [review],
  },
  "src/lib/repo-lens/store.ts": {
    file: "repo-lens.json",
    stored: { [ID]: "upstream" },
    read: async () =>
      (await import("@/lib/repo-lens/store")).loadRepoLens(REPO),
    answer: "upstream",
    held: "origin",
  },
  "src/lib/repo-tabs/store.ts": {
    file: "repo-tabs.json",
    stored: { tabs: [tab] },
    read: async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const store = await import("@/lib/repo-tabs/store");
      await store.loadRepoTabs();
      if (!store.repoTabsRead()) none();
      return store.getRepoTabs();
    },
    answer: [tab],
  },
  "src/lib/review-notes/store.ts": {
    // The page opens it in a cold start alone.
    file: "coldstart-review-notes.json",
    stored: { [ID]: { topic: note } },
    read: async () =>
      (await import("@/lib/review-notes/store")).getReviewNote(REPO, "topic"),
    answer: note,
  },
  "src/lib/scripts/store.ts": {
    file: "scripts.json",
    stored: { config: { enabled: true, tasks: [] } },
    read: async () => (await import("@/lib/scripts/store")).loadScripts(),
    answer: { enabled: true },
  },
  "src/lib/settings/api.ts": {
    file: "settings.json",
    stored: { settings: { zoom: 1.25 } },
    read: async () => {
      const { loadSettings } = await import("@/lib/settings/api");
      const { settingsDoubt } = await import("@/lib/settings/trust");
      const settings = await loadSettings();
      if (settingsDoubt(settings) !== null) none();
      return settings;
    },
    answer: { zoom: 1.25 },
  },
  "src/lib/stores/notifications.ts": {
    file: "notifications.json",
    stored: { items: [inboxRow] },
    read: async () => {
      const inbox = await import("@/lib/stores/notifications");
      // A new row makes the store read again, and goes on top of what is stored.
      inbox.pushNotification({ ...inboxRow, title: "New" } as never);
      await vi.waitFor(() => {
        if (!inbox.hasNotification("n1")) none();
      });
      return true;
    },
    answer: true,
  },
};

beforeEach(() => {
  resetDisk();
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("VITE_POSTHOG_KEY", "k");
  vi.stubEnv("VITE_POSTHOG_HOST", "h");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// Each case loads its module and what that imports afresh.
vi.setConfig({ testTimeout: 30_000 });

const HELD = Symbol("a failed read");

it.each(Object.entries(STORES))("%s", async (_, row) => {
  const { file: name, stored, read, answer, held = HELD } = row;
  const isSettings = name === "settings.json";
  if (isSettings) putSettings(JSON.stringify(stored));
  const file = isSettings ? disk : putFile(name, JSON.stringify(stored));
  if (name.startsWith("coldstart-")) vi.stubEnv("VITE_COLD_START", "1");
  file.isLocked = true;
  expect(await read().catch(() => HELD)).toBe(held);
  file.isLocked = false;
  const found = await read();
  if (typeof answer === "object") expect(found).toMatchObject(answer as object);
  else expect(found).toEqual(answer);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(file.text ?? "")).toMatchObject(stored);
});

it("covers every module that opens a store", () => {
  const src = join(process.cwd(), "src");
  const openers = readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((path) => `src/${path.split(sep).join("/")}`)
    .filter((path) => /\.tsx?$/.test(path) && !path.startsWith("src/test/"))
    .filter((path) => path !== "src/lib/plugin-store.ts")
    .filter((path) =>
      /\bmemoizedStoreLoader\s*\(/.test(readFileSync(path, "utf8")),
    );
  expect(openers.length).toBeGreaterThan(20);
  expect(openers.sort()).toEqual(Object.keys(STORES).sort());
});
