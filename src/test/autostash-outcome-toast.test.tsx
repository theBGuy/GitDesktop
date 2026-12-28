import { renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, expect, it, vi } from "vitest";
import {
  type AutostashCopy,
  reportAutostashOutcome,
  toastLostStash,
} from "@/features/repository/useStashReapplyRecovery";
import type { AutostashOutcome } from "@/lib/git/api";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useErrorDialog } from "@/lib/stores/error-dialog";
import { useStashReapplyMarker } from "@/lib/stores/stash-reapply-marker";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
  }),
}));

const REPO = "C:/repos/a";
const CONFLICTS =
  "The staged versions of your changes conflict with the new commits and were left in the stash.\na.txt";

const withoutStaging = (stderr: string) =>
  ({
    kind: "reappliedWithoutStaging",
    stderr,
  }) satisfies AutostashOutcome;

const stopped = (
  conflicted: boolean,
  stderr: string,
  holdsStaged = false,
  stashSha: string | null = null,
) =>
  ({
    kind: "reapplyConflicted",
    stderr,
    conflicted,
    stashSha,
    holdsStaged,
  }) satisfies AutostashOutcome;

const opFailed = (
  fields: Partial<Extract<AutostashOutcome, { kind: "opFailedStashKept" }>>,
) =>
  ({
    kind: "opFailedStashKept",
    stderr: "fatal: nope",
    inProgress: false,
    holdsStaged: false,
    restored: false,
    ...fields,
  }) satisfies AutostashOutcome;

const PULL: AutostashCopy = {
  operation: "Pull",
  reapplied: "Pulled.",
  plain: "Pulled.",
};
/** The shape the two switch surfaces pass. */
const SWITCH: AutostashCopy = {
  operation: "Switch",
  reapplied: "Stashed, switched to dev, and reapplied your changes.",
  stashedOnly:
    'Stashed changes and switched to dev — "Pop latest stash" restores them',
  plain: "Switched to dev.",
  stashKept:
    "Couldn't switch to dev — your changes are safely stashed; pop them when you're ready.",
};

const report = (
  outcome: AutostashOutcome = withoutStaging(CONFLICTS),
  copy = PULL,
) =>
  reportAutostashOutcome(outcome, copy, {
    repoPath: REPO,
    operationLabel: "pull",
  });

/** The usual toast's text, whichever style it has. */
const usualText = () => {
  const calls = [
    ...vi.mocked(toast).mock.calls,
    ...vi.mocked(toast.success).mock.calls,
  ];
  expect(calls).toHaveLength(1);
  return calls[0][0];
};

type ToastOptions = Parameters<typeof toast.error>[1];
const press = (options: ToastOptions) => {
  const action = options?.action;
  if (!action || typeof action !== "object" || !("onClick" in action))
    throw new Error("the toast has no action");
  const button = document.createElement("button");
  const blur = vi.spyOn(button, "blur");
  // sonner closes the toast unless the press prevents its default.
  const preventDefault = vi.fn();
  action.onClick({
    currentTarget: button,
    preventDefault,
  } as unknown as Parameters<typeof action.onClick>[0]);
  return {
    label: action.label,
    blur,
    staysOpen: preventDefault.mock.calls.length > 0,
  };
};

const markFor = (repoPath: string) =>
  useStashReapplyMarker.getState().record({
    repoPath,
    stashSha: "a".repeat(40),
    holdsStaged: false,
    operationLabel: "pull",
    recordedAt: 1,
  });

beforeEach(() => {
  vi.clearAllMocks();
  useUiStore.setState({ repoPath: REPO });
  useStashReapplyMarker.setState({ marker: null });
});

it("says the changes are back and where their staged versions are", () => {
  report();
  expect(toast).toHaveBeenCalledTimes(1);
  expect(vi.mocked(toast).mock.calls[0][0]).toBe(
    "Pull finished — your changes are back, but their staged versions couldn't be restored. They're kept in the stash.",
  );
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
});

/** autostash.rs's texts. Details is the only place to read them, and it is offered
 *  for more than one line or more than 140 characters. */
