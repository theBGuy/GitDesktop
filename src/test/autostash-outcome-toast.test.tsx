import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LinkBranchQuestion } from "@/features/launch/LinkBranchQuestion";
import { useLinkQuestion } from "@/features/launch/link-question";
import { BranchSwitcher } from "@/features/repository/BranchSwitcher";
import {
  type AutostashCopy,
  reportAutostashOutcome,
  type StashReapplyRecovery,
  toastLostStash,
  useStashReapplyRecovery,
} from "@/features/repository/useStashReapplyRecovery";
import type { AutostashOutcome } from "@/lib/git/api";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useErrorDialog } from "@/lib/stores/error-dialog";
import {
  discardsEndedIn,
  useStashReapplyMarker,
  withoutDropOffer,
} from "@/lib/stores/stash-reapply-marker";
import { useUiStore } from "@/lib/stores/ui";
import { getTransport, installTransport } from "@/lib/transport";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
  }),
}));

const own = vi.hoisted(() => ({ settings: {} }));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: async () => ({
    ...structuredClone(DEFAULT_SETTINGS),
    ...own.settings,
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
  unidentified = false,
) =>
  ({
    kind: "reapplyConflicted",
    stderr,
    conflicted,
    stashSha,
    holdsStaged,
    unidentified,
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
    unidentified: false,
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
    endedBefore: discardsEndedIn(REPO),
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
  useStashReapplyMarker.getState().record(
    {
      repoPath,
      stashSha: "a".repeat(40),
      holdsStaged: false,
      operationLabel: "pull",
      recordedAt: 1,
    },
    discardsEndedIn(repoPath),
  );

beforeEach(() => {
  vi.clearAllMocks();
  useUiStore.setState({ repoPath: REPO });
  useStashReapplyMarker.setState({
    marker: null,
    held: null,
    discards: new Map(),
    ended: new Map(),
  });
  own.settings = {};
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
    false,
    null,
    true,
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

it.each([
  [false, "your stash is kept."],
  [true, "your stash is kept and still holds what you had staged."],
])(
  "calls the stash no backup when it can hold the only copy of a file (staged: %s)",
  (holdsStaged, kept) => {
    report(stopped(true, "CONFLICT (content): a.txt", holdsStaged));
    expect(usualText()).toBe(
      `Pull finished — reapplying your changes hit conflicts. Fix them in the changes list; ${kept}`,
    );
    expect(useStashReapplyMarker.getState().marker).toBeNull();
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

/** After "your", in every line for an entry that can't be told apart. */
const UNIDENTIFIED =
  "changes are in the stash list, but GitDesktop couldn't tell which stash is yours. Check the list before you pop one.";

it.each<[string, AutostashOutcome, AutostashCopy, string]>([
  [
    "failed",
    opFailed({ unidentified: true }),
    PULL,
    `Pull didn't finish — your ${UNIDENTIFIED}`,
  ],
  [
    "failed, something staged",
    opFailed({ unidentified: true, holdsStaged: true }),
    PULL,
    `Pull didn't finish — your ${UNIDENTIFIED}`,
  ],
  [
    "failed, the caller's own text",
    opFailed({ unidentified: true, holdsStaged: true }),
    SWITCH,
    `Couldn't switch to dev — your ${UNIDENTIFIED}`,
  ],
  [
    "failed, a caller's text that ends otherwise",
    opFailed({ unidentified: true }),
    { ...PULL, stashKept: "Your stash is kept." },
    `Pull didn't finish — your ${UNIDENTIFIED}`,
  ],
  [
    "paused, something staged",
    opFailed({ unidentified: true, inProgress: true, holdsStaged: true }),
    PULL,
    `Pull hit conflicts — continue or abort in the banner. Your ${UNIDENTIFIED}`,
  ],
  [
    "switched, nothing put back",
    { kind: "stashedOnly", unidentified: true },
    SWITCH,
    `Switched to dev. Your ${UNIDENTIFIED}`,
  ],
  [
    "switched, no text of the caller's for a kept stash",
    { kind: "stashedOnly", unidentified: true },
    { ...SWITCH, stashedOnly: undefined },
    `Switched to dev. Your ${UNIDENTIFIED}`,
  ],
  [
    "switched, nothing put back though asked to",
    stopped(false, "boom", false, null, true),
    SWITCH,
    `Switch finished — your ${UNIDENTIFIED}`,
  ],
  [
    "pulled, nothing put back",
    stopped(false, "boom", false, null, true),
    PULL,
    `Pull finished — your ${UNIDENTIFIED}`,
  ],
  [
    "pulled, something staged",
    stopped(false, "boom", true, null, true),
    PULL,
    `Pull finished — your ${UNIDENTIFIED}`,
  ],
])(
  "never tells the user to pop an entry that can't be told apart: %s",
  (_, outcome, copy, text) => {
    markFor(REPO);
    report(outcome, copy);
    expect(vi.mocked(toast).mock.calls).toEqual([
      [text, expect.objectContaining({ duration: 8000 })],
    ]);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(useStashReapplyMarker.getState().marker).toBeNull();
  },
);

const LOST = "0123456789abcdef0123456789abcdef01234567";
const LOST_TEXT =
  "A stash (0123456) is no longer in the stash list and couldn't be put back there. Recover it under View stashes → Recoverable.";

it.each<[string, AutostashOutcome, AutostashCopy, string]>([
  [
    "stashedOnly",
    { kind: "stashedOnly", unidentified: false },
    SWITCH,
    "Switched to dev.",
  ],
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
    "reapplyConflicted, unidentified too",
    stopped(false, "boom", true, null, true),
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
  report({ kind: "stashedOnly", unidentified: false }, SWITCH);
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

/** What each toast says, an error by its note: git's own words head that one. */
const said = () => [
  ...[toast, toast.success].flatMap((fn) =>
    vi.mocked(fn).mock.calls.map((c) => c[0]),
  ),
  ...vi.mocked(toast.error).mock.calls.map((c) => c[1]?.description),
];

const EVERY_OUTCOME: [string, AutostashOutcome, AutostashCopy, string][] = [
  ["reapplied", { kind: "reapplied" }, SWITCH, SWITCH.reapplied],
  ["nothingStashed", { kind: "nothingStashed" }, SWITCH, SWITCH.plain],
  [
    "stashedOnly",
    { kind: "stashedOnly", unidentified: false },
    SWITCH,
    'Stashed changes and switched to dev — "Pop latest stash" restores them',
  ],
  [
    "stashedOnly, unidentified",
    { kind: "stashedOnly", unidentified: true },
    SWITCH,
    `Switched to dev. Your ${UNIDENTIFIED}`,
  ],
  [
    "reappliedWithoutStaging",
    withoutStaging(CONFLICTS),
    PULL,
    "Pull finished — your changes are back, but their staged versions couldn't be restored. They're kept in the stash.",
  ],
  [
    "reapplyConflicted",
    stopped(true, "CONFLICT (content): a.txt"),
    PULL,
    "Pull finished — reapplying your changes hit conflicts. Fix them in the changes list; your stash is kept.",
  ],
  [
    "reapplyConflicted, unidentified",
    stopped(false, "boom", false, null, true),
    SWITCH,
    `Switch finished — your ${UNIDENTIFIED}`,
  ],
  [
    "opFailedStashKept",
    opFailed({}),
    PULL,
    "Pull didn't finish — your changes are safely stashed; pop them when you're ready.",
  ],
  [
    "opFailedRestored",
    { kind: "opFailedRestored", stderr: "fatal: nope" },
    PULL,
    "Your changes are back where they were.",
  ],
];

describe.each(EVERY_OUTCOME)("the toast of %s", (_, outcome, copy, text) => {
  it("names no repository while the user is still in it", () => {
    report(outcome, copy);
    expect(said()).toEqual([text]);
  });

  it.each([OTHER, null])("names its own once %s is on screen", (onScreen) => {
    useUiStore.setState({ repoPath: onScreen });
    report(outcome, copy);
    expect(said()).toEqual([`In a · ${text}`]);
  });
});

/** Every one of these texts holds the caller's operation or its own copy, but the
 *  note of a failure that put everything back: that one has no place for a name. */
it.each<[string, AutostashOutcome, string]>([
  ["plain", { kind: "nothingStashed" }, "Switched to dev in a."],
  [
    "a shared template",
    stopped(false, "boom", false, null, true),
    `Switch in a finished — your ${UNIDENTIFIED}`,
  ],
  [
    "the note",
    { kind: "opFailedRestored", stderr: "fatal: nope" },
    "In a · Your changes are back where they were.",
  ],
])(
  "names the repository once for a caller whose copy names it: %s",
  (_, outcome, text) => {
    useUiStore.setState({ repoPath: OTHER });
    report(outcome, {
      namesRepository: true,
      operation: "Switch in a",
      reapplied: "Stashed, switched to dev in a, and reapplied your changes.",
      plain: "Switched to dev in a.",
    });
    expect(said()).toEqual([text]);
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
  toastLostStash("Lost.", REPO, own);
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

describe("the surfaces that stash and put back", () => {
  const transport = getTransport();
  // jsdom lays nothing out, and the virtualized list paints rows by these.
  const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 };
  beforeEach(() => {
    Element.prototype.scrollIntoView ??= () => undefined;
    for (const [key, size] of Object.entries(CLIENT_SIZE))
      Object.defineProperty(HTMLElement.prototype, key, {
        configurable: true,
        get: () => size,
      });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    useLinkQuestion.setState({ question: null });
    installTransport(transport);
    for (const key of Object.keys(CLIENT_SIZE))
      Reflect.deleteProperty(HTMLElement.prototype, key);
  });

  /** Answers every command named, those in `gates` once their gate opens. */
  function backend(more: Record<string, unknown>) {
    const answers: Record<string, unknown> = {
      git_status: {
        branch: { name: "main", detached: false, oid: LOST },
        entries: [{ path: "a.txt" }],
      },
      git_branches: [{ name: "main", isCurrent: true }, { name: "dev" }],
      git_remotes: ["origin"],
      git_remote_branches: [],
      git_worktree_list_user: [],
      git_repo_identity: `${REPO}/.git`,
      ...more,
    };
    const gates = new Map<string, Promise<void>>();
    const calls: string[] = [];
    installTransport({
      invoke: async (cmd) => {
        calls.push(cmd);
        await gates.get(cmd);
        if (cmd in answers) return answers[cmd] as never;
        throw { kind: "git", message: `no answer: ${cmd}` };
      },
    });
    return { gates, calls };
  }
  const show = (ui: ReactElement) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  };
  /** Up to the press that stashes and switches to dev. */
  async function switchFromTheMenu() {
    const user = userEvent.setup();
    show(<BranchSwitcher repoPath={REPO} />);
    await user.click(await screen.findByRole("button", { name: /^main/ }));
    await user.click(
      await waitFor(() => {
        const row = document.querySelector('[data-row="dev"]');
        if (!row) throw new Error("no row dev");
        return row;
      }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Stash and switch" }),
    );
  }

  it.each<[string, AutostashOutcome, string]>([
    [
      "the switch landed",
      { kind: "stashedOnly", unidentified: true },
      `Switched to dev. Your ${UNIDENTIFIED}`,
    ],
    [
      "the switch failed",
      opFailed({ unidentified: true, holdsStaged: true }),
      `Couldn't switch to dev — your ${UNIDENTIFIED}`,
    ],
  ])(
    "asks to check the stash before a pop when it can't be told apart: %s",
    async (_, outcome, text) => {
      backend({ git_switch_autostash: outcome });
      await switchFromTheMenu();
      await waitFor(() =>
        expect(vi.mocked(toast).mock.calls.map((c) => c[0])).toEqual([text]),
      );
      expect(toast.success).not.toHaveBeenCalled();
    },
  );

  async function switchFromALink() {
    // The one clock that tells an early press from one that is meant.
    vi.useFakeTimers({ toFake: ["performance"] });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const user = userEvent.setup();
    const press = async (name: string) => {
      const button = await screen.findByRole("button", { name });
      vi.advanceTimersByTime(1000);
      await user.click(button);
    };
    show(<LinkBranchQuestion />);
    act(() => {
      useLinkQuestion.getState().ask({
        repoPath: REPO,
        repository: "acme/widgets",
        identity: {
          provider: "github",
          host: "github.com",
          authority: "github.com",
          repoFullName: "acme/widgets",
        },
        branch: "dev",
        side: "origin",
        filepath: null,
        current: { label: "main", detached: false },
      });
    });
    await press("Switch");
    await press("Stash and switch");
  }

  async function pull() {
    own.settings = { fastForwardBehind: true };
    let recovery: StashReapplyRecovery | undefined;
    function Host() {
      recovery = useStashReapplyRecovery(REPO);
      return recovery.dialog;
    }
    show(<Host />);
    act(() =>
      recovery?.begin({
        operationLabel: "pull",
        reappliedMessage: "Pulled.",
        plainMessage: "Pulled.",
        run: { op: "pull", mode: "merge" },
      }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Stash and reapply" }),
    );
  }

  const stashSha = "b".repeat(40);
  const conflicted = stopped(
    true,
    "CONFLICT (content): a.txt",
    false,
    stashSha,
  );
  /** What each surface waits for last: a pull still moves the other branches once its
   *  changes are back. */
  const SURFACES = [
    { surface: "a pull", start: pull, last: "git_fast_forward_behind" },
    {
      surface: "the branch menu",
      start: switchFromTheMenu,
      last: "git_switch_autostash",
    },
    {
      surface: "a link's question",
      start: switchFromALink,
      last: "git_switch_autostash",
    },
  ];
  const discard = (repoPath: string, failure?: unknown) =>
    withoutDropOffer(repoPath, async () => {
      if (failure) throw failure;
    }).catch(() => undefined);
  const HALF_WAY = { kind: "git", message: "unable to unlink old 'b.ts'" };
  const BUSY = { kind: "busy", message: "Nothing was discarded." };

  const CASES: {
    what: string;
    before?: () => Promise<void>;
    meanwhile?: () => Promise<void>;
    offered: string | null;
  }[] = [
    {
      what: "no offer: a discard worked meanwhile",
      meanwhile: () => discard(REPO),
      offered: null,
    },
    {
      what: "no offer: a discard failed meanwhile",
      meanwhile: () => discard(REPO, HALF_WAY),
      offered: null,
    },
    {
      what: "its offer: the discard was refused",
      meanwhile: () => discard(REPO, BUSY),
      offered: stashSha,
    },
    {
      what: "its offer: another repository's discard",
      meanwhile: () => discard(OTHER),
      offered: stashSha,
    },
    {
      what: "its offer: the discard ended before it",
      before: () => discard(REPO),
      offered: stashSha,
    },
  ];

  it.each(SURFACES.flatMap((on) => CASES.map((when) => ({ ...on, ...when }))))(
    "$surface brings $what",
    async ({ start, last, before, meanwhile, offered }) => {
      const { gates, calls } = backend({
        git_pull_autostash: conflicted,
        git_switch_autostash: conflicted,
        git_fast_forward_behind: { moved: 0, approvalsCleared: false },
      });
      let open = () => undefined as void;
      gates.set(
        last,
        new Promise<void>((r) => {
          open = r;
        }),
      );
      await before?.();
      await start();
      await waitFor(() => expect(calls).toContain(last));
      await meanwhile?.();
      expect(toast).not.toHaveBeenCalled();
      await act(async () => open());
      await waitFor(() =>
        expect(vi.mocked(toast).mock.calls.map((c) => c[0])).toEqual([
          expect.stringContaining("reapplying your changes hit conflicts"),
        ]),
      );
      const { marker, held } = useStashReapplyMarker.getState();
      expect(marker?.stashSha ?? null).toBe(offered);
      expect(held).toBeNull();
    },
  );
});
