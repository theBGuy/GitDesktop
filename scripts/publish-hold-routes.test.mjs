// Pins the publish hold over every push route: while a repository publish runs,
// each GUI route that can push to the repository refuses at fire time through
// `refuseWhilePublishing` (PublishPendingBanner.tsx), and the surfaces that
// render push holds render the publish hold too.
//
// Two rosters bound the routes. CALLEES: the api wrappers whose write pushes to
// a remote, each called from exactly one hook, and named-imported by no file
// outside the api package, anywhere in src/. ROUTES: every src file that names
// one of those hooks is a guarded route file or a reasoned exclusion. Each route
// handler is anchored on its function NAME only, never its parameter list; every
// write through a route file's roster binding sits inside a pinned handler, and
// each write needs a refusal after the last await before it.
//
// What it cannot see: a brand-new push IPC command or api wrapper joins CALLEES
// by review, as does a hook reached through a re-export under another name, a
// roster binding destructured or passed to another function, and a dynamic
// `import()` of the api package; a guard is counted, not proven reachable (a
// refusal behind an always-false branch passes). Forge-API writes that create
// remote refs (a linked branch, a release with a new tag, a stack create) stay
// outside the roster by design: they act through the forge's API on a forge
// repository that already exists, and push no local commits. Comments are
// blanked before matching, but .tsx JSX text can hold quote characters, so
// route files are matched with only whole-line and block comments removed.
//
// The checker is a pure function over {path -> text}, so the suite feeds it the
// real tree (must pass) and in-memory mutants (must fail) without touching disk.
// It fails closed: a roster file, hook, anchor or pinned spelling it can't find
// is a failure, never a skip.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { test } from "node:test";

const Q = "lib/git/queries/";

/** Push api callee -> the one hook (and its file, under src/) that calls it. */
const CALLEES = {
  gitPush: { hook: "usePush", file: `${Q}sync.ts` },
  forgePublishRepo: { hook: "usePublishRepo", file: `${Q}remotes.ts` },
  forgePrCreate: { hook: "useCreatePr", file: `${Q}pr-write.ts` },
  gitMergeRemotePr: { hook: "useMergeRemotePr", file: `${Q}pr-resolve.ts` },
  gitFinishRemotePrResolve: {
    hook: "useFinishRemotePrResolve",
    file: `${Q}pr-resolve.ts`,
  },
  gitPushTag: { hook: "usePushTag", file: `${Q}tags-releases.ts` },
  gitDeleteTagOnOrigin: {
    hook: "useDeleteTagOnOrigin",
    file: `${Q}tags-releases.ts`,
  },
  gitDeleteRemoteBranch: {
    hook: "useDeleteRemoteBranch",
    file: `${Q}branches.ts`,
  },
  gitRenameBranchRemote: {
    hook: "useRenameBranchOnRemote",
    file: `${Q}branches.ts`,
  },
};

const HOOKS = Object.values(CALLEES).map((c) => c.hook);
const HOOK_FILES = new Set(Object.values(CALLEES).map((c) => c.file));

const R = "features/repository/";

/** Route files -> exactly the roster hooks each names. */
const ROUTES = {
  [`${R}BranchSwitcher.tsx`]: ["useDeleteRemoteBranch"],
  [`${R}use-push-branch.ts`]: ["usePush"],
  [`${R}SyncControls.tsx`]: ["usePush"],
  [`${R}ForkPrPublishGuard.tsx`]: ["usePush"],
  [`${R}RenameBranchDialog.tsx`]: ["useRenameBranchOnRemote"],
  "features/pulls/CreatePrDialog.tsx": ["useCreatePr"],
  "features/pulls/PromoteLocalPrDialog.tsx": ["useCreatePr"],
  "features/tags/TagDetailView.tsx": ["useDeleteTagOnOrigin", "usePushTag"],
  "features/history/HistoryPanel.tsx": ["usePushTag"],
  "features/history/HistoryDialogs.tsx": ["useDeleteTagOnOrigin"],
  "features/commit/useCommitSubmit.ts": ["usePush"],
};

/** Files that name a roster hook but carry no publish refusal, with why. */
const EXCLUDED = {
  "features/pulls/RemotePrView.tsx": {
    hooks: ["useMergeRemotePr"],
    reason:
      "merges an existing remote pull request, its background fetch included, and a repository being published has no remote yet",
  },
  "features/pulls/ResolveRemotePrView.tsx": {
    hooks: ["useFinishRemotePrResolve"],
    reason:
      "renders only inside RemotePrView.tsx (pinned below) and finishes a conflict resolve on an existing remote pull request; a repository being published has no remote yet",
  },
  [`${R}PublishDialog.tsx`]: {
    hooks: ["usePublishRepo"],
    reason:
      "it is the publish; its own fire-time twin (isPublishActive) refuses a second one, pinned in HANDLERS",
  },
  "test/conflict-views-stack.test.tsx": {
    hooks: ["useFinishRemotePrResolve"],
    reason:
      "a Vitest harness that stubs the finish hook, so nothing reaches the backend; it presses Finish only to test its messages",
  },
  "test/branch-push-hold.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts pushes only to test the ref-moving hold",
  },
  "test/history-undo-mid-op.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts a push only to test undo's fire-time hold",
  },
  "test/local-pr-update-flow.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts pushes only to test Update branch's fire-time hold",
  },
  "test/edit-dates-dialog.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts pushes only to test Edit dates' fire-time hold",
  },
  "test/edit-history-order.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts pushes only to test Edit history's fire-time hold",
  },
  "test/squash-generate-close-abort.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts pushes only to test the squash's fire-time hold",
  },
  "test/resolve-conflicts-update-mode.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts pushes only to test the resolve Finish's fire-time hold",
  },
  "test/branch-switcher-keep-local.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts pushes only to test the local delete's and the branch update's fire-time holds",
  },
  "test/branch-switcher-publish-hold.test.tsx": {
    hooks: ["usePublishRepo"],
    reason:
      "a Vitest harness whose publish never reaches the backend; it starts one only to test the rename, delete and dialog publish holds",
  },
  "test/publish-control-fold.test.tsx": {
    hooks: ["usePublishRepo"],
    reason:
      "a Vitest harness whose publish never reaches the backend; it starts one only to test the header Publish control's held, folded form",
  },
  "test/use-push-branch.test.tsx": {
    hooks: ["usePublishRepo"],
    reason:
      "a Vitest harness whose publish never reaches the backend; it starts one only to test the push hook's publish hold",
  },
  "test/branch-row-remote-rename.test.tsx": {
    hooks: ["usePush", "useRenameBranchOnRemote"],
    reason:
      "a Vitest harness whose remote rename and pushes never reach the backend; it starts them only to test the branch rows' push-family paint and holds",
  },
  "test/rename-branch-remote.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts another branch's push only to test the rename dialog's push hold",
  },
  "test/sync-bar-push-routing.test.tsx": {
    hooks: ["useRenameBranchOnRemote"],
    reason:
      "a Vitest harness whose remote rename never reaches the backend; it starts one only to test the sync bar's Push hold",
  },
  "test/sync-controls-holds.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts a sibling worktree's push only to test the sync bar's fire-time sibling hold",
  },
  "test/branch-push-routing.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts a sibling worktree's push only to test the branch list's foreign-push paint and hold",
  },
  "test/pull-replay-confirm.test.tsx": {
    hooks: ["usePush"],
    reason:
      "a Vitest harness whose push never reaches the backend; it starts a push only to test the pull replay confirm's fire-time push hold",
  },
};

