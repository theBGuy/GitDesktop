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
//   space. A token is CONDITIONAL when its guard (Worlds) is non-empty. A
//   merge callee is the member its import binds (`cn as cx`, a namespace's
//   `u.cn`, clsx's default export) from the module that exports it (`cn`
//   src/lib/utils, `clsx` clsx, `twMerge` tailwind-merge; an `@/` or relative
//   path read normalised, a spelled `.js`, `.jsx`, `.ts` or `.tsx` extension
//   only where it names the file defining the merge, src/lib/utils.ts, as
//   written or as a `.js` spelling of it (as Vite, which builds the app,
//   resolves it); from any other, another call), or a name the file neither
//   imports nor binds (a name it binds in a scope holding the call, a local
//   `const cn` or a parameter, is another call).
//   A token renders as written at the root, as the argument of a
//   `cn`/`clsx`/`twMerge` call where the root renders or a member of an
//   array there, as a `?:` result and as a final `&&`/`||`/`??` operand; a
//   merge call inside that call renders its own resolution's survivors
//   (Worlds). A merge call in a `||`/`??` left operand (a test) reads its
//   arguments the same way behind one fresh variable of its own: it renders
//   whole or not at all. Elsewhere in a test, and in an opaque position (a
//   `!` operand, any other call's callee or arguments, the object of a
//   member read or an element access, an arrow, a template's `${...}`),
//   each token takes a fresh variable of its own, except that the tokens of
//   a literal a `${...}` renders (through parentheses, `?:` results and
//   `&&`/`||`/`??` operands) share one. A `${...}` that is exactly a forward
//   (through parentheses and `x!`), in a template that renders as written,
//   renders the caller's className where the template renders. A ternary's
//   test, a non-final `&&` operand, an object's value, an element access's
//   key and a comparison's operands never render. A `cn`/`clsx` object's key
//   (quoted, plain or shorthand: there `{ className }` is the class
//   `className`) renders where its value is true. A segment's edge token
//   glued to a `${...}` (no white space between) reads as written beside a
//   literal arm whose edge is white space, and throws beside one that adds
//   text (a literal's non-blank edge, a keyword, `undefined`, a number, a
//   forward) or one the scan doesn't read (an identifier, `NaN` included, a
//   member read, an element access, a call's result), looking past values
//   that can render empty to the next part, whose edge (a segment's included)
//   is judged the same way. Two `${...}` with an empty segment between them
//   are glued too, and throw unless one side separates them: every edge that
//   can end the left side, or every edge that can start the right side, is a
//   literal's white space (each side read as above, values that render empty
//   passed over). Where nothing renders, glue isn't judged.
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
//   as a `cn`/`clsx`/`twMerge` value; a forward inside a merge call nested
//   in the root's throws; a string, template, object or array literal
//   before `.`, and an object or array literal before `[`, throw; inside a
//   `${...}` an arrow, array or object throws, and so does a `!` or a
//   comparison the `${...}` renders as text (a ternary's test it doesn't);
//   a template token glued to a `${...}` value the scan doesn't read throws.
// - Resolution (`realWorld`, one world's present tokens), by the installed
//   tools: a value rendered through a `cn(...)`/`twMerge(...)` call that the
//   root renders (bare, as a `?:` result or a final `&&`/`||`/`??` operand,
//   through parentheses or `x!`; in a `||`/`??` test, in the worlds of one
//   variable of its own that all its tokens share), in each world where that
//   call renders, renders what tailwind-merge returns for its tokens in
//   order; any other class string renders as written (`.rendered`, what a
//   forward hands on). The rendered tokens without a variant (a `:` outside
//   `[...]`/`(...)`) are compiled by tailwindcss's `compile()` over
//   src/App.css, its `@import`s, `@theme` and `@utility` rules included, and
//   `build()`, a scan's tags in one build (`compile`). The build with no
//   tokens files each own class block it already holds (`@source inline`)
//   under that class; each block a later build adds is filed under the token
//   its class selector names, escapes decoded. A block setting a read
//   property anywhere but a compiled token's own class block in the utilities
//   layer throws and refuses its class, however it was read before (its
//   rules and the worlds read over them stand no more), and every new class
//   of its build when it names none of them, while the build's other
//   classes are filed; compiling a refused class again throws the same
//   refusal. A build that changes the stylesheet with no block added, drops
//   any copy of a rule filed before, or puts two filed rules in another
//   order (each at its last copy), throws, and so does every later build.
//   Skipped:
//   the base layer (preflight's `hr { height: 0 }`), `@keyframes` frames,
//   and a block nested under a class whose one selector starts `&::`,
//   `& >`, `& +`, `& ~` or `& ` with no second `&` (it styles a
//   pseudo-element or another element). Per property the box takes an
//   `!important` declaration over a plain one, then the later one in the
//   stylesheet (`overflow` sets both axes). The box reads `height` (or
//   `block-size`), `min-height` (or `min-block-size`), `overflow-x`/`-y`,
//   `display`, `position` and `flex-direction`, each value canonical
//   (`valueOf`): a height it can't classify is dropped, a math one kept
//   only when its grammar and types read as a length-percentage (`calc()`,
//   `min()`, `max()`, `clamp()`, `mod()`, `rem()`, `abs()`, `sign()`;
//   `mathLength`), a plain percentage reads as its number (`100.0%` as
//   `100%`), a min-height is dropped only when invalid (`-10px`, `none`) and
//   otherwise kept as relieving nothing, a keyword is lowercased and folded
//   (`block flex` to `flex`, `-webkit-sticky` to `sticky`, `overlay` to
//   `auto`), and a keyword value it can't classify throws. F35 samples the
//   tool behaviour the verdicts rest on.
// - Worlds (`worldResolve`): a conditional token's guard is the conjunction
//   of the tests it sits behind, read off the AST: `T && L`: T true;
//   `T ? A : B`: T true in A, false in B; `T || L`: T false; `T ?? L`: `T??`
//   true (a `!`-led T is a boolean, so L never renders); a `cn`/`clsx`
//   object key: its value true. A test reads through parentheses, `x!` and
//   `!` (each `!` flipping it), so `open`, `(open)`, `open!` and `!open` are
//   one plain-reference variable (as is `a?.b`) per className value; `true`
//   and a non-zero number hold, and `false`, `null`, `undefined`, `0` and
//   `0n` mean the token never renders (`undefined` read as a variable where
//   the file binds that name). Any other test is a variable of its own,
//   shared only by its ternary's two arms. A merge call in a `||`/`??` test
//   is one variable of its own, part of every guard inside it, and so is a
//   literal a `${...}` renders, shared by its tokens (Class tokens). A
//   forwarded caller token keeps its guard plus the forward's own, and the
//   caller's variables join the root's: in each root world it
//   renders exactly where the caller's rendered string holds it in the world
//   those variables pick, so the root's merge resolves the whole sequence
//   (root tokens before the forward, the caller's survivors, the root's
//   later tokens) and a member either merge dropped relieves nothing. A merge
//   call nested in the root's resolves the same way: its tokens render in
//   each root world exactly where its own rendered string holds them. Each
//   assignment of the variables that guard a token that matters to the box
//   is one world; more than 10 such variables throws. A token matters when
//   it sets the box or is a `space-y-*`, and, where some world merges, when
//   it can drop a token that matters; in a value that feeds a caller's merge
//   (nested, forwarded, or a mount's), dropping any token counts, and a
//   feeding value no world merges keeps its inner merges' variables. A
//   box's own class read feeds nothing.
// - Component roots: a column-0 `export function`, `export default function`,
//   `function`, `export const Name =` or `const Name =` (async, generic and
//   typed forms included; a declared return type is skipped, its object
//   braces too) with a capitalized name. Its roots are the
//   parentless tags a `return` reaches with no `;`, `=>` or `function`
//   between while only the component's own function body is open (control
//   blocks don't count), or the expression body of the arrow. A transparent
//   root contributes each child as a root, and a root that is `contents` in
//   some worlds only contributes itself and each child. A mount has one
//   class set per root (recursive, cycle-guarded); a same-file definition
//   wins, then the one the file's import names (`@/` or relative, normalised,
//   a `.js`, `.jsx`, `.ts` or `.tsx` extension dropped; a package import
//   resolves to none), else every exported definition of that name.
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
// - RIGID: in some world the box's `height` computes to `100%` (`h-full`,
//   `size-full`, `h-[100%]`), its `min-height` doesn't compute to zero
//   (`computesToZero`), it is no scroll container (neither axis `auto`,
//   `scroll` or `hidden`; CSS computes the other axis's `visible` to `auto`
//   and `clip` to `hidden` beside one, so `clip` alone relieves nothing),
//   and it is in flow.
// - In flow, per world: `display` other than `none`, and `position` other
//   than `absolute` or `fixed`.
// - Transparent nodes, climbed through for parents and expanded for roots and
//   siblings: fragments, `Fragment`, `React.Fragment`, `Suspense`, `Activity`,
//   names ending `Context`, `Provider` or `ErrorBoundary`, and a lowercase tag
//   whose box computes `display: contents` in every world (read with no
//   mount, as RIGID reads it). A lowercase tag whose box, read so, is
//   `contents` in some worlds only (`maybeContents`) is no box in those in
//   every read of it, mounted or not (not rigid, not in flow, not a column),
//   except a `contents` world that renders a `before:` or `after:` variant:
//   that world is a box, its `::before`/`::after` an item. On the climb it is
//   a host candidate itself, and, where it can be `contents`, the climb also
//   goes on through it to the next candidate.
// - Siblings: the other child slots of the first non-transparent ancestor (one
//   direct child tag, or one top-level `{…}` child expression whose alternates
//   are one slot). A slot counts when it can paint in flow: a tag with a class
//   set in flow in some world, or one whose root (itself, or a mounted
//   component's) is `contents` in some worlds and holds a slot that counts
//   there, a mounted root's read with no shared condition; non-blank JSX
//   text; an expression with one VALUE ARM that counts. Arms: a comma
//   expression's last operand (read off the TypeScript AST, so a
//   type-argument list's comma splits nothing), both results of `?:`, every
//   operand of `||` and `??`, the last operand of `&&`, recursively, parens
//   trimmed. An arm holding JSX counts by its tags; a tag-free arm counts
//   unless blank or a literal that paints nothing (`null`, `undefined`
//   where the file binds no such name, `true`, `false`, a white-space-only
//   string), a bare identifier bound once in the file to
//   JSX (a `let` or `var` only while never assigned again) being read as that
//   JSX. A self-closing `<span … />` with no spread, no `style`, a
//   `className` absent or one string literal, and every token on the closed
//   non-box list (NON_BOX) doesn't count; a parent's `space-y-*` rendered in
//   a world where that box is a flex column makes every child count.
// - FAIL: rigid, at least one counted sibling, and the ancestor resolves to a
//   flex column in some world (`display` `flex`/`inline-flex` with
//   `flex-direction` `column(-reverse)`), or there is no such ancestor (a
//   multi-child fragment handed to code the scan can't follow: fail
//   closed), all in one JOINT world of the group (`groupCount`), under any
//   host candidate of the climb. The group's sources are the node, the
//   ancestor, each sibling slot, each expression slot between them on the
//   climb and each tag the climb went on through as `contents`, which must
//   be `contents` in a world that agrees. One more sibling counts per tag
//   laying out pseudo-element boxes (Transparent nodes) beside promoted
//   children: a tag the climb went through, or a mounted root holding the
//   root the node is rigid by, with an agreeing world that is `contents`
//   and renders a pseudo-element's token. A variable of a tag's own
//   className (read with no mount) whose key is a plain reference, written
//   inside the group's tree in a function that encloses the whole tree,
//   has the identity (innermost function or class around its writer, key);
//   a slot arm's guard (Worlds' tests on the arm's path, a plain reference
//   only, in such a function) has the identity (the slot's function or
//   class, key, `??` marked). An identity two sources read is shared, and a
//   joint world assigns each shared identity: a tag's worlds that agree with
//   it stand, an arm whose guards it contradicts counts for nothing, the
//   node must sit on arms whose guards it satisfies, and the ancestor's
//   spacing counts in the column worlds that agree. Every other variable
//   stays each tag's own. More than 10 shared identities throws.
// ALLOWLIST rows are per-file counts with a rationale; a drifted count or a
// row with no finding fails, and so do zero files, zero component roots, zero
// rigid nodes, an unreadable file, a file holding U+2028, U+2029 or a lone
// CR (JS ends a `//` comment there, the masker only at LF), a tag that never
// closes and a `className` value running past its tag.
// OUT OF SIGHT, closed list (each shape is deliberately unmodelled; a new
// one joins this list or the model, never neither):
//  1. Classes from constants, props, a spread's object or a template's
//     `${...}` value other than a literal or a forward (only string
//     literals, `cn`/`clsx` object keys and forwards of the caller's
//     className are read; a literal a `${...}` renders reads as one
//     conditional unit whose `?:` or `&&` test is unread); a call's result
//     (only a `cn`/`clsx`/`twMerge` call where the root renders, or nested
//     in one, passes its arguments through; every other call's literals
//     read as conditional); and an element access's result.
//  2. Variant-prefixed classes (`md:min-h-0`): merged, never compiled, so
//     how one overrides a base class at that breakpoint or state is unread.
//  3. A custom merge config (`extendTailwindMerge`); properties the box
//     doesn't read (`max-h-*` against `h-full`, `inset-*`, `flex-basis`,
//     `flex-flow`); CSS App.css writes outside its utilities; animated
//     values (`@keyframes`, whatever the fill mode); a value that computes
//     to `100%` or zero only in the browser (`h-[calc(100%)]`,
//     `min-h-(--x)`, a unitless `0e0` or a `calc(0px)` min-height, left
//     unread); a math height the reader doesn't take, dropped and so unseen
//     like `h-[calc(100%)]`: `round()` (`h-[round(100%,1px)]`), other
//     functions (`sin()`, `pow()`), `fit-content()`, `anchor-size()`, a
//     `-webkit-` prefix on anything but `calc()`, a length times a length,
//     a division by a length, and nesting past the cap; `mod()`, `rem()`,
//     `abs()` and `sign()` stay accepted though WebView support for them is
//     unprobed; and whether a `100%` height resolves (a parent of no
//     definite height).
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
//     span; a variant `contents`, and a root's `contents` that its mount's
//     className adds or overrides; the `::before`/`::after` boxes a tag
//     `contents` in every world still lays out as items.
// 11. A `{items.map(…)}` (any arm holding JSX that isn't one element) is read
//     by its tags alone, so a string a callback or call returns beside JSX
//     (`render("x", <A />)`) is not counted, and repeated rigid items never
//     count as siblings of each other.
// 12. The left operand of `&&`, which renders when it is `0` or `NaN`; a
//     group's joint worlds hide it where a tag's class reads the same
//     reference (`{count && <header />}` beside a node whose class reads
//     `count` sees the header only where `count` is true, never the `0`).
// 13. Whether the content can actually outgrow the space.
// 14. Compound (`+=` and friends) and destructuring writes to a `let` or
//     `var` binding: not counted as writes, so its initializer still stands.
// 15. An arrow's unparenthesized function return type
//     (`(): () => void => …`): its `=>` is read as the arrow.
// 16. Correlation between tags' conditions beyond one plain reference read in
//     one function inside the group's tree (FAIL): a prop that links a
//     caller's condition to its root's, references in different functions
//     (an arrow's own parameter included) or in a function nested in the
//     tree (a `.map` callback runs once per item), JSX read through a bound
//     identifier, and a mounted root's own conditions (each mount is its own
//     instance) stay independent per tag.
// 17. A call or getter between two reads of the same plain reference can
//     change its value, and the scan reads each plain reference as one
//     variable per className value, and as one across a rigid group's tags
//     and slot guards within one function.
// 18. The exact scope of a merge name's local binding: its range is read
//     wide, so a call to the name anywhere in it is another call, even
//     before the binding or past a block's end: a `var`, function, class,
//     enum or namespace declaration binds the whole function body around it
//     (or the file), and a destructured `var` or `catch` name or an
//     `import x =` the whole file. A bodiless signature's parameter binds
//     nothing.
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, posix, win32 } from "node:path";
import { performance } from "node:perf_hooks";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";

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

/** The walk (`WALKS`) an F45 watchdog worker runs when it imports this
 *  file: there no test registers. Null on the main thread. */
const WALK = isMainThread ? null : (workerData?.flexWalk ?? null);
const test = WALK ? () => {} : nodeTest;

/** The installed typescript (which parses each `{...}` className),
 *  tailwind-merge and tailwindcss (which resolve each box), or null where
 *  node_modules is absent (the guards job runs this file without it): every
 *  test that scans then skips (node:test reads `skip` when `test()` runs, so
 *  this settles before the first call). */
let ts = null;
let twMerge = null;
let tailwind = null;
let scanSkip = false;
try {
  ts = (await import("typescript")).default;
  ({ twMerge } = await import("tailwind-merge"));
  tailwind = await import("tailwindcss");
} catch (err) {
  if (process.env.GD_EXPECT_DEPS || err?.code !== "ERR_MODULE_NOT_FOUND")
    throw err;
  scanSkip =
    "needs node_modules (typescript, tailwind-merge, tailwindcss), frontend.yml's installed step is the enforced run";
}

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TESTS = "src/test/";
const VENDORED = "src/components/ui/";
/** ROOT with forward slashes, the form Tailwind joins stylesheet paths in. */
const SLASHED = ROOT.replace(/\\/g, "/");

/** App.css's `@import`s, read as Tailwind's own loader reads them: an id
 *  starting `./` or `../` from the importing sheet's folder; a package from
 *  the nearest `node_modules` above it that holds one (pnpm's links
 *  followed), at its `exports` entry's `style`, then `default`, condition,
 *  or, without `exports`, the subpath, its `style` field or index.css. Any
 *  miss throws. */
function loadStylesheet(id, base) {
  const sheet = (file) => {
    const path = realpathSync(file).replace(/\\/g, "/");
    return {
      path,
      base: posix.dirname(path),
      content: readFileSync(path, "utf8"),
    };
  };
  if (/^\.\.?\//.test(id)) return sheet(posix.join(base, id));
  const parts = id.split("/");
  const n = id.startsWith("@") ? 2 : 1;
  const name = parts.slice(0, n).join("/");
  const sub = parts.slice(n).join("/");
  const pick = (e) =>
    typeof e === "string"
      ? e
      : e && typeof e === "object"
        ? pick(e.style ?? e.default)
        : null;
  const pkgDir = packageDir(name, base);
  if (pkgDir) {
    const pkg = JSON.parse(readFileSync(`${pkgDir}/package.json`, "utf8"));
    const ex = pkg.exports;
    let rel = sub || pkg.style || "index.css";
    if (ex !== undefined) {
      const subpaths =
        typeof ex === "object" &&
        Object.keys(ex).some((k) => k.startsWith("."));
      rel = pick(subpaths ? ex[sub ? `./${sub}` : "."] : sub ? null : ex);
    }
    if (typeof rel === "string") return sheet(posix.join(pkgDir, rel));
  }
  throw new Error(`App.css: no stylesheet for @import "${id}" from ${base}`);
}
/** The nearest `node_modules/<name>` at or above folder `base` that `exists`
 *  finds a package.json in, else null. The walk climbs by `parentOf` (the
 *  platform's `dirname`) and probes the root too, the folder that is its
 *  own parent: `/`, a drive's `C:/` or a share's `//srv/share/`. */
function packageDir(name, base, exists = existsSync, parentOf = dirname) {
  for (let dir = base; ; dir = parentOf(dir)) {
    const pkgDir = `${dir.endsWith("/") ? dir.slice(0, -1) : dir}/node_modules/${name}`;
    if (exists(`${pkgDir}/package.json`)) return pkgDir;
    if (parentOf(dir) === dir) return null;
  }
}

/** The one tailwindcss compiler of the run, over src/App.css (null when
 *  the scan skips). */
const TAILWIND = scanSkip
  ? null
  : await tailwind.compile(readFileSync(`${SLASHED}src/App.css`, "utf8"), {
      base: `${SLASHED}src`,
      loadStylesheet: async (id, base) => loadStylesheet(id, base),
      loadModule: async (id) => {
        throw new Error(`App.css loads a module (${id}) the scan doesn't`);
      },
    });

/** Reviewed findings, `{ count, rationale }` per file. */
const ALLOWLIST = {};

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

/** Whether a variant prefix guards a token (a `:` outside `[...]`/`(...)`). */
const hasVariant = (tok) => {
  let depth = 0;
  for (const c of tok) {
    if (c === "[" || c === "(") depth++;
    else if ((c === "]" || c === ")") && depth > 0) depth--;
    else if (c === ":" && depth === 0) return true;
  }
  return false;
};

/** A token's utility for the reads made on tokens rather than on the box
 *  (a host's `space-y-*`): "" under a variant or with `!` at both ends
 *  (Tailwind 4.3.5 emits no rule for it); an important `!` is stripped. */
function readToken(tok) {
  if (hasVariant(tok) || /^!.*!$/.test(tok)) return "";
  return tok.replace(/^!|!$/g, "");
}

/** The CSS properties the box reads (`overflow` read as both axes). */
const READ = new Set([
  ...["height", "min-height", "overflow", "overflow-x", "overflow-y"],
  ...["display", "position", "flex-direction"],
]);
/** Logical properties read as the physical one they set in a horizontal
 *  writing mode. */
const ALIAS = { "block-size": "height", "min-block-size": "min-height" };
const CSS_WIDE = /^(?:inherit|initial|unset|revert|revert-layer)$/;
/** A value a variable or function fills in at computed time. */
const SUBSTITUTED = /\b(?:var|env|attr)\(/i;
/** A non-negative length or percentage, or a signed zero (an exponent
 *  taken only before a unit). */
const LENGTH =
  /^(?:\+?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?(?:px|r?em|r?ex|r?ch|r?ic|r?cap|r?lh|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max)|cm|mm|q|in|pt|pc|%)|[+-]?(?:0+(?:\.0+)?|\.0+)(?:(?:e[+-]?\d+)?(?:px|r?em|r?ex|r?ch|r?ic|r?cap|r?lh|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max)|cm|mm|q|in|pt|pc|%))?)$/i;
