import { describe, expect, it } from "vitest";
import { buildConflictPrompt } from "@/lib/ai/conflict-prompt";
import { buildDebugPrompt } from "@/lib/ai/prompt";

describe("the debug prompt's log block", () => {
  it.each([
    ["no backticks", "one\ntwo", "```"],
    ["shorter backtick runs", "use `npm ci` or ``x``", "```"],
    ["a three-backtick line", "one\n```\ntwo", "````"],
    ["a four-backtick line", "one\n````\ntwo\n```\nthree", "`````"],
    ["a longer run after a shorter", "one\n```\ntwo\n````\nthree", "`````"],
  ])("holds a log with %s whole", (_, logs, fence) => {
    const { prompt } = buildDebugPrompt({
      workflowName: "CI",
      jobName: "build",
      conclusion: "failure",
      failedSteps: [],
      logs,
    });
    expect(prompt).toBe(
      [
        "Workflow: CI",
        "Job: build",
        "Result: failure",
        `## Logs\n${fence}\n${logs}\n${fence}`,
        "Diagnose this failure and explain how to fix it.",
      ].join("\n\n"),
    );
  });
});

describe("the conflict prompt's file blocks", () => {
  it("holds each version whole, whatever fences it has", () => {
    const markdown = (side: string) => `# ${side}\n\`\`\`js\nx\n\`\`\`\nend\n`;
    const { prompt } = buildConflictPrompt({
      path: "README.md",
      sides: {
        working: markdown("working"),
        ours: markdown("ours"),
        theirs: markdown("theirs"),
        base: "plain\n",
        aiIgnored: { ignored: false, unreadable: false },
        workingExists: true,
        workingUndecodable: false,
        undecodable: false,
        workingHash: "h1",
        workingMatchesSurvivor: null,
      },
      repoInstructions: null,
      globalInstructions: "",
    });
    expect(prompt).toBe(
      [
        "Resolve the merge conflict in `README.md`.",
        `## Conflicted file (working tree)\n\`\`\`\`\n${markdown("working")}\n\`\`\`\``,
        `## OURS — current branch / HEAD side\n\`\`\`\`\n${markdown("ours")}\n\`\`\`\``,
        `## THEIRS — incoming side\n\`\`\`\`\n${markdown("theirs")}\n\`\`\`\``,
        "## BASE — common ancestor\n```\nplain\n\n```",
        "Output the fully merged file contents in a single fenced code block.",
      ].join("\n\n"),
    );
  });
});
