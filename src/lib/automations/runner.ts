import { toast } from "sonner";
import { providerKind } from "@/lib/ai/agent";
import { FILES_ON_DISK, READS_REPO_BY_PATH } from "@/lib/ai/agent-capabilities";
import { createAiClient } from "@/lib/ai/client";
import { buildAiCommentBody } from "@/lib/ai/comment-branding";
import { resolveBudgetProfile } from "@/lib/ai/context-budget";
import { resolveDocSurfacesContext } from "@/lib/ai/docs-context";
import {
  type ExternalContext,
  resolveExternalContext,
} from "@/lib/ai/external-context";
import { reachedForgeReadLimit } from "@/lib/ai/forge-diff-limit";
import {
  aiExcludePatterns,
  type EmptyDiffCause,
  emptyDiffCause,
  filterDiffByAiIgnore,
  unreadableNameCount,
} from "@/lib/ai/ignore";
import {
  type ReviewerNotesContext,
  resolveReviewerNotesContext,
} from "@/lib/ai/notes-context";
import {
  type OwnCommentsContext,
  resolveOwnCommentsContext,
} from "@/lib/ai/own-context";
import { createRunCleaner, foldersKnown } from "@/lib/ai/own-folders";
import { type PriorContext, resolvePriorContext } from "@/lib/ai/prior-context";
import { buildReviewPrompt } from "@/lib/ai/prompt";
import { isCliProvider, isLocalProvider } from "@/lib/ai/providers";
import { reviewEffortLevel } from "@/lib/ai/review-effort";
import { reviewTimeoutSecs } from "@/lib/ai/review-timeout";
import { REVIEW_HEAD_UNKNOWN, runCliStream } from "@/lib/ai/stream";
import { safeSlice } from "@/lib/ai/truncate";
import type { AiSettings, PromptProvider, ReviewMode } from "@/lib/ai/types";
import { presentError } from "@/lib/error-summary";
import {
  forgePrComment,
  forgePrDiff,
  forgePrExternalReviews,
  forgePrPoll,
  forgePrView,
  forgeStatus,
  gitBranchDiff,
  gitBranchTips,
  gitCommitDiff,
  readRepoInstructions,
  tipOf,
} from "@/lib/git/api";
import { forgeFileRows } from "@/lib/git/forge-file-rows";
import { FULL_OID_RE } from "@/lib/git/oid";
import { repoKeys } from "@/lib/git/queries";
import { commitRev } from "@/lib/git/ref-name";
import { repoIdentity } from "@/lib/git/repo-identity";
import {
  type DiffStatEntry,
  type ForgeProvider,
  type ForgeStatus,
  type PrDetails,
  prDiffTarget,
  prHeadSha,
} from "@/lib/git/types";
import { emitNotification } from "@/lib/notifications/emit";
import { repoIdAtStart } from "@/lib/notifications/event-repo";
import { listLocalPrs, reloadLocalPrs, updateLocalPr } from "@/lib/pulls/local";
import { PR_NOUN, type PrNoun, prRef } from "@/lib/pulls/pr-state";
import {
  listReviews,
  type PersistedReview,
  reviewHistoryKey,
  reviewPartialKey,
  saveReview,
} from "@/lib/pulls/reviews-history";
import { queryClient } from "@/lib/query-client";
import {
  type AppSettings,
  effectiveReviewAi,
  loadSettings,
} from "@/lib/settings/api";
import {
  refuseInDoubt,
  SETTINGS_DOUBT_COPY,
  type SettingsDoubt,
  settingsDoubt,
} from "@/lib/settings/trust";
import { useConfirm } from "@/lib/stores/confirm";
import {
  type NotificationTarget,
  repoNameFromPath,
} from "@/lib/stores/notifications";
import {
  hasLiveAutomationRun,
  pinnableHead,
  REVIEW_DIFF_UNPROVEN,
  REVIEW_HEAD_MOVING,
  type ReviewTarget,
  readPinnedForgeDiff,
  registerAutomationRun,
  resetReview,
  reviewPin,
  unlessAborted,
  waitPrDiffRecheck,
} from "@/lib/stores/reviews";
import { errorMessage, invoke } from "@/lib/tauri/invoke";
import { COLD_START_AUTOMATIONS_OFF } from "@/lib/test-mode";
import { toastComposedError } from "@/lib/toast";
import {
  clearDismissedHead,
  getDismissedHeadMap,
  setDismissedHead,
} from "./dismissals";
import {
  type AutomationOutcomeCode,
  type AutomationTrigger,
  recordAutomationActivity,
  updateAutomationActivity,
} from "./history";
import { type AutomationRunResult, useAutomationResults } from "./results";
import {
  bodyFetchFrom,
  bodyReadPlan,
  type ReviewBodyFetch,
  reviewBody,
} from "./review-body";
import { createRunReads, type RunReads } from "./run-reads";
import {
  loadAutomations,
  loadAutomationsFresh,
  repoAutomationsFor,
} from "./store";
import { sameSha } from "./sync";
import {
  ACTION_LABELS,
  type ActionId,
  type AutomationsConfigV2,
  branchConditionsPass,
  effectiveActions,
  type LifecycleEvent,
  type RepoOverride,
} from "./types";

/** The failed outcome's detail when the local PR a review was for was deleted
 *  before it could be posted. */
export const VANISHED_LOCAL_PR_DETAIL =
  "The local pull request was deleted before the review could be posted.";

export type AutomationEvent =
  | {
      kind: "commit";
      repoPath: string;
      hash: string;
      title: string;
      /** Current branch at commit time; "" when detached/unknown. */
      branch: string;
    }
  | {
      kind: "pr-open";
      repoPath: string;
      base: string;
      head: string;
      /** Head commit SHA at trigger time — the delta anchor persisted so a later
       *  (manual or automated) re-review can compute "what changed since". */
      headSha?: string;
      title: string;
      body: string;
      commitSubjects: string[];
      /** The forge's commits read failed or hit a cap, so `commitSubjects` may be
       *  partial; the review prompt discloses it. Absent = complete. */
      commitsUnknown?: boolean;
      /** The author's "Notes for reviewers", carried straight from the Create-PR
       *  dialogs so the review that fires on open sees them without a comment
       *  round-trip. Absent on catch-up / synthesized events (those recover the
       *  notes from the marker comment via `resolveReviewerNotesContext`). */
      reviewNotes?: string;
      target:
        | { type: "remote"; number: number }
        | { type: "local"; id: string };
    }
  | {
      kind: "pr-sync";
      repoPath: string;
      base: string;
      head: string;
      /** The PR head's CURRENT tip SHA (the new commits). The runner re-reviews
       *  only when this is past the last-reviewed head for the rule's mode. */
      headSha?: string;
      /** The full oid of `headSha` when the poll abbreviated it (Bitbucket), for
       *  the review worktree's fetch alone, which needs a full oid. Claim, release,
       *  coverage, dismissal and the record keep keying on the poll-form `headSha`
       *  so every path and app version collides on the same head. */
      fetchHeadSha?: string;
      title: string;
      body: string;
      commitSubjects: string[];
      /** As on `pr-open`: `commitSubjects` may be partial. Absent = complete. */
      commitsUnknown?: boolean;
      target:
        | { type: "remote"; number: number }
        | { type: "local"; id: string };
    };

/** PR-targeted events (pr-open + pr-sync) share delivery, persistence, and
 *  prior-context handling — only their trigger semantics differ. */
type PrAutomationEvent = Extract<
  AutomationEvent,
  { kind: "pr-open" | "pr-sync" }
>;

const DIFF_MAX_BYTES = 200_000;

/** Heartbeat interval for a running automation's cross-instance claim file. Rust's
 *  `STALE_CLAIM_AGE` (automation_claims.rs) reclaims a claim after 30 minutes of silence,
 *  so 5 minutes leaves margin for a long review (the timeout setting allows 60) to keep
 *  its claim alive; without it a second instance would reclaim a LIVE run and post a
 *  duplicate paid review. Timers don't fire during OS suspend, so a 30+ minute sleep
 *  mid-run can still go stale on resume. */
const CLAIM_HEARTBEAT_MS = 5 * 60 * 1000;

/** Cap on heartbeats per run (30 × 5 min = 150 min), armed at the top of the try. It must
 *  cover the backend's 7200s max kill clamp (reachable by hand-editing settings.json; the
 *  UI tops out at 60 min) PLUS the pre-stream phase (diff load, context harvest, distill).
 *  A run still unsettled past that is wedged — an HTTP stream has no deadline, so a
 *  stalled fetch never settles and its `finally` never runs. Stopping the heartbeat lets
 *  the claim age out so a second instance can recover the head. */
const CLAIM_HEARTBEAT_MAX_BEATS = 30;

/** The store key for a PR target, used to look up its review-history records. */
function targetRef(event: PrAutomationEvent): string {
  return event.target.type === "remote"
    ? String(event.target.number)
    : event.target.id;
}

/** The provider from the forge status the cache already holds: a print never
 *  spawns a probe, so an unloaded status reads as GitHub. */
function cachedProvider(repoPath: string): ForgeProvider | null | undefined {
  return queryClient.getQueryData<ForgeStatus>([
    "repo",
    repoPath,
    "forge-status",
  ])?.provider;
}

/** A remote PR's `#N` / `!N`, from the cached provider. */
function cachedPrRef(repoPath: string, number: number): string {
  return prRef(cachedProvider(repoPath), number);
}

/** What the repo's forge calls a remote PR, from the cached provider. */
export function cachedPrNoun(repoPath: string): PrNoun {
  return PR_NOUN[cachedProvider(repoPath) ?? "github"];
}

function modeLabel(mode: ReviewMode): "security audit" | "review" {
  return mode === "security" ? "security audit" : "review";
}

/** Longest whole body {@link looksLikeProviderError} will judge, and how much of it
 *  the thrown message quotes back. */
const ERROR_SHAPE_MAX_CHARS = 300;
const ERROR_SHAPE_CLIP_CHARS = 200;

/**
 * Last-resort net for a CLI/provider that reports a failure as a successful review —
 * this is the unattended path, so an error body that slips through gets posted to a
 * real PR. Scoped to a SHORT, single-paragraph WHOLE body, so a genuine review that
 * merely quotes an error can't trip it. Twins that must stay aligned: agent.rs's
 * `claude_result_is_error`/`has_blank_line` (parser side) and `terminalErrorMessage`
 * in `src/lib/ai/terminal-error.ts` (the inverse accept-gate).
 */
function looksLikeProviderError(text: string): boolean {
  const body = text.trim();
  if (body.length > ERROR_SHAPE_MAX_CHARS) return false;
  if (/\n[ \t\r]*\n/.test(body)) return false;
  return (
    body.startsWith("API Error") ||
    body.startsWith("Claude AI usage limit reached") ||
    (body.includes("limit reached") && body.includes("resets"))
  );
}

/**
 * The {@link ReviewTarget} for an automation run's ActivityDock row. DISPLAY-ONLY:
 * automation rows are removed on settle and never persisted to a "View"-able state, so
 * commit events (no PR) get a degenerate remote placeholder. `repoName` falls back to the
 * repo directory's basename — the automation event carries no repo name.
 */
function automationTarget(event: AutomationEvent): ReviewTarget {
  const repoName = repoNameFromPath(event.repoPath);
  // Origin-pinned like every other store touch on this path — the poller is
  // origin-scoped, so an automation row always belongs to the fork's own PR.
  if (event.kind === "commit") {
    return {
      kind: "remote",
      repoPath: event.repoPath,
      repoName,
      lens: "origin",
      ref: "",
    };
  }
  return {
    kind: event.target.type,
    repoPath: event.repoPath,
    repoName,
    lens: "origin",
    ref: targetRef(event),
  };
}

/**
 * Fire-and-forget entry point: runs every automation rule matching the
 * event, sequentially (one model stream at a time). Each rule reports its
 * own progress toast; a failing rule never blocks the action that
 * triggered it or the remaining rules. `onUnread` runs when nothing was looked at,
 * because the settings are in doubt or the rules couldn't be read, so a caller that
 * fires once can fire again. Any other failure can follow a paid review and doesn't
 * run it.
 */
