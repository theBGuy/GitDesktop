// Continue on a cherry-pick with nothing staged: the banner asks before the pick
// is skipped, and a yes covers exactly the pick that was asked about. A run holds
// and reports for its own repository, also after the user left it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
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
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { ConflictBanner } from "@/features/repository/ConflictBanner";
import {
  gitOpAbort,
  gitOpContinue,
  gitOpState,
  gitStashCount,
} from "@/lib/git/api";
import type { OpContinueOutcome, RepoOp } from "@/lib/git/types";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitOpAbort: vi.fn(),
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
  vi.mocked(toastError).mockClear();
  vi.mocked(toastErrorWithNote).mockClear();
  info = vi.spyOn(toast, "info");
  success = vi.spyOn(toast, "success");
  warning = vi.spyOn(toast, "warning");
  vi.mocked(gitStashCount).mockResolvedValue(0);
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
});

afterEach(() => {
  info.mockRestore();
  success.mockRestore();
  warning.mockRestore();
  act(() => {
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
        statusUpdatedAt={1}
        landingRef={landing}
      />
      <span ref={landing} tabIndex={-1} data-testid="landing" />
      <ConfirmDialogHost />
    </>
  );
}

/** The banner on a paused operation, nothing pressed yet. */
async function renderIdle(op: RepoOp = "cherry-pick") {
  opIs(op);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(DEFAULT_SETTINGS));
  const tree = (repo: string) => (
    <QueryClientProvider client={client}>
      <Harness repo={repo} />
    </QueryClientProvider>
  );
  const { rerender } = render(tree(REPO));
  const label = op === "merge" ? "Finish merge" : "Continue cherry-pick";
  const user = userEvent.setup();
  await screen.findByRole("button", { name: label });
  return {
    user,
    // Reached behind the open prompt too, which hides the page from roles.
    button: () => screen.getByText(label).closest("button"),
    show: (repo: string) => {
      act(() => useUiStore.setState({ repoPath: repo }));
      rerender(tree(repo));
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
    let settle!: () => void;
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
    expect(gitOpAbort).toHaveBeenCalledExactlyOnceWith(REPO, "cherry-pick");
    banner.show(REPO_B);
    await promptGone();
    await heldButtons(false);
    return {
      ...banner,
      settle: () => act(async () => settle()),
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
    await waitFor(() => expect(confirm).toBeDisabled());
    expect(gitOpAbort).toHaveBeenCalledTimes(1);
  });

  it("still holds its own repository on the way back", async () => {
    const { show, settle } = await leaveMidAbort();
    show(REPO);
    await prompt();
    const confirm = screen.getByRole("button", { name: /Abort cherry-pick/ });
    expect(confirm).toBeDisabled();
    expect(confirm.querySelector("svg")).not.toBeNull();
    await heldButtons(true);
    await settle();
    await promptGone();
    expect(success.mock.calls).toEqual([["Aborted the cherry-pick"]]);
    await heldButtons(false);
  });

  it("names its repository when it fails", async () => {
    const error = { kind: "command", message: "boom" };
    const { fail } = await leaveMidAbort();
    await fail(error);
    expect(vi.mocked(toastErrorWithNote).mock.calls).toEqual([
      [error, "In repo-a"],
    ]);
  });
});
