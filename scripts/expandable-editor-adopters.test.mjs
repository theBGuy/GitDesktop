// Every `useExpandableEditor(open)` call in src/ (outside src/test/) wires the
// whole hook through its own result: `expand={<result>.editor}` on the
// description field, `<result>.contentClass` (the grown DialogContent),
// `<result>.bodyClass` (the scroll body's flex column in both states: without
// it the expanded textarea collapses to its floor, and a collapsed long draft
// pushes the later fields out of view) and
// `onKeyDown={<result>.composeKeyDown(` on a `<DialogContent` tag (the chord;
// a form-level handler misses the X close). The class call reading `bodyClass`
// takes that read as an argument of its own and also holds the body's
// `min-h-0 flex-1`, its scroller (`DIALOG_SCROLL` or a literal
// `overflow-y-auto`) and `space-y-4`, the gap MarkdownField's boxless fit
// layout restates as its next sibling's margin, each in an argument the call
// applies in every state (the read itself, a plain string or `DIALOG_SCROLL`,
// never inside a `?:`, `&&` or other expression). The tag passing the editor
// also carries `longForm` (bare or `={true}`), and every element between the
// body and that tag is a `form.AppField` (the one wrapper all ten adopters
// use; it renders no box), so the fit field stays a direct flex item of the
// body; a fragment, an unreadable `<` or a tag left unclosed on the way is a
// problem. Bindings are read from each call, so a dialog may name its result
// anything. ADOPTERS is the closed roster, counted in calls per file: a dialog
// that drops the toggle, or a new one, fails until the list follows. A
// FORWARDERS file passes its own `expand` on and must spell `expand={expand}`
// on its `<MarkdownEditor` tag; the placement rules skip it, since it is the
// field itself and its inner layout belongs to its own component tests.
// PLAIN_TEXT_ADOPTERS is the second roster: dialogs whose field is a plain text
// box. Every rule but the field placement holds for them too, except that their
// hook call may pass one more identifier (whether an editor shows right now);
// in place of the placement they render `<SearchableTextarea`, capped by
// `MERGE_MESSAGE_MAX_H`, and no Markdown field.
// The guard targets accidental omissions, read on masked source (comments,
// strings and JSX text blanked), and fails closed: a call whose result isn't a
// plain `const` or whose argument isn't `open`, two results sharing a name in
// one file, a result used other than through one of its members, an `.editor`
// read anywhere but `expand={…}`, an `expand={…}` that isn't a result's editor,
// any mention of the hook but a plain call or a plain named import, an import
// of the hook's module (any extension) other than by name, a file holding more
// than one `bodyClass` read or editor field (no adopter hosts two dialogs, so
// the placement rules don't pair them), unreadable bytes and an empty corpus
// are problems, never skips. It is a source pin, not a parser: a shape beyond
// these rules goes under "Not pinned" below rather than into a new rule.
// Not pinned: whether `contentClass` lands on the right element (any member
// read counts), what `DIALOG_SCROLL` and the field's fit layout resolve to
// (their component tests own those), whether `open` is the dialog's open
// state, a renamed prop inside a tag, an adopter that drops the handler it
// wraps (`composeKeyDown()` with no argument), a conditional around the whole
// class expression (`expanded ? cn(…) : "…"`), a later class argument that
// overrides the scroller (`overflow-y-hidden` after `DIALOG_SCROLL`: cn's
// merge order isn't modelled), a second `bodyClass` read spelled through
// optional chaining (`expand?.bodyClass`), a fixture's uniqueness anchor
// broken by a repeated class elsewhere in the file, and deliberate evasion
// such as a later `{...{ expand: undefined }}` or `{...{ longForm: false }}`
// spread.
// Each dialog's own keyboard tests own its existing handler.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CLOSE,
  escapeRe,
  lineOf,
  literalStrings,
  loadCorpus,
  maskNonCode,
  matchBrace,
  OPEN,
  srcEntries,
  tagEnd,
} from "./lib/ts-mask.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Hook calls per file. */
const ADOPTERS = {
  "src/features/conversations/EditTitleBodyDialog.tsx": 1,
  "src/features/discussions/CreateDiscussionDialog.tsx": 1,
  "src/features/issues/CreateIssueDialog.tsx": 1,
  "src/features/issues/CreateJiraIssueDialog.tsx": 1,
  "src/features/issues/CreateLocalIssueDialog.tsx": 1,
  "src/features/projects/BoardAddDialogs.tsx": 1,
  "src/features/projects/BoardDraftEditDialog.tsx": 1,
  "src/features/projects/ProjectStatusStrip.tsx": 1,
  "src/features/pulls/CreateLocalPrDialog.tsx": 1,
  "src/features/pulls/CreatePrDialog.tsx": 1,
};

/** Hook calls per file whose field is a plain text box, not a Markdown field. */
const PLAIN_TEXT_ADOPTERS = {
  "src/features/pulls/MergePrDialog.tsx": 1,
};

/** Files that pass an `expand` prop of their own on, with the reason; each
 *  must spell `expand={expand}` on a `<MarkdownEditor` tag. */
const FORWARDERS = new Map([
  [
    "src/components/form/fields.tsx",
    "MarkdownField hands its own expand prop to MarkdownEditor",
  ],
]);

