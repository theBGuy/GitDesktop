import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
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
import { CommitDialog } from "@/features/commit/CommitDialog";
import {
  type CommitOptions,
  loadCommitOptions,
  saveCommitOption,
} from "@/lib/commit-options/store";
import { gitFetch } from "@/lib/git/api";
import { branchPushKey } from "@/lib/git/queries/push-writes";
import { defaultBindingOf } from "@/lib/hotkeys/default-binding";
import { dispatchShortcut } from "@/lib/hotkeys/dispatch-shortcut";
import { getAvailableSnapshot } from "@/lib/hotkeys/handler-registry";
import { ACTIONS } from "@/lib/hotkeys/registry";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useMutation } from "@/lib/started-mutation";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// Both commit surfaces over the real options queries, with the store, the git
// write and the status read stubbed under them.
const REPO = "C:/repos/demo";
const OTHER = "C:/repos/other";
const HOOKS = "Skip pre-commit and commit-msg hooks";
const SIGNOFF = "Add Signed-off-by";
const UNREAD =
  "Couldn't read this repository's commit options, so sign-off and push after commit are off.";
const READING = "Reading this repository's commit options…";

const UPSTREAM = {
  detached: false,
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  upstreamGone: false,
  upstreamRemote: "origin",
  upstreamBranch: "main",
  pushNameMismatch: false,
  upstreamIsRemoteDefault: false,
  pushRemote: "origin",
  pushBranch: "main",
};
const PUSH = "Push after commit";

