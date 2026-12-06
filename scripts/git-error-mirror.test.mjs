// Pins src/lib/git/worktree.ts's `gitError`, the frontend's prediction of the
// backend's `AppError::Git` for a failed git run, to the Rust it mirrors: the
// line-ending advisories `is_eol_warning` drops and the rejoin
// `strip_eol_warnings` does (src-tauri/src/git/runner.rs), and `git_message`'s
// trim and empty fallback (src-tauri/src/error.rs). A predicted refusal is
// compared byte for byte with the backend's, so a phrase or step changed on one
// side only must fail here: for stderr whose ends hold no character the two
// trims disagree on (JS `trim` strips U+FEFF and keeps U+0085, Rust's the
// reverse). The Rust is read as text and must keep the exact shape modelled
// below; the TS function is type-stripped and RUN against shared
// whitespace-sensitive fixtures, so a step added or dropped fails wherever it
// changes a fixture's output against those modelled shapes.
// Input this reader can't parse fails rather than passing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );

const RUNNER = read("src-tauri/src/git/runner.rs");
const ERROR = read("src-tauri/src/error.rs");
const WORKTREE = read("src/lib/git/worktree.ts");

const collapse = (s) => s.replace(/\s+/g, " ").trim();

/** The body of the column-0 Rust fn whose signature line is `signature`. */
function rustBody(source, signature) {
  const start = source.indexOf(`\n${signature} {\n`);
  if (start < 0 || source.indexOf(`\n${signature} {\n`, start + 1) >= 0)
    throw new Error(`expected one \`${signature}\``);
  const open = start + signature.length + 3;
  const end = source.indexOf("\n}\n", open);
  if (end < 0) throw new Error(`no end for \`${signature}\``);
  return source.slice(open, end);
}

/** The phrases `is_eol_warning` matches: its body must be nothing but
 *  `line.contains("…")` calls joined by `||`. */
function rustEolPhrases(runner) {
  const body = rustBody(runner, "fn is_eol_warning(line: &str) -> bool");
  const call = /line\.contains\("((?:[^"\\]|\\.)*)"\)/g;
  const phrases = [...body.matchAll(call)].map((m) => m[1]);
  const rest = body.replace(call, "").replace(/\|\|/g, "").trim();
  if (phrases.length === 0 || rest !== "")
    throw new Error(`is_eol_warning has a shape this reader can't parse`);
  if (phrases.some((p) => p.includes("\\")))
    throw new Error("is_eol_warning has an escaped phrase");
  return phrases;
}

/** The phrases the TS `EOL_WARNING` alternation matches, each plain text. */
function tsEolPhrases(ts) {
  const m = ts.match(/\nconst EOL_WARNING =\s*\/([^/\n]*)\/;\n/);
  if (!m || ts.split("\nconst EOL_WARNING =").length !== 2)
    throw new Error("expected one `const EOL_WARNING = /…/;`");
  const phrases = m[1].split("|");
  if (phrases.some((p) => p === "" || /[\\^$.*+?()[\]{}]/.test(p)))
    throw new Error("EOL_WARNING has an alternative that isn't plain text");
  return { phrases, statement: m[0].trim() };
}

/** `gitError` itself, type-stripped and bound to the module's `EOL_WARNING`;
 *  anything else it reaches for throws when it runs. */
function loadGitError(ts) {
  const signature = "\nfunction gitError(";
  const at = ts.indexOf(signature);
  if (at < 0 || ts.indexOf(signature, at + 1) >= 0)
    throw new Error("expected one `function gitError(`");
  const end = ts.indexOf("\n}\n", at);
  if (end < 0) throw new Error("no end for `gitError`");
  const js = stripTypeScriptTypes(
    `${tsEolPhrases(ts).statement}\n${ts.slice(at + 1, end + 2)}`,
  );
  return new Function(`${js}\nreturn gitError;`)();
}