/** The `[start, end)` ranges of every `<name` opening tag in `masked`. */
function tagsNamed(masked, name) {
  const ranges = [];
  for (const m of masked.matchAll(new RegExp(`<${name}(?![\\w.$-])`, "g"))) {
    const end = tagEnd(masked, m.index);
    if (end !== -1) ranges.push([m.index, end + 1]);
  }
  return ranges;
}

const HOOK = "useExpandableEditor";
const HOOK_FILE = "src/components/use-expandable-editor.ts";
const MEMBERS = ["editor", "contentClass", "bodyClass", "composeKeyDown"];
const READABLE_MEMBERS = new Set([...MEMBERS, "expanded"]);
const IDENT = "[A-Za-z_$][\\w$]*";
// The module's specifier, read on raw text: masking blanks strings.
const MODULE_RE =
  /(["'])(?:@\/components\/|\.{1,2}\/)[^"']*use-expandable-editor(?:\.[cm]?[jt]sx?)?\1/g;
// `open`, alone or with one more identifier.
const PLAIN_ARGUMENTS = new RegExp(
  `^\\s*\\(\\s*open\\s*(?:,\\s*${IDENT}\\s*)?\\)`,
);
// An `expand=` attribute, never the tail of another name (`data-expand=`).
const EXPAND_ATTR = "(?<![\\w$.-])expand=";

/** The problems in `files` ([rel, text] pairs) and each file's hook calls
 *  whose editor reaches an `expand`. */
function scan(files) {
  const problems = [];
  const calls = {};
  let scanned = 0;
  for (const [rel, text] of files) {
    scanned++;
    if (!/expand/i.test(text)) continue;
    const masked = maskNonCode(text, rel.endsWith(".tsx"));
    const at = (i) => `${rel}:${lineOf(text, i)}`;
    // Every import or re-export of the module names the hook in braces.
    for (const m of text.matchAll(MODULE_RE)) {
      const head = /\bimport\s*(?:type\s*)?\{[^}]*\}\s*from\s*$/.exec(
        masked.slice(0, m.index),
      );
      if (head === null) {
        problems.push(
          `${at(m.index)}: the hook's module isn't imported by name`,
        );
        continue;
      }
      if (new RegExp(`\\b${HOOK}\\s+as\\b`).test(head[0]))
        problems.push(`${at(m.index)}: ${HOOK} is imported under an alias`);
    }
    const importSpans = [
      ...masked.matchAll(/\bimport\s*(?:type\s*)?\{[^}]*\}\s*from\b/g),
    ].map((m) => [m.index, m.index + m[0].length]);
    const bindings = [];
    for (const m of masked.matchAll(
      new RegExp(`(?<![\\w$.])${HOOK}\\b`, "g"),
    )) {
      if (importSpans.some(([from, to]) => m.index >= from && m.index < to))
        continue;
      if (!/^\s*\(/.test(masked.slice(m.index + HOOK.length))) {
        problems.push(`${at(m.index)}: ${HOOK} used other than as a call`);
        continue;
      }
      const bound = new RegExp(`\\bconst\\s+(${IDENT})\\s*=\\s*$`).exec(
        masked.slice(0, m.index),
      );
      if (bound === null) {
        problems.push(
          `${at(m.index)}: ${HOOK}'s result isn't bound to a plain const`,
        );
        continue;
      }
      const args = Object.hasOwn(PLAIN_TEXT_ADOPTERS, rel)
        ? PLAIN_ARGUMENTS
        : /^\s*\(\s*open\s*\)/;
      if (!args.test(masked.slice(m.index + HOOK.length)))
        problems.push(`${at(m.index)}: ${HOOK}'s argument isn't \`open\``);
      // The declared name's own offset, so the reference scan skips it.
      const declared =
        bound.index +
        bound[0].search(
          new RegExp(`(?<![\\w$])${escapeRe(bound[1])}(?![\\w$])`),
        );
      bindings.push([bound[1], m.index, declared]);
    }
    // A member call (`x.useExpandableEditor(`) is a namespaced use.
    for (const m of masked.matchAll(new RegExp(`\\.\\s*${HOOK}\\b`, "g")))
      problems.push(`${at(m.index)}: ${HOOK} used through a namespace`);
    const names = new Set();
    for (const [name, index] of bindings) {
      if (names.has(name))
        problems.push(
          `${at(index)}: a second ${HOOK} result named ${name}; uses can't be told apart`,
        );
      names.add(name);
    }
    // Each `expand={…}` must be a hook result's editor, except where a field
    // component forwards its own prop.
    if (FORWARDERS.has(rel)) {
      const forwards = tagsNamed(masked, "MarkdownEditor").some(([from, to]) =>
        new RegExp(`${EXPAND_ATTR}\\{\\s*expand\\s*\\}`).test(
          masked.slice(from, to),
        ),
      );
      if (!forwards)
        problems.push(`${rel}: MarkdownEditor isn't handed expand={expand}`);
    }
    for (const m of FORWARDERS.has(rel)
      ? []
      : masked.matchAll(new RegExp(`${EXPAND_ATTR}\\{`, "g"))) {
      const value = new RegExp(`^\\{\\s*(${IDENT})\\.editor\\s*\\}`).exec(
        masked.slice(m.index + "expand=".length),
      );
      if (value === null || !names.has(value[1]))
        problems.push(`${at(m.index)}: expand isn't a ${HOOK} result's editor`);
    }
    for (const [name, index, declared] of bindings) {
      const x = escapeRe(name);
      // Every reference reads one of the result's members.
      for (const m of masked.matchAll(new RegExp(`(?<![\\w$.])${x}\\b`, "g"))) {
        if (m.index === declared) continue;
        // An attribute name or object key of the same spelling is no reference.
        const after = masked.slice(m.index + name.length);
        const before = masked.slice(0, m.index).trimEnd().at(-1);
        if (/^\s*=\{/.test(after)) continue;
        if (/^\s*:/.test(after) && (before === "{" || before === ",")) continue;
        const member = new RegExp(`^\\s*\\??\\.\\s*(${IDENT})`).exec(
          masked.slice(m.index + name.length),
        );
        if (member === null || !READABLE_MEMBERS.has(member[1]))
          problems.push(`${at(m.index)}: ${name} used other than by a member`);
      }
      const count = (re) => [...masked.matchAll(re)].length;
      const editorReads = count(
        new RegExp(`\\b${x}\\s*\\??\\.\\s*editor\\b`, "g"),
      );
      const passed = count(
        new RegExp(`${EXPAND_ATTR}\\{\\s*${x}\\.editor\\s*\\}`, "g"),
      );
      if (editorReads !== passed)
        problems.push(
          `${at(index)}: ${name}.editor is read outside expand={…}`,
        );
      if (passed === 0) {
        problems.push(`${at(index)}: ${name}.editor is never passed as expand`);
        continue;
      }
      calls[rel] = (calls[rel] ?? 0) + 1;
      const onContent = new RegExp(
        `(?<![\\w$.-])onKeyDown=\\{\\s*${x}\\.composeKeyDown\\(`,
      );
      const wiring = [
        ["contentClass", new RegExp(`\\b${x}\\.contentClass\\b`).test(masked)],
        ["bodyClass", new RegExp(`\\b${x}\\.bodyClass\\b`).test(masked)],
        [
          "composeKeyDown",
          tagsNamed(masked, "DialogContent").some(([from, to]) =>
            onContent.test(masked.slice(from, to)),
          ),
        ],
      ];
      for (const [member, wired] of wiring)
        if (!wired)
          problems.push(`${at(index)}: ${name}.${member} isn't wired`);
    }
  }
  if (scanned === 0) problems.push("no files scanned");
  return { problems, calls };
}

/** The classes every adopter's scroll body carries beside `bodyClass`. */
const BODY_CLASSES = ["space-y-4", "min-h-0", "flex-1"];

/** Index of the innermost `(` enclosing `index` in masked text, or -1. */
function enclosingParen(masked, index) {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (CLOSE.has(masked[i])) depth++;
    else if (OPEN.has(masked[i])) {
      if (depth === 0) return masked[i] === "(" ? i : -1;
      depth--;
    }
  }
  return -1;
}

/** The `[from, to)` ranges of the depth-0 arguments of the call whose
 *  parentheses sit at `open` and `close` in masked text. */
function callArgs(masked, open, close) {
  const args = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open + 1; i < close; i++) {
    if (OPEN.has(masked[i])) depth++;
    else if (CLOSE.has(masked[i])) depth--;
    else if (masked[i] === "," && depth === 0) {
      args.push([from, i]);
      from = i + 1;
    }
  }
  args.push([from, close]);
  return args.filter(([a, b]) => masked.slice(a, b).trim() !== "");
}

