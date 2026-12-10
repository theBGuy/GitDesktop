// Every `useExpandableEditor(open)` call in src/ (outside src/test/) wires the
// whole hook through its own result: `expand={<result>.editor}` on the
// description field, `<result>.contentClass` (the grown DialogContent),
// `<result>.bodyClass` (the scroll body's flex column in both states: without
// it the expanded textarea collapses to its floor, and a collapsed long draft
// pushes the later fields out of view) and
// `onKeyDown={<result>.composeKeyDown(` on a `<DialogContent` tag (the chord;
// a form-level handler misses the X close). The class call reading `bodyClass`
// also holds the body's `min-h-0 flex-1`, its scroller (`DIALOG_SCROLL` or a
// literal `overflow-y-auto`) and `space-y-4`, the gap MarkdownField's boxless
// fit layout restates as its next sibling's margin. Bindings are read from
// each call, so a dialog may name its result anything. ADOPTERS is the closed
// roster, counted in calls per file: a dialog that drops the toggle, or a new
// one, fails until the list follows. A FORWARDERS file passes its own `expand`
// on and must spell `expand={expand}` on its `<MarkdownEditor` tag.
// The guard targets accidental omissions, read on masked source (comments,
// strings and JSX text blanked), and fails closed: a call whose result isn't a
// plain `const` or whose argument isn't `open`, two results sharing a name in
// one file, a result used other than through one of its members, an `.editor`
// read anywhere but `expand={…}`, an `expand={…}` that isn't a result's editor,
// any mention of the hook but a plain call or a plain named import, an import
// of the hook's module (any extension) other than by name, unreadable bytes and
// an empty corpus are problems, never skips.
// Not pinned: whether `contentClass` and `bodyClass` land on the right
// elements (any member read counts), whether `open` is really the dialog's
// open state, a commented-out or renamed prop inside a tag, an adopter that
// drops the handler it wraps (`composeKeyDown()` with no argument), and
// deliberate evasion such as a later `{...{ expand: undefined }}` spread. Each
// dialog's own keyboard tests own its existing handler.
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
      if (!/^\s*\(\s*open\s*\)/.test(masked.slice(m.index + HOOK.length)))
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

/** The problems with the class call around each `<result>.bodyClass` read in
 *  `files`: it must hold BODY_CLASSES as literal classes and a scroller. */
function bodyClassProblems(files) {
  const problems = [];
  for (const [rel, text] of files) {
    const masked = maskNonCode(text, rel.endsWith(".tsx"));
    const at = (i) => `${rel}:${lineOf(text, i)}`;
    const names = [
      ...masked.matchAll(
        new RegExp(`\\bconst\\s+(${IDENT})\\s*=\\s*${HOOK}\\s*\\(`, "g"),
      ),
    ].map((m) => m[1]);
    let reads = 0;
    for (const name of names)
      for (const m of masked.matchAll(
        new RegExp(`(?<![\\w$.])${escapeRe(name)}\\s*\\.\\s*bodyClass\\b`, "g"),
      )) {
        reads++;
        const open = enclosingParen(masked, m.index);
        const close = open === -1 ? -1 : matchBrace(masked, open);
        if (close === -1) {
          problems.push(`${at(m.index)}: bodyClass isn't read inside a call`);
          continue;
        }
        const classes = new Set(
          literalStrings(text, masked, open, close).flatMap((s) =>
            s.split(/\s+/),
          ),
        );
        for (const cls of BODY_CLASSES)
          if (!classes.has(cls))
            problems.push(`${at(m.index)}: the scroll body lacks ${cls}`);
        const scroller =
          /(?<![\w$.])DIALOG_SCROLL(?![\w$])/.test(masked.slice(open, close)) ||
          classes.has("overflow-y-auto");
        if (!scroller)
          problems.push(`${at(m.index)}: the scroll body has no scroller`);
      }
    if (reads === 0) problems.push(`${rel}: no bodyClass read`);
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
  assert.deepEqual(calls, ADOPTERS);
});

test("every adopter's scroll body spaces its fields with space-y-4", () => {
  const files = Object.keys(ADOPTERS).map(real);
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
