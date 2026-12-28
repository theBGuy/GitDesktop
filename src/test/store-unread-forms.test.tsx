// A form over a store whose file is held: it offers nothing to edit and holds its save, says so
// without a break while the file is read again, and starts from the stored values once it is
// free. So no save can put a record over one that nobody read.
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { useRunNotifyEnabled } from "@/features/actions/useRunNotifications";
import {
  AutomationHistoryDialogHost,
  useAutomationHistoryDialog,
} from "@/features/automations/AutomationHistoryDialog";
import { AutomationsSection } from "@/features/automations/AutomationsSection";
import { RepoAutomationsDialog } from "@/features/automations/RepoAutomationsDialog";
import { BranchRulesDialog } from "@/features/branch-rules/BranchRulesDialog";
import { ConversationPresetSwitcher } from "@/features/conversations/ConversationPresetSwitcher";
import { useRemoteListFilter } from "@/features/conversations/useRemoteListFilter";
import { IssuesPanel } from "@/features/issues/IssuesPanel";
import { JiraIssueView } from "@/features/issues/JiraIssueView";
import { LocalIssueView } from "@/features/issues/LocalIssueView";
import { RepoJiraDialog } from "@/features/issues/RepoJiraDialog";
import { RepoNotificationsDialogHost } from "@/features/notifications/RepoNotificationsDialog";
import { LocalPrView } from "@/features/pulls/LocalPrView";
import { PendingReviewBar } from "@/features/pulls/PendingReviewBar";
import { PullRequestsPanel } from "@/features/pulls/PullRequestsPanel";
import { SubmitReviewDialog } from "@/features/pulls/SubmitReviewDialog";
import { useWatchPrHeads } from "@/features/pulls/useWatchPrHeads";
import { RepositoryMenu } from "@/features/repository/RepositoryMenu";
import { TabPanel } from "@/features/repository/TabPanel";
import { TasksPanel } from "@/features/scripts/TasksPanel";
import { settingsFormOpts } from "@/features/settings/settings-form";
import { useEffectiveBranchRulesSettling } from "@/lib/branch-rules/queries";
import { useFocusRescue } from "@/lib/focus-rescue";
import { useAppForm } from "@/lib/form";
import { useRepoNotificationsDialog } from "@/lib/notifications/matrix";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import {
  disk,
  putFile,
  putSettings,
  resetDisk,
} from "./fixtures/settings-disk";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));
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
      if (command === "git_repo_identity") {
        if (h.isGitSilent) throw new Error("git didn't answer");
        return `${REPO}/.git`;
      }
      if (command === "claim_automation_run") {
        h.claims++;
        // Another window has the run, so no review starts.
        return false;
      }
      throw new Error(`unexpected ${command}`);
    }) as typeof real.invoke,
  });
});
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<object>()),
  forgeStatus: async () => ({ provider: h.provider, authenticated: false }),
  readRepoBranchRules: async () => null,
  gitBranchTips: async () => {
    h.polls++;
    return { topic: "a".repeat(40) };
  },
  gitRemotes: async () => ["origin"],
  // A local PR's approval reads its head's tip; never answered.
  gitLocalPrHeadTip: () => new Promise(() => undefined),
  forgePrReviewSubmit: h.submit,
}));
// Each case is a new start of the app: no store is open yet.
vi.mock("@/lib/plugin-store", async (original) => {
  const real = await original<typeof import("@/lib/plugin-store")>();
  return {
    ...real,
    memoizedStoreLoader: (
      ...args: Parameters<typeof real.memoizedStoreLoader>
    ) => {
      let start = -1;
      let getStore = real.memoizedStoreLoader(...args);
      return () => {
        if (start !== h.start) {
          start = h.start;
          getStore = real.memoizedStoreLoader(...args);
        }
        return getStore();
      };
    },
  };
});
const h = vi.hoisted(() => ({
  start: 0,
  claims: 0,
  polls: 0,
  provider: "github",
  isGitSilent: false,
  submit: vi.fn(async () => ({ posted: 1, total: 1, verdictApplied: false })),
}));

// Two re-reads are followed in steps of 50 ms.
vi.setConfig({ testTimeout: 30_000 });

const REREAD_MS = 5_000;
const on = { enabled: true };
const RULES = {
  config: {
    schemaVersion: 2,
    lifecycles: { commit: { actions: { general: on } } },
    repos: { [ID]: { lifecycles: { "pr-open": { security: on } } } },
  },
};
const PICKS = {
  pulls: {
    assignedToMe: false,
    reviewRequestedMe: true,
    teams: ["o/t"],
    groupByReview: false,
  },
  issues: { assignedToMe: false },
};

