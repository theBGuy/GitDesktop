import { FORGE_KIND_HOSTS, rateLimitSummary } from "@/lib/forge-backoff";
import type {
  DroppedCommit,
  PullWouldDrop,
  PullWouldReplay,
} from "@/lib/git/api";
import { PR_ARCHIVED_READONLY_MESSAGE } from "@/lib/git/types/prs";
import { type AppError, errorMessage, isAppError } from "@/lib/tauri/invoke";

/** A humanized error, split into what a toast shows (a calm one-liner) and what
 *  the Details dialog shows (the full raw text). Pure — derived from the thrown
 *  value alone, no React/DOM. */
export interface ErrorPresentation {
  /** Kind badge text (e.g. "Git error"), or null for a non-AppError throwable. */
  label: string | null;
  /** One humanized line — never raw multi-line stderr noise. */
  summary: string;
  /** The full message (plus a distinct stderr appended) for the Details dialog. */
  fullText: string;
  /** Whether the error is long enough to route the toast through Details. */
  long: boolean;
  /** The next-step line a toast shows under the summary. */
  hint?: string;
  /** Where the user can put the cause right. The toast and Details lead there. */
  fix?: "git-identity";
  /** The composed toast's View target, carried so Details can still offer it:
   *  the toast is dismissed the moment Details opens. Never set by `presentError`. */
  link?: { url: string; label: string };
}

/** Human labels for every AppError kind (mirrors the union in tauri/invoke.ts). */
const KIND_LABELS: Record<AppError["kind"], string> = {
  git: "Git error",
  conflict: "Merge conflict",
  pullRebaseWouldDrop: "Pull blocked",
  pullRebaseWouldReplay: "Pull blocked",
  unrelatedHistories: "No shared history",
  busy: "Operation in progress",
  branchHeld: "Branch in use",
  pushUpstreamNameMismatch: "Push blocked",
  branchKeptLocal: "Push blocked",
  pushRemoteIsMirror: "Push blocked",
  pushUpstreamIsLocal: "Push blocked",
  branchIsAgentSession: "Push blocked",
  pushDestinationIsAgentSession: "Push blocked",
  notARepo: "Not a Git repository",
  defaultOpenRefused: "Not opened",
  gitNotFound: "Git not found",
  ghNotFound: "GitHub CLI not found",
  gh: "GitHub error",
  issuesDisabled: "Issues disabled",
  glabNotFound: "GitLab CLI not found",
  glab: "GitLab error",
  bitbucketNotConfigured: "Bitbucket not configured",
  bitbucket: "Bitbucket error",
  jira: "Jira error",
  keyring: "Credential storage error",
  invalidArgument: "Invalid input",
  command: "Command failed",
  io: "I/O error",
  timeout: "Timed out",
  pushRemoteUnusable: "Push blocked",
  pushDestinationExists: "Push blocked",
  pushHeadMoved: "Push blocked",
  pushTipMoved: "Push blocked",
  pushForceMultiRef: "Push blocked",
  agentSession: "Agent session",
};

/** The lowercase lead a kind's Rust `#[error]` attribute writes ahead of its
 *  detail (pinned by `display_leads_match_the_frontend_mirror` in
 *  src-tauri/src/error.rs; keep the two in step), with what the summary
 *  shows instead. An empty replacement drops a lead the kind label already says,
 *  leaving detail that reads on its own; a non-empty one keeps a lead its detail
 *  can't stand without (a bare path or duration). Start-anchored and
 *  case-sensitive, and keyed by kind, so prose quoting a lead elsewhere is kept. */
const DISPLAY_LEADS: Partial<
  Record<AppError["kind"], readonly [lead: string, shown: string]>
> = {
  invalidArgument: ["invalid argument: ", ""],
  keyring: ["keychain error: ", ""],
  io: ["io error: ", ""],
  notARepo: ["not a git repository: ", "Not a Git repository: "],
  gitNotFound: ["git executable not found", "Git executable not found"],
  timeout: ["git operation timed out", "Git operation timed out"],
};

/** `NETWORK_TIMEOUT` in src-tauri/src/git/runner.rs: the budget every create
 *  route's push runs under, longer than any gh or glab call's or git read's
 *  (pinned by scripts/attached-failure-leads.test.mjs). */
export const GIT_NETWORK_TIMEOUT_SECS = 600;

/** The bare `Timeout` a git network op gives after its whole budget, which only
 *  a create route's push can produce among a create's steps. */
export const GIT_PUSH_TIMEOUT_MESSAGE = `${DISPLAY_LEADS.timeout?.[0]} after ${GIT_NETWORK_TIMEOUT_SECS}s`;

/** The words app-written detail opens with — the only leads a stripped summary
 *  capitalizes. Some producers open with an interpolated branch name, SHA or path
 *  (`main has no upstream…`), whose case is part of the name, so an unlisted lead
 *  stays exactly as written. Accepted residual: a name spelled like a listed
 *  word (a branch called `remote`) is capitalized too. */
const PROSE_LEADS = new Set([
  "a",
  "access",
  "agent",
  "an",
  "binary",
  "both",
  "can't",
  "cancelled",
  "cannot",
  "check",
  "choose",
  "could",
  "couldn't",
  "due",
  "empty",
  "enable",
  "environment",
  "expected",
  "field",
  "file",
  "invalid",
  "issue",
  "link",
  "make",
  "names",
  "no",
  "not",
  "nothing",
  "page",
  "path",
  "paths",
  "project",
  "remote",
  "report",
  "repository",
  "required",
  "resetting",
  "scopes",
  "select",
  "terminal",
  "the",
  "this",
  "too",
  "topics",
  "unbalanced",
  "unexpected",
  "unknown",
  "unrecognized",
  "unserializable",
  "unsupported",
  "unusable",
  "variable",
  "worktree",
]);

/** `message` with its kind's Rust display lead removed, so a classifier
 *  matches the app-written detail: `invalid argument: unknown revision: x`
 *  reads `unknown revision: x`. Only a lead ending in `": "` is stripped; a
 *  whole-sentence lead (a timeout, git not found) and a message without its
 *  lead pass through unchanged. */
export function appErrorDetail(
  kind: AppError["kind"],
  message: string,
): string {
  const lead = DISPLAY_LEADS[kind]?.[0];
  return lead?.endsWith(": ") && message.startsWith(lead)
    ? message.slice(lead.length)
    : message;
}

/** Whether a failed PR comment was GitHub refusing an archived pull request.
 *  Homed here, not beside the copy in git/types/prs.ts, which stays free of
 *  runtime imports for the hook-less node suites that load it. */
export function isPrArchivedRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { kind, message } = error as { kind?: unknown; message?: unknown };
  if (kind !== "gh" || typeof message !== "string") return false;
  return appErrorDetail(kind, message) === PR_ARCHIVED_READONLY_MESSAGE;
}

/** `message` in the summary's register: a known Rust lead swapped for its
 *  display form, and a dropped lead's prose remainder sentence-cased. */
function displayRegister(kind: AppError["kind"], message: string): string {
  const entry = DISPLAY_LEADS[kind];
  if (entry === undefined || !message.startsWith(entry[0])) return message;
  const [lead, shown] = entry;
  const rest = message.slice(lead.length);
  if (shown !== "") return shown + rest;
  const word = /^[a-z']+(?=[\s,.:;]|$)/.exec(rest)?.[0];
  return word !== undefined && PROSE_LEADS.has(word)
    ? rest.charAt(0).toUpperCase() + rest.slice(1)
    : rest;
}

/** git's transfer headers (git 2.51.1.windows.1): `To <remote>` opens a push
 *  report, `From <remote>` a fetch's or pull's (sideband `remote:` lines may
 *  precede either); the reason follows below. One END-anchored token (scheme
 *  URL, scp, `host:path`), so spaced prose never matches; accepted residual: a
 *  lone `word:token` line (`To do:x`, `From word:x`) is skipped. Windows
 *  drive-letter and `file://` remotes match too; POSIX, relative, UNC,
 *  IPv6-scp, and space-containing paths don't, and keep line one. Both headers
 *  and the two per-ref patterns below are pinned by the Rust canary
 *  `transfer_report_stderr_still_matches_the_frontend_markers`
 *  (git/remote/stderr_canaries.rs) — keep the two in step. */
const PUSH_TRANSFER_HEADER = /^To (?:[\w.-]+@)?[\w.+-]+:\S+$/;
const FETCH_TRANSFER_HEADER = /^From (?:[\w.-]+@)?[\w.+-]+:\S+$/;

/** A per-ref line of git's transfer report (git-push/git-fetch OUTPUT:
 *  ` <flag> <summary> <from> -> <to> [(<reason>)]`) carrying one of the
 *  documented success flags ` +-*=t`. `!` stays out because a `! [rejected]`
 *  line IS the failure's reason, as does any flag not listed here. Tested on the
 *  untrimmed line, since the fast-forward flag is a space; the summary must be a
 *  `[…]` status, a hex range, or fetch's bare `branch` / `tag` /
 *  `remote-tracking branch` words, and the arrow must follow, so prose and
 *  echoed commit subjects can't match. Accepted residual: prose shaped exactly
 *  like that grammar (a ` - [x] step -> next` task item) is skipped too, and the
 *  next line summarizes instead. */
const TRANSFER_REF_LINE =
  /^ [ +\-*=t] (?:\[[^\]]+\]|[0-9a-f]+\.\.\.?[0-9a-f]+|branch|tag|remote-tracking branch) +\S.* -> \S/;