export function triggerAutomations(
  event: AutomationEvent,
  trigger?: AutomationTrigger,
  onUnread?: () => void,
): void {
  void run(event, { trigger })
    .then(({ doubt, rulesUnread }) => {
      if (doubt || rulesUnread) onUnread?.();
    })
    .catch(() => undefined);
}

/** One action's decision in a {@link run} pass. Every code point below is reached
 *  per action, so the action is always known here — unlike the action-less rows
 *  `sync.ts` records before any action is considered. */
type RunActionOutcome = {
  action: ActionId;
  code: AutomationOutcomeCode;
  detail?: string;
  /** The stored result this decision produced, carried into the history row so it
   *  can open the output. Commit targets only — a PR's partial lives in the review
   *  history store, which this id family doesn't address. */
  resultId?: string;
};

/** The outcome a finished delivery settles to: `delivered` false means the local
 *  PR was deleted mid-run and nothing was posted, so the run failed. */
export function deliveryOutcome(
  action: ActionId,
  delivered: boolean,
  resultId: string | undefined,
): RunActionOutcome {
  if (!delivered)
    return { action, code: "failed", detail: VANISHED_LOCAL_PR_DETAIL };
  return { action, code: "delivered", ...(resultId ? { resultId } : {}) };
}

/** What a {@link run} pass did, so a re-run can tell outcomes apart:
 *  - `matched`: rules that exist AND apply (past the `only` + branch gates). 0 = the rule
 *    no longer applies, automations are paused (Hide AI, or cold start without opt-in), or
 *    nothing was looked at (`doubt`, `rulesUnread`).
 *  - `attempted`: runs actually started. `matched > 0 && attempted === 0` means a claim or
 *    an already-covered head blocked it — retryable.
 *  - `outcomes`: every decision the pass made, in the order it made them. */
interface RunOutcome {
  matched: number;
  attempted: number;
  outcomes: RunActionOutcome[];
  /** The settings may not be the user's, so nothing was looked at. */
  doubt?: SettingsDoubt;
  /** The rules couldn't be read, so nothing was looked at. */
  rulesUnread?: { cause: unknown };
}

/** Options for one {@link run} pass. An object rather than positionals: the three
 *  optional knobs are independent, and two of them are booleans/strings a caller
 *  could silently transpose. */
interface RunOptions {
  /** Scope the pass to a single mode (a stopped row's Re-run). */
  only?: ReviewMode;
  /** The stopped row a re-run replaces — removed the instant its replacement
   *  registers, so the stopped row survives whenever nothing registers. */
  replacesKey?: string;
  /** Run-now: run every PR-lifecycle action regardless of the skip gates (the
   *  claim still applies). See {@link runAutomationNow}. */
  force?: boolean;
  /** Force mode only: the modes the user was shown and agreed to spend on. The
   *  confirm's whole job is naming the spend, so execution is pinned to what it
   *  named, INTERSECTED with what is still enabled at run time — a mode enabled
   *  while the confirm sat open never runs, and one disabled since simply doesn't
   *  match (the `matched === 0` toast already covers that). Absent = no pin. */
  modes?: ReviewMode[];
  /** What set this pass in motion; defaults to the event's own lifecycle. */
  trigger?: AutomationTrigger;
}

/** The PR-lifecycle actions a forced (Run-now) pass runs: the SET-union over both
 *  PR lifecycles, deduped by action, so one click runs each mode exactly once
 *  whichever lifecycle enabled it. Branch conditions ride along but are never
 *  evaluated in force mode — the user named this PR explicitly. `confirmed` pins
 *  the result to the modes a confirm named (see {@link RunOptions.modes}); without
 *  it the whole currently-enabled union runs. */
function forcedActions(
  config: AutomationsConfigV2,
  repo: RepoOverride | undefined,
  confirmed?: ReviewMode[],
): ReturnType<typeof effectiveActions> {
  const allowed = confirmed ? new Set<ActionId>(confirmed) : null;
  const seen = new Set<ActionId>();
  const union: ReturnType<typeof effectiveActions> = [];
  for (const lifecycle of ["pr-open", "pr-sync"] as const) {
    for (const entry of effectiveActions(config, repo, lifecycle)) {
      if (seen.has(entry.action)) continue;
      // Intersection, not replacement: still-enabled AND named by the confirm.
      if (allowed && !allowed.has(entry.action)) continue;
      seen.add(entry.action);
      union.push(entry);
    }
  }
  return union;
}

/**
 * Runs the automation rules matching `event`, unless AI features are hidden, the
 * settings are in doubt or this is a cold-start instance without the automations
 * opt-in: each pauses automations, so it returns immediately with a zero outcome. See
 * {@link RunOptions} for the knobs. Returns a {@link RunOutcome} so a re-run can tell
 * "rule gone" from "blocked" from "started", and so every decision it made lands in the
 * history store.
 */
async function run(
  event: AutomationEvent,
  opts: RunOptions = {},
): Promise<RunOutcome> {
  const {
    only,
    replacesKey,
    force = false,
    modes,
    trigger = event.kind,
  } = opts;
  // Cold-start instances share the automation-claims dir with the real instance, so an
  // armed cold instance can win a claim meant for the real run and suppress it. First
  // gate of all, so a gated tick reads no store at all and takes no claim — including
  // the history store, which is why neither this gate nor the next one records.
  if (COLD_START_AUTOMATIONS_OFF)
    return { matched: 0, attempted: 0, outcomes: [] };
  const settings = await loadSettings();
  // Settings in doubt can show AI that the user hid, so no rule is read and no claim taken.
  const doubt = settingsDoubt(settings);
  if (doubt) return { matched: 0, attempted: 0, outcomes: [], doubt };
  // Hiding AI features PAUSES automations: no NEW run starts while `hideAi` is set
  // (an in-flight run still completes and delivers — deliberate). Rules are kept and
  // resume when AI is shown again. The paused/resumed markers cover this stretch.
  if (settings.hideAi) return { matched: 0, attempted: 0, outcomes: [] };
  // Force passes read through to disk: they are rare, user-initiated, and about to
  // spend money against a mode set a confirm named, so a mode another instance
  // disabled meanwhile must not execute. Lifecycle passes keep the cached read —
  // poll-tick frequency, and cross-instance staleness there is the accepted
  // sibling-store class.
  let config: AutomationsConfigV2;
  try {
    config = force ? await loadAutomationsFresh() : await loadAutomations();
  } catch (cause) {
    return { matched: 0, attempted: 0, outcomes: [], rulesUnread: { cause } };
  }
  const repo = await repoAutomationsFor(config, event.repoPath);
  // Whether this REPO has any automation at all, across every lifecycle — records
  // happen only when it does, so a repo the user never configured accrues zero rows
  // (its dialog's empty state teaches instead). Local literal rather than a shared
  // constant: this list is the gate's own definition of "any lifecycle".
  const lifecycles: LifecycleEvent[] = ["commit", "pr-open", "pr-sync"];
  const recordingEnabled = lifecycles.some(
    (lc) => effectiveActions(config, repo, lc).length > 0,
  );
  // `modes` is force-only: a lifecycle pass runs whatever its own lifecycle enables.
  const actions = force
    ? forcedActions(config, repo, modes)
    : effectiveActions(config, repo, event.kind);
  // No enabled action for THIS lifecycle: records nothing by design — the dialog
  // derives the config header from the live config, not from a row per tick.
  if (actions.length === 0) return { matched: 0, attempted: 0, outcomes: [] };
  let matched = 0;
  let attempted = 0;
  // The recorded entry's stable axes. A commit row keys on its BRANCH (the steady
  // axis of a commit scoping decision); the specific commit rides `headSha`.
  const recordTargetKind: "remote" | "local" | "commit" =
    event.kind === "commit" ? "commit" : event.target.type;
  const recordRef = event.kind === "commit" ? event.branch : targetRef(event);
  const recordHeadSha =
    event.kind === "commit" ? event.hash : (event.headSha ?? "");
  // Skip decisions accumulated across the pass, and the terminal state of every
  // action that actually ran. Both ride into the entry on each update, so one row
  // tells the whole pass's story.
  const skips: RunActionOutcome[] = [];
  const settled: RunActionOutcome[] = [];
  // The history entry this pass owns, minted at the first claim-win. Null until
  // then — a pass that only skipped writes one coalescing row after the loop.
  let entryId: string | null = null;
  /** The outcome snapshot to store: everything decided so far, plus the action
   *  currently in flight (if any). */
  const snapshot = (running?: RunActionOutcome): RunActionOutcome[] =>
    running ? [...skips, ...settled, running] : [...skips, ...settled];
  /** Writes the pass's entry — minting it on the first call, updating in place
   *  after. Swallows everything: history is evidence, and evidence must never be
   *  able to affect the run it records. */
  const recordProgress = async (running?: RunActionOutcome): Promise<void> => {
    if (!recordingEnabled) return;
    try {
      if (entryId === null) {
        entryId = await recordAutomationActivity(event.repoPath, {
          trigger,
          targetKind: recordTargetKind,
          ref: recordRef,
          title: event.title,
          headSha: recordHeadSha,
          outcomes: snapshot(running),
        });
      } else {
        await updateAutomationActivity(
          event.repoPath,
          entryId,
          snapshot(running),
        );
      }
    } catch {
      // best-effort — a history failure must never reach the run
    }
  };
  // Cleared once consumed so a second registering action can't double-remove
  // (harmless — resetReview no-ops on a missing key — but keeps intent explicit).
  let staleKey = replacesKey;

  // The branch(es) a branch-condition is tested against. Commit events carry the
  // committed branch; PR events carry head/base (added by the poll payload).
  const branch = event.kind === "commit" ? event.branch : undefined;
  const head = event.kind === "commit" ? undefined : event.head;
  const base = event.kind === "commit" ? undefined : event.base;

  // The gate stores, read once and shared by an event's per-action gate checks: `fresh`
  // reloads from disk and queues behind any writer, and pr-reviews.json carries every
  // review's full markdown, so sharing is what keeps a two-mode event from paying twice.
  // Taken LAZILY — an event whose actions are all filtered out reads nothing, and commit
  // events never reach the gates below.
  let gateSnapshot: {
    reviews: PersistedReview[];
    dismissed: Partial<Record<ReviewMode, string>>;
  } | null = null;
  // Memoizes the resolved object rather than the promise — the action loop is sequential,
  // so two calls can never be in flight across these awaits.
  const gateState = async (prEvent: PrAutomationEvent) => {
    if (!gateSnapshot) {
      // Separate stores with independent queues, so neither read waits on the other.
      // Origin-pinned like every other store touch on this path — the poller is
      // origin-scoped, so these gates only ever cover the fork's own PRs.
      const [reviews, dismissed] = await Promise.all([
        listReviews(
          prEvent.repoPath,
          "origin",
          prEvent.target.type,
          targetRef(prEvent),
          { fresh: true },
        ),
        getDismissedHeadMap(
          prEvent.repoPath,
          "origin",
          prEvent.target.type,
          targetRef(prEvent),
          { fresh: true },
        ),
      ]);
      gateSnapshot = { reviews, dismissed };
    }
    return gateSnapshot;
  };
  // The pass's shared forge reads, threaded into each action's harvest. The event
  // is fixed for the pass, so its keys need not name the head they read.
  const reads = createRunReads();
  /**
   * The gate snapshot, or null when its stores couldn't be read — a failure records an
   * `eligibility-error` for this action and the caller skips it. Fail-closed like
   * `prOpenEligible`, but with EVIDENCE: an unguarded rejection escapes run(),
   * `triggerAutomations` swallows it, and `maybeFireSync` has already latched this head
   * for the session — so an enabled re-review dies leaving nothing behind, the exact
   * class this history exists to end.
   */
  const gateStateOrRecord = async (
    prEvent: PrAutomationEvent,
    forAction: ActionId,
  ) => {
    try {
      return await gateState(prEvent);
    } catch (e) {
      skips.push({
        action: forAction,
        code: "eligibility-error",
        detail: errorMessage(e),
      });
      return null;
    }
  };
  for (const { action, conditions } of actions) {
    if (only && action !== only) continue;
    // Force mode never evaluates conditions: the user named this PR explicitly, so
    // a branch scope meant for unattended firing has nothing left to decide.
    if (
      !force &&
      !branchConditionsPass(conditions, {
        kind: event.kind,
        branch,
        head,
        base,
      })
    ) {
      skips.push({ action, code: "branch-skip" });
      continue;
    }
    matched++;
    // pr-sync is opt-in per PR: re-review only a PR already reviewed in this mode, and
    // never for ANY head that mode covered — a poll can re-serve an older head after a
    // push, which isn't new work. Every retained record counts, so the flap window is
    // the history store's MAX_PER_GROUP per (kind, ref, mode).
    // Split into three arms with the same `continue` (short-circuit order preserved,
    // so the gating is unchanged): each skip is a different thing to tell the user.
    if (!force && event.kind === "pr-sync") {
      const headSha = event.headSha ?? "";
      const gate = await gateStateOrRecord(event, action);
      if (!gate) continue;
      const { reviews, dismissed } = gate;
      const covered = reviews.filter((r) => r.mode === action);
      // A CANCELLED re-review persists the dismissed head, so a cancelled head doesn't
      // re-fire after an app relaunch — only a genuinely newer head does.
      const dismissedHead = dismissed[action];
      if (covered.length === 0) {
        skips.push({ action, code: "needs-first-review" });
        continue;
      }
      // sameSha (not `===`) so a short-vs-full sha for the SAME head (Bitbucket's
      // 12-char poll head vs a full-40 seed) counts as "already reviewed" and
      // doesn't re-fire a redundant review each poll tick.
      if (covered.some((r) => sameSha(r.headSha, headSha))) {
        skips.push({ action, code: "head-covered" });
        continue;
      }
      if (sameSha(dismissedHead ?? "", headSha)) {
        skips.push({ action, code: "head-dismissed" });
        continue;
      }
    }
    // pr-open is FIRST-review per mode: skip a mode that already has a review record for
    // this PR (so real and catch-up-synthesized events are idempotent per mode), and skip
    // a head this mode already dismissed. Mirror of the pr-sync gate, inverted — pr-sync
    // requires a prior review, pr-open requires its absence.
    if (!force && event.kind === "pr-open") {
      const gate = await gateStateOrRecord(event, action);
      if (!gate) continue;
      const { reviews, dismissed } = gate;
      // The list is newest-first, so this mode's first entry IS its latest review — the
      // same record `getLatestReview` would return.
      const prior = reviews.find((r) => r.mode === action);
      if (prior) {
        skips.push({ action, code: "already-reviewed" });
        continue;
      }
      const dismissedHead = dismissed[action];
      if (event.headSha && sameSha(dismissedHead ?? "", event.headSha)) {
        skips.push({ action, code: "head-dismissed" });
        continue;
      }
    }
    // Cross-instance dedup: claim this run atomically BEFORE any (paid) AI work, so two
    // instances watching the same repo (a main checkout + a linked worktree share a
    // worktree-stable identity) don't both post the same review. Key = (repo identity,
    // target, head, action); commit events key on their hash and skip when there's no
    // head. Fail-open — a claim-infrastructure error must never disable automations.
    // `won === false` = another instance owns this run.
    const headSha =
      event.kind === "commit" ? event.hash : (event.headSha ?? "");
    const claimTarget = event.kind === "commit" ? "" : targetRef(event);
    // The resolved worktree-stable key the claim was made under — reused verbatim for
    // release so both target the SAME claim file (releasing under the raw path would
    // miss it). Empty until a claim is actually taken.
    let claimKey = "";
    // Run-now on a head a DELIVERED run already covers: a delivered run KEEPS its claim
    // by design, so without this release the claim below loses to the record of its own
    // last success and the user's explicit click becomes a silent no-op. Skipped while a
    // run is live in this instance — that claim belongs to work still in flight.
    // Accepted residual: the release is identity-keyed, not instance-keyed, so two
    // windows clicking Run-now on the same delivered head inside one run window can
    // both claim and both post.
    if (force && event.kind !== "commit" && headSha) {
      // A failed read leaves this action un-run with a recorded reason, rather than
      // claiming a head whose coverage we couldn't check.
      const gate = await gateStateOrRecord(event, action);
      if (!gate) continue;
      const alreadyCovered = gate.reviews.some(
        (r) => r.mode === action && sameSha(r.headSha, headSha),
      );
      if (
        alreadyCovered &&
        !(await hasLiveAutomationRun(
          event.repoPath,
          event.target.type,
          targetRef(event),
        ))
      ) {
        const repoKey = await repoIdentity(event.repoPath);
        await invoke("release_automation_claim", {
          repoKey,
          target: claimTarget,
          headSha,
          action,
        }).catch(() => undefined);
      }
    }
    if (headSha) {
      const repoKey = await repoIdentity(event.repoPath);
      let won = true;
      try {
        won = await invoke<boolean>("claim_automation_run", {
          repoKey,
          target: claimTarget,
          headSha,
          action,
        });
      } catch {
        // fail open — a claim-infrastructure error must not disable automations
      }
      if (!won) {
        skips.push({ action, code: "claim-held" });
        continue; // another instance owns this run
      }
      claimKey = repoKey;
    }
    // Past every skip gate — counted so a Re-run that matches nothing can toast instead of
    // dying silently.
    attempted++;
    await runOneAction({
      event,
      action,
      force,
      settings,
      headSha,
      claimTarget,
      claimKey,
      staleKey,
      settled,
      recordProgress,
      reads,
    });
    staleKey = undefined;
    // Reaching here means the action RAN: drop the shared snapshot so the next action
    // re-reads what happened meanwhile (a delivery, or a cancel in another window
    // flushing a dismissal). The review-activity read goes with it, since a delivery
    // joins it; the diff at the pass's one head stays shared.
    gateSnapshot = null;
    reads.evict(EXTERNAL_REVIEWS_READ);
  }
  // Nothing ran, but something was decided: one coalescing row. The steady upsert
  // in the store is what keeps a poll tick over an unchanged repo from paying a
  // whole-file parse and rewrite per minute.
  if (entryId === null && skips.length > 0 && recordingEnabled) {
    await recordAutomationActivity(event.repoPath, {
      trigger,
      targetKind: recordTargetKind,
      ref: recordRef,
      title: event.title,
      headSha: recordHeadSha,
      outcomes: skips,
    }).catch(() => undefined);
  }
  // An action ran, so the entry exists — but the in-loop writes stop at each
  // action's terminal, and a LATER action's skip lands in `skips` after the last
  // one. Re-snapshot once so the row carries every decision the pass made.
  if (entryId !== null) await recordProgress();
  return { matched, attempted, outcomes: [...skips, ...settled] };
}