function SettingsForm() {
  const form = useAppForm({ ...settingsFormOpts });
  return (
    <AutomationsSection
      form={form}
      active
      onDirtyChange={undefined}
      onRegisterSave={undefined}
      onRegisterJoin={undefined}
      onSavingChange={undefined}
      onRegisterDiscard={undefined}
    />
  );
}
function Filters() {
  const f = useRemoteListFilter({
    repoPath: REPO,
    feature: "issues",
    lens: "origin",
    canFilterMine: true,
    canFilterTeam: false,
    canFilterAuthor: true,
    canFilterLabel: true,
    canGroupByReview: false,
    tabActive: true,
  });
  return (
    <>
      <p>{f.scopeReady ? "list shown" : "list waits"}</p>
      <ConversationPresetSwitcher
        feature="issues"
        preset={f.preset}
        storedPreset={f.storedPreset}
        onPreset={f.setPreset}
        canFilterMine
        canGroupByReview={false}
        disabledReason={f.prefsReason}
        probeReason={null}
      />
    </>
  );
}
function Notifications() {
  useState(() => useRepoNotificationsDialog.getState().open(REPO));
  return <RepoNotificationsDialogHost />;
}
const close = () => undefined;

interface Form {
  name: string;
  file: string;
  stored: object;
  form: ReactNode;
  /** What it says while nothing was read. */
  message: string;
  /** The control that a user changes, by its role and name; the last one of that name. */
  control: [role: "checkbox" | "button", name: string | RegExp];
  /** The save, which a control of its own does not have. */
  save: string | null;
  /** Whether the save is there, held, while nothing was read. */
  isSaveShown: boolean;
  /** The file after the change: what was stored, and the change. */
  after: object;
}

