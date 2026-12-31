// Pins the conflict banner's pure state
// (src/features/repository/conflict-banner-state.ts): the stash-reapply copy,
// its freshness gate and marker clearing, the op precedence, and the status
// line and tone `bannerStatus` / `opInfoTone` pick for every arm (each op verb,
// conflict count and rebase stop kind).
//
// Not testable here: the banner's rendering, the confirm flow, and the focus
// rescues. Those need the live app.
//
// The import reaches straight into `src/` under Node's type stripping, so the
// module must stay free of runtime imports.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activeRepoOp,
  bannerStatus,
  conflictCount,
  deriveStashBannerState,
  OP_VERBS,
  opInfoTone,
  opPhrase,
  opStatusText,
  opStoppedText,
} from "../src/features/repository/conflict-banner-state.ts";

const REPO = "C:/repos/plugy";
const T = 1_000;

const marker = (over = {}) => ({
  repoPath: REPO,
  stashSha: "0cb34f6aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  holdsStaged: false,
  operationLabel: "update",
  detail: "master",
  recordedAt: T,
  ...over,
});

/** Fresh reads on both axes, a kept backup, no op, one conflict. */
const args = (over = {}) => ({
  marker: marker(),
  repoPath: REPO,
  opActive: false,
  conflictedCount: 1,
  statusUpdatedAt: T + 1,
  stashCount: 1,
  stashCountUpdatedAt: T + 1,
  ...over,
});

const NONE = { state: { kind: "none" }, clearMarker: false };

test("conflicted copy names the finished operation, singular and plural", () => {
  assert.deepEqual(deriveStashBannerState(args()), {
    state: {
      kind: "conflicted",
      lead: "Reapplying your stashed changes · 1 conflict",
      tail: "The update from master finished. Resolve it in the changes list; your changes are also kept in a backup stash.",
    },
    clearMarker: false,
  });
  assert.deepEqual(deriveStashBannerState(args({ conflictedCount: 3 })), {
    state: {
      kind: "conflicted",
      lead: "Reapplying your stashed changes · 3 conflicts",
      tail: "The update from master finished. Resolve them in the changes list; your changes are also kept in a backup stash.",
    },
    clearMarker: false,
  });
});

test("resolved copy and its announcement", () => {
  assert.deepEqual(deriveStashBannerState(args({ conflictedCount: 0 })), {
    state: {
      kind: "resolved",
      lead: "Reapplying your stashed changes · all conflicts resolved",
      tail: "Drop the backup stash if your changes look right, or keep it in View stashes.",
      announcement:
        "All conflicts resolved. Drop the backup stash if your changes look right, or keep it in View stashes.",
    },
    clearMarker: false,
  });
});

test("resolved copy says where the staged versions are; conflicted copy doesn't change", () => {
  const staged = { marker: marker({ holdsStaged: true }) };
  assert.deepEqual(
    deriveStashBannerState(args({ ...staged, conflictedCount: 0 })),
    {
      state: {
        kind: "resolved",
        lead: "Reapplying your stashed changes · all conflicts resolved",
        tail: "The backup stash still holds what you had staged. Drop it if your changes look right, or keep it in View stashes.",
        announcement:
          "All conflicts resolved. The backup stash still holds what you had staged. Drop it if your changes look right, or keep it in View stashes.",
      },
      clearMarker: false,
    },
  );
  assert.deepEqual(
    deriveStashBannerState(args(staged)),
    deriveStashBannerState(args()),
  );
});

test("every op-phrase variant the copy lists", () => {
  const cases = [
    [{ operationLabel: "pull" }, "The pull finished."],
    [
      { operationLabel: "pull", detail: "origin/main" },
      "The pull from origin/main finished.",
    ],
    [
      { operationLabel: "update", detail: "master" },
      "The update from master finished.",
    ],
    [
      { operationLabel: "update", detail: "upstream/main" },
      "The update from upstream/main finished.",
    ],
    [
      { operationLabel: "merge", detail: "feature/x" },
      "The merge from feature/x finished.",
    ],
    [
      { operationLabel: "rebase", detail: "main", detailPreposition: "onto" },
      "The rebase onto main finished.",
    ],
    [
      { operationLabel: "switch", detail: "feature/x", detailPreposition: "to" },
      "The switch to feature/x finished.",
    ],
  ];
  for (const [over, sentence] of cases) {
    const m = marker({ detail: undefined, ...over });
    const { state } = deriveStashBannerState(args({ marker: m }));
    assert.equal(state.kind, "conflicted");
    assert.ok(state.tail.startsWith(`${sentence} Resolve it`), state.tail);
  }
});

