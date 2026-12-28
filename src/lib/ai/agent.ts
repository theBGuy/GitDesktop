import { Channel } from "@tauri-apps/api/core";
import type { AppSettings } from "@/lib/settings/api";
import { invoke } from "@/lib/tauri/invoke";
import { type ChannelGate, createChannelGate } from "./stream-settle";
import type { AiProviderId } from "./types";

const AGENT_KINDS = [
  "claude",
  "codex",
  "copilot",
  "opencode",
  "antigravity",
] as const;

/** Which agent CLI the Rust backend should drive. Derived from the list so a new
 *  entry widens the type and `isAgentKind` together. */
export type AgentKind = (typeof AGENT_KINDS)[number];

/** Whether a raw value names an agent CLI — a picker hands back its select's
 *  own value (`string | null`), and an unrecognized one falls back to a
 *  default. */
export function isAgentKind(value: unknown): value is AgentKind {
  return (
    typeof value === "string" &&
    (AGENT_KINDS as readonly string[]).includes(value)
  );
}

/** Mirrors the Rust `AuthStatus`. `unreachable` = the sign-in check never got an
 *  answer on the credential (an outage); only About's gh/glab rows produce it. */
export type AuthStatus = "authed" | "notAuthed" | "unreachable" | "unknown";

export interface AgentInfo {
  found: boolean;
  path: string | null;
  version: string | null;
  authed: AuthStatus;
  /** The backend's standing sentence for a binary it will not run (an opencode
   *  outside the supported range, an Antigravity too old or on an unsupported
   *  platform), else null. Antigravity's platform sentence can come with
   *  `found: false`. Rendered verbatim; only its presence is ever tested.
   *  Optional: older literals omit it. */
  unsupported?: string | null;
}

/** A normalized tool category for the activity timeline (mirrors the Rust
 *  `normalize_tool` output). Drives the icon + verb shown per step. */
export type AgentToolKind =
  | "read"
  | "search"
  | "list"
  | "edit"
  | "write"
  | "run"
  | "web-fetch"
  | "web-search"
  | "task"
  | "other";

/** Notices that show nothing: a successful sign-in copy is the expected case. Sessions
 *  only: a review notice lost in a channel gap comes back under a code this set
 *  doesn't hold, so a silent code sent by a review would then show. */
const NOTICE_SILENT: ReadonlySet<string> = new Set(["signInsCopied"]);

/** What a store does with one notice: `note` is the text to show, or null. An
 *  unknown code shows its text. */
export function noticeEffect(ev: { code: string; text: string }): {
  note: string | null;
} {
  const shown =
    !NOTICE_SILENT.has(ev.code) &&
    typeof ev.text === "string" &&
    ev.text.trim() !== "";
  return { note: shown ? ev.text : null };
}

/** Streaming events from `agent_review`, mirroring the Rust `ReviewEvent`. */
export type ReviewEvent =
  | { kind: "delta"; text: string }
  | { kind: "status"; text: string }
  /** One structured tool step (read/edit/run/web-fetch/…) for the activity
   *  timeline; `tool` is the normalized category, `target` the thing it acted on. */
  | { kind: "tool"; tool: AgentToolKind; target: string | null }
  | { kind: "done"; text: string; isError: boolean; costUsd: number | null }
  /** Terminal failure. `partialText` carries output a whole-message CLI (Codex)
   *  accumulated but never streamed as deltas — null when the run's text already
   *  streamed. `timedOut` marks the backend's own kill at the run deadline. Both keys
   *  always ship (see `review_event_wire_shape_is_camel_case`). */
  | {
      kind: "error";
      message: string;
      partialText: string | null;
      timedOut: boolean;
    }
  /** The CLI's own id for its conversation. Reviews ignore it. */
  | { kind: "nativeSession"; id: string }
  /** A one-line note that is not the agent's output; `code` says what a store does
   *  with it (`noticeEffect`), `text` is the finished sentence or empty. An
   *  Antigravity review sends each of its notes as a `status` followed by this event
   *  with the same sentence; a Copilot review sends its one, about repository
   *  instructions it couldn't take along, as this event alone. */
  | { kind: "notice"; code: string; text: string };

