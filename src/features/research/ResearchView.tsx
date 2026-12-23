import {
  ArrowClockwiseIcon,
  ArrowLeftIcon,
  BinocularsIcon,
  CopyIcon,
  FloppyDiskIcon,
  StopIcon,
  TrashIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useLayoutEffect, useRef, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { PathText } from "@/components/path-text";
import { SizedLabel } from "@/components/sized-label";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useFindScope } from "@/features/find/use-find-scope";
import { usePlanStore } from "@/features/plan/store";
import {
  AgentPicker,
  COMPOSER_CONTAINER_CLASS,
  COMPOSER_MODEL_CLASS,
  COMPOSER_PAIR_CLASS,
  COMPOSER_PICKERS_CLASS,
  COMPOSER_TOOLBAR_CLASS,
  ComposerOptions,
  DOCKED_CONTENT_MIN_PX,
  ModelPicker,
} from "@/features/sessions/AgentPickers";
import { AgentTranscript } from "@/features/sessions/AgentTranscript";
import {
  agentSelectionUnchanged,
  captureAgentSelection,
  clearAgentSelection,
} from "@/features/sessions/agentSelect";
import { type AgentKind, defaultAgentKind } from "@/lib/ai/agent";
import { formatUsd } from "@/lib/ai/cost";
import { copyText } from "@/lib/clipboard";
import { fitTextareaHeight } from "@/lib/fit-textarea-height";
import { eventToBinding, formatBinding } from "@/lib/hotkeys/binding";
import { useSettings } from "@/lib/settings/queries";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { toastError } from "@/lib/toast";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { cn } from "@/lib/utils";
import {
  PLAN_BUTTON_LABEL,
  PLAN_BUTTON_REASON,
  SEND_HOLD_REASON,
  type SendHold,
  STOP_SLOT_LABEL,
  STOP_SLOT_REASON,
} from "./distill-copy";
import {
  assembleSessionReport,
  clearResearchFollowUpDraft,
  distillPhase,
  type ResearchDepth,
  type ResearchHistoryTurn,
  type ResearchRun,
  type ResearchSeed,
  researchCost,
  researchFollowUpDraft,
  researchRunContextPack,
  setResearchFollowUpDraft,
  useActiveResearchRun,
  useResearchStore,
} from "./store";

/** Labels for the research intent — the Select's trigger and popup and the
 *  switched-to notice all read this one map, so they can never drift. */
const INTENT_LABEL: Record<ResearchDepth, string> = {
  brainstorm: "Brainstorm",
  deep: "Deep research",
};

/** Compact agent labels for the header / follow-up composer (which provider ran
 *  the research — surfaced so a failure can be traced to its CLI). */
const AGENT_LABEL: Record<AgentKind, string> = {
  claude: "Claude",
  codex: "Codex",
  copilot: "Copilot",
  opencode: "opencode",
  antigravity: "Antigravity",
};

/** Per-intent copy: heading + textarea placeholder + a one-line read-only note. */
const INTENT_COPY: Record<
  ResearchDepth,
  { heading: string; placeholder: string; note: string }
> = {
  brainstorm: {
    heading: "Brainstorm directions, grounded in the web and your code",
    placeholder:
      "What do you want to explore? (e.g. “ways to add a LAN companion mode”)…",
    note: "Surveys the web and your repo for several directions with prior art. Read-only — nothing is changed.",
  },
  deep: {
    heading: "Investigate one direction, in depth and cited",
    placeholder:
      "What should I investigate? (e.g. “embedding an axum server in the Tauri process”)…",
    note: "Reads primary sources and your repo, then writes a cited report. Read-only — it can run longer and cost more than a plan.",
  },
};

/**
 * The read-only research canvas — peer of the plan and session canvases in the
 * agent surface. Shows the *selected* research run's streamed cited report (in-app,
 * never bounced to an external editor) plus a handoff bar to turn it into a plan,
 * copy it, or save it. The follow-up composer can switch the persona (brainstorm ↔
 * deep research) mid-session. Several runs can be open at once; this renders
 * whichever is selected.
 */