// An argument the class call applies in every state: one plain string, an
// interpolation-free template, or the DIALOG_SCROLL constant.
const UNCONDITIONAL_ARG = /^\s*(?:"\s*"|'\s*'|`[^`$]*`|DIALOG_SCROLL)\s*$/;

/** The `<result>.bodyClass` reads in `masked`, as `[name, index]` pairs. */
function bodyClassReads(masked) {
  const names = [
    ...masked.matchAll(
      new RegExp(`\\bconst\\s+(${IDENT})\\s*=\\s*${HOOK}\\s*\\(`, "g"),
    ),
  ].map((m) => m[1]);
  return names.flatMap((name) =>
    [
      ...masked.matchAll(
        new RegExp(`(?<![\\w$.])${escapeRe(name)}\\s*\\.\\s*bodyClass\\b`, "g"),
      ),
    ].map((m) => [name, m.index]),
  );
}

/** The problems with the class call around each `<result>.bodyClass` read in
 *  `files`: it must hold BODY_CLASSES and a scroller in arguments it applies
 *  unconditionally (UNCONDITIONAL_ARG). */
function bodyClassProblems(files) {
  const problems = [];
  for (const [rel, text] of files) {
    const masked = maskNonCode(text, rel.endsWith(".tsx"));
    const at = (i) => `${rel}:${lineOf(text, i)}`;
    const reads = bodyClassReads(masked);
    for (const [name, index] of reads) {
      const open = enclosingParen(masked, index);
      const close = open === -1 ? -1 : matchBrace(masked, open);
      if (close === -1) {
        problems.push(`${at(index)}: bodyClass isn't read inside a call`);
        continue;
      }
      const own = callArgs(masked, open, close).find(
        ([a, b]) => index >= a && index < b,
      );
      const plain = new RegExp(
        `^\\s*${escapeRe(name)}\\s*\\.\\s*bodyClass\\s*$`,
      );
      if (own === undefined || !plain.test(masked.slice(own[0], own[1])))
        problems.push(`${at(index)}: bodyClass isn't applied unconditionally`);
      const tokens = (ranges) =>
        new Set(
          ranges.flatMap(([a, b]) =>
            literalStrings(text, masked, a, b).flatMap((s) => s.split(/\s+/)),
          ),
        );
      const args = callArgs(masked, open, close);
      const fixed = args.filter(([a, b]) =>
        UNCONDITIONAL_ARG.test(masked.slice(a, b)),
      );
      const all = tokens(args);
      const always = tokens(fixed);
      const where = (has, hasAlways, what) => {
        if (!has) problems.push(`${at(index)}: the scroll body lacks ${what}`);
        else if (!hasAlways)
          problems.push(
            `${at(index)}: the scroll body's ${what} isn't applied unconditionally`,
          );
      };
      for (const cls of BODY_CLASSES) where(all.has(cls), always.has(cls), cls);
      const scrollerIn = (ranges, classes) =>
        classes.has("overflow-y-auto") ||
        ranges.some(([a, b]) =>
          /(?<![\w$.])DIALOG_SCROLL(?![\w$])/.test(masked.slice(a, b)),
        );
      if (!scrollerIn(args, all))
        problems.push(`${at(index)}: the scroll body has no scroller`);
      else where(true, scrollerIn(fixed, always), "scroller");
    }
    if (reads.length === 0) problems.push(`${rel}: no bodyClass read`);
  }
  if (files.length === 0) problems.push("no files scanned");
  return problems;
}

