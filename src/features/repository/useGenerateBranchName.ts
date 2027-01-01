import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "sonner";
import {
  type Settings,
  useAiStream,
} from "@/features/conversations/useAiStream";
import {
  awaitQueryInput,
  type InputWait,
  startInputWait,
} from "@/lib/ai/generate-inputs";
import {
  aiExcludePatterns,
  filterPathsByAiIgnore,
  lossyListingRows,
} from "@/lib/ai/ignore";
import { createRunCleaner } from "@/lib/ai/own-folders";
import { buildBranchNamePrompt, extractBranchName } from "@/lib/ai/prompt";
import {
  gitBranchDiff,
  gitStagedDiff,
  readRepoInstructions,
} from "@/lib/git/api";
import { branchesOptions } from "@/lib/git/queries";
import { isSessionBranchName, sanitizeRefName } from "@/lib/git/ref-name";
import type { FileEntry } from "@/lib/git/types";
import { branchNameEmptyMessage } from "./branch-name-empty";
import {
  type CommittedNameBase,
  resolveCommittedNameSource,
} from "./committed-name-source";

/** What a generated name was built from: the in-progress changes, or the named
 *  ref's committed work. */
export type BranchNameSource = "working-tree" | "committed";

/** Raw diff bytes requested from the backend; prompt budgeting trims further. */
const RAW_DIFF_MAX_BYTES = 200_000;

/** The committed work of the ref being named: its three-dot diff against
 *  `base` plus the subjects of the commits `compare` has that `base` doesn't.
 *  `compare` is the ref being named — the checked-out branch's full
 *  `refs/heads/` ref when creating (the literal `HEAD` only when HEAD is
 *  detached; keying on the ref keeps a branch switch from serving the previous
 *  branch's commits, and the full form keeps a same-named tag from capturing
 *  the rev), the target branch when renaming. `base` is the default branch's
 *  SHORT name (or the label of the base a caller gave), for copy only;
 *  `baseRev` is the same ref or commit spelled in full, which
 *  the diff takes so it reads the range the subjects came from (a short
 *  `origin/main` resolves to a same-named tag first). */
export interface CommittedNameSource {
  base: string;
  baseRev: string;
  compare: string;
  subjects: string[];
}

/**
 * Suggests a name for a branch from the repo's in-progress changes (the whole
 * working tree vs HEAD, plus untracked file names), using the existing branches
 * as a convention reference. When the tree is clean — or when the branch being
 * named isn't the checked-out one, so the working tree doesn't describe it at
 * all (`useWorkingTree: false`) — it names the branch from its committed work
 * (`committedRev`) instead. The branch list and the committed-work lookup
 * are read inside the run under its input wait, never passed in. The caller
 * gates the affordance on at least one source being available and decides
 * which of them the commit subjects describe.
 */