const h = vi.hoisted(() => ({
  commit: vi.fn(),
  staged: true,
  locked: false,
  head: {} as object,
  keptLocal: false,
  remotes: vi.fn(),
  branches: vi.fn(),
}));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useRepoStatus: () => ({
    data: {
      branch: { name: "main", oid: "1111111", ...h.head },
      entries: h.staged
        ? [{ path: "a.txt", staged: "modified", unstaged: null }]
        : [],
    },
  }),
  useWorkingLineStats: () => ({ data: undefined }),
  refuseWhilePinnedBranchPushes: () => false,
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitCommit: (
    _repo: string,
    title: string,
    body: string | undefined,
    amend: boolean,
    _head: unknown,
    _branch: unknown,
    flags: object,
  ) => h.commit({ title, body, amend, ...flags }),
  gitStatus: async () => ({
    branch: { name: "main", oid: "1111111", ...h.head },
    entries: [],
  }),
  gitFetch: () => new Promise(() => undefined),
  gitRemotes: h.remotes,
  gitBranches: h.branches,
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (repo: string) => `${repo}/.git`,
  repoIdentityStrict: async (repo: string) => `${repo}/.git`,
}));
vi.mock("@/lib/commit-options/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/commit-options/store")>()),
  loadCommitOptions: vi.fn(),
  saveCommitOption: vi.fn(),
}));
vi.mock("@/lib/branch-rules/queries", () => ({
  useEffectiveBranchRules: () => ({}),
  useEffectiveBranchRulesSettling: () => false,
}));
vi.mock("@/lib/branch-rules/match", () => ({
  requiresPullRequest: () => h.locked,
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

const ui = () => useUiStore.getState();
let disk: CommitOptions;
let client: QueryClient;

beforeEach(() => {
  disk = { signoff: false, pushAfterCommit: false };
  h.staged = true;
  h.locked = false;
  h.head = UPSTREAM;
  h.keptLocal = false;
  h.remotes.mockReset();
  h.remotes.mockImplementation(async () => ["origin"]);
  h.branches.mockReset();
  h.branches.mockImplementation(async () => [
    { name: "main", keepLocal: h.keptLocal, upstreamRemote: "origin" },
  ]);
  h.commit.mockReset();
  h.commit.mockResolvedValue({
    hash: "abc1234def",
    unconfirmed: false,
    raced: null,
  });
  vi.mocked(loadCommitOptions).mockReset();
  vi.mocked(loadCommitOptions).mockImplementation(async () => ({ ...disk }));
  vi.mocked(saveCommitOption).mockReset();
  vi.mocked(saveCommitOption).mockImplementation(async (_repo, name, value) => {
    disk = { ...disk, [name]: value };
  });
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.spyOn(toast, "success");
  vi.spyOn(toast, "error");
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useUiStore.setState(useUiStore.getInitialState(), true);
  act(() => useUiStore.setState({ repoPath: REPO, repoTab: "changes" }));
});

afterEach(() => {
  act(() => onlineManager.setOnline(true));
  vi.restoreAllMocks();
  act(() => useUiStore.setState(useUiStore.getInitialState(), true));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const tree = (repo: string) => (
  <QueryClientProvider client={client}>
    <CommitBox repoPath={repo} />
    <CommitDialog repoPath={repo} />
  </QueryClientProvider>
);

type Surface = "box" | "dialog";

/** Mounts both surfaces, with the dialog open for `"dialog"`. */
async function mount(surface: Surface = "box") {
  const view = render(tree(REPO));
  if (surface === "dialog") {
    act(() => ui().openCommitDialog());
    await screen.findByRole("dialog", { name: "Commit" });
  }
  return view;
}

/** Lets the identity and options reads land. */
const settled = () =>
  waitFor(() =>
    expect(getAvailableSnapshot().has("toggle-commit-signoff")).toBe(true),
  );

// Under the open dialog the box is hidden from assistive tech, so each query
// finds the surface in front.
const caret = () => screen.getByRole("button", { name: "Commit options" });
const commitButton = () =>
  screen.getByRole("button", { name: /^Commit( \(\d+\))? to main$/ });
const item = (name: string) => screen.getByRole("menuitemcheckbox", { name });
const typeTitle = () => act(() => ui().setCommitTitle("Fix"));

/** Leaves the next commit running until the returned settle is called. */
function holdCommit() {
  let ok: () => void = () => undefined;
  let fail: () => void = () => undefined;
  h.commit.mockReturnValueOnce(
    new Promise((resolve, reject) => {
      ok = () =>
        resolve({ hash: "abc1234def", unconfirmed: false, raced: null });
      fail = () => reject({ kind: "git", message: "fatal: hook said no" });
    }),
  );
  return {
    ok: () => act(async () => ok()),
    fail: () => act(async () => fail()),
  };
}

describe.each<Surface>(["box", "dialog"])(
  "the options menu in the %s",
  (at) => {
    it("opens and toggles from the keyboard, staying open", async () => {
      const user = userEvent.setup();
      await mount(at);
      await settled();
      act(() => caret().focus());
      await user.keyboard("{Enter}");
      await screen.findByRole("menu");
      await waitFor(() => expect(item(HOOKS)).toHaveFocus());
      expect(item(HOOKS)).toHaveAttribute("aria-checked", "false");
      await user.keyboard(" ");
      expect(item(HOOKS)).toHaveAttribute("aria-checked", "true");
      await user.keyboard("{ArrowDown}");
      expect(item(SIGNOFF)).toHaveFocus();
      await user.keyboard("{Enter}");
      await waitFor(() =>
        expect(item(SIGNOFF)).toHaveAttribute("aria-checked", "true"),
      );
      expect(ui().commitSkipHooks).toBe(true);
      expect(saveCommitOption).toHaveBeenCalledExactlyOnceWith(
        REPO,
        "signoff",
        true,
      );
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(caret()).toHaveFocus();
    });

    it("opens on ArrowDown too", async () => {
      const user = userEvent.setup();
      await mount(at);
      await settled();
      act(() => caret().focus());
      await user.keyboard("{ArrowDown}");
      await screen.findByRole("menu");
    });

    it("follows Commit in the tab order", async () => {
      const user = userEvent.setup();
      await mount(at);
      await settled();
      typeTitle();
      act(() => commitButton().focus());
      await user.tab();
      expect(caret()).toHaveFocus();
    });

    it("names what is on in the line, and in Commit's description", async () => {
      const { container } = await mount(at);
      await settled();
      typeTitle();
      const root = () =>
        at === "box"
          ? container
          : screen.getByRole("dialog", { name: "Commit" });
      const scope = () => within(root() as HTMLElement);
      expect(scope().queryByText("Skipping hooks")).toBeNull();
      expect(scope().queryByText("Signed off")).toBeNull();
      expect(commitButton()).not.toHaveAttribute("aria-describedby");

      act(() => ui().setCommitSkipHooks(true));
      const hooks = scope().getByText("Skipping hooks");
      expect(hooks).toHaveClass("text-warning");
      expect(hooks.querySelector("svg")).not.toBeNull();
      expect(commitButton()).toHaveAccessibleDescription("Skipping hooks");

      await act(async () => void dispatchShortcut("toggle-commit-signoff"));
      expect(await scope().findByText("Signed off")).toBeInTheDocument();
      expect(commitButton()).toHaveAccessibleDescription(
        /^Skipping hooks\s*,\s*Signed off$/,
      );

      act(() => ui().setCommitSkipHooks(false));
      expect(scope().queryByText("Skipping hooks")).toBeNull();
      expect(commitButton()).toHaveAccessibleDescription("Signed off");
    });

    it("holds while a commit runs", async () => {
      const run = holdCommit();
      const user = userEvent.setup();
      await mount(at);
      await settled();
      typeTitle();
      await user.click(caret());
      await screen.findByRole("menu");
      // The other route to a commit while the menu is open.
      await act(async () => void dispatchShortcut("commit"));
      expect(h.commit).toHaveBeenCalledTimes(1);
      const heldHooks = await screen.findByRole("menuitemcheckbox", {
        name: `${HOOKS} (a commit is running)`,
      });
      expect(heldHooks).toHaveAttribute("aria-disabled", "true");
      expect(item(`${SIGNOFF} (a commit is running)`)).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      await user.click(heldHooks);
      expect(ui().commitSkipHooks).toBe(false);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(caret()).toHaveAttribute("aria-disabled", "true");
      expect(caret()).toHaveAccessibleDescription(/A commit is running/);
      expect(getAvailableSnapshot().has("toggle-commit-skip-hooks")).toBe(
        false,
      );
      expect(getAvailableSnapshot().has("toggle-commit-signoff")).toBe(false);
      await run.fail();
      await waitFor(() =>
        expect(caret()).not.toHaveAttribute("aria-disabled", "true"),
      );
    });
  },
);

describe("the options on a commit", () => {
  it("skips hooks for one commit and signs off every one", async () => {
    disk.signoff = true;
    const user = userEvent.setup();
    await mount();
    await settled();
    typeTitle();
    act(() => ui().setCommitSkipHooks(true));
    await user.click(commitButton());
    expect(h.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({ noVerify: true, signoff: true }),
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Committed abc1234"),
    );
    expect(screen.queryByText("Skipping hooks")).toBeNull();

    typeTitle();
    await waitFor(() =>
      expect(commitButton()).not.toHaveAttribute("aria-disabled", "true"),
    );
    await user.click(commitButton());
    expect(h.commit).toHaveBeenCalledTimes(2);
    expect(h.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({ noVerify: false, signoff: true }),
    );
  });

  it("puts the skip back with the message when the commit fails", async () => {
    const run = holdCommit();
    const user = userEvent.setup();
    await mount();
    await settled();
    typeTitle();
    act(() => ui().setCommitSkipHooks(true));
    await user.click(commitButton());
    expect(screen.queryByText("Skipping hooks")).toBeNull();
    await run.fail();
    expect(await screen.findByText("Skipping hooks")).toBeInTheDocument();
    expect(ui().commitTitle).toBe("Fix");
  });

  it("shows one surface's skip in the other", async () => {
    const user = userEvent.setup();
    await mount();
    await settled();
    await user.click(caret());
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: HOOKS }),
    );
    await user.keyboard("{Escape}");
    act(() => ui().openCommitDialog());
    const dialog = await screen.findByRole("dialog", { name: "Commit" });
    expect(within(dialog).getByText("Skipping hooks")).toBeInTheDocument();
    await user.click(caret());
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: HOOKS }),
    );
    expect(screen.queryByText("Skipping hooks")).toBeNull();
  });

  it("keeps a co-author beside the trailers a message ends in", async () => {
    const user = userEvent.setup();
    await mount();
    await settled();
    typeTitle();
    act(() => {
      ui().setCommitBody("Why\n\nSigned-off-by: Pat <pat@example.com>\n");
      ui().setCommitCoAuthors([{ name: "Kim", email: "kim@example.com" }]);
    });
    await user.click(commitButton());
    expect(h.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: "Why\n\nSigned-off-by: Pat <pat@example.com>\nCo-authored-by: Kim <kim@example.com>",
      }),
    );
  });

  it("a commit running in one repository doesn't hold another's", async () => {
    const run = holdCommit();
    const user = userEvent.setup();
    const { rerender } = await mount();
    await settled();
    typeTitle();
    await user.click(commitButton());
    await waitFor(() =>
      expect(caret()).toHaveAttribute("aria-disabled", "true"),
    );
    rerender(tree(OTHER));
    await waitFor(() =>
      expect(caret()).not.toHaveAttribute("aria-disabled", "true"),
    );
    rerender(tree(REPO));
    expect(caret()).toHaveAttribute("aria-disabled", "true");
    await run.ok();
  });
});

