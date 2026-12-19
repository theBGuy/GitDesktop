import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DIFF_ROWS_ROOT_CLASS,
  GUTTER_DIGITS_VAR,
  HUNK_RESERVE_VAR,
} from "@/features/diff/narrow-rows";

const CSS = readFileSync(join(process.cwd(), "src", "App.css"), "utf8");

/** The container name App.css queries, spelled out: a broken rows root class
 *  can't pass by deriving it. */
const CONTAINER = "diff-rows";
const RESERVE_ROW = /tr\.diff-line-hunk td:last-child/;
const STAGING_SCOPE = "[data-staging-diff]";
/** Every declaration that can set the reserved cell's right padding. */
const RIGHT_PADDING = [
  "padding-right",
  "padding",
  "padding-inline",
  "padding-inline-end",
];
const ONE_LINE =
  ".diff-tailwindcss-wrapper tr.diff-line-hunk td.diff-line-hunk-content > div";
const GUTTER = ".diff-tailwindcss-wrapper .unified-diff-table-wrapper";
const GUTTER_QUERY = `@container ${CONTAINER} (width < 28rem)`;

interface Rule {
  selector: string;
  decls: Map<string, string>;
  /** Enclosing at-rule preludes, outermost first, whitespace collapsed. */
  parents: string[];
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** Every style rule of a stylesheet, nested blocks walked. */
function parseRules(css: string): Rule[] {
  const rules: Rule[] = [];
  const walk = (s: string, parents: string[]) => {
    let i = 0;
    for (;;) {
      const open = s.indexOf("{", i);
      if (open === -1) return;
      let depth = 0;
      let close = open;
      for (; close < s.length; close++) {
        if (s[close] === "{") depth++;
        else if (s[close] === "}" && --depth === 0) break;
      }
      const head = s.slice(i, open);
      const prelude = squash(head.slice(head.lastIndexOf(";") + 1));
      const body = s.slice(open + 1, close);
      if (prelude.startsWith("@") || body.includes("{"))
        walk(body, [...parents, prelude]);
      else {
        const decls = new Map<string, string>();
        for (const decl of body.split(";")) {
          const colon = decl.indexOf(":");
          if (colon === -1) continue;
          decls.set(decl.slice(0, colon).trim(), squash(decl.slice(colon + 1)));
        }
        rules.push({ selector: prelude, decls, parents });
      }
      i = close + 1;
    }
  };
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ""), []);
  return rules;
}

/** A selector list's members, split on the commas outside parentheses. */
function selectorList(selector: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      out.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(selector.slice(start).trim());
  return out;
}

/** Named violations of the narrow-diff rules in a stylesheet's text. */
function narrowCssViolations(css: string): string[] {
  const out: string[] = [];
  const rules = parseRules(css);
  const reserves = rules.filter(
    (r) =>
      RESERVE_ROW.test(r.selector) &&
      RIGHT_PADDING.some((name) => r.decls.has(name)),
  );
  const unscoped = (r: Rule) =>
    selectorList(r.selector).some((s) => !s.includes(STAGING_SCOPE));
  if (reserves.some(unscoped))
    out.push("hunk reserve without the staging scope");
  const measured = (r: Rule) =>
    r.selector.startsWith(STAGING_SCOPE) &&
    r.parents.length === 0 &&
    r.decls.get("padding-right")?.startsWith(`var(${HUNK_RESERVE_VAR},`) ===
      true;
  const scoped = reserves.filter(measured);
  if (scoped.length !== 1) out.push("no measured hunk reserve");
  // Any other scoped right padding on the row, however nested or ordered, can
  // win the cascade over the reserve and move the text under the hunk buttons.
  else if (
    reserves.some(
      (r) =>
        !unscoped(r) &&
        (r !== scoped[0] ||
          RIGHT_PADDING.some((n) => n !== "padding-right" && r.decls.has(n))),
    )
  )
    out.push("another right padding on the reserved hunk row");
  const oneLine = rules.filter(
    (r) => r.selector === ONE_LINE && r.parents.length === 0,
  );
  const decl = (name: string, value: string) =>
    oneLine.some((r) => r.decls.get(name) === value);
  if (!decl("white-space", "pre !important"))
    out.push("hunk row white-space is not pre !important");
  if (!decl("word-break", "normal !important"))
    out.push("hunk row word-break is not normal !important");
  if (!decl("overflow", "hidden")) out.push("hunk row overflow is not hidden");
  if (!decl("text-overflow", "ellipsis"))
    out.push("hunk row text-overflow is not ellipsis");
  const gutters = rules.filter((r) => r.decls.has("--diff-aside-width--"));
  const gutter = gutters.find(
    (r) =>
      r.selector === GUTTER &&
      r.parents.length === 1 &&
      r.parents[0] === GUTTER_QUERY,
  );
  if (gutters.length !== 1 || gutter === undefined)
    out.push(`gutter rule is not one ${GUTTER} rule inside ${GUTTER_QUERY}`);
  else {
    const value = gutter.decls.get("--diff-aside-width--") ?? "";
    if (!value.endsWith("!important"))
      out.push("gutter rule is not !important");
    if (!value.includes(`var(${GUTTER_DIGITS_VAR},`))
      out.push(`gutter rule does not read ${GUTTER_DIGITS_VAR}`);
    // The whole width: one `ch` per digit plus the cell's 10px of padding. The
    // spaces around `+` are calc syntax, so whitespace runs collapse, never vanish.
    const calc = value
      .replace(/\s*!important$/, "")
      .replace(/\s+/g, " ")
      .replace(/\(\s|\s\)/g, (m) => m.trim());
    if (calc !== `calc(var(${GUTTER_DIGITS_VAR}, 4) * 1ch + 10px)`)
      out.push("gutter width is not digits x 1ch + 10px");
  }
  return out;
}

