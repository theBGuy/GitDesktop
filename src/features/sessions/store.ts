import { toast } from "sonner";
import { create } from "zustand";
import {
  endSessionShell,
  releaseFolder,
} from "@/features/terminal/session-shells";
import {
  type AgentKind,
  appendTranscriptNote,
  appendTranscriptText,
  appendTranscriptTool,
  cancelAgentSession,
  noticeEffect,
  runAgentSession,
  type TranscriptSegment,
} from "@/lib/ai/agent";
import {
  CONTAINER_BLOCKED_FALLBACK,
  CONTAINER_BLOCKED_FALLBACK_IN_SETTINGS,
  CONTAINER_BLOCKED_REASON,
  CONTAINER_BLOCKED_REASON_IN_SETTINGS,
  CONTAINER_CAPABLE,
  HOST_HOME_CLEANUP,
} from "@/lib/ai/agent-capabilities";
import {
  cleanupContainerSandbox,
  cleanupHostAgentHome,
  stopTestContainer,
} from "@/lib/ai/sandbox";
import { terminalErrorMessage } from "@/lib/ai/terminal-error";
import { presentError } from "@/lib/error-summary";
import { gitOpState, gitStatus, pathKind } from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import { repoIdentity } from "@/lib/git/repo-identity";
import type { RepoStatus } from "@/lib/git/types";
import {
  type BranchCleanup,
  commitWorktreeAll,
  createWorktree,
  listWorktrees,
  pruneWorktrees,
  removeWorktree,
  resumeWorktree,
  squashWorktree,
  worktreeRemoveRefusal,
} from "@/lib/git/worktree";
import { splitPath } from "@/lib/git/worktree-default-path";
import { isWindows } from "@/lib/hotkeys/binding";
import { emitNotification } from "@/lib/notifications/emit";
import { asMcpServerArray, loadSettings } from "@/lib/settings/api";
import {
  isServerAvailable,
  mcpServerUsableBy,
  mcpSupportedFor,
} from "@/lib/settings/mcp";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { certainRemoveRefusal } from "@/lib/stores/worktree-removal";
import { errorMessage, isAppError } from "@/lib/tauri/invoke";
import { toastError } from "@/lib/toast";
import { bumpNavVersion } from "./navVersion";
import {
  appendEffort,
  appendMcp,
  appendModel,
  appendNativeSession,
  appendResult,
  appendTurn,
  createTranscript,
  loadPersistedSessions,
  removeTranscript,
  setKept,
} from "./persistence";
import { isWatchingAgentSurface } from "./watching";

/** The tail of the transcript write queue. */
let transcriptWrites: Promise<void> = Promise.resolve();

/** Writes run one at a time in the order they are issued: the transcript commands
 *  are async and would otherwise land in any order. A failed write is logged and
 *  never stops the next. */
const persist = (write: () => Promise<unknown>): Promise<void> => {
  transcriptWrites = transcriptWrites.then(write).then(
    () => undefined,
    (e) => console.error("[sessions] persist failed", e),
  );
  return transcriptWrites;
};

/** Settles once every transcript write issued so far has. */
export const transcriptWritesSettled = (): Promise<void> => transcriptWrites;

/** Fire-and-forget a sandbox cleanup, logging a failure; it stays off the transcript
 *  queue so a slow container removal never delays a write. */
const cleanUpSandbox = (claudeSessionId: string) =>
  void cleanupContainerSandbox(claudeSessionId).catch((e) =>
    console.error("[sessions] sandbox cleanup failed", e),
  );

/** Fire-and-forget removal of a host session's per-session agent folder, logging a
 *  failure, for the agents in `HOST_HOME_CLEANUP`. */
const cleanUpHostHome = (claudeSessionId: string) =>
  void cleanupHostAgentHome(claudeSessionId).catch((e) =>
    console.error("[sessions] session folder cleanup failed", e),
  );

export type TurnStatus = "running" | "committing" | "done" | "error";

/** One round-trip in a session: the user's message + the agent's response, and
 *  the per-turn checkpoint commit it produced. */
export interface SessionTurn {
  prompt: string;
  /** Streamed assistant narration for this turn. */
  narration: string;
  status: TurnStatus;
  /** Transient tool-activity note while running. */
  statusText: string;
  /** The interleaved render of this turn — prose runs + tool steps in order (`narration` is
   *  the same prose concatenated, kept for persistence/parsing). In-memory only; absent on a
   *  reloaded session, where the renderer falls back to `narration`. */
  segments?: TranscriptSegment[];
  /** This turn's checkpoint commit. Null = nothing committed: the turn changed
   *  nothing, never reached its agent, or its edits are still uncommitted. */
  commitHash: string | null;
  costUsd: number | null;
  error: string | null;
  /** The turn's agent hasn't started. In-memory only: a turn that ends with it still
   *  set (a setup failure, a Stop before the spawn) can own no edits, so leftovers are
   *  never committed under it. A reloaded turn carries none and reads as one that ran. */
  unstarted?: boolean;
}

export interface AgentSession {
  /** Stable id (the worktree dir name + branch suffix). */
  id: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  /** Commit the worktree was created from — base for the cumulative diff. */
  base: string;
  /** Latest checkpoint commit (= base until a turn's edits are committed). */
  headHash: string;
  /** Claude session uuid: `--session-id` on turn 1, `--resume` after. Every turn
   *  cancels by its own run id (`turnRunIds`), never this. */
  claudeSessionId: string;
  /** Current model for the next turn ("" = account default). Changeable mid-session. */
  model: string;
  /** Reasoning/effort level for the next turn ("" = provider default; else
   *  low/medium/high/xhigh). Changeable mid-session; mapped per-CLI in Rust. */
  effort: string;
  /** Isolation mode, fixed at creation: "worktree" (host: starts in the session
   *  worktree; only Codex's OS sandbox confines its commands) or "container" (inside
   *  a Docker/Podman container). */
  isolation: "worktree" | "container";
  /** Which CLI drives the session, fixed at creation. */
  agent: AgentKind;
  /** Ids of the MCP servers this session opted into (resolved to their registry
   *  definitions at each turn). Changeable mid-session; absent/empty = no MCP. */
  mcpServers?: string[];
  /** The CLI's native resume id, captured from turn 1 (Codex thread, opencode
   *  session, Antigravity conversation in the session's own folder), so a host
   *  session resumes the right conversation. Unset for Claude / Copilot / container / pre-turn-1. */
  nativeSessionId?: string;
  /** If this session is one arm of a best-of-N ensemble, the shared id of that ensemble —
   *  set at creation, identical across members. In-memory only: siblings group within a run,
   *  not across an app restart (the sessions persist; only the grouping is ephemeral). */
  ensembleId?: string;
  /** A turn is currently streaming for THIS session (sessions run independently). */
  running: boolean;
  /** Kept: the work was finalized onto `branch` and the worktree removed to free
   *  disk; the session lingers as a resumable record. `resume` re-creates the
   *  worktree on `branch` so the conversation can continue. */
  kept: boolean;
  turns: SessionTurn[];
}

