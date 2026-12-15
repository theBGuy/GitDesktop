// No component test exercises the opener through App's real command palette.
// app-cycle-theme.test.tsx mounts App with a stubbed palette. This scan
// pins App.tsx's opener wiring. The callback registered through
// `useHotkeyAction("command-palette", …)` assigns
// `paletteOpenerRef.current` from `readPaletteOpener()` (the helper the palette's
// tests exercise) once, as a direct statement of the callback's block that no
// condition governs, ahead of `setPaletteOpen(true)`; that read is the only
// assignment of `paletteOpenerRef.current` in the whole file (code only), so no
// effect or handler elsewhere clears or replaces the captured opener; and the
// one `<CommandPalette>` element passes that same ref as `openerRef`.
// Not covered: what the helper reads (src/test/command-palette-focus-return.test.tsx),
// a registration whose action id isn't a plain string literal, a callback passed
// by name rather than written inline, and writes through an alias of the ref.
// The whole-file count includes a helper in App.tsx that writes directly to
// `paletteOpenerRef.current`. It misses writes through a differently named
// parameter or alias, writes outside App.tsx and bracket-access writes
// (`paletteOpenerRef["current"] = null`). Moving the only read or the only
// `setPaletteOpen(true)` into a helper outside the registration fails closed,
// each costing one edit here. The open check ignores nesting, so an inline
// helper containing `setPaletteOpen(true)` after the read passes even if
// never called. The scan also misses an early `return` ahead of the read
// that opens the palette by another expression
// (`return setPaletteOpen(!paletteOpen);`): the read stays a direct statement
// and a later `setPaletteOpen(true)` still follows it, so the pin passes.
// The callback reader takes the first `=> {` block in the registration.
// `() => () => { paletteOpenerRef.current = readPaletteOpener();
// setPaletteOpen(true); }` passes, but the callback only returns a
// function. The palette never opens.
//
// The registration scan reads the raw argument, so a comment before the
// action literal hides a second registration and the pin passes
// (`useHotkeyAction(/* show */ "command-palette", …)`).
// The count requires a double-quoted literal followed by optional whitespace
// and a comma. A single-quoted literal (`useHotkeyAction('command-palette', …)`)
// or a comment between the literal and the comma escapes the count.
// It also misses an optional call (`useHotkeyAction?.("command-palette", …)`).
// The registration count also misses a call with a parenthesized hook callee
// (`(useHotkeyAction)("command-palette", ...)`).
// It also misses a non-null assertion on the hook callee
// (`useHotkeyAction!("command-palette", ...)`).
// The assignment and prop checks match the spelling of `paletteOpenerRef`
// without resolving its binding, so a local declaration in the callback
// passes (`const paletteOpenerRef = { current: … }`).
// The scan matches `readPaletteOpener` by name without resolving it to
// the imported helper. The action can declare a local helper before the
// assignment and still pass (`const readPaletteOpener = () => null`).
//
// The whole-file assignment count also misses a destructuring assignment
// targeting `paletteOpenerRef.current` (`[paletteOpenerRef.current] = [null]`)
// and a parenthesized target (`(paletteOpenerRef.current) = null`).
// Parentheses around just the receiver (`(paletteOpenerRef).current = null`)
// also escape the count.
// It also misses a member target in a for-of loop
// (`for (paletteOpenerRef.current of [null]) {}`).
// A mutation through `Object.assign(paletteOpenerRef, { current: null })`
// escapes the assignment count.
// So does `Reflect.set(paletteOpenerRef, "current", null)`, and so does
// `Object.defineProperty(paletteOpenerRef, "current", { value: null })`.
// The assignment count also misses writes that define the property with
// `Reflect.defineProperty(paletteOpenerRef, "current", { value: null })` or
// `Object.defineProperties(paletteOpenerRef, { current: { value: null } })`.
// The assignment count also misses deletion of the property through
// `Reflect.deleteProperty(paletteOpenerRef, "current")`.
// The assignment count cannot see React assign the ref through
// `useImperativeHandle(paletteOpenerRef, ...)`.
// The count also misses a type assertion on the ref receiver
// (`(paletteOpenerRef as { current: PaletteOpener | null }).current = null`).
// Both assignment checks miss a space before the dot
// (`paletteOpenerRef .current = null`), whitespace or a comment after the dot
// (`paletteOpenerRef./* clear */current = null`), and a non-null assertion
// (`paletteOpenerRef.current! = ...`).
//
// The prop check misses a later JSX spread that overrides `openerRef` after
// `openerRef={paletteOpenerRef}`. It reads the whole opening tag, so
// `openerRef={paletteOpenerRef}` nested in another prop's JSX value passes
// even when the palette's own `openerRef` points elsewhere.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  CLOSE as BRACKET_CLOSE,
  OPEN as BRACKET_OPEN,
  maskNonCode,
  matchBrace,
  tagEnd,
} from "./lib/ts-mask.mjs";

const APP = new URL("../src/App.tsx", import.meta.url);

