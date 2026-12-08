import { useCallback } from "react";
import { toast } from "sonner";
import { useAiStream } from "@/features/conversations/useAiStream";
import { type InputWait, startInputWait } from "@/lib/ai/generate-inputs";
import { buildReleaseNotesPrompt } from "@/lib/ai/prompt";
import {
  ghReleaseGenerateNotes,
  gitBranchAhead,
  gitRecentCommits,
  readRepoInstructions,
} from "@/lib/git/api";

/**
 * Gathers the source material for the release notes: GitHub's auto-generated
 * changelog when available (PR titles, authors, links — so the AI can organize
 * + credit like GitHub does), otherwise the commit subjects in this range,
 * falling back to recent commits. Lives at module scope (outside the hook) so
 * its try/catch + `??` control flow doesn't bail the hook out of the React
 * Compiler.
 */
async function gatherReleaseSource(
  repoPath: string,
  opts: {
    tag: string;
    target: string;
    previousTag: string;
    isGitHub: boolean;
  },
): Promise<{ changelog: string; subjects: string[] }> {
  // Prefer GitHub's auto-generated changelog as the source. Only GitHub
  // provides this, so skip the (otherwise doomed) `gh` subprocess on other
  // providers.
  let changelog = "";
  if (opts.isGitHub) {
    try {
      const gen = await ghReleaseGenerateNotes(
        repoPath,
        opts.tag,
        opts.target,
        opts.previousTag,
      );
      changelog = gen.body ?? "";
    } catch {
      // gh unavailable / not usable here — fall back to local commits.
    }
  }

  let subjects: string[] = [];
  if (!changelog.trim()) {
    try {
      if (opts.previousTag && opts.target) {
        const ahead = await gitBranchAhead(
          repoPath,
          opts.previousTag,
          opts.target,
        );
        subjects = ahead.map((c) => c.subject);
      }
    } catch {
      // Range failed (e.g. unrelated refs) — fall back to recent commits.
    }
    if (subjects.length === 0) {
      subjects = (await gitRecentCommits(repoPath, 50)).map((c) => c.subject);
    }
  }

  return { changelog, subjects };
}

/**
 * Drafts release notes with AI from the commits in this release — those in
 * `target` since `previousTag` (the prior release), falling back to recent
 * commits. Streams into the notes field so the user previews + edits before
 * publishing. Mirrors useGenerateIssueDraft.
 *
 * `generate` resolves the COMPLETE notes, or null when nothing usable landed —
 * a bail, abort, error, or a blank completion. Callers need that to tell a
 * settled run from an aborted one, whose per-chunk `onResult` still fired.
 */
export function useGenerateReleaseNotes(repoPath: string) {
  const { generating, cancel, run } = useAiStream(repoPath);

  const generate = useCallback(
    async (opts: {
      tag: string;
      repoName: string;
      /** The release's range and provider, read inside the run under its input
       *  wait. `isGitHub` gates the `gh` auto-changelog call so a
       *  GitLab/Bitbucket generate doesn't spawn a doomed subprocess. */
      inputs: (wait: InputWait) => Promise<{
        target: string;
        previousTag: string;
        isGitHub: boolean;
      }>;
      onResult: (body: string) => void;
    }) => {
      const buffer = await run(
        async (settings, signal) => {
          const { wait, stop } = startInputWait(signal);
          try {
            const [inputs, repoInstructions] = await Promise.all([
              opts.inputs(wait),
              readRepoInstructions(repoPath),
            ]);
            if (signal.aborted) return null;
            const { changelog, subjects } = await gatherReleaseSource(
              repoPath,
              { tag: opts.tag, ...inputs },
            );

            return buildReleaseNotesPrompt({
              repoName: opts.repoName,
              version: opts.tag,
              commits: subjects,
              changelog,
              repoInstructions,
              globalInstructions: settings.globalInstructions,
            });
          } finally {
            stop();
          }
        },
        { onChunk: (buffer) => opts.onResult(buffer) },
      );

      // A blank completion is a failed generation, so it collapses to the same
      // null a bail/abort/error resolves — one owner for "no notes landed".
      if (buffer !== null && !buffer.trim()) {
        toast.error("Couldn't generate notes — try again.");
        return null;
      }
      return buffer;
    },
    [repoPath, run],
  );

  return { generate, cancel, generating };
}