describe("App.css narrow diff rules", () => {
  it("queries the container the rows root class declares", () => {
    expect(DIFF_ROWS_ROOT_CLASS).toBe(`@container/${CONTAINER}`);
  });

  it("holds on the shipped stylesheet", () => {
    expect(narrowCssViolations(CSS)).toEqual([]);
  });

  it("fails an unscoped reserve on the hunk row", () => {
    const css = `${CSS}\n.diff-tailwindcss-wrapper tr.diff-line-hunk td:last-child {\n  padding-right: 9rem;\n}\n`;
    expect(narrowCssViolations(css)).toEqual([
      "hunk reserve without the staging scope",
    ]);
  });

  it("fails a reserve listed beside an unscoped selector", () => {
    const row = ".diff-tailwindcss-wrapper tr.diff-line-hunk td:last-child";
    const css = `${CSS}\n${STAGING_SCOPE} ${row},\n${row} {\n  padding-right: 9rem;\n}\n`;
    expect(narrowCssViolations(css)).toEqual([
      "hunk reserve without the staging scope",
    ]);
  });

  it("fails a reserve that is not the measured variable", () => {
    const css = CSS.replace(`var(${HUNK_RESERVE_VAR}, 10px)`, "9rem");
    expect(css).not.toBe(CSS);
    expect(narrowCssViolations(css)).toEqual(["no measured hunk reserve"]);
  });

  it("fails a later scoped right padding that would override the reserve", () => {
    const row = ".diff-tailwindcss-wrapper tr.diff-line-hunk td:last-child";
    const css = `${CSS}\n${STAGING_SCOPE} ${row} {\n  padding-right: 10px;\n}\n`;
    expect(narrowCssViolations(css)).toEqual([
      "another right padding on the reserved hunk row",
    ]);
  });

  it("fails a padding shorthand beside the reserve in its own rule", () => {
    const at = `padding-right: var(${HUNK_RESERVE_VAR}, 10px);`;
    const css = CSS.replace(at, `${at}\n  padding: 0;`);
    expect(css).not.toBe(CSS);
    expect(narrowCssViolations(css)).toEqual([
      "another right padding on the reserved hunk row",
    ]);
  });

  it("fails a gutter rule without !important", () => {
    const at = CSS.indexOf("--diff-aside-width--:");
    const end = CSS.indexOf(";", at);
    const css =
      CSS.slice(0, at) +
      CSS.slice(at, end).replace(/\s*!important$/, "") +
      CSS.slice(end);
    expect(css).not.toBe(CSS);
    expect(narrowCssViolations(css)).toEqual(["gutter rule is not !important"]);
  });

  it("fails a gutter width without its padding allowance", () => {
    const css = CSS.replace(/1ch\s*\+\s*10px/, "1ch");
    expect(css).not.toBe(CSS);
    expect(narrowCssViolations(css)).toEqual([
      "gutter width is not digits x 1ch + 10px",
    ]);
  });

  it("fails a gutter rule outside the diff-rows query", () => {
    const css = CSS.replace(GUTTER_QUERY, "@container (width < 28rem)");
    expect(css).not.toBe(CSS);
    expect(narrowCssViolations(css)).toEqual([
      `gutter rule is not one ${GUTTER} rule inside ${GUTTER_QUERY}`,
    ]);
  });

  it("fails a hunk row that may wrap again", () => {
    const css = CSS.replace("white-space: pre !important;", "white-space: pre;")
      .replace("word-break: normal !important;", "")
      .replace("text-overflow: ellipsis;", "");
    expect(narrowCssViolations(css)).toEqual([
      "hunk row white-space is not pre !important",
      "hunk row word-break is not normal !important",
      "hunk row text-overflow is not ellipsis",
    ]);
  });
});
