// Pins the detail label picker's list bound (LABEL_LIST_BOUND in
// src/features/conversations/label-picker-model.ts) equal to the GitHub label
// walk's bound: USER_LIST_PAGE_SIZE labels a page over USER_LIST_MAX_PAGES pages
// (src-tauri/src/forge/mod.rs), as `repo_label_page_query` and
// `repo_label_pages_clocked` (src-tauri/src/github/pr.rs) read them. A list
// shorter than the bound is read as the whole repository's, so a one-sided edit
// would withhold the remove of a label that still exists past the cut. That
// reading holds only while the walk refuses a cut list short of its ceiling, so
// the refusal is pinned too.
//
// A source-shape pin, so each case also runs the check over in-memory mutants
// to prove it can fail.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const FORGE = new URL("../src-tauri/src/forge/mod.rs", import.meta.url);
const WALK = new URL("../src-tauri/src/github/pr.rs", import.meta.url);
const TS = new URL(
  "../src/features/conversations/label-picker-model.ts",
  import.meta.url,
);
const read = (url) => readFileSync(url, "utf8");

/** The integer literal of the file's ONE declaration matching `pattern` (whose
 *  group 1 is the literal), or null when there isn't exactly one. */
function oneLiteral(src, pattern) {
  const hits = [...src.matchAll(pattern)];
  return hits.length === 1 ? Number(hits[0][1]) : null;
}

const pageSize = (src) =>
  oneLiteral(
    src,
    /^pub\(crate\) const USER_LIST_PAGE_SIZE: usize = (\d+);\s*$/gm,
  );
const maxPages = (src) =>
  oneLiteral(
    src,
    /^pub\(crate\) const USER_LIST_MAX_PAGES: usize = (\d+);\s*$/gm,
  );
const tsBound = (src) =>
  oneLiteral(src, /^export const LABEL_LIST_BOUND = (\d+);\s*$/gm);

const PAGE_READ = "let first = crate::forge::USER_LIST_PAGE_SIZE;";
const PAGE_LOOP = "for page in 0..crate::forge::USER_LIST_MAX_PAGES {";
const TS_USE = "list.length >= LABEL_LIST_BOUND";
const CUT_REFUSAL =
  "if cut && labels.len() < crate::forge::USER_LIST_CEILING {";

/** Null when the walk reads both constants and refuses a short cut list, each
 *  constant is declared once, and the TS bound, read by name, equals their
 *  product; otherwise the reason it fails. */
function boundMismatch(forgeSrc, walkSrc, tsSrc) {
  const size = pageSize(forgeSrc);
  const pages = maxPages(forgeSrc);
  const bound = tsBound(tsSrc);
  if (size === null) return "USER_LIST_PAGE_SIZE not found exactly once";
  if (pages === null) return "USER_LIST_MAX_PAGES not found exactly once";
  if (bound === null) return "LABEL_LIST_BOUND not found exactly once";
  if (!walkSrc.includes(PAGE_READ))
    return "the label page query doesn't read USER_LIST_PAGE_SIZE";
  if (!walkSrc.includes(PAGE_LOOP))
    return "the label walk doesn't loop to USER_LIST_MAX_PAGES";
  if (!walkSrc.includes(CUT_REFUSAL))
    return "the label walk doesn't refuse a cut list short of its ceiling";
  if (!tsSrc.includes(TS_USE))
    return "the TS verdict doesn't compare against the named bound";
  return bound === size * pages
    ? null
    : `TS ${bound} vs Rust ${size} x ${pages}`;
}

test("the TS label list bound equals the Rust walk's page size times its page count", () => {
  assert.equal(boundMismatch(read(FORGE), read(WALK), read(TS)), null);
});

test("the pin fails on a drifted, missing, duplicated or bypassed bound", () => {
  const forgeSrc = read(FORGE);
  const walkSrc = read(WALK);
  const tsSrc = read(TS);
  const size = pageSize(forgeSrc);
  const pages = maxPages(forgeSrc);
  const sizeDecl = `pub(crate) const USER_LIST_PAGE_SIZE: usize = ${size};`;
  const pagesDecl = `pub(crate) const USER_LIST_MAX_PAGES: usize = ${pages};`;
  const tsDecl = `export const LABEL_LIST_BOUND = ${tsBound(tsSrc)};`;
  assert.ok(
    forgeSrc.includes(sizeDecl) &&
      forgeSrc.includes(pagesDecl) &&
      tsSrc.includes(tsDecl),
  );

  const swap = (src, from, to) => src.replace(from, () => to);
  const mutants = [
    [
      "a raised page count",
      swap(forgeSrc, pagesDecl, pagesDecl.replace(/\d+;$/, `${pages + 1};`)),
      walkSrc,
      tsSrc,
    ],
    [
      "a lowered page size",
      swap(forgeSrc, sizeDecl, sizeDecl.replace(/\d+;$/, `${size - 1};`)),
      walkSrc,
      tsSrc,
    ],
    [
      "a drifted TS bound",
      forgeSrc,
      walkSrc,
      swap(tsSrc, tsDecl, tsDecl.replace(/\d+;$/, `${size * pages + 1};`)),
    ],
    ["a removed TS constant", forgeSrc, walkSrc, swap(tsSrc, tsDecl, "")],
    [
      "a second page-size declaration",
      `${forgeSrc}\n${sizeDecl}\n`,
      walkSrc,
      tsSrc,
    ],
    [
      "a walk on its own page count",
      forgeSrc,
      swap(walkSrc, PAGE_LOOP, "for page in 0..LABEL_PAGES {"),
      tsSrc,
    ],
    [
      "a walk that returns a short cut list",
      forgeSrc,
      swap(walkSrc, CUT_REFUSAL, "if false {"),
      tsSrc,
    ],
    [
      "a page query on its own size",
      forgeSrc,
      swap(walkSrc, PAGE_READ, "let first = 50;"),
      tsSrc,
    ],
    [
      "a TS verdict on an inline literal",
      forgeSrc,
      walkSrc,
      swap(tsSrc, TS_USE, `list.length >= ${size * pages}`),
    ],
  ];
  for (const [name, f, w, t] of mutants)
    assert.notEqual(boundMismatch(f, w, t), null, `mutant passed: ${name}`);
});
