import { describe, expect, it } from "vitest";
import { buildReviewPrompt } from "@/lib/ai/prompt";
import type { ReviewPromptInput } from "@/lib/ai/types";

const BY_PATH_COVERAGE =
  "Coverage is your responsibility — read every changed file you can first, and report partial coverage for files you could not read (for example deleted ones) and for changes you cannot reconstruct from the PR-head files (removed lines, the original text of replaced lines), naming them.";
const CLOSE_GAP_COVERAGE =
  "Coverage is your responsibility — do not report partial coverage without first closing this gap.";

/** The prompt of a truncated review run with the given agent capabilities. */
function truncatedPrompt(agentic: ReviewPromptInput["agentic"]): string {
  return buildReviewPrompt(
    {
      title: "t",
      body: "",
      commitSubjects: [],
      diffText: "diff --git a/f b/f\n+x\n",
      diffTruncated: true,
      files: [],
      agentic,
    },
    "general",
  ).prompt;
}

describe("a truncated review's coverage sentence", () => {
  it("lets a by-path reader with no diff tool report the files it could not read", () => {
    const prompt = truncatedPrompt({
      filesOnDisk: false,
      readsRepoByPath: true,
      mcpTools: false,
    });
    expect(prompt).toContain(BY_PATH_COVERAGE);
    expect(prompt).not.toContain(CLOSE_GAP_COVERAGE);
  });

  it("keeps the close-the-gap sentence for a by-path reader that can pull the diff", () => {
    const prompt = truncatedPrompt({
      filesOnDisk: false,
      readsRepoByPath: true,
      mcpTools: true,
    });
    expect(prompt).toContain(CLOSE_GAP_COVERAGE);
    expect(prompt).not.toContain(BY_PATH_COVERAGE);
  });

  it("keeps the close-the-gap sentence for a working-directory reader", () => {
    const prompt = truncatedPrompt({ filesOnDisk: true, mcpTools: false });
    expect(prompt).toContain(CLOSE_GAP_COVERAGE);
    expect(prompt).not.toContain(BY_PATH_COVERAGE);
  });

  it("keeps the close-the-gap sentence when the files are also on disk", () => {
    const prompt = truncatedPrompt({
      filesOnDisk: true,
      readsRepoByPath: true,
      mcpTools: false,
    });
    expect(prompt).toContain(CLOSE_GAP_COVERAGE);
    expect(prompt).not.toContain(BY_PATH_COVERAGE);
  });
});
