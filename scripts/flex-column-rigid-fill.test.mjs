// An item that takes its parent's whole height (`h-full`) beside in-flow
// siblings in a flex column asks for the column's full height while starting
// below them; without `min-h-0` its automatic minimum stops it shrinking, so
// tall content pushes it past the column and the app root's `overflow-clip`
// cuts it off with no scrollbar. The model, read on masked source
// (`maskNonCode(text, true)`), each rule with a fixture below:
// - Corpus: every .tsx under src/ outside src/test/ (jsdom lays nothing out,
//   and its stand-ins reuse component names); src/components/ui/ is read to
//   resolve classes and never reported.
// - JSX tree per file: opening tags, fragments and closers nest; a tag inside
//   another tag's attribute value is its own tree, never a layout child; a
//   `<Name` whose `>` is followed by `(`, or that reads `<Name,` or
//   `<Name extends`, is a generic parameter list; a `<` after an identifier,
//   `)` or `]` is a comparison or a type argument unless the identifier is an
//   expression keyword (the masker's own rule). A tag with no closer throws.
// - Class tokens (`readClass`): the cooked text of each string literal and
//   template segment in a tag's top-level `className`, split on white
//   space; a variant-prefixed token is not read, nor one with `!` at both
//   ends (Tailwind 4.3.5 emits no rule for it and tailwind-merge groups it
//   with nothing, measured). A token is CONDITIONAL when
//   its guard (Worlds) is non-empty. It renders as written at the root, as a
//   root `cn`/`clsx`/`twMerge` call's argument, as a `?:` result and as a
//   final `&&`/`||`/`??` operand. In a `||`/`??` left operand (a test) and
//   in an opaque position (a `!` operand, any other call's callee or
//   arguments, the object of a member read or an element access, a merged
//   array's member, an arrow, a template's `${...}`), each token takes a
//   fresh variable of its own. A ternary's test, a non-final `&&` operand,
//   an object's value, an element access's key and a comparison's operands
//   never render. A `cn`/`clsx` object's key (quoted, plain or shorthand:
//   there `{ className }` is the class `className`) renders where its value
//   is true. A segment's edge token glued to a `${...}` (no white space
//   between) reads as written beside a literal arm whose edge is white
//   space, and throws beside one that adds text (a literal's non-blank edge,
//   a keyword, `undefined`, a number, a forward) or one the scan doesn't
//   read (an identifier, `NaN` included, a member read, an element access, a
//   call's result), looking past values that can render empty to the next
//   part, whose edge (a segment's included) is judged the same way. Two
//   `${...}` with an empty segment between them are glued too, and throw
//   unless one side separates them: every edge that can end the left side,
//   or every edge that can start the right side, is a literal's white space
//   (each side read as above, values that render empty passed over). Where
//   nothing renders, glue isn't judged.
// - Grammar (`refuseUnlisted`), a contract: a `{...}` className is parsed
//   by the installed TypeScript, and one that doesn't parse or escapes its
//   braces throws. Its nodes form a closed allow-list: string literals and
//   templates; numbers, `true`, `false`, `null` and identifiers;
//   parentheses and `x!`; prefix `!`, and `-`/`+` on a number; `&&`, `||`,
//   `??`, `===`, `!==`, `==`, `!=`, `instanceof` and `in`; `?:`; calls
//   without type arguments, member reads and element access (`?.` steps
//   included); object literals of plain, quoted and shorthand keys with no
//   modifier, `?` or `!`; arrays; and expression-bodied arrows whose
//   parameters are plain names, typed or defaulted (a type is accepted
//   there and as the arrow's return type only, never read). A relational
//   (`<`, `>`, `<=`, `>=`) reads only between plain references (`a`,
//   `a?.b`) or numbers (`-1` too) on one line. Any other node throws, naming
//   the site and its kind, as does a literal holding white space other than
//   the ASCII a class attribute splits on, or a plain `className="..."`
//   holding that or a `;`-ended character reference. By place (`readClass`):
//   an object reads only as a `cn`/`clsx` value (an argument, or a merged
//   array's member) or inside another call's arguments, and an array only
//   as a `cn`/`clsx` value; a string, template, object or array literal
//   before `.`, and an object or array literal before `[`, throw; inside a
//   `${...}` an arrow, array or object throws, and so does a `!` or a
//   comparison the `${...}` renders as text (a ternary's test it doesn't);
//   a template token glued to a `${...}` value the scan doesn't read throws.
// - Resolution (`twResolve`, one world's present tokens): within the groups
//   the guard reads (display, sr, not-sr, position, overflow, overflow-x,
//   overflow-y, flex-direction, min-h, h, size; the value sets and
//   `conflictingClassGroups` of tailwind-merge 3.7.1, checked against the
//   installed package when node_modules exists), a value one
//   `cn(…)`/`twMerge(…)` call builds (`cn` imported from src/lib/utils) is
//   walked from its end: a kept member drops earlier members of its group
//   and of the groups it conflicts with (a later `sr-only` drops position,
//   size, h, overflow(-x/-y) and `not-sr-only`), and a member the MERGE dropped
//   drops nothing. A token only tailwind-merge's postfix fallback groups
//   (`min-h-full/50`, `mergeGroup`) merges as its base and sets nothing on the
//   box, since Tailwind 4.3.5 emits no rule for it. Only for same-group or
//   TW_SHARED pairs: an important `!`
//   member (either end) beats a plain one either way, dropping it from the
//   box but not from the rendered string (`.rendered`, tailwind-merge's
//   output, which a forward hands on), so it still drops others there; any
//   other class string (a literal, a
//   template, a non-merging call), and a TW_SHARED pair both kept (size and
//   h), leaves the stylesheet's order to decide, so
//   each of a differing pair is conditional; two kept position utilities
//   instead have one winner, the one Tailwind 4.3.5 emits later (POS_ORDER).
//   Property: a relief token counts only when no other token can override
//   it on the box.
// - Worlds (`worldResolve`): a conditional token's guard is the conjunction
//   of the tests it sits behind, read off the AST: `T && L`: T true;
//   `T ? A : B`: T true in A, false in B; `T || L`: T false; `T ?? L`: `T??`
//   true (a `!`-led T is a boolean, so L never renders); a `cn`/`clsx`
//   object key: its value true. A test reads through parentheses, `x!` and
//   `!` (each `!` flipping it), so `open`, `(open)`, `open!` and `!open` are
//   one plain-reference variable (as is `a?.b`) per className value; `true`
//   and a non-zero number hold, and `false`, `null`, `undefined`, `0` and
//   `0n` mean the token never renders. Any
//   other test is a variable of its own, shared only by its ternary's two
//   arms. A forwarded caller token keeps its guard plus the forward's own,
//   and the caller's variables join the root's: in each root world it
//   renders exactly where the caller's rendered string holds it in the world
//   those variables pick, so the root's merge resolves the whole sequence
//   (root tokens before the forward, the caller's survivors, the root's
//   later tokens) and a member either merge dropped relieves nothing. Each
//   assignment of the variables that guard a read-group token is one
//   world; more than 10 such variables throws.
// - Component roots: a column-0 `export function`, `export default function`,
//   `function`, `export const Name =` or `const Name =` (async, generic and
//   typed forms included; a declared return type is skipped, its object
//   braces too) with a capitalized name. Its roots are the
//   parentless tags a `return` reaches with no `;`, `=>` or `function`
//   between while only the component's own function body is open (control
//   blocks don't count), or the expression body of the arrow. A transparent
//   root contributes each child as a root. A mount has one class set per root
//   (recursive, cycle-guarded); a same-file definition wins, then the one the
//   file's import names (`@/` or relative; a package import resolves to
//   none), else every exported definition of that name.
// - A root's className is its LAST writer in attribute order: an explicit
//   `className` (its own tokens, plus the mount's at each place its `{…}`
//   names `className` or reads it off `props` (`.`, `?.`, through `!` or
//   parentheses, `["className"]`), never as a `cn`/`clsx` object's key or
//   value or an arrow's own parameter, conditional in a conditional
//   operand, then resolved as above), or a spread, which may carry the
//   mount's className and so replaces every earlier writer with the mount's
//   tokens whenever the mount passes one, unless it spreads the rest of a
//   parameter pattern that took `className` out. A component with no root
//   found is read by its mount's tokens alone.
// - RIGID: in some world the class set holds `h-full` or `size-full`
//   (stylesheet-conditional counts), no unconditional `min-h-0`, it is not
//   certainly a scroll container, and it may be in flow
//   (read after resolution, so a merged later display member drops `hidden`
//   and an unmerged one makes it conditional). Overflow is read per axis
//   (`scrolls`): `overflow-*` sets both, `overflow-x-*`/`-y-*` one,
//   `sr-only` both `hidden` and `not-sr-only` both `visible`; on each axis
//   an important rule beats a plain one, then the group Tailwind 4.3.5
//   emits later wins (sr, not-sr, overflow, overflow-x, overflow-y), and a
//   stylesheet-conditional member leaves every value ranked above the first
//   certain one possible. The box scrolls when one axis must be `auto`,
//   `scroll` or `hidden` (CSS then computes the other's `visible` to `auto`
//   and `clip` to `hidden`), so a kept unconditional `sr-only` relieves
//   unless `not-sr-only` or `visible`/`clip` on both axes at least as
//   important resets it. A plain fill
//   yields to a kept unconditional important `sr-only` or `not-sr-only`,
//   whose `height` is `!important`; an important fill keeps its height, since
//   Tailwind 4.3.5 emits `.h-full!` and `.size-full!` after both.
// - In flow, per world: no unconditional `hidden`, and some possible
//   `position` other than `absolute` or `fixed`, read like an overflow axis:
//   the position group, `sr-only` (absolute) and `not-sr-only` (static), an
//   important rule beating a plain one, then the rule Tailwind 4.3.5 emits
//   later (`.sr-only`, `.not-sr-only`, the position group; within each every
//   `!x` first, then each `x` followed by its `x!`), `static` when none is
//   certain.
// - Transparent nodes, climbed through for parents and expanded for roots and
//   siblings: fragments, `Fragment`, `React.Fragment`, `Suspense`, `Activity`,
//   names ending `Context`, `Provider` or `ErrorBoundary`, and a lowercase tag
//   with an unconditional `contents` in its resolved class set (`!` markers
//   stripped; read with no mount, as RIGID reads it: a merged later display
//   member drops it, an unmerged one makes it conditional).
// - Siblings: the other child slots of the first non-transparent ancestor (one
//   direct child tag, or one top-level `{…}` child expression whose alternates
//   are one slot). A slot counts when it can paint in flow: a tag with a class
//   set in flow in some world; non-blank JSX text; an expression with one
//   VALUE ARM that counts. Arms: both results of `?:`, every operand of `||` and `??`, the last operand
//   of `&&`, recursively, parens trimmed. An arm holding JSX counts by its
//   tags; a tag-free arm counts unless blank or a literal that paints nothing
//   (`null`, `undefined`, `true`, `false`, a white-space-only string), a bare
//   identifier bound once in the file to JSX (a `let` or `var` only while
//   never assigned again) being read as that JSX. A
//   self-closing `<span … />` with no
//   spread, no `style`, a `className` absent or one string literal, and every
//   token on the closed non-box list (NON_BOX) doesn't count; a parent's
//   `space-y-*` makes every child count.
// - FAIL: rigid, at least one counted sibling, and the ancestor resolves to a
//   flex column in some world (`flex`/`inline-flex` with
//   `flex-col(-reverse)`, stylesheet-conditional counts), or there is no such
//   ancestor (a multi-child fragment handed to code the scan can't follow:
//   fail closed).
// ALLOWLIST rows are per-file counts with a rationale; a drifted count or a
// row with no finding fails, and so do zero files, zero component roots, zero
// rigid nodes, an unreadable file, a file holding U+2028, U+2029 or a lone
// CR (JS ends a `//` comment there, the masker only at LF), a tag that never
// closes and a `className` value running past its tag.
// OUT OF SIGHT, closed list (each shape is deliberately unmodelled; a new
// one joins this list or the model, never neither):
//  1. Classes from constants, props, a template's `${...}` values or a
//     spread's object (only string literals and `cn`/`clsx` object keys in
//     the expression are read); a call's result (only a root
//     `cn`/`clsx`/`twMerge` call passes its arguments through; every other
//     call's literals read as conditional); and an element access's result.
//  2. Variant-prefixed classes (`md:min-h-0`), and how a variant member
//     overrides a base one at that breakpoint or state.
//  3. tailwind-merge groups the guard doesn't read, a custom merge config,
//     and conflicts the merge leaves to the stylesheet across groups it
//     doesn't read (`max-h-*` against `h-full`, `inset-*`, `basis-*`).
//  4. A component that lays `children` out in an inner column (only its root
//     is read).
//  5. A root returned any other way (`memo` / `forwardRef` call forms), or
//     reached through `lazy()` (the DiffSurfaceLazy wrappers) or a name the
//     scan can't resolve: its mount classes are taken as its box's.
//  6. A parentless tag handed to a helper the component returns
//     (`return shell(<X />)`), read as a root whatever the helper wraps it in.
//  7. A root that receives `className` under another prop name, forwards it
//     through a local (`const base = cn(…, className)`) or reads it off an
//     object not named `props`: read as "not read", which drops a mount's
//     `h-full` (one live instance, src/features/actions/status.tsx, an icon).
//  8. A rest taken out in the body (`const { className, ...rest } = props`),
//     read as carrying the mount's className, which drops the root's tokens.
//  9. A rigid tag bound to a local and placed by name (read where written).
// 10. Whether an unfollowed container really is a column; a block (non-flex)
//     parent of definite height; a `gap-*` the column adds around an empty
//     span; a conditional or variant `contents`, and a root's `contents` that
//     its mount's className overrides.
// 11. A `{items.map(…)}` (any arm holding JSX that isn't one element) is read
//     by its tags alone, so a string a callback or call returns beside JSX
//     (`render("x", <A />)`) is not counted, and repeated rigid items never
//     count as siblings of each other.
// 12. The left operand of `&&`, which renders when it is `0` or `NaN`.
// 13. Whether the content can actually outgrow the space.
// 14. Compound (`+=` and friends) and destructuring writes to a `let` or
//     `var` binding: not counted as writes, so its initializer still stands.
// 15. An arrow's unparenthesized function return type
//     (`(): () => void => …`): its `=>` is read as the arrow.
// 16. Correlation between conditions of different tags (the rigid node, its
//     siblings and its host): each tag's worlds are taken as independent.
// 17. A call or getter between two reads of the same plain reference can
//     change its value, and the scan reads each plain reference as one
//     variable per className value.
import assert from "node:assert/strict";
import { posix } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CLOSE,
  EXPR_KEYWORDS,
  EXPR_OPENERS,
  hasSpread,
  lineOf,
  loadCorpus,
  maskNonCode,
  matchBrace,
  OPEN,
  ScanError,
  srcEntries,
} from "./lib/ts-mask.mjs";

/** The installed TypeScript, which parses each `{...}` className, or null
 *  where node_modules is absent (the guards job runs this file without it):
 *  every test that scans then skips (node:test reads `skip` when `test()`
 *  runs, so this settles before the first call). */
let ts = null;
let scanSkip = false;
try {
  ts = (await import("typescript")).default;
} catch (err) {
  if (process.env.GD_EXPECT_DEPS || err?.code !== "ERR_MODULE_NOT_FOUND")
    throw err;
  scanSkip =
    "needs node_modules (typescript), frontend.yml's installed step is the enforced run";
}

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TESTS = "src/test/";
const VENDORED = "src/components/ui/";

/** Reviewed findings, `{ count, rationale }` per file. */
const ALLOWLIST = {};

const FILL = /^(?:h-full|size-full)$/;
/** Overflow relieves through `scrolls`, read per axis, and position
 *  through `inFlowWorld`. */
const RELIEF = /^min-h-0$/;
/** A child expression that paints nothing in a flex column: React renders
 *  these literals as nothing, and a flex container drops white-space-only
 *  text. */
