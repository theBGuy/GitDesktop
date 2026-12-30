// Pins the fire-time push re-checks on the routes that move or remove a branch
// ref (rename, local delete, archive, reset to upstream, update, the current
// branch's rebases, pull-drop, the stash-reapply reruns, a local PR's update,
// merge and resolve finish, undo, reset to commit, amend, squash, Edit history,
// Edit dates, Cherry-pick to branch) or delete branches in bulk (Clean up),
// the one shared helper they call (sync.ts), and every HEAD push recording the
// branch it starts on. A dialog opened before a push started still submits
// after it, so each submit reads the pending pushes live; render state alone
// predates them.
//
// The source checker is a pure function over file text, so the suite feeds it
// the real files (must pass) and in-memory mutants with a check removed (must
// fail). It fails closed: a missing file, anchor or needle is a failure.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { test } from "node:test";
import { pushesBranch } from "../src/lib/git/queries/push-writes.ts";

const R = "src/features/repository/";
const SYNC = "src/lib/git/queries/sync.ts";
const DERIVED =
  "`A push is already running — ${fallback} is checked out and ${deleteTarget} was kept.`";
const DERIVED_ELSEWHERE =
  "`Another worktree is pushing this branch — ${fallback} is checked out and ${deleteTarget} was kept.`";

/** Each pin: a handler anchor in `file`, and needles that must appear in its
 *  body IN ORDER. `mutate` lists the needles whose removal must fail the pin. */