describe("the caret while Commit is held", () => {
  it.each([
    ["no title", () => undefined, "Enter a commit title first"],
    [
      "nothing staged",
      () => {
        h.staged = false;
      },
      "Stage changes to commit",
    ],
    [
      "a branch rule",
      () => {
        h.locked = true;
      },
      "This branch requires changes via a pull request",
    ],
  ])("stays live with %s", async (name, arrange, reason) => {
    arrange();
    const user = userEvent.setup();
    await mount();
    await settled();
    if (name !== "no title") typeTitle();
    expect(commitButton()).toHaveAccessibleDescription(reason);
    expect(caret()).not.toHaveAttribute("aria-disabled", "true");
    await user.click(caret());
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: HOOKS }),
    );
    expect(ui().commitSkipHooks).toBe(true);
  });
});

describe("the remembered options' read", () => {
  it("holds Commit while it is pending, and never sends a commit", async () => {
    let land: (o: CommitOptions) => void = () => undefined;
    vi.mocked(loadCommitOptions).mockReturnValue(
      new Promise((resolve) => {
        land = resolve;
      }),
    );
    const user = userEvent.setup();
    await mount();
    typeTitle();
    expect(commitButton()).toHaveAttribute("aria-disabled", "true");
    expect(commitButton()).toHaveAccessibleDescription(READING);
    await act(async () => void dispatchShortcut("commit"));
    expect(h.commit).not.toHaveBeenCalled();
    expect(getAvailableSnapshot().has("toggle-commit-signoff")).toBe(false);

    await user.click(caret());
    await screen.findByRole("menu");
    expect(item(HOOKS)).not.toHaveAttribute("aria-disabled", "true");
    expect(item(`${SIGNOFF} (still reading it)`)).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await act(async () => land({ signoff: true, pushAfterCommit: false }));
    await waitFor(() =>
      expect(item(SIGNOFF)).toHaveAttribute("aria-checked", "true"),
    );
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(commitButton()).not.toHaveAttribute("aria-disabled", "true"),
    );
  });

  it("says so when it fails, holds the item, and reads again on opening", async () => {
    vi.mocked(loadCommitOptions).mockRejectedValue(new Error("unreadable"));
    const user = userEvent.setup();
    await mount();
    typeTitle();
    expect(await screen.findByText(UNREAD)).toBeInTheDocument();
    expect(commitButton()).not.toHaveAttribute("aria-disabled", "true");
    expect(commitButton()).toHaveAccessibleDescription(UNREAD);
    expect(getAvailableSnapshot().has("toggle-commit-signoff")).toBe(false);
    // The draft's own flag still works, and is still named.
    act(() => ui().setCommitSkipHooks(true));
    expect(screen.getByText("Skipping hooks")).toBeInTheDocument();
    expect(screen.getByText(UNREAD)).toBeInTheDocument();

    await user.click(caret());
    const held = await screen.findByRole("menuitemcheckbox", {
      name: `${SIGNOFF} (couldn't read it)`,
    });
    expect(held).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    disk.signoff = true;
    vi.mocked(loadCommitOptions).mockImplementation(async () => ({ ...disk }));
    await user.click(caret());
    await waitFor(() =>
      expect(item(SIGNOFF)).toHaveAttribute("aria-checked", "true"),
    );
    expect(screen.queryByText(UNREAD)).toBeNull();
    expect(screen.getByText("Signed off")).toBeInTheDocument();
  });

  it("a failed re-read keeps a saved sign-off, and the commit is signed", async () => {
    disk.signoff = true;
    const user = userEvent.setup();
    await mount();
    expect(await screen.findByText("Signed off")).toBeInTheDocument();
    vi.mocked(loadCommitOptions).mockRejectedValue(new Error("unreadable"));
    await act(() => client.invalidateQueries({ queryKey: ["commit-options"] }));
    await settled();
    const reads = client
      .getQueryCache()
      .findAll({ queryKey: ["commit-options"] });
    expect(reads.map((q) => q.state.status)).toContain("error");
    expect(screen.queryByText(UNREAD)).toBeNull();
    expect(screen.getByText("Signed off")).toBeInTheDocument();
    typeTitle();
    await user.click(commitButton());
    expect(h.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({ signoff: true }),
    );
  });
});

