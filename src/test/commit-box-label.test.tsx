import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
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
import { TabPanel } from "@/features/repository/TabPanel";
import { formatBinding } from "@/lib/hotkeys/binding";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The commit box's Commit label, titled only while clipped (jsdom lays nothing
// out, so the clip is stood in for on the label), and where focus goes when a
// repository switch replaces the box.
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
// The open options menu reads what a push would follow.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitRemotes: async () => [],
  gitBranches: async () => [],
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (repo: string) => `${repo}/.git`,
}));
vi.mock("@/lib/commit-options/queries", () => ({
  useCommitOptions: () => ({
    read: {
      status: "ready",
      options: { signoff: false, pushAfterCommit: false },
    },
    retry: () => undefined,
  }),
  useSaveCommitOption: () => ({ mutateAsync: vi.fn() }),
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

describe("a commit box replaced by a repository switch", () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const box = (visit: string, shown = true) => (
    <QueryClientProvider client={client}>
      <button type="button">Elsewhere</button>
      <TabPanel active={shown}>
        <CommitBox key={visit} repoPath={`C:/${visit}`} />
      </TabPanel>
    </QueryClientProvider>
  );
  const title = () => screen.getByPlaceholderText("Commit title");
  const body = () => screen.getByPlaceholderText("Description (optional)");

  it.each([
    ["the title", title, title],
    ["the description", body, body],
    [
      "a button, for the title",
      () => screen.getByRole("button", { name: "Commit options" }),
      title,
    ],
  ])("hands over focus from %s", (_name, from, to) => {
    const view = render(box("a"));
    act(() => from().focus());
    const before = from();
    expect(before).toHaveFocus();
    view.rerender(box("b"));
    expect(before.isConnected).toBe(false);
    expect(to()).toHaveFocus();
  });

  type User = ReturnType<typeof userEvent.setup>;
  /** Opens a popup of the box from the keyboard and waits for focus in it. */
  async function openPopup(
    user: User,
    trigger: string,
    focused: () => HTMLElement,
  ) {
    act(() => screen.getByRole("button", { name: trigger }).focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(focused()).toHaveFocus());
    return focused();
  }
  /** Closes it, and waits until focus is back on its trigger. */
  async function closePopup(user: User, trigger: string, held: HTMLElement) {
    await user.keyboard("{Escape}");
    await waitFor(() => expect(held.isConnected).toBe(false));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: trigger })).toHaveFocus(),
    );
  }
  /** Outlasts a popup's own focus return and any frame it queued. */
  const framesRun = () =>
    act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));

  const POPUPS: [string, string, () => HTMLElement][] = [
    [
      "options menu",
      "Commit options",
      () => screen.getAllByRole("menuitemcheckbox")[0],
    ],
    ["co-author picker", "Co-authors", () => screen.getByRole("combobox")],
  ];

  it.each(POPUPS)(
    "hands over focus from the open %s, for the title",
    async (_name, trigger, focused) => {
      const user = userEvent.setup();
      const view = render(box("a"));
      const held = await openPopup(user, trigger, focused);
      view.rerender(box("b"));
      expect(held.isConnected).toBe(false);
      expect(title()).toHaveFocus();
      await framesRun();
      expect(title()).toHaveFocus();
    },
  );

  it.each(POPUPS)(
    "takes no focus that left its %s for another control",
    async (_name, trigger, focused) => {
      const user = userEvent.setup();
      const elsewhere = () =>
        screen.getByRole("button", {
          name: "Elsewhere",
        });
      const view = render(box("a"));
      await closePopup(user, trigger, await openPopup(user, trigger, focused));
      await user.click(elsewhere());
      view.rerender(box("b"));
      await framesRun();
      expect(elsewhere()).toHaveFocus();
    },
  );

  // Here the new box would take the title, so only the old one's claim decides.
  it.each(POPUPS)(
    "claims nothing once focus left its %s for the page",
    async (_name, trigger, focused) => {
      const user = userEvent.setup();
      const view = render(box("a"));
      await closePopup(user, trigger, await openPopup(user, trigger, focused));
      act(() => (document.activeElement as HTMLElement).blur());
      view.rerender(box("b"));
      await framesRun();
      expect(document.body).toHaveFocus();
    },
  );

  it("takes no focus that was outside it", () => {
    const view = render(box("a"));
    act(() => screen.getByRole("button", { name: "Elsewhere" }).focus());
    view.rerender(box("b"));
    expect(screen.getByRole("button", { name: "Elsewhere" })).toHaveFocus();
  });

  it("takes none at a later show after being hidden with focus inside", async () => {
    const view = render(box("a"));
    act(() => title().focus());
    view.rerender(box("a", false));
    await act(async () => undefined);
    act(() => (document.activeElement as HTMLElement).blur());
    view.rerender(box("b"));
    expect(document.body).toHaveFocus();
  });
});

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
