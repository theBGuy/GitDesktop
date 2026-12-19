import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DIFF_ROWS_ROOT_CLASS,
  GUTTER_DIGITS_VAR,
  HUNK_RESERVE_VAR,
} from "@/features/diff/narrow-rows";

const CSS = readFileSync(join(process.cwd(), "src", "App.css"), "utf8");

/** The container name App.css queries: the rows root class's `/name`. */
const CONTAINER = DIFF_ROWS_ROOT_CLASS.slice(
  DIFF_ROWS_ROOT_CLASS.indexOf("/") + 1,
);
const RESERVE_ROW = /tr\.diff-line-hunk td:last-child/;
const STAGING_SCOPE = "[data-staging-diff]";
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

/** Named violations of the narrow-diff rules in a stylesheet's text. */
function narrowCssViolations(css: string): string[] {
  const out: string[] = [];
  const rules = parseRules(css);
  const reserves = rules.filter(
    (r) => RESERVE_ROW.test(r.selector) && r.decls.has("padding-right"),
  );
  if (reserves.some((r) => !r.selector.includes(STAGING_SCOPE)))
    out.push("hunk reserve without the staging scope");
  const scoped = reserves.filter(
    (r) =>
      r.selector.startsWith(STAGING_SCOPE) &&
      r.parents.length === 0 &&
      r.decls.get("padding-right")?.startsWith(`var(${HUNK_RESERVE_VAR},`),
  );
  if (scoped.length !== 1) out.push("no measured hunk reserve");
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
  }
  return out;
}

describe("App.css narrow diff rules", () => {
  it("holds on the shipped stylesheet", () => {
    expect(narrowCssViolations(CSS)).toEqual([]);
  });

  it("fails an unscoped reserve on the hunk row", () => {
    const css = `${CSS}\n.diff-tailwindcss-wrapper tr.diff-line-hunk td:last-child {\n  padding-right: 9rem;\n}\n`;
    expect(narrowCssViolations(css)).toEqual([
      "hunk reserve without the staging scope",
    ]);
  });

  it("fails a reserve that is not the measured variable", () => {
    const css = CSS.replace(`var(${HUNK_RESERVE_VAR}, 10px)`, "9rem");
    expect(css).not.toBe(CSS);
    expect(narrowCssViolations(css)).toEqual(["no measured hunk reserve"]);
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
