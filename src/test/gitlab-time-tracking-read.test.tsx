import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { offlinePendingMessage } from "@/features/conversations/remote-section-state";
import { IssueSidebar } from "@/features/issues/RemoteIssueViewParts";
import { MrTimeTracking } from "@/features/pulls/RemotePrViewParts";
import {
  forgeGlIssueSetTimeEstimate,
  forgeGlIssueTimeStats,
  forgeGlMrTimeStats,
} from "@/lib/git/api";
import type { GitLabTimeStats, IssueDetails } from "@/lib/git/types";
import { OFFLINE_QUEUED_REASON } from "@/lib/offline-writes";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeGlIssueSetTimeEstimate: vi.fn(),
  forgeGlIssueTimeStats: vi.fn(),
  forgeGlMrTimeStats: vi.fn(),
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(
    async () => (await import("@/lib/settings/heal")).DEFAULT_SETTINGS,
  ),
}));

const REPO = "C:/repos/app";
const ISSUE = {
  id: "I_3",
  number: 3,
  title: "The open issue",
  state: "OPEN",
  url: "https://gitlab.com/acme/app/-/issues/3",
  assignees: [],
  labels: [],
  milestone: null,
  dueDate: null,
  confidential: false,
} as unknown as IssueDetails;

const issueRail = (
  <IssueSidebar
    repoPath={REPO}
    number={3}
    issue={ISSUE}
    canWrite={false}
    canEditLabels={false}
    canEditAssignees={false}
    canSetMilestone={false}
    canSetConfidential={false}
    canSetDueDate={false}
    canTrackTime
    canLinkIssues={false}
    remoteLabel="GitLab"
    lens="origin"
  />
);

const NONE: GitLabTimeStats = {
  timeEstimate: 0,
  totalTimeSpent: 0,
  humanTimeEstimate: "",
  humanTotalTimeSpent: "",
};
const TRACKED: GitLabTimeStats = {
  timeEstimate: 10_800,
  totalTimeSpent: 3_600,
  humanTimeEstimate: "3h",
  humanTotalTimeSpent: "1h",
};

const FAILED = "Couldn't load time tracking.";
const EMPTY = "No time tracked.";
const OFFLINE = offlinePendingMessage("time tracking");
const FIELDS = ["Set time estimate", "Add spent time"];

let client: QueryClient;
const mount = (ui: ReactElement) =>
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);

const trigger = () => screen.getByRole("button", { name: "Time tracking" });

interface Place {
  read: typeof forgeGlIssueTimeStats;
  key: readonly unknown[];
  ui: ReactElement;
  /** Shows the section: the merge request keeps it in a popover. */
  reveal: () => Promise<void>;
}
const ISSUE_RAIL: Place = {
  read: forgeGlIssueTimeStats,
  key: ["repo", REPO, "issue", "origin", 3, "time-stats"],
  ui: issueRail,
  reveal: async () => undefined,
};
const MR_POPOVER: Place = {
  read: forgeGlMrTimeStats,
  key: ["repo", REPO, "pr", "origin", 3, "time-stats"],
  ui: <MrTimeTracking repoPath={REPO} number={3} open />,
  reveal: () => userEvent.setup().click(trigger()),
};
const PLACES: [string, Place][] = [
  ["the issue rail", ISSUE_RAIL],
  ["the merge request popover", MR_POPOVER],
];

const show = async (place: Place) => {
  mount(place.ui);
  await place.reveal();
};
const retryButton = () =>
  screen.findByRole("button", { name: "Retry loading time tracking" });

afterAll(() => expect(unmockedCommands).toEqual([]));
beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
});
afterEach(() => {
  cleanup();
  client.clear();
});