/** The provider id each agent kind belongs to — a total map, so a new kind can't
 *  silently lose its provider. Both directions read it, so the relation has a
 *  single definition. */
const KIND_PROVIDERS: Record<AgentKind, AiProviderId> = {
  claude: "claude-cli",
  codex: "codex-cli",
  copilot: "copilot-cli",
  opencode: "opencode-cli",
  antigravity: "antigravity-cli",
};

/** Maps a review provider id to its backend agent kind, or null if not a CLI. */
export function providerKind(provider: AiProviderId): AgentKind | null {
  return (
    (Object.keys(KIND_PROVIDERS) as AgentKind[]).find(
      (k) => KIND_PROVIDERS[k] === provider,
    ) ?? null
  );
}

/** The inverse of {@link providerKind}: the review provider id an agent kind is
 *  configured under. */
export function kindProvider(kind: AgentKind): AiProviderId {
  return KIND_PROVIDERS[kind];
}

/** The agent a new session starts on: the explicit Settings → AI default when set,
 *  else the main AI provider when it's an agent CLI, else Claude, including while
 *  settings are still loading. */
export function defaultAgentKind(
  settings?: Pick<AppSettings, "defaultAgent" | "ai">,
): AgentKind {
  if (!settings) return "claude";
  return (
    settings.defaultAgent ?? providerKind(settings.ai.provider) ?? "claude"
  );
}

/** Resolves the CLI binary and reports version + login status for Settings. */
export const detectAgentCli = (kind: AgentKind, path?: string) =>
  invoke<AgentInfo>("agent_detect", {
    kind,
    binPath: path?.trim() || null,
  });

/** The model ids the CLI itself lists, for the model pickers' live catalog.
 *  Empty for the kinds whose CLI exposes no catalog. */
export const listAgentModels = (kind: AgentKind, path?: string) =>
  invoke<string[]>("agent_models", { kind, binPath: path?.trim() || null });

/** One effort level as the backend judges it for a model: selectable exactly
 *  when `variant` is non-null, else `reason` says why not. */
interface EffortLevelState {
  level: string;
  variant: string | null;
  reason: string | null;
}

/** Which effort levels a model offers. `perModel: false` = the agent takes any
 *  level (neither opencode nor Antigravity, or opencode 1.x on the host);
 *  Antigravity answers `perModel: true` with every level withheld and its reason. */
export interface EffortSupport {
  perModel: boolean;
  levels: EffortLevelState[];
  reason: string | null;
}

/** Asks the agent CLI which effort levels `model` offers, with the binary and
 *  isolation its run will use. Spawns the host CLI for opencode. */
export const listAgentEffortLevels = ({
  kind,
  binPath,
  model,
  isolation,
}: {
  kind: AgentKind;
  binPath: string | null;
  model: string;
  isolation: string | null;
}) =>
  invoke<EffortSupport>("agent_effort_levels", {
    kind,
    binPath,
    model,
    isolation,
  });

export interface AgentReviewArgs {
  kind: AgentKind;
  /** Explicit binary path, or null to auto-detect. */
  binPath: string | null;
  model: string;
  /** Reasoning/effort level ("" = provider default; else low/medium/high/xhigh).
   *  Mapped per-CLI in Rust (Codex/Copilot/opencode flags, Claude thinking keyword). */
  effort: string;
  systemPrompt: string;
  /** The diff-bearing prompt, fed to the CLI on stdin. */
  userPrompt: string;
  repoPath: string;
  /** The run reviews a commit, and the caller prepared `repoPath` at it when the
   *  run reads the repository. Reviews only; default off. */
  atCommit?: boolean;
  /** Tier 2: allow the agent read-only access to the repo for context. */
  repoAware: boolean;
  /** Attach GitDesktop's own read-only MCP server (`gitdesktop` tools) to the run so an
   *  agentic reviewer can pull the PR diff, whole or one file at a time, read files at any
   *  ref, blame, and list PR comments. Reviews only; default off. */
  mcpSelf?: boolean;
  /** Kill-timeout override for the run, in seconds (clamped backend-side to
   *  60–7200); null/absent = the backend's tier defaults (300s, 1200s agentic). */
  timeoutSecs?: number | null;
  /** True only for flows the user's Review-timeout setting governs (the AI reviews).
   *  Drives the timed-out message's settings hint, so generation and Debug-with-AI — which
   *  share this command — don't advertise a knob that can't help them. */
  timeoutConfigurable?: boolean;
  /** True makes an Antigravity run send no `delta`: its `done` alone carries the
   *  answer (the last text step's text), so an append-only caller never paints the
   *  narration that streams ahead of it. The other CLIs ignore it. */
  wholeAnswer?: boolean;
  /** Caller-generated id used to cancel this run via `cancelAgentReview`. */
  reviewId: string;
  onEvent: (event: ReviewEvent) => void;
}

