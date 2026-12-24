import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteIssueView } from "@/features/issues/RemoteIssueView";
import { RemotePrView } from "@/features/pulls/RemotePrView";
import type {
  ForgeStatus,
  ForgeTimelineEvent,
  IssueDetails,
  PrDetails,
} from "@/lib/git/types";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// Each real view hands its timeline rows the wired references and the GitHub host:
// the feed suites supply their own, so only this one sees a view that drops either.
const seen = vi.hoisted(() => ({
  status: {
    provider: "github",
    installed: true,
    authenticated: true,
    repo: "acme/app",
    host: "github.com",
    login: "me",
    capabilities: {},
    implemented: {},
  } as unknown as ForgeStatus,
  mention: {
    kind: "crossReferenced",
    sourceKind: "pr",
    sourceNumber: 850,
    sourceTitle: "Clickable rows",
    sourceRepo: "acme/app",
    sourceUrl: "https://github.com/acme/app/pull/850",
    willClose: false,
    actor: { id: "ada", label: "ada", avatarUrl: "", isBot: false },
    date: "2026-01-02T00:00:00Z",
  } satisfies ForgeTimelineEvent,
  otherRepo: {
    kind: "crossReferenced",
    sourceKind: "pr",
    sourceNumber: 12,
    sourceTitle: "Library fix",
    sourceRepo: "octo/lib",
    sourceUrl: "https://github.com/octo/lib/pull/12",
    willClose: false,
    actor: { id: "ada", label: "ada", avatarUrl: "", isBot: false },
    date: "2026-01-03T00:00:00Z",
  } satisfies ForgeTimelineEvent,
  pr: {
    id: "PR_7",
    number: 7,
    title: "A pull request",
    body: "",
    author: "someone",
    authorAvatarUrl: "",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feat",
    additions: 0,
    deletions: 0,
    url: "https://github.com/acme/app/pull/7",
    commits: [],
    files: [],
    reviews: [],
    comments: [],
    checks: [],
    headSha: "0123456789abcdef0123456789abcdef01234567",
    labels: [],
    assignees: [],
    reviewers: [],
    completedReviewers: [],
    stackMembers: [],
  } as unknown as PrDetails,
  issue: {
    id: "I_7",
    number: 7,
    title: "An issue",
    body: "",
    author: "someone",
    authorAvatarUrl: "",
    state: "OPEN",
    createdAt: "2026-01-01T00:00:00Z",
    url: "https://github.com/acme/app/issues/7",
    assignees: [],
    milestone: null,
    issueType: null,
    isPinned: false,
    locked: false,
    lockUnknown: false,
    activeLockReason: null,
    confidential: false,
    dueDate: null,
    comments: [],
    labels: [],
  } as IssueDetails,
}));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(async () => "origin"),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(
    async () => (await import("@/lib/settings/heal")).DEFAULT_SETTINGS,
  ),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: async (p: string) => p,
  repoIdentityUnmemoized: async (p: string) => p,
}));
vi.mock("@/lib/attachments/use-attachment-support", () => ({
  useAttachmentSupport: () => null,
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));
// Every api call but the reads below fails, so no other section of either view
// reaches the wire, and the feed, which waits for its sibling reads, still lands.
vi.mock("@/lib/git/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/git/api")>();
  const failing = Object.fromEntries(
    Object.entries(real).map(([name, value]) => [
      name,
      typeof value === "function"
        ? vi.fn(async () => {
            throw new Error(`not read: ${name}`);
          })
        : value,
    ]),
  );
  return {
    ...failing,
    forgeStatus: vi.fn(async () => seen.status),
    gitRemotes: vi.fn(async () => ["origin"]),
    forgePrView: vi.fn(async () => seen.pr),
    forgePrTimeline: vi.fn(async () => [seen.mention, seen.otherRepo]),
    forgeIssueView: vi.fn(async () => seen.issue),
    forgeIssueTimeline: vi.fn(async () => [seen.mention, seen.otherRepo]),
  };
});

const REPO = "C:/repos/app";
const openPr = vi.fn();
const openIssue = vi.fn();

afterAll(() => expect(unmockedCommands).toEqual([]));

beforeEach(() => {
  vi.clearAllMocks();
  useUiStore.setState({
    repoPath: REPO,
    repoName: "Acme app",
    openPr,
    openIssue,
  });
});

/** Renders the view on its tab and clicks the reference whose name matches. */
async function follow(view: ReactNode, name: RegExp, text: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(<QueryClientProvider client={client}>{view}</QueryClientProvider>);
  const chip = await screen.findByRole("button", { name });
  expect(chip.textContent).toBe(text);
  fireEvent.click(chip);
}

const VIEWS: [string, object, ReactNode][] = [
  [
    "the pull request view",
    { repoTab: "pulls", selectedPr: { kind: "remote", id: "7" } },
    <RemotePrView key="pr" repoPath={REPO} number={7} />,
  ],
  [
    "the issue view",
    { repoTab: "issues", selectedIssue: { kind: "remote", id: "7" } },
    <RemoteIssueView key="issue" repoPath={REPO} number={7} />,
  ],
];

describe.each(VIEWS)("a reference in %s", (_, selection, view) => {
  beforeEach(() => useUiStore.setState(selection));

  it("in this repository opens in the app", async () => {
    await follow(view, /^#850/, "#850Clickable rows");
    expect(openPr.mock.calls).toEqual([
      [
        {
          kind: "remote",
          repoPath: REPO,
          repoName: "Acme app",
          ref: "850",
          section: null,
        },
      ],
    ]);
    expect(openIssue).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("in another repository opens its url in the browser", async () => {
    await follow(view, /^octo[/]lib/, "octo/lib#12Library fix");
    expect(vi.mocked(openUrl).mock.calls).toEqual([
      ["https://github.com/octo/lib/pull/12"],
    ]);
    expect(openPr).not.toHaveBeenCalled();
    expect(openIssue).not.toHaveBeenCalled();
  });
});