describe("time tracking that didn't load says so", () => {
  it.each(PLACES)("a failed read in %s, then Retry", async (_, place) => {
    vi.mocked(place.read).mockRejectedValue(new Error("down"));
    await show(place);
    const retry = await retryButton();
    expect(retry.closest("p")).toHaveTextContent(FAILED);
    expect(screen.queryByText(EMPTY)).toBeNull();
    for (const field of FIELDS)
      expect(screen.queryByLabelText(field)).toBeNull();

    let answer = (): void => undefined;
    vi.mocked(place.read).mockReturnValue(
      new Promise((resolve) => {
        answer = () => resolve(TRACKED);
      }),
    );
    act(() => retry.focus());
    await userEvent.setup().keyboard("{Enter}");
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    const section = document.activeElement;
    expect(section).not.toBe(document.body);
    expect(section).toContainElement(screen.getByText("Time tracking"));

    answer();
    const estimate = await screen.findByLabelText("Set time estimate");
    expect(estimate).toHaveValue("3h");
    expect(screen.getByLabelText("Add spent time")).toBeEnabled();
    expect(screen.getByText("Estimate").nextSibling).toHaveTextContent("3h");
    expect(document.activeElement).toBe(section);
  });

  it.each(PLACES)("a loaded answer of no time in %s", async (_, place) => {
    vi.mocked(place.read).mockResolvedValue(NONE);
    await show(place);
    await screen.findByText(EMPTY);
    for (const field of FIELDS)
      expect(screen.getByLabelText(field)).toBeEnabled();
  });

  it.each(PLACES)(
    "a refresh that fails over loaded times in %s",
    async (_, place) => {
      vi.mocked(place.read).mockResolvedValue(TRACKED);
      await show(place);
      await screen.findByLabelText("Set time estimate");
      vi.mocked(place.read).mockRejectedValue(new Error("down"));
      await act(async () => {
        await client.refetchQueries({ queryKey: place.key });
        // The query tells its components a task later; unrendered, any check passes.
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(client.getQueryState(place.key)?.status).toBe("error");
      expect(screen.getByText("Estimate").nextSibling).toHaveTextContent("3h");
      expect(screen.getByText("Spent").nextSibling).toHaveTextContent("1h");
      for (const field of FIELDS)
        expect(screen.getByLabelText(field)).toBeEnabled();
      expect(screen.queryByText(/Couldn't load/)).toBeNull();
    },
  );

  it("an estimate parked offline is noted once, with the times loaded or not", async () => {
    vi.mocked(forgeGlIssueSetTimeEstimate).mockReturnValue(
      new Promise(() => undefined),
    );
    vi.mocked(forgeGlIssueTimeStats).mockResolvedValue(NONE);
    await show(ISSUE_RAIL);
    const estimate = await screen.findByLabelText("Set time estimate");
    onlineManager.setOnline(false);
    try {
      await userEvent.setup().type(estimate, "3h{Enter}");
      await screen.findByText(OFFLINE_QUEUED_REASON);
      expect(screen.getAllByText(OFFLINE_QUEUED_REASON)).toHaveLength(1);

      cleanup();
      client.removeQueries({ queryKey: ISSUE_RAIL.key });
      await show(ISSUE_RAIL);
      await screen.findByText(OFFLINE);
      expect(screen.getAllByText(OFFLINE_QUEUED_REASON)).toHaveLength(1);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it.each(PLACES)("a read parked offline in %s", async (_, place) => {
    onlineManager.setOnline(false);
    try {
      await show(place);
      await screen.findByText(OFFLINE);
      expect(screen.queryByText("Loading…")).toBeNull();
      expect(screen.queryByText(EMPTY)).toBeNull();
      expect(place.read).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("closing the popover on a failure returns focus to its trigger", async () => {
    vi.mocked(forgeGlMrTimeStats).mockRejectedValue(new Error("down"));
    await show(MR_POPOVER);
    const retry = await retryButton();
    act(() => retry.focus());
    await userEvent.setup().keyboard("{Escape}");
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    await waitFor(() => expect(trigger()).toHaveFocus());
  });

  it("a closed merge request whose read failed shows nothing", async () => {
    vi.mocked(forgeGlMrTimeStats).mockRejectedValue(new Error("down"));
    const { container } = mount(
      <MrTimeTracking repoPath={REPO} number={3} open={false} />,
    );
    await waitFor(() =>
      expect(client.getQueryCache().getAll()[0]?.state.status).toBe("error"),
    );
    expect(container).toBeEmptyDOMElement();
  });
});
