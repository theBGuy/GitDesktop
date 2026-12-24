import { fencedBlock } from "@/lib/ai/code-fence";
import type { ConflictSides } from "@/lib/git/conflict";
import { PROMPT_SECTION_MAX } from "@/lib/git/conflict-prefilter";

const CONFLICT_SYSTEM = `You resolve a single git merge conflict. You are given the conflicted file as it stands in the working tree. It usually carries its conflict markers, but a modify/delete conflict leaves only the surviving side's content, with no markers at all. You also get, when available, the clean BASE (common ancestor), OURS (current branch / HEAD side), and THEIRS (incoming side) versions of the whole file; a section stating that a side REMOVED the file has no version to show.

Produce the correct merged file:
- Integrate the INTENT of both sides. Keep every non-conflicting change from each. Do not discard one side wholesale unless that side made no meaningful change relative to the base.
- Remove ALL conflict markers (\`<<<<<<<\`, \`|||||||\`, \`=======\`, \`>>>>>>>\`). The output must be a clean, valid file with no markers left.
- Preserve the file's existing language, formatting, indentation style, and trailing newline. Do not reformat or "improve" code outside the conflicting regions.
- When the two sides genuinely contradict (not just additive), prefer the combination that keeps the code correct and compiling; if you truly cannot tell, favor OURS but keep THEIRS's additions that don't conflict.
- When one side REMOVED the file, build on the surviving side's content. Never answer with a deletion or an empty file — the user takes a removal with the whole-file accept actions instead.

Output ONLY the complete resolved file contents inside a single fenced code block (\`\`\`). Output the ENTIRE file, not just the changed region. Put nothing before or after the block — no explanation, no commentary, no summary of what you changed.`;

export interface ConflictPromptInput {
  path: string;
  sides: ConflictSides;
  repoInstructions: string | null;
  globalInstructions: string;
}

/** Renders one version whole: the model is asked for the whole merged file, so a
 *  version is never cut. Callers gate on `exceedsPromptSection` first; an
 *  over-budget section here is a bug, and throws rather than send a partial copy. */
function section(title: string, body: string): string {
  if (body.length > PROMPT_SECTION_MAX) {
    throw new Error(
      `The "${title}" section is over the ${PROMPT_SECTION_MAX}-character prompt budget.`,
    );
  }
  return `## ${title}\n${fencedBlock(body)}`;
}

/** A side that has no index stage, rendered as `absent` prose rather than
 *  dropped: a silently missing OURS/THEIRS reads to the model as a one-sided
 *  conflict, so it merges the surviving side against nothing and never learns
 *  the other side has no version here. */
function sideSection(
  title: string,
  body: string | null,
  absent: string,
): string {
  if (body == null) return `## ${title}\n${absent}`;
  return section(title, body);
}

export function buildConflictPrompt(input: ConflictPromptInput): {
  system: string;
  prompt: string;
} {
  const systemParts = [CONFLICT_SYSTEM];
  if (input.repoInstructions) {
    systemParts.push(`## Project conventions\n${input.repoInstructions}`);
  }
  if (input.globalInstructions.trim()) {
    systemParts.push(`## User conventions\n${input.globalInstructions.trim()}`);
  }

  const { sides } = input;
  // The working file is the primary input — on a content conflict its markers
  // label each side in place, and on a modify/delete it is the surviving side
  // alone. The clean sides below are supplementary context.
  //
  // The model is never asked to PROPOSE a deletion: the accept path writes file
  // contents by contract (`ConflictResolveView`), so that stays deferred.
  const promptParts = [
    `Resolve the merge conflict in \`${input.path}\`.`,
    section("Conflicted file (working tree)", sides.working),
    sideSection(
      "OURS — current branch / HEAD side",
      sides.ours,
      "The current branch REMOVED this file (deleted or renamed away).",
    ),
    sideSection(
      "THEIRS — incoming side",
      sides.theirs,
      "The incoming side REMOVED this file (deleted or renamed away).",
    ),
    // Observation, not diagnosis: stage 1 is missing for add/add, but also for
    // other shapes, so this never asserts a cause the index can't confirm.
    sideSection(
      "BASE — common ancestor",
      sides.base,
      "No common-ancestor version for this path.",
    ),
    "Output the fully merged file contents in a single fenced code block.",
  ];

  return {
    system: systemParts.join("\n\n"),
    prompt: promptParts.join("\n\n"),
  };
}

/**
 * Pulls the resolved file out of a (possibly conversational) model response.
 * Takes everything between the FIRST opening fence and the LAST closing fence,
 * so prose before/after is dropped and a file's own inner code fences (e.g. a
 * markdown document) are preserved. A closing fence is as long as the opening one:
 * shorter runs are passed over when one that long exists, and backticks in front of
 * it in the same run are the file's. Falls back to the whole text, minus a stray
 * leading or trailing fence, when there's no usable pair — e.g. a response that
 * wasn't fenced or one still mid-stream. Either way the result never ends in the
 * file's last line break: a closing fence takes exactly one break with it, and
 * otherwise the trim leaves none (`withReferenceTrailingNewline` depends on this).
 */
export function extractResolvedContent(raw: string): string {
  const text = raw.trim();
  const [open, ...rest] = text.matchAll(/`{3,}/g);
  if (open) {
    const fence = open[0].length;
    const afterOpen = text.indexOf("\n", open.index);
    const close = rest.findLast((run) => run[0].length >= fence) ?? rest.at(-1);
    if (close && afterOpen !== -1 && close.index > afterOpen) {
      const end = close.index + Math.max(0, close[0].length - fence);
      // `\r?`: a CRLF response must not leave a dangling `\r` on the last line.
      return text.slice(afterOpen + 1, end).replace(/\r?\n$/, "");
    }
  }
  return text.replace(/^```[^\n]*\n?/, "").replace(/(?:\r?\n)?```$/, "");
}

/**
 * Gives an extracted proposal back the final newline extraction removed, when
 * `reference` (the side it is reviewed against) ends in one; the accept writes
 * content as-is. Relies on {@link extractResolvedContent}'s contract: its output
 * never keeps the file's last line break, so a proposal ending in `\n` is a file
 * ending in a blank line and still gets one appended. The appended break follows
 * the proposal's own line endings, or the reference's when it has none.
 */
export function withReferenceTrailingNewline(
  proposal: string,
  reference: string,
): string {
  if (proposal === "" || !reference.endsWith("\n")) return proposal;
  const crlf = proposal.includes("\n")
    ? proposal.includes("\r\n")
    : reference.endsWith("\r\n");
  return proposal + (crlf ? "\r\n" : "\n");
}