/** Input for {@link runOneAction}. An object rather than positionals: several of these
 *  are strings a caller could silently transpose. */
interface RunOneActionInput {
  event: AutomationEvent;
  action: ActionId;
  force: boolean;
  settings: AppSettings;
  headSha: string;
  claimTarget: string;
  /** The identity key the claim was won under; empty when no claim was taken. */
  claimKey: string;
  /** The stopped row this pass replaces, removed once this action registers. */
  staleKey: string | undefined;
  /** The pass's settled outcomes — pushed to in place. */
  settled: RunActionOutcome[];
  recordProgress: (running?: RunActionOutcome) => Promise<void>;
  /** The pass's shared forge reads. */
  reads: RunReads;
}

/** One action of a {@link run} pass, entered past every skip gate with its claim won
 *  (or none taken). A delivered review keeps the claim; the cancel, empty-diff and
 *  failure terminals release it. */
async function runOneAction({
  event,
  action,
  force,
  settings,
  headSha,
  claimTarget,
  claimKey,
  staleKey,
  settled,
  recordProgress,
  reads,
}: RunOneActionInput): Promise<void> {
  // Liveness heartbeat for the claim just won: refreshing the claim file's mtime makes
  // the Rust stale-reclaim window measure "this instance went quiet", not "this review
  // is slow" (a 45/60-minute review would otherwise outlive the 30-minute window).
  // Best-effort. ARMED as the try's first statement below: an interval leaked by a throw
  // outside the `finally` would refresh the claim forever, defeating both the 30-minute
  // reclaim and the 30-day sweep for the life of the process.
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stopHeartbeat = () => {
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
  };
  // Release this instance's claim (best-effort) so a non-delivering terminal path
  // (failure/cancel/no-op) doesn't permanently suppress the automation for this
  // head across instances. A successfully DELIVERED review keeps its claim.
  const releaseClaim = () => {
    if (!claimKey) return;
    void invoke("release_automation_claim", {
      repoKey: claimKey,
      target: claimTarget,
      headSha,
      action,
    }).catch(() => undefined);
  };

  const label = modeLabel(action);
  // The AI config this mode runs under (security audits may use `securityReviewAi`).
  // Resolved once so the lane pick, the generation, the delivered comment's model label,
  // and the persisted history model all agree.
  const reviewCfg = effectiveReviewAi(settings, action);
  // Record BEFORE the paid work: the longest operation must not be the one with zero
  // trace. A process killed mid-stream leaves this "started" row behind, which the
  // dialog renders as unsettled (its liveness check finds no matching live run).
  await recordProgress({ action, code: "started" });
  // Per-rule cancellation: HTTP providers stop via the AbortSignal, CLI providers by
  // killing the subprocess (`cancelAgentReview` once its id is known); both are driven
  // by the dock row's Cancel → `cancelReview`. `handle.isCancelled()` stays readable
  // after a cancel, so the guards below skip delivery + the failure toast.
  const controller = new AbortController();
  // Wall-clock start, mirrored into the persisted history record so an automated review
  // carries a real duration.
  const runStartedMs = Date.now();
  // For the action's notification, and never waited for. One read per pass, since its
  // actions share the first one's snapshot and the folder can change hands between them.
  let repoId: string | undefined;
  if (event.kind !== "commit")
    void reads
      .share(START_IDENTITY_READ, () => repoIdAtStart(event.repoPath))
      .then((id) => {
        repoId = id;
      });
  // Read before the generation: a run can outlast the forge-status cache entry once
  // the user leaves the repository, and the print would then fall back to `#`.
  const remoteRef =
    event.kind !== "commit" && event.target.type === "remote"
      ? cachedPrRef(event.repoPath, event.target.number)
      : undefined;
  // Per-action, so a second mode's run never inherits the first's text or verdict.
  const progress: RunProgress = { text: "", timedOut: false, notices: [] };
  // Let-box so the rerun closure carries THIS run's own key (assigned right
  // after registration): a re-run of the fresh row must replace the fresh row,
  // not the stale one it grew from.
  let selfKey = "";
  const handle = registerAutomationRun({
    // TaskRow already prefixes the mode name, so pass the bare subject.
    title: event.kind === "commit" ? event.hash.slice(0, 7) : event.title,
    mode: action,
    // Same provider-kind signal the manual panel path uses to pick its lane.
    local: isLocalProvider(reviewCfg.provider),
    target: automationTarget(event),
    abort: controller,
    // Re-fires THIS event + mode (closes over this iteration's action) when the
    // run's stopped row's Re-run is clicked, passing its own row key so the
    // fresh row removes THIS row when it registers. `force` rides along so the
    // retry of an explicitly-started run keeps the semantics the user chose.
    rerun: () => rerunAutomation(event, action, selfKey, { force }),
  });
  selfKey = handle.key;
  // The replacement has registered — now remove the stopped row it replaces. Done here
  // (not at the Re-run click) so a non-registering outcome keeps the row as a retry
  // target; `run()` clears its key after this returns.
  if (staleKey) resetReview(staleKey);
  // On cancel, persist the dismissed PR head so a cancelled re-review doesn't re-fire
  // after relaunch (cancel marks no head covered). PR events with a headSha only;
  // best-effort. Not written on non-cancel failures, which stay retryable.
  const dismissOnCancel = () => {
    if (event.kind === "commit" || !event.headSha) return;
    void setDismissedHead(
      event.repoPath,
      "origin",
      event.target.type,
      targetRef(event),
      action,
      event.headSha,
    ).catch(() => undefined);
  };
  try {
    // Armed as the try's FIRST statement so a throw can't separate arm from disarm.
    if (claimKey) {
      let beats = 0;
      heartbeat = setInterval(() => {
        // Bounded (CLAIM_HEARTBEAT_MAX_BEATS) so a wedged run can't refresh forever.
        if (beats >= CLAIM_HEARTBEAT_MAX_BEATS) {
          stopHeartbeat();
          return;
        }
        beats += 1;
        void invoke("touch_automation_claim", {
          repoKey: claimKey,
          target: claimTarget,
          headSha,
          action,
        }).catch(() => undefined);
      }, CLAIM_HEARTBEAT_MS);
    }
    const result = await generateReviewText(
      reviewCfg,
      action,
      event,
      controller.signal,
      handle.setCliId,
      progress,
      reads,
    );
    if (handle.isCancelled()) {
      // The dock's Cancel already patched the row to "cancelled" (keeping its Re-run)
      // and deleted the control — do NOT settle/remove it here.
      releaseClaim();
      dismissOnCancel();
      settled.push({ action, code: "cancelled" });
      await recordProgress();
      toast.info(`AI ${label} cancelled.`, { duration: 4000 });
      return;
    }
    // The forge moved past the head this event named: that head's claim is
    // released and the newer head is new work, so nothing is recorded as failed.
    if (result === "head-moved") {
      releaseClaim();
      settled.push({ action, code: "head-moved" });
      await recordProgress();
      toast.info(
        `AI ${label} skipped — the pull request's head commit changed before it ran.`,
      );
      handle.settle();
      return;
    }
    if (result === null || typeof result === "string") {
      const copy = EMPTY_DIFF_COPY[result ?? "empty"];
      releaseClaim();
      settled.push({
        action,
        code: "empty-diff",
        ...(copy.detail ? { detail: copy.detail } : {}),
      });
      await recordProgress();
      toast.info(`AI ${label} skipped — ${copy.toast}.`);
      handle.settle(); // no-op run: remove the row as before
      return;
    }
    const { text, thoughts, notices } = result;
    // Both gates throw BEFORE deliver and persistReviewHistory, so a bad run
    // neither posts a comment nor marks this head covered for pr-sync — it lands
    // in the catch below (failure toast + inbox row with Re-run + released claim).
    if (!text.trim()) {
      throw new Error(
        `The AI ${label} run produced no text — nothing was posted.`,
      );
    }
    if (looksLikeProviderError(text)) {
      const body = text.trim();
      // Ellipsis only when the quote was actually cut, so a short error reads as the
      // complete message it is.
      const quoted =
        body.length > ERROR_SHAPE_CLIP_CHARS
          ? `${safeSlice(body, ERROR_SHAPE_CLIP_CHARS)}…`
          : body;
      throw new Error(
        `The AI ${label} run returned an error message instead of a review: "${quoted}" — nothing was posted.`,
      );
    }
    // The delivered comment body carries the final review text ONLY — the
    // agentic narration is persisted to history for later inspection, never
    // posted (buildAiCommentBody + deliver both take `text`).
    const body = buildAiCommentBody({
      kind: label,
      model: reviewCfg.model,
      automated: true,
      // Unattended seam: suspect `#N` refs are backtick-wrapped — or, where a
      // wrap can't neutralize (raw HTML), left alone — with a disclosure line
      // naming each (owner ruling); the manual panel confirms with the user.
      neutralizeRefs: true,
      text,
      // A denied or blocked step is disclosed on the posted comment (owner ruling).
      notices,
    });
    const { resultId, delivered } = await deliver(
      event,
      action,
      body,
      text,
      remoteRef,
      notices,
      repoId,
    );
    // Seed the review-history store so the next run (manual or auto) builds on these
    // findings and this headSha joins the heads pr-sync treats as covered. Best-effort.
    if (event.kind === "pr-open" || event.kind === "pr-sync") {
      await persistReviewHistory(
        event,
        action,
        text,
        reviewCfg.model,
        thoughts,
        runStartedMs,
        delivered,
        notices,
        progress.headSha,
      ).catch(() => undefined);
    }
    // The local PR was deleted mid-run (deliver toasted it), so nothing was
    // posted: the run records as failed and gives its claim back.
    if (!delivered) releaseClaim();
    // Remove the dock row — a delivered review lands in Notifications.
    handle.settle();
    settled.push(deliveryOutcome(action, delivered, resultId));
    await recordProgress();
  } catch (e) {
    // Release the claim on every failure/cancel path so a transient error doesn't
    // permanently suppress this automation for this head across instances.
    releaseClaim();
    if (handle.isCancelled()) {
      // Cancelled mid-stream: same as the post-generate cancel arm — the dock
      // already owns the "cancelled" row, so leave it (do not settle).
      dismissOnCancel();
      settled.push({ action, code: "cancelled" });
      await recordProgress();
      toast.info(`AI ${label} cancelled.`, { duration: 4000 });
      return;
    }
    // errorMessage unwraps AppError/Error shapes — a raw interpolation renders
    // Tauri invoke rejections as "[object Object]" (observed live).
    const message = errorMessage(e);
    // A run the backend killed at its deadline keeps whatever it wrote first: nothing
    // else holds that text (the dock row is memory-only, no comment was delivered), so
    // this record is its only copy. ONLY the timeout arm — the `looksLikeProviderError`
    // throw's accumulated text is the provider's error message, not review output.
    // Coverage stays safe for free: a PARTIAL is dropped by `listReviews`, so the
    // pr-sync gate still sees this head as un-reviewed and re-reviews it.
    let keptPartial = false;
    // A kept COMMIT partial's record id — the failure row's click target, since a
    // commit review has no panel to restore the output into.
    let partialResultId = "";
    if (
      progress.timedOut &&
      progress.text.trim() !== "" &&
      (event.kind === "pr-open" || event.kind === "pr-sync")
    ) {
      // Resolved from the write itself, so the notification below only promises kept
      // output when a record actually landed.
      keptPartial = await persistPartialReviewHistory(
        event,
        action,
        progress.text,
        reviewCfg.model,
        message,
        runStartedMs,
        progress.notices,
        progress.headSha,
      )
        .then(() => true)
        .catch(() => false);
    }
    if (
      event.kind === "commit" &&
      progress.timedOut &&
      progress.text.trim() !== ""
    ) {
      const partial: AutomationRunResult = {
        schemaVersion: 1,
        id: crypto.randomUUID(),
        repoPath: event.repoPath,
        subject: event.title,
        mode: action,
        text: progress.text,
        createdAt: new Date().toISOString(),
        hash: event.hash,
        phase: "error",
        error: message,
        timedOut: true,
        ...(progress.notices.length > 0
          ? { notices: [...progress.notices] }
          : {}),
      };
      partialResultId = partial.id;
      keptPartial = await useAutomationResults
        .getState()
        .add(partial)
        .then(() => true)
        .catch(() => false);
    }
    // The records written above and below keep `message` whole; one-line surfaces
    // take the summary, since raw git/CLI output can run to many lines.
    const summary = presentError(e).summary;
    toast.error(`AI ${label} failed: ${summary}`);
    emitNotification(
      buildFailureNotification({
        event,
        action,
        message,
        summary,
        keptPartial,
        partialResultId,
        selfKey,
        force,
        repoId,
      }),
    );
    // Persist a "Failed" stopped row (keeping its Re-run) instead of removing it.
    handle.fail(message);
    // A deadline kill and an outright failure look the same from the dock but not
    // from the history: one is a budget to raise, the other a thing to fix.
    settled.push({
      action,
      code: progress.timedOut ? "timed-out" : "failed",
      detail: message,
      // A commit partial is the only failure output with a record of its own —
      // a PR's lives in the review-history store, which this id can't address.
      ...(event.kind === "commit" && keptPartial
        ? { resultId: partialResultId }
        : {}),
    });
    await recordProgress();
  } finally {
    // Every terminal path lands here — including every `return` and the delivered
    // success path, which keeps its claim but must stop heartbeating it.
    stopHeartbeat();
  }
}

