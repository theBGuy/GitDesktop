// Pins the one keyboard-menu opener: a surface that opens a context menu from
// the Menu key or Shift+F10 calls `openContextMenuFromKey` (src/lib/context-menu.ts),
// the only place that builds the synthetic `contextmenu` Base UI anchors from.
// A second hand-built copy drifts from it (its event init, its anchor inset).
//
// CONTRACT. It reads raw .ts and .tsx source under src/, src/test/ excluded
// (test fixtures send their own events), and runs nothing. A file counts each
// match of `new MouseEvent("contextmenu"` or `new PointerEvent("contextmenu"`,
// bare or read off `window.`, `globalThis.` or `self.` (any matching quote
// pair, whitespace allowed, before `(` too, and block or line comments between
// `(` and the literal), matches inside comments included, and the whole corpus
// must hold exactly one, in src/lib/context-menu.ts. It fails closed when it
// read fewer than MIN_FILES files or could not read one. Those are the
// spellings it covers, and no other is chased. Out of its sight: a
// constructor reached under another name (an alias, a destructured binding,
// another receiver), an event name that is not a literal at the call (a
// constant, a computed string), and `dispatchEvent` of an event built elsewhere.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOME = "src/lib/context-menu.ts";
const MIN_FILES = 500;
const OPENER =
  /new\s+(?:(?:window|globalThis|self)\s*\.\s*)?(?:Mouse|Pointer)Event\s*\(\s*(?:(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)\s*)*(["'`])contextmenu\1/g;

/** Every .ts / .tsx file under src/ but src/test/, repo-relative with "/". */
function corpus() {
  const files = {};
  for (const entry of readdirSync(join(ROOT, "src"), { recursive: true })) {
    const rel = `src/${String(entry).split(sep).join("/")}`;
    if (rel.startsWith("src/test/") || !/\.tsx?$/.test(rel)) continue;
    files[rel] = readFileSync(join(ROOT, rel), "utf8");
  }
  return files;
}

/** The problems with a corpus: each file other than HOME that builds the
 *  event, and HOME unless it builds it exactly once. */
function problems(files) {
  const out = [];
  const count = Object.keys(files).length;
  if (count < MIN_FILES)
    out.push(`read ${count} files under src/, fewer than ${MIN_FILES}`);
  for (const [rel, text] of Object.entries(files)) {
    if (typeof text !== "string") {
      out.push(`${rel}: unreadable`);
      continue;
    }
    const hits = text.match(OPENER)?.length ?? 0;
    if (rel === HOME) {
      if (hits !== 1)
        out.push(
          `${HOME}: builds the keyboard contextmenu ${hits} times, not once`,
        );
    } else if (hits > 0) {
      out.push(
        `${rel}: builds a contextmenu event by hand; call openContextMenuFromKey (${HOME})`,
      );
    }
  }
  if (!(HOME in files)) out.push(`${HOME}: not found`);
  return out;
}

const files = corpus();

test("the keyboard contextmenu is built once, in the shared opener", () => {
  assert.deepEqual(problems(files), []);
});

test("mutant: a second copy in another file is reported", () => {
  const rel = "src/features/repo-tabs/RepoTabStrip.tsx";
  assert.ok(rel in files, `${rel} is in the corpus`);
  const mutant = {
    ...files,
    [rel]: `${files[rel]}\nnew window.MouseEvent( 'contextmenu', {});\n`,
  };
  assert.deepEqual(problems(mutant), [
    `${rel}: builds a contextmenu event by hand; call openContextMenuFromKey (${HOME})`,
  ]);
});

test("mutant: each spelling the scan widens to is reported elsewhere", () => {
  const rel = "src/features/repo-tabs/RepoTabStrip.tsx";
  for (const copy of [
    'new PointerEvent("contextmenu", {});',
    "new globalThis.MouseEvent('contextmenu', {});",
    'new self.PointerEvent("contextmenu", {});',
    'new MouseEvent ("contextmenu", {});',
    'new MouseEvent(/* menu */ "contextmenu", {});',
    'new MouseEvent( // menu\n  "contextmenu", {});',
  ]) {
    const mutant = { ...files, [rel]: `${files[rel]}\n${copy}\n` };
    assert.deepEqual(
      problems(mutant),
      [
        `${rel}: builds a contextmenu event by hand; call openContextMenuFromKey (${HOME})`,
      ],
      copy,
    );
  }
});

test("mutant: an event name that only starts with contextmenu is not counted", () => {
  const rel = "src/features/repo-tabs/RepoTabStrip.tsx";
  const mutant = {
    ...files,
    [rel]: `${files[rel]}\nnew MouseEvent("contextmenu-like", {});\n`,
  };
  assert.deepEqual(problems(mutant), []);
});

test("mutant: the helper's own copy removed is reported", () => {
  const mutant = {
    ...files,
    [HOME]: files[HOME].replace(OPENER, 'new window.Event("contextmenu'),
  };
  assert.deepEqual(problems(mutant), [
    `${HOME}: builds the keyboard contextmenu 0 times, not once`,
  ]);
});

test("mutant: a second copy in the helper's own file is reported", () => {
  const mutant = {
    ...files,
    [HOME]: `${files[HOME]}\nnew MouseEvent("contextmenu");\n`,
  };
  assert.deepEqual(problems(mutant), [
    `${HOME}: builds the keyboard contextmenu 2 times, not once`,
  ]);
});

test("fails closed on a small or unreadable corpus", () => {
  assert.deepEqual(problems({ [HOME]: files[HOME] }), [
    `read 1 files under src/, fewer than ${MIN_FILES}`,
  ]);
  const unreadable = { ...files, "src/x.ts": undefined };
  assert.deepEqual(problems(unreadable), ["src/x.ts: unreadable"]);
  const homeless = { ...files };
  delete homeless[HOME];
  assert.deepEqual(problems(homeless), [`${HOME}: not found`]);
});