describe.each<Surface>(["box", "dialog"])(
  "push after commit in the %s",
  (at) => {
    it("is the menu's last item, remembered and named in the line", async () => {
      const user = userEvent.setup();
      const { container } = await mount(at);
      await settled();
      typeTitle();
      expect(h.remotes).not.toHaveBeenCalled();
      expect(h.branches).not.toHaveBeenCalled();
      const scope = () =>
        within(
          at === "box"
            ? (container as HTMLElement)
            : screen.getByRole("dialog", { name: "Commit" }),
        );
      await user.click(caret());
      await waitFor(() => expect(item(PUSH)).toBeInTheDocument());
      expect(
        screen.getAllByRole("menuitemcheckbox").map((el) => el.textContent),
      ).toEqual([HOOKS, SIGNOFF, PUSH]);
      expect(scope().queryByText(/^Then push/)).toBeNull();
      await user.click(item(PUSH));
      await waitFor(() =>
        expect(item(PUSH)).toHaveAttribute("aria-checked", "true"),
      );
      expect(saveCommitOption).toHaveBeenCalledExactlyOnceWith(
        REPO,
        "pushAfterCommit",
        true,
      );
      expect(scope().getByText("Then push to origin/main")).toBeInTheDocument();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await act(async () => void dispatchShortcut("toggle-commit-signoff"));
      act(() => ui().setCommitSkipHooks(true));
      await waitFor(() =>
        expect(commitButton()).toHaveAccessibleDescription(
          /^Skipping hooks\s*,\s*Signed off\s*,\s*Then push to origin\/main$/,
        ),
      );
      // Each separator ends the part before it, so a part that wraps starts
      // with its own text.
      const line = document.getElementById(
        commitButton().getAttribute("aria-describedby") ?? "",
      );
      const seen = Array.from(line?.children ?? [], (part) => {
        const copy = part.cloneNode(true) as Element;
        for (const el of copy.querySelectorAll(".sr-only")) el.remove();
        return copy.textContent;
      });
      expect(seen).toEqual([
        "Skipping hooks·",
        "Signed off·",
        "Then push to origin/main",
      ]);
    });
  },
);

