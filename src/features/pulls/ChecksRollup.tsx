import {
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  CaretDownIcon,
  CaretRightIcon,
  CheckCircleIcon,
  CircleIcon,
  MinusCircleIcon,
  PlayIcon,
  WarningIcon,
  XCircleIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type Dispatch,
  type KeyboardEvent,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { landFocus } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { RunDuration } from "@/components/elapsed-time";
import { LogBlock } from "@/components/LogBlock";
import { useRelativeNow } from "@/components/relative-time";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import {
  checksRerunOffer,
  isPipelineProvider,
  jobRerunOffer,
  RERUN_TITLES,
  rerunSuccessMessage,
  rerunWindowReason,
  StatusIcon,
  statusLabel,
} from "@/features/actions/status";
import { DegradedListNotice } from "@/features/conversations/ConversationListPanel";
import {
  sectionReadNotice,
  unknownListNotice,
} from "@/features/conversations/remote-section-state";
import { clipTitle } from "@/lib/clip-title";
import { presentError } from "@/lib/error-summary";
import { focusIsLost } from "@/lib/focus-lost";
import {
  forgeFeatureReady,
  pendingJobState,
  pendingRunState,
  repoKeys,
  rerunFamilyState,
  useApproveWorkflowRun,
  useForgeStatus,
  usePendingRunWrites,
  useRepoWriteAccess,
  writeAccessReason,
} from "@/lib/git/queries";
import type { ForgeProvider, PrCheckOut } from "@/lib/git/types";
import {
  isRunActive,
  type RunJob,
  useHeadRuns,
  useJobLogs,
  useRerunJob,
  useRerunRun,
  useRunDetail,
  useRunFailedLogs,
  useRunJobs,
} from "@/lib/github/actions";
import type { PollRun } from "@/lib/github/run-poll";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import {
  ACT_PENDING_REASON,
  isOfflineNow,
  pendingWriteReason,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { PR_NOUN } from "@/lib/pulls/pr-state";
import { useRepoLens } from "@/lib/repo-lens/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { formatDurationBetween } from "@/lib/time";
import { toastError } from "@/lib/toast";
import { useLatestRef } from "@/lib/use-latest-ref";
import { cn } from "@/lib/utils";
import { checkPresentation, isOutstanding } from "./check-presentation";
import {
  type RecheckState,
  recheckIdentities,
  reconcileRecheck,
} from "./check-recheck";
import {
  type JobRerunCandidate,
  rerunnableJobs,
  rerunnableRuns,
  rerunSignatures,
  stillLatchedRunIds,
} from "./checks-rerun";
import { PR_SWITCH_LOADING_REASON } from "./PrMergeabilityBanner";
import { watchRoutes } from "./watch-routes";

/** The one wording for releasing a held workflow run — this strip and the Actions
 *  run view both ask through it, so the two prompts can't drift apart. It lives
 *  here rather than in RunDetailView so sharing it can't pull that view's
 *  AI debug subtree into the pull-request surface. */
export const APPROVE_RUN_CONFIRM = {
  title: "Approve and run workflows?",
  body: "This runs the contributor's workflow code in this repository's CI.",
  confirmLabel: "Approve and run",
  // Approving starts the contributor's code, so it holds offline rather than
  // park and run it whenever the connection returns.
  holdOffline: true,
} as const;

/** How long a started re-run waits before re-reading the PR's checks. The
 *  mutation's own invalidation races the forge's attempt transition and can cache
 *  an EMPTY rollup, and PR details refetch on focus only — so without this second
 *  pass the checks section stays blank until the window is focused again. */
const CHECKS_REPAIR_DELAY_MS = 4500;

/** A GitHub Actions check that hasn't finished: a parsed run id, GitHub, no
 *  `completedAt`, AND a still-pending status. The bucket check guards a
 *  StatusContext whose `targetUrl` coincidentally parses as an Actions-run URL but
 *  is already SUCCESS/FAILURE with no timestamps — without it such a check reads as
 *  "running". GitLab checks carry run/job ids too but have no steps, so gating on
 *  the provider avoids wasted `forge_ci_run_view` spawns. */
function isRunningActionsCheck(
  check: PrCheckOut,
  provider: ForgeProvider,
): boolean {
  return (
    provider === "github" &&
    Boolean(check.runId) &&
    !check.completedAt &&
    checkPresentation(check.status, provider).bucket === "pending"
  );
}

/** Whether a check is a required context the base branch is still waiting on while
 *  reading as a finished, neutral result — a cancelled or stale run. Genuinely
 *  skipped or neutral runs satisfy GitHub, and failed or pending ones already carry
 *  their own presentation, so this composition is the only one that needs flagging.
 *  A cancelled run beside a later green run of the same name leaves its context met,
 *  so the name is absent from the unmet list and the row stays quiet. Same-named rows
 *  reach here by several routes, among them other workflows or trigger events and, on
 *  GitHub, re-runs the backend's best-effort collapse could not key. */
function needsRequiredAttention(
  check: PrCheckOut,
  checks: PrCheckOut[],
  provider: ForgeProvider,
  unmetRequiredContexts: string[],
): boolean {
  if (
    !unmetRequiredContexts.includes(check.name) ||
    checkPresentation(check.status, provider).bucket !== "skipped" ||
    !isOutstanding(check, provider)
  ) {
    return false;
  }
  // The unmet list names a context, but a failed or still-running run of that name
  // is what the merge is actually waiting on, and it already shows that visibly —
  // so this cancelled or stale one stays quiet beside it. No self-exclusion needed:
  // the check reaching here is in the skipped bucket.
  return !checks.some((other) => {
    if (other.name !== check.name) return false;
    const { bucket } = checkPresentation(other.status, provider);
    return bucket === "failed" || bucket === "pending";
  });
}

/** The run's job for a check: by job id first (the reliable key), falling back to
 *  matching the job name when the check carries no job id. */
function jobForCheck(
  check: PrCheckOut,
  jobs: RunJob[] | undefined,
): RunJob | undefined {
  if (!jobs) return undefined;
  if (check.jobId) {
    const byId = jobs.find((j) => j.id === check.jobId);
    if (byId) return byId;
  }
  return jobs.find((j) => j.name === check.name);
}

/** The step a running job is currently executing (first `in_progress` step), or
 *  null when none has started yet (still "queued"). */
function currentStep(job: RunJob | undefined) {
  return job?.steps.find((s) => s.status === "in_progress") ?? null;
}

/** A GitHub-Actions check's inline log tail (Skeleton → log tail), matching
 *  RunDetailView's `<pre>` idiom. Only mounted while the row is expanded, so the
 *  query fires lazily; the `enabled` gate carries the row-expanded state. */
function CheckLogTail({
  repoPath,
  check,
}: {
  repoPath: string;
  check: PrCheckOut;
}) {
  // A job id gets the per-job log; a run without a job id falls back to the
  // run-wide failed-step logs (same as the Actions panel's failed-logs view).
  // Ids stay *strings* the whole way — they can exceed JS's safe-integer range,
  // so the Actions log path (hooks → forge_ci_*_logs commands) threads them as
  // strings end-to-end rather than narrowing through Number().
  const jobId = check.jobId || null;
  const runId = check.runId || null;
  const jobLogs = useJobLogs(
    repoPath,
    jobId !== null ? { id: jobId } : null,
    true,
  );
  const runLogs = useRunFailedLogs(repoPath, runId, jobId === null);
  const logs = jobId !== null ? jobLogs : runLogs;

  // gh's own reason (no access, logs expired) is what tells a permanent failure
  // from one a Retry can fix.
  const reason = logs.error ? presentError(logs.error).summary : "";
  // A log is one block, so "rows" is whether it has any text to show.
  let rowCount: number | undefined;
  if (logs.data !== undefined) rowCount = logs.data === "" ? 0 : 1;
  // With nothing loaded the notice stands in for the tail; loaded text stays
  // drawn through a failed or parked refresh, under a line saying which.
  const notice = sectionReadNotice({
    noun: "logs",
    loadFailed: reason
      ? `Couldn't load logs: ${reason}`
      : "Couldn't load logs.",
    rowCount,
    isError: logs.isError,
    isPaused: logs.isPaused,
    isFetching: logs.isFetching,
  });
  // The notice stays mounted across every arm: a Retry resets a never-loaded
  // read to pending, and its wrapper is where focus lands when the skeleton
  // swaps the button out. The row header carries the one "Open full run".
  return (
    <div className="mt-1.5">
      <DegradedListNotice
        noun="logs"
        degraded={notice !== null}
        message={notice?.message}
        retryLabel={notice?.retryLabel}
        onRetry={notice?.retry ? () => void logs.refetch() : undefined}
        className="px-0 pb-1"
      />
      {logs.data === undefined ? (
        logs.isPending &&
        !logs.isPaused && (
          <div className="space-y-1.5">
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-11/12" />
            <Skeleton className="h-3 w-4/5" />
          </div>
        )
      ) : (
        <LogBlock text={logs.data} maxHeightClass="max-h-72" />
      )}
    </div>
  );
}

/** The live step checklist for a running GitHub Actions check: one compact row
 *  per step (status glyph + name + duration), shown in the expanded panel instead
 *  of the (mid-run useless) log tail. Real rows render as data arrives — no spinner. */
function RunSteps({ job }: { job: RunJob }) {
  return (
    <div className="mt-1.5 space-y-0.5">
      {job.steps.map((step) => {
        const running = step.status === "in_progress" && !!step.startedAt;
        const since = new Date(step.startedAt).getTime();
        const elapsed = formatDurationBetween(step.startedAt, step.completedAt);
        return (
          <div
            key={step.number}
            className="flex items-center gap-2 text-[11px]"
          >
            {/* The step's state is shape + color alone in the icon, so a
                wrapping role="img" names it (aria-label is not valid, nor
                reliably announced, on a bare `<svg>`). No `title` — announced,
                not hovered, so the row's only tooltip stays the clipped step
                name. StatusIcon takes no aria props; the role prunes its svg
                regardless. */}
            <span
              role="img"
              aria-label={statusLabel(step.status, step.conclusion)}
              className="flex shrink-0 items-center"
            >
              <StatusIcon
                status={step.status}
                conclusion={step.conclusion}
                className="size-3.5"
              />
            </span>
            <span
              className="min-w-0 flex-1 truncate"
              onMouseEnter={clipTitle(step.name)}
            >
              {step.name}
            </span>
            <RunDuration
              running={running}
              since={since}
              elapsed={elapsed}
              className="shrink-0 text-muted-foreground"
            />
          </div>
        );
      })}
    </div>
  );
}

/** One check row: state icon + name + duration + trailing affordance. GitHub
 *  Actions checks (a parsed run id) peek their log inline; external checks link
 *  out; URL-less checks show just name + status. A running Actions check surfaces
 *  its current step inline and its live step checklist when expanded. */
function CheckRow({
  repoPath,
  check,
  provider,
  rowId,
  runJob,
  isRunning,
  requiredAttention,
  jobRerun,
  jobRerunBusy,
  jobRerunDisabled,
  jobRerunReason,
  onJobRerun,
}: {
  repoPath: string;
  check: PrCheckOut;
  /** The repo's forge provider — only the status label branches on it. */
  provider: ForgeProvider;
  /** Unique row identity (the sorted index) for `data-row` + roving focus —
   *  GitHub allows two checks with the same `name`, so name can't be the id. */
  rowId: string;
  /** The resolved run job for a running Actions check; undefined until run detail
   *  resolves, or for a non-running / non-Actions check. */
  runJob: RunJob | undefined;
  /** Whether this is a still-running GitHub Actions check (drives the inline
   *  current-step peek + the expanded step checklist). */
  isRunning: boolean;
  /** Whether this row is an unmet required context that reads as finished — it
   *  earns a "required" word beside the name. The status presentation stays as it
   *  is: the run really was cancelled, and only the requirement is extra. */
  requiredAttention: boolean;
  /** The per-job re-run this row offers, already worded by the provider, or null
   *  when the parent's derivation didn't make this row a candidate. */
  jobRerun: {
    compactLabel: string;
    title: string;
    ariaLabel: string;
  } | null;
  /** Whether the re-run mutation is running for THIS row's job, which shows the
   *  spinner; a parked one holds by its reason alone. */
  jobRerunBusy: boolean;
  /** Whether anything holds the button: a read-only viewer, a write probe still
   *  answering, a re-run of this job or its run in flight from any surface, or
   *  another row's (the handler serializes, so an enabled-looking sibling would
   *  click into a no-op), or a run past GitHub's re-run window. */
  jobRerunDisabled: boolean;
  jobRerunReason: string | undefined;
  /** Takes the button element: the parent reads whether it held focus before its
   *  first await, so it can hand focus on only when the click would lose it. */
  onJobRerun?: (buttonEl: HTMLElement) => void;
}) {
  const { tone, Icon, label } = checkPresentation(check.status, provider);
  // The live counter is gated on `isRunning`, never on `check.completedAt`: that
  // field rides usePrDetails (focus-only refetch), so a finished check keeps it
  // empty and the counter would climb forever in a focused window. `isRunning`
  // folds in the polled run reads (the head list's run row, else the run job),
  // the only authorities that say a check stopped.
  const runningSince =
    isRunning && check.startedAt ? new Date(check.startedAt).getTime() : null;
  const elapsed = formatDurationBetween(check.startedAt, check.completedAt);
  // "Actions check" = a details URL we parsed a run id out of. A job id peeks
  // one job's log; a run id without a job falls back to the run's failed logs.
  const isActionsCheck = Boolean(check.runId);
  const [logsOpen, setLogsOpen] = useState(false);

  // Running Actions check: the current step's name, shown inline after the check
  // name. `undefined` while run detail hasn't resolved (render nothing — no jump);
  // "queued" once resolved but no step is in progress yet.
  const stepPeek = isRunning
    ? runJob
      ? (currentStep(runJob)?.name ?? "queued")
      : undefined
    : undefined;

  const name = (
    <span
      className={cn(
        "min-w-0 flex-1 truncate font-medium",
        requiredAttention && "@max-[28rem]/checks-list:flex-none",
      )}
      onMouseEnter={clipTitle(check.name)}
    >
      {check.name}
    </span>
  );

  // The row's shared inner content — inside a focusable button for interactive
  // rows, a plain div for a URL-less check.
  const inner = (
    <>
      {isActionsCheck &&
        (logsOpen ? (
          <CaretDownIcon className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <CaretRightIcon className="size-3 shrink-0 text-muted-foreground" />
        ))}
      {/* The state word rides a wrapping span: aria-label is not valid (nor
          reliably announced) on a bare `<svg>`. No `title` — a tooltip here would
          shadow the row's own ("Open this check" / the clipped check name). */}
      <span
        role="img"
        aria-label={label}
        className="flex shrink-0 items-center"
      >
        <Icon className={cn("size-3.5", tone)} weight="fill" aria-hidden />
      </span>
      {requiredAttention ? (
        // In a narrow list the word stacks under the name, which it would
        // otherwise squeeze to nothing.
        <span className="flex min-w-0 flex-1 items-center gap-2 @max-[28rem]/checks-list:flex-col @max-[28rem]/checks-list:items-stretch @max-[28rem]/checks-list:gap-0">
          {name}
          {/* Visible text, not a tone: the row keeps its muted cancelled glyph,
              and this word is what says the merge is still waiting on the check. */}
          <span className="shrink-0 text-muted-foreground">· required</span>
        </span>
      ) : (
        name
      )}
      {stepPeek !== undefined && (
        // The running check's current step, after the name — muted + truncated so
        // a long step name can't push the row wide (name keeps its flex share).
        // In a narrow list it collapses in flow, so the row's accessible name
        // keeps it.
        <span
          className="min-w-0 max-w-[45%] shrink truncate text-muted-foreground @max-[28rem]/checks-list:-me-2 @max-[28rem]/checks-list:size-0"
          onMouseEnter={clipTitle(stepPeek)}
        >
          · {stepPeek}
        </span>
      )}
      <RunDuration
        running={runningSince !== null}
        since={runningSince}
        elapsed={elapsed}
        className="shrink-0 text-[11px] text-muted-foreground"
      />
    </>
  );

  return (
    <div className="border-b last:border-b-0">
      {/* `relative` holds the trailing buttons' sr-only text inside the row. */}
      <div className="relative flex items-center hover:bg-muted/60">
        {isActionsCheck ? (
          // The whole header is the disclosure (mirrors RunDetailView's JobRow):
          // Enter/Space or click toggles the inline log; arrow-nav focuses it.
          <button
            type="button"
            data-row={rowId}
            onClick={() => setLogsOpen((v) => !v)}
            aria-expanded={logsOpen}
            className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left text-xs"
          >
            {inner}
          </button>
        ) : check.detailsUrl ? (
          // An external check: the whole row opens its details URL.
          <button
            type="button"
            data-row={rowId}
            onClick={() =>
              check.detailsUrl && openExternalUrl(check.detailsUrl)
            }
            title="Open this check"
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs"
          >
            {inner}
            <ArrowSquareOutIcon className="size-3 shrink-0 text-muted-foreground" />
          </button>
        ) : (
          // No details URL: just icon + name + status, nothing to activate.
          <div
            data-row={rowId}
            className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-xs"
          >
            {inner}
          </div>
        )}
        {jobRerun && (
          // A trailing sibling of the row button, like "Open full run": always
          // visible, Tab-reachable, and deliberately without `data-row` so the
          // arrow-key nav keeps stepping row to row.
          <DisabledReasonButton
            variant="ghost"
            size="xs"
            wrapperClassName="mr-2 @max-[28rem]/checks-list:mr-1"
            className="text-muted-foreground @max-[28rem]/checks-list:pr-1.5"
            disabled={jobRerunBusy || jobRerunDisabled}
            reason={jobRerunReason}
            title={jobRerun.title}
            // The accessible name adds the check to the visible label and keeps
            // that label inside it (WCAG 2.5.3).
            aria-label={jobRerun.ariaLabel}
            onClick={(e) => onJobRerun?.(e.currentTarget)}
          >
            {jobRerunBusy ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <ArrowClockwiseIcon data-icon="inline-start" />
            )}
            <span className="@max-[28rem]/checks-list:sr-only">
              {jobRerun.compactLabel}
            </span>
          </DisabledReasonButton>
        )}
        {isActionsCheck && check.detailsUrl && (
          <button
            type="button"
            onClick={() =>
              check.detailsUrl && openExternalUrl(check.detailsUrl)
            }
            title="Open the full run"
            className="mr-2 inline-flex shrink-0 cursor-pointer items-center gap-1 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline @max-[28rem]/checks-list:mr-1 @max-[28rem]/checks-list:size-6 @max-[28rem]/checks-list:justify-center"
          >
            <ArrowSquareOutIcon className="size-3" />
            <span className="@max-[28rem]/checks-list:sr-only">
              Open full run
            </span>
          </button>
        )}
      </div>
      {isActionsCheck && logsOpen && (
        <div className="px-3 pb-2 pl-10">
          {/* A running check shows its live step checklist (logs are useless
              mid-run); everything else falls back to the log tail. */}
          {isRunning && runJob && runJob.steps.length > 0 ? (
            <RunSteps job={runJob} />
          ) : (
            <CheckLogTail repoPath={repoPath} check={check} />
          )}
        </div>
      )}
    </div>
  );
}

/** Headless per-run fetcher: one `useRunDetail` query for a watched run, lifting
 *  its jobs to the parent so each row resolves its own job (React Query dedupes
 *  by run-id key, so N rows sharing a run cost one fetch). Mounted per
 *  `mountedWatchIds` — the user's own re-runs always, plus every watched run
 *  while the rollup is open. On GitHub with a known head sha it mounts only for
 *  runs an answered, healthy head list doesn't carry, and none while that poll
 *  is pending or failed; with no known head sha every watched run mounts.
 *  Refetches on the run-age ladder while the run stays active. */
function RunDetailFetcher({
  repoPath,
  runId,
  setJobs,
}: {
  repoPath: string;
  runId: string;
  /** The parent's `setJobsByRun` state updater (stable across renders). */
  setJobs: Dispatch<SetStateAction<Record<string, RunJob[]>>>;
}) {
  const detail = useRunDetail(repoPath, runId, true);
  const jobs = detail.data?.jobs;
  useEffect(() => {
    if (jobs) setJobs((prev) => ({ ...prev, [runId]: jobs }));
  }, [jobs, runId, setJobs]);
  return null;
}

/** Headless jobs fetcher for a running GitHub run the head poll answers for,
 *  mounted only while the rollup is open: the step peek, the step checklist and
 *  the row's live flag are the jobs' only readers, so a collapsed rollup reads
 *  none. `run` is the run's head-list row, which sets the poll's ladder tier. */
function RunJobsFetcher({
  repoPath,
  runId,
  run,
  setJobs,
}: {
  repoPath: string;
  runId: string;
  run: PollRun;
  /** The parent's `setJobsByRun` state updater (stable across renders). */
  setJobs: Dispatch<SetStateAction<Record<string, RunJob[]>>>;
}) {
  const jobsRead = useRunJobs(repoPath, runId, true, run);
  const jobs = jobsRead.data;
  useEffect(() => {
    if (jobs) setJobs((prev) => ({ ...prev, [runId]: jobs }));
  }, [jobs, runId, setJobs]);
  return null;
}

/**
 * The PR's CI checks as a disclosure rollup: a summary line
 * (`✓ N passed · ✕ M failed · ● K pending` — each count with its own icon + word, so
 * meaning is never color-alone) expanding to a keyboard-navigable, height-capped
 * list with failures first. Checks with a fetchable run/job (GitHub Actions, GitLab
 * pipeline jobs) peek their log inline; external checks (Bitbucket build statuses,
 * etc.) link out. Auto-expanded when anything failed, or when a required check was
 * cancelled or went stale. With no checks it shows only a failed-read notice when
 * `checksUnknown` says the list is missing, and over a `checksTruncated` list it
 * says the checks may be incomplete. A known-empty list renders no visible DOM,
 * just its headless completion watchers, which must survive an empty refetch
 * window.
 */
export function ChecksRollup({
  checks,
  checksUnknown,
  checksTruncated,
  detailsPaused,
  onRetryChecks,
  repoPath,
  provider,
  headSha,
  crossRepository,
  stale,
  held = false,
  unmetRequiredContexts = [],
}: {
  checks: PrCheckOut[];
  /** The checks read failed or may be incomplete — never present `checks`
   *  as complete. Empty and not truncated, it is a missing list, not a PR
   *  without checks. */
  checksUnknown: boolean;
  /** The read succeeded but hit a pagination cap (implies `checksUnknown`): the
   *  rows may be partial (an exact-cap list can be complete), and a refetch
   *  returns the same list. */
  checksTruncated: boolean;
  /** The details read is parked offline: its refetch resumes on reconnect, so
   *  the failed-read notice says so instead of offering Retry. */
  detailsPaused: boolean;
  /** Refetches the details read the checks ride. */
  onRetryChecks?: () => void;
  repoPath: string;
  /** The repo's forge provider — gates the running-Actions live-steps fetch to
   *  GitHub (GitLab checks also carry run/job ids but have no steps). */
  provider: ForgeProvider;
  /** The PR's head commit (`prHeadSha` at the call site), null when unknown.
   *  Only GitHub's completion watch reads it: one runs list for the commit
   *  answers for every watched run. */
  headSha: string | null;
  /** The PR's cross-repository (fork) flag, as the caller reads it off the PR.
   *  Only the approval strip uses it: GitHub holds runs for approval on fork PRs
   *  alone, so the affordance is fork-scoped by design. */
  crossRepository: boolean;
  /** True while the details are another PR's placeholder — withdraws every
   *  mutating affordance in the rollup, which would otherwise act on a PR the
   *  user never opened. A render gate: never pass a value that flips for one
   *  render (a lagging selection), or the offers flicker. */
  stale: boolean;
  /** The rendered PR isn't the one the actions would address right now: the
   *  host holds it on screen while the selected one loads, or the host's
   *  selection is a render ahead of it. The offers stay drawn, so the paint
   *  doesn't change, but every action and palette entry refuses. */
  held?: boolean;
  /** The base branch's required contexts the PR's checks haven't satisfied, exactly
   *  as the caller's blocked-merge join computes them. GitHub blocked-by-rules PRs
   *  only — absent or empty everywhere else, and the rollup never reads the rules
   *  itself. */
  unmetRequiredContexts?: string[];
}) {
  const passed = checks.filter(
    (c) => checkPresentation(c.status, provider).bucket === "passed",
  ).length;
  const failed = checks.filter(
    (c) => checkPresentation(c.status, provider).bucket === "failed",
  ).length;
  const pending = checks.filter(
    (c) => checkPresentation(c.status, provider).bucket === "pending",
  ).length;
  const skipped = checks.filter(
    (c) => checkPresentation(c.status, provider).bucket === "skipped",
  ).length;
  // Required contexts sitting on a cancelled or stale run. Counted apart from the
  // summary segments, which keep stating run results — such a row still counts as
  // skipped there, because that is what the run did. Decided once per render and
  // keyed by the check OBJECT (a `name` isn't unique): the predicate scans the whole
  // list, and the count, the sort comparator, and every row all ask for it.
  const attentionFlags = new Map(
    checks.map((c) => [
      c,
      needsRequiredAttention(c, checks, provider, unmetRequiredContexts),
    ]),
  );
  const attention = checks.filter((c) => attentionFlags.get(c)).length;
  // React identity is content-first: a sorted-index key hands one row's open log to
  // another check when `unmetRequiredContexts` re-ranks, and a `checks`-index key
  // does the same when a refetch rebuilds the array. A `jobId` is per-job unique
  // (`runId` is NOT — every job in a run shares it), so id-bearing rows keep
  // their state across both; only id-less ones fall back to name+index and still
  // remount on a reorder. `data-row` is recomputed per render, so nav identity
  // stays positional even though the row itself moves with its check.
  const orderKey = new Map(
    checks.map((c, i) => [
      c,
      c.jobId ? `job:${c.jobId}` : `name:${c.name}:${i}`,
    ]),
  );

  // Auto-expand on any failure, or on a required check that reads finished but
  // still holds the merge — either way the PR should show it without a click.
  // Otherwise collapsed by default.
  const [open, setOpen] = useState(failed > 0 || attention > 0);
  // The jobs of each watched run, keyed by run id; each row resolves its own job
  // from here. `watchRoutes` decides the source: on GitHub a `RunJobsFetcher`
  // for each running run the head list carries, and a `RunDetailFetcher` for a
  // run it doesn't; elsewhere a `RunDetailFetcher` per watched run. Empty until
  // one of them lands.
  const [jobsByRun, setJobsByRun] = useState<Record<string, RunJob[]>>({});
  // …and re-open when failures FIRST appear after mount: usePrDetails refetches
  // on window focus (no remount), so a PR opened while CI is pending would
  // otherwise stay collapsed when a check later fails. Fire only on the 0→>0
  // transition — never force-open while failing, so a manual collapse sticks.
  const prevFailed = useRef(failed);
  useEffect(() => {
    if (prevFailed.current === 0 && failed > 0) setOpen(true);
    prevFailed.current = failed;
  }, [failed]);
  // Attention gets one auto-open per mount rather than a 0→>0 edge: the unmet list
  // rides a mergeability gate that empties and refills whenever GitHub reports the
  // PR unknown after a push, and an edge would reopen a manual collapse each time.
  const attentionOpened = useRef(attention > 0);
  useEffect(() => {
    if (attention > 0 && !attentionOpened.current) {
      attentionOpened.current = true;
      setOpen(true);
    }
  }, [attention]);

  // The one bucket classifier this component derives from — the re-run offers,
  // the per-job offers, and the run-latch signature all read it, so no consumer
  // can classify a check differently from another.
  const bucketOf = (c: PrCheckOut) =>
    checkPresentation(c.status, provider).bucket;

  const approveRun = useApproveWorkflowRun(repoPath);
  const rerun = useRerunRun(repoPath);
  const rerunJobMutation = useRerunJob(repoPath);
  // Own busy state: each batch spans several sequential mutations, so the
  // mutations' own `isPending` would flicker between them.
  const [approving, setApproving] = useState(false);
  const [rerunning, setRerunning] = useState(false);
  // Runs re-run from this rollup, each against the `rerunSignatures` entry it
  // carried at the time. A latch releases on EVIDENCE OF A NEW
  // ATTEMPT — a changed signature — never on observing a transient: refetches
  // can miss the pending window entirely, and a raced-empty snapshot must not
  // release a run that is in fact still re-running.
  const [recentlyRerun, setRecentlyRerun] = useState<
    ReadonlyMap<string, string>
  >(new Map());
  // The same latch one job down: job id → the completion it carried when it was
  // re-run. Both forges mint a NEW job id per attempt, so an entry here simply
  // orphans once the re-run lands, and dies with the per-PR remount.
  const [recentlyRerunJobs, setRecentlyRerunJobs] = useState<
    ReadonlyMap<string, string>
  >(new Map());
  // Which job is mid-re-run, so only ITS row shows a spinner — a shared boolean
  // would dim every offer on the list.
  const [rerunningJob, setRerunningJob] = useState<string | null>(null);
  // The re-run button unmounts the moment its offer retires, so a keyboard batch
  // started there hands focus to the summary disclosure — stable for as long as
  // any check renders. A refetch returning NO checks leaves only the headless
  // watchers, so focus still falls to `<body>`; the repair pass bounds that.
  const rerunButtonRef = useRef<HTMLButtonElement>(null);
  const summaryRef = useRef<HTMLButtonElement>(null);
  // The pending repair pass — the ref exists only to keep ONE timer, shared by
  // every re-run path.
  // It deliberately outlives this component: an Activity tab hide runs effect
  // cleanups, so cancelling there would drop the repair whenever the user
  // switches tabs inside the window, and the invalidation is global and
  // idempotent whether or not the rollup is still mounted.
  const queryClient = useQueryClient();
  const repairTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The run ids that pass owes an invalidation. It ACCUMULATES rather than
  // replaces: a second re-run inside the window re-arms the shared timer, and
  // without the set the first batch's per-run invalidations would be dropped.
  const repairRunIds = useRef(new Set<string>());
  // PR details refetch on focus only, and the polled run reads below are the one
  // place the rollup learns a run finished before the PR cache does — so a run
  // that settles refreshes the checks once. Keyed on the settle's signature, not
  // on having observed the active transition: like the re-run latch, a
  // mount-refetch can hand back an already-finished NEW attempt, and a run id
  // alone would read that as the settle already reported. Dropping an id that
  // reads active again re-arms it early, belt-and-braces.
  const settledRuns = useRef(new Map<string, string>());
  // The pending-check re-check's progress per check attempt (see `recheckIds`
  // below). A ref, so a collapse or a tab hide only stops its timer and a return
  // resumes from each attempt's first-seen time; a PR switch remounts it empty.
  const recheckState = useRef<RecheckState>(new Map());
  // The parent's re-read of this PR's checks, read when a step fires.
  const retryChecksRef = useLatestRef(onRetryChecks);
  // The blocked runs this rollup can approve. A run GitHub holds before it starts
  // may not reach the check rollup at all — that shape is unverified — so an empty
  // list renders nothing rather than an approval offer with nothing to approve.
  // Ids narrow to number for the mutation's contract; anything unrepresentable is
  // dropped rather than approved wrong.
  const blockedRunIds =
    crossRepository && provider === "github"
      ? [
          ...new Set(
            checks
              .filter(
                (c) => c.status.toUpperCase() === "ACTION_REQUIRED" && c.runId,
              )
              .map((c) => Number(c.runId)),
          ),
        ].filter((id) => Number.isSafeInteger(id))
      : [];

  // The re-run arm asks the forge probe itself rather than the `provider` prop:
  // that prop is a default-to-github guess until the probe answers, and a GitLab
  // MR must never be offered GitHub's wording. `undefined` = still pending.
  const forge = useForgeStatus(repoPath);
  const rerunProvider = forge.isPending ? undefined : forge.data?.provider;
  const canRerun =
    rerunProvider !== undefined &&
    (!isPipelineProvider(rerunProvider) ||
      forgeFeatureReady(forge.data, "ciRerun"));
  const canRerunJob =
    rerunProvider !== undefined &&
    (!isPipelineProvider(rerunProvider) ||
      forgeFeatureReady(forge.data, "ciJobRerun"));

  // The distinct run ids of the still-running GitHub Actions checks — what the
  // GitHub re-run arm subtracts, GitHub refusing a run still in progress. Not
  // open-scoped, and deliberately GitHub-only, like the per-row live-steps UI.
  const runningRunIds = [
    ...new Set(
      checks
        .filter((c) => isRunningActionsCheck(c, provider))
        .map((c) => c.runId as string),
    ),
  ];
  // The runs watched to completion: any provider's pending-bucket check with a
  // run id and no finish time — `isRunningActionsCheck` without its GitHub gate,
  // because the completion watch is provider-symmetric even though the steps UI
  // it feeds is not.
  const watchedRunIds = [
    ...new Set(
      checks
        .filter(
          (c) =>
            Boolean(c.runId) &&
            !c.completedAt &&
            checkPresentation(c.status, provider).bucket === "pending",
        )
        .map((c) => c.runId as string),
    ),
  ];
  // Watchers mount from the LATCH — the user's own action — never from the
  // checks snapshot, which can lag a re-run arbitrarily: a mount waiting for a
  // pending check could miss the attempt entirely. Open additionally watches
  // every running check, for the steps UI and general freshness; collapsed, the
  // latch keys are exactly the set the click consented to poll. Bounded both
  // ways — a settled run parks its own interval, and the latch dies with the
  // per-PR remount; a check still pending over a finished row gets only the
  // bounded re-check below.
  const mountedWatchIds = open
    ? [...new Set([...watchedRunIds, ...recentlyRerun.keys()])]
    : [...recentlyRerun.keys()];
  // GitHub watches through ONE runs list for the PR's head commit instead of a
  // run view per watched run. Routed on the forge probe, not the `provider`
  // prop's default-to-github guess: anything else, a pending probe included,
  // keeps the per-run watchers below.
  const watcherProvider = forge.data?.provider;
  const headRuns = useHeadRuns(
    repoPath,
    headSha,
    watcherProvider === "github" && mountedWatchIds.length > 0,
  );
  const headRunById = new Map(
    watcherProvider === "github"
      ? (headRuns.data ?? []).map((r) => [String(r.id), r] as const)
      : [],
  );
  // Which watched runs get a run view of their own and which a jobs read
  // (watch-routes.ts): a failed or pending head poll fans out no run views.
  const { runViewIds, jobsReadIds } = watchRoutes({
    provider: watcherProvider,
    headSha,
    headLoaded: headRuns.data !== undefined,
    headError: headRuns.isError,
    headIds: headRunById,
    mountedWatchIds,
    runningRunIds,
    open,
  });
  // Pending checks whose run's head-list row reads finished: the PR's checks can
  // lag the runs list, a failed PR read isn't retried, and a re-run started
  // elsewhere sits over the old finished row. Keyed on the check's attempt (the
  // run's full job-id set), each reads the head list at once, then re-reads it
  // with the PR's checks on a short ladder, so a runs list that lagged at first
  // sight still surfaces the new attempt. A row seen executing pauses it; its
  // next finish starts one fresh episode.
  const recheck =
    watcherProvider === "github"
      ? recheckIdentities(
          checks,
          (c) => !c.completedAt && bucketOf(c) === "pending",
          headRunById,
        )
      : { live: [], active: [] };
  const recheckSignature = recheck.live.join("\n");
  const recheckActiveSignature = recheck.active.join("\n");
  useEffect(() => {
    const live = recheckSignature === "" ? [] : recheckSignature.split("\n");
    const active =
      recheckActiveSignature === "" ? [] : recheckActiveSignature.split("\n");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reconcile = () => {
      const now = Date.now();
      const { state, actions } = reconcileRecheck(
        recheckState.current,
        live,
        open,
        now,
        active,
      );
      recheckState.current = state;
      // These invalidations never cancel a read in flight: the reads are
      // non-abortable IPC, and a restart would only repeat one.
      if (actions.refetchHead)
        void queryClient.invalidateQueries(
          { queryKey: ["repo", repoPath, "actions", "head-runs"] },
          { cancelRefetch: false },
        );
      if (actions.reread) {
        void queryClient.invalidateQueries(
          { queryKey: ["repo", repoPath, "actions", "head-runs"] },
          { cancelRefetch: false },
        );
        void queryClient.invalidateQueries(
          { queryKey: repoKeys.prCi(repoPath) },
          { cancelRefetch: false },
        );
        // This PR's checks ride the parent's details read; without the parent's
        // re-read, the settle effect's broad PR key stands in for it.
        const retry = retryChecksRef.current;
        if (retry) retry();
        else
          void queryClient.invalidateQueries(
            { queryKey: ["repo", repoPath, "pr"] },
            { cancelRefetch: false },
          );
      }
      if (actions.nextDueMs !== null)
        timer = setTimeout(reconcile, Math.max(0, actions.nextDueMs - now));
    };
    reconcile();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [recheckSignature, recheckActiveSignature, open, queryClient, repoPath]);
  useEffect(() => {
    let finished = false;
    const settledHeadIds: string[] = [];
    // Runs the head list answers for settle on their row: `updatedAt` moves on
    // every attempt, so a new attempt's settle reports even at the same
    // conclusion.
    for (const id of mountedWatchIds) {
      const row = headRunById.get(id);
      if (!row) continue;
      if (isRunActive(row.status)) {
        settledRuns.current.delete(id);
        continue;
      }
      const signature = `${row.updatedAt} ${row.conclusion}`;
      if (settledRuns.current.get(id) === signature) continue;
      settledRuns.current.set(id, signature);
      settledHeadIds.push(id);
      finished = true;
    }
    // Every other run settles on its run view's jobs.
    for (const [runId, jobs] of Object.entries(jobsByRun)) {
      if (headRunById.has(runId)) continue;
      const settled =
        jobs.length > 0 && jobs.every((j) => !isRunActive(j.status));
      if (!settled) {
        settledRuns.current.delete(runId);
        continue;
      }
      const signature = jobs
        .map((j) => j.completedAt)
        .sort()
        .join(" ");
      if (settledRuns.current.get(runId) === signature) continue;
      settledRuns.current.set(runId, signature);
      finished = true;
    }
    if (!finished) return;
    void queryClient.invalidateQueries({ queryKey: ["repo", repoPath, "pr"] });
    void queryClient.invalidateQueries({
      queryKey: repoKeys.prCi(repoPath),
    });
    // The jobs read may have parked on its last active answer; the final step
    // states land with one more read.
    for (const id of settledHeadIds) {
      void queryClient.invalidateQueries({
        queryKey: ["repo", repoPath, "actions", "run", id, "jobs"],
      });
    }
  }, [headRunById, jobsByRun, mountedWatchIds, queryClient, repoPath]);
  // In-flight run writes (re-runs, approvals) per run, wherever they started
  // (the run view, the runs list, this rollup), read from the mutation cache by
  // the writes' own run ids.
  const runWrites = usePendingRunWrites(repoPath);
  const familyOf = (runId: string | undefined) =>
    runId ? rerunFamilyState(pendingRunState(runWrites, runId)) : undefined;
  // GitHub refuses a re-run past its window. A check starts after its run is
  // created, so a start older than the window proves the run is; a check with no
  // start never holds its run.
  const now = useRelativeNow();
  const agedOutRuns = new Map(
    checks.flatMap((c) => {
      const reason = rerunWindowReason(rerunProvider, c.startedAt, now);
      return c.runId && reason ? [[c.runId, reason] as const] : [];
    }),
  );
  // The whole offer chain — signatures, the GitHub activity gate, the latch —
  // lives in its own pure module so the rules can be pinned by test. Aged-out
  // runs leave BEFORE it, since its GitHub mode choice (failed outranks
  // cancelled-only) would otherwise let a dead failed run hide a cancelled one
  // that can still fire. The batch fires only these.
  const rerunInput = {
    bucketOf,
    runningRunIds,
    latched: recentlyRerun,
    provider: rerunProvider,
  };
  const firableRuns = rerunnableRuns({
    ...rerunInput,
    checks: checks.filter((c) => !c.runId || !agedOutRuns.has(c.runId)),
  });
  // With nothing firable the aged-out offer stays up, held with the reason:
  // every candidate then is aged out, since a firable one would have survived.
  const rerunnable =
    firableRuns.length > 0
      ? firableRuns
      : rerunnableRuns({ ...rerunInput, checks });
  const batchAgedOut =
    firableRuns.length === 0 && rerunnable.length > 0
      ? agedOutRuns.get(rerunnable[0][0])
      : undefined;
  // The runs this rollup re-ran whose latch still STANDS — never the latch
  // KEYS, which persist for the mount and would suppress a second failed
  // attempt forever. The per-job arm subtracts these on every provider: a
  // batch re-run resubmitted every failed job of the run, so re-offering one
  // would duplicate work already started. A single-job start latches its run
  // too, so the run's other failed jobs go quiet with it — they return on the
  // next snapshot, which is cheaper than tracking which sibling was spared.
  const latchedBusyRuns = stillLatchedRunIds(checks, bucketOf, recentlyRerun);
  // …and the same chain one job down. Visibility never waits on the write
  // probe: that probe is armed FROM this list and only contributes the disabled
  // state + its reason.
  const jobCandidates =
    canRerunJob && !stale
      ? rerunnableJobs({
          checks,
          bucketOf,
          runningRunIds,
          stillLatchedRunIds: latchedBusyRuns,
          latchedJobs: recentlyRerunJobs,
          provider: rerunProvider,
        })
      : [];
  // The provider's per-job wording. Non-null whenever a candidate exists (the
  // derivation gates on the same settled providers), so the rows never spell it.
  const jobOffer = jobRerunOffer(rerunProvider);
  const jobCandidateById = new Map(jobCandidates.map((c) => [c[0], c]));
  // The one offer this rollup makes, or null when any gate closes — the button
  // and the palette action both read it, so no gate can hold for one and not the
  // other. On GitHub the candidates share one mode (failed runs outrank
  // cancelled-only ones), so the label names exactly what the batch fires.
  const rerunFailedOnly = rerunnable.every(([, , mode]) => mode === "failed");
  const rerunOffer =
    canRerun && !stale && rerunnable.length > 0
      ? checksRerunOffer(rerunProvider, rerunFailedOnly)
      : null;

  // Approving and re-running are repo writes, so an explicitly read-only viewer
  // keeps the buttons (disabled, with the reason). Probed only when one of them
  // renders — the id lists already carry their provider gates — and on the same
  // lens the rest of the PR view uses, so it shares that query's cache entry.
  const lens = useRepoLens(repoPath);
  const writeAccess = useRepoWriteAccess(
    repoPath,
    lens,
    blockedRunIds.length > 0 || rerunOffer !== null || jobCandidates.length > 0,
  );
  const writeReason = writeAccessReason(writeAccess.data);
  const writeBlocked = writeAccess.data?.canPush === false;
  // A permission reason outranks the switch window: it stays true once the
  // switch lands, while the transient wording doesn't.
  const heldReason =
    writeReason ?? (stale ? PR_SWITCH_LOADING_REASON : undefined);
  // Whether the rollup's PR stopped being the one its actions address, read
  // live: the approve confirm awaits, and the switch can land under it.
  const switchedRef = useLatestRef(stale || held);
  // Approve holds offline, as its prompt does. A running batch keeps a reason
  // of its own, so the button holds focus through the disable.
  const offlineHold = useOfflineHold();
  // Approvals of these runs in flight from any surface or an earlier mount: the
  // `approving` flag spans only this mount's batch. Parked only when every one
  // is, so a running approval keeps the in-flight copy.
  const approvals = blockedRunIds.flatMap(
    (id) => pendingRunState(runWrites, id)?.approve ?? [],
  );
  const approvePending =
    approvals.length > 0
      ? { paused: approvals.every((a) => a.paused) }
      : undefined;
  const approveHeldReason = (() => {
    switch (true) {
      case heldReason !== undefined:
        return heldReason;
      case approving:
        return pendingWriteReason(approveRun.isPaused, ACT_PENDING_REASON);
      case approvePending !== undefined:
        return pendingWriteReason(approvePending.paused, ACT_PENDING_REASON);
      default:
        return offlineHold;
    }
  })();
  // ONE busy notion for both re-run paths — the run-level batch and any
  // single job. They act on the same runs, so an overlapping submission just
  // buys the forge's mid-run refusal; every control holds while either runs.
  const rerunBusy = rerunning || rerunningJob !== null;
  // What holds EVERY re-run control, decided once. The running control takes its
  // own in-flight reason instead ("already in flight" would read as a lie
  // there), never none: a disabled control without a reason drops focus.
  const rerunHeld = rerunBusy || writeBlocked || writeAccess.isPending;
  const rerunFamilyPaused = rerun.isPaused || rerunJobMutation.isPaused;
  const rerunHeldReason = (() => {
    switch (true) {
      case writeReason !== undefined:
        return writeReason;
      case writeAccess.isPending:
        return "Checking write access…";
      case rerunBusy:
        return pendingWriteReason(
          rerunFamilyPaused,
          "A re-run is already in flight…",
        );
      default:
        return undefined;
    }
  })();
  // A re-run of an offered run already in flight holds the batch, which would
  // otherwise submit that run a second time; parked only when every one is.
  const batchFamilies = rerunnable.flatMap(([id]) => familyOf(id) ?? []);
  const batchPending =
    batchFamilies.length > 0
      ? { paused: batchFamilies.every((f) => f.paused) }
      : undefined;

  /** Re-read the PR's checks once the started attempts have transitioned. Both
   *  re-run paths schedule through here, and the ids union across calls so a
   *  second click inside the window can't drop the first's per-run pass. */
  function scheduleChecksRepair(runIds: string[]) {
    for (const id of runIds) repairRunIds.current.add(id);
    if (repairTimer.current !== null) clearTimeout(repairTimer.current);
    repairTimer.current = setTimeout(() => {
      repairTimer.current = null;
      const ids = [...repairRunIds.current];
      repairRunIds.current.clear();
      // The same two keys the mutation invalidates, re-read once the attempt
      // transition has settled; unawaited, like the mutation's own pass.
      void queryClient.invalidateQueries({
        queryKey: ["repo", repoPath, "pr"],
      });
      void queryClient.invalidateQueries({
        queryKey: repoKeys.prCi(repoPath),
      });
      // Each re-run run's own detail query too: a watcher that never unmounts (a
      // manual-gated GitLab pipeline stays pending) holds a completed-status
      // cache with its interval off, and only an invalidation wakes it. A no-op
      // for unmounted queries.
      for (const id of ids) {
        void queryClient.invalidateQueries({
          queryKey: ["repo", repoPath, "actions", "run", id],
        });
      }
      // The head poll too, which a re-run must wake the same way.
      void queryClient.invalidateQueries({
        queryKey: ["repo", repoPath, "actions", "head-runs"],
      });
    }, CHECKS_REPAIR_DELAY_MS);
  }

  async function approveBlockedRuns() {
    if (writeBlocked || stale || held || approvePending) return;
    const ok = await useConfirm.getState().ask(APPROVE_RUN_CONFIRM);
    if (!ok) return;
    // The prompt names no pull request, so a switch under it refuses, saying so
    // rather than letting a just-confirmed action go silent.
    if (switchedRef.current) {
      toast.info(
        `You switched ${PR_NOUN[provider]}s while the dialog was open — nothing was approved.`,
      );
      return;
    }
    setApproving(true);
    let approved = 0;
    try {
      // Sequential, and each failure is reported on its own: one run the viewer
      // can't approve must not strand the rest of the batch.
      for (const id of blockedRunIds) {
        if (isOfflineNow()) {
          // Runs approved before the drop have already started, so the refusal
          // has to account for them rather than read as nothing happened.
          if (approved > 0)
            toast.info(
              `You're offline — approved ${approved} of ${blockedRunIds.length} runs before the connection dropped. Approve the rest once you're back online.`,
            );
          else refuseWhileOffline();
          break;
        }
        try {
          await approveRun.mutateAsync({ runId: id, lens });
          approved += 1;
        } catch (e) {
          toastError(e);
        }
      }
    } finally {
      setApproving(false);
    }
  }

  async function rerunOfferedRuns() {
    if (writeBlocked || stale || held || rerunBusy || batchPending) return;
    // Read before the first await: the button may be gone by the end of the
    // batch, and `activeElement` can then read `<body>` whether the button
    // held focus directly or the palette returned focus to it before dispatch.
    const fromButton =
      rerunButtonRef.current !== null &&
      document.activeElement === rerunButtonRef.current;
    setRerunning(true);
    const startedIds: string[] = [];
    try {
      // Sequential, and each failure is reported on its own: one run raced to
      // "in progress" by the forge must not strand the rest of the batch.
      for (const [id, signature, mode] of firableRuns) {
        try {
          // A cancelled-only run has no failed job, so it re-runs whole.
          await rerun.mutateAsync({
            runId: id,
            failed: mode === "failed",
            lens,
          });
          startedIds.push(id);
          setRecentlyRerun((prev) => new Map(prev).set(id, signature));
        } catch (e) {
          toastError(e);
        }
      }
      if (startedIds.length > 0) {
        toast.success(rerunSuccessMessage(rerunProvider, rerunFailedOnly));
        scheduleChecksRepair(startedIds);
      }
    } finally {
      setRerunning(false);
    }
    // Hand off only when every run THIS batch fired latched: that retires the
    // firable offer, so the button may unmount (or return naming the next one:
    // the cancelled runs behind GitHub's failed batch, or aged-out runs held with
    // their reason), while a partial batch keeps it up for the retry. Only while
    // focus is still unclaimed: restore what the activation would otherwise lose,
    // never override a move made during the await.
    const unclaimed =
      focusIsLost() || document.activeElement === rerunButtonRef.current;
    if (fromButton && startedIds.length === firableRuns.length && unclaimed)
      landFocus(summaryRef.current);
  }

  async function rerunOneJob(
    [jobId, completedAt, runId]: JobRerunCandidate,
    buttonEl: HTMLElement,
  ) {
    if (writeBlocked || stale || held || rerunBusy || writeAccess.isPending)
      return;
    if (!jobOffer || familyOf(runId) || agedOutRuns.has(runId)) return;
    // Read before the first await: this row is keyed by its job id, and a new
    // attempt mints a new one, so the button can be gone by the time the
    // mutation settles — `activeElement` then reads `<body>`.
    const fromButton = document.activeElement === buttonEl;
    setRerunningJob(jobId);
    try {
      await rerunJobMutation.mutateAsync({ jobId, runId, lens });
      toast.success(jobOffer.toast);
      setRecentlyRerunJobs((prev) => new Map(prev).set(jobId, completedAt));
      // Latch the RUN too, at the signature its failed checks carry right now:
      // the header's run-level offer retires in the same render rather than
      // firing a second time into GitHub's mid-run refusal, and the run's
      // completion watcher mounts (mountedWatchIds reads these keys whether the
      // rollup is open or collapsed). On GitLab it also parks both the
      // pipeline-level Retry and the per-job Retry of the run's OTHER failed
      // jobs until the next snapshot moves the signature — self-releasing, and
      // accepted.
      const signature = rerunSignatures(checks, bucketOf).get(runId)?.signature;
      if (signature !== undefined)
        setRecentlyRerun((prev) => new Map(prev).set(runId, signature));
      scheduleChecksRepair([runId]);
    } catch (e) {
      toastError(e);
    } finally {
      setRerunningJob(null);
    }
    // Hand focus to the summary — the same stable, keyless target the batch
    // handler uses — and only while focus is still unclaimed: restore what the
    // activation would otherwise lose, never override a move the user made
    // during the await.
    const unclaimed = focusIsLost() || document.activeElement === buttonEl;
    if (fromButton && unclaimed) landFocus(summaryRef.current);
  }

  // The write probe only starts once the offer renders, so its first render has
  // no verdict yet — hold both entry points until it answers rather than let a
  // read-only viewer buy an API rejection.
  useHotkeyAction(
    "pr-rerun-failed-checks",
    () => void rerunOfferedRuns(),
    rerunOffer !== null &&
      !held &&
      !writeBlocked &&
      !writeAccess.isPending &&
      !rerunBusy &&
      batchPending === undefined &&
      firableRuns.length > 0,
  );

  // Failures first, then the required contexts still holding the merge, then
  // pending, passed, and skipped (least interesting); stable within a rank.
  const bucketRank = { failed: 0, pending: 2, passed: 3, skipped: 4 } as const;
  const rank = (c: PrCheckOut) =>
    (attentionFlags.get(c) ?? false)
      ? 1
      : bucketRank[checkPresentation(c.status, provider).bucket];
  const sorted = [...checks].sort((a, b) => rank(a) - rank(b));

  // Roving focus: the "active" row is whichever element holds DOM focus, keyed by
  // `data-row` = the sorted index (a check `name` isn't unique — GitHub allows two
  // same-named checks). The rows are their own focusable buttons, so no selection
  // state.
  const rowId = (i: number) => String(i);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const focusedId =
      document.activeElement instanceof HTMLElement
        ? document.activeElement.getAttribute("data-row")
        : null;
    const focusedIdx = focusedId === null ? -1 : Number(focusedId);
    const activeIndex = Number.isInteger(focusedIdx) ? focusedIdx : -1;
    listKeyboardNav({
      items: sorted,
      activeIndex,
      // No selection model — `rowKey` does focus movement + scroll-into-view;
      // identity is the sorted index, not the name.
      onActivate: () => undefined,
      rowKey: (c) => rowId(sorted.indexOf(c)),
    })(e);
  };

  // Headless: the head poll above, plus one run-detail query per run it doesn't
  // answer for (React Query dedupes rows sharing a run) and one jobs read per
  // running run the open list shows steps for. The completion watch for BOTH
  // forges — the per-row step UI stays GitHub-only. `useRunDetail`'s poll gates
  // on the run staying active, and a manual-blocked GitLab pipeline reports
  // run-level "completed", so it costs one fetch, not a loop. Rendered ABOVE the
  // rollup's own markup and never conditionally: a raced-empty refetch hides the
  // rollup, and unmounting the watchers with it would cancel the very polling
  // that brings it back.
  const watchers = [
    ...runViewIds.map((id) => (
      <RunDetailFetcher
        key={id}
        repoPath={repoPath}
        runId={id}
        setJobs={setJobsByRun}
      />
    )),
    ...jobsReadIds.flatMap((id) => {
      const row = headRunById.get(id);
      return row
        ? [
            <RunJobsFetcher
              key={`jobs:${id}`}
              repoPath={repoPath}
              runId={id}
              run={{
                status: row.status,
                createdAt: row.createdAt,
                startedAt: row.startedAt,
              }}
              setJobs={setJobsByRun}
            />,
          ]
        : [];
    }),
  ];

  const summary: {
    key: string;
    count: number;
    Icon: typeof CheckCircleIcon;
    tone: string;
    word: string;
  }[] = [
    {
      key: "passed",
      count: passed,
      Icon: CheckCircleIcon,
      tone: "text-success",
      word: "passed",
    },
    {
      key: "failed",
      count: failed,
      Icon: XCircleIcon,
      tone: "text-destructive",
      word: "failed",
    },
    {
      key: "pending",
      count: pending,
      Icon: CircleIcon,
      tone: "text-warning",
      word: "pending",
    },
    {
      key: "skipped",
      count: skipped,
      Icon: MinusCircleIcon,
      tone: "text-muted-foreground",
      word: "skipped",
    },
  ].filter((s) => s.count > 0);

  const prNoun = PR_NOUN[provider];
  const notice = unknownListNotice({
    prNoun,
    list: "checks",
    truncated: checksTruncated,
    paused: detailsPaused,
    onRetry: onRetryChecks,
  });
  return (
    <>
      {watchers}
      {/* Mounted in both arms so a Retry that lands the list hands focus to the
          notice's wrapper, not `<body>`; healthy, it stays sr-only. */}
      <DegradedListNotice
        noun="checks"
        degraded={checksUnknown}
        message={notice.message}
        onRetry={notice.onRetry}
        className="px-0 pb-0"
      />
      {checks.length === 0 ? null : (
        <div className="text-[11px]">
          {blockedRunIds.length > 0 && (
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border bg-warning/10 px-2.5 py-1.5">
              <span className="flex min-w-0 items-center gap-1.5 text-warning">
                <WarningIcon weight="fill" className="size-3 shrink-0" />
                {`${blockedRunIds.length} workflow run${
                  blockedRunIds.length === 1 ? "" : "s"
                } awaiting maintainer approval.`}
              </span>
              <DisabledReasonButton
                variant="outline"
                size="xs"
                disabled={
                  approving ||
                  approvePending !== undefined ||
                  writeBlocked ||
                  stale ||
                  !!offlineHold
                }
                reason={approveHeldReason}
                onClick={() => void approveBlockedRuns()}
              >
                {(approving && !approveRun.isPaused) ||
                (approvePending && !approvePending.paused) ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <PlayIcon data-icon="inline-start" />
                )}
                Approve and run
              </DisabledReasonButton>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <button
              ref={summaryRef}
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="flex min-w-0 cursor-pointer items-start gap-2 text-left text-muted-foreground hover:text-foreground"
            >
              {/* The margin centres the caret on the first line of counts. */}
              {open ? (
                <CaretDownIcon className="mt-[calc((1lh-0.75rem)/2)] size-3 shrink-0" />
              ) : (
                <CaretRightIcon className="mt-[calc((1lh-0.75rem)/2)] size-3 shrink-0" />
              )}
              <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
                {summary.map((s, i) => (
                  <span key={s.key} className="flex items-center gap-x-2.5">
                    {i > 0 && (
                      <span aria-hidden className="text-muted-foreground">
                        ·
                      </span>
                    )}
                    <span
                      className={cn(
                        "flex items-center gap-1 whitespace-nowrap",
                        s.tone,
                      )}
                    >
                      <s.Icon
                        className="size-3 shrink-0"
                        weight="fill"
                        aria-hidden
                      />
                      {s.count} {s.word}
                    </span>
                  </span>
                ))}
              </span>
            </button>
            {rerunOffer ? (
              <DisabledReasonButton
                ref={rerunButtonRef}
                variant="outline"
                size="xs"
                disabled={
                  rerunHeld ||
                  batchPending !== undefined ||
                  batchAgedOut !== undefined
                }
                reason={(() => {
                  switch (true) {
                    case rerunning:
                      return (
                        writeReason ??
                        pendingWriteReason(rerun.isPaused, ACT_PENDING_REASON)
                      );
                    case rerunHeldReason !== undefined:
                      return rerunHeldReason;
                    case batchPending !== undefined:
                      return pendingWriteReason(
                        batchPending.paused,
                        "A re-run is already in flight…",
                      );
                    default:
                      return batchAgedOut;
                  }
                })()}
                title={RERUN_TITLES[rerunOffer.kind]}
                onClick={() => void rerunOfferedRuns()}
              >
                {rerunning && !rerun.isPaused ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <ArrowClockwiseIcon data-icon="inline-start" />
                )}
                {rerunOffer.label}
              </DisabledReasonButton>
            ) : null}
          </div>
          {open && (
            <div
              className="@container/checks-list mt-1.5 max-h-64 overflow-y-auto border"
              onKeyDown={onKeyDown}
            >
              {sorted.map((c, i) => {
                const running = isRunningActionsCheck(c, provider);
                const runJob = running
                  ? jobForCheck(c, c.runId ? jobsByRun[c.runId] : undefined)
                  : undefined;
                // The run reads poll on the run-age ladder but usePrDetails only
                // refetches on focus, so a finished run keeps a stale `completedAt`
                // (→ `running` true) until a focus event. Treat the head list's run
                // row, else the resolved job, as authoritative: once either reports
                // a non-active status, drop the live UI immediately.
                const jobDone = runJob ? !isRunActive(runJob.status) : false;
                const headRow = c.runId ? headRunById.get(c.runId) : undefined;
                const runDone = headRow
                  ? !isRunActive(headRow.status)
                  : jobDone;
                const live = running && !jobDone && !runDone;
                const candidate = c.jobId
                  ? jobCandidateById.get(c.jobId)
                  : undefined;
                // This job's re-run in flight from any surface, or this rollup's
                // own before its write reaches the cache; each arm's pause comes
                // from the source that set it.
                const ownJobRerun =
                  (c.jobId
                    ? pendingJobState(runWrites, c.jobId)?.rerun
                    : undefined) ??
                  (rerunningJob !== null && rerunningJob === c.jobId
                    ? { paused: rerunJobMutation.isPaused }
                    : undefined);
                const rowFamily = familyOf(c.runId);
                const rowAgedOut = c.runId
                  ? agedOutRuns.get(c.runId)
                  : undefined;
                return (
                  <CheckRow
                    key={orderKey.get(c)}
                    rowId={rowId(i)}
                    repoPath={repoPath}
                    check={c}
                    provider={provider}
                    isRunning={live}
                    runJob={runJob}
                    requiredAttention={attentionFlags.get(c) ?? false}
                    jobRerun={
                      candidate && jobOffer
                        ? {
                            compactLabel: jobOffer.compactLabel,
                            title: jobOffer.title,
                            ariaLabel: `${jobOffer.label} ${c.name}`,
                          }
                        : null
                    }
                    jobRerunBusy={
                      ownJobRerun !== undefined && !ownJobRerun.paused
                    }
                    jobRerunDisabled={
                      rerunHeld ||
                      ownJobRerun !== undefined ||
                      rowFamily !== undefined ||
                      rowAgedOut !== undefined
                    }
                    jobRerunReason={(() => {
                      switch (true) {
                        case ownJobRerun !== undefined:
                          return (
                            writeReason ??
                            pendingWriteReason(
                              ownJobRerun.paused,
                              ACT_PENDING_REASON,
                            )
                          );
                        case rerunHeldReason !== undefined:
                          return rerunHeldReason;
                        case rowFamily !== undefined:
                          return pendingWriteReason(
                            rowFamily.paused,
                            "A re-run is already in flight…",
                          );
                        default:
                          return rowAgedOut;
                      }
                    })()}
                    onJobRerun={
                      candidate
                        ? (buttonEl) => void rerunOneJob(candidate, buttonEl)
                        : undefined
                    }
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
}
