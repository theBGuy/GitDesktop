import { describe, expect, it } from "vitest";
import { buildReviewPrompt } from "@/lib/ai/prompt";
import type { ReviewPromptInput } from "@/lib/ai/types";

const FILE_ONLY_COVERAGE =
  "Coverage is your responsibility — read every changed file you can first, and report partial coverage for files you could not read (for example deleted ones) and for changes you cannot reconstruct from the files at the reviewed commit (removed lines, the original text of replaced lines), naming them.";
const CLOSE_GAP =
  "Coverage is your responsibility — recover what is missing with these tools first, then report partial coverage for whatever stays unread (their output is capped too), naming it.";
const PR_DIFF_GLOSS =
  "`pull_request_diff` (the diff from its start up to the tool's size cap; pass `path` for one changed file's part of it, up to the same cap)";

const FORK = "f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0";
const HEAD = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";

/** The system and user prompts of a truncated review run with the given agent
 *  capabilities. By default the input says the diff was cut before the prompt
 *  (`diffTruncated`) and the text itself fits the budget. */
function truncatedRun(
  agentic: ReviewPromptInput["agentic"],
  diff: { diffText?: string; diffTruncated?: boolean } = {},
) {
  return buildReviewPrompt(
    {
      title: "t",
      body: "",
      commitSubjects: [],
      diffText: diff.diffText ?? "diff --git a/f b/f\n+x\n",
      diffTruncated: diff.diffTruncated ?? true,
      files: [],
      agentic,
    },
    "general",
  );
}

function truncatedPrompt(agentic: ReviewPromptInput["agentic"]): string {
  return truncatedRun(agentic).prompt;
}

/** The bracketed note a truncated diff ends with. */
function truncationNote(prompt: string): string {
  const start = prompt.indexOf("[diff truncated —");
  expect(start).toBeGreaterThanOrEqual(0);
  return prompt.slice(start, prompt.indexOf("]", start) + 1);
}

describe("a truncated review's coverage sentence", () => {
  it("lets a by-path reader with no diff tool report the files it could not read", () => {
    const prompt = truncatedPrompt({
      filesOnDisk: false,
      readsRepoByPath: true,
      mcpTools: false,
    });
    expect(prompt).toContain(FILE_ONLY_COVERAGE);
    expect(prompt).not.toContain(CLOSE_GAP);
  });

  it("gives a by-path reader that can pull the diff the tools-first sentence", () => {
    const prompt = truncatedPrompt({
      filesOnDisk: false,
      readsRepoByPath: true,
      mcpTools: true,
      prNumber: "7",
    });
    expect(prompt).toContain(CLOSE_GAP);
    expect(prompt).not.toContain(FILE_ONLY_COVERAGE);
  });

  it("tells a working-directory reader with no diff tool to report what it could not read", () => {
    const prompt = truncatedPrompt({ filesOnDisk: true, mcpTools: false });
    expect(prompt).toContain(FILE_ONLY_COVERAGE);
    expect(prompt).not.toContain(CLOSE_GAP);
  });

  it("tells a reader with the files on disk and by path but no diff tool to report what it could not read", () => {
    const prompt = truncatedPrompt({
      filesOnDisk: true,
      readsRepoByPath: true,
      mcpTools: false,
    });
    expect(prompt).toContain(FILE_ONLY_COVERAGE);
    expect(prompt).not.toContain(CLOSE_GAP);
  });

  it("points a local MCP reader with a range at diff_refs with base and head", () => {
    const note = truncationNote(
      truncatedPrompt({
        filesOnDisk: false,
        mcpTools: true,
        diffRange: { from: FORK, to: HEAD },
      }),
    );
    expect(note).toContain(
      `Pull each file the prompt cut or left out with the \`diff_refs\` tool (base \`${FORK}\`, head \`${HEAD}\`), passing its path, to review the rest of the changes.`,
    );
    expect(note).toContain(CLOSE_GAP);
    expect(note).not.toContain("pull_request_diff");
  });

  it("points a local HTTP reader with a range at diff_refs with from and to", () => {
    const note = truncationNote(
      truncatedPrompt({
        filesOnDisk: false,
        mcpTools: false,
        httpTools: true,
        diffRange: { from: FORK, to: HEAD },
      }),
    );
    expect(note).toContain(
      `Pull each file the prompt cut or left out with the \`diff_refs\` tool (from \`${FORK}\`, to \`${HEAD}\`), passing its path, to review the rest of the changes.`,
    );
    expect(note).toContain(CLOSE_GAP);
    expect(note).not.toContain("pull_request_diff");
  });

  it("points a working-directory reader with a range at diff_refs after its files", () => {
    const note = truncationNote(
      truncatedPrompt({
        filesOnDisk: true,
        mcpTools: true,
        diffRange: { from: FORK, to: HEAD },
      }),
    );
    expect(note).toContain(
      `Read the omitted or clipped files directly in your working directory and/or pull each file the prompt cut or left out with the \`diff_refs\` tool (base \`${FORK}\`, head \`${HEAD}\`), passing its path to review the rest of the changes.`,
    );
    expect(note).toContain(CLOSE_GAP);
  });

  it.each([
    ["MCP", { mcpTools: true }],
    ["HTTP", { mcpTools: false, httpTools: true }],
  ])(
    "has a local %s reader without a fork point read files at the head and report",
    (_kind, tools) => {
      const note = truncationNote(
        truncatedPrompt({
          filesOnDisk: false,
          ...tools,
          diffRange: { to: HEAD },
        }),
      );
      expect(note).toContain(
        `Read the omitted or clipped files with the \`read_file\` tool, passing \`ref\` \`${HEAD}\`, to review the changes in full.`,
      );
      expect(note).toContain(FILE_ONLY_COVERAGE);
      expect(note).not.toContain("diff_refs");
      expect(note).not.toContain("pull_request_diff");
    },
  );

  it("has a tool-only reader that knows no rev pass the ref under review", () => {
    const note = truncationNote(
      truncatedPrompt({ filesOnDisk: false, mcpTools: true }),
    );
    expect(note).toContain(
      "Read the omitted or clipped files with the `read_file` tool, passing the `ref` under review, to review the changes in full.",
    );
    expect(note).toContain(FILE_ONLY_COVERAGE);
    expect(note).not.toContain("diff_refs");
    expect(note).not.toContain("pull_request_diff");
  });

  // The note's goal words describe the reader's aim, not the tool's output, so
  // the check is for the words qualifying a diff.
  it("never calls a local reader's diff_refs output whole, full or complete", () => {
    let checked = 0;
    for (const tools of [
      { mcpTools: true },
      { mcpTools: false, httpTools: true },
    ]) {
      const { system, prompt } = truncatedRun({
        filesOnDisk: false,
        ...tools,
        diffRange: { from: FORK, to: HEAD },
      });
      for (const text of [system, prompt]) {
        for (const sentence of text.split(/(?<=[.;])\s/)) {
          if (!sentence.includes(FORK)) continue;
          expect(sentence).toContain("diff_refs");
          expect(sentence).not.toMatch(/\b(whole|full|complete) diff\b/i);
          checked++;
        }
      }
    }
    // The truncation note and the tool clause, for each tool kind.
    expect(checked).toBe(4);
  });

  it("names a local reader's range in the tool clause", () => {
    expect(
      truncatedRun({
        filesOnDisk: false,
        mcpTools: true,
        diffRange: { from: FORK, to: HEAD },
      }).system,
    ).toContain(
      `rely on \`read_file\`, \`blame\`, \`log\`, and \`diff_refs\` instead; \`diff_refs\` with base \`${FORK}\`, head \`${HEAD}\` returns this review's diff up to the tool's size cap; pass \`path\` for one changed file's part of it, up to the same cap.`,
    );
    expect(
      truncatedRun({
        filesOnDisk: false,
        mcpTools: false,
        httpTools: true,
        diffRange: { from: FORK, to: HEAD },
      }).system,
    ).toContain(
      `read the head commit's files and history directly; \`diff_refs\` with from \`${FORK}\`, to \`${HEAD}\` returns this review's diff up to the tool's size cap; pass \`path\` for one changed file's part of it, up to the same cap.`,
    );
  });

  it("keeps pull_request_diff for a numbered HTTP reader", () => {
    const note = truncationNote(
      truncatedPrompt({
        filesOnDisk: false,
        mcpTools: false,
        httpTools: true,
        prNumber: "7",
      }),
    );
    expect(note).toContain(
      "Pull each file the prompt cut or left out with the `pull_request_diff` tool, passing its path (`get_pull_request` lists the changed files), to review the rest of the changes.",
    );
    expect(note).toContain(CLOSE_GAP);
    expect(note).not.toContain("diff_refs");
  });
});

