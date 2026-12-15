// app-cycle-theme.test.tsx mounts App with the real theme follower and a
// mocked `commitTheme`. This scan pins the call's count and position in App.tsx.
// App calls `useThemeFollowsSettings()` exactly once, directly in its own body
// and ahead of its first early return, so every window applies the theme its
// settings cache holds, including the first theme its settings query supplies,
// whatever screen it shows. The boot read in main.tsx applies its own theme.
// Not covered: what the hook does (src/test/settings-patch-owned-fields.test.tsx),
// an early return spelled other than as an `if` statement in App's own body,
// one in an `else` branch ahead of the call, and an unbraced `if (…)`, `for` or
// `while` statement directly above the call or a short-circuit or conditional
// expression (`repoPath &&`, `repoPath ? undefined :`) on the line above it,
// any of which makes it conditional, nor an expression-bodied arrow there
// (`const f = () =>`), which makes it a deferred body: the pin reads nesting
// depth only (braces, parentheses, brackets). Nor a second call nested beside
// the top-level one (`if (repoPath) { useThemeFollowsSettings(); }`): the
// count reads depth-0 calls only, so a sole call wrapped in parentheses or
// brackets (`(useThemeFollowsSettings());`) reads as no call and the pin fails.
// The top-level count misses an unbraced loop that repeats the one call
// (`let passes = 0; do useThemeFollowsSettings(); while (++passes < 2);`).
// The exactly-once count misses a second call with a parenthesized
// hook callee (`(useThemeFollowsSettings)();`).
// Whitespace or a comment between the hook's name and its `(`
// reads as no call: the pin fails when that is the only call, but a second
// call so spelled beside the recognised one is not counted, and passes.
// The exactly-once count also misses an optional call
// (`useThemeFollowsSettings?.()`), a call with a non-null assertion
// (`useThemeFollowsSettings!()`) and a call through a local alias
// (`const f = useThemeFollowsSettings; f()`).
// It also misses a call through the hook's `call` or `apply` method
// (`useThemeFollowsSettings.call(undefined)`) or through `Reflect.apply`
// (`Reflect.apply(useThemeFollowsSettings, undefined, [])`).
// The count also misses a call with an empty spread argument
// (`useThemeFollowsSettings(...[])`) and a call through `bind`
// (`useThemeFollowsSettings.bind(undefined)()`).
// The early-return reader stops at the first semicolon in an unbraced
// top-level `if`. A later `return` inside a braced statement escapes the
// guard (`if (cond) try { log(); return null; } finally { ... }`).
// The App-body readers mirror app-nav-history-wiring.test.mjs, so
// a reshape of App's head fails both.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { maskNonCode, matchBrace } from "./lib/ts-mask.mjs";

const APP = new URL("../src/App.tsx", import.meta.url);

/** App's body in masked text: the offsets just inside its braces. */
function appBody(masked) {
  const head = /\bfunction App\s*\(\s*\)\s*\{/.exec(masked);
  if (head === null) return null;
  const open = head.index + head[0].length - 1;
  const close = matchBrace(masked, open);
  return close < 0 ? null : { from: open + 1, to: close };
}

/** Offsets of each match of `re` that sits directly in App's body, at no nesting. */
function topLevel(masked, body, re) {
  const found = [];
  let depth = 0;
  for (let i = body.from; i < body.to; i++) {
    const c = masked[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0) {
      re.lastIndex = i;
      const m = re.exec(masked);
      if (m !== null && m.index === i) found.push(i);
    }
  }
  return found;
}

/** Offset of App's first top-level `if` whose statement holds a `return`. */
function firstEarlyReturn(masked, body) {
  for (const at of topLevel(masked, body, /\bif\s*\(/y)) {
    const condOpen = masked.indexOf("(", at);
    const condClose = matchBrace(masked, condOpen);
    let i = condClose + 1;
    while (/\s/.test(masked[i])) i++;
    const end =
      masked[i] === "{" ? matchBrace(masked, i) : masked.indexOf(";", i);
    if (/\breturn\b/.test(masked.slice(i, end))) return at;
  }
  return body.to;
}

function followerProblems(text) {
  const masked = maskNonCode(text.replace(/\r\n/g, "\n"), true);
  const body = appBody(masked);
  if (body === null) return ["App.tsx: no readable `function App() { … }`"];
  const calls = topLevel(masked, body, /\buseThemeFollowsSettings\(\s*\)/y);
  if (calls.length !== 1)
    return [
      `App.tsx: App's body calls useThemeFollowsSettings() ${calls.length} times, not once`,
    ];
  if (calls[0] > firstEarlyReturn(masked, body))
    return [
      "App.tsx: useThemeFollowsSettings() comes after App's first early return",
    ];
  return [];
}

const real = readFileSync(APP, "utf8").replace(/\r\n/g, "\n");

test("App mounts the theme follower ahead of its first early return", () => {
  assert.deepEqual(followerProblems(real), []);
});

// NEGATIVE CONTROLS, each a mutation of the real file's text in memory.
const CALL = "  useThemeFollowsSettings();\n";
const mutate = (from, to) => {
  assert.equal(real.split(from).length - 1, 1, from);
  return real.split(from).join(to);
};

test("each wiring loss fails the pin", () => {
  for (const [name, mutant, expected] of [
    [
      "the call removed",
      mutate(CALL, ""),
      /calls useThemeFollowsSettings\(\) 0 times/,
    ],
    [
      "the call commented out",
      mutate(CALL, `  // ${CALL.trimStart()}`),
      /calls useThemeFollowsSettings\(\) 0 times/,
    ],
    [
      "the call under a condition",
      mutate(CALL, `  if (repoPath) {\n  ${CALL}  }\n`),
      /calls useThemeFollowsSettings\(\) 0 times/,
    ],
    [
      "the call below an early return",
      mutate(CALL, `  if (gitInstalled.isPending) return null;\n${CALL}`),
      /useThemeFollowsSettings\(\) comes after App's first early return/,
    ],
  ]) {
    const problems = followerProblems(mutant);
    assert.ok(
      problems.some((p) => expected.test(p)),
      `${name}: ${JSON.stringify(problems)}`,
    );
  }
  assert.deepEqual(followerProblems("export const x = 1;\n"), [
    "App.tsx: no readable `function App() { … }`",
  ]);
});
