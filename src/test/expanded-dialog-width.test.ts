import { describe, expect, it } from "vitest";
import {
  EXPANDED_CONTENT_CLASS,
  EXPANDED_MAX_WIDTH,
  EXPANDED_MAX_WIDTH_BASE,
} from "@/components/use-expandable-editor";

// The collapsed dialog is the vendored DialogContent's `w-full` under its
// `max-w-[calc(100%-2rem)]`, replaced at `sm:` (640px) by the dialogs'
// `sm:max-w-2xl`. The window's minimum is 640px, but zoom can make the CSS
// viewport narrower, so the base twin counts too. The expanded dialog lays
// out at `w-full` under the matching twin.
const SM = 640;
const COLLAPSED_BASE = "calc(100%-2rem)";
const COLLAPSED = "min(100%,42rem)";
const CAPPED_AT_COLLAPSED_BASE = "min(calc(100%-2rem),max(42rem,90vw),1100px)";

/** Evaluates the min/max/calc forms above, in px, for a viewport `vw` wide
 *  (100% is the viewport: the dialog is fixed). */
function evaluate(expr: string, vw: number): number {
  let at = 0;
  const peek = () => expr[at];
  const term = (): number => {
    const fn = /^(min|max|calc)\(/.exec(expr.slice(at));
    if (fn) {
      at += fn[0].length;
      const args = [sum()];
      while (peek() === ",") {
        at++;
        args.push(sum());
      }
      if (peek() !== ")") throw new Error(`unclosed at ${at}: ${expr}`);
      at++;
      if (fn[1] === "calc") return args[0];
      return fn[1] === "min" ? Math.min(...args) : Math.max(...args);
    }
    const num = /^(\d+(?:\.\d+)?)(%|rem|vw|px)/.exec(expr.slice(at));
    if (!num) throw new Error(`unreadable at ${at}: ${expr}`);
    at += num[0].length;
    const n = Number(num[1]);
    const unit = { "%": vw / 100, rem: 16, vw: vw / 100, px: 1 }[num[2]];
    if (unit === undefined) throw new Error(`unit ${num[2]}`);
    return n * unit;
  };
  const sum = (): number => {
    let value = term();
    while (peek() === "+" || peek() === "-") {
      const op = expr[at++];
      value += op === "+" ? term() : -term();
    }
    return value;
  };
  const value = sum();
  if (at !== expr.length) throw new Error(`trailing at ${at}: ${expr}`);
  return value;
}

/** Window widths where the expanded twins are narrower than the collapsed
 *  dialog or overflow the viewport. */
function failures(base: string, sm: string): number[] {
  const bad: number[] = [];
  for (let vw = 320; vw <= 2560; vw++) {
    const below = vw < SM;
    const width = Math.min(vw, evaluate(below ? base : sm, vw));
    const collapsed = Math.min(
      vw,
      evaluate(below ? COLLAPSED_BASE : COLLAPSED, vw),
    );
    if (width < collapsed || width > vw) bad.push(vw);
  }
  return bad;
}

/** The class string's max-width tokens, whole. */
const maxWidthTokens = (classes: string) =>
  classes.split(/\s+/).filter((t) => /^(sm:)?max-w-/.test(t));

/** Tokens that set a width other than the max-w twins: the evaluator assumes
 *  the primitive's `w-full` under them. */
const otherWidthTokens = (classes: string) =>
  classes
    .split(/\s+/)
    .filter((t) => /^(?:[\w-]+:)*(?:w|min-w|basis|size)-/.test(t));

describe("the expanded dialog's width", () => {
  it("sets no width but the max-w twins", () => {
    expect(otherWidthTokens(EXPANDED_CONTENT_CLASS)).toEqual([]);
  });

  it("negative control: a w-[90vw] token is caught", () => {
    expect(otherWidthTokens(`${EXPANDED_CONTENT_CLASS} w-[90vw]`)).toEqual([
      "w-[90vw]",
    ]);
  });

  it("is the expressions the two class twins spell, token for token", () => {
    expect(maxWidthTokens(EXPANDED_CONTENT_CLASS)).toEqual([
      `max-w-[${EXPANDED_MAX_WIDTH_BASE}]`,
      `sm:max-w-[${EXPANDED_MAX_WIDTH}]`,
    ]);
  });

  it("negative control: a class without its plain twin fails the tokens", () => {
    const dropped = EXPANDED_CONTENT_CLASS.split(" ")
      .filter((t) => !t.startsWith("max-w-"))
      .join(" ");
    expect(maxWidthTokens(dropped)).not.toEqual(
      maxWidthTokens(EXPANDED_CONTENT_CLASS),
    );
  });

  it("is never narrower than the collapsed dialog, nor past the window", () => {
    expect(failures(EXPANDED_MAX_WIDTH_BASE, EXPANDED_MAX_WIDTH)).toEqual([]);
  });

  it("pins the expanded width at sample viewports", () => {
    const at = (vw: number) =>
      evaluate(vw < SM ? EXPANDED_MAX_WIDTH_BASE : EXPANDED_MAX_WIDTH, vw);
    expect([320, 600, 640, 672, 700, 704, 900, 1600].map(at)).toEqual([
      288, 568, 640, 672, 672, 672, 810, 1100,
    ]);
  });

  it("a candidate capped at calc(100%-2rem) is narrower from 640 to 703px", () => {
    const bad = failures(CAPPED_AT_COLLAPSED_BASE, CAPPED_AT_COLLAPSED_BASE);
    expect(bad.filter((vw) => vw >= SM)).toEqual(
      Array.from({ length: 704 - SM }, (_, i) => SM + i),
    );
  });
});
