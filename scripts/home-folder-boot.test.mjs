// Pins the boot read of the home folder: main.tsx calls `loadHomeFolder()` as a
// statement of the module itself, ahead of the first render. Without it nothing
// fails: AI text just spells the user's home folder out. The scan must pass the
// real source and go red under every mutation listed with it. What the call does
// is covered by src/test/own-folders.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { maskNonCode } from "./lib/ts-mask.mjs";

const MAIN = readFileSync(
  new URL("../src/main.tsx", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");
const CALL = "void loadHomeFolder();";

/** Problems with main.tsx's home folder read, `[]` when pinned. */
function homeFolderRead(text) {
  // Masked, so a commented-out call can't count.
  const masked = maskNonCode(text, true);
  const call = /^(?:void\s+)?loadHomeFolder\(\s*\)/m.exec(masked);
  if (!call) return ["no statement calls loadHomeFolder()"];
  const problems = [];
  const before = masked.slice(0, call.index);
  if (before.split("{").length !== before.split("}").length)
    problems.push("the call isn't at the module's top level");
  // An arrow function's `=>` or an `if (…)` on a line before takes the call.
  else if (!/[;}]$/.test(before.trimEnd()))
    problems.push("the call belongs to the statement before it");
  if (/\bcreateRoot\s*\(/.test(before))
    problems.push("the call comes after the first render");
  if (!/\bimport\s*\{\s*loadHomeFolder\s*\}\s*from\s/.test(masked))
    problems.push("loadHomeFolder isn't imported");
  return problems;
}

test("the app reads the home folder at start", () => {
  assert.deepEqual(homeFolderRead(MAIN), []);
  const mutations = [
    // (a) the call deleted, or left as a comment.
    [(t) => t.replace(CALL, ""), "no statement calls loadHomeFolder()"],
    [
      (t) => t.replace(CALL, `// ${CALL}`),
      "no statement calls loadHomeFolder()",
    ],
    // (b) the call moved into a function nothing runs at start.
    [
      (t) => t.replace(CALL, `function later() {\n${CALL}\n}`),
      "the call isn't at the module's top level",
    ],
    [
      (t) => t.replace(CALL, `const later = () =>\n${CALL}`),
      "the call belongs to the statement before it",
    ],
    // (c) the call left to a condition.
    [
      (t) => t.replace(CALL, `if (import.meta.env.DEV)\n${CALL}`),
      "the call belongs to the statement before it",
    ],
    // (d) the call moved behind the render.
    [
      (t) => `${t.replace(CALL, "")}\n${CALL}\n`,
      "the call comes after the first render",
    ],
  ];
  for (const [mutate, problem] of mutations) {
    const mutant = mutate(MAIN);
    assert.notEqual(mutant, MAIN, "the mutation didn't apply");
    assert.deepEqual(homeFolderRead(mutant), [problem]);
  }
});