function wiringProblems(text) {
  const raw = text.replace(/\r\n/g, "\n");
  const masked = maskNonCode(raw, true);
  const problems = [];

  const calls = [];
  for (const m of masked.matchAll(/\buseHotkeyAction\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    if (!/^\(\s*"command-palette"\s*,/.test(raw.slice(open))) continue;
    const close = matchBrace(masked, open);
    calls.push(close < 0 ? null : masked.slice(open, close + 1));
  }
  if (calls.length !== 1)
    problems.push(
      `App.tsx: ${calls.length} useHotkeyAction("command-palette") registrations, not one`,
    );
  else if (calls[0] === null)
    problems.push('App.tsx: the "command-palette" registration never closes');
  else {
    const call = calls[0];
    const assigns = [...call.matchAll(/\bpaletteOpenerRef\.current\s*=(?!=)/g)];
    const fromHelper =
      /\bpaletteOpenerRef\.current\s*=\s*readPaletteOpener\(\s*\)\s*;/.exec(
        call,
      );
    const opens = /\bsetPaletteOpen\(\s*true\s*\)/.exec(call);
    const arrow = /=>\s*\{/.exec(call);
    if (assigns.length !== 1 || fromHelper === null)
      problems.push(
        "App.tsx: the palette action doesn't assign paletteOpenerRef.current once, from readPaletteOpener()",
      );
    else if (
      arrow === null ||
      !directStatementOf(
        call,
        arrow.index + arrow[0].length - 1,
        fromHelper.index,
      )
    )
      problems.push(
        "App.tsx: the opener read isn't a direct, unconditional statement of the palette action's callback",
      );
    if (opens === null)
      problems.push(
        "App.tsx: the palette action never calls setPaletteOpen(true)",
      );
    else if (fromHelper !== null && fromHelper.index > opens.index)
      problems.push(
        "App.tsx: the palette action opens the palette before it reads the opener",
      );
  }

  const fileAssigns = [
    ...masked.matchAll(
      /\bpaletteOpenerRef\.current\s*(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])?=(?!=)/g,
    ),
  ];
  if (fileAssigns.length !== 1)
    problems.push(
      `App.tsx: ${fileAssigns.length} assignments of paletteOpenerRef.current in the file, not only the palette action's read`,
    );

  const tags = [...masked.matchAll(/<CommandPalette(?![\w$.])/g)];
  if (tags.length !== 1)
    problems.push(`App.tsx: ${tags.length} <CommandPalette> elements, not one`);
  else {
    const end = tagEnd(masked, tags[0].index);
    const tag = end < 0 ? "" : masked.slice(tags[0].index, end + 1);
    if (!/\sopenerRef=\{\s*paletteOpenerRef\s*\}/.test(tag))
      problems.push(
        "App.tsx: <CommandPalette> isn't passed openerRef={paletteOpenerRef}",
      );
  }
  return problems;
}

/** Whether the statement at `at` sits directly in the block opening at `open`
 *  in masked text: at bracket depth 0 there, and after a statement end or the
 *  block's brace, so no condition (`if (x) …`, `else …`) governs it. */
function directStatementOf(masked, open, at) {
  const close = matchBrace(masked, open);
  if (close === -1 || at < open || at > close) return false;
  let depth = 0;
  for (let i = open + 1; i < at; i++) {
    if (BRACKET_OPEN.has(masked[i])) depth++;
    else if (BRACKET_CLOSE.has(masked[i])) depth--;
  }
  return depth === 0 && /[;{}]$/.test(masked.slice(open, at).trimEnd());
}

const real = readFileSync(APP, "utf8").replace(/\r\n/g, "\n");

test("App reads the palette's opener through the helper and hands it over", () => {
  assert.deepEqual(wiringProblems(real), []);
});

// NEGATIVE CONTROLS, each a mutation of the real file's text in memory.
const mutate = (from, to) => {
  assert.equal(real.split(from).length - 1, 1, from);
  return real.split(from).join(to);
};
const READ = "      paletteOpenerRef.current = readPaletteOpener();\n";
const OPEN = "      setPaletteOpen(true);\n";

test("each wiring loss fails the pin", () => {
  for (const [name, mutant, expected] of [
    [
      "the ref assigned null",
      mutate(READ, "      paletteOpenerRef.current = null;\n"),
      /doesn't assign paletteOpenerRef\.current once, from readPaletteOpener/,
    ],
    [
      "the read removed",
      mutate(READ, ""),
      /doesn't assign paletteOpenerRef\.current once/,
    ],
    [
      "the ref cleared after the read",
      mutate(READ, `${READ}      paletteOpenerRef.current = null;\n`),
      /doesn't assign paletteOpenerRef\.current once/,
    ],
    [
      "the read put under a condition",
      mutate(
        READ,
        `      if (document.activeElement instanceof HTMLElement)\n${READ}`,
      ),
      /opener read isn't a direct, unconditional statement/,
    ],
    [
      "the read moved after the open",
      mutate(`${READ}${OPEN}`, `${OPEN}${READ}`),
      /opens the palette before it reads the opener/,
    ],
    [
      "the read commented out",
      mutate(READ, `      // ${READ.trimStart()}`),
      /doesn't assign paletteOpenerRef\.current once/,
    ],
    [
      "an effect clearing the ref on every palette flip",
      mutate(
        "  const paletteOpenerRef = useRef<PaletteOpener | null>(null);\n",
        "  const paletteOpenerRef = useRef<PaletteOpener | null>(null);\n  useEffect(() => {\n    paletteOpenerRef.current = null;\n  }, [paletteOpen]);\n",
      ),
      /2 assignments of paletteOpenerRef\.current in the file/,
    ],
    [
      "a different ref passed",
      mutate(
        "openerRef={paletteOpenerRef}",
        "openerRef={useRef<PaletteOpener | null>(null)}",
      ),
      /isn't passed openerRef=\{paletteOpenerRef\}/,
    ],
    [
      "the ref not passed",
      mutate("        openerRef={paletteOpenerRef}\n", ""),
      /isn't passed openerRef=\{paletteOpenerRef\}/,
    ],
    [
      "the registration renamed",
      mutate(
        '    "command-palette",\n    () => {',
        '    "palette",\n    () => {',
      ),
      /0 useHotkeyAction\("command-palette"\) registrations/,
    ],
  ]) {
    const problems = wiringProblems(mutant);
    assert.ok(
      problems.some((p) => expected.test(p)),
      `${name}: ${JSON.stringify(problems)}`,
    );
  }
});
