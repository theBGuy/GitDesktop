import { create } from "zustand";
import { bumpNavVersion } from "@/features/sessions/navVersion";
import { isWatchingAgentSurface } from "@/features/sessions/watching";
import {
  type AgentKind,
  appendTranscriptNote,
  appendTranscriptText,
  appendTranscriptTool,
  type ContextPack,
  cancelAgentSession,
  ensureTranscriptText,
  extractContextPack,
  noticeEffect,
  type ReviewEvent,
  runAgentSession,
  type TranscriptSegment,
} from "@/lib/ai/agent";
import {
  HOST_HOME_CLEANUP,
  READS_REPO_BY_PATH,
  WEB_PAGE_READS,
} from "@/lib/ai/agent-capabilities";
import { createRunCleaner, foldersKnown } from "@/lib/ai/own-folders";
import {
  buildResearchDistillPrompt,
  buildResearchFollowUp,
  buildResearchPrompt,
  extractResearchReport,
} from "@/lib/ai/prompt";
import { cleanupHostAgentHome } from "@/lib/ai/sandbox";
import { terminalErrorMessage } from "@/lib/ai/terminal-error";
import { presentError } from "@/lib/error-summary";
import { readRepoInstructions } from "@/lib/git/api";
import { emitNotification } from "@/lib/notifications/emit";
import { norm } from "@/lib/repo-key";
import { loadSettings } from "@/lib/settings/api";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { invoke } from "@/lib/tauri/invoke";
import { toastError } from "@/lib/toast";
import { loadPersistedResearch, savePersistedResearch } from "./persistence";

/** Where a saved Research report is written, relative to the repo root: the app's committed
 *  `.gitdesktop/` metadata folder, so it shows in Changes and is the user's to commit — we
 *  never commit it. */
const RESEARCH_REPORT_DIR = ".gitdesktop/research";

/** Fire-and-forget removal of a run's per-session agent folder (the agents in
 *  `HOST_HOME_CLEANUP`), logging a failure: it never blocks a removal or restart. */
function cleanUpHostHome(run: { agent: AgentKind; sessionId: string }) {
  if (!HOST_HOME_CLEANUP[run.agent]) return;
  void cleanupHostAgentHome(run.sessionId).catch((e) =>
    console.error("[research] session folder cleanup failed", e),
  );
}

/** Which research persona drives a turn. "brainstorm" diverges (breadth, options);
 *  "deep" investigates one direction (depth, cited). Set at creation, but the user
 *  can switch it mid-session from the follow-up composer (like switching models). */
export type ResearchDepth = "brainstorm" | "deep";

/** The parsed result of a research turn — the full report markdown plus the
 *  title lifted from its first heading (sidebar row + saved file name). */
export interface ResearchReport {
  title: string;
  report: string;
}

/** A completed earlier turn of a research session, kept so the whole conversation
 *  stays visible (the current turn lives in the run's top-level fields). */
export interface ResearchHistoryTurn {
  /** The user's message for this turn — "" for turn 1 (its topic is the header). */
  prompt: string;
  /** Interleaved render (persisted; absent only on turns saved before this field
   *  existed → falls back to `text`). */
  segments?: TranscriptSegment[];
  /** The turn's streamed prose, cleaned; empty after a run whose CLI sent its answer
   *  whole. Persisted, so the session survives a reload. */
  text: string;
  report: ResearchReport | null;
  costUsd: number | null;
  /** The persona this turn ran in — so the canvas can mark where the session
   *  switched modes (brainstorm ↔ deep). Absent on runs persisted before this
   *  field existed → treated as "no switch". */
  depth?: ResearchDepth;
}

/** Prefill for the research composer: a topic + persona (from the agent-research
 *  hotkey). Going deeper on a brainstorm happens by switching the persona
 *  mid-session in the follow-up composer, not by seeding a separate run. */
export interface ResearchSeed {
  /** The repo this seed was raised in. The Agent tab lives under `<Activity>`, so
   *  an unconsumed seed outlives a repo switch — the consumer matches on this
   *  rather than prefilling another repo's composer. */
  repoPath: string;
  topic?: string;
  depth?: ResearchDepth;
}

/** A seed as recorded on its run — `repoPath` is absent on runs persisted before
 *  the repo axis existed, so readers of a rehydrated seed must handle its absence. */
export type StoredResearchSeed = Omit<ResearchSeed, "repoPath"> & {
  repoPath?: string;
};

export interface ResearchGenerateArgs extends ResearchSeed {
  /** Which CLI runs the research — each uses its own native web tools. */
  agent: AgentKind;
  model: string;
  effort: string;
  topic: string;
  depth: ResearchDepth;
}

/**
 * One concurrent research run — a web-enabled READ-ONLY agent conversation. Turn 1 explores
 * (repo + web) and streams a cited markdown report; a follow-up resumes the SAME conversation
 * so the agent keeps its sources in context. Never writes: the per-CLI read-only toolset
 * (read + web tools, no Edit/Write/Bash) is the hard guarantee.
 */
