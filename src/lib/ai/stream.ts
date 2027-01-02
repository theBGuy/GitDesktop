import type { ToolSet } from "ai";
import { useCallback, useRef, useState } from "react";
import { presentError } from "@/lib/error-summary";
import {
  gitFetchObjects,
  gitRemoveWorktree,
  gitReviewWorktree,
  type ReviewWorktree,
} from "@/lib/git/api";
import { toastError } from "@/lib/toast";
import {
  type AgentKind,
  cancelAgentReview,
  noticeEffect,
  providerKind,
  runAgentReview,
} from "./agent";
import { ALWAYS_READS_REPO } from "./agent-capabilities";
import { createAiClient, ModelRefusalError, runAgenticStream } from "./client";
import { createRunCleaner, foldersKnown } from "./own-folders";
import { isCliProvider } from "./providers";
import { type CliSettleOutcome, createCliSettle } from "./stream-settle";
import type { AiSettings } from "./types";

export interface CliStreamOpts {
  ai: AiSettings;
  system: string;
  prompt: string;
  /** Working directory the CLI agent runs in (also its repo-aware root). */
  repoPath: string;
  /** Commit under review. When the run reads the repository (`cliReadsRepo`) and
   *  the checkout is at another commit, or for Codex and opencode 1.x has settings of
   *  the repository's for them in the way, the agent runs in a detached review worktree
   *  pinned at this commit. Released when the run settles. */
  headSha?: string;
  /** Review callers set this: a run that reads the repository with no `headSha`
   *  stops before anything is prepared or spawned, instead of reading the live
   *  checkout (`streamAi` stops an HTTP review's tool loop the same way).
   *  Non-review callers omit it: their run reads the checkout, or a copy of its last
   *  commit where settings of the repository's for the agent are in the way. */
  requireHead?: boolean;
  setText: (text: string) => void;
  setStatus: (status: string) => void;
  registerId: (id: string) => void;
  /** The run's reported cost (USD), delivered with the terminal `done` event.
   *  Null when the CLI doesn't report one. Optional — most callers ignore it. */
  onCost?: (costUsd: number | null) => void;
  /** Reasoning/effort level for the run ("" / absent = provider default) —
   *  review flows resolve it from the Review-effort setting; other callers
   *  leave it unset. */
  effort?: string;
  /** Attach GitDesktop's own read-only MCP server to the run (reviews only), so an agentic
   *  reviewer can pull the PR diff, whole or one file at a time, and read files at any
   *  ref. Default off. */
  mcpSelf?: boolean;
  /** Kill-timeout override for the run, in seconds. Review flows resolve it from
   *  the user's Review-timeout setting; generation / Debug-with-AI callers omit
   *  it and keep the backend's tier defaults. */
  timeoutSecs?: number | null;
  /** True only for the AI-review flows the Review-timeout setting governs; drives
   *  the timed-out message's settings hint. Omitted by Debug with AI / generation. */
  timeoutConfigurable?: boolean;
  /** Called at most once, at successful settle, with the narration that streamed
   *  before the final answer (a tool-using run's "Let me check…" prose). Never
   *  called when there is none — a codex run (no deltas) or a run whose whole
   *  buffer IS the final answer. */
  onThoughts?: (text: string) => void;
  /** Called before the run rejects when the backend killed it at its deadline — the
   *  reason a caller keeps and labels whatever text arrived. The rejection still
   *  carries the timeout message, so a caller that ignores this is unaffected. */
  onTimedOut?: () => void;
  /** Whether the caller asked this run to stop. A run that ends with no terminal
   *  event resolves only when this says so, and otherwise rejects as incomplete;
   *  omitted, such a run is trusted as the backend's cancel and resolves. */
  isCancelled?: () => boolean;
  /** Receives the sentence of each notice the run sends that has one to show
   *  (`noticeEffect(...).note`); silent notices never reach it. */
  onNotice?: (text: string) => void;
  /** The output is file content or data, so nothing in it is rewritten; omitted, it
   *  is prose and loses its links to local files and the user's own folders. */
  verbatim?: boolean;
}