export function useGenerateBranchName(repoPath: string) {
  const { generating, cancel, run } = useAiStream(repoPath);
  const queryClient = useQueryClient();

  const generate = useCallback(
    async (opts: {
      entries: FileEntry[];
      /** Whether the working tree describes the branch being named. False when
       *  renaming a branch that isn't checked out — its working tree belongs to
       *  the checked-out branch, so it must not be read at all. */
      useWorkingTree: boolean;
      /** The ref being named, in rev form; null when the host suppresses its
       *  committed work (a create whose base isn't the branch you're on). */
      committedRev: string | null;
      /** What the committed work is compared with, in place of the default
       *  branch: `rev` is a FULL commit id, `label` is what the empty-result
       *  toasts call it. */
      base?: CommittedNameBase;
      /** Whether the branch's commit subjects accompany the WORKING-TREE prompt:
       *  only when they describe the same work as the in-progress changes
       *  (renaming the checked-out branch) — in the create dialog they describe
       *  the parent branch and would bias the name away from the new work. */
      subjectsDescribeTree: boolean;
      /** `source` names what the prompt described, so a host can tell a name
       *  that follows HEAD's commits from one that follows the working tree. */
      onName: (name: string, source: BranchNameSource) => void;
    }) => {
      const used: { source: BranchNameSource } = { source: "working-tree" };
      const buildRequest = async (
        settings: Settings,
        signal: AbortSignal,
        wait: InputWait,
      ) => {
        // Started before the other reads so they overlap; awaited where used.
        const branchNames = awaitQueryInput(
          queryClient,
          branchesOptions(repoPath),
          wait,
        ).then((branches) =>
          (branches ?? [])
            .filter((b) => !isSessionBranchName(b.name))
            .map((b) => b.name),
        );
        const committedSource =
          opts.committedRev === null
            ? Promise.resolve(null)
            : resolveCommittedNameSource(
                queryClient,
                repoPath,
                opts.committedRev,
                wait,
                opts.base,
              );
        const exclude = await aiExcludePatterns(repoPath, settings);

        // `git diff HEAD` omits untracked files; bring their names in so a
        // branch made of all-new files can still be named.
        const untrackedPaths = opts.useWorkingTree
          ? opts.entries
              .filter((e) => e.unstaged === "untracked")
              .map((e) => e.path)
          : [];

        const [diff, repoInstructions, untracked] = await Promise.all([
          opts.useWorkingTree
            ? gitStagedDiff(repoPath, {
                maxBytes: RAW_DIFF_MAX_BYTES,
                exclude,
                worktree: true,
              })
            : null,
          readRepoInstructions(repoPath),
          // Untracked names never pass through a diff, so the ignore patterns
          // have to be applied to them here — a name is disclosure too.
          filterPathsByAiIgnore({
            repoPath,
            paths: lossyListingRows(untrackedPaths),
            exclude,
          }),
        ]);

        // Every pair summed below is wire-subset (`StagedDiff` and
        // `filterPathsByAiIgnore` counts), so the sums stay subset too.
        if (diff && (diff.files.length > 0 || untracked.paths.length > 0)) {
          const [recentBranches, source] = await Promise.all([
            branchNames,
            opts.subjectsDescribeTree ? committedSource : null,
          ]);
          if (signal.aborted) return null;
          return buildBranchNamePrompt({
            diffText: diff.text,
            diffTruncated: diff.truncated,
            files: diff.files,
            untrackedPaths: untracked.paths,
            excludedFiles: diff.excludedFiles + untracked.excluded,
            unreadableFiles: diff.unreadableFiles + untracked.unreadable,
            commitSubjects: source?.subjects ?? [],
            recentBranches,
            repoInstructions,
            globalInstructions: settings.globalInstructions,
          });
        }

        // No usable working tree: name the branch from what it has already
        // committed — the three-dot diff vs the default branch (the same set a
        // PR would show) or the caller's base, taken against the ref actually
        // being named.
        const fallback = await committedSource;
        if (signal.aborted) return null;
        const committed = fallback
          ? await gitBranchDiff(
              repoPath,
              fallback.baseRev,
              fallback.compare,
              RAW_DIFF_MAX_BYTES,
              exclude,
            )
          : null;
        if (
          fallback &&
          committed &&
          (committed.files.length > 0 || committed.text !== "")
        ) {
          const recentBranches = await branchNames;
          if (signal.aborted) return null;
          used.source = "committed";
          return buildBranchNamePrompt({
            diffText: committed.text,
            diffTruncated: committed.truncated,
            files: committed.files,
            untrackedPaths: [],
            // Both sides' hidden files, plus the working tree's hidden
            // untracked names. A file hidden in BOTH diffs counts twice —
            // deliberately: the sum errs toward disclosing more than is hidden,
            // never less, and there's no per-path list to dedupe on.
            excludedFiles:
              committed.excludedFiles +
              (diff?.excludedFiles ?? 0) +
              untracked.excluded,
            unreadableFiles:
              committed.unreadableFiles +
              (diff?.unreadableFiles ?? 0) +
              untracked.unreadable,
            commitSubjects: fallback.subjects,
            recentBranches,
            repoInstructions,
            globalInstructions: settings.globalInstructions,
          });
        }

        // Nothing to name it after — say which side (if either) was emptied by
        // the ignore patterns rather than genuinely having no changes. Only the
        // PATTERN-hidden files may be attributed to the patterns: an unreadable
        // name is hidden with no pattern configured at all, and blaming the
        // user's list would send them to an empty settings page.
        const treeUnreadable =
          (diff?.unreadableFiles ?? 0) + untracked.unreadable;
        const committedUnreadable = committed?.unreadableFiles ?? 0;
        const treeHidden =
          diff !== null &&
          diff.excludedFiles -
            diff.unreadableFiles +
            (untracked.excluded - untracked.unreadable) >
            0;
        const committedHidden =
          committed !== null &&
          committed.excludedFiles - committed.unreadableFiles > 0;
        toast.error(
          branchNameEmptyMessage({
            tree: { patternHidden: treeHidden, unreadable: treeUnreadable },
            committed: {
              patternHidden: committedHidden,
              unreadable: committedUnreadable,
            },
            fallbackBase: fallback?.base ?? null,
            useWorkingTree: opts.useWorkingTree,
          }),
        );
        return null;
      };

      const buffer = await run(async (settings, signal) => {
        const { wait, stop } = startInputWait(signal);
        try {
          return await buildRequest(settings, signal, wait);
        } finally {
          stop();
        }
      });

      if (buffer === null) return;
      // The parse drops a fence the stream's own clean read as code.
      const parsed = createRunCleaner(repoPath)(extractBranchName(buffer));
      const name = sanitizeRefName(parsed);
      if (name) opts.onName(name, used.source);
      else toast.error("Couldn't generate a branch name — try again.");
    },
    [repoPath, run, queryClient],
  );

  return { generate, cancel, generating };
}

/** The generation stream, owned by the host dialog rather than the button, so
 *  the dialog can block its own submit while a name is still being generated. */
export type BranchNameGenerator = ReturnType<typeof useGenerateBranchName>;
