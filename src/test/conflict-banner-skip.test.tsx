// Continue on a cherry-pick with nothing staged: the banner asks before the pick
// is skipped, and a yes covers exactly the pick that was asked about. A run holds
// and reports for its own repository, also after the user left it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { Toaster, toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { ConflictBanner } from "@/features/repository/ConflictBanner";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  gitDropStashBySha,
  gitOpAbort,
  gitOpAbortLosses,
  gitOpContinue,
  gitOpState,
  gitStashCount,
} from "@/lib/git/api";
import { opStateOptions } from "@/lib/git/queries";
import type { OpAbortLosses, OpContinueOutcome, RepoOp } from "@/lib/git/types";
import { HotkeyAction } from "@/lib/hotkeys/HotkeyAction";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import {
  discardsEndedIn,
  useStashReapplyMarker,
} from "@/lib/stores/stash-reapply-marker";
import { useUiStore } from "@/lib/stores/ui";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitDropStashBySha: vi.fn(),
  gitOpAbort: vi.fn(),
  gitOpAbortLosses: vi.fn(),
  gitOpContinue: vi.fn(),
  gitOpState: vi.fn(),
  gitStashCount: vi.fn(),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
  toastErrorWithNote: vi.fn(),
}));
// The banner's AI action reads the provider's key; it is out of this suite.
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => false,
  useReviewConfigured: () => false,
}));

const REPO = "C:/repo-a";
const REPO_B = "C:/repo-b";
const PICK = "abcdef0123".repeat(4);
const NEXT_PICK = "bcdef01234".repeat(4);
const OLD_SKIP = "Commit skipped — your resolution left nothing to commit.";
const AGREED_SKIP = "Commit skipped. Your uncommitted changes are untouched.";
const NOTICE =
  "The cherry-pick is paused with nothing staged. Stage the files that belong to it, or press Continue cherry-pick again to skip this commit.";

const ask = (pick: string, ...paths: string[]): OpContinueOutcome => ({
  kind: "askToSkip",
  pick,
  paths,
});

let info: ReturnType<typeof vi.spyOn>;
let success: ReturnType<typeof vi.spyOn>;
let warning: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.mocked(gitOpContinue).mockReset();
  vi.mocked(gitOpAbort).mockReset();
  vi.mocked(gitDropStashBySha).mockReset();
  vi.mocked(toastError).mockClear();
  vi.mocked(toastErrorWithNote).mockClear();
  info = vi.spyOn(toast, "info");
  success = vi.spyOn(toast, "success");
  warning = vi.spyOn(toast, "warning");
  vi.mocked(gitStashCount).mockResolvedValue(0);
  vi.mocked(gitOpAbortLosses).mockResolvedValue({ paths: [], keep: "nothing" });
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
});

