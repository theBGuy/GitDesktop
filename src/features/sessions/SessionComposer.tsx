import { StopIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { AnimatePresence, m } from "motion/react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import { usePlanStore } from "@/features/plan/store";
import { useResearchStore } from "@/features/research/store";
import { clampHighlight } from "@/features/shortcuts/palette-highlight";
import { type AgentKind, defaultAgentKind } from "@/lib/ai/agent";
import {
  CONTAINER_BLOCKED_FALLBACK,
  CONTAINER_BLOCKED_REASON,
  CONTAINER_CAPABLE,
  MCP_DISABLED_REASON,
} from "@/lib/ai/agent-capabilities";
import { estimateRunCost } from "@/lib/ai/cost";
import {
  type ContainerStatus,
  OPENCODE_IMAGE_OUTDATED_NOTE,
} from "@/lib/ai/sandbox";
import { useContainerStatus } from "@/lib/ai/sandbox-queries";
import {
  buildPrompt,
  filterCommands,
  findCommand,
  mergeCommands,
  parseSlashInvocation,
  type SlashCommand,
} from "@/lib/ai/slash";
import { clipTitleFromText } from "@/lib/clip-title";
import { fitTextareaHeight } from "@/lib/fit-textarea-height";
import { useAgentCommands, useTrackedFiles } from "@/lib/git/queries";
import { quickTransition } from "@/lib/motion";
import { asMcpServerArray } from "@/lib/settings/api";
import {
  isServerAvailable,
  isServerDefaultOn,
  mcpServerUsableBy,
  mcpSupportedFor,
} from "@/lib/settings/mcp";
import { useRepoKeys, useSettings } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { type SpaceAbove, useSpaceAbove } from "@/lib/use-space-above";
import { cn } from "@/lib/utils";
import {
  AgentPicker,
  COMPOSER_CONTAINER_CLASS,
  COMPOSER_MODEL_CLASS,
  COMPOSER_PICKERS_CLASS,
  COMPOSER_TOOLBAR_CLASS,
  type ComposerFold,
  ComposerOptions,
  type Isolation,
  type IsolationNote,
  imageMissingAgentText,
  ModelPicker,
  type RunMode,
} from "./AgentPickers";
import { EnsembleRunDialog } from "./EnsembleRunDialog";
import { type AgentSession, type PendingTask, useSessionsStore } from "./store";

/** Records a composer built from its own start state (a Settings jump or an
 *  unmount). Anything else on `pendingTask` is a handoff, never overwritten. */
const startStateStashes = new WeakSet<PendingTask>();

/** Whether SessionView would still render SessionActivation for `repoPath` (its
 *  render rules: repo view open, nothing of this repo selected). */
function newTaskSurfaceShown(repoPath: string): boolean {
  const ui = useUiStore.getState();
  if (ui.view !== "repo" || ui.repoPath !== repoPath) return false;
  const sessions = useSessionsStore.getState();
  const plans = usePlanStore.getState();
  const research = useResearchStore.getState();
  return !(
    sessions.sessions.some(
      (s) => s.id === sessions.activeId && s.repoPath === repoPath,
    ) ||
    plans.runs.some(
      (r) => r.id === plans.activePlanId && r.repoPath === repoPath,
    ) ||
    research.runs.some(
      (r) => r.id === research.activeResearchId && r.repoPath === repoPath,
    )
  );
}

const MAX_MENTIONS = 8;
/** The `@` and `/` lists' ceiling, border-box: eight 28 px rows plus the top
 *  and bottom border, so a full `@` list shows every row with no scroll. */
const LIST_MAX_PX = 226;
/** The gap between a list and the composer, on whichever side it opens. */
const LIST_GAP_PX = 4;
/** Two 28 px rows plus the border, border-box: the room above that keeps a
 *  list there. */
const LIST_FLOOR_PX = 58;

/** A list's cap and, once measured, its fixed place on the composer. */
type ListStyle = React.CSSProperties & { maxHeight: number };

/** Opens a list above the composer while the room there holds two rows or is
 *  no smaller than the room below (ties keep it above), else below; capped to
 *  the chosen side's room so the box stays inside the window. Re-decided on
 *  every measure: the list is fixed and out of flow, so its side never feeds
 *  back into the measure. */
function listPlacement(place: SpaceAbove | null): ListStyle {
  if (place === null) return { maxHeight: LIST_MAX_PX };
  const above = place.space - LIST_GAP_PX;
  const below = place.spaceBelow - LIST_GAP_PX;
  const up = above >= LIST_FLOOR_PX || above >= below;
  return {
    maxHeight: Math.min(LIST_MAX_PX, Math.max(0, up ? above : below)),
    left: place.left,
    width: place.width,
    ...(up
      ? { bottom: place.fromBottom + LIST_GAP_PX }
      : { top: place.fromTop + LIST_GAP_PX }),
  };
}

/** Scrolls `list` alone, the least that shows all of `row`. `scrollIntoView`
 *  would also scroll every scrolling ancestor, the Agent view included. */
function keepRowInList(list: HTMLElement, row: HTMLElement) {
  const top = list.getBoundingClientRect().top + list.clientTop;
  const r = row.getBoundingClientRect();
  if (r.top < top) list.scrollTop -= top - r.top;
  else if (r.bottom > top + list.clientHeight)
    list.scrollTop += r.bottom - (top + list.clientHeight);
}

/** Stable empty default so the container probe's props don't churn while settings load. */
const NO_PROVIDERS: string[] = [];

const RUNTIME_LABEL = { docker: "Docker", podman: "Podman" } as const;

/** FALLBACK reason a not-ready container disables Start, used only when the
 *  isolation note hasn't produced a specific one (see `blockedReason`). */
const CONTAINER_BLOCKED_TEXT =
  "Container isolation isn't ready — open Options for details.";

/** Why Send is held while this session's Keep or Discard runs: a hold, not a problem,
 *  so it reads muted and carries no warning icon. */
const BUSY_HOLD_TEXT = "Wait for Keep or Discard to finish.";

/**
 * The single line under the composer's Isolation control. Container is
 * pick-then-warn: it surfaces the same readiness probe Settings runs, with a
 * jump to Settings → AI. A missing runtime / stopped engine / unbuilt image also
 * blocks Start (`containerBlocked`); everything after that only WARNS — the
 * backend verifies at turn 1 anyway and over-blocking on a guess is worse. On
 * the worktree side the only note is the host-downgrade disclosure, so a drop in
 * confinement is never silent.
 */
function isolationNoteFor({
  effective,
  global,
  agent,
  perAgentCopy,
  status,
  probeFailed,
  agentInImage,
  agentBlocked,
}: {
  effective: Isolation;
  global: Isolation;
  /** The composer's seed agent — the one whose host-sandbox story is described. */
  agent: AgentKind;
  /** False in best-of-N, where the arms can each pick a different agent, so any
   *  agent-specific claim about the host sandbox could be false for some of them. */
  perAgentCopy: boolean;
  status: ContainerStatus | undefined;
  /** The probe ran and failed (not merely still loading). */
  probeFailed: boolean;
  /** `agent` is among the agent CLIs the saved image config bakes in. */
  agentInImage: boolean;
  /** `agent` can't run in a container at all, so no probe or image remedy applies. */
  agentBlocked: boolean;
}): IsolationNote | undefined {
  if (effective === "worktree") {
    if (global !== "container") return undefined;
    return {
      tone: "muted",
      text:
        agent === "codex" && perAgentCopy
          ? "Runs on the host for this session — Codex keeps its own OS-enforced sandbox."
          : "Runs on the host for this session — file writes are confined by convention, not the kernel.",
    };
  }
  if (agentBlocked)
    return {
      tone: "warn",
      text: CONTAINER_BLOCKED_REASON[agent] ?? CONTAINER_BLOCKED_FALLBACK,
    };
  // A probe that failed with nothing to show for it. (Once there IS data, a later
  // refetch failing — the recovery poll hitting a blip — shouldn't replace the
  // specific reason Start is blocked with a vaguer one.)
  if (!status)
    return probeFailed
      ? {
          tone: "warn",
          text: "Couldn't check container status — the session will verify at start.",
        }
      : { tone: "muted", text: "Checking container status…" };
  if (!status.runtime)
    return {
      tone: "warn",
      text: "No Docker or Podman found — container sessions need one installed.",
      settingsAction: true,
    };
  const runtime = RUNTIME_LABEL[status.runtime];
  if (!status.ready)
    return {
      tone: "warn",
      text: `${runtime} is installed but its engine isn't running. Start it, then try again.`,
    };
  if (!status.imagePresent)
    return {
      tone: "warn",
      text: `${runtime} is ready — build the agent image first.`,
      settingsAction: true,
    };
  // More specific than the generic "doesn't match" below — the backend rejects turn
  // 1 outright when the chosen agent isn't in the image, so name that agent. Still
  // only a warning: a stale image can legitimately carry MORE agents than the saved
  // config lists, and blocking on that guess would be worse. Skipped in best-of-N
  // for the same reason as the downgrade copy — the arms pick their own agents, so
  // naming the seed's would be as likely to mislead as to help.
  if (!agentInImage && perAgentCopy)
    return {
      tone: "warn",
      text: imageMissingAgentText(agent),
      settingsAction: true,
    };
  // Replaces the generic "doesn't match" line for opencode: one rebuild fixes both,
  // and that claim is false when the selection didn't change.
  if (status.opencodeOutdated && agent === "opencode" && perAgentCopy)
    return {
      tone: "warn",
      text: OPENCODE_IMAGE_OUTDATED_NOTE,
      settingsAction: true,
    };
  if (!status.imageMatches)
    return {
      tone: "warn",
      text: "The agent image doesn't match the current Node / agent selection — rebuild in Settings to apply.",
      settingsAction: true,
    };
  return undefined;
}

/** An in-progress `@file` mention: the query typed after `@` and the index of
 *  the `@` in the draft (so it can be replaced on selection). */
interface Mention {
  query: string;
  start: number;
}

export interface SessionComposerHandle {
  /** Load `text` into the composer for editing (focus it, caret at end). */
  setPrompt: (text: string) => void;
}

/**
 * The agent task composer: a single auto-growing box (grows with content,
 * capped, then scrolls) pinned at the bottom, with the model picker and
 * Send/Stop on its bottom edge. Enter sends, Shift+Enter newlines, `@` mentions
 * a repo file. Used both in the activation panel (no session → `start`) and the
 * conversation footer (active session → `send` a follow-up).
 */
export function SessionComposer({
  repoPath,
  session,
  examples,
  autoFocus,
  handleRef,
}: {
  repoPath: string;
  /** null = start a new session; otherwise send a follow-up to this one. */
  session: AgentSession | null;
  /** Quick-fill suggestions shown above the box while it's empty (activation). */
  examples?: string[];
  autoFocus?: boolean;
  /** Imperative handle so a turn's "Edit & resend" can load its prompt here. */
  handleRef?: React.Ref<SessionComposerHandle>;
}) {
  const start = useSessionsStore((s) => s.start);
  const startEnsemble = useSessionsStore((s) => s.startEnsemble);
  const send = useSessionsStore((s) => s.send);
  const setModel = useSessionsStore((s) => s.setModel);
  const setEffort = useSessionsStore((s) => s.setEffort);
  const setSessionMcp = useSessionsStore((s) => s.setSessionMcp);
  const cancel = useSessionsStore((s) => s.cancel);
  const creating = useSessionsStore((s) => s.creating);
  const pendingTask = useSessionsStore((s) => s.pendingTask);
  const setPendingTask = useSessionsStore((s) => s.setPendingTask);
  const sessions = useSessionsStore((s) => s.sessions);
  // The start-agent default derives from settings, so this must resolve first.
  const settings = useSettings();
  const [draft, setDraft] = useState("");
  const [startModel, setStartModel] = useState("");
  // The agent `startModel` was chosen for; null = nothing chosen yet. Any model
  // id is accepted (custom providers publish ids no suggestion list carries), so
  // list membership can't decide whether a model still fits the agent.
  const [startModelAgent, setStartModelAgent] = useState<AgentKind | null>(
    null,
  );
  const [startEffort, setStartEffort] = useState("");
  // An explicit pick for a NEW session; null = follow the Settings default.
  // Derived during render — no effect — so settings arriving late can't clobber
  // a pick, and a later Settings change moves the unpicked default.
  const [startAgentPick, setStartAgentPick] = useState<AgentKind | null>(null);
  const startAgent: AgentKind =
    startAgentPick ?? defaultAgentKind(settings.data);
  // A model belongs to the agent it was chosen for; "" = the account default.
  // Derived, so every path that can move the agent — the picker, a stash restore,
  // settings landing — drops a model that agent wasn't given.
  const startModelForAgent = startModelAgent === startAgent ? startModel : "";
  // MCP servers opted into for a NEW session. null = "use the default" (every
  // enabled registry server); a concrete array once the user picks. Frozen at
  // turn 1, so it only matters before a session exists.
  const [startMcp, setStartMcp] = useState<string[] | null>(null);
  // Isolation for a NEW session. null = follow the global Settings → AI value; a
  // concrete pick overrides it for THIS session only. Agent-independent, so it
  // deliberately survives an agent switch.
  const [startIsolation, setStartIsolation] = useState<Isolation | null>(null);
  // Run mode for a NEW task: a single session, or best-of-N. The mode picker is
  // always clickable (the Send button isn't, until you type), so you can choose
  // best-of-N first; Send then follows the mode.
  const [mode, setMode] = useState<RunMode>("single");
  // Best-of-N: the resolved prompt held while the arm/cost dialog is open (the
  // dialog picks how many arms and each arm's agent/model/effort).
  const [ensembleOpen, setEnsembleOpen] = useState(false);
  const [pendingEnsemble, setPendingEnsemble] = useState("");
  // Honest upfront estimate from what past sessions actually cost (see cost.ts).
  const costEstimate = useMemo(() => estimateRunCost(sessions), [sessions]);
  const [mention, setMention] = useState<Mention | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  // An in-progress `/command` (the query typed after the leading `/`). Only
  // ever set when `/` opens the draft, so it owns the whole draft on selection.
  const [slash, setSlash] = useState<{ query: string } | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  // Prompt-history navigation (terminal-style Up/Down recall). `histIndex` null
  // = showing the live draft; `histStash` holds that draft while browsing.
  const [histIndex, setHistIndex] = useState<number | null>(null);
  const [histStash, setHistStash] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  // Ties the disabled-Send explanation to the button via aria-describedby.
  const blockedId = useId();
  // The record this composer stashed for a Settings round-trip. The consume effect
  // skips exactly that record (by identity) rather than latching shut, so if the
  // composer ever stops unmounting on the jump (e.g. an <Activity> refactor) a
  // LATER handoff record still consumes normally. Dies with the unmount today.
  const stashedRef = useRef<PendingTask | null>(null);
  // Set by a submit that hands the draft to a new session or a Best-of-N run: the
  // composer then unmounts under that session, and the next new task starts from
  // defaults. A start that made nothing releases it, and so does a new draft
  // (typing or an example chip).
  const startedRef = useRef(false);

  const running = session?.running ?? false;
  const fold: ComposerFold = session ? "reply" : "task";
  // This session's Keep or Discard is in flight (the composer never mounts for a
  // kept session, so Resume never applies here).
  const busy = useSessionsStore(
    (s) => session != null && s.busyId === session.id,
  );
  const model = session ? session.model : startModelForAgent;
  // Agent is fixed once a session exists; while starting, it's user-selectable.
  const agent = session ? session.agent : startAgent;
  const onModel = session
    ? (m: string) => setModel(session.id, m)
    : (m: string) => {
        setStartModel(m);
        setStartModelAgent(startAgent);
      };
  // Effort is changeable mid-session (like model). Mapped per-CLI in Rust (Codex
  // config, Copilot/opencode flags, Claude thinking keyword).
  const effort = session ? session.effort : startEffort;
  const onEffort = session
    ? (e: string) => setEffort(session.id, e)
    : setStartEffort;
  // Your sent prompts, oldest→newest, for Up/Down recall.
  const history = session ? session.turns.map((t) => t.prompt) : [];

  const setDraftCaretEnd = (text: string) => {
    setDraft(text);
    requestAnimationFrame(() => {
      const ta = ref.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(text.length, text.length);
    });
  };

  // Load a prompt into the box from outside (a turn's "Edit & resend").
  // biome-ignore lint/correctness/useExhaustiveDependencies: only uses stable setters/ref
  useImperativeHandle(
    handleRef,
    () => ({
      setPrompt: (text: string) => {
        setMention(null);
        setHistIndex(null);
        setDraftCaretEnd(text);
      },
    }),
    [],
  );

  // The start state as a pendingTask record: the one builder for the Settings jump
  // and the unmount stash, so both restore through the consume effect below.
  const buildStash = (): PendingTask => {
    const task: PendingTask = {
      repoPath,
      prompt: draft,
      // null = no explicit pick, so there's nothing to restore — collapse to absent.
      // For agent that's load-bearing: the jump lands on the panel hosting Default
      // agent, so an unpicked composer must follow a value changed there, not pin
      // the stale derived one.
      isolation: startIsolation ?? undefined,
      agent: startAgentPick ?? undefined,
      model: startModel,
      // Pinned even when the agent isn't: the model has to come back knowing
      // which agent it was for, or the restore can't tell it still fits.
      modelAgent: startModelAgent ?? undefined,
      effort: startEffort,
      mode,
      // Verbatim: null here MEANS "follow the default set", so it must survive.
      mcpServers: startMcp,
    };
    startStateStashes.add(task);
    return task;
  };

  // Leaving with a start state (an overlay view such as Settings, closing the
  // repo, selecting a session, plan or research run, or an <Activity> hide) keeps
  // it on pendingTask for the next new-task composer of this repo. A record for
  // another repo is never consumed here; it stays until a later write replaces it.
  const stashOnLeave = useEffectEvent((stillInDocument: boolean) => {
    if (session || startedRef.current) return;
    if (
      draft === "" &&
      startModel === "" &&
      startModelAgent === null &&
      startEffort === "" &&
      startAgentPick === null &&
      startMcp === null &&
      startIsolation === null &&
      mode === "single"
    )
      return;
    const { pendingTask: current, setPendingTask: put } =
      useSessionsStore.getState();
    // The jump's record is already there, or a handoff is waiting: keep either.
    if (
      current &&
      (current === stashedRef.current || !startStateStashes.has(current))
    )
      return;
    // Unmounted while SessionView still shows the new-task surface: only a
    // SessionActivation mode switch does that, and a record there would make its
    // handoff effect force Delegate mode straight back.
    if (!stillInDocument && newTaskSurfaceShown(repoPath)) return;
    const task = buildStash();
    stashedRef.current = task;
    put(task);
  });
  useEffect(() => {
    // Read at setup: refs detach before an unmount's cleanup, and the node stays
    // in the document only when an <Activity> hide (or StrictMode) runs it.
    const node = ref.current;
    // Shown again after a hide: this instance kept its state, so it takes back the
    // record the hide left (the consume effect skips that one by identity).
    const own = stashedRef.current;
    const store = useSessionsStore.getState();
    if (own && store.pendingTask === own) store.setPendingTask(null);
    return () => stashOnLeave(node?.isConnected ?? false);
  }, []);

  // Seed the new-session composer from a handoff ("Implement this issue" / the
  // plan canvas's "Implement now"). Only the activation composer (no session)
  // consumes it; clear it once loaded so it doesn't re-seed. The Agent tab lives
  // under <Activity>, so this effect runs when the tab becomes visible — by which
  // point SessionActivation has forced "Delegate" mode and mounted this composer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: stable setters/ref only
  useEffect(() => {
    if (
      session ||
      !pendingTask ||
      pendingTask === stashedRef.current ||
      pendingTask.repoPath !== repoPath
    )
      return;
    setMention(null);
    setSlash(null);
    setHistIndex(null);
    setDraftCaretEnd(pendingTask.prompt);
    // A record stashed by the "Set up in Settings…" jump carries the whole
    // start-state so the round-trip can't silently change what will run; a plain
    // handoff carries none of it. Tested with `!== undefined` throughout: "" and
    // null are REAL values (default model, "follow the default MCP set"), not
    // absences. Plain setState — the agent-change RESET lives in AgentPicker's
    // onChange, so restoring an agent doesn't wipe the model restored with it.
    if (pendingTask.isolation !== undefined)
      setStartIsolation(pendingTask.isolation);
    if (pendingTask.agent !== undefined) setStartAgentPick(pendingTask.agent);
    if (pendingTask.model !== undefined) {
      setStartModel(pendingTask.model);
      // `modelAgent` is the record's own answer; `agent` is the fallback for a
      // handoff that set a model without one. Absent from both = nothing pins the
      // model, so it's released rather than re-aimed at whatever agent now applies.
      setStartModelAgent(pendingTask.modelAgent ?? pendingTask.agent ?? null);
    }
    if (pendingTask.effort !== undefined) setStartEffort(pendingTask.effort);
    if (pendingTask.mode !== undefined) setMode(pendingTask.mode);
    if (pendingTask.mcpServers !== undefined)
      setStartMcp(pendingTask.mcpServers);
    setPendingTask(null);
  }, [session, pendingTask, repoPath]);

  const recallOlder = () => {
    if (history.length === 0) return;
    if (histIndex === null) setHistStash(draft);
    const i =
      histIndex === null ? history.length - 1 : Math.max(0, histIndex - 1);
    setHistIndex(i);
    setDraftCaretEnd(history[i]);
  };
  const recallNewer = () => {
    if (histIndex === null) return;
    if (histIndex < history.length - 1) {
      const i = histIndex + 1;
      setHistIndex(i);
      setDraftCaretEnd(history[i]);
    } else {
      setHistIndex(null);
      setDraftCaretEnd(histStash);
    }
  };

  // Auto-grow the textarea with its content up to ~10 lines, then scroll.
  // biome-ignore lint/correctness/useExhaustiveDependencies: resize on draft change
  useLayoutEffect(() => {
    if (ref.current) fitTextareaHeight(ref.current, 160);
  }, [draft]);

  // `@file` mentions: list the worktree's tracked files (or the repo's, before a
  // session exists). Only fetched once a mention is being typed.
  const baseDir = session?.worktreePath ?? repoPath;
  const tracked = useTrackedFiles(baseDir, mention !== null && !!baseDir);
  const matches = useMemo(() => {
    if (!mention) return [];
    const all = tracked.data ?? [];
    const q = mention.query.toLowerCase();
    const hits = q ? all.filter((f) => f.toLowerCase().includes(q)) : all;
    return hits.slice(0, MAX_MENTIONS);
  }, [mention, tracked.data]);

  // `/` menu: built-ins + the SELECTED agent's discovered commands AND skills
  // (project + global, incl. the canonical `.agents/skills`) + the user's custom
  // commands (Settings → Slash commands). Discovery is fetched lazily once the
  // draft is a slash invocation, keyed on the repo ROOT (not the worktree) so it
  // stays cached across the session's worktree transition, and on the agent
  // (each CLI reads different dirs).
  const customCommands = settings.data?.customCommands;
  // Scope/override lookup keys for this repo (identity + raw path), so a
  // repo-scoped server or per-repo override set from a sibling worktree is
  // OFFERED here. A plain query hook (no effects) — safe under <Activity>.
  const repoKeys = useRepoKeys(repoPath);
  // MCP registry (Settings → MCP servers) → the new-session opt-in, narrowed to
  // the servers OFFERED in THIS repo (in scope and not per-repo "off"). Default
  // selection is the per-repo "on" set; the picker lets you pare it down. Applied to
  // Claude/Copilot/opencode (host or container) and Codex (container) — see
  // `mcpSupportedFor`; the picker self-hides when empty.
  const mcpRegistry = useMemo(
    () =>
      asMcpServerArray(settings.data?.mcpServers).filter((s) =>
        isServerAvailable(s, repoKeys),
      ),
    [settings.data?.mcpServers, repoKeys],
  );
  // Isolation for a NEW session: the global setting unless the composer's Options
  // popover overrode it. Fixed at creation, so an ACTIVE session has none here (its
  // own `session.isolation` governs, below). Derived during render — no effect.
  const globalIsolation: Isolation =
    settings.data?.agentIsolation ?? "worktree";
  // Resolved ONCE (override ?? global) and reused by the gate, the note, and the
  // radio value below, so the warn line and the Send gate can never disagree.
  const resolvedStartIsolation: Isolation = startIsolation ?? globalIsolation;
  const effectiveIsolation = !session ? resolvedStartIsolation : undefined;
  // What the effort row asks with: never the "worktree" fallback before
  // settings resolved, since the run may start containerized.
  const effortIsolation: Isolation | null = session
    ? session.isolation
    : (startIsolation ?? (settings.data ? globalIsolation : null));
  const isContainer = effectiveIsolation === "container";
  // Container readiness, probed lazily and shared with Settings → AI (same query
  // key, so one Docker/Podman check serves both). Only while a new session is
  // actually set to run in a container AND the Agent tab is showing (a backstop:
  // an <Activity>-hidden subtree already fetches nothing).
  const agentTabShowing = useUiStore((s) => s.repoTab === "agent");
  const openSettings = useUiStore((s) => s.openSettings);
  const containerStatus = useContainerStatus({
    nodeVersion: settings.data?.agentImageNodeVersion ?? "",
    providers: settings.data?.agentImageProviders ?? NO_PROVIDERS,
    enabled: !session && isContainer && agentTabShowing && !!settings.data,
  });
  // A RESOLVED "can't run containers" blocks Start; loading (no data yet) never
  // does, and a stale image, a missing agent, or a probe that couldn't run only warn.
  const probe = containerStatus.data;
  const probeFailed = containerStatus.isError;
  // Whether the saved image config bakes in the agent this session would run.
  const imageAgents: readonly AgentKind[] | undefined =
    settings.data?.agentImageProviders;
  const agentInImage = imageAgents?.includes(startAgent) ?? false;
  const containerBlocked =
    isContainer &&
    !!probe &&
    (!probe.runtime || !probe.ready || !probe.imagePresent);
  // A single new session whose agent can't run in a container. Best-of-N is left to
  // the dialog, which judges each arm's own agent.
  const agentContainerBlocked =
    !session &&
    mode === "single" &&
    isContainer &&
    !CONTAINER_CAPABLE[startAgent];
  // Every hold Send and Enter respect that comes with a stated reason.
  const sendBlocked = containerBlocked || agentContainerBlocked;
  // Until settings resolve the global isolation is unknown, so the readiness gate
  // hasn't run — but start() reads settings itself and would happily launch a
  // container session. Hold Start for those milliseconds. Deliberately silent:
  // it's a load, not a problem. A settings load that FAILED is deliberately NOT
  // pending — holding Send forever would be the worse bug. Residual: start()'s
  // own loadSettings() can succeed where the query errored and launch per the
  // real setting while the row showed the worktree fallback — it errs toward
  // MORE confinement than displayed, and turn 1 re-checks readiness in Rust.
  const settingsPending = !session && !settings.data && !settings.isError;
  const canSubmit =
    !running &&
    !creating &&
    draft.trim().length > 0 &&
    !sendBlocked &&
    !settingsPending &&
    !busy;
  // The one line under the Isolation control — a container-readiness warning or the
  // host-downgrade disclosure. Hoisted out of the JSX so the blocked strip and the
  // best-of-N toast can name the SPECIFIC reason instead of the generic fallback.
  const isolationNote = session
    ? undefined
    : isolationNoteFor({
        effective: resolvedStartIsolation,
        global: globalIsolation,
        agent: startAgent,
        // Best-of-N arms each pick their own agent, so no agent-specific claim
        // (host sandbox, image membership) can be made.
        perAgentCopy: mode !== "ensemble",
        status: probe,
        probeFailed,
        agentInImage,
        agentBlocked: agentContainerBlocked,
      });
  const blockedReason = isolationNote?.text ?? CONTAINER_BLOCKED_TEXT;
  // Send's one stated reason: a container that isn't ready (a problem with a
  // remedy) wins over the busy hold.
  let sendReason: string | null = null;
  if (busy) sendReason = BUSY_HOLD_TEXT;
  if (sendBlocked) sendReason = blockedReason;
  let reasonLineClass = "sr-only";
  if (busy) reasonLineClass = "text-[11px] text-muted-foreground";
  if (sendBlocked)
    reasonLineClass = "flex items-start gap-1.5 text-[11px] text-foreground";
  // The note's "Set up in Settings…" jump. Opening Settings unmounts
  // RepositoryView (App.tsx renders it behind `view === "repo"`), which would take
  // this composer's draft AND its isolation pick with it — a task typed, switched
  // to Container, then sent to Settings to build the image would come back empty
  // and silently back on the host. Stash both on the existing pendingTask record
  // first; the activation composer re-seeds from it on remount.
  const openIsolationSettings = () => {
    // `openSettings` flips the view inside a view-transition callback (see
    // lib/view-transition.ts — `doc.startViewTransition(() => flushSync(update))`),
    // so the stash below commits a render BEFORE the unmount. Without the ref the
    // consume effect would eat the record in that window and there'd be nothing
    // left to restore; holding the record itself skips it by IDENTITY, so the
    // remounted composer (fresh ref) consumes normally.
    const task = buildStash();
    stashedRef.current = task;
    setPendingTask(task);
    openSettings("ai", "agent-sandbox");
  };
  // Servers the chosen agent can actually run (Codex = local/stdio only).
  const mcpServersForAgent = useMemo(
    () => mcpRegistry.filter((s) => mcpServerUsableBy(s, startAgent)),
    [mcpRegistry, startAgent],
  );
  const enabledMcpIds = useMemo(
    () =>
      mcpServersForAgent
        .filter((s) => isServerDefaultOn(s, repoKeys))
        .map((s) => s.id),
    [mcpServersForAgent, repoKeys],
  );
  const effectiveMcp = startMcp ?? enabledMcpIds;
  // Where `mcpSupportedFor` refuses the agent and isolation, the section shows the
  // agent's stated reason in place of its servers, or nothing when it has none.
  const mcpUsable = mcpSupportedFor(startAgent, isContainer);
  const mcpDisabledReason = mcpUsable
    ? undefined
    : MCP_DISABLED_REASON[startAgent];
  // For an ACTIVE session the agent + isolation are fixed, so gate on the session's
  // own values and let the user re-pick servers (applies from the next turn).
  const sessionMcpUsable = session
    ? mcpSupportedFor(session.agent, session.isolation === "container")
    : false;
  const sessionMcpServers = useMemo(
    () =>
      session
        ? mcpRegistry.filter((s) => mcpServerUsableBy(s, session.agent))
        : [],
    [mcpRegistry, session],
  );
  // The MCP config handed to the Options popover, resolved per session/mode: an
  // active session re-picks from its own usable servers; a new session (single OR
  // best-of-N) opts in (or shows the agent's reason it can't). For best-of-N the one
  // selection is SHARED — passed to every arm and filtered per-arm by agent. The
  // servers/hint follow the composer's seed agent. undefined → no MCP section.
  const composerMcp = session
    ? sessionMcpUsable
      ? {
          servers: sessionMcpServers,
          value: session.mcpServers ?? [],
          onChange: (ids: string[]) => setSessionMcp(session.id, ids),
        }
      : undefined
    : mcpUsable || mcpDisabledReason
      ? {
          servers: mcpServersForAgent,
          value: effectiveMcp,
          onChange: (ids: string[]) => setStartMcp(ids),
          disabledReason: mcpDisabledReason,
        }
      : undefined;
  const discovered = useAgentCommands(
    repoPath,
    agent,
    draft.startsWith("/") && !!repoPath,
  );
  const commands = useMemo(
    () => mergeCommands(discovered.data ?? [], customCommands ?? [], agent),
    [discovered.data, customCommands, agent],
  );
  // Show the full set (scrollable) — no narrowing required to browse.
  const slashMatches = useMemo(
    () => (slash ? filterCommands(commands, slash.query) : []),
    [slash, commands],
  );
  // The one cursor per popup that the marker, aria and Enter read: either list
  // can shrink under a stored index (a refetch, an agent switch).
  const mentionActive = clampHighlight(mentionIndex, matches.length);
  const slashActive = clampHighlight(slashIndex, slashMatches.length);
  // The lists are fixed so a scrolling view under a short window can't clip
  // them, and open on whichever side of the composer has room, capped to it.
  const [listAnchorRef, anchorPlace] = useSpaceAbove<HTMLDivElement>(
    mention !== null || slash !== null,
  );
  const listStyle = listPlacement(anchorPlace);

  const clearDraft = () => {
    setDraft("");
    setMention(null);
    setSlash(null);
    setHistIndex(null);
  };

  // A start that made no session gives back what the user typed (not the expanded
  // command), only into an empty draft and only while the open repository is still the
  // one it was typed in (read from the store: a hidden <Activity> runs no effects).
  const restoreDraft = (typed: string, typedIn: string) => {
    if (useUiStore.getState().repoPath !== typedIn) return;
    setDraft((cur) => (cur === "" ? typed : cur));
  };

  const dispatch = (text: string, typed: string) => {
    if (session) send(session.id, text);
    else {
      startedRef.current = true;
      const typedIn = repoPath;
      void start(
        repoPath,
        text,
        startModelForAgent,
        startAgent,
        startEffort,
        undefined,
        // MCP runs in the supported (agent, isolation) combos — pass only the
        // agent-runnable picks (the rest are filtered out for this agent).
        mcpUsable
          ? effectiveMcp.filter((id) =>
              mcpServersForAgent.some((s) => s.id === id),
            )
          : undefined,
        // Absent unless explicitly picked — start() then reads the global setting.
        startIsolation ?? undefined,
      ).then(
        (id) => {
          if (id !== null) return;
          startedRef.current = false;
          restoreDraft(typed, typedIn);
        },
        (e: unknown) => {
          startedRef.current = false;
          restoreDraft(typed, typedIn);
          toastError(e);
        },
      );
    }
  };

  // Expand a known `/command` client-side (no CLI parses `/cmd` headless) so the
  // agent and transcript see the final prompt. Returns null when the input was a
  // client-only command already handled here (e.g. /clear), so submit stops.
  const resolvePrompt = (text: string): string | null => {
    const invocation = parseSlashInvocation(text);
    if (invocation) {
      const cmd = findCommand(commands, invocation.name);
      if (cmd?.action === "clear") {
        clearDraft();
        return null;
      }
      if (cmd) return buildPrompt(cmd, invocation.args);
    }
    return text; // unknown command falls through and is sent literally
  };

  const submit = () => {
    // Container isolation that isn't ready — or settings that haven't resolved, so
    // readiness was never checked: Enter must respect the same gates the Send
    // button does (the composer's warn line explains the first one).
    if (sendBlocked || settingsPending) return;
    // Best-of-N mode: the primary action opens the arm/cost dialog instead of
    // starting one session (the dialog runs the fan-out).
    if (!session && mode === "ensemble") {
      openEnsemble();
      return;
    }
    const text = draft.trim();
    if (!text || running || creating) return;
    // A Keep, Discard or Resume in flight refuses the send, so the draft stays.
    if (session && useSessionsStore.getState().busyId === session.id) return;
    const prompt = resolvePrompt(text);
    if (prompt === null) return;
    const typed = draft;
    dispatch(prompt, typed);
    clearDraft();
  };

  // Best-of-N (activation only): resolve the draft, then open the arm/cost dialog
  // to pick how many ways and each arm's agent/model/effort before spending.
  const openEnsemble = () => {
    const text = draft.trim();
    if (!text || running || creating) return;
    const prompt = resolvePrompt(text);
    if (prompt === null) return;
    setPendingEnsemble(prompt);
    setEnsembleOpen(true);
  };

  // Approved in the dialog: fan out one session per arm on the same task. The MCP
  // selection is SHARED across arms — pass the seed-agent-runnable picks; each arm's
  // start() + runTurn then drop any its own agent/isolation can't use.
  const runEnsemble = (
    arms: { agent: AgentKind; model: string; effort: string }[],
  ) => {
    if (!pendingEnsemble) return;
    // The probe can resolve blocked while the arm/cost dialog sits open. Confirming
    // then would fan out N doomed arms — but the dialog has already closed itself,
    // so say why rather than appear to do nothing.
    if (containerBlocked) {
      toast.error(blockedReason);
      return;
    }
    const mcp = mcpUsable
      ? effectiveMcp.filter((id) => mcpServersForAgent.some((s) => s.id === id))
      : undefined;
    startedRef.current = true;
    const typed = draft;
    const typedIn = repoPath;
    void startEnsemble(
      repoPath,
      pendingEnsemble,
      arms,
      mcp,
      // Every arm runs the same way — arms differ by agent/model/effort only.
      startIsolation ?? undefined,
    ).then((ids) => {
      if (ids.length > 0) return;
      startedRef.current = false;
      restoreDraft(typed, typedIn);
    });
    clearDraft();
    setPendingEnsemble("");
  };

  // Recompute the active mention from the text up to the caret: an `@` at the
  // start or after whitespace, followed by the (space-free) query.
  const syncMention = (value: string, caret: number) => {
    const m = value.slice(0, caret).match(/(?:^|\s)@([^\s@]*)$/);
    if (m) {
      setMention({ query: m[1], start: caret - m[1].length - 1 });
      setMentionIndex(0);
    } else {
      setMention(null);
    }
  };

  // The slash menu only opens at the very start of the draft, before any space
  // (it autocompletes the command NAME — arguments come after). Once a space is
  // typed the menu closes and the args phase begins.
  const syncSlash = (value: string, caret: number) => {
    const m = value.slice(0, caret).match(/^\/([a-zA-Z0-9][\w-]*)?$/);
    if (m) {
      setSlash({ query: m[1] ?? "" });
      setSlashIndex(0);
    } else {
      setSlash(null);
    }
  };

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const caret = e.target.selectionStart ?? value.length;
    startedRef.current = false;
    setDraft(value);
    setHistIndex(null); // typing detaches from history browsing
    syncMention(value, caret);
    syncSlash(value, caret);
  };

  const insertMention = (path: string) => {
    const ta = ref.current;
    if (!mention || !ta) return;
    const before = draft.slice(0, mention.start);
    // Replace the whole `@query` token, not just up to the caret, and only add a
    // trailing space if there isn't one already (no double space mid-sentence).
    const rest = draft.slice(mention.start + 1 + mention.query.length);
    const sep = rest.startsWith(" ") ? "" : " ";
    setDraft(`${before}@${path}${sep}${rest}`);
    setMention(null);
    const pos = before.length + 1 + path.length + sep.length;
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(pos, pos);
    });
  };

  // Picking a command from the `/` menu. Actions (e.g. /clear) run immediately;
  // prompt commands complete the name with a trailing space so the user can
  // type arguments, then Enter expands and sends.
  const selectSlash = (cmd: SlashCommand) => {
    if (cmd.action === "clear") {
      clearDraft();
      requestAnimationFrame(() => ref.current?.focus());
      return;
    }
    setSlash(null);
    setDraftCaretEnd(`/${cmd.name} `);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // While the `/` menu is open it owns Up/Down/Enter/Tab/Esc (when there are
    // matches), so Enter completes a command instead of sending. With no
    // matches, Enter falls through and sends the literal text.
    if (slash) {
      if (e.key === "Escape") {
        e.preventDefault();
        setSlash(null);
        return;
      }
      if (slashMatches.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashIndex((slashActive + 1) % slashMatches.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashIndex(
            (slashActive - 1 + slashMatches.length) % slashMatches.length,
          );
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          selectSlash(slashMatches[slashActive]);
          return;
        }
      } else if (e.key === "Tab") {
        e.preventDefault(); // nothing to complete
        return;
      }
    }
    // While a mention is being typed it owns Up/Down/Enter/Tab/Esc, so Enter
    // never submits half-typed `@text` (even when nothing matches yet).
    if (mention) {
      if (e.key === "Escape") {
        e.preventDefault();
        setMention(null);
        return;
      }
      if (matches.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setMentionIndex((mentionActive + 1) % matches.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setMentionIndex(
            (mentionActive - 1 + matches.length) % matches.length,
          );
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          insertMention(matches[mentionActive]);
          return;
        }
      } else if (e.key === "Enter" || e.key === "Tab") {
        // Mention active but nothing matches: dismiss it, don't send.
        e.preventDefault();
        setMention(null);
        return;
      }
    }
    // Terminal-style history: recall previous prompts with Up/Down — but only
    // when the caret is on the first/last line, so multi-line editing still
    // moves the caret normally.
    if (!mention && !slash && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const ta = ref.current;
      const collapsed = ta?.selectionStart === ta?.selectionEnd;
      const start = ta?.selectionStart ?? 0;
      if (
        e.key === "ArrowUp" &&
        history.length > 0 &&
        collapsed &&
        !draft.slice(0, start).includes("\n")
      ) {
        e.preventDefault();
        recallOlder();
        return;
      }
      if (
        e.key === "ArrowDown" &&
        histIndex !== null &&
        collapsed &&
        !draft.slice(start).includes("\n")
      ) {
        e.preventDefault();
        recallNewer();
        return;
      }
    }
    // Enter sends; Shift+Enter is a newline. Ignore IME composition commits.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <>
      <div className="flex flex-col gap-2">
        {examples && draft.length === 0 && (
          <div className="flex flex-wrap gap-1.5">
            {examples.map((ex) => (
              <button
                key={ex}
                type="button"
                onClick={() => {
                  startedRef.current = false;
                  setDraft(ex);
                }}
                className="border px-2 py-1 text-[11px] text-foreground/70 transition-colors hover:bg-muted hover:text-foreground focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
              >
                {ex}
              </button>
            ))}
          </div>
        )}
        <div ref={listAnchorRef} className="relative">
          {mention && (
            <MentionList
              matches={matches}
              index={mentionActive}
              loading={tracked.isPending}
              query={mention.query}
              style={listStyle}
              onPick={insertMention}
              onHover={setMentionIndex}
            />
          )}
          {slash && (
            <SlashList
              matches={slashMatches}
              index={slashActive}
              loading={discovered.isPending && draft.startsWith("/")}
              query={slash.query}
              style={listStyle}
              onPick={selectSlash}
              onHover={setSlashIndex}
            />
          )}
          <div
            className={cn(
              "flex flex-col gap-2 border border-input bg-transparent p-3 transition-colors focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/50 dark:bg-input/30",
              COMPOSER_CONTAINER_CLASS,
            )}
          >
            <textarea
              ref={ref}
              autoFocus={autoFocus}
              value={draft}
              onChange={onChange}
              onKeyDown={onKeyDown}
              rows={1}
              aria-label={
                session ? "Reply to the agent" : "Describe a task for the agent"
              }
              aria-autocomplete="list"
              aria-expanded={mention !== null || slash !== null}
              aria-controls={
                mention
                  ? "session-mention-list"
                  : slash
                    ? "session-slash-list"
                    : undefined
              }
              aria-activedescendant={
                mention && matches.length > 0
                  ? `session-mention-${mentionActive}`
                  : slash && slashMatches.length > 0
                    ? `session-slash-${slashActive}`
                    : undefined
              }
              placeholder={
                session
                  ? "Reply to the agent…  (@ file, / command)"
                  : "Describe a task for the agent…  (@ file, / command)"
              }
              className="max-h-40 min-h-9 w-full resize-none overflow-y-auto bg-transparent text-xs leading-relaxed outline-none placeholder:text-muted-foreground"
            />
            {/* Why Send is disabled, in LAYOUT FLOW: the global setting alone
                can put you here, where a hover-only tooltip would be the sole
                explanation. Carries the SPECIFIC reason and is what Send's
                aria-describedby points at. Reasons Settings can fix carry the
                remedy here too; an engine that isn't running has no
                `settingsAction` (Settings can't start a daemon) and gets none. */}
            <p
              role="status"
              // Mounted unconditionally: a live region created together with its
              // text announces unreliably, so the region has to pre-exist and only
              // its CONTENT change. `sr-only` (not `hidden`) keeps the empty state
              // in the accessibility tree while taking it out of flow entirely, so
              // the column's flex gap shows no phantom row.
              className={reasonLineClass}
            >
              {sendBlocked ? (
                <>
                  <WarningCircleIcon
                    weight="fill"
                    className="mt-px size-3.5 shrink-0"
                    aria-hidden
                  />
                  {/* The id sits on the REASON alone so Send's aria-describedby
                      doesn't read the remedy button's label as its description;
                      role="status" on the parent still announces both together. */}
                  <span id={blockedId}>{blockedReason}</span>
                  {isolationNote?.settingsAction ? (
                    // Same handler as the popover's button — it stashes the whole
                    // start-state before navigating, so a bare openSettings here
                    // would silently lose the draft and every pick.
                    <Button
                      variant="ghost"
                      size="sm"
                      className="-mt-0.5 h-6 shrink-0 px-1.5 text-[11px] text-muted-foreground"
                      onClick={openIsolationSettings}
                    >
                      Set up in Settings…
                    </Button>
                  ) : null}
                </>
              ) : null}
              {!sendBlocked && busy ? (
                <span id={blockedId}>{BUSY_HOLD_TEXT}</span>
              ) : null}
            </p>
            <div className={COMPOSER_TOOLBAR_CLASS}>
              {/* The pickers take a line of their own in a narrow pane. The
                  group renders `false` in place under Best-of-N (each arm picks
                  in the dialog), so Options keeps its slot and an open popover
                  survives a Run mode flip. */}
              {(session || mode === "single") && (
                <div className={COMPOSER_PICKERS_CLASS[fold]}>
                  {!session && (
                    <AgentPicker
                      value={startAgent}
                      onChange={(a) => {
                        setStartAgentPick(a);
                        setStartModel(""); // model lists differ between agents
                        setStartModelAgent(null);
                        setStartMcp(null); // re-derive the new agent's default servers
                      }}
                    />
                  )}
                  <ModelPicker
                    value={model}
                    onChange={onModel}
                    agent={agent}
                    className={COMPOSER_MODEL_CLASS[fold]}
                  />
                </div>
              )}
              <ComposerOptions
                effort={session || mode === "single" ? effort : undefined}
                onEffort={session || mode === "single" ? onEffort : undefined}
                effortFor={
                  session || mode === "single"
                    ? { agent, model, isolation: effortIsolation }
                    : undefined
                }
                mode={!session ? mode : undefined}
                onMode={!session ? setMode : undefined}
                isolation={
                  session
                    ? undefined
                    : {
                        value: resolvedStartIsolation,
                        onChange: setStartIsolation,
                        isOverride:
                          startIsolation !== null &&
                          startIsolation !== globalIsolation,
                        note: isolationNote,
                        onSettingsAction: openIsolationSettings,
                      }
                }
                mcp={composerMcp}
              />
              <AnimatePresence mode="wait" initial={false}>
                {running ? (
                  <m.div
                    key="stop"
                    className="ml-auto"
                    initial={{ opacity: 0, scale: 0.96 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.96 }}
                    transition={quickTransition}
                  >
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => session && cancel(session.id)}
                    >
                      <StopIcon weight="fill" />
                      Stop
                    </Button>
                  </m.div>
                ) : (
                  <m.div
                    key="send"
                    className="ml-auto"
                    initial={{ opacity: 0, scale: 0.96 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.96 }}
                    transition={quickTransition}
                  >
                    {/* A `title` on a DISABLED button never fires, so the
                        reason Send is held rides a wrapper span. */}
                    <span
                      className="inline-flex"
                      title={sendReason ?? undefined}
                    >
                      <Button
                        size="sm"
                        className="min-w-20"
                        disabled={!canSubmit}
                        aria-describedby={sendReason ? blockedId : undefined}
                        onClick={submit}
                      >
                        {creating && !session
                          ? "Starting…"
                          : !session && mode === "ensemble"
                            ? "Best-of-N…"
                            : "Send"}
                      </Button>
                    </span>
                  </m.div>
                )}
              </AnimatePresence>
            </div>
          </div>
        </div>
      </div>
      <EnsembleRunDialog
        open={ensembleOpen}
        onOpenChange={setEnsembleOpen}
        seed={{
          agent: startAgent,
          model: startModelForAgent,
          effort: startEffort,
        }}
        estimate={costEstimate}
        isolation={startIsolation ?? (settings.data ? globalIsolation : null)}
        // Only a containerized run can fail on image membership; undefined means
        // the arms run on the host, where every agent is fair game — or settings
        // never loaded (an errored load doesn't hold submit), where a defined []
        // would falsely flag every arm.
        imageAgents={
          isContainer && settings.data
            ? (settings.data.agentImageProviders ?? [])
            : undefined
        }
        onRun={runEnsemble}
      />
    </>
  );
}