/** Elements the description field may sit inside between the scroll body and
 *  itself: the form's field render-prop host, which renders no box. */
const FIELD_WRAPPERS = new Set(["form.AppField"]);

/** Start of the innermost JSX opening tag in masked text whose attributes
 *  hold `index`, or -1. */
function openingTagAround(masked, index) {
  const starts = [...masked.slice(0, index).matchAll(/<[A-Za-z][\w.]*/g)];
  for (let k = starts.length - 1; k >= 0; k--)
    if (tagEnd(masked, starts[k].index) > index) return starts[k].index;
  return -1;
}

/** The problems with each adopter's description field in `files`: the tag
 *  carrying `expand={<result>.editor}` also carries `longForm` (bare or
 *  `={true}`), and every element enclosing it inside the element whose class
 *  call reads `<result>.bodyClass` is a FIELD_WRAPPERS member, so the field
 *  stays a direct flex item of the body. Shapes it can't walk are problems. */
function fieldPlacementProblems(files) {
  const problems = [];
  for (const [rel, text] of files) {
    const masked = maskNonCode(text, rel.endsWith(".tsx"));
    const at = (i) => `${rel}:${lineOf(text, i)}`;
    const reads = bodyClassReads(masked);
    let fields = 0;
    for (const [name, read] of reads) {
      const editors = [
        ...masked.matchAll(
          new RegExp(
            `${EXPAND_ATTR}\\{\\s*${escapeRe(name)}\\.editor\\s*\\}`,
            "g",
          ),
        ),
      ];
      if (editors.length !== 1 || reads.length !== 1) {
        problems.push(
          `${at(read)}: can't pair ${name}.bodyClass with one expand={${name}.editor} field`,
        );
        continue;
      }
      const expandAt = editors[0].index;
      fields++;
      const field = openingTagAround(masked, expandAt);
      const body = openingTagAround(masked, read);
      if (field === -1 || body === -1) {
        problems.push(
          `${at(expandAt)}: the field or scroll body tag isn't readable`,
        );
        continue;
      }
      // Attributes at brace depth 0, so a prop inside a value doesn't count.
      const fieldEnd = tagEnd(masked, field);
      let depth = 0;
      let attrs = "";
      for (let i = field; i < fieldEnd; i++) {
        const c = masked[i];
        if (c === "{") depth++;
        else if (c === "}") depth--;
        attrs += depth === 0 && c !== "}" ? c : " ";
      }
      const flag = /(?<![\w$.-])longForm(?![\w$-])/.exec(attrs);
      if (
        flag === null ||
        !/^longForm(?:\s*=\s*\{\s*true\s*\}|(?!\s*=))/.test(
          masked.slice(field + flag.index),
        )
      )
        problems.push(
          `${at(expandAt)}: the expand field doesn't carry longForm`,
        );
      const bodyEnd = tagEnd(masked, body);
      if (masked[bodyEnd - 1] === "/" || field < bodyEnd) {
        problems.push(
          `${at(expandAt)}: the field isn't inside the scroll body`,
        );
        continue;
      }
      // Walk the children from the body's opening tag to the field's.
      const stack = [];
      const re = /<(\/?)([A-Za-z][\w.]*)?/g;
      re.lastIndex = bodyEnd;
      let broken = null;
      for (let m = re.exec(masked); m && m.index < field; m = re.exec(masked)) {
        const [, closing, tag] = m;
        const next = masked[m.index + m[0].length];
        if (tag === undefined) {
          // A fragment, or a `<` this walk can't place.
          if (next !== ">") {
            broken = "an unreadable `<`";
            break;
          }
          if (closing) stack.pop();
          else stack.push("<>");
          continue;
        }
        if (closing) {
          if (stack.length === 0) {
            broken = "the scroll body closing before it";
            break;
          }
          if (stack.pop() !== tag) {
            broken = `a </${tag}> that closes nothing open`;
            break;
          }
          continue;
        }
        const end = tagEnd(masked, m.index);
        if (end === -1 || end > field) {
          broken = `<${tag}>'s attributes`;
          break;
        }
        if (masked[end - 1] !== "/") stack.push(tag);
        re.lastIndex = end + 1;
      }
      if (broken !== null) {
        problems.push(`${at(expandAt)}: the walk to the field met ${broken}`);
        continue;
      }
      for (const tag of stack)
        if (!FIELD_WRAPPERS.has(tag))
          problems.push(
            `${at(expandAt)}: the field sits inside <${tag}>, not directly in the scroll body`,
          );
    }
    if (fields === 0) problems.push(`${rel}: no expand field read`);
  }
  if (files.length === 0) problems.push("no files scanned");
  return problems;
}

