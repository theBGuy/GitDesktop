import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CommitBox } from "@/features/commit/CommitBox";
import { formatBinding } from "@/lib/hotkeys/binding";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The commit box's Commit label, titled only while clipped. jsdom lays nothing
// out, so the clip is stood in for on the label.
const REPO = "C:/repo";
const status = vi.hoisted(() => ({
  entries: [{ path: "a.txt", staged: "modified", unstaged: null }],
  branch: "main",
}));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useRepoStatus: () => ({
    data: {
      branch: { name: status.branch, oid: "1111111" },
      entries: status.entries,
    },
  }),
  useCommit: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useWorkingLineStats: () => ({ data: undefined }),
  refuseWhilePinnedBranchPushes: () => false,
  useCommitAuthors: () => ({ data: [] }),
  useUserIdentity: () => ({ data: undefined }),
}));
vi.mock("@/lib/branch-rules/queries", () => ({
  useEffectiveBranchRules: () => ({}),
  useEffectiveBranchRulesSettling: () => false,
}));
vi.mock("@/lib/branch-rules/match", () => ({
  requiresPullRequest: () => false,
}));
vi.mock("@/features/commit/useGenerateCommitMessage", () => ({
  useGenerateCommitMessage: () => ({
    generate: () => undefined,
    cancel: () => undefined,
    generating: false,
  }),
}));
vi.mock("@/features/commit/CoAuthorPicker", () => ({
  CoAuthorPicker: () => null,
}));
vi.mock("@/lib/automations/runner", () => ({
  triggerAutomations: () => undefined,
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: () => undefined,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => true,
  useAiConfigured: () => true,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

beforeEach(() => {
  status.entries = [{ path: "a.txt", staged: "modified", unstaged: null }];
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  useUiStore.setState(useUiStore.getInitialState(), true);
  act(() => useUiStore.setState({ repoTab: "changes" }));
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => useUiStore.setState(useUiStore.getInitialState(), true));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function renderBox() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <CommitBox repoPath={REPO} />
    </QueryClientProvider>,
  );
}

describe("the commit box's Commit label", () => {
  it("is titled with its text only while it is clipped", async () => {
    const user = userEvent.setup();
    const { container } = renderBox();
    // A disabled Commit takes no pointer events, so hover the enabled one.
    await user.type(screen.getByPlaceholderText("Commit title"), "Fix");
    const label = container.querySelector<HTMLElement>("button span.truncate");
    if (!label) throw new Error("no Commit label rendered");
    expect(label).toHaveTextContent("Commit (1) to main");
    const button = label.closest("button");
    expect(button).toHaveAttribute("title", formatBinding("mod+enter"));
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute("aria-disabled", "true");

    await user.hover(label);
    expect(label).not.toHaveAttribute("title");
    await user.unhover(label);

    const scrollWidth = vi
      .spyOn(label, "scrollWidth", "get")
      .mockReturnValue(300);
    vi.spyOn(label, "clientWidth", "get").mockReturnValue(120);
    await user.hover(label);
    expect(label).toHaveAttribute("title", "Commit (1) to main");
    expect(button).toHaveAttribute("title", formatBinding("mod+enter"));
    await user.unhover(label);

    scrollWidth.mockReturnValue(120);
    await user.hover(label);
    expect(label).not.toHaveAttribute("title");
  });

  it("titles an amend's label only while it is clipped too", async () => {
    const user = userEvent.setup();
    const { container } = renderBox();
    // Set after the mount, which loads the branch's draft over it. HEAD is
    // still this commit, so the amend can run.
    act(() => useUiStore.setState({ amendingHash: "1111111" }));
    await user.type(screen.getByPlaceholderText("Commit title"), "Fix");
    const label = container.querySelector<HTMLElement>("button span.truncate");
    if (!label) throw new Error("no Commit label rendered");
    expect(label).toHaveTextContent(/^Amend last commit$/);
    expect(label.closest("button")).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.hover(label);
    expect(label).not.toHaveAttribute("title");
    await user.unhover(label);

    vi.spyOn(label, "scrollWidth", "get").mockReturnValue(300);
    vi.spyOn(label, "clientWidth", "get").mockReturnValue(120);
    await user.hover(label);
    expect(label).toHaveAttribute("title", "Amend last commit");
  });

  it("drops a clipped label's title when the label changes under the pointer", async () => {
    const user = userEvent.setup();
    const { container } = renderBox();
    await user.type(screen.getByPlaceholderText("Commit title"), "Fix");
    const labelSelector = "button span.truncate";
    const label = container.querySelector<HTMLElement>(labelSelector);
    if (!label) throw new Error("no Commit label rendered");
    vi.spyOn(label, "scrollWidth", "get").mockReturnValue(300);
    vi.spyOn(label, "clientWidth", "get").mockReturnValue(120);
    await user.hover(label);
    expect(label).toHaveAttribute("title", "Commit (1) to main");

    // A second file staged while the pointer rests on the button.
    status.entries = [
      ...status.entries,
      { path: "b.txt", staged: "added", unstaged: null },
    ];
    act(() => useUiStore.getState().setCommitTitle("Fix it"));
    const next = container.querySelector<HTMLElement>(labelSelector);
    expect(next).toHaveTextContent("Commit (2) to main");
    expect(next?.getAttribute("title") ?? null).not.toBe("Commit (1) to main");
  });
});