function MentionList({
  matches,
  index,
  loading,
  query,
  style,
  onPick,
  onHover,
}: {
  matches: string[];
  index: number;
  loading: boolean;
  query: string;
  /** The cap and fixed place on whichever side of the composer has room. */
  style: ListStyle;
  onPick: (path: string) => void;
  onHover: (i: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  // Keep the highlighted row visible as it moves, as the cap shrinks and as a
  // typed filter replaces the rows under a scrolled list.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-scroll on cap and query change
  useEffect(() => {
    const row = document.getElementById(`session-mention-${index}`);
    if (listRef.current && row) keepRowInList(listRef.current, row);
  }, [index, style.maxHeight, query]);

  return (
    <div
      ref={listRef}
      id="session-mention-list"
      role="listbox"
      aria-label="Repository files"
      style={style}
      className="fixed z-20 overflow-x-hidden overflow-y-auto border bg-popover shadow-md ring-1 ring-foreground/10"
    >
      {matches.length === 0 ? (
        <p className="px-2.5 py-2 text-[11px] text-muted-foreground">
          {loading ? "Loading files…" : `No files match “${query}”.`}
        </p>
      ) : (
        matches.map((f, i) => {
          const slash = f.lastIndexOf("/");
          const dir = slash >= 0 ? f.slice(0, slash + 1) : "";
          const name = slash >= 0 ? f.slice(slash + 1) : f;
          return (
            <button
              key={f}
              id={`session-mention-${i}`}
              role="option"
              aria-selected={i === index}
              type="button"
              // mousedown (not click) so the textarea doesn't blur before insert
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(f);
              }}
              onMouseMove={() => onHover(i)}
              className={cn(
                "flex w-full min-w-0 items-baseline gap-1.5 px-2.5 py-1.5 text-left text-xs",
                i === index
                  ? "bg-accent text-accent-foreground"
                  : "hover:bg-muted/60",
              )}
            >
              <span
                onMouseEnter={clipTitleFromText}
                className="truncate font-medium"
              >
                {name}
              </span>
              {dir && (
                <PathText
                  path={dir}
                  className="text-[11px] text-muted-foreground"
                />
              )}
            </button>
          );
        })
      )}
    </div>
  );
}