/** The problems with each plain-text adopter in `files`: it renders no Markdown
 *  field, renders `<SearchableTextarea` and reads its height cap from
 *  `MERGE_MESSAGE_MAX_H` (an import alone is no read). */
function plainFieldProblems(files) {
  const problems = [];
  for (const [rel, text] of files) {
    const masked = maskNonCode(text, rel.endsWith(".tsx"));
    if (/<(?:[\w$]+\.)*Markdown(?:Field|Editor)(?![\w$-])/.test(masked))
      problems.push(`${rel}: a plain-text adopter renders a Markdown field`);
    if (tagsNamed(masked, "SearchableTextarea").length === 0)
      problems.push(`${rel}: no <SearchableTextarea`);
    if (!/(?<![\w$.])MERGE_MESSAGE_MAX_H\s*\[/.test(masked))
      problems.push(`${rel}: no MERGE_MESSAGE_MAX_H cap`);
  }
  if (files.length === 0) problems.push("no files scanned");
  return problems;
}

const corpus = () =>
  loadCorpus(
    srcEntries(
      ROOT,
      (rel) => rel !== HOOK_FILE && !rel.startsWith("src/test/"),
    ),
  );

const real = (rel) => [
  rel,
  readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  ),
];

const EDIT = "src/features/conversations/EditTitleBodyDialog.tsx";
/** The real dialog's binding name, so a valid rename keeps the controls. */
const NAME = new RegExp(`\\bconst\\s+(${IDENT})\\s*=\\s*${HOOK}\\(`).exec(
  real(EDIT)[1],
)?.[1];

/** The dialog's text with `from` replaced by `to` (exactly once); `$` in
 *  either stands for the binding name. */
function mutant(from, to) {
  const [rel, text] = real(EDIT);
  const a = from.replaceAll("$", NAME);
  assert.equal(text.split(a).length, 2, `${rel}: anchor not unique: ${a}`);
  return [rel, text.replace(a, () => to.replaceAll("$", NAME))];
}

test("the dialog's binding name was read", () => {
  assert.equal(typeof NAME, "string");
});

test("every call passing the expand editor wires the whole hook", () => {
  const { problems, calls } = scan(corpus());
  assert.deepEqual(problems, []);
  assert.deepEqual(calls, { ...ADOPTERS, ...PLAIN_TEXT_ADOPTERS });
  const both = Object.keys(ADOPTERS).filter((rel) =>
    Object.hasOwn(PLAIN_TEXT_ADOPTERS, rel),
  );
  assert.deepEqual(both, []);
});

test("every adopter's scroll body spaces its fields with space-y-4", () => {
  const files = Object.keys({ ...ADOPTERS, ...PLAIN_TEXT_ADOPTERS }).map(real);
  assert.deepEqual(bodyClassProblems(files), []);
});

test("mutation: an adopter body spaced other than space-y-4 fails", () => {
  const { problems, calls } = scan([mutant("space-y-4", "space-y-3")]);
  assert.deepEqual(problems, []);
  assert.deepEqual(calls, { [EDIT]: 1 });
  const found = bodyClassProblems([mutant("space-y-4", "space-y-3")]);
  assert.equal(found.length, 1, found.join("\n"));
  assert.match(
    found[0],
    new RegExp(`^${escapeRe(EDIT)}:\\d+: the scroll body lacks space-y-4$`),
  );
});

test("mutation: a body class only in a comment, or without a scroller, fails", () => {
  const commented = bodyClassProblems([
    mutant('"min-h-0 flex-1 space-y-4",', '/* "min-h-0 flex-1 space-y-4", */'),
  ]);
  assert.deepEqual(
    commented.map((p) => p.replace(/^[^:]+:\d+: /, "")),
    [
      "the scroll body lacks space-y-4",
      "the scroll body lacks min-h-0",
      "the scroll body lacks flex-1",
    ],
  );
  const unscrolled = bodyClassProblems([
    mutant('DIALOG_SCROLL,\n                "min', '"min'),
  ]);
  assert.equal(unscrolled.length, 1, unscrolled.join("\n"));
  assert.match(unscrolled[0], /the scroll body has no scroller$/);
  assert.deepEqual(bodyClassProblems([]), ["no files scanned"]);
});

