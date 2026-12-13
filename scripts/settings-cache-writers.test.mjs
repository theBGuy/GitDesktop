// Every write of the settings cache entry outside src/test/ that this scan can
// see is pinned here: where the writes are and how many, so a whole-snapshot
// `setQueryData(settingsKeys.settings, previous)` rollback can't come back
// unseen. What a write puts in the cache is owned by the writer's behaviour
// tests (src/test/settings-rollback-field-only.test.tsx and
// src/test/settings-patch-owned-fields.test.tsx), not by this table. The scan reads
// `maskNonCode`'s output and matches exactly these spellings, nothing else:
// - the call: `setQueryData` or `setQueriesData`, bare or as a member, with an
//   optional type argument holding no `(`, then `(`;
// - its first argument, after any whitespace or comment, followed by `,` or `)`,
//   is one of: the member expression `settingsKeys.settings` with nothing
//   between its three tokens (no space, no comment, no `?.`, no brackets); a
//   one-element array literal holding the string `settings` in single or double
//   quotes and no trailing comma (read back from the raw text at the same
//   offsets); or an object literal whose UNQUOTED `queryKey` property, with no
//   brace between the literal's `{` and it, has one of those two as its value,
//   followed by `,` or `}` (nothing after that is read, so braces later in the
//   literal still count).
// The table is compared whole, so a new writer, a changed count and a stale row
// each fail by name.
// The masker can mistake division after a postfix increment for a regex
// opener. A later slash on the same line closes it, hiding the direct write in
// `i++ / 2; qc.setQueryData(settingsKeys.settings, previous); n / 2`.
// Comments and string text normally disappear, but JSX type arguments keep
// both. The scan counts one spurious write in
// `<Widget</* qc.setQueryData(settingsKeys.settings, previous) */ number> />`.
// Every other spelling is outside the scan and is not pinned, among them:
// `settingsKeys /* c */ .settings` or any other interior space or comment;
// `["settings",]` (a trailing comma); `{ "queryKey": … }`, a shorthand
// `{ queryKey }` or a filter with a brace ahead of `queryKey` (a nested object
// before it); a template-literal key; a key reaching the call through a
// variable or a parameter; `settingsKeys` imported under another name;
// `["settings"] as const` or any other expression, among them a spread copy
// (`[...settingsKeys.settings]`, which React Query hashes to the same entry);
// a type argument holding a `(`; an optional call (`setQueryData?.(`), a
// non-null asserted method (`setQueryData!(`) or a bracket-access call
// (`qc["setQueryData"](`); a `setQueriesData` filter that selects the entry
// through `predicate` alone, or that reaches it without naming it (`{}`,
// `{ queryKey: [] }`). heal.ts's committed seed receives its key as a
// parameter, so that file's `.setQueryData(` member calls are counted on
// their own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  loadCorpus,
  maskNonCode,
  ScanError,
  srcEntries,
} from "./lib/ts-mask.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const WRITERS = {
  "src/lib/settings/queries.ts": {
    count: 3,
    reason:
      "useSettingsFieldWriter: the hold's put-back, the field-only patch and its restore",
  },
  "src/features/history/EditHistoryDialog.tsx": {
    count: 2,
    reason:
      "applyListOrder's field-only editHistoryOrder flip, outside the helper by ruling",
  },
  "src/lib/zoom/zoom.ts": {
    count: 1,
    reason: "the field-only zoom write",
  },
};
const HEAL = "src/lib/settings/heal.ts";
const HEAL_MEMBER_WRITES = 1;

const mask = (rel, text) => maskNonCode(text, rel.endsWith(".tsx"));