test("opPhrase arms: bare label, default from, onto, to, long base", () => {
  assert.equal(opPhrase({ operationLabel: "pull" }), "pull");
  assert.equal(opPhrase({ operationLabel: "pull", detail: "" }), "pull");
  assert.equal(
    opPhrase({ operationLabel: "update", detail: "master" }),
    "update from master",
  );
  assert.equal(
    opPhrase({
      operationLabel: "rebase",
      detail: "main",
      detailPreposition: "onto",
    }),
    "rebase onto main",
  );
  assert.equal(
    opPhrase({
      operationLabel: "switch",
      detail: "feature/x",
      detailPreposition: "to",
    }),
    "switch to feature/x",
  );
  assert.equal(
    opPhrase({
      operationLabel: "update",
      detail: "origin/release/2026-10-hotfix-crash-safe-saves",
    }),
    "update from origin/release/2026-10-hotfix-crash-safe-saves",
  );
});

test("no marker, or a marker for another repo: none, and never a clear", () => {
  assert.deepEqual(deriveStashBannerState(args({ marker: null })), NONE);
  const foreign = marker({ repoPath: "C:/repos/other" });
  assert.deepEqual(deriveStashBannerState(args({ marker: foreign })), NONE);
  assert.deepEqual(
    deriveStashBannerState(args({ marker: foreign, stashCount: 0 })),
    NONE,
  );
});

test("a status read not newer than the marker shows the generic copy", () => {
  for (const statusUpdatedAt of [0, T - 1, T]) {
    for (const conflictedCount of [0, 1, 3]) {
      assert.deepEqual(
        deriveStashBannerState(args({ statusUpdatedAt, conflictedCount })),
        NONE,
        `status at ${statusUpdatedAt}, ${conflictedCount} conflicts`,
      );
    }
  }
});

test("a stale stash count never offers the drop and never clears", () => {
  for (const stashCountUpdatedAt of [0, T - 1, T]) {
    for (const stashCount of [0, 1]) {
      assert.deepEqual(
        deriveStashBannerState(
          args({ conflictedCount: 0, stashCount, stashCountUpdatedAt }),
        ),
        NONE,
        `count ${stashCount} at ${stashCountUpdatedAt}`,
      );
    }
  }
  // The stale-0 case: a repo with no stashes before the compound still shows
  // the conflicted copy.
  assert.equal(
    deriveStashBannerState(args({ stashCount: 0, stashCountUpdatedAt: T - 1 }))
      .state.kind,
    "conflicted",
  );
});

test("an unknown stash count offers no resolved row", () => {
  assert.deepEqual(
    deriveStashBannerState(
      args({ conflictedCount: 0, stashCount: undefined }),
    ),
    NONE,
  );
});

test("a fresh empty stash list clears the marker in every branch", () => {
  const clear = { state: { kind: "none" }, clearMarker: true };
  const fresh0 = { stashCount: 0, stashCountUpdatedAt: T + 1 };
  assert.deepEqual(deriveStashBannerState(args(fresh0)), clear);
  assert.deepEqual(
    deriveStashBannerState(args({ ...fresh0, conflictedCount: 0 })),
    clear,
  );
  assert.deepEqual(
    deriveStashBannerState(args({ ...fresh0, opActive: true })),
    clear,
  );
  // Even before a fresh status: the count alone decides there is nothing left.
  assert.deepEqual(
    deriveStashBannerState(args({ ...fresh0, statusUpdatedAt: T })),
    clear,
  );
});

test("an in-progress op always wins", () => {
  assert.deepEqual(deriveStashBannerState(args({ opActive: true })), NONE);
  assert.deepEqual(
    deriveStashBannerState(args({ opActive: true, conflictedCount: 0 })),
    NONE,
  );
});