it.each([
  withoutStaging(CONFLICTS),
  withoutStaging(
    "Git couldn't merge the staged versions of your changes, so they were left in the stash.\nGit gave no reason.",
  ),
  withoutStaging(
    "Git couldn't merge the staged versions of your changes, so they were left in the stash.\nusage: git merge-tree <base-tree> <branch1> <branch2>",
  ),
  withoutStaging(
    "Git couldn't merge the staged versions of your changes, so they were left in the stash.\nCONFLICT (directory rename split): Unclear where to rename z to; it was renamed to multiple other directories, with no destination getting a majority of the files.",
  ),
  withoutStaging(
    "Git couldn't stage your changes again, so their staged versions were left in the stash.\nfatal: Unable to create '.git/index.lock': File exists.",
  ),
  withoutStaging(
    "The staged versions of your changes were left in the stash, because other changes are already staged or a merge or another operation is still open.",
  ),
  stopped(
    true,
    "CONFLICT (content): Merge conflict in a.txt\nThe stash holds what you had staged.",
    true,
  ),
  stopped(
    false,
    "loose.txt already exists, no checkout\nThe stash holds what you had staged.",
    true,
  ),
  stopped(
    false,
    "GitDesktop couldn't tell which entry in the stash list holds your changes, so it didn't put them back.\nAnother program stashed something at the same moment.",
  ),
  opFailed({
    stderr:
      "fatal: invalid reference: nope\nGit couldn't stage your changes again, so their staged versions were left in the stash.\nfatal: Unable to create '.git/index.lock': File exists.",
    holdsStaged: true,
    restored: true,
  }),
])("keeps the reason one click away: $stderr", (outcome) => {
  report(outcome);
  const options = vi.mocked(toast).mock.calls[0][1];
  expect(options?.duration).toBe(8000);
  expect(press(options).label).toBe("Details");
  expect(JSON.stringify(useErrorDialog.getState())).toContain(
    JSON.stringify(outcome.stderr).slice(1, -1),
  );
});

it.each([false, true])(
  "claims no more than that some changes stayed behind when nothing conflicts (staged: %s)",
  (holdsStaged) => {
    report(
      stopped(false, "loose.txt already exists, no checkout", holdsStaged),
    );
    expect(vi.mocked(toast).mock.calls[0][0]).toBe(
      "Pull finished — your changes couldn't all be put back. They're kept in the stash.",
    );
  },
);

it.each([
  [
    false,
    "Pull finished — reapplying your changes hit conflicts. Fix them in the changes list; your stash is kept as a backup.",
  ],
  [
    true,
    "Pull finished — reapplying your changes hit conflicts. Fix them in the changes list; your stash is kept as a backup and still holds what you had staged.",
  ],
])(
  "says whether the backup holds staged versions, and records it (staged: %s)",
  (holdsStaged, text) => {
    const stashSha = "b".repeat(40);
    report(stopped(true, "CONFLICT (content): a.txt", holdsStaged, stashSha));
    expect(vi.mocked(toast).mock.calls[0][0]).toBe(text);
    expect(useStashReapplyMarker.getState().marker).toMatchObject({
      repoPath: REPO,
      stashSha,
      holdsStaged,
    });
  },
);