const SETTINGS_UNREAD_START =
  "Couldn't read your settings, so the session was not started. Try again.";

const SYSTEM_PROMPT =
  "You are an autonomous coding agent working inside an isolated, throwaway git " +
  "worktree — a separate checkout, so you cannot affect the user's main working " +
  "tree or branch. Implement the user's request directly by editing files in the " +
  "current directory. This is a continuing conversation: later messages refine or " +
  "build on your earlier work in this same worktree. Make focused, working changes. " +
  "A token like `@path/to/file` in the user's message is a reference to that file " +
  "in this worktree — read it for context (and edit it if the request implies). " +
  "Do NOT commit — the app commits each turn so the user can review it. When " +
  "finished with a turn, briefly summarize what you changed.";

/**
 * The handoff record that seeds the new-session composer.
 *
 * Everything past `prompt` is the composer's start-state, carried across a Settings
 * round-trip: the isolation note's "Set up in Settings…" jump unmounts RepositoryView
 * (App.tsx renders it behind `view === "repo"`), so the composer's local state would
 * otherwise be lost and the task could run as an agent the user didn't choose. A plain
 * handoff sets none of them and the composer keeps its own values.
 */
export interface PendingTask {
  repoPath: string;
  prompt: string;
  /** Absent = no explicit pick was made, so there's nothing to restore. */
  isolation?: "worktree" | "container";
  agent?: AgentKind;
  /** "" = the account default model. */
  model?: string;
  /** The agent `model` was chosen for. Recorded separately because `agent` is
   *  absent when unpicked (so a Default-agent change during the round trip is
   *  followed), which would otherwise leave the restore unable to tell a model
   *  that still fits from one aimed at the agent the user just moved away from. */
  modelAgent?: AgentKind;
  /** "" = Auto. */
  effort?: string;
  mode?: "single" | "ensemble";
  /** Stashed verbatim — `null` is meaningful (follow the per-repo default set),
   *  and is NOT the same as absent. */
  mcpServers?: string[] | null;
}

interface SessionsState {
  /** All sessions, in creation order. Each runs in its own worktree. */
  sessions: AgentSession[];
  /** The session shown in the main canvas; null = the "new session" composer. */
  activeId: string | null;
  /** A new session's worktree is being created. */
  creating: boolean;
  /** The session currently being kept/discarded (its actions are disabled). */
  busyId: string | null;
  /** Whether persisted sessions have been loaded + reconciled (gates persisting). */
  hydrated: boolean;
  /** A task to seed the new-session ("Delegate") composer — set by a handoff, consumed and
   *  cleared by the activation composer. Crosses the tab/Activity boundary without an
   *  imperative ref; `repoPath` scopes it to that repo's composer. */
  pendingTask: PendingTask | null;
  hydrate: () => Promise<void>;
  setActive: (id: string | null) => void;
  setPendingTask: (task: PendingTask | null) => void;
  start: (
    repoPath: string,
    prompt: string,
    model: string,
    agent: AgentKind,
    effort: string,
    ensembleId?: string,
    mcpServers?: string[],
    /** Per-session override of the global isolation setting (the composer's
     *  Isolation row). Absent = follow Settings → AI. */
    isolation?: "worktree" | "container",
  ) => Promise<string | null>;
  /** Best-of-N: start one session per `arm` on the SAME task, sharing one ensemble id, so
   *  they can be reviewed side by side and the best kept. Each arm runs its own
   *  agent/model/effort — diversity is the point. Returns the new ids (selects the first);
   *  the cost guardrail is the caller's job. */
  startEnsemble: (
    repoPath: string,
    prompt: string,
    arms: {
      agent: AgentKind;
      model: string;
      effort: string;
    }[],
    /** MCP server ids shared across every arm (each arm drops the ones its own
     *  agent/isolation can't use). Absent/empty = no MCP. */
    mcpServers?: string[],
    /** Per-session isolation override, shared by every arm. Absent = follow
     *  Settings → AI. */
    isolation?: "worktree" | "container",
  ) => Promise<string[]>;
  send: (id: string, prompt: string) => Promise<void>;
  setModel: (id: string, model: string) => void;
  setEffort: (id: string, effort: string) => void;
  /** Change a live session's opted-in MCP servers; applies from the next turn. */
  setSessionMcp: (id: string, mcpServers: string[]) => void;
  cancel: (id: string) => Promise<void>;
  keep: (id: string, squash: boolean) => Promise<void>;
  /** Best-of-N resolution: keep session `id` (the winner), then discard its idle,
   *  non-kept ensemble siblings. Plain keep for a session with no ensemble. */
  keepWinner: (id: string, squash: boolean) => Promise<void>;
  resume: (id: string) => Promise<void>;
  /** Deletes the session's work; the caller has asked the user. */
  discard: (id: string) => Promise<void>;
  /** A discard nobody was asked about: it stops when {@link sessionHasWork} finds work
   *  once what runs in the worktree has stopped. Resolves true, with nothing toasted,
   *  when git refuses the unforced removal over anything else: the caller asks then. */
  discardUnasked: (id: string) => Promise<boolean>;
  /** Remove a kept session's record (its branch is preserved). */
  deleteSession: (id: string) => void;
}

function newTurn(prompt: string): SessionTurn {
  return {
    prompt,
    narration: "",
    status: "running",
    statusText: "Starting the agent…",
    segments: [],
    commitHash: null,
    costUsd: null,
    error: null,
    unstarted: true,
  };
}

type Get = () => SessionsState;
type SetState = (partial: Partial<SessionsState>) => void;

/** A session loaded from disk can't have a live turn — its CLI process is gone.
 *  Mark a mid-run turn as interrupted so the session is idle (resumes on the
 *  next message). */
function markInterrupted(s: AgentSession): AgentSession {
  const i = s.turns.length - 1;
  const last = s.turns[i];
  if (
    !s.running &&
    !(last?.status === "running" || last?.status === "committing")
  )
    return { ...s, running: false };
  const turns = s.turns.slice();
  if (last)
    turns[i] = {
      ...last,
      status: last.status === "done" ? "done" : "error",
      error:
        last.status === "running" || last.status === "committing"
          ? "Interrupted by restart."
          : last.error,
      statusText: "",
    };
  return { ...s, running: false, turns };
}

/** Session id → the run id of its latest requested turn, the key `cancel` sends.
 *  Set only by `send` and `start`, at the turn's request (the backend's cancel ids
 *  are single-use, so each turn needs its own), and deleted by `removeSession`;
 *  never persisted. */