/** Why a repo-aware review stopped before it ran: the commit it reads couldn't
 *  be checked out for the agent. Advice-free; the backend's reason follows when
 *  it has one. */
export const REVIEW_HEAD_UNAVAILABLE =
  "Couldn't prepare the commit this review reads, so it didn't run.";

/** Why a review stopped before it ran because no commit could be named for it:
 *  a run that reads the repository or uses review tools got none, or an
 *  automated review's recheck of its pull request named no head commit. */
export const REVIEW_HEAD_UNKNOWN =
  "Couldn't tell which commit this review reads, so it didn't run.";

const inCode = (names: string[]) =>
  names.map((name) => `\`${name}\``).join(", ");

/** Ends the system prompt of a review in a worktree that something was left out of,
 *  which would otherwise read as a deletion by the change. Null for an agent whose
 *  worktree is always whole. */
const LEFT_OUT_NOTE: Record<AgentKind, ((names: string[]) => string) | null> = {
  claude: null,
  codex: (names) =>
    `GitDesktop left this repository's own Codex settings out of this copy on purpose: ${inCode(names)}. So they are missing here, and \`git status\` can list their files as deleted. That is not part of the change under review. Judge changes to them from the diff. If the diff names one of their files as cut or left out for length, \`git show HEAD:<path>\` prints it as the change leaves it, unless the change deletes it.`,
  copilot: null,
  opencode: (names) =>
    `GitDesktop left this repository's own opencode settings out of this copy on purpose: ${inCode(names)}. So they are missing here, and a list of changes in this copy can show them as deleted. That is not part of the change under review. Judge changes to them from the diff. If the diff names one of their files as cut or left out for length, read it with the \`read_file\` tool and \`ref\` set to \`HEAD\`, if you have that tool and the change doesn't delete the file.`,
  antigravity: null,
};

/** Ends the system prompt of a run that reviews no commit and reads a copy, which
 *  isn't what the user has in front of them. */
const lastCommitNote = (names: string[]) => {
  const copy =
    "You are reading a copy of this repository as of its last commit. Uncommitted changes aren't in it, and neither is a merge, rebase or other operation in progress.";
  return names.length > 0
    ? `${copy} GitDesktop left these settings out of it on purpose, so a list of changes in it can show them as deleted: ${inCode(names)}.`
    : copy;
};

/** Whether a CLI run reads the repository: the user's repository-access setting, or
 *  an agent that always does. False for a provider with no agent kind. Decides review
 *  preparation and the head requirement; what the backend is told stays the
 *  setting alone. */
export function cliReadsRepo(
  ai: Pick<AiSettings, "provider" | "cliRepoAware">,
): boolean {
  const kind = providerKind(ai.provider);
  if (!kind) return false;
  return Boolean(ai.cliRepoAware) || ALWAYS_READS_REPO[kind];
}

const SLOW_COPY_MS = 500;
const CANCEL_POLL_MS = 200;