export function ResearchView() {
  const run = useActiveResearchRun();
  // SessionView only routes here when a research run for this repo is selected,
  // and each run carries its own repoPath — so no repo prop is needed here.
  if (!run) return null;
  return (
    <div className="flex h-full flex-col">
      <ResearchHeader run={run} />
      <ResearchResult run={run} />
    </div>
  );
}

/** The canvas header: topic + intent, plus Back (deselect, keep the run) and
 *  Dismiss (drop it). */
function ResearchHeader({ run }: { run: ResearchRun }) {
  const setActiveResearch = useResearchStore((s) => s.setActiveResearch);
  const remove = useResearchStore((s) => s.remove);
  const label = run.origin?.topic?.trim() || "Research";
  const intent = run.depth === "deep" ? "Deep research" : "Brainstorm";
  // Which CLI + model ran this research — surfaced so a failure or odd behavior is
  // traceable to its provider (you can't otherwise tell which agent did what).
  const provider = `${AGENT_LABEL[run.agent]}${run.model ? ` · ${run.model}` : ""}`;
  return (
    <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2.5">
      <BinocularsIcon className="size-4 shrink-0 text-primary" />
      <span
        className="min-w-0 flex-1 truncate text-sm font-medium"
        title={label}
      >
        {label}
      </span>
      <span
        className="shrink-0 font-mono text-[11px] text-muted-foreground"
        title="Agent and model running this research"
      >
        {provider}
      </span>
      <span className="shrink-0 text-[11px] text-muted-foreground">
        {intent}
      </span>
      <Button
        variant="ghost"
        size="sm"
        className="shrink-0 gap-1.5 text-muted-foreground"
        onClick={() => setActiveResearch(null)}
        title="Back to the agent surface (keeps this research)"
      >
        <ArrowLeftIcon className="size-3.5" />
        Back
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        className="shrink-0 text-muted-foreground"
        aria-label="Dismiss this research"
        title="Dismiss this research"
        onClick={() => remove(run.id)}
      >
        <TrashIcon className="size-4" />
      </Button>
    </div>
  );
}

/** The research-intent picker — a compact Select matching the composer's other
 *  pickers. Picks the persona (Brainstorm / Deep research) for a new run; the
 *  binoculars icon marks it as the intent so it isn't mistaken for the model. */