test("every adopter's description field is longForm and a direct body item", () => {
  const files = Object.keys(ADOPTERS).map(real);
  assert.deepEqual(fieldPlacementProblems(files), []);
  assert.deepEqual(fieldPlacementProblems([]), ["no files scanned"]);
});

test("every plain-text adopter draws the capped searchable box", () => {
  const files = Object.keys(PLAIN_TEXT_ADOPTERS).map(real);
  assert.deepEqual(plainFieldProblems(files), []);
  assert.deepEqual(plainFieldProblems([]), ["no files scanned"]);
});

const PR = "src/features/pulls/CreatePrDialog.tsx";

/** `rel`'s text with `from` replaced by `to`, `from` occurring exactly once. */
function edited(rel, from, to) {
  const [, text] = real(rel);
  assert.equal(
    text.split(from).length,
    2,
    `${rel}: anchor not unique: ${from}`,
  );
  return [rel, text.replace(from, () => to)];
}

/** The problems with their `path:line: ` lead dropped. */
const bare = (problems) => problems.map((p) => p.replace(/^[^:]+:\d+: /, ""));

/** CreatePrDialog with its description field's `longForm` attribute, in any
 *  of its spellings and wherever it sits in the opening tag that holds the
 *  field's `expand={….editor}`, replaced in place by `to` (empty drops it). */