const turnRunIds = new Map<string, string>();

/** Removes a session from the list, moving `activeId` to a survivor (or null). */
function removeSession(get: Get, set: SetState, id: string) {
  turnRunIds.delete(id);
  const remaining = get().sessions.filter((s) => s.id !== id);
  const activeId =
    get().activeId === id
      ? (remaining[remaining.length - 1]?.id ?? null)
      : get().activeId;
  // Another session's Keep, Discard or Resume keeps its busy mark.
  const busyId = get().busyId === id ? null : get().busyId;
  set({ sessions: remaining, activeId, busyId });
}

/** Session id → how many of its runs haven't settled. A stopped run counts until its
 *  process returns and its edits are checkpointed, though the session reads idle. */
const unsettledRuns = new Map<string, number>();

/** Session id → the unasked discard `discardUnasked` hands to `discard`, which takes it
 *  as it starts and marks it when git refuses the removal. */
const unaskedDiscards = new Map<string, { refused: boolean }>();

/** Session id → the tail of its checkpoints, which run one at a time. */
const checkpoints = new Map<string, Promise<void>>();

/** Writes a turn's result. A second write for the same `seq` replaces the first. */
const persistResult = (id: string, seq: number, t: SessionTurn) =>
  persist(() =>
    appendResult(
      id,
      seq,
      t.status,
      t.narration,
      t.segments,
      t.commitHash,
      t.costUsd,
      t.error,
    ),
  );

/**
 * Commits what turn `turnIndex` left in the session's worktree under that turn's prompt
 * and lands the hash on the turn and the session. `finish` also ends the turn as done in
 * the same write, freeing the session when the turn is its last. Resolves to the hash
 * this call landed (null: nothing to commit); rejects when git refuses the commit.
 */
function checkpointTurn(
  get: Get,
  set: SetState,
  id: string,
  turnIndex: number,
  finish = false,
): Promise<string | null> {
  const find = () => get().sessions.find((s) => s.id === id);
  const commit = async () => {
    const prior = checkpoints.get(id);
    if (prior) await prior;
    const s = find();
    const turn = s?.turns[turnIndex];
    // The checkpoint waited for may have been this turn's own.
    if (!s || !turn || turn.commitHash || turn.status === "done") return null;
    const msg = turn.prompt.split("\n")[0].slice(0, 72).trim() || "Agent turn";
    let hash = await commitWorktreeAll(s.worktreePath, msg, s.branch);
    // A clean tree over a moved head: the agent committed its own work. Only on the
    // session's branch, the one Keep and the committed diff read.
    if (hash === null) {
      try {
        const { oid, name } = (await gitStatus(s.worktreePath)).branch;
        const known = [s.base, find()?.headHash];
        if (name === s.branch && !known.includes(oid ?? s.base)) hash = oid;
      } catch {
        // Unread counts as nothing committed.
      }
    }
    set({
      sessions: get().sessions.map((x) => {
        if (x.id !== id) return x;
        const turns = x.turns.slice();
        turns[turnIndex] = {
          ...turns[turnIndex],
          ...(finish ? { status: "done" as const, statusText: "" } : {}),
          commitHash: hash,
        };
        // `headHash` is session state and the checkpoint really landed, so it applies
        // whichever turn is last now.
        return {
          ...x,
          running: finish && turnIndex === turns.length - 1 ? false : x.running,
          turns,
          headHash: hash ?? x.headHash,
        };
      }),
    });
    return hash;
  };
  const landed = commit();
  const tail = landed.then(
    () => undefined,
    () => undefined,
  );
  checkpoints.set(id, tail);
  void tail.then(() => {
    if (checkpoints.get(id) === tail) checkpoints.delete(id);
  });
  return landed;
}

/** Whether discarding session `id` could lose work. Any doubt answers true; only a
 *  fresh status read that shows a clean tree on its own branch, still at `base`,
 *  proves it empty: off that branch, commits the agent left on it wouldn't show. */
export async function sessionHasWork(id: string): Promise<boolean> {
  const find = () =>
    useSessionsStore.getState().sessions.find((s) => s.id === id);
  const known = (s: AgentSession) =>
    s.kept || s.headHash !== s.base || unsettledRuns.has(id);
  const before = find();
  if (!before) return false;
  if (known(before)) return true;
  const status = await gitStatus(before.worktreePath).catch(() => null);
  const s = find();
  if (!s) return false;
  return (
    known(s) ||
    // A turn sent during the read can have edited after it.
    s.turns.length !== before.turns.length ||
    status === null ||
    status.entries.length > 0 ||
    status.branch.name !== s.branch ||
    status.branch.oid !== s.base
  );
}

/** Whether `s`'s worktree is gone: no folder, or one git already unregistered that holds
 *  no file. False on any doubt. Throws when such a folder holds files: a removal may have
 *  left them, but one may also have been saved there since. */
async function worktreeIsGone(s: AgentSession): Promise<boolean> {
  const { parent, name } = splitPath(s.worktreePath, isWindows);
  const kind = await pathKind(parent, name).catch(() => null);
  if (kind !== "dir") return kind === "missing";
  const left = await worktreeRemoveRefusal(s.repoPath, s.worktreePath).then(
    (read) => read.leftover,
    () => undefined,
  );
  if (left === "files")
    throw new Error(
      `Git has already removed this session's worktree, but there are still files in its folder, ${s.worktreePath}. Move out what you need, delete the folder, then keep the session again.`,
    );
  return left === "empty";
}

/** The operations git can be stopped in, in the order `switch_blocker`
 *  (src-tauri/src/git/worktree.rs) names them: a rebase's own steps leave the other
 *  markers too. */
const STOPPED_OPS = [
  ["rebasing", "rebase"],
  ["merging", "merge"],
  ["cherryPicking", "cherry-pick"],
  ["reverting", "revert"],
] as const;

/** A Keep refusal: `advice`, unless git is stopped in the middle of an operation, when it
 *  would refuse the switch or the commit `advice` asks for. */
async function keepRefusal(s: AgentSession, advice: string): Promise<Error> {
  const state = await gitOpState(s.worktreePath).catch(() => null);
  const op = STOPPED_OPS.find(([flag]) => state?.[flag])?.[1];
  return new Error(
    op
      ? `This session's worktree is in the middle of a ${op}. Finish or abort the ${op} in a terminal, then keep the session.`
      : advice,
  );
}

/** Throws when removing `s`'s worktree, as `status` shows it, would lose edits, or commits
 *  left off its branch, which git's own refusal misses. Staged-only edits pass while a
 *  squash is still to take them. */