export interface ResearchRun {
  id: string;
  repoPath: string;
  agent: AgentKind;
  model: string;
  effort: string;
  depth: ResearchDepth;
  /** The conversation's stable uuid: `--session-id` on turn 1, `--resume` after.
   *  Every turn cancels by its own run id (its `TurnToken`), never this. */
  sessionId: string;
  /** The CLI's native resume id captured on turn 1; unset until then. */
  nativeSessionId: string | null;
  /** The original topic + persona, for the sidebar row + canvas header. */
  origin: { topic: string; depth: ResearchDepth } | null;
  /** The seed this run was started from, so a re-run can reopen the composer. */
  seed: StoredResearchSeed | null;
  /** Completed earlier turns, oldest first — shown above the current turn so the
   *  whole research session stays visible (the current turn is the fields below). */
  history?: ResearchHistoryTurn[];
  /** The current turn's user message — "" for turn 1 (topic is the header); a
   *  follow-up shows this as a "You" bubble above its transcript. */
  currentPrompt?: string;
  generating: boolean;
  /** True while a "Turn into a Plan" handoff is running its one-shot distill turn
   *  (resumes the conversation to synthesize a plan brief), and still true while a
   *  stopped distill settles. Transient UI state only: deliberately NOT persisted (see
   *  persistence.ts `toPersisted`), so a reload can never resurrect a stuck flag. */
  distilling?: boolean;
  /** True from a Stop on the running distill until that distill's command settles,
   *  when the raw report is handed off. Transient like `distilling`, never persisted. */
  distillStopping?: boolean;
  /** The user stopped this run mid-turn (Stop). Idle but restartable; tells the
   *  canvas to offer Restart instead of treating partial output as a report. */
  stopped: boolean;
  /** The latest turn's streamed prose, cleaned (replaced each turn); empty after a
   *  run whose CLI sent its answer whole. `segments` keep the links to local files
   *  and the user's own folders. */
  text: string;
  /** Transient tool-activity note (e.g. "Searching the web…"). */
  status: string;
  /** The interleaved render of the latest turn — prose runs + tool steps in order
   *  (`text` is the streamed prose, cleaned; empty after a run whose CLI sent its
   *  answer whole). Persisted; absent only on runs saved before this field existed →
   *  the transcript falls back to `text`. */
  segments?: TranscriptSegment[];
  /** Parsed report (title + markdown), set when the turn completes. */
  report: ResearchReport | null;
  /** The latest turn's reported cost (USD), its plan-brief distills included; null if
   *  unreported. {@link researchCost} is the whole run's. */
  costUsd: number | null;
  /** Repo-relative path of the saved report file once saved (null = unsaved). */
  reportPath: string | null;
  error: string | null;
}

/** A research run's total cost: every turn's own, not just the latest. */
export function researchCost(
  run: Pick<ResearchRun, "history" | "costUsd">,
): number {
  return (run.history ?? []).reduce(
    (sum, t) => sum + (t.costUsd ?? 0),
    run.costUsd ?? 0,
  );
}

/** Where a run's "Turn into a Plan" distill stands; "stopping" is a Stop waiting for
 *  the distill's command to settle. The canvas and the sidebar both read this. */
export type DistillPhase = "idle" | "distilling" | "stopping";

export function distillPhase(
  run: Pick<ResearchRun, "distilling" | "distillStopping">,
): DistillPhase {
  if (!run.distilling) return "idle";
  return run.distillStopping ? "stopping" : "distilling";
}

interface ResearchState {
  /** All concurrent research runs, in creation order. */
  runs: ResearchRun[];
  /** The research run shown in the agent canvas; null = none (shares the surface
   *  with sessions and plans — see `agentSelect.ts` for mutual exclusion). */
  activeResearchId: string | null;
  /** A seed for the activation "Research" composer (set by the agent-research
   *  hotkey), consumed by SessionActivation. */
  pendingResearchSeed: ResearchSeed | null;
  /** Whether persisted runs have loaded. Short-circuits {@link hydrate}; it is NOT
   *  what gates the autosave, which awaits a RESOLVED `hydrate()` instead, so a read
   *  that failed at startup is retried rather than written over. */
  hydrated: boolean;