/** Input for {@link buildFailureNotification}: one failed action's outcome. */
interface FailureNotificationInput {
  event: AutomationEvent;
  action: ActionId;
  /** The whole error text, for the row's `detail`. */
  message: string;
  /** The one-line form of `message`, for the subtitle and OS ping. */
  summary: string;
  keptPartial: boolean;
  partialResultId: string;
  /** The failed run's dock-row key — final by the time a failure is built, so the
   *  Re-run closure can take it by value. */
  selfKey: string;
  force: boolean;
  /** The repository's identity as the pass began; absent for a commit event or an
   *  unanswered read. */
  repoId: string | undefined;
}

/** The inbox row + OS ping for a failed action. Pure computation, so the caller keeps
 *  its toast → notify → fail order. */
function buildFailureNotification({
  event,
  action,
  message,
  summary,
  keptPartial,
  partialResultId,
  selfKey,
  force,
  repoId,
}: FailureNotificationInput): Parameters<typeof emitNotification>[0] {
  const label = modeLabel(action);
  // Inbox parity with manual runs (reviews.ts's notifyReviewDone): the subtitle and
  // OS ping carry the one-line reason, the row's `detail` the full text, both under
  // the same subject and only when there is a message at all.
  const subject =
    event.kind === "commit"
      ? `"${event.hash.slice(0, 7)}"`
      : `"${event.title}"`;
  const trimmed = message.trim();
  // Where the kept output waits differs by event: a PR partial is restored into
  // the review panel, a commit partial only through this row.
  const partialNote =
    event.kind === "commit"
      ? "Partial output is kept — open it from this notification."
      : "Partial output is kept under Previous reviews.";
  // The inbox row is where a kept partial gets discovered — a durable failure that
  // doesn't mention it reads as a run with nothing to show for it. Both texts carry
  // the note: the dock's hover shows `detail` in place of the truncated subtitle.
  const withPartialNote = (text: string) =>
    keptPartial
      ? `${text}${text.endsWith(".") ? "" : "."} ${partialNote}`
      : text;
  const subtitle = withPartialNote(
    trimmed ? `${subject} — ${summary}` : subject,
  );
  const detail = trimmed
    ? withPartialNote(`${subject} — ${trimmed}`)
    : undefined;
  // Local alias for the `action` parameter — the Re-run closure's
  // `run` body sees it fine, but aliasing keeps the object literal (which also
  // has a field named `action`) unambiguous to read.
  const mode = action;
  // A commit row navigates only when a partial actually landed — that record
  // is the whole click-through. PR rows always land on their PR: automations
  // run against the fork's own PRs (the poll that feeds them pins the origin
  // slug deliberately), so the lens rides along.
  let target: NotificationTarget | undefined;
  if (event.kind === "commit") {
    if (keptPartial) {
      target = { type: "automation-result", id: partialResultId };
    }
  } else {
    target = {
      type: "pr",
      kind: event.target.type,
      ref: targetRef(event),
      lens: "origin",
    };
  }
  return {
    source: "automations",
    row: {
      kind: "review-failed",
      tone: "danger",
      title: `AI ${label} failed`,
      subtitle,
      detail,
      repoPath: event.repoPath,
      repoName: repoNameFromPath(event.repoPath),
      repoId,
      target,
      // This run's stopped dock row; passing a dismissed key is safe (resetReview
      // no-ops on a gone key).
      action: {
        label: "Re-run",
        // Same semantics as the dock row's Re-run — both re-fire the same pass.
        run: () => rerunAutomation(event, mode, selfKey, { force }),
      },
      // A kept commit partial keys it too: a joined row would open the other
      // failure's result.
      dedupeKey: `automation-failed:${event.repoPath}:${event.kind}:${
        event.kind === "commit" ? event.hash : targetRef(event)
      }:${action}${
        event.kind === "commit" && keptPartial ? `:${partialResultId}` : ""
      }`,
    },
    os: { title: `AI ${label} failed`, body: subtitle, focus: "unfocused" },
  };
}