function prLongForm(to) {
  const [, text] = real(PR);
  const masked = maskNonCode(text, true);
  const anchors = [...masked.matchAll(/\bexpand=\{\w+\.editor\}/g)];
  assert.equal(anchors.length, 1, `${PR}: anchor not unique: expand=`);
  const open = openingTagAround(masked, anchors[0].index);
  assert.notEqual(open, -1, `${PR}: the field tag isn't readable`);
  // The tag's attributes at brace depth 0, as fieldPlacementProblems reads
  // them, so a longForm inside a prop's value is never the one replaced.
  let depth = 0;
  let attrs = "";
  for (let i = open; i < tagEnd(masked, open); i++) {
    const c = masked[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    attrs += depth === 0 && c !== "}" ? c : " ";
  }
  const names = [...attrs.matchAll(/(?<=\s)longForm(?![\w$-])/g)];
  assert.equal(names.length, 1, `${PR}: no single longForm in the field tag`);
  const at = open + names[0].index;
  const [spelled] = /^longForm(?:=\{(?:true|false)\})?/.exec(text.slice(at));
  return [PR, `${text.slice(0, at)}${to}${text.slice(at + spelled.length)}`];
}

test("mutation: an expand field without longForm fails", () => {
  const dropped = prLongForm("");
  assert.deepEqual(bare(fieldPlacementProblems([dropped])), [
    "the expand field doesn't carry longForm",
  ]);
  const off = prLongForm("longForm={false}");
  assert.deepEqual(bare(fieldPlacementProblems([off])), [
    "the expand field doesn't carry longForm",
  ]);
  const on = prLongForm("longForm={true}");
  assert.deepEqual(fieldPlacementProblems([on]), []);
  // A longForm inside another prop's value is not the field's.
  const nested = prLongForm("hint={<X longForm />}");
  assert.deepEqual(bare(fieldPlacementProblems([nested])), [
    "the expand field doesn't carry longForm",
  ]);
});

test("mutation: a description field wrapped in a div fails", () => {
  const [, text] = real(PR);
  const from = text.indexOf('<form.AppField name="body">');
  const to = text.indexOf("</form.AppField>", from) + "</form.AppField>".length;
  assert.ok(from > 0 && to > from);
  const around = (open, close) => [
    PR,
    `${text.slice(0, from)}${open}${text.slice(from, to)}${close}${text.slice(to)}`,
  ];
  const wrapped = around("<div ref={attachTitle}>", "</div>");
  assert.deepEqual(bare(fieldPlacementProblems([wrapped])), [
    "the field sits inside <div>, not directly in the scroll body",
  ]);
  assert.deepEqual(bare(fieldPlacementProblems([around("<>", "</>")])), [
    "the field sits inside <<>>, not directly in the scroll body",
  ]);
  // The field moved after the body closes.
  const outside = edited(
    PR,
    '<form.AppField name="body">',
    '</div><div><form.AppField name="body">',
  );
  assert.deepEqual(bare(fieldPlacementProblems([outside])), [
    "the walk to the field met the scroll body closing before it",
  ]);
});

test("mutation: a body class applied only under a condition fails", () => {
  const scroll = edited(
    PR,
    'DIALOG_SCROLL,\n              "min-h-0',
    'expand.expanded && DIALOG_SCROLL,\n              "min-h-0',
  );
  assert.deepEqual(bare(bodyClassProblems([scroll])), [
    "the scroll body's scroller isn't applied unconditionally",
  ]);
  const ternary = edited(
    PR,
    '"min-h-0 flex-1 space-y-4",',
    'expand.expanded ? "min-h-0 flex-1 space-y-4" : "",',
  );
  assert.deepEqual(bare(bodyClassProblems([ternary])), [
    "the scroll body's space-y-4 isn't applied unconditionally",
    "the scroll body's min-h-0 isn't applied unconditionally",
    "the scroll body's flex-1 isn't applied unconditionally",
  ]);
  const literal = edited(
    "src/features/projects/BoardAddDialogs.tsx",
    '"min-h-0 flex-1 space-y-4 overflow-y-auto pr-1",',
    '"min-h-0 flex-1 space-y-4 pr-1",\n              expand.expanded && "overflow-y-auto",',
  );
  assert.deepEqual(bare(bodyClassProblems([literal])), [
    "the scroll body's scroller isn't applied unconditionally",
  ]);
});

test("mutation: a bodyClass read under a condition fails", () => {
  // CreatePrDialog's own binding name, so a valid rename keeps the fixture.
  const n = new RegExp(`\\bconst\\s+(${IDENT})\\s*=\\s*${HOOK}\\(`).exec(
    real(PR)[1],
  )?.[1];
  assert.equal(typeof n, "string");
  for (const read of [
    `${n}.expanded && ${n}.bodyClass,`,
    `${n}.expanded ? ${n}.bodyClass : "",`,
  ]) {
    const found = bodyClassProblems([edited(PR, `${n}.bodyClass,`, read)]);
    assert.deepEqual(bare(found), ["bodyClass isn't applied unconditionally"]);
  }
});

test("mutation: a dialog without its bodyClass fails", () => {
  const { problems } = scan([mutant("$.bodyClass,", "")]);
  assert.deepEqual(problems.length, 1);
  assert.match(problems[0], new RegExp(`: ${NAME}\\.bodyClass isn't wired$`));
});

test("mutation: a dialog without its contentClass fails", () => {
  const { problems } = scan([mutant("$.contentClass,", "")]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /\.contentClass isn't wired$/);
});

test("mutation: a dialog without composeKeyDown fails", () => {
  const { problems } = scan([
    mutant("onKeyDown={$.composeKeyDown(", "onKeyDown={("),
  ]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /\.composeKeyDown isn't wired$/);
});

test("mutation: a comment naming bodyClass doesn't count as wiring", () => {
  const { problems } = scan([mutant("$.bodyClass,", "// $.bodyClass,\n")]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /bodyClass isn't wired$/);
});

test("mutation: a second call wired only through the first fails", () => {
  const { problems, calls } = scan([
    mutant(
      "const $ = useExpandableEditor(open);",
      "const $ = useExpandableEditor(open);\n    const other = useExpandableEditor(open);\n    void other.expanded;",
    ),
  ]);
  assert.deepEqual(calls, { [EDIT]: 1 });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /: other\.editor is never passed as expand$/);
});

test("mutation: a second result passing a spread editor fails", () => {
  const { problems } = scan([
    mutant(
      "const $ = useExpandableEditor(open);",
      "const $ = useExpandableEditor(open);\n    const other = useExpandableEditor(open);\n    const x = <MarkdownField {...{ expand: other.editor }} />;",
    ),
  ]);
  assert.ok(
    problems.some((p) => /other\.editor is read outside expand/.test(p)),
    problems.join("\n"),
  );
});

test("mutation: an aliased import passing a spread editor fails", () => {
  const rel = "src/features/x/Dialog.tsx";
  const code = [
    'import { useExpandableEditor as useGrow } from "@/components/use-expandable-editor";',
    "function D({ open }) {",
    "  const grow = useGrow(open);",
    "  return <MarkdownField {...{ expand: grow.editor }} />;",
    "}",
  ].join("\n");
  const { problems, calls } = scan([[rel, code]]);
  assert.deepEqual(calls, {});
  assert.equal(problems.length, 1);
  assert.match(problems[0], /imported under an alias$/);
});

test("a renamed hook result is read by its binding", () => {
  const [rel, text] = real(EDIT);
  const renamed = text.replace(
    new RegExp(`\\b${NAME}\\b(?=\\s*(=\\s*${HOOK}|\\.))`, "g"),
    "grow",
  );
  assert.notEqual(renamed, text);
  const { problems, calls } = scan([[rel, renamed]]);
  assert.deepEqual(problems, []);
  assert.deepEqual(calls, { [rel]: 1 });
});

test("unreadable shapes fail closed", () => {
  const rel = "src/features/x/Dialog.tsx";
  const cases = [
    [
      "const { editor } = useExpandableEditor(open);",
      /isn't bound to a plain const$/,
    ],
    ["const f = useExpandableEditor;", /used other than as a call$/],
    [
      "const x = <MarkdownField expand={other} />;",
      /expand isn't a useExpandableEditor result's editor$/,
    ],
    [
      "const e = useExpandableEditor(open);",
      /e\.editor is never passed as expand$/,
    ],
    [
      'import * as m from "@/components/use-expandable-editor";',
      /module isn't imported by name$/,
    ],
    [
      'export { useExpandableEditor } from "@/components/use-expandable-editor";',
      /module isn't imported by name$/,
    ],
    ["const e = m.useExpandableEditor(open);", /used through a namespace$/],
  ];
  for (const [code, message] of cases) {
    const { problems } = scan([[rel, code]]);
    assert.ok(
      problems.some((p) => message.test(p)),
      `${code}\n${problems.join("\n")}`,
    );
  }
  const passOn = scan([
    [
      rel,
      "const e = useExpandableEditor(open);\nconst a = <F expand={e.editor} onKeyDown={e.composeKeyDown()} c={e.contentClass} b={e.bodyClass} />;\nconst b = <Child x={e} />;",
    ],
  ]);
  assert.ok(
    passOn.problems.some((p) => /e used other than by a member$/.test(p)),
    passOn.problems.join("\n"),
  );
  assert.deepEqual(scan([]).problems, ["no files scanned"]);
});

test("a dropped adopter fails the roster", () => {
  const { calls } = scan([...corpus()].filter(([rel]) => rel !== EDIT));
  assert.notDeepEqual(calls, ADOPTERS);
});

test("mutation: composeKeyDown on the form, not DialogContent, fails", () => {
  const [rel, text] = real(EDIT);
  const call = `onKeyDown={${NAME}.composeKeyDown(`;
  const at = text.indexOf(call);
  assert.ok(at > 0 && text.indexOf(call, at + 1) === -1);
  // Moved onto the <form> tag: the DialogContent tag keeps no handler.
  const moved = text
    .replace(call, () => "data-x={(")
    .replace("<form\n", () => `<form\n            ${call}() => undefined)}\n`);
  assert.notEqual(moved, text);
  const { problems } = scan([[rel, moved]]);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /\.composeKeyDown isn't wired$/);
});

test("mutation: a data-onKeyDown attribute is no onKeyDown", () => {
  const { problems } = scan([
    mutant("onKeyDown={$.composeKeyDown(", "data-onKeyDown={$.composeKeyDown("),
  ]);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /\.composeKeyDown isn't wired$/);
});

test("mutation: a data-expand attribute is no expand", () => {
  const { problems } = scan([
    mutant("expand={$.editor}", "data-expand={$.editor}"),
  ]);
  assert.ok(
    problems.some((p) => /\.editor is never passed as expand$/.test(p)),
    problems.join("\n"),
  );
});

test("mutation: a forwarder that drops expand fails", () => {
  const rel = "src/components/form/fields.tsx";
  const [, text] = real(rel);
  const dropped = text.replace(/\n\s*expand=\{expand\}/, () => "");
  assert.notEqual(dropped, text);
  assert.deepEqual(scan([[rel, text]]).problems, []);
  assert.deepEqual(scan([[rel, dropped]]).problems, [
    `${rel}: MarkdownEditor isn't handed expand={expand}`,
  ]);
});

test("mutation: an extension on the hook's module is still its module", () => {
  const rel = "src/features/x/Dialog.tsx";
  const { problems } = scan([
    [
      rel,
      'import * as m from "@/components/use-expandable-editor.ts";\nconst expand = 1;',
    ],
  ]);
  assert.ok(
    problems.some((p) => /module isn't imported by name$/.test(p)),
    problems.join("\n"),
  );
});

test("mutation: a hook argument other than open fails", () => {
  const { problems } = scan([
    mutant("useExpandableEditor(open)", "useExpandableEditor(true)"),
  ]);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /argument isn't `open`$/);
});

test("mutation: a Markdown adopter with a second hook argument fails", () => {
  const { problems } = scan([
    mutant("useExpandableEditor(open)", "useExpandableEditor(open, shown)"),
  ]);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /argument isn't `open`$/);
});

test("mutation: a Markdown adopter listed as plain fails", () => {
  assert.deepEqual(plainFieldProblems([real(PR)]), [
    `${PR}: a plain-text adopter renders a Markdown field`,
    `${PR}: no <SearchableTextarea`,
    `${PR}: no MERGE_MESSAGE_MAX_H cap`,
  ]);
});

const MERGE = "src/features/pulls/MergePrDialog.tsx";

test("mutation: the merge dialog without its searchable box or its cap fails", () => {
  assert.deepEqual(
    plainFieldProblems([edited(MERGE, "<SearchableTextarea", "<Textarea")]),
    [`${MERGE}: no <SearchableTextarea`],
  );
  assert.deepEqual(
    plainFieldProblems([
      edited(MERGE, "MERGE_MESSAGE_MAX_H[cap]", '"max-h-32"'),
    ]),
    [`${MERGE}: no MERGE_MESSAGE_MAX_H cap`],
  );
});

test("mutation: the merge dialog without composeKeyDown, or with other hook arguments, fails", () => {
  const { problems } = scan([
    edited(MERGE, "onKeyDown={grow.composeKeyDown(", "onKeyDown={("),
  ]);
  assert.deepEqual(bare(problems), ["grow.composeKeyDown isn't wired"]);
  for (const args of ["open, editing && x", "open, editing, x", "editing"])
    assert.deepEqual(
      bare(
        scan([
          edited(
            MERGE,
            "useExpandableEditor(open, editing)",
            `useExpandableEditor(${args})`,
          ),
        ]).problems,
      ),
      ["useExpandableEditor's argument isn't `open`"],
      args,
    );
});