function IntentPicker({
  value,
  onChange,
}: {
  value: ResearchDepth;
  onChange: (v: ResearchDepth) => void;
}) {
  return (
    <Select
      items={INTENT_LABEL}
      value={value}
      // The popup publishes every INTENT_LABEL key, so accept only keys that are
      // still in it — collapsing an unknown value to "brainstorm" would let a
      // future depth render an option that silently selects a different one.
      onValueChange={(v) => {
        if (typeof v === "string" && v in INTENT_LABEL)
          onChange(v as ResearchDepth);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label="Research intent"
        className="w-auto gap-1 border-0 text-muted-foreground shadow-none hover:bg-muted dark:bg-transparent"
      >
        <BinocularsIcon className="size-3.5" />
        <SelectValue />
      </SelectTrigger>
      {/* Size to content so "Deep research" isn't clipped at the narrow trigger
          width when "Brainstorm" is the selected (shorter) value. */}
      <SelectContent className="w-fit">
        {Object.entries(INTENT_LABEL).map(([depth, label]) => (
          <SelectItem key={depth} value={depth}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * The new-research composer (lives in the activation surface, beside "Delegate"
 * and "Plan"). An intent picker selects the persona (Brainstorm / Deep research)
 * and reframes the intro; submitting starts a keyed research run and selects it.
 * `seed` prefills the topic + persona from the agent-research hotkey. (To go
 * deeper on a brainstorm, switch the persona mid-session in the follow-up composer
 * — no separate run.)
 */
export function ResearchComposer({
  repoPath,
  seed,
}: {
  repoPath: string;
  seed: ResearchSeed | null;
}) {
  const start = useResearchStore((s) => s.start);
  const settings = useSettings();
  const [topic, setTopic] = useState(seed?.topic ?? "");
  const [depth, setDepth] = useState<ResearchDepth>(
    seed?.depth ?? "brainstorm",
  );
  // An explicit pick; null = follow the Settings default. Derived during render
  // — no effect — so settings arriving late can't clobber a pick.
  const [agentPick, setAgentPick] = useState<AgentKind | null>(null);
  const agent: AgentKind = agentPick ?? defaultAgentKind(settings.data);
  const [model, setModel] = useState("");
  // The agent `model` was chosen for; null = nothing chosen yet. Any model id is
  // accepted, so list membership can't decide whether one still fits the agent.
  const [modelAgent, setModelAgent] = useState<AgentKind | null>(null);
  const [effort, setEffort] = useState("");
  // A model belongs to the agent it was chosen for; "" = the account default.
  // Derived, so a default-agent change drops a model that agent wasn't given.
  const modelForAgent = modelAgent === agent ? model : "";

  // `agent` follows the Settings default until an explicit pick, so a submit
  // before settings resolve would run the fallback agent. Held silently for those
  // milliseconds; a load that FAILED is deliberately NOT pending.
  const settingsPending = !settings.data && !settings.isError;
  const canRun = topic.trim().length > 0 && !settingsPending;
  const copy = INTENT_COPY[depth];
  const composerBarRef = useRef<HTMLDivElement>(null);
  useToastClearance(composerBarRef, true);

  const submit = () => {
    if (!canRun) return;
    start({ repoPath, agent, model: modelForAgent, effort, topic, depth });
  };

  return (
    // Docked like the Delegate/Plan panels: intro floats above, the composer is
    // pinned to the bottom edge so its toolbar holds steady as the textarea grows.
    // Once the intro is at 0 px the column itself scrolls, so a composer taller
    // than a short window keeps every control reachable. Positioned, so an
    // sr-only description inside overflows this scroller, never the document.
    <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
      {/* The scroll box carries no vertical padding so it can shrink to 0 px
          and leave a short window's height to the pinned composer. */}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe overflow-y-auto px-6 text-center">
        <div className="flex w-full flex-col items-center py-6">
          <div className="flex max-w-md flex-col gap-2">
            <h2 className="text-base font-medium text-balance">
              {copy.heading}
            </h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              A read-only agent searches the web and reads your repo, then
              streams a cited report here. Nothing is changed; turn it into a
              plan or save it when you're happy. Start several — they run side
              by side.
            </p>
          </div>
        </div>
      </div>

      <div ref={composerBarRef} className="shrink-0 border-t p-2">
        <div
          className={cn(
            "flex flex-col gap-2 border border-input bg-transparent p-3 transition-colors focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/50 dark:bg-input/30",
            COMPOSER_CONTAINER_CLASS,
          )}
        >
          <textarea
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            autoFocus
            rows={3}
            onKeyDown={(e) => {
              if (eventToBinding(e) === "mod+enter") {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={copy.placeholder}
            aria-label="Describe a topic to research"
            className="max-h-48 min-h-16 w-full resize-none bg-transparent text-xs leading-relaxed outline-none placeholder:text-muted-foreground"
          />
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {copy.note}
          </p>
          <div className={COMPOSER_TOOLBAR_CLASS}>
            <div className={COMPOSER_PICKERS_CLASS.research}>
              <IntentPicker value={depth} onChange={setDepth} />
              <div className={COMPOSER_PAIR_CLASS}>
                <AgentPicker
                  value={agent}
                  onChange={(a) => {
                    setAgentPick(a);
                    setModel(""); // model lists differ between agents
                    setModelAgent(null);
                  }}
                />
                <ModelPicker
                  value={modelForAgent}
                  onChange={(m) => {
                    setModel(m);
                    setModelAgent(agent);
                  }}
                  agent={agent}
                  className={COMPOSER_MODEL_CLASS.research}
                />
              </div>
            </div>
            <ComposerOptions
              effort={effort}
              onEffort={setEffort}
              // The run hard-codes its isolation and resolves its own binary.
              effortFor={{ agent, model: modelForAgent, isolation: "worktree" }}
            />
            <div className="ml-auto flex items-center gap-2">
              <span className="hidden truncate text-[11px] text-muted-foreground @min-[54rem]/composer:inline">
                {formatBinding("mod+enter")} to research
              </span>
              <Button
                size="sm"
                className="min-w-20"
                disabled={!canRun}
                onClick={submit}
              >
                Research
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The user's message for a follow-up turn, shown above the agent's response so
 *  the research session reads as a conversation. When this turn switched the
 *  persona, a small chip marks the transition (brainstorm ↔ deep research). */
function UserMessage({
  text,
  switchedTo,
}: {
  text: string;
  switchedTo?: ResearchDepth;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <span className="text-[11px] font-medium text-foreground/70">You</span>
        {switchedTo && (
          <span className="inline-flex items-center gap-1 bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            <BinocularsIcon className="size-3" />
            Switched to {INTENT_LABEL[switchedTo]}
          </span>
        )}
      </div>
      <div className="bg-muted/50 px-3 py-2 text-xs leading-relaxed break-words whitespace-pre-wrap">
        {text}
      </div>
    </div>
  );
}

/** One completed earlier turn of the session: its follow-up prompt (turn 1 has
 *  none — its topic is the header) + the agent's transcript, or its prose when the
 *  turn was saved without segments. */
function ResearchHistoryTurnView({
  turn,
  baseDir,
  switchedTo,
}: {
  turn: ResearchHistoryTurn;
  baseDir: string;
  switchedTo?: ResearchDepth;
}) {
  return (
    <div className="flex flex-col gap-3 border-t border-border/50 pt-4 first:border-t-0 first:pt-0">
      {turn.prompt && (
        <UserMessage text={turn.prompt} switchedTo={switchedTo} />
      )}
      {turn.segments?.length || turn.text ? (
        <AgentTranscript
          segments={
            turn.segments?.length
              ? turn.segments
              : [{ type: "text", text: turn.text }]
          }
          baseDir={baseDir}
          fileLinks={false}
          hideFolders
        />
      ) : null}
    </div>
  );
}

function ResearchResult({ run }: { run: ResearchRun }) {
  const cancel = useResearchStore((s) => s.cancel);
  const restart = useResearchStore((s) => s.restart);
  const saveReport = useResearchStore((s) => s.saveReport);
  const distillPlanBrief = useResearchStore((s) => s.distillPlanBrief);
  const setPendingPlanSeed = usePlanStore((s) => s.setPendingPlanSeed);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  const planRef = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);

  const phase = distillPhase(run);

  // The Stop slot hides when the distill settles; if it held focus, hand it to
  // the plan button, or the hidden node would drop focus to <body>.
  useLayoutEffect(() => {
    if (
      phase === "idle" &&
      stopRef.current &&
      document.activeElement === stopRef.current
    )
      planRef.current?.focus();
  }, [phase]);

  const { generating, stopped, text, status, report, error, reportPath } = run;
  const statusLine = (() => {
    switch (true) {
      // A failed agent can outlive its reason, whose text `status` may repeat.
      case generating && Boolean(error):
        return "Waiting for the agent to exit…";
      case Boolean(status):
        return status;
      case generating:
        return run.depth === "deep"
          ? "Researching the web…"
          : "Exploring the web and your repo…";
      case stopped:
        return "Stopped";
      default:
        return "";
    }
  })();
  const cost = researchCost(run);
  // Measured from the docked stack's box: its top is the stack's visible top even
  // while the stack scrolls, and it rises as the follow-up composer below grows.
  const actionRowRef = useRef<HTMLDivElement>(null);
  useToastClearance(actionRowRef, Boolean(report || error));

  // The current (latest) turn switched personas when its mode differs from the
  // turn before it — marked with a chip on its "You" message (history turns
  // compute the same against their predecessor below).
  const history = run.history ?? [];
  const prevDepth = history.length
    ? history[history.length - 1].depth
    : undefined;
  const currentSwitchedTo =
    prevDepth !== undefined && run.depth !== prevDepth ? run.depth : undefined;

  // Live while the report shows, so an open bar outlasts a follow-up's restart;
  // an error arm with no history replaces the document.
  const visitKey = useRepoVisitKey(run.repoPath);
  const find = useFindScope({
    scopeKey: `${visitKey}:${run.id}`,
    available: history.length > 0 || !error,
    rowPad: "px-3",
  });

  // Hand the report to the Plan composer as data (treated as the goal to converge,
  // not as instructions). We first distill the whole session into a plan-ready brief
  // (one resumed turn on the same conversation) so the plan gets a clean synthesis
  // instead of the raw multi-turn transcript; on error/cancel/empty we fall back to
  // the raw assembly (never blocks the handoff). Recording originResearchId archives
  // this run's sidebar row once the plan exists.
  const turnIntoPlan = async () => {
    const fresh = useResearchStore.getState().runs.find((r) => r.id === run.id);
    if (!fresh?.report || fresh.distilling) return;
    // Snapshot the agent-surface selection AT CLICK, so on completion we can tell
    // whether the user has since navigated to another run/plan/session.
    const selectionAtClick = captureAgentSelection();
    const brief = await distillPlanBrief(run.id);
    // Read fresh from the store: the run captured above is stale after the await
    // (and it may even be gone — bail silently if so).
    const cur = useResearchStore.getState().runs.find((r) => r.id === run.id);
    if (!cur?.report) return;
    // Only steal the canvas if the selection hasn't changed since the click — the
    // user is still waiting on this handoff, so navigating fulfills their click. If
    // they moved to another surface mid-distill, leave their view alone; the pending
    // seed still lands and the activation surface consumes it whenever it next shows.
    if (agentSelectionUnchanged(selectionAtClick)) clearAgentSelection();
    setPendingPlanSeed({
      repoPath: cur.repoPath,
      issueTitle: cur.report.title,
      // The distilled brief, or the raw whole-session assembly as a fallback.
      issueBody: brief ?? assembleSessionReport(cur),
      originResearchId: run.id,
      // Carry forward what research already examined (all turns), as grounding data.
      contextPack: researchRunContextPack(cur),
    });
  };

  const save = async () => {
    setSaving(true);
    try {
      await saveReport(run.id);
    } catch (e) {
      toastError(e);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      ref={find.paneRef}
      tabIndex={-1}
      onKeyDown={find.onPaneKeyDown}
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      {find.bar}
      {(generating || status || stopped) && (
        <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2 text-[11px] text-muted-foreground">
          {generating && (
            <span className="inline-block size-1.5 animate-pulse rounded-full bg-primary" />
          )}
          <span className="truncate">{statusLine}</span>
          {generating ? (
            <Button
              size="sm"
              variant="outline"
              className="ml-auto"
              onClick={() => cancel(run.id)}
            >
              <StopIcon weight="fill" />
              Stop
            </Button>
          ) : stopped ? (
            <Button
              size="sm"
              variant="outline"
              className="ml-auto"
              onClick={() => restart(run.id)}
            >
              <ArrowClockwiseIcon className="size-3.5" />
              Restart
            </Button>
          ) : null}
        </div>
      )}

      {/* The report keeps its minimum; below it the docked stack scrolls. Both
          are positioned, so an sr-only copy or reason inside either overflows
          that scroller, never the document. */}
      <div
        ref={scrollRef}
        className="relative flex-1 overflow-y-auto px-4 py-3"
        style={{ minHeight: DOCKED_CONTENT_MIN_PX }}
      >
        <div ref={find.rootRef} className="flex flex-col gap-4">
          {/* The whole session: each completed earlier turn, then the current one. */}
          {history.map((turn, i, arr) => {
            // Mark a turn that changed persona from the one before it.
            const prev = i === 0 ? undefined : arr[i - 1].depth;
            const switchedTo =
              prev !== undefined &&
              turn.depth !== undefined &&
              turn.depth !== prev
                ? turn.depth
                : undefined;
            return (
              <ResearchHistoryTurnView
                // History is append-only, so the index is a stable key.
                key={i}
                turn={turn}
                baseDir={run.repoPath}
                switchedTo={switchedTo}
              />
            );
          })}
          <div className="flex flex-col gap-3 border-t border-border/50 pt-4 first:border-t-0 first:pt-0">
            {run.currentPrompt ? (
              <UserMessage
                text={run.currentPrompt}
                switchedTo={currentSwitchedTo}
              />
            ) : null}
            {error ? (
              <div className="flex items-start gap-2 text-xs text-destructive">
                <WarningIcon className="mt-0.5 size-4 shrink-0" />
                <span>{error}</span>
              </div>
            ) : run.segments?.length || text ? (
              <AgentTranscript
                // A run saved without segments has only its prose.
                segments={
                  run.segments?.length ? run.segments : [{ type: "text", text }]
                }
                baseDir={run.repoPath}
                fileLinks={false}
                hideFolders
                streaming={generating}
              />
            ) : (
              <p className="text-xs text-muted-foreground">Starting…</p>
            )}
          </div>
        </div>
      </div>

      {(report || error) && (
        <div
          ref={actionRowRef}
          className="relative min-h-0 overflow-x-hidden overflow-y-auto"
        >
          <div className="border-t">
            {/* Wraps rather than squeezing: line breaks read each item's full
                width, so the path drops to its own line before it shrinks, and
                only shrinks (middle-truncating) once it is wider than a line. */}
            <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
              {cost > 0 && (
                <span
                  className="text-[11px] text-muted-foreground tabular-nums"
                  title="Estimated cost of this research run"
                >
                  {formatUsd(cost)}
                </span>
              )}
              {reportPath && (
                // gap-1, not a trailing label space — flex line boxes trim those.
                <span className="flex min-w-0 gap-1 text-[11px] text-muted-foreground">
                  <span className="shrink-0">Saved to</span>
                  <PathText path={reportPath} className="font-mono" />
                </span>
              )}
              {report && (
                <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      copyText(assembleSessionReport(run), "Report copied")
                    }
                    title="Copy the report (with the session history) to the clipboard"
                  >
                    <CopyIcon className="size-3.5" />
                    Copy
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={save}
                    disabled={saving}
                  >
                    <FloppyDiskIcon className="size-3.5" />
                    {reportPath ? "Re-save" : "Save report"}
                  </Button>
                  {/* Always rendered so the row never reflows; idle hides it through
                      the wrapper, with `tabIndex`/`aria-hidden` holding even if that
                      hiding mechanism changes. */}
                  <DisabledReasonButton
                    ref={stopRef}
                    variant="outline"
                    size="sm"
                    onClick={() => cancel(run.id)}
                    disabled={phase === "stopping"}
                    reason={STOP_SLOT_REASON[phase] ?? null}
                    tabIndex={phase === "idle" ? -1 : undefined}
                    aria-hidden={phase === "idle"}
                    wrapperClassName={
                      phase === "idle"
                        ? "invisible pointer-events-none"
                        : undefined
                    }
                  >
                    <StopIcon weight="fill" />
                    <SizedLabel
                      label={STOP_SLOT_LABEL[phase]}
                      all={STOP_SLOT_LABEL}
                    />
                  </DisabledReasonButton>
                  <DisabledReasonButton
                    ref={planRef}
                    size="sm"
                    onClick={() => void turnIntoPlan()}
                    disabled={phase !== "idle"}
                    reason={PLAN_BUTTON_REASON[phase] ?? null}
                  >
                    <SizedLabel
                      label={PLAN_BUTTON_LABEL[phase]}
                      all={PLAN_BUTTON_LABEL}
                    />
                  </DisabledReasonButton>
                </div>
              )}
            </div>
          </div>
          {report && !error && (
            <div className="border-t p-2">
              <ResearchFollowUp key={run.id} run={run} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The follow-up composer pinned below the report so you can keep digging after
 * the first pass ("dig deeper into option 2", "find primary sources for the perf
 * claim"). Each message resumes the conversation, so the agent keeps its sources
 * in context. Styled to match the session/plan composers.
 */
function ResearchFollowUp({ run }: { run: ResearchRun }) {
  const sendFollowUp = useResearchStore((s) => s.sendFollowUp);
  // Text, persona and model seed from the run's stored draft and write through on
  // every change, so they survive the Plan handoff unmounting this composer. Without
  // a draft the persona and model come from the run; either applies to the next turn
  // (mounted per run via `key={run.id}`, so it tracks the active run). The agent
  // itself can't change mid-conversation (the CLI resume is per-agent).
  const [text, setTextState] = useState(
    () => researchFollowUpDraft(run.id)?.text ?? "",
  );
  const [depth, setDepthState] = useState<ResearchDepth>(
    () => researchFollowUpDraft(run.id)?.depth ?? run.depth,
  );
  const [model, setModelState] = useState(
    () => researchFollowUpDraft(run.id)?.model ?? run.model,
  );
  const setText = (next: string) => {
    setTextState(next);
    setResearchFollowUpDraft(run.id, { text: next });
  };
  const setDepth = (next: ResearchDepth) => {
    setDepthState(next);
    setResearchFollowUpDraft(run.id, { depth: next });
  };
  const setModel = (next: string) => {
    setModelState(next);
    setResearchFollowUpDraft(run.id, { model: next });
  };
  const ref = useRef<HTMLTextAreaElement>(null);

  const hold = sendHold(run);

  // Reads the run fresh: an Enter can land before the render that shows a
  // just-started distill. A held send keeps the text.
  const submit = () => {
    const fresh = useResearchStore.getState().runs.find((r) => r.id === run.id);
    if (!text.trim() || !fresh || sendHold(fresh) !== null) return;
    sendFollowUp(run.id, text, depth, model);
    setTextState("");
    clearResearchFollowUpDraft(run.id);
  };

  // Auto-grow the textarea with its content, then scroll.
  // biome-ignore lint/correctness/useExhaustiveDependencies: resize on text change
  useLayoutEffect(() => {
    if (ref.current) fitTextareaHeight(ref.current, 120);
  }, [text]);

  return (
    <div
      className={cn(
        "flex flex-col gap-2 border border-input bg-transparent p-3 transition-colors focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/50 dark:bg-input/30",
        COMPOSER_CONTAINER_CLASS,
      )}
    >
      <textarea
        ref={ref}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
        rows={1}
        disabled={run.generating}
        placeholder="Dig deeper, or steer the research…"
        aria-label="Continue the research"
        className="max-h-32 min-h-9 w-full resize-none overflow-y-auto bg-transparent text-xs leading-relaxed outline-none placeholder:text-muted-foreground disabled:opacity-60"
      />
      <div className={COMPOSER_TOOLBAR_CLASS}>
        {/* The model box stays outside the group, so a folded row puts it on
            the Send line instead of a third line of its own. */}
        <div className={COMPOSER_PICKERS_CLASS.researchReply}>
          <IntentPicker value={depth} onChange={setDepth} />
          {/* The agent is fixed for the conversation — a quiet label, not a picker. */}
          <span
            className="shrink-0 text-[11px] text-muted-foreground"
            title="The agent can't change mid-conversation"
          >
            {AGENT_LABEL[run.agent]}
          </span>
        </div>
        <ModelPicker
          value={model}
          onChange={setModel}
          agent={run.agent}
          className={COMPOSER_MODEL_CLASS.researchReply}
        />
        <span className="hidden truncate text-[11px] text-muted-foreground @min-[39rem]/composer:inline">
          ↵ send · ⇧↵ newline
        </span>
        <DisabledReasonButton
          size="sm"
          wrapperClassName="ml-auto"
          className="min-w-16"
          disabled={!text.trim() || hold !== null}
          reason={hold ? SEND_HOLD_REASON[hold] : null}
          onClick={submit}
        >
          Send
        </DisabledReasonButton>
      </div>
    </div>
  );
}

/** Why the follow-up can't be sent right now, or null when it can. */
function sendHold(run: ResearchRun): SendHold | null {
  if (run.generating) return "generating";
  const phase = distillPhase(run);
  if (phase !== "idle") return phase;
  return null;
}