async function refuseUnsafeStatus(
  s: AgentSession,
  status: RepoStatus,
  willSquash: boolean,
) {
  const { name } = status.branch;
  if (name !== s.branch) {
    const place = name === null ? "isn't on" : `is on ${name}, not on`;
    throw await keepRefusal(
      s,
      `This session's worktree ${place} the session's own branch, so its latest work may not be on ${s.branch}. Bring any work over and switch the worktree back to ${s.branch}, then keep the session.`,
    );
  }
  // One path can be two records (a staged deletion, then the file back on disk).
  const loose = new Set(
    status.entries
      .filter((e) => e.unstaged || (e.staged && !willSquash))
      .map((e) => e.path),
  ).size;
  if (loose === 0) return;
  const files = loose === 1 ? "1 file" : `${loose} files`;
  throw await keepRefusal(
    s,
    `This session's worktree has ${files} whose edits aren't committed. Send the agent a message to commit them, or commit them yourself, then keep the session.`,
  );
}

/** `refuseUnsafeStatus` over a fresh read; throws when the worktree can't be read. Answers
 *  false for one that is gone: it holds nothing, and no git command can run in it. */
async function refuseUnsafeKeep(
  s: AgentSession,
  willSquash: boolean,
): Promise<boolean> {
  let status: RepoStatus;
  try {
    status = await gitStatus(s.worktreePath);
  } catch (e) {
    if (await worktreeIsGone(s)) return false;
    throw e;
  }
  await refuseUnsafeStatus(s, status, willSquash);
  return true;
}

/** Runs session `id`'s LAST (already-appended) turn, counted in `unsettledRuns` until
 *  it settles. */
async function runTurn(
  get: Get,
  set: SetState,
  id: string,
  prompt: string,
  resume: boolean,
  runId: string,
) {
  unsettledRuns.set(id, (unsettledRuns.get(id) ?? 0) + 1);
  try {
    await streamTurn(get, set, id, prompt, resume, runId);
  } finally {
    const left = (unsettledRuns.get(id) ?? 1) - 1;
    if (left > 0) unsettledRuns.set(id, left);
    else unsettledRuns.delete(id);
  }
}

/**
 * Commits what the previous turn left behind, streams the agent into the last turn, then
 * commits that turn as a checkpoint, however its agent ended. Each `set` maps over the
 * CURRENT sessions array and touches only this id, so concurrent sessions don't clobber
 * each other; every write re-checks the session still exists (it may have been discarded
 * mid-stream).
 */
