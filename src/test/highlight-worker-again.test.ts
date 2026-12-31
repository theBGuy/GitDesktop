import { expect, it } from "vitest";
import { handle } from "@/features/diff/highlight-worker";
import {
  djb2,
  type HighlightWorkRequest,
} from "@/features/diff/highlight-worker-shared";

// The main thread finds a side's tree by the hash of its text, so a side left
// out of an answer is drawn without colors.
const hashes = async (req: HighlightWorkRequest) => {
  const sides = (await handle(req))?.sides ?? [];
  for (const { ast } of sides) {
    expect(JSON.stringify(ast)).toContain("--gd-syn-keyword");
  }
  return sides.map((s) => s.rawHash);
};

it.each([
  ["tsx", "export const Row = () => <p>one</p>;"],
  ["rust", "pub fn row() -> u32 { 1 }"],
])(
  "answers with both sides each time a %s diff is asked for",
  async (lang, line) => {
    const old = `${line}\n`;
    const now = `${line} // now\n`;
    const req: HighlightWorkRequest = {
      id: 1,
      filePath: `row.${lang}`,
      lang,
      hunkText: `--- a/row\n+++ b/row\n@@ -1,1 +1,1 @@\n-${line}\n+${line} // now\n`,
      content: { old, new: now },
      tmGrammar: null,
    };
    for (let time = 0; time < 3; time++) {
      expect(await hashes(req), `request ${time + 1}`).toEqual([
        djb2(old),
        djb2(now),
      ]);
    }
    // Only the new side is a text the worker hasn't seen.
    const edited = `${now}// more\n`;
    expect(await hashes({ ...req, content: { old, new: edited } })).toEqual([
      djb2(old),
      djb2(edited),
    ]);
  },
);