test("activeRepoOp's precedence order; editPaused names no op", () => {
  const ops = {
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
  };
  assert.equal(activeRepoOp(undefined), null);
  assert.equal(activeRepoOp(ops), null);
  assert.equal(activeRepoOp({ ...ops, editPaused: true }), null);
  assert.equal(
    activeRepoOp({
      merging: true,
      rebasing: true,
      cherryPicking: true,
      reverting: true,
      editPaused: true,
    }),
    "merge",
  );
  assert.equal(
    activeRepoOp({
      ...ops,
      rebasing: true,
      cherryPicking: true,
      reverting: true,
    }),
    "rebase",
  );
  assert.equal(
    activeRepoOp({ ...ops, cherryPicking: true, reverting: true }),
    "cherry-pick",
  );
  assert.equal(activeRepoOp({ ...ops, reverting: true }), "revert");
});

const STOPPED = "Rebase stopped — Continue or Abort.";

test("every non-rebase op says no conflicts left, whatever the stop field", () => {
  const cases = [
    ["merge", "Merging · no conflicts left"],
    ["cherry-pick", "Cherry-picking · no conflicts left"],
    ["revert", "Reverting · no conflicts left"],
  ];
  for (const [op, line] of cases) {
    for (const stop of [undefined, null, "exec", "break", "other"]) {
      assert.equal(opStoppedText(op, stop), line, `${op} with ${stop}`);
    }
  }
});

test("each rebase stop kind gets its own line", () => {
  assert.equal(opStoppedText("rebase", "pick"), "Rebasing · no conflicts left");
  assert.equal(
    opStoppedText("rebase", "exec"),
    "Rebase stopped after an exec step — Continue or Abort.",
  );
  assert.equal(
    opStoppedText("rebase", "break"),
    "Rebase paused at a break — Continue when you're ready.",
  );
  assert.equal(opStoppedText("rebase", "other"), STOPPED);
  assert.equal(opStoppedText("rebase", "am"), STOPPED);
  // The banner's edit-pause arm renders first; the Record entry only keeps the
  // lookup total.
  assert.equal(opStoppedText("rebase", "edit"), STOPPED);
});

test("an unknown, null or missing rebase stop reads as stopped", () => {
  for (const stop of [
    "weird-future-kind",
    "toString",
    "__proto__",
    "",
    null,
    undefined,
  ]) {
    assert.equal(opStoppedText("rebase", stop), STOPPED, String(stop));
  }
});

test("the op the banner names decides the line", () => {
  const ops = {
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  };
  const line = (state) => opStoppedText(activeRepoOp(state), state.rebaseStop);
  assert.equal(
    line({ ...ops, rebasing: true, rebaseStop: "break" }),
    "Rebase paused at a break — Continue when you're ready.",
  );
  assert.equal(line({ ...ops, rebasing: true, rebaseStop: "edit" }), STOPPED);
  assert.equal(
    line({ ...ops, rebasing: true, rebaseStop: "weird-future-kind" }),
    STOPPED,
  );
  assert.equal(line({ ...ops, rebasing: true }), STOPPED);
  assert.equal(
    line({ ...ops, merging: true, rebasing: true, rebaseStop: "exec" }),
    "Merging · no conflicts left",
  );
  assert.equal(
    line({ ...ops, cherryPicking: true }),
    "Cherry-picking · no conflicts left",
  );
});

const IDLE_OP_STATE = {
  merging: false,
  rebasing: false,
  cherryPicking: false,
  reverting: false,
  editPaused: false,
  rebaseStop: null,
};

test("a rebase stopped at its own merge step names the rebase", () => {
  const state = {
    ...IDLE_OP_STATE,
    merging: true,
    rebasing: true,
    rebaseStop: "merge",
  };
  assert.equal(state.merging && state.rebasing, true);
  assert.equal(activeRepoOp(state), "rebase");
});

test("the merge-step stop reads as stopped, or counts its conflicts", () => {
  const state = {
    ...IDLE_OP_STATE,
    merging: true,
    rebasing: true,
    rebaseStop: "merge",
  };
  const op = activeRepoOp(state);
  assert.equal(op, "rebase");
  assert.equal(opStatusText(op, 0, state.rebaseStop), STOPPED);
  assert.equal(opStatusText(op, 2, state.rebaseStop), "Rebasing · 2 conflicts");
});