/**
 * Re-fires a stopped (cancelled/failed) automation run for exactly one mode — a stopped
 * row's Re-run. Fire-and-forget, like {@link triggerAutomations}.
 *
 * For PR events it first clears the dismissed-head watermark for this (target, mode): a
 * cancelled run wrote one, and the pr-sync `sameSha(dismissedHead, headSha)` gate would
 * otherwise make the re-run a silent no-op. The run then flows through the normal pipeline
 * scoped to `only`. If the rule was disabled since, nothing matches and we toast rather
 * than leave a dead button. While AI features are hidden or the settings are in doubt,
 * or in a cold-start instance that never opted automations in, it stops before the
 * clear: a paused re-run must not consume the watermark.
 *
 * `opts.force` carries the ORIGINATING pass's mode through: retrying a stopped Run-now
 * must skip the same gates the Run-now did, or the retry of a run the user started by
 * hand gets rejected by a first-review/covered-head/branch rule it was never subject to
 * (and on a pr-open-only repo, by the synthesized event's lifecycle having no rules at
 * all). Absent = a lifecycle run's Re-run, unchanged.
 */
export function rerunAutomation(
  event: AutomationEvent,
  only: ReviewMode,
  staleKey: string,
  opts?: { force?: boolean },
): void {
  const force = opts?.force ?? false;
  const label = modeLabel(only);
  const noun = event.kind === "commit" ? "commit" : "pull request";
  void (async () => {
    try {
      // The dismissal clear below mutates BEFORE run()'s own pause gates, so a paused
      // re-run has to stop here — clearing nothing and running nothing. The cold-start
      // gate comes first, like run()'s: a gated cold instance reads no store at all.
      if (COLD_START_AUTOMATIONS_OFF) {
        toast.info("Automations are off in cold-start test mode.");
        return;
      }
      const settings = await loadSettings();
      const paused = settingsDoubt(settings);
      if (paused) {
        toast.info(SETTINGS_DOUBT_COPY[paused]);
        return;
      }
      if (settings.hideAi) {
        toast.info("Automations are paused while AI features are hidden.");
        return;
      }
      // Best-effort ONLY here: a cleared-dismissal failure must not block the
      // re-run (it just means the pr-sync gate might skip; we then toast retryable).
      // Skipped under force, which consults no watermark — clearing one would spend
      // a record the next LIFECYCLE run still needs.
      if (event.kind !== "commit" && !force) {
        await clearDismissedHead(
          event.repoPath,
          "origin",
          event.target.type,
          targetRef(event),
          only,
        ).catch(() => undefined);
      }
      // The stopped row is removed inside run() only when a replacement registers —
      // so every non-registering outcome below keeps it as a retry target.
      const { matched, attempted, doubt, rulesUnread } = await run(event, {
        only,
        replacesKey: staleKey,
        force,
        // The trigger names the SURFACE that initiated the pass, not its semantics —
        // this is a Re-run click however the original pass was started; `force` is
        // what carries the gate-skipping forward.
        trigger: "re-run",
      });
      if (rulesUnread) throw rulesUnread.cause;
      if (doubt) {
        // It began after the check above.
        toast.info(SETTINGS_DOUBT_COPY[doubt]);
      } else if (matched === 0) {
        // The rule genuinely no longer applies (disabled / conditions changed).
        toast.info(`Automated ${label} for this ${noun} is turned off.`);
      } else if (attempted === 0) {
        // A rule applies but a held claim or an already-covered head blocked it. The
        // stopped row is kept — retry once that clears.
        toast.info(
          `Couldn't re-run the ${label} — another run already covers this head (still finishing or ran elsewhere). The row is kept; try again in a moment.`,
        );
      }
      // attempted > 0: the fresh Running row is the feedback — no toast.
    } catch (e) {
      // A throw before/inside the loop (loadAutomations, store I/O) must not be swallowed —
      // surface it; the stopped row stays.
      toastComposedError({
        title: `Couldn't re-run the ${label}: ${presentError(e).summary}`,
        errors: [e],
      });
    }
  })();
}

/**
 * PR targets a Run-now is starting for, keyed `repoPath|kind|ref` and held from the
 * click to the run's `finally`. The cross-instance claim doesn't exist yet during the
 * multi-second window this spends resolving the PR and waiting on a confirm, so
 * without this latch palette spam would start two runs on the same PR.
 *
 * Keyed on the RAW checkout path, unlike the identity-aware live-run check: resolving
 * an identity here would mean awaiting before the latch is set, opening the TOCTOU
 * window the latch exists to close. Residual: a double-invoke from two checkouts of
 * one repo inside the pre-claim window rides the cross-instance claim dedup instead.
 */
const runNowStarting = new Set<string>();

/** Shared copy: a repo whose PR lifecycles have no enabled action has nothing to
 *  run now, whether we learn that before the run or from its zero match. */
const NO_PR_AUTOMATION_COPY =
  "No automation is enabled for pull requests in this repository — set one up in Settings → Automations.";

const CLOSED_PR_COPY =
  "This pull request is closed — automations run on open pull requests.";

const MERGING_PR_COPY =
  "This merge request is being merged — automations run on open merge requests.";

const UNRESOLVED_HEAD_COPY =
  "Couldn't resolve the pull request's current head — try refreshing.";

/** Nothing started because another run owns this head — it still lands. */
const HEAD_CLAIMED_COPY =
  "This pull request's head is already claimed by a review run — it will post when that one finishes.";

/** Nothing started because a gate store couldn't be read — nothing will land. */
const GATE_READ_FAILED_COPY =
  "Couldn't read this pull request's review history, so nothing ran — see Automation history for the error.";

/** A Run-now target's state at one moment: everything the synthesized event needs.
 *  Every field is a point-in-time read, which is why it gets resolved twice. */
interface ResolvedRunTarget {
  base: string;
  head: string;
  title: string;
  body: string;
  commitSubjects: string[];
  commitsUnknown: boolean;
  headSha: string;
  fetchHeadSha?: string;
}

/**
 * Runs this repo's PR automations against one pull request right now — the explicit
 * user action behind the Run-now command. Runs exactly what the lifecycle would run,
 * bypassing only the gates that exist to stop AUTOMATIC re-fires (branch conditions,
 * first-review/covered-head/dismissed-head); the cross-instance claim still applies,
 * so two machines can't both post. Fire-and-forget, like {@link triggerAutomations}.
 */
export function runAutomationNow(
  repoPath: string,
  target: { kind: "remote"; number: number } | { kind: "local"; id: string },
): void {
  // A remote number can arrive derived from an untrusted store ref (a history
  // row's hand-editable value) — refuse junk HERE, where every other refusal
  // toast on this path lives, so any future entry point is covered for free.
  if (
    target.kind === "remote" &&
    (!Number.isInteger(target.number) || target.number <= 0)
  ) {
    toast.error("This pull request has no usable number.");
    return;
  }
  const ref = target.kind === "remote" ? String(target.number) : target.id;
  const latchKey = `${repoPath}|${target.kind}|${ref}`;
  if (runNowStarting.has(latchKey)) {
    toast.info("Already starting for this pull request.");
    return;
  }
  runNowStarting.add(latchKey);
  void (async () => {
    try {
      // Same order as run()'s own pause gates, and for the same reason: a gated cold
      // instance must read no store at all.
      if (COLD_START_AUTOMATIONS_OFF) {
        toast.info("Automations are off in cold-start test mode.");
        return;
      }
      const settings = await loadSettings();
      const paused = settingsDoubt(settings);
      if (paused) {
        toast.info(SETTINGS_DOUBT_COPY[paused]);
        return;
      }
      if (settings.hideAi) {
        toast.info("Automations are paused while AI features are hidden.");
        return;
      }
      // Resolved here as well as inside run() so the confirm can NAME the modes it
      // is about to spend on.
      const config = await loadAutomations();
      const repo = await repoAutomationsFor(config, repoPath);
      const modes = forcedActions(config, repo).map((a) => a.action);
      if (modes.length === 0) {
        toast.info(NO_PR_AUTOMATION_COPY);
        return;
      }
      if (await hasLiveAutomationRun(repoPath, target.kind, ref)) {
        toast.info(
          "An AI review of this pull request is already running — watch it in Activity.",
        );
        return;
      }

      /** This target's state right now, or null when it can't run — the refusal
       *  toast is already shown by the time null comes back. */
      const resolveTarget = async (
        pollHead: boolean,
      ): Promise<ResolvedRunTarget | null> => {
        let resolved: ResolvedRunTarget;
        if (target.kind === "remote") {
          // Origin-pinned like every other store/forge touch on this path.
          const pr = await forgePrView(repoPath, target.number, "origin");
          // MERGING is GitLab-only, so its copy names a merge request.
          if (pr.state === "MERGING") {
            toast.info(MERGING_PR_COPY);
            return null;
          }
          if (pr.state !== "OPEN") {
            toast.info(CLOSED_PR_COPY);
            return null;
          }
          // The poll's `headSha` is the value pr-sync detection keys on, so it wins;
          // the view's forge-reported head comes next and the commits tail last, as
          // GitHub's capped oldest-first list can end short of the head. The preview
          // pass skips the poll — its head only has to prove resolvable.
          const polledHead = pollHead
            ? await forgePrPoll(repoPath)
                .then(
                  (prs) => prs.find((p) => p.number === target.number)?.headSha,
                )
                .catch(() => undefined)
            : undefined;
          const viewHead = prHeadSha(pr) ?? "";
          const headSha = polledHead || viewHead;
          resolved = {
            base: pr.baseRefName,
            head: pr.headRefName,
            title: pr.title,
            body: pr.body,
            commitSubjects: pr.commits.map((c) => c.headline),
            commitsUnknown: pr.commitsUnknown,
            headSha,
            fetchHeadSha:
              viewHead.length > headSha.length && viewHead.startsWith(headSha)
                ? viewHead
                : undefined,
          };
        } else {
          // `listLocalPrs` reads the memoized store instance, so without this the
          // re-read below would answer from this process's snapshot and miss a
          // close/delete/retarget made by another instance or the MCP server. The
          // remote arm gets this for free — it is a network read.
          await reloadLocalPrs();
          const prs = await listLocalPrs(repoPath);
          const pr = prs.find((p) => p.id === target.id);
          // Deleted since the menu opened — a head to resolve was never the problem,
          // so "try refreshing" would send the user looking for the wrong thing.
          if (!pr) {
            toast.error("This pull request no longer exists.");
            return null;
          }
          if (pr.status !== "open") {
            toast.info(CLOSED_PR_COPY);
            return null;
          }
          const tips = await gitBranchTips(repoPath, [pr.head]);
          resolved = {
            base: pr.base,
            head: pr.head,
            title: pr.title,
            body: pr.body,
            // Local PRs carry no commit list; the branch diff is the source of truth.
            commitSubjects: [],
            commitsUnknown: false,
            headSha: tipOf(tips, pr.head) ?? "",
          };
        }
        // The claim keys on the head: running without one forfeits cross-instance
        // dedup, so refuse rather than risk a duplicate paid review.
        if (!resolved.headSha) {
          toast.error(UNRESOLVED_HEAD_COPY);
          return null;
        }
        return resolved;
      };

      // Read once to name the PR in the confirm — and to refuse a closed or
      // unresolvable PR before spending a prompt on it.
      const preview = await resolveTarget(false);
      if (!preview) return;

      // One cache read names both the number and the noun; a local PR is a
      // pull request on every forge.
      const provider =
        target.kind === "remote" ? cachedProvider(repoPath) : undefined;
      const reference =
        target.kind === "remote"
          ? `${prRef(provider, target.number)} · ${preview.title}`
          : preview.title;
      const noun: PrNoun =
        target.kind === "remote"
          ? PR_NOUN[provider ?? "github"]
          : "pull request";
      const modeList = modes.map((m) => ACTION_LABELS[m]).join(" and ");
      const ok = await useConfirm.getState().ask({
        title: `Run automations on this ${noun}?`,
        body: `${reference} — runs ${modeList}. The result is posted as a comment on the ${noun}.`,
        confirmLabel: "Run",
      });
      if (!ok) return;

      // The confirm has no deadline, so everything read above is stale by
      // construction. A push while it sat open would have run() claim and persist
      // the OLD head while `resolveSnapshot` fetches the provider's CURRENT diff — the
      // review would cover content that no record then marks as covered, leaving the
      // reviewed head eligible for a duplicate paid re-review. A close would slip
      // past the open-state check entirely. Re-read; the SECOND read is what runs.
      // Both arms read through to their source, so the only remaining window is the
      // milliseconds between here and the claim inside run().
      const current = await resolveTarget(true);
      if (!current) return;

      const { matched, attempted, outcomes, doubt, rulesUnread } = await run(
        {
          kind: "pr-sync",
          repoPath,
          base: current.base,
          head: current.head,
          headSha: current.headSha,
          fetchHeadSha: current.fetchHeadSha,
          title: current.title,
          body: current.body,
          commitSubjects: current.commitSubjects,
          commitsUnknown: current.commitsUnknown,
          target:
            target.kind === "remote"
              ? { type: "remote", number: target.number }
              : { type: "local", id: target.id },
        },
        // `modes` is the exact set the confirm named, so a mode enabled in another
        // window while the prompt sat open can't ride along on the user's yes.
        { force: true, modes, trigger: "run-now" },
      );
      if (rulesUnread) throw rulesUnread.cause;
      if (doubt) {
        // It began while the confirm was open.
        toast.info(SETTINGS_DOUBT_COPY[doubt]);
      } else if (matched === 0) {
        // Every confirmed mode was disabled between the confirm and the run.
        toast.info(NO_PR_AUTOMATION_COPY);
      } else if (attempted === 0) {
        // Nothing started, and WHY decides the copy: a held claim still posts when it
        // finishes, a failed gate read never will — telling the user to wait for a run
        // that cannot arrive is the silent no-op this feature exists to end. A claim
        // wins when both are present: it is the arm that still has a run behind it.
        const codes = new Set(outcomes.map((o) => o.code));
        if (!codes.has("claim-held") && codes.has("eligibility-error")) {
          toast.error(GATE_READ_FAILED_COPY);
        } else {
          // The claim is identity-keyed, so this may be another worktree of this repo
          // or another machine — say what is true, not where it is.
          toast.info(HEAD_CLAIMED_COPY);
        }
      }
      // attempted > 0: the dock's live row is the feedback — no toast.
    } catch (e) {
      toastComposedError({
        title: `Couldn't run automations on this pull request: ${presentError(e).summary}`,
        errors: [e],
      });
    } finally {
      runNowStarting.delete(latchKey);
    }
  })();
}