describe("a push that can't follow the next commit", () => {
  const unpublished = {
    ...UPSTREAM,
    upstream: null,
    upstreamRemote: null,
    upstreamBranch: null,
    pushRemote: null,
    pushBranch: null,
  };
  it.each<[string, () => void, string]>([
    [
      "unpublished",
      () => {
        h.head = unpublished;
      },
      "this branch isn't published",
    ],
    [
      "kept local",
      () => {
        h.keptLocal = true;
      },
      "this branch is kept local",
    ],
    [
      "behind",
      () => {
        h.head = { ...UPSTREAM, behind: 2 };
      },
      "pull first",
    ],
  ])(
    "is named by the menu alone, and can still be set: %s",
    async (_name, arrange, why) => {
      arrange();
      const user = userEvent.setup();
      await mount();
      await settled();
      await user.click(caret());
      const row = await screen.findByRole("menuitemcheckbox", {
        name: `${PUSH} (${why})`,
      });
      expect(row).not.toHaveAttribute("aria-disabled", "true");
      await user.click(row);
      await waitFor(() => expect(row).toHaveAttribute("aria-checked", "true"));
      expect(disk.pushAfterCommit).toBe(true);
      expect(screen.queryByText(/^Then push/)).toBeNull();
    },
  );

  it("is named while amending, and comes back after", async () => {
    disk.pushAfterCommit = true;
    const user = userEvent.setup();
    await mount();
    expect(
      await screen.findByText("Then push to origin/main"),
    ).toBeInTheDocument();
    act(() => useUiStore.setState({ amendingHash: "1111111" }));
    expect(screen.queryByText(/^Then push/)).toBeNull();
    await user.click(caret());
    await screen.findByRole("menuitemcheckbox", {
      name: `${PUSH} (not for an amend)`,
    });
    act(() => useUiStore.setState({ amendingHash: null }));
    expect(item(PUSH)).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Then push to origin/main")).toBeInTheDocument();
  });

  it("keeps its promise in the line through a hold that will pass", async () => {
    disk.pushAfterCommit = true;
    const user = userEvent.setup();
    await mount();
    await screen.findByText("Then push to origin/main");
    act(() => onlineManager.setOnline(false));
    expect(screen.getByText("Then push to origin/main")).toBeInTheDocument();
    await user.click(caret());
    await screen.findByRole("menuitemcheckbox", {
      name: `${PUSH} (you're offline)`,
    });
  });
});