/** The `/command` autocomplete popover. Mirrors MentionList: a keyboard-driven
 *  listbox on whichever side of the composer has room, mouse hover/select via
 *  mousedown (so the textarea keeps focus). Repo/custom commands carry a small
 *  source badge. */
function SlashList({
  matches,
  index,
  loading,
  query,
  style,
  onPick,
  onHover,
}: {
  matches: SlashCommand[];
  index: number;
  loading: boolean;
  query: string;
  /** The cap and fixed place on whichever side of the composer has room. */
  style: ListStyle;
  onPick: (cmd: SlashCommand) => void;
  onHover: (i: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  // Keep the highlighted row visible as it moves, as the cap shrinks and as a
  // typed filter replaces the rows under a scrolled list.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-scroll on cap and query change
  useEffect(() => {
    const row = document.getElementById(`session-slash-${index}`);
    if (listRef.current && row) keepRowInList(listRef.current, row);
  }, [index, style.maxHeight, query]);

  return (
    <div
      ref={listRef}
      id="session-slash-list"
      role="listbox"
      aria-label="Slash commands"
      style={style}
      className="fixed z-20 overflow-x-hidden overflow-y-auto border bg-popover shadow-md ring-1 ring-foreground/10"
    >
      {matches.length === 0 ? (
        <p className="px-2.5 py-2 text-[11px] text-muted-foreground">
          {loading ? "Loading…" : `No commands or skills match “/${query}”.`}
        </p>
      ) : (
        matches.map((c, i) => {
          // One small right-aligned tag: skills and native CLI commands stand
          // out, then custom, then global scope. Project-scoped agent commands
          // get none (the default).
          const badge =
            c.kind === "skill"
              ? "skill"
              : c.kind === "native"
                ? "built-in"
                : c.source === "custom"
                  ? "custom"
                  : c.scope === "global"
                    ? "global"
                    : null;
          return (
            <button
              key={`${c.kind}:${c.name}`}
              id={`session-slash-${i}`}
              role="option"
              aria-selected={i === index}
              type="button"
              // mousedown (not click) so the textarea doesn't blur before select
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(c);
              }}
              onMouseMove={() => onHover(i)}
              className={cn(
                "flex w-full min-w-0 items-baseline gap-1.5 px-2.5 py-1.5 text-left text-xs",
                i === index
                  ? "bg-accent text-accent-foreground"
                  : "hover:bg-muted/60",
              )}
            >
              {/* The name never shrinks, capped at 60% of the row (past it, it
                  truncates and the hover title names it); the hint and the
                  description give up their width first; the badge stays. */}
              <span
                onMouseEnter={clipTitleFromText}
                className="max-w-[60%] shrink-0 truncate font-medium"
              >
                /{c.name}
              </span>
              {c.argumentHint && (
                <span
                  onMouseEnter={clipTitleFromText}
                  className="min-w-0 truncate text-[11px] text-muted-foreground"
                >
                  {c.argumentHint}
                </span>
              )}
              <span
                onMouseEnter={clipTitleFromText}
                className="min-w-0 truncate text-[11px] text-muted-foreground"
              >
                {c.description}
              </span>
              {badge && (
                <span
                  className={cn(
                    "ml-auto shrink-0 text-[10px] uppercase tracking-wide",
                    c.kind === "skill"
                      ? "text-primary/80"
                      : "text-muted-foreground/70",
                  )}
                >
                  {badge}
                </span>
              )}
            </button>
          );
        })
      )}
    </div>
  );
}