/** A completed automated review: the final answer `text` plus any agentic
 *  narration `thoughts` (empty for non-agentic / codex / HTTP-text runs). */
interface ReviewResult {
  text: string;
  thoughts: string;
  /** The run's distinct warning sentences, in arrival order (CLI runs only). */
  notices: string[];
}

/** The empty-diff outcome's toast tail and history detail, per cause. `empty` is
 *  a diff with nothing in it. */
const EMPTY_DIFF_COPY: Record<
  EmptyDiffCause | "empty",
  { toast: string; detail?: string }
> = {
  empty: { toast: "no changes to review" },
  cut: {
    toast:
      "the diff reached the size limit for what a review reads, and the part within that limit has no reviewable changes",
    detail:
      "Skipped — the diff reached the size limit for what a review reads, and the part within that limit has no reviewable changes",
  },
  excluded: {
    toast: "every changed file matches your AI ignore patterns",
    detail: "Skipped — every changed file matches your AI ignore patterns",
  },
  withheld: {
    toast: "changes couldn't be checked against your AI ignore patterns",
    detail:
      "Skipped — changes couldn't be checked against your AI ignore patterns",
  },
  "unreadable-names": {
    toast: "files whose names aren't readable text are always kept from AI",
    detail:
      "Skipped — files whose names aren't readable text are always kept from AI",
  },
  "unreadable-and-excluded": {
    toast:
      "files whose names aren't readable text are always kept from AI, and the rest match your AI ignore patterns",
    detail:
      "Skipped — files whose names aren't readable text are always kept from AI, and the rest match your AI ignore patterns",
  },
};

/** Live progress of one review run, owned by the CALLER so a run that throws can still
 *  read what streamed before it died — {@link generateReviewText}'s return value is
 *  reachable only on the success path. CLI providers only: the HTTP branch has no
 *  backend deadline, so it never reports a timeout and its buffer is never kept. */
interface RunProgress {
  /** The newest text the stream reported (already the agent's own output — a killed
   *  whole-message CLI's answer is adopted upstream in `runCliStream`). */
  text: string;
  /** The backend killed the run at its deadline, rather than the run failing outright. */
  timedOut: boolean;
  /** The run's distinct warning sentences so far, in arrival order, so a kept
   *  partial record discloses them too. */
  notices: string[];
  /** The commit the run read when the event carried none; set only after a
   *  successful read, so the saved record names the head the review covered. */
  headSha?: string;
}

/** {@link RunReads} keys. The snapshot names no identity because one instance serves
 *  one pass, whose event is fixed; the review-activity prefix is evicted per action. */
const SNAPSHOT_READ = "snapshot";
const START_IDENTITY_READ = "start-identity";
const EXTERNAL_REVIEWS_READ = "extrev:";

type EventDiff = {
  text: string;
  truncated: boolean;
  files: DiffStatEntry[];
  /** The file list may be partial: its read said so, it may describe another
   *  head, or it was read off a cut text. */
  filesUnknown?: boolean;
};

/** One pass's diff and the commit it was read at (absent for an unpinned read),
 *  which every action of the pass reviews, works from and records. */
interface ReviewSnapshot {
  diff: EventDiff;
  head?: string;
}

/** A forge diff read with no pull request read beside it: its file summary
 *  comes from the text, so a text the forge cut at its read limit names
 *  nothing past the cut, and its list says it may be incomplete. */
function textOnlyDiff(text: string): EventDiff {
  const truncated = reachedForgeReadLimit(text);
  return {
    text,
    truncated,
    files: forgeFileRows(text, [], true),
    filesUnknown: truncated,
  };
}

/** A forge diff with its file rows from a pull request read beside it, built
 *  as the review panel builds them, so a file past a cut is still listed. With
 *  `head`, a read naming no head or another one can't vouch for that head's
 *  list; without one (a text read by number) nothing ties the text to the
 *  list's head, so the list is always taken as partial. `otherPin` says the
 *  comparison was pinned from another read than `pr`, whose list then can't
 *  vouch for it either. */
function forgeDiffWithFiles(
  text: string,
  pr: PrDetails,
  head: string | undefined,
  otherPin = false,
): EventDiff {
  const evidence = forgeHead(pr);
  const filesUnknown =
    pr.filesUnknown ||
    otherPin ||
    !head ||
    !evidence ||
    !sameSha(evidence, head);
  return {
    text,
    truncated: reachedForgeReadLimit(text),
    files: forgeFileRows(text, pr.files, filesUnknown),
    filesUnknown,
  };
}

/** The head a pull request read names, full or abbreviated: 7 to 64 hex
 *  characters, lowercased. Anything else names no head. */
function forgeHead(pr: PrDetails): string | undefined {
  const head = prDiffTarget(pr).head?.toLowerCase();
  return head && /^[0-9a-f]{7,64}$/.test(head) ? head : undefined;
}

/** A remote pull request's diff pinned to one head. Every head an event names
 *  is checked against a forge read, read once more after the recheck wait when
 *  it disagrees, fails or names no head; then a readable other head answers
 *  "head-moved", a failed read fails the review and no head fails it with
 *  `REVIEW_HEAD_UNKNOWN`. Read by number, unchecked, only for an event naming
 *  no head whose read fails or names no full head; a named head no read gives
 *  in full stops the review with `REVIEW_DIFF_UNPROVEN`. A second move stops
 *  the review. */
async function forgeSnapshot(
  repoPath: string,
  prNumber: number,
  named: string | undefined,
  signal: AbortSignal,
): Promise<ReviewSnapshot | "head-moved"> {
  // Origin-pinned — the poller is origin-scoped, so this tracks the fork's own PRs.
  const readView = () => forgePrView(repoPath, prNumber, "origin");
  // Every read races the run's abort, so a Stop rejects at once with its reason
  // and starts no later read; the failed-read arm sits inside the race, so an
  // abort never reads as "no head".
  const view = () => unlessAborted(signal, readView);
  const viewOrNone = () =>
    unlessAborted(signal, () => readView().catch(() => undefined));
  const want = named?.toLowerCase();
  const fullNamed = want && FULL_OID_RE.test(want) ? want : undefined;
  let head: string;
  let pin: ReturnType<typeof reviewPin>;
  // The read `pin` came from, whose files list describes the pinned comparison,
  // unless `listFromOtherRead` says the pin was taken from a later read.
  let pinnedPr: PrDetails;
  let listFromOtherRead = false;
  if (!want) {
    const pr = await viewOrNone();
    const full = pr && pinnableHead(pr);
    if (!pr || !full) {
      const text = await unlessAborted(signal, () =>
        forgePrDiff(repoPath, prNumber, "origin"),
      );
      return {
        diff: pr ? forgeDiffWithFiles(text, pr, undefined) : textOnlyDiff(text),
        head: undefined,
      };
    }
    head = full;
    pin = reviewPin(pr, head);
    pinnedPr = pr;
  } else {
    const agrees = (read: PrDetails | undefined): read is PrDetails => {
      const evidence = read && forgeHead(read);
      return !!evidence && sameSha(evidence, want);
    };
    let pr = await viewOrNone();
    if (!agrees(pr)) {
      // A lagging replica or a push: only a second read's answer decides, and
      // a failed one fails the review with its own error.
      await waitPrDiffRecheck(signal);
      pr = await view();
      if (!forgeHead(pr)) throw new Error(REVIEW_HEAD_UNKNOWN);
      if (!agrees(pr)) return "head-moved";
    }
    const full = fullNamed ?? pinnableHead(pr);
    if (!full) throw new Error(REVIEW_DIFF_UNPROVEN);
    head = full;
    pin = reviewPin(pr, head);
    pinnedPr = pr;
  }
  let read = await readPinnedForgeDiff(
    repoPath,
    prNumber,
    "origin",
    pin,
    signal,
  );
  if (read === "moved") {
    await waitPrDiffRecheck(signal);
    // A failed re-read contradicts nothing: the pinned read that follows
    // decides. Any readable head that differs from the event's is evidence of
    // a move; only a full one is adopted, since the by-target read refuses a
    // short head.
    const fresh = await viewOrNone();
    const evidence = fresh && forgeHead(fresh);
    if (want && evidence && !sameSha(evidence, want)) return "head-moved";
    const freshFull = fresh && pinnableHead(fresh);
    if (!want && freshFull) head = freshFull;
    if (fresh) {
      pin = reviewPin(fresh, head);
      // Only a read naming the pinned head describes its files; otherwise the
      // earlier read, whose head agreed, keeps the list, as partial, since the
      // pin (its base included) now comes from `fresh`.
      const freshHead = forgeHead(fresh);
      if (freshHead && sameSha(freshHead, head)) pinnedPr = fresh;
      else listFromOtherRead = true;
    }
    read = await readPinnedForgeDiff(repoPath, prNumber, "origin", pin, signal);
    if (read === "moved") throw new Error(REVIEW_HEAD_MOVING);
  }
  return {
    diff: forgeDiffWithFiles(read.text, pinnedPr, head, listFromOtherRead),
    head,
  };
}

