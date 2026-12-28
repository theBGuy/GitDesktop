import { toast } from "sonner";
import { beforeEach, expect, it, vi } from "vitest";
import { reportAutostashOutcome } from "@/features/repository/useStashReapplyRecovery";
import type { AutostashOutcome } from "@/lib/git/api";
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

const report = (outcome: AutostashOutcome = withoutStaging(CONFLICTS)) =>
  reportAutostashOutcome(
    outcome,
    { operation: "Pull", reapplied: "Pulled.", plain: "Pulled." },
    { repoPath: REPO, operationLabel: "pull" },
  );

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
    "Git couldn't merge the staged versions of your changes, so they were left in the stash.\nThe likely reason is a merge driver or another merge setting in your Git config or attributes.",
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
    "The stash entry with your changes is gone: another program removed it while this ran.\nLook for it under Lost stashes in Recover lost work.",
  ),
  {
    kind: "opFailedStashKept",
    stderr:
      "fatal: invalid reference: nope\nGit couldn't stage your changes again, so their staged versions were left in the stash.\nfatal: Unable to create '.git/index.lock': File exists.",
    inProgress: false,
  } satisfies AutostashOutcome,
])("keeps the reason one click away: $stderr", (outcome) => {
  report(outcome);
  const options = vi.mocked(toast).mock.calls[0][1];
  const action = options?.action;
  if (!action || typeof action !== "object" || !("onClick" in action))
    throw new Error("the toast has no action");
  expect(options.duration).toBe(8000);
  expect(action.label).toBe("Details");
  action.onClick({
    currentTarget: document.createElement("button"),
  } as unknown as Parameters<typeof action.onClick>[0]);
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

it("retires the earlier backup's offer for that repository alone", () => {
  markFor("C:/repos/b");
  report();
  expect(useStashReapplyMarker.getState().marker).not.toBeNull();
  markFor(REPO);
  report();
  expect(useStashReapplyMarker.getState().marker).toBeNull();
});