test("a merge started during any other rebase stop still names the merge", () => {
  for (const rebaseStop of ["exec", "break", "edit", "pick", "other", null]) {
    const state = {
      ...IDLE_OP_STATE,
      merging: true,
      rebasing: true,
      rebaseStop,
    };
    assert.equal(state.merging && state.rebasing, true, String(rebaseStop));
    assert.equal(activeRepoOp(state), "merge", String(rebaseStop));
  }
});

test("the merge-step stop names the rebase without MERGE_HEAD too", () => {
  const state = { ...IDLE_OP_STATE, rebasing: true, rebaseStop: "merge" };
  assert.equal(state.merging, false);
  assert.equal(activeRepoOp(state), "rebase");
});

test("opStatusText counts conflicts, then defers to the stop line", () => {
  assert.equal(opStatusText("merge", 1, null), "Merging · 1 conflict");
  assert.equal(opStatusText("rebase", 3, "break"), "Rebasing · 3 conflicts");
  assert.equal(opStatusText("revert", 2, undefined), "Reverting · 2 conflicts");
  assert.equal(
    opStatusText("rebase", 0, "break"),
    "Rebase paused at a break — Continue when you're ready.",
  );
  assert.equal(
    opStatusText("cherry-pick", 0, null),
    "Cherry-picking · no conflicts left",
  );
});

test("conflictCount, singular and plural", () => {
  assert.equal(conflictCount(1), "1 conflict");
  assert.equal(conflictCount(2), "2 conflicts");
});

const banner = (over = {}) => ({
  op: null,
  conflictedCount: 0,
  editPaused: false,
  rebaseStop: null,
  stash: { kind: "none" },
  ...over,
});
const RESOLVED = {
  kind: "resolved",
  lead: "L",
  tail: "T",
  announcement: "A",
};

test("bannerStatus picks each arm's line", () => {
  const text = (t) => ({ kind: "text", text: t });
  assert.deepEqual(
    bannerStatus(
      banner({ op: "rebase", editPaused: true, rebaseStop: "edit" }),
    ),
    text(
      "Rebase paused — amend this commit's changes in Changes, then Continue",
    ),
  );
  assert.deepEqual(
    bannerStatus(banner({ op: "merge", conflictedCount: 2 })),
    text("Merging · 2 conflicts"),
  );
  assert.deepEqual(
    bannerStatus(banner({ op: "rebase", rebaseStop: "break" })),
    text("Rebase paused at a break — Continue when you're ready."),
  );
  assert.deepEqual(bannerStatus(banner({ stash: RESOLVED })), {
    kind: "reapply",
    lead: "L",
    tail: "T",
  });
  assert.deepEqual(
    bannerStatus(banner({ conflictedCount: 1 })),
    text("1 conflict — resolve it in the changes list."),
  );
  assert.deepEqual(
    bannerStatus(banner({ conflictedCount: 3 })),
    text("3 conflicts — resolve them in the changes list."),
  );
});

test("opInfoTone: planned pauses and a resolved reapply are info", () => {
  assert.equal(
    opInfoTone(banner({ op: "rebase", editPaused: true, rebaseStop: "edit" })),
    true,
  );
  assert.equal(opInfoTone(banner({ op: "rebase", rebaseStop: "break" })), true);
  assert.equal(opInfoTone(banner({ stash: RESOLVED })), true);
  // A break line is only shown with nothing unmerged.
  assert.equal(
    opInfoTone(
      banner({ op: "rebase", conflictedCount: 1, rebaseStop: "break" }),
    ),
    false,
  );
  assert.equal(opInfoTone(banner({ op: "merge", conflictedCount: 1 })), false);
  assert.equal(opInfoTone(banner({ op: "rebase", rebaseStop: "exec" })), false);
  assert.equal(
    opInfoTone(
      banner({
        conflictedCount: 1,
        stash: { kind: "conflicted", lead: "L", tail: "T" },
      }),
    ),
    false,
  );
});

test("op verbs", () => {
  assert.deepEqual(OP_VERBS, {
    merge: "Merging",
    rebase: "Rebasing",
    "cherry-pick": "Cherry-picking",
    revert: "Reverting",
  });
});