/** The whole unified diff a review event covers, read at one commit, from
 *  whichever source can serve it — every branch here lands unfiltered text that
 *  the caller then filters. The event's head is reviewed when a forge read
 *  agrees with it (a pr-sync's full oid when the poll abbreviated it); an event
 *  naming none pins the head it reads first. */
async function resolveSnapshot(
  event: AutomationEvent,
  signal: AbortSignal,
): Promise<ReviewSnapshot | "head-moved"> {
  if (event.kind === "commit") {
    return {
      diff: await unlessAborted(signal, () =>
        gitCommitDiff(event.repoPath, event.hash, DIFF_MAX_BYTES),
      ),
      head: event.hash,
    };
  }
  const named =
    (event.kind === "pr-sync" ? event.fetchHeadSha : undefined) ||
    event.headSha ||
    undefined;
  if (event.target.type === "local") {
    // Local PR targets: both branches are inherently local. The tip read's
    // best-effort catch sits inside the race, so a cancel during it rejects and
    // the branch diff never starts.
    const { repoPath, base, head } = event;
    const tip =
      named ??
      (await unlessAborted(signal, () =>
        gitBranchTips(repoPath, [head])
          .then((tips) => tipOf(tips, head))
          .catch(() => undefined),
      ));
    return {
      diff: await unlessAborted(signal, () =>
        gitBranchDiff(
          repoPath,
          base,
          tip ? commitRev(tip) : head,
          DIFF_MAX_BYTES,
        ),
      ),
      head: tip,
    };
  }
  // Remote pr-sync and pr-open both read the forge: a local ref can trail the
  // head the forge names, and the forge's diff is what the review delivers to.
  return forgeSnapshot(event.repoPath, event.target.number, named, signal);
}

/**
 * Resolves the diff, builds the prompt, and runs the model to completion.
 * `signal` aborts the HTTP stream; `onCliId` reports the CLI run's id so the
 * caller can kill the subprocess (CLI providers don't take an AbortSignal).
 * Returns the final answer plus any agentic narration; an {@link EmptyDiffCause}
 * when filtering emptied the diff, or when a cut diff has nothing reviewable in
 * the part read; `"head-moved"` when the forge has moved past the head the event
 * named; or null when there is nothing to review or the run was aborted.
 * `progress` is filled as the run streams, so the caller's catch can keep a
 * timed-out run's output (see {@link RunProgress}).
 */
async function generateReviewText(
  ai: AiSettings,
  mode: ReviewMode,
  event: AutomationEvent,
  signal: AbortSignal,
  onCliId: (id: string) => void,
  progress: RunProgress,
  reads: RunReads,
): Promise<ReviewResult | EmptyDiffCause | "head-moved" | null> {
  // Independent of each other, and the settings are only needed by the filter
  // below (the budget profile reuses the same read) — so they resolve alongside
  // the diff rather than in front of it. The raw diff and the commit it was read
  // at are shared across the pass, so every action reviews and records the same
  // commit; each action filters the diff with its own patterns below. The shared
  // read runs under the signal of the action that started it, so each action
  // races it under its own: a later action's Stop never waits on that read.
  const [snapshot, appSettings] = await Promise.all([
    unlessAborted(signal, () =>
      reads.share(SNAPSHOT_READ, () => resolveSnapshot(event, signal)),
    ),
    unlessAborted(signal, () => loadSettings()),
  ]);
  refuseInDoubt(appSettings);
  if (snapshot === "head-moved") return snapshot;
  const { diff } = snapshot;
  // The record keeps the event's head when it names one, else the head read here.
  if (event.kind !== "commit" && !event.headSha && snapshot.head)
    progress.headSha = snapshot.head;
  if (!diff.text.trim()) return diff.truncated ? "cut" : null;
  // Cancelled while the diff loaded — don't start the model.
  if (signal.aborted) return null;
  // An automated review is agentic only when the toggle is on AND the provider is
  // a CLI one: `runCliStream` gives a reading run a detached worktree, but
  // an automated HTTP review gets no MCP tools and no tool loop, so it can only
  // ever see the diff we hand it.
  const agenticRun = Boolean(ai.cliRepoAware) && isCliProvider(ai.provider);
  const excludePatterns = agenticRun
    ? []
    : await unlessAborted(signal, () =>
        aiExcludePatterns(event.repoPath, appSettings),
      );
  if (signal.aborted) return null;

  // One filter for every resolution path in `resolveSnapshot`: each lands a whole
  // unified diff here, and only `gitBranchDiff` could have excluded server-side.
  const filtered = await unlessAborted(signal, () =>
    filterDiffByAiIgnore({
      repoPath: event.repoPath,
      text: diff.text,
      files: diff.files,
      exclude: excludePatterns,
    }),
  );
  // Filtering emptied the diff ⇒ the empty-diff outcome, returned with its cause
  // so the caller never reports hidden, withheld or cut-off changes as none.
  if (!filtered.text.trim()) return emptyDiffCause(filtered, diff.truncated);
  if (signal.aborted) return null;

  // Build on a prior review of this PR + mode (no-op when none) so a re-review focuses on
  // new/unresolved issues — the same soft context the interactive path uses.
  const prior: PriorContext =
    event.kind === "commit"
      ? {}
      : await resolvePriorContext(
          event.repoPath,
          "origin",
          event.target.type,
          targetRef(event),
          mode,
          event.headSha || snapshot.head,
          excludePatterns,
        );
  if (signal.aborted) return null;

  // One forge-provider resolution threaded to BOTH sinks: the external-context harvest
  // (short-circuits the doomed `gh` spawn on GitLab/Bitbucket) and buildReviewPrompt (MR
  // wording for GitLab/Bitbucket). Best-effort — a probe failure falls back to GitHub.
  const provider: PromptProvider = await forgeStatus(event.repoPath)
    .then((s) => s.provider ?? "github")
    .catch((): PromptProvider => "github");
  if (signal.aborted) return null;

  // Scale the prompt's character budgets to the reviewing model (the user's Review-context
  // knob). Resolved BEFORE the own/external harvest so the own-comments distill trigger +
  // ledger cap key off the SAME budget as the rest of the prompt; reused verbatim at
  // buildReviewPrompt below. Best-effort, never blocks the review.
  const budgetProfile = await resolveBudgetProfile(
    ai,
    appSettings.reviewContextSize,
  );
  if (signal.aborted) return null;

  // The author's reviewer notes: fresh pr-open events carry them from the create dialog;
  // catch-up / pr-sync rounds lift them from the marker comment instead (remote PRs only —
  // the runner's comment fetchers are remote-only). Event-carried notes win.
  const eventNotes =
    event.kind === "pr-open" && event.reviewNotes?.trim()
      ? { reviewNotes: event.reviewNotes }
      : undefined;

  const isRemotePr = event.kind !== "commit" && event.target.type === "remote";
  const remoteNumber = isRemotePr
    ? (event.target as { type: "remote"; number: number }).number
    : undefined;
  const { read: readPr, needsBody } = bodyReadPlan({
    remoteNumber,
    eventBody: isRemotePr ? event.body : "",
    hasEventNotes: Boolean(eventNotes),
  });
  // ONE PR read shared by the body arm and the notes resolver. The body arm
  // awaits it under its own catch whenever it exists, and prefers it over the
  // event's body, which can be stale.
  const prView =
    readPr && remoteNumber !== undefined
      ? forgePrView(event.repoPath, remoteNumber, "origin")
      : undefined;
  // Repo-level review context: the doc-surface roster + the repo's instructions
  // file. Both read the LOCAL working tree — whatever branch is checked out (see
  // `repoInstructionsClause`, guardrail 3) — and apply to commit and local-PR
  // reviews too, so they start outside the remote-only harvest below and are
  // awaited after it, resolving concurrently with it. Neither can reject (the
  // resolver swallows failures, the read has a `catch`), so holding it across
  // that await strands nothing.
  const repoContext = Promise.all([
    resolveDocSurfacesContext(event.repoPath),
    readRepoInstructions(event.repoPath).catch(() => null),
  ]);
  // The three harvests below share one review-activity read per action; the PR
  // panel's external-reviews and reviewer-notes queries still read it under two
  // keys of their own.
  const reviews =
    remoteNumber === undefined
      ? undefined
      : () =>
          reads.share(
            `${EXTERNAL_REVIEWS_READ}${event.repoPath}:${remoteNumber}`,
            () =>
              forgePrExternalReviews(event.repoPath, remoteNumber, "origin"),
          );
  // Resolve external + own + (when not event-carried) reviewer-notes context and
  // the description in parallel — best-effort remote harvests; the notes and
  // description arms share one PR read.
  const [external, own, resolvedNotes, fetchedBody]: [
    ExternalContext,
    OwnCommentsContext,
    ReviewerNotesContext,
    ReviewBodyFetch | undefined,
  ] = isRemotePr
    ? await Promise.all([
        resolveExternalContext(
          event.repoPath,
          "remote",
          targetRef(event),
          event.headSha || snapshot.head,
          false,
          provider,
          { budgetChars: budgetProfile.externalCharBudget, reviews },
        ),
        resolveOwnCommentsContext(
          event.repoPath,
          "origin",
          "remote",
          targetRef(event),
          provider,
          {
            distill: true,
            signal,
            ownBudgetChars: budgetProfile.ownCharBudget,
            reviews,
          },
        ),
        // Skip the fetch when the event already carries the notes.
        eventNotes || remoteNumber === undefined
          ? Promise.resolve({})
          : resolveReviewerNotesContext(
              event.repoPath,
              remoteNumber,
              prView,
              reviews,
            ),
        bodyFetchFrom(prView, needsBody),
      ])
    : [{}, {}, {}, undefined];
  const [docs, repoInstructions] = await repoContext;
  if (signal.aborted) return null;

  // Event-carried notes never take `reviewNotesIncomplete`: that caveat describes the
  // resolved read, not the event payload, so it must not ride along when the event wins.
  const notes: ReviewerNotesContext = eventNotes ?? resolvedNotes;

  // Commit reviews have no description: an empty body with no state omits the
  // section.
  const description =
    event.kind === "commit"
      ? { body: "", bodyState: undefined }
      : reviewBody(event.body, fetchedBody);

  // The commit a CLI run that reads the repository reads its files at: the
  // snapshot's, so the workspace holds the commit the diff was read at. Never
  // written back to the event, so a replayed event reads again; a run without
  // one stops in the stream.
  const cliHeadSha = snapshot.head;
  // What the agentic run can do, from the same capability tables the interactive
  // review reads. An automated run attaches no MCP tools and no HTTP tool loop.
  const kind = providerKind(ai.provider);
  const agentic = agenticRun
    ? {
        filesOnDisk: Boolean(kind && cliHeadSha && FILES_ON_DISK[kind]),
        readsRepoByPath: Boolean(
          kind && cliHeadSha && READS_REPO_BY_PATH[kind],
        ),
        mcpTools: false,
        httpTools: false,
        prNumber: remoteNumber === undefined ? undefined : String(remoteNumber),
      }
    : undefined;

  const { system, prompt } = buildReviewPrompt(
    {
      title: event.title,
      body: description.body,
      bodyState: description.bodyState,
      commitSubjects: event.kind === "commit" ? [] : event.commitSubjects,
      commitsUnknown:
        event.kind === "commit" ? undefined : event.commitsUnknown,
      diffText: filtered.text,
      diffTruncated: diff.truncated,
      filesUnknown: diff.filesUnknown,
      files: filtered.files.map((f) => ({
        path: f.path,
        added: f.added,
        deleted: f.deleted,
        isBinary: f.isBinary,
      })),
      excludedFiles: filtered.excludedFiles,
      unreadableFiles: unreadableNameCount(filtered),
      provider,
      budgetProfile,
      repoInstructions,
      // Both instruction sources, exactly as every sibling prompt takes them.
      globalInstructions: appSettings.globalInstructions,
      ...prior,
      ...own,
      ...external,
      ...notes,
      ...docs,
      agentic,
    },
    mode,
  );

  // CLI providers (claude-cli/codex-cli) run as a subprocess, not the AI SDK —
  // route them the same way the interactive review does.
  if (isCliProvider(ai.provider)) {
    let thoughts = "";
    const { notices } = progress;
    await runCliStream({
      ai,
      system,
      prompt,
      repoPath: event.repoPath,
      // Read the reviewed commit / PR-head's files in a worktree, not whatever
      // branch happens to be checked out.
      headSha: cliHeadSha,
      requireHead: true,
      // The user's Review-timeout override (null = the backend's tier defaults).
      timeoutSecs: reviewTimeoutSecs(appSettings.reviewTimeout),
      timeoutConfigurable: true,
      // The user's Review-effort override ("" = the CLI's own default; always ""
      // for Codex, which the setting doesn't drive).
      effort: reviewEffortLevel(ai.provider, appSettings.reviewEffort),
      // Sunk into the caller-owned `progress` rather than a local: a timed-out run
      // rejects, so a local would be unreachable exactly when the text matters most.
      // runCliStream replaces with the agent's final answer on done; the last
      // setText carries that clean review body (narration is peeled into onThoughts).
      setText: (t) => {
        progress.text = t;
      },
      setStatus: () => undefined,
      registerId: onCliId,
      onThoughts: (t) => {
        thoughts = t;
      },
      onTimedOut: () => {
        progress.timedOut = true;
      },
      isCancelled: () => signal.aborted,
      // Distinct sentences, as the review panel keeps them.
      onNotice: (n) => {
        if (!notices.includes(n)) notices.push(n);
      },
    });
    return { text: progress.text, thoughts, notices };
  }

  const [client] = await Promise.all([
    createAiClient(ai),
    foldersKnown(event.repoPath),
  ]);
  if (signal.aborted) return null;
  let buffer = "";
  for await (const chunk of client.stream({
    system,
    prompt,
    abortSignal: signal,
    // CLI providers are routed above (the `isCliProvider` branch); carry repoPath
    // here regardless so every stream call is uniform (ignored by HTTP providers).
    repoPath: event.repoPath,
    rejectRefusal: true,
  })) {
    buffer += chunk;
  }
  // The plain HTTP text path has no tool narration and no notices.
  return {
    text: createRunCleaner(event.repoPath)(buffer),
    thoughts: "",
    notices: [],
  };
}

