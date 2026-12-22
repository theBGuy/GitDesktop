import { errorMessage } from "@/lib/tauri/invoke";
import {
  cancelAgentReview,
  detectAgentCli,
  providerKind,
  type ReviewEvent,
  runAgentReview,
} from "./agent";
import { VERSION_GATED } from "./agent-capabilities";
import { PROVIDER_LABELS } from "./providers";
import { terminalErrorMessage } from "./terminal-error";
import type { AiClient, AiSettings, AiStreamRequest } from "./types";

/** The `<CLI> login` command each agent uses to authenticate — the one source
 *  every "not signed in" hint reads from, so the surfaces can't drift. */
export const LOGIN_COMMAND = {
  claude: "claude login",
  codex: "codex login",
  copilot: "copilot login",
  opencode: "opencode auth login",
  antigravity: "agy login",
} as const;

/**
 * Builds an {@link AiClient} backed by a locally-installed agent CLI
 * (claude/codex/copilot/opencode), adapting the Tier-1 (non-repo-aware, zero-tools)
 * agent-review machinery to the streaming `AiClient` contract so every generation surface
 * (commit message, PR body, branch name, …) runs through a CLI with no per-surface changes.
 * Tier-1 discipline is what keeps the result free of CLI preamble/noise: an empty tool
 * allowlist + `--strict-mcp-config` for Claude, `exec --json` read-only for Codex, output
 * parsed from stream-json rather than raw stdout.
 */