const REFUSE = "refuseWhilePublishing(";

/** Each route handler: its file, a name-prefix anchor, an optional top-level unit
 *  it sits in (for names a file reuses), the refusal count its body needs, and
 *  spellings its whitespace-normalized body must contain. */
const HANDLERS = [
  { file: `${R}BranchSwitcher.tsx`, name: "doPushBranch", refusals: 1 },
  { file: `${R}BranchSwitcher.tsx`, name: "beginPublishBranch", refusals: 1 },
  {
    file: `${R}use-push-branch.ts`,
    name: "runPushBranch",
    refusals: 1,
    // The row reads "Publishing" only for a push its starter recorded creating.
    needs: ['creates: outcome === "created",'],
  },
  {
    file: `${R}BranchSwitcher.tsx`,
    name: "doDeleteRemoteBranch",
    refusals: 1,
    // The push reason before the publish reason, as in its label and confirm.
    order: ["pushAlreadyActive(", "refuseWhilePublishing("],
  },
  {
    file: `${R}BranchSwitcher.tsx`,
    prop: "onPublishAnyway",
    refusals: 1,
    // Refused before the dialog closes, so it stays open to retry from.
    order: ["refuseWhilePublishing(", "setForkGuard(null)"],
  },
  {
    file: `${R}SyncControls.tsx`,
    name: "doPush",
    refusals: 1,
    needs: ['creates: outcome === "created",'],
  },
  { file: `${R}SyncControls.tsx`, name: "beginPush", refusals: 1 },
  { file: `${R}SyncControls.tsx`, name: "beginBarePush", refusals: 2 },
  {
    file: `${R}SyncControls.tsx`,
    name: "pushFromMenu",
    refusals: 2,
    needs: ['creates: outcome === "created",'],
  },
  {
    file: `${R}SyncControls.tsx`,
    prop: "onPublishAnyway",
    refusals: 1,
    order: ["refuseWhilePublishing(", "closeForkGuard("],
  },
  { file: `${R}ForkPrPublishGuard.tsx`, name: "pushToFork", refusals: 2 },
  {
    file: `${R}RenameBranchDialog.tsx`,
    member: "onSubmit",
    // One ahead of the local rename of the checked-out branch, one ahead of
    // every remote step.
    refusals: 2,
    order: [
      "remoteStep && refuseWhileOffline()",
      "remoteStep && refuseWhilePushRuns(",
      "held && refuseWhilePublishing(",
      "renameBranch.mutateAsync(",
      "if (refuseWhilePublishing(queryClient, repoPath)) return;",
      "renameOnRemote.mutateAsync(",
    ],
  },
  {
    file: `${R}RenameBranchDialog.tsx`,
    member: "onSubmit",
    // The press-time refusals again after the lookup's re-read, in order.
    refusals: 0,
    order: [
      "if (refuseWhilePublishing(queryClient, repoPath)) return;",
      "refuseWhileOffline() ||",
      "toast.info(PROMOTION_BLOCKS_CHECKOUT);\n        return release();",
      "refuseWhilePushRuns(queryClient, repoPath) ||",
      "renameOnRemote.mutateAsync(",
    ],
  },
  {
    file: "features/pulls/CreatePrDialog.tsx",
    member: "onSubmit",
    refusals: 1,
    // Ahead of the lane claim, so a refusal owns nothing.
    order: ["refuseWhilePublishing(", "startPrCreate("],
  },
  {
    file: "features/pulls/PromoteLocalPrDialog.tsx",
    name: "promote",
    refusals: 2,
    order: ["refuseWhilePublishing(", "startPrCreate("],
    needs: [
      "if (refuseWhilePublishing(queryClient, repoPath)) {try {await reopenLocal(closedAt, prior);} catch (e) {toastError(e);} return;}",
      // The live kept-local gate: after the own-run guard, ahead of the offline
      // refusal and so of the local close.
      "if (!open || pendingPub !== null) return; if (headKeptLocal) {toast.info(keptLocalPromoteReason(pr.head)); return;} if (refuseWhileOffline()) return;",
    ],
  },
  { file: "features/tags/TagDetailView.tsx", name: "onPushTag", refusals: 1 },
  {
    file: "features/tags/TagDetailView.tsx",
    name: "onDeleteTag",
    refusals: 1,
    needs: ["deleteTagRemote && refuseWhilePublishing("],
  },
  {
    file: "features/history/HistoryPanel.tsx",
    name: "pushTagToOrigin",
    refusals: 1,
  },
  {
    file: "features/history/HistoryDialogs.tsx",
    within: "DeleteTagDialog",
    name: "run",
    refusals: 1,
    needs: ["remote && refuseWhilePublishing("],
  },
  {
    file: "features/commit/useCommitSubmit.ts",
    name: "pushLanded",
    refusals: 1,
    // The option is the last thing read, from disk and then from a save under way; the
    // four refusals the sync bar's push makes too come after it.
    order: [
      "await branchPushesSettled(",
      "await readPushFacts(",
      "await loadCommitOptions(",
      "commitOptionOwed(",
      "amendRunningNow(",
      "undoRunningNow(",
      "branchPushRunningNow(",
      "refuseWhileOffline(",
      "refuseWhilePushRuns(",
      "refuseWhilePublishing(",
      "refuseWhileBranchPushes(",
      "push.mutateAsync(",
    ],
  },
  {
    file: `${R}PublishDialog.tsx`,
    member: "onSubmit",
    refusals: 0,
    needs: [
      "if (isPublishActive(queryClient, repoPath, identity.data)) return;",
      "if (identityLoading) return;",
    ],
    order: ["isPublishActive(", ".mutateAsync("],
  },
];

/** Render holds: spellings each file's whitespace-normalized text must hold, and
 *  spellings it must not. */