it.each<[string, AutostashOutcome, AutostashCopy, string]>([
  [
    "nothing staged",
    opFailed({}),
    PULL,
    "Pull didn't finish — your changes are safely stashed; pop them when you're ready.",
  ],
  [
    "something staged",
    opFailed({ holdsStaged: true }),
    PULL,
    "Pull didn't finish — your changes are safely stashed; pop them when you're ready. Popping them doesn't bring back what you had staged.",
  ],
  [
    "paused, nothing staged",
    opFailed({ inProgress: true }),
    PULL,
    "Pull hit conflicts — continue or abort in the banner. Your changes are safely stashed; pop them after.",
  ],
  [
    "paused, something staged",
    opFailed({ inProgress: true, holdsStaged: true }),
    PULL,
    "Pull hit conflicts — continue or abort in the banner. Your changes are safely stashed; pop them after. Popping them doesn't bring back what you had staged.",
  ],
  [
    "the caller's own text, nothing staged",
    opFailed({}),
    SWITCH,
    "Couldn't switch to dev — your changes are safely stashed; pop them when you're ready.",
  ],
  [
    "the caller's own text, something staged",
    opFailed({ holdsStaged: true }),
    SWITCH,
    "Couldn't switch to dev — your changes are safely stashed; pop them when you're ready. Popping them doesn't bring back what you had staged.",
  ],
  [
    "only the staged versions left behind",
    opFailed({ restored: true, holdsStaged: true }),
    PULL,
    "Pull didn't finish — your changes are back, but their staged versions couldn't be restored. They're kept in the stash.",
  ],
  [
    "only the staged versions left behind, over the caller's own text",
    opFailed({ restored: true, holdsStaged: true }),
    SWITCH,
    "Switch didn't finish — your changes are back, but their staged versions couldn't be restored. They're kept in the stash.",
  ],
])("words a failed operation: %s", (_, outcome, copy, text) => {
  report(outcome, copy);
  expect(usualText()).toBe(text);
  expect(toast.error).not.toHaveBeenCalled();
});

const LOST = "0123456789abcdef0123456789abcdef01234567";
const LOST_TEXT =
  "A stash (0123456) is no longer in the stash list and couldn't be put back there. Recover it under View stashes → Recoverable.";

it.each<[string, AutostashOutcome, AutostashCopy, string]>([
  ["stashedOnly", { kind: "stashedOnly" }, SWITCH, "Switched to dev."],
  [
    "reappliedWithoutStaging",
    withoutStaging(CONFLICTS),
    PULL,
    "Pull finished — your changes are back, but their staged versions couldn't be restored.",
  ],
  [
    "reapplyConflicted",
    stopped(true, "CONFLICT (content): a.txt", true, LOST),
    PULL,
    "Pull finished — reapplying your changes hit conflicts. Fix them in the changes list.",
  ],
  [
    "reapplyConflicted, nothing to resolve",
    stopped(false, "loose.txt already exists, no checkout", true),
    PULL,
    "Pull finished — your changes couldn't all be put back.",
  ],
  [
    "opFailedStashKept",
    opFailed({ holdsStaged: true }),
    PULL,
    "Pull didn't finish.",
  ],
  [
    "opFailedStashKept, the caller's own text",
    opFailed({ holdsStaged: true }),
    SWITCH,
    "Couldn't switch to dev.",
  ],
  [
    "opFailedStashKept, a caller's text that ends otherwise",
    opFailed({}),
    { ...PULL, stashKept: "Your stash is kept." },
    "Pull didn't finish.",
  ],
  [
    "opFailedStashKept, paused",
    opFailed({ inProgress: true, holdsStaged: true }),
    PULL,
    "Pull hit conflicts — continue or abort in the banner.",
  ],
  [
    "opFailedStashKept, restored",
    opFailed({ restored: true, holdsStaged: true }),
    PULL,
    "Pull didn't finish — your changes are back, but their staged versions couldn't be restored.",
  ],
])(
  "never says that the user's own lost entry is kept, and offers no drop of it: %s",
  (_, outcome, copy, text) => {
    markFor(REPO);
    report({ ...outcome, lostStash: LOST } as AutostashOutcome, copy);
    expect(usualText()).toBe(text);
    expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual([
      LOST_TEXT,
    ]);
    expect(useStashReapplyMarker.getState().marker).toBeNull();
  },
);

it("keeps the usual toast when the lost entry is another worktree's", () => {
  report({ kind: "reapplied", lostStash: LOST });
  expect(usualText()).toBe("Pulled.");
  expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual([
    LOST_TEXT,
  ]);
  expect(vi.mocked(toast.success).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(toast.error).mock.invocationCallOrder[0],
  );

  vi.clearAllMocks();
  report({ kind: "opFailedRestored", stderr: "fatal: nope", lostStash: LOST });
  const errors = vi.mocked(toast.error).mock.calls;
  expect(errors[0][1]?.description).toBe(
    "Your changes are back where they were.",
  );
  expect(errors.slice(1).map((c) => c[0])).toEqual([LOST_TEXT]);
});