/** A push's deleted-ref line, the one per-ref shape with no arrow: git prints
 *  only the remote refname, which can't contain a space, so the line is
 *  end-anchored on that single token. */
const TRANSFER_DELETED_LINE = /^ - \[deleted\] +\S+\r?$/;

/** What OpenSSH 10.1+ prints before the server's answer when the key exchange
 *  isn't post-quantum (sshconnect.c, `warn_nonpq_kex`). Whole lines, never the
 *  bare `** ` lead: another program's such line can be the reason. */
const SSH_KEX_NOTICE = new Set([
  "** WARNING: connection is not using a post-quantum key exchange algorithm.",
  '** This session may be vulnerable to "store now, decrypt later" attacks.',
  "** The server may need to be upgraded. See https://openssh.com/pq.html",
]);

/** The line `git status` opens with, whole. A commit, revert or pick with nothing to
 *  record prints that report. */
const STATUS_FIRST_LINE = /^(?:On branch|HEAD detached (?:at|from)) \S+$/;
/** The line that report closes with when nothing is staged (wt-status.c); its file
 *  rows are indented, so none reads as it. */
const STATUS_CLOSING_LINE =
  /^(?:nothing to commit|nothing added to commit|no changes added to commit)\b/;

/** Git's meter for filtered files, then git-lfs's announcement of the file it
 *  fetches. Whole and sized, since prose that starts the same is a reason. */
const FILTER_PROGRESS =
  /^Filtering content: +\d+% \(\d+\/\d+\)(?:, [\d.]+ (?:bytes?|[KMG]iB) \| [\d.]+ (?:bytes?|[KMG]iB)\/s)?(?:, done\.)?$/;
const LFS_DOWNLOAD = /^Downloading .+ \(\d+(?:\.\d+)? (?:[KMGTPE]?B)\)$/;

/** Git redraws its meter behind a bare CR and git-lfs writes on after one, so one
 *  `\n`-ended line can hold several of either. */
function isFilterProgress(line: string): boolean {
  return line.split("\r").every((part) => {
    const p = part.trim();
    return FILTER_PROGRESS.test(p) || LFS_DOWNLOAD.test(p);
  });
}

/** Trimmed blanks, ERROR banners, git hints, progress and transfer metadata
 *  carry no summary signal. Per-ref shapes require the original indent, so they
 *  test the raw line and must absorb a trailing CRLF `\r` themselves. */
function isNoiseLine(line: string): boolean {
  const t = line.trim();
  if (t === "" || t === "ERROR") return true;
  if (t.startsWith("hint:")) return true;
  if (/^Rebasing \(\d+\/\d+\)/.test(t)) return true;
  // `git worktree add` (and gh's `--worktree` arm through it) announces itself
  // before failing; the reason is the line after.
  if (/^Preparing worktree \(.*\)$/.test(t)) return true;
  // `git clone` announces its target first; the quotes hold a path that may
  // itself contain one.
  if (/^Cloning into (?:bare repository )?'.*'\.\.\.$/.test(t)) return true;
  // Its submodule and checkout progress, and OpenSSH's first-contact notice, also
  // come ahead of the reason.
  if (/^Submodule '.*' \(.*\) registered for path '.*'$/.test(t)) return true;
  if (/^done\.$/.test(t)) return true;
  if (/^Warning: Permanently added .+ to the list of known hosts\.$/.test(t))
    return true;
  if (SSH_KEX_NOTICE.has(t)) return true;
  if (isFilterProgress(t)) return true;
  if (PUSH_TRANSFER_HEADER.test(t)) return true;
  if (FETCH_TRANSFER_HEADER.test(t)) return true;
  if (TRANSFER_REF_LINE.test(line)) return true;
  if (TRANSFER_DELETED_LINE.test(line)) return true;
  return false;
}

/** Strip the leading tool prefix a diagnostic carries — git's `error:`/`fatal:`,
 *  or `gh:` on a GitHub CLI failure. The kind label already names the tool, so
 *  the prefix only eats room in a one-line summary. */
function stripToolPrefix(line: string): string {
  return line.replace(/^(?:error|fatal|gh):\s*/i, "").trim();
}

/** Collapse internal whitespace runs: git pads its per-ref columns
 *  (`! [rejected]        main -> main`), which verbatim surfaces render as-is. */
function collapseSpaces(line: string): string {
  return line.replace(/\s+/g, " ");
}

/** First meaningful line of a message, prefix-stripped and space-collapsed. When that
 *  is where a `git status` report opens, its closing line speaks instead; text above
 *  the report, such as a hook's, still leads. Falls back to the first non-empty line
 *  (then the whole trimmed text) so a summary is never blank. */
function firstMeaningfulLine(message: string): string {
  const lines = message.split("\n");
  const at = lines.findIndex((l) => !isNoiseLine(l));
  const first = at === -1 ? undefined : lines[at];
  const meaningful =
    first !== undefined && STATUS_FIRST_LINE.test(first.trimEnd())
      ? (lines.slice(at + 1).find((l) => STATUS_CLOSING_LINE.test(l)) ?? first)
      : first;
  if (meaningful) return collapseSpaces(stripToolPrefix(meaningful));
  const nonEmpty = lines.find((l) => l.trim() !== "");
  return collapseSpaces(
    stripToolPrefix(nonEmpty ?? message).trim() || message.trim(),
  );
}

/** Conflict-family markers — the FALLBACK classifier, for `git`-kind errors from
 *  a producer that doesn't carry the structured `conflict` variant. Anchored to
 *  git's own diagnostic line shapes and
 *  matched case-sensitively against the raw text, because git echoes commit
 *  subjects and file paths into the same blob, so an unanchored match would
 *  collapse ANY failure into the conflict summary — a commit titled "resolve
 *  all conflicts" is enough to do it.
 *  `m` is required: the Rust layer prepends app prose above git's output. A
 *  match translates to one calm line (the ConflictBanner already owns the
 *  durable surface); the raw text still flows to fullText untouched.
 *
 *  Paired with the Rust canary
 *  `conflict_output_still_matches_the_anchored_frontend_markers` (autostash.rs),
 *  which re-runs real conflicts and asserts these shapes still hold. */