const RENDER_PINS = {
  [`${R}BranchSwitcher.tsx`]: {
    need: [
      "const publishActive = pendingPublishes.length > 0;",
      // The publish arm comes first, ahead of the push arms.
      "const pushItemSuffix = (() => {switch (true) {case branch.keepLocal: return KEPT_LOCAL_SUFFIX; case publishActive: return ` (${PUBLISH_HOLD_ITEM_REASON})`; case rowPushing:",
      "const pushItemDisabled = branch.keepLocal || rowPushing || rowUpdating || pushActive || busy || !!offlineHold || publishActive;",
      "disabled={deletionBlocked || pushActive || !!offlineHold || publishActive}",
      // The protected arm, then the push arm, then the publish arm.
      "case deletionBlocked: return `Delete on ${branch.remote}… (protected)`; case pushActive: return `Delete on ${branch.remote}… (${branchPushHoldItemReason(pushPaused)})`; case publishActive: return `Delete on ${branch.remote}… (${PUBLISH_HOLD_ITEM_REASON})`; default:",
      // The push arm first, then the publish arm, then offline.
      "heldReason={(() => {switch (true) {case pushActive: return branchPushHoldReason(pushPaused); case publishActive: return PUBLISH_HOLD_REASON; default: return offlineHold;",
      // The row says "Publishing" only for a push recorded as a create, never
      // while the pre-push detection is still deciding.
      "if (rowDetection !== undefined) return branchPreparingLabel(rowDetection.remote);",
    ],
    stale: [],
  },
  [`${R}PublishPendingBanner.tsx`]: {
    need: [
      'export const PUBLISH_IDENTITY_PENDING = "Checking this repository…";',
    ],
    stale: [],
  },
  [`${R}PublishRepoControl.tsx`]: {
    need: [
      // Held while the identity loads; an identity error is settled, never held.
      "const identityHold = identity.data === undefined && !identity.isError ? PUBLISH_IDENTITY_PENDING : undefined;",
      "disabled={!!busyReason || !!identityHold}",
      "disabled={!soleTarget || !!busyReason || !!identityHold}",
      "reason={busyReason ?? (soleTarget ? identityHold : disabledTitle)}",
    ],
    stale: [/(?<!!)identity\.isError\s*[?&|)]/],
  },
  [`${R}PublishDialog.tsx`]: {
    need: [
      "const identityLoading = identity.data === undefined && !identity.isError;",
      // The submit held only by the identity read carries its reason. Spelled
      // from this arm's own case, so a case added above it leaves the pin valid.
      "case identityLoading: return PUBLISH_IDENTITY_PENDING;",
    ],
    stale: [],
    // The submit's own disable carries the loading arm.
    pattern: [/const submitBlocked = [^;]*\bidentityLoading;/],
  },
  [`${Q}remotes.ts`]: {
    need: [
      "identity: publishRepoKey(repo, identity),",
      // Sibling worktrees by identity; an identity this session never learned,
      // or the raw-path fallback, on either side, counts as a sibling.
      "const siblingRemotes = siblingRemotesOf(repo, identity);",
      'if (root !== "repo" || path === repo || kind !== "remotes") return false;',
      "const own = identity ?? peekRepoIdentity(repo);",
      'if (own === undefined || own === repo || typeof path !== "string") return true;',
      "const theirs = peekRepoIdentity(path);",
      "return theirs === undefined || theirs === path || theirs === own;",
    ],
    stale: [],
    // The sibling worktrees' remotes re-read runs on either outcome of the
    // publish call itself (its own try), never of some other step.
    pattern: [
      /try \{return await api\.forgePublishRepo\([^)]*\);\} finally \{void queryClient\.invalidateQueries\(\{predicate: siblingRemotes\}\);\}/,
    ],
  },
};

/** The one host ResolveRemotePrView's exclusion rests on, plus the Vitest
 *  harnesses that render it with a reason each; a listed harness whose source no
 *  longer contains the tag fails as stale. */
const RESOLVE_HOST = {
  tag: "<ResolveRemotePrView",
  file: "features/pulls/RemotePrView.tsx",
  tests: {
    "test/conflict-views-stack.test.tsx":
      "a Vitest harness that pins the view's layout classes and messages over a stubbed finish hook, so nothing reaches the backend",
    "test/pr-detail-short-window.test.tsx":
      "a Vitest harness that renders the takeover through RemotePrView over a mocked transport, so nothing reaches the backend",
  },
};

/** `text` with every comment blanked (newlines kept, so line anchors hold). Strings
 *  and template literals are skipped whole, and a backslash outside them (a regex
 *  literal's escape) takes its next character along, so `\//` opens no comment. */
function stripComments(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "\\") {
      out += text.slice(i, i + 2);
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The .tsx-safe blanking: whole-line `//` comments and block comments (JSX's
 *  `{/* … *\/}` included) only, since JSX text can hold unpaired quotes. */
function stripLineComments(text) {
  return text
    .replace(/(^[ \t]*|\{)(\/\*[\s\S]*?\*\/)/gm, (_, lead, c) =>
      lead.concat(c.replace(/[^\n]/g, " ")),
    )
    .replace(/^[ \t]*\/\/.*$/gm, "");
}

const blank = (path, text) =>
  path.endsWith(".tsx") ? stripLineComments(text) : stripComments(text);

/** Whitespace collapsed and dropped inside bracket edges, so a biome rewrap of a
 *  guard chain or a ternary reads as one line. */
const norm = (text) =>
  text
    .replace(/\s+/g, " ")
    .replace(/([([{]) /g, "$1")
    .replace(/ ([)\]}])/g, "$1");

const DECLARATION =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+(\w+)|(?:const|let|var)\s+(\w+))/;

/** Every top-level function and const/let binding of `text`, name -> its text. A
 *  unit runs from its column-0 declaration line to the next column-0 line that
 *  starts any other statement; closing brackets stay with the unit they close. */
function topLevelUnits(text) {
  const units = new Map();
  let current = null;
  const flush = () => {
    if (current) units.set(current.name, current.lines.join("\n"));
  };
  for (const line of text.split("\n")) {
    const startsStatement = /^[^\s)\]}]/.test(line);
    if (startsStatement) {
      flush();
      const m = DECLARATION.exec(line);
      current = m ? { name: m[1] ?? m[2], lines: [line] } : null;
    } else if (current) current.lines.push(line);
  }
  flush();
  return units;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The anchor regex of a handler: its function name (plain or `async`), or a
 *  JSX prop / object member that opens a callback. Never its parameters. */
function anchorOf(h) {
  if (h.name)
    return new RegExp(
      `^([ \\t]*)(?:async\\s+)?function\\s+${escapeRe(h.name)}\\(`,
      "gm",
    );
  if (h.member) return new RegExp(`^([ \\t]*)${escapeRe(h.member)}:`, "gm");
  return new RegExp(`^([ \\t]*)${escapeRe(h.prop)}=\\{`, "gm");
}