const FORMS: Form[] = [
  {
    name: "Automations in Settings",
    file: "automations.json",
    stored: RULES,
    form: <SettingsForm />,
    message: "Couldn't load your automations.",
    control: ["checkbox", "AI security audit"],
    save: "Save changes",
    isSaveShown: false,
    after: {
      config: {
        lifecycles: {
          commit: { actions: { general: on } },
          "pr-sync": { actions: { security: on } },
        },
        repos: RULES.config.repos,
      },
    },
  },
  {
    name: "a repository's automations",
    file: "automations.json",
    stored: RULES,
    form: <RepoAutomationsDialog repoPath={REPO} open onOpenChange={close} />,
    message: "Couldn't load repository automations.",
    control: ["checkbox", "AI security audit"],
    save: "Save changes",
    isSaveShown: true,
    after: {
      config: {
        lifecycles: RULES.config.lifecycles,
        repos: {
          [ID]: {
            lifecycles: {
              "pr-open": { security: on },
              "pr-sync": { security: on },
            },
          },
        },
      },
    },
  },
  {
    name: "branch rules",
    file: "branch-rules.json",
    stored: { [ID]: { promotionBranches: ["staging"] } },
    form: <BranchRulesDialog repoPath={REPO} open onOpenChange={close} />,
    message: "Couldn't load branch rules.",
    control: ["checkbox", /Start the merge dialog with/],
    save: "Save changes",
    isSaveShown: true,
    after: {
      [ID]: { promotionBranches: ["staging"], deleteHeadAfterMerge: true },
    },
  },
  {
    name: "a repository's notifications",
    file: "notification-overrides.json",
    stored: { overrides: { [ID]: { sources: { prChecks: { os: false } } } } },
    form: <Notifications />,
    message: "Couldn't load your notification settings.",
    control: ["checkbox", "Mute this repository"],
    save: "Save changes",
    isSaveShown: true,
    after: {
      overrides: {
        [ID]: { muted: true, sources: { prChecks: { os: false } } },
      },
    },
  },
  {
    name: "a list's saved filters",
    file: "conversation-filters.json",
    stored: { [ID]: PICKS },
    form: <Filters />,
    message: "Couldn't load saved filters",
    control: ["button", /^Mine/],
    save: null,
    isSaveShown: false,
    after: { [ID]: { pulls: PICKS.pulls, issues: { assignedToMe: true } } },
  },
];

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });
const inClient = (client: QueryClient) =>
  function Client({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** Runs `check` every 50 ms for as long as two re-reads take. */
async function throughRereads(check: () => void) {
  for (let ms = 0; ms < 2 * REREAD_MS + 1_000; ms += 50) {
    await tick(50);
    check();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  resetDisk();
  putSettings({});
  h.start++;
  h.claims = 0;
  h.polls = 0;
  h.provider = "github";
  h.isGitSilent = false;
  h.submit.mockClear();
  useUiStore.setState(useUiStore.getInitialState(), true);
  useRepoNotificationsDialog.getState().close();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each(FORMS)("$name", async (row) => {
  const file = putFile(row.file, JSON.stringify(row.stored));
  file.isLocked = true;
  render(row.form, { wrapper: inClient(newClient()) });
  await tick(1_000);
  const [role, name] = row.control;
  const controls = () => screen.queryAllByRole(role, { name });
  const failed = () => {
    expect(screen.getAllByText(row.message)[0]).toBeInTheDocument();
    if (role === "button")
      for (const one of controls()) {
        expect(one).toHaveAttribute("aria-disabled", "true");
        one.click();
      }
    else expect(controls()).toEqual([]);
    if (row.save) {
      const save = screen.queryByRole("button", { name: row.save });
      if (row.isSaveShown)
        expect(save).toHaveAttribute("aria-disabled", "true");
      else expect(save).toBeNull();
    } else expect(screen.getByText("list shown")).toBeInTheDocument();
  };
  failed();
  const reads = file.reads;
  // What a screen reader hears of the message: it said it, and nothing in it moves again.
  const region = screen.getAllByText(row.message)[0].closest("[role=status]");
  expect(region === null).toBe(row.save === null);
  const said: MutationRecord[] = [];
  if (region)
    new MutationObserver((records) => said.push(...records)).observe(region, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  await throughRereads(failed);
  expect(region?.isConnected ?? true).toBe(true);
  expect(said).toEqual([]);
  expect(file.reads).toBeGreaterThanOrEqual(reads + 4);
  expect(file.writes).toEqual([]);

  file.isLocked = false;
  await tick(REREAD_MS + 1_000);
  expect(screen.queryByText(row.message)).toBeNull();
  await act(async () => controls().at(-1)?.click());
  if (row.save) {
    const save = screen.getByRole("button", { name: row.save });
    await act(async () => save.click());
  }
  await tick(1_000);
  expect(file.writes).toContain("save");
  expect(JSON.parse(file.text ?? "")).toMatchObject(row.after);
});

it("Retry reads at once, and hands focus on when it leaves", async () => {
  const file = putFile("automations.json", JSON.stringify(RULES));
  file.isLocked = true;
  render(<SettingsForm />, { wrapper: inClient(newClient()) });
  await tick(1_000);
  const retry = screen.getByRole("button", { name: "Retry" });
  retry.focus();
  await act(async () => retry.click());
  await tick(500);
  expect(retry).toHaveFocus();
  file.isLocked = false;
  await act(async () => retry.click());
  await tick(500);
  expect(retry).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Automations" })).toHaveFocus();
});

it("a failed read of the personal branch rules frees Commit for good", async () => {
  const file = putFile("branch-rules.json", JSON.stringify({ [ID]: {} }));
  file.isLocked = true;
  const seen: boolean[] = [];
  renderHook(() => seen.push(useEffectiveBranchRulesSettling(REPO)), {
    wrapper: inClient(newClient()),
  });
  expect(seen).toEqual([true]);
  await tick(1_000);
  expect(seen.at(-1)).toBe(false);
  const reads = file.reads;
  await throughRereads(() => undefined);
  expect(file.reads).toBeGreaterThanOrEqual(reads + 4);
  file.isLocked = false;
  await tick(REREAD_MS + 1_000);
  expect(seen.lastIndexOf(true)).toBeLessThan(seen.indexOf(false));
});

it("a held override store settles once for the run notifications", async () => {
  const file = putFile("notification-overrides.json", "{}");
  file.isLocked = true;
  const seen: (boolean | undefined)[] = [];
  renderHook(() => seen.push(useRunNotifyEnabled(REPO)), {
    wrapper: inClient(newClient()),
  });
  expect(seen).toEqual([undefined]);
  await tick(1_000);
  await throughRereads(() => undefined);
  const first = seen.findIndex((one) => one !== undefined);
  expect(first).toBeGreaterThan(0);
  expect(seen.lastIndexOf(undefined)).toBeLessThan(first);
});

it("a Jira issue doesn't say that its repository is no longer linked", async () => {
  const file = putFile("jira-links.json", "{}");
  file.isLocked = true;
  render(<JiraIssueView repoPath={REPO} issueKey="P-1" />, {
    wrapper: inClient(newClient()),
  });
  await tick(1_000);
  const unlinked = /no longer linked/;
  await throughRereads(() => {
    expect(
      screen.getByText("Couldn't load this repository's Jira link."),
    ).toBeInTheDocument();
    expect(screen.queryByText(unlinked)).toBeNull();
  });
  file.isLocked = false;
  await tick(REREAD_MS + 1_000);
  expect(screen.getByText(unlinked)).toBeInTheDocument();
});

it.each([
  ["no link", "{}", "Retry"],
  ["the link", null, "Retry"],
  ["no link", "{}", "Elsewhere"],
])(
  "Retry of a Jira issue's link that finds %s leaves the focus in the pane (%s, on %s)",
  async (_, text, held) => {
    const link = { siteHost: "a.b", projectKey: "P", projectName: "Shop" };
    const file = putFile(
      "jira-links.json",
      text ?? JSON.stringify({ [ID]: link }),
    );
    file.isLocked = true;
    render(
      <>
        <button type="button">Elsewhere</button>
        <JiraIssueView repoPath={REPO} issueKey="P-1" />
      </>,
      { wrapper: inClient(newClient()) },
    );
    renderHook(() => useFocusRescue());
    await tick(1_000);
    const retry = screen.getByRole("button", { name: "Retry" });
    const pane = retry.closest("[data-focus-rescue]");
    const start = screen.getByRole("button", { name: held });
    start.focus();
    file.isLocked = false;
    await act(async () => retry.click());
    await tick(500);
    expect(retry).not.toBeInTheDocument();
    if (text)
      expect(pane).toContainElement(
        screen.getByRole("button", { name: "Back to issues" }),
      );
    expect(held === "Retry" ? pane : start).toHaveFocus();
  },
);

it("a hidden tab reads nothing again, and reads when it shows", async () => {
  const file = putFile("scripts.json", JSON.stringify({ config: on }));
  file.isLocked = true;
  const Client = inClient(newClient());
  const at = (active: boolean) => (
    <Client>
      <TabPanel active={active}>
        <TasksPanel />
      </TabPanel>
    </Client>
  );
  const { rerender } = render(at(true));
  await tick(1_000);
  const message = "Couldn't load your tasks.";
  // Not the offer to switch tasks on: they may be on.
  await throughRereads(() =>
    expect(screen.getByText(message)).toBeInTheDocument(),
  );
  rerender(at(false));
  await tick(1_000);
  const reads = file.reads;
  await tick(2 * REREAD_MS);
  expect(file.reads).toBe(reads);
  file.isLocked = false;
  rerender(at(true));
  await tick(1_000);
  expect(screen.queryByText(message)).toBeNull();
  expect(screen.getByText("No tasks yet")).toBeInTheDocument();
});

it("Automation history says neither that rules are off nor that nothing ran", async () => {
  const files = ["automations.json", "automation-history.json"].map((name) =>
    putFile(name, JSON.stringify(name === "automations.json" ? RULES : {})),
  );
  for (const file of files) file.isLocked = true;
  useAutomationHistoryDialog.getState().open(REPO);
  render(<AutomationHistoryDialogHost />, { wrapper: inClient(newClient()) });
  await tick(1_000);
  await throughRereads(() => {
    expect(screen.getByText("Couldn't load your automations.")).toBeVisible();
    expect(screen.getByText("Couldn't load automation history.")).toBeVisible();
    expect(screen.queryByText(/off$/)).toBeNull();
    expect(screen.queryByText(/No automation/)).toBeNull();
    expect(screen.queryByText(/No decisions/)).toBeNull();
  });
  for (const file of files) file.isLocked = false;
  await tick(REREAD_MS + 1_000);
  expect(screen.getByText(/^On commit:/).parentElement).toHaveTextContent(
    "On commit: AI code review",
  );
  expect(screen.getByText("No decisions recorded yet.")).toBeVisible();
});

it("a form's message comes into a live region that was there before it", async () => {
  const file = putFile("automations.json", JSON.stringify(RULES));
  file.isLocked = true;
  const heard: string[] = [];
  new MutationObserver((records) => {
    for (const { target, addedNodes } of records)
      if (target instanceof Element && target.closest("[role=status]"))
        for (const node of addedNodes) heard.push(node.textContent ?? "");
  }).observe(document.body, { childList: true, subtree: true });
  render(<SettingsForm />, { wrapper: inClient(newClient()) });
  await tick(1_000);
  await throughRereads(() => undefined);
  expect(heard).toEqual(["Couldn't load your automations."]);
  expect(
    screen.getByRole("button", { name: "Retry" }).closest("[role=status]"),
  ).toBeNull();
});

const LOCAL_PR = {
  id: "p1",
  title: "Topic work",
  body: "",
  head: "topic",
  base: "main",
  status: "open",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  comments: [],
  labels: [],
  reviews: [],
};
const LOCAL_ISSUE = {
  id: "i1",
  title: "Local bug",
  body: "",
  status: "open",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  comments: [],
  labels: [],
};

it.each(["rules", "settings"])(
  "a head that the runner gave back over its %s is claimed once they can be read",
  async (held) => {
    // The claimed heads last as long as the module, so each case has a pull request of its own.
    const id = `by-${held}`;
    putFile("local-prs.json", JSON.stringify({ [ID]: [{ ...LOCAL_PR, id }] }));
    const review = {
      kind: "local",
      ref: id,
      mode: "general",
      text: "Seen",
      finishedAt: 5,
      headSha: "b".repeat(40),
    };
    putFile("pr-reviews.json", JSON.stringify({ [ID]: [review] }));
    const rules = putFile(
      "automations.json",
      JSON.stringify({
        config: {
          schemaVersion: 2,
          lifecycles: { "pr-sync": { actions: { general: on } } },
        },
      }),
    );
    const file = held === "rules" ? rules : disk;
    file.isLocked = true;
    const client = newClient();
    // The page read its settings before the file was held.
    client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
    renderHook(() => useWatchPrHeads(REPO), { wrapper: inClient(client) });
    await tick(25_000);
    expect(h.polls).toBeGreaterThanOrEqual(3);
    expect(h.claims).toBe(0);
    file.isLocked = false;
    await tick(12_000);
    expect(h.claims).toBe(1);
    await tick(30_000);
    expect(h.claims).toBe(1);
  },
);

const DRAFTS = {
  [ID]: {
    "origin#7": [
      {
        id: "d1",
        path: "src/a.ts",
        line: 3,
        side: "new",
        body: "Rename this.",
        createdAt: "2026-12-01T00:00:00Z",
      },
    ],
  },
};

it("a review isn't sent while its pending comments are unread, and then goes with them", async () => {
  const file = putFile("pr-review-drafts.json", JSON.stringify(DRAFTS));
  file.isLocked = true;
  render(
    <SubmitReviewDialog
      repoPath={REPO}
      number={7}
      open
      onOpenChange={close}
      caps={{ canApprove: true, canRequestChanges: true }}
      remoteLabel="GitHub"
      prNoun="pull request"
      lens="origin"
    />,
    { wrapper: inClient(newClient()) },
  );
  await tick(1_000);
  const submit = () => screen.getByRole("button", { name: "Submit review" });
  await throughRereads(() => {
    expect(submit()).toHaveAttribute("aria-disabled", "true");
    expect(submit()).toHaveAccessibleDescription(
      "Couldn't load your pending comments",
    );
    expect(screen.queryByText(/No pending comments/)).toBeNull();
    expect(
      screen.getByText(
        "Submits your verdict, your summary and any pending comments on GitHub.",
      ),
    ).toBeInTheDocument();
    submit().click();
  });
  expect(h.submit).not.toHaveBeenCalled();
  const retry = screen.getByRole("button", { name: "Retry" });
  retry.focus();
  file.isLocked = false;
  await act(async () => retry.click());
  await tick(500);
  expect(retry).not.toBeInTheDocument();
  expect(document.body).not.toHaveFocus();
  expect(screen.getByText(/with 1 pending comment on GitHub/)).toBeVisible();
  await act(async () => submit().click());
  await tick(500);
  expect(h.submit).toHaveBeenCalledTimes(1);
  expect(h.submit).toHaveBeenCalledWith(
    REPO,
    expect.objectContaining({
      comments: [expect.objectContaining({ body: "Rename this." })],
    }),
    "origin",
  );
});

it("a list that was read once reads again by itself after a failed re-read, and only then", async () => {
  const file = putFile("pr-review-drafts.json", JSON.stringify(DRAFTS));
  // An open store answers from memory, so the plugin's answer is what fails.
  let reads = 0;
  let isFailing = false;
  file.onGet = async () => {
    reads++;
    if (isFailing) throw "the store can't answer";
  };
  const client = newClient();
  render(
    <SubmitReviewDialog
      repoPath={REPO}
      number={7}
      open
      onOpenChange={close}
      caps={{ canApprove: true, canRequestChanges: true }}
      remoteLabel="GitHub"
      prNoun="pull request"
      lens="origin"
    />,
    { wrapper: inClient(client) },
  );
  await tick(1_000);
  const submit = () => screen.getByRole("button", { name: "Submit review" });
  const neverPolls = async () => {
    const before = reads;
    await throughRereads(() => undefined);
    expect(reads).toBe(before);
    expect(submit()).not.toHaveAttribute("aria-disabled", "true");
  };
  await neverPolls();
  isFailing = true;
  await act(() =>
    client.invalidateQueries({
      predicate: ({ queryKey }) => queryKey.includes("review-drafts"),
    }),
  );
  await tick(100);
  const failed = reads;
  await throughRereads(() =>
    expect(submit()).toHaveAttribute("aria-disabled", "true"),
  );
  // Eleven seconds hold two of them.
  expect(reads).toBeGreaterThanOrEqual(failed + 2);
  isFailing = false;
  await tick(REREAD_MS + 100);
  await neverPolls();
});

it("the pending-review bar says that it couldn't read, and shows the review then", async () => {
  const file = putFile("pr-review-drafts.json", JSON.stringify(DRAFTS));
  file.isLocked = true;
  render(
    <PendingReviewBar
      repoPath={REPO}
      lens="origin"
      number={7}
      onSubmit={close}
    />,
    { wrapper: inClient(newClient()) },
  );
  await tick(1_000);
  await throughRereads(() =>
    expect(
      screen.getByText("Couldn't load your pending comments."),
    ).toBeInTheDocument(),
  );
  file.isLocked = false;
  await tick(REREAD_MS + 1_000);
  expect(screen.queryByText(/Couldn't load/)).toBeNull();
  expect(screen.getByText(/1 pending comment$/)).toBeInTheDocument();
});

it("pending comments of a repository that can't be looked up read as unread, not as none", async () => {
  putFile("pr-review-drafts.json", JSON.stringify(DRAFTS));
  h.isGitSilent = true;
  // No other case resolves this checkout.
  const worktree = `${REPO}-worktree`;
  render(
    <>
      <PendingReviewBar
        repoPath={worktree}
        lens="origin"
        number={7}
        onSubmit={close}
      />
      <SubmitReviewDialog
        repoPath={worktree}
        number={7}
        open
        onOpenChange={close}
        caps={{ canApprove: true, canRequestChanges: true }}
        remoteLabel="GitHub"
        prNoun="pull request"
        lens="origin"
      />
    </>,
    { wrapper: inClient(newClient()) },
  );
  await tick(1_000);
  const submit = () => screen.getByRole("button", { name: "Submit review" });
  await throughRereads(() => {
    // The bar's own, and the dialog's.
    expect(
      screen.getAllByText("Couldn't load your pending comments."),
    ).toHaveLength(2);
    expect(submit()).toHaveAttribute("aria-disabled", "true");
  });
  h.isGitSilent = false;
  await tick(REREAD_MS + 1_000);
  expect(screen.queryByText(/Couldn't load/)).toBeNull();
  expect(screen.getByText(/1 pending comment$/)).toBeInTheDocument();
  expect(submit()).not.toHaveAttribute("aria-disabled", "true");
});

it("the pending-review bar says too that it couldn't read an empty list again", async () => {
  const file = putFile("pr-review-drafts.json", "{}");
  let isFailing = false;
  let isSlow = false;
  file.onGet = async () => {
    if (isSlow) await new Promise((resolve) => setTimeout(resolve, 2_000));
    if (isFailing) throw "the store can't answer";
  };
  const client = newClient();
  render(
    <PendingReviewBar
      repoPath={REPO}
      lens="origin"
      number={7}
      onSubmit={close}
    />,
    { wrapper: inClient(client) },
  );
  await tick(1_000);
  const notice = () =>
    screen.queryByText("Couldn't load your pending comments.");
  expect(notice()).toBeNull();
  isFailing = true;
  await act(() =>
    client.invalidateQueries({
      predicate: ({ queryKey }) => queryKey.includes("review-drafts"),
    }),
  );
  await tick(100);
  expect(notice()).toBeInTheDocument();
  isSlow = true;
  let running = 0;
  await throughRereads(() => {
    running += client.isFetching();
    expect(notice()).toBeInTheDocument();
  });
  expect(running).toBeGreaterThan(0);
  isFailing = false;
  await tick(2 * REREAD_MS);
  expect(notice()).toBeNull();
});

it.each([
  ["its prompt closed", false],
  ["its prompt open", true],
])(
  "the pending-review bar offers no discard over a list it couldn't read again, %s",
  async (_name, asks) => {
    const file = putFile("pr-review-drafts.json", JSON.stringify(DRAFTS));
    let isFailing = false;
    file.onGet = () => {
      if (isFailing) throw "the store can't answer";
    };
    const client = newClient();
    render(
      <PendingReviewBar
        repoPath={REPO}
        lens="origin"
        number={7}
        onSubmit={close}
      />,
      { wrapper: inClient(client) },
    );
    await tick(1_000);
    // The buttons under an open prompt are hidden from the accessibility tree.
    const discard = () =>
      screen.queryByRole("button", { name: "Discard", hidden: true });
    const prompt = () => screen.queryByText("Discard pending review?");
    expect(screen.getByText(/1 pending comment$/)).toBeInTheDocument();
    if (asks) {
      await act(async () => discard()?.click());
      await tick(500);
      expect(prompt()).toBeInTheDocument();
    }
    isFailing = true;
    await act(() =>
      client.invalidateQueries({
        predicate: ({ queryKey }) => queryKey.includes("review-drafts"),
      }),
    );
    await tick(100);
    await throughRereads(() => {
      expect(
        screen.getByText("Couldn't load your pending comments."),
      ).toBeInTheDocument();
      expect(discard()).toBeNull();
      expect(screen.queryByText(/[0-9] pending comment/)).toBeNull();
      expect(prompt()).toBeNull();
    });
    const [[key, lists]] = Object.entries(DRAFTS);
    const [first] = lists["origin#7"];
    file.memory[key] = {
      ...lists,
      "origin#7": [first, { ...first, id: "second" }],
    };
    isFailing = false;
    await tick(2 * REREAD_MS);
    expect(screen.queryByText(/Couldn't load/)).toBeNull();
    expect(screen.getByText(/2 pending comments$/)).toBeInTheDocument();
    expect(discard()).toBeInTheDocument();
    expect(prompt()).toBeNull();
  },
);

it.each([
  {
    name: "pull request",
    file: "local-prs.json",
    record: LOCAL_PR,
    view: <LocalPrView repoPath={REPO} id="p1" />,
    list: <PullRequestsPanel repoPath={REPO} />,
    empty: /No open local pull requests/,
  },
  {
    name: "issue",
    file: "local-issues.json",
    record: LOCAL_ISSUE,
    view: <LocalIssueView repoPath={REPO} id="i1" />,
    list: <IssuesPanel repoPath={REPO} />,
    empty: /No open local issues/,
  },
])(
  "a local $name that couldn't be read is neither gone nor missing from its list",
  async ({ name, file: store, record, view, list, empty }) => {
    const file = putFile(store, JSON.stringify({ [ID]: [record] }));
    file.isLocked = true;
    const message = `Couldn't load your local ${name}s.`;
    const Client = inClient(newClient());
    render(
      <Client>
        <section aria-label="view">{view}</section>
        <section aria-label="list">{list}</section>
      </Client>,
    );
    renderHook(() => useFocusRescue());
    const at = (label: string) =>
      within(screen.getByRole("region", { name: label }));
    const never = () => {
      expect(screen.queryByText(/no longer exists/)).toBeNull();
      expect(screen.queryByText(empty)).toBeNull();
    };
    never();
    for (let ms = 0; ms < 1_000; ms += 50) {
      await tick(50);
      never();
    }
    await throughRereads(() => {
      never();
      for (const label of ["view", "list"])
        expect(at(label).getByText(message)).toBeInTheDocument();
    });
    const retry = at("view").getByRole("button", { name: "Retry" });
    retry.focus();
    file.isLocked = false;
    await act(async () => retry.click());
    await tick(500);
    expect(screen.queryByText(message)).toBeNull();
    expect(at("list").getByText(record.title)).toBeInTheDocument();
    expect(at("view").getAllByText(record.title)[0]).toBeInTheDocument();
    expect(retry).not.toBeInTheDocument();
    expect(document.activeElement).toHaveAttribute("data-focus-rescue");
  },
);

it.each(
  [
    {
      name: "pull request",
      file: "local-prs.json",
      record: LOCAL_PR,
      view: <LocalPrView repoPath={REPO} id="p1" />,
    },
    {
      name: "issue",
      file: "local-issues.json",
      record: LOCAL_ISSUE,
      view: <LocalIssueView repoPath={REPO} id="i1" />,
    },
  ].flatMap((row) =>
    [true, false].flatMap((isFound) =>
      ["Retry", "Elsewhere"].map((held) => ({ ...row, isFound, held })),
    ),
  ),
)(
  "Retry of a local $name, found: $isFound, leaves the focus in the pane or $held",
  async ({ name, file: store, record, view, isFound, held }) => {
    const file = putFile(
      store,
      JSON.stringify({ [ID]: isFound ? [record] : [] }),
    );
    file.isLocked = true;
    render(
      <>
        <button type="button">Elsewhere</button>
        <section aria-label="view">{view}</section>
      </>,
      { wrapper: inClient(newClient()) },
    );
    renderHook(() => useFocusRescue());
    await tick(1_000);
    const retry = screen.getByRole("button", { name: "Retry" });
    const start = screen.getByRole("button", { name: held });
    start.focus();
    file.isLocked = false;
    await act(async () => retry.click());
    await tick(500);
    expect(retry).not.toBeInTheDocument();
    const shown = isFound
      ? screen.getAllByText(record.title)[0]
      : screen.getByText(`This local ${name} no longer exists`);
    const pane = screen.getByRole("region", { name: "view" }).firstElementChild;
    expect(pane).toHaveAttribute("data-focus-rescue");
    expect(pane).toContainElement(shown);
    expect(held === "Retry" ? pane : start).toHaveFocus();
  },
);

it("a Jira link that couldn't be read is shown before it can be replaced", async () => {
  const LINK = {
    siteHost: "acme.atlassian.net",
    projectKey: "SHOP",
    projectName: "Shop",
  };
  const file = putFile("jira-links.json", JSON.stringify({ [ID]: LINK }));
  file.isLocked = true;
  const client = newClient();
  const Client = inClient(client);
  render(
    <Client>
      <RepositoryMenu repoPath={REPO} />
    </Client>,
  );
  await tick(1_000);
  const openMenu = async () => {
    await act(async () => {
      screen.getByRole("button", { name: /repository actions/i }).click();
    });
    await tick(500);
  };
  await openMenu();
  await throughRereads(() =>
    expect(
      screen.getByRole("menuitem", { name: "Jira project…" }),
    ).toBeInTheDocument(),
  );
  await act(async () =>
    screen.getByRole("menuitem", { name: "Jira project…" }).click(),
  );
  await tick(500);
  await throughRereads(() => {
    expect(
      screen.getByRole("dialog", { name: "Jira project" }),
    ).toHaveTextContent("Couldn't load this repository's Jira link.");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });
  file.isLocked = false;
  const retry = screen.getByRole("button", { name: "Retry" });
  retry.focus();
  await act(async () => retry.click());
  await tick(500);
  expect(retry).not.toBeInTheDocument();
  expect(screen.getByRole("dialog")).toContainElement(
    document.activeElement as HTMLElement,
  );
  expect(screen.getByRole("textbox", { name: "Jira site" })).toHaveValue(
    LINK.siteHost,
  );
  expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("Shop");
  expect(screen.getByRole("button", { name: "Unlink project" })).toBeVisible();
  expect(JSON.parse(file.text ?? "")).toEqual({ [ID]: LINK });
  cleanup();

  // Known, the menu names what a press does.
  render(
    <Client>
      <RepositoryMenu repoPath={REPO} />
      <RepoJiraDialog repoPath={REPO} open={false} onOpenChange={close} />
    </Client>,
  );
  await tick(500);
  await openMenu();
  expect(
    screen.getByRole("menuitem", { name: "Change Jira project…" }),
  ).toBeInTheDocument();
});

it.each([
  { link: "stored", wait: 20, line: "Loading…" },
  { link: "missing", wait: 20, line: "Loading…" },
  { link: "stored", wait: 1_000, line: /^Couldn't load/ },
  { link: "missing", wait: 1_000, line: /^Couldn't load/ },
])(
  "Cancel in the Jira dialog keeps its focus as the $link link arrives after $wait ms",
  async ({ link, wait, line }) => {
    const stored = JSON.stringify(
      link === "stored"
        ? { [ID]: { siteHost: "a.b", projectKey: "S", projectName: "Shop" } }
        : {},
    );
    const file = putFile("jira-links.json", stored);
    file.isLocked = true;
    render(<RepoJiraDialog repoPath={REPO} open onOpenChange={close} />, {
      wrapper: inClient(newClient()),
    });
    await tick(wait);
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveAccessibleDescription(line);
    const cancel = screen.getByRole("button", { name: "Cancel" });
    cancel.focus();
    file.isLocked = false;
    await tick(REREAD_MS + 1_000);
    expect(screen.getByRole("textbox", { name: "Jira site" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Cancel" })).toBe(cancel);
    expect(cancel).toHaveFocus();
    expect(screen.getByRole("button", { name: "Save" })).toBe(save);
  },
);

it("Automation history is loading, not off, until the rules are read", async () => {
  const rules = putFile("automations.json", JSON.stringify(RULES));
  putFile("automation-history.json", "{}");
  rules.isLocked = true;
  useAutomationHistoryDialog.getState().open(REPO);
  render(<AutomationHistoryDialogHost />, { wrapper: inClient(newClient()) });
  await tick(20);
  expect(screen.getByText("Loading…")).toBeVisible();
  expect(screen.getByText("No decisions recorded yet.")).toBeVisible();
  expect(screen.queryByText(/off$/)).toBeNull();
  expect(screen.queryByText(/[Nn]o automation/)).toBeNull();
  expect(screen.queryByText("Set up automations")).toBeNull();
});

it("a Bitbucket repository is invited to link Jira only once no link is known", async () => {
  h.provider = "bitbucket";
  const file = putFile("jira-links.json", "{}");
  file.isLocked = true;
  render(<IssuesPanel repoPath={REPO} />, { wrapper: inClient(newClient()) });
  const invite = () =>
    screen.queryByRole("button", { name: "Link your Jira project" });
  for (let ms = 0; ms < 2_000; ms += 20) {
    await tick(20);
    expect(invite()).toBeNull();
  }
  expect(
    screen.getByText("Couldn't load this repository's Jira link."),
  ).toBeInTheDocument();
  file.isLocked = false;
  await tick(REREAD_MS + 1_000);
  expect(invite()).toBeInTheDocument();
});

it("a review waits for a first read that is on hold too", async () => {
  const file = putFile("pr-review-drafts.json", JSON.stringify(DRAFTS));
  file.isLocked = true;
  // Its own retry pauses while the window is out of focus.
  focusManager.setFocused(false);
  onTestFinished(() => focusManager.setFocused(undefined));
  const client = new QueryClient();
  render(
    <SubmitReviewDialog
      repoPath={REPO}
      number={7}
      open
      onOpenChange={close}
      caps={{ canApprove: true, canRequestChanges: true }}
      remoteLabel="GitHub"
      prNoun="pull request"
      lens="origin"
    />,
    { wrapper: inClient(client) },
  );
  await tick(5_000);
  const [drafts] = client.getQueryCache().findAll({
    predicate: ({ queryKey }) => queryKey.includes("review-drafts"),
  });
  expect(drafts.state).toMatchObject({
    fetchStatus: "paused",
    data: undefined,
  });
  const submit = screen.getByRole("button", { name: "Submit review" });
  expect(submit).toHaveAttribute("aria-disabled", "true");
  await act(async () => submit.click());
  expect(h.submit).not.toHaveBeenCalled();
});