const CONFLICT_MARKERS = [
  // git emits both `error: could not apply …` and a bare `Could not apply
  // <sha>…` tail line (rebase); a revert says `could not revert` for the same
  // thing. The rest of that report (`CONFLICT (…`) rides stdout, which the
  // revert/cherry-pick/rebase cores now carry into the error alongside stderr,
  // so both markers arrive. Deliberately the same shape as SUBJECT_ECHO_LINE
  // below: the line that PROVES a conflict is the one that must not be read as
  // its NAME.
  /^(?:error: )?[Cc]ould not (?:apply|revert) /m,
  /^(?:error: |hint: )Resolve all conflicts/m,
  // Git's own line is always uppercase; a path named "conflict (old)" is not.
  /^CONFLICT \(/m,
  // END-anchored on purpose: the PATH holds the line start here, so anchoring
  // this one to `^` would destroy the true positive.
  /: needs merge\s*$/m,
];

/** Verdict literals from the Rust rollback funnels, and the frontend half of
 *  that contract: "resolve the conflicts, then continue" is wrong advice after a
 *  rollback, which leaves nothing paused, and after a failed one, which must be
 *  undone — yet those messages append git's raw output, which the conflict
 *  markers above would match. Read from the FIRST line only, since an unanchored
 *  literal is the same user-content hazard those markers are anchored against.
 *  `git/ops.rs` leads every such message with exactly one of these and its tests
 *  pin that placement (first line, ≤90 bytes before a note on where saved edits
 *  went) — keep the two in step. */
const ROLLBACK_VERDICTS = [
  "was rolled back",
  "rollback also failed",
  "rollback restored",
];

/** Markers for git's refuse-to-clobber-your-working-tree family — the errors a
 *  stash → run → reapply recovery can turn into a one-click fix. Measured
 *  verbatim on git 2.51.1.windows.1 (lower-cased here, matched
 *  case-insensitively; git prefixes them with `error:`).
 *
 *  Deliberately disjoint from CONFLICT_MARKERS: a real merge conflict already
 *  has ConflictBanner recovery, and stashing mid-conflict corrupts the resolve
 *  state. No conflict output observed on git 2.51 carries these strings.
 *
 *  Paired with the Rust canary `refusal_stderr_still_matches_the_frontend_markers`
 *  (autostash.rs), which re-runs each refusal and asserts these literals still
 *  match — keep the two lists in step. */
const DIRTY_TREE_MARKERS = [
  // `pull` (--ff-only and --no-rebase) and plain `merge`, tracked overlap.
  "your local changes to the following files would be overwritten by merge",
  // Same flows, untracked overlap — the app stashes --include-untracked, so
  // this is recoverable for us even though git's own --autostash skips it.
  "the following untracked working tree files would be overwritten by merge",
  // `switch` / `checkout` (both emit "by checkout"), tracked and untracked.
  "your local changes to the following files would be overwritten by checkout",
  "the following untracked working tree files would be overwritten by checkout",
  // `pull --rebase` refuses up front, with a distinct line per dirty kind.
  "cannot pull with rebase: you have unstaged changes",
  "cannot pull with rebase: your index contains uncommitted changes",
  // Plain `rebase` and `rebase --onto` refuse the same way, on ANY dirty tracked
  // file rather than an overlapping one. Kept at full length: the bare
  // "you have unstaged changes" suffix would subsume the two lines above and
  // widen the match against arbitrary git output.
  "cannot rebase: you have unstaged changes",
  "cannot rebase: your index contains uncommitted changes",
];

/** Force-push rejections whose reason git prints ONLY inside its per-ref
 *  `! [rejected]        main -> main (<reason>)` line. When git's report leads
 *  the message, the fall-through surfaces that line too; a mapped entry earns its
 *  place by adding the ADVICE git's reason alone doesn't give. Anchored to that
 *  line shape and matched case-sensitively, since the same blob echoes branch
 *  names and URLs. The leading space is optional: the Rust layer trims the whole
 *  report, so the line loses its indent whenever nothing precedes it.
 *
 *  Only the two guarded-force reasons are mapped. A plain non-fast-forward
 *  rejection (`(non-fast-forward)`, `(fetch first)`) means the branch is simply
 *  behind — different advice, and git's own hint already reads plainly — so it
 *  keeps its raw presentation.
 *
 *  Paired with two Rust canaries that re-run real rejections and assert these
 *  reasons still hold (keep the two lists in step): in stderr_canaries.rs,
 *  `force_push_rejection_stderr_still_matches_the_frontend_markers`, and in
 *  push.rs, `force_push_refuses_fetched_but_unintegrated_remote_work` (both
 *  under git/remote/). */
const PUSH_REJECTION_SUMMARIES: readonly (readonly [RegExp, string])[] = [
  // The bare lease refused: the remote-tracking ref no longer describes the
  // remote, so git can't tell what the push would destroy. The advice has to
  // reach past a bare fetch — that satisfies the lease but leaves
  // `--force-if-includes` to reject the retry with the reason below.
  [
    /^[ \t]*! \[rejected\][^\n]*\(stale info\)/m,
    "Force push blocked — the remote moved since your last fetch. Fetch and review the new commits, then bring them into your branch before pushing.",
  ],
  // `--force-if-includes` refused: the remote tip was fetched but never merged
  // or rebased into this branch, so pushing would drop it.
  [
    /^[ \t]*! \[rejected\][^\n]*\(remote ref updated since checkout\)/m,
    "Force push blocked — the remote has commits your branch hasn't incorporated. Pull them in, then push again.",
  ],
];

/** The humanized line for a blocked force push, or null when the text carries
 *  no mapped rejection reason. */
function pushRejectionSummary(text: string): string | null {
  return PUSH_REJECTION_SUMMARIES.find(([m]) => m.test(text))?.[1] ?? null;
}

/** The read-only/archived-repository summary, shared by every sideband shape that
 *  means the same thing in different words — GitHub and Gitea say "read-only"
 *  outright; GitLab's archived-project refusal (below) does not, so it gets its
 *  own pattern pointed at the same text rather than a guessed generic regex. */
const READ_ONLY_REPOSITORY_SUMMARY =
  "The remote reports this repository as read-only (usually a mirror or an archived repository), so different credentials won't change the answer. If it mirrors another repository, push there instead.";

/** Transport and sideband refusals — the remote answering the connection rather
 *  than rejecting a ref, so they are deliberately separate from the per-ref
 *  `! [rejected]` family above. Every pattern is line-anchored, since the same
 *  blob echoes URLs, paths, and commit subjects. ORDER IS PRECEDENCE: a
 *  repository-state refusal carries git's generic 403 line in the same blob, so
 *  both read-only-family entries must be read before that line's own entry. The
 *  generic read-only line must also name a repository: that token is what keeps
 *  the summary's claim scoped to the whole repository. Shapes measured verbatim
 *  against git 2.51.1.windows.1, 2026-09: github.com and a Gitea server's mirror
 *  line (user report) for the generic entry; GitLab's archived-project wording
 *  against gitlab.com; the credential/permission entries against github.com,
 *  gitlab.com, and bitbucket.org (all three land on the same fatal: lines — git's
 *  own wording, not the host's — except a Bitbucket https remote with an embedded
 *  username, which asks for "Password" rather than "Username"); the SSH
 *  key-refusal entry against gitlab.com and github.com with no usable key
 *  offered. Paired with `remote_access_stderr_still_matches_the_frontend_markers`
 *  (git/remote/stderr_canaries.rs), the Rust canary that pins measured stderr
 *  against Rust mirrors of these patterns — keep both in step, ORDER INCLUDED.
 *
 *  Bitbucket's read-only/archived wording is UNMEASURED — Bitbucket Cloud has no
 *  project-archive feature to reproduce it against, and its branch-restriction
 *  API needs a workspace token this session had no safe way to obtain. Add it
 *  from captured stderr when it's reachable, not from a guess. */
const REMOTE_ACCESS_SUMMARIES: readonly (readonly [RegExp, string])[] = [
  [
    /^[ \t]*remote: (?=.*\b[Rr]epositor(?:y|ies)\b).*\b[Rr]ead-only\b/m,
    READ_ONLY_REPOSITORY_SUMMARY,
  ],
  [
    /^[ \t]*remote: You can't push code to an archived project\./m,
    READ_ONLY_REPOSITORY_SUMMARY,
  ],
  [
    /^fatal: could not read (?:Username|Password) for /m,
    "No credentials are stored for this remote, and GitDesktop never lets Git prompt for them. Add them to your Git credential helper, then try again.",
  ],
  [
    /^fatal: Authentication failed for /m,
    "The remote rejected the credentials it was given. Update them in your Git credential helper, then try again.",
  ],
  [
    /^fatal: unable to access '[^'\n]*': The requested URL returned error: 403/m,
    "The remote recognizes the account but it lacks permission for this operation on this repository. Ask an owner for access, or check that the credentials in use belong to the account you expect.",
  ],
  // Anchored on ssh's `user@host: Permission denied (` line, not git's shared
  // `fatal: Could not read from remote repository.` tail: that tail follows every
  // failed SSH or file-path first contact, whose own first line (a missing path,
  // an unresolvable host) is the better headline (measured 2026-09-24). The
  // method list varies (`publickey,password`), so it need only name `publickey`
  // for the key advice to hold. ssh diagnostics PRECEDING the refusal in the same
  // fold (bad key format, agent refusals; unmeasured) lose the headline here, and
  // Details keeps them.
  [
    /^\S+@\S+: Permission denied \((?=[^)\n]*publickey)/m,
    "The remote refused the SSH connection because no key it accepts was offered. Add or load an SSH key with access to this remote, then try again.",
  ],
];

/** The humanized line for a remote refusing access, or null when the text
 *  carries none of the mapped shapes. */
function remoteAccessSummary(text: string): string | null {
  return REMOTE_ACCESS_SUMMARIES.find(([m]) => m.test(text))?.[1] ?? null;
}

/** Windows MAX_PATH refusals. git prints its reason as the TAIL of a diagnostic
 *  (`fatal: cannot create directory at '<path>': Filename too long`, measured on
 *  git 2.51.1.windows.1), so the marker is end-anchored like `: needs merge`
 *  above — the same blob echoes paths and commit subjects, which an unanchored
 *  phrase would match. glibc spells the same errno "File name too long", which
 *  this deliberately does not match: the remedy below is Windows-only. */
const LONG_PATH_MARKERS = [/: Filename too long\s*$/m];

/** The app's own git calls already pass `-c core.longpaths=true` (git/runner.rs),
 *  so a path this long fails only where that flag can't reach — hence the remedy
 *  is aimed at the user's other tools rather than at GitDesktop. */
const LONG_PATH_SUMMARY =
  "Paths in this repository are longer than Windows allows by default. GitDesktop's own Git commands handle them; other tools need Windows long paths and git config --global core.longpaths true.";

/** The humanized line for a path-length refusal, or null when the text carries
 *  none. */
function longPathSummary(text: string): string | null {
  return LONG_PATH_MARKERS.some((m) => m.test(text)) ? LONG_PATH_SUMMARY : null;
}