const label = (h) =>
  `${h.file} ${h.within ? `${h.within} > ` : ""}${h.name ?? h.prop ?? h.member}`;

/** The handler's body: from its unique anchor to the first later line, at or
 *  left of the anchor's indent, that holds only closing brackets. Returns an
 *  error string instead when the anchor is missing, repeated or unclosed. */
function handlerBody(text, h) {
  let scope = text;
  if (h.within) {
    scope = topLevelUnits(text).get(h.within);
    if (scope === undefined) return `${label(h)}: unit ${h.within} not found`;
  }
  const hits = [...scope.matchAll(anchorOf(h))];
  if (hits.length !== 1)
    return `${label(h)}: anchor found ${hits.length} times (needs exactly 1)`;
  const indent = hits[0][1].length;
  const lines = scope.slice(hits[0].index).split("\n");
  for (let i = 1; i < lines.length; i++) {
    const m = /^([ \t]*)[)\]}]+[;,]?\s*$/.exec(lines[i]);
    if (m && m[1].length <= indent) return lines.slice(0, i + 1).join("\n");
  }
  return `${label(h)}: body never closes`;
}

/** The api package (src-relative); its own files define the callees. */
const API_DIR = "lib/git/api/";

/** Every static import or re-export of `text` whose specifier resolves into the
 *  api package: the namespace or default alias it binds, the names it imports,
 *  and whether it re-exports the package wholesale. */
function apiImports(path, text) {
  const found = [];
  const re =
    /\b(?:import\s+(?:type\s+)?([^;"'`]*?)|export\s+((?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})))\s+from\s+["']([^"']+)["']/g;
  for (const [, importClause, exportClause, spec] of text.matchAll(re)) {
    let rel;
    if (spec.startsWith("@/")) rel = spec.slice(2);
    else if (spec.startsWith(".")) rel = posix.join(posix.dirname(path), spec);
    else continue;
    rel = rel.replace(/\.tsx?$/, "");
    if (rel !== API_DIR.slice(0, -1) && !rel.startsWith(API_DIR)) continue;
    const clause = (importClause ?? exportClause).trim();
    const braces = /\{([^}]*)\}/.exec(clause);
    const named = braces
      ? braces[1]
          .split(",")
          .map(
            (s) =>
              s
                .trim()
                .replace(/^type\s+/, "")
                .split(/\s+as\s+/)[0],
          )
          .filter(Boolean)
      : [];
    const head = clause
      .replace(/\{[^}]*\}/, "")
      .replace(/,\s*$/, "")
      .trim();
    const ns = /^\*\s+as\s+(\w+)$/.exec(head);
    found.push({
      alias:
        importClause && ns
          ? ns[1]
          : importClause && /^\w+$/.test(head)
            ? head
            : null,
      named,
      star: exportClause !== undefined && head.startsWith("*"),
    });
  }
  return found;
}

/** The index of the bracket closing the one at `at`, or -1. */
function matchBracket(text, at) {
  const close = { "(": ")", "{": "}", "[": "]" }[text[at]];
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === text[at]) depth++;
    else if (text[i] === close && --depth === 0) return i;
  }
  return -1;
}

/** `body` with the block of every `if (… refuseWhilePublishing( …) {` blanked:
 *  that path returns, so an await inside it precedes no write. */
