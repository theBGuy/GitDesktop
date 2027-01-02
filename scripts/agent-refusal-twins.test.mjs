// Two sentences that refuse a write to an agent session's branch are spelled
// twice: by the engine (`refuse_changed` in worktree.rs, `new_name` in life.rs)
// and by the page (words/branch.ts), which says them where it is certain of the
// refusal before it asks. This pins them word for word. When each is said is
// each side's own test. Fails closed on a shape it can't read.
// Runs in CI's installless guards job: Node built-ins only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );
const WORDS = read("src/features/agent/words/branch.ts");

/** Capture 1 of `pattern`'s one match in `source`, its `placeholder` as `<branch>`. */
function sentence(source, pattern, placeholder) {
  const found = [...source.matchAll(pattern)];
  if (found.length !== 1) throw new Error(`${found.length} of ${pattern}`);
  const text = found[0][1];
  if (text.includes("\\")) throw new Error(`an escape in ${text}`);
  return placeholder ? text.replace(placeholder, () => "<branch>") : text;
}

const TWINS = [
  {
    name: "the commits aren't those that were shown",
    rust: read("src-tauri/src/git/worktree.rs"),
    inRust:
      /\nasync fn refuse_changed\((?:(?!\n\}\n)[\s\S])*?message: "([^"]*)"/g,
    inPage: /export const JOIN_CHANGED =\s*"([^"]*)";/g,
    words: "changed since you opened this",
  },
  {
    name: "the branch has a name",
    rust: read("src-tauri/src/live/manager/life.rs"),
    inRust:
      /\n {4}async fn new_name\((?:(?!\n {4}\}\n)[\s\S])*?AppError::Command\(format!\(\s*"([^"]*)"/g,
    rustHole: "{old}",
    inPage: /export const HAS_NAME = \(branch: string\) =>\s*`([^`]*)`;/g,
    pageHole: "${branch}",
    words: "already has a name",
  },
];

for (const { name, rust, inRust, rustHole, inPage, pageHole, words } of TWINS)
  test(`the page refuses in the engine's sentence: ${name}`, () => {
    const engine = sentence(rust, inRust, rustHole);
    assert.equal(sentence(WORDS, inPage, pageHole), engine);
    assert.ok(engine.includes(words));
    // Either side changed on its own fails (in-memory mutation).
    const other = (source) => source.replaceAll(words, "is different");
    assert.notEqual(sentence(other(WORDS), inPage, pageHole), engine);
    assert.notEqual(sentence(other(rust), inRust, rustHole), engine);
    // So does a sentence that is no longer where this looks.
    assert.throws(() => sentence("", inPage, pageHole), /^Error: 0 of /);
  });