const PINS = [
  {
    name: "rename submit",
    file: `${R}RenameBranchDialog.tsx`,
    anchor: "onSubmit: async ({ value }) =>",
    // The remote step's offline and push refusals are conditional; the publish
    // refusal holds a local rename of the checked-out branch, and every remote
    // step, each right before its own write. The remote step re-runs its
    // refusals after the press-time lookup read: offline first, then the rest
    // in the press's order.
    seq: [
      "if (!target) return;",
      "refuseWhileBranchPushes(queryClient, repoPath, target, currentName)",
      "promotionBlocksCheckout(repoPath)",
      "remoteStep && refuseWhileOffline()",
      "remoteStep && refuseWhilePushRuns(queryClient, repoPath)",
      "const held = publishHoldsBranchNow(",
      "held && refuseWhilePublishing(queryClient, repoPath)",
      "await renameBranch.mutateAsync",
      "if (refuseWhilePublishing(queryClient, repoPath)) return;",
      "refuseWhileOffline() ||",
      "refuseWhileBranchPushes(queryClient, repoPath, target, currentName)\n",
      "if (promotionBlocksCheckout(repoPath)) {\n        toast.info(PROMOTION_BLOCKS_CHECKOUT);\n        return release();",
      "refuseWhilePushRuns(queryClient, repoPath) ||",
      "refuseWhilePublishing(queryClient, repoPath)\n",
      "await renameOnRemote.mutateAsync",
    ],
    mutate: [
      "refuseWhileBranchPushes(queryClient, repoPath, target, currentName)",
      "remoteStep && refuseWhileOffline()",
      "remoteStep && refuseWhilePushRuns(queryClient, repoPath)",
      "held && refuseWhilePublishing(queryClient, repoPath)",
      "if (refuseWhilePublishing(queryClient, repoPath)) return;",
      "refuseWhileOffline() ||",
      "refuseWhilePushRuns(queryClient, repoPath) ||",
      "refuseWhilePublishing(queryClient, repoPath)\n",
    ],
  },
  {
    name: "shared helper",
    file: SYNC,
    anchor:
      "    elsewhereMessage?: string;\n    alsoHeld?: boolean;\n    exceptOwnRename?: boolean;\n  } = {},\n): boolean {",
    seq: [
      "branchPushesNow(queryClient, repo)",
      "pushesBranch([p], branch, currentName)",
      "opts.alsoHeld !== true && holding.length === 0",
      "holding.every((p) => p.foreign)",
      "opts.elsewhereMessage ??",
      "BRANCH_PUSH_ELSEWHERE_MESSAGE",
      "BRANCH_PUSH_ACTIVE_MESSAGE",
    ],
    mutate: [
      "branchPushesNow(queryClient, repo)",
      "pushesBranch([p], branch, currentName)",
      "holding.every((p) => p.foreign)",
      "opts.elsewhereMessage ??",
    ],
  },
  {
    name: "shared push read",
    file: SYNC,
    anchor: "function branchPushesNow(",
    seq: [
      "withLearnedIdentities(",
      'findAll({ mutationKey: BRANCH_PUSH_KEY, status: "pending" })',
      "peekRepoIdentity(repo)",
    ],
    mutate: ["withLearnedIdentities(", "peekRepoIdentity(repo)"],
  },
  {
    name: "usePush files its identity",
    file: SYNC,
    anchor: "export function usePush(repo: string) {",
    seq: [
      "const identity = useRepoIdentity(repo).data;",
      "identity: branchPushKey(repo, identity),",
    ],
    mutate: ["identity: branchPushKey(repo, identity),"],
  },
  {
    name: "local delete",
    file: `${R}BranchSwitcher.tsx`,
    anchor: "async function doDelete() {",
    seq: [
      "const rules = effectiveBranchRulesNow(queryClient, repoPath);",
      "if (rules.isSettling) {",
      "isDeletionBlocked(rules.config, deleteTarget)",
      "if (refusedByRules()) {",
      "if (refuseWhileRowPushes(deleteTarget)) return;",
      "publishHoldsTarget() && refuseWhilePublishing(queryClient, repoPath)",
      // The shared refusals, asked after each of the two waits, on both routes.
      "const refusedAfterWait = () => {",
      '"before the delete started"',
      "if (refuseIfSwitched(deleteIn, outcome, when)) return true;",
      "if (deleteSessionRef.current !== session) {",
      "if (refusedByRules() || refuseWhileRowPushes(deleteTarget)) return true;",
      "publishHoldsTarget() && refuseWhilePublishing(queryClient, repoPath)",
      "promotionBlocksCheckout(repoPath)",
      "try {",
      "await worktreeCleanupSettled(queryClient, repoPath);",
      "if (refusedAfterWait()) return;",
      "...cleanedUserWorktreesOptions(repoPath),",
      "if (refusedAfterWait()) return;",
      "if (deleteTarget === currentName) {",
      "await checkout.mutateAsync(fallback)",
      "`before ${deleteTarget} was deleted`",
      "if (deleteSessionRef.current !== session) {",
      "refusedByRules({",
      "refuseWhileRowPushes(",
      DERIVED,
      DERIVED_ELSEWHERE,
      "promotionBlocksCheckout(repoPath)",
      "await deleteBranch.mutateAsync({",
    ],
    mutate: [
      "if (refuseWhileRowPushes(deleteTarget)) return;",
      "publishHoldsTarget() && refuseWhilePublishing(queryClient, repoPath)",
      "promotionBlocksCheckout(repoPath)",
      "await worktreeCleanupSettled(queryClient, repoPath);",
      "if (refuseIfSwitched(deleteIn, outcome, when)) return true;",
      "if (deleteSessionRef.current !== session) {",
      "const rules = effectiveBranchRulesNow(queryClient, repoPath);",
      "if (rules.isSettling) {",
      "isDeletionBlocked(rules.config, deleteTarget)",
      "if (refusedByRules()) {",
      "if (refusedByRules() || refuseWhileRowPushes(deleteTarget)) return true;",
      "refusedByRules({",
      "if (refusedAfterWait()) return;",
      "...cleanedUserWorktreesOptions(repoPath),",
      DERIVED,
      DERIVED_ELSEWHERE,
    ],
  },
  {
    name: "archive",
    file: `${R}BranchSwitcher.tsx`,
    anchor: "async function setArchived(name: string, archived: boolean) {",
    seq: [
      "if (archived && refuseWhileRowPushes(name)) return;",
      "await setBranchArchived.mutateAsync",
    ],
    mutate: ["if (archived && refuseWhileRowPushes(name)) return;"],
  },
  {
    name: "switcher reset to upstream",
    file: `${R}BranchSwitcher.tsx`,
    anchor: "async function doResetToUpstream(",
    seq: [
      "useConfirm.getState().ask",
      'if (refuseIfSwitched(resetIn, "nothing was reset")) return;',
      "if (refuseWhileRowPushes(branch.name)) return;",
      "branchRewriteStatusOptions(repoPath, branch.name)",
      'if (refuseIfSwitched(resetIn, "nothing was reset")) return;',
      "if (refuseWhileRowPushes(branch.name)) return;",
      "await hardReset.mutateAsync",
    ],
    mutate: ["if (refuseWhileRowPushes(branch.name)) return;"],
  },
  {
    name: "switcher helper",
    file: `${R}BranchSwitcher.tsx`,
    anchor:
      "function refuseWhileRowPushes(\n    branch: string,\n    message?: string,\n    elsewhereMessage?: string,\n  ): boolean {",
    seq: [
      "publishDetectRef.current",
      "refuseWhileBranchPushes(",
      "currentNameRef.current,",
      "message,",
      "elsewhereMessage,",
      "detect.branch === branch",
      "headerDetectionFor(repoPath)?.branch === branch",
      "branchPushing(branch)",
    ],
    mutate: [
      "elsewhereMessage,",
      "detect.branch === branch",
      "headerDetectionFor(repoPath)?.branch === branch",
      "branchPushing(branch)",
    ],
  },
  {
    name: "switcher update",
    file: `${R}BranchSwitcher.tsx`,
    anchor: "function refuseUpdateWhilePushing(",
    seq: [
      "if (refuseWhileRowPushes(target)) return true;",
      "status.data === undefined || target === currentName",
      "return mayBeInPlace && pushAlreadyActive();",
    ],
    mutate: ["if (refuseWhileRowPushes(target)) return true;"],
  },
  {
    name: "switcher current-branch hold",
    file: `${R}BranchSwitcher.tsx`,
    anchor: "function refuseWhileCurrentPushes(",
    seq: [
      "const current = currentNameRef.current;",
      "refuseWhileRowPushes(current)",
    ],
    mutate: ["refuseWhileRowPushes(current)"],
  },
  {
    name: "picker rebase",
    file: `${R}BranchSwitcher.tsx`,
    anchor: "async function runPicker(",
    seq: [
      'mode === "rebase" ? refuseWhileCurrentPushes() : pushAlreadyActive();',
      "await rebaseBranch.mutateAsync(",
    ],
    mutate: [
      'mode === "rebase" ? refuseWhileCurrentPushes() : pushAlreadyActive();',
    ],
  },
  {
    name: "rebase onto a new base",
    file: `${R}BranchSwitcher.tsx`,
    anchor: "async function runRebaseOnto(",
    seq: ["refuseWhileCurrentPushes()", "await rebaseOnto.mutateAsync("],
    mutate: ["refuseWhileCurrentPushes()"],
  },
  {
    name: "sync reset to upstream",
    file: `${R}SyncControls.tsx`,
    anchor: "async function doResetToUpstream() {",
    seq: [
      "useConfirm.getState().ask",
      'if (refuseIfSwitched(resetIn, "nothing was reset")) return;',
      "if (headNameRef.current !== branch) {",
      "refuseWhileBranchPushes(",
      "headNameRef.current ?? null,",
      "branchRewriteStatusOptions(repoPath, branch)",
      'if (refuseIfSwitched(resetIn, "nothing was reset")) return;',
      "refuseWhileBranchPushes(",
      "headNameRef.current ?? null,",
      "await hardReset.mutateAsync",
    ],
    mutate: ["refuseWhileBranchPushes("],
  },
  {
    // The header's push is the one push that can name no branch.
    name: "sync header push records its start",
    file: `${R}SyncControls.tsx`,
    anchor: "async function doPush(",
    seq: [
      "await push.mutateAsync({",
      "branch,",
      "startedOn: branch === undefined ? headNameRef.current : undefined,",
      "});",
    ],
    mutate: [
      "startedOn: branch === undefined ? headNameRef.current : undefined,",
    ],
  },
  {
    name: "clean up batch",
    file: `${R}CleanupBranchesDialog.tsx`,
    anchor: "async function runBatch() {",
    seq: [
      "promotionBlocksCheckout(repoPath)",
      "refuseWhilePushRuns(queryClient, repoPath) ||",
      "names.some((n) =>",
      "refuseWhileBranchPushes(queryClient, repoPath, n, currentBranch)",
      "setFailed(new Map());",
      "for (let i = 0; i < names.length; i++) {",
      "refuseWhilePushRuns(queryClient, repoPath) ||",
      "refuseWhileBranchPushes(queryClient, repoPath, names[i], currentBranch)",
      "processed = i;",
      "break;",
      "promotionBlocksCheckout(repoPath)",
      "processed = i;",
      "break;",
      "await api.gitSetBranchArchived",
      "const ok = processed - fails.size - skipped.size;",
      "if (processed < names.length) {",
      "} else if (ok > 0)",
      'resultToast("success", `${verb} ${pluralBranches(ok)}`);',
      "return;",
      "if (fails.size === 0) {",
      "onClose();",
    ],
    mutate: [
      "refuseWhilePushRuns(queryClient, repoPath) ||",
      "refuseWhileBranchPushes(queryClient, repoPath, n, currentBranch)",
      "refuseWhileBranchPushes(queryClient, repoPath, names[i], currentBranch)",
      "promotionBlocksCheckout(repoPath)",
      "const ok = processed - fails.size - skipped.size;",
      "if (processed < names.length) {",
    ],
  },
  {
    name: "pull-drop decide",
    file: `${R}usePullDropGuard.tsx`,
    anchor: "async function decide(decision: PullDecision) {",
    seq: [
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      "repoKeys.branches(repoPath)",
      "b.isCurrent",
      "refuseWhileBranchPushes(",
      "refusal.branch,",
      "currentName,",
      "setRunning(decision);",
    ],
    mutate: ["refuseWhileBranchPushes("],
  },
  {
    name: "pull-replay confirm",
    file: `${R}usePullDropGuard.tsx`,
    anchor:
      "async function askReplay(refusal: PullWouldReplay, repo: string) {",
    seq: [
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      "repoKeys.branches(repoPath)",
      "b.isCurrent",
      "if (refuseWhileBranchPushes(queryClient, repoPath, branch, currentName))\n      return;",
      'setRunning("keep");',
      "await runDecided(",
    ],
    mutate: [
      "if (refuseWhileBranchPushes(queryClient, repoPath, branch, currentName))\n      return;",
    ],
  },
  {
    name: "stash-reapply rerun",
    file: `${R}useStashReapplyRecovery.tsx`,
    anchor: "async function runRecovery(req: StashReapplyRequest) {",
    seq: [
      "refuseOutsideRepo(repoPath, req)",
      'if (req.run.op === "pull" && refuseWhileOffline()) return;',
      "if (refuseWhileRunPushes(queryClient, repoPath, req.run)) return;",
      "await runCompound(req.run)",
    ],
    mutate: [
      "if (refuseWhileRunPushes(queryClient, repoPath, req.run)) return;",
    ],
  },
  {
    name: "stash-reapply helper",
    file: `${R}useStashReapplyRecovery.tsx`,
    anchor: "function refuseWhileRunPushes(",
    seq: [
      'if (run.op === "pull" || run.op === "merge")',
      "return refuseWhilePushRuns(queryClient, repoPath);",
      "repoKeys.branches(repoPath)",
      'run.op === "pullRebaseDecided" ? run.branch : currentName',
      "if (branch === null) return refuseWhilePushRuns(queryClient, repoPath);",
      "refuseWhileBranchPushes(queryClient, repoPath, branch, currentName)",
    ],
    mutate: [
      "return refuseWhilePushRuns(queryClient, repoPath);",
      'run.op === "pullRebaseDecided" ? run.branch : currentName',
      "refuseWhileBranchPushes(queryClient, repoPath, branch, currentName)",
    ],
  },
  // The history routes have no await before the mutate except undo, so the
  // needle before each re-check is its last synchronous guard.
  {
    name: "local PR update branch",
    file: "src/features/pulls/LocalPrView.tsx",
    anchor: "async function doUpdateBranch(",
    seq: [
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      "refuseWhileBranchPushes(",
      "refuseWhilePushRuns(",
      "await updateBranchFrom.mutateAsync(",
    ],
    mutate: ["refuseWhileBranchPushes(", "refuseWhilePushRuns("],
  },
  {
    name: "undo last commit",
    file: "src/features/history/HistoryPanel.tsx",
    anchor: "async function undoLast(",
    // Refused before the first prompt, and again after the last await.
    seq: [
      "refuseWhilePinnedBranchPushes(",
      "await useConfirm.getState().ask(UNDO_ROOT_COMMIT_CONFIRM)",
      'replacesMessageConfirm("undo", lastCommit.hash)',
      "refuseWhilePinnedBranchPushes(",
      "await undoCommit.mutateAsync(",
    ],
    mutate: ["refuseWhilePinnedBranchPushes("],
  },
  {
    // `async function run() {` opens four dialogs' handlers in this file, and the
    // component's own anchor is followed by its destructured parameter brace.
    name: "reset to commit",
    file: "src/features/history/HistoryDialogs.tsx",
    anchor: "const resetMutation = useResetToCommit(repoPath);",
    seq: [
      'refuseIfSwitched(openedIn, "nothing was reset")',
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      "refuseWhilePinnedBranchPushes(",
      "await resetMutation.mutateAsync(",
    ],
    mutate: ["refuseWhilePinnedBranchPushes("],
  },
  {
    name: "amend",
    file: "src/features/commit/useCommitSubmit.ts",
    anchor: "async function doCommit(",
    // Amend only: a plain commit adds a commit and is never held.
    seq: [
      "if (rulesSettling || locked || amendHeld) return;",
      "wasAmending &&",
      "refuseWhilePinnedBranchPushes(",
      "amendingBranch ?? (",
      "clearCommitDraft();",
      "await commit.mutateAsync(",
    ],
    mutate: ["wasAmending &&", "refuseWhilePinnedBranchPushes("],
  },
  {
    // `async function run() {` opens four handlers in this file; this anchor
    // ends at the FIRST, Cherry-pick to branch's, and the merge-parent dialog's
    // twin of it lacks the first needle.
    name: "cherry-pick to branch",
    file: "src/features/history/HistoryDialogs.tsx",
    anchor:
      "    choice.reset();\n    onClose();\n  }\n\n  async function run() {",
    seq: [
      'refuseIfSwitched(openedIn, "nothing was cherry-picked")',
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      "refuseWhileBranchPushes(queryClient, repoPath, branch, currentName)",
      "await cherryPickOnto.mutateAsync(",
    ],
    mutate: [
      "refuseWhileBranchPushes(queryClient, repoPath, branch, currentName)",
    ],
  },
  {
    name: "local PR merge",
    file: "src/features/pulls/LocalPrView.tsx",
    anchor: "async function doMerge(",
    seq: [
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      "refuseWhileBranchPushes(queryClient, repoPath, pr.base, current)",
      "await merge.mutateAsync(",
    ],
    mutate: [
      "refuseWhileBranchPushes(queryClient, repoPath, pr.base, current)",
    ],
  },
  {
    name: "local PR resolve finish",
    file: "src/features/pulls/ResolveConflictsView.tsx",
    anchor: "async function onFinish() {",
    seq: [
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      'mode === "update" ? pr.head : pr.base',
      "refuseWhileBranchPushes(queryClient, repoPath, moving, currentName)",
      "retireWalk(pending.worktreePath);",
      "await finishUpdate.mutateAsync(",
      "await finish.mutateAsync(",
    ],
    mutate: [
      'mode === "update" ? pr.head : pr.base',
      "refuseWhileBranchPushes(queryClient, repoPath, moving, currentName)",
    ],
  },
  {
    name: "edit dates",
    file: "src/features/history/EditDatesDialog.tsx",
    anchor: "async function run() {",
    // Refused before the prompt, and again after the last synchronous guard.
    seq: [
      "refuseWhilePinnedBranchPushes(",
      "await useConfirm",
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      "refuseWhilePinnedBranchPushes(",
      "await amendDates.mutateAsync(",
    ],
    mutate: ["refuseWhilePinnedBranchPushes("],
  },
  {
    name: "edit history",
    file: "src/features/history/EditHistoryDialog.tsx",
    anchor: "async function apply() {",
    seq: [
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      "refuseWhilePinnedBranchPushes(",
      "await useConfirm",
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      "refuseWhilePinnedBranchPushes(",
      "await rebaseEdit.mutateAsync(",
      "await rewrite.mutateAsync(",
    ],
    mutate: ["refuseWhilePinnedBranchPushes("],
  },
  {
    name: "squash",
    file: "src/features/history/RewriteDialogs.tsx",
    anchor: "onSubmit: async ({ value }) =>",
    seq: [
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);",
      "refuseWhilePinnedBranchPushes(",
      "await rewrite.mutateAsync(",
    ],
    mutate: ["refuseWhilePinnedBranchPushes("],
  },
];