async function streamTurn(
  get: Get,
  set: SetState,
  id: string,
  prompt: string,
  resume: boolean,
  runId: string,
) {
  const find = () => get().sessions.find((s) => s.id === id);
  const s0 = find();
  if (!s0) return;
  // The turn this run owns, captured before the first await: a cancel + a fresh
  // prompt appends a NEW last turn while this run is still live, and turns are
  // append-only, so this index addresses the owned turn for the whole run.
  const turnIndex = s0.turns.length - 1;
  const {
    claudeSessionId,
    worktreePath,
    model,
    effort,
    isolation,
    agent,
    nativeSessionId,
  } = s0;

  const setSession = (updater: (s: AgentSession) => AgentSession) =>
    set({
      sessions: get().sessions.map((s) => (s.id === id ? updater(s) : s)),
    });
  const hasOwnTurn = (s: AgentSession) =>
    turnIndex >= 0 && turnIndex < s.turns.length;
  // Session-level fields (`running`, `nativeSessionId`) may only be written by the run
  // that still owns the LAST turn: a stale run's late write would re-enable the composer
  // over the live run (leaving it uncancellable, since `cancel` bails on `!s.running`).
  const ownsLastTurn = (s: AgentSession) => s.turns.length - 1 === turnIndex;
  const patchTurn = (p: Partial<SessionTurn>) =>
    setSession((s) => {
      if (!hasOwnTurn(s)) return s;
      const turns = s.turns.slice();
      turns[turnIndex] = { ...turns[turnIndex], ...p };
      return { ...s, turns };
    });
  // End of a turn: persist this run's now-terminal turn and, unless you're watching
  // this session live, fire an OS notification. Called once per run.
  const endTurn = () => {
    const s = find();
    const t = s?.turns[turnIndex];
    if (!s || !t) return;
    persistResult(id, turnIndex, t);
    // "Watching" = focused + this session's repo open on its Agent tab + this session
    // selected; then the streamed result is already visible, so stay quiet. Notifying
    // otherwise covers multi-session, other-repo and other-tab cases. A user Cancel is
    // intentional, so it's never announced.
    if (isWatchingAgentSurface(get().activeId, id, s.repoPath)) return;
    if (t.status === "error" && t.error === "Cancelled.") return;
    const label =
      s.turns[0]?.prompt.trim().replace(/\s+/g, " ").slice(0, 70) ||
      "Agent session";
    const failed = t.status === "error";
    const headline = failed ? "Agent failed" : "Agent finished";
    emitNotification({
      source: "agents",
      row: {
        kind: "agent-done",
        tone: failed ? "danger" : "success",
        title: headline,
        subtitle: label,
        repoPath: s.repoPath,
        repoName: repoNameFromPath(s.repoPath),
        target: { type: "agent" },
        dedupeKey: `agent:${id}:${turnIndex}`,
      },
      // Pings even while focused — the watching check above already excused the
      // one surface that would make it redundant.
      os: { title: headline, body: label, focus: "always" },
    });
  };

  // End of a turn whose agent ran but failed or was stopped: its edits are the user's
  // to judge, so they are checkpointed like a finished turn's. Not once a newer turn
  // exists: the worktree is that turn's now, and its own start took the leftovers. Nor
  // once the session is kept: Keep settled its branch and removed the worktree.
  const endUnfinishedTurn = async () => {
    const s = find();
    if (s && ownsLastTurn(s) && !s.kept) {
      try {
        await checkpointTurn(get, set, id, turnIndex);
      } catch (e) {
        const now = find();
        if (now && !now.kept)
          patchTurn({
            segments: appendTranscriptNote(
              now.turns[turnIndex]?.segments ?? [],
              `GitDesktop couldn't commit this turn's edits when it ended, so they stayed uncommitted in the session's worktree: ${presentError(e).summary}`,
            ),
          });
      }
    }
    setSession((x) => (ownsLastTurn(x) ? { ...x, running: false } : x));
    endTurn();
  };

  // Leftovers of the last turn whose agent ran, when it failed, was stopped or was cut off
  // by a restart, are committed under its own prompt before this turn's agent can add to
  // them. Here and never at launch: a second app instance shares the transcripts, and its
  // agent may still be writing. When git refuses, or that turn was already settled, they
  // ride in this turn's checkpoint, and this turn says so unless that one already does.
  // After a restart no turn is marked `unstarted`, so the turn just before this one is
  // taken as the one that ran.
  let prevIndex = turnIndex - 1;
  while (s0.turns[prevIndex]?.unstarted) prevIndex--;
  const prev = s0.turns[prevIndex];
  if (prev?.status === "error" && !prev.commitHash) {
    const hash = await checkpointTurn(get, set, id, prevIndex).catch((e) => {
      const why = presentError(e).summary;
      const { turns = [] } = find() ?? {};
      const said =
        turns[prevIndex]?.error === errorMessage(e) ||
        turns[prevIndex]?.segments?.some(
          (x) => x.type === "note" && x.text.endsWith(why),
        );
      if (!said)
        patchTurn({
          segments: appendTranscriptNote(
            turns[turnIndex]?.segments ?? [],
            `GitDesktop couldn't commit the edits an earlier turn left, so they are still uncommitted in the session's worktree: ${why}`,
          ),
        });
      return null;
    });
    const landed = find()?.turns[prevIndex];
    if (hash && landed) await persistResult(id, prevIndex, landed);
  }

  // Set by a reset/re-key notice: this run's next `nativeSession` replaces the stored
  // id. Run-local on purpose: a failed reset turn must not leave it armed for the next
  // run, and another run's notice must never arm this one.
  let replaceArmed = false;

  // Resolve the session's opted-in MCP ids against the CURRENT registry (re-read each turn,
  // so editing a server applies next turn) and drop any no longer OFFERED in this repo —
  // re-scoping a server away or setting it per-repo "off" stops it applying, matching what
  // the picker would now offer. The backend resolves secrets from the keychain.
  const mcpIds = s0.mcpServers ?? [];
  let mcpServers: ReturnType<typeof asMcpServerArray> | undefined;
  try {
    // Scope/override lookup keys for the session's repo (its worktree-stable
    // identity + the raw checkout path), so a server scoped/overridden from a
    // sibling worktree still resolves as OFFERED here.
    const repoKeys = mcpIds.length
      ? await repoIdentity(s0.repoPath).then((id) =>
          id !== s0.repoPath ? [s0.repoPath, id] : [s0.repoPath],
        )
      : [];
    mcpServers = mcpIds.length
      ? asMcpServerArray(
          (await loadSettings().catch(() => null))?.mcpServers,
        ).filter(
          (srv) =>
            mcpIds.includes(srv.id) &&
            isServerAvailable(srv, repoKeys) &&
            mcpServerUsableBy(srv, s0.agent),
        )
      : undefined;
  } catch (e) {
    // The session is already running, so a failed read must end the turn here, or it
    // stays busy with no process behind it; a turn Stopped meanwhile keeps its
    // "Cancelled.".
    if (find()?.turns[turnIndex]?.status === "running")
      patchTurn({
        status: "error",
        error: presentError(e).summary,
        statusText: "",
      });
    setSession((s) => (ownsLastTurn(s) ? { ...s, running: false } : s));
    endTurn();
    return;
  }

  // A Stop during the setup above already marked the turn and freed the session:
  // persist that result and spawn nothing.
  const sNow = find();
  if (!sNow) return;
  if (sNow.turns[turnIndex]?.status !== "running") {
    endTurn();
    return;
  }
  patchTurn({ unstarted: undefined });
  try {
    await runAgentSession({
      binPath: null,
      model,
      effort,
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: prompt,
      worktreePath,
      sessionId: claudeSessionId,
      runId,
      resume,
      readOnly: false,
      isolation,
      agent,
      nativeSessionId: nativeSessionId ?? null,
      mcpServers,
      onEvent: (ev) => {
        const s = find();
        if (!s) return;
        if (ev.kind === "nativeSession") {
          // Capture once (turn 1, or the turn after a reset/re-key notice) + persist,
          // so a host resume targets this session. Only the run still owning the last
          // turn may capture: a stale run's late id would rebind later resumes to a
          // dead conversation and block the live one.
          if (ownsLastTurn(s) && (replaceArmed || !s.nativeSessionId)) {
            replaceArmed = false;
            setSession((x) => ({ ...x, nativeSessionId: ev.id }));
            persist(() => appendNativeSession(id, ev.id));
          }
          return;
        }
        const own = s.turns[turnIndex];
        if (!own) return;
        if (ev.kind === "notice") {
          const effect = noticeEffect(ev);
          if (effect.replaceNativeSession) replaceArmed = true;
          if (effect.note)
            patchTurn({
              segments: appendTranscriptNote(own.segments ?? [], effect.note),
            });
          return;
        }
        if (ev.kind === "delta")
          patchTurn({
            narration: own.narration + ev.text,
            segments: appendTranscriptText(own.segments ?? [], ev.text),
            statusText: "",
          });
        else if (ev.kind === "status") patchTurn({ statusText: ev.text });
        else if (ev.kind === "tool")
          patchTurn({
            segments: appendTranscriptTool(
              own.segments ?? [],
              ev.tool,
              ev.target,
            ),
            statusText: "",
          });
        else if (ev.kind === "error")
          patchTurn({
            // A terminal arriving after Stop keeps the turn's "Cancelled.".
            ...(own.status === "running"
              ? { status: "error" as const, error: ev.message }
              : {}),
            statusText: "",
            // Keep what a killed turn wrote — a whole-message agent (codex) delivers it
            // only here, so adopt it when nothing streamed, mirroring the done branch.
            // A dying event after cancel + a new prompt must never write into the
            // replacement turn.
            ...(ev.partialText?.trim() && !own.narration
              ? {
                  narration: ev.partialText,
                  segments: appendTranscriptText(
                    own.segments ?? [],
                    ev.partialText,
                  ),
                }
              : {}),
          });
        else if (ev.kind === "done")
          patchTurn({
            costUsd: ev.costUsd,
            statusText: "",
            // Codex delivers its whole message in the done event, not as `delta`s, so adopt
            // `ev.text` when nothing was streamed — otherwise the turn shows blank. Added as
            // a text segment too so the transcript shows it after its tool steps; streaming
            // agents already have both. Never on an errored Done, whose text is the failure
            // REASON — adopting it would render the reason as the agent's own message.
            ...(ev.text && !own.narration && !ev.isError
              ? {
                  narration: ev.text,
                  segments: appendTranscriptText(own.segments ?? [], ev.text),
                }
              : {}),
            // Only while the turn runs, as the error arm: Stop's "Cancelled." stays.
            ...(ev.isError && own.status === "running"
              ? {
                  status: "error",
                  error: terminalErrorMessage(
                    ev.text,
                    "The agent reported an error.",
                  ),
                }
              : {}),
          });
      },
    });
  } catch (e) {
    // A turn Stopped while the run was starting keeps its "Cancelled.".
    if (find()?.turns[turnIndex]?.status === "running")
      patchTurn({
        status: "error",
        error: presentError(e).summary,
        statusText: "",
      });
    await endUnfinishedTurn();
    return;
  }

  const s1 = find();
  if (!s1) return;
  if (s1.turns[turnIndex]?.status === "error") {
    await endUnfinishedTurn();
    return;
  }
  patchTurn({ status: "committing", statusText: "Committing this turn…" });
  try {
    await checkpointTurn(get, set, id, turnIndex, true);
    endTurn();
  } catch (e) {
    // Keep the raw text: commitWorktreeAll surfaces git's whole commit report
    // (a refusing commit reports on stdout; both streams ride the error) and
    // the turn status renders it untruncated.
    patchTurn({ status: "error", error: errorMessage(e), statusText: "" });
    setSession((s) => (ownsLastTurn(s) ? { ...s, running: false } : s));
    endTurn();
  }
}