const NON_RENDERING = /^(?:null|undefined|false|true|(["'`])\s*\1)$/;
const CONTROL = new Set(["if", "for", "while", "switch", "catch", "with"]);
const BLOCK_WORDS = new Set(["else", "try", "finally", "do"]);

/** Tokens that give an empty span no box: outlines, rings, `sr-only`, text
 *  colours, cursor, selection and pointer-events, and focus outline/ring. */
const NON_BOX = (tok) =>
  /^(?:focus-visible|focus):(?:outline|ring)(?:-|$)/.test(tok) ||
  /^(?:outline(?:-.+)?|ring(?:-.+)?|sr-only|cursor-.+|select-.+|pointer-events-.+)$/.test(
    tok,
  ) ||
  (/^text-./.test(tok) &&
    !/^text-(?:xs|sm|base|lg|\d*xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|\[)/.test(
      tok,
    ));

const MESSAGE = (rel, line, name, n) =>
  `${rel}:${line}: ${name} takes its parent's whole height (h-full) beside ${n} in-flow sibling(s) in a flex column; give it, or its component's root, min-h-0 (flex-1 min-h-0 to take the rest), or mount it alone in a min-h-0 flex-1 box`;

/** A token's utility, or "" when a variant prefix guards it (a `:` outside
 *  `[…]`/`(…)`); an important `!` is stripped. */
function readToken(tok) {
  let depth = 0;
  for (const c of tok) {
    if (c === "[" || c === "(") depth++;
    else if ((c === "]" || c === ")") && depth > 0) depth--;
    else if (c === ":" && depth === 0) return "";
  }
  // `!` at both ends: Tailwind 4.3.5 emits no rule for it.
  if (/^!.*!$/.test(tok)) return "";
  return tok.replace(/^!|!$/g, "");
}

/** tailwind-merge 3.7.1's default class groups (`getDefaultConfig`) holding a
 *  utility this guard reads, each with every value the group accepts; the
 *  agreement test below re-checks them against the installed package. */
const isNum = (v) => v !== "" && !Number.isNaN(Number(v));
const SIZING = (v) =>
  /^\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/.test(v) ||
  /^(?:auto|full|dvw|dvh|lvw|lvh|svw|svh|min|max|fit|px)$/.test(v) ||
  isNum(v) ||
  /^\[.+\]$/.test(v) ||
  /^\(.+\)$/.test(v);
const OVERFLOW = /^(?:auto|hidden|clip|visible|scroll)$/;
const TW_GROUPS = [
  [
    "display",
    (u) =>
      /^(?:block|inline-block|inline|flex|inline-flex|table|inline-table|table-caption|table-cell|table-column|table-column-group|table-footer-group|table-header-group|table-row-group|table-row|flow-root|grid|inline-grid|contents|list-item|hidden)$/.test(
        u,
      ),
  ],
  ["sr", (u) => u === "sr-only"],
  ["not-sr", (u) => u === "not-sr-only"],
  ["position", (u) => /^(?:static|fixed|absolute|relative|sticky)$/.test(u)],
  ["overflow-x", (u) => /^overflow-x-/.test(u) && OVERFLOW.test(u.slice(11))],
  ["overflow-y", (u) => /^overflow-y-/.test(u) && OVERFLOW.test(u.slice(11))],
  ["overflow", (u) => /^overflow-/.test(u) && OVERFLOW.test(u.slice(9))],
  [
    "flex-direction",
    (u) => /^flex-(?:row|row-reverse|col|col-reverse)$/.test(u),
  ],
  [
    "min-h",
    (u) =>
      u.startsWith("min-h-") &&
      (/^(?:screen|lh|none)$/.test(u.slice(6)) || SIZING(u.slice(6))),
  ],
  [
    "h",
    (u) =>
      u.startsWith("h-") &&
      (/^(?:screen|lh)$/.test(u.slice(2)) || SIZING(u.slice(2))),
  ],
  ["size", (u) => u.startsWith("size-") && SIZING(u.slice(5))],
];
/** The groups a later kept member of a group also drops
 *  (`conflictingClassGroups`, read groups only). */
const TW_CONFLICTS = {
  overflow: ["overflow-x", "overflow-y"],
  size: ["h"],
  sr: [
    ...["not-sr", "position", "size", "h"],
    ...["overflow", "overflow-x", "overflow-y"],
  ],
  "not-sr": ["sr"],
};
/** Group pairs whose utilities set one CSS property the guard reads, read
 *  symmetrically: where the merge keeps both, the stylesheet decides. The
 *  overflow groups set their axes apart, which `scrolls` resolves. */
const TW_SHARED = { size: ["h"] };
/** The rules setting `position` in the order Tailwind 4.3.5 emits them
 *  (measured), each one class so the later wins: `.sr-only` (absolute),
 *  `.not-sr-only` (static), then the position group; within each, every
 *  `!x` first, then each `x` followed by its `x!`. */
const POS_ORDER = ["absolute", "fixed", "relative", "static", "sticky"];
const POS_GROUPS = [["sr-only"], ["not-sr-only"], POS_ORDER];
const POS_RULES = POS_GROUPS.reduce((n, g) => n + 3 * g.length, 0);
const posRank = (tok) => {
  let base = 0;
  for (const values of POS_GROUPS) {
    const r = values.indexOf(readToken(tok));
    if (r >= 0) {
      if (tok.startsWith("!")) return base + r;
      return base + values.length + 2 * r + (tok.endsWith("!") ? 1 : 0);
    }
    base += 3 * values.length;
  }
  return -1;
};

const twGroup = (tok) => {
  const u = readToken(tok);
  return u ? TW_GROUPS.find(([, test]) => test(u))?.[0] : undefined;
};
const important = (tok) => /^!|!$/.test(tok);
/** The group tailwind-merge files a token under: the part before its last
 *  top-level `/` when that is a read utility (its postfix fallback), else
 *  the whole utility's. Tailwind 4.3.5 emits no rule for a token only the
 *  fallback groups (`min-h-full/50`; integer fractions such as `h-1/2` are
 *  values and emit, measured), so such a token merges and sets nothing. */
const mergeGroup = (tok) => {
  const u = readToken(tok);
  let depth = 0;
  let at = -1;
  for (let i = 0; i < u.length; i++) {
    if (u[i] === "[" || u[i] === "(") depth++;
    else if ((u[i] === "]" || u[i] === ")") && depth > 0) depth--;
    else if (u[i] === "/" && depth === 0) at = i;
  }
  return (at > 0 && twGroup(u.slice(0, at))) || twGroup(tok);
};

/** The tokens of one box after its class string resolves, every input token
 *  present (one world), `merged` when tailwind-merge built it (`cn`). Merged,
 *  walking from the end, a kept member drops earlier members of its group or
 *  of a group it conflicts with; a dropped member drops nothing. Unmerged, or
 *  for a TW_SHARED pair both kept, the stylesheet's order decides: of two
 *  position utilities the later-emitted stays, any other differing pair
 *  becomes conditional. An important (`!`) member beats a plain one in any
 *  order. */
function twResolve(tokens, merged) {
  const info = tokens.map((t) => ({
    g: twGroup(t.tok),
    mg: mergeGroup(t.tok),
    imp: important(t.tok),
    u: readToken(t.tok),
  }));
  const removes = (b, a) => b.mg === a.mg || TW_CONFLICTS[b.mg]?.includes(a.mg);
  const shares = (b, a) =>
    b.g === a.g ||
    TW_SHARED[b.g]?.includes(a.g) ||
    TW_SHARED[a.g]?.includes(b.g);
  const res = [];
  for (let i = tokens.length - 1; i >= 0; i--) {
    const a = info[i];
    let cond = false;
    let dropped = false;
    let byMerge = false;
    info.forEach((b, j) => {
      if (j === i || !a.mg || !b.mg) return;
      const drop =
        b.imp === a.imp && merged && j > i && !res[j].byMerge && removes(b, a);
      // A member only the postfix fallback groups takes part in the merge alone.
      if (!a.g || !b.g) {
        if (drop) {
          dropped = true;
          byMerge = true;
        }
        return;
      }
      if (!shares(b, a) && !drop) return;
      if (b.imp !== a.imp ? b.imp : drop) {
        dropped = true;
        if (b.imp === a.imp) byMerge = true;
      } else if (b.imp !== a.imp) {
        return;
      } else if (!merged && a.g === "position" && b.g === "position") {
        if (b.u !== a.u && posRank(tokens[j].tok) > posRank(tokens[i].tok))
          dropped = true;
      } else if (!(merged && j < i && removes(a, b)) && b.u !== a.u) {
        cond = true;
      }
    });
    res[i] = { dropped, cond, byMerge };
  }
  const out = tokens.flatMap((t, i) =>
    res[i].dropped ? [] : [res[i].cond ? { ...t, cond: true } : t],
  );
  out.rendered = tokens.filter((_, i) => !res[i].byMerge);
  return out;
}

/** More variables than this on read-group tokens throws, bounding a
 *  resolution at 2^10 `twResolve` calls (the corpus peaks at 5, one writer
 *  in src/features/repository/CleanupBranchesDialog.tsx, measured
 *  2026-11-29). */
const WORLD_CAP = 10;
let freshVars = 0;
/** A variable no other guard shares: sound, since it only adds worlds. */
const freshVar = () => [`?${freshVars++}`, true];
/** A token's guard, or a fresh variable for a conditional token that carries
 *  none (a caller's stylesheet-conditional token). */
const guardOf = (t) =>
  t.cond ? (t.guard?.length ? t.guard : [freshVar()]) : [];

/** `tokens` resolved once per assignment of the variables that guard a
 *  read-group token (`.worlds`, each a `twResolve` output), and combined in
 *  input order: there a token is `cond` when it carries a guard, or is absent
 *  or stylesheet-conditional in some world. `site` (`rel:line`) names the
 *  writer in the cap's refusal. */
function worldResolve(tokens, merged, site = "") {
  const guards = tokens.map((t) => (t.gate ? t.guard : guardOf(t)));
  const vars = [];
  tokens.forEach((t, i) => {
    if (!mergeGroup(t.tok)) return;
    for (const v of [...guards[i].map(([v]) => v), ...(t.gate?.vars ?? [])])
      if (!vars.includes(v)) vars.push(v);
  });
  if (vars.length > WORLD_CAP) {
    throw new ScanError(
      `${site}: a className holds more than ${WORLD_CAP} conditions the guard reads`,
    );
  }
  const worlds = [];
  for (let m = 0; m < 1 << vars.length; m++) {
    const holds = ([v, pol]) => {
      const k = vars.indexOf(v);
      return k < 0 || ((m >> k) & 1) === (pol ? 1 : 0);
    };
    const present = tokens.flatMap((t, i) =>
      guards[i].every(holds) && (!t.gate || t.gate.has(holds))
        ? [{ ...t, cond: false, ix: i }]
        : [],
    );
    worlds.push(twResolve(present, merged));
  }
  const out = tokens.flatMap((t, i) => {
    const seen = worlds.map((w) => w.find((x) => x.ix === i));
    if (!worlds.some((w) => w.rendered.some((x) => x.ix === i))) return [];
    const cond = guards[i].length > 0 || seen.some((x) => !x || x.cond);
    return [{ ...t, cond, guard: guards[i], src: i }];
  });
  out.worlds = worlds;
  out.vars = vars;
  return out;
}

/** A forwarded caller token renders in a root world exactly where the
 *  caller's rendered string holds it (`.rendered`: only its merge drops
 *  a member there), in the caller world that the root
 *  world's values of the caller's variables pick (`src` indexes the
 *  caller's tokens): a member the caller's merge dropped there renders
 *  nothing. */
const gateOf = (mount, src) => ({
  vars: mount.vars,
  has: (holds) => {
    let k = 0;
    mount.vars.forEach((v, j) => {
      if (holds([v, true])) k |= 1 << j;
    });
    return mount.worlds[k].rendered.some((x) => x.ix === src);
  },
});

const anyRead = (set, re, uncond = false) =>
  set.some((t) => (!uncond || !t.cond) && re.test(readToken(t.tok)));
const worldsOf = (set) => set.worlds ?? [set];
/** The values a property may take in world `w`, from `decls` ranked by the
 *  cascade: a stylesheet-conditional member may not apply, so each one
 *  ranked above the first certain member stays possible, and `initial`
 *  when none is certain. */
function possible(decls, initial) {
  decls.sort((a, b) => b.rank - a.rank);
  const out = new Set();
  for (const d of decls) {
    out.add(d.v);
    if (!d.t.cond) {
      for (const e of decls) if (e.rank === d.rank) out.add(e.v);
      return out;
    }
  }
  return out.add(initial);
}
/** In flow: no unconditional `hidden`, and some possible `position` that
 *  isn't `absolute` or `fixed` (an important rule beats a plain one, then
 *  the later-emitted rule wins, POS_GROUPS). */
const inFlowWorld = (w) => {
  if (anyRead(w, /^hidden$/, true)) return false;
  const decls = w.flatMap((t) => {
    const u = readToken(t.tok);
    const r = posRank(t.tok);
    if (!u || r < 0) return [];
    const v = { "sr-only": "absolute", "not-sr-only": "static" }[u] ?? u;
    return [{ v, rank: important(t.tok) ? r + POS_RULES : r, t }];
  });
  return [...possible(decls, "static")].some(
    (v) => v !== "absolute" && v !== "fixed",
  );
};
const inFlow = (set) => worldsOf(set).some(inFlowWorld);
/** The groups setting `overflow-x`/`-y` in Tailwind 4.3.5's emit order
 *  (measured): `.sr-only` sets both `hidden`, `.not-sr-only` both
 *  `visible`, and every rule of a group, important ones included, precedes
 *  the next group's: an important rule beats a plain one, and between equals
 *  the later group wins. */
const AXIS_ORDER = ["sr", "not-sr", "overflow", "overflow-x", "overflow-y"];
const axisValue = (t, axis) => {
  const g = twGroup(t.tok);
  const u = readToken(t.tok);
  if (g === "sr") return "hidden";
  if (g === "not-sr") return "visible";
  if (g === "overflow") return u.slice(9);
  return g === `overflow-${axis}` ? u.slice(11) : null;
};
/** The values `axis` may take in world `w` (`possible`). */
const axisValues = (w, axis) =>
  possible(
    w.flatMap((t) => {
      const v = axisValue(t, axis);
      const k = AXIS_ORDER.indexOf(twGroup(t.tok));
      if (v === null) return [];
      return [{ v, rank: important(t.tok) ? k + AXIS_ORDER.length : k, t }];
    }),
    "visible",
  );
/** Whether the box is a scroll container in world `w` (its automatic
 *  minimum height then 0) whatever the conditional members do: CSS Overflow
 *  3 computes `visible` to `auto` and `clip` to `hidden` when the other axis
 *  is neither, so only both axes able to stay `visible` or `clip` fail. */
const scrolls = (w) =>
  !["x", "y"].every((axis) =>
    [...axisValues(w, axis)].some((v) => v === "visible" || v === "clip"),
  );
/** A fill that sets the box's height: an important `sr-only`/`not-sr-only`
 *  sets `height: 1px`/`auto` `!important`, which beats a plain fill, while
 *  Tailwind 4.3.5 emits every fill spelling after both, so an important fill
 *  wins. */
const fills = (w) => {
  const pinned = w.some(
    (t) =>
      !t.cond &&
      important(t.tok) &&
      /^(?:not-)?sr-only$/.test(readToken(t.tok)),
  );
  return w.some(
    (t) => FILL.test(readToken(t.tok)) && (important(t.tok) || !pinned),
  );
};
// A box out of flow takes no space in the column, so it can't overflow it.
const isRigid = (set) =>
  worldsOf(set).some(
    (w) =>
      fills(w) && !anyRead(w, RELIEF, true) && !scrolls(w) && inFlowWorld(w),
  );
const isColumn = (set) =>
  worldsOf(set).some(
    (w) =>
      anyRead(w, /^(?:inline-)?flex$/) && anyRead(w, /^flex-col(?:-reverse)?$/),
  );

const skipWs = (s, i) => {
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
};

/** The masker's expression-start test, read on the masked text: whether a `<`
 *  at `i` opens JSX rather than a comparison or a type argument. */
function exprStartAt(masked, i) {
  let k = i - 1;
  while (k >= 0 && /\s/.test(masked[k])) k--;
  if (k < 0) return true;
  if (/[\w$]/.test(masked[k])) {
    let s = k;
    while (s > 0 && /[\w$]/.test(masked[s - 1])) s--;
    if (masked[s - 1] === "." && masked[s - 2] !== ".") return false;
    const word = masked.slice(s, k + 1);
    return word !== "of" && EXPR_KEYWORDS.has(word);
  }
  if (masked[k] === "!") {
    let s = k;
    while (s > 0 && masked[s - 1] === "!") s--;
    if (s > 0 && /[\w$)\]`]/.test(masked[s - 1])) return false;
  }
  return EXPR_OPENERS.has(masked[k]);
}

/** Past the `<…>` type parameter list opening at `i`. */
function skipAngles(masked, i) {
  let depth = 0;
  for (; i < masked.length; i++) {
    if (masked[i] === "<") depth++;
    else if (masked[i] === ">" && masked[i - 1] !== "=" && --depth === 0) {
      return i + 1;
    }
  }
  throw new ScanError("unreadable type parameters");
}

/** Whether offset `i` of the opening tag at `s` sits outside every
 *  attribute's `{…}` value. */
function topLevel(masked, s, i) {
  let depth = 0;
  for (let k = s; k < i; k++) {
    if (masked[k] === "{") depth++;
    else if (masked[k] === "}") depth--;
  }
  return depth === 0;
}

/** One file's JSX trees: `trees` in code (attribute-value trees included,
 *  flagged `inAttr`), every node in `nodes`. */
function parseJsx(text, masked) {
  const nodes = [];
  const trees = [];
  const fail = (what, at) => {
    throw new ScanError(`${what} at line ${lineOf(text, at)}`);
  };

  /** Trees in the code range [from, to). */
  function codeTrees(from, to, sink, inAttr) {
    for (let i = from; i < to; i++) {
      if (masked[i] !== "<" || !exprStartAt(masked, i)) continue;
      if (!/[A-Za-z_$>]/.test(masked[skipWs(masked, i + 1)] ?? "")) continue;
      const node = element(i, inAttr);
      if (!node) continue;
      sink(node);
      i = node.end - 1;
    }
  }

  /** The element at `start`, or null for a generic parameter list. */
  function element(start, inAttr) {
    let i = skipWs(masked, start + 1);
    const name = /^[\w$.:-]*/.exec(masked.slice(i))[0];
    i += name.length;
    if (name && /^\s*(?:,|extends\b)/.test(masked.slice(i))) return null;
    if (name && masked[i] === "<") i = skipAngles(masked, i);
    let e = i;
    for (let depth = 0; ; e++) {
      if (e >= masked.length) fail("a tag that never closes", start);
      const c = masked[e];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    const selfClosing = masked[e - 1] === "/";
    if (!selfClosing && name && /^\s*\(/.test(masked.slice(e + 1))) {
      return null;
    }
    const node = {
      name,
      start,
      open: [start, e + 1],
      selfClosing,
      slots: [],
      parent: null,
      inAttr,
    };
    nodes.push(node);
    // Attribute-value trees stand alone.
    for (let k = i, depth = 0; k < e; k++) {
      if (masked[k] === "{") {
        if (depth === 0) {
          const close = matchBrace(masked, k);
          if (close < 0 || close > e) fail("an attribute never ends", k);
          codeTrees(k + 1, close, (t) => trees.push(t), true);
          k = close;
          continue;
        }
        depth++;
      } else if (masked[k] === "}") depth--;
    }
    if (selfClosing) {
      node.end = e + 1;
      return node;
    }
    for (let j = e + 1; ; ) {
      if (j >= masked.length) fail("a tag that never closes", start);
      const c = masked[j];
      if (c === "{") {
        const close = matchBrace(masked, j);
        if (close < 0) fail("a child expression never ends", j);
        const slot = { kind: "expr", start: j, end: close + 1, trees: [] };
        codeTrees(
          j + 1,
          close,
          (t) => {
            t.parent = node;
            slot.trees.push(t);
          },
          inAttr,
        );
        node.slots.push(slot);
        j = close + 1;
      } else if (c === "<") {
        const k = skipWs(masked, j + 1);
        if (masked[k] === "/") {
          const end = masked.indexOf(">", k);
          if (end < 0 || masked.slice(k + 1, end).trim() !== name) {
            fail("a tag that never closes", start);
          }
          node.end = end + 1;
          return node;
        }
        const child = element(j, inAttr);
        if (!child) fail("unreadable JSX child", j);
        child.parent = node;
        node.slots.push({ kind: "tag", node: child });
        j = child.end;
      } else if (/\S/.test(text[j])) {
        // JSX text is blanked in the mask, so a run is read from the raw text.
        let k = j;
        while (k < masked.length && masked[k] !== "{" && masked[k] !== "<") k++;
        node.slots.push({ kind: "text", start: j, end: k, trees: [] });
        j = k;
      } else j++;
    }
  }

  codeTrees(0, masked.length, (t) => trees.push(t), false);
  return { nodes, trees };
}

/** Kind names from TypeScript's public `SyntaxKind` enum: per value, the
 *  first name that isn't a `First`/`Last` range marker. Built on first use,
 *  since `ts` is null where node_modules is absent. */
let kindNames = null;
function kindName(kind) {
  if (!kindNames) {
    kindNames = new Map();
    for (const [name, value] of Object.entries(ts.SyntaxKind)) {
      if (
        typeof value === "number" &&
        !kindNames.has(value) &&
        !/^(?:First|Last)/.test(name)
      )
        kindNames.set(value, name);
    }
  }
  return kindNames.get(kind) ?? `SyntaxKind ${kind}`;
}

const unreadable = (f, at, what) =>
  new ScanError(
    `${f.rel}:${lineOf(f.text, at)}: a className holds ${what}, which the scan can't read`,
  );

/** JS `\s` outside the ASCII white space a class attribute splits on. */
const ODD_SPACE = /[^\S\t\n\f\r ]/;
const oddSpace = (s) => {
  const c = ODD_SPACE.exec(s)?.[0];
  const hex = c?.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
  return (
    c && ` holding white space a class attribute doesn't split on (U+${hex})`
  );
};

/** Throws on a `className="..."` string that renders other than its text
 *  splits: white space a class attribute doesn't split on, or a character
 *  reference, which JSX decodes. Only a `;`-ended reference counts, so a
 *  `[&...]` variant reads. */
function refusePlainClass(f, at, s) {
  const ref = /&(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);/i.exec(s)?.[0];
  const detail =
    oddSpace(s) ?? (ref && ` holding the character reference \`${ref}\``);
  if (detail) throw unreadable(f, at, `\`StringLiteral\`${detail}`);
}

/** The `{...}` className value at [v, end) parsed as one TSX expression: a
 *  node at wrapper position `p` sits at file offset `p + v`. Throws when it
 *  doesn't parse, or escapes its braces (`a), (b` parses cleanly as a comma
 *  expression). */
function parseClassExpr(f, v, end) {
  const wrap = `(${f.text.slice(v + 1, end - 1)})`;
  const sf = ts.createSourceFile(
    "className.tsx",
    wrap,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  // A runtime property of TypeScript 6.0.3's SourceFile, absent from its
  // .d.ts.
  const [diag] = sf.parseDiagnostics;
  if (diag) {
    const what = ts.flattenDiagnosticMessageText(diag.messageText, " ");
    throw new ScanError(
      `${f.rel}:${lineOf(f.text, diag.start + v)}: a className doesn't parse: ${what}`,
    );
  }
  const [statement, ...rest] = sf.statements;
  const top =
    statement && ts.isExpressionStatement(statement)
      ? statement.expression
      : null;
  if (
    rest.length ||
    !top ||
    !ts.isParenthesizedExpression(top) ||
    top.getStart(sf) !== 0 ||
    top.end !== wrap.length
  ) {
    throw new ScanError(
      `${f.rel}:${lineOf(f.text, v)}: a className escapes its braces`,
    );
  }
  return { sf, root: top.expression, v };
}

/** A test that names one variable: an identifier with `.`/`?.` steps. */
const plain = (n) =>
  ts.isIdentifier(n) ||
  (ts.isPropertyAccessExpression(n) &&
    ts.isIdentifier(n.name) &&
    plain(n.expression));

/** Throws on any node of a parsed className outside the header's allow-list,
 *  naming the site and its kind. It visits only the children the list names,
 *  so an unlisted child can't slip through; a type is accepted only as an
 *  arrow's parameter or return type, and never walked. */
function refuseUnlisted(f, { sf, root, v }) {
  const K = ts.SyntaxKind;
  const refuse = (n, detail = "") => {
    throw unreadable(f, n.getStart(sf) + v, `\`${kindName(n.kind)}\`${detail}`);
  };
  const op = (kind) => ` \`${ts.tokenToString(kind)}\``;
  const number = (n) =>
    n.kind === K.NumericLiteral || n.kind === K.BigIntLiteral;
  const signed = (n) =>
    number(n) ||
    (ts.isPrefixUnaryExpression(n) &&
      (n.operator === K.MinusToken || n.operator === K.PlusToken) &&
      number(n.operand));
  // Narrowed to the lone relational the owner ruled readable: a plain
  // reference or a number on each side, on one line.
  const lone = (n) =>
    (plain(n.left) || signed(n.left)) &&
    (plain(n.right) || signed(n.right)) &&
    !f.text.slice(n.left.getStart(sf) + v, n.right.end + v).includes("\n");
  const BINARY = new Set([
    K.AmpersandAmpersandToken,
    K.BarBarToken,
    K.QuestionQuestionToken,
    K.EqualsEqualsEqualsToken,
    K.ExclamationEqualsEqualsToken,
    K.EqualsEqualsToken,
    K.ExclamationEqualsToken,
    K.InstanceOfKeyword,
    K.InKeyword,
  ]);
  const ORDERING = new Set([
    K.LessThanToken,
    K.GreaterThanToken,
    K.LessThanEqualsToken,
    K.GreaterThanEqualsToken,
  ]);
  const literal = (n) => {
    const odd = oddSpace(n.text);
    if (odd) refuse(n, odd);
  };
  const visit = (n) => {
    switch (n.kind) {
      case K.StringLiteral:
      case K.NoSubstitutionTemplateLiteral:
        return literal(n);
      case K.TemplateExpression:
        literal(n.head);
        for (const span of n.templateSpans) {
          visit(span.expression);
          literal(span.literal);
        }
        return;
      case K.NumericLiteral:
      case K.BigIntLiteral:
      case K.TrueKeyword:
      case K.FalseKeyword:
      case K.NullKeyword:
      case K.Identifier:
        return;
      case K.ParenthesizedExpression:
      case K.NonNullExpression:
        return visit(n.expression);
      case K.PrefixUnaryExpression:
        if (n.operator !== K.ExclamationToken && !signed(n)) {
          refuse(n, op(n.operator));
        }
        return visit(n.operand);
      case K.BinaryExpression: {
        const kind = n.operatorToken.kind;
        if (ORDERING.has(kind)) {
          if (!lone(n)) {
            refuse(
              n,
              `${op(kind)} outside a lone comparison of plain references or numbers on one line`,
            );
          }
        } else if (!BINARY.has(kind)) refuse(n, op(kind));
        visit(n.left);
        return visit(n.right);
      }
      case K.ConditionalExpression:
        visit(n.condition);
        visit(n.whenTrue);
        return visit(n.whenFalse);
      case K.CallExpression:
        if (n.typeArguments) refuse(n, " with type arguments");
        visit(n.expression);
        for (const arg of n.arguments) visit(arg);
        return;
      case K.PropertyAccessExpression:
        if (!ts.isIdentifier(n.name)) refuse(n.name);
        return visit(n.expression);
      case K.ElementAccessExpression:
        visit(n.expression);
        return visit(n.argumentExpression);
      case K.ObjectLiteralExpression:
        for (const p of n.properties) {
          const assigns = ts.isPropertyAssignment(p);
          if (!assigns && !ts.isShorthandPropertyAssignment(p)) refuse(p);
          // `{ "min-h-0"?: true }` and `{ async "min-h-0": true }` parse
          // without a diagnostic.
          if (p.modifiers?.length || p.questionToken || p.exclamationToken) {
            refuse(p);
          }
          if (assigns) {
            if (!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name)) {
              refuse(p.name);
            }
            visit(p.name);
            visit(p.initializer);
          } else {
            if (p.objectAssignmentInitializer) refuse(p);
            visit(p.name);
          }
        }
        return;
      case K.ArrayLiteralExpression:
        for (const element of n.elements) visit(element);
        return;
      case K.ArrowFunction:
        if (n.modifiers?.length || n.typeParameters) refuse(n);
        for (const p of n.parameters) {
          if (!ts.isIdentifier(p.name)) refuse(p.name);
          if (p.dotDotDotToken || p.questionToken || p.modifiers?.length) {
            refuse(p);
          }
          if (p.initializer) visit(p.initializer);
        }
        return visit(n.body);
      default:
        refuse(n);
    }
  };
  visit(root);
}

/** Literal keyword tests: [truthy, nullish]. */
const CONSTANT_TESTS = new Map([
  ["true", [true, false]],
  ["false", [false, false]],
  ["null", [false, true]],
  ["undefined", [false, true]],
]);
/** The callees whose arguments a root call passes through as classes. */
const MERGE_CALLEES = new Set(["cn", "clsx", "twMerge"]);
/** The merge callees that read an object's keys and an array's members. */
const OBJECT_MERGES = new Set(["cn", "clsx"]);
const GLUED = " glued to a `${...}` value that adds text";
const GLUED_UNREAD = " glued to a `${...}` value the scan doesn't read";
const GLUED_FORWARD = " glued to a forward of the caller's className";
const IN_SUBSTITUTION = " inside a `${...}`";
const STRAY_OBJECT = " outside a `cn`/`clsx` value or another call's arguments";
const STRAY_ARRAY = " outside a `cn`/`clsx` value";
const MEMBER_OBJECT = " as a member object or call receiver";
const ELEMENT_OBJECT = " as an element-access object";

/** A parsed className value's class spans `{ s, at, cond, guard }` and
 *  forwards `{ at, cond, guard }`, read off the AST the allow-list passed
 *  (header: Class tokens, Worlds); `writer` keys its tests. A span is a
 *  literal's cooked text (one per token outside `value`) at its quote, or a
 *  template segment's token at the segment's first character; a forward's
 *  guard is null where it never renders. A node's `mode`: `value` renders as
 *  written, `test` and `opaque` give each token a fresh variable, `drop`
 *  never renders. Its place: `merged` is a `cn`/`clsx` value (an argument or
 *  a merged array's member, through `?:` results and final operands), `args`
 *  sits inside another call's arguments, `sub` inside a `${...}`. */
function readClass(f, { sf, root, v }, writer) {
  const K = ts.SyntaxKind;
  const TIERS = new Map([
    [K.AmpersandAmpersandToken, "and"],
    [K.BarBarToken, "or"],
    [K.QuestionQuestionToken, "or"],
  ]);
  const COMPARISONS = new Set([
    K.EqualsEqualsEqualsToken,
    K.ExclamationEqualsEqualsToken,
    K.EqualsEqualsToken,
    K.ExclamationEqualsToken,
    K.InstanceOfKeyword,
    K.InKeyword,
    K.LessThanToken,
    K.GreaterThanToken,
    K.LessThanEqualsToken,
    K.GreaterThanEqualsToken,
  ]);
  const MEMBER_LITERALS = new Set([
    K.StringLiteral,
    K.NoSubstitutionTemplateLiteral,
    K.TemplateExpression,
    K.ObjectLiteralExpression,
    K.ArrayLiteralExpression,
  ]);
  const TABLES = new Set([K.ObjectLiteralExpression, K.ArrayLiteralExpression]);
  const spans = [];
  const forwards = [];
  const at = (n) => n.getStart(sf) + v;
  const refuse = (n, detail) => {
    throw unreadable(f, at(n), `\`${kindName(n.kind)}\`${detail}`);
  };
  const op = (kind) => ` \`${ts.tokenToString(kind)}\``;
  const strip = (n) =>
    ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n)
      ? strip(n.expression)
      : n;
  /** Whether a numeric or bigint literal is a zero (`0`, `0.0`, `0x0n`). */
  const zero = (n) =>
    ts.isNumericLiteral(n)
      ? Number(n.text) === 0
      : /^(?:0[box])?0+n$/i.test(n.text);
  const guardIn = (st) =>
    st.mode === "value" ? [...st.guard] : [...st.guard, freshVar()];
  const span = (s, pos, guard) =>
    spans.push({ s, at: pos, cond: guard.length > 0, guard });
  /** A literal's text behind `add`: whole in `value`, one span per token
   *  with a variable of its own in `test` and `opaque`. */
  const leaf = (s, pos, st, add = []) => {
    if (st.mode === "drop") return;
    if (st.mode === "value") return span(s, pos, [...st.guard, ...add]);
    for (const tok of s.split(/\s+/)) {
      if (tok) span(tok, pos, [...st.guard, ...add, freshVar()]);
    }
  };
  const placed = (st) => st.mode === "value" || st.mode === "test";
  /** A place whose value reaches no class as written. */
  const opaque = (st) => ({
    ...st,
    mode: st.mode === "drop" ? "drop" : "opaque",
    merged: false,
  });
  /** A place that never renders. */
  const unseen = (st) => ({ ...st, mode: "drop", merged: false });
  const behind = (st, add) =>
    add === null
      ? { ...st, mode: "drop" }
      : { ...st, guard: [...st.guard, ...add] };

  /** The guard `node` adds where it tests `pol` (`nullish`: as `??`'s left),
   *  or null where that arm never renders. It reads through parentheses, `x!`
   *  and `!` (a `!`-led test is a boolean, never nullish); a plain reference
   *  is one variable per writer, any other test one of its own. */
  const testOf = (node, pol, nullish = false) => {
    let n = node;
    let p = pol;
    for (;;) {
      if (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n)) {
        n = n.expression;
      } else if (
        ts.isPrefixUnaryExpression(n) &&
        n.operator === K.ExclamationToken
      ) {
        if (nullish) return null;
        p = !p;
        n = n.operand;
      } else break;
    }
    // A number is never nullish, and only a zero is falsy.
    const constant =
      ts.isNumericLiteral(n) || ts.isBigIntLiteral(n)
        ? [!zero(n), false]
        : CONSTANT_TESTS.get(
            ts.isIdentifier(n) ? n.text : ts.tokenToString(n.kind),
          );
    if (constant) return constant[nullish ? 1 : 0] === p ? [] : null;
    const key = plain(n) ? n.getText(sf).replace(/\s+/g, "") : `@${at(node)}`;
    return [[`${f.rel}:${writer}:${key}${nullish ? "??" : ""}`, p]];
  };

  /** Whether an arrow around `n` takes a parameter called `name`. */
  const bound = (n, name) => {
    for (let p = n.parent; p; p = p.parent) {
      if (
        ts.isArrowFunction(p) &&
        p.parameters.some(
          (q) => ts.isIdentifier(q.name) && q.name.text === name,
        )
      )
        return true;
    }
    return false;
  };
  /** Where a forward of the caller's className starts: `className`, or
   *  `className` read off `props` (`.`, `?.`, through `!` and parentheses, or
   *  `["className"]`); a name an arrow's parameter binds is the arrow's own. */
  const forwardOf = (n) => {
    if (ts.isIdentifier(n)) {
      return n.text === "className" && !bound(n, "className") ? n : null;
    }
    const key = ts.isPropertyAccessExpression(n)
      ? n.name
      : ts.isElementAccessExpression(n) &&
          ts.isStringLiteralLike(n.argumentExpression)
        ? n.argumentExpression
        : null;
    if (key?.text !== "className") return null;
    const props = strip(n.expression);
    return ts.isIdentifier(props) &&
      props.text === "props" &&
      !bound(props, "props")
      ? key
      : null;
  };

  const ADDS = { arms: [{ adds: true }], empty: false };
  const FORWARD = { arms: [{ adds: true, forward: true }], empty: false };
  const OPAQUE = { arms: [{ opaque: true }], empty: false };
  const partsOf = (t) => [
    t.head,
    ...t.templateSpans.flatMap((s) => [s.expression, s.literal]),
  ];
  const either = (a, b) => ({
    arms: [...a.arms, ...b.arms],
    empty: a.empty || b.empty,
  });
  /** What `n` can render at its `side` edge inside a template: a literal's
   *  edge character (`ch`), a value spelled as text (`adds`: a keyword,
   *  `undefined`, a number, a forward) or one the scan doesn't read
   *  (`opaque`); `empty` where it can render nothing. */
  const edgeOf = (n, side) => {
    if (forwardOf(n)) return FORWARD;
    switch (n.kind) {
      case K.ParenthesizedExpression:
      case K.NonNullExpression:
        return edgeOf(n.expression, side);
      case K.ConditionalExpression:
        return either(edgeOf(n.whenTrue, side), edgeOf(n.whenFalse, side));
      case K.BinaryExpression:
        // A falsy `&&` left renders too, as `false`, `0` or `null`.
        return TIERS.has(n.operatorToken.kind)
          ? either(edgeOf(n.left, side), edgeOf(n.right, side))
          : OPAQUE;
      case K.StringLiteral:
      case K.NoSubstitutionTemplateLiteral:
      case K.TemplateHead:
      case K.TemplateMiddle:
      case K.TemplateTail:
        if (!n.text) return { arms: [], empty: true };
        return {
          arms: [{ ch: side === "left" ? n.text[0] : n.text.at(-1) }],
          empty: false,
        };
      case K.TemplateExpression: {
        const parts = partsOf(n);
        return edgeRun(side === "left" ? parts : parts.reverse(), side);
      }
      case K.NullKeyword:
      case K.TrueKeyword:
      case K.FalseKeyword:
      case K.NumericLiteral:
      case K.BigIntLiteral:
        return ADDS;
      case K.Identifier:
        return n.text === "undefined" ? ADDS : OPAQUE;
      case K.PrefixUnaryExpression:
        return n.operator === K.ExclamationToken ? OPAQUE : ADDS;
      default:
        return OPAQUE;
    }
  };
  /** The edge of template parts rendered in a row, nearest first: each
   *  part's own, past those that can render empty. */
  const edgeRun = (parts, side) => {
    const arms = [];
    for (const p of parts) {
      const edge = edgeOf(p, side);
      arms.push(...edge.arms);
      if (!edge.empty) return { arms, empty: false };
    }
    return { arms, empty: true };
  };
  /** An edge that adds text: a keyword, number or forward, or a literal edge
   *  that isn't white space. */
  const addsText = (arm) =>
    arm.adds || (arm.ch !== undefined && !/\s/.test(arm.ch));
  /** A literal edge of white space, which no forward fuses with. */
  const separated = (arm) => arm.ch !== undefined && /\s/.test(arm.ch);
  /** Throws where a segment's edge token is glued to the parts `run`
   *  (nearest first, a substitution leading) and a value there adds text or
   *  is one the scan doesn't read: either fuses into the token. */
  const glued = (run, side) => {
    for (const arm of edgeRun(run, side).arms) {
      if (arm.opaque) refuse(run[0].parent, GLUED_UNREAD);
      else if (addsText(arm)) refuse(run[0].parent, GLUED);
    }
  };
  /** Throws on a `!` or a comparison that `n`, a `${...}` value, renders as
   *  text: through parentheses, `x!`, `?:` results (never its test), every
   *  `&&`/`||`/`??` operand and a template's own `${...}` values. */
  const renderedBoolean = (n) => {
    if (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n)) {
      return renderedBoolean(n.expression);
    }
    if (ts.isConditionalExpression(n)) {
      renderedBoolean(n.whenTrue);
      return renderedBoolean(n.whenFalse);
    }
    if (ts.isTemplateExpression(n)) {
      for (const s of n.templateSpans) renderedBoolean(s.expression);
      return;
    }
    if (ts.isPrefixUnaryExpression(n) && n.operator === K.ExclamationToken) {
      refuse(n, `${op(n.operator)}${IN_SUBSTITUTION}`);
    }
    if (!ts.isBinaryExpression(n)) return;
    const kind = n.operatorToken.kind;
    if (COMPARISONS.has(kind)) refuse(n, `${op(kind)}${IN_SUBSTITUTION}`);
    if (TIERS.has(kind)) {
      renderedBoolean(n.left);
      renderedBoolean(n.right);
    }
  };

  /** A template's segments read in its own mode, each `${...}` value as
   *  opaque (its own refusals first), a segment's edge token glued to a
   *  substitution as `glued` says; where nothing renders, no glue is judged.
   *  Two values with an empty segment between them glue to each other, and
   *  throw unless every edge of one side is a literal's white space: no
   *  token sits there to read, and a forward's tokens are the caller's. */
  const template = (n, st) => {
    for (const s of n.templateSpans) renderedBoolean(s.expression);
    const parts = partsOf(n);
    for (let i = 1; i < parts.length; i += 2) {
      walk(parts[i], { ...opaque(st), sub: true });
    }
    if (st.mode === "drop") return;
    for (let i = 0; i < parts.length; i += 2) {
      const t = parts[i].text;
      if (t === "" && i > 0 && i < parts.length - 1) {
        const ends = edgeRun(parts.slice(0, i).reverse(), "right").arms;
        const starts = edgeRun(parts.slice(i + 1), "left").arms;
        if (!ends.every(separated) && !starts.every(separated)) {
          const adds = ends.some(addsText) && starts.some(addsText);
          const forward = [...ends, ...starts].some((arm) => arm.forward);
          refuse(
            parts[i - 1].parent,
            adds ? GLUED : forward ? GLUED_FORWARD : GLUED_UNREAD,
          );
        }
      }
      const tokens = t.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      if (i > 0 && !/\s/.test(t[0])) {
        glued(parts.slice(0, i).reverse(), "right");
      }
      if (i < parts.length - 1 && !/\s/.test(t.at(-1))) {
        glued(parts.slice(i + 1), "left");
      }
      for (const tok of tokens) {
        const guard = [...st.guard];
        if (st.mode !== "value") guard.push(freshVar());
        span(tok, at(parts[i]) + 1, guard);
      }
    }
  };

  /** A `&&`/`||`/`??` chain of one tier, flattened: each operand renders past
   *  the tests before it, and all but the last are tests; a `&&` test never
   *  renders, a `||`/`??` one does when chosen. A comparison's operands
   *  never render. */
  const binary = (n, st) => {
    const kind = n.operatorToken.kind;
    const tier = TIERS.get(kind);
    if (!tier) {
      walk(n.left, unseen(st));
      return walk(n.right, unseen(st));
    }
    const ahead = (cur, join) => ({
      ...cur,
      mode:
        join === K.AmpersandAmpersandToken || cur.mode === "drop"
          ? "drop"
          : placed(cur)
            ? "test"
            : cur.mode,
      merged: false,
    });
    if (!placed(st)) {
      walk(n.left, ahead(st, kind));
      return walk(n.right, st);
    }
    const operands = [n.right];
    const joins = [kind];
    let left = n.left;
    while (
      ts.isBinaryExpression(left) &&
      TIERS.get(left.operatorToken.kind) === tier
    ) {
      operands.unshift(left.right);
      joins.unshift(left.operatorToken.kind);
      left = left.left;
    }
    operands.unshift(left);
    let cur = st;
    for (let k = 0; k < operands.length - 1; k++) {
      const join = joins[k];
      walk(operands[k], ahead(cur, join));
      if (cur.mode === "drop") continue;
      cur = behind(
        cur,
        testOf(
          operands[k],
          join !== K.BarBarToken,
          join === K.QuestionQuestionToken,
        ),
      );
    }
    walk(operands.at(-1), cur);
  };

  /** An object literal. As a `cn`/`clsx` value each key (quoted, plain or
   *  shorthand, whose name is the class) renders where its value is true,
   *  and a value only tests; inside another call's arguments it is opaque,
   *  a shorthand `className` forwarding. Anywhere else it throws. */
  const object = (n, st) => {
    if (st.sub) refuse(n, IN_SUBSTITUTION);
    if (!st.merged && !st.args) refuse(n, STRAY_OBJECT);
    for (const p of n.properties) {
      const short = ts.isShorthandPropertyAssignment(p);
      if (st.merged) {
        if (!placed(st)) leaf(p.name.text, at(p.name), st);
        else {
          const add = testOf(short ? p.name : p.initializer, true);
          if (add) leaf(p.name.text, at(p.name), st, add);
        }
        if (!short) walk(p.initializer, unseen(st));
      } else if (short) walk(p.name, st);
      else {
        if (ts.isStringLiteral(p.name)) leaf(p.name.text, at(p.name), st);
        walk(p.initializer, st);
      }
    }
  };

  const walk = (n, st) => {
    const forward = forwardOf(n);
    if (forward) {
      const guard = st.mode === "drop" ? null : guardIn(st);
      forwards.push({
        at: at(forward),
        cond: guard === null || guard.length > 0,
        guard,
      });
      return;
    }
    switch (n.kind) {
      case K.StringLiteral:
        return leaf(n.text, at(n), st);
      case K.NoSubstitutionTemplateLiteral:
        return leaf(n.text, at(n) + 1, st);
      case K.TemplateExpression:
        return template(n, st);
      case K.NumericLiteral:
      case K.BigIntLiteral:
      case K.TrueKeyword:
      case K.FalseKeyword:
      case K.NullKeyword:
      case K.Identifier:
        return;
      case K.ParenthesizedExpression:
      case K.NonNullExpression:
        return walk(n.expression, st);
      case K.PrefixUnaryExpression:
        return walk(n.operand, opaque(st));
      case K.ConditionalExpression:
        // A ternary's test never renders.
        walk(n.condition, unseen(st));
        if (!placed(st)) {
          walk(n.whenTrue, st);
          return walk(n.whenFalse, st);
        }
        walk(n.whenTrue, behind(st, testOf(n.condition, true)));
        return walk(n.whenFalse, behind(st, testOf(n.condition, false)));
      case K.BinaryExpression:
        return binary(n, st);
      case K.CallExpression: {
        const callee = ts.isIdentifier(n.expression) ? n.expression.text : "";
        const merges = MERGE_CALLEES.has(callee);
        const merged = OBJECT_MERGES.has(callee);
        if (merges && placed(st) && st.callOpen && !n.questionDotToken) {
          for (const arg of n.arguments) {
            walk(arg, { ...st, callOpen: false, merged });
          }
          return;
        }
        walk(n.expression, opaque(st));
        // A merge call's arguments stay its values; another call's are opaque.
        for (const arg of n.arguments) {
          walk(arg, { ...opaque(st), merged, args: st.args || !merges });
        }
        return;
      }
      case K.PropertyAccessExpression: {
        const object = strip(n.expression);
        if (MEMBER_LITERALS.has(object.kind)) refuse(object, MEMBER_OBJECT);
        return walk(n.expression, opaque(st));
      }
      case K.ElementAccessExpression: {
        const object = strip(n.expression);
        if (TABLES.has(object.kind)) refuse(object, ELEMENT_OBJECT);
        walk(n.expression, opaque(st));
        // A key never renders as a class.
        return walk(n.argumentExpression, unseen(st));
      }
      case K.ObjectLiteralExpression:
        return object(n, st);
      case K.ArrayLiteralExpression:
        if (st.sub) refuse(n, IN_SUBSTITUTION);
        if (!st.merged) refuse(n, STRAY_ARRAY);
        for (const element of n.elements) {
          walk(element, { ...opaque(st), merged: true });
        }
        return;
      case K.ArrowFunction:
        if (st.sub) refuse(n, IN_SUBSTITUTION);
        for (const p of n.parameters) {
          if (p.initializer) walk(p.initializer, opaque(st));
        }
        return walk(n.body, opaque(st));
      default:
        throw new Error(
          `readClass: \`${kindName(n.kind)}\` passed the allow-list unread`,
        );
    }
  };

  walk(root, {
    guard: [],
    mode: "value",
    callOpen: true,
    merged: false,
    args: false,
    sub: false,
  });
  const bySource = (a, b) => a.at - b.at;
  return { spans: spans.sort(bySource), forwards: forwards.sort(bySource) };
}

/** The opening tag [from, end)'s top-level `{...x}` attributes, as className
 *  writers: offset, and the spread name when it is a bare identifier. */
function spreadsAt(masked, from, end) {
  const out = [];
  let depth = 0;
  for (let i = from; i < end; i++) {
    if (masked[i] === "}") depth--;
    else if (masked[i] === "{") {
      if (depth === 0 && /^\{\s*\.\.\./.test(masked.slice(i, end))) {
        const name = /^\{\s*\.\.\.\s*([\w$]+)\s*\}/.exec(masked.slice(i, end));
        out.push({ at: i, spread: true, name: name ? name[1] : null });
      }
      depth++;
    }
  }
  return out;
}

/** The tag's `className` reading: tokens (with their conditional flag),
 *  whether it is absent or one plain string literal, its className writers in
 *  attribute order, and its spread / `style`. */
function classInfo(f, node) {
  if (node.cls) return node.cls;
  const { text, masked } = f;
  const [s, e] = node.open;
  const tokens = [];
  const writers = [];
  let values = 0;
  let literal = true;
  const re = /\sclassName\s*=\s*/g;
  re.lastIndex = s;
  for (let m = re.exec(masked); m && m.index < e; m = re.exec(masked)) {
    if (!topLevel(masked, s, m.index)) continue;
    const v = m.index + m[0].length;
    let end = -1;
    let spans = [];
    let forwards = [];
    let merge = false;
    if (masked[v] === '"' || masked[v] === "'") {
      end = masked.indexOf(masked[v], v + 1) + 1;
      if (end > v && end <= e) {
        const lit = text.slice(v + 1, end - 1);
        refusePlainClass(f, v, lit);
        spans = [{ s: lit, cond: false, at: v }];
      }
    } else if (masked[v] === "{") {
      end = matchBrace(masked, v) + 1;
      literal = false;
      if (end > v && end <= e) {
        const parsed = parseClassExpr(f, v, end);
        refuseUnlisted(f, parsed);
        ({ spans, forwards } = readClass(f, parsed, m.index));
        merge = mergesClasses(f, masked, v, end);
      }
    }
    if (end <= v || end > e) {
      throw new ScanError(
        `a className value runs past its tag at line ${lineOf(text, s)}`,
      );
    }
    values++;
    const own = [];
    for (const { s: lit, cond, at, guard = [] } of spans) {
      if (guard === null) continue;
      for (const tok of lit.split(/\s+/)) {
        if (tok) own.push({ tok, cond, at, guard });
      }
    }
    tokens.push(...own);
    const site = `${f.rel}:${lineOf(text, m.index)}`;
    writers.push({ at: m.index, tokens: own, forwards, merge, site });
  }
  const spread = hasSpread(masked, s, e);
  writers.push(...spreadsAt(masked, s, e));
  writers.sort((a, b) => a.at - b.at);
  const style = [...masked.slice(s, e).matchAll(/\sstyle\s*=/g)].some((m) =>
    topLevel(masked, s, s + m.index),
  );
  node.cls = {
    tokens,
    literal: values === 0 || (values === 1 && literal),
    writers,
    spread,
    style,
  };
  return node.cls;
}

/** Whether the `{…}` value at [v, end) is one call to tailwind-merge: `cn`
 *  imported from src/lib/utils, or `twMerge` from the package. */
function mergesClasses(f, masked, v, end) {
  const call = /^\{\s*([\w$]+)\s*\(/.exec(masked.slice(v, end));
  if (!call) return false;
  const close = matchBrace(masked, v + call[0].length - 1);
  if (close < 0 || masked.slice(close + 1, end - 1).trim() !== "") return false;
  const imp = f.imports.get(call[1]);
  if (!imp) return false;
  if (imp.from === "tailwind-merge") return imp.name === "twMerge";
  const target = imp.from.startsWith("@/")
    ? `src/${imp.from.slice(2)}`
    : posix.normalize(posix.join(posix.dirname(f.rel), imp.from));
  return imp.name === "cn" && target === "src/lib/utils";
}

/** The className the tag's LAST writer gives its box, `mount` being the
 *  caller's tokens (null: the caller passes none). An explicit `className`
 *  writes its own tokens, plus the caller's where its `{…}` names them
 *  (conditional when that name sits in a conditional operand, each gated to
 *  the caller's worlds that kept it, `gateOf`), resolved by `worldResolve`;
 *  a spread may carry the caller's className, so whenever the
 *  caller passes one it replaces every earlier writer, unless it spreads
 *  `rest`, the props pattern's rest after it took `className` out. Null when
 *  nothing writes. */
function effectiveClass(info, mount, rest = null) {
  let eff = null;
  for (const w of info.writers) {
    if (!w.spread) {
      let toks = w.tokens;
      if (mount && w.forwards?.length) {
        // The caller's tokens land at each forwarding place in order, so the
        // merge resolves them as the call's last writer would.
        let from = -1;
        const merged = [];
        for (const { at, cond, guard } of w.forwards) {
          merged.push(...toks.filter((t) => t.at > from && t.at < at));
          if (guard === null) {
            from = at;
            continue;
          }
          merged.push(
            // A conditional forward conjoins its own guard onto each token's.
            ...mount.map((t) => ({
              ...t,
              guard: [...t.guard, ...(cond ? guard : [])],
              gate: gateOf(mount, t.src),
            })),
          );
          from = at;
        }
        toks = [...merged, ...toks.filter((t) => t.at > from)];
      }
      eff = worldResolve(toks, w.merge, w.site);
    } else if (mount && !(rest && w.name === rest)) eff = mount;
  }
  return eff;
}

function transparent(f, node) {
  const n = node.name;
  if (
    n === "" ||
    n === "Fragment" ||
    n === "React.Fragment" ||
    n === "Suspense" ||
    n === "Activity" ||
    /(?:Context|Provider|ErrorBoundary)$/.test(n)
  ) {
    return true;
  }
  // Read on the resolved set, so a later display member that a merge keeps
  // (or the stylesheet may apply) leaves the tag a box; read bare, so an
  // important marker on either end still counts.
  return (
    /^[a-z]/.test(n) &&
    (effectiveClass(classInfo(f, node), null) ?? []).some(
      (t) => !t.cond && readToken(t.tok) === "contents",
    )
  );
}

/** Each transparent tree's children, recursively, as roots. */
function expandRoots(f, t) {
  if (!transparent(f, t)) return [t];
  return t.slots.flatMap((s) =>
    s.kind === "tag"
      ? expandRoots(f, s.node)
      : s.trees.flatMap((x) => expandRoots(f, x)),
  );
}

/** Function-body brace ranges inside (from, to): `=> {`, or `) {` whose `(`
 *  follows anything but a control keyword. */
function fnRanges(masked, from, to) {
  const isFn = (i) => {
    let k = i - 1;
    while (k >= 0 && /\s/.test(masked[k])) k--;
    if (masked[k] === ">" && masked[k - 1] === "=") return true;
    if (masked[k] !== ")") return false;
    let depth = 0;
    let o = k;
    for (; o >= 0; o--) {
      if (CLOSE.has(masked[o])) depth++;
      else if (OPEN.has(masked[o]) && --depth === 0) break;
    }
    let w = o - 1;
    while (w >= 0 && /\s/.test(masked[w])) w--;
    const word = /[\w$]*$/.exec(masked.slice(Math.max(0, w - 40), w + 1))[0];
    return !CONTROL.has(word) && !BLOCK_WORDS.has(word) && word !== "await";
  };
  const ranges = [];
  const stack = [];
  for (let i = from + 1; i < to; i++) {
    if (masked[i] === "{") stack.push([i, isFn(i)]);
    else if (masked[i] === "}") {
      const top = stack.pop();
      if (top?.[1]) ranges.push([top[0], i]);
    }
  }
  return ranges;
}

/** End of the expression starting at `j`: a `;` or a column-0 line at depth 0,
 *  or the bracket that closes it. */
function exprEnd(masked, j) {
  let depth = 0;
  for (let i = j; i < masked.length; i++) {
    const c = masked[i];
    if (OPEN.has(c)) depth++;
    else if (CLOSE.has(c)) {
      if (depth === 0) return i;
      depth--;
    } else if (
      depth === 0 &&
      (c === ";" || (c === "\n" && /\S/.test(masked[i + 1] ?? "")))
    ) {
      return i;
    }
  }
  return masked.length;
}

const TYPE_OPERATORS = new Set([
  "keyof",
  "typeof",
  "readonly",
  "infer",
  "unique",
  "asserts",
  "is",
  "extends",
  "new",
]);

/** Past a declared return type starting at `i` (`: T`), or `i` when there is
 *  none: a `{` where the type expects an operand (after `:`, `&`, `|`, `=>`,
 *  `.` or a type operator) is an object type, any other opens the body. With
 *  `arrow`, the first `=>` reached where the type is complete is the arrow
 *  and its offset is returned. */
function returnTypeEnd(masked, i, arrow = false) {
  let k = skipWs(masked, i);
  if (masked[k] !== ":") return i;
  k++;
  let operand = true;
  while (k < masked.length) {
    k = skipWs(masked, k);
    const c = masked[k];
    if (c === "{" || c === "(" || c === "[") {
      if (c === "{" && !operand) return k;
      const close = matchBrace(masked, k);
      if (close < 0) throw new ScanError("an unreadable return type");
      k = close + 1;
      operand = false;
    } else if (c === "<") {
      k = skipAngles(masked, k);
      operand = false;
    } else if (c === "=" && masked[k + 1] === ">") {
      if (arrow && !operand) return k;
      k += 2;
      operand = true;
    } else if (c === '"' || c === "'" || c === "`") {
      const close = masked.indexOf(c, k + 1);
      if (close < 0) throw new ScanError("an unreadable return type");
      k = close + 1;
      operand = false;
    } else if (/[\w$]/.test(c)) {
      const word = /^[\w$]+/.exec(masked.slice(k, k + 64))[0];
      k += word.length;
      operand = TYPE_OPERATORS.has(word);
    } else if (c === ";") return k;
    else {
      operand = "&|.,?:".includes(c) ? true : operand;
      k++;
    }
  }
  return k;
}

const DECL =
  /^(export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s*\*?\s*([A-Z][\w$]*)\s*[<(]|const\s+([A-Z][\w$]*)\s*[:=])/gm;

/** The file's component declarations with their roots. */
function componentsOf(f) {
  const { masked, trees } = f;
  const code = trees.filter((t) => !t.inAttr);
  const out = [];
  const exported = new Set();
  for (const m of masked.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const spec of m[1].split(",")) {
      const a = /^\s*(?:type\s+)?([\w$]+)(?:\s+as\s+[\w$]+)?\s*$/.exec(spec);
      if (a) exported.add(a[1]);
    }
  }
  for (const m of masked.matchAll(DECL)) {
    const name = m[2] ?? m[3];
    let k = m.index + m[0].length - 1;
    let body;
    let params = "";
    if (m[2]) {
      if (masked[k] === "<") k = skipWs(masked, skipAngles(masked, k));
      if (masked[k] !== "(") continue;
      const pc = matchBrace(masked, k);
      if (pc < 0) throw new ScanError(`${name}: unreadable parameters`);
      params = masked.slice(k + 1, pc);
      let b = returnTypeEnd(masked, pc + 1);
      while (b < masked.length && masked[b] !== "{" && masked[b] !== ";") b++;
      if (masked[b] !== "{") continue;
      body = { kind: "block", from: b, to: matchBrace(masked, b), arrow: -1 };
    } else {
      const eq = /=(?![=>])/g;
      eq.lastIndex = k;
      const em = eq.exec(masked);
      if (!em) continue;
      let a = skipWs(masked, em.index + 1);
      if (/^async\b/.test(masked.slice(a))) a = skipWs(masked, a + 5);
      if (masked[a] === "<") a = skipWs(masked, skipAngles(masked, a));
      if (masked[a] === "(") {
        const pc = matchBrace(masked, a);
        if (pc < 0) throw new ScanError(`${name}: unreadable parameters`);
        params = masked.slice(a + 1, pc);
        a = skipWs(masked, pc + 1);
        a = returnTypeEnd(masked, a, true);
      } else {
        const p = /^[\w$]+\s*/.exec(masked.slice(a));
        if (!p) continue;
        a += p[0].length;
      }
      if (a < 0 || masked.slice(a, a + 2) !== "=>") continue;
      const j = skipWs(masked, a + 2);
      body =
        masked[j] === "{"
          ? { kind: "block", from: j, to: matchBrace(masked, j), arrow: -1 }
          : { kind: "expr", from: j, to: exprEnd(masked, j), arrow: a };
    }
    if (body.to < 0) throw new ScanError(`${name}: its body never ends`);
    const roots = [];
    if (body.kind === "expr") {
      for (const t of code) {
        if (t.start < body.from || t.start >= body.to) continue;
        if (!/;|=>|\bfunction\b/.test(masked.slice(body.arrow + 2, t.start))) {
          roots.push(...expandRoots(f, t));
        }
      }
    } else {
      const nested = fnRanges(masked, body.from, body.to);
      const returns = [];
      const re = /(?<![\w$.])return(?![\w$])/g;
      re.lastIndex = body.from;
      for (
        let r = re.exec(masked);
        r && r.index < body.to;
        r = re.exec(masked)
      ) {
        returns.push(r.index);
      }
      for (const t of code) {
        if (t.start <= body.from || t.start >= body.to) continue;
        const r = returns.findLast((x) => x < t.start);
        if (r === undefined) continue;
        if (/;|=>|\bfunction\b/.test(masked.slice(r + 6, t.start))) continue;
        if (nested.some(([o, c]) => o < r && r < c)) continue;
        roots.push(...expandRoots(f, t));
      }
    }
    out.push({
      name,
      file: f,
      exported: Boolean(m[1]) || exported.has(name),
      isDefault: /default/.test(m[1] ?? ""),
      roots,
      restWithoutClass: restWithoutClass(params),
    });
  }
  return out;
}

/** The rest binding of a props pattern that takes `className` out
 *  (`{ className, ...rest }`), or null: spreading that rest can't hand the
 *  root the caller's className. */
function restWithoutClass(params) {
  const open = params.indexOf("{");
  if (open < 0 || params.slice(0, open).trim() !== "") return null;
  const close = matchBrace(params, open);
  if (close < 0) return null;
  let rest = null;
  let named = false;
  let depth = 0;
  let from = open + 1;
  for (let i = open + 1; i <= close; i++) {
    const c = params[i];
    if (i === close || (c === "," && depth === 0)) {
      const entry = params.slice(from, i).trim();
      const r = /^\.\.\.\s*([\w$]+)$/.exec(entry);
      if (r) rest = r[1];
      else if (/^className(?![\w$])/.test(entry)) named = true;
      from = i + 1;
    } else if (OPEN.has(c)) depth++;
    else if (CLOSE.has(c)) depth--;
  }
  return named ? rest : null;
}

/** `const|let x = (<…>)` bindings, read in place of a bare `{x}` child. */
function bindingsOf(f) {
  const { masked, trees } = f;
  const found = new Map();
  for (const t of trees) {
    if (t.inAttr) continue;
    const pre = /(const|let|var)\s+([\w$]+)\s*=\s*\(?\s*$/.exec(
      masked.slice(Math.max(0, t.start - 200), t.start),
    );
    if (!pre || !/^\s*\)?\s*;/.test(masked.slice(t.end))) continue;
    const name = pre[2].replace(/\$/g, "\\$");
    const decls = masked.match(
      new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`, "g"),
    );
    // A let or var assigned again may hold other JSX by the time it renders,
    // so only its declaration's assignment may stand for it.
    const writes = masked.match(
      new RegExp(`(?<![\\w$.])${name}\\s*=(?![=>])`, "g"),
    );
    if (decls?.length !== 1) continue;
    if (pre[1] !== "const" && writes?.length !== 1) continue;
    found.set(pre[2], [t]);
  }
  return found;
}

const IMPORT = /\bimport\s+(type\s+)?([\w$\s,{}*]*?)\s*from\s*(["'])/g;

/** Local name -> { from, name } for each value import (`default` for a
 *  default import); the specifier is read from the raw text. */
function importsOf(text, masked) {
  const map = new Map();
  for (const m of masked.matchAll(IMPORT)) {
    if (m[1]) continue;
    const q = m.index + m[0].length - 1;
    const end = masked.indexOf(m[3], q + 1);
    if (end < 0) throw new ScanError("an import specifier never ends");
    const from = text.slice(q + 1, end);
    const braced = /\{([^}]*)\}/.exec(m[2]);
    for (const spec of braced ? braced[1].split(",") : []) {
      const a = /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(spec);
      if (a) map.set(a[2] ?? a[1], { from, name: a[1] });
    }
    const def = /^\s*([\w$]+)/.exec(m[2].replace(/\{[^}]*\}/, ""));
    if (def) map.set(def[1], { from, name: "default" });
  }
  return map;
}

/** The definitions a mount of `name` in `f` lays out with: the same file's,
 *  else the one its import names (a package import resolves to none), else
 *  every exported definition of that name. A definition with no root found
 *  resolves to none. */
function resolveComps(ix, f, name) {
  const local = f.comps.get(name);
  if (local) return local.roots.length ? [local] : [];
  const imp = f.imports.get(name);
  if (!imp) return ix.byName.get(name) ?? [];
  let base;
  if (imp.from.startsWith("@/")) base = `src/${imp.from.slice(2)}`;
  else if (imp.from.startsWith(".")) {
    base = posix.normalize(posix.join(posix.dirname(f.rel), imp.from));
  } else return [];
  const target = [base, `${base}.tsx`, `${base}/index.tsx`]
    .map((p) => ix.byRel.get(p))
    .find(Boolean);
  const c =
    target &&
    (imp.name === "default"
      ? [...target.comps.values()].find((x) => x.isDefault)
      : target.comps.get(imp.name));
  if (c) return c.roots.length ? [c] : [];
  return ix.byName.get(imp.name) ?? [];
}

/** A parsed file depends on its path and text alone, so the controls re-parse
 *  only the file they swap. */
const PARSED = new Map();

/** Line ends JS reads and the masker doesn't, since it reads a `//` comment
 *  on to LF: U+2028, U+2029 and a CR no LF follows. */
const ODD_LINE_END = new RegExp(
  `\\r(?!\\n)|[${String.fromCharCode(0x2028, 0x2029)}]`,
);

/** Parses the corpus and indexes its components. */
function index(files) {
  const parsed = [];
  for (const [rel, text] of files) {
    const key = `${rel}\n${text}`;
    let f = PARSED.get(key);
    if (!f) {
      const end = ODD_LINE_END.exec(text);
      if (end) {
        const name =
          end[0] === "\r"
            ? "a lone CR"
            : `U+${end[0].charCodeAt(0).toString(16).toUpperCase()}`;
        throw new ScanError(
          `${rel}:${lineOf(text, end.index)}: ${name} ends a line in JS, and the masker reads a \`//\` comment on past it`,
        );
      }
      try {
        const masked = maskNonCode(text, true);
        f = { rel, text, masked, ...parseJsx(text, masked) };
        // Read before the roots: a root's class reading asks who `cn` is.
        f.imports = importsOf(text, masked);
        f.comps = new Map(componentsOf(f).map((c) => [c.name, c]));
        f.bindings = bindingsOf(f);
      } catch (err) {
        if (err instanceof ScanError) {
          throw new ScanError(`${rel}: ${err.message}`);
        }
        throw err;
      }
      PARSED.set(key, f);
    }
    parsed.push(f);
  }
  const byName = new Map();
  for (const f of parsed) {
    for (const c of f.comps.values()) {
      if (!c.exported || c.roots.length === 0) continue;
      byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
    }
  }
  return { parsed, byName, byRel: new Map(parsed.map((f) => [f.rel, f])) };
}

/** The class sets a tag can lay out with: one per root of its component,
 *  `mount` being the className tokens its caller passes (null: none) to the
 *  root of `stack`'s last component. */
function classSets(ix, f, node, mount = null, stack = []) {
  const rest = stack.at(-1)?.restWithoutClass ?? null;
  const own = effectiveClass(classInfo(f, node), mount, rest);
  const set = own ?? [];
  if (/^[a-z]/.test(node.name) || transparent(f, node)) return [set];
  const comps = resolveComps(ix, f, node.name);
  const sets = [];
  for (const c of comps) {
    if (stack.includes(c)) continue;
    for (const r of c.roots) {
      sets.push(...classSets(ix, c.file, r, own, [...stack, c]));
    }
  }
  return sets.length ? sets : [set];
}

/** The value arms of the expression [from, to) of `masked`: both results of a
 *  `?:`, every operand of `||` / `??`, the last operand of `&&`, recursively,
 *  wrapping parens trimmed. `trees` (JSX inside the range) are skipped whole,
 *  so their own `?`, `:` and `&&` never split an arm. */
function valueArms(masked, from, to, trees) {
  let s = skipWs(masked, from);
  let e = to;
  const trimEnd = () => {
    while (e > s && /\s/.test(masked[e - 1])) e--;
  };
  trimEnd();
  while (masked[s] === "(" && matchBrace(masked, s) === e - 1) {
    s = skipWs(masked, s + 1);
    e--;
    trimEnd();
  }
  const ors = [];
  let and = -1;
  let q = -1;
  let colon = -1;
  let pending = 0;
  for (let i = s, depth = 0; i < e; i++) {
    const tree = trees.find((t) => t.start === i);
    if (tree) {
      i = tree.end - 1;
      continue;
    }
    const c = masked[i];
    const two = masked.slice(i, i + 2);
    if (OPEN.has(c)) depth++;
    else if (CLOSE.has(c)) depth--;
    else if (depth !== 0) continue;
    else if (two === "??" || two === "||" || two === "&&") {
      if (q < 0 && two === "&&") and = i;
      else if (q < 0) ors.push(i);
      i++;
    } else if (c === "?" && masked[i + 1] !== ".") {
      if (q < 0) q = i;
      pending++;
    } else if (c === ":" && q >= 0 && --pending === 0) {
      colon = i;
      break;
    }
  }
  const arms = (a, b) => valueArms(masked, a, b, trees);
  if (q >= 0 && colon > q)
    return [...arms(q + 1, colon), ...arms(colon + 1, e)];
  if (q >= 0) return [[s, e]];
  if (ors.length) {
    const cuts = [s - 2, ...ors];
    return cuts.flatMap((c, k) => arms(c + 2, cuts[k + 1] ?? e));
  }
  if (and >= 0) return arms(and + 2, e);
  return [[s, e]];
}

/** Whether a slot can paint in flow beside a rigid node. An expression slot
 *  counts when one of its value arms does: an arm holding JSX by its tags, a
 *  tag-free arm unless blank or a literal that renders nothing, an identifier
 *  bound to JSX as that JSX. */
function slotCounts(ix, f, slot, ctx) {
  if (slot.kind === "text") return true;
  if (slot.kind === "tag") return tagCounts(ix, f, slot.node, ctx);
  const arms = valueArms(f.masked, slot.start + 1, slot.end - 1, slot.trees);
  return arms.some(([s, e]) => {
    const trees = slot.trees.filter((t) => t.start >= s && t.end <= e);
    if (trees.length) return trees.some((t) => tagCounts(ix, f, t, ctx));
    const src = f.masked.slice(s, e);
    if (!src.trim()) return false;
    if (NON_RENDERING.test(f.text.slice(s, e).trim())) return false;
    const id = /^\s*([\w$]+)\s*$/.exec(src);
    const bound = id && f.bindings.get(id[1]);
    return bound ? bound.some((t) => tagCounts(ix, f, t, ctx)) : true;
  });
}

function emptySpan(f, node) {
  if (node.name !== "span" || !node.selfClosing) return false;
  const info = classInfo(f, node);
  return (
    info.literal &&
    !info.spread &&
    !info.style &&
    info.tokens.every((t) => NON_BOX(t.tok))
  );
}

function tagCounts(ix, f, node, ctx) {
  if (ctx.spaceY) return true;
  if (transparent(f, node)) {
    return node.slots.some((s) => slotCounts(ix, f, s, ctx));
  }
  if (ctx.exempt && emptySpan(f, node)) return false;
  return classSets(ix, f, node).some(inFlow);
}

/** The slots beside `node` in `slots`, expanded through transparent nodes;
 *  `path` holds the node and the transparent nodes climbed. */
function siblingSlots(f, slots, path, node) {
  const out = [];
  const walk = (list) => {
    for (const s of list) {
      if (s.kind === "tag") {
        if (s.node === node) continue;
        if (path.has(s.node) || transparent(f, s.node)) walk(s.node.slots);
        else out.push(s);
      } else {
        const on = s.trees.find((t) => path.has(t));
        if (!on) out.push(s);
        else if (on !== node) walk(on.slots);
      }
    }
  };
  walk(slots);
  return out;
}

/** Findings, rigid nodes by tag name and corpus counts. */
function scan(files, { exempt = true } = {}) {
  const ix = index(files);
  const findings = [];
  const rigidByTag = new Map();
  let rigid = 0;
  let components = 0;
  for (const f of ix.parsed) {
    for (const c of f.comps.values()) if (c.roots.length) components++;
  }
  for (const f of ix.parsed) {
    if (f.rel.startsWith(VENDORED)) continue;
    for (const node of f.nodes) {
      if (transparent(f, node)) continue;
      if (!classSets(ix, f, node).some(isRigid)) continue;
      rigid++;
      const tag = node.name;
      rigidByTag.set(tag, (rigidByTag.get(tag) ?? 0) + 1);
      const path = new Set([node]);
      let cur = node;
      let anc = null;
      while (cur.parent) {
        if (!transparent(f, cur.parent)) {
          anc = cur.parent;
          break;
        }
        cur = cur.parent;
        path.add(cur);
      }
      if (!anc && cur === node) continue;
      const host = anc ?? cur;
      const hostSets = anc ? classSets(ix, f, anc) : [];
      const ctx = {
        exempt,
        spaceY: hostSets.some((s) => anyRead(s, /^space-y-/, true)),
      };
      const n = siblingSlots(f, host.slots, path, node).filter((s) =>
        slotCounts(ix, f, s, ctx),
      ).length;
      if (n === 0 || (anc && !hostSets.some(isColumn))) continue;
      findings.push({
        rel: f.rel,
        line: lineOf(f.text, node.start),
        name: node.name,
        n,
      });
    }
  }
  return { findings, rigidByTag, rigid, components };
}

function problems(files, allowlist = ALLOWLIST, opts = {}) {
  if (files.size === 0) return ["the walk read zero files"];
  const { findings, rigid, components } = scan(files, opts);
  const out = [];
  if (components === 0) out.push("no component root resolved");
  if (rigid === 0) out.push("no rigid node found");
  const byFile = Map.groupBy(findings, (x) => x.rel);
  for (const [rel, list] of byFile) {
    const want = allowlist[rel]?.count ?? 0;
    if (list.length === want) continue;
    for (const x of list) out.push(MESSAGE(x.rel, x.line, `<${x.name}>`, x.n));
    if (want > 0) {
      out.push(`${rel}: ${list.length} finding(s), allowlist says ${want}`);
    }
  }
  for (const [rel, entry] of Object.entries(allowlist)) {
    if (!byFile.has(rel)) {
      out.push(
        `${rel}: stale allowlist entry (0 hits, allowlist says ${entry.count})`,
      );
    }
  }
  return out;
}

const breakdown = (files, opts) =>
  [...scan(files, opts).rigidByTag]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, n]) => `${tag} ${n}`)
    .join(", ");

const CORPUS = loadCorpus(
  srcEntries(ROOT, (rel) => rel.endsWith(".tsx") && !rel.startsWith(TESTS)),
);

test("no rigid h-full item sits beside in-flow siblings in a flex column", {
  skip: scanSkip,
}, () => {
  const t0 = performance.now();
  const got = problems(CORPUS);
  const ms = Math.round(performance.now() - t0);
  assert.deepEqual(
    got,
    [],
    `${got.join("\n")}\nrigid nodes by tag (${ms} ms): ${breakdown(CORPUS)}`,
  );
});

test("every allowlist entry carries a rationale and a count", () => {
  for (const [rel, entry] of Object.entries(ALLOWLIST)) {
    assert.ok(entry.rationale.length > 0, rel);
    assert.ok(entry.count > 0, rel);
  }
});

const PR_COMMIT = "src/features/pulls/PrCommitDetail.tsx";
const PLACEHOLDER = "src/features/diff/DiffPlaceholder.tsx";
const SESSION_VIEW = "src/features/sessions/SessionView.tsx";
const PR_ROOT = [
  PR_COMMIT,
  'className="flex min-h-0 flex-1 flex-col outline-none"',
  'className="flex h-full flex-col outline-none"',
];
const PLACEHOLDER_ROOT = [
  PLACEHOLDER,
  "flex h-full min-h-0 flex-col",
  "flex h-full flex-col",
];
/** The real corpus with each `[rel, from, to]` swapped once. */
const swapped = (...swaps) => {
  const files = new Map(CORPUS);
  for (const [rel, from, to] of swaps) {
    const text = files.get(rel);
    assert.equal(text?.split(from).length, 2, `${rel} holds ${from} once`);
    files.set(
      rel,
      text.replace(from, () => to),
    );
  }
  return files;
};
const findingsOf = (files, opts) =>
  scan(files, opts)
    .findings.map((x) => `${x.rel} <${x.name}>`)
    .sort();
const MOUNTS = {
  prCommit: "src/features/pulls/RemotePrView.tsx <PrCommitDetail>",
  placeholder: [
    "src/features/compare/BranchDiffView.tsx <DiffPlaceholder>",
    `${PR_COMMIT} <DiffPlaceholder>`,
    `${PR_COMMIT} <DiffPlaceholder>`,
  ],
};

test("NC0: with both roots unfixed the scan names exactly the four mounts", {
  skip: scanSkip,
}, () => {
  assert.deepEqual(
    findingsOf(swapped(PR_ROOT, PLACEHOLDER_ROOT)),
    [...MOUNTS.placeholder, MOUNTS.prCommit].sort(),
  );
});

test("NC1: PrCommitDetail's root back on h-full flags its RemotePrView mount", {
  skip: scanSkip,
}, () => {
  assert.deepEqual(findingsOf(swapped(PR_ROOT)), [MOUNTS.prCommit]);
});

test("NC2: DiffPlaceholder's root without min-h-0 flags its three mounts", {
  skip: scanSkip,
}, () => {
  assert.deepEqual(findingsOf(swapped(PLACEHOLDER_ROOT)), MOUNTS.placeholder);
});

// SessionChanges' views sit beside its empty landing span in a `contents`
// wrapper each; on the fixed tree its placeholder view is no longer rigid.
test("NC3: without the empty-span exemption SessionChanges' views flag", {
  skip: scanSkip,
}, () => {
  assert.deepEqual(findingsOf(CORPUS, { exempt: false }), [
    `${SESSION_VIEW} <BranchDiffView>`,
    `${SESSION_VIEW} <WorktreeChangesView>`,
  ]);
  assert.deepEqual(
    findingsOf(swapped(PLACEHOLDER_ROOT), { exempt: false }),
    [
      ...MOUNTS.placeholder,
      `${SESSION_VIEW} <BranchDiffView>`,
      `${SESSION_VIEW} <DiffPlaceholder>`,
      `${SESSION_VIEW} <WorktreeChangesView>`,
    ].sort(),
  );
});

// Synthetic corpora. STUB keeps one component root and one rigid node in
// every corpus, so a fixture's only problem is its own.
const STUB = "src/features/zz/Stub.tsx";
const STUB_TEXT =
  'export function Stub() {\n  return <div className="h-full" />;\n}\n';
const REL = "src/features/zz/Host.tsx";
const withFiles = (entries) => new Map([[STUB, STUB_TEXT], ...entries]);
const check = (text, opts) => problems(withFiles([[REL, text]]), {}, opts);
/** A Host whose root is a flex column holding a header and `child`. */
const host = (child, extra = "", column = "flex h-full min-h-0 flex-col") =>
  [
    "export function Host({ children }: { children?: React.ReactNode }) {",
    "  return (",
    `    <div className="${column}">`,
    '      <header className="border-b">title</header>',
    `      ${child}`,
    "    </div>",
    "  );",
    "}",
    extra,
  ].join("\n");
const fails = (text, line = 5, opts) => {
  const got = check(text, opts);
  assert.equal(got.length, 1, `${text}\n---\n${got.join("\n")}`);
  assert.match(got[0], new RegExp(`^${REL}:${line}: `));
};
const passes = (text, opts) => assert.deepEqual(check(text, opts), [], text);
const CN = 'import { cn } from "@/lib/utils";\n';

const PANE_BODY = '<div className="flex h-full flex-col">pane</div>';
const FORMS = {
  "export function": `export function Pane() {\n  return ${PANE_BODY};\n}`,
  "export default function": `export default function Pane() {\n  return ${PANE_BODY};\n}`,
  function: `function Pane() {\n  return ${PANE_BODY};\n}`,
  "export const": `export const Pane = () => (\n  ${PANE_BODY}\n);`,
  const: `const Pane = () => ${PANE_BODY};`,
};

test("F1: a rigid-root component beside a header fails in each declaration form", {
  skip: scanSkip,
}, () => {
  for (const [form, decl] of Object.entries(FORMS)) {
    const got = check(host("<Pane />", decl));
    assert.equal(got.length, 1, `${form}: ${got.join("\n")}`);
    assert.match(got[0], /Host\.tsx:5: <Pane> takes its parent's whole height/);
  }
});

test("F1: a declared component in another file resolves when exported", {
  skip: scanSkip,
}, () => {
  const got = problems(
    withFiles([
      [REL, host("<Pane />")],
      ["src/features/zz/Pane.tsx", FORMS["export function"]],
    ]),
  );
  assert.equal(got.length, 1, got.join("\n"));
  const local = problems(
    withFiles([
      [REL, host("<Pane />")],
      ["src/features/zz/Pane.tsx", FORMS.function],
    ]),
  );
  assert.deepEqual(local, []);
});

test("F1: an import picks the definition among same-named ones", {
  skip: scanSkip,
}, () => {
  const files = (from) =>
    withFiles([
      [REL, `import { Pane } from "${from}";\n${host("<Pane />")}`],
      ["src/features/zz/Pane.tsx", FORMS["export function"]],
      [
        "src/features/yy/Pane.tsx",
        'export function Pane() {\n  return <div className="p-2">pane</div>;\n}',
      ],
    ]);
  assert.equal(problems(files("./Pane")).length, 1);
  assert.match(problems(files("@/features/zz/Pane"))[0], /Host\.tsx:6: <Pane>/);
  assert.deepEqual(problems(files("../yy/Pane")), []);
  assert.deepEqual(problems(files("@base-ui/react/pane")), []);
});

test("F1: min-h-0 on the root, a flex-1 min-h-0 root or a min-h-0 flex-1 wrapper passes", {
  skip: scanSkip,
}, () => {
  passes(
    host(
      "<Pane />",
      'function Pane() {\n  return <div className="flex h-full min-h-0 flex-col">pane</div>;\n}',
    ),
  );
  passes(
    host(
      "<Pane />",
      'function Pane() {\n  return <div className="flex min-h-0 flex-1 flex-col">pane</div>;\n}',
    ),
  );
  passes(
    host('<div className="min-h-0 flex-1"><Pane /></div>', FORMS.function),
  );
});

test("F2: a mount's className reaches only a root that reads it", {
  skip: scanSkip,
}, () => {
  const ignores =
    'function Pane(_: { className?: string }) {\n  return <div className="h-full">pane</div>;\n}';
  fails(host('<Pane className="min-h-0" />', ignores));
  passes(
    host(
      '<Pane className="min-h-0" />',
      'function Pane({ className }: { className?: string }) {\n  return <div className={cn("h-full", className)}>pane</div>;\n}',
    ),
  );
  passes(
    host(
      '<Pane className="min-h-0" />',
      'function Pane(props: { className?: string }) {\n  return <div className="h-full" {...props} />;\n}',
    ),
  );
  passes(
    host(
      '<Pane className="h-full" />',
      'function Pane(_: { className?: string }) {\n  return <div className="p-2">pane</div>;\n}',
    ),
  );
});

test("F3: an empty span sibling fails unless every class is non-box", {
  skip: scanSkip,
}, () => {
  const rigid = '<div className="h-full">body</div>';
  const col = (span) =>
    host(`${span}\n      ${rigid}`, "", "flex flex-col").replace(
      '      <header className="border-b">title</header>\n',
      "",
    );
  for (const span of [
    '<span className="m-2" />',
    '<span className="outline-none" style={{ height: 4 }} />',
    '<span className={cn("outline-none")} />',
    '<span className="outline-none" {...rest} />',
    '<span className="h-4" />',
  ]) {
    fails(col(span), 5);
  }
  passes(col('<span tabIndex={-1} className="outline-none" />'));
  passes(
    col("{landing}").replace(
      "  return (",
      '  const landing = (\n    <span ref={(node) => { hold(node); }} role="group" tabIndex={-1} className="outline-none" />\n  );\n  return (',
    ),
  );
  // The column's space-y margin gives every child a box, the span included.
  fails(
    col('<span className="outline-none" />').replace(
      '"flex flex-col"',
      '"flex flex-col space-y-2"',
    ),
    5,
  );
});

test("F4: contents is no box; a contents wrapper alone in a column passes", {
  skip: scanSkip,
}, () => {
  fails(host('<div className="contents"><Pane /></div>', FORMS.function));
  passes(
    host('<div className="contents"><Pane /></div>', FORMS.function).replace(
      '      <header className="border-b">title</header>\n',
      "",
    ),
  );
});

test("F5: an inline h-full fails in a column; a row, a grid or a sole child passes", {
  skip: scanSkip,
}, () => {
  const rigid = '<div className="h-full">body</div>';
  fails(host(rigid));
  passes(host(rigid, "", "flex h-full"));
  passes(host(rigid, "", "grid h-full grid-rows-[auto_1fr]"));
  passes(
    host(rigid).replace(
      '      <header className="border-b">title</header>\n',
      "",
    ),
  );
});

test("F6: out-of-flow, blank and alternate siblings don't count; others do", {
  skip: scanSkip,
}, () => {
  const solo = (sib) =>
    host(`${sib}\n      <div className="h-full">body</div>`).replace(
      '      <header className="border-b">title</header>\n',
      "",
    );
  passes(solo('<span className="sr-only">x</span>'));
  passes(solo('<div className="absolute inset-0" />'));
  passes(solo("{/* a note */}"));
  passes(
    solo("{hint}").replace(
      "  return (",
      '  const hint = <span className="sr-only">x</span>;\n  return (',
    ),
  );
  passes(
    host('{open ? <div className="h-full">a</div> : <p>b</p>}').replace(
      '      <header className="border-b">title</header>\n',
      "",
    ),
  );
  fails(solo("{children}"), 5);
  fails(solo('<span className={open ? "sr-only" : "text-xs"}>x</span>'), 5);
  passes(solo('<span className="sr-only absolute">x</span>'));
  passes(solo('<span className="absolute sr-only">x</span>'));
});

test("F7: a fragment handed to a helper fails with several children only", {
  skip: scanSkip,
}, () => {
  const helper = (inner) =>
    [
      "export function Host() {",
      "  const framed = (n: React.ReactNode) => n;",
      `  return framed(${inner});`,
      "}",
    ].join("\n");
  fails(helper('<><header>t</header><div className="h-full">b</div></>'), 3);
  passes(helper('<div className="h-full">b</div>'));
});

test("F8: Suspense, Activity and Context wrappers are climbed through", {
  skip: scanSkip,
}, () => {
  fails(
    host(
      '<Suspense fallback={null}><div className="h-full">b</div></Suspense>',
    ),
  );
  fails(
    host('<Activity mode="visible"><div className="h-full">b</div></Activity>'),
  );
  fails(
    host(
      '<PaneContext value={1}><div className="h-full">b</div></PaneContext>',
    ),
  );
});

test("F9: relief or h-full inside a conditional cn( reads both ways", {
  skip: scanSkip,
}, () => {
  fails(host('<div className={cn("h-full", open && "min-h-0")}>b</div>'));
  fails(host('<div className={cn("p-2", open && "h-full")}>b</div>'));
  fails(host('<div className={cn(open && "h-full")}>b</div>'));
  fails(host('<div className={open ? "h-full min-h-0" : "h-full"}>b</div>'));
  fails(host('<div className={cn("h-full", { "min-h-0": open })}>b</div>'));
  fails(
    host('<div className={cn("h-full", open ? cn("min-h-0") : "")}>b</div>'),
  );
  // Only a conditional operand's literals are conditional: a plain argument
  // beside one keeps its relief.
  passes(
    host('<div className={cn("h-full min-h-0", open && "border")}>b</div>'),
  );
  passes(host('<div className={cn("h-full min-h-0")}>b</div>'));
  passes(
    host('<div className={`h-full min-h-0 ${open ? "p-2" : ""}`}>b</div>'),
  );
  // Each world is judged whole: open leaves only `sr-only`, closed relieves.
  const cnHost = (expr) => CN + host(`<div className={${expr}}>b</div>`);
  passes(cnHost('cn("h-full overflow-auto", open && "sr-only")'));
  passes(cnHost('cn(open && "h-full min-h-0")'));
  // One reference in both polarities is one variable; another is not.
  passes(cnHost('cn("h-full", open && "min-h-0", !open && "overflow-auto")'));
  fails(cnHost('cn("h-full", open && "min-h-0", !busy && "overflow-auto")'), 6);
  passes(cnHost('cn("h-full", open ? "min-h-0" : "overflow-auto")'));
  passes(cnHost('cn("h-full", { "min-h-0": open }, !open && "overflow-auto")'));
  // A call is a fresh variable at each place, so two calls never share.
  fails(cnHost('cn("h-full", isOpen() && "min-h-0")'), 6);
  fails(
    cnHost('cn("h-full", isOpen() && "min-h-0", !isOpen() && "overflow-auto")'),
    6,
  );
  // `?:` binds looser than `&&`: with `a` false, h-full renders unrelieved.
  fails(cnHost('cn(a && b ? "x" : "h-full", a && "overflow-auto")'), 6);
  // A comparison's operand is no class, conditional or not: `hidden` here
  // never reaches the box.
  fails(cnHost('cn("h-full", v === "hidden")'), 6);
  fails(cnHost('cn("h-full", variant === "hidden" && "p-2")'), 6);
  fails(cnHost('cn("h-full", "absolute" !== v && "p-2")'), 6);
  fails(cnHost('cn("h-full", a < b && "p-2")'), 6);
  // A lone relational is an opaque test, so its relief holds in one world.
  fails(cnHost('cn("h-full", rows.length > 0 && "min-h-0")'), 6);
  passes(cnHost('cn(rows.length > 0 && "h-full min-h-0")'));
  // Literal keywords are constants: `true` holds, `false` never renders.
  passes(cnHost('cn("h-full", true && "min-h-0")'));
  passes(cnHost('cn("h-full", null ?? "min-h-0")'));
  fails(cnHost('cn("h-full", false && "min-h-0")'), 6);
  // A `!`-led `??` test is a boolean, never nullish: its right side never
  // renders, and it shares nothing with a plain `a ??`.
  fails(cnHost('cn("h-full", !a ?? "min-h-0", a ?? "overflow-auto")'), 6);
  passes(cnHost('cn("h-full min-h-0", !!a ?? "min-h-full")'));
  passes(cnHost('cn("h-full min-h-0", !null ?? "min-h-full")'));
  fails(cnHost('cn("h-full", a ?? "min-h-0")'), 6);
});

test("F15: non-blank JSX text beside an h-full child counts; blank text doesn't", {
  skip: scanSkip,
}, () => {
  const rigid = '<div className="h-full">body</div>';
  const solo = (sib) =>
    host(`${sib}\n      ${rigid}`).replace(
      '      <header className="border-b">title</header>\n',
      "",
    );
  fails(solo("Loading"), 5);
  fails(solo("&nbsp;"), 5);
  fails(
    host(`${rigid}\n      tail text`).replace(
      '      <header className="border-b">title</header>\n',
      "",
    ),
    4,
  );
  passes(solo(""));
  passes(solo("{' '}"));
});

test("F16: a spread forwards the caller's className only when nothing overrides it", {
  skip: scanSkip,
}, () => {
  const pane = (attrs) =>
    `function Pane(props: { className?: string }) {\n  return <div ${attrs}>pane</div>;\n}`;
  fails(
    host('<Pane className="min-h-0" />', pane('{...props} className="h-full"')),
  );
  passes(
    host('<Pane className="min-h-0" />', pane('className="h-full" {...props}')),
  );
  passes(
    host(
      '<Pane className="min-h-0" />',
      pane('{...props} className={cn("h-full", props.className)}'),
    ),
  );
  fails(
    host(
      '<Pane className="min-h-0" />',
      pane('{...props} className={cn("h-full", other.className)}'),
    ),
  );
});

test("F18: only the root's last className writer counts", {
  skip: scanSkip,
}, () => {
  // Cells: the caller passes min-h-0 to a root writing h-full, h-full to one
  // writing min-h-0, or nothing to one writing h-full. A spread replaces what
  // came before whenever the caller passes a className, except the rest of a
  // props pattern that took `className` out.
  const P = "{ className?: string }";
  const forms = {
    "explicit before spread": ["props", 'className="R" {...props}', "pff"],
    "spread before explicit": ["props", '{...props} className="R"', "fpf"],
    "explicit merging the caller": [
      "{ className }",
      'className={cn("R", className)}',
      "ppf",
    ],
    "props.className": ["props", 'className={cn("R", props.className)}', "ppf"],
    "two spreads, a spread last": [
      "props",
      'className="R" {...extra} {...props}',
      "pff",
    ],
    "two spreads, explicit last": [
      "props",
      '{...extra} {...props} className="R"',
      "fpf",
    ],
    "the rest without className": [
      "{ className, ...rest }",
      'className="R" {...rest}',
      "fpf",
    ],
    "a rest that keeps className": [
      "{ style, ...rest }",
      'className="R" {...rest}',
      "pff",
    ],
    "merging, then the rest": [
      "{ className, ...rest }",
      'className={cn("R", className)} {...rest}',
      "ppf",
    ],
    "merging props.className, then props": [
      "props",
      'className={cn("R", props.className)} {...props}',
      "pff",
    ],
  };
  const cells = [
    ['<Pane className="min-h-0" />', "h-full"],
    ['<Pane className="h-full" />', "min-h-0"],
    ["<Pane />", "h-full"],
  ];
  for (const [form, [param, attrs, verdicts]] of Object.entries(forms)) {
    cells.forEach(([mount, root], i) => {
      const pane = `function Pane(${param}: ${P}) {\n  return <div ${attrs.replace('"R"', `"${root}"`)}>pane</div>;\n}`;
      const text = host(mount, pane);
      const got = check(text);
      const want = verdicts[i] === "f" ? 1 : 0;
      assert.equal(got.length, want, `${form} / ${mount}\n${got.join("\n")}`);
      if (want) assert.match(got[0], new RegExp(`^${REL}:5: `));
    });
  }
});

test("F17: a child expression that renders nothing is no sibling", {
  skip: scanSkip,
}, () => {
  const solo = (sib) =>
    host(`${sib}\n      <div className="h-full">body</div>`).replace(
      '      <header className="border-b">title</header>\n',
      "",
    );
  for (const sib of ["{null}", "{ undefined }", "{false}", "{true}", '{""}']) {
    passes(solo(sib));
  }
  fails(solo('{"text"}'), 5);
  fails(solo("{label}"), 5);
});

test("F10: a variant-only flex-col parent, attribute trees and generics pass", {
  skip: scanSkip,
}, () => {
  passes(
    host(
      '<div className="h-full">b</div>',
      "",
      "flex has-[>textarea]:flex-col",
    ),
  );
  passes(host('<Labelled icon={<div className="h-full" />} />'));
  passes(
    host(
      '<div className="p-2">b</div>',
      "const pick = <K extends string>(k: K) => k;\nconst first = <T,>(xs: T[]) => xs[0];",
    ),
  );
});

test("F11: zero files, no root, no rigid node or an unclosed tag fail closed", {
  skip: scanSkip,
}, () => {
  assert.deepEqual(problems(new Map()), ["the walk read zero files"]);
  assert.deepEqual(
    problems(new Map([[REL, 'const node = <div className="h-full" />;\n']])),
    ["no component root resolved"],
  );
  assert.deepEqual(
    problems(
      new Map([
        [REL, 'export function A() {\n  return <div className="p-2" />;\n}\n'],
      ]),
    ),
    ["no rigid node found"],
  );
  assert.throws(
    () =>
      check('export function A() {\n  return <div className="h-full">;\n}\n'),
    ScanError,
  );
  assert.throws(
    () => loadCorpus([[REL, `const a = 1;${String.fromCharCode(0)}\n`]]),
    ScanError,
  );
  // More than 10 conditions on read-group tokens: too many worlds to walk.
  const conds = (n) =>
    CN +
    host(
      `<div className={cn("h-full overflow-auto", ${[..."abcdefghijk"]
        .slice(0, n)
        .map((v) => `${v} && "min-h-0"`)
        .join(", ")})}>b</div>`,
    );
  assert.throws(
    () => check(conds(11)),
    (err) =>
      err instanceof ScanError &&
      /^src\/features\/zz\/Host\.tsx:6: a className holds more than 10 conditions the guard reads/.test(
        err.message,
      ),
  );
  passes(conds(10));
});

test("F12: a stale allowlist row and a drifted count fail", {
  skip: scanSkip,
}, () => {
  const stale = problems(
    withFiles([[REL, host('<div className="p-2">b</div>')]]),
    {
      [REL]: { count: 1, rationale: "x" },
    },
  );
  assert.deepEqual(stale, [
    `${REL}: stale allowlist entry (0 hits, allowlist says 1)`,
  ]);
  const drift = problems(
    withFiles([[REL, host('<div className="h-full">b</div>')]]),
    {
      [REL]: { count: 2, rationale: "x" },
    },
  );
  assert.equal(drift.length, 2, drift.join("\n"));
  assert.match(drift[1], /Host\.tsx: 1 finding\(s\), allowlist says 2/);
  const held = problems(
    withFiles([[REL, host('<div className="h-full">b</div>')]]),
    {
      [REL]: { count: 1, rationale: "x" },
    },
  );
  assert.deepEqual(held, []);
});

/** Whether `run` throws a ScanError whose message matches `re`. */
const throwsArm = (run, re) =>
  assert.throws(
    run,
    (err) => err instanceof ScanError && re.test(err.message),
    String(re),
  );
const inA = (jsx) => `export function A() {\n  return ${jsx};\n}\n`;
/** Each row `[label, run, want]` whose run doesn't end as `want` says: a
 *  ScanError with exactly that message, or no throw when `want` is null. */
const misread = (rows) =>
  rows.flatMap(([label, run, want]) => {
    let got = null;
    try {
      run();
    } catch (err) {
      got = err instanceof ScanError ? err.message : `not a ScanError: ${err}`;
    }
    return got === want ? [] : [`${label}\n  want: ${want}\n  got:  ${got}`];
  });

test("F13: each unreadable construct fails closed with its own message", {
  skip: scanSkip,
}, () => {
  // CONTRACT: a `className` value running past its tag.
  throwsArm(
    () => check(inA("<div className=<b /> />")),
    /a className value runs past its tag/,
  );
  throwsArm(
    () => check(inA('<div className="h-full" a={(}>x</div>')),
    /an attribute never ends/,
  );
  throwsArm(
    () => check(inA('<div className="h-full">{((}</div>')),
    /a child expression never ends/,
  );
  throwsArm(
    () =>
      check(
        'export function A<T(props: T) {\n  return <div className="h-full" />;\n}\n',
      ),
    /unreadable type parameters/,
  );
  throwsArm(
    () =>
      check(
        'export function A((props) {\n  return <div className="h-full" />;\n}\n',
      ),
    /A: unreadable parameters/,
  );
  throwsArm(
    () =>
      check('export function A() {\n  return <div className="h-full" />;\n'),
    /A: its body never ends/,
  );
  // On real source the masker answers these two first (it blanks JSX text and
  // refuses an open string), so they are reached with unmasked text.
  const child = "<div><b>(x)</b></div>;\n";
  throwsArm(() => parseJsx(child, child), /unreadable JSX child/);
  const open = 'import { a } from "x';
  throwsArm(() => importsOf(open, open), /an import specifier never ends/);
  // Outside the header's allow-list a className throws, naming the site and
  // the node kind, and so does one that doesn't parse or escapes its braces.
  // Each row: a label, the run, and its ScanError message (null: none).
  const expr = (e) => () => check(CN + host(`<div className={${e}}>b</div>`));
  const plainClass = (c) => () => check(host(`<div className="${c}">b</div>`));
  const holds = (line, what) =>
    `${REL}:${line}: a className holds ${what}, which the scan can't read`;
  const kind = (k, detail = "") => `\`${k}\`${detail}`;
  const binary = (o) => kind("BinaryExpression", ` \`${o}\``);
  const prefix = (o) => kind("PrefixUnaryExpression", ` \`${o}\``);
  const lone = (o) =>
    `${binary(o)} outside a lone comparison of plain references or numbers on one line`;
  const typeArgs = kind("CallExpression", " with type arguments");
  const instantiated = kind("ExpressionWithTypeArguments");
  const odd = kind(
    "StringLiteral",
    " holding white space a class attribute doesn't split on (U+00A0)",
  );
  const glue = kind(
    "TemplateSpan",
    " glued to a `${...}` value that adds text",
  );
  const unread = kind(
    "TemplateSpan",
    " glued to a `${...}` value the scan doesn't read",
  );
  const gluedForward = kind(
    "TemplateSpan",
    " glued to a forward of the caller's className",
  );
  const stray = (k) =>
    kind(k, " outside a `cn`/`clsx` value or another call's arguments");
  const strayArray = kind(
    "ArrayLiteralExpression",
    " outside a `cn`/`clsx` value",
  );
  const member = (k) => kind(k, " as a member object or call receiver");
  const table = (k) => kind(k, " as an element-access object");
  const inSub = (k, detail = "") => kind(k, `${detail} inside a \`\${...}\``);
  const NBSP = String.fromCharCode(0xa0);
  const NBSP_ESCAPE = `${String.fromCharCode(92)}u00a0`;
  // Copied from src/components/ui/checkbox.tsx.
  const VARIANT =
    "grid place-content-center text-current transition-none [&>svg]:size-3.5";
  const escapes = "const a = 1;\n<div className={a), (b} />";
  const rows = [
    ...[
      [
        'cn("h-full", void value && "min-h-0", !voidvalue && "overflow-auto")',
        kind("VoidExpression"),
      ],
      [
        'cn("h-full", open && "min-h-0", (open = true), !open && "overflow-auto")',
        binary("="),
      ],
      [
        'cn("h-full", (open ? "min-h-0" : "overflow-auto", sideEffect()), "p-2")',
        binary(","),
      ],
      ['cn("h-full", identity < string > ("min-h-full"), "min-h-0")', typeArgs],
      ['cn("h-full", fn<T>("min-h-0"))', typeArgs],
      ['cn("h-full", "absolute" < v)', lone("<")],
      ['identity<string>("x")', typeArgs],
      ['identity < string >("x")', typeArgs],
      ['f < T, U > ("x")', typeArgs],
      ['cn((f < T, U > ("x")))', typeArgs],
      ['cn(f < T, U > ("x"))', typeArgs],
      ["cn(a < b, c > `x`)", kind("TaggedTemplateExpression")],
      ["cn(f < T, U >)", instantiated],
      ['cn(f < T, U >, "x")', instantiated],
      ["x >> 1", binary(">>")],
      ["(a) > 0", lone(">")],
      ["a.b() > 0", lone(">")],
      [
        'cn("h-full", typeof a === "string" && "p-2")',
        kind("TypeOfExpression"),
      ],
      ["`h-full ${x += 1}`", binary("+=")],
      // Update, arithmetic, bitwise and unary operators, and spread.
      [
        'cn("h-full", n && "min-h-0", n++, !n && "overflow-auto")',
        kind("PostfixUnaryExpression"),
      ],
      [
        'cn("h-full", n && "min-h-0", ++n, !n && "overflow-auto")',
        prefix("++"),
      ],
      [
        'cn("h-full", n && "min-h-0", n--, !n && "overflow-auto")',
        kind("PostfixUnaryExpression"),
      ],
      [
        'cn("h-full", n && "min-h-0", --n, !n && "overflow-auto")',
        prefix("--"),
      ],
      ['cn("p-2", n++ / 2, "h-full", x / 3)', binary("/")],
      ['cn("h-full min-h-0" + (open ? "" : "x"))', binary("+")],
      ['cn("h-" + "full")', binary("+")],
      ['"h-full min-h-0" + 1', binary("+")],
      ['cn("h-full", ..."min-h-0")', kind("SpreadElement")],
      ['cn("h-full", "min-h-0" | 0)', binary("|")],
      ['cn(+"h-full")', prefix("+")],
      ['cn("h-full", ~n)', prefix("~")],
      // Type positions: `as`, `satisfies`, and relationals TypeScript reads
      // as type arguments.
      ['cn("h-full", extra as "min-h-0")', kind("AsExpression")],
      ['cn("h-full", undefined as unknown as "min-h-0")', kind("AsExpression")],
      [
        'cn("h-full", extra satisfies "min-h-0" | undefined)',
        kind("SatisfiesExpression"),
      ],
      ['cn("h-full", f < A, "min-h-0", B > instanceof X)', instantiated],
      ['cn("h-full", f < A, "min-h-0", B > in X)', instantiated],
      ['cn("h-full", f < A, "min-h-0", B > as boolean)', kind("AsExpression")],
      ['cn("p-2", f < A, "h-full", B > instanceof X)', instantiated],
      [
        'cn("h-full", f < A extends B ? "min-h-0" : C > instanceof X)',
        instantiated,
      ],
      ['cn("h-full", a < b, "min-h-0", c > instanceof X)', instantiated],
      ['cn("h-full", a < b, `min-h-0`, c > in obj)', instantiated],
      ['cn("h-full", a < b, "min-h-0", c > in obj)', instantiated],
      ['cn("h-full", a < b, "min-h-0", c > as any)', kind("AsExpression")],
      [
        'cn("h-full", a < b, "min-h-0", c > satisfies unknown)',
        kind("SatisfiesExpression"),
      ],
      [
        'cn("h-full", a < b, { "min-h-0": true }, c > instanceof X)',
        instantiated,
      ],
      ['cn("h-full", a < b, ["min-h-0"], c > instanceof X)', instantiated],
      [
        'cn("h-full", open && "min-h-0", a < b, "overflow-auto", c > instanceof X)',
        instantiated,
      ],
      ['cn("h-full", a < 1, "min-h-0", 2 > instanceof X)', instantiated],
      ['cn(a < b, "min-h-0", c > instanceof X, "h-full")', instantiated],
      ['cn("h-full min-h-0", a\n  > b && "p-2")', lone(">")],
      ['cn("h-full", rows.map(() => { return "min-h-0"; }))', kind("Block")],
      ['cn("h-full", { "min-h-0"?: true })', kind("PropertyAssignment")],
      ['cn("h-full", { async "min-h-0": true })', kind("PropertyAssignment")],
      [`cn("h-full${NBSP_ESCAPE}min-h-0")`, odd],
      [`cn("h-full${NBSP}min-h-0")`, odd],
      // A `${...}` value that adds text to the token glued to it, a chain
      // through values that can render empty included.
      ['`h-${"full"}`', glue],
      ['`min-h-0${open ? null : ""}`', glue],
      ['`min-h-0${open ? 1 : ""}`', glue],
      ["`p-2${className}`", glue],
      ['`h-full min-h-0${open ? "" : " p-2 "}x`', glue],
      // Two values with an empty segment between them glue to each other.
      ['cn("p-2", `${"h-"}${"full"}`)', glue],
      ['`${"h-"}${"full"}`', glue],
      // An object only as a `cn`/`clsx` value or inside another call's
      // arguments; an array only as a `cn`/`clsx` value.
      [
        'cn("h-full", { "p-2": { "min-h-0": true } })',
        stray("ObjectLiteralExpression"),
      ],
      [
        'cn("h-full", { "min-h-0": false, __proto__: { "min-h-0": true } })',
        stray("ObjectLiteralExpression"),
      ],
      [
        'cn("h-full", { "min-h-0": x } || "p-2")',
        stray("ObjectLiteralExpression"),
      ],
      [
        '{ "min-h-0": open } ? "h-full" : "p-2"',
        stray("ObjectLiteralExpression"),
      ],
      ['cn("h-full", f(["min-h-0"]))', strayArray],
      ['cn("h-full", ["min-h-0"] || "p-2")', strayArray],
      ['["h-full", "min-h-0"]', strayArray],
      // No literal as a receiver or member object, and no literal table.
      ['cn("h-full", "h-full min-h-0".slice(0, 6))', member("StringLiteral")],
      ['cn("h-full min-h-0".split(" ")[0])', member("StringLiteral")],
      ['cn("h-full", `min-h-0 ${x}`.trim())', member("TemplateExpression")],
      ['cn("h-full", ({ a: "min-h-0" }).a)', member("ObjectLiteralExpression")],
      [
        'cn("h-full", ["min-h-0"].filter(() => open))',
        member("ArrayLiteralExpression"),
      ],
      ['cn("h-full", ["min-h-0", ""][i])', table("ArrayLiteralExpression")],
      ['cn("h-full", { a: "min-h-0" }[k])', table("ObjectLiteralExpression")],
      ['`${{ y: "h-", x: "w-" }[axis]}full`', table("ObjectLiteralExpression")],
      // Inside a `${...}`: no arrow, array or object, and no `!` or
      // comparison it renders.
      ["cn(`absolute h-full ${() => relative}`)", inSub("ArrowFunction")],
      ["cn(`h-${[]}full`)", inSub("ArrayLiteralExpression")],
      ['`${["h-"]}full`', inSub("ArrayLiteralExpression")],
      ["`p-2 ${f({ a: 1 })}`", inSub("ObjectLiteralExpression")],
      ["`h-full${!x}`", inSub("PrefixUnaryExpression", " `!`")],
      ["`h-full ${a === b}`", inSub("BinaryExpression", " `===`")],
      ['`p-2 ${open && n > 1 && "x"}`', inSub("BinaryExpression", " `>`")],
      // `undefined` renders its spelling, as `null` does.
      ["`h-full${undefined}`", glue],
      // A forward glued across an empty segment to anything but a literal
      // that starts with white space.
      ["`${className}${sfx}`", gluedForward],
      ['cn("p-2", `${className ?? ""}${sfx}`)', gluedForward],
      ["`${sfx}${props?.className}`", gluedForward],
      // A token glued to a `${...}` value the scan doesn't read, past values
      // that can render empty; a falsy `&&` left renders too.
      ['`${String("h-")}full`', unread],
      ['`${f("h-")}full`', unread],
      ['`h-${String("full")}`', unread],
      ['`${cn("h-")}full`', unread],
      ["`h-${x}full`", unread],
      ["`h-full${NaN}`", unread],
      ["`h-full${Infinity}`", unread],
      ['cn("h-full", `min-h-0${sfx}`)', unread],
      ['cn(`h-full min-h-0${x}` || "p-2")', unread],
      ['cn(`h-full min-h-0${open && " p-2"}`)', unread],
      ['`h-full min-h-0${open && " p-2"}`', unread],
      ['`h-full min-h-0${""}${sfx}`', unread],
      ['`h-full min-h-0${open ? "" : " p-2"}${sfx}`', unread],
      ['`h-full min-h-0${open ? `` : " p-2"}${sfx}`', unread],
      // Two values across an empty segment, neither side separating them.
      ['`${"h-"}${x}`', unread],
      ["`${x}${y}`", unread],
      ['`${"h-full min-h-0"}${x}`', unread],
    ].map(([e, what]) => [e, expr(e), holds(6, what)]),
    // A file holding a line end JS reads and the masker doesn't.
    ...[
      ["U+2028", String.fromCharCode(0x2028)],
      ["U+2029", String.fromCharCode(0x2029)],
      ["a lone CR", String.fromCharCode(13)],
    ].map(([name, end]) => [
      `a line ending at ${name}`,
      () =>
        check(host(`{x // note${end} && <div className="h-full" />\n      }`)),
      `${REL}:5: ${name} ends a line in JS, and the masker reads a \`//\` comment on past it`,
    ]),
    [
      "cn(a < b, c >\n  d)",
      expr("cn(a < b, c >\n  d)"),
      `${REL}:7: a className doesn't parse: ',' expected.`,
    ],
    [
      "a), (b",
      () =>
        parseClassExpr(
          { rel: REL, text: escapes },
          escapes.indexOf("{"),
          escapes.indexOf("}") + 1,
        ),
      `${REL}:2: a className escapes its braces`,
    ],
    // A plain className string, read without TypeScript.
    [
      "h-full min-h-0 NBSP p-2",
      plainClass(`h-full min-h-0${NBSP}p-2`),
      holds(5, odd),
    ],
    [
      "p-2&#32;h-full",
      plainClass("p-2&#32;h-full"),
      holds(
        5,
        kind("StringLiteral", " holding the character reference `&#32;`"),
      ),
    ],
    // A `[&...]` variant, and a name with no `;`, are no references.
    [VARIANT, plainClass(VARIANT), null],
    ["p-2&nbsp h-full", plainClass("p-2&nbsp h-full"), null],
    ...[
      "cn(a < b, c > d)",
      "cn(x < 1, y > 2)",
      'cn("h-full min-h-0", n >= 2 && "x")',
      'cn("h-full min-h-0", a?.length <= 14 && "x")',
      '`h-full min-h-0 ${days <= 14 ? "a" : "b"}`',
      'cn("h-full", a<b && "p-2", { "min-h-0": a>b })',
      'cn("h-full min-h-0", xs.some((x, i) => x > i) && "p-2")',
      'cn("h-full min-h-0", x.delete && "p-2", voidvalue && "p-1")',
      '`${a ? "h-full" : ""}${" min-h-0"}`',
      '`${"p-2 "}${x}`',
      '`${x}${" min-h-0"}`',
      // Glue is not judged where nothing renders, and a test isn't rendered.
      'cn("p-2", m[`${x}-${className ?? "md"}`])',
      'cn("p-2", m[`col-${i ?? 1}`])',
      'cn("p-2", `w-${i ?? 1}` && "gap-2")',
      'cn("p-2", x === `${x}-${className ?? "md"}` && "h-full min-h-0")',
      '`p-2 ${a === b ? "x" : "y"}`',
      '`p-2 ${!open ? "x" : "y"}`',
      '`${className}${" p-2"}`',
      'cn("p-2", f({ a: 1 }, { b: { c: 2 } }))',
    ].map((e) => [e, expr(e), null]),
  ];
  assert.deepEqual(misread(rows), []);
  // Kind names come from the public enum, never a range marker.
  assert.equal(kindName(ts.SyntaxKind.NumericLiteral), "NumericLiteral");
  assert.equal(kindName(99999), "SyntaxKind 99999");
});

test("F14: a const arrow whose parameter list never closes fails closed", {
  skip: scanSkip,
}, () => {
  throwsArm(
    () => check('const Pane = ((props) => <div className="h-full" />;\n'),
    /Pane: unreadable parameters/,
  );
});

/** A Host mounting `<Pane className=…>` beside its header, Pane's root
 *  writing `rootClass`; cn imported from src/lib/utils. */
const paneMount = (mount, rootClass, param = "{ className }") =>
  CN +
  host(
    `<Pane className="${mount}" />`,
    `function Pane(${param}: { className?: string }) {\n  return <div className={${rootClass}}>pane</div>;\n}`,
  );

test("F19: a merged className keeps each read group's last member", {
  skip: scanSkip,
}, () => {
  const root = 'cn("h-full min-h-0", className)';
  // The caller's min-height replaces the root's min-h-0.
  for (const mount of ["min-h-full", "min-h-screen", "min-h-[40px]", "min-h-4"])
    fails(paneMount(mount, root), 6);
  fails(paneMount("!min-h-full", root), 6);
  passes(paneMount("min-h-0", root));
  passes(paneMount("p-2 md:min-h-full", root));
  // The root's own min-h-0 comes last and wins.
  passes(paneMount("min-h-full", 'cn(className, "h-full min-h-0")'));
  // A conditional caller may replace it, and its own relief is conditional.
  fails(paneMount("min-h-full", 'cn("h-full min-h-0", open && className)'), 6);
  fails(paneMount("min-h-0", 'cn("h-full", open && className)'), 6);
  passes(paneMount("min-h-0", 'cn("h-full", className)'));
  // The other relief groups: overflow and position.
  fails(
    paneMount("overflow-visible", 'cn("h-full overflow-auto", className)'),
    6,
  );
  fails(
    paneMount("overflow-visible", 'cn("h-full overflow-y-auto", className)'),
    6,
  );
  fails(paneMount("relative", 'cn("h-full absolute", className)'), 6);
  // The fill group: a caller's height replaces h-full, so nothing is rigid.
  passes(paneMount("h-auto", 'cn("h-full", className)'));
  fails(paneMount("size-full", 'cn("h-4", className)'), 6);
  // Unmerged, the stylesheet's order decides: neither min-height counts.
  fails(paneMount("min-h-full", "`h-full min-h-0 ${className}`"), 6);
  fails(CN + host('<div className="h-full min-h-0 min-h-full">b</div>'), 6);
  fails(paneMount("min-h-full", 'clsx("h-full min-h-0", className)'), 6);
  fails(
    paneMount("min-h-full", 'cn("h-full min-h-0", className)').replace(CN, ""),
    5,
  );
  // One merged value with no caller.
  passes(CN + host('<div className={cn("min-h-full h-full min-h-0")}>b</div>'));
  fails(
    CN +
      host(
        '<div className={cn("h-full min-h-0", open && "min-h-full")}>b</div>',
      ),
    6,
  );
});

test("F20: each value arm of a child expression is a slot alternative", {
  skip: scanSkip,
}, () => {
  const solo = (sib) =>
    host(`${sib}\n      <div className="h-full">body</div>`).replace(
      '      <header className="border-b">title</header>\n',
      "",
    );
  const abs = '<span className="absolute" />';
  for (const sib of [
    `{busy ? "Loading" : ${abs}}`,
    `{busy ? ${abs} : "Loading"}`,
    `{busy ? ${abs} : \`\${n} left\`}`,
    '{busy && "Loading"}',
    `{a ? ${abs} : b ? "Loading" : null}`,
    `{(busy) ? (${abs}) : (label)}`,
    "{busy ? <>Loading</> : null}",
    '{label ?? <span className="sr-only">x</span>}',
    `{error || ${abs}}`,
    `{a && b ? null : c || "x"}`,
  ]) {
    fails(solo(sib), 5);
  }
  for (const sib of [
    `{busy ? null : ${abs}}`,
    `{busy ? "" : ${abs}}`,
    '{busy && <span className="sr-only">x</span>}',
    `{count && ${abs}}`,
    `{a ? ${abs} : b ? null : undefined}`,
    '{a ? <svg xlink:href="#x" className="absolute" /> : null}',
  ]) {
    passes(solo(sib));
  }
});

/** `twResolve` over a space-separated class string, `?` marking a
 *  stylesheet-conditional token. */
const resolve = (classes, merged) =>
  twResolve(
    classes.split(" ").map((tok) => ({ tok, cond: false })),
    merged,
  ).map((t) => t.tok + (t.cond ? "?" : ""));

test("F21: an h-full box that is itself out of flow is not rigid", {
  skip: scanSkip,
}, () => {
  // Unconditionally hidden or out of flow, it takes no space in the column.
  passes(host('<div className="hidden h-full" />'));
  passes(host('<div className="h-full hidden">b</div>'));
  passes(host('<div className="sr-only h-full">b</div>'));
  passes(CN + host('<div className={cn("flex h-full", "hidden")}>b</div>'));
  passes(paneMount("hidden", 'cn("flex h-full", className)'));
  // A conditional, variant or overridden `hidden` leaves it rigid.
  fails(host('<div className={open ? "hidden h-full" : "h-full"}>b</div>'));
  fails(
    CN + host('<div className={cn("h-full", open && "hidden")}>b</div>'),
    6,
  );
  fails(CN + host('<div className={cn("hidden h-full", "flex")}>b</div>'), 6);
  fails(host('<div className="hidden flex h-full">b</div>'));
  fails(host('<div className="md:hidden h-full">b</div>'));
  fails(paneMount("flex", 'cn("hidden h-full", className)'), 6);
  // A later `sr-only` drops the merge's earlier fill; a later `not-sr-only`
  // drops `sr-only` instead.
  passes(CN + host('<div className={cn("h-full", "sr-only")}>b</div>'));
  passes(CN + host('<div className={cn("sr-only h-full")}>b</div>'));
  passes(paneMount("sr-only", 'cn("flex h-full", className)'));
  fails(
    CN + host('<div className={cn("h-full", "sr-only not-sr-only")}>b</div>'),
    6,
  );
  // Beside `sr-only`, a kept position or `not-sr-only` member at least as
  // important decides the box's flow; put back in flow, `sr-only`'s own
  // `overflow: hidden` still relieves it unless `not-sr-only` or a both-axis
  // `overflow-*` resets that.
  const box = (cls) => host(`<div className="${cls}">b</div>`);
  for (const cls of [
    "sr-only relative",
    "relative sr-only",
    "sr-only static",
    "sr-only sticky",
    "sr-only !relative",
    "sr-only absolute",
    "sr-only fixed",
    "!sr-only relative",
  ]) {
    passes(box(`${cls} h-full`));
  }
  fails(box("sr-only not-sr-only h-full"));
  fails(box("sr-only relative overflow-visible h-full"));
  fails(box("sr-only relative overflow-x-visible overflow-y-visible h-full"));
  passes(box("sr-only relative overflow-y-visible h-full"));
  // An important `sr-only` or `not-sr-only` pins a plain fill's height; an
  // important fill is emitted after them and keeps its own.
  for (const pin of [
    "sr-only! relative!",
    "!sr-only !relative",
    "not-sr-only!",
  ]) {
    passes(box(`${pin} overflow-visible! h-full`));
    passes(box(`${pin} overflow-visible! size-full`));
    fails(box(`${pin} overflow-visible! h-full!`));
    fails(box(`${pin} overflow-visible! !size-full`));
  }
  fails(box("sr-only relative! overflow-visible! h-full"));
  fails(
    host(
      '<div className={`relative! overflow-visible! h-full ${open ? "sr-only!" : ""}`}>b</div>',
    ),
  );
  passes(
    CN + host('<div className={cn("sr-only", "relative h-full")}>b</div>'),
  );
  passes(
    CN + host('<div className={cn("relative h-full", "sr-only")}>b</div>'),
  );
  // Two kept position utilities: the one Tailwind emits later wins.
  for (const cls of ["absolute relative", "relative absolute", "fixed sticky"])
    fails(box(`${cls} h-full`));
  passes(box("absolute fixed h-full"));
  passes(box("!sticky absolute! h-full"));
  passes(
    host('<div className={`h-full absolute ${open ? "fixed" : ""}`}>b</div>'),
  );
  // The model's outputs, `?` marking a stylesheet-conditional token.
  for (const [classes, modes, want] of [
    ["h-full sr-only", "cn", ["sr-only"]],
    ["absolute sr-only", "cn", ["sr-only"]],
    ["size-full sr-only", "cn", ["sr-only"]],
    ["overflow-auto sr-only", "cn", ["sr-only"]],
    ["sr-only h-full", "both", ["sr-only", "h-full"]],
    ["h-full sr-only", "literal", ["h-full", "sr-only"]],
    ["sr-only absolute", "both", ["sr-only", "absolute"]],
    ["not-sr-only absolute", "both", ["not-sr-only", "absolute"]],
    ["absolute not-sr-only", "both", ["absolute", "not-sr-only"]],
    ["sr-only not-sr-only", "cn", ["not-sr-only"]],
    ["not-sr-only sr-only", "cn", ["sr-only"]],
    ["sr-only not-sr-only", "literal", ["sr-only", "not-sr-only"]],
    ["not-sr-only sr-only", "literal", ["not-sr-only", "sr-only"]],
    ["h-full sr-only not-sr-only", "cn", ["h-full", "not-sr-only"]],
    ["sr-only !h-full", "both", ["sr-only", "!h-full"]],
    ["!sr-only h-full", "both", ["!sr-only", "h-full"]],
    ["size-4 h-full", "cn", ["size-4?", "h-full?"]],
    ["overflow-y-auto overflow-hidden", "cn", ["overflow-hidden"]],
    ["h-4 size-4 h-full", "cn", ["size-4?", "h-full?"]],
    // Two kept position utilities: the later-emitted rule wins.
    ["absolute relative", "literal", ["relative"]],
    ["relative absolute", "literal", ["relative"]],
    ["fixed sticky", "literal", ["sticky"]],
    ["absolute fixed", "literal", ["fixed"]],
    ["!sticky absolute!", "literal", ["absolute!"]],
    ["!absolute !relative", "literal", ["!relative"]],
    ["relative absolute", "cn", ["absolute"]],
  ]) {
    for (const merged of modes === "both" ? [true, false] : [modes === "cn"])
      assert.deepEqual(resolve(classes, merged), want, `${classes} ${modes}`);
  }
});

test("F22: contents is read after resolution, as a box's other classes are", {
  skip: scanSkip,
}, () => {
  // A merged later display member drops `contents`: the tag is a box again.
  fails(
    CN + host('<div className={cn("contents", "block h-full")}>b</div>'),
    6,
  );
  fails(paneMount("block h-full", 'cn("contents", className)'), 6);
  // Unmerged, the stylesheet decides, so the tag may be a box.
  fails(host('<div className="contents block h-full">b</div>'));
  // A merged LAST `contents` still has no box: its children are climbed to.
  fails(
    CN +
      host(
        '<div className={cn("block", "contents")}><Pane /></div>',
        FORMS.function,
      ),
    6,
  );
  passes(
    CN + host('<div className={cn("block h-full", "contents")}><span /></div>'),
  );
});

for (const tok of ["contents!", "!contents"]) {
  test(`F23: an important contents (${tok}) is still no box`, {
    skip: scanSkip,
  }, () => {
    const wrapper = `<div className="${tok}"><div className="h-full" /></div>`;
    fails(host(wrapper));
    passes(
      host(wrapper).replace(
        '      <header className="border-b">title</header>\n',
        "",
      ),
    );
  });
}

test("F24: the mount's className lands at every place the root forwards it", {
  skip: scanSkip,
}, () => {
  const twice = 'cn(className, "h-full R", className)';
  fails(paneMount("min-h-full", twice.replace("R", "min-h-0")), 6);
  passes(paneMount("min-h-0", twice.replace("R", "min-h-full")));
  fails(
    paneMount(
      "min-h-full",
      'cn(props.className, "h-full min-h-0", props.className)',
      "props",
    ),
    6,
  );
});

test("F25: a declared return type's braces are not the component's body", {
  skip: scanSkip,
}, () => {
  for (const type of [
    "React.JSX.Element & {}",
    "{ a: 1 } & React.ReactNode",
    "Array<{ a: 1 }> | null",
    "(() => {}) | JSX.Element",
    "JSX.Element",
  ]) {
    const pane = `function Pane(): ${type} {\n  return <div className="h-full">pane</div>;\n}`;
    const got = check(host("<Pane />", pane));
    assert.equal(got.length, 1, `${type}: ${got.join("\n")}`);
    assert.match(got[0], /Host\.tsx:5: <Pane> takes its parent's whole height/);
  }
  for (const type of [
    "(() => void)",
    "{ a: () => void }",
    "JSX.Element",
    "(() => void) | JSX.Element",
  ]) {
    for (const body of [PANE_BODY, `{\n  return ${PANE_BODY};\n}`]) {
      const pane = `const Pane = (): ${type} => ${body};`;
      const got = check(host("<Pane />", pane));
      assert.equal(got.length, 1, `${pane}: ${got.join("\n")}`);
      assert.match(got[0], /Host\.tsx:5: <Pane> takes/);
    }
  }
});

test("F26: a reassigned let or var binding is read as an unknown child", {
  skip: scanSkip,
}, () => {
  const solo = (sib) =>
    host(`${sib}\n      <div className="h-full">body</div>`).replace(
      '      <header className="border-b">title</header>\n',
      "",
    );
  const bind = (decl, later = "") =>
    solo("{hint}").replace(
      "  return (",
      `  ${decl} hint = <span className="absolute" />;\n${later}  return (`,
    );
  const reassign = "  if (Math.random()) hint = <p>Hint</p>;\n";
  passes(bind("const"));
  passes(bind("let"));
  passes(bind("var"));
  fails(bind("let", reassign), 7);
  fails(bind("var", reassign), 7);
  passes(bind("let", "  if (hint == null) void 0;\n"));
});

/** The installed tailwind-merge, or null where node_modules is absent (the
 *  guards job runs this file without it). */
test("F27: each className construct the AST reader models reads per world", {
  skip: scanSkip,
}, () => {
  const cnHost = (e) => CN + host(`<div className={${e}}>b</div>`);
  const BS = String.fromCharCode(92);
  const CAFE = `caf${String.fromCharCode(0xe9)}`;
  const REDACTED = [
    "function Redacted({ className }: { className?: string }) {",
    '  return <span className={`ph-no-capture${className ? ` ${className}` : ""}`}>x</span>;',
    "}",
  ].join("\n");
  const VARIANTS = [
    "function Pane({ className, variant }: { className?: string; variant?: string }) {",
    "  return <div className={cn(xVariants({ variant, className }))}>pane</div>;",
    "}",
  ].join("\n");
  const byProps = (e) =>
    `function Pane(props: { className?: string }) {\n  return <div className={${e}}>pane</div>;\n}`;
  const named = (e) =>
    `function Pane({ className }: { className?: string }) {\n  return <div className={${e}}>pane</div>;\n}`;
  // Each pair: a shape that fails and a twin with unconditional relief that
  // passes, so neither a crash nor a vacuous read passes both.
  const pairs = [
    // `?.` before a digit is a ternary's `?`.
    [
      'cn("h-full", open ?.5 : "min-h-0")',
      'cn("h-full min-h-0", open ?.5 : "p-2")',
    ],
    ['cn("h-full", x?.5:"min-h-0")', 'cn("h-full min-h-0", x?.5:"p-2")'],
    [
      'cn(["h-full", open ?.5 : "min-h-0"])',
      'cn("h-full min-h-0", ["p-2", open ?.5 : "x"])',
    ],
    // Only a root merge call passes its arguments through: other calls,
    // receivers, arrays and arrows hold conditional literals.
    ['cn("h-full", t("min-h-0"))', 'cn("h-full min-h-0", t("p-2"))'],
    ['cn("h-full", fn?.("min-h-0"))', 'cn("h-full min-h-0", fn?.("p-2"))'],
    [
      'cn("h-full", pick(open, "min-h-0"))',
      'cn("h-full min-h-0", pick(open, "p-2"))',
    ],
    [
      'cn("h-full", rows.map(() => "min-h-0"))',
      'cn("h-full min-h-0", rows.map(() => "p-2"))',
    ],
    [
      'pick(open, "h-full min-h-0", "h-full")',
      'cn(open ? "h-full min-h-0" : "h-full min-h-0")',
    ],
    // An element access's object is opaque, and its key never renders.
    ['cn("h-full", styles["min-h-0"])', 'cn("h-full min-h-0", styles["p-2"])'],
    [null, 'cn(map["h-full"], "p-2")'],
    // Tests read through parentheses, `x!` and `!`; a ternary's arms share
    // its test.
    [
      'cn("h-full", (open) && "min-h-0", !busy && "overflow-auto")',
      'cn("h-full", (open) && "min-h-0", !open && "overflow-auto")',
    ],
    [null, 'cn("h-full", open && "min-h-0", !(open) && "overflow-auto")'],
    [
      null,
      'cn("h-full", ((open)) ? "" : "min-h-0", open ? "overflow-auto" : "")',
    ],
    [null, 'cn("h-full", open! && "min-h-0", !open && "overflow-auto")'],
    [null, 'cn("h-full", isOpen() ? "min-h-0" : "overflow-auto")'],
    // A keyword operator's test is a variable of its own.
    [
      'cn("h-full", a in b && "min-h-0", !ainb && "overflow-auto")',
      'cn("h-full min-h-0", a in b && "p-2")',
    ],
    [
      'cn("h-full", x instanceof Y && "min-h-0", !xinstanceofY && "overflow-auto")',
      'cn("h-full min-h-0", x instanceof Y && "p-2")',
    ],
    // Arrow defaults and types, optional and non-null calls, signed numbers,
    // keyword keys and non-ASCII names read without a throw.
    [
      'cn("h-full", items.some((x = 0) => x) && "min-h-0")',
      'cn("h-full min-h-0", items.some((x = 0) => x) && "p-2")',
    ],
    [
      'cn("h-full", rows.map((r = "min-h-0") => r))',
      'cn("h-full min-h-0", rows.map((r = "p-2") => r))',
    ],
    [
      'cn("h-full", items.map((x = 1) => x) && "min-h-0")',
      'cn("h-full min-h-0", items.map((x = 1) => x) && "p-2")',
    ],
    [
      'cn("h-full", items.some((a, b): boolean => a > b) && "min-h-0")',
      'cn("h-full min-h-0", items.some((a, b): boolean => a > b) && "p-2")',
    ],
    ['cn("h-full", fn?.(a, b))', 'cn("h-full min-h-0", fn?.(a, b))'],
    ['cn("h-full", fn!(a, b))', 'cn("h-full min-h-0", fn!(a, b))'],
    ['cn("h-full", x > -1 && "min-h-0")', 'cn(x > -1 && "h-full min-h-0")'],
    [
      'cn("h-full", { new: isNew, "min-h-0": open })',
      'cn("h-full", { new: isNew, "min-h-0": true })',
    ],
    [
      `cn("h-full", ${CAFE} > 1 && "min-h-0")`,
      `cn(${CAFE} > 1 && "h-full min-h-0")`,
    ],
    // Literal text reads cooked.
    [`cn("h${BS}x2dfull")`, `cn("h${BS}x2dfull min-h-0")`],
    [`cn("x${BS}nh-full")`, `cn("x${BS}nh-full min-h-0")`],
    [`cn("h-${BS}\nfull")`, `cn("h-${BS}\nfull min-h-0")`],
    // A token glued only to literal arms of white space, or to arms that
    // render empty up to white space, reads as written.
    [null, 'cn("h-full", `min-h-0 ${sfx}`)'],
    [null, '`h-full min-h-0 ${open && "p-2"}`'],
    [null, '`h-full min-h-0 ${""}${sfx}`'],
    [null, '`h-full min-h-0${open ? "" : " p-2"} ${sfx}`'],
    [null, 'cn("h-full min-h-0", `p-2${open ? " x" : ""}`)'],
    // A `cn`/`clsx` object's plain and shorthand keys are classes.
    [
      'cn("absolute h-full", { relative: open })',
      'cn("absolute h-full min-h-0", { relative: open })',
    ],
    [
      'cn("absolute h-full", { relative })',
      'cn("absolute h-full min-h-0", { relative })',
    ],
    [
      'cn("h-full absolute", { static: true })',
      'cn("h-full absolute min-h-0", { static: true })',
    ],
    // A ternary's test and a non-final `&&` operand never render.
    [
      'cn("p-2", tabs.includes(x) ? "h-full" : "b")',
      'cn("p-2", tabs.includes("h-full") ? "a" : "b")',
    ],
    [
      'cn("p-2", tabs.includes(x) && "h-full")',
      'cn("p-2", tabs.includes("h-full") && "flex-1")',
    ],
    ['cn({ "min-h-0": true }) ? "h-full" : "p-2"', null],
    ['(cn({ "min-h-0": open }) && open && "h-full") || undefined', null],
    // A number tests as a constant: `0` and `0n` are falsy, any other true.
    ['cn("p-2", 1 && "h-full")', 'cn("p-2", 0 && "h-full")'],
    [null, 'cn("p-2", 0n && "h-full")'],
    // In a test or an opaque place each token has a variable of its own.
    [
      'cn(`h-full min-h-0 ${x}` || "p-2")',
      'cn("min-h-0", `h-full min-h-0 ${x}` || "p-2")',
    ],
    ['cn("p-2", t("h-full min-h-0"))', 'cn("min-h-0", t("h-full min-h-0"))'],
  ];
  const rows = [
    ...pairs.flatMap(([bad, good]) => [
      ...(bad ? [[bad, cnHost(bad), "fails"]] : []),
      ...(good ? [[good, cnHost(good), "passes"]] : []),
    ]),
    // A shorthand `className` is a forward, and so is one in a template.
    [
      "cva root, h-full",
      CN + host('<Pane className="h-full" />', VARIANTS),
      "fails",
    ],
    [
      "cva root, h-full min-h-0",
      CN + host('<Pane className="h-full min-h-0" />', VARIANTS),
      "passes",
    ],
    [
      "Redacted, h-full",
      host('<Redacted className="h-full" />', REDACTED),
      "fails",
    ],
    [
      "Redacted, h-full min-h-0",
      host('<Redacted className="h-full min-h-0" />', REDACTED),
      "passes",
    ],
    // Each spelling that reads `className` off `props` forwards it.
    ...[
      "props?.className",
      "props!.className",
      "(props).className",
      'props["className"]',
      'cn("p-2", props?.className)',
    ].flatMap((e) => [
      [
        `${e}, h-full`,
        CN + host('<Pane className="h-full" />', byProps(e)),
        "fails",
      ],
      [
        `${e}, h-full min-h-0`,
        CN + host('<Pane className="h-full min-h-0" />', byProps(e)),
        "passes",
      ],
    ]),
    // A `cn` object's key or value, or an arrow's own parameter, named
    // className is no forward.
    ...[
      ["cn({ className })", "passes"],
      ['cn({ "p-2": className })', "passes"],
      ['cn("p-2", rows.map((className) => className))', "passes"],
      ['cn("p-2", className)', "fails"],
    ].map(([e, want]) => [
      `${e}, h-full`,
      CN + host('<Pane className="h-full" />', named(e)),
      want,
    ]),
  ];
  const wrong = rows.flatMap(([label, text, want]) => {
    let got;
    try {
      const found = check(text);
      const at = `${REL}:${text.startsWith(CN) ? 6 : 5}: `;
      if (found.length === 0) got = "passes";
      else if (found.length === 1 && found[0].startsWith(at)) got = "fails";
      else got = found.join(" | ");
    } catch (err) {
      got = `throws: ${err.message}`;
    }
    return got === want ? [] : [`${label}\n  want: ${want}\n  got:  ${got}`];
  });
  assert.deepEqual(wrong, []);
});

/** Each `[text, want]` row's verdict ("passes", "fails" at the mount's line,
 *  or the findings), listed when it differs from `want`. */
const verdicts = (rows) =>
  rows.flatMap(([text, want]) => {
    const found = check(text);
    const head = text.slice(0, text.indexOf("export function Host"));
    const line = 4 + head.split("\n").length;
    let got = found.join(" | ");
    if (found.length === 0) got = "passes";
    else if (found.length === 1 && found[0].startsWith(`${REL}:${line}: `))
      got = "fails";
    return got === want ? [] : [`${text}\n  want: ${want}\n  got:  ${got}`];
  });

test("F28: overflow is read per axis, as CSS computes it", {
  skip: scanSkip,
}, () => {
  const box = (cls) => host(`<div className="${cls}">b</div>`);
  const merged = (args) => CN + host(`<div className={cn(${args})}>b</div>`);
  assert.deepEqual(
    verdicts([
      // One axis that scrolls or hides makes a scroll container: the other
      // axis's `visible` then computes to `auto`.
      [box("h-full overflow-auto overflow-y-visible!"), "passes"],
      [box("h-full overflow-x-auto"), "passes"],
      [box("h-full overflow-x-hidden"), "passes"],
      [box("h-full overflow-x-scroll"), "passes"],
      [box("h-full overflow-y-visible overflow-x-auto"), "passes"],
      [merged('"h-full overflow-auto", "overflow-y-visible!"'), "passes"],
      // `clip` computes to `hidden` only beside a scrolling axis.
      [box("h-full overflow-x-clip"), "fails"],
      [box("h-full overflow-clip"), "fails"],
      [box("h-full overflow-x-clip overflow-y-visible"), "fails"],
      [
        box("h-full overflow-auto overflow-x-visible! overflow-y-visible!"),
        "fails",
      ],
      // Both important, the group Tailwind 4.3.5 emits later wins its axis;
      // a plain axis member loses to an important shorthand.
      [box("h-full overflow-x-auto! overflow-visible!"), "passes"],
      [box("h-full overflow-y-auto! overflow-visible!"), "passes"],
      [box("h-full !overflow-y-auto overflow-visible!"), "passes"],
      [box("h-full overflow-x-auto overflow-visible!"), "fails"],
      [box("h-full overflow-y-auto overflow-visible!"), "fails"],
      [
        box("h-full overflow-x-visible! overflow-y-visible! overflow-auto!"),
        "fails",
      ],
      // Merged, a later shorthand drops both axis members.
      [merged('"h-full overflow-x-auto", "overflow-visible"'), "fails"],
      // Two values of one group are the stylesheet's call: neither counts.
      [box("h-full overflow-auto overflow-visible"), "fails"],
      // `sr-only`'s `overflow: hidden` keeps the axis nothing resets.
      [box("sr-only relative overflow-x-visible h-full"), "passes"],
      [
        box("sr-only relative overflow-x-visible overflow-y-clip h-full"),
        "fails",
      ],
    ]),
    [],
  );
});

test("F29: a forwarded className resolves inside the root's merge per world", {
  skip: scanSkip,
}, () => {
  const TW = 'import { twMerge } from "tailwind-merge";\n';
  const pane = (root, name = "Pane") =>
    `function ${name}({ className }: { className?: string }) {\n  return <div className={${root}}>pane</div>;\n}`;
  const mount = (expr, root, imports = CN) =>
    imports + host(`<Pane className={${expr}} />`, pane(root));
  const TAIL = 'cn("h-full", className, "not-sr-only")';
  const SR = 'cn(open ? "overflow-auto" : "min-h-0", busy && "sr-only")';
  assert.deepEqual(
    verdicts([
      // Open and busy, the caller's merge drops `overflow-auto` for `sr-only`,
      // which the root's `not-sr-only` then drops: nothing relieves `h-full`.
      [
        mount(
          'twMerge(open ? "overflow-auto" : "min-h-0", busy ? "sr-only" : "")',
          'twMerge("h-full", className, "not-sr-only")',
          CN + TW,
        ),
        "fails",
      ],
      [mount(SR, TAIL), "fails"],
      [mount('cn(open ? "overflow-auto" : "min-h-0")', TAIL), "passes"],
      [
        mount('cn(open ? "overflow-auto" : "min-h-0", busy && "p-2")', TAIL),
        "passes",
      ],
      // Unmerged at the caller, `overflow-auto` reaches the root's merge, and
      // the `sr-only` that merge drops removes nothing.
      [paneMount("overflow-auto sr-only", TAIL), "passes"],
      // Through a middle component's merge, the caller's worlds still hold.
      [
        CN +
          host(
            `<Outer className={${SR}} />`,
            `${pane('cn("p-2", className)', "Outer").replace("<div", "<Pane").replace(">pane</div>", " />")}\n${pane(TAIL)}`,
          ),
        "fails",
      ],
    ]),
    [],
  );
});

test("F30: a token with `!` at both ends emits no rule and merges with none", {
  skip: scanSkip,
}, () => {
  const box = (cls) => host(`<div className="${cls}">b</div>`);
  const merged = (args) => CN + host(`<div className={cn(${args})}>b</div>`);
  assert.deepEqual(
    verdicts([
      [box("h-full !overflow-x-auto!"), "fails"],
      [box("h-full !overflow-x-hidden!"), "fails"],
      [box("h-full !overflow-x-scroll!"), "fails"],
      [merged('"h-full", "!overflow-x-auto!"'), "fails"],
      [merged('"h-full overflow-x-visible!", "!overflow-x-auto!"'), "fails"],
      [box("h-full !overflow-auto!"), "fails"],
      [box("h-full !overflow-y-auto!"), "fails"],
      [box("h-full !min-h-0!"), "fails"],
      [box("h-full !sr-only!"), "fails"],
      [
        box("h-full overflow-auto !overflow-x-visible! !overflow-y-visible!"),
        "passes",
      ],
      [
        box(
          "relative h-full sr-only !overflow-x-visible! !overflow-y-visible!",
        ),
        "passes",
      ],
      // Nor does a merge drop anything for it.
      [merged('"h-full min-h-0", "!min-h-full!"'), "passes"],
    ]),
    [],
  );
});

test("F31: position follows the stylesheet, importance first", {
  skip: scanSkip,
}, () => {
  const box = (cls) => host(`<div className="${cls}">b</div>`);
  const root = 'cn("h-full", className)';
  assert.deepEqual(
    verdicts([
      // The caller's string renders both members; the root's merge keeps the
      // later of one importance, whichever the stylesheet would pick.
      [paneMount("absolute! !relative", root), "fails"],
      [paneMount("fixed! !static", root), "fails"],
      [paneMount("relative absolute", root), "passes"],
      // `not-sr-only` sets `position: static`, `sr-only` `absolute`.
      [box("h-full! absolute not-sr-only!"), "fails"],
      [box("size-full! fixed !not-sr-only"), "fails"],
      [box("h-full! absolute! not-sr-only!"), "passes"],
    ]),
    [],
  );
});

test("F32: a `/` token Tailwind emits no rule for only merges", {
  skip: scanSkip,
}, () => {
  const box = (cls) => host(`<div className="${cls}">b</div>`);
  const merged = (args) => CN + host(`<div className={cn(${args})}>b</div>`);
  const pane = (expr) =>
    CN +
    host(
      `<Pane className={${expr}} />`,
      'function Pane({ className }: { className?: string }) {\n  return <div className={cn("h-full", className)}>pane</div>;\n}',
    );
  assert.deepEqual(
    verdicts([
      // tailwind-merge files `x/50` under `x`'s group and drops what `x`
      // would; the token itself sets nothing on the box.
      [merged('"h-full min-h-0", "min-h-full/50"'), "fails"],
      [merged('"h-full overflow-auto", "overflow-visible/50"'), "fails"],
      [merged('"h-full absolute", "relative/50"'), "fails"],
      [
        paneMount("min-h-screen/50", 'cn("h-full min-h-0", className)'),
        "fails",
      ],
      [merged('"h-full hidden", "flex/50"'), "fails"],
      [merged('"h-full", "h-full/50"'), "passes"],
      [merged('"h-full! absolute", "sr-only/50"'), "fails"],
      [pane('cn("overflow-y-auto", open && "overflow-y-visible/50")'), "fails"],
      [merged('"h-full min-h-0", "min-h-[0]/50"'), "fails"],
      // At another importance, or unmerged, it drops nothing.
      [merged('"h-full min-h-0!", "min-h-full/50"'), "passes"],
      [box("h-full min-h-0 min-h-full/50"), "passes"],
      // An integer fraction is a real value with its own rule.
      [merged('"h-full min-h-0", "min-h-1/2"'), "fails"],
    ]),
    [],
  );
});

let TW_MERGE = null;
let skip = false;
try {
  ({ twMerge: TW_MERGE } = await import("tailwind-merge"));
} catch (err) {
  if (process.env.GD_EXPECT_DEPS || err?.code !== "ERR_MODULE_NOT_FOUND")
    throw err;
  skip =
    "needs node_modules — frontend.yml's installed step is the enforced run";
}

test("the modelled groups agree with the installed tailwind-merge", {
  skip,
}, () => {
  const probes = [
    ...["block", "flex", "inline-flex", "grid", "hidden", "contents"],
    ...["sr-only", "not-sr-only", "absolute", "relative", "fixed", "sticky"],
    ...[
      "overflow-auto",
      "overflow-hidden",
      "overflow-visible",
      "overflow-clip",
    ],
    ...["overflow-y-auto", "overflow-y-scroll", "overflow-y-visible"],
    ...["overflow-y-hidden", "overflow-y-clip", "overflow-scroll"],
    ...["overflow-x-hidden", "overflow-x-clip", "overflow-x-visible"],
    ...["overflow-x-scroll", "!overflow-x-auto!", "!overflow-auto!"],
    ...["!min-h-0!", "!min-h-full!", "!sr-only!", "!relative!"],
    ...["min-h-full/50", "min-h-screen/50", "min-h-[0]/50", "h-full/50"],
    ...["overflow-visible/50", "overflow-y-visible/50", "relative/50"],
    ...["flex/50", "sr-only/50", "h-1/2/3", "min-h-0/50"],
    ...[
      "overflow-x-auto",
      "flex-col",
      "flex-row",
      "flex-col-reverse",
      "flex-1",
    ],
    ...["min-h-0", "min-h-full", "min-h-screen", "min-h-none", "min-h-lh"],
    ...["min-h-[10px]", "min-h-(--x)", "min-h-4", "min-h-0.5", "min-h-1/2"],
    ...["min-h-dvh", "min-h-fit", "min-h-px", "h-full", "h-auto", "h-4"],
    ...["h-px", "h-[3px]", "h-(--h)", "h-screen", "h-1/2", "h-fit", "h-lh"],
    ...["h-svh", "size-full", "size-4", "size-auto", "w-full", "max-h-full"],
    ...["h-foo", "min-h-foo", "overflow-foo", "md:min-h-full", "md:h-full"],
  ];
  const grouped = probes.filter((p) => twGroup(p));
  assert.ok(grouped.length > 40, `${grouped.length} grouped probes`);
  const misses = [];
  for (const x of probes) {
    for (const y of probes) {
      if (x === y) continue;
      const kept = new Set(TW_MERGE(`${x} ${y}`).split(" "));
      const mine = new Set(
        twResolve(
          [
            { tok: x, cond: false },
            { tok: y, cond: false },
          ],
          true,
        ).map((t) => t.tok),
      );
      for (const t of [x, y]) {
        if (twGroup(t) && kept.has(t) !== mine.has(t))
          misses.push(`${x} ${y}: ${t}`);
      }
    }
  }
  assert.deepEqual(misses, []);
  // tailwind-merge keeps both members across importance; the stylesheet's
  // `!important` decides, which the model applies.
  assert.equal(TW_MERGE("min-h-0 !min-h-full"), "min-h-0 !min-h-full");
  assert.deepEqual(
    twResolve(
      [
        { tok: "min-h-0", cond: false },
        { tok: "!min-h-full", cond: false },
      ],
      true,
    ).map((t) => t.tok),
    ["!min-h-full"],
  );
  const disagree = (classes) => {
    const kept = new Set(TW_MERGE(classes).split(" "));
    const mine = new Set(
      resolve(classes, true).map((t) => t.replace(/\?$/, "")),
    );
    return classes
      .split(" ")
      .filter((t) => twGroup(t) && kept.has(t) !== mine.has(t))
      .map((t) => `${classes}: ${t}`);
  };
  // Ordered triples: a member the merge drops removes nothing before it.
  const trio = [
    ...["sr-only", "not-sr-only", "absolute", "relative", "h-full", "h-4"],
    ...["size-4", "size-full", "overflow-auto", "overflow-y-auto", "min-h-0"],
    ...["flex", "hidden", "overflow-x-auto", "overflow-visible"],
    ...["overflow-y-visible"],
  ];
  const triples = trio.flatMap((x) =>
    trio.flatMap((y) =>
      trio.flatMap((z) =>
        x === y || y === z || x === z ? [] : [`${x} ${y} ${z}`],
      ),
    ),
  );
  assert.equal(triples.length, 3360);
  assert.deepEqual(triples.flatMap(disagree), []);
  // tailwind-merge merges `!x` and `x!` as one importance, as `important`
  // reads them (across importance it keeps both, as the min-h pair shows).
  const spellings = [
    ...["!absolute", "absolute!", "!relative", "relative!", "!h-full"],
    ...["h-full!", "!sr-only", "sr-only!", "not-sr-only!", "!h-4", "fixed!"],
    ...["overflow-auto!", "!overflow-visible", "overflow-x-auto!"],
    ...["overflow-y-visible!", "!overflow-y-auto", "!static", "static!"],
    ...["!fixed", "!not-sr-only", "min-h-full/50!", "!min-h-full/50"],
  ];
  assert.deepEqual(
    spellings.flatMap((x) =>
      spellings.flatMap((y) => (x === y ? [] : disagree(`${x} ${y}`))),
    ),
    [],
  );
  // The importance arm drops a member from the box but not from the string,
  // so it still removes others, as in tailwind-merge.
  assert.deepEqual(disagree("min-h-full min-h-0 !min-h-full"), [
    "min-h-full min-h-0 !min-h-full: min-h-0",
  ]);
  // What a merge renders (`.rendered`, what a forward hands on) is
  // tailwind-merge's output, read-group members in order.
  const unrendered = (classes) => {
    const ours = (list) => list.filter((t) => mergeGroup(t)).join(" ");
    const mine = twResolve(
      classes.split(" ").map((tok) => ({ tok, cond: false })),
      true,
    ).rendered.map((t) => t.tok);
    const kept = TW_MERGE(classes).split(" ");
    return ours(mine) === ours(kept) ? [] : [classes];
  };
  const pairs = (list) =>
    list.flatMap((x) => list.flatMap((y) => (x === y ? [] : [`${x} ${y}`])));
  assert.deepEqual(
    [
      ...pairs(probes),
      ...triples,
      ...pairs(spellings),
      ...["h-full absolute! !relative", "min-h-full min-h-0 !min-h-full"],
      ...["h-full min-h-0! min-h-full/50!", "h-full min-h-0! min-h-full/50"],
      ...[
        "h-full absolute sr-only/50",
        "h-full hidden flex/50",
        "min-h-0 min-h-1/2",
      ],
    ].flatMap(unrendered),
    [],
  );
});