/** The brace-matched body that follows `anchor`, or null when either is
 *  missing. Sources are CRLF-normalized first. */
function bodyAfter(text, anchor) {
  const at = text.indexOf(anchor);
  if (at < 0) return null;
  const open = text.indexOf("{", at + anchor.length - 1);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(open, i + 1);
  }
  return null;
}

/** Failures for `pins` over `sources` (file → text); empty means every pin
 *  holds. */
function checkPins(pins, sources) {
  const fails = [];
  for (const pin of pins) {
    const text = sources[pin.file];
    if (typeof text !== "string") {
      fails.push(`${pin.name}: missing file ${pin.file}`);
      continue;
    }
    const body = bodyAfter(text.replace(/\r\n/g, "\n"), pin.anchor);
    if (body === null) {
      fails.push(`${pin.name}: anchor not found: ${pin.anchor}`);
      continue;
    }
    let from = 0;
    for (const needle of pin.seq) {
      const at = body.indexOf(needle, from);
      if (at < 0) {
        fails.push(`${pin.name}: missing or out of order: ${needle}`);
        break;
      }
      from = at + needle.length;
    }
  }
  return fails;
}

const FILES = [...new Set(PINS.map((p) => p.file))];
const realSources = () =>
  Object.fromEntries(
    FILES.map((f) => [
      f,
      readFileSync(new URL(`../${f}`, import.meta.url), "utf8"),
    ]),
  );

test("pushesBranch: own, other, HEAD and unknown-current pushes", () => {
  const own = [{ branch: "feat" }];
  const other = [{ branch: "main" }];
  const head = [{ branch: null }];
  assert.equal(pushesBranch(own, "feat", "main"), true);
  assert.equal(pushesBranch(other, "feat", "feat"), false);
  assert.equal(pushesBranch(head, "feat", "feat"), true);
  assert.equal(pushesBranch(head, "feat", "main"), false);
  assert.equal(pushesBranch(head, "feat", null), true);
  assert.equal(pushesBranch([], "feat", null), false);
  assert.equal(pushesBranch([...other, ...own], "feat", "main"), true);
  // A null start is an unrecorded one: the rows above hold.
  const unrecorded = [{ branch: null, startedOn: null }];
  assert.equal(pushesBranch(unrecorded, "feat", "feat"), true);
  assert.equal(pushesBranch(unrecorded, "feat", "main"), false);
  assert.equal(pushesBranch(unrecorded, "feat", null), true);
});

/** The truth table for HEAD pushes with a recorded start, as
 *  [name, pushes, branch, currentName, expected]. */