/** The math functions a height is read through, the one list both the
 *  wrapper test and the tokens take. `round()`, `fit-content()` and
 *  `anchor-size()` are left out (WebView support unprobed), so a height
 *  using one is dropped. */
const MATH_FNS = "calc|min|max|clamp|mod|rem|abs|sign";
const MATH = new RegExp(`^(?:-webkit-calc|${MATH_FNS})\\(.*\\)$`, "i");
/** One token of a math value at `lastIndex` (sticky): CSS white space
 *  (space, tab, LF, CR, FF; JS's `\s` also takes spaces CSS doesn't), a
 *  math function's name and `(`, a constant, a number with an optional
 *  sign, exponent and length unit or `%`, an operator, a comma or a
 *  parenthesis. Atomic (a lookahead its backreference consumes), so a token
 *  is never re-split. The first alternative that matches wins: the
 *  functions come before the operators, or `-webkit-calc(` would read as
 *  `-`, and a signed number does too, so a sign glued to its number is the
 *  number's. */
const MATH_TOKENS = new RegExp(
  `(?=([ \\t\\n\\r\\f]+|(?:-webkit-calc|${MATH_FNS})\\(|(?:e|pi|-?infinity|nan)(?![\\w-])|[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?(?:px|r?em|r?ex|r?ch|r?ic|r?cap|r?lh|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max)|cm|mm|q|in|pt|pc|%)?|[-+*/(),]))\\1`,
  "iy",
);
/** Nesting (functions and parentheses) past this makes a math value
 *  unread. */
const MATH_DEPTH = 16;
/** Whether `v` is one math function call that types as a length-percentage
 *  (`L`; a number or constant is `N`), tokenized by `token` (MATH_TOKENS):
 *    sum = product {WS ("+"|"-") WS product}   (white space required)
 *    product = operand {[WS] ("*"|"/") [WS] operand}
 *    operand = signed number | constant | "(" sum ")" | fn (ARITY sums)
 *  A sum and a function's arguments take one type (`sign()` is `N`), `*`
 *  at most one `L`, `/` an `N` divisor. It never backtracks (linear time)
 *  and rejects nesting past `cap`, so it never throws; F37's worker
 *  rebuilds it from its source, so it closes over nothing. */
function mathLength(v, token, cap) {
  const ARITY = {
    calc: [1, 1],
    "-webkit-calc": [1, 1],
    abs: [1, 1],
    sign: [1, 1],
    mod: [2, 2],
    rem: [2, 2],
    clamp: [3, 3],
    min: [1, Number.POSITIVE_INFINITY],
    max: [1, Number.POSITIVE_INFINITY],
  };
  const CONSTANTS = ["e", "pi", "infinity", "-infinity", "nan"];
  const s = v.toLowerCase();
  const toks = [];
  for (let i = 0; i < s.length; ) {
    token.lastIndex = i;
    const m = token.exec(s);
    if (!m) return false;
    toks.push(m[1]);
    i += m[1].length;
  }
  let at = 0;
  let depth = 0;
  const isWs = (t) => t !== undefined && /^[ \t\n\r\f]/.test(t);
  const ws = () => {
    if (isWs(toks[at])) at++;
  };
  // Each reader returns "L", "N" or null (rejected).
  const fn = () => {
    const name = toks[at].slice(0, -1);
    const [lo, hi] = ARITY[name];
    if (++depth > cap) return null;
    at++;
    ws();
    const types = [];
    for (;;) {
      const t = sum();
      if (t === null || (types.length && t !== types[0])) return null;
      types.push(t);
      ws();
      if (toks[at] !== ",") break;
      at++;
      ws();
    }
    if (toks[at] !== ")" || types.length < lo || types.length > hi)
      return null;
    at++;
    depth--;
    return name === "sign" ? "N" : types[0];
  };
  const operand = () => {
    const t = toks[at];
    if (t === undefined) return null;
    if (t === "(") {
      if (++depth > cap) return null;
      at++;
      ws();
      const r = sum();
      ws();
      if (r === null || toks[at] !== ")") return null;
      at++;
      depth--;
      return r;
    }
    if (t.endsWith("(")) return fn();
    at++;
    if (CONSTANTS.includes(t)) return "N";
    if (/^[+-]?[\d.]/.test(t)) return /[a-z%]$/.test(t) ? "L" : "N";
    return null;
  };
  const product = () => {
    let a = operand();
    while (a !== null) {
      const j = isWs(toks[at]) ? at + 1 : at;
      const op = toks[j];
      if (op !== "*" && op !== "/") break;
      at = j + 1;
      ws();
      const b = operand();
      if (b === null) return null;
      if (op === "/") a = b === "N" ? a : null;
      else if (a === "L" && b === "L") a = null;
      else a = a === "L" || b === "L" ? "L" : "N";
    }
    return a;
  };
  const sum = () => {
    const a = product();
    while (
      a !== null &&
      isWs(toks[at]) &&
      (toks[at + 1] === "+" || toks[at + 1] === "-") &&
      isWs(toks[at + 2])
    ) {
      at += 3;
      if (product() !== a) return null;
    }
    return a;
  };
  const first = toks[0];
  if (first === undefined || first === "(" || !first.endsWith("(")) return false;
  return fn() === "L" && at === toks.length;
}
const SIZE =
  /^(?:auto|min-content|max-content|fit-content|stretch|-webkit-fill-available)$/;
/** One-keyword `display` values, and two-keyword forms folded to the name
 *  the reads compare (Tailwind emits `display: block flex` verbatim). */
const DISPLAY_ONE =
  /^(?:none|contents|block|inline|flow-root|flex|grid|table|list-item|inline-(?:block|flex|grid|table)|-webkit-(?:inline-)?box|table-(?:row|cell|caption|column|row-group|column-group|header-group|footer-group))$/;
const DISPLAY_FOLD = {
  flow: "block",
  "block flow": "block",
  "flow block": "block",
  "block flex": "flex",
  "flex block": "flex",
  "inline flex": "inline-flex",
  "flex inline": "inline-flex",
};
/** A canonical `display` value, or null. A multi-keyword one takes each of
 *  an outer, an inner and `list-item` at most once, in any order (CSS
 *  Display 3); `run-in`, `ruby` and `math` aren't read. */
const displayOf = (v) => {
  if (DISPLAY_ONE.test(v)) return v;
  if (Object.hasOwn(DISPLAY_FOLD, v)) return DISPLAY_FOLD[v];
  const w = v.split(" ");
  const outer = w.filter((x) => x === "block" || x === "inline");
  const inner = w.filter((x) =>
    ["flow", "flow-root", "flex", "grid", "table"].includes(x),
  );
  const item = w.filter((x) => x === "list-item");
  const ok =
    w.length >= 2 &&
    outer.length <= 1 &&
    inner.length <= 1 &&
    item.length <= 1 &&
    outer.length + inner.length + item.length === w.length &&
    (item.length === 1
      ? inner.every((x) => x.startsWith("flow"))
      : inner.length === 1);
  return ok ? v : null;
};
const KEYWORDS = {
  position: ["static", "relative", "absolute", "fixed", "sticky"],
  "overflow-x": ["visible", "hidden", "clip", "scroll", "auto"],
  "flex-direction": ["row", "row-reverse", "column", "column-reverse"],
};
const KEYWORD_ALIAS = { "-webkit-sticky": "sticky", overlay: "auto" };
/** A read property's value as the box compares it, or null where the
 *  browser drops the declaration. A height the scan can't classify is
 *  dropped, since that can only add rigidity; a min-height is dropped only
 *  when certainly invalid (negative, `none`), since dropping a valid one
 *  could leave an earlier zero relieving a rigid box, so any other is kept
 *  as a value that relieves nothing. A plain percentage reads as its number
 *  (`100.0%` as `100%`), and a math height only when `mathLength` types
 *  it a length-percentage.
 *  An unclassified keyword dropped by mistake could hide a box, so it
 *  throws. */
const valueOf = (p, v, where, token) => {
  if (SUBSTITUTED.test(v)) return v;
  const lc = v.toLowerCase().replace(/\s+/g, " ");
  if (CSS_WIDE.test(lc)) return lc;
  if (p === "height" || p === "min-height") {
    if (LENGTH.test(v) && v.endsWith("%")) return `${+v.slice(0, -1)}%`;
    if (LENGTH.test(v)) return v;
    if (
      MATH.test(v) &&
      (p === "min-height" || mathLength(v, MATH_TOKENS, MATH_DEPTH))
    )
      return v;
    if (SIZE.test(lc)) return lc;
    if (p === "height") return null;
    return lc === "none" || (v.startsWith("-") && LENGTH.test(v.slice(1)))
      ? null
      : v;
  }
  const kw = Object.hasOwn(KEYWORD_ALIAS, lc) ? KEYWORD_ALIAS[lc] : lc;
  const got =
    p === "display"
      ? displayOf(kw)
      : KEYWORDS[p.startsWith("overflow") ? "overflow-x" : p].includes(kw)
        ? kw
        : null;
  if (got !== null) return got;
  const err = new ScanError(
    `${where ? `${where}: ` : ""}Tailwind sets \`${p}: ${v}\`, a value the scan can't classify`,
  );
  err.token = token;
  throw err;
};
/** A declaration's `[property, value, important]` entries the box reads,
 *  each value canonical (`valueOf`); `where` and `token` name a refusal's
 *  writer and class. */
const readDecl = (d, where = "", token = null) => {
  const m = /^([\w-]+)\s*:\s*([^]*?)\s*(!\s*important)?$/i.exec(d);
  if (!m) return [];
  const p = ALIAS[m[1].toLowerCase()] ?? m[1].toLowerCase();
  if (!READ.has(p)) return [];
  const imp = !!m[3];
  if (p !== "overflow") {
    const v = valueOf(p, m[2], where, token);
    return v === null ? [] : [[p, v, imp]];
  }
  const parts = SUBSTITUTED.test(m[2]) ? [m[2]] : m[2].split(/\s+/);
  if (parts.length > 2) valueOf("overflow", m[2], where, token);
  const [x, y = x] = parts.map((v) => valueOf("overflow-x", v, where, token));
  return [
    ["overflow-x", x, imp],
    ["overflow-y", y, imp],
  ];
};
/** The class a selector names when it is one class and nothing else, its
 *  CSS escapes decoded (a hex escape and the space ending it, or one
 *  escaped character); else null. */
const selectorClass = (sel) => {
  if (sel.length < 2 || sel[0] !== ".") return null;
  let out = "";
  for (let i = 1; i < sel.length; i++) {
    if (sel[i] === "\\") {
      const hex = /^[0-9a-f]{1,6}/i.exec(sel.slice(i + 1, i + 7))?.[0];
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        out +=
          cp > 0 && cp <= 0x10ffff
            ? String.fromCodePoint(cp)
            : String.fromCharCode(0xfffd);
        i += hex.length + (sel[i + 1 + hex.length] === " " ? 1 : 0);
      } else if (i + 1 < sel.length) out += sel[++i];
      else return null;
    } else if (/[\w-]/.test(sel[i]) || sel.charCodeAt(i) >= 128) out += sel[i];
    else return null;
  }
  return out;
};
/** Compiled CSS as its declaration blocks in stylesheet order, each with
 *  its preludes (at-rules and selectors, outermost first), declarations and
 *  `key`; quoted strings, escapes and comments read as CSS reads them. */
function cssBlocks(css) {
  const out = [];
  const stack = [];
  const re = /[{};"'\\]|\/\*/g;
  let from = 0;
  let buf = "";
  for (let m = re.exec(css); m; m = re.exec(css)) {
    const c = m[0];
    if (c === "/*") {
      buf += css.slice(from, m.index);
      const e = css.indexOf("*/", m.index + 2);
      re.lastIndex = from = e < 0 ? css.length : e + 2;
      continue;
    }
    if (c === "\\" || c === '"' || c === "'") {
      let j = m.index + 1;
      if (c === "\\") j++;
      else {
        while (j < css.length && css[j] !== c) j += css[j] === "\\" ? 2 : 1;
        j++;
      }
      re.lastIndex = j;
      continue;
    }
    const text = (buf + css.slice(from, m.index)).trim();
    buf = "";
    from = m.index + 1;
    if (c === "{") {
      const b = { chain: [...(stack.at(-1)?.chain ?? []), text], decls: [] };
      out.push(b);
      stack.push(b);
    } else {
      if (text && stack.length) stack.at(-1).decls.push(text);
      if (c === "}" && !stack.pop()) throw new Error("unbalanced compiled CSS");
    }
  }
  if (stack.length) throw new Error("unbalanced compiled CSS");
  for (const b of out)
    b.key = `${b.chain.join(" > ")} { ${b.decls.join("; ")} }`;
  return out;
}
/** A build's CSS, its blocks counted by key, and each key's place. */
const indexCss = (css) => {
  const blocks = cssBlocks(css);
  const count = new Map();
  const rank = new Map();
  blocks.forEach((b, i) => {
    count.set(b.key, (count.get(b.key) ?? 0) + 1);
    rank.set(b.key, i);
  });
  return { css, blocks, count, rank };
};
/** Whether a selector nested under a class styles another element: one
 *  selector (no top-level comma once parenthesized groups are set aside)
 *  starting `&::`, `& >`, `& +`, `& ~` or `& `, with no second `&`. */
const otherElement = (p) =>
  !p.startsWith("@") &&
  !p.replace(/\([^()]*\)/g, "").includes(",") &&
  /^&(?:::|\s*[>+~]|\s)/.test(p) &&
  !p.slice(1).includes("&");
/** A resolver over one tailwindcss compiler and merge function: the
 *  stylesheet it last built (`indexCss`), the box rules each class already
 *  owns in the build with no tokens (`base`), each compiled token's box
 *  rules (`{ key, decls }`), the keys of every rule filed so far, each
 *  world's resolution, each refused class's refusal (`refused`) and the
 *  sheet-level refusal every later build rethrows (`broken`). */
const resolver = (compiler, merge = twMerge) => ({
  compiler,
  merge,
  built: null,
  base: null,
  rules: new Map(),
  filed: new Set(),
  worlds: new Map(),
  refused: new Map(),
  broken: null,
});
/** The run's resolver (null when the scan skips). */
const TOOLS = TAILWIND && resolver(TAILWIND);
/** The token whose own box rules block `b` holds, with its declarations
 *  the box reads, or null when it holds none: no read property, an
 *  `@keyframes` frame (an animation, never the static box) or a block that
 *  styles another element under a class `owns` accepts. Any other block
 *  that sets a read property throws, naming the class it decodes to. */
function ownerOf(b, owns, where) {
  const own =
    b.chain[0] === "@layer utilities" ? selectorClass(b.chain[1] ?? "") : null;
  // A skipped block's values are never classified, so they never throw.
  if (b.chain[0].startsWith("@keyframes")) return null;
  const owned = own !== null && owns(own);
  if (owned && b.chain.slice(2).some(otherElement)) return null;
  const decls = b.decls.flatMap((d) => readDecl(d, where, own));
  if (!decls.length) return null;
  if (owned && b.chain.length === 2) return [own, decls];
  const err = new ScanError(
    `${where ? `${where}: ` : ""}Tailwind sets ${decls[0][0]} under \`${b.chain.join(" > ")}\`, which the scan doesn't read`,
  );
  err.token = own;
  throw err;
}
/** Compiles the tokens of `toks` not compiled yet in one `build()` of
 *  `tc`'s compiler, filing each added block under the token its class
 *  selector names (escapes decoded, so no spelling is guessed). A build
 *  that changes the stylesheet with no block added, drops any copy of a rule
 *  filed before (the empty build's included), or puts two such rules in
 *  another order (each at its last copy), throws, commits nothing and sets
 *  `tc.broken`: the compiler keeps a refused build's tokens, so every later
 *  build rethrows. When `ownerOf` refuses a block, the class it names is
 *  refused, however it was read before (every new class too, when it names
 *  none of them): the others still file, the first refusal throws and a
 *  refused class rethrows it (`tc.refused`). */
function compile(toks, tc = TOOLS, where = "") {
  for (const t of toks) if (tc.refused.has(t)) throw tc.refused.get(t);
  const fresh = new Set(toks.filter((t) => !tc.rules.has(t) && !hasVariant(t)));
  if (fresh.size === 0) return;
  if (tc.broken) throw tc.broken;
  let { built, base } = tc;
  if (!built) {
    // The base layer (preflight's `hr { height: 0 }`) styles elements, not
    // a class.
    built = indexCss(tc.compiler.build([]));
    base = new Map();
    for (const b of built.blocks) {
      if (b.chain[0] !== "@layer utilities") continue;
      const own = ownerOf(b, () => true, where);
      if (own)
        base.set(own[0], [
          ...(base.get(own[0]) ?? []),
          { key: b.key, decls: own[1] },
        ]);
    }
  }
  const ownBase = new Set([...base.values()].flat().map((r) => r.key));
  const guarded = (k) => tc.filed.has(k) || ownBase.has(k);
  const css = tc.compiler.build([...fresh]);
  const got = new Map([...fresh].map((t) => [t, [...(base.get(t) ?? [])]]));
  const refusals = [];
  if (css !== built.css) {
    const next = indexCss(css);
    const left = new Map(built.count);
    const added = next.blocks.filter((b) => {
      const n = left.get(b.key) ?? 0;
      left.set(b.key, n - 1);
      return n <= 0;
    });
    const latch = (what) => {
      tc.broken = new ScanError(`${where ? `${where}: ` : ""}${what}`);
      return tc.broken;
    };
    if (added.length === 0)
      throw latch(
        `Tailwind's stylesheet changed for \`${[...fresh].join(" ")}\` with no rule added`,
      );
    // The rules and worlds cached so far rest on every filed rule, and each
    // rule a class owns in the build with no tokens, staying in each later
    // build in the same order (Tailwind's build() accumulates; F35 pins it).
    for (const [k, n] of left) {
      if (n > 0 && guarded(k))
        throw latch(
          `Tailwind's stylesheet dropped a rule it emitted before: \`${k}\``,
        );
    }
    const order = [...built.rank.keys()]
      .filter(guarded)
      .sort((a, b) => built.rank.get(a) - built.rank.get(b));
    for (let i = 1; i < order.length; i++) {
      if (next.rank.get(order[i]) < next.rank.get(order[i - 1]))
        throw latch(
          `Tailwind's stylesheet reordered rules it emitted before: \`${order[i]}\``,
        );
    }
    for (const b of added) {
      try {
        const own = ownerOf(b, (c) => fresh.has(c), where);
        if (own) got.get(own[0]).push({ key: b.key, decls: own[1] });
      } catch (err) {
        if (!(err instanceof ScanError)) throw err;
        refusals.push(err);
      }
    }
    built = next;
  }
  tc.built = built;
  tc.base = base;
  // A refusal naming a class outside the build refuses it however it was
  // read before (filed by a build, owned in the build with no tokens, or not
  // compiled yet): its rules and the cached worlds that rendered it go.
  const named = new Set();
  for (const e of refusals) {
    if (!e.token || fresh.has(e.token) || tc.refused.has(e.token)) continue;
    named.add(e.token);
    tc.refused.set(e.token, e);
    tc.rules.delete(e.token);
  }
  if (named.size) {
    for (const k of tc.worlds.keys()) {
      if (k.split(" ").some((t, i) => i > 0 && named.has(t))) {
        tc.worlds.delete(k);
      }
    }
  }
  // A refusal naming no class of the build can belong to any of them.
  const whole = refusals.some((e) => !fresh.has(e.token));
  for (const e of refusals)
    if (!whole && !tc.refused.has(e.token)) tc.refused.set(e.token, e);
  for (const [t, r] of got) {
    if (whole) tc.refused.set(t, refusals[0]);
    if (tc.refused.has(t)) continue;
    tc.rules.set(t, r);
    for (const x of r) tc.filed.add(x.key);
  }
  if (refusals.length) throw refusals[0];
}
/** A token's rules that set the box (`compile`). */
const rulesOf = (tok, tc = TOOLS) => {
  compile([tok], tc);
  return tc.rules.get(tok) ?? [];
};

/** One world of a box under resolver `tc`, every token in `present`
 *  rendering: `rendered`, the tokens tailwind-merge returns when `merged`
 *  (else all of them), and `box`, each read property's winning value over
 *  the rendered tokens that carry no variant (Resolution). Cached by merge
 *  flag and token list. */
function realWorld(present, merged, tc = TOOLS) {
  const toks = present.map((t) => t.tok);
  const key = `${merged ? "m" : "u"} ${toks.join(" ")}`;
  let hit = tc.worlds.get(key);
  if (!hit) {
    let keep = toks.map((_, i) => i);
    if (merged) {
      // tailwind-merge keeps a class's last occurrence: count back from the end.
      const left = new Map();
      for (const t of tc.merge(toks.join(" ")).split(" "))
        if (t) left.set(t, (left.get(t) ?? 0) + 1);
      keep = [];
      for (let i = toks.length - 1; i >= 0; i--) {
        const n = left.get(toks[i]) ?? 0;
        if (n > 0) {
          left.set(toks[i], n - 1);
          keep.unshift(i);
        }
      }
      if ([...left.values()].some((n) => n > 0))
        throw new ScanError(
          `tailwind-merge returned a class it wasn't given for "${toks.join(" ")}"`,
        );
    }
    const live = [
      ...new Set(keep.map((i) => toks[i]).filter((t) => !hasVariant(t))),
    ];
    const rules = live.map((t) => rulesOf(t, tc));
    const win = {};
    live.forEach((tok, k) => {
      for (const r of rules[k]) {
        const rank = tc.built.rank.get(r.key);
        // An invariant assertion: `compile` refuses a build that drops a
        // filed rule or one a class owns in the build with no tokens, so no
        // compiler, fake or real, reaches it; it also refuses one that
        // reorders them, so the ranks compared below keep their filed order.
        if (rank === undefined)
          throw new ScanError(
            `\`${tok}\`'s rule is missing from the compiled stylesheet`,
          );
        for (const [p, v, imp] of r.decls) {
          const cur = win[p];
          if (
            !cur ||
            (imp && !cur.imp) ||
            (imp === cur.imp && rank >= cur.rank)
          )
            win[p] = { v, imp, rank };
        }
      }
    });
    const box = {};
    for (const p in win) box[p] = win[p].v;
    hit = { keep, box };
    tc.worlds.set(key, hit);
  }
  return { rendered: hit.keep.map((k) => present[k]), box: hit.box };
}

/** Whether a `min-height` value computes to zero: a zero number, bare or
 *  with a CSS length unit or `%`, the unit maybe after an exponent (`0`,
 *  `0px`, `-0px`, `.0rem`, `0dvh`, `0e0px`; `min-h-0` emits `0px`), a zero
 *  multiple of a variable (`calc(var(--spacing) * 0)`, an arbitrary
 *  value's) or a zero fraction of a non-zero integer (`calc(0/50 * 100%)`,
 *  `min-h-0/50`). Any other value (another unit such as `0fr` or `0deg`, a
 *  `var()` alone) relieves nothing. A unitless exponent such as `0e0` and
 *  `calc(0px)` compute to zero in the browser but read here as no relief
 *  (OUT OF SIGHT 3). */
const computesToZero = (v) =>
  v !== undefined &&
  (/^[+-]?(?:0+(?:\.0+)?|\.0+)(?:(?:e[+-]?\d+)?(?:px|r?em|r?ex|r?ch|r?ic|r?cap|r?lh|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max)|cm|mm|q|in|pt|pc|%))?$/i.test(
    v,
  ) ||
    /^calc\(\s*var\(--[\w-]+(?:\s*,[^()]*)?\)\s*\*\s*0+(?:\.0+)?\s*\)$/.test(
      v,
    ) ||
    /^calc\(\s*0+\s*\/\s*0*[1-9]\d*\s*\*\s*100%\s*\)$/.test(v));

