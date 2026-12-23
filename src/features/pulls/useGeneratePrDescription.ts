import { generateText, Output } from "ai";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { useAiStream } from "@/features/conversations/useAiStream";
import { resolveModel } from "@/lib/ai/client";
import { type InputWait, startInputWait } from "@/lib/ai/generate-inputs";
import {
  aiExcludePatterns,
  type HiddenCause,
  hiddenCause,
} from "@/lib/ai/ignore";
import { createRunCleaner } from "@/lib/ai/own-folders";
import {
  buildPrLabelFallbackPrompt,
  buildPrPrompt,
  extractPrDraft,
  needsStructuredLabelPick,
  promptFileList,
  promptLabels,
  resolveLabelName,
} from "@/lib/ai/prompt";
import { isCliProvider } from "@/lib/ai/providers";
import type { AiSettings, PromptProvider } from "@/lib/ai/types";
import { gitBranchDiff, readRepoInstructions } from "@/lib/git/api";
import type { AppSettings } from "@/lib/settings/api";

/** Raw diff bytes requested from the backend; prompt budgeting trims further. */
const RAW_DIFF_MAX_BYTES = 200_000;

/** Most labels the structured pick may add. Enforced here rather than as a schema
 *  `maxItems`, which not every provider's structured-output mode accepts. */
const STRUCTURED_PICK_MAX_LABELS = 3;

/** Why a range (`scope`: "between these branches", "in this pull request") has
 *  nothing left to describe, by what hid it. */
const emptyRangeCopy = (scope: string): Record<HiddenCause, string> => ({
  patterns: `All changes ${scope} match your AI ignore patterns — nothing to describe.`,
  unreadable: `Nothing to describe ${scope} — files whose names aren't readable text are always kept from AI.`,
  both: `Nothing to describe ${scope} — files whose names aren't readable text are always kept from AI, and the rest match your AI ignore patterns.`,
});

/** The diff shape a supplier must yield — matches `buildPrPrompt`'s `files`. */
interface SuppliedDiff {
  text: string;
  truncated: boolean;
  files: { path: string; added: number; deleted: number; isBinary: boolean }[];
  /** Changed files hidden from AI: pattern matches plus names that aren't
   *  readable text. Every supplier applies the patterns; absent or `0` ⇒
   *  nothing was hidden to disclose. */
  excludedFiles?: number;
  /** The subset of `excludedFiles` hidden because their names aren't readable
   *  text — `StagedDiff.unreadableFiles`, or `unreadableNameCount` of a
   *  `filterDiffByAiIgnore` result (never its raw, non-subset count). */
  unreadableFiles?: number;
}

/** A repo label the model may propose from — name plus its stated purpose. The
 *  description is threaded into the prompt; the parser validates on name only. */
interface AvailableLabel {
  name: string;
  description?: string | null;
}

/** A validated real issue the model may link (fed as a grounded candidate). The
 *  parser validates a proposed link's number against this set. */
interface IssueCandidate {
  number: number;
  title: string;
  state: string;
}

/** A mention-only Jira candidate from the repo's linked project (Bitbucket
 *  repos). The parser validates a proposed `Relates:` key against this set. */
interface JiraCandidate {
  key: string;
  summary: string;
  statusCategory: string;
}

/** A run's query-backed prompt inputs, resolved inside the run. */
export interface PrInputs {
  /** Target host: swaps the change-request noun and markdown flavor. Absent
   *  keeps the base GitHub wording. */
  provider?: PromptProvider;
  /** The repo's labels to propose from. Empty: no labels proposed. */
  availableLabels: AvailableLabel[];
  issueCandidates?: IssueCandidate[];
  /** Mutually exclusive with `issueCandidates`; natives take precedence. */
  jiraCandidates?: JiraCandidate[];
  /** Whether the run's target takes labels; absent, the structured label pick
   *  may run. */
  targetAcceptsLabels?: boolean;
  /** The author's "Notes for reviewers" as the run resolved them; absent, the
   *  press's own `reviewNotes` argument. */
  reviewNotes?: string;
}