  hydrate: () => Promise<void>;
  setActiveResearch: (id: string | null) => void;
  setPendingResearchSeed: (seed: ResearchSeed | null) => void;
  /** Start a new research run (creates it, selects it, streams turn 1). Returns its id. */
  start: (args: ResearchGenerateArgs) => string;
  /** Send a free-form follow-up — resumes the conversation so the agent digs deeper. `depth`
   *  is the persona for this turn (switchable mid-session; a change re-injects it inline) and
   *  `model` applies from this turn on. No-op if the run is missing, mid-turn, distilling
   *  (stopping included), or blank. */
  sendFollowUp: (
    id: string,
    message: string,
    depth: ResearchDepth,
    model: string,
  ) => void;
  /** Distill the whole session into a plan-ready brief by resuming the run's own
   *  CLI conversation for ONE synthesis turn (the agent already holds the full
   *  context). Resolves to the cleaned brief, or `null` on no-op / error / cancel /
   *  empty result — the caller then falls back to the raw session assembly. Never
   *  throws, never mutates the run's visible transcript (`text`/`segments`/`report`). */
  distillPlanBrief: (id: string) => Promise<string | null>;
  /** Save the run's report as a local Markdown file (scaffold-local-files: the
   *  user commits it, we never do). Resolves to the repo-relative path written. */
  saveReport: (id: string) => Promise<string>;
  /** Signal an in-flight turn to stop (leaves the run restartable). */
  cancel: (id: string) => void;
  /** Re-run a stopped (or errored) research run from its original topic — a fresh
   *  conversation, reusing the row. No-op while generating. */
  restart: (id: string) => void;
  /** Drop a run from the list (cancelling any in-flight turn). */
  remove: (id: string) => void;
  /** Repoint every run of a relocated repo at its new path, so they stay in the
   *  sidebar and the next autosave writes the migrated paths back (an unpatched
   *  list would re-persist the old ones over the on-disk migration). */
  relocateRepoPath: (oldPath: string, newPath: string) => void;
}

/** A filesystem-safe stem from a report title (the Rust side sanitizes again as a
 *  safety net; this just keeps the saved name readable). */
function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "research"
  );
}

/** Drop any pre-report narration, links to local files and the user's own folders:
 *  the fallback for a turn with no parsed report (stopped, failed or reloaded), and
 *  the distilled brief. `repoPath` is the run's. */