/** GitHub's secret push protection refusing a push (block measured verbatim,
 *  2026-08-11). The `GH013` code heading the block is deliberately NOT a marker:
 *  it covers every repository rule violation, so a branch-name rule would borrow
 *  advice about secrets. Start-anchored only — GitHub pads every `remote:` line
 *  with trailing spaces. The Rust canary in git/remote/stderr_canaries.rs,
 *  `push_protection_stderr_still_matches_the_frontend_markers`, pins these
 *  shapes against the measured stderr. */
const PUSH_PROTECTION_MARKERS = [
  /^[ \t]*remote:[ \t]*-[ \t]*GITHUB PUSH PROTECTION\b/m,
  /^[ \t]*remote:[ \t]*-[ \t]*Push cannot contain secrets\b/m,
];

/** GitHub refuses the ref update, so the commits never land and the cheap
 *  remedy — rewriting them — is still open. Saying that is the point: a user
 *  who reads this as a transient failure retries past it. */
const PUSH_PROTECTION_SUMMARY =
  "GitHub blocked this push because it detected a likely secret, so the commits were not added to the repository. Remove the secret from the commits and push again, or if it is a false positive, open the unblock link GitHub printed in the details.";

/** The humanized line for a push blocked by secret push protection, or null when
 *  the text carries no such block. */
function pushProtectionSummary(text: string): string | null {
  return PUSH_PROTECTION_MARKERS.some((m) => m.test(text))
    ? PUSH_PROTECTION_SUMMARY
    : null;
}

/** Transport-failure phrases from Go's net/http and the OS resolver, the
 *  wording gh and glab print when a request never reached the host. A curated
 *  list, not Rust's bare `NETWORKISH` words (forge/session.rs): those were tuned
 *  for sign-in probe text, and in arbitrary command errors they match repo,
 *  branch and path names (`acme/network-tools`, `feature/tls-upgrade`). Every
 *  entry holds a space, which no repo, branch or ref name can. */
const TRANSPORT_PHRASES = [
  "dial tcp",
  "no such host",
  "connection refused",
  "connection reset",
  "context deadline exceeded",
  "tls handshake timeout",
  "i/o timeout",
  "error connecting to",
  "could not resolve host",
  "network is unreachable",
  "forcibly closed by the remote host",
  "proxyconnect tcp",
];

/** gh's proxy and server-outage answers, which Rust's `GH_NETWORKISH_EXTRA`
 *  (forge/session.rs) reads as offline for gh alone: the HTTP reason phrases,
 *  and a 5xx only in gh's own `HTTP 503:` / `status code: 503` shapes, never as
 *  a bare number. */
const GH_OUTAGE_PHRASES = [
  "bad gateway",
  "service unavailable",
  "gateway timeout",
  "proxy authentication required",
];
const GH_OUTAGE_STATUS = /\b(?:http|status code:?)\s+50[0234]\b/;

/** GitLab's outage phrases mirror classify_glab_failure's OFFLINE_STATUS
 *  in forge/session.rs; numeric status matching stays gh-only. */
const GLAB_OUTAGE_PHRASES = [
  "bad gateway",
  "service unavailable",
  "gateway timeout",
  "proxy authentication required",
];

/** The literal phrases the Bitbucket and Jira HTTP clients (forge/http.rs,
 *  forge/jira.rs) put in a transport failure, whose raw reqwest text names none
 *  of the phrases above. A cross-language contract: this suite pins both, and a
 *  rewording on either side must move both. */
export const RUST_TRANSPORT_PHRASES = [
  "connection failed",
  "request timed out",
] as const;

/** The host a network kind's failure is named after in the summary. A kind
 *  missing here is never rewritten; `io` stays out because local filesystem
 *  errors name paths, and a path is no evidence of a network. */
const NETWORK_KIND_HOSTS: Partial<Record<AppError["kind"], string>> =
  FORGE_KIND_HOSTS;

/** URLs and Jira issue keys, whose path segments and numbers (`/pullrequests/403/`,
 *  `ABC-401`) would otherwise read as an answered status. */