export function createCliClient(settings: AiSettings): AiClient {
  return {
    async *stream(req: AiStreamRequest) {
      const kind = providerKind(settings.provider);
      // Defensive: createAiClient only routes CLI ids here, so this is unreachable.
      if (!kind) {
        throw new Error(`Unsupported CLI provider: ${settings.provider}`);
      }
      if (!req.repoPath?.trim()) {
        throw new Error(
          `${PROVIDER_LABELS[settings.provider]} runs as a local CLI and needs an open repository.`,
        );
      }
      // Cancelled before spawn — no subprocess. Thrown (not returned) for parity
      // with the HTTP path, where `streamText` rejects with AbortError: consumers
      // treat a cancelled run as "no result" (null), never a partial buffer.
      if (req.abortSignal?.aborted) {
        throw new DOMException("The generation was cancelled.", "AbortError");
      }

      const reviewId = crypto.randomUUID();
      // Cancel is two-layer: (1) stop the yielded stream at once — `aborted` is checked
      // atop the pump loop before any further chunk (delta OR the done tail) is yielded, and
      // `wake()` resumes a pump blocked on the await; (2) kill the subprocess via
      // `cancelAgentReview`. The kill alone isn't enough: queued/incoming deltas keep flowing
      // until the backend notices, so the draft fields would keep updating after Cancel.
      let aborted = false;
      const abort = () => {
        aborted = true;
        cancelAgentReview(reviewId).catch(() => undefined);
        wake?.();
      };
      req.abortSignal?.addEventListener("abort", abort);

      // Async queue bridging the `onEvent` callback (push side) to the generator's
      // pulls: events land in `queue`, and a waiting consumer is resumed via `wake`.
      const queue: ReviewEvent[] = [];
      let wake: (() => void) | null = null;
      const push = (event: ReviewEvent) => {
        queue.push(event);
        wake?.();
      };

      // The backend promise. It settles after its terminal event (done/error) has
      // been pushed, or without one when the run was cancelled. `settled` tracks
      // whether a terminal event was seen so the generator's finally knows if it
      // still needs to cancel.
      let settled = false;
      let backendDone = false;
      let backendError: unknown = null;
      void runAgentReview({
        kind,
        binPath: settings.cliPath?.trim() || null,
        model: settings.model,
        effort: "",
        systemPrompt: req.system,
        userPrompt: req.prompt,
        repoPath: req.repoPath,
        repoAware: false,
        mcpSelf: false,
        // The draft field appends what it gets, so narration must never reach it.
        wholeAnswer: true,
        reviewId,
        onEvent: push,
      })
        .catch((e) => {
          backendError = e;
        })
        .finally(() => {
          backendDone = true;
          wake?.();
        });

      let emitted = "";
      try {
        while (true) {
          // Stop the moment Cancel fires — before draining the queue — so no further chunk
          // is yielded (also covers the signal aborting between events). The finally still
          // kills the subprocess if it's unsettled. Thrown, not returned, for the HTTP-path
          // parity noted at the pre-spawn check above.
          if (aborted || req.abortSignal?.aborted) {
            throw new DOMException(
              "The generation was cancelled.",
              "AbortError",
            );
          }
          if (queue.length === 0) {
            // Nothing buffered and the backend is done without a terminal event: a
            // rejected invoke is re-thrown, and any other ending (our own cancel threw
            // above) is incomplete, so it fails rather than pass a partial draft off as
            // the whole generation.
            if (backendDone) {
              throw new Error(
                backendError
                  ? errorMessage(backendError)
                  : "The generation ended before its final message arrived.",
              );
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = null;
            continue;
          }
          const event = queue.shift() as ReviewEvent;
          if (event.kind === "delta") {
            emitted += event.text;
            yield event.text;
          } else if (event.kind === "done") {
            settled = true;
            // An errored run throws BEFORE the tail is yielded, matching the
            // `error`-kind branch — a failed run never paints its final text
            // into the caller's draft field.
            if (event.isError)
              throw new Error(terminalErrorMessage(event.text));
            // The terminal event carries the authoritative full text. A coalescing
            // CLI (Codex emits NO deltas — only this final text) has emitted nothing
            // yet, so yield the untold tail; streaming CLIs already emitted it all.
            // A final text that does not continue what streamed has no tail to append.
            if (event.text.startsWith(emitted)) {
              const tail = event.text.slice(emitted.length);
              if (tail) yield tail;
            }
            return;
          } else if (event.kind === "error") {
            settled = true;
            // `partialText` is intentionally discarded on this path: the contract above
            // is that a failed run never paints text into the caller's draft field, and
            // these Tier-1 callers write straight into an editable field.
            throw new Error(event.message);
          }
          // status / tool / nativeSession are ignored: Tier-1 runs no tools and
          // the AiClient contract has no status channel (the generate button's own
          // spinner covers the startup gap).
        }
      } finally {
        req.abortSignal?.removeEventListener("abort", abort);
        // A consumer that breaks out of the for-await early (or an unsettled run
        // still pending) must not leak the subprocess.
        if (!settled && !backendDone) abort();
      }
    },
    async testConnection() {
      // Detect-only — never a generation round-trip, which would burn a premium
      // CLI request just to check the connection.
      try {
        const kind = providerKind(settings.provider);
        if (!kind) {
          return {
            ok: false,
            message: `Unsupported CLI provider: ${settings.provider}`,
          } as const;
        }
        const label = PROVIDER_LABELS[settings.provider];
        const info = await detectAgentCli(kind, settings.cliPath);
        // A CLI GitDesktop won't run fails every request whatever its sign-in
        // state, found or not; the backend's sentence goes out as sent
        // (presence test only), ahead of any install steer.
        if (info.unsupported?.trim()) {
          return { ok: false, message: info.unsupported } as const;
        }
        if (!info.found) {
          return {
            ok: false,
            message: `${label} CLI not found — install it or set its path in Settings.`,
          } as const;
        }
        // The backend refuses every run of a version-gated CLI whose version it
        // could not read, so a found binary alone does not pass.
        if (VERSION_GATED[kind] && !info.version?.trim()) {
          return {
            ok: false,
            message: `GitDesktop could not read the ${label} CLI's version. Check its path in Settings, then try again.`,
          } as const;
        }
        if (info.authed === "notAuthed") {
          return {
            ok: false,
            message: `${label} found but not signed in — run \`${LOGIN_COMMAND[kind]}\`.`,
          } as const;
        }
        return { ok: true } as const;
      } catch (e) {
        return { ok: false, message: errorMessage(e) } as const;
      }
    },
  };
}