const START_ROWS = [
  // Started on A, then a checkout to B: both hold, pinned (-u) or not.
  ["start, start", [{ branch: null, startedOn: "a" }], "a", "b", true],
  ["start, current", [{ branch: null, startedOn: "a" }], "b", "b", true],
  ["start, other", [{ branch: null, startedOn: "a" }], "c", "b", false],
  ["start, unknown", [{ branch: null, startedOn: "a" }], "c", null, true],
  [
    "pinned start, current",
    [{ branch: null, startedOn: "a", setUpstream: true }],
    "b",
    "b",
    true,
  ],
  [
    "pinned start, unknown",
    [{ branch: null, startedOn: "a", setUpstream: true }],
    "c",
    null,
    true,
  ],
  // No start: the current branch, or any while it is unknown.
  ["no start, current", [{ branch: null, startedOn: null }], "b", "b", true],
  ["no start, other", [{ branch: null, startedOn: null }], "a", "b", false],
  ["no start, unknown", [{ branch: null, startedOn: null }], "a", null, true],
  // A named push ignores any start it carries, and the current branch.
  ["named, its start", [{ branch: "c", startedOn: "a" }], "a", "a", false],
  ["named, its branch", [{ branch: "c", startedOn: "a" }], "c", "a", true],
  // Another worktree's push: a named one holds its branch, a HEAD one only its
  // recorded start, never this checkout's current branch.
  ["foreign named", [{ branch: "c", foreign: true }], "c", "a", true],
  [
    "foreign start",
    [{ branch: null, startedOn: "a", foreign: true }],
    "a",
    "b",
    true,
  ],
  [
    "foreign start, current",
    [{ branch: null, startedOn: "a", foreign: true }],
    "b",
    "b",
    false,
  ],
  [
    "foreign start, unknown",
    [{ branch: null, startedOn: "a", foreign: true }],
    "c",
    null,
    false,
  ],
  [
    "foreign no start, unknown",
    [{ branch: null, startedOn: null, foreign: true }],
    "a",
    null,
    false,
  ],
];

test("pushesBranch: a HEAD push holds its recorded start and the current branch", () => {
  for (const [name, pushes, branch, current, want] of START_ROWS)
    assert.equal(pushesBranch(pushes, branch, current), want, name);
});

// Each mutant drops or bends one arm of the HEAD-push rules (start, current,
// unknown current, named push); the table must catch every one.
const PUSHES_BRANCH_MUTANTS = {
  "start ignored": (pushes, branch, current) =>
    pushes.some((p) =>
      p.branch !== null
        ? p.branch === branch
        : current === null || current === branch,
    ),
  "a recorded start replaces the current branch": (pushes, branch, current) =>
    pushes.some((p) => {
      if (p.branch !== null) return p.branch === branch;
      if ((p.startedOn ?? null) !== null) return p.startedOn === branch;
      return current === null || current === branch;
    }),
  "a pinned start replaces the current branch": (pushes, branch, current) =>
    pushes.some((p) => {
      if (p.branch !== null) return p.branch === branch;
      if (p.startedOn === branch) return true;
      if ((p.startedOn ?? null) !== null && p.setUpstream === true)
        return false;
      return current === null || current === branch;
    }),
  "an unknown current widens nothing": (pushes, branch, current) =>
    pushes.some((p) =>
      p.branch !== null
        ? p.branch === branch
        : p.startedOn === branch || current === branch,
    ),
  "current dropped": (pushes, branch) =>
    pushes.some((p) =>
      p.branch !== null ? p.branch === branch : p.startedOn === branch,
    ),
  "a HEAD push holds every branch": (pushes, branch) =>
    pushes.some((p) => p.branch === null || p.branch === branch),
  "a named push reads its start": (pushes, branch, current) =>
    pushes.some((p) => {
      if (p.startedOn === branch) return true;
      if (p.branch !== null) return p.branch === branch;
      return current === null || current === branch;
    }),
  "a named push holds nothing": (pushes, branch, current) =>
    pushes.some(
      (p) =>
        p.branch === null &&
        (p.startedOn === branch || current === null || current === branch),
    ),
  "a foreign HEAD push reads this checkout's current branch": (
    pushes,
    branch,
    current,
  ) =>
    pushes.some((p) => {
      if (p.branch !== null) return p.branch === branch;
      if ((p.startedOn ?? null) === branch) return true;
      return current === null || current === branch;
    }),
  "a foreign push holds nothing": (pushes, branch, current) =>
    pushes.some((p) => {
      if (p.foreign === true) return false;
      if (p.branch !== null) return p.branch === branch;
      if ((p.startedOn ?? null) === branch) return true;
      return current === null || current === branch;
    }),
};

test("pushesBranch mutants each fail a truth row, and every row fails one", () => {
  const caught = new Set();
  for (const [name, fn] of Object.entries(PUSHES_BRANCH_MUTANTS)) {
    let failed = false;
    for (const [row, pushes, branch, current, want] of START_ROWS)
      if (fn(pushes, branch, current) !== want) {
        failed = true;
        caught.add(row);
      }
    assert.ok(failed, `mutant "${name}" passes every row`);
  }
  for (const [row] of START_ROWS)
    assert.ok(caught.has(row), `no mutant fails row "${row}"`);
});

/** Two views of `text`, each the same UTF-16 length with newlines kept, so an
 *  offset in one is the same offset in `text`: `code` drops comments; `bare`
 *  also blanks string and template-literal text (quotes, backticks and `${…}`
 *  expressions stay). One string-aware pass. A `/` opens a
 *  regex literal after an operator, `(`, `,` or a keyword; a quote with no
 *  closing quote on its line is JSX text, not a string. Memoized per text: the
 *  mutants re-scan the same tree. */