/** More variables than this on tokens that matter to the box throws,
 *  bounding a resolution at 2^10 `realWorld` calls (the corpus peaks at 5,
 *  measured 2026-11-30). */
const WORLD_CAP = 10;
let freshVars = 0;
/** A variable no other guard shares: sound, since it only adds worlds. */
const freshVar = () => [`?${freshVars++}`, true];
/** A token's guard, or a fresh variable for a conditional token that carries
 *  none. */
const guardOf = (t) =>
  t.cond ? (t.guard?.length ? t.guard : [freshVar()]) : [];

/** `tokens` resolved once per assignment of the variables that guard a
 *  token that matters to the box (`.worlds`, each a `realWorld`), and combined in
 *  input order: there a token is `cond` when it carries a guard or some
 *  world's merge drops it. `merged` is a flag, or the guards of the merging
 *  calls the value renders through (`readClass`'s `merges`): a world merges
 *  where one of them holds. `site` (`rel:line`) names the writer in the
 *  cap's refusal; `feeds` is false for a box's own class read, whose
 *  resolution feeds no caller's merge. */
function worldResolve(tokens, merged, site = "", feeds = true) {
  const guards = tokens.map((t) => (t.gate ? t.guard : guardOf(t)));
  const vars = [];
  const note = (v) => {
    if (!vars.includes(v)) vars.push(v);
  };
  compile(
    tokens.map((t) => t.tok),
    TOOLS,
    site,
  );
  // A token matters when it sets the box, is read itself (`space-y-*`) or,
  // where some world merges, can drop a token that matters; when the list
  // `feeds` a caller's merge (a nested or forwarded value, a mount), any
  // token it can drop matters, since the caller's box tokens live there.
  const boxy = tokens.map(
    (t) => !hasVariant(t.tok) && rulesOf(t.tok).length > 0,
  );
  const merges = Array.isArray(merged) ? merged : merged ? [[]] : [];
  const rel = tokens.map(
    (t, i) => boxy[i] || /^space-y-/.test(readToken(t.tok)),
  );
  for (let grew = merges.length > 0; grew; ) {
    grew = false;
    tokens.forEach((t, i) => {
      if (rel[i] || hasVariant(t.tok)) return;
      rel[i] = tokens.some(
        (x, j) =>
          j !== i &&
          (feeds || rel[j]) &&
          !hasVariant(x.tok) &&
          !twMerge(`${x.tok} ${t.tok}`).split(" ").includes(x.tok),
      );
      grew ||= rel[i];
    });
  }
  tokens.forEach((t, i) => {
    const own = [...guards[i].map(([v]) => v), ...(t.gate?.vars ?? [])];
    if (!hasVariant(t.tok) && rel[i]) for (const v of own) note(v);
  });
  // A feeding list no world merges drops nothing itself, but the caller's
  // gate is rebuilt over this list's variables, so an inner merge's gate
  // variables must stay.
  if (feeds && merges.length === 0)
    for (const t of tokens) for (const v of t.gate?.vars ?? []) note(v);
  for (const g of merges) for (const [v] of g) note(v);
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
    worlds.push(
      realWorld(
        present,
        merges.some((g) => g.every(holds)),
      ),
    );
  }
  const out = tokens.flatMap((t, i) => {
    const kept = worlds.map((w) => w.rendered.some((x) => x.ix === i));
    if (!kept.includes(true)) return [];
    const cond = guards[i].length > 0 || kept.includes(false);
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
 *  nothing. A caller variable the root world leaves unassigned (one no
 *  box token reads) takes both values, so the token renders where either
 *  caller world holds it. */
const gateOf = (mount, src) => ({
  vars: mount.vars,
  has: (holds) => {
    let k = 0;
    let fixed = 0;
    mount.vars.forEach((v, j) => {
      const on = holds([v, true]);
      if (on && holds([v, false])) return;
      fixed |= 1 << j;
      if (on) k |= 1 << j;
    });
    return mount.worlds.some(
      (w, m) => (m & fixed) === k && w.rendered.some((x) => x.ix === src),
    );
  },
});

/** A class set's worlds; a set nothing writes is one empty box. */
const worldsOf = (set) => {
  if (set.worlds) return set.worlds;
  if (set.length) throw new Error("a class set read without its worlds");
  return [{ rendered: [], box: {} }];
};
/** Whether a box is a scroll container (its automatic minimum height then
 *  0): CSS Overflow 3 computes `visible` to `auto` and `clip` to `hidden`
 *  beside an axis that is neither, so one `auto`, `scroll` or `hidden` axis
 *  makes one. */
const scrolls = (box) =>
  [box["overflow-x"], box["overflow-y"]].some((v) =>
    ["auto", "scroll", "hidden"].includes(v),
  );
const inFlowWorld = ({ box }) =>
  box.display !== "none" && !["absolute", "fixed"].includes(box.position);
// A box out of flow takes no space in the column, so it can't overflow it.
const rigidWorld = (w) =>
  w.box.height === "100%" &&
  !computesToZero(w.box["min-height"]) &&
  !scrolls(w.box) &&
  inFlowWorld(w);
const isContents = (w) => w.box.display === "contents";
/** Whether a world renders a pseudo-element box (`pseudoTok`). */
const paintsPseudo = (w) => w.rendered.some(pseudoTok);
/** `worlds` of `set` that are a box: a set `classSets` marks
 *  `contentsNoBox` (a tag `maybeContents`) promotes its children in its
 *  `contents` worlds, so those are neither rigid, in flow nor a column,
 *  except one that renders a pseudo-element, which lays that box out. */
const boxesOf = (set, worlds) =>
  set.contentsNoBox
    ? worlds.filter((w) => !isContents(w) || paintsPseudo(w))
    : worlds;
const isRigid = (set) => boxesOf(set, worldsOf(set)).some(rigidWorld);
const columnWorld = ({ box }) =>
  ["flex", "inline-flex"].includes(box.display) &&
  ["column", "column-reverse"].includes(box["flex-direction"]);
/** Whether a world renders a `space-y-*`, which makes every child count. */
const spaceYWorld = (w) =>
  w.rendered.some((t) => /^space-y-/.test(readToken(t.tok)));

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

/** What a test `node` (parsed in `sf`) reads where it tests `pol` (`nullish`:
 *  as `??`'s left): through parentheses, `x!` and `!` (each `!` flipping
 *  `pol`) to `{ n, pol, key }`, `key` the text of a plain reference without
 *  white space, else null; null where a `!`-led test is read as nullish (a
 *  boolean never is). The one reading for className tests and slot guards. */
function testKey(node, pol, nullish, sf) {
  let n = node;
  let p = pol;
  for (;;) {
    if (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n)) {
      n = n.expression;
    } else if (
      ts.isPrefixUnaryExpression(n) &&
      n.operator === ts.SyntaxKind.ExclamationToken
    ) {
      if (nullish) return null;
      p = !p;
      n = n.operand;
    } else break;
  }
  return {
    n,
    pol: p,
    key: plain(n) ? n.getText(sf).replace(/\s+/g, "") : null,
  };
}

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

/** Literal keyword tests: [truthy, nullish]; `undefined` only where the
 *  file binds no such name (`bindsUndefined`). */
const CONSTANT_TESTS = new Map([
  ["true", [true, false]],
  ["false", [false, false]],
  ["null", [false, true]],
  ["undefined", [false, true]],
]);
/** The callees whose arguments a root call passes through as classes. */
const MERGE_CALLEES = new Set(["cn", "clsx", "twMerge"]);
/** The merge callees that read an object's keys. */
const OBJECT_MERGES = new Set(["cn", "clsx"]);
/** The merge callees that flatten an array's members as arguments. */
const ARRAY_MERGES = new Set(["cn", "clsx", "twMerge"]);
const GLUED = " glued to a `${...}` value that adds text";
const GLUED_UNREAD = " glued to a `${...}` value the scan doesn't read";
const GLUED_FORWARD = " glued to a forward of the caller's className";
const IN_SUBSTITUTION = " inside a `${...}`";
const STRAY_OBJECT = " outside a `cn`/`clsx` value or another call's arguments";
const STRAY_ARRAY = " outside a `cn`/`clsx`/`twMerge` value";
const NESTED_FORWARD = " inside a merge call nested in the root's";

/** The module each merge callee is imported from. */
const MERGE_OWNERS = {
  cn: "src/lib/utils",
  clsx: "clsx",
  twMerge: "tailwind-merge",
};
/** The file on disk each src/ merge module is defined in (F41 reads it). */
const MERGE_FILES = { "src/lib/utils": "src/lib/utils.ts" };
/** Whether import specifier `from`, whose module is `mod`, names the file
 *  `MERGE_FILES` gives it: with no extension, the one it spells, or a `.js`
 *  spelling of a `.ts` file (a `.jsx` one of a `.tsx` file), the swap Vite
 *  makes when it builds the app. TypeScript alone would also take `.tsx`
 *  and `.jsx` for a `.ts` file, but Vite refuses those imports. */
const namesMergeFile = (from, mod) => {
  const ext = /\.[jt]sx?$/.exec(from)?.[0];
  return (
    !ext ||
    [ext, ext.replace("j", "t")].includes(MERGE_FILES[mod]?.slice(mod.length))
  );
};
/** An `@/` or relative import specifier's src/ path, normalised, with one
 *  `.js`, `.jsx`, `.ts` or `.tsx` extension dropped; null for a package's
 *  (which keeps its extension: `highlight.js`). */
const srcPath = (f, from) =>
  from.startsWith("@/") || from.startsWith(".")
    ? posix
        .normalize(
          from.startsWith("@/")
            ? `src/${from.slice(2)}`
            : posix.join(posix.dirname(f.rel), from),
        )
        .replace(/\.(?:[jt]sx?)$/, "")
    : null;
/** The module an import specifier names: an `@/` or relative one as its
 *  src/ path (`srcPath`), a package's as written. */
const moduleOf = (f, from) => srcPath(f, from) ?? from;

/** The merge function a call's callee names, `{ name, from }`: an
 *  identifier's or a namespace import's (`u.cn`) member when its own module
 *  exports it (`cn as cx` is `cn`; clsx's default export is `clsx`; a src/
 *  specifier's spelled extension must name its file, `namesMergeFile`), an
 *  identifier the file neither imports nor binds as its own text with no
 *  `from`, else no name (a name the file binds in a scope holding `pos`, the
 *  callee's file offset, is another call). The one reading for class
 *  extraction and for whether a call merges. */
function mergeCallee(f, callee, pos) {
  let imp = null;
  if (ts.isIdentifier(callee)) {
    if (bindsLocally(f, callee.text, pos)) return { name: "", from: null };
    imp = f.imports?.get(callee.text);
    if (!imp) return { name: callee.text, from: null };
  } else if (
    ts.isPropertyAccessExpression(callee) &&
    !callee.questionDotToken &&
    ts.isIdentifier(callee.expression) &&
    ts.isIdentifier(callee.name)
  ) {
    const ns = bindsLocally(f, callee.expression.text, pos)
      ? null
      : f.imports?.get(callee.expression.text);
    if (ns?.name === "*") imp = { name: callee.name.text, from: ns.from };
  }
  if (!imp) return { name: "", from: null };
  const mod = moduleOf(f, imp.from);
  const name = imp.name === "default" && mod === "clsx" ? "clsx" : imp.name;
  return MERGE_OWNERS[name] === mod &&
    (srcPath(f, imp.from) === null || namesMergeFile(imp.from, mod))
    ? { name, from: imp.from }
    : { name: "", from: null };
}

/** Whether call `n` runs tailwind-merge: an imported `cn` or `twMerge`
 *  (`mergeCallee`, its callee at file offset `pos`). */
function mergesCall(f, n, pos) {
  if (n.questionDotToken) return false;
  const { name, from } = mergeCallee(f, n.expression, pos);
  return from !== null && (name === "cn" || name === "twMerge");
}

/** Calls `enter` on `root` and every node under it in document order,
 *  without recursion, since a long operator chain nests deeper than the
 *  call stack allows; `enter` returning false skips a node's children. */
function walkAst(root, enter) {
  const todo = [root];
  while (todo.length) {
    const n = todo.pop();
    if (enter(n) === false) continue;
    const kids = [];
    ts.forEachChild(n, (c) => {
      kids.push(c);
    });
    for (let i = kids.length - 1; i >= 0; i--) todo.push(kids[i]);
  }
}

/** The names the file declares as values (a parameter of a function with a
 *  body, a destructured or declared name, a function, class, enum or
 *  namespace, an import), and
 *  those it declares other than by an import (`local`), each with the file
 *  ranges `[start, end)` it binds in. A range is never narrower than the
 *  name's true scope: a parameter binds its function, a `catch` variable its
 *  clause, a `let`/`const`/`using` its block (a `for` statement, a static
 *  block or the file), a `var`, function, class, enum or namespace
 *  declaration the function body around it (else the file), a function or
 *  class expression's name that expression, and any other binder (a
 *  destructured `var` or `catch` name, an `import x =`) the whole file.
 *  Read once per file, on demand. */
function bindersOf(f) {
  if (f.binders) return f.binders;
  const sf = ts.createSourceFile(
    "file.tsx",
    f.text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const K = ts.SyntaxKind;
  const IMPORTS = new Set([
    K.ImportClause,
    K.ImportSpecifier,
    K.NamespaceImport,
  ]);
  const BINDERS = new Set([
    ...IMPORTS,
    ...[K.VariableDeclaration, K.Parameter, K.BindingElement],
    ...[K.FunctionDeclaration, K.FunctionExpression, K.ClassDeclaration],
    ...[K.ClassExpression, K.ImportEqualsDeclaration, K.EnumDeclaration],
    K.ModuleDeclaration,
  ]);
  const BLOCKS = new Set([
    ...[K.Block, K.CaseBlock, K.ModuleBlock, K.ClassStaticBlockDeclaration],
    ...[K.ForStatement, K.ForInStatement, K.ForOfStatement],
  ]);
  const file = [0, f.text.length];
  const range = (n) => [n.getStart(sf), n.end];
  /** The range of the nearest ancestor of `n` that `is` holds, else the
   *  file's. */
  const up = (n, is) => {
    for (let p = n.parent; p; p = p.parent) if (is(p)) return range(p);
    return file;
  };
  const hasBody = (p) => ts.isFunctionLike(p) && p.body !== undefined;
  const scopeOf = (binder) => {
    let decl = binder;
    while (
      ts.isBindingElement(decl) ||
      ts.isObjectBindingPattern(decl) ||
      ts.isArrayBindingPattern(decl)
    ) {
      decl = decl.parent;
    }
    const nested = decl !== binder;
    switch (decl.kind) {
      case K.Parameter:
        return range(decl.parent);
      case K.VariableDeclaration:
        if (nested && !(decl.parent.flags & ts.NodeFlags.BlockScoped)) {
          return file;
        }
        if (ts.isCatchClause(decl.parent)) return range(decl.parent);
        return decl.parent.flags & ts.NodeFlags.BlockScoped
          ? up(decl.parent, (p) => BLOCKS.has(p.kind))
          : up(decl, hasBody);
      case K.FunctionDeclaration:
      case K.ClassDeclaration:
      case K.EnumDeclaration:
      case K.ModuleDeclaration:
        return up(decl, hasBody);
      case K.FunctionExpression:
      case K.ClassExpression:
        return range(decl);
      default:
        return file;
    }
  };
  const all = new Set();
  const local = new Map();
  const visit = (n) => {
    if (
      ts.isIdentifier(n) &&
      BINDERS.has(n.parent?.kind) &&
      n.parent.name === n &&
      !(n.parent.kind === K.Parameter && !n.parent.parent.body)
    ) {
      all.add(n.text);
      if (!IMPORTS.has(n.parent.kind)) {
        if (!local.has(n.text)) local.set(n.text, []);
        local.get(n.text).push(scopeOf(n.parent));
      }
    }
  };
  walkAst(sf, visit);
  f.binders = { all, local, sf, scopes: new Map() };
  return f.binders;
}
/** Whether the file declares a value named `undefined`, which shadows the
 *  global a test would fold. */
const bindsUndefined = (f) => bindersOf(f).all.has("undefined");
/** Whether the word before `at`, past white space and an optional `*`, is
 *  `function`. */
const afterFunction = (code, at) => {
  let j = at;
  while (j > 0 && /\s/.test(code[j - 1])) j--;
  if (code[j - 1] === "*") {
    j--;
    while (j > 0 && /\s/.test(code[j - 1])) j--;
  }
  return (
    code.slice(j - 8, j) === "function" && !/[\w$]/.test(code[j - 9] ?? "")
  );
};
/** Whether the file binds `name` other than by an import in a scope holding
 *  file offset `pos` (a local `const cn`, a parameter, a shadowing
 *  declaration; `bindersOf`'s ranges): a call to it there is then not the
 *  merge. The whole-file parse runs only where the name stands anywhere but
 *  before `(` (`function cn(` included) outside an import. */
function bindsLocally(f, name, pos) {
  const re = new RegExp(
    `(?<![\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`,
    "g",
  );
  const code = f.masked.replace(IMPORT, (m) => " ".repeat(m.length));
  for (const m of code.matchAll(re)) {
    const after = code.slice(m.index + name.length).match(/^\s*(.?)/)[1];
    const call = after === "(" && !afterFunction(code, m.index);
    if (!call) {
      const ranges = bindersOf(f).local.get(name) ?? [];
      return ranges.some(([start, end]) => start <= pos && pos < end);
    }
  }
  return false;
}
const MEMBER_OBJECT = " as a member object or call receiver";
const ELEMENT_OBJECT = " as an element-access object";

/** A parsed className value's class spans `{ s, at, cond, guard }` and
 *  forwards `{ at, cond, guard }`, read off the AST the allow-list passed
 *  (header: Class tokens, Worlds); `writer` keys its tests. A span is a
 *  literal's cooked text (one per token outside `value`) at its quote, or a
 *  template segment's token at the segment's first character; a forward's
 *  guard is null where it never renders. A node's `mode`: `value` renders as
 *  written, `test` and `opaque` give each token a fresh variable (a merge
 *  call in a test reads its arguments as values behind one; a literal a
 *  `${...}` renders, `direct`, shares one), `drop` never renders. Its
 *  place: `merged` is a `cn`/`clsx` value and `arrays` a
 *  `cn`/`clsx`/`twMerge` value (an argument or a member of an array there,
 *  through `?:` results and final operands), `args` sits inside another
 *  call's arguments, `sub` inside a `${...}`, `nest` inside a merge call
 *  nested in the root's. A nested merge call's spans form one
 *  `{ at, nest: { merge, spans } }` entry, resolved on its own. */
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
  let spans = [];
  const forwards = [];
  const mergedBy = [];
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
   *  with a variable of its own in `test` and `opaque`, except that the
   *  tokens of a literal a `${...}` renders (`direct`) share one: it renders
   *  whole or not at all. */
  const leaf = (s, pos, st, add = []) => {
    if (st.mode === "drop") return;
    if (st.mode === "value") return span(s, pos, [...st.guard, ...add]);
    if (st.mode === "opaque" && st.direct) {
      const guard = [...st.guard, ...add, freshVar()];
      for (const tok of s.split(/\s+/)) if (tok) span(tok, pos, guard);
      return;
    }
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
    arrays: false,
    direct: false,
  });
  /** A place that never renders. */
  const unseen = (st) => ({
    ...st,
    mode: "drop",
    merged: false,
    arrays: false,
    direct: false,
  });
  const behind = (st, add) =>
    add === null
      ? { ...st, mode: "drop" }
      : { ...st, guard: [...st.guard, ...add] };

  /** The guard `node` adds where it tests `pol` (`nullish`: as `??`'s left),
   *  or null where that arm never renders. It reads through parentheses, `x!`
   *  and `!` (a `!`-led test is a boolean, never nullish); a plain reference
   *  is one variable per writer, any other test one of its own. */
  const testOf = (node, pol, nullish = false) => {
    const read = testKey(node, pol, nullish, sf);
    if (!read) return null;
    const { n, pol: p } = read;
    // A number is never nullish, and only a zero is falsy.
    const constant =
      ts.isNumericLiteral(n) || ts.isBigIntLiteral(n)
        ? [!zero(n), false]
        : ts.isIdentifier(n)
          ? n.text !== "undefined" || !bindsUndefined(f)
            ? CONSTANT_TESTS.get(n.text)
            : undefined
          : CONSTANT_TESTS.get(ts.tokenToString(n.kind));
    if (constant) return constant[nullish ? 1 : 0] === p ? [] : null;
    const key = read.key ?? `@${at(node)}`;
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
        return n.text === "undefined" && !bindsUndefined(f) ? ADDS : OPAQUE;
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
   *  opaque (its own refusals first) and marked `direct`, except a value that
   *  is exactly a forward (through parentheses and `x!`) in a `value`-mode
   *  template, which renders behind the template's own guard; a segment's
   *  edge token glued to a substitution as `glued` says; where nothing
   *  renders, no glue is judged.
   *  Two values with an empty segment between them glue to each other, and
   *  throw unless every edge of one side is a literal's white space: no
   *  token sits there to read, and a forward's tokens are the caller's. */
  const template = (n, st) => {
    for (const s of n.templateSpans) renderedBoolean(s.expression);
    const parts = partsOf(n);
    for (let i = 1; i < parts.length; i += 2) {
      if (st.mode === "value" && forwardOf(strip(parts[i]))) {
        walk(parts[i], { ...st, merged: false, arrays: false, sub: true });
      } else walk(parts[i], { ...opaque(st), sub: true, direct: true });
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
      arrays: false,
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
      if (st.nest && st.mode !== "drop") refuse(n, NESTED_FORWARD);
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
        const pos = at(n.expression);
        const callee = mergeCallee(f, n.expression, pos).name;
        const merges = MERGE_CALLEES.has(callee);
        const merged = OBJECT_MERGES.has(callee);
        const arrays = ARRAY_MERGES.has(callee);
        if (merges && placed(st) && !n.questionDotToken) {
          // A merge call renders its value whole or not at all, so in a
          // `||`/`??` test its arguments read as values behind one variable.
          const own = guardIn(st);
          const inner = {
            ...st,
            mode: "value",
            guard: own,
            callOpen: false,
            merged,
            arrays,
          };
          if (st.callOpen) {
            // The value renders through this merge where the call renders.
            if (mergesCall(f, n, pos)) mergedBy.push(own);
            for (const arg of n.arguments) walk(arg, inner);
            return;
          }
          // A merge call inside the root's merges on its own first, so only
          // its survivors reach the root's (flattening it is not the same).
          const outer = spans;
          spans = [];
          for (const arg of n.arguments) walk(arg, { ...inner, nest: true });
          const nested = spans.sort((a, b) => a.at - b.at);
          spans = outer;
          const nest = { merge: mergesCall(f, n, pos), spans: nested };
          spans.push({ at: at(n), nest });
          return;
        }
        walk(n.expression, opaque(st));
        // A merge call's arguments stay its values; another call's are opaque.
        for (const arg of n.arguments) {
          walk(arg, {
            ...opaque(st),
            merged,
            arrays,
            args: st.args || !merges,
          });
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
        if (!st.arrays) refuse(n, STRAY_ARRAY);
        // A merge flattens an array's members as it does its arguments.
        for (const element of n.elements) walk(element, st);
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
    arrays: false,
    args: false,
    sub: false,
    nest: false,
  });
  const bySource = (a, b) => a.at - b.at;
  return {
    spans: spans.sort(bySource),
    forwards: forwards.sort(bySource),
    merges: mergedBy,
  };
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
        ({ spans, forwards, merges: merge } = readClass(f, parsed, m.index));
      }
    }
    if (end <= v || end > e) {
      throw new ScanError(
        `a className value runs past its tag at line ${lineOf(text, s)}`,
      );
    }
    values++;
    const site = `${f.rel}:${lineOf(text, m.index)}`;
    const tokensOf = (list) =>
      list.flatMap(({ s: lit, cond, at, guard = [], nest }) => {
        if (nest) {
          // Each survivor keeps its guard and renders in the root world
          // whose values pick a nested world that holds it.
          const inner = worldResolve(tokensOf(nest.spans), nest.merge, site);
          return inner.map((t) => ({ ...t, at, gate: gateOf(inner, t.src) }));
        }
        if (guard === null) return [];
        return lit
          .split(/\s+/)
          .flatMap((tok) => (tok ? [{ tok, cond, at, guard }] : []));
      });
    const own = tokensOf(spans);
    tokens.push(...own);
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

/** The className the tag's LAST writer gives its box, `mount` being the
 *  caller's tokens (null: the caller passes none). An explicit `className`
 *  writes its own tokens, plus the caller's where its `{…}` names them
 *  (conditional when that name sits in a conditional operand, each gated to
 *  the caller's worlds that kept it, `gateOf`), resolved by `worldResolve`;
 *  a spread may carry the caller's className, so whenever the
 *  caller passes one it replaces every earlier writer, unless it spreads
 *  `rest`, the props pattern's rest after it took `className` out. Null when
 *  nothing writes. */
function effectiveClass(info, mount, rest = null, feeds = true) {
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
      eff = worldResolve(toks, w.merge, w.site, feeds);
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
  // Read on the resolved box with no mount: `contents` in every world.
  return /^[a-z]/.test(n) && ownContents(f, node).every(Boolean);
}

/** Per world of a tag's own box read with no mount, whether it computes
 *  `display: contents`. */
const ownContents = (f, node) =>
  worldsOf(effectiveClass(classInfo(f, node), null, null, false) ?? []).map(
    isContents,
  );

/** A token with a `before:`/`after:`-like variant, read broadly as laying out
 *  a `::before`/`::after` box (variants are never compiled), which a
 *  `contents` box still lays out as an item. */
const pseudoTok = ({ tok }) =>
  /before|after/.test(tok.slice(0, Math.max(0, tok.lastIndexOf(":"))));

/** A lowercase tag whose own box (read as `transparent` reads it) computes
 *  `display: contents` in some worlds but not all: a box in the others, its
 *  children promoted in those. */
function maybeContents(f, node) {
  if (!/^[a-z]/.test(node.name)) return false;
  const worlds = ownContents(f, node);
  return worlds.some(Boolean) && !worlds.every(Boolean);
}

/** Each transparent tree's children, recursively, as roots; a tree that is
 *  `contents` in some worlds is a root itself as well. */
function expandRoots(f, t) {
  const maybe = maybeContents(f, t);
  if (!maybe && !transparent(f, t)) return [t];
  const children = t.slots.flatMap((s) =>
    s.kind === "tag"
      ? expandRoots(f, s.node)
      : s.trees.flatMap((x) => expandRoots(f, x)),
  );
  return maybe ? [t, ...children] : children;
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
 *  default import, `*` for a namespace); the specifier is read from the raw
 *  text. */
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
    const ns = /\*\s*as\s+([\w$]+)/.exec(m[2]);
    if (ns) map.set(ns[1], { from, name: "*" });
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
  // A default import that misses its file falls back to no definition at all.
  const base = srcPath(f, imp.from);
  if (base === null) return [];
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
  // A lowercase tag's class set is its own box; a component's feeds its roots.
  const own = effectiveClass(
    classInfo(f, node),
    mount,
    rest,
    !/^[a-z]/.test(node.name),
  );
  const set = own ?? [];
  if (/^[a-z]/.test(node.name)) {
    // A lowercase read names its tag (`root`). One `maybeContents` is no box
    // in a `contents` world in every read, mounted or not, unless that
    // world renders a pseudo-element (`boxesOf`).
    return [
      Object.assign(set.slice(), {
        worlds: set.worlds,
        vars: set.vars,
        contentsNoBox: maybeContents(f, node),
        root: node,
        file: f,
      }),
    ];
  }
  if (transparent(f, node)) return [set];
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

/** File `f`'s comma expressions, read off its TypeScript AST (a `,` in the
 *  text can sit in a type-argument list): each one's range
 *  `start:end` to its last operand's start. */
function commasOf(f) {
  if (!f.commas) {
    const { sf } = bindersOf(f);
    f.commas = new Map();
    walkAst(sf, (n) => {
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.CommaToken
      ) {
        f.commas.set(`${n.getStart(sf)}:${n.end}`, n.right.getStart(sf));
      }
    });
  }
  return f.commas;
}
/** Each tree of a slot's `trees` by its start, built once per list. */
const TREE_STARTS = new WeakMap();
const treeStarts = (trees) => {
  if (!TREE_STARTS.has(trees)) {
    TREE_STARTS.set(trees, new Map(trees.map((t) => [t.start, t])));
  }
  return TREE_STARTS.get(trees);
};