it("shows no lost-entry toast when nothing was lost", () => {
  report({ kind: "reapplied" });
  report({ kind: "stashedOnly" }, SWITCH);
  report({ kind: "nothingStashed" });
  expect(vi.mocked(toast.success).mock.calls.map((c) => c[0])).toEqual([
    "Pulled.",
    SWITCH.stashedOnly,
    "Pulled.",
  ]);
  expect(toast.error).not.toHaveBeenCalled();
});

it("keeps the lost entry's toast up until closed, and Recover opens the recovery", () => {
  const recoverLostWork = vi.fn();
  renderHook(() => useHotkeyAction("recover-lost-work", recoverLostWork));
  report({ kind: "reapplied", lostStash: LOST });
  const options = vi.mocked(toast.error).mock.calls[0][1];
  expect(options?.duration).toBe(Infinity);
  const { label, blur, staysOpen } = press(options);
  expect(label).toBe("Recover");
  expect(recoverLostWork).toHaveBeenCalledTimes(1);
  expect(staysOpen).toBe(false);
  expect(toast.info).not.toHaveBeenCalled();
  expect(blur.mock.invocationCallOrder[0]).toBeLessThan(
    recoverLostWork.mock.invocationCallOrder[0],
  );
});

const OTHER = "C:/repos/b";
const WAITING = "Waiting in a — switch back to see it.";

it.each<[string, string | null]>([
  ["for another repository", OTHER],
  ["for none", null],
])(
  "names the repository the lost entry is in when the user left it %s first",
  (_, onScreen) => {
    const recoverLostWork = vi.fn();
    renderHook(() => useHotkeyAction("recover-lost-work", recoverLostWork));
    useUiStore.setState({ repoPath: onScreen });
    report({ kind: "reapplied", lostStash: LOST });
    const [text, options] = vi.mocked(toast.error).mock.calls[0];
    expect(text).toBe(`In a · ${LOST_TEXT}`);

    const away = press(options);
    expect(recoverLostWork).not.toHaveBeenCalled();
    expect(away.staysOpen).toBe(true);
    expect(vi.mocked(toast.info).mock.calls).toEqual([[WAITING]]);

    useUiStore.setState({ repoPath: REPO });
    expect(press(options).staysOpen).toBe(false);
    expect(recoverLostWork).toHaveBeenCalledTimes(1);
    expect(toast.info).toHaveBeenCalledTimes(1);
  },
);

it("never opens another repository's recovery after a switch under the open toast", () => {
  const recoverLostWork = vi.fn();
  renderHook(() => useHotkeyAction("recover-lost-work", recoverLostWork));
  report({ kind: "reapplied", lostStash: LOST });
  const [text, options] = vi.mocked(toast.error).mock.calls[0];
  expect(text).toBe(LOST_TEXT);

  useUiStore.setState({ repoPath: OTHER });
  const away = press(options);
  expect(recoverLostWork).not.toHaveBeenCalled();
  expect(away.staysOpen).toBe(true);
  expect(vi.mocked(toast.info).mock.calls).toEqual([[WAITING]]);
});

it("lets a surface give Recover its own way there", () => {
  const recoverLostWork = vi.fn();
  renderHook(() => useHotkeyAction("recover-lost-work", recoverLostWork));
  const own = vi.fn();
  toastLostStash("Lost.", own);
  press(vi.mocked(toast.error).mock.calls[0][1]);
  expect(own).toHaveBeenCalledTimes(1);
  expect(recoverLostWork).not.toHaveBeenCalled();
});

it("retires the earlier backup's offer for that repository alone", () => {
  markFor("C:/repos/b");
  report();
  expect(useStashReapplyMarker.getState().marker).not.toBeNull();
  markFor(REPO);
  report();
  expect(useStashReapplyMarker.getState().marker).toBeNull();
});