const lexed = new Map();
function lex(text) {
  const hit = lexed.get(text);
  if (hit !== undefined) return hit;
  const views = lexOnce(text);
  lexed.set(text, views);
  return views;
}
function lexOnce(text) {
  // Code units, never code points: every index below is a UTF-16 offset.
  const code = text.split("");
  const bare = text.split("");
  const blank = (arr, from, to) => {
    for (let k = from; k < to; k++) if (arr[k] !== "\n") arr[k] = " ";
  };
  const REGEX_AFTER =
    /[(,=:[!&|?{;+\-*%~^]$|\b(?:return|typeof|case|in|of|void|yield|await|do|else)$|^$/;
  const braces = []; // template-expression brace depths, innermost last
  let depth = 0;
  let i = 0;
  const readTemplate = () => {
    // At a backtick or a `}` closing an expression: text up to `${` or "`".
    const start = i + 1;
    let j = start;
    while (j < text.length && text[j] !== "`") {
      if (text[j] === "\\") j += 2;
      else if (text[j] === "$" && text[j + 1] === "{") break;
      else j++;
    }
    blank(bare, start, Math.min(j, text.length));
    if (text[j] === "$") {
      braces.push(depth);
      depth++;
      i = j + 2;
    } else i = j + 1;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const to = end < 0 ? text.length : end;
      blank(code, i, to);
      blank(bare, i, to);
      i = to;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const to = end < 0 ? text.length : end + 2;
      blank(code, i, to);
      blank(bare, i, to);
      i = to;
    } else if (
      c === "/" &&
      REGEX_AFTER.test(text.slice(Math.max(0, i - 8), i).trimEnd())
    ) {
      let j = i + 1;
      let inClass = false;
      while (j < text.length && text[j] !== "\n") {
        if (text[j] === "\\") j++;
        else if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        else if (text[j] === "/" && !inClass) break;
        j++;
      }
      blank(bare, i + 1, j);
      i = j + 1;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n")
        j += text[j] === "\\" ? 2 : 1;
      if (text[j] === c) {
        blank(bare, i + 1, j);
        i = j + 1;
      } else i++;
    } else if (c === "`") {
      readTemplate();
    } else if (c === "{") {
      depth++;
      i++;
    } else if (c === "}") {
      depth--;
      if (braces.length > 0 && braces[braces.length - 1] === depth) {
        braces.pop();
        readTemplate();
      } else i++;
    } else i++;
  }
  const views = { code: code.join(""), bare: bare.join("") };
  if (views.code.length !== text.length || views.bare.length !== text.length)
    throw new Error("lex: a view's length differs from its text's");
  return views;
}

/** JS identifier spellings as regex source for the `u` flag: a start (Unicode
 *  ID_Start, `$` or `_`), then ID_Continue or `$`. A name spelled with an
 *  escape or a ZWNJ/ZWJ doesn't match, so the scan fails on it instead. */
const ID_PART = String.raw`[\p{ID_Continue}$]`;
const ID = String.raw`[\p{ID_Start}$_]${ID_PART}*`;
const escapeId = (name) => name.replace(/\$/g, () => "\\$");

// The CI guards job runs this suite with no install, so a runtime import in a
// module it loads from src/ would fail; this pin bans every import so none can
// slip in, re-exports and dynamic imports included. Matched over `lex`'s bare
// view, so neither a comment nor text inside a string hides or fakes one.
const IMPORT_FREE = [`${R}branch-sync-state.ts`];
const IMPORT_SHAPES = [
  new RegExp(
    String.raw`(^|[^\w$.])import\s*(type\s+)?(?:${ID_PART}|[\\{*])`,
    "u",
  ),
  /(^|[^\w$.])import\s*["'`]/,
  new RegExp(
    String.raw`(^|[^\w$.])export\s*(type\s+)?(\*(\s*as\s+${ID})?|\{[^}]*\})\s*from\s*["'\x60]`,
    "u",
  ),
  new RegExp(
    String.raw`(^|[^\w$.])import\s*\(\s*(?:["'\x60\\]|${ID_PART})`,
    "u",
  ),
];
const importsIn = (src) => {
  const { bare } = lex(src);
  return IMPORT_SHAPES.filter((re) => re.test(bare));
};
for (const file of IMPORT_FREE)
  test(`${file} stays import-free`, () => {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.deepEqual(importsIn(src), []);
  });

test("the import-free check catches each import shape, and only real ones", () => {
  const src = readFileSync(
    new URL(`../${IMPORT_FREE[0]}`, import.meta.url),
    "utf8",
  );
  for (const line of [
    'import { x } from "./x";',
    'import type { X } from "./x";',
    'import "./x";',
    'export { x } from "./x";',
    'export * from "./x";',
    'export {\n  x,\n} from "./x";',
    'const m = await import("./x");',
    // A `/*` inside a string opens no comment.
    'const s = "/*"; import { x } from "./x"; // */',
    'const t = `${"/*"}`;\nimport { x } from "./x";',
  ])
    assert.notDeepEqual(importsIn(`${src}\n${line}\n`), [], line);
  for (const line of [
    "const s = \"import { x } from './x'\";",
    "const s = 'export * from \"./x\"';",
    'const t = `import("./x")`;',
    "// import { x } from './x';",
    "/* export * from './x'; */",
  ])
    assert.deepEqual(importsIn(`${src}\n${line}\n`), [], line);
});

// The usePush call scan. What it proves, over every src/ file: each file that
// imports `usePush` (by any local name) from the module that defines it or the
// queries barrel re-exporting it binds it only as `const <x> = <name>(…)`, and
// uses `<x>` only as `<x>.mutateAsync(…)` / `<x>.mutate(…)` with an object
// literal, or a read-only member in READ_MEMBERS. Each such object names its
// branch (`branch:` with a value other than a bare identifier or `undefined`)
// or records its start (`startedOn:`, same rule); a shorthand, bare-identifier
// or `undefined` value counts only inside a function BARE_BRANCH lists, whose
// value it reviewed as a string. A HEAD push with neither would hold only the
// current branch. Names match any JS identifier spelling but escapes and
// ZWNJ/ZWJ. Anything else it meets fails closed: an import clause, specifier
// or `from` of either module it can't read, another binding shape, any other
// use of `<x>`, a spread, a template literal or unreadable entry, a namespace
// import or re-export of either module, zero calls, a stale entry.
// What it can't see: values beyond that syntactic rule (a non-bare expression
// that evaluates to undefined), a dynamic `import()` of the module, a use of
// `<x>` that reads as JSX text (see proseAt), comments or strings the
// regex-literal heuristic in `lex` misreads, and pushes outside usePush.
const BARE_BRANCH = {
  [`${R}SyncControls.tsx`]: ["beginBarePush", "pushFromMenu"],
  [`${R}ForkPrPublishGuard.tsx`]: ["pushToFork"],
};
// A production push that names its branch says whether it creates it (`creates`,
// the create-only lease), except these sites, matched by function and the
// literal's `setUpstream` text. src/test pushes reach no backend and are exempt
// from this and the two pin rules (`startedOn` needs `expectedBranch`, `force`
// needs `expectedHead`).
const NO_CREATES = [
  {
    file: `${R}SyncControls.tsx`,
    fn: "pushFromMenu",
    setUpstream: "false",
    reason: "Push to tracked: onto the live upstream, which exists",
  },
  {
    file: `${R}ForkPrPublishGuard.tsx`,
    fn: "pushToFork",
    setUpstream: "false",
    reason: "onto the pull request's head branch, which exists",
  },
  {
    file: "src/features/commit/useCommitSubmit.ts",
    fn: "pushLanded",
    setUpstream: "false",
    reason: "onto the live upstream, update-only: the backend never creates it",
  },
];
const READ_MEMBERS = ["isPending", "isPaused"];
const USE_PUSH_MODULES = new Set([
  "src/lib/git/queries/sync",
  "src/lib/git/queries",
  "src/lib/git/queries/index",
]);
const USE_PUSH_BARREL = "src/lib/git/queries/index.ts";

/** `spec` imported from `file`, as a src-rooted path without extension. */
function resolveSpec(file, spec) {
  let path;
  if (spec.startsWith("@/")) path = `src/${spec.slice(2)}`;
  else if (spec.startsWith(".")) path = posix.join(posix.dirname(file), spec);
  else return spec;
  return path.replace(/\.(tsx?|jsx?|mjs)$/, "");
}

/** The top-level entries of the object literal opening at `open` in `code`
 *  (comments already dropped), or null when it holds a template literal or
 *  doesn't close. */
function objectEntries(code, open) {
  const entries = [];
  let cur = "";
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === "`") return null;
    if (c === '"' || c === "'") {
      const from = i;
      i++;
      while (i < code.length && code[i] !== c) i += code[i] === "\\" ? 2 : 1;
      cur += code.slice(from, i + 1);
    } else if ("{[(".includes(c)) {
      if (depth++ > 0) cur += c;
    } else if ("}])".includes(c)) {
      if (--depth === 0) {
        entries.push(cur);
        return entries.map((e) => e.trim()).filter((e) => e !== "");
      }
      cur += c;
    } else if (c === "," && depth === 1) {
      entries.push(cur);
      cur = "";
    } else cur += c;
  }
  return null;
}

/** The innermost `function NAME(` whose body contains `at`, or null. */
function enclosingFunction(code, at) {
  let best = null;
  const re = new RegExp(
    String.raw`(?<!${ID_PART})function\s+(${ID})\s*\(`,
    "gu",
  );
  for (const m of code.matchAll(re)) {
    if (m.index > at) break;
    const body = bodyAfter(code.slice(m.index), m[0]);
    if (body === null) continue;
    const open = m.index + code.slice(m.index).indexOf(body);
    if (at > open && at < open + body.length) best = m[1];
  }
  return best;
}

/** A name's own start: no identifier char before it, and no member dot (a
 *  spread's `...` still counts as a use). For the `u` flag. */
const NOT_MEMBER = String.raw`(?<!${ID_PART})(?<!(?:^|[^.])\.)`;
/** Every use of the identifier `name`, as a `u`-flag global regex. */
const usesOf = (name) =>
  new RegExp(`${NOT_MEMBER}${escapeId(name)}(?!${ID_PART})`, "gu");
const BOUND = new RegExp(
  String.raw`(?<!${ID_PART})const\s+(${ID})\s*=\s*$`,
  "u",
);
const BARE_VALUE = new RegExp(`^${ID}$`, "u");
const SPECIFIER = new RegExp(
  String.raw`^(?:type\s+)?(${ID})(?:\s+as\s+(${ID}))?$`,
  "u",
);
const DEFAULT_PART = new RegExp(String.raw`^\s*(?:${ID}\s*,?\s*)?$`, "u");

const lineOf = (text, at) => text.slice(0, at).split("\n").length;

/** Whether [from, to) reads as JSX text: a word before it, and after it a
 *  word, or sentence punctuation then a tag or a word. */
function proseAt(bare, from, to) {
  const left = bare.slice(0, from).trimEnd();
  const right = bare.slice(to);
  return (
    /\w$/.test(left) && /^(\s*\w|[?!.,:;]*\s*<|[?!.,:;]+\s+\w)/.test(right)
  );
}

/** How an entry's key counts: "strong" (a value the rule trusts), "bare"
 *  (shorthand, a bare identifier or `undefined`), or null when absent. */
function keyStrength(keys, name) {
  const k = keys.find((e) => e.key === name);
  if (k === undefined) return null;
  if (k.value === null || BARE_VALUE.test(k.value)) return "bare";
  return "strong";
}

/** Failures for the usePush call scan over `sources` (src-relative path ->
 *  text); empty means every call names its branch or records its start. */
function checkPushCalls(
  sources,
  bareBranch = BARE_BRANCH,
  noCreates = NO_CREATES,
) {
  const fails = [];
  let calls = 0;
  const used = new Set();
  const usedNoCreates = new Set();
  for (const [file, raw] of Object.entries(sources)) {
    const text = raw.replace(/\r\n/g, "\n");
    const { code, bare } = lex(text);
    const at = (i) => `${file}:${lineOf(text, i)}`;
    const locals = [];
    const importRanges = [];
    for (const m of code.matchAll(
      new RegExp(
        String.raw`(^|[^\w$.])(import|export)\s+(type\s+)?([\p{ID_Continue}$\\\s,{}*]*?)\s*from\s*(["'])([^"'\n]+)\5`,
        "gu",
      ),
    )) {
      const start = m.index + m[1].length;
      // Text inside a string that only looks like an import.
      if (bare[start] !== m[2][0]) continue;
      const target = resolveSpec(file, m[6]);
      if (!USE_PUSH_MODULES.has(target)) continue;
      importRanges.push([start, start + m[0].length - m[1].length]);
      const clause = m[4];
      if (m[2] === "export") {
        if (file !== USE_PUSH_BARREL)
          fails.push(`${at(start)}: re-exports a usePush module`);
        continue;
      }
      if (/\*\s*as\s/.test(clause)) {
        fails.push(`${at(start)}: namespace import of a usePush module`);
        continue;
      }
      const named = clause.match(/\{([^}]*)\}/);
      const head = named ? clause.replace(named[0], () => "") : clause;
      if (/[{}]/.test(head) || !DEFAULT_PART.test(head)) {
        fails.push(`${at(start)}: an import clause it can't read`);
        continue;
      }
      for (const spec of named ? named[1].split(",") : []) {
        if (spec.trim() === "") continue;
        const parts = spec.trim().match(SPECIFIER);
        if (parts === null)
          fails.push(`${at(start)}: an import specifier it can't read`);
        else if (parts[1] === "usePush") locals.push(parts[2] ?? parts[1]);
      }
    }
    const inImport = (i) => importRanges.some(([a, b]) => i >= a && i < b);
    // Every `from '<usePush module>'` must sit in a statement read above.
    for (const m of code.matchAll(/(^|[^\w$.])from\s*(["'])([^"'\n]+)\2/g)) {
      const start = m.index + m[1].length;
      if (bare[start] !== "f" || inImport(start)) continue;
      if (USE_PUSH_MODULES.has(resolveSpec(file, m[3])))
        fails.push(
          `${at(start)}: imports or re-exports a usePush module in a form it can't read`,
        );
    }
    const bindings = [];
    for (const local of locals) {
      for (const m of bare.matchAll(usesOf(local))) {
        if (inImport(m.index)) continue;
        const bound = bare.slice(0, m.index).match(BOUND);
        if (bound && /^\s*\(/.test(bare.slice(m.index + local.length)))
          bindings.push({
            name: bound[1],
            at:
              m.index -
              bound[0].length +
              bound[0].indexOf(bound[1], "const".length),
          });
        else
          fails.push(
            `${at(m.index)}: usePush used other than as const <x> = usePush(…)`,
          );
      }
    }
    for (const binding of bindings) {
      for (const ref of bare.matchAll(usesOf(binding.name))) {
        if (ref.index === binding.at) continue;
        const end = ref.index + binding.name.length;
        const after = bare.slice(end);
        const member = after.match(/^\.(\w+)/);
        if (
          member &&
          READ_MEMBERS.includes(member[1]) &&
          !/^\s*[(=]/.test(after.slice(member[0].length))
        )
          continue;
        const call = after.match(/^\.(mutateAsync|mutate)\s*\(\s*/);
        if (!call) {
          if (proseAt(bare, ref.index, end)) continue;
          fails.push(
            `${at(ref.index)}: ${binding.name} used other than .mutateAsync/.mutate or a read-only member`,
          );
          continue;
        }
        const open = end + call[0].length;
        const verb = `${binding.name}.${call[1]}`;
        const fn = enclosingFunction(code, ref.index);
        const where = `${at(ref.index)}: ${verb} in ${fn ?? "(no function)"}`;
        if (code[open] !== "{") {
          fails.push(`${where}: without an object literal`);
          continue;
        }
        calls++;
        const entries = objectEntries(code, open);
        if (entries === null) {
          fails.push(`${where}: an object it can't read`);
          continue;
        }
        if (entries.some((e) => e.startsWith("..."))) {
          fails.push(`${where}: spread in the push variables`);
          continue;
        }
        const keys = entries.map((e) => {
          const m = e.match(/^(\w+)\s*(?::\s*([\s\S]+))?$/);
          return m ? { key: m[1], value: m[2]?.trim() ?? null } : null;
        });
        if (keys.some((k) => k === null)) {
          fails.push(`${where}: an entry it can't read`);
          continue;
        }
        if (!file.startsWith("src/test/")) {
          const has = (name) => keys.some((k) => k.key === name);
          // A pin spelled as an absent value pins nothing (`creates:
          // undefined` drops the create lease); shorthand keeps its binding.
          const pinned = (name) =>
            keys.some(
              (k) =>
                k.key === name &&
                (k.value === null ||
                  !/^(?:undefined|null|void\s+0)$/.test(k.value)),
            );
          if (has("startedOn") && !pinned("expectedBranch"))
            fails.push(
              `${where}: records startedOn without an expectedBranch pin`,
            );
          if (has("force") && !pinned("expectedHead"))
            fails.push(`${where}: a force key without an expectedHead pin`);
          if (has("branch") && !pinned("creates")) {
            const up = keys.find((k) => k.key === "setUpstream")?.value ?? null;
            const row = noCreates.find(
              (r) => r.file === file && r.fn === fn && r.setUpstream === up,
            );
            if (row) usedNoCreates.add(row);
            else fails.push(`${where}: names its branch without a creates key`);
          }
        }
        const branch = keyStrength(keys, "branch");
        const started = keyStrength(keys, "startedOn");
        if (branch === "strong" || started === "strong") continue;
        const allowed = fn !== null && (bareBranch[file] ?? []).includes(fn);
        if (allowed && (branch === "bare" || started === "bare")) {
          used.add(`${file}#${fn}`);
          continue;
        }
        fails.push(`${where}: names no branch and records no start`);
      }
    }
  }
  for (const [file, fns] of Object.entries(bareBranch))
    for (const fn of fns)
      if (!used.has(`${file}#${fn}`))
        fails.push(`stale bare-branch entry: ${file}#${fn}`);
  for (const row of noCreates)
    if (!usedNoCreates.has(row))
      fails.push(`stale no-creates entry: ${row.file}#${row.fn}`);
  if (calls === 0) fails.push("no usePush calls found");
  return fails;
}

function walkSrc(dir = "src", out = {}) {
  for (const entry of readdirSync(new URL(`../${dir}`, import.meta.url), {
    withFileTypes: true,
  })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walkSrc(rel, out);
    else if (/\.tsx?$/.test(entry.name))
      out[rel] = readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
  }
  return out;
}

test("every usePush call names its branch or records its start", () => {
  assert.deepEqual(checkPushCalls(walkSrc()), []);
});

test("the usePush call scan fails closed on every shape it can't prove", () => {
  const sources = walkSrc();
  const scanFailsWith = (
    srcs,
    fragment,
    bareBranch,
    label = fragment,
    noCreates = undefined,
  ) => {
    const fails = checkPushCalls(srcs, bareBranch, noCreates);
    assert.ok(
      fails.some((f) => f.includes(fragment)),
      `${label}: expected a failure naming ${fragment}, got ${JSON.stringify(fails)}`,
    );
  };
  const sc = `${R}SyncControls.tsx`;
  const startLine =
    "startedOn: branch === undefined ? headNameRef.current : undefined,";
  assert.ok(sources[sc].includes(startLine));
  // doPush's shorthand `branch` may be undefined, so it is not listed.
  scanFailsWith(
    { ...sources, [sc]: sources[sc].replace(startLine, "") },
    "in doPush: names no branch and records no start",
  );
  scanFailsWith(
    {
      ...sources,
      [sc]: sources[sc].replace(startLine, "startedOn: undefined,"),
    },
    "in doPush: names no branch and records no start",
  );
  const fg = `${R}ForkPrPublishGuard.tsx`;
  const probe = (body) => ({
    ...sources,
    [fg]: `${sources[fg]}\nasync function probe() {\n  ${body}\n}\n`,
  });
  for (const [body, fragment] of [
    [
      "await push.mutateAsync({ setUpstream: false });",
      "in probe: names no branch and records no start",
    ],
    [
      "await push.mutateAsync({ setUpstream: false, branch });",
      "in probe: names no branch and records no start",
    ],
    [
      "await push.mutateAsync({ setUpstream: false, branch: branch });",
      "in probe: names no branch and records no start",
    ],
    [
      "await push.mutateAsync({ setUpstream: false, startedOn: undefined });",
      "in probe: names no branch and records no start",
    ],
    ["await push.mutateAsync(vars);", "without an object literal"],
    ["await push.mutateAsync({ ...vars });", "spread in the push variables"],
    ["await push.mutateAsync({ branch: `${x}` });", "an object it can't read"],
    ['await push.mutateAsync({ ["branch"]: x });', "an entry it can't read"],
    // Every other use of the binding.
    ["const run = push.mutateAsync;", "push used other than"],
    ["const p2 = push;", "push used other than"],
    ["const { mutateAsync } = push;", "push used other than"],
    ["await push?.mutateAsync({ branch: x.name });", "push used other than"],
    ["helper(push);", "push used other than"],
    ["const o = { ...push };", "push used other than"],
    ["push.reset();", "push used other than"],
    // A call after a URL string on the same line is still read.
    [
      'const u = "https://x"; await push.mutateAsync({ setUpstream: false });',
      "in probe: names no branch and records no start",
    ],
    // usePush bound any other way.
    ["const [p] = [usePush(repoPath)];", "usePush used other than"],
    ["let p = usePush(repoPath);", "usePush used other than"],
  ])
    scanFailsWith(probe(body), fragment, undefined, body);
  // An aliased import is followed under its local name.
  const aliased = {
    ...sources,
    "src/features/probe.tsx": [
      'import { usePush as usePushAlias } from "@/lib/git/queries";',
      "function Probe() {",
      '  const p = usePushAlias("r");',
      "  p.mutate({ setUpstream: false });",
      "}",
    ].join("\n"),
  };
  scanFailsWith(aliased, "src/features/probe.tsx:4: p.mutate in Probe");
  // Relative and module paths resolve too.
  const relative = {
    ...sources,
    "src/lib/git/queries/probe.ts": [
      'import { usePush } from "./sync";',
      "export function useProbe() {",
      '  const p = usePush("r");',
      "  return p;",
      "}",
    ].join("\n"),
  };
  scanFailsWith(relative, "src/lib/git/queries/probe.ts:4: p used other than");
  for (const [line, fragment] of [
    ['import * as q from "@/lib/git/queries";', "namespace import"],
    [
      'export { usePush } from "./queries/sync";',
      "re-exports a usePush module",
    ],
  ])
    scanFailsWith({ ...sources, "src/lib/git/probe.ts": line }, fragment);
  // A `/*` in a string doesn't hide the call after it.
  scanFailsWith(
    probe(
      'const s = "/*"; await push.mutateAsync({ setUpstream: false }); // */',
    ),
    "in probe: names no branch and records no start",
  );
  scanFailsWith({}, "no usePush calls found");
  scanFailsWith(sources, "stale bare-branch entry", {
    ...BARE_BRANCH,
    [sc]: [...BARE_BRANCH[sc], "noSuchFunction"],
  });

  // The pin and lease rules (production files only).
  const pinLine = "expectedBranch: branch === undefined ? headPin : undefined,";
  const tipLine = "expectedHead: force ? opts?.expectedHead : undefined,";
  assert.ok(sources[sc].includes(pinLine) && sources[sc].includes(tipLine));
  scanFailsWith(
    { ...sources, [sc]: sources[sc].replace(pinLine, () => "") },
    "in doPush: records startedOn without an expectedBranch pin",
  );
  scanFailsWith(
    { ...sources, [sc]: sources[sc].replace(tipLine, () => "") },
    "in doPush: a force key without an expectedHead pin",
  );
  for (const [body, fragment] of [
    [
      "await push.mutateAsync({ setUpstream: false, branch: x.name, startedOn: x.name, creates: false });",
      "in probe: records startedOn without an expectedBranch pin",
    ],
    [
      "await push.mutateAsync({ setUpstream: false, branch: x.name, force: true, expectedBranch: x.name, creates: false });",
      "in probe: a force key without an expectedHead pin",
    ],
    [
      "await push.mutateAsync({ setUpstream: true, branch: x.name });",
      "in probe: names its branch without a creates key",
    ],
    // A pin spelled as an absent value is no pin.
    [
      "await push.mutateAsync({ setUpstream: false, branch: x.name, startedOn: x.name, expectedBranch: undefined, creates: false });",
      "in probe: records startedOn without an expectedBranch pin",
    ],
    [
      "await push.mutateAsync({ setUpstream: false, branch: x.name, force: true, expectedBranch: x.name, expectedHead: null, creates: false });",
      "in probe: a force key without an expectedHead pin",
    ],
    [
      "await push.mutateAsync({ setUpstream: true, branch: x.name, creates: void 0 });",
      "in probe: names its branch without a creates key",
    ],
  ])
    scanFailsWith(probe(body), fragment, undefined, body);
  // Shorthand pins keep their bindings.
  {
    const fails = checkPushCalls(
      probe(
        "await push.mutateAsync({ setUpstream: false, branch: x.name, startedOn: x.name, expectedBranch, force: true, expectedHead, creates });",
      ),
    );
    for (const rule of [
      "expectedBranch pin",
      "expectedHead pin",
      "creates key",
    ])
      assert.ok(!fails.some((f) => f.includes(rule)), `${rule}: ${fails}`);
  }
  // An allowlist row covers only its own function and setUpstream text.
  const probeRow = { file: fg, fn: "probe", setUpstream: "false", reason: "" };
  const withRow = [...NO_CREATES, probeRow];
  scanFailsWith(
    probe("await push.mutateAsync({ setUpstream: true, branch: x.name });"),
    "in probe: names its branch without a creates key",
    undefined,
    "allowlist, other setUpstream",
    withRow,
  );
  assert.ok(
    !checkPushCalls(
      probe("await push.mutateAsync({ setUpstream: false, branch: x.name });"),
      undefined,
      withRow,
    ).some((f) => f.includes("creates key")),
  );
  scanFailsWith(
    sources,
    "stale no-creates entry",
    undefined,
    "stale no-creates entry",
    withRow,
  );
  // A src/test harness push takes none of the three rules.
  const harness = {
    ...sources,
    "src/test/probe.test.tsx": [
      'import { usePush } from "@/lib/git/queries";',
      "function Probe() {",
      '  const p = usePush("r");',
      '  p.mutate({ setUpstream: false, branch: "a", startedOn: "a", force: true });',
      "}",
    ].join("\n"),
  };
  assert.deepEqual(checkPushCalls(harness), []);
});

// Non-BMP text and identifier spellings, one test per shape. Fixture text is
// built from code points so this file stays ASCII.
let srcTree;
const PROBE = "src/features/probe.tsx";
const scanWithProbe = (lines) =>
  checkPushCalls({ ...(srcTree ??= walkSrc()), [PROBE]: lines.join("\n") });
const failsNaming = (fails, fragment) =>
  assert.ok(
    fails.some((f) => f.includes(fragment)),
    `expected a failure naming ${fragment}, got ${JSON.stringify(fails)}`,
  );
const NO_BRANCH = "p.mutate in Probe: names no branch and records no start";
const UNSAFE = "{ setUpstream: false }";
const SAFE = "{ setUpstream: false, branch: b.name, creates: false }";
const pushProbe = (alias, vars, lead = []) => [
  ...lead,
  alias === "usePush"
    ? 'import { usePush } from "@/lib/git/queries";'
    : `import { usePush as ${alias} } from "@/lib/git/queries";`,
  "function Probe() {",
  `  const p = ${alias}("r");`,
  `  p.mutate(${vars});`,
  "}",
];
const rocket = String.fromCodePoint(0x1f680);
const eAcute = String.fromCodePoint(0xe9);
const mathP = String.fromCodePoint(0x1d45d);
const backslash = String.fromCharCode(92);

for (const [where, lead] of [
  ["a string", `const label = "${rocket}";`],
  ["a line comment", `// ${rocket}${rocket}`],
  ["a block comment", `/* ${rocket.repeat(4)} */`],
])
  test(`a non-BMP character in ${where} before the import hides no push`, () => {
    failsNaming(scanWithProbe(pushProbe("usePush", UNSAFE, [lead])), NO_BRANCH);
    assert.deepEqual(scanWithProbe(pushProbe("usePush", SAFE, [lead])), []);
    const text = pushProbe("usePush", UNSAFE, [lead]).join("\n");
    const { code, bare } = lex(text);
    assert.deepEqual([code.length, bare.length], [text.length, text.length]);
  });

for (const alias of ["$usePush", "_p", `push${eAcute}`, mathP])
  test(`an import aliased as ${alias} is followed`, () => {
    failsNaming(scanWithProbe(pushProbe(alias, UNSAFE)), NO_BRANCH);
    assert.deepEqual(scanWithProbe(pushProbe(alias, SAFE)), []);
  });

for (const value of ["$b", `b${eAcute}`, mathP])
  test(`a bare branch value ${value} counts only through the allowlist`, () => {
    const vars = `{ setUpstream: false, branch: ${value} }`;
    failsNaming(scanWithProbe(pushProbe("usePush", vars)), NO_BRANCH);
  });

for (const [shape, line, fragment] of [
  [
    "an escaped specifier",
    `import { usePu${backslash}u0073h as p } from "@/lib/git/queries";`,
    "an import specifier it can't read",
  ],
  [
    "an escaped default binding",
    `import ${backslash}u0070, { usePush } from "@/lib/git/queries";`,
    "an import clause it can't read",
  ],
  [
    "a string-named specifier",
    'import { "usePush" as p } from "@/lib/git/queries";',
    "in a form it can't read",
  ],
  [
    "no spacing around the clause",
    'import{usePush as p}from"@/lib/git/queries";',
    "in a form it can't read",
  ],
])
  test(`an import of a usePush module with ${shape} fails`, () => {
    const lines = [line, "function Probe() {", `  p.mutate(${UNSAFE});`, "}"];
    failsNaming(scanWithProbe(lines), fragment);
  });

for (const line of [
  'import $x from "./x";',
  `import ${eAcute} from "./x";`,
  `import ${mathP} from "./x";`,
  'export * as $x from "./x";',
  `export * as ${eAcute} from "./x";`,
  "const m = await import($spec);",
])
  test(`the import-free check catches ${line}`, () => {
    const file = new URL(`../${IMPORT_FREE[0]}`, import.meta.url);
    const src = readFileSync(file, "utf8");
    assert.notDeepEqual(importsIn(`${src}\n${line}\n`), [], line);
  });

test("every route re-checks the running push where it fires", () => {
  assert.deepEqual(checkPins(PINS, realSources()), []);
});

// The push cache is read for a ref-moving hold only through the shared helper:
// outside the queries package (and the tests), no file calls the pure readers
// or names the key prefix a direct cache read would filter on.
const QUERIES_DIR = "src/lib/git/queries/";
const READERS = [
  "pushesBranch(",
  "branchPushKey(",
  "pendingBranchPushesFor(",
  "BRANCH_PUSH_KEY",
];
function readerFails(sources) {
  const files = Object.keys(sources).filter(
    (f) => !f.startsWith(QUERIES_DIR) && !f.startsWith("src/test/"),
  );
  if (files.length === 0) return ["no src files read"];
  const fails = [];
  for (const f of files)
    for (const r of READERS)
      if (sources[f].includes(r)) fails.push(`${f}: ${r}`);
  const defs = Object.entries(sources).filter(([, t]) =>
    t.includes("function refuseWhileBranchPushes("),
  );
  if (defs.length !== 1 || defs[0][0] !== SYNC)
    fails.push(`refuseWhileBranchPushes defined in: ${defs.map(([f]) => f)}`);
  return fails;
}

test("one shared ref-moving hold, and no feature file reads the push cache", () => {
  assert.deepEqual(readerFails(walkSrc()), []);
});

test("the reader scan fails a feature reader, a second helper, and no files", () => {
  const src = walkSrc();
  const probe = `${R}probe.tsx`;
  for (const r of READERS)
    assert.notDeepEqual(readerFails({ ...src, [probe]: `x(${r}a)` }), [], r);
  assert.notDeepEqual(
    readerFails({ ...src, [probe]: "function refuseWhileBranchPushes() {}" }),
    [],
  );
  assert.notDeepEqual(readerFails({ [SYNC]: src[SYNC] }), []);
});

// One mutant per OCCURRENCE of each needle in the pin's body, so a doubled
// check (a boundary re-run after an await) is proven at each of its sites.
test("mutants with a check removed fail", () => {
  const sources = realSources();
  let doubled = 0;
  for (const pin of PINS) {
    const text = sources[pin.file].replace(/\r\n/g, "\n");
    const body = bodyAfter(text, pin.anchor);
    assert.ok(body !== null, pin.anchor);
    const at = text.indexOf(body);
    for (const needle of pin.mutate) {
      const parts = body.split(needle);
      assert.ok(parts.length > 1, needle);
      if (parts.length > 2) doubled++;
      for (let k = 1; k < parts.length; k++) {
        const cut =
          parts.slice(0, k).join(needle) + parts.slice(k).join(needle);
        const mutant = {
          ...sources,
          [pin.file]: text.slice(0, at) + cut + text.slice(at + body.length),
        };
        assert.notDeepEqual(
          checkPins([pin], mutant),
          [],
          `${pin.name}: removing occurrence ${k} of ${needle} still passes`,
        );
      }
    }
  }
  // Both doResetToUpstream's second boundaries, doDelete's two askings after a
  // wait and its repeated session check, its and Clean up's promotion checks,
  // Clean up's per-row check, the stash-reapply helper's branchless arm, the
  // late boundaries of undo, Edit dates and Edit history, and the rename
  // submit's post-read boundary.
  assert.equal(doubled, 13, "doubled needles");
});

test("an amend pin that drops its amend gate or its pin expression fails", () => {
  const file = "src/features/commit/useCommitSubmit.ts";
  const pin = PINS.find((p) => p.file === file);
  const text = realSources()[file].replace(/\r\n/g, "\n");
  const expr =
    "amendingBranch ?? (shownHead != null ? headBranchPin(shownHead) : null)";
  for (const [from, to] of [
    ["wasAmending &&", ""],
    [expr, "null"],
  ]) {
    assert.ok(text.includes(from), from);
    assert.notDeepEqual(
      checkPins([pin], { [file]: text.replace(from, to) }),
      [],
      `${from} -> ${to} still passes`,
    );
  }
});

test("fails closed on a missing file or anchor", () => {
  const sources = realSources();
  const [pin] = PINS;
  assert.notDeepEqual(checkPins([pin], {}), []);
  assert.notDeepEqual(
    checkPins([{ ...pin, anchor: "no such anchor" }], sources),
    [],
  );
});