/** The value arms of the expression [from, to) of file `f`: a comma
 *  expression's last operand (`commasOf`), both results of a `?:`, every
 *  operand of `||` / `??`, the last operand of `&&`, recursively, wrapping
 *  parens trimmed. `trees` (JSX inside the range) are skipped whole,
 *  so their own `?`, `:` and `&&` never split an arm. Each arm comes with
 *  the `tests` on its path, `[start, end, pol,
 *  nullish]`: `T ? A : B` tests T true in A and false in B; each `&&`
 *  operand before the last tests true; a `||` operand tests false and a
 *  `??` one nullish (`pol` true) in every operand after it. */
function guardedArms(f, from, to, trees, tests = []) {
  const { masked } = f;
  const starts = treeStarts(trees);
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
  // A comma binds loosest, so only its last operand is the value.
  const last = commasOf(f).get(`${s}:${e}`);
  if (last) return guardedArms(f, last, e, trees, tests);
  const ors = [];
  const ands = [];
  let q = -1;
  let colon = -1;
  let pending = 0;
  for (let i = s, depth = 0; i < e; i++) {
    const tree = starts.get(i);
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
      if (q < 0 && two === "&&") ands.push(i);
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
  const arms = (a, b, more) => guardedArms(f, a, b, trees, [...tests, ...more]);
  if (q >= 0 && colon > q) {
    return [
      ...arms(q + 1, colon, [[s, q, true, false]]),
      ...arms(colon + 1, e, [[s, q, false, false]]),
    ];
  }
  if (q >= 0) return [{ s, e, tests }];
  if (ors.length) {
    const cuts = [s - 2, ...ors];
    return cuts.flatMap((c, k) =>
      arms(
        c + 2,
        cuts[k + 1] ?? e,
        ors.slice(0, k).map((o, j) => {
          const nullish = masked[o] === "?";
          return [cuts[j] + 2, o, nullish, nullish];
        }),
      ),
    );
  }
  if (ands.length) {
    return arms(
      ands.at(-1) + 2,
      e,
      ands.map((a, j) => [j === 0 ? s : ands[j - 1] + 2, a, true, false]),
    );
  }
  return [{ s, e, tests }];
}

/** Whether a slot can paint in flow beside a rigid node. An expression slot
 *  counts when one of its value arms does: an arm holding JSX by its tags, a
 *  tag-free arm unless blank or a literal that renders nothing, an identifier
 *  bound to JSX as that JSX. Under a group's assignment (`ctx.sigma`) an arm
 *  whose guards it contradicts counts for nothing. */
function slotCounts(ix, f, slot, ctx) {
  if (slot.kind === "text") return true;
  if (slot.kind === "tag") return tagCounts(ix, f, slot.node, ctx);
  const arms = guardedArms(f, slot.start + 1, slot.end - 1, slot.trees);
  return arms.some(({ s, e, tests }) => {
    const guards = ctx.sigma && slotGuards(f, slot.start, tests, ctx.top);
    if (guards && !holds(ctx, guards)) {
      return false;
    }
    const trees = slot.trees.filter((t) => t.start >= s && t.end <= e);
    if (trees.length) return trees.some((t) => tagCounts(ix, f, t, ctx));
    const src = f.masked.slice(s, e);
    if (!src.trim()) return false;
    // A file that binds `undefined` paints whatever it holds.
    const lit = f.text.slice(s, e).trim();
    if (
      NON_RENDERING.test(lit) &&
      !(lit === "undefined" && bindsUndefined(f))
    ) {
      return false;
    }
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
  const sets = classSets(ix, f, node);
  if (sets.some((set) => agreeing(ctx, node, set).some(inFlowWorld))) {
    return true;
  }
  // Where a root is `contents`, its children paint in its place.
  return sets.some((set) => {
    if (!set.contentsNoBox) return false;
    if (!consistent(ctx, node, set).some(isContents)) return false;
    if (set.root === node) {
      return node.slots.some((s) => slotCounts(ix, f, s, ctx));
    }
    return mountedSlotsCount(ix, set.root, set.file, ctx);
  });
}

/** Whether mounted root `root`'s slots count: read with no shared condition
 *  (each mount is an instance), so its verdict depends on the root alone
 *  and is kept per scan (`ix`). A root met again while its own verdict is
 *  being read (a component that mounts itself) counts nothing there. A
 *  false verdict that rests on such a cut is kept as provisional, tagged
 *  with the depth of the shallowest open read it rests on (`ix.open`), and
 *  settles with that read: kept if it is false, dropped if it is true. */
function mountedSlotsCount(ix, root, file, ctx) {
  ix.mounted ??= new Map();
  ix.open ??= [];
  ix.low ??= Number.POSITIVE_INFINITY;
  const key = `${ctx.exempt}`;
  if (!ix.mounted.has(root)) ix.mounted.set(root, new Map());
  const memo = ix.mounted.get(root);
  if (memo.has(key)) {
    const v = memo.get(key);
    if (typeof v === "boolean") return v;
    ix.low = Math.min(ix.low, v.low);
    return false;
  }
  const depth = ix.open.length;
  const entry = { low: depth };
  memo.set(key, entry);
  // The provisional verdicts that rest on this read.
  ix.open.push([]);
  const outer = ix.low;
  ix.low = Number.POSITIVE_INFINITY;
  const inner = { ...ctx, sigma: null };
  const v = root.slots.some((s) => slotCounts(ix, file, s, inner));
  const low = ix.low;
  const resting = ix.open.pop();
  if (v || low >= depth) {
    memo.set(key, v);
    for (const [m, k] of resting) {
      if (v) m.delete(k);
      else m.set(k, false);
    }
    ix.low = outer;
  } else {
    entry.low = low;
    ix.open[low].push([memo, key], ...resting);
    ix.low = Math.min(outer, low);
  }
  return v;
}

/** The start of the innermost function- or class-like node holding file
 *  offset `pos` (0 outside every one): the scope a plain reference there
 *  reads in. */
function scopeOf(f, pos) {
  const { sf, scopes } = bindersOf(f);
  if (!scopes.has(pos)) {
    let scope = 0;
    walkAst(sf, (n) => {
      if (n === sf) return true;
      if (pos < n.getStart(sf) || pos >= n.end) return false;
      if (ts.isFunctionLike(n) || ts.isClassLike(n)) scope = n.getStart(sf);
      return true;
    });
    scopes.set(pos, scope);
  }
  return scopes.get(pos);
}

/** A tag's variables a rigid group may share (`name` -> identity
 *  `scope|key`): those of its own className read with no mount whose key is
 *  a plain reference, written inside the group's tree `top`. A mounted
 *  root's own conditions, fresh variables and a tree read through a bound
 *  identifier stay the tag's alone. */
function ownIds(f, node, top) {
  const eff = effectiveClass(
    classInfo(f, node),
    null,
    null,
    !/^[a-z]/.test(node.name),
  );
  const out = new Map();
  const lead = `${f.rel}:`;
  for (const name of eff?.vars ?? []) {
    if (!name.startsWith(lead)) continue;
    const m = /^(\d+):([^@][\s\S]*)$/.exec(name.slice(lead.length));
    if (!m) continue;
    const writer = Number(m[1]);
    if (writer < top.start || writer >= top.end) continue;
    // A function nested in the tree (a `.map` callback) runs per item.
    if (scopeOf(f, writer) > top.start) continue;
    out.set(name, `${scopeOf(f, writer)}|${m[2]}`);
  }
  return out;
}

/** The guards a slot arm's `tests` add, `[identity, pol]`, in the slot's
 *  scope: one per plain-reference test; a test that is anything else (a
 *  call, a comparison, a constant, one that doesn't parse alone), or one in
 *  a function nested in the group's tree `top`, adds none. */
function slotGuards(f, start, tests, top) {
  const out = [];
  if (scopeOf(f, start) > top.start) return out;
  // A test sits on every arm after it, so each one is read once per file.
  f.testReads ??= new Map();
  for (const [s, e, pol, nullish] of tests) {
    const at = `${s}:${e}:${pol}:${nullish}`;
    if (!f.testReads.has(at)) {
      const sf = ts.createSourceFile(
        "test.tsx",
        f.text.slice(s, e),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      const [stmt, ...more] = sf.statements;
      f.testReads.set(
        at,
        sf.parseDiagnostics.length ||
          more.length ||
          !stmt ||
          !ts.isExpressionStatement(stmt)
          ? null
          : testKey(stmt.expression, pol, nullish, sf),
      );
    }
    const read = f.testReads.get(at);
    if (!read?.key || CONSTANT_TESTS.has(read.key)) continue;
    const key = `${read.key}${nullish ? "??" : ""}`;
    out.push([`${scopeOf(f, start)}|${key}`, read.pol]);
  }
  return out;
}

/** Whether guards `[identity, pol]` hold under `ctx.sigma` (an identity it
 *  doesn't assign constrains nothing). */
const holds = (ctx, guards) =>
  !ctx.sigma ||
  guards.every(([id, pol]) => !ctx.sigma.has(id) || ctx.sigma.get(id) === pol);

/** The worlds of `node`'s class `set` that agree with `ctx.sigma`: each of
 *  the tag's shared variables takes the value its identity is assigned. */
const consistent = (ctx, node, set) => {
  const worlds = worldsOf(set);
  if (!ctx.sigma) return worlds;
  const ids = ctx.idsOf(node);
  return worlds.filter((_, m) =>
    (set.vars ?? []).every((v, k) => {
      const id = ids.get(v);
      return (
        id === undefined ||
        !ctx.sigma.has(id) ||
        ((m >> k) & 1) === (ctx.sigma.get(id) ? 1 : 0)
      );
    }),
  );
};
/** `consistent`'s worlds that are a box (`boxesOf`). */
const agreeing = (ctx, node, set) =>
  boxesOf(set, consistent(ctx, node, set));

/** The slots beside `node` in `slots`, expanded through transparent nodes;
 *  `path` holds the node and the transparent nodes climbed. The expression
 *  slots holding a tree on the path come back as `.path`, `{ slot, tree }`. */
function siblingSlots(f, slots, path, node) {
  const out = [];
  out.path = [];
  const walk = (list) => {
    for (const s of list) {
      if (s.kind === "tag") {
        if (s.node === node) continue;
        if (path.has(s.node) || transparent(f, s.node)) walk(s.node.slots);
        else out.push(s);
      } else {
        const on = s.trees.find((t) => path.has(t));
        if (!on) out.push(s);
        else {
          out.path.push({ slot: s, tree: on });
          if (on !== node) walk(on.slots);
        }
      }
    }
  };
  walk(slots);
  return out;
}

/** The identities slot `slot` reads, into `acc`: its tags' shared variables
 *  and its arms' guards, over the tags `slotCounts` reads. */
function slotIds(f, slot, ctx, acc) {
  if (slot.kind === "text") return;
  if (slot.kind === "tag") return tagIds(f, slot.node, ctx, acc);
  const arms = guardedArms(f, slot.start + 1, slot.end - 1, slot.trees);
  for (const { s, e, tests } of arms) {
    for (const [id] of slotGuards(f, slot.start, tests, ctx.top)) acc.add(id);
    const trees = slot.trees.filter((t) => t.start >= s && t.end <= e);
    const id = !trees.length && /^\s*([\w$]+)\s*$/.exec(f.masked.slice(s, e));
    for (const t of id ? (f.bindings.get(id[1]) ?? []) : trees) {
      tagIds(f, t, ctx, acc);
    }
  }
}
function tagIds(f, node, ctx, acc) {
  for (const id of ctx.idsOf(node).values()) acc.add(id);
  if (transparent(f, node) || maybeContents(f, node)) {
    for (const s of node.slots) slotIds(f, s, ctx, acc);
  }
}

/** The most slots that count beside rigid `node` in one joint world of its
 *  group, or 0 where none makes it a finding (header: FAIL). The group's
 *  sources are the node, the host `anc`, each sibling slot and each path
 *  slot's arm; an identity two of them read is shared, and each assignment
 *  of the shared ones (`sigma`) is one joint world, every other variable
 *  read per tag as before. `via` are the `maybeContents` tags the climb
 *  passed as `contents`: each is a source too, and must be `contents` in a
 *  world that agrees. One more sibling counts per tag that lays out
 *  pseudo-element boxes beside the children a `contents` box promotes: each
 *  `via` tag, and a root of `node`'s that holds the root it is rigid by (in
 *  its own definition), with an agreeing world that is `contents` and
 *  renders a `before:`/`after:` token (`paintsPseudo`). That world need not
 *  be the one the `via` test or the rigid read found: a pseudo token's own
 *  variables and the caller variables a forwarded one is gated on
 *  (`gateOf`) are enumerated only where they guard a box token too, and
 *  take both values otherwise, so this can over-count, never under-count. */
function groupCount(ix, f, node, anc, host, path, via, exempt) {
  let top = node;
  while (top.parent) top = top.parent;
  const ids = new Map();
  const base = {
    exempt,
    top,
    sigma: null,
    idsOf: (t) => {
      if (!ids.has(t)) ids.set(t, ownIds(f, t, top));
      return ids.get(t);
    },
  };
  const slots = siblingSlots(f, host.slots, path, node);
  const pathGuards = slots.path.map(({ slot, tree }) => {
    const arm = guardedArms(f, slot.start + 1, slot.end - 1, slot.trees).find(
      ({ s, e }) => tree.start >= s && tree.end <= e,
    );
    return arm ? slotGuards(f, slot.start, arm.tests, top) : [];
  });
  const sources = [node, ...(anc ? [anc] : []), ...via].map(
    (t) => new Set(base.idsOf(t).values()),
  );
  for (const s of slots) {
    const acc = new Set();
    slotIds(f, s, base, acc);
    sources.push(acc);
  }
  for (const g of pathGuards) sources.push(new Set(g.map(([id]) => id)));
  const reads = new Map();
  for (const src of sources) {
    for (const id of src) reads.set(id, (reads.get(id) ?? 0) + 1);
  }
  const shared = [...reads].filter(([, k]) => k > 1).map(([id]) => id);
  if (shared.length > WORLD_CAP) {
    throw new ScanError(
      `${f.rel}:${lineOf(f.text, node.start)}: a rigid group shares more than ${WORLD_CAP} conditions across its tags`,
    );
  }
  const nodeSets = classSets(ix, f, node);
  const hostSets = anc ? classSets(ix, f, anc) : [];
  const viaSets = via.map((t) => classSets(ix, f, t));
  const paints = (ctx, t, set) =>
    set.contentsNoBox &&
    consistent(ctx, t, set).some((w) => isContents(w) && paintsPseudo(w));
  // The tags above the rigid sets' roots, each tag walked once.
  const holders = (rigid) => {
    const out = new Set();
    for (const r of rigid) {
      for (let x = r.root?.parent; x && !out.has(x); x = x.parent) out.add(x);
    }
    return out;
  };
  let best = 0;
  for (let m = 0; m < 1 << shared.length; m++) {
    const ctx = {
      ...base,
      sigma: shared.length
        ? new Map(shared.map((id, k) => [id, ((m >> k) & 1) === 1]))
        : null,
    };
    const rigid = nodeSets.filter((set) =>
      agreeing(ctx, node, set).some(rigidWorld),
    );
    if (!rigid.length) continue;
    if (!pathGuards.every((g) => holds(ctx, g))) continue;
    if (
      !via.every((t, k) =>
        viaSets[k].some((set) => consistent(ctx, t, set).some(isContents)),
      )
    ) {
      continue;
    }
    const held = holders(rigid);
    const pseudos =
      via.filter((t, k) => viaSets[k].some((set) => paints(ctx, t, set)))
        .length +
      (nodeSets.some((p) => held.has(p.root) && paints(ctx, node, p)) ? 1 : 0);
    // Each host world is one box, so its spacing counts only in a world
    // where that box is the column; with no ancestor there is none.
    const spaceY = anc
      ? new Set(
          hostSets
            .flatMap((set) => agreeing(ctx, anc, set))
            .filter(columnWorld)
            .map(spaceYWorld),
        )
      : new Set([false]);
    for (const y of spaceY) {
      const n =
        pseudos +
        slots.filter((s) => slotCounts(ix, f, s, { ...ctx, spaceY: y })).length;
      best = Math.max(best, n);
    }
  }
  return best;
}

/** Findings, rigid nodes by tag name and corpus counts. */
function scan(files, { exempt = true } = {}) {
  const ix = index(files);
  // Every build regenerates the whole stylesheet, so the class tokens of
  // every tag compile in one. This reads every tag's class, those the walk
  // skips (a transparent tag, a vendored one) included, so an unreadable
  // one throws here.
  const toks = [];
  const fileOf = new Map();
  for (const f of ix.parsed) {
    for (const node of f.nodes) {
      for (const { tok } of classInfo(f, node).tokens) {
        toks.push(tok);
        if (!fileOf.has(tok)) fileOf.set(tok, f.rel);
      }
    }
  }
  try {
    compile(toks);
  } catch (err) {
    const rel = err instanceof ScanError && fileOf.get(err.token);
    if (rel) throw new ScanError(`${rel}: ${err.message}`);
    throw err;
  }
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
      // A host candidate per climb: the first non-transparent ancestor, and,
      // past one that is `contents` in some worlds, the next one found by
      // climbing on through it. The group fails under any candidate.
      let n = 0;
      const climb = (from, path, via) => {
        let cur = from;
        while (cur.parent && transparent(f, cur.parent)) {
          cur = cur.parent;
          path.add(cur);
        }
        const anc = cur.parent;
        if (!anc && cur === node) return;
        const k = groupCount(ix, f, node, anc, anc ?? cur, path, via, exempt);
        n = Math.max(n, k);
        if (anc && maybeContents(f, anc)) {
          climb(anc, new Set([...path, anc]), [...via, anc]);
        }
      };
      climb(node, new Set([node]), []);
      if (n === 0) continue;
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
// RemotePrView mounts PrCommitDetail alone in its Commits box, where a root on
// h-full is sound, so the controls give the mount an in-flow sibling: the shape
// the scan must still catch.
const PR_MOUNT_SIBLING = [
  [
    "src/features/pulls/RemotePrView.tsx",
    "              return (\n                <PrCommitDetail\n",
    "              return (\n                <>\n                <span>x</span>\n                <PrCommitDetail\n",
  ],
  [
    "src/features/pulls/RemotePrView.tsx",
    "                  lens={lens}\n                />\n              );\n            }\n",
    "                  lens={lens}\n                />\n                </>\n              );\n            }\n",
  ],
];
const PLACEHOLDER_ROOT = [
  PLACEHOLDER,
  "flex h-full min-h-0 flex-col overflow-y-auto",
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
  // PrCommitDetail's placeholders sit in its scrolling column, which a rigid
  // fill can overflow without being cut off, so they never flag.
  placeholder: ["src/features/compare/BranchDiffView.tsx <DiffPlaceholder>"],
};

test("NC0: with both roots unfixed the scan names exactly the two mounts", {
  skip: scanSkip,
}, () => {
  assert.deepEqual(
    findingsOf(swapped(PR_ROOT, ...PR_MOUNT_SIBLING, PLACEHOLDER_ROOT)),
    [...MOUNTS.placeholder, MOUNTS.prCommit].sort(),
  );
});

test("NC1: PrCommitDetail's root back on h-full beside an in-flow sibling flags its RemotePrView mount", {
  skip: scanSkip,
}, () => {
  assert.deepEqual(findingsOf(swapped(PR_ROOT, ...PR_MOUNT_SIBLING)), [
    MOUNTS.prCommit,
  ]);
});

test("NC2: DiffPlaceholder's root without min-h-0 or its scroll flags its BranchDiffView mount", {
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

test("F1: a default import finds its file through any spelling of its path", {
  skip: scanSkip,
}, () => {
  const files = (from, root = "flex h-full flex-col") =>
    withFiles([
      [REL, `import Pane from "${from}";\n${host("<Pane />")}`],
      [
        "src/features/yy/Pane.tsx",
        `export default function Pane() {\n  return <div className="${root}">pane</div>;\n}`,
      ],
    ]);
  for (const from of [
    "@/features/yy/Pane",
    "../yy/Pane.js",
    "@/features/yy/Pane.jsx",
    "@/features/./yy/Pane",
    "@/features/zz/../yy/Pane",
  ]) {
    const got = problems(files(from));
    assert.equal(got.length, 1, from);
    assert.match(got[0], /Host\.tsx:6: <Pane>/);
  }
  assert.deepEqual(
    problems(files("../yy/Pane.js", "flex h-full min-h-0 flex-col")),
    [],
  );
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
    " outside a `cn`/`clsx`/`twMerge` value",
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
    // The pre-pass reads the tags the walk skips: a by-name transparent one
    // and a vendored one.
    [
      "a Provider's className",
      () =>
        check(
          host(
            '<LayoutProvider className={prefix + "h-full"}>b</LayoutProvider>',
          ),
        ),
      holds(5, binary("+")),
    ],
    [
      "a vendored inner node's className",
      () =>
        problems(
          withFiles([
            [REL, host("<b />")],
            [
              "src/components/ui/zz.tsx",
              'export function Zz() {\n  return (\n    <div>\n      <span className={prefix + "h-full"} />\n    </div>\n  );\n}\n',
            ],
          ]),
        ),
      `src/components/ui/zz.tsx:4: a className holds ${binary("+")}, which the scan can't read`,
    ],
    [
      "a Provider's readable className",
      () =>
        passes(host('<LayoutProvider className="h-full">b</LayoutProvider>')),
      null,
    ],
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
  // Unmerged, Tailwind 4.3.5 emits `.hidden` after `.flex`: no display.
  passes(host('<div className="hidden flex h-full">b</div>'));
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
  // Unmerged, Tailwind 4.3.5 emits `.contents` after `.block`: no box.
  passes(host('<div className="contents block h-full">b</div>'));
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
    // Merge calls (the root's, and those nested in it, which render their
    // own survivors) and the arrays they take pass their literals through;
    // any other call, a receiver or an arrow holds conditional literals.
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

test("F33: a merge's survivors alone set the box, read through aliases, arrays and nested calls", {
  skip: scanSkip,
}, () => {
  const merged = (args) => CN + host(`<div className={cn(${args})}>b</div>`);
  const value = (head, e) => head + host(`<div className={${e}}>b</div>`);
  const column = (parent) =>
    CN +
    host('<div className="h-full">b</div>').replace(
      'className="flex h-full min-h-0 flex-col"',
      `className={cn(${parent})}`,
    );
  const ALIAS = 'import { cn as cx } from "@/lib/utils";\n';
  const TM = 'import { twMerge as tm } from "tailwind-merge";\n';
  const TW = 'import { twMerge } from "tailwind-merge";\n';
  const CX = 'import { clsx as cx } from "clsx";\n';
  const NS = 'import * as u from "@/lib/utils";\n';
  const shadowed = (e) =>
    CN +
    host(`<div className={${e}}>b</div>`).replace(
      "{ children }: { children?: React.ReactNode }",
      "{ undefined }: { undefined: boolean }",
    );
  assert.deepEqual(
    verdicts([
      // A member the merge dropped sets nothing, however important.
      [merged('"h-full", "h-4!", "h-full/50!"'), "fails"],
      [merged('"h-4!", "h-full/50!", "h-full"'), "fails"],
      [merged('"h-full", "size-4!", "size-full/50!"'), "fails"],
      [merged('"size-full", "size-4!", "size-auto/50!"'), "fails"],
      [merged('"size-full", "h-4!", "h-full/50!"'), "fails"],
      [merged('"h-full", "h-4!", "sr-only/50!"'), "fails"],
      [merged('"h-full", "h-4!", "size-auto/50!"'), "fails"],
      [merged('"h-full", "!h-4", "!h-full/50"'), "fails"],
      [
        column(
          '"flex h-full min-h-0", "flex-col", "flex-row!", "flex-row/50!"',
        ),
        "fails",
      ],
      [merged('"h-full min-h-0", "min-h-4!", "min-h-full/50!"'), "passes"],
      [
        merged(
          '"h-full overflow-auto", "overflow-visible!", "overflow-visible/50!"',
        ),
        "passes",
      ],
      [
        merged(
          '"h-full overflow-y-auto", "overflow-y-visible!", "overflow-y-visible/50!"',
        ),
        "passes",
      ],
      [
        merged(
          '"h-full overflow-x-auto", "overflow-x-visible!", "overflow-visible/50!"',
        ),
        "passes",
      ],
      [merged('"sr-only", "sr-only!", "sr-only/50!", "h-full"'), "passes"],
      [merged('"h-full absolute", "static!", "static/50!"'), "passes"],
      [merged('"h-full hidden", "block!", "block/50!"'), "passes"],
      // A kept important member still beats a plain one.
      [merged('"h-full min-h-0", "min-h-4!"'), "fails"],
      [merged('"h-full", open && "h-4!", "h-full/50!"'), "fails"],
      // A merge callee is the member its import binds.
      [value(ALIAS, 'cx("h-full min-h-0")'), "passes"],
      [value(ALIAS, 'cx("h-full")'), "fails"],
      [value(TM, 'tm("h-full min-h-0")'), "passes"],
      [value(CX, 'cx("h-full min-h-0")'), "passes"],
      [value(NS, 'u.cn("h-full min-h-0")'), "passes"],
      [value(NS, 'u.cn("h-full")'), "fails"],
      [value(NS, 'u.cn("h-full min-h-full", "min-h-0")'), "passes"],
      // A merge flattens an array's members as it does its arguments.
      [merged('["h-full min-h-0"]'), "passes"],
      [merged('["h-full", "min-h-0"]'), "passes"],
      [merged('"h-full", ["min-h-0"]'), "passes"],
      [value(CN, 'clsx(["h-full min-h-0"])'), "passes"],
      [value(TW, 'twMerge(["h-full", "min-h-0"])'), "passes"],
      [merged('["h-full"]'), "fails"],
      [value(TW, 'twMerge(["h-full"])'), "fails"],
      [merged('"h-full", t(cn(["min-h-0"]))'), "fails"],
      // A nested merge resolves on its own, and only its survivors merge on.
      [merged('"h-full", cn("min-h-0")'), "passes"],
      [merged('"h-full", clsx("min-h-0")'), "passes"],
      [merged('"h-full", open && cn("min-h-0")'), "fails"],
      [merged('"h-full", cn("absolute", "sr-only"), "not-sr-only"'), "fails"],
      [
        merged('"h-full", cn("absolute", open && "sr-only"), "not-sr-only"'),
        "fails",
      ],
      [
        merged(
          '"h-full", cn("min-h-0", open && "min-h-full"), open && "min-h-0"',
        ),
        "passes",
      ],
      [merged('"h-full", "absolute", "sr-only", "not-sr-only"'), "passes"],
      // A file binding `undefined` makes it a variable.
      [shadowed('cn("h-full", undefined ? "p-2" : "min-h-0")'), "fails"],
      [shadowed('cn("h-full", undefined || "min-h-0")'), "fails"],
      [shadowed('cn("h-full", undefined ?? "min-h-0")'), "fails"],
      [merged('"h-full", undefined ? "p-2" : "min-h-0"'), "passes"],
    ]),
    [],
  );
  const refused = (text, re) =>
    assert.throws(
      () => check(text),
      (e) => e instanceof ScanError && re.test(e.message),
    );
  refused(
    paneMount("p-2", 'cn("h-full", cn("min-h-0", className))'),
    /inside a merge call nested in the root's/,
  );
  refused(shadowed("`h-full${undefined}`"), /the scan doesn't read/);
});

test("F34: a merge reads per world from its own module, and only emitted rules set the box", {
  skip: scanSkip,
}, () => {
  const merged = (args) => CN + host(`<div className={cn(${args})}>b</div>`);
  const value = (head, e) => head + host(`<div className={${e}}>b</div>`);
  const box = (cls) => host(`<div className="${cls}">b</div>`);
  const header = (cls) =>
    CN +
    host('<div className="h-full">b</div>').replace(
      '<header className="border-b">',
      `<header className={${cls}}>`,
    );
  const CLSX = 'import clsx from "clsx";\n';
  const CLSXN = 'import { clsx } from "clsx";\n';
  const colOf = (args) =>
    CN +
    host('<div className="h-full">b</div>').replace(
      'className="flex h-full min-h-0 flex-col"',
      `className={cn(${args})}`,
    );
  const spaced = (args) =>
    colOf(args).replace(
      '      <header className="border-b">title</header>\n',
      "      <span />\n",
    );
  const spacedBy = (cls) =>
    host('<div className="h-full">b</div>')
      .replace('className="flex h-full min-h-0 flex-col"', `className={${cls}}`)
      .replace(
        '      <header className="border-b">title</header>\n',
        "      <span />\n",
      );
  const column =
    CLSX +
    host('<div className="h-full">b</div>').replace(
      'className="flex h-full min-h-0 flex-col"',
      'className={clsx("h-full min-h-0 flex-col", { flex: true })}',
    );
  assert.deepEqual(
    verdicts([
      // clsx's default export is clsx, however it is reached.
      [column, "fails"],
      [value(CLSX, 'clsx("h-full min-h-0")'), "passes"],
      [value(CLSX, 'clsx("h-full", { hidden: true })'), "passes"],
      [value(CLSX, 'clsx(["h-full", "min-h-0"])'), "passes"],
      [value('import cx from "clsx";\n', 'cx("h-full min-h-0")'), "passes"],
      [
        value('import * as c from "clsx";\n', 'c.default("h-full min-h-0")'),
        "passes",
      ],
      // A merge name imported from another module is any other call.
      [
        value(
          'import { cn as cx } from "./fake";\n',
          'cx("h-full", "min-h-0")',
        ),
        "fails",
      ],
      [
        value('import * as x from "./fake";\n', 'x.cn("h-full", "min-h-0")'),
        "fails",
      ],
      // A forward that never renders in a nested merge is read as nothing.
      [
        paneMount("p-2", 'cn("h-full min-h-0", cn(className ? "p-2" : "p-4"))'),
        "passes",
      ],
      [
        paneMount("p-2", 'cn("h-full min-h-0", cn(className && "p-2"))'),
        "passes",
      ],
      [
        paneMount("p-2", 'cn("h-full min-h-0", cn({ "p-2": className }))'),
        "passes",
      ],
      [
        paneMount(
          "p-2",
          'cn("h-full min-h-0", cn(className === "x" && "p-2"))',
        ),
        "passes",
      ],
      // A nested merge's own flag, position and order.
      [value(CLSXN, 'clsx("h-full", clsx("min-h-4", "min-h-0"))'), "fails"],
      [
        merged('"h-full", clsx("absolute", "sr-only"), "not-sr-only"'),
        "passes",
      ],
      [paneMount("min-h-0", 'cn("h-full", className, cn("min-h-4"))'), "fails"],
      [
        paneMount("min-h-4", 'cn("h-full", className, cn("min-h-0"))'),
        "passes",
      ],
      [merged('"h-full", cn(`min-h-0 ${x ? "min-h-4" : ""}`)'), "fails"],
      // A declared `undefined` is a variable too.
      [
        `${CN}const undefined = true;\n${host('<div className={cn("h-full", undefined ? "p-2" : "min-h-0")}>b</div>')}`,
        "fails",
      ],
      // An important member Tailwind emits no rule for overrides nothing.
      ...["!h-1.3", "h-1.3!", "!size-1.3", "!h-01", "h-1.50!", "!h-1e3"].map(
        (t) => [merged(`"h-full ${t}"`), "fails"],
      ),
      ...["!h-0x10", "!h-01/2"].map((t) => [merged(`"h-full ${t}"`), "fails"]),
      [merged('"size-full !h-1.3"'), "fails"],
      [box("h-full !h-1.3"), "fails"],
      [merged('"h-full min-h-0 !min-h-1.3"'), "passes"],
      [merged('"h-full min-h-0 !min-h-[_]"'), "passes"],
      [merged('"h-full !h-1.5"'), "passes"],
      [merged('"h-full !h-1/2"'), "passes"],
      // line-clamp drops display and overflow, and sets both itself.
      [merged('"h-full overflow-auto", "line-clamp-none"'), "fails"],
      [merged('"h-full hidden", "line-clamp-none"'), "fails"],
      [header('cn("hidden", "line-clamp-2")'), "fails"],
      [header('cn("line-clamp-2", "hidden")'), "passes"],
      [merged('"h-full overflow-auto", "line-clamp-2"'), "passes"],
      [merged('"h-full overflow-auto", "line-clamp-1.5"'), "fails"],
      [merged('"h-full line-clamp-2"'), "passes"],
      [merged('"h-full overflow-y-auto", "line-clamp-none"'), "passes"],
      [box("h-full line-clamp-2 overflow-visible"), "fails"],
      [box("h-full hidden line-clamp-none"), "passes"],
      [box("h-full hidden !line-clamp-none"), "fails"],
      // A merge call reached through `?:`, `&&`, parentheses or `!` merges
      // in the worlds where it renders.
      [
        value(
          CN,
          'open ? cn("h-full overflow-y-auto", "overflow-visible") : "h-full min-h-0"',
        ),
        "fails",
      ],
      [
        value(CN, 'open && cn("h-full overflow-y-auto", "overflow-visible")'),
        "fails",
      ],
      [
        value(CN, '(cn("h-full overflow-y-auto", "overflow-visible"))'),
        "fails",
      ],
      [value(CN, 'cn("h-full overflow-y-auto", "overflow-visible")!'), "fails"],
      [value(CN, '(cn("h-full min-h-4", "min-h-0"))'), "passes"],
      [value(CN, 'open ? cn("h-full min-h-4", "min-h-0") : "p-2"'), "passes"],
      [value(CN, 'open ? cn("p-2") : "h-full h-4"'), "fails"],
      [
        paneMount(
          "overflow-visible",
          'open ? cn("h-full overflow-y-auto", className) : "h-full min-h-0"',
        ),
        "fails",
      ],
      [
        paneMount(
          "p-2",
          'open ? cn("h-full overflow-y-auto", className) : "h-full min-h-0"',
        ),
        "passes",
      ],
      // A merge call in a `||`/`??` test merges only where it renders, and
      // a nested guard holds only where all its tests do.
      [value(CN, 'cn(a && "p-2") || "h-full h-auto"'), "fails"],
      [value(CN, 'cn("p-2") || "p-4"'), "passes"],
      [value(CN, 'a ? (b ? cn("p-2") : "h-full h-auto") : ""'), "fails"],
      [
        value(CN, 'a ? (b ? cn("p-2") : "h-full min-h-4 min-h-0") : "p-2"'),
        "fails",
      ],
      [
        value(CN, 'open ? cn("h-full min-h-4", "min-h-0") : cn("p-2")'),
        "passes",
      ],
      // A relative import reaches src/lib/utils; a name nothing imports or
      // binds is read as written.
      [
        value(
          'import { cn } from "../../lib/utils";\n',
          'cn("h-full min-h-4", "min-h-0")',
        ),
        "passes",
      ],
      [value("", 'cn("h-full min-h-4", "min-h-0")'), "fails"],
      // A merge name the file binds itself is another call.
      [
        value(
          'import { clsx } from "clsx";\nimport { twMerge } from "tailwind-merge";\nconst cn = (...a: string[]) => twMerge(clsx(a));\n',
          'cn("h-full overflow-y-auto", "overflow-visible")',
        ),
        "fails",
      ],
      [
        value(
          "const cn = (a: string, _b?: string) => a;\n",
          'cn("h-full", "min-h-0")',
        ),
        "fails",
      ],
      [
        value(
          'import { extendTailwindMerge } from "tailwind-merge";\nconst twMerge = extendTailwindMerge({});\n',
          'twMerge("h-full overflow-y-auto", "overflow-visible")',
        ),
        "fails",
      ],
      // The compiled box: a later `h-4` sets the height `size-full` set, a
      // zero fraction or `[0px]` is a zero `min-height`, an `h-[100%]` fills,
      // and `line-clamp-*` hides its own overflow where it wins the axis
      // (Tailwind 4.3.5 emits `.overflow-visible` after it).
      [merged('"size-full", "h-4"'), "passes"],
      [merged('"h-full", "min-h-0/50"'), "passes"],
      [merged('"h-full", "min-h-[0px]"'), "passes"],
      [merged('"h-full", "h-[100%]"'), "fails"],
      [box("h-full overflow-visible line-clamp-2"), "fails"],
      [paneMount("line-clamp-2", 'cn("h-full", className)'), "passes"],
      // A variant member is merged but never compiled.
      [box("h-full md:min-h-0"), "fails"],
      [merged('"h-full min-h-0", "md:min-h-4"'), "passes"],
      // A keyframe animates; it never sets the static box.
      [box("h-full animate-accordion-down"), "fails"],
      [box("h-full min-h-0 animate-accordion-down"), "passes"],
      [box("h-full min-h-0 animate-collapsible-up"), "passes"],
      // A zero `min-height` takes a length unit or `%`, a zero fraction a
      // non-zero denominator, a zero multiple exactly zero.
      [merged('"h-full", "min-h-[0%]"'), "passes"],
      [merged('"h-full", "min-h-[-0px]"'), "passes"],
      [merged('"h-full", "min-h-[0dvh]"'), "passes"],
      [merged('"h-full", "min-h-[calc(var(--spacing)*0)]"'), "passes"],
      [merged('"h-full", "min-h-[calc(var(--spacing)*0.5)]"'), "fails"],
      [merged('"h-full", "min-h-0/0"'), "fails"],
      ...["0foo", "0fr", "0deg", "0s", "0x"].map((v) => [
        merged(`"h-full", "min-h-[${v}]"`),
        "fails",
      ]),
      // `block-size` and `min-block-size` fill the height slots.
      [box("block-full"), "fails"],
      [box("h-full min-block-0"), "passes"],
      [box("h-full block-auto"), "passes"],
      // A two-value `overflow` sets each axis.
      [box("h-full [overflow:visible_auto]"), "passes"],
      // A merged forward keeps each token's last occurrence.
      [
        CN +
          host(
            '<Pane className={cn("relative sr-only relative")} />',
            'function Pane({ className }: { className?: string }) {\n  return <div className={cn(className, "h-full overflow-visible")}>pane</div>;\n}',
          ),
        "fails",
      ],
      // A host's `space-y-*` counts in any world it renders in where the
      // host is the column.
      [spacedBy('open ? "flex flex-col" : "grid space-y-2"'), "passes"],
      [spaced('"flex flex-col", open && "grid space-y-2"'), "passes"],
      [spacedBy('open ? "flex flex-col space-y-2" : "grid"'), "fails"],
      [spacedBy('open ? "flex flex-col" : "flex flex-col space-y-2"'), "fails"],
      [
        spaced(
          '"flex h-full min-h-0 flex-col space-y-2", dense && "space-y-1"',
        ),
        "fails",
      ],
      [spaced('"flex h-full min-h-0 flex-col", open && "space-y-2"'), "fails"],
      [spaced('"flex h-full min-h-0 flex-col !space-y-2!"'), "passes"],
      [spaced('"flex h-full min-h-0 flex-col"'), "passes"],
      // A column reads `inline-flex` and `flex-col-reverse` too.
      [colOf('"inline-flex h-full min-h-0 flex-col-reverse"'), "fails"],
      [colOf('"flex h-full min-h-0 flex-row"'), "passes"],
      // Conditions on tokens that never touch the box add no worlds.
      [
        value(
          CN,
          `cn("h-full", ${[...Array(11).keys()].map((i) => `a${i} && "font-bold"`).join(", ")})`,
        ),
        "fails",
      ],
      // A parameter of a bodiless signature binds nothing.
      [
        value(
          `${CN}type F = (cn: string) => void;\ninterface I {\n  f(cn: string): void;\n}\ndeclare function g(cn: string): void;\n`,
          'cn("h-full", "min-h-0")',
        ),
        "passes",
      ],
      // A local function named `cn`, however far from `function`.
      [
        value(
          "function                cn(a: string, _b?: string) {\n  return a;\n}\n",
          'cn("h-full", "min-h-0")',
        ),
        "fails",
      ],
    ]),
    [],
  );
  // Eleven conditions on tokens that set the box still refuse.
  assert.throws(
    () =>
      check(
        value(
          CN,
          `cn("h-full", ${[...Array(11).keys()].map((i) => `a${i} && "min-h-${i + 1}"`).join(", ")})`,
        ),
      ),
    (e) => e instanceof ScanError && /more than 10 conditions/.test(e.message),
  );
  // A declaration in the component's body shadows the imported `cn`.
  fails(
    CN +
      host('<div className={cn("h-full", "min-h-0")}>b</div>').replace(
        "  return (",
        "  const cn = (a: string, _b?: string) => a;\n  return (",
      ),
    7,
  );
  const refused = (text) =>
    assert.throws(
      () => check(text),
      (e) =>
        e instanceof ScanError &&
        /inside a merge call nested in the root's/.test(e.message),
    );
  refused(paneMount("p-2", 'cn("h-full", cn(className || "p-2"))'));
  refused(paneMount("p-2", 'cn("h-full", cn(open ? className : "p-2"))'));
});

test("F35: the tool behaviour the verdicts rest on, a version canary", {
  skip: scanSkip,
}, async () => {
  // Tailwind 4.3.5's build() keeps every rule it emitted before, in the same
  // order, which the cached rules and worlds rest on (`compile` refuses a
  // build that doesn't).
  const grows = await tailwind.compile(
    '@import "tailwindcss/utilities.css" layer(utilities);',
    { base: `${SLASHED}src`, loadStylesheet },
  );
  const first = indexCss(grows.build(["h-full", "overflow-auto"]));
  const next = indexCss(grows.build(["min-h-full"]));
  assert.deepEqual(
    [...first.count.keys()].filter((k) => !next.count.has(k)),
    [],
  );
  assert.ok(next.blocks.length > first.blocks.length);
  const ranks = [...first.rank.keys()]
    .sort((a, b) => first.rank.get(a) - first.rank.get(b))
    .map((k) => next.rank.get(k));
  assert.deepEqual(
    ranks,
    [...ranks].sort((a, b) => a - b),
  );
  const box = (cls) => host(`<div className="${cls}">b</div>`);
  const merged = (args) => CN + host(`<div className={cn(${args})}>b</div>`);
  const header = (cls) =>
    CN +
    host('<div className="h-full">b</div>').replace(
      '<header className="border-b">',
      `<header className={${cls}}>`,
    );
  // A tailwind-merge or tailwindcss upgrade that changes one of these
  // behaviours turns its row red. The rows are a sample: F21, F22, F28 and
  // F31 read emit order too.
  assert.deepEqual(
    verdicts([
      // tailwind-merge 3.7.1: a later `sr-only` drops a position member.
      [merged('"h-full! overflow-visible! relative", "sr-only"'), "passes"],
      // Tailwind 4.3.5 emits `.hidden` after `.flex`.
      [box("hidden flex h-full"), "passes"],
      // Merged, `line-clamp-*` drops an earlier display member; it declares
      // `overflow: hidden`.
      [header('cn("hidden", "line-clamp-2")'), "fails"],
      [box("h-full line-clamp-2"), "passes"],
      // An important declaration beats a later plain one.
      [box("h-full !overflow-auto overflow-visible"), "passes"],
      // tailwind-merge files `min-h-full/50` under `min-h`, dropping
      // `min-h-0`; Tailwind emits no rule for it.
      [merged('"h-full min-h-0", "min-h-full/50"'), "fails"],
    ]),
    [],
  );
});

test("F36: the resolver refuses what it can't attribute, each on its own compiler", {
  skip: scanSkip,
}, async () => {
  // A refusal stays on its resolver (and its compiler keeps the refused
  // tokens), so a case that must start clean gets a resolver of its own.
  const real = async (extra) =>
    resolver(
      await tailwind.compile(
        `@import "tailwindcss/utilities.css" layer(utilities);\n${extra}`,
        { base: `${SLASHED}src`, loadStylesheet },
      ),
    );
  const fake = (build, merge) => resolver({ build }, merge);
  const refuses = (run, re) =>
    assert.throws(run, (e) => e instanceof ScanError && re.test(e.message));
  const tok = (t) => ({ tok: t, cond: false });
  // A class the build with no tokens already emits owns its rules there.
  // A utility with declarations of its own keeps its nested rules nested;
  // one without is emitted flattened (`.odd > *`), which no class owns.
  const inline = await real(
    '@source inline("h-full");\n@utility kids { color: red; & > * { height: 100%; } &::before { height: 100%; } }',
  );
  assert.equal(realWorld([tok("h-full")], false, inline).box.height, "100%");
  // A nested block styling a child or a pseudo-element is skipped.
  assert.deepEqual(rulesOf("kids", inline), []);
  // Under an at-rule, a second selector, a second `&`, a state or
  // flattened, a read property throws, and again whenever its class is
  // compiled; the refused build's stylesheet commits, so a later class
  // still reads.
  const media = await real(
    "@utility odd { @media (width >= 1px) { height: 100%; } }",
  );
  refuses(
    () => compile(["odd"], media),
    /sets height under `@layer utilities > @media \(width >= 1px\) > \.odd`/,
  );
  refuses(() => compile(["odd"], media), /sets height under/);
  assert.equal(realWorld([tok("h-full")], false, media).box.height, "100%");
  // A refused block naming no class refuses every class of its build; a
  // class of a later build still compiles.
  const mates = await real(
    "@utility odd { @media (width >= 1px) { height: 100%; } }",
  );
  refuses(
    () => compile(["h-full", "odd"], mates),
    /sets height under `@layer utilities > @media/,
  );
  refuses(() => rulesOf("h-full", mates), /sets height under/);
  assert.equal(
    realWorld([tok("overflow-auto")], false, mates).box["overflow-x"],
    "auto",
  );
  for (const rule of [
    "color: red; &, & > * { height: 100%; }",
    "color: red; & > a, b { height: 100%; }",
    "color: red; & + & { height: 100%; }",
    "color: red; &:where(.dark, .dark *) { height: 100%; }",
    "color: red; &:not(.x, .y) { height: 100%; }",
    "& > * { height: 100%; }",
  ]) {
    const one = await real(`@utility odd { ${rule} }`);
    refuses(() => compile(["odd"], one), /sets height under/);
  }
  // Outside the utilities layer, and in the build with no tokens.
  refuses(
    () =>
      compile(
        ["a"],
        fake((c) =>
          c.length ? "@layer components { .a { height: 100%; } }" : "",
        ),
      ),
    /sets height under `@layer components > \.a`/,
  );
  refuses(
    () =>
      compile(
        ["a"],
        fake(
          () => "@layer utilities { .odd { @media (x) { height: 100%; } } }",
        ),
      ),
    /sets height under `@layer utilities > \.odd > @media \(x\)`/,
  );
  // A changed stylesheet with no block added.
  refuses(
    () =>
      compile(
        ["a"],
        fake((c) =>
          c.length ? "@layer utilities {} " : "@layer utilities {}",
        ),
      ),
    /changed for `a` with no rule added/,
  );
  // A build that drops a rule filed before throws, and every later build
  // throws it again; a world resolved before the refusal still reads the
  // committed sheet.
  const latest = (c) =>
    `@layer utilities { ${c.map((x) => `.${x} { height: 100%; }`).join(" ")} }`;
  const moving = fake(latest);
  compile(["a"], moving);
  refuses(() => compile(["b"], moving), /dropped a rule it emitted before/);
  refuses(() => compile(["b"], moving), /dropped a rule/);
  const stale = fake(latest);
  assert.equal(realWorld([tok("a")], false, stale).box.height, "100%");
  refuses(() => compile(["b"], stale), /dropped a rule/);
  assert.equal(realWorld([tok("a")], false, stale).box.height, "100%");
  assert.equal(
    stale.built.rank.has("@layer utilities > .a { height: 100% }"),
    true,
  );
  // A build that keeps every rule it emitted commits each one.
  const seen = new Set();
  const growing = fake((c) => {
    for (const x of c) seen.add(x);
    return latest([...seen]);
  });
  compile(["a"], growing);
  compile(["b"], growing);
  assert.deepEqual(realWorld([tok("a"), tok("b")], false, growing).box, {
    height: "100%",
  });
  // A rule a class owns in the build with no tokens stays too, before its
  // class is compiled.
  const owned = fake((c) => latest(c.length ? c : ["a"]));
  refuses(() => compile(["b"], owned), /dropped a rule it emitted before/);
  // The refusal latches: the third build would hold `a` again and refuse
  // `.b` instead, but it never runs.
  const seen2 = new Set();
  let builds = 0;
  const once = fake((c) => {
    for (const x of c) seen2.add(x);
    return latest(
      c.length && ++builds === 2
        ? [...seen2].filter((x) => x !== "a")
        : [...seen2],
    );
  });
  compile(["a"], once);
  refuses(() => compile(["b"], once), /dropped a rule it emitted before/);
  refuses(() => compile(["c"], once), /dropped a rule it emitted before/);
  // Dropping one of two identical filed blocks drops a rule too.
  const twin = fake((c) =>
    !c.length ? "" : latest(c.includes("b") ? ["a", "b"] : ["a", "a"]),
  );
  compile(["a"], twin);
  refuses(() => compile(["b"], twin), /dropped a rule it emitted before/);
  // A refusal naming a class filed before refuses that class: its rules and
  // the worlds resolved over them no longer read, and a class of a later
  // build still compiles.
  const blocks = {
    a: ".a { height: auto; }",
    b: ".b { position: absolute; } .a { height: 100% !important; }",
    c: ".c { position: relative; }",
  };
  const seen3 = new Set();
  const refiled = fake((c) => {
    for (const x of c) seen3.add(x);
    return `@layer utilities { ${[...seen3].map((x) => blocks[x]).join(" ")} }`;
  });
  assert.equal(realWorld([tok("a")], false, refiled).box.height, "auto");
  refuses(
    () => compile(["b"], refiled),
    /sets height under `@layer utilities > \.a`/,
  );
  refuses(
    () => rulesOf("a", refiled),
    /sets height under `@layer utilities > \.a`/,
  );
  refuses(
    () => realWorld([tok("a")], false, refiled),
    /sets height under `@layer utilities > \.a`/,
  );
  assert.equal(realWorld([tok("c")], false, refiled).box.position, "relative");
  // So is a class only the build with no tokens filed.
  const blocks4 = {
    x: ".x { position: relative; }",
    b: ".a { height: 100% !important; }",
  };
  const seen4 = new Set();
  const baseFiled = fake((c) => {
    for (const x of c) seen4.add(x);
    const more = [...seen4].map((x) => blocks4[x]).filter(Boolean);
    return `@layer utilities { ${[".a { height: auto; }", ...more].join(" ")} }`;
  });
  compile(["x"], baseFiled);
  refuses(
    () => compile(["b"], baseFiled),
    /sets height under `@layer utilities > \.a`/,
  );
  refuses(
    () => rulesOf("a", baseFiled),
    /sets height under `@layer utilities > \.a`/,
  );
  // A build that reorders two filed rules throws and commits nothing; one
  // that inserts a block between them commits.
  const sheet = (names) =>
    "@layer utilities { " +
    names
      .map((x) => `.${x} { height: ${{ a: "100%", b: "auto", c: "1px" }[x]}; }`)
      .join(" ") +
    " }";
  const swap = fake((c) => sheet(c.includes("c") ? ["b", "a", "c"] : c));
  compile(["a", "b"], swap);
  const ab = [tok("a"), tok("b")];
  assert.equal(realWorld(ab, false, swap).box.height, "auto");
  refuses(() => compile(["c"], swap), /reordered rules it emitted before/);
  assert.equal(realWorld(ab, false, swap).box.height, "auto");
  assert.ok(
    swap.built.rank.get("@layer utilities > .a { height: 100% }") <
      swap.built.rank.get("@layer utilities > .b { height: auto }"),
  );
  const mid = fake((c) => sheet(c.includes("c") ? ["a", "c", "b"] : c));
  compile(["a", "b"], mid);
  compile(["c"], mid);
  assert.equal(
    realWorld([tok("a"), tok("b"), tok("c")], false, mid).box.height,
    "auto",
  );
  // A merge that returns a class it wasn't given.
  refuses(
    () =>
      realWorld(
        [tok("a")],
        true,
        fake(latest, () => "a z"),
      ),
    /a class it wasn't given/,
  );
  // A keyword value the scan can't classify (a repeated `list-item`, an
  // inherited object key included), and an overflow of three values, name
  // the writer and the class, each refusing only its own class.
  const one = await real("");
  for (const [cls, what] of [
    ["[display:bogus]!", "display: bogus"],
    ["[overflow:auto_auto_auto]", "overflow: auto auto auto"],
    ["[position:upward]", "position: upward"],
    ["[flex-direction:sideways]", "flex-direction: sideways"],
    ["[display:flex_list-item_list-item]", "display: flex list-item list-item"],
    ["[display:flow_list-item_list-item]", "display: flow list-item list-item"],
    ["[display:constructor]", "display: constructor"],
  ]) {
    assert.throws(
      () => compile([cls], one, "w"),
      (e) =>
        e instanceof ScanError &&
        e.token === cls &&
        e.message ===
          `w: Tailwind sets \`${what}\`, a value the scan can't classify`,
    );
  }
  // A refused class beside a clean one: the clean one is filed, and the
  // refused one throws its refusal again.
  const pair = await real("");
  assert.throws(
    () => compile(["h-full", "[display:bogus]!"], pair, "w"),
    (e) =>
      e instanceof ScanError &&
      e.token === "[display:bogus]!" &&
      e.message ===
        "w: Tailwind sets `display: bogus`, a value the scan can't classify",
  );
  assert.equal(realWorld([tok("h-full")], false, pair).box.height, "100%");
  assert.throws(
    () => compile(["[display:bogus]!"], pair),
    (e) =>
      e instanceof ScanError &&
      e.token === "[display:bogus]!" &&
      /Tailwind sets `display: bogus`/.test(e.message),
  );
  // A skipped block's values aren't classified: a keyframe, and a rule an
  // owned class gives another element.
  for (const skipped of [
    "@layer utilities { .a { color: red; } } @keyframes a { to { display: run-in; } }",
    "@layer utilities { .a { color: red; & > * { display: run-in; } } }",
  ]) {
    const one = fake((c) => (c.length ? skipped : ""));
    compile(["a"], one, "w");
    assert.deepEqual(rulesOf("a", one), []);
  }
});

test("F37: each value the box reads is the one the browser keeps", {
  skip: scanSkip,
}, async () => {
  const box = (cls) => host(`<div className="${cls}">b</div>`);
  const column = (cls) => host('<div className="h-full">b</div>', "", cls);
  assert.deepEqual(
    verdicts([
      // A height the browser drops leaves the one before it in force.
      [box("h-full [height:bogus]!"), "fails"],
      [box("h-full [height:-10px]!"), "fails"],
      [box("h-full [height:auto]!"), "passes"],
      // Emitted after `h-full`, so it needs no `!` to win.
      [box("h-full [block-size:bogus]"), "fails"],
      // A min-height is dropped only when invalid, so an earlier zero
      // relieves the box only past a value the browser certainly drops.
      [box("h-full min-h-0 [min-height:-webkit-fit-content]!"), "fails"],
      [box("h-full min-h-0 [min-height:calc-size(auto,size)]!"), "fails"],
      [box("h-full min-h-0 [min-height:-10px]!"), "passes"],
      [box("h-full [min-height:bogus]!"), "fails"],
      // A false alarm, kept: the browser drops `bogus` and min-h-0 relieves.
      [box("h-full min-h-0 [min-height:bogus]!"), "fails"],
      // Two-keyword display values, emitted verbatim and in any case.
      [column("[display:block_flex] flex-col"), "fails"],
      [column("[display:inline_flex] flex-col"), "fails"],
      [column("[display:Flex_Block] flex-col"), "fails"],
      [column("[display:block_flow] flex-col"), "passes"],
      [column("[display:block_flex] flex-row"), "passes"],
      // Legacy aliases the browser keeps.
      [box("h-full [overflow-y:overlay]"), "passes"],
      [box("absolute h-full [position:-webkit-sticky]!"), "fails"],
      [box("hidden h-full [display:inline_list-item]!"), "fails"],
      [box("hidden h-full [display:flow-root_list-item]!"), "fails"],
      // A math height the browser takes, and one with a token it doesn't.
      [box("h-full [height:calc(bogus)]!"), "fails"],
      [box("h-full [height:calc(100%-2rem)]!"), "passes"],
      [box("h-full [height:calc(1px+2px)]!"), "passes"],
      [box(`h-full [height:calc(${"1".repeat(40)}x)]!`), "fails"],
      // `-webkit-calc(` is a function, at the top and nested.
      [box("h-full [height:-webkit-calc(100%-1px)]!"), "passes"],
      [box("h-full [height:min(100%,-webkit-calc(100%-1px))]!"), "passes"],
      [box("h-full [height:calc(-webkit-calc(100%-1px)*1)]!"), "passes"],
      // A math height is read by grammar and type: one the reader doesn't
      // take as a length-percentage is dropped.
      [box("h-full [height:calc(1px_2px)]!"), "fails"],
      [box("h-full [height:calc(1px+2)]!"), "fails"],
      [box("h-full [height:calc()]!"), "fails"],
      [box("h-full [height:calc(1)]!"), "fails"],
      [box("h-full [height:calc(5)]!"), "fails"],
      [box("h-full [height:calc(100%_2rem)]!"), "fails"],
      [box("h-full [height:calc(1px)]!"), "passes"],
      [box("h-full [height:calc(1px/2)]!"), "passes"],
      [box("h-full [height:round(up,10px,3px)]!"), "fails"],
      [box("h-full [height:fit-content(10px)]!"), "fails"],
      [box("h-full [height:-webkit-min(1px,2px)]!"), "fails"],
      // A false alarm, kept: a math min-height isn't grammar-read.
      [box("h-full min-h-0 [min-height:calc(1px_2px)]!"), "fails"],
      // A plain percentage reads as its number, and a trailing dot is no
      // number.
      [box("[height:100.0%]"), "fails"],
      [box("[height:1e2%]"), "fails"],
      [box("[height:99.9%]"), "passes"],
      [box("h-full [height:100.%]!"), "fails"],
      [box("h-full [min-height:0.]"), "fails"],
      [box("h-full min-h-[0.]"), "fails"],
      [box("h-full min-h-[calc(var(--spacing)*0.)]"), "fails"],
      [box("h-full min-h-[calc(var(--spacing)*0)]"), "passes"],
      // A zero significand with an exponent before its unit is a zero; a
      // unitless one is left unread.
      [box("h-full min-h-[0e0px]"), "passes"],
      [box("h-full min-h-[1e0px]"), "fails"],
      [box("h-full min-h-[0e5rem]"), "passes"],
      [box("h-full min-h-[-0e0px]"), "passes"],
      [box("h-full min-h-[0E0PX]"), "passes"],
      [box("h-full min-h-[0e0]"), "fails"],
    ]),
    [],
  );
  // The math reader, kept (`v`) or dropped (null) as a height.
  const kept = [
    "calc(1px)",
    "calc( 1px )",
    "CALC(1PX + 2PX)",
    "calc(100% - 2rem)",
    "calc(1px + -2px)",
    "calc(1px - -2px)",
    "calc(-1px)",
    "calc(+1px + +2px)",
    "calc(2 * 3px)",
    "calc(1px*2)",
    "calc(1px / 2 / 2)",
    "calc(1 / 2 * 100%)",
    "calc(11px / 0.75)",
    "calc((1px + 2px) * 2)",
    "calc(1px / (1 + 1))",
    "calc(-1 * (1px))",
    "calc(calc(1px))",
    "calc(e * 1px)",
    "calc(-infinity * 1px)",
    "calc(sign(1px) * 100%)",
    "min(1px)",
    "min(100%,20rem)",
    "max(45%, 16rem)",
    "clamp(1px, 50%, 3px)",
    "mod(5px, 2px)",
    "rem(5px, 2px)",
    "abs(-1px)",
    "-webkit-calc(100% - 1px)",
    "min(100%, -webkit-calc(100% - 1px))",
    "calc(-webkit-calc(100% - 1px) * 1)",
    `calc(${"(".repeat(4)}1px${")".repeat(4)})`,
  ];
  const dropped = [
    "calc()",
    "calc( )",
    "calc(1)",
    "calc(5)",
    "calc(0)",
    "calc(e)",
    "calc(2 * 3)",
    "calc(1px 2px)",
    "calc(100% 2rem)",
    "calc(1px + 2)",
    "calc(1 + 1px)",
    "calc(1px+2px)",
    "calc(1px -2px)",
    "calc(1px - 2px - 3)",
    "calc(1px * 2px)",
    "calc(2 / 1px)",
    "calc(1px / 1px)",
    "calc(1px +)",
    "calc(+ 1px)",
    "calc(-(1px))",
    "calc(-e * 1px)",
    "calc(1px, 2px)",
    "calc(1px))",
    "calc((1px)",
    "calc(1px)calc(2px)",
    "min()",
    "min(1px,)",
    "min(,1px)",
    "min(1px, 2)",
    "clamp(1px, 2px)",
    "clamp(1px, 2px, 3px, 4px)",
    "mod(5px, 2)",
    "rem(5, 2)",
    "sign(1px)",
    "abs(1)",
    "round(1px, 2px)",
    "round(up, 10px, 3px)",
    "round(to-zero, 1px, 2px)",
    "round(1px)",
    "round(100%, 1px)",
    "-webkit-min(1px, 2px)",
    "min(1px, -webkit-max(1px, 2px))",
    "fit-content(10px)",
    "anchor-size(height)",
    "calc(sin(1) * 1px)",
    `calc(${"(".repeat(64)}1px${")".repeat(64)})`,
  ];
  // Only CSS white space separates math tokens: a no-break space, a vertical
  // tab or a byte-order mark is no separator to a browser.
  for (const code of [160, 11, 65279]) {
    const c = String.fromCharCode(code);
    dropped.push(`calc(1px${c}+${c}2px)`);
  }
  assert.deepEqual(
    [
      ...kept.filter((v) => valueOf("height", v) !== v),
      ...dropped.filter((v) => valueOf("height", v) !== null),
    ],
    [],
  );
  assert.equal(valueOf("min-height", "calc(1px 2px)"), "calc(1px 2px)");
  // Zeros a min-height relieves by, and values that aren't one.
  const zeros = ["0", "+0", "-0", "0px", "-0px", ".0rem", "0.0%", "0e0px"];
  zeros.push("+0e0px", "-0e0px", "0e-5rem", "0.00E+2vh", ".0e1cqmin");
  const nonZeros = ["1e0px", "0.1e1px", "10e-1px", "0e0", "0e0fr", "0e0deg"];
  assert.deepEqual(
    [
      ...zeros.filter((z) => !computesToZero(valueOf("min-height", z))),
      ...nonZeros.filter((z) => computesToZero(valueOf("min-height", z))),
      ...nonZeros.slice(0, 3).filter((z) => !LENGTH.test(z)),
    ],
    [],
  );
  // A math height is read in linear time, however its tokens overlap or
  // its nesting runs, and never throws. A backtracking read blocks the
  // thread it runs on, so no timer there can fire: `valueOf`'s math test
  // (`MATH`, then `mathLength`), rebuilt from source, runs in a worker the
  // main thread can terminate.
  const deep = 50_000;
  const cases = [
    [`calc(${"1".repeat(40)}x)`, false],
    [`calc(1px${" ".repeat(40)}!)`, false],
    [`calc(${"1rem(".repeat(40)}!)`, false],
    [`calc(${"1e+2".repeat(40)}!)`, false],
    [`calc(${"(".repeat(deep)}1px${")".repeat(deep)})`, false],
    [`calc(${"1px + ".repeat(deep)}1px)`, true],
    [`calc(${"1px + ".repeat(deep)}2)`, false],
    [`min(${"1px,".repeat(deep)}1px)`, true],
  ];
  const values = cases.map(([v]) => v);
  const results = await watched(
    new Worker(
      [
        'const { parentPort, workerData: d } = require("node:worker_threads");',
        "const read = (0, eval)(`(${d.reader})`);",
        "const re = new RegExp(d.source, d.flags);",
        "const math = new RegExp(d.mathSource, d.mathFlags);",
        "for (const v of d.values) {",
        "  parentPort.postMessage(math.test(v) && read(v, re, d.cap));",
        "}",
      ].join("\n"),
      {
        eval: true,
        workerData: {
          reader: mathLength.toString(),
          source: MATH_TOKENS.source,
          flags: MATH_TOKENS.flags,
          mathSource: MATH.source,
          mathFlags: MATH.flags,
          cap: MATH_DEPTH,
          values,
        },
      },
    ),
    values.length,
    10_000,
    (got) =>
      `the math read ran 10 s on ${JSON.stringify(values[got.length]).slice(0, 80)}: not linear`,
  );
  assert.deepEqual(
    results,
    cases.map(([, want]) => want),
  );
});

test("F38: a conditional token that can make a merge drop any token adds worlds", {
  skip: scanSkip,
}, () => {
  const CLSX = 'import { clsx } from "clsx";\n';
  const one = (e, head = CN) => head + host(`<div className={${e}}>b</div>`);
  const forward = (caller, root, head = CN) =>
    head +
    host(
      `<Pane className={${caller}} />`,
      `function Pane({ className }: { className?: string }) {\n  return <div className={${root}}>pane</div>;\n}`,
    );
  // `overflow-visible/50` emits no rule but drops `overflow-y-auto`, and
  // `line-clamp-1.5`, where it renders, drops `overflow-visible/50`.
  const drop = '"overflow-visible/50", open && "line-clamp-1.5"';
  const both = '"overflow-visible/50 line-clamp-1.5"';
  const eleven = Array.from(
    { length: 11 },
    (_, i) => `f${i + 1} && "p-4"`,
  ).join(", ");
  assert.deepEqual(
    verdicts([
      [
        one(
          'cn("h-full overflow-y-auto overflow-visible/50", open && "line-clamp-1.5")',
        ),
        "fails",
      ],
      [one(`cn("h-full overflow-y-auto", ${both})`), "passes"],
      [one(`cn("h-full overflow-y-auto", cn(${drop}))`), "fails"],
      [one(`cn("h-full overflow-y-auto", cn(${both}))`), "passes"],
      [
        forward(`cn(${drop})`, 'cn("h-full overflow-y-auto", className)'),
        "fails",
      ],
      [
        forward(`cn(${both})`, 'cn("h-full overflow-y-auto", className)'),
        "passes",
      ],
      [forward(`cn(${drop})`, 'cn("h-full min-h-0", className)'), "passes"],
      // A box's own list feeds no merge, so a drop of a token that matters
      // to nothing adds no world.
      [one(`clsx("p-2", ${eleven})`, CLSX), "passes"],
      // A clsx between two merges keeps the inner merge's worlds.
      [
        one(`cn("h-full overflow-y-auto", clsx(cn(${drop})))`, CN + CLSX),
        "fails",
      ],
      [
        one(`cn("h-full overflow-y-auto", clsx(cn(${both})))`, CN + CLSX),
        "passes",
      ],
      [one(`cn("h-full min-h-0", clsx(cn(${drop})))`, CN + CLSX), "passes"],
      [
        forward(
          `clsx(cn(${drop}))`,
          'cn("h-full overflow-y-auto", className)',
          CN + CLSX,
        ),
        "fails",
      ],
      [
        forward(
          `clsx(cn(${both}))`,
          'cn("h-full overflow-y-auto", className)',
          CN + CLSX,
        ),
        "passes",
      ],
      [
        one(`cn("h-full overflow-y-auto", clsx(clsx(cn(${drop}))))`, CN + CLSX),
        "fails",
      ],
    ]),
    [],
  );
  // Eleven merge-only conditions in a list that feeds a merged one still
  // refuse.
  for (const text of [
    forward(`cn("p-2", ${eleven})`, 'cn("h-full min-h-0", className)'),
    one(`cn("h-full min-h-0", clsx(cn("p-2", ${eleven})))`, CN + CLSX),
  ]) {
    assert.throws(
      () => check(text),
      (e) =>
        e instanceof ScanError && /more than 10 conditions/.test(e.message),
    );
  }
});

test("F39: the stylesheet package lookup ends at every root", () => {
  // Every probed path in order; `at` is the one package.json that exists.
  const walk = (base, parentOf, at = null) => {
    const probes = [];
    const dir = packageDir(
      "x",
      base,
      (p) => {
        if (probes.push(p) > 64) throw new Error(`no end from ${base}`);
        return p === at;
      },
      parentOf,
    );
    return [dir, probes];
  };
  const pkg = (dir) => `${dir}/node_modules/x/package.json`;
  // An explicit flavour's walk, which stays absolute and never doubles a
  // `/`.
  const flavoured = (base, parentOf, at, want) => {
    const got = walk(base, parentOf, at);
    assert.deepEqual(got, want);
    for (const p of got[1])
      assert.ok(
        /^(?:\/|[A-Z]:\/)/.test(p) &&
          !p.startsWith("//node_modules") &&
          !p.includes("///"),
        p,
      );
  };
  // A miss probes the root too: `/`, a drive's `C:/`, a share's
  // `//srv/share/`.
  const posixMiss = ["/home/u/repo/src", "/home/u/repo", "/home/u", "/home", ""]
    .map(pkg);
  const driveMiss = ["C:/u/repo/src", "C:/u/repo", "C:/u", "C:"].map(pkg);
  const shareMiss = ["//srv/share/repo", "//srv/share"].map(pkg);
  const POSIX = ["/home/u/repo/src", posix.dirname, posixMiss];
  const DRIVE = ["C:/u/repo/src", win32.dirname, driveMiss];
  const SHARE = ["//srv/share/repo", win32.dirname, shareMiss];
  for (const [base, parentOf, miss] of [POSIX, DRIVE, SHARE])
    flavoured(base, parentOf, null, [null, miss]);
  // Each find stops at its own probe.
  for (const [[base, parentOf, miss], at, n] of [
    [POSIX, "/home/u/repo/src", 1],
    [POSIX, "", 5],
    [DRIVE, "C:/u", 3],
    [DRIVE, "C:", 4],
    [SHARE, "//srv/share", 2],
  ])
    flavoured(base, parentOf, pkg(at), [
      `${at}/node_modules/x`,
      miss.slice(0, n),
    ]);
  // The default flavour is the platform's `dirname`.
  assert.deepEqual(walk("C:/u/repo/src"), walk("C:/u/repo/src", dirname));
});

test("F40: a refused class stays refused and the classes beside it read", {
  skip: scanSkip,
}, () => {
  // On the run's own resolver, as a scan compiles: a refused class stays
  // refused for the whole process, so these tokens occur nowhere else.
  const box = (cls) => host(`<div className="${cls}">b</div>`);
  const refused = (text, what) =>
    assert.throws(
      () => check(text),
      (e) =>
        e instanceof ScanError &&
        e.message ===
          `${REL}: Tailwind sets \`${what}\`, a value the scan can't classify`,
    );
  refused(
    box("h-full [min-height:0.0000px] [display:zz-refused]"),
    "display: zz-refused",
  );
  // A class first compiled in the refused build kept its rule.
  passes(box("h-full [min-height:0.0000px]"));
  refused(
    box("[height:100.000%] [position:zz-refused]"),
    "position: zz-refused",
  );
  fails(box("[height:100.000%]"));
  refused(box("h-full [display:zz-refused]"), "display: zz-refused");
  fails(box("h-full"));
  passes(box("h-full min-h-0"));
});

test("F41: a merge callee reads by its import's path and its binding's scope", {
  skip: scanSkip,
}, () => {
  const value = (head, e) => head + host(`<div className={${e}}>b</div>`);
  // The column reads as one only where `cn` merges its object.
  const colObj = (from) =>
    `import { cn } from "${from}";\n` +
    host('<div className="h-full">b</div>').replace(
      'className="flex h-full min-h-0 flex-col"',
      'className={cn("h-full min-h-0", { flex: true, "flex-col": true })}',
    );
  const TW = 'twMerge("h-full min-h-4", "min-h-0")';
  const B = '<div className={cn("h-full min-h-4", "min-h-0")}>b</div>';
  assert.deepEqual(
    verdicts([
      // An `@/` or relative path is normalised, and a spelled extension
      // must name the file the merge is defined in; a package keeps its own.
      [colObj("@/lib/utils"), "fails"],
      [colObj("@/lib/utils.ts"), "fails"],
      [colObj("../../lib/utils.tsx"), "passes"],
      [colObj("@/lib/utils.jsx"), "passes"],
      [colObj("../../lib/utils.js"), "fails"],
      [colObj("@/lib/./utils"), "fails"],
      [value('import { twMerge } from "tailwind-merge.js";\n', TW), "fails"],
      [value('import { twMerge } from "tailwind-merge";\n', TW), "passes"],
      [
        'import { cn } from "@/lib/utils.ts";\n' +
          host('<div className={cn("contents")}><Stub /></div>'),
        "fails",
      ],
      // A binding of the name shadows the merge only inside its own scope.
      [CN + host(B), "passes"],
      [CN + "function other(cn: string) {\n  return cn;\n}\n" + host(B), "passes"],
      [
        CN +
          "const pick = () => {\n  const cn = (a: string) => a;\n  return cn;\n};\n" +
          host(B),
        "passes",
      ],
      [
        CN +
          host(B).replace(
            "  return (",
            "  if (children) {\n    const cn = (a: string) => a;\n    void cn;\n  }\n  return (",
          ),
        "passes",
      ],
      [
        'import * as u from "@/lib/utils";\nfunction other(u: string) {\n  return u;\n}\n' +
          host('<div className={u.cn("h-full min-h-4", "min-h-0")}>b</div>'),
        "passes",
      ],
      [
        CN +
          host(B).replace(
            "export function Host({ children }",
            "export function Host({ children, cn }",
          ),
        "fails",
      ],
      // A `var`, a destructured `catch` name and a function declaration
      // bind past their block (OUT OF SIGHT 18), so a later call is another.
      ...[
        "if (children) { var cn = (a: string) => a; }",
        "try { void 0; } catch ({ cn }) { void cn; }",
        "if (children) { function cn(a: string) { return a; } void cn; }",
      ].map((decl) => [
        CN +
          host('<div className={cn("h-full", "h-auto")}>b</div>').replace(
            "  return (",
            `  ${decl} return (`,
          ),
        "fails",
      ]),
    ]),
    [],
  );
  // The file `MERGE_FILES` names defines the merge.
  assert.match(
    readFileSync(`${ROOT}${MERGE_FILES["src/lib/utils"]}`, "utf8"),
    /^export function cn\(/m,
  );
});

test("F42: a merge call in a test, a template's forward and a `${...}` literal each read whole", {
  skip: scanSkip,
}, () => {
  const value = (head, e) => head + host(`<div className={${e}}>b</div>`);
  const CLSX = 'import clsx from "clsx";\n';
  assert.deepEqual(
    verdicts([
      // A merge call in a `||`/`??` test renders its survivors or nothing,
      // behind one variable; a condition inside it still reads.
      [value(CN, 'cn("h-full", "h-auto") || "p-2"'), "passes"],
      [value(CN, 'cn("h-full min-h-4", "min-h-0") ?? "p-2"'), "passes"],
      [value(CN, 'cn("p-2", cn("h-full", "h-auto") || "p-4")'), "passes"],
      [value(CLSX, 'clsx("h-full min-h-0") || "p-2"'), "passes"],
      [value(CN, 'cn("h-full", open && "min-h-0") || "p-2"'), "fails"],
      [
        value(CN, 'cn("p-2", cn("h-full", open && "min-h-0") || "p-4")'),
        "fails",
      ],
      // A `${...}` that is exactly a forward renders where its template
      // does; in a test, or behind a condition, it stays conditional.
      [paneMount("min-h-0", 'cn("h-full", `${className}`)'), "passes"],
      [paneMount("min-h-0", "`h-full ${className}`"), "passes"],
      [
        paneMount("overflow-x-auto", "`h-full overflow-y-visible ${className}`"),
        "passes",
      ],
      [paneMount("min-h-0", 'cn("h-full", `${(className)}`)'), "passes"],
      [
        paneMount("min-h-0", 'cn("h-full", `${props.className}`)', "props"),
        "passes",
      ],
      [paneMount("absolute", "`size-full! ${className}`"), "passes"],
      [paneMount("p-2", "`h-full ${className}`"), "fails"],
      [paneMount("min-h-0", '`h-full ${className}` || "p-2"'), "fails"],
      [paneMount("min-h-0", 'cn("h-full", open && `${className}`)'), "fails"],
      // A literal a `${...}` renders shares one variable across its tokens.
      [
        host(
          '<div className={`h-full! fixed !overflow-visible ${open ? "not-sr-only! absolute!" : ""}`}>b</div>',
        ),
        "passes",
      ],
      [
        host('<div className={`h-full ${open ? "min-h-0 p-2" : ""}`}>b</div>'),
        "fails",
      ],
    ]),
    [],
  );
});

test("F43: a reference a rigid group's tags read in one function is one condition", {
  skip: scanSkip,
}, () => {
  const HEADER = '      <header className="border-b">title</header>\n';
  const TAG = '<header className="border-b">title</header>';
  const COLUMN = 'className="flex h-full min-h-0 flex-col"';
  const n1 = CN + host('<div className={cn("h-full", open && "min-h-0")}>b</div>');
  const slot = (e) => n1.replace(HEADER, `      {${e}}\n`);
  const header = (e) =>
    n1.replace('<header className="border-b">', `<header className={${e}}>`);
  const TWO =
    'function Pane({ a, className }: { a?: boolean; className?: string }) {\n  const open = useOpen();\n  if (a) return <div className={cn("h-full", open && "hidden", className)}>p</div>;\n  return <div className={cn(!open && "hidden")}>q</div>;\n}';
  assert.deepEqual(
    verdicts([
      // A sibling slot's guard, a sibling's and the host's own conditions.
      [slot(`open && ${TAG}`), "passes"],
      [slot(`!open && ${TAG}`), "fails"],
      // A comma's value is its last operand, whatever the operands before; a
      // type-argument list's comma is no comma expression.
      [slot(`(open && track(), ${TAG})`), "fails"],
      [slot(`open && f<A, B>(${TAG})`), "passes"],
      [
        host('<div className="h-full">b</div>').replace(
          TAG,
          "{ready ? 1 : f<A, B>() && null}",
        ),
        "fails",
      ],
      // `undefined` paints nothing unless the file binds the name.
      [
        host('<div className="h-full">b</div>').replace(
          TAG,
          "{(track(), undefined)}",
        ),
        "passes",
      ],
      [
        `const undefined = "Title";\n${host('<div className="h-full">b</div>').replace(TAG, "{(track(), undefined)}")}`,
        "fails",
      ],
      [
        slot(`(open ? null : null, ${TAG})`).replace(
          'open && "min-h-0"',
          '!open && "min-h-0"',
        ),
        "fails",
      ],
      // A `??` test reads nullish, another condition than a truthy test of
      // the same reference, in a slot's guard and in a className alike.
      [
        (CN + host('{hdr ?? <div className="h-full">b</div>}')).replace(
          '<header className="border-b">',
          '<header className={cn("border-b", hdr && "hidden")}>',
        ),
        "fails",
      ],
      [
        CN +
          host(
            '<div className={cn("h-full", hdr ?? "min-h-0", !hdr && "min-h-0")}>b</div>',
          ),
        "fails",
      ],
      [slot(`open ? ${TAG} : null`), "passes"],
      [slot(`open ? null : ${TAG}`), "fails"],
      [header('cn("border-b", !open && "hidden")'), "passes"],
      [header('cn("border-b", open && "hidden")'), "fails"],
      [
        n1.replace(
          COLUMN,
          'className={cn("flex h-full min-h-0", open && "flex-col")}',
        ),
        "passes",
      ],
      [
        n1.replace(
          COLUMN,
          'className={cn("flex h-full min-h-0", !open && "flex-col")}',
        ),
        "fails",
      ],
      // The guard of the slot the node sits in.
      [
        CN +
          host('{open && <div className="h-full">b</div>}').replace(
            HEADER,
            `      {!open && ${TAG}}\n`,
          ),
        "passes",
      ],
      // An arrow's parameter is another binding, and each mount of a
      // component another instance, so neither correlates.
      [
        slot(
          'rows.map((open) => <header className={cn("border-b", !open && "hidden")}>t</header>)',
        ),
        "fails",
      ],
      [
        CN +
          host("<Pane />", TWO).replace(
            HEADER,
            '      <Pane className="hidden" />\n',
          ),
        "fails",
      ],
    ]),
    [],
  );
  // Eleven shared identities, at most ten in any one className.
  const conds = (row) =>
    Array.from({ length: 10 }, (_, i) => row(i)).join(", ");
  const cap = (
    CN +
    host(
      `<div className={cn("h-full", ${conds((i) => `a${i} && "min-h-${i + 1}"`)})}>b</div>`,
    )
  )
    .replace(COLUMN, 'className={cn("flex h-full min-h-0", b && "flex-col")}')
    .replace(
      '<header className="border-b">',
      `<header className={cn("border-b", ${conds((i) => `a${i} && "hidden"`)})}>`,
    )
    .replace(
      "title</header>\n",
      'title</header>\n      <footer className={cn(b && "hidden")}>f</footer>\n',
    );
  assert.throws(
    () => check(cap),
    (e) =>
      e instanceof ScanError && /shares more than 10 conditions/.test(e.message),
  );
  // A function nested in the tree (a `.map` callback) runs once per item,
  // so a reference read there never correlates across the group.
  const N = '<div className={cn("h-full", !open && "min-h-0")}>b</div>';
  const each = (body) =>
    CN + host(`{rows.map((open) => (<>${body}</>))}`).replace(HEADER, "");
  fails(each(`${N}{!open && <header className="border-b">t</header>}`));
  fails(
    each(`${N}<header className={cn("border-b", open && "hidden")}>t</header>`),
  );
  fails(
    each(
      '{open && <div className="h-full">b</div>}{!open && <header className="border-b">t</header>}',
    ),
  );
});

test("F44: a tag that is `contents` in some worlds is no box in those", {
  skip: scanSkip,
}, () => {
  const HEADER = '      <header className="border-b">title</header>\n';
  const TAG = '<header className="border-b">title</header>';
  const wrapped = (inner, wrap = 'cn(open && "contents")') =>
    CN + host(`<div className={${wrap}}><div className=${inner}>b</div></div>`);
  const sibling = (slot) =>
    (
      CN + host('<div className={cn("h-full", open && "min-h-0")}>b</div>')
    ).replace(
      TAG,
      `<div className={cn("hidden", x && "contents")}>${slot}</div>`,
    );
  assert.deepEqual(
    verdicts([
      // Where the wrapper is `contents`, its child sits in the column.
      [wrapped('"h-full"'), "fails"],
      [wrapped('"h-full min-h-0"'), "passes"],
      [wrapped('"h-full"', 'cn("p-2")'), "passes"],
      [wrapped('"h-full"').replace(HEADER, ""), "passes"],
      [wrapped('{cn("h-full", open && "min-h-0")}'), "passes"],
      // Its own `contents` world is neither rigid nor in flow.
      [
        CN +
          host(
            '<div className={cn("h-full", open ? "contents" : "min-h-0")}>b</div>',
          ),
        "passes",
      ],
      [
        CN + host('<div className={cn("h-full", open && "contents")}>b</div>'),
        "fails",
      ],
      [
        (
          CN + host('<div className={cn("h-full", !open && "min-h-0")}>b</div>')
        ).replace(TAG, '<header className={cn(open && "contents")} />'),
        "passes",
      ],
      // Hidden in its other world, it counts by its promoted children.
      [
        (CN + host('<div className="h-full">b</div>')).replace(
          TAG,
          '<div className={cn("hidden", open && "contents")}><span>t</span></div>',
        ),
        "fails",
      ],
      // A mount's `contents` is its root's (OUT OF SIGHT 10), so the climb
      // stops at a component.
      [
        CN +
          host(
            '<Card className={cn(open && "contents")}><div className="h-full">b</div></Card>',
          ),
        "passes",
      ],
      // As a component root, it and its children are roots.
      [
        CN +
          host(
            "<Pane />",
            'function Pane() {\n  return <div className={cn(open && "contents")}><div className="h-full">p</div></div>;\n}',
          ),
        "fails",
      ],
      // A mounted root's text paints where the root is `contents`.
      ...[
        ['<div className={open ? "contents" : "hidden"}>Title</div>', "fails"],
        ['<div className={open ? "contents" : "hidden"} />', "passes"],
      ].map(([root, want]) => [
        host(
          '<div className="h-full">b</div>',
          `function Label() {\n  const open = useOpen();\n  return ${root};\n}`,
        ).replace(TAG, "<Label />"),
        want,
      ]),
      // A `contents` world still lays out `::before`/`::after` boxes: as a
      // sibling, and beside the children a wrapper promotes (below).
      [wrapped('"h-full"', 'cn(open && "contents", "before:hidden")'), "fails"],
      [
        (CN + host('<div className="h-full">b</div>')).replace(
          TAG,
          '<div className={cn("hidden", open && "contents", "after:block")} />',
        ),
        "fails",
      ],
      // So does one a mount forwards into such a root.
      [
        (
          CN +
          host(
            '<div className="h-full">b</div>',
            'function Pane({ className }: { className?: string }) {\n  return <div className={cn("hidden", open && "contents", className)} />;\n}',
          )
        ).replace(TAG, '<Pane className="after:block" />'),
        "fails",
      ],
      // A sibling's promoted slot reads its guard jointly with the node.
      [sibling("{open && <span>t</span>}"), "passes"],
      [sibling("{!open && <span>t</span>}"), "fails"],
    ]),
    [],
  );
  fails(
    wrapped('"h-full"', 'cn(open && "contents", "before:block")').replace(
      HEADER,
      "",
    ),
  );
  // Only a world that is `contents` and renders the pseudo-element counts it.
  passes(
    wrapped(
      '"h-full"',
      'cn(open && "contents", !open && "before:block")',
    ).replace(HEADER, ""),
  );
  // A pseudo-element a mount forwards into such a root sits beside the child
  // that root promotes.
  fails(
    (
      CN +
      host(
        '<Pane className="before:block" />',
        'function Pane({ className }: { className?: string }) {\n  const open = useOpen();\n  return <div className={cn(open && "contents", className)}><div className="h-full">p</div></div>;\n}',
      )
    ).replace(HEADER, ""),
  );
  // A caller condition only a forwarded pseudo token reads takes both values.
  fails(
    (
      CN +
      host(
        '<div className="h-full">b</div>',
        'function Pane({ className }: { className?: string }) {\n  const open = useOpen();\n  return <div className={cn(open ? "contents" : "hidden", !open && "after:block", className)} />;\n}',
      )
    ).replace(TAG, '<Pane className={on ? cn("") : "before:block"} />'),
    6,
  );
  // A mount cycle counts nothing; a verdict that rested on the cut is read
  // again once the root it was cut at counts.
  const mount = (name, slots) =>
    `function ${name}() {\n  const x = useX();\n  return <div className={x ? "contents" : "hidden"}>${slots}</div>;\n}`;
  passes(
    host(
      '<div className="h-full">b</div>',
      `const again = <C0 />;\n${mount("C0", "{again}")}\nconst c1 = <C0 />;\n${mount("C1", "{c1}{c1}")}`,
    ).replace(TAG, "<C1 />"),
  );
  const twice = check(
    host(
      '<div className="h-full">b</div>',
      [
        "const c1 = <C1 />;",
        "const c2 = <C2 />;",
        mount("C2", "{c1}text"),
        mount("C1", "{c2}"),
        'export function Other() {\n  return (\n    <div className="flex h-full min-h-0 flex-col">\n      <C1 />\n      <div className="h-full">b</div>\n    </div>\n  );\n}',
      ].join("\n"),
    ).replace(TAG, "<C2 />"),
  );
  assert.equal(twice.length, 2, twice.join("\n"));
});

/** The `count` messages `worker` posts, or, once `ms` pass first, a
 *  rejection `late(got)` words (`got` the messages so far): the worker is
 *  terminated either way, and a walk that blocks its own thread never
 *  blocks this one's timer. */
function watched(worker, count, ms, late) {
  return new Promise((resolve, reject) => {
    const got = [];
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error(late(got)));
    }, ms);
    worker.on("message", (r) => {
      got.push(r);
      if (got.length === count) {
        clearTimeout(timer);
        resolve(got);
        worker.terminate();
      }
    });
    worker.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    worker.once("exit", (code) => {
      clearTimeout(timer);
      reject(
        new Error(
          `a watched worker exited ${code} after ${got.length} messages`,
        ),
      );
    });
  });
}

/** A chain of 24 mounts beside a rigid node, each `contents` root holding
 *  the one before it twice; the first root holds `first`. */
const mountChain = (first) => {
  const parts = [
    `const again = <C0 />;\nfunction C0() {\n  const x = useX();\n  return <div className={x ? "contents" : "hidden"}>${first}</div>;\n}`,
  ];
  for (let k = 1; k <= 24; k++) {
    parts.push(
      `const child${k} = <C${k - 1} />;\nfunction C${k}() {\n  const x = useX();\n  return <div className={x ? "contents" : "hidden"}>{child${k}}{child${k}}</div>;\n}`,
    );
  }
  return check(
    host('<div className="h-full">b</div>', parts.join("\n")).replace(
      '<header className="border-b">title</header>',
      "<C24 />",
    ),
  );
};

/** F45's walks, each run by a watchdog worker (`WALK`), returning what the
 *  test asserts. */
const WALKS = {
  // A chain of mounts whose `contents` roots each hold the previous one
  // twice, the first root empty, or holding itself: each root is read once.
  mounts: () => mountChain(""),
  cycle: () => mountChain("{again}"),
  // Short slots before a long tail free of commas, read once per joint
  // world of the ten conditions they share with the rigid node.
  commas: () => {
    const g = Array.from({ length: 10 }, (_, i) => `a${i}`);
    return check(
      CN +
        host(
          `<div className={cn("h-full", ${g.map((a) => `${a} && "flex"`).join(", ")})}>b</div>${`{${g.join(" && ")} && null}`.repeat(100)}`,
          `const tail = "${"x".repeat(10_000_000)}";`,
        ),
    ).length;
  },
  // A flat `||` chain nests as deep as it is long in the AST, which the
  // file's visitors walk without recursion.
  ors: () => {
    const ors = Array.from({ length: 3000 }, (_, k) => `a${k}`).join(" || ");
    return check(
      host('<div className="h-full">b</div>').replace(
        '<header className="border-b">title</header>',
        `{${ors} || <header className="border-b">t</header>}`,
      ),
    ).length;
  },
  // A right-nested ternary chain is split once per level.
  ternary: () => {
    const arms = Array.from(
      { length: 2000 },
      (_, k) => `a${k} ? <i>${k}</i> : `,
    );
    return check(
      host('<div className="h-full">b</div>').replace(
        '<header className="border-b">title</header>',
        `{${arms.join("")}null}`,
      ),
    ).length;
  },
  // A build whose refusals name many compiled classes drops their cached
  // worlds in one pass.
  refusals: () => {
    const R = 32_000;
    const blocks = {};
    for (let i = 0; i < R; i++) blocks[`c${i}`] = `.c${i} { height: auto; }`;
    blocks.b = Object.keys(blocks)
      .map((c) => `.${c} { height: 100% !important; }`)
      .join(" ");
    const seen = new Set();
    const many = resolver({
      build: (c) => {
        for (const x of c) seen.add(x);
        return `@layer utilities { ${[...seen].map((x) => blocks[x]).join(" ")} }`;
      },
    });
    compile(Object.keys(blocks).slice(0, R), many);
    for (let i = 0; i < R; i++) {
      realWorld(
        [
          { tok: `c${i}`, cond: false },
          { tok: `c${(i + 1) % R}`, cond: false },
        ],
        false,
        many,
      );
    }
    let refused = "";
    try {
      compile(["b"], many);
    } catch (err) {
      refused = String(err.message);
    }
    return [refused, many.worlds.size];
  },
};

test("F45: the slot, mount and refusal walks stay polynomial", {
  skip: scanSkip,
}, async () => {
  // An exponential or cubic walk blocks the thread it runs on, so each runs
  // in a worker (this file, imported with `flexWalk`) that this thread
  // terminates past the bound. The bound covers the worker's start (this
  // file's imports and corpus read) and is over 10x the time measured on a
  // quiet machine. The `ors` walk gets the stack of about 1 MB the main
  // thread's corpus scan has (a worker's default is 4 MB), so a recursion
  // too deep for the scan overflows there too.
  const BOUND = 30_000;
  const run = async (walk) =>
    (
      await watched(
        new Worker(new URL(import.meta.url), {
          workerData: { flexWalk: walk },
          execArgv: [],
          resourceLimits: walk === "ors" ? { stackSizeMb: 1 } : {},
        }),
        1,
        BOUND,
        () => `the ${walk} walk exceeded its bound (${BOUND / 1000} s)`,
      )
    )[0];
  const [mounts, cycle, commas, ors, ternary, refusals] = await Promise.all(
    ["mounts", "cycle", "commas", "ors", "ternary", "refusals"].map(run),
  );
  assert.deepEqual(mounts, []);
  assert.deepEqual(cycle, []);
  assert.equal(commas, 1);
  assert.equal(ors, 1);
  assert.equal(ternary, 1);
  assert.match(refusals[0], /sets height under/);
  assert.equal(refusals[1], 0);
});

if (WALK) parentPort.postMessage(WALKS[WALK]());