/** Resolves a run's inputs under its one wait. Required on every press, so no
 *  surface can hand a run a value it read before the run started. */
export type ResolvePrInputs = (wait: InputWait) => Promise<PrInputs>;

/** The whole range of a run whose target moved; replaces the pressed base,
 *  commit subjects and diff base together. */
export interface PrRange {
  base: string;
  commitSubjects: string[];
  baseDiffRef: string;
}

/** A range resolver's refusal (the run's target settled on the head branch
 *  itself): the run ends without a draft, before the diff and the model. */
export const REFUSED_RANGE = "refused" as const;

/** A moved range, the refusal, or undefined to keep the pressed range. */
export type PrRangeAnswer = PrRange | typeof REFUSED_RANGE | undefined;

/** The parsed draft streamed to `onUpdate` — title/body plus the validated
 *  labels, the model's proposed `Closes:` / `Relates:` issue numbers, and any
 *  validated linked-Jira mention keys. */
interface PrDraft {
  title: string;
  body: string;
  labels: string[];
  /** Label names the model proposed that the repo doesn't have. Only meaningful
   *  on the RESOLVED draft — a mid-stream chunk can hold a half-typed name. */
  droppedLabels: string[];
  closes: number[];
  relates: number[];
  jiraMentions: string[];
  /** RESOLVED draft only: labels the structured label pick added after the stream
   *  ended. No `onUpdate` carries them, so a caller that proposes labels merges
   *  these itself. */
  pickedLabels?: string[];
}

/** The caller's say over the structured label pick. The pick's answer lands on
 *  the run's target, so it is skipped when that target is no longer the one on
 *  screen by the time the stream ends (whether it takes labels at all is the
 *  resolved inputs' `targetAcceptsLabels`). */
interface LabelPickGate {
  /** Read after the stream, just before the pick would start. */
  stillCurrent: () => boolean;
}

/** The shared streaming core's optional settings. */
interface RunFromDiffOptions {
  /** Which set of changes the "nothing to describe" toasts name, and whether an
   *  empty file list may be read off the diff text (change requests only); the
   *  change-request noun follows the resolved `provider` (GitLab: merge
   *  request). Defaults to "branch-diff". */
  emptyScope?: "branch-diff" | "change-request";
  /** Omit and the pick runs whenever the draft needs it. */
  labelPick?: LabelPickGate;
  /** The forge's commits read failed or hit a cap, so `commitSubjects` may be
   *  partial; the prompt discloses it. Omit for local commit lists. */
  commitsUnknown?: boolean;
  /** The forge's files read failed or hit a cap, so the supplied files may be
   *  partial; the prompt discloses it. Omit for local file lists. */
  filesUnknown?: boolean;
  /** A moved target's whole range, decided under the same wait. */
  range?: (wait: InputWait) => Promise<PrRangeAnswer>;
}

/** The structured pick's choices: every distinct trimmed name of the labels its
 *  prompt lists (`promptLabels`), case twins kept apart since each is its own
 *  label, and the output schema whose enum holds exactly those; null when there
 *  are none. */
export function labelPickChoices(availableLabels: AvailableLabel[]) {
  const names = [
    ...new Set(promptLabels(availableLabels).map((l) => l.name.trim())),
  ];
  if (names.length === 0) return null;
  return {
    names,
    schema: z.object({ labels: z.array(z.enum(names)) }),
  };
}

/** One structured-output call choosing labels for a finished draft, from its title
 *  and body only, on the model the draft was written with. The schema's enum keeps
 *  the answer inside the labels its prompt lists; each answer still resolves through
 *  `resolveLabelName` over those names, as the text path does. Throws on any
 *  provider failure. */