afterEach(() => {
  info.mockRestore();
  success.mockRestore();
  warning.mockRestore();
  act(() => {
    // sonner would hand these to the next case's Toaster.
    toast.dismiss();
    useConfirm.getState().answer(false);
    useUiStore.setState(useUiStore.getInitialState(), true);
  });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

/** What git_op_state answers; null = no operation in progress. */
function opIs(op: RepoOp | null) {
  vi.mocked(gitOpState).mockResolvedValue({
    merging: op === "merge",
    rebasing: op === "rebase",
    cherryPicking: op === "cherry-pick",
    reverting: op === "revert",
    editPaused: false,
    rebaseStop: null,
  });
}

function Harness({ repo }: { repo: string }) {
  const landing = useRef<HTMLSpanElement>(null);
  return (
    <>
      <ConflictBanner
        repoPath={repo}
        conflictedPaths={[]}
        statusUpdatedAt={Date.now()}
        landingRef={landing}
      />
      <span ref={landing} tabIndex={-1} data-testid="landing" />
      <ConfirmDialogHost />
    </>
  );
}

// The last render's client, for tests that refetch.
let bannerClient: QueryClient;

/** The banner on a paused operation, or on none; nothing pressed yet. */
async function renderIdle(op: RepoOp | null = "cherry-pick") {
  opIs(op);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  bannerClient = client;
  client.setQueryData(settingsKeys.settings, structuredClone(DEFAULT_SETTINGS));
  const tree = (repo: string, active = true) => (
    <QueryClientProvider client={client}>
      <TabPanel active={active}>
        <Harness repo={repo} />
      </TabPanel>
    </QueryClientProvider>
  );
  const { rerender } = render(tree(REPO));
  const label = op === "merge" ? "Finish merge" : "Continue cherry-pick";
  const user = userEvent.setup();
  if (op !== null) await screen.findByRole("button", { name: label });
  return {
    user,
    // Reached behind the open prompt too, which hides the page from roles.
    button: () => screen.getByText(label).closest("button"),
    show: (repo: string) => {
      act(() => useUiStore.setState({ repoPath: repo }));
      rerender(tree(repo));
    },
    /** Another tab over this one, and back. */
    hideAndShow: async (meanwhile?: () => Promise<void>) => {
      rerender(tree(REPO, false));
      await meanwhile?.();
      rerender(tree(REPO));
    },
  };
}

/** {@link renderIdle} with Continue pressed. */
async function renderBanner(op: RepoOp = "cherry-pick") {
  const banner = await renderIdle(op);
  await banner.user.click(banner.button() as HTMLElement);
  return banner;
}

const prompt = () => screen.findByRole("dialog");
const promptGone = () =>
  waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
const answers = (...outcomes: OpContinueOutcome[]) => {
  for (const outcome of outcomes)
    vi.mocked(gitOpContinue).mockResolvedValueOnce(outcome);
};

it("asks with the files named, the button neither busy nor pressable behind it", async () => {
  answers(ask(PICK, "src/a.txt", "b.txt"));
  const { button } = await renderBanner();
  const dialog = await prompt();
  expect(dialog).toHaveAccessibleName("Skip the cherry-pick?");
  expect(dialog).toHaveTextContent("If the changes in a.txt and b.txt belong");
  expect(gitOpContinue).toHaveBeenCalledExactlyOnceWith(
    REPO,
    "cherry-pick",
    undefined,
  );
  await waitFor(() =>
    expect(button()).not.toHaveAttribute("aria-disabled", "true"),
  );
  expect(button()?.querySelector("svg")).toBeNull();
  expect(button()?.closest("[aria-hidden=true], [inert]")).not.toBeNull();
});

it("Go back calls nothing more and returns focus to Continue", async () => {
  answers(ask(PICK, "a.txt"));
  const { user, button } = await renderBanner();
  await prompt();
  await user.click(screen.getByRole("button", { name: "Go back" }));
  await promptGone();
  await waitFor(() => expect(button()).toHaveFocus());
  expect(gitOpContinue).toHaveBeenCalledTimes(1);
  expect(info).not.toHaveBeenCalled();
  expect(success).not.toHaveBeenCalled();
});

it("Go back returns focus to Continue when its click left focus nowhere", async () => {
  let answer!: (o: OpContinueOutcome) => void;
  vi.mocked(gitOpContinue).mockImplementationOnce(
    () => new Promise((resolve) => (answer = resolve)),
  );
  const { user, button } = await renderBanner();
  // WebKit gives a clicked button no focus.
  act(() => button()?.blur());
  expect(document.body).toHaveFocus();
  await act(async () => answer(ask(PICK, "a.txt")));
  await prompt();
  await user.click(screen.getByRole("button", { name: "Go back" }));
  await promptGone();
  await waitFor(() => expect(button()).toHaveFocus());
});

it("keeps its focus while the first call runs", async () => {
  vi.mocked(gitOpContinue).mockReturnValue(new Promise(() => undefined));
  const { button } = await renderBanner();
  await waitFor(() =>
    expect(button()).toHaveAttribute("aria-disabled", "true"),
  );
  // Natively disabled, a browser would drop the focus its press left there.
  expect(button()).not.toHaveAttribute("disabled");
  expect(button()).toHaveAccessibleDescription("An operation is in progress");
  expect(button()).toHaveFocus();
});

it("Skip sends exactly the pick asked about, says so, and lands focus once the strip is gone", async () => {
  answers(ask(PICK, "a.txt"), { kind: "skipped" });
  const { user } = await renderBanner();
  await prompt();
  opIs(null);
  await user.click(screen.getByRole("button", { name: "Skip cherry-pick" }));
  await waitFor(() => expect(info.mock.calls).toEqual([[AGREED_SKIP]]));
  expect(vi.mocked(gitOpContinue).mock.calls).toEqual([
    [REPO, "cherry-pick", undefined],
    [REPO, "cherry-pick", PICK],
  ]);
  await promptGone();
  await waitFor(() =>
    expect(screen.queryByText("Continue cherry-pick")).toBeNull(),
  );
  await waitFor(() => expect(screen.getByTestId("landing")).toHaveFocus());
});

it("lands focus when the strip goes only after the prompt has closed", async () => {
  answers(ask(PICK, "a.txt"), { kind: "skipped" });
  const { user, button } = await renderBanner();
  await prompt();
  // The re-read after the skip is slow, so the strip outlives the prompt.
  let settle!: () => void;
  const slow = new Promise<void>((resolve) => (settle = resolve));
  const before = await gitOpState(REPO);
  vi.mocked(gitOpState).mockImplementation(async () => {
    await slow;
    return { ...before, cherryPicking: false };
  });
  await user.click(screen.getByRole("button", { name: "Skip cherry-pick" }));
  await promptGone();
  await waitFor(() => expect(info).toHaveBeenCalledWith(AGREED_SKIP));
  await waitFor(() => expect(button()).toHaveFocus());
  await act(async () => settle());
  await waitFor(() =>
    expect(screen.queryByText("Continue cherry-pick")).toBeNull(),
  );
  expect(screen.getByTestId("landing")).toHaveFocus();
});

it("gives the notice when the yes finds another pick, whose question waits for a press", async () => {
  answers(
    ask(PICK, "a.txt"),
    ask(NEXT_PICK, "b.txt"),
    ask(NEXT_PICK, "b.txt"),
    { kind: "skipped" },
  );
  const { user, button } = await renderBanner();
  await prompt();
  await user.click(screen.getByRole("button", { name: "Skip cherry-pick" }));
  await waitFor(() => expect(warning.mock.calls).toEqual([[NOTICE]]));
  expect(useConfirm.getState().request).toBeNull();
  expect(info).not.toHaveBeenCalled();
  await promptGone();
  await waitFor(() => expect(button()).toHaveFocus());
  await user.click(
    screen.getByRole("button", { name: "Continue cherry-pick" }),
  );
  expect(await prompt()).toHaveTextContent("the changes in b.txt belong");
  await user.click(screen.getByRole("button", { name: "Skip cherry-pick" }));
  await waitFor(() => expect(info).toHaveBeenCalledWith(AGREED_SKIP));
  expect(vi.mocked(gitOpContinue).mock.calls.map((c) => c[2])).toEqual([
    undefined,
    PICK,
    undefined,
    NEXT_PICK,
  ]);
});

it("skips without a question under the old line", async () => {
  answers({ kind: "skipped" });
  await renderBanner();
  await waitFor(() => expect(info.mock.calls).toEqual([[OLD_SKIP]]));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each<[RepoOp, string]>([
  ["cherry-pick", "Cherry-picking continued"],
  ["merge", "Merge completed"],
])("a completed %s says %s", async (op, line) => {
  answers({ kind: "completed" });
  await renderBanner(op);
  await waitFor(() => expect(success.mock.calls).toEqual([[line]]));
  expect(info).not.toHaveBeenCalled();
});

it("a yes that commits after all says it continued", async () => {
  answers(ask(PICK, "a.txt"), { kind: "completed" });
  const { user } = await renderBanner();
  await prompt();
  await user.click(screen.getByRole("button", { name: "Skip cherry-pick" }));
  await waitFor(() =>
    expect(success.mock.calls).toEqual([["Cherry-picking continued"]]),
  );
  expect(info).not.toHaveBeenCalled();
});

it("a repository switch while the prompt is up skips nothing", async () => {
  answers(ask(PICK, "a.txt"));
  const { show } = await renderBanner();
  await prompt();
  show(REPO_B);
  await promptGone();
  expect(gitOpContinue).toHaveBeenCalledTimes(1);
  // The prompt store builds its notice from the title.
  await waitFor(() =>
    expect(info.mock.calls).toEqual([
      [
        "Didn't skip the cherry-pick in repo-a — you switched repositories while the dialog was open.",
      ],
    ]),
  );
});

/** Queues a Continue whose answer stays out until one of these is called. */
function heldContinue() {
  let answer!: (o: OpContinueOutcome) => void;
  let fail!: (e: unknown) => void;
  vi.mocked(gitOpContinue).mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
  );
  return {
    answer: (o: OpContinueOutcome) => act(async () => answer(o)),
    fail: (e: unknown) => act(async () => fail(e)),
  };
}

/** A Continue whose answer is still out. */
async function renderWaiting(op?: RepoOp) {
  const run = heldContinue();
  return { ...(await renderBanner(op)), ...run };
}

it.each<[string, OpContinueOutcome]>([
  ["a question", ask(PICK, "a.txt")],
  ["a late find", { kind: "nothingStaged" }],
])(
  "names the repository left meanwhile when %s comes back",
  async (_name, outcome) => {
    const { answer, show } = await renderWaiting();
    show(REPO_B);
    await answer(outcome);
    expect(info.mock.calls).toEqual([
      [
        "You switched repositories before the cherry-pick finished — it's still paused in repo-a.",
      ],
    ]);
    expect(warning).not.toHaveBeenCalled();
    expect(useConfirm.getState().request).toBeNull();
    expect(gitOpContinue).toHaveBeenCalledTimes(1);
  },
);

it("asks in the task that brings the answer", async () => {
  const { answer } = await renderWaiting();
  await answer(ask(PICK, "a.txt"));
  expect(useConfirm.getState().request?.title).toBe("Skip the cherry-pick?");
  expect(warning).not.toHaveBeenCalled();
});

it("a pick found empty after the hooks ran gives the notice, never a question", async () => {
  const { answer, button } = await renderWaiting();
  await answer({ kind: "nothingStaged" });
  expect(warning.mock.calls).toEqual([[NOTICE]]);
  expect(useConfirm.getState().request).toBeNull();
  await waitFor(() =>
    expect(button()).not.toHaveAttribute("aria-disabled", "true"),
  );
  expect(button()).toHaveFocus();
});

/** The Changes list's Discard prompt: a dialog of its own, not the shared one. */
function LocalDiscard({ onDiscard }: { onDiscard: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <ConfirmDialog
      open={open}
      title="Discard changes?"
      body="Other body"
      confirmLabel="Discard"
      onCancel={() => setOpen(false)}
      onConfirm={() => {
        setOpen(false);
        onDiscard();
      }}
    />
  );
}

it.each(["local", "shared"] as const)(
  "leaves a %s prompt alone and gives the notice instead of the question",
  async (kind) => {
    const { user, answer } = await renderWaiting();
    const discarded = vi.fn();
    if (kind === "local") render(<LocalDiscard onDiscard={discarded} />);
    else
      act(() => {
        void useConfirm
          .getState()
          .ask({
            title: "Discard changes?",
            body: "Other body",
            confirmLabel: "Discard",
          })
          .then((ok) => {
            if (ok) discarded();
          });
      });
    await screen.findByRole("dialog", { name: "Discard changes?" });
    await answer(ask(PICK, "a.txt"));
    expect(warning.mock.calls).toEqual([[NOTICE]]);
    expect(screen.getByRole("dialog")).toHaveTextContent("Other body");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(discarded).toHaveBeenCalledTimes(1));
    await promptGone();
    expect(useConfirm.getState().request).toBeNull();
    expect(gitOpContinue).toHaveBeenCalledTimes(1);
  },
);

it("a failed skip shows its error and leaves the pick paused", async () => {
  const error = { kind: "command", message: "boom" };
  answers(ask(PICK, "a.txt"));
  vi.mocked(gitOpContinue).mockRejectedValueOnce(error);
  const { user, button } = await renderBanner();
  await prompt();
  await user.click(screen.getByRole("button", { name: "Skip cherry-pick" }));
  await waitFor(() => expect(toastError).toHaveBeenCalledWith(error));
  expect(info).not.toHaveBeenCalled();
  await promptGone();
  await waitFor(() => expect(button()).toHaveFocus());
});

const abortButton = () => screen.getByText("Abort").closest("button");

/** Waits until Abort and Continue are both held, or both free. */
const heldButtons = (held: boolean) =>
  waitFor(() => {
    for (const label of ["Abort", "Continue cherry-pick"])
      expect(
        screen
          .getByText(label)
          .closest("button")
          ?.getAttribute("aria-disabled") === "true",
      ).toBe(held);
  });

it("a Continue holds only its own repository, there and back", async () => {
  const { user, button, show, answer } = await renderWaiting();
  await heldButtons(true);
  show(REPO_B);
  await heldButtons(false);
  expect(button()?.querySelector("svg")).toBeNull();
  const inB = heldContinue();
  await user.click(button() as HTMLElement);
  expect(vi.mocked(gitOpContinue).mock.calls.map((c) => c[0])).toEqual([
    REPO,
    REPO_B,
  ]);
  await inB.answer({ kind: "completed" });
  expect(success.mock.calls).toEqual([["Cherry-picking continued"]]);
  await heldButtons(false);
  show(REPO);
  await heldButtons(true);
  expect(button()?.querySelector("svg")).not.toBeNull();
  await answer({ kind: "completed" });
  await heldButtons(false);
  expect(button()?.querySelector("svg")).toBeNull();
});

it("a second press made before the first one rendered sends nothing", async () => {
  heldContinue();
  const { button } = await renderIdle();
  act(() => {
    button()?.click();
    button()?.click();
  });
  await heldButtons(true);
  expect(gitOpContinue).toHaveBeenCalledTimes(1);
});

it.each<[string, RepoOp, OpContinueOutcome, string]>([
  [
    "cherry-pick",
    "cherry-pick",
    { kind: "completed" },
    "Cherry-picking continued in repo-a",
  ],
  ["merge", "merge", { kind: "completed" }, "Merge completed in repo-a"],
  [
    "skip",
    "cherry-pick",
    { kind: "skipped" },
    "Commit skipped in repo-a — your resolution left nothing to commit.",
  ],
])(
  "a %s that lands after the switch names its repository",
  async (_name, op, outcome, line) => {
    const { show, answer } = await renderWaiting(op);
    show(REPO_B);
    await answer(outcome);
    expect([...success.mock.calls, ...info.mock.calls]).toEqual([[line]]);
  },
);

it("an agreed skip that lands after the switch names its repository", async () => {
  answers(ask(PICK, "a.txt"));
  const { user, show } = await renderBanner();
  await prompt();
  const { answer } = heldContinue();
  await user.click(screen.getByRole("button", { name: "Skip cherry-pick" }));
  await promptGone();
  show(REPO_B);
  await answer({ kind: "skipped" });
  expect(info.mock.calls).toEqual([
    ["Commit skipped in repo-a. Your uncommitted changes are untouched."],
  ]);
});

it("a Continue that fails after the switch names its repository", async () => {
  const error = { kind: "command", message: "boom" };
  const { show, fail } = await renderWaiting();
  show(REPO_B);
  await fail(error);
  expect(vi.mocked(toastErrorWithNote).mock.calls).toEqual([
    [error, "In repo-a"],
  ]);
  expect(toastError).not.toHaveBeenCalled();
});

it("a failure in the repository left keeps the focus landing of the one on screen", async () => {
  const { user, button, show, fail } = await renderWaiting();
  show(REPO_B);
  await heldButtons(false);
  const inB = heldContinue();
  await user.click(button() as HTMLElement);
  await fail({ kind: "command", message: "boom" });
  opIs(null);
  await inB.answer({ kind: "completed" });
  await waitFor(() =>
    expect(screen.queryByText("Continue cherry-pick")).toBeNull(),
  );
  await waitFor(() => expect(screen.getByTestId("landing")).toHaveFocus());
});

it("a failure in the repository left spares a claim whose own Continue has settled", async () => {
  const { user, button, show, fail } = await renderWaiting();
  show(REPO_B);
  await heldButtons(false);
  answers({ kind: "completed" });
  // The re-read after B's Continue is slow, so B's strip is still up when A fails.
  let settle!: () => void;
  const slow = new Promise<void>((resolve) => (settle = resolve));
  const before = await gitOpState(REPO_B);
  vi.mocked(gitOpState).mockImplementation(async () => {
    await slow;
    return { ...before, cherryPicking: false };
  });
  await user.click(button() as HTMLElement);
  await waitFor(() => expect(success).toHaveBeenCalledTimes(1));
  await fail({ kind: "command", message: "boom" });
  expect(button()).toBeInTheDocument();
  await act(async () => settle());
  await waitFor(() =>
    expect(screen.queryByText("Continue cherry-pick")).toBeNull(),
  );
  await waitFor(() => expect(screen.getByTestId("landing")).toHaveFocus());
});

describe("an Abort still running when the user leaves", () => {
  async function leaveMidAbort() {
    let settle!: (unseen: OpAbortLosses | null) => void;
    let fail!: (e: unknown) => void;
    vi.mocked(gitOpAbort).mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          settle = resolve;
          fail = reject;
        }),
    );
    const banner = await renderIdle();
    await banner.user.click(abortButton() as HTMLElement);
    await prompt();
    await banner.user.click(
      screen.getByRole("button", { name: "Abort cherry-pick" }),
    );
    expect(gitOpAbort).toHaveBeenCalledExactlyOnceWith(REPO, "cherry-pick", []);
    banner.show(REPO_B);
    await promptGone();
    await heldButtons(false);
    return {
      ...banner,
      settle: (unseen: OpAbortLosses | null = null) =>
        act(async () => settle(unseen)),
      fail: (e: unknown) => act(async () => fail(e)),
    };
  }

  it("leaves the next repository's open dialog open", async () => {
    const { user, settle } = await leaveMidAbort();
    await user.click(abortButton() as HTMLElement);
    await prompt();
    await settle();
    expect(success.mock.calls).toEqual([["Aborted the cherry-pick in repo-a"]]);
    // Outlasts the dialog's own exit, which removes it a few frames late.
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(screen.getByRole("dialog")).toHaveAccessibleName(
      "Abort the cherry-pick?",
    );
    expect(
      screen.getByRole("button", { name: "Abort cherry-pick" }),
    ).toBeEnabled();
  });

  it("ignores a second Abort press made before the first one rendered", async () => {
    vi.mocked(gitOpAbort).mockReturnValue(new Promise(() => undefined));
    const { user } = await renderIdle();
    await user.click(abortButton() as HTMLElement);
    await prompt();
    const confirm = screen.getByRole("button", { name: "Abort cherry-pick" });
    act(() => {
      confirm.click();
      confirm.click();
    });
    await waitFor(() =>
      expect(confirm).toHaveAttribute("aria-disabled", "true"),
    );
    expect(gitOpAbort).toHaveBeenCalledTimes(1);
  });

  it("still holds its own repository on the way back", async () => {
    const { show, settle } = await leaveMidAbort();
    show(REPO);
    await prompt();
    const confirm = screen.getByRole("button", { name: /Abort cherry-pick/ });
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm.querySelector("svg")).not.toBeNull();
    await heldButtons(true);
    await settle();
    await promptGone();
    expect(success.mock.calls).toEqual([["Aborted the cherry-pick"]]);
    await heldButtons(false);
  });

  const NEW_NAMES: OpAbortLosses = { paths: ["new.ts"], keep: "unstage" };
  /** The state of the operation as the next read finds it. */
  const reread = async (op: RepoOp | null) => {
    opIs(op);
    await act(() =>
      bannerClient.invalidateQueries({
        queryKey: opStateOptions(REPO).queryKey,
      }),
    );
  };

  it("asks again over new names on the way back, while the operation runs", async () => {
    const { show, settle } = await leaveMidAbort();
    await settle(NEW_NAMES);
    expect(screen.queryByRole("dialog")).toBeNull();
    show(REPO);
    expect(await prompt()).toHaveTextContent("new.ts");
    expect(success).not.toHaveBeenCalled();
  });

  it.each([
    ["before the user is back", true],
    ["while the answer is still out", false],
  ])(
    "keeps no question for the next operation when its own ended %s",
    async (_, isEarly) => {
      const { show, settle, user } = await leaveMidAbort();
      if (isEarly) await settle(NEW_NAMES);
      show(REPO);
      await prompt();
      if (!isEarly) await user.keyboard("{Escape}");
      await reread(null);
      await promptGone();
      if (!isEarly) await settle(NEW_NAMES);
      await reread("cherry-pick");
      await waitFor(() => expect(abortButton()).toBeInTheDocument());
      // Outlasts the frames a dialog takes to open.
      await act(() => new Promise((r) => setTimeout(r, 100)));
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("names its repository when it fails", async () => {
    const error = { kind: "command", message: "boom" };
    const { fail } = await leaveMidAbort();
    await fail(error);
    expect(vi.mocked(toastErrorWithNote).mock.calls).toEqual([
      [error, "In repo-a"],
    ]);
  });
});