/** Delivers one finished review to wherever its event's output belongs. `resultId` is
 *  the stored result's id for a COMMIT event, the only arm whose output has a record
 *  to point at. `delivered` is false only when the output landed nowhere (a local PR
 *  deleted mid-run), so the history record is never stamped posted for it. A remote
 *  PR's `remoteRef` is read by the caller at run start. */
async function deliver(
  event: AutomationEvent,
  mode: ReviewMode,
  body: string,
  rawText: string,
  remoteRef: string | undefined,
  /** The run's distinct warning sentences: any turns every arm's toast, inbox row
   *  and OS notification to a warning saying it was posted with warnings. */
  notices: readonly string[],
  /** The repository's identity as the pass began, for a pull request's inbox row;
   *  absent for a commit event or an unanswered read. */
  repoId: string | undefined,
): Promise<{ resultId?: string; delivered: boolean }> {
  const label = modeLabel(mode);
  const warned = notices.length > 0;
  const withWarnings = warned ? " with warnings" : "";
  const tone = warned ? "warning" : "success";
  const announce = (...args: Parameters<typeof toast.success>) =>
    warned ? toast.warning(...args) : toast.success(...args);

  if (event.kind === "commit") {
    // Commits have no comment surface — the results store is this review's only
    // home, so the record is persisted before the toast and the inbox row that
    // both point at it.
    const result: AutomationRunResult = {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      repoPath: event.repoPath,
      subject: event.title,
      mode,
      text: rawText,
      createdAt: new Date().toISOString(),
      hash: event.hash,
      ...(warned ? { notices: [...notices] } : {}),
    };
    // The session insert is synchronous; only the durable write is awaited, and a
    // store failure must never break delivery (the toast still opens the result).
    await useAutomationResults
      .getState()
      .add(result)
      .catch(() => undefined);
    announce(`AI ${label} of ${event.hash.slice(0, 7)} ready${withWarnings}`, {
      duration: 15_000,
      action: {
        label: "View",
        onClick: (event: { currentTarget: HTMLElement }) => {
          // Blurred first, as errorToastAction does: sonner's focus restore
          // then runs before the viewer opens instead of pulling focus out.
          event.currentTarget.blur();
          useAutomationResults.getState().setOpen(result.id);
        },
      },
    });
    emitNotification({
      source: "automations",
      row: {
        kind: "review-ready",
        tone,
        title: `AI ${label} of ${event.hash.slice(0, 7)} ready${withWarnings}`,
        subtitle: event.title,
        repoPath: event.repoPath,
        repoName: repoNameFromPath(event.repoPath),
        target: { type: "automation-result", id: result.id },
        dedupeKey: `automation-review:${event.repoPath}:commit:${event.hash}:${mode}`,
      },
      os: {
        title: `AI ${label} ready${withWarnings}`,
        body: `${event.hash.slice(0, 7)} — ${event.title}`,
        focus: "unfocused",
      },
    });
    return { resultId: result.id, delivered: true };
  }

  if (event.target.type === "remote") {
    // Origin-pinned: the poller is origin-scoped, so automation posts to the fork's own
    // PRs; an upstream lens is a follow-up.
    await forgePrComment(
      event.repoPath,
      event.target.number,
      body,
      true,
      "origin",
    );
    // Narrow to this PR's own key family (detail/reactions/timeline/review-threads) rather
    // than the whole-repo subtree, scoped to the origin lens. The list rows and their
    // review-state map ride along per usePrReviewState's co-invalidation contract
    // (prs.ts), unawaited so the multi-page review-state walk never delays the toast.
    for (const queryKey of [
      [...repoKeys.prList(event.repoPath), "origin"],
      [...repoKeys.prReviewState(event.repoPath), "origin"],
    ]) {
      void queryClient.invalidateQueries({ queryKey });
    }
    await queryClient.invalidateQueries({
      queryKey: ["repo", event.repoPath, "pr", "origin", event.target.number],
    });
    const prNumber = event.target.number;
    const ref = remoteRef ?? cachedPrRef(event.repoPath, prNumber);
    announce(`AI ${label} posted on ${ref}${withWarnings}`);
    emitNotification({
      source: "automations",
      row: {
        kind: "review-posted",
        tone,
        title: `AI ${label} posted on ${ref}${withWarnings}`,
        subtitle: `"${event.title}"`,
        repoPath: event.repoPath,
        repoName: repoNameFromPath(event.repoPath),
        repoId,
        // The lens rides both the target and the dedupe key: a fork's origin and
        // upstream PRs share a number, and automations are origin-pinned.
        target: {
          type: "pr",
          kind: "remote",
          ref: String(prNumber),
          lens: "origin",
        },
        dedupeKey: `automation-review:${event.repoPath}:remote:origin:${prNumber}:${mode}`,
      },
      os: {
        title: `AI ${label} posted on ${ref}${withWarnings}`,
        body: event.title,
        focus: "unfocused",
      },
    });
    return { delivered: true };
  }

  // Hoisted: the narrowing to the local target doesn't flow into closures.
  const targetId = event.target.id;
  const prs = await listLocalPrs(event.repoPath);
  const pr = prs.find((p) => p.id === targetId);
  if (!pr) {
    toast.error(`AI ${label} finished, but the local PR no longer exists.`);
    return { delivered: false };
  }
  await updateLocalPr(event.repoPath, targetId, (cur) => ({
    ...cur,
    comments: [
      ...cur.comments,
      {
        id: crypto.randomUUID(),
        body,
        createdAt: new Date().toISOString(),
        author: "GitDesktop",
      },
    ],
  }));
  await queryClient.invalidateQueries({
    queryKey: ["local-prs", event.repoPath],
  });
  announce(`AI ${label} added to "${pr.title}"${withWarnings}`);
  emitNotification({
    source: "automations",
    row: {
      kind: "review-posted",
      tone,
      title: `AI ${label} added to "${pr.title}"${withWarnings}`,
      repoPath: event.repoPath,
      repoName: repoNameFromPath(event.repoPath),
      repoId,
      target: { type: "pr", kind: "local", ref: targetId, lens: "origin" },
      dedupeKey: `automation-review:${event.repoPath}:local:origin:${targetId}:${mode}`,
    },
    os: {
      title: `AI ${label} finished${withWarnings}`,
      body: `Local PR "${pr.title}"`,
      focus: "unfocused",
    },
  });
  return { delivered: true };
}

/**
 * Persists an automated PR review into the keyed history store (same shape + key the
 * interactive path uses), so the next review of that PR + mode builds on it. Keyed by
 * `(lens, kind, ref, mode)`; `text` is the raw findings, not the comment-wrapped
 * body. `thoughts` is display-only narration, never fed forward.
 */
async function persistReviewHistory(
  event: PrAutomationEvent,
  mode: ReviewMode,
  text: string,
  model: string,
  thoughts: string,
  /** The run's wall-clock start — persisted so history shows a real duration. */
  startedAtMs: number,
  /** deliver() actually posted the comment — only then is the record stamped
   *  posted, so its history row never claims a comment that didn't land. */
  delivered: boolean,
  /** The run's distinct warning sentences; omitted from the record when none. */
  notices: readonly string[],
  /** The head the run read when the event carried none; an event head wins. */
  readHead: string | undefined,
): Promise<void> {
  if (!text.trim()) return;
  const kind = event.target.type;
  const ref = targetRef(event);
  const now = Date.now();
  await saveReview(event.repoPath, {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    kind,
    ref,
    // Origin-pinned like the rest of this path — the poller is origin-scoped.
    lens: "origin",
    mode,
    model,
    title: event.title,
    text,
    ...(thoughts.trim() ? { thoughts } : {}),
    headSha: event.headSha || readHead || "",
    startedAt: startedAtMs,
    finishedAt: now,
    ...(delivered ? { postedAt: now } : {}),
    ...(notices.length > 0 ? { notices: [...notices] } : {}),
  });
  await queryClient.invalidateQueries({
    queryKey: reviewHistoryKey(event.repoPath, "origin", kind, ref),
  });
}

/**
 * Persists the output a TIMED-OUT automated review left behind, as a partial record
 * (`phase: "error"`) — the failure-path sibling of {@link persistReviewHistory}. Callers
 * must gate on the timeout arm: any other failure's accumulated text may be a provider
 * error message rather than review output, so `timedOut` is true by construction here.
 * A partial is invisible to every "previous review" read, so it neither feeds the next
 * run's context nor marks this head covered for the pr-sync gate. Both query keys are
 * invalidated — the partial key is the one the panel's restored output reads.
 */
async function persistPartialReviewHistory(
  event: PrAutomationEvent,
  mode: ReviewMode,
  text: string,
  model: string,
  /** The failure reason shown with the kept output. */
  error: string,
  startedAtMs: number,
  /** The run's distinct warning sentences; omitted from the record when none. */
  notices: readonly string[],
  /** The head the run read when the event carried none; an event head wins. */
  readHead: string | undefined,
): Promise<void> {
  if (!text.trim()) return;
  const kind = event.target.type;
  const ref = targetRef(event);
  await saveReview(event.repoPath, {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    kind,
    ref,
    // Origin-pinned like the rest of this path — the poller is origin-scoped.
    lens: "origin",
    mode,
    model,
    title: event.title,
    text,
    phase: "error",
    error,
    timedOut: true,
    headSha: event.headSha || readHead || "",
    startedAt: startedAtMs,
    finishedAt: Date.now(),
    ...(notices.length > 0 ? { notices: [...notices] } : {}),
  });
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: reviewHistoryKey(event.repoPath, "origin", kind, ref),
    }),
    queryClient.invalidateQueries({
      queryKey: reviewPartialKey(event.repoPath, "origin", kind, ref),
    }),
  ]);
}