it("a running push, which the next commit's waits for, is no reason", async () => {
  disk.pushAfterCommit = true;
  const user = userEvent.setup();
  await mount();
  await screen.findByText("Then push to origin/main");
  const { result } = renderHook(
    () =>
      useMutation({
        mutationKey: branchPushKey(REPO, `${REPO}/.git`),
        mutationFn: (_vars: object) => gitFetch(REPO),
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  act(() => void result.current.mutateAsync({ setUpstream: false }));
  await waitFor(() => expect(result.current.isPending).toBe(true));
  expect(screen.getByText("Then push to origin/main")).toBeInTheDocument();
  await user.click(caret());
  await screen.findByRole("menu");
  expect(item(PUSH)).toHaveAttribute("aria-checked", "true");
});

describe("the palette's toggles", () => {
  it("are listed by their labels with no default key", () => {
    const rows = ACTIONS.filter((a) => a.id.startsWith("toggle-commit-"));
    expect(rows.map((a) => [a.label, defaultBindingOf(a)])).toEqual([
      ["Skip hooks for the next commit", null],
      ["Add Signed-off-by to commits", null],
    ]);
  });

  it.each<Surface>(["box", "dialog"])(
    "change what the %s shows, and say so",
    async (at) => {
      const user = userEvent.setup();
      await mount(at);
      await settled();
      const toggle = (
        id: "toggle-commit-skip-hooks" | "toggle-commit-signoff",
      ) =>
        act(async () => {
          expect(dispatchShortcut(id)).toBe(true);
        });
      await toggle("toggle-commit-skip-hooks");
      expect(toast.success).toHaveBeenLastCalledWith(
        "Hooks will be skipped for the next commit",
      );
      await toggle("toggle-commit-signoff");
      await waitFor(() =>
        expect(toast.success).toHaveBeenLastCalledWith(
          "Commits in demo will be signed off",
        ),
      );
      await user.click(caret());
      await screen.findByRole("menu");
      expect(item(HOOKS)).toHaveAttribute("aria-checked", "true");
      expect(item(SIGNOFF)).toHaveAttribute("aria-checked", "true");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      await toggle("toggle-commit-skip-hooks");
      expect(toast.success).toHaveBeenLastCalledWith(
        "Hooks will run for the next commit",
      );
      await toggle("toggle-commit-signoff");
      await waitFor(() =>
        expect(toast.success).toHaveBeenLastCalledWith(
          "Commits in demo won't be signed off",
        ),
      );
      expect(ui().commitSkipHooks).toBe(false);
      expect(disk.signoff).toBe(false);
    },
  );

  it("say what push after commit will do, and why it won't", async () => {
    await mount();
    await settled();
    expect(
      ACTIONS.find((a) => a.id === "toggle-push-after-commit")?.label,
    ).toBe(PUSH);
    const toggle = () =>
      act(async () => {
        expect(dispatchShortcut("toggle-push-after-commit")).toBe(true);
      });
    const said = (text: string) =>
      waitFor(() => expect(toast.success).toHaveBeenLastCalledWith(text));
    await toggle();
    await said("Push after commit is on for demo");
    expect(disk.pushAfterCommit).toBe(true);
    await toggle();
    await said("Push after commit is off for demo");
    h.head = { ...UPSTREAM, upstreamGone: true };
    await toggle();
    await said(
      "Push after commit is on for demo (this branch isn't published)",
    );
  });

  it.each<[string, () => void, () => void, string]>([
    [
      "names no hold that will pass",
      () => onlineManager.setOnline(false),
      () => undefined,
      "",
    ],
    [
      "names an amend begun while it saved",
      () => undefined,
      () => useUiStore.setState({ amendingHash: "1111111" }),
      " (not for an amend)",
    ],
    [
      "names no amend that ended while it saved",
      () => useUiStore.setState({ amendingHash: "1111111" }),
      () => useUiStore.setState({ amendingHash: null }),
      "",
    ],
    [
      "names no amend of the repository switched to meanwhile",
      () => undefined,
      () => useUiStore.setState({ repoPath: OTHER, amendingHash: "1111111" }),
      "",
    ],
  ])("push after commit %s", async (_name, before, during, why) => {
    let saved: () => void = () => undefined;
    vi.mocked(saveCommitOption).mockReturnValueOnce(
      new Promise((resolve) => {
        saved = () => {
          disk = { ...disk, pushAfterCommit: true };
          resolve();
        };
      }),
    );
    await mount();
    await settled();
    act(before);
    await act(async () => void dispatchShortcut("toggle-push-after-commit"));
    act(during);
    await act(async () => saved());
    await waitFor(() =>
      expect(toast.success).toHaveBeenLastCalledWith(
        `Push after commit is on for demo${why}`,
      ),
    );
  });

  it("never say push after commit is on once it was turned off again", async () => {
    let read: () => void = () => undefined;
    h.remotes.mockReturnValue(
      new Promise((resolve) => {
        read = () => resolve(["origin"]);
      }),
    );
    await mount();
    await settled();
    const toggle = () =>
      act(async () => void dispatchShortcut("toggle-push-after-commit"));
    await toggle();
    await screen.findByText("Then push");
    await toggle();
    await waitFor(() =>
      expect(toast.success).toHaveBeenLastCalledWith(
        "Push after commit is off for demo",
      ),
    );
    await act(async () => {
      read();
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
    });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      "Push after commit is off for demo",
    );
  });

  it("claim nothing when the save fails", async () => {
    vi.mocked(saveCommitOption).mockRejectedValue(new Error("disk full"));
    await mount();
    await settled();
    await act(async () => void dispatchShortcut("toggle-commit-signoff"));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "The option wasn't saved",
        expect.anything(),
      ),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByText("Signed off")).toBeNull();
  });
});