function blankRefusalBlocks(body) {
  let out = body;
  for (const m of body.matchAll(/\bif\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchBracket(body, open);
    if (close < 0 || !body.slice(open, close).includes(REFUSE)) continue;
    const brace = /^\s*\{/.exec(body.slice(close + 1));
    if (!brace) continue;
    const start = close + brace[0].length;
    const end = matchBracket(body, start);
    if (end < 0) continue;
    out =
      out.slice(0, start + 1) +
      out.slice(start + 1, end).replace(/[^\n]/g, " ") +
      out.slice(end);
  }
  return out;
}

/** Each `.mutateAsync(` of a refusing handler needs a refusal after the last
 *  await before it (any refusal before it, when no await precedes). */
function writeOrderProblems(body) {
  const scan = blankRefusalBlocks(body);
  const problems = [];
  let k = 0;
  for (const w of scan.matchAll(/\.mutateAsync\(/g)) {
    k++;
    const before = scan.slice(0, w.index);
    // The write's own `await <receiver>` precedes nothing, a parenthesized
    // receiver choice included.
    const own = /\bawait\s+(?:[\w.]*|\([^()]*\))$/.exec(before);
    const head = own ? before.slice(0, own.index) : before;
    const awaits = [...head.matchAll(/\bawait\b/g)];
    const lastAwait = awaits.length ? awaits[awaits.length - 1].index : -1;
    if (head.lastIndexOf(REFUSE) <= lastAwait)
      problems.push(
        `write ${k} (.mutateAsync() has no ${REFUSE} after the await before it`,
      );
  }
  return problems;
}

/** Every problem the sources show; empty = the hold covers every route. */
export function checkPublishHoldRoutes(sources) {
  const problems = [];
  const paths = Object.keys(sources);
  if (paths.length === 0) return ["no sources to scan"];
  const text = (path) => {
    const t = sources[path];
    if (typeof t !== "string") {
      problems.push(`${path}: missing or unreadable`);
      return null;
    }
    return t;
  };

  // Layer 1: each push callee is called from its roster hook and nowhere else in
  // src/, through `api.` or a namespace alias of the api package; outside the
  // package, a named import or re-export of a callee fails outright.
  for (const file of HOOK_FILES) text(file);
  for (const path of paths) {
    const t = sources[path];
    if (typeof t !== "string") continue;
    const blanked = blank(path, t);
    const aliases = new Set(["api"]);
    if (!path.startsWith(API_DIR))
      for (const imp of apiImports(path, blanked)) {
        if (imp.alias) aliases.add(imp.alias);
        if (imp.star)
          problems.push(`${path}: re-exports the api package wholesale`);
        for (const name of imp.named)
          if (Object.hasOwn(CALLEES, name))
            problems.push(
              `${path}: imports ${name} from the api package — only ${CALLEES[name].hook} may call it, as api.${name}(`,
            );
      }
    const calleeRe = new RegExp(
      `\\b(?:${[...aliases].map(escapeRe).join("|")})\\.(${Object.keys(CALLEES).join("|")})\\(`,
      "g",
    );
    const total = [...blanked.matchAll(calleeRe)].length;
    if (total === 0) continue;
    let seen = 0;
    for (const [unit, body] of topLevelUnits(blanked)) {
      for (const [, callee] of body.matchAll(calleeRe)) {
        seen++;
        const want = CALLEES[callee];
        if (want.hook !== unit || want.file !== path)
          problems.push(
            `${path}: ${unit} calls api.${callee}( but only ${want.hook} (${want.file}) may — guard its routes and add it to the roster`,
          );
      }
    }
    if (seen !== total)
      problems.push(
        `${path}: ${total - seen} push callee call(s) outside any top-level unit`,
      );
  }
  for (const [callee, { hook, file }] of Object.entries(CALLEES)) {
    const t = sources[file];
    if (typeof t !== "string") continue;
    const body = topLevelUnits(blank(file, t)).get(hook);
    if (body === undefined)
      problems.push(`${file}: roster hook ${hook} not found`);
    else if (!new RegExp(`\\bapi\\.${callee}\\(`).test(body))
      problems.push(`${file}: ${hook} no longer calls api.${callee}(`);
  }

  // Layer 2: every file naming a roster hook is a listed route or exclusion,
  // naming exactly the hooks it is listed with.
  const hookRe = new RegExp(`\\b(${HOOKS.join("|")})\\b`, "g");
  const listed = {
    ...ROUTES,
    ...Object.fromEntries(
      Object.entries(EXCLUDED).map(([f, e]) => [f, e.hooks]),
    ),
  };
  for (const path of paths) {
    const t = sources[path];
    if (typeof t !== "string") continue;
    let blanked = blank(path, t);
    if (HOOK_FILES.has(path))
      blanked = blanked.replace(
        new RegExp(`function\\s+(${HOOKS.join("|")})\\(`, "g"),
        "function (",
      );
    const named = [...new Set([...blanked.matchAll(hookRe)].map((m) => m[1]))];
    if (named.length === 0) {
      if (listed[path])
        problems.push(`${path}: listed but names no roster hook (stale entry)`);
      continue;
    }
    const want = listed[path];
    if (!want) {
      problems.push(
        `${path}: names ${named.join(", ")} but is neither a guarded route nor a reasoned exclusion`,
      );
      continue;
    }
    const got = named.sort().join(",");
    if (got !== [...want].sort().join(","))
      problems.push(`${path}: names [${got}], listed with [${want.join(",")}]`);
  }
  for (const path of Object.keys(listed))
    if (!(path in sources)) problems.push(`${path}: listed file missing`);
  for (const path of Object.keys(ROUTES))
    if (!HANDLERS.some((h) => h.file === path))
      problems.push(`${path}: route file with no pinned handler`);

  // Every write through a route file's roster binding sits in a pinned handler.
  for (const [file, hooks] of Object.entries(ROUTES)) {
    const t = sources[file];
    if (typeof t !== "string") continue;
    const blanked = blank(file, t);
    const alt = hooks.map(escapeRe).join("|");
    const vars = [
      ...blanked.matchAll(
        new RegExp(`\\bconst\\s+(\\w+)\\s*=\\s*(?:${alt})\\(`, "g"),
      ),
    ].map((m) => m[1]);
    const calls = [...blanked.matchAll(new RegExp(`\\b(?:${alt})\\(`, "g"))];
    if (calls.length !== vars.length)
      problems.push(
        `${file}: ${calls.length - vars.length} roster hook call(s) without a plain \`const x = hook(\` binding`,
      );
    const ranges = [];
    for (const h of HANDLERS.filter((x) => x.file === file)) {
      const body = handlerBody(blanked, h);
      const at = body.includes("\n") ? blanked.indexOf(body) : -1;
      if (at >= 0) ranges.push([at, at + body.length]);
    }
    // A plain receiver, or one a parenthesized expression picks (`(a ? b : c)`).
    for (const v of vars)
      for (const m of blanked.matchAll(
        new RegExp(
          `(?:\\b${escapeRe(v)}|\\([^()]*\\b${escapeRe(v)}\\b[^()]*\\))\\.(mutateAsync|mutate)\\(`,
          "g",
        ),
      ))
        if (!ranges.some(([a, b]) => m.index >= a && m.index < b))
          problems.push(
            `${file}: ${v}.${m[1]}( outside every pinned handler — pin it in HANDLERS`,
          );
  }

  // The handlers: each refuses, and after every await that precedes a write.
  for (const h of HANDLERS) {
    const t = sources[h.file];
    if (typeof t !== "string") continue;
    const body = handlerBody(blank(h.file, t), h);
    if (!body.includes("\n")) {
      problems.push(body);
      continue;
    }
    const refusals = body.split(REFUSE).length - 1;
    if (refusals < h.refusals)
      problems.push(
        `${label(h)}: ${refusals} ${REFUSE} call(s), needs ${h.refusals}`,
      );
    if (h.refusals > 0)
      for (const problem of writeOrderProblems(body))
        problems.push(`${label(h)}: ${problem}`);
    const flat = norm(body);
    for (const need of h.needs ?? [])
      if (!flat.includes(need))
        problems.push(`${label(h)}: missing \`${need}\``);
    if (h.order) {
      const at = h.order.map((entry) => body.indexOf(entry));
      h.order.forEach((entry, i) => {
        if (at[i] < 0) problems.push(`${label(h)}: missing \`${entry}\``);
      });
      for (let i = 1; i < h.order.length; i++)
        if (at[i - 1] >= 0 && at[i] >= 0 && at[i - 1] > at[i])
          problems.push(
            `${label(h)}: \`${h.order[i - 1]}\` must precede \`${h.order[i]}\``,
          );
    }
  }

  // Render holds.
  for (const [file, pin] of Object.entries(RENDER_PINS)) {
    const t = text(file);
    if (t === null) continue;
    const flat = norm(blank(file, t));
    for (const need of pin.need)
      if (!flat.includes(need)) problems.push(`${file}: missing \`${need}\``);
    for (const stale of pin.stale)
      if (stale.test(flat)) problems.push(`${file}: holds on ${stale}`);
    for (const re of pin.pattern ?? [])
      if (!re.test(flat)) problems.push(`${file}: missing ${re}`);
  }

  // A row's spinner says "Publishing" only through branchPushLabel's recorded
  // create, so no feature file calls branchPublishLabel itself.
  for (const path of paths) {
    const t = sources[path];
    if (typeof t !== "string" || !path.startsWith("features/")) continue;
    if (/\bbranchPublishLabel\(/.test(blank(path, t)))
      problems.push(`${path}: calls branchPublishLabel(`);
  }

  // ResolveRemotePrView's exclusion: RemotePrView.tsx is its only production host.
  const renders = (p) =>
    typeof sources[p] === "string" && sources[p].includes(RESOLVE_HOST.tag);
  const hosts = paths.filter(
    (p) => renders(p) && !Object.hasOwn(RESOLVE_HOST.tests, p),
  );
  if (hosts.join() !== RESOLVE_HOST.file)
    problems.push(
      `${RESOLVE_HOST.tag} hosts [${hosts.join(", ")}], expected only ${RESOLVE_HOST.file}`,
    );
  for (const harness of Object.keys(RESOLVE_HOST.tests))
    if (!renders(harness))
      problems.push(
        `${harness}: listed as a ${RESOLVE_HOST.tag} harness but renders none`,
      );
  return problems;
}

const SRC = new URL("../src/", import.meta.url);

/** Every .ts/.tsx under src/, keyed relative to it, LF-normalized so the mutants
 *  below match the same lines the checker reads. */
function realSources() {
  const sources = {};
  const walk = (dir) => {
    for (const entry of readdirSync(new URL(dir, SRC), {
      withFileTypes: true,
    })) {
      const rel = `${dir}${entry.name}`;
      if (entry.isDirectory()) walk(`${rel}/`);
      else if (/\.tsx?$/.test(entry.name))
        sources[rel] = readFileSync(new URL(rel, SRC), "utf8").replace(
          /\r\n/g,
          "\n",
        );
    }
  };
  walk("");
  assert.ok(Object.keys(sources).length > 100, "src/ corpus looks empty");
  return sources;
}

/** `sources` with `file`'s text passed through `edit`, asserting it changed. */
function mutate(sources, file, edit) {
  const next = edit(sources[file]);
  assert.notEqual(next, sources[file], `mutant of ${file} changed nothing`);
  return { ...sources, [file]: next };
}

const failsWith = (sources, fragment) => {
  const problems = checkPublishHoldRoutes(sources);
  assert.ok(
    problems.some((p) => p.includes(fragment)),
    `expected a failure naming ${fragment}, got ${JSON.stringify(problems)}`,
  );
};

test("the real tree holds every push route behind the publish", () => {
  assert.deepEqual(checkPublishHoldRoutes(realSources()), []);
});

test("an unlisted file calling a push hook fails the check", () => {
  const sources = {
    ...realSources(),
    "features/fake/Unlisted.tsx":
      "export function Unlisted({ repoPath }) {\n  const push = usePush(repoPath);\n  return null;\n}\n",
  };
  failsWith(sources, "features/fake/Unlisted.tsx: names usePush");
});

test("a second remote resolve host, or a stale harness entry, fails the check", () => {
  failsWith(
    {
      ...realSources(),
      "features/fake/Host.tsx":
        "export const Host = () => <ResolveRemotePrView repoPath={p} />;\n",
    },
    "<ResolveRemotePrView hosts [features/pulls/RemotePrView.tsx, features/fake/Host.tsx]",
  );
  failsWith(
    mutate(realSources(), "test/conflict-views-stack.test.tsx", (text) =>
      text.replaceAll("<ResolveRemotePrView", "<OtherView"),
    ),
    "test/conflict-views-stack.test.tsx: listed as a <ResolveRemotePrView harness but renders none",
  );
});

test("stripping runPushBranch's publish refusal fails the check", () => {
  const file = `${R}use-push-branch.ts`;
  const sources = mutate(realSources(), file, (text) => {
    const h = HANDLERS.find(
      (x) => x.file === file && x.name === "runPushBranch",
    );
    const body = handlerBody(text, h);
    assert.ok(body.includes("\n"), body);
    return text.replace(
      body,
      body.replace(/\s*\|\|\s*refuseWhilePublishing\([^)]*\)/, ""),
    );
  });
  failsWith(sources, "runPushBranch: 0 refuseWhilePublishing( call(s)");
});

test("disarming any one handler's refusals fails the check", () => {
  const sources = realSources();
  for (const h of HANDLERS.filter((x) => x.refusals > 0)) {
    const mutant = mutate(sources, h.file, (text) => {
      const body = handlerBody(text, h);
      assert.ok(body.includes("\n"), body);
      return text.replace(body, body.replaceAll(REFUSE, "noRefusal("));
    });
    failsWith(mutant, `${label(h)}: 0 ${REFUSE} call(s)`);
  }
});

test("the rename dialog's whole order is pinned, its remote write included", () => {
  const file = `${R}RenameBranchDialog.tsx`;
  const h = HANDLERS.find((x) => x.file === file && x.member === "onSubmit");
  const withBody = (edit) =>
    mutate(realSources(), file, (text) => {
      const body = handlerBody(text, h);
      assert.ok(body.includes("\n"), body);
      return text.replace(body, edit(body));
    });
  failsWith(
    withBody((body) => body.replace("renameOnRemote.mutateAsync(", "(")),
    `${label(h)}: missing \`renameOnRemote.mutateAsync(\``,
  );
  failsWith(
    withBody((body) =>
      body
        .replace("renameBranch.mutateAsync(", "LOCAL_SLOT")
        .replace("renameOnRemote.mutateAsync(", "renameBranch.mutateAsync(")
        .replace("LOCAL_SLOT", "renameOnRemote.mutateAsync("),
    ),
    `${label(h)}: \`if (refuseWhilePublishing(queryClient, repoPath)) return;\` must precede \`renameOnRemote.mutateAsync(\``,
  );
});

test("dropping PublishDialog's identity-loading return fails the check", () => {
  const sources = mutate(realSources(), `${R}PublishDialog.tsx`, (text) =>
    text.replace("if (identityLoading) return;", ""),
  );
  failsWith(sources, "PublishDialog.tsx onSubmit: missing");
});

test("a new hook calling a push api wrapper fails the check", () => {
  const sources = mutate(realSources(), `${Q}tags-releases.ts`, (text) =>
    text.concat(
      "\nexport function useSneakyPush(repo: string) {\n  return useRepoMutation(repo, (n: string) => api.gitPushTag(repo, n));\n}\n",
    ),
  );
  failsWith(sources, "useSneakyPush calls api.gitPushTag(");
});

test("renaming a roster hook fails closed", () => {
  const sources = mutate(realSources(), `${Q}tags-releases.ts`, (text) =>
    text.replace("function usePushTag(", "function usePushTagX("),
  );
  failsWith(sources, "roster hook usePushTag not found");
});

test("dropping a render hold fails the check", () => {
  const sources = mutate(realSources(), `${R}BranchSwitcher.tsx`, (text) =>
    text.replace(
      /(const pushItemDisabled =[^;]*?)\s*\|\|\s*publishActive;/,
      "$1;",
    ),
  );
  failsWith(sources, "const pushItemDisabled");
});

test("dropping the row menu's Keep local hold or its suffix fails the check", () => {
  const file = `${R}BranchSwitcher.tsx`;
  const term = mutate(realSources(), file, (text) =>
    text.replace(/(const pushItemDisabled =)\s*branch\.keepLocal \|\|/, "$1"),
  );
  failsWith(term, "const pushItemDisabled");
  const suffix = mutate(realSources(), file, (text) =>
    text.replace(
      /\n\s*case branch\.keepLocal:\n\s*return KEPT_LOCAL_SUFFIX;/,
      "",
    ),
  );
  failsWith(suffix, "const pushItemSuffix");
});

test("a remote delete's held reason without its publish arm, or out of order, fails the check", () => {
  const file = `${R}BranchSwitcher.tsx`;
  const push =
    "            case pushActive:\n              return branchPushHoldReason(pushPaused);\n";
  const publish =
    "            case publishActive:\n              return PUBLISH_HOLD_REASON;\n";
  for (const edit of [
    (text) => text.replace(publish, ""),
    (text) => text.replace(`${push}${publish}`, `${publish}${push}`),
  ])
    failsWith(mutate(realSources(), file, edit), "heldReason={(() => {");
  // The menu label's two arms swapped back to publish-first.
  const labelPush =
    "              case pushActive:\n                return `Delete on ${branch.remote}… (${branchPushHoldItemReason(pushPaused)})`;\n";
  const labelPublish =
    "              case publishActive:\n                return `Delete on ${branch.remote}… (${PUBLISH_HOLD_ITEM_REASON})`;\n";
  failsWith(
    mutate(realSources(), file, (text) =>
      text.replace(
        `${labelPush}${labelPublish}`,
        `${labelPublish}${labelPush}`,
      ),
    ),
    "case deletionBlocked:",
  );
  // The press checking the publish ahead of the push.
  failsWith(
    mutate(realSources(), file, (text) => {
      const h = HANDLERS.find(
        (x) => x.file === file && x.name === "doDeleteRemoteBranch",
      );
      const body = handlerBody(text, h);
      assert.ok(body.includes("\n"), body);
      return text.replace(
        body,
        body
          .replace("pushAlreadyActive()", "PUSH_SLOT")
          .replace(
            "refuseWhilePublishing(queryClient, repoPath)",
            "pushAlreadyActive()",
          )
          .replace("PUSH_SLOT", "refuseWhilePublishing(queryClient, repoPath)"),
      );
    }),
    "doDeleteRemoteBranch: `pushAlreadyActive(` must precede",
  );
});

test("the push and publish copy pins fail on their old spellings", () => {
  // The detecting row claiming a publish again.
  failsWith(
    mutate(realSources(), `${R}BranchSwitcher.tsx`, (text) =>
      text.replace(
        "branchPreparingLabel(rowDetection.remote)",
        "branchPublishLabel(rowDetection.remote)",
      ),
    ),
    "if (rowDetection !== undefined)",
  );
  // Any feature file calling it, not only the switcher; a comment naming it is
  // not a call (push-writes.ts's own call is outside features/).
  failsWith(
    mutate(realSources(), `${R}SyncControls.tsx`, (text) =>
      text.concat("\nconst x = branchPublishLabel(null);\n"),
    ),
    `${R}SyncControls.tsx: calls branchPublishLabel(`,
  );
  failsWith(
    mutate(realSources(), "features/pulls/LocalPrView.tsx", (text) =>
      text.concat("\nconst x = branchPublishLabel(null);\n"),
    ),
    "features/pulls/LocalPrView.tsx: calls branchPublishLabel(",
  );
  const quiet = mutate(realSources(), `${R}SyncControls.tsx`, (text) =>
    text.concat("\n// branchPublishLabel(remote) is push-writes' own.\n"),
  );
  assert.deepEqual(checkPublishHoldRoutes(quiet), []);
  // A starter that stops recording the create, one handler at a time.
  for (const [file, name] of [
    [`${R}use-push-branch.ts`, "runPushBranch"],
    [`${R}SyncControls.tsx`, "doPush"],
    [`${R}SyncControls.tsx`, "pushFromMenu"],
  ])
    failsWith(
      mutate(realSources(), file, (text) => {
        const body = handlerBody(text, { file, name });
        assert.ok(body.includes("\n"), body);
        return text.replace(
          body,
          body.replace('creates: outcome === "created",', ""),
        );
      }),
      `${name}: missing \`creates:`,
    );
  // The publish trigger borrowing the accounts copy again.
  failsWith(
    mutate(realSources(), `${R}PublishRepoControl.tsx`, (text) =>
      text.replace(
        "? PUBLISH_IDENTITY_PENDING",
        "? publishPendingReason(undefined)",
      ),
    ),
    "const identityHold",
  );
  // The dialog's submit held by the identity read with no reason.
  failsWith(
    mutate(realSources(), `${R}PublishDialog.tsx`, (text) =>
      text.replace(
        /\n\s*case identityLoading:\n\s*return PUBLISH_IDENTITY_PENDING;/,
        "",
      ),
    ),
    "case identityLoading:",
  );
  // A new first case in the dialog's switch leaves the pin green.
  const firstCase = mutate(realSources(), `${R}PublishDialog.tsx`, (text) =>
    text.replace(
      "      switch (true) {\n        case keptHead !== null:",
      "      switch (true) {\n        case someNewHold:\n          return SOME_REASON;\n        case keptHead !== null:",
    ),
  );
  assert.deepEqual(checkPublishHoldRoutes(firstCase), []);
  // The constant's definition gone, or its file missing.
  failsWith(
    mutate(realSources(), `${R}PublishPendingBanner.tsx`, (text) =>
      text.replace("Checking this repository…", "Checking…"),
    ),
    "PUBLISH_IDENTITY_PENDING",
  );
  const sources = realSources();
  delete sources[`${R}PublishPendingBanner.tsx`];
  failsWith(sources, `${R}PublishPendingBanner.tsx: missing or unreadable`);
});

test("a missing roster file fails closed", () => {
  const sources = realSources();
  delete sources[`${Q}sync.ts`];
  failsWith(sources, `${Q}sync.ts: missing or unreadable`);
});

test("a roster write outside every pinned handler fails the check", () => {
  const file = `${R}BranchSwitcher.tsx`;
  const plain = mutate(realSources(), `${R}use-push-branch.ts`, (text) =>
    text.concat(
      "\nasync function quickPush() {\n  await pushMutation.mutateAsync({ setUpstream: false });\n}\n",
    ),
  );
  failsWith(plain, "pushMutation.mutateAsync( outside every pinned handler");
  const picked = mutate(realSources(), file, (text) =>
    text.concat(
      "\nasync function quickDelete() {\n  await (true ? deleteRemoteBranch : other).mutateAsync({});\n}\n",
    ),
  );
  failsWith(
    picked,
    "deleteRemoteBranch.mutateAsync( outside every pinned handler",
  );
});

test("a refusal moved below the write it guards fails the check", () => {
  const file = `${R}SyncControls.tsx`;
  const block =
    "        if (\n          refuseWhileOffline() ||\n          refuseWhilePushing() ||\n          refuseWhilePublishing(queryClient, repoPath)\n        )\n          return;\n";
  const write = '          source: "header",\n        });\n';
  const sources = mutate(realSources(), file, (text) => {
    const h = HANDLERS.find(
      (x) => x.file === file && x.name === "pushFromMenu",
    );
    const body = handlerBody(text, h);
    assert.ok(body.includes(block) && body.includes(write), "spellings moved");
    return text.replace(
      body,
      body.replace(block, "").replace(write, `${write}${block}`),
    );
  });
  failsWith(sources, "pushFromMenu: write 2 (.mutateAsync() has no");
});

test("Promote's kept-local gate dropped, or moved below the local close, fails the check", () => {
  const file = "features/pulls/PromoteLocalPrDialog.tsx";
  const gate = /\r?\n[ \t]*if \(headKeptLocal\) \{[^}]*\}/;
  const close = "await closeLocal(stamp);";
  const dropped = mutate(realSources(), file, (text) => {
    assert.match(text, gate);
    return text.replace(gate, "");
  });
  failsWith(dropped, "promote: missing `if (!open");
  const moved = mutate(realSources(), file, (text) => {
    const block = gate.exec(text)?.[0];
    assert.ok(block && text.split(close).length === 2, "spellings moved");
    return text.replace(block, "").replace(close, () => `${close}${block}`);
  });
  failsWith(moved, "promote: missing `if (!open");
});

test("a push api wrapper reached from outside its hook fails the check", () => {
  const file = "features/pulls/CreatePrDialog.tsx";
  failsWith(
    mutate(realSources(), file, (text) =>
      text.concat(
        "\nexport function sneaky(r: string) {\n  return api.gitPush(r, false);\n}\n",
      ),
    ),
    `${file}: sneaky calls api.gitPush(`,
  );
  failsWith(
    mutate(realSources(), file, (text) =>
      text.concat("\napi.gitPush(r, false);\n"),
    ),
    `${file}: 1 push callee call(s) outside any top-level unit`,
  );
  failsWith(
    mutate(realSources(), file, (text) =>
      'import { type Foo, gitPush as push2 } from "@/lib/git/api";\n'.concat(
        text,
      ),
    ),
    `${file}: imports gitPush from the api package`,
  );
  failsWith(
    mutate(realSources(), file, (text) =>
      'import * as git from "@/lib/git/api/sync";\n'.concat(
        text,
        "\nexport function sneaky(r: string) {\n  return git.gitPush(r, false);\n}\n",
      ),
    ),
    `${file}: sneaky calls api.gitPush(`,
  );
  failsWith(
    mutate(realSources(), file, (text) =>
      'export * from "@/lib/git/api";\n'.concat(text),
    ),
    `${file}: re-exports the api package wholesale`,
  );
  failsWith(
    mutate(realSources(), `${Q}branches.ts`, (text) =>
      'import { gitPushTag } from "../api/tags-releases";\n'.concat(text),
    ),
    `${Q}branches.ts: imports gitPushTag from the api package`,
  );
});

test("a publish whose remotes re-read skips an outcome fails the check", () => {
  const file = `${Q}remotes.ts`;
  const wrapped =
    /try \{\n\s*return await (api\.forgePublishRepo\([\s\S]*?\);)\n\s*\} finally \{([\s\S]*?)\n {6}\}\n/;
  // Success only: the call unwrapped, the re-read moved into onSuccess.
  const successOnly = mutate(realSources(), file, (text) => {
    assert.match(text, wrapped);
    let reread = "";
    const unwrapped = text.replace(wrapped, (_, call, body) => {
      reread = body;
      return `return ${call}\n`;
    });
    const onSuccess =
      "onSuccess: () => recheckRunsAfterPush(queryClient, repo),";
    assert.ok(unwrapped.includes(onSuccess));
    return unwrapped.replace(
      onSuccess,
      () =>
        `onSuccess: () => {${reread}\n        recheckRunsAfterPush(queryClient, repo);\n      },`,
    );
  });
  failsWith(successOnly, `${file}: missing /`);
  // Failure only.
  const failureOnly = mutate(realSources(), file, (text) =>
    text.replace("} finally {", "} catch (e) {"),
  );
  failsWith(failureOnly, `${file}: missing /`);
  // A finally around some other step: the publish awaited before the try.
  const detached = mutate(realSources(), file, (text) =>
    text.replace(
      wrapped,
      (_, call, body) =>
        `const published = await ${call}\n      try {\n        return published;\n      } finally {${body}\n      }\n`,
    ),
  );
  failsWith(detached, `${file}: missing /`);
  // The publishing repo's own remotes back in the sibling pass.
  const ownRepo = mutate(realSources(), file, (text) =>
    text.replace(" || path === repo", ""),
  );
  failsWith(ownRepo, `${file}: missing \`if (root`);
  // Every other cached repo again: the identity arm dropped.
  const anyRepo = mutate(realSources(), file, (text) =>
    text.replace(
      "return theirs === undefined || theirs === path || theirs === own;",
      "return true;",
    ),
  );
  failsWith(anyRepo, `${file}: missing \`return theirs`);
  // A sibling predicate built but never handed to the re-read.
  const unwired = mutate(realSources(), file, (text) =>
    text.replace("{ predicate: siblingRemotes }", "{ predicate: () => true }"),
  );
  failsWith(unwired, `${file}: missing /`);
  // An unknown identity read as no sibling.
  const unknownSkips = mutate(realSources(), file, (text) =>
    text.replace(
      "return theirs === undefined || theirs === path || theirs === own;",
      "return theirs === path || theirs === own;",
    ),
  );
  failsWith(unknownSkips, `${file}: missing \`return theirs`);
  // The sibling's identity peeked under the publisher's path: every learned
  // checkout then compares the publisher with itself.
  const peeksOwn = mutate(realSources(), file, (text) =>
    text.replace(
      "const theirs = peekRepoIdentity(path);",
      "const theirs = peekRepoIdentity(repo);",
    ),
  );
  failsWith(peeksOwn, `${file}: missing \`const theirs`);
  // The publisher's raw-path fallback read as a learned identity.
  const ownRawLearned = mutate(realSources(), file, (text) =>
    text.replace(
      "own === undefined || own === repo ||",
      "own === undefined ||",
    ),
  );
  failsWith(ownRawLearned, `${file}: missing \`if (own`);
  // A sibling's raw-path fallback read as a learned identity.
  const theirRawLearned = mutate(realSources(), file, (text) =>
    text.replace(
      "theirs === undefined || theirs === path ||",
      "theirs === undefined ||",
    ),
  );
  failsWith(theirRawLearned, `${file}: missing \`return theirs`);
});