async function pickLabelsStructured(
  ai: AiSettings,
  draft: { title: string; body: string },
  availableLabels: AvailableLabel[],
  abortSignal: AbortSignal,
): Promise<string[]> {
  const choices = labelPickChoices(availableLabels);
  if (choices === null) return [];
  const { names, schema } = choices;
  const { system, prompt } = buildPrLabelFallbackPrompt({
    title: draft.title,
    body: draft.body,
    availableLabels,
  });
  const result = await generateText({
    model: await resolveModel(ai),
    system,
    prompt,
    abortSignal,
    output: Output.object({ schema }),
  });
  const picked: string[] = [];
  for (const raw of result.output.labels) {
    const match = resolveLabelName(names, raw);
    if (match && !picked.includes(match)) picked.push(match);
  }
  return picked.slice(0, STRUCTURED_PICK_MAX_LABELS);
}

/**
 * Streams an AI-written PR title + body from the branch diff and the commits
 * the PR would introduce. `onUpdate` fires with the parsed draft on each chunk.
 */
export function useGeneratePrDescription(repoPath: string) {
  const {
    generating: streaming,
    cancel: cancelStream,
    run,
  } = useAiStream(repoPath);
  // The structured label pick runs after the stream ends but belongs to the same
  // run: it keeps `generating` true, and Cancel reaches it, so no surface can start
  // a second run or settle this one while the pick is still out.
  const [pickingLabels, setPickingLabels] = useState(false);
  const pickAbortRef = useRef<AbortController | null>(null);
  const generating = streaming || pickingLabels;
  const cancel = useCallback(() => {
    cancelStream();
    pickAbortRef.current?.abort();
  }, [cancelStream]);

  /** Shared streaming core: gets the diff from `getDiff` (handed the loaded
   *  settings, so a supplier can honor the user's AI-ignore patterns), budgets
   *  it into a PR prompt, and streams the parsed title/body/labels draft to
   *  `onUpdate`. The labels, candidates and provider come from `inputs`, which
   *  starts beside the diff read and waits at most `GENERATE_INPUT_WAIT_MS`
   *  under the run's abort; the parser validates proposals against them.
   *
   *  Resolves with the draft parsed from the COMPLETE response, or null when the
   *  run bailed, aborted, or errored — the only signal that tells a completed
   *  draft from the partial parses `onUpdate` sees mid-stream. A draft whose
   *  `Labels` line gave no answer gets one best-effort structured label pick first
   *  (`needsStructuredLabelPick`); labels it finds ride ONLY the resolved draft's
   *  `pickedLabels`, never another `onUpdate` (which would re-send a title and body
   *  the user may have edited meanwhile), and any failure or cancel leaves the
   *  draft as the stream wrote it. */
  const runFromDiff = useCallback(
    async (
      /** Answers null once it saw the run's abort: no toast, no prompt. */
      getDiff: (
        settings: AppSettings,
        signal: AbortSignal,
        range: Promise<PrRangeAnswer> | undefined,
      ) => Promise<SuppliedDiff | null>,
      base: string,
      head: string,
      commitSubjects: string[],
      onUpdate: (draft: PrDraft) => void,
      inputs: ResolvePrInputs,
      /** Author's "Notes for reviewers" — reflected into the description. */
      reviewNotes?: string,
      {
        emptyScope = "branch-diff",
        labelPick,
        commitsUnknown,
        filesUnknown,
        range,
      }: RunFromDiffOptions = {},
    ): Promise<PrDraft | null> => {
      // Filled before the prompt is built, so every parse reads the run's inputs.
      let resolved: PrInputs = { availableLabels: [] };
      // The parse drops a fence the stream's own clean read as code. One cleaner
      // each, since it remembers one text.
      const cleanTitle = createRunCleaner(repoPath);
      const cleanBody = createRunCleaner(repoPath);
      const parse = (buffer: string) => {
        const draft = extractPrDraft(
          buffer,
          resolved.availableLabels.map((l) => l.name),
          (resolved.issueCandidates ?? []).map((c) => c.number),
          (resolved.jiraCandidates ?? []).map((c) => c.key),
        );
        return {
          ...draft,
          title: cleanTitle(draft.title),
          body: cleanBody(draft.body),
        };
      };
      // The settings this run loaded, so the label pick uses the same model.
      const loaded: { ai?: AiSettings } = {};
      const final = await run(
        async (settings, signal) => {
          loaded.ai = settings.ai;
          const { wait, stop } = startInputWait(signal);
          try {
            const inputsP = (async (): Promise<PrInputs> => {
              try {
                return await inputs(wait);
              } catch {
                return { availableLabels: [] };
              }
            })();
            const rangeP = range
              ? (async () => {
                  try {
                    return await range(wait);
                  } catch {
                    return undefined;
                  }
                })()
              : undefined;
            // Read beside the diff. A range can end the run at the diff (a
            // refused range), so a ranged run holds an instructions failure
            // until a diff answered; any other run surfaces it at once, never
            // behind a slow or parked diff.
            const instructionsP = readRepoInstructions(repoPath);
            const diffP = getDiff(settings, signal, rangeP);
            if (rangeP) void instructionsP.catch(() => undefined);
            else await Promise.all([diffP, instructionsP]);
            const diff = await diffP;
            // A Cancel during either read ends the run before any toast.
            if (diff === null || signal.aborted) return null;
            const repoInstructions = await instructionsP;
            if (signal.aborted) return null;
            // Only a change request derives its list from the diff: a forge list can be
            // missing beside a real diff, while a local empty list beside text is a
            // ref-move race between the backend's twin spawns, so it refuses on purpose.
            const listed =
              emptyScope === "change-request"
                ? promptFileList(diff.files, diff.text).files
                : diff.files;
            if (listed.length === 0) {
              // The change-request noun reads the resolved provider; the
              // branch-diff copy reads no input, so its toast isn't delayed.
              let scope = "between these branches";
              if (emptyScope === "change-request") {
                const { provider } = await inputsP;
                if (signal.aborted) return null;
                scope = `in this ${provider === "gitlab" ? "merge request" : "pull request"}`;
              }
              const cause = hiddenCause(
                diff.excludedFiles ?? 0,
                diff.unreadableFiles ?? 0,
              );
              toast.error(
                cause
                  ? emptyRangeCopy(scope)[cause]
                  : `No changes ${scope} to describe.`,
              );
              return null;
            }
            resolved = await inputsP;
            if (signal.aborted) return null;
            const answer = rangeP ? await rangeP : undefined;
            // A refusal ended the run at the diff; nothing reaches here with one.
            const moved = answer === REFUSED_RANGE ? undefined : answer;
            return buildPrPrompt({
              diffText: diff.text,
              diffTruncated: diff.truncated,
              files: diff.files,
              filesUnknown,
              excludedFiles: diff.excludedFiles,
              unreadableFiles: diff.unreadableFiles,
              commitSubjects: moved?.commitSubjects ?? commitSubjects,
              commitsUnknown,
              baseBranch: moved?.base ?? base,
              headBranch: head,
              repoInstructions,
              globalInstructions: settings.globalInstructions,
              reviewNotes: resolved.reviewNotes ?? reviewNotes,
              availableLabels: resolved.availableLabels,
              issueCandidates: resolved.issueCandidates,
              jiraCandidates: resolved.jiraCandidates,
              provider: resolved.provider,
            });
          } finally {
            stop();
          }
        },
        { onChunk: (buffer) => onUpdate(parse(buffer)) },
      );
      if (final === null) return null;
      const draft = parse(final);
      const ai = loaded.ai;
      if (
        !ai ||
        resolved.targetAcceptsLabels === false ||
        (labelPick && !labelPick.stillCurrent()) ||
        !needsStructuredLabelPick(
          draft,
          resolved.availableLabels.map((l) => l.name),
          isCliProvider(ai.provider),
        )
      )
        return draft;
      // Raised before any await, so it batches with the stream's flag clearing
      // rather than leaving a render where `generating` reads false mid-run.
      const abort = new AbortController();
      pickAbortRef.current = abort;
      setPickingLabels(true);
      try {
        const labels = await pickLabelsStructured(
          ai,
          draft,
          resolved.availableLabels,
          abort.signal,
        );
        if (labels.length === 0 || abort.signal.aborted) return draft;
        return { ...draft, labels, pickedLabels: labels };
      } catch {
        return draft;
      } finally {
        if (pickAbortRef.current === abort) pickAbortRef.current = null;
        setPickingLabels(false);
      }
    },
    [repoPath, run],
  );

  /** Branch-diff path (Create dialogs + local PRs): resolves the diff from the
   *  local `base..head` refs. Head must exist locally. */
  const generate = useCallback(
    (
      base: string,
      head: string,
      commitSubjects: string[],
      onUpdate: (draft: PrDraft) => void,
      inputs: ResolvePrInputs,
      /** Author's "Notes for reviewers" — reflected into the description. */
      reviewNotes?: string,
      /** Gates the structured label pick on the run's target. */
      labelPick?: LabelPickGate,
      /** `baseDiffRef` diffs the base as that ref (a remote-tracking base);
       *  the prompt still names `base`. `range` may replace the whole pressed
       *  range once the run resolves its target; the diff then waits for it.
       *  Undefined keeps the pressed range, a rejection reads as undefined, and
       *  `REFUSED_RANGE` ends the run with no diff read, prompt or toast. */
      opts?: {
        baseDiffRef?: string;
        range?: (wait: InputWait) => Promise<PrRangeAnswer>;
      },
    ) =>
      runFromDiff(
        async (settings, signal, rangeP) => {
          // Read beside the range wait, awaited only once the range stands, so
          // a refused or cancelled run never surfaces its failure.
          const excludeP = aiExcludePatterns(
            repoPath,
            settings.aiIgnorePatterns,
          );
          void excludeP.catch(() => undefined);
          // The branch diff can't be aborted once started, so a Cancel during
          // the target, range or ignore-file wait must not start it.
          let moved: PrRange | undefined;
          if (rangeP) {
            const answer = await rangeP;
            if (signal.aborted || answer === REFUSED_RANGE) return null;
            moved = answer;
          }
          const exclude = await excludeP;
          if (signal.aborted) return null;
          return gitBranchDiff(
            repoPath,
            moved?.baseDiffRef ?? opts?.baseDiffRef ?? base,
            head,
            RAW_DIFF_MAX_BYTES,
            exclude,
          );
        },
        base,
        head,
        commitSubjects,
        onUpdate,
        inputs,
        reviewNotes,
        { emptyScope: "branch-diff", labelPick, range: opts?.range },
      ),
    [repoPath, runFromDiff],
  );

  /** Explicit-supplier path (remote PRs): the caller provides the diff — e.g. an
   *  existing PR's own diff query — so it works even when the head branch isn't
   *  present locally (fork PRs, unfetched branches). The supplier is handed the
   *  loaded settings so it can apply the user's AI-ignore patterns itself. */
  const generateFromDiff = useCallback(
    (
      getDiff: (settings: AppSettings) => Promise<SuppliedDiff>,
      base: string,
      head: string,
      commitSubjects: string[],
      onUpdate: (draft: PrDraft) => void,
      inputs: ResolvePrInputs,
      /** Author's "Notes for reviewers" — reflected into the description. */
      reviewNotes?: string,
      /** The forge's commits read failed or hit a cap, so `commitSubjects` may
       *  be partial; the prompt discloses it. */
      commitsUnknown?: boolean,
      /** The forge's files read failed or hit a cap, so the supplied files may
       *  be partial; the prompt discloses it. */
      filesUnknown?: boolean,
    ) =>
      runFromDiff(
        (settings) => getDiff(settings),
        base,
        head,
        commitSubjects,
        onUpdate,
        inputs,
        reviewNotes,
        { emptyScope: "change-request", commitsUnknown, filesUnknown },
      ),
    [runFromDiff],
  );

  // `streaming` is the phase in which title and body still take chunks; the
  // label pick after it never writes them.
  return {
    generate,
    generateFromDiff,
    cancel,
    generating,
    streaming,
    pickingLabels,
  };
}