/** How long a terminal the command returned waits for the channel's own copy
 *  (and any deltas still in flight ahead of it) before it is replayed. */
export const CHANNEL_TERMINAL_WAIT_MS = 5000;

/** Hands one event to a consumer; a throwing consumer is logged and skipped. */
function safeDeliver(
  onEvent: (event: ReviewEvent) => void,
  event: ReviewEvent,
): void {
  try {
    onEvent(event);
  } catch (e) {
    console.error("[agent] event handler failed", e);
  }
}

/** A channel for one agent run, gated so `onEvent` sees at most one terminal,
 *  after every delta the channel delivers before it. A throwing consumer is logged
 *  and skipped: a handler that throws must never stall the channel's ordered queue. */
function gatedChannel(onEvent: (event: ReviewEvent) => void): {
  channel: Channel<ReviewEvent>;
  gate: ChannelGate;
} {
  const gate = createChannelGate({
    boundMs: CHANNEL_TERMINAL_WAIT_MS,
    deliver: (event) => safeDeliver(onEvent, event),
  });
  const channel = new Channel<ReviewEvent>();
  channel.onmessage = gate.onMessage;
  return { channel, gate };
}

/** `agent_review`'s return: its terminal (null when cancelled) and the text of
 *  every notice the run sent, in send order, the channel's copies included. */
interface AgentReviewReply {
  terminal: ReviewEvent | null;
  notices: string[];
}

/** Reads `agent_review`'s reply without trusting its shape: a reply that is not an
 *  object, or carries no object `terminal`, reads as a null terminal, which the
 *  settle machine reports as incomplete unless a cancel was asked for. */
function readReviewReply(reply: unknown): AgentReviewReply {
  if (typeof reply !== "object" || reply === null) {
    return { terminal: null, notices: [] };
  }
  const { terminal, notices } = reply as Record<string, unknown>;
  return {
    terminal:
      typeof terminal === "object" && terminal !== null
        ? (terminal as ReviewEvent)
        : null,
    notices: Array.isArray(notices)
      ? notices.filter((n): n is string => typeof n === "string")
      : [],
  };
}

/**
 * Runs a streaming review through the agent CLI. Resolves with the run's
 * terminal event once `onEvent` has received a terminal (after every delta the
 * channel delivers before it), or at once with `null` when the run was cancelled.
 */
export async function runAgentReview(
  args: AgentReviewArgs,
): Promise<ReviewEvent | null> {
  const { channel, gate } = gatedChannel(args.onEvent);
  const reply = await invoke<AgentReviewReply>("agent_review", {
    kind: args.kind,
    binPath: args.binPath,
    model: args.model,
    effort: args.effort,
    systemPrompt: args.systemPrompt,
    userPrompt: args.userPrompt,
    repoPath: args.repoPath,
    atCommit: Boolean(args.atCommit),
    repoAware: args.repoAware,
    mcpSelf: Boolean(args.mcpSelf),
    timeoutSecs: args.timeoutSecs ?? null,
    timeoutConfigurable: Boolean(args.timeoutConfigurable),
    wholeAnswer: Boolean(args.wholeAnswer),
    reviewId: args.reviewId,
    onEvent: channel,
  });
  const { terminal, notices } = readReviewReply(reply);
  await gate.finish(terminal, notices);
  return terminal;
}

/** Signals an in-flight review to stop (kills the subprocess). */
export const cancelAgentReview = (reviewId: string) =>
  invoke<void>("agent_review_cancel", { reviewId });
