// "Plan" and "Solve with agent" on an issue's own page take along what was said under it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openOnIssue } from "@/features/agent/store/entry";
import { LocalIssueView } from "@/features/issues/LocalIssueView";
import { RemoteIssueView } from "@/features/issues/RemoteIssueView";
import { forgeIssueView } from "@/lib/git/api";
import type { IssueDetails } from "@/lib/git/types";
import { listLocalIssues } from "@/lib/issues/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/features/agent/store/entry", async (original) => ({
  ...(await original<typeof import("@/features/agent/store/entry")>()),
  openOnIssue: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  forgeIssueView: vi.fn(),
}));
vi.mock("@/lib/issues/local", async (original) => ({
  ...(await original<typeof import("@/lib/issues/local")>()),
  listLocalIssues: vi.fn(),
}));

const REPO = "C:/repo";
const ABOUT = { title: "Totals are off", body: "In the report." };
const CREATED = "2026-01-01T00:00:00Z";

beforeEach(() => {
  vi.mocked(openOnIssue).mockClear();
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  useUiStore.setState({ repoPath: REPO });
  vi.mocked(forgeIssueView).mockResolvedValue({
    ...ABOUT,
    id: "I_1",
    number: 7,
    author: "someone",
    authorAvatarUrl: "",
    state: "OPEN",
    createdAt: CREATED,
    url: "https://github.com/owner/repo/issues/7",
    assignees: [],
    milestone: null,
    issueType: null,
    isPinned: false,
    locked: false,
    lockUnknown: false,
    activeLockReason: null,
    confidential: false,
    dueDate: null,
    comments: [{ id: "c1", author: "ana", body: "No, in the export." }],
    labels: [],
  } as unknown as IssueDetails);
  vi.mocked(listLocalIssues).mockResolvedValue([
    {
      ...ABOUT,
      id: "l1",
      status: "open",
      labels: [],
      comments: [{ id: "c1", body: "No, in the export.", createdAt: CREATED }],
      createdAt: CREATED,
    },
  ]);
});
afterEach(cleanup);

it.each([
  [
    "a forge's issue",
    <RemoteIssueView key="r" repoPath={REPO} number={7} />,
    {
      ref: "#7",
      lens: "origin",
      body: "In the report.\n\nana: No, in the export.",
    },
  ],
  [
    "a local one",
    <LocalIssueView key="l" repoPath={REPO} id="l1" />,
    { body: "In the report.\n\nComment: No, in the export." },
  ],
])("on %s", async (_, page, said) => {
  const user = userEvent.setup();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Plan" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    ),
  );
  for (const [name, work] of [
    ["Plan", "plan"],
    ["Solve with agent", "solve"],
  ]) {
    await user.click(screen.getByRole("button", { name }));
    expect(openOnIssue).toHaveBeenLastCalledWith(
      REPO,
      { title: ABOUT.title, ref: undefined, lens: undefined, ...said },
      work,
    );
  }
});
