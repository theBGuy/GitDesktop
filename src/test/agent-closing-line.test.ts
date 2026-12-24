import { describe, expect, it } from "vitest";
import { withoutClosing } from "@/features/agent/conversation/closing-line";

const FENCE = "```";

describe("the closing line of a goal's answer", () => {
  // The same lines the engine reads, and those it doesn't.
  it.each([
    "GOAL MET",
    "goal met",
    "GOAL MET.",
    "**GOAL MET**",
    "> GOAL MET",
    "_Goal met._",
    "GOAL MET\n\n  \n",
    "GOAL NOT MET: two tests fail",
    "**GOAL NOT MET:** two tests fail",
    "**Goal not met: `a` fails**",
    "GOAL NOT MET",
    "GOAL NOT MET:",
    "GOAL NOT MET.",
    "GOAL BLOCKED: a key for the shop",
    `${FENCE}\nGOAL MET\n${FENCE}`,
  ])("goes: %j", (line) => {
    expect(withoutClosing(line)).toBe("");
    expect(withoutClosing(`It works.\n\n${line}`)).toBe("It works.");
    expect(withoutClosing(`It works.\r\n${line}\r\n`)).toBe("It works.");
  });

  it.each([
    "GOAL MET\nI also cleaned up.",
    "The line will say GOAL MET",
    "GOAL METRICS",
    "GOAL MET? Not yet.",
    "GOAL MET: almost",
    "GOAL BLOCKEDNESS",
    "",
  ])("stays: %j", (text) => expect(withoutClosing(text)).toBe(text));

  it("leaves the code block before it closed", () => {
    const code = `${FENCE}js\nrun()\n${FENCE}`;
    expect(withoutClosing(`${code}\n\nGOAL MET`)).toBe(code);
    expect(withoutClosing(`${code}\n${FENCE}text\nGOAL MET\n${FENCE}`)).toBe(
      code,
    );
  });
});