const WRITE = /(?<![\w$])set(?:Query|Queries)Data\s*(?:<[^(]*?>)?\s*\(/g;
// Masking blanks a string's content to spaces, so the array form's `body` is
// checked against the raw text at the same offsets.
const KEY = String.raw`(?:settingsKeys\.settings(?![\w$])|\[\s*(["'])(?<body> *)\1\s*\])`;
const DIRECT = new RegExp(String.raw`\s*${KEY}\s*[,)]`, "yd");
const FILTERS = new RegExp(
  String.raw`\s*\{[^{}]*?(?<![\w$])queryKey\s*:\s*${KEY}\s*[,}]`,
  "yd",
);
const HEAL_MEMBER = /\.\s*setQueryData\s*(?:<[^(]*?>)?\s*\(/g;

const keyedOnSettings = (text, masked, at) =>
  [DIRECT, FILTERS].some((re) => {
    re.lastIndex = at;
    const m = re.exec(masked);
    if (m === null) return false;
    const body = m.indices.groups.body;
    return body === undefined || text.slice(...body) === "settings";
  });

/** File -> number of settings cache writes, files with none left out. An empty
 *  corpus or a scan with no write at all is a ScanError: it read nothing. */
function writerCounts(corpus) {
  if (corpus.size === 0) throw new ScanError("empty corpus");
  const counts = {};
  for (const [rel, text] of corpus) {
    let n = 0;
    const masked = mask(rel, text);
    for (const m of masked.matchAll(WRITE))
      if (keyedOnSettings(text, masked, m.index + m[0].length)) n++;
    if (n > 0) counts[rel] = n;
  }
  if (Object.keys(counts).length === 0)
    throw new ScanError("no settings cache write matched");
  return counts;
}

/** Every way `counts` differs from WRITERS, one line per file, sorted. */
function tableDiff(counts) {
  const files = new Set([...Object.keys(counts), ...Object.keys(WRITERS)]);
  const out = [];
  for (const rel of files) {
    const found = counts[rel] ?? 0;
    const row = WRITERS[rel];
    if (row === undefined)
      out.push(`${rel}: ${found} write(s), not in the table`);
    else if (found === 0) out.push(`${rel}: stale row, no write found`);
    else if (found !== row.count)
      out.push(`${rel}: expected ${row.count} write(s), found ${found}`);
  }
  return out.sort();
}

function healMemberWrites(corpus) {
  const text = corpus.get(HEAL);
  if (text === undefined) throw new ScanError(`${HEAL}: missing`);
  return [...mask(HEAL, text).matchAll(HEAL_MEMBER)].length;
}

const CORPUS = loadCorpus(
  srcEntries(ROOT, (rel) => !rel.startsWith("src/test/")),
);

const withFile = (rel, text) => new Map([...CORPUS, [rel, text]]);
const CALL = "queryClient.setQueryData(settingsKeys.settings, previous);";

test("the walk reads every source file outside src/test", () => {
  assert.ok(CORPUS.size > 100);
  assert.ok(CORPUS.has(HEAL));
  assert.ok(![...CORPUS.keys()].some((rel) => rel.startsWith("src/test/")));
});

test("the settings cache writers are exactly the table", () => {
  const expected = Object.fromEntries(
    Object.entries(WRITERS).map(([rel, { count }]) => [rel, count]),
  );
  assert.deepEqual(writerCounts(CORPUS), expected);
  assert.deepEqual(tableDiff(writerCounts(CORPUS)), []);
});

test("heal.ts writes the cache through one aliased member call", () => {
  assert.equal(healMemberWrites(CORPUS), HEAL_MEMBER_WRITES);
});

test("control: an empty corpus, no write at all and unreadable bytes fail closed", () => {
  assert.throws(() => writerCounts(new Map()), ScanError);
  assert.throws(
    () => writerCounts(new Map([["src/a.ts", "const a = 1;\n"]])),
    ScanError,
  );
  const nul = String.fromCharCode(0);
  assert.throws(() => loadCorpus([["src/a.ts", `a${nul}b`]]), ScanError);
});

test("control: a new whole-snapshot writer fails naming its file", () => {
  const copy = withFile("src/features/x/NewWriter.tsx", `${CALL}\n`);
  assert.deepEqual(tableDiff(writerCounts(copy)), [
    "src/features/x/NewWriter.tsx: 1 write(s), not in the table",
  ]);
});

test("control: the call in a line comment, a block comment or a string adds nothing", () => {
  const copy = withFile(
    "src/features/x/Quoted.ts",
    [`// ${CALL}`, `/* ${CALL} */`, `const s = "${CALL}";`, ""].join("\n"),
  );
  assert.deepEqual(tableDiff(writerCounts(copy)), []);
});

test("control: a split call, a type argument, a nested generic and the other key spellings count", () => {
  const rel = "src/features/x/Spellings.ts";
  const copy = withFile(
    rel,
    [
      "queryClient.setQueryData(",
      "  settingsKeys.settings,",
      "  previous,",
      ");",
      "queryClient.setQueryData<AppSettings>(settingsKeys.settings, previous);",
      "queryClient.setQueryData<Partial<Record<string, AppSettings>>>(settingsKeys.settings, previous);",
      'queryClient.setQueryData(["settings"], previous);',
      "queryClient.setQueriesData({ queryKey: settingsKeys.settings }, previous);",
      "queryClient.setQueryData(/* restore */ settingsKeys.settings, previous);",
      "queryClient.setQueryData( // restore",
      "  settingsKeys.settings,",
      "  previous,",
      ");",
      "queryClient.setQueriesData({ queryKey: /* c */ ['settings'] }, previous);",
      "",
    ].join("\n"),
  );
  assert.equal(writerCounts(copy)[rel], 8);
});

test("control: another string in the array form, or the key in a comment only, reads as no write", () => {
  const rel = "src/features/x/Other.ts";
  const copy = withFile(
    rel,
    [
      'qc.setQueryData(["settingz"], x);',
      'qc.setQueryData(["        "], x);',
      "qc.setQueryData(/* settingsKeys.settings, */ other, x);",
      "",
    ].join("\n"),
  );
  assert.equal(writerCounts(copy)[rel], undefined);
});

test("control: a table file with its write removed fails as stale", () => {
  const rel = "src/lib/zoom/zoom.ts";
  const text = CORPUS.get(rel);
  const stripped = text.replace(
    /queryClient\.setQueryData\(settingsKeys\.settings,/,
    () => "queryClient.getQueryData(settingsKeys.settings,",
  );
  assert.notEqual(stripped, text);
  assert.deepEqual(tableDiff(writerCounts(withFile(rel, stripped))), [
    `${rel}: stale row, no write found`,
  ]);
});

test("control: a key through a variable or an `as const` array reads as no write (pinned limits)", () => {
  const rel = "src/features/x/Aliased.ts";
  const copy = withFile(
    rel,
    [
      "const k = settingsKeys.settings;",
      "qc.setQueryData(k, x);",
      'qc.setQueryData(["settings"] as const, x);',
      "qc.setQueryData(settingsKeys /* cache */ .settings, x);",
      'qc.setQueriesData({ "queryKey": ["settings"] }, x);',
      "",
    ].join("\n"),
  );
  assert.equal(writerCounts(copy)[rel], undefined);
  assert.deepEqual(tableDiff(writerCounts(copy)), []);
});

test("control: a second member write in heal.ts fails its count", () => {
  const copy = withFile(
    HEAL,
    `${CORPUS.get(HEAL)}\nclient.setQueryData(key, stale);\n`,
  );
  assert.equal(healMemberWrites(copy), HEAL_MEMBER_WRITES + 1);
});