const FORGE_CUT =
  " The diff GitDesktop read for this pull request may itself have been cut at its read limit, so a file past that point has its changes in neither this prompt nor `pull_request_diff`: read it with `read_file` where it still exists, and name the files you could not cover.";

/** A diff over every review budget, so the prompt cuts it by itself. */
const OVER_BUDGET = `diff --git a/f b/f\n${"+x\n".repeat(200_000)}`;

describe("a numbered pull request's diff cut at the forge read limit", () => {
  const numbered = [
    ["MCP", { filesOnDisk: false, mcpTools: true, prNumber: "7" }],
    [
      "HTTP",
      { filesOnDisk: false, mcpTools: false, httpTools: true, prNumber: "7" },
    ],
    ["files-on-disk", { filesOnDisk: true, mcpTools: true, prNumber: "7" }],
  ] as const;

  it.each(numbered)(
    "tells the %s reader that pull_request_diff holds no file past the cut",
    (_, agentic) => {
      const note = truncationNote(truncatedPrompt(agentic));
      expect(note).toContain(`${CLOSE_GAP}${FORGE_CUT}]`);
    },
  );

  it.each(numbered)(
    "leaves it out for the %s reader when only the prompt budget cut the diff",
    (_, agentic) => {
      const note = truncationNote(
        truncatedRun(agentic, { diffText: OVER_BUDGET, diffTruncated: false })
          .prompt,
      );
      expect(note).toContain(`${CLOSE_GAP}]`);
      expect(note).not.toContain(FORGE_CUT);
    },
  );

  it("leaves it out for a local diff_refs reader", () => {
    const note = truncationNote(
      truncatedPrompt({
        filesOnDisk: false,
        mcpTools: true,
        diffRange: { from: FORK, to: HEAD },
      }),
    );
    expect(note).toContain(`${CLOSE_GAP}]`);
    expect(note).not.toContain(FORGE_CUT);
  });
});

describe("a review's pull_request_diff tool line", () => {
  it.each([
    ["MCP", { filesOnDisk: true, mcpTools: true, prNumber: "7" }],
    [
      "HTTP",
      { filesOnDisk: false, mcpTools: false, httpTools: true, prNumber: "7" },
    ],
  ] as const)("says the %s tool's diff is capped too", (_, agentic) => {
    const { system } = truncatedRun(agentic);
    expect(system).toContain(PR_DIFF_GLOSS);
    expect(system).not.toContain("FULL diff");
  });
});