describe("focus work that outlives a repository switch", () => {
  const SHA = "abcdef0123".repeat(4);
  const landing = () => screen.getByTestId("landing");
  /** Outlasts the wait for a closing dialog (300 ms at most). */
  const outlast = () => act(() => new Promise((r) => setTimeout(r, 350)));

  // Control: drop the rescue's repository check; red: the away row.
  it.each(["home", "away"])(
    "an agreed skip that ends with the user %s",
    async (where) => {
      answers(ask(PICK, "a.txt"));
      const { user, show } = await renderBanner();
      await prompt();
      const { answer } = heldContinue();
      await user.click(
        screen.getByRole("button", { name: "Skip cherry-pick" }),
      );
      await promptGone();
      if (where === "away") show(REPO_B);
      // The strip stays up, so only the rescue can move focus.
      act(() => (document.activeElement as HTMLElement | null)?.blur());
      expect(document.body).toHaveFocus();
      await answer({ kind: "skipped" });
      await outlast();
      if (where === "away") expect(document.body).toHaveFocus();
      else expect(landing()).toHaveFocus();
    },
  );

  // Control: drop the check inside the wait only; red here, green above, since the
  // switch comes between the run's end and the rescue.
  it("a skip that ends just before the switch", async () => {
    answers(ask(PICK, "a.txt"), { kind: "skipped" });
    const { user, show } = await renderBanner();
    await prompt();
    await user.click(screen.getByRole("button", { name: "Skip cherry-pick" }));
    await waitFor(() => expect(info).toHaveBeenCalledWith(AGREED_SKIP));
    show(REPO_B);
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await outlast();
    expect(document.body).toHaveFocus();
  });

  // Control: answer the hook from any repository's claim; red.
  it("a Continue left running claims nothing when the next repository's strip goes", async () => {
    // B visited first: its operation is cached, so the switch swaps no strip and
    // the claim is still standing when B's own strip goes.
    const { user, button, show } = await renderIdle();
    show(REPO_B);
    await screen.findByRole("button", { name: "Continue cherry-pick" });
    show(REPO);
    heldContinue();
    await user.click(button() as HTMLElement);
    await heldButtons(true);
    show(REPO_B);
    await heldButtons(false);
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    opIs(null);
    await act(() => bannerClient.invalidateQueries());
    await waitFor(() =>
      expect(screen.queryByText("Continue cherry-pick")).toBeNull(),
    );
    expect(document.body).toHaveFocus();
  });

  // Controls: keep the claim when it is dropped, when the hook has used it, or when the
  // run ends away; red: that claim's rows. Use it up on either edge of the strip; red:
  // the keyboard case below.
  it.each([
    ["dropped", "a switch there and back"],
    ["dropped", "a hide and show"],
    ["used", "a switch there and back"],
    ["used", "a hide and show"],
    ["settled away", "a switch there and back"],
    ["settled away", "a hide and show"],
    ["still running", "a switch there and back"],
    ["still running", "a hide and show"],
  ])("a claim %s, after %s", async (claim, trip) => {
    const { show, hideAndShow, answer, fail } = await renderWaiting();
    const stripGone = async () => {
      opIs(null);
      await act(() => bannerClient.invalidateQueries());
      await waitFor(() =>
        expect(screen.queryByText("Continue cherry-pick")).toBeNull(),
      );
    };
    if (claim === "dropped") await fail({ kind: "command", message: "boom" });
    if (claim === "used") {
      await answer({ kind: "completed" });
      await stripGone();
      await waitFor(() => expect(landing()).toHaveFocus());
      opIs("cherry-pick");
      await act(() => bannerClient.invalidateQueries());
      await screen.findByRole("button", { name: "Continue cherry-pick" });
    }
    if (trip === "a hide and show")
      await hideAndShow(async () => {
        if (claim === "settled away") await answer({ kind: "completed" });
      });
    else {
      show(REPO_B);
      await heldButtons(false);
      if (claim === "settled away") await answer({ kind: "completed" });
      show(REPO);
    }
    await heldButtons(claim === "still running");
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await stripGone();
    if (claim === "still running") expect(landing()).toHaveFocus();
    else expect(document.body).toHaveFocus();
  });

  // Controls: answer the hook from any repository's claim; red: both rows in B. Use the
  // claim up as the strip comes back; red: both rows at the end.
  it.each(["not read yet", "cached"])(
    "a keyboard Continue left for a repository with no operation, its state %s",
    async (state) => {
      let running = true;
      const { user, button, show } = await renderIdle();
      const paused = await gitOpState(REPO);
      vi.mocked(gitOpState).mockImplementation(async (repo) => ({
        ...paused,
        cherryPicking: repo === REPO && running,
      }));
      const stripGone = () =>
        waitFor(() =>
          expect(screen.queryByText("Continue cherry-pick")).toBeNull(),
        );
      if (state === "cached") {
        show(REPO_B);
        await stripGone();
        show(REPO);
        await screen.findByRole("button", { name: "Continue cherry-pick" });
      }
      const { answer } = heldContinue();
      act(() => button()?.focus());
      await user.keyboard("{Enter}");
      await heldButtons(true);
      expect(button()).toHaveFocus();
      show(REPO_B);
      await stripGone();
      expect(document.body).toHaveFocus();
      show(REPO);
      await heldButtons(true);
      expect(document.body).toHaveFocus();
      running = false;
      await answer({ kind: "completed" });
      await stripGone();
      await waitFor(() => expect(landing()).toHaveFocus());
    },
  );

  // Control: keep one claim for every repository; red.
  it("a Continue in each repository keeps its own claim", async () => {
    const { user, button, show, answer } = await renderWaiting();
    show(REPO_B);
    await heldButtons(false);
    heldContinue();
    await user.click(button() as HTMLElement);
    await heldButtons(true);
    show(REPO);
    await heldButtons(true);
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    opIs(null);
    await answer({ kind: "completed" });
    await waitFor(() => expect(landing()).toHaveFocus());
  });

  // Control: drop the settle's check for a strip; red.
  it("a Continue whose strip went out of sight claims nothing of the next operation", async () => {
    const { show, answer } = await renderWaiting();
    const gone = () =>
      waitFor(() =>
        expect(screen.queryByText("Continue cherry-pick")).toBeNull(),
      );
    opIs(null);
    show(REPO_B);
    await gone();
    // The strip ended while the user was away, the command still running.
    bannerClient.setQueryData(
      opStateOptions(REPO).queryKey,
      await gitOpState(REPO),
    );
    show(REPO);
    expect(screen.queryByText("Continue cherry-pick")).toBeNull();
    await answer({ kind: "completed" });
    opIs("cherry-pick");
    await act(() => bannerClient.invalidateQueries());
    await screen.findByRole("button", { name: "Continue cherry-pick" });
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    opIs(null);
    await act(() => bannerClient.invalidateQueries());
    await gone();
    expect(document.body).toHaveFocus();
  });

  // A strip that goes while the user is away gives the hook no edge. Controls: drop the
  // effect after the hook; red: settled. Drop its `running` term; red: still running.
  it.each(["settled", "still running"])(
    "a claim %s when its strip goes unseen",
    async (claim) => {
      const { show, answer } = await renderWaiting();
      const paused = await gitOpState(REPO);
      const strip = () => screen.queryByText("Continue cherry-pick");
      const opInA = async (cherryPicking: boolean) => {
        vi.mocked(gitOpState).mockImplementation(async (repo) => ({
          ...paused,
          cherryPicking: repo === REPO && cherryPicking,
        }));
        await act(() =>
          bannerClient.invalidateQueries({
            queryKey: opStateOptions(REPO).queryKey,
            refetchType: "all",
          }),
        );
      };
      if (claim === "settled") {
        // The re-read stays out, so the strip is still up when the answer lands.
        vi.mocked(gitOpState).mockReturnValue(new Promise(() => undefined));
        await answer({ kind: "completed" });
        await heldButtons(false);
      }
      vi.mocked(gitOpState).mockResolvedValue({
        ...paused,
        cherryPicking: false,
      });
      show(REPO_B);
      await waitFor(() => expect(strip()).toBeNull());
      await opInA(false);
      show(REPO);
      await act(async () => undefined);
      expect(strip()).toBeNull();
      await opInA(true);
      await screen.findByRole("button", { name: /Continue cherry-pick/ });
      act(() => (document.activeElement as HTMLElement | null)?.blur());
      await opInA(false);
      await waitFor(() => expect(strip()).toBeNull());
      if (claim === "settled") expect(document.body).toHaveFocus();
      else expect(landing()).toHaveFocus();
    },
  );

  const mark = (repoPath: string) =>
    useStashReapplyMarker.getState().record(
      {
        repoPath,
        stashSha: SHA,
        holdsStaged: false,
        operationLabel: "pull",
        recordedAt: 0,
      },
      discardsEndedIn(repoPath),
    );
  const dropButton = () => screen.findByRole("button", { name: /^Drop/ });

  /** The strip over a kept backup stash, with Drop pressed. */
  async function askToDrop() {
    vi.mocked(gitStashCount).mockResolvedValue(1);
    const banner = await renderIdle(null);
    act(() => mark(REPO));
    await banner.user.click(await dropButton());
    await prompt();
    return banner;
  }

  // Control: drop the cancelled confirm's repository check; red: the switch row.
  it.each(["Cancel", "a switch"])(
    "a drop question closed by %s",
    async (how) => {
      const { user, show } = await askToDrop();
      if (how === "Cancel")
        await user.click(screen.getByRole("button", { name: "Cancel" }));
      else {
        show(REPO_B);
        act(() => mark(REPO_B));
      }
      // Base UI has returned focus by the time the dialog is gone; the refocus under
      // test runs a frame later.
      await promptGone();
      act(() => (document.activeElement as HTMLElement | null)?.blur());
      await outlast();
      if (how === "Cancel") expect(await dropButton()).toHaveFocus();
      else {
        expect(await dropButton()).toBeInTheDocument();
        expect(document.body).toHaveFocus();
      }
    },
  );

  // Control: drop the rescue's repository check; red: both away rows.
  it.each([
    ["fails", "home"],
    ["fails", "away"],
    ["lands", "away"],
  ])("a drop that %s with the user %s", async (how, where) => {
    let settle!: () => void;
    vi.mocked(gitDropStashBySha).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          settle = () =>
            how === "fails"
              ? reject({ kind: "git", message: "boom" })
              : resolve({ kind: "dropped" });
        }),
    );
    const { user, show } = await askToDrop();
    await user.click(screen.getByRole("button", { name: "Drop stash" }));
    await waitFor(() => expect(gitDropStashBySha).toHaveBeenCalledTimes(1));
    await promptGone();
    if (where === "away") show(REPO_B);
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await act(async () => settle());
    await outlast();
    if (where === "away") expect(document.body).toHaveFocus();
    else expect(await dropButton()).toHaveFocus();
  });

  it("a drop that took another stash names it, and Recover opens the recovery", async () => {
    // sonner captures the pointer on any press in a toast.
    Element.prototype.setPointerCapture ??= () => undefined;
    const recoverLostWork = vi.fn();
    vi.mocked(gitDropStashBySha).mockResolvedValue({
      kind: "restoreFailed",
      droppedSha: NEXT_PICK,
    });
    const { user } = await askToDrop();
    render(
      <>
        <HotkeyAction id="recover-lost-work" run={recoverLostWork} />
        <Toaster />
      </>,
    );
    await user.click(screen.getByRole("button", { name: "Drop stash" }));
    expect(
      await screen.findByText(
        "The stash list changed — a different stash (bcdef01) was dropped and couldn't be restored. Recover it under View stashes → Recoverable.",
      ),
    ).toBeInTheDocument();
    await promptGone();
    expect(recoverLostWork).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Recover" }));
    expect(recoverLostWork).toHaveBeenCalledTimes(1);
  });

  it.each(["before", "after"])(
    "Recover opens no other repository's recovery when the user left %s the drop settled",
    async (left) => {
      Element.prototype.setPointerCapture ??= () => undefined;
      const recoverLostWork = vi.fn();
      let settle!: () => void;
      vi.mocked(gitDropStashBySha).mockImplementation(
        () =>
          new Promise((resolve) => {
            settle = () =>
              resolve({ kind: "restoreFailed", droppedSha: NEXT_PICK });
          }),
      );
      const { user, show } = await askToDrop();
      render(
        <>
          <HotkeyAction id="recover-lost-work" run={recoverLostWork} />
          <Toaster />
        </>,
      );
      await user.click(screen.getByRole("button", { name: "Drop stash" }));
      await promptGone();
      if (left === "before") show(REPO_B);
      await act(async () => settle());
      const text = `${left === "before" ? "In repo-a · " : ""}The stash list changed — a different stash (bcdef01) was dropped and couldn't be restored. Recover it under View stashes → Recoverable.`;
      expect(await screen.findByText(text)).toBeInTheDocument();
      if (left === "after") show(REPO_B);

      await user.click(screen.getByRole("button", { name: "Recover" }));
      expect(recoverLostWork).not.toHaveBeenCalled();
      expect(info).toHaveBeenLastCalledWith(
        "Waiting in repo-a — switch back to see it.",
      );
      // Outlasts sonner's exit, which a press that closes the toast starts.
      await act(() => new Promise((done) => setTimeout(done, 400)));
      expect(screen.getByText(text)).toBeInTheDocument();

      show(REPO);
      await user.click(screen.getByRole("button", { name: "Recover" }));
      expect(recoverLostWork).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByText(text)).toBeNull());
    },
  );

  // The confirmed offer moved on, so its focus is placed outright. Control: drop
  // that placement's repository check; red: the away row.
  it.each(["home", "away"])(
    "a drop whose stash moved on, with the user %s after it",
    async (where) => {
      const { user, show } = await askToDrop();
      act(() =>
        useStashReapplyMarker.setState((s) => ({
          marker: s.marker && { ...s.marker, stashSha: NEXT_PICK },
        })),
      );
      await user.click(screen.getByRole("button", { name: "Drop stash" }));
      await waitFor(() => expect(info).toHaveBeenCalledTimes(1));
      expect(gitDropStashBySha).not.toHaveBeenCalled();
      if (where === "away") {
        show(REPO_B);
        act(() => (document.activeElement as HTMLElement | null)?.blur());
      }
      await outlast();
      if (where === "away") expect(document.body).toHaveFocus();
      else expect(await dropButton()).toHaveFocus();
    },
  );
});