/** What `work` gives, or null as soon as the user cancels: git can take long. */
async function unlessCancelled<T>(
  work: Promise<T>,
  isCancelled?: () => boolean,
): Promise<T | null> {
  let poll: ReturnType<typeof setInterval> | undefined;
  const cancelled = new Promise<null>((resolve) => {
    poll = setInterval(() => {
      if (isCancelled?.()) resolve(null);
    }, CANCEL_POLL_MS);
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    clearInterval(poll);
  }
}

/** Where a run that reviews no commit reads: a copy of the checkout's last commit, or
 *  null for the checkout itself. Null too when no copy can be made (the backend then
 *  starts the run outside a repository with settings in the way, so it can still
 *  answer, without the repository's files) and as soon as the user cancels, since a
 *  large repository can take minutes: a copy that comes after that is let go of. */
async function copyOfLastCommit(
  repoPath: string,
  agent: { kind: AgentKind; binPath: string | null },
  setStatus: (status: string) => void,
  isCancelled?: () => boolean,
): Promise<ReviewWorktree | null> {
  let isOver = false;
  const making = (async () => {
    try {
      const made = await gitReviewWorktree(repoPath, null, agent);
      if (made && isOver) {
        void gitRemoveWorktree(repoPath, made.path).catch(() => undefined);
      }
      return made;
    } catch {
      return null;
    }
  })();
  // Most answers are "the checkout itself" and come at once: only a slow one is shown,
  // in words that hold for both answers.
  const slow = setTimeout(
    () => setStatus("Getting your files ready…"),
    SLOW_COPY_MS,
  );
  const made = await unlessCancelled(making, isCancelled);
  isOver = true;
  clearTimeout(slow);
  setStatus("");
  return made;
}

/**
 * Drives one streaming agent-CLI run, accumulating deltas into `setText`.
 * Shared by the PR review, automated reviews, and (through useAiTextStream) the
 * Actions "Debug with AI" and conflict-resolution flows. Resolves on a finished
 * run or a cancel; rejects on a failed run and on one that ended before its
 * final message.
 */
export async function runCliStream({
  ai,
  system,
  prompt,
  repoPath,
  headSha,
  requireHead,
  setText,
  setStatus,
  registerId,
  onCost,
  effort,
  mcpSelf,
  timeoutSecs,
  timeoutConfigurable,
  onThoughts,
  onTimedOut,
  isCancelled,
  onNotice,
  verbatim,
}: CliStreamOpts): Promise<void> {
  const kind = providerKind(ai.provider);
  if (!kind) throw new Error(`Unsupported CLI provider: ${ai.provider}`);
  const readsRepo = cliReadsRepo(ai);
  // With no commit a reading run would take the live checkout's files as the
  // reviewed ones, so a review stops before anything is prepared or spawned.
  if (requireHead && readsRepo && !headSha) {
    throw new Error(REVIEW_HEAD_UNKNOWN);
  }

  const reviewId = crypto.randomUUID();
  registerId(reviewId);
  // A cancel that landed while the caller was still getting ready never reached
  // a run: stop before anything is prepared or spawned.
  if (isCancelled?.()) return;

  // A run that reads the repository gets a detached worktree at the reviewed
  // commit, so it never reads the user's current branch. Null means the checkout is
  // already at that commit and is read in place, uncommitted edits included.
  // A review by Codex or opencode 1.x uses the user's own settings alone, so its worktree
  // comes without the repository's, and a checkout with some in the way is never read in
  // place. A run that reviews no commit gets the same for the checkout's last one.
  const binPath = ai.cliPath?.trim() || null;
  let cwd = repoPath;
  let worktree: ReviewWorktree | null = null;
  if (readsRepo && headSha) {
    setStatus("Preparing review workspace…");
    // A remote PR head (fork / pushed elsewhere) may not be a local object, so
    // best-effort fetch it first; the worktree below is what must succeed.
    await gitFetchObjects(repoPath, [headSha]).catch(() => undefined);
    if (isCancelled?.()) return;
    try {
      worktree = await gitReviewWorktree(repoPath, headSha, { kind, binPath });
    } catch (e) {
      // A run in the live checkout would read its files as the reviewed commit's,
      // so stop before any spawn.
      const reason = presentError(e).summary.trim();
      throw new Error(
        reason
          ? `${REVIEW_HEAD_UNAVAILABLE} ${reason}`
          : REVIEW_HEAD_UNAVAILABLE,
      );
    }
  } else if (readsRepo) {
    worktree = await copyOfLastCommit(
      repoPath,
      { kind, binPath },
      setStatus,
      isCancelled,
    );
  }
  if (worktree) cwd = worktree.path;
  const isPrepared = readsRepo && Boolean(headSha || worktree);
  const note = (() => {
    if (!worktree) return undefined;
    const { leftOut } = worktree;
    if (!headSha) return lastCommitNote(leftOut);
    return leftOut.length > 0 ? LEFT_OUT_NOTE[kind]?.(leftOut) : undefined;
  })();

  // Settles once the agent's process has ended, which can be after its last event.
  let ended: Promise<void> = Promise.resolve();
  try {
    // Inside the try, so a cancel during preparation still releases the worktree.
    if (isCancelled?.()) return;
    if (!verbatim) await unlessCancelled(foldersKnown(repoPath), isCancelled);
    if (isCancelled?.()) return;
    await new Promise<void>((resolve, reject) => {
      const run = createCliSettle({
        setText,
        setStatus,
        clean: verbatim ? undefined : createRunCleaner(repoPath, cwd),
        onNotice: onNotice
          ? (code, text) => {
              const { note } = noticeEffect({ code, text });
              if (note !== null) onNotice(note);
            }
          : undefined,
      });
      const settle = (outcome: CliSettleOutcome | null) => {
        if (!outcome) return;
        switch (outcome.kind) {
          case "done":
            onCost?.(outcome.costUsd);
            if (outcome.thoughts) onThoughts?.(outcome.thoughts);
            resolve();
            return;
          case "failed":
            if (outcome.costUsd !== undefined) onCost?.(outcome.costUsd);
            if (outcome.timedOut) onTimedOut?.();
            reject(new Error(outcome.message));
            return;
          case "cancelled":
            resolve();
            return;
          case "incomplete":
            reject(
              new Error("The AI run ended before its final message arrived."),
            );
            return;
        }
      };
      ended = runAgentReview({
        kind,
        binPath,
        model: ai.model,
        effort: effort ?? "",
        systemPrompt: note ? `${system}\n\n${note}` : system,
        userPrompt: prompt,
        repoPath: cwd,
        atCommit: isPrepared,
        repoAware: Boolean(ai.cliRepoAware),
        mcpSelf: Boolean(mcpSelf),
        timeoutSecs: timeoutSecs ?? null,
        timeoutConfigurable: Boolean(timeoutConfigurable),
        reviewId,
        onEvent: (event) => settle(run.onEvent(event)),
      })
        // A returned terminal already reached onEvent through the gate, so this
        // settles only a run that ended without one.
        .then((returned) => settle(run.finish(returned, isCancelled?.())))
        .catch(reject);
    });
  } finally {
    // Release the review workspace on every exit (done/cancel/error), but not under an
    // agent that is still there: the reused per-repo worktree is unclaimed for the next
    // review, a throwaway mint deleted.
    if (worktree) {
      const { path } = worktree;
      void ended
        .then(() => gitRemoveWorktree(repoPath, path))
        .catch(() => undefined);
    }
  }
}

export interface StreamAiOpts {
  ai: AiSettings;
  system: string;
  prompt: string;
  /** The run's repo root. Prose output has it shortened outside fenced code. */
  repoPath: string;
  /** Commit under review, for a CLI review worktree; omit for non-review flows. */
  headSha?: string;
  /** Review callers set this; see `CliStreamOpts.requireHead`. On the HTTP path it
   *  stops a run with review tools and no `headSha` before the tool loop starts. */
  requireHead?: boolean;
  /** Attach GitDesktop's own read-only MCP server to the run (reviews only); omitted by
   *  non-review callers (Debug with AI, generation). */
  mcpSelf?: boolean;
  /** Kill-timeout override in seconds for a CLI review run, from the user's
   *  Review-timeout setting. CLI path only — the HTTP branch ignores it; other
   *  callers omit it and keep the backend's tier defaults. */
  timeoutSecs?: number | null;
  /** True only for the AI-review flows the Review-timeout setting governs; drives
   *  the timed-out message's settings hint. CLI path only. */
  timeoutConfigurable?: boolean;
  /** Reasoning/effort level for a CLI review run ("" / absent = the CLI's own
   *  default). Review flows resolve it per-provider via `reviewEffortLevel`;
   *  other callers omit it. CLI path only — HTTP providers have no lever. */
  effort?: string;
  /** Native AI-SDK review tools for an HTTP-provider agentic review — the model explores
   *  via a tool loop (no MCP, no worktree). HTTP agentic reviews only; CLI and non-review
   *  callers omit it. */
  reviewTools?: ToolSet;
  /** HTTP single-pass only: review callers opt in so a refusal never becomes a review;
   *  other streams show it. Agentic runs reject a refusal regardless; CLI providers
   *  ignore it. */
  rejectRefusal?: boolean;
  setText: (text: string) => void;
  setStatus: (status: string) => void;
  /** Called at most once, at successful settle, with the narration that streamed
   *  before the final answer (agentic CLI + HTTP runs only). The plain HTTP text
   *  path has no narration and never calls it. */
  onThoughts?: (text: string) => void;
  /** Called when the backend killed a CLI run at its deadline, before the rejection.
   *  CLI path only — an HTTP stream has no backend deadline. */
  onTimedOut?: () => void;
  /** Whether the caller cancelled the run — tells a CLI run that ended with no
   *  terminal event a cancel from an incomplete run. CLI path only. */
  isCancelled?: () => boolean;
  /** Receives each shown notice sentence the run sends. CLI path only. */
  onNotice?: (text: string) => void;
  /** See `CliStreamOpts.verbatim`; it holds for both paths. */
  verbatim?: boolean;
  /** CLI path: receives the agent review id (cancel via `cancelAgentReview`). */
  onCliId: (id: string) => void;
  /** HTTP path: receives the AbortController driving the stream (cancel via
   *  `.abort()`). Not called for CLI providers. */
  onAbort: (controller: AbortController) => void;
}

/**
 * Routes a system+prompt to a CLI agent ({@link runCliStream}) or an HTTP
 * provider (Vercel AI SDK), accumulating response deltas via `setText`. The two
 * cancel handles differ — CLI by review id, HTTP by AbortController — so the
 * caller registers whichever applies via `onCliId` / `onAbort`. The single
 * streaming engine shared by {@link useAiTextStream} and the PR-review store.
 */
export async function streamAi({
  ai,
  system,
  prompt,
  repoPath,
  headSha,
  requireHead,
  mcpSelf,
  timeoutSecs,
  timeoutConfigurable,
  effort,
  reviewTools,
  rejectRefusal,
  setText,
  setStatus,
  onThoughts,
  onTimedOut,
  isCancelled,
  onNotice,
  verbatim,
  onCliId,
  onAbort,
}: StreamAiOpts): Promise<void> {
  if (isCliProvider(ai.provider)) {
    await runCliStream({
      onNotice,
      verbatim,
      ai,
      system,
      prompt,
      repoPath,
      headSha,
      requireHead,
      mcpSelf,
      timeoutSecs,
      timeoutConfigurable,
      effort,
      setText,
      setStatus,
      registerId: onCliId,
      onThoughts,
      onTimedOut,
      isCancelled,
    });
    return;
  }
  const abort = new AbortController();
  onAbort(abort);
  if (!verbatim) await foldersKnown(repoPath);
  // Stopped during the wait: neither branch opens a request.
  if (abort.signal.aborted) return;
  const clean = verbatim ? (text: string) => text : createRunCleaner(repoPath);
  // HTTP-provider agentic review: drive a native tool loop instead of the plain
  // text stream. The tools read at the PR head ref (no worktree), so best-effort
  // fetch that commit first — a fork PR's head may not be a local object yet
  // (the Rust command short-circuits when it already is, so this is cheap).
  if (reviewTools) {
    // The tools read at the reviewed commit; a review that can't name one stops.
    if (requireHead && !headSha) throw new Error(REVIEW_HEAD_UNKNOWN);
    if (headSha) {
      await gitFetchObjects(repoPath, [headSha]).catch(() => undefined);
    }
    if (abort.signal.aborted) return;
    await runAgenticStream({
      settings: ai,
      system,
      prompt,
      tools: reviewTools,
      abortSignal: abort.signal,
      // Cleaned out here, since the loop splits its raw text by position.
      setText: (text) => setText(clean(text)),
      setStatus,
      onThoughts: (text) => onThoughts?.(clean(text)),
    });
    return;
  }
  const client = await createAiClient(ai);
  let buffer = "";
  try {
    for await (const chunk of client.stream({
      system,
      prompt,
      abortSignal: abort.signal,
      // HTTP-only path (CLI returned early); repoPath is passed regardless so every stream
      // call carries it and the invariant stays grep-clean.
      repoPath,
      rejectRefusal,
    })) {
      buffer += chunk;
      setText(clean(buffer));
    }
  } catch (e) {
    // The refusal text already streamed; clear it so a failed-run partial can't keep it.
    if (e instanceof ModelRefusalError) setText("");
    throw e;
  }
}

export interface RunStreamArgs {
  system: string;
  prompt: string;
  repoPath: string;
  /** See `CliStreamOpts.verbatim`. */
  verbatim?: boolean;
}

/**
 * Generic streaming-AI hook: routes a system+prompt to an HTTP provider (Vercel
 * AI SDK) or a CLI agent subprocess, accumulating the response into `text`.
 * `run` resolves with the final text of a run that completed, and null for one that
 * failed, was cancelled or was superseded. A caller consuming the result reads that,
 * never `text`: a run can settle before React commits its last update.
 */
export function useAiTextStream() {
  const [generating, setGenerating] = useState(false);
  const [text, setText] = useState("");
  const [status, setStatus] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const cliIdRef = useRef<string | null>(null);
  const cancelledRef = useRef(false);
  // Bumped on every run() so a superseded run (e.g. switching debug jobs while
  // the previous run is still streaming) can't clobber the newer run's shared
  // state or surface a stale error toast.
  const runGenRef = useRef(0);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    abortRef.current?.abort();
    if (cliIdRef.current) {
      cancelAgentReview(cliIdRef.current).catch(() => undefined);
    }
  }, []);

  const reset = useCallback(() => {
    setText("");
    setStatus("");
  }, []);

  const run = useCallback(
    async (ai: AiSettings, args: RunStreamArgs): Promise<string | null> => {
      const gen = ++runGenRef.current;
      const isCurrent = () => gen === runGenRef.current;
      let finalText = "";
      // A superseded run must not touch the shared state the newer run now owns.
      const putText = (t: string) => {
        finalText = t;
        if (isCurrent()) setText(t);
      };
      const putStatus = (s: string) => {
        if (isCurrent()) setStatus(s);
      };
      cancelledRef.current = false;
      setGenerating(true);
      setText("");
      setStatus("");
      try {
        await streamAi({
          ai,
          system: args.system,
          prompt: args.prompt,
          repoPath: args.repoPath,
          verbatim: args.verbatim,
          setText: putText,
          setStatus: putStatus,
          // A newer run resets the shared flag while this one can still be waiting.
          isCancelled: () => cancelledRef.current || !isCurrent(),
          onCliId: (id) => {
            if (isCurrent()) cliIdRef.current = id;
          },
          onAbort: (a) => {
            if (isCurrent()) abortRef.current = a;
          },
        });
        // A cancel can also settle cleanly (a killed CLI run returns with no terminal
        // event), so success is "no throw AND not cancelled" — and a superseded run
        // must report failure rather than read the newer run's reset cancel flag.
        return isCurrent() && !cancelledRef.current ? finalText : null;
      } catch (e) {
        if (!cancelledRef.current && isCurrent()) toastError(e);
        return null;
      } finally {
        // Only the latest run settles the shared state.
        if (isCurrent()) {
          setGenerating(false);
          setStatus("");
          abortRef.current = null;
          cliIdRef.current = null;
        }
      }
    },
    [],
  );

  return { run, cancel, reset, generating, text, status };
}