const IDENTIFIER_TOKENS = /https?:\/\/[^\s"')]+|\b[A-Z][A-Z0-9_]+-\d+\b/g;

/** Bare dotted hosts with one optional numeric port, matching Rust's dotted arm. */
const HOST_TOKENS =
  /(?<![A-Za-z0-9-])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?(?![A-Za-z0-9-])/g;

/** Only transport grammar positions identify undotted hosts without a known host.
 *  Leading delimiters outside those positions must preserve diagnostics. */
const GO_TRANSPORT_HOST_TOKENS =
  /\b(lookup|dial\s+tcp|error\s+connecting\s+to)\s+\S+/g;
const IPV6_HOST_TOKENS = /\[[a-fA-F0-9]*:[a-fA-F0-9:]*\](?::\d+)?/g;

/** URLs mask before hosts so their path tokens cannot survive. Go's complete
 *  parenthesized Client.Timeout diagnostic is not a hostname. */
function maskTransportIdentifiers(message: string): string {
  return message
    .replace(IDENTIFIER_TOKENS, " ")
    .replace(GO_TRANSPORT_HOST_TOKENS, "$1 ")
    .replace(IPV6_HOST_TOKENS, " ")
    .replace(HOST_TOKENS, (token: string, offset: number, text: string) =>
      token.toLowerCase() === "client.timeout" &&
      text[offset - 1] === "(" &&
      text
        .slice(offset + token.length)
        .toLowerCase()
        .startsWith(" exceeded while awaiting headers)")
        ? token
        : " ",
    );
}

function isAsciiAlphanumeric(c: string | undefined): boolean {
  return c !== undefined && /[a-z0-9]/i.test(c);
}

/** Whether `word` appears with no ASCII letter or digit on either side, the
 *  whole-word rule of Rust's `has_standalone_word` (forge/session.rs). */
function hasStandaloneWord(text: string, word: string): boolean {
  for (let i = text.indexOf(word); i !== -1; i = text.indexOf(word, i + 1)) {
    if (
      !isAsciiAlphanumeric(text[i - 1]) &&
      !isAsciiAlphanumeric(text[i + word.length])
    )
      return true;
  }
  return false;
}

/** Kinds whose message is a Rust-written sentence (forge/http.rs, forge/jira.rs):
 *  a transport phrase only counts on the headline, since a phrase under an app
 *  sentence is detail and the sentence may be the fact the user needs. gh and
 *  glab stay whole-message: their CLIs pad and wrap one diagnostic over lines. */
const FIRST_LINE_NETWORK_KINDS: ReadonlySet<AppError["kind"]> = new Set([
  "bitbucket",
  "jira",
]);

/** The masked, lower-cased text the transport phrases are matched against. */
function transportScanText(
  kind: AppError["kind"],
  message: string,
  masked: string,
): string {
  if (kind === "glab") return collapseSpaces(masked);
  if (FIRST_LINE_NETWORK_KINDS.has(kind))
    return maskTransportIdentifiers(firstMeaningfulLine(message)).toLowerCase();
  return masked;
}

/** The calm "couldn't reach" line for a network kind whose raw text names a
 *  transport failure, or null. Mirrors Rust's precedence: an answered 401/403
 *  is a credential verdict and a rate limit is its own story, whatever words
 *  ride along; a message Rust already wrote as "Couldn't reach …" keeps its
 *  own, more specific wording. */
function networkSummary(
  kind: AppError["kind"],
  message: string,
): string | null {
  const host = NETWORK_KIND_HOSTS[kind];
  if (host === undefined || message.trimStart().startsWith("Couldn't reach"))
    return null;
  // Both scans read the masked text: every transport phrase has a space, which
  // a masked URL, key or host can't hold, so masking hides no transport signal.
  const text = maskTransportIdentifiers(message).toLowerCase();
  if (
    hasStandaloneWord(text, "401") ||
    hasStandaloneWord(text, "403") ||
    hasStandaloneWord(text, "429") ||
    text.includes("rate limit") ||
    text.includes("abuse detection")
  )
    return null;
  const phrases = [
    ...TRANSPORT_PHRASES,
    ...(kind === "gh" ? GH_OUTAGE_PHRASES : []),
    ...(kind === "glab" ? GLAB_OUTAGE_PHRASES : []),
    ...RUST_TRANSPORT_PHRASES,
  ];
  const scan = transportScanText(kind, message, text);
  const transport =
    phrases.some((p) => hasStandaloneWord(scan, p)) ||
    (kind === "gh" && GH_OUTAGE_STATUS.test(text));
  return transport
    ? `Couldn't reach ${host} — check your network connection.`
    : null;
}

/** Measured subset of forge/session.rs NETWORKISH, GH_NETWORKISH_EXTRA and
 *  OFFLINE_STATUS for scope hints. Bare EOF requires an anchored error suffix;
 *  presentation keeps its narrower classifier. */
const TRANSPORT_GATE_PHRASES = [
  "unexpected eof",
  "client.timeout",
  "proxyconnect",
  ...GH_OUTAGE_PHRASES,
];

/** Scope hints respect networkSummary's verdict, the "Couldn't reach " prefix,
 *  Rust ": <phrase>" suffixes, anchored ": eof", and the masked
 *  TRANSPORT_GATE_PHRASES scan. FIRST_LINE_NETWORK_KINDS read those arms from
 *  the headline alone, the same rule networkSummary applies to them. */
export function isTransportError(error: unknown): boolean {
  const full = errorMessage(error).trim();
  const message =
    isAppError(error) && FIRST_LINE_NETWORK_KINDS.has(error.kind)
      ? firstMeaningfulLine(full)
      : full;
  const lower = message.toLowerCase();
  const scan = maskTransportIdentifiers(message).toLowerCase();
  return (
    (isAppError(error) && networkSummary(error.kind, full) !== null) ||
    message.startsWith("Couldn't reach ") ||
    RUST_TRANSPORT_PHRASES.some((phrase) => message.endsWith(`: ${phrase}`)) ||
    // URL and host tokens cannot contain the space-separated EOF suffix.
    lower.endsWith(": eof") ||
    TRANSPORT_GATE_PHRASES.some((phrase) => hasStandaloneWord(scan, phrase))
  );
}

/** A forge publish that failed after creating the repository says so on line
 *  one with an uppercase `WAS created` (github/pr.rs, forge/gitlab.rs,
 *  forge/bitbucket.rs; keep the marker in step). That fact decides the retry,
 *  so it outranks every family but push protection, whose advice is the one
 *  thing a plain retry can't get past. */
const CREATED_DISCLOSURE_KINDS: ReadonlySet<AppError["kind"]> = new Set([
  "gh",
  "glab",
  "bitbucket",
]);
const CREATED_DISCLOSURE = /\bWAS created\b/;

/** Line one of a post-create publish failure, or null for any other message. */
function createdDisclosure(
  kind: AppError["kind"],
  message: string,
): string | null {
  if (!CREATED_DISCLOSURE_KINDS.has(kind)) return null;
  const headline = firstMeaningfulLine(message);
  return CREATED_DISCLOSURE.test(headline) ? headline : null;
}

/** An edit whose description was dropped says on line one that its other
 *  changes were saved (only `edit_body_dropped_text`, github/pr.rs, whose line
 *  starts with the lead). That decides the retry, so it outranks the network
 *  rewrite; keep both in step. */
const SAVED_DISCLOSURE_KINDS: ReadonlySet<AppError["kind"]> = new Set(["gh"]);
export const SAVED_DISCLOSURE_LEAD = "The description wasn't saved because ";
const SAVED_DISCLOSURE = "Your other changes were saved";

function savedDisclosure(
  kind: AppError["kind"],
  message: string,
): string | null {
  if (!SAVED_DISCLOSURE_KINDS.has(kind)) return null;
  const headline = firstMeaningfulLine(message);
  return headline.startsWith(SAVED_DISCLOSURE_LEAD) &&
    headline.includes(SAVED_DISCLOSURE)
    ? headline
    : null;
}

/** A create or post refused before anything existed because an image didn't
 *  upload says so on line one (github/pr.rs; keep the marker in step). That
 *  fact decides the retry, so it outranks the network rewrite of gh's stderr. */
export const NOTHING_EXISTS_DISCLOSURES = [
  "Nothing was created because ",
  "Nothing was posted because ",
] as const;

/** New pull request pushes its branch before gh uploads, so its first-image
 *  failure leads with this instead (`attached_run_failure`, github/pr.rs). Same
 *  rank as the leads above. */
export const BRANCH_PUSHED_DISCLOSURE =
  "The branch was pushed, but the pull request wasn't created because ";

function nothingExistsDisclosure(
  kind: AppError["kind"],
  message: string,
): string | null {
  if (kind !== "gh") return null;
  const headline = firstMeaningfulLine(message);
  return NOTHING_EXISTS_DISCLOSURES.some((lead) => headline.startsWith(lead)) ||
    headline.startsWith(BRANCH_PUSHED_DISCLOSURE)
    ? headline
    : null;
}

/** New pull request or merge request failed after its branch was pushed
 *  (`after_push_error` in github/pr.rs, `mr_post_error` in forge/gitlab.rs,
 *  `pr_post_error` in forge/bitbucket.rs; keep in step). The push fact decides
 *  the retry, so the line outranks the network rewrite, which instead replaces
 *  only the cause after ` failed: `. */
export const BRANCH_PUSHED_FAILED_LEAD =
  "The branch was pushed, but creating the ";
const BRANCH_PUSHED_FAILED_KINDS: ReadonlySet<AppError["kind"]> = new Set([
  "gh",
  "glab",
  "bitbucket",
]);
const BRANCH_PUSHED_FAILED_CAUSE = " failed: ";

function branchPushedFailure(
  kind: AppError["kind"],
  message: string,
  network: string | null,
): string | null {
  if (!BRANCH_PUSHED_FAILED_KINDS.has(kind)) return null;
  const headline = firstMeaningfulLine(message);
  if (!headline.startsWith(BRANCH_PUSHED_FAILED_LEAD)) return null;
  if (network === null) return headline;
  const cause = headline.indexOf(
    BRANCH_PUSHED_FAILED_CAUSE,
    BRANCH_PUSHED_FAILED_LEAD.length,
  );
  return cause === -1
    ? headline
    : `${headline.slice(0, cause + BRANCH_PUSHED_FAILED_CAUSE.length)}${network}`;
}

/** The compound review wraps that put a step's error after a partial-state line
 *  (GitLab's `review_submit`, `publish_step_error`, `verdict_step_error` and
 *  `change_request_comment_error`; Bitbucket's `change_request_comment_error`,
 *  `review_summary_error`, `review_comment_error` and `verdict_step_error`;
 *  pinned to those `format!` literals by scripts/attached-failure-leads.test.mjs).
 *  `lead` matches line one up to the error; one ending in `(` sets it in
 *  parentheses. */
type PartialStateWrap = {
  kind: AppError["kind"];
  lead: RegExp;
  /** The step failed before anything reached the forge, unless its embedded
   *  error is an unread reply or, under kind `glab`, a bare timeout. */
  nothingPosted?: boolean;
  /** A timed-out step's own sentence. It says the step may have gone through, so
   *  the network rewrite drops its cause and adds no "couldn't reach" sentence. */
  timedOut?: boolean;
};
const PARTIAL_STATE_WRAPS: readonly PartialStateWrap[] = [
  {
    kind: "bitbucket",
    lead: /^Changes were requested, but posting the comment failed: /,
  },
  {
    kind: "bitbucket",
    lead: /^The review summary couldn't be posted, so the review was not submitted: /,
    nothingPosted: true,
  },
  {
    kind: "bitbucket",
    lead: /^Posted \d+ of \d+ review comments before the failure; the review was not submitted\. Check the pull request on Bitbucket before retrying\. \(/,
  },
  {
    kind: "bitbucket",
    lead: /^The review was posted, but the (?:approve|request changes) step failed: .*? on Bitbucket\. \(/,
  },
  {
    kind: "bitbucket",
    lead: /^Changes were requested, but Bitbucket didn't answer in time on the comment, so it may or may not have been posted\. Check the pull request on Bitbucket before posting it again\.(?: \(|$)/,
    timedOut: true,
  },
  {
    kind: "bitbucket",
    lead: /^Bitbucket didn't answer in time on the review summary, so it may or may not have been posted\. No review comment and no verdict was sent\. Check the pull request on Bitbucket before retrying\.(?: \(|$)/,
    timedOut: true,
  },
  {
    kind: "bitbucket",
    lead: /^Posted \d+ of \d+ review comments, then Bitbucket didn't answer in time on the next one, so it may or may not have been posted\. Nothing after it was sent\. Check the pull request on Bitbucket before retrying\.(?: \(|$)/,
    timedOut: true,
  },
  {
    kind: "bitbucket",
    lead: /^(?:The review was posted, but )?Bitbucket didn't answer in time on the (?:approve|request changes) step, so it may or may not have gone through: .*?check the pull request on Bitbucket before running the (?:approve|request changes) action again\.(?: \(|$)/,
    timedOut: true,
  },
  {
    kind: "glab",
    lead: /^Changes were requested, but posting the comment failed: /,
  },
  {
    kind: "glab",
    lead: /^The review summary couldn't be saved as a draft, so the review was not submitted: /,
    nothingPosted: true,
  },
  {
    kind: "glab",
    lead: /^Saved \d+ of \d+ review comments as drafts before the failure; the review was not submitted\. Check the merge request on GitLab before retrying\. \(/,
  },
  {
    kind: "glab",
    lead: /^The review's draft notes couldn't be published, so the review was not submitted\. Check the merge request on GitLab before retrying\. \(/,
  },
  {
    kind: "glab",
    lead: /^GitLab didn't answer in time while publishing the review's draft notes, so the review may or may not have been submitted\. Check the merge request on GitLab before retrying\.(?: \(|$)/,
    timedOut: true,
  },
  {
    kind: "glab",
    lead: /^The review was posted, but the (?:approve|request changes) step failed: .*? on GitLab\. \(/,
  },
  {
    kind: "glab",
    lead: /^(?:The review was posted, but )?GitLab didn't answer in time on the (?:approve|request changes) step, so it may or may not have gone through: .*?check the merge request on GitLab before running the (?:approve|request changes) action again\.(?: \(|$)/,
    timedOut: true,
  },
  {
    kind: "glab",
    lead: /^Changes were requested, but GitLab didn't answer in time on the comment, so it may or may not have been posted\. Check the merge request on GitLab before posting it again\.(?: \(|$)/,
    timedOut: true,
  },
];

/** Line one of a compound review failure, or null for any other message. What
 *  already posted decides the retry, so the line outranks the network rewrite,
 *  which instead replaces only the embedded error (a timed-out step's row drops
 *  it and keeps the step's own sentence). */
function partialStateWrap(
  kind: AppError["kind"],
  message: string,
  network: string | null,
): string | null {
  const headline = firstMeaningfulLine(message);
  const match = partialStateMatch(kind, headline);
  if (match === null) return null;
  if (network === null) return headline;
  const lead = match.lead[0];
  if (match.wrap.timedOut === true) return lead.replace(/ \($/, "");
  const kept = lead.endsWith("(") ? lead.slice(0, -1) : lead;
  return `${kept}${network}`;
}

/** The first `PARTIAL_STATE_WRAPS` row of `kind` whose lead matches `headline`,
 *  with that match, or null. */
function partialStateMatch(
  kind: AppError["kind"],
  headline: string,
): { wrap: PartialStateWrap; lead: RegExpExecArray } | null {
  for (const wrap of PARTIAL_STATE_WRAPS) {
    if (wrap.kind !== kind) continue;
    const lead = wrap.lead.exec(headline);
    if (lead !== null) return { wrap, lead };
  }
  return null;
}

/** Rust's unread-reply sentence after its host (`UNREAD_REPLY_LEAD` in
 *  forge/mod.rs), and the lead a create that pushed its branch first puts before
 *  it. Module-private: callers ask `mayHaveLanded`, never match the text. */
const UNREAD_REPLY_LEAD =
  " accepted the request but its reply couldn't be read, so the ";
const UNREAD_REPLY_PUSHED = "The branch was pushed. ";

/** The kinds whose accepted writes can answer with an unreadable reply: creates
 *  on the three forges (`created_reply_unreadable`) and Jira
 *  (`jira_reply_unreadable`), and edits on GitLab, Bitbucket and Jira
 *  (`saved_reply_unreadable`). */
const UNREAD_REPLY_HOSTS: Partial<Record<AppError["kind"], string>> = {
  gh: FORGE_KIND_HOSTS.gh,
  glab: FORGE_KIND_HOSTS.glab,
  bitbucket: FORGE_KIND_HOSTS.bitbucket,
  jira: FORGE_KIND_HOSTS.jira,
};

/** Whether an error's write may have reached the forge: a write that timed out
 *  after it was sent (`AppError::WriteTimedOut` from `write_timed_out` or
 *  `request_timed_out`, kind `timeout`, told from a bare timeout by the bare
 *  one's Rust lead), or a write the host accepted whose reply couldn't be read,
 *  under that host's own kind: a GitHub, GitLab, Bitbucket or Jira create
 *  (`created_reply_unreadable` or `jira_reply_unreadable`) or a GitLab,
 *  Bitbucket or Jira edit (`saved_reply_unreadable`). False for every other
 *  error, a bare timeout included. Each producer's sentence is pinned by
 *  scripts/attached-failure-leads.test.mjs; the GitLab issue-state call site
 *  by its own source pin in forge/gitlab.rs. */
export function mayHaveLanded(error: unknown): boolean {
  if (!isAppError(error)) return false;
  const message = error.message ?? "";
  if (error.kind === "timeout") {
    const leads = DISPLAY_LEADS.timeout ?? [];
    return (
      message.trim() !== "" &&
      leads.length > 0 &&
      !leads.some((lead) => message.startsWith(lead))
    );
  }
  const sentence = message.startsWith(UNREAD_REPLY_PUSHED)
    ? message.slice(UNREAD_REPLY_PUSHED.length)
    : message;
  return isUnreadReply(error.kind, sentence);
}

/** Whether `text` opens with `kind`'s host's unread-reply sentence. */
function isUnreadReply(kind: AppError["kind"], text: string): boolean {
  const host = UNREAD_REPLY_HOSTS[kind];
  return host !== undefined && text.startsWith(`${host}${UNREAD_REPLY_LEAD}`);
}

/** Whether a failed review submit may have posted part of the review, so a second
 *  submit could post it twice: a write that `mayHaveLanded`, a compound review
 *  failure whose `PARTIAL_STATE_WRAPS` row isn't `nothingPosted`, or one whose
 *  row is but embeds an unread reply (the forge accepted that step) or, under
 *  kind `glab`, a bare timeout (GitLab's unhedged draft POST may have saved the
 *  draft, which the next publish posts). */
export function reviewMayHavePosted(error: unknown): boolean {
  if (mayHaveLanded(error)) return true;
  if (!isAppError(error)) return false;
  const headline = firstMeaningfulLine(error.message ?? "");
  const match = partialStateMatch(error.kind, headline);
  if (match === null) return false;
  if (match.wrap.nothingPosted !== true) return true;
  const embedded = headline.slice(match.lead.index + match.lead[0].length);
  const timeoutLead = DISPLAY_LEADS.timeout?.[0];
  return (
    isUnreadReply(error.kind, embedded) ||
    (error.kind === "glab" &&
      timeoutLead !== undefined &&
      embedded.startsWith(timeoutLead))
  );
}

/** Whether a failed edit still saved its title and base: the one reader of the
 *  saved-changes marker outside the summary. */
export function otherChangesSaved(e: unknown): boolean {
  return isAppError(e) && savedDisclosure(e.kind, e.message ?? "") !== null;
}

/** The `git` kind's stderr blob, distinct from its message. `unrelatedHistories`
 *  carries one too, read by its own arm; every other kind folds its detail into
 *  `message` itself. */
function gitStderr(e: AppError): string {
  return e.kind === "git" ? (e.stderr?.trim() ?? "") : "";
}

/**
 * Whether a thrown value is git refusing an operation because it would
 * overwrite uncommitted work — the pull / merge / rebase / switch dirty-tree
 * family that stash-and-reapply recovers from. Anything else (including real merge
 * conflicts) returns false and keeps its normal error presentation.
 */
export function isDirtyTreeRefusal(e: unknown): boolean {
  const text = isAppError(e)
    ? `${e.message ?? ""}\n${gitStderr(e)}`
    : e instanceof Error
      ? e.message
      : String(e);
  const lower = text.toLowerCase();
  return DIRTY_TREE_MARKERS.some((m) => lower.includes(m));
}

/** Why git refused a commit for want of an author, or null for any other error:
 *  `missing` when it has no name or email, `unusable` when the name it was given is
 *  blank or has nothing git keeps, which it says without the "tell me" line.
 *  A whole line or its start, never mid-line: a commit message or a path can quote them.
 *  `TELL_ME` and `UNUSABLE` in src-tauri/src/git/init_folder.rs hold the same three
 *  lines, matched before a repository is made, and the two must stay the same. */
function identityRefusal(error: unknown): "missing" | "unusable" | null {
  if (!isAppError(error) || error.kind !== "git") return null;
  const detail = appErrorDetail(error.kind, error.message ?? "");
  const lines = `${detail}\n${gitStderr(error)}`.split(/\r?\n/);
  if (lines.includes("*** Please tell me who you are.")) return "missing";
  return lines.some(
    (line) =>
      line.startsWith("fatal: empty ident name") ||
      line.startsWith("fatal: name consists only of disallowed characters"),
  )
    ? "unusable"
    : null;
}

/** Whether git refused a commit because it has no usable name or email for it. */
export function isIdentityUnknown(error: unknown): boolean {
  return identityRefusal(error) !== null;
}

const IDENTITY_COPY = {
  missing: {
    summary: "Git doesn't have your name and email yet",
    hint: "Add them in Settings.",
  },
  unusable: {
    summary: "Git can't use your name",
    hint: "It's blank or has only punctuation that Git leaves out. Change it in Settings. If that doesn't help, Details lists where else it can come from.",
  },
};

/** Stands below git's text for an `unusable` name: git words the refusal the same
 *  wherever the name comes from, so the places besides Settings are listed. */
const NAME_PLACES = `Settings changes user.name in your global Git config. Git can take a name from these instead:
  GIT_AUTHOR_NAME and GIT_COMMITTER_NAME, set as environment variables
  author.name and committer.name, in any Git config file
  user.name, in this repository's own Git config or an included file
  the author of the commit you're amending, cherry-picking or rebasing, which Git keeps
To see what your config files hold, run this in the repository:
  git config --show-origin --get-regexp "^(user|author|committer)\\.name"`;

/** First lines from `git/ops.rs` that say where the user's work stands (edits put
 *  aside, a branch or checkout not put back, a rebase left in progress). Only their
 *  text says it, so they outrank a cause named below them. */
const STANDING_VERDICTS = [
  "are in Stashes",
  "rollback also failed",
  "rollback restored",
  "left in progress",
];

/** The `PullWouldDrop` string fields the decision flow actually consumes — the
 *  five SHAs and refs it hands back to git, plus the message it may present. */
const PULL_WOULD_DROP_STRINGS = [
  "message",
  "branch",
  "upstream",
  "branchTip",
  "newTip",
  "mergeBase",
  "forkPoint",
] as const satisfies readonly (keyof PullWouldDrop)[];

/** A commit entry the dialog can render. `author`/`authorDate` are declared on
 *  `DroppedCommit` but deliberately NOT checked: nothing displays them, so a
 *  Rust rename there should degrade an unread field rather than fail the whole
 *  classifier and strand the user on a dead-end toast. */
function isDroppedCommit(c: unknown): c is DroppedCommit {
  if (typeof c !== "object" || c === null) return false;
  const r = c as Record<string, unknown>;
  return typeof r.sha === "string" && typeof r.subject === "string";
}

/**
 * Whether a thrown value is the rebase-pull fork-point refusal, narrowed to the
 * payload the decision dialog reads. The fields it acts on are checked rather
 * than trusted — five of them go back to git as rebase arguments, and an empty
 * commit list would ask the user about nothing — so a payload that cannot answer
 * the question reads as `false` and keeps the ordinary error presentation.
 */
export function isPullWouldDrop(e: unknown): e is PullWouldDrop {
  if (typeof e !== "object" || e === null) return false;
  const r = e as Record<string, unknown>;
  if (r.kind !== "pullRebaseWouldDrop") return false;
  if (!PULL_WOULD_DROP_STRINGS.every((k) => typeof r[k] === "string"))
    return false;
  return (
    Array.isArray(r.commits) &&
    r.commits.length > 0 &&
    r.commits.every(isDroppedCommit)
  );
}

/** The `PullWouldReplay` string fields the replay flow consumes. */
const PULL_WOULD_REPLAY_STRINGS = [
  "message",
  "branch",
  "upstream",
  "branchTip",
  "newTip",
] as const satisfies readonly (keyof PullWouldReplay)[];

/**
 * Whether a thrown value is the rebase-pull refusal for an upstream that shares
 * no history with the branch, narrowed to the payload its confirm reads. The
 * SHAs go back to git, and the confirm promises "all N" commits, so a payload
 * without an integer count of at least one reads as `false` and keeps the
 * ordinary error presentation.
 */
export function isPullWouldReplay(e: unknown): e is PullWouldReplay {
  if (typeof e !== "object" || e === null) return false;
  const r = e as Record<string, unknown>;
  if (r.kind !== "pullRebaseWouldReplay") return false;
  if (!PULL_WOULD_REPLAY_STRINGS.every((k) => typeof r[k] === "string"))
    return false;
  if (typeof r.remoteUrl !== "string" && r.remoteUrl !== null) return false;
  if (typeof r.shallow !== "boolean") return false;
  return (
    typeof r.count === "number" && Number.isInteger(r.count) && r.count >= 1
  );
}

/** The title for two histories with no commit in common. Rust's
 *  `UnrelatedHistories` spells the same sentence as its message's first line. */
export const noSharedHistoryTitle = (a: string, b: string) =>
  `${a} and ${b} share no history`;

/** The one spelling of the confirm label for a replay onto a history with no
 *  shared commit, read by the rebase pull's confirm and the picker's Rebase. */
export const replayCommitsLabel = (count: number) =>
  count === 1 ? "Replay 1 commit" : `Replay ${count} commits`;

/** The next step in a shallow clone, whose missing history can hold the shared
 *  commit. */
export const SHALLOW_HISTORY_HINT =
  "This is a shallow clone, which can hide shared history. Run git fetch --unshallow in a terminal, then try again.";

const JOIN_HISTORIES_HINT =
  "To join two histories on purpose, merge in a terminal with --allow-unrelated-histories.";

/** The one next step a no-shared-history refusal offers. Change remote URL…
 *  edits `origin` only, so another remote is pointed at `git remote -v`, and a
 *  local branch (no remote) gets the join alone. */
export function noSharedHistoryHint(remote: unknown, shallow: unknown): string {
  switch (true) {
    case shallow === true:
      return SHALLOW_HISTORY_HINT;
    case remote === "origin":
      return `Wrong repository? Use Repository → Change remote URL… ${JOIN_HISTORIES_HINT}`;
    case typeof remote === "string" && remote !== "":
      return `Wrong repository? Check ${remote}'s URL with git remote -v. ${JOIN_HISTORIES_HINT}`;
    default:
      return JOIN_HISTORIES_HINT;
  }
}

/** Marker the decided pull commands lead a moved-branch refusal with (Rust's
 *  `PULL_DECISION_STALE`, git/pull_guard.rs) — keep the literal in step. */
const PULL_DECISION_STALE_MARKER = "PULL_DECISION_STALE";

/** What to tell the user when a decision outlived the state it was made about.
 *  Every SHA the answer pinned is gone, so the remedy is a fresh pull rather
 *  than a retry — shared so the direct and stash-retry paths cannot drift. */
export const PULL_DECISION_STALE_MESSAGE = "The branch moved — pull again.";

/** Whether `e` is a decided pull refused because the branch moved underneath it:
 *  an ordinary `command` error whose message STARTS with the marker and a colon.
 *  Anchored: git's conflict report can quote a commit subject naming it. */
export function isStalePullDecision(e: unknown): boolean {
  return (
    isAppError(e) &&
    e.kind === "command" &&
    e.message.startsWith(`${PULL_DECISION_STALE_MARKER}:`)
  );
}

/** Lines that echo a commit subject behind a real diagnostic prefix: the op word
 *  in `could not apply <sha>… rebase the parser` is user text, not git's. */
const SUBJECT_ECHO_LINE = /^(?:error: )?[Cc]ould not (?:apply|revert) /;

/** git names the paused operation in its own continue-advice, which a bare
 *  subject mentioning an op word does not carry. `--continue` ONLY: our own
 *  recovery prose tells users to run `git cherry-pick --abort`, and an abort
 *  remedy inside another operation's message must not name the op. */
const OP_ADVICE = /\bgit (rebase|merge|cherry-pick|revert) --continue\b/;

/** A conflicted merge is the one family git gives no `--continue` advice for —
 *  it prints this verdict instead, on stdout. Both the plain merge and a
 *  merge-mode `pull` carry that stdout into the error (`git_merge_core` and
 *  `run_git_mutating_with_creds`), so this names either one. Line-anchored,
 *  because the phrase is otherwise reachable as user text. Rebase and
 *  cherry-pick emit it on neither stream, so it means a merge unambiguously —
 *  all of it pinned by the Rust canary
 *  `conflict_output_still_matches_the_anchored_frontend_markers` (autostash.rs);
 *  keep the two in step. */
const MERGE_VERDICT = /^Automatic merge failed/;

/** The paused operation and the action that finishes it. The name is read only
 *  from git's advice and verdict lines — never the whole blob — so a cherry-pick
 *  of a commit titled "rebase the parser" still reads "Cherry-pick". The split
 *  mirrors the markers' `m` flag, which ends a line at a bare CR too — git has
 *  been observed joining its `Rebasing (n/m)` progress to the diagnostic after it
 *  with one.
 *
 *  A merge known only by its verdict ends in "commit", not "continue": that arm
 *  also covers `merge --squash`, which writes no MERGE_HEAD (pinned by
 *  `local_pr_finish_squash_all_ours_is_a_known_no_op`), so no banner Continue
 *  exists to point at — and committing is how a plain merge finishes anyway. */
function conflictSummary(text: string): string {
  const paused = (op: string, finish: string) =>
    `${op} paused — resolve the conflicts, then ${finish}.`;
  const lines = text.split(/\r\n|[\n\r]/);
  for (const line of lines) {
    if (SUBJECT_ECHO_LINE.test(line)) continue;
    const op = OP_ADVICE.exec(line)?.[1];
    if (op) {
      const name =
        op === "cherry-pick"
          ? "Cherry-pick"
          : op.charAt(0).toUpperCase() + op.slice(1);
      return paused(name, "continue");
    }
  }
  // Advice first: it is the stronger signal, and only its absence leaves the
  // merge verdict as the sole name for the paused operation.
  if (lines.some((line) => MERGE_VERDICT.test(line)))
    return paused("Merge", "commit");
  return paused("Operation", "continue");
}

/** What a paused operation is called and how the user finishes it, keyed by the
 *  `op` a structured conflict names. Same grammar as `conflictSummary` above,
 *  which has to read the name out of git's own advice instead. The stash trio
 *  has no `--continue` to point at, so each says where its changes ended up:
 *  pop and apply keep the entry (measured, git 2.51.1), while `stash-restore`
 *  recovers a DANGLING stash that is already off the list — promising a kept
 *  entry there would send the user looking for one that isn't coming back. */
const CONFLICT_SUMMARIES: Record<string, string> = {
  merge: "Merge paused — resolve the conflicts, then commit.",
  rebase: "Rebase paused — resolve the conflicts, then continue.",
  "cherry-pick": "Cherry-pick paused — resolve the conflicts, then continue.",
  revert: "Revert paused — resolve the conflicts, then continue.",
  "stash-pop": "Stash pop hit conflicts — resolve them; your stash was kept.",
  "stash-apply":
    "Stash apply hit conflicts — resolve them; your stash was kept.",
  "stash-restore":
    "Restore hit conflicts — resolve them; the recovered changes are in your working tree.",
};

/** Mirrors `conflictSummary`'s own unknown-operation line, so an `op` the Rust
 *  layer adds ahead of a table entry still reads as a paused operation. */
const UNKNOWN_CONFLICT_SUMMARY =
  "Operation paused — resolve the conflicts, then continue.";

/** Count of non-empty lines in a string. */
function nonEmptyLineCount(text: string): number {
  return text.split("\n").filter((l) => l.trim() !== "").length;
}

/**
 * Humanize any thrown value into a toast-friendly summary plus the raw full
 * text. AppErrors get a kind label; plain Error/string values get label null and
 * their first line as the summary. Conflict-family errors collapse to one calm
 * "<Op> paused" line while preserving the raw dump in `fullText` — from the
 * structured `conflict` variant where the producer carries it, from the anchored
 * prose markers otherwise.
 */
export function presentError(e: unknown): ErrorPresentation {
  if (isAppError(e)) {
    const label = KIND_LABELS[e.kind];
    // A bare rate limit reads as one sentence naming the provider (and the
    // bucket of a held call); the raw text stays reachable via Details. One an
    // app headline wraps keeps that headline below, since it may say a write
    // already landed.
    const rateLimited = rateLimitSummary(e);
    if (rateLimited !== null) {
      const message = e.message ?? "";
      return { label, summary: rateLimited, fullText: message, long: true };
    }
    // Keyed on the kind rather than on the classifiers, so a payload too
    // malformed to open the decision prompt still gets the one human sentence
    // Rust already wrote for it instead of falling through to raw git output.
    if (
      e.kind === "pullRebaseWouldDrop" ||
      e.kind === "pullRebaseWouldReplay"
    ) {
      const message = e.message ?? "";
      return { label, summary: message, fullText: message, long: false };
    }
    // Details opens with the next step, since opening it dismisses the toast
    // that showed it; git's own refusal follows.
    if (e.kind === "unrelatedHistories") {
      const message = e.message ?? "";
      const hint = noSharedHistoryHint(e.remote, e.shallow);
      const stderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
      const summary =
        typeof e.branch === "string" && typeof e.other === "string"
          ? noSharedHistoryTitle(e.branch, e.other)
          : firstMeaningfulLine(message);
      return {
        label,
        summary,
        hint,
        fullText: stderr ? `${hint}\n\n${stderr}` : hint,
        long: true,
      };
    }

    // Its first line is the app's own sentence; git's merge output may follow it
    // from ANOTHER checkout, so the conflict scan below must never read it.
    if (e.kind === "branchHeld") {
      const message = e.message ?? "";
      return {
        label,
        summary: firstMeaningfulLine(message),
        fullText: message,
        long: nonEmptyLineCount(message) > 1,
      };
    }

    // The structured variant first: the Rust layer already named the paused
    // operation, so nothing is inferred from prose. The markers below stay for
    // `git`-kind errors — every producer not carrying the structured variant.
    if (e.kind === "conflict") {
      // The Rust layer substitutes a one-line stand-in into `message` when git
      // wrote to neither stream, so falling back to it keeps Details populated
      // in the one case `report` cannot fill — and `long` follows the report,
      // since that stand-in says no more than the summary already does.
      const report = (e.report ?? "").trim();
      return {
        label,
        summary: CONFLICT_SUMMARIES[e.op] ?? UNKNOWN_CONFLICT_SUMMARY,
        fullText: report || (e.message ?? ""),
        long: report !== "",
      };
    }

    const message = e.message ?? "";
    const stderr = gitStderr(e);
    // Append stderr only when it adds something the message doesn't already carry.
    const fullText =
      stderr && !message.includes(stderr) ? `${message}\n\n${stderr}` : message;

    const combined = `${message}\n${stderr}`;
    // git's `could not apply <sha>… <subject>` echo IS line one of a conflict,
    // so the verdict anchor has to reject that shape too — ops.rs pins that a
    // real verdict line never fronts git's own conflict output.
    const [verdictLine] = combined.split(/\r\n|[\n\r]/, 1);
    const rolledBack =
      !SUBJECT_ECHO_LINE.test(verdictLine) &&
      ROLLBACK_VERDICTS.some((v) => verdictLine.includes(v));
    // Ahead of every arm but the standing verdicts: the rest name no cause the user
    // can fix here.
    const identity = STANDING_VERDICTS.some((v) => verdictLine.includes(v))
      ? null
      : identityRefusal(e);
    if (identity !== null)
      return {
        label,
        ...IDENTITY_COPY[identity],
        fix: "git-identity",
        fullText:
          identity === "unusable" ? `${fullText}\n\n${NAME_PLACES}` : fullText,
        long: true,
      };
    const isConflict =
      !rolledBack && CONFLICT_MARKERS.some((m) => m.test(combined));
    // A rejection reason is read from the COMBINED text: it rides the `stderr`
    // blob, which the fall-through below deliberately never reads.
    // A path-length failure outranks conflict framing: git could not write the
    // tree, so no conflict flow is actually waiting to be resolved. Push
    // protection outranks both: the remote refused the push whole, which is
    // neither a conflict nor the non-fast-forward story below.
    // Where a rollback put the user's edits outranks them all.
    const network = networkSummary(e.kind, message);
    const verdict = firstMeaningfulLine(displayRegister(e.kind, message));
    const summary =
      (rolledBack && verdict.includes("are in Stashes") ? verdict : null) ??
      pushProtectionSummary(combined) ??
      createdDisclosure(e.kind, message) ??
      savedDisclosure(e.kind, message) ??
      nothingExistsDisclosure(e.kind, message) ??
      branchPushedFailure(e.kind, message, network) ??
      partialStateWrap(e.kind, message, network) ??
      longPathSummary(combined) ??
      (isConflict
        ? conflictSummary(combined)
        : (pushRejectionSummary(combined) ??
          remoteAccessSummary(combined) ??
          network ??
          (verdict || label)));

    const distinctStderr = stderr !== "" && !message.includes(stderr);
    // A network rewrite replaces even a one-line message (whole, or after a
    // push lead), so the raw text is reachable only through Details.
    const long =
      (network !== null && summary.endsWith(network)) ||
      nonEmptyLineCount(message) > 1 ||
      distinctStderr ||
      fullText.length > 140;

    return { label, summary, fullText, long };
  }

  const message = e instanceof Error ? e.message : String(e);
  const summary = firstMeaningfulLine(message) || "Unexpected error";
  const long = nonEmptyLineCount(message) > 1 || message.length > 140;
  return { label: null, summary, fullText: message, long };
}

/**
 * The Details presentation behind a composed failure toast (`toastComposedError`):
 * the composed `title` headlines the dialog so its context outlives the toast.
 * One error keeps its own label and full text; several become one section per
 * failure, each under its `headings[i]` when given, separated by a blank line.
 * A lone error WITH a heading becomes that one section and always routes through
 * Details, since the heading (which card, which step) exists only there.
 * `link` rides through untouched, for the dialog's own View button.
 */
export function composedErrorPresentation(
  title: string,
  errors: readonly unknown[],
  headings?: readonly string[],
  link?: { url: string; label: string },
): ErrorPresentation {
  const linked = link === undefined ? {} : { link };
  if (errors.length === 1) {
    const own = presentError(errors[0]);
    const heading = headings?.[0];
    return heading
      ? {
          ...own,
          summary: title,
          fullText: `${heading}\n${own.fullText}`,
          long: true,
          ...linked,
        }
      : { ...own, summary: title, ...linked };
  }
  return {
    label: null,
    summary: title,
    fullText: errors
      .map((e, i) => {
        const heading = headings?.[i];
        const text = presentError(e).fullText;
        return heading ? `${heading}\n${text}` : text;
      })
      .join("\n\n"),
    long: true,
    ...linked,
  };
}