function cleanReportText(text: string, repoPath: string): string {
  const clean = createRunCleaner(repoPath);
  // Before and after the unwrap, as a settled report is.
  const t = clean(text)
    .replace(/^\s*```[a-z]*\n?/i, "")
    .replace(/```\s*$/g, "")
    .trim();
  const at = t.search(/^#{1,6}\s+\S/m);
  return clean(at > 0 ? t.slice(at).trim() : t);
}

/**
 * Assemble the whole research session into one Markdown document for saving or handing to
 * Plan: the latest report first, then each earlier turn (its question + report), kept for
 * transparency. Pre-report narration is stripped throughout.
 */
export function assembleSessionReport(run: ResearchRun): string {
  const reportOf = (text: string, report: ResearchReport | null) =>
    report?.report ?? cleanReportText(text, run.repoPath);
  const current = reportOf(run.text, run.report);
  const history = run.history ?? [];
  if (history.length === 0) return current;
  const prior = history
    .map((h) => {
      const asked = h.prompt?.trim();
      const head = asked
        ? `> **Asked:** ${asked}`
        : "> **Initial exploration**";
      return `${head}\n\n${reportOf(h.text, h.report)}`;
    })
    .join("\n\n---\n\n");
  return `${current}\n\n---\n\n## Earlier in this research session\n\n_Prior turns of this session, kept for full transparency._\n\n${prior}`;
}

/**
 * Distill every turn's tool steps (prior history + the current turn) into a
 * {@link ContextPack}, so a "Turn into a Plan" handoff carries what research already read,
 * searched, and fetched. Turns saved before segments existed contribute nothing (empty pack).
 */
export function researchRunContextPack(run: ResearchRun): ContextPack {
  return extractContextPack([
    ...(run.history ?? []).flatMap((h) => h.segments ?? []),
    ...(run.segments ?? []),
  ]);
}

/** A turn's ownership token: its identity is the ownership check, its `runId` the
 *  turn's own `agent_session` cancel id (backend cancel ids are single-use). */
interface TurnToken {
  readonly runId: string;
}
const newTurnToken = (): TurnToken => ({ runId: crypto.randomUUID() });

/** A distill's own cancel id; kept apart from `TurnToken` so a distill never takes a
 *  stopped turn's ownership. `cancelled` marks a Stop or Dismiss, so the distill hands
 *  off raw even when its command still returns a terminal event. */
interface DistillToken {
  readonly runId: string;
  cancelled: boolean;
}

/** A run's unsent follow-up: its text and any persona or model picked for it. */
export interface ResearchFollowUpDraft {
  text: string;
  depth?: ResearchDepth;
  model?: string;
}

/** Run id to its unsent follow-up. Outside the view so a draft outlives the composer's
 *  unmount (the Plan handoff navigates away); never persisted, so a reload starts
 *  empty. An empty text keeps the entry, since its picks may still be pending. */
const followUpDrafts = new Map<string, ResearchFollowUpDraft>();

/** The run's unsent follow-up, if it has one. */
export const researchFollowUpDraft = (
  runId: string,
): ResearchFollowUpDraft | undefined => followUpDrafts.get(runId);

/** Merges `patch` into the run's unsent follow-up. */
export function setResearchFollowUpDraft(
  runId: string,
  patch: Partial<ResearchFollowUpDraft>,
) {
  followUpDrafts.set(runId, {
    text: "",
    ...followUpDrafts.get(runId),
    ...patch,
  });
}

/** Drops the run's unsent follow-up (sent, or the run dismissed). */
export function clearResearchFollowUpDraft(runId: string) {
  followUpDrafts.delete(runId);
}

/**
 * Read-only research surface: each run is a resumable web-enabled agent conversation (the
 * `agent_session` backend with `readOnly: true` + `web: true` — no worktree, runs in the live
 * repo). See {@link ResearchRun} for the per-run model.
 */
export const useResearchStore = create<ResearchState>((set, get) => {
  /** The in-flight `hydrate()` attempt, so concurrent callers share one disk read
   *  (see `hydrate`). Lives in the factory closure, which runs exactly once. */
  let hydrating: Promise<void> | null = null;
  /** Run id to the token of the turn that owns it, set when the turn is requested; only
   *  the owner may start a process or write to the run. The token also carries the
   *  turn's own cancel id. */
  const turnOwners = new Map<string, TurnToken>();
  /** Run id to its running distill's token (the distill's cancel id); never read by
   *  turn code. */
  const distillOwners = new Map<string, DistillToken>();

  /** Patch one run by id — touches only that run, so concurrent runs streaming
   *  at once never clobber each other. */
  const patch = (id: string, p: Partial<ResearchRun>) =>
    set({ runs: get().runs.map((r) => (r.id === id ? { ...r, ...p } : r)) });

  /** Stream one turn of run `id` (a web-enabled read-only session turn), then
   *  parse the result into a report. `resume` continues the conversation. A first
   *  turn passes the token it minted at its request; other turns mint theirs here. */
  const runTurn = async (
    id: string,
    system: string,
    userPrompt: string,
    resume: boolean,
    owner?: TurnToken,
  ) => {
    const run0 = get().runs.find((r) => r.id === id);
    if (!run0) return;
    const token = owner ?? newTurnToken();
    turnOwners.set(id, token);
    patch(id, {
      generating: true,
      text: "",
      status: "",
      segments: [],
      report: null,
      costUsd: null,
      // Clear the saved-file marker too: a new turn re-outputs the report, so a
      // previously-saved path is stale even if this turn errors (the row would
      // otherwise show "Saved to …" next to an emptied/errored run).
      reportPath: null,
      stopped: false,
      error: null,
    });
    // True once this turn's output must stop: a cancel stopped it, or a restart, a
    // removal or a newer turn of the same run took the run from it.
    const superseded = () => {
      const cur = get().runs.find((r) => r.id === id);
      return (
        turnOwners.get(id) !== token ||
        !cur ||
        cur.sessionId !== run0.sessionId ||
        cur.stopped
      );
    };
    // A turn a newer turn, a restart or a removal replaced writes nothing at all. A
    // cancelled turn keeps its token until a newer turn takes the run, so it may still
    // arm and record its conversation id.
    const replaced = () => {
      const cur = get().runs.find((r) => r.id === id);
      return (
        turnOwners.get(id) !== token || !cur || cur.sessionId !== run0.sessionId
      );
    };
    await foldersKnown(run0.repoPath);
    // Last await before the process starts: a turn stopped or replaced during it starts
    // nothing.
    if (superseded()) return;
    let finalText = "";
    let errored = false;
    const clean = createRunCleaner(run0.repoPath);
    // Set by a reset/re-key notice: this run's next `nativeSession` replaces the
    // stored id. Run-local on purpose: a failed reset turn must not leave it armed
    // for the next run, and another run's notice must never arm this one.
    let replaceArmed = false;
    // Announce a finished run (success OR failure), but stay quiet when the user is looking
    // at this run (focused + Agent tab + selected); another tab still gets it.
    const notifyDone = (failed: boolean) => {
      const run = get().runs.find((r) => r.id === id);
      if (!run) return;
      if (isWatchingAgentSurface(get().activeResearchId, id, run.repoPath))
        return;
      const label = run.origin?.topic?.trim() || "Research";
      const headline = failed ? "Research failed" : "Research ready";
      emitNotification({
        source: "agents",
        row: {
          kind: "research-done",
          tone: failed ? "danger" : "success",
          title: headline,
          subtitle: label,
          repoPath: run.repoPath,
          repoName: repoNameFromPath(run.repoPath),
          target: { type: "agent" },
          dedupeKey: `research:${id}:${failed}`,
        },
        // Pings even while focused — the watching check above already excused the
        // one surface that would make it redundant.
        os: { title: headline, body: label, focus: "always" },
      });
    };
    try {
      await runAgentSession({
        binPath: null,
        agent: run0.agent,
        model: run0.model,
        effort: run0.effort,
        systemPrompt: system,
        userPrompt,
        // Read-only: runs in the live repo, never a worktree, and can't write.
        worktreePath: run0.repoPath,
        sessionId: run0.sessionId,
        runId: token.runId,
        resume,
        readOnly: true,
        // The web-enabled read-only profile — adds WebSearch/WebFetch, still no writes.
        web: true,
        isolation: "worktree",
        nativeSessionId: run0.nativeSessionId,
        onEvent: (ev) => {
          if (replaced()) return;
          if (ev.kind === "nativeSession") {
            // Capture once (turn 1, or the turn after a reset/re-key notice).
            const cur = get().runs.find((r) => r.id === id);
            if (cur && (replaceArmed || !cur.nativeSessionId)) {
              replaceArmed = false;
              patch(id, { nativeSessionId: ev.id });
            }
          } else if (ev.kind === "notice") {
            const effect = noticeEffect(ev);
            if (effect.replaceNativeSession) replaceArmed = true;
            const cur = get().runs.find((r) => r.id === id);
            if (effect.note && cur && !superseded())
              patch(id, {
                segments: appendTranscriptNote(cur.segments ?? [], effect.note),
              });
          } else if (superseded()) {
            return;
          } else if (ev.kind === "delta") {
            finalText += ev.text;
            const cur = get().runs.find((r) => r.id === id);
            patch(id, {
              text: clean(finalText),
              segments: appendTranscriptText(cur?.segments ?? [], ev.text),
              status: "",
            });
          } else if (ev.kind === "status") {
            patch(id, { status: ev.text });
          } else if (ev.kind === "tool") {
            const cur = get().runs.find((r) => r.id === id);
            patch(id, {
              segments: appendTranscriptTool(
                cur?.segments ?? [],
                ev.tool,
                ev.target,
              ),
              status: "",
            });
          } else if (ev.kind === "done") {
            // Prefer the terminal event's authoritative full text — except on an
            // errored Done, whose text is the failure reason and must not fold
            // into the transcript.
            if (!ev.isError && ev.text.length > finalText.length)
              finalText = ev.text;
            if (ev.costUsd != null) patch(id, { costUsd: ev.costUsd });
            // Whole-message agents (e.g. Codex) stream no deltas — fold the final
            // text in so the transcript shows it after its tool steps (uniform with
            // the other surfaces).
            const cur = get().runs.find((r) => r.id === id);
            patch(id, {
              segments: ensureTranscriptText(cur?.segments ?? [], finalText),
            });
            if (ev.isError) {
              errored = true;
              patch(id, {
                // The terminal event's OWN text — never the delta accumulation,
                // whose narration could pass the error-shape net as the "reason".
                error: terminalErrorMessage(
                  ev.text,
                  "The research agent reported an error.",
                ),
              });
            }
          } else if (ev.kind === "error") {
            errored = true;
            // Keep what a killed run wrote — a whole-message agent (codex) delivers it
            // only here, so adopt it when nothing streamed and fold it in exactly as the
            // done branch does. `errored` returns before `extractResearchReport` below,
            // so a truncated report can still never become the saved report.
            if (ev.partialText?.trim() && !finalText) {
              finalText = ev.partialText;
              const cur = get().runs.find((r) => r.id === id);
              patch(id, {
                text: clean(finalText),
                segments: ensureTranscriptText(cur?.segments ?? [], finalText),
              });
            }
            patch(id, { error: ev.message });
          }
        },
      });
    } catch (e) {
      if (superseded()) return;
      patch(id, {
        generating: false,
        status: "",
        error: presentError(e).summary,
      });
      notifyDone(true);
      return;
    }
    if (superseded()) return;
    if (errored) {
      patch(id, { generating: false, status: "" });
      notifyDone(true);
      return;
    }
    // Cleaned before the parse, which can drop only an opening fence: its closing
    // one would then make the text after it read as code. Cleaned after it too,
    // since the cleaner leaves alone what a fence labelled as code holds.
    const parsed = extractResearchReport(clean(finalText));
    const title = clean(parsed.title);
    const report = clean(parsed.report);
    if (!report.trim()) {
      patch(id, {
        generating: false,
        status: "",
        error: "The research agent returned nothing — try again.",
      });
      notifyDone(true);
      return;
    }
    patch(id, {
      generating: false,
      status: "",
      report: { title, report },
    });
    notifyDone(false);
  };

  /** Build turn 1's system + user prompt (grounded in the repo's instructions),
   *  then stream it. */
  const runFirstTurn = async (id: string, args: ResearchGenerateArgs) => {
    const { repoPath, topic, depth } = args;
    // Own the run before the awaited reads: whatever lands during them (Stop, Restart,
    // Dismiss, a newer turn) must find this turn's token, re-checked below.
    const token = newTurnToken();
    turnOwners.set(id, token);
    const [repoInstructions, settings] = await Promise.all([
      readRepoInstructions(repoPath).catch(() => null),
      loadSettings().catch(() => null),
    ]);
    // A setup that never started a process has no conversation id to record, so a Stop
    // during the reads starts nothing, unlike a started turn's Stop.
    const cur = get().runs.find((r) => r.id === id);
    if (turnOwners.get(id) !== token || !cur || cur.stopped) return;
    const { system, prompt } = buildResearchPrompt({
      depth,
      topic,
      repoName: repoNameFromPath(repoPath),
      repoInstructions,
      globalInstructions: settings?.globalInstructions ?? "",
      webPageReads: WEB_PAGE_READS[args.agent],
      readsRepoByPath: READS_REPO_BY_PATH[args.agent],
    });
    await runTurn(id, system, prompt, false, token);
  };

  return {
    runs: [],
    activeResearchId: null,
    pendingResearchSeed: null,
    hydrated: false,

    // REJECTS when the file can't be read, and leaves `hydrated` false — that flag
    // is what stands between the persistence subscription below and a whole-list
    // write, so marking it true on failure would let the next state change persist
    // a live-only snapshot over research this process never read. A store with
    // nothing saved yet resolves to `[]` (the plugin's `load()` tolerates a missing
    // file), so a throw means genuinely unreadable and the save path retries it.
    hydrate: async () => {
      if (get().hydrated) return;
      // Concurrent callers WAIT on the in-flight attempt instead of starting a
      // second read — and never skip, which would let a save proceed before the
      // merge landed. Cleared on settle so a FAILED attempt can be retried; a
      // successful one is short-circuited by `hydrated` above.
      hydrating ??= (async () => {
        const persisted = await loadPersistedResearch();
        // Merge under any runs created before hydration finished (newest wins).
        const live = new Set(get().runs.map((r) => r.id));
        set({
          runs: [...persisted.filter((p) => !live.has(p.id)), ...get().runs],
          hydrated: true,
        });
      })().finally(() => {
        hydrating = null;
      });
      return hydrating;
    },

    setActiveResearch: (activeResearchId) => {
      // Tick the agent-surface nav counter so an in-flight handoff can tell the
      // user navigated (see navVersion.ts) — covers the direct "Back" button too.
      bumpNavVersion();
      set({ activeResearchId });
    },
    setPendingResearchSeed: (pendingResearchSeed) =>
      set({ pendingResearchSeed }),

    start: (args) => {
      const id = crypto.randomUUID();
      const run: ResearchRun = {
        id,
        repoPath: args.repoPath,
        agent: args.agent,
        model: args.model,
        effort: args.effort,
        depth: args.depth,
        sessionId: crypto.randomUUID(),
        nativeSessionId: null,
        origin: { topic: args.topic, depth: args.depth },
        seed: { repoPath: args.repoPath, topic: args.topic, depth: args.depth },
        history: [],
        currentPrompt: "",
        generating: true,
        stopped: false,
        text: "",
        status: "",
        report: null,
        costUsd: null,
        reportPath: null,
        error: null,
      };
      set({
        runs: [...get().runs, run],
        activeResearchId: id,
        pendingResearchSeed: null,
      });
      void runFirstTurn(id, args);
      return id;
    },

    sendFollowUp: (id, message, depth, model) => {
      const run = get().runs.find((r) => r.id === id);
      const text = message.trim();
      // A distill turn is resuming the same conversation — treat it like generating.
      if (!run || run.generating || run.distilling || !text) return;
      // A persona change vs the turn that just ran — re-inject the new persona for
      // this and following turns (see buildResearchFollowUp).
      const switched = depth !== run.depth;
      // Keep the just-finished turn visible: snapshot it into history (with the
      // persona it ran in) before the new turn clears the current fields, so the
      // whole research session stays on screen (the current turn streams into the
      // top-level fields as before).
      patch(id, {
        history: [
          ...(run.history ?? []),
          {
            prompt: run.currentPrompt ?? "",
            segments: run.segments,
            text: run.text,
            report: run.report,
            costUsd: run.costUsd,
            depth: run.depth,
          },
        ],
        currentPrompt: text,
        depth,
        // The model for this turn onward (runTurn reads the run's current model).
        model,
      });
      const userPrompt = buildResearchFollowUp({
        message: text,
        depth,
        switched,
        webPageReads: WEB_PAGE_READS[run.agent],
        readsRepoByPath: READS_REPO_BY_PATH[run.agent],
      });
      void runTurn(id, "", userPrompt, true);
    },

    saveReport: async (id) => {
      const run = get().runs.find((r) => r.id === id);
      if (!run?.report) throw new Error("No report to save yet.");
      const rel = await invoke<string>("research_save_report", {
        repoPath: run.repoPath,
        dir: RESEARCH_REPORT_DIR,
        slug: slugify(run.report.title),
        // Save the whole session (latest report + prior turns), preamble stripped.
        content: assembleSessionReport(run),
      });
      patch(id, { reportPath: rel });
      return rel;
    },

    distillPlanBrief: async (id) => {
      const run0 = get().runs.find((r) => r.id === id);
      // No-op unless idle — a mid-turn or already-distilling run has nothing stable to resume
      // against. Claude-only: the distill runs on a FORKED session (`--fork-session`) so it
      // never pollutes the conversation; no other CLI can fork, so distilling them would append
      // to their transcript — the raw fallback (null) is the correct behavior there.
      if (
        !run0 ||
        run0.generating ||
        run0.distilling ||
        run0.agent !== "claude"
      )
        return null;
      const token: DistillToken = {
        runId: crypto.randomUUID(),
        cancelled: false,
      };
      distillOwners.set(id, token);
      patch(id, { distilling: true, distillStopping: false });
      const owns = () => distillOwners.get(id) === token;
      // Stale once this distill lost its token (Dismiss), was stopped (the cancelled
      // mark), or the run is gone, restarted or stopped — mirrors runTurn's guard.
      const superseded = () => {
        const cur = get().runs.find((r) => r.id === id);
        return (
          !owns() ||
          token.cancelled ||
          !cur ||
          cur.sessionId !== run0.sessionId ||
          cur.stopped
        );
      };
      let finalText = "";
      let errored = false;
      let result: ReviewEvent | null = null;
      // Captured in `finally` BEFORE the token is released: superseded() reads
      // ownership, so evaluating it after the release would discard every distill.
      let wasSuperseded = true;
      try {
        await foldersKnown(run0.repoPath);
        // Stopped or dismissed during the wait: nothing starts, hand off raw.
        if (superseded()) return null;
        result = await runAgentSession({
          binPath: null,
          agent: run0.agent,
          model: run0.model,
          effort: run0.effort,
          // Resume: system prompt is set only on turn 1 (empty here, like a follow-up).
          systemPrompt: "",
          userPrompt: buildResearchDistillPrompt(),
          worktreePath: run0.repoPath,
          sessionId: run0.sessionId,
          runId: token.runId,
          resume: true,
          // Fork the resumed conversation to a throwaway session: the distill reads
          // the full research context but never appends to the original transcript,
          // so a later follow-up resumes a clean conversation (no distill turn in it).
          fork: true,
          readOnly: true,
          web: true,
          isolation: "worktree",
          nativeSessionId: run0.nativeSessionId,
          // Deliberately DON'T touch text/segments/report/status/reportPath: this is
          // a background synthesis turn, the visible transcript must stay byte-identical.
          onEvent: (ev) => {
            if (ev.kind === "delta") {
              finalText += ev.text;
            } else if (ev.kind === "done") {
              // The distill has web tools, so its deltas are working narration ahead of the
              // synthesized report — the terminal event's text is the authoritative answer.
              // Adopt it whenever present (deltas only for a degenerate empty terminal event).
              if (ev.text.trim()) finalText = ev.text;
              // The distill reports only its own cost, so it adds to the current turn's; a
              // distill stopped before this event has its cost dropped, like a stopped
              // turn's.
              if (ev.costUsd != null && !superseded())
                patch(id, {
                  costUsd:
                    (get().runs.find((r) => r.id === id)?.costUsd ?? 0) +
                    ev.costUsd,
                });
              if (ev.isError) errored = true;
            } else if (ev.kind === "error") {
              // A killed distill's `partialText` is deliberately dropped: the errored
              // path hands off the RAW report, which beats a truncated synthesis of it.
              errored = true;
            }
          },
        });
      } catch {
        // A failed invoke rejects (a cancel resolves null instead) — fall through to
        // the null return.
        errored = true;
      } finally {
        // Capture the verdict BEFORE the owner releases its token (releasing it makes
        // superseded() true); only the owner clears the flags.
        wasSuperseded = superseded();
        if (owns()) {
          distillOwners.delete(id);
          if (get().runs.some((r) => r.id === id))
            patch(id, { distilling: false, distillStopping: false });
        }
      }
      // A null return is a cancel (from here or elsewhere): hand off raw.
      if (wasSuperseded || errored || result === null) return null;
      // Defensively strip a leading fence / pre-heading narration (cleanReportText
      // returns the text unchanged when there's no heading — the brief has no H1).
      const brief = cleanReportText(finalText, run0.repoPath);
      return brief.trim() ? brief : null;
    },

    cancel: (id) => {
      const run = get().runs.find((r) => r.id === id);
      // Cancel covers both a streaming turn and a running distill. A stopped distill
      // keeps the run busy (`distillStopping`, normally under a second) until its
      // command settles, however long that takes, then the handoff goes ahead with
      // the raw report; a cancel IPC that fails gives the Stop back.
      if (run?.distilling) {
        const d = distillOwners.get(id);
        if (!d) {
          // A stuck flag no distill can settle: clear it.
          patch(id, { distilling: false, distillStopping: false });
          return;
        }
        d.cancelled = true;
        if (!run.distillStopping) patch(id, { distillStopping: true });
        cancelAgentSession(d.runId).catch((e) => {
          // A Stop that never reached the backend gives the Stop back.
          if (distillOwners.get(id) !== d) return;
          d.cancelled = false;
          patch(id, { distillStopping: false });
          toastError(e);
        });
        return;
      }
      if (!run?.generating) return;
      const runId = turnOwners.get(id)?.runId;
      if (runId) void cancelAgentSession(runId);
      // Settle to a clear stopped state right away; the in-flight turn sees
      // `stopped` when its killed process returns and bails without overwriting.
      patch(id, { generating: false, status: "", stopped: true });
    },

    restart: (id) => {
      const run = get().runs.find((r) => r.id === id);
      if (!run || run.generating || run.distilling) return;
      turnOwners.delete(id);
      // The old conversation's folder goes under the id it ran as, before a new one is minted.
      cleanUpHostHome(run);
      // Fresh conversation (the stopped one was killed): a new session id so a still-resolving
      // old turn is detected as stale and bails, then re-run turn 1 from the original topic +
      // persona (a mid-session persona switch doesn't carry into a restart).
      const depth = run.origin?.depth ?? run.depth;
      patch(id, {
        sessionId: crypto.randomUUID(),
        nativeSessionId: null,
        depth,
        generating: true,
        status: "",
        stopped: false,
        costUsd: null,
        error: null,
      });
      void runFirstTurn(id, {
        repoPath: run.repoPath,
        agent: run.agent,
        model: run.model,
        effort: run.effort,
        topic: run.seed?.topic ?? run.origin?.topic ?? "",
        depth,
      });
    },

    remove: (id) => {
      const run = get().runs.find((r) => r.id === id);
      const runId = turnOwners.get(id)?.runId;
      if (run?.generating && runId) void cancelAgentSession(runId);
      // Dismiss stops a distill too, distilling or stopping.
      const d = distillOwners.get(id);
      if (d) {
        d.cancelled = true;
        void cancelAgentSession(d.runId);
      }
      if (run) cleanUpHostHome(run);
      turnOwners.delete(id);
      distillOwners.delete(id);
      clearResearchFollowUpDraft(id);
      set({
        runs: get().runs.filter((r) => r.id !== id),
        activeResearchId:
          get().activeResearchId === id ? null : get().activeResearchId,
      });
    },

    relocateRepoPath: (oldPath, newPath) => {
      // No-match guard: a fresh array would trip the persistence subscribe
      // into rewriting research.json with identical content.
      if (!get().runs.some((r) => norm(r.repoPath) === norm(oldPath))) return;
      set({
        runs: get().runs.map((r) =>
          norm(r.repoPath) === norm(oldPath) ? { ...r, repoPath: newPath } : r,
        ),
      });
    },
  };
});

// Persist the research list to disk, debounced so a streaming run's rapid updates coalesce
// (latest snapshot wins, and it captures the native session id mid-stream so a resume survives
// a restart).
//
// This is a WHOLE-LIST write, so it must never run against a list that hasn't been merged
// with disk. `hydrate()` is the gate rather than the `hydrated` flag: it no-ops once
// hydrated, and otherwise re-attempts the read the startup call may have lost to a transient
// failure (the store loader retries on the next call). Only a resolved hydrate reaches
// `savePersistedResearch`, so the snapshot always contains what was on disk plus whatever is
// live; a still-failing read rejects here and writes nothing, leaving the file intact.
let saveTimer: ReturnType<typeof setTimeout> | null = null;
useResearchStore.subscribe((state, prev) => {
  if (state.runs === prev.runs) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void useResearchStore
      .getState()
      .hydrate()
      // Read the list AFTER the merge, never the `state` this callback closed over.
      .then(() => savePersistedResearch(useResearchStore.getState().runs))
      .catch(() => undefined);
  }, 800);
});

// Load persisted research once at startup (so runs are back in the sidebar). A failure here
// is not terminal: it leaves `hydrated` false and the save path above retries, so the
// sidebar fills in as soon as the file is readable again.
void useResearchStore
  .getState()
  .hydrate()
  .catch(() => undefined);

/** The currently-selected research run, or null. Reference-stable while that run
 *  is unchanged (so streaming another run won't re-render the active one). */
export function useActiveResearchRun(): ResearchRun | null {
  return useResearchStore(
    (s) => s.runs.find((r) => r.id === s.activeResearchId) ?? null,
  );
}