/** Rust's `str::lines`: split after each `\n`, drop one `\r` before it, and a
 *  final unterminated line kept as it is (a bare trailing `\r` included). */
function rustLines(s) {
  const parts = s.split("\n");
  const tail = parts.pop();
  const lines = parts.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (tail !== "") lines.push(tail);
  return lines;
}

/** Rust's `str::trim`: the Unicode White_Space property at both ends. */
const RUST_WHITE_SPACE = new Set(
  [
    0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001,
    0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
    0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
  ].map((c) => String.fromCharCode(c)),
);
function rustTrim(s) {
  const chars = [...s];
  let a = 0;
  let b = chars.length;
  while (a < b && RUST_WHITE_SPACE.has(chars[a])) a++;
  while (b > a && RUST_WHITE_SPACE.has(chars[b - 1])) b--;
  return chars.slice(a, b).join("");
}

/** The backend's serialized `AppError::Git` for `raw`, per the Rust shapes
 *  `rustMismatch` pins before it runs this. */
function backendGitError(raw, code, phrases, fallback) {
  const stderr = rustLines(raw)
    .filter((line) => !phrases.some((p) => line.includes(p)))
    .join("\n");
  const trimmed = rustTrim(stderr);
  return {
    kind: "git",
    message: trimmed === "" ? fallback.replace("{code}", code) : trimmed,
    code,
    stderr,
  };
}

const EOL =
  "warning: in the working copy of 'a.txt', LF will be replaced by CRLF the next time Git touches it";

/** Whitespace in every position a step could touch: interior lines with
 *  trailing spaces and tabs, filtered advisories, blank lines at both ends
 *  and between, CRLF and doubled CR endings, and the empty fallback. A final
 *  unterminated line ending in `\r` is left out. */
const FIXTURES = [
  [
    "a lock refusal behind an advisory",
    `${EOL}\nfatal: cannot remove a locked working tree, lock reason: backup  \n   do not force removal \t\nuse 'remove -f -f' to override or unlock first\n`,
  ],
  [
    "CRLF lines with trailing whitespace",
    "fatal: 'wt' contains modified or untracked files  \r\n  reason line \t\r\n",
  ],
  ["blank lines at both ends", "\n\n  fatal: bad  \n\n\n"],
  ["blank lines between", "fatal: a \n\n\nb  \n"],
  ["an advisory between lines", `first \n${EOL}\n  last\n`],
  ["a doubled CR", "fatal: z\r\r\n"],
  ["an interior CR", "fatal: a\rb \n"],
  ["no final newline", "  fatal: w  "],
  ["only advisories", `${EOL}\r\nwarning: x will be replaced by LF\n`],
  ["whitespace only", "   \n\t\n"],
  ["empty", ""],
];

/** The Rust facts `gitError` mirrors and its output on every fixture; null
 *  when every one matches. */
function rustMismatch(runner, error, ts) {
  const rust = rustEolPhrases(runner).sort();
  const mirror = tsEolPhrases(ts).phrases.sort();
  if (JSON.stringify(rust) !== JSON.stringify(mirror))
    return `EOL phrases: rust ${JSON.stringify(rust)}, ts ${JSON.stringify(mirror)}`;

  const strip = collapse(
    rustBody(runner, "fn strip_eol_warnings(stderr: &str) -> String"),
  );
  if (
    strip !==
    'stderr .lines() .filter(|line| !is_eol_warning(line)) .collect::<Vec<_>>() .join("\\n")'
  )
    return `strip_eol_warnings: ${strip}`;

  const message = collapse(
    rustBody(error, "fn git_message(code: i32, stderr: &str) -> String"),
  );
  const fallback = message.match(
    /^let trimmed = stderr\.trim\(\); if trimmed\.is_empty\(\) \{ format!\("([^"]*)"\) \} else \{ trimmed\.to_string\(\) \}$/,
  );
  if (!fallback) return `git_message: ${message}`;

  const gitError = loadGitError(ts);
  for (const [name, raw] of FIXTURES)
    for (const code of [1, 128]) {
      const want = backendGitError(raw, code, rust, fallback[1]);
      const got = gitError(raw, code);
      if (!isDeepStrictEqual(got, want))
        return `gitError on ${name} (code ${code}): backend ${JSON.stringify(want)}, ts ${JSON.stringify(got)}`;
    }
  return null;
}