const CHANGED_WHILE_CLOSING =
  "This session's worktree changed while GitDesktop was closing it, so nothing was deleted. Look at Changes before you discard it again.";

/** A discard that leaves the session's branch behind says so; only the spared
 *  outcomes have a note. */
const KEPT_BRANCH_NOTES: Partial<
  Record<BranchCleanup, (branch: string) => string>
> = {
  sparedMoved: (branch) =>
    `Session discarded. Its branch ${branch} gained new commits, so it was kept.`,
  sparedUnreadable: (branch) =>
    `Session discarded. Its branch ${branch} was kept.`,
};

/**
 * Concurrent, multi-turn agent sessions: each runs full-auto in its own
 * throwaway worktree, streaming independently. Start a session → run turns
 * (each resumes the prior context and commits its edits as a checkpoint, failed
 * and stopped turns included) → Keep (optionally squashing the per-turn commits)
 * or Discard.
 */
export const useSessionsStore = create<SessionsState>((set, get) => ({
  sessions: [],
  activeId: null,
  creating: false,
  busyId: null,
  hydrated: false,
  pendingTask: null,

  hydrate: async () => {
    if (get().hydrated) return;
    let persisted: AgentSession[] = [];
    try {
      persisted = await loadPersistedSessions();
    } catch {
      // No store yet / unreadable — start clean.
    }
    if (persisted.length) {
      const idled = persisted.map(markInterrupted);
      // Reconcile per repo: prune orphan admin entries, then keep only sessions
      // whose worktree still exists on disk (a crash/reload may have left some).
      const repos = [...new Set(idled.map((s) => s.repoPath))];
      const live: Record<string, Set<string>> = {};
      for (const repo of repos) {
        try {
          // A busy prune mustn't drop the repo: the list read takes no lock and
          // itself skips entries whose folder is gone.
          await pruneWorktrees(repo).catch(() => undefined);
          const list = await listWorktrees(repo);
          live[repo] = new Set(list.map((w) => normPath(w.path)));
        } catch {
          // Repo unreadable/gone → its sessions drop out (no entry in `live`).
        }
      }
      // Kept sessions intentionally have no worktree (freed on Keep) — spare
      // them from the orphan sweep; everything else must have a live worktree.
      const alive = idled.filter(
        (s) => s.kept || live[s.repoPath]?.has(normPath(s.worktreePath)),
      );
      // A non-kept session whose repo WAS reachable but whose worktree is gone is confirmed
      // dead — delete its transcript and a container session's sandbox. Sessions in an
      // unreachable repo are kept on disk and return when the repo is back, rather than lost.
      for (const s of idled) {
        if (
          !s.kept &&
          live[s.repoPath] &&
          !live[s.repoPath].has(normPath(s.worktreePath))
        ) {
          persist(() => removeTranscript(s.id));
          if (s.isolation === "container") cleanUpSandbox(s.claudeSessionId);
          if (HOST_HOME_CLEANUP[s.agent]) cleanUpHostHome(s.claudeSessionId);
        }
      }
      // Merge under any sessions created before hydration finished (newest state
      // wins) — `start` isn't gated on hydration, so a replace would drop one.
      const created = new Set(get().sessions.map((s) => s.id));
      set({
        sessions: [
          ...alive.filter((s) => !created.has(s.id)),
          ...get().sessions,
        ],
      });
    }
    set({ hydrated: true });
  },

  setActive: (id) => {
    // Tick the agent-surface nav counter so an in-flight handoff can tell the
    // user navigated (see navVersion.ts).
    bumpNavVersion();
    set({ activeId: id });
  },

  setPendingTask: (pendingTask) => set({ pendingTask }),

  start: async (
    repoPath,
    prompt,
    model,
    agent,
    effort,
    ensembleId,
    mcpServers,
    isolationOverride,
  ) => {
    const task = prompt.trim();
    if (!task || get().creating) return null;
    set({ creating: true });
    // Isolation is fixed for the life of the session (every turn must run the same way), so
    // resolve it once. On the host only Codex confines its commands (-s workspace-write);
    // "container" adds a kernel boundary for every agent CONTAINER_CAPABLE allows.
    // Copilot's container authenticates from `gh auth token` (no mountable creds
    // file). The composer's Isolation row overrides for THIS session; the global setting is
    // only read when it didn't, and a failed read starts nothing: a guess could run the agent
    // with less isolation than the user chose.
    let isolation = isolationOverride;
    if (isolation === undefined) {
      const settings = await loadSettings().catch(() => null);
      if (!settings) {
        toast.error(SETTINGS_UNREAD_START);
        set({ creating: false });
        return null;
      }
      isolation = settings.agentIsolation ?? "worktree";
    }
    // The composer and dialogs hold this combination; this is the backstop for the
    // routes they can't see (an unresolved setting, a best-of-N arm). Without an
    // override the stored setting chose Container, so the toast points there.
    if (isolation === "container" && !CONTAINER_CAPABLE[agent]) {
      toast.error(
        isolationOverride === undefined
          ? (CONTAINER_BLOCKED_REASON_IN_SETTINGS[agent] ??
              CONTAINER_BLOCKED_FALLBACK_IN_SETTINGS)
          : (CONTAINER_BLOCKED_REASON[agent] ?? CONTAINER_BLOCKED_FALLBACK),
      );
      set({ creating: false });
      return null;
    }
    let wt: Awaited<ReturnType<typeof createWorktree>>;
    try {
      wt = await createWorktree(repoPath);
    } catch (e) {
      toastError(e);
      set({ creating: false });
      return null;
    }
    const session: AgentSession = {
      id: wt.id,
      repoPath,
      worktreePath: wt.path,
      branch: wt.branch,
      base: wt.base,
      headHash: wt.base,
      claudeSessionId: crypto.randomUUID(),
      model,
      effort,
      isolation,
      agent,
      // MCP runs in the supported (agent, isolation) combos (host + container for
      // Claude/Copilot/opencode, container for Codex); drop the selection for any
      // unsupported combo so a session never carries servers the backend would reject.
      mcpServers: mcpSupportedFor(agent, isolation === "container")
        ? mcpServers
        : undefined,
      ensembleId,
      // Running from creation: the first turn's MCP setup reads come before its spawn.
      running: true,
      kept: false,
      turns: [newTurn(task)],
    };
    const runId = crypto.randomUUID();
    turnRunIds.set(wt.id, runId);
    set({
      creating: false,
      sessions: [...get().sessions, session],
      activeId: wt.id,
    });
    persist(() =>
      createTranscript({
        id: session.id,
        repoPath: session.repoPath,
        worktreePath: session.worktreePath,
        branch: session.branch,
        base: session.base,
        claudeSessionId: session.claudeSessionId,
        model: session.model,
        isolation: session.isolation,
        agent: session.agent,
        effort: session.effort,
        mcpServers: session.mcpServers,
      }),
    );
    persist(() => appendTurn(wt.id, 0, task, model));
    // Fire the first turn in the background and return the new session id so a caller (e.g.
    // the plan "Implement") can link to it.
    void runTurn(get, set, wt.id, task, false, runId);
    return wt.id;
  },

  startEnsemble: async (repoPath, prompt, arms, mcpServers, isolation) => {
    const task = prompt.trim();
    if (!task || arms.length === 0) return [];
    // One shared id ties the arms together; each is otherwise a normal session
    // with its own worktree/branch so there's no shared state and no merge.
    const ensembleId = crypto.randomUUID();
    const ids: string[] = [];
    // Sequential, not Promise.all: start() guards on `creating` and each
    // createWorktree must settle before the next (they'd otherwise race the
    // worktree name counter). N is small (≤ a handful), so this is fine.
    for (const arm of arms) {
      const id = await get().start(
        repoPath,
        task,
        arm.model,
        arm.agent,
        arm.effort,
        ensembleId,
        // The shared MCP selection; start() drops it for an arm whose
        // agent/isolation can't run MCP, and runTurn filters per-agent each turn.
        mcpServers,
        // One shared isolation for the whole ensemble (arms differ by agent/model,
        // never by how they're sandboxed).
        isolation,
      );
      if (id) ids.push(id);
    }
    // Land on the first arm so the ensemble is visible immediately.
    if (ids[0]) set({ activeId: ids[0] });
    return ids;
  },

  send: async (id, prompt) => {
    const s = get().sessions.find((x) => x.id === id);
    // A kept session has no worktree to run in — it must be resumed first. A Keep,
    // Discard or Resume in flight owns the session until it settles.
    if (!s || s.running || s.kept || get().busyId === id) return;
    const task = prompt.trim();
    if (!task) return;
    const seq = s.turns.length;
    // One synchronous block: the turn is cancellable by its own id and holds the
    // session before runTurn's first await.
    const runId = crypto.randomUUID();
    turnRunIds.set(id, runId);
    set({
      sessions: get().sessions.map((x) =>
        x.id === id
          ? { ...x, running: true, turns: [...x.turns, newTurn(task)] }
          : x,
      ),
    });
    persist(() => appendTurn(id, seq, task, s.model));
    await runTurn(get, set, id, task, true, runId);
  },

  setModel: (id, model) => {
    set({
      sessions: get().sessions.map((s) => (s.id === id ? { ...s, model } : s)),
    });
    persist(() => appendModel(id, model));
  },

  setEffort: (id, effort) => {
    set({
      sessions: get().sessions.map((s) => (s.id === id ? { ...s, effort } : s)),
    });
    persist(() => appendEffort(id, effort));
  },

  // Mid-session MCP change: update live state (runTurn re-resolves ids→specs each
  // turn, so it takes effect next turn) and persist so a reload keeps the choice.
  setSessionMcp: (id, mcpServers) => {
    set({
      sessions: get().sessions.map((s) =>
        s.id === id ? { ...s, mcpServers } : s,
      ),
    });
    persist(() => appendMcp(id, mcpServers));
  },

  cancel: async (id) => {
    const s = get().sessions.find((x) => x.id === id);
    if (!s || !s.running) return;
    const runId = turnRunIds.get(id);
    // Marked and freed before the IPC, as Plan and Research do: the run may return
    // before the cancel answers, and must already read its turn as Cancelled then.
    // Nothing writes after the await, so a late answer never touches a newer turn.
    set({
      sessions: get().sessions.map((x) => {
        if (x.id !== id) return x;
        const turns = x.turns.slice();
        const i = turns.length - 1;
        if (
          i >= 0 &&
          (turns[i].status === "running" || turns[i].status === "committing")
        )
          turns[i] = {
            ...turns[i],
            status: "error",
            error: "Cancelled.",
            statusText: "",
          };
        return { ...x, running: false, turns };
      }),
    });
    try {
      if (runId) await cancelAgentSession(runId);
    } catch (e) {
      toastError(e);
    }
  },

  keep: async (id, squash) => {
    const s = get().sessions.find((x) => x.id === id);
    if (!s || s.kept || s.running || get().busyId) return;
    // A stopped run's edits may still be on their way into a commit. Never waited for
    // here: `busyId` locks every session, and a process that won't die would hold it.
    if (unsettledRuns.has(id)) {
      toast.info(
        "GitDesktop is still saving this session's last turn. Try again in a moment.",
      );
      return;
    }
    set({ busyId: id });
    try {
      const willSquash = squash && s.headHash !== s.base;
      await refuseUnsafeKeep(s, willSquash);
      // Free the worktree dir but keep the branch (it holds the work). The
      // session lingers as a `kept` record you can resume later. Without a
      // squash, a removal git is certain to refuse answers in git's words,
      // stopping nothing and running nothing. A squash can make staged-only
      // changes clean, so a refusal read before it proves nothing: then, as on
      // any doubt, what runs inside stops first.
      const refusal = willSquash
        ? null
        : await certainRemoveRefusal(s.repoPath, s.worktreePath);
      if (refusal) throw refusal;
      // A running test container bind-mounts this worktree; stop it first so its
      // mount can't block removing the dir and doesn't linger after Keep.
      if (s.isolation === "container")
        await stopTestContainer(s.worktreePath).catch(() => undefined);
      const release = await releaseFolder(s.worktreePath);
      try {
        // Again now that nothing runs inside: what ran may have written since.
        const present = await refuseUnsafeKeep(s, willSquash);
        if (willSquash && present) {
          const msg =
            s.turns[0]?.prompt.split("\n")[0].slice(0, 72).trim() ||
            "Agent session";
          const squashed = await squashWorktree(
            s.worktreePath,
            s.base,
            msg,
            s.branch,
          );
          // And once more: a hook the squash ran can leave a file behind. The same read
          // gives the squash's commit, the session's head from here on.
          const status = await gitStatus(s.worktreePath);
          const { name, oid } = status.branch;
          if (name === s.branch && oid)
            set({
              sessions: get().sessions.map((x) =>
                x.id === id ? { ...x, headHash: oid } : x,
              ),
            });
          try {
            await refuseUnsafeStatus(s, status, false);
          } catch (e) {
            if (!squashed) throw e;
            throw new Error(
              `This session's commits were already combined into one. ${errorMessage(e)}`,
            );
          }
        }
        await removeWorktree(
          s.repoPath,
          s.worktreePath,
          null,
          false,
          null,
          true,
        );
        await release.forget();
      } finally {
        release.done();
      }
      toast.success(`Kept on branch ${s.branch}`);
      persist(() => setKept(id, true));
      set({
        busyId: null,
        sessions: get().sessions.map((x) =>
          x.id === id ? { ...x, kept: true, running: false } : x,
        ),
      });
    } catch (e) {
      toastError(e);
      set({ busyId: null });
    }
  },

  keepWinner: async (id, squash) => {
    const me = get().sessions.find((x) => x.id === id);
    if (!me) return;
    // The arms the user confirmed: idle, non-kept members of the same ensemble, taken
    // before the keep so an arm that finishes during it is never deleted, each with its
    // number of turns.
    const confirmed = get()
      .sessions.filter(
        (x) =>
          me.ensembleId &&
          x.ensembleId === me.ensembleId &&
          x.id !== id &&
          !x.kept &&
          !x.running,
      )
      .map((x) => ({ armId: x.id, turns: x.turns.length }));
    await get().keep(id, squash);
    // Only drop the siblings if the keep actually landed (it no-ops while busy).
    if (!get().sessions.find((x) => x.id === id)?.kept) return;
    // Sequential because discard() serializes on busyId; it skips an arm that is gone,
    // kept or running again by its turn. One that ran since holds work nobody confirmed.
    let ran = 0;
    for (const { armId, turns } of confirmed) {
      const arm = get().sessions.find((x) => x.id === armId);
      if (!arm || arm.kept) continue;
      if (arm.running || arm.turns.length !== turns || unsettledRuns.has(armId))
        ran++;
      else await get().discard(armId);
    }
    if (ran > 0)
      toast.info(
        ran === 1
          ? "1 session wasn't discarded, because its agent was still working after you confirmed."
          : `${ran} sessions weren't discarded, because their agents were still working after you confirmed.`,
      );
  },

  resume: async (id) => {
    const s = get().sessions.find((x) => x.id === id);
    if (!s || !s.kept || get().busyId) return;
    set({ busyId: id });
    try {
      // Re-create the worktree on the kept branch (which holds the work); the
      // conversation resumes via `--resume` on the next message.
      await resumeWorktree(s.repoPath, s.worktreePath, s.branch);
      persist(() => setKept(id, false));
      // Keep's squash moved the branch past `headHash`, and the next turn's checkpoint
      // would take that commit for the agent's own.
      const tip = await gitStatus(s.worktreePath).then(
        ({ branch }) => (branch.name === s.branch ? branch.oid : null),
        () => null,
      );
      set({
        busyId: null,
        sessions: get().sessions.map((x) =>
          x.id === id ? { ...x, kept: false, headHash: tip ?? x.headHash } : x,
        ),
      });
    } catch (e) {
      toastError(e);
      set({ busyId: null });
    }
  },

  discardUnasked: async (id) => {
    const unasked = { refused: false };
    unaskedDiscards.set(id, unasked);
    await get().discard(id);
    return unasked.refused;
  },

  discard: async (id) => {
    const unasked = unaskedDiscards.get(id);
    unaskedDiscards.delete(id);
    const s = get().sessions.find((x) => x.id === id);
    if (!s || s.kept || s.running || get().busyId) return;
    set({ busyId: id });
    // A running test container bind-mounts the worktree, so stop it (awaited) before
    // removing the dir.
    if (s.isolation === "container")
      await stopTestContainer(s.worktreePath).catch(() => undefined);
    try {
      // What runs inside the worktree, the shell included, stops (and is waited
      // for) before the delete; a failed stop or removal keeps the session and
      // its stopped shell.
      const release = await releaseFolder(s.worktreePath);
      let branchCleanup: BranchCleanup;
      try {
        // What just stopped may have written since the check that asked nothing. The
        // removal can wait minutes for its turn, so an unasked one isn't forced and is
        // pinned to the empty session's tip: git and the pin refuse what came meanwhile.
        if (unasked && (await sessionHasWork(id)))
          throw new Error(CHANGED_WHILE_CLOSING);
        const removed = await removeWorktree(
          s.repoPath,
          s.worktreePath,
          s.branch,
          !unasked,
          unasked ? s.base : null,
          unasked !== undefined,
        ).catch(async (e) => {
          // Only git's own refusal left the worktree standing to be read again.
          if (unasked && isAppError(e) && e.kind === "git") {
            if (await sessionHasWork(id))
              throw new Error(CHANGED_WHILE_CLOSING);
            unasked.refused = true;
          }
          throw e;
        });
        if (removed.tipMoved) throw new Error(CHANGED_WHILE_CLOSING);
        ({ branchCleanup } = removed);
        await release.forget();
      } finally {
        release.done();
      }
      persist(() => removeTranscript(id));
      // The container home holds the agent's conversation and its sign-in copy, so it goes
      // only once the worktree is gone: a failed removal leaves the session usable. It is
      // keyed by the run's session id, not the record id. A host session folder follows
      // the same rule.
      if (s.isolation === "container") cleanUpSandbox(s.claudeSessionId);
      if (HOST_HOME_CLEANUP[s.agent]) cleanUpHostHome(s.claudeSessionId);
      removeSession(get, set, id);
      const keptNote = KEPT_BRANCH_NOTES[branchCleanup];
      if (keptNote) toast.info(keptNote(s.branch));
    } catch (e) {
      if (!unasked?.refused) toastError(e);
      set({ busyId: null });
    }
  },

  // Remove a kept session's record. Its branch is left intact (the work was
  // kept); the user can delete the branch via the Branches view if they want.
  deleteSession: (id) => {
    const s = get().sessions.find((x) => x.id === id);
    if (!s || !s.kept) return;
    persist(() => removeTranscript(id));
    if (s.isolation === "container") cleanUpSandbox(s.claudeSessionId);
    if (HOST_HOME_CLEANUP[s.agent]) cleanUpHostHome(s.claudeSessionId);
    void endSessionShell(id).catch(toastError);
    removeSession(get, set, id);
  },
}));

// Persistence is event-sourced: each action appends the one transcript event it
// produced (the `persist(...)` calls above) — no whole-list write to maintain.

// Load persisted sessions + reconcile orphaned worktrees once at startup (sessions survive a
// restart: worktrees + CLI transcripts live on disk, so a follow-up message resumes).
void useSessionsStore.getState().hydrate();