test("gitError mirrors the backend's EOL filter and git_message", () => {
  assert.equal(rustMismatch(RUNNER, ERROR, WORKTREE), null);
});

test("the fixtures reach the filter, the rejoin and the fallback", () => {
  const phrases = rustEolPhrases(RUNNER);
  const outs = FIXTURES.map(([, raw]) =>
    backendGitError(raw, 1, phrases, "fallback"),
  );
  assert.ok(FIXTURES.some(([, raw], i) => raw.includes(EOL) && outs[i].stderr));
  assert.ok(outs.some((o) => /\n/.test(o.stderr)));
  assert.ok(
    outs.some((o) => o.message !== o.stderr && o.message !== "fallback"),
  );
  assert.ok(outs.some((o) => o.message === "fallback"));
});

test("a phrase added on the Rust side only fails (in-memory mutation)", () => {
  const widened = RUNNER.replace(
    '|| line.contains("original line endings in your working directory")',
    '|| line.contains("original line endings in your working directory")\n        || line.contains("in the working copy of")',
  );
  assert.notEqual(widened, RUNNER);
  assert.match(rustMismatch(widened, ERROR, WORKTREE) ?? "", /^EOL phrases: /);
});

test("a Rust predicate the reader can't parse fails closed (in-memory mutation)", () => {
  const reshaped = RUNNER.replace(
    'line.contains("will be replaced by CRLF")',
    'line.ends_with("will be replaced by CRLF")',
  );
  assert.notEqual(reshaped, RUNNER);
  assert.throws(
    () => rustMismatch(reshaped, ERROR, WORKTREE),
    /shape this reader can't parse/,
  );
});

test("a changed rejoin or fallback fails (in-memory mutation)", () => {
  const rejoined = RUNNER.replace(
    '.collect::<Vec<_>>()\n        .join("\\n")',
    '.collect::<Vec<_>>()\n        .join("\\r\\n")',
  );
  assert.notEqual(rejoined, RUNNER);
  assert.match(
    rustMismatch(rejoined, ERROR, WORKTREE) ?? "",
    /^strip_eol_warnings: /,
  );
  const reworded = ERROR.replace(
    'format!("git exited with code {code}")',
    'format!("git failed with code {code}")',
  );
  assert.notEqual(reworded, ERROR);
  assert.match(
    rustMismatch(RUNNER, reworded, WORKTREE) ?? "",
    /^gitError on .*\(code 1\): backend \{"kind":"git","message":"git failed with code 1"/,
  );
});

test("a step added to or dropped from gitError fails (in-memory mutation)", () => {
  const steps = [
    [
      "an added trimEnd",
      '    .map((line) => (line.endsWith("\\r")',
      '    .map((line) => line.trimEnd())\n    .map((line) => (line.endsWith("\\r")',
    ],
    [
      "a dropped final-newline pop",
      '  if (lines.at(-1) === "") lines.pop();\n',
      "",
    ],
    [
      "a dropped CR strip",
      '    .map((line) => (line.endsWith("\\r") ? line.slice(0, -1) : line))\n',
      "",
    ],
    ["a trimStart for trim", "stderr.trim()", "stderr.trimStart()"],
  ];
  for (const [name, from, to] of steps) {
    const mutated = WORKTREE.replace(from, () => to);
    assert.notEqual(mutated, WORKTREE, name);
    assert.match(
      rustMismatch(RUNNER, ERROR, mutated) ?? "",
      /^gitError on /,
      name,
    );
  }
});
