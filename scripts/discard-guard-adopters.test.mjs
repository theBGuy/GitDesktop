// Every useExpandableEditor caller also calls useDiscardGuard. DISCARD_ADOPTERS
// pins the number of guard calls per file. Each result has its own plain const
// binding and a requestClose read. In dialogs the same result also supplies
// onOpenChange on a <Dialog> opening tag.
// Comments, literal bodies and JSX text are masked. Only a plain call or an
// unaliased named import from its module may mention either hook, and a
// namespace import of either hook's module fails, the module matched by its
// path suffix (alias or relative, any .ts/.tsx extension). Unreadable files
// and an empty corpus fail the scan. Whether isDirty describes the text at
// risk and whether the visible Cancel reads requestClose are behavioral checks.
// Per-<Dialog> wiring is not pinned: any <Dialog> in an adopter file that takes
// the result's onOpenChange satisfies it, so a second text dialog in that file
// would pass unguarded. Also outside the scan's reach: a later JSX spread
// ({...props}) on the same <Dialog> that overrides onOpenChange, a quoted
// import name (import { "useDiscardGuard" as x }), a re-export through
// export * from, and a dynamic import().
// A generator dialog (a roster dialog that calls useFinishAndSurface) passes
// the guard an inline object literal naming onDiscard at its top level, and
// calls .discard( somewhere. Not seen: a handler that never reaches discard(),
// a discard() call outside the handler, the discardedRef half of the shape;
// an onDiscard spread in from another object reads as missing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  escapeRe,
  hasSpread,
  lineOf,
  loadCorpus,
  maskNonCode,
  matchBrace,
  srcEntries,
  tagEnd,
} from "./lib/ts-mask.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOOK_FILE = "src/components/use-discard-guard.ts";
const EXPAND_FILE = "src/components/use-expandable-editor.ts";
const HOOK_MODULE = "@/components/use-discard-guard";
const EXPAND_MODULE = "@/components/use-expandable-editor";
/** Either hook's module, matched by path suffix whatever the prefix (alias or
 *  relative), with or without a .ts/.tsx extension. */
const NAMESPACE_BANNED = [
  { name: "use-discard-guard", re: /(?:^|\/)use-discard-guard(?:\.tsx?)?$/ },
  {
    name: "use-expandable-editor",
    re: /(?:^|\/)use-expandable-editor(?:\.tsx?)?$/,
  },
];

/** Hook calls per dialog file. */
const DIALOG_ADOPTERS = {
  "src/features/agent/dialogs/KeepDialog.tsx": 1,
  "src/features/agent/dialogs/NameDialog.tsx": 1,
  "src/features/agent/dialogs/PushDialog.tsx": 1,
  "src/features/conversations/EditTitleBodyDialog.tsx": 1,
  "src/features/discussions/CreateDiscussionDialog.tsx": 1,
  "src/features/history/RewriteDialogs.tsx": 1,
  "src/features/issues/CreateIssueDialog.tsx": 1,
  "src/features/issues/CreateJiraIssueDialog.tsx": 1,
  "src/features/issues/CreateLocalIssueDialog.tsx": 1,
  "src/features/projects/BoardAddDialogs.tsx": 1,
  "src/features/projects/BoardDraftEditDialog.tsx": 1,
  "src/features/projects/ProjectStatusStrip.tsx": 1,
  "src/features/pulls/CreateLocalPrDialog.tsx": 1,
  "src/features/pulls/CreatePrDialog.tsx": 1,
  "src/features/pulls/MergePrDialog.tsx": 1,
  "src/features/pulls/SubmitReviewDialog.tsx": 1,
  "src/features/scripts/TaskDialog.tsx": 1,
  "src/features/settings/CommandsSection.tsx": 1,
  "src/features/tags/CreateReleaseDialog.tsx": 1,
  "src/features/tags/TagDetailView.tsx": 1,
};

const DISCARD_ADOPTERS = {
  ...DIALOG_ADOPTERS,
  "src/features/agent/panel/CommentEditor.tsx": 1,
  "src/features/conversations/CommentEditor.tsx": 1,
  "src/features/diff/DiffSurface.tsx": 1,
  "src/features/discussions/DiscussionView.tsx": 1,
  "src/features/issues/JiraIssueView.tsx": 1,
  "src/features/pulls/CommitComments.tsx": 1,
  "src/features/pulls/PrTasksSection.tsx": 2,
  "src/features/pulls/ReviewComposer.tsx": 1,
  "src/features/pulls/ReviewHistory.tsx": 1,
  "src/features/pulls/ReviewThreads.tsx": 1,
};

/** Offsets of unaliased value imports of `name` from `module`. Only the
 *  masked specifier's bytes come from the original source. */
function namedImports(masked, text, module, name) {
  const offsets = new Set();
  const named = /\bimport\s*\{([^{}]*)\}\s*from\s*(["'])/g;
  for (const m of masked.matchAll(named)) {
    const start = m.index + m[0].length;
    if (!text.startsWith(`${module}${m[2]}`, start)) continue;
    let at = m.index + m[0].indexOf("{") + 1;
    for (const spec of m[1].split(",")) {
      if (spec.trim() === name) offsets.add(at + spec.indexOf(name));
      at += spec.length + 1;
    }
  }
  return offsets;
}

/** Direct Dialog attributes only. Skip entire braced values, which may
 *  themselves contain JSX with an onOpenChange attribute. */
function dialogHandlers(masked) {
  const names = new Set();
  for (const tag of masked.matchAll(/<Dialog(?=[\s/>])/g)) {
    const end = tagEnd(masked, tag.index);
    assert.ok(end >= 0, "unreadable <Dialog> opening tag");
    for (let i = tag.index; i < end; i++) {
      if (masked[i] !== "{") continue;
      const close = matchBrace(masked, i);
      assert.ok(close > i && close < end, "unreadable <Dialog> attribute");
      if (/\sonOpenChange\s*=\s*$/.test(masked.slice(tag.index, i))) {
        const value = /^\s*([A-Za-z_$][\w$]*)\s*\.\s*onOpenChange\s*$/.exec(
          masked.slice(i + 1, close),
        );
        if (value) names.add(value[1]);
      }
      i = close;
    }
  }
  return names;
}

/** A guard call's argument problem for a generator dialog, or null. `open` is
 *  the offset of the call's `(`. Fails closed on anything but an inline object
 *  literal that names onDiscard at its top level. */
function onDiscardProblem(masked, open) {
  const start = open + 1 + /^\s*/.exec(masked.slice(open + 1))[0].length;
  if (masked[start] !== "{")
    return "useDiscardGuard argument is not an inline object literal";
  const close = matchBrace(masked, start);
  if (close < 0) return "unreadable useDiscardGuard argument";
  let depth = 0;
  let top = "";
  for (let i = start + 1; i < close; i++) {
    const ch = masked[i];
    if ("{[(".includes(ch)) depth++;
    else if ("}])".includes(ch)) depth--;
    else if (depth === 0) top += ch;
  }
  return /(?:^|,)\s*onDiscard\s*(?::|,|$)/.test(top)
    ? null
    : "generator dialog guard needs onDiscard";
}

function scan(files) {
  const problems = [];
  const calls = new Map();
  if (!files.length) problems.push("no files scanned");
  for (const { rel, text } of files) {
    // Hook names or module specifiers, so a namespace-only importer is read.
    if (
      !/useDiscardGuard|useExpandableEditor|use-discard-guard|use-expandable-editor/.test(
        text,
      )
    )
      continue;
    const masked = maskNonCode(text, rel.endsWith(".tsx"));
    const imports = namedImports(masked, text, HOOK_MODULE, "useDiscardGuard");
    const names = new Set();
    const handlers = Object.hasOwn(DIALOG_ADOPTERS, rel)
      ? dialogHandlers(masked)
      : new Set();
    const generator =
      Object.hasOwn(DIALOG_ADOPTERS, rel) &&
      /(?<![\w$.])useFinishAndSurface\s*\(/.test(masked);
    if (generator && !/\.\s*discard\s*\(/.test(masked))
      problems.push(`${rel}: generator dialog never calls .discard()`);
    for (const m of masked.matchAll(/(?<![\w$])useDiscardGuard(?![\w$])/g)) {
      if (imports.has(m.index)) continue;
      const before = masked.slice(0, m.index);
      const after = masked.slice(m.index + m[0].length);
      if (rel === HOOK_FILE && /\bexport\s+function\s*$/.test(before)) continue;
      const at = `${rel}:${lineOf(masked, m.index)}`;
      if (!/^\s*\(/.test(after) || /\.\s*$/.test(before)) {
        problems.push(`${at}: useDiscardGuard used other than as a plain call`);
        continue;
      }
      calls.set(rel, (calls.get(rel) ?? 0) + 1);
      if (generator) {
        const problem = onDiscardProblem(
          masked,
          m.index + m[0].length + after.indexOf("("),
        );
        if (problem) problems.push(`${at}: ${problem}`);
      }
      const bound = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*$/.exec(before);
      if (!bound) {
        problems.push(`${at}: useDiscardGuard result needs a plain const`);
        continue;
      }
      const name = bound[1];
      if (names.has(name)) problems.push(`${at}: duplicate guard name ${name}`);
      names.add(name);
      const read = new RegExp(
        `(?<![\\w$.])${escapeRe(name)}\\s*\\.\\s*requestClose(?![\\w$]|\\s*=(?!=))`,
      );
      if (!read.test(masked))
        problems.push(`${at}: missing ${name}.requestClose`);
      if (Object.hasOwn(DIALOG_ADOPTERS, rel) && !handlers.has(name))
        problems.push(`${at}: Dialog needs ${name}.onOpenChange`);
    }
    const expandImports = namedImports(
      masked,
      text,
      EXPAND_MODULE,
      "useExpandableEditor",
    );
    for (const m of masked.matchAll(
      /(?<![\w$])useExpandableEditor(?![\w$])/g,
    )) {
      if (expandImports.has(m.index)) continue;
      const before = masked.slice(0, m.index);
      if (rel === EXPAND_FILE && /\bexport\s+function\s*$/.test(before))
        continue;
      const after = masked.slice(m.index + m[0].length);
      if (/^\s*\(/.test(after) && !/\.\s*$/.test(before)) continue;
      problems.push(
        `${rel}:${lineOf(masked, m.index)}: useExpandableEditor used other than as a plain call`,
      );
    }
    const namespace = /\bimport\s*\*\s*as\s+[A-Za-z_$][\w$]*\s*from\s*(["'])/g;
    for (const m of masked.matchAll(namespace)) {
      const start = m.index + m[0].length;
      const end = text.indexOf(m[1], start);
      const at = `${rel}:${lineOf(masked, m.index)}`;
      if (end < 0) {
        problems.push(`${at}: unreadable namespace import`);
        continue;
      }
      const spec = text.slice(start, end);
      for (const module of NAMESPACE_BANNED)
        if (module.re.test(spec))
          problems.push(`${at}: namespace import of ${module.name}`);
    }
    if (
      rel !== EXPAND_FILE &&
      /(?<![\w$])useExpandableEditor\s*\(/.test(masked) &&
      !calls.has(rel)
    )
      problems.push(`${rel}: useExpandableEditor caller needs useDiscardGuard`);
  }
  const paths = new Set([...Object.keys(DISCARD_ADOPTERS), ...calls.keys()]);
  for (const rel of paths) {
    const expected = DISCARD_ADOPTERS[rel] ?? 0;
    const actual = calls.get(rel) ?? 0;
    if (actual !== expected)
      problems.push(
        `${rel}: roster expects ${expected} calls, found ${actual}`,
      );
  }
  return problems;
}

const files = Array.from(
  loadCorpus(srcEntries(ROOT, (rel) => !rel.startsWith("src/test/"))),
  ([rel, text]) => ({ rel, text }),
);

test("discard guard adopters cover expandable editors and wire each result", () => {
  assert.deepEqual(scan(files), []);
});

const EDIT = "src/features/conversations/EditTitleBodyDialog.tsx";

function mutateDialog(pattern, replacement) {
  return files.map((file) => {
    if (file.rel !== EDIT) return file;
    const masked = maskNonCode(file.text, true);
    const matches = [...masked.matchAll(pattern)];
    assert.equal(matches.length, 1, `${EDIT}: expected one mutation anchor`);
    const { index, 0: anchor } = matches[0];
    return {
      rel: EDIT,
      text:
        file.text.slice(0, index) +
        replacement +
        file.text.slice(index + anchor.length),
    };
  });
}

test("mutation: dropping the guard leaves an expandable editor uncovered", () => {
  const edited = mutateDialog(/\buseDiscardGuard(?=\s*\()/g, "otherHook");
  const expected = `${EDIT}: useExpandableEditor caller needs useDiscardGuard`;
  assert.ok(scan(edited).includes(expected));
});

test("mutation: a dialog forwarding the host close bypasses its guard", () => {
  const problems = scan(
    mutateDialog(
      /\bonOpenChange\s*=\s*\{\s*[\w$]+\.onOpenChange\s*\}/g,
      "onOpenChange={onOpenChange}",
    ),
  );
  assert.match(problems.join("\n"), /: Dialog needs [\w$]+\.onOpenChange$/m);
});

test("mutation: a guard call in a new file changes the roster", () => {
  const rel = "src/features/x/Comment.tsx";
  const problems = scan([
    ...files,
    { rel, text: "const g = useDiscardGuard(opts);\ng.requestClose();" },
  ]);
  assert.deepEqual(problems, [`${rel}: roster expects 0 calls, found 1`]);
});

test("mutation: destructuring the guard loses its plain binding", () => {
  const problems = scan(
    mutateDialog(
      /\bconst\s+[\w$]+\s*=\s*useDiscardGuard(?=\s*\()/g,
      "const { onOpenChange } = useDiscardGuard",
    ),
  );
  assert.match(
    problems.join("\n"),
    /: useDiscardGuard result needs a plain const$/m,
  );
});

/** The corpus with one roster file's text replaced. */
function withFile(rel, text) {
  assert.ok(
    files.some((file) => file.rel === rel),
    `${rel}: not in corpus`,
  );
  return files.map((file) => (file.rel === rel ? { rel, text } : file));
}

const COMPOSER = "src/features/pulls/CommitComments.tsx";
const IMPORT = 'from "@/components/use-discard-guard";';

test("miss: an empty corpus fails", () => {
  assert.ok(scan([]).includes("no files scanned"));
});

test("miss: a guard result never read for requestClose", () => {
  const problems = scan(withFile(COMPOSER, "const g = useDiscardGuard(o);"));
  assert.deepEqual(problems, [`${COMPOSER}:1: missing g.requestClose`]);
});

test("miss: two guards under one name", () => {
  const problems = scan(
    withFile(
      COMPOSER,
      "const g = useDiscardGuard(o);\ng.requestClose();\nconst g = useDiscardGuard(p);",
    ),
  );
  assert.ok(problems.includes(`${COMPOSER}:3: duplicate guard name g`));
});

test("miss: an aliased import hides the call", () => {
  const problems = scan(
    withFile(
      COMPOSER,
      `import { useDiscardGuard as useG } ${IMPORT}\nconst g = useG(o);\ng.requestClose();`,
    ),
  );
  assert.deepEqual(problems, [
    `${COMPOSER}:1: useDiscardGuard used other than as a plain call`,
    `${COMPOSER}: roster expects 1 calls, found 0`,
  ]);
});

test("miss: a namespace call hides the call", () => {
  const problems = scan(
    withFile(
      COMPOSER,
      `import * as G ${IMPORT}\nconst g = G.useDiscardGuard(o);\ng.requestClose();`,
    ),
  );
  assert.deepEqual(problems, [
    `${COMPOSER}:2: useDiscardGuard used other than as a plain call`,
    `${COMPOSER}:1: namespace import of use-discard-guard`,
    `${COMPOSER}: roster expects 1 calls, found 0`,
  ]);
});

test("miss: a relative namespace useDiscardGuard import hides the call", () => {
  const problems = scan(
    withFile(
      COMPOSER,
      `import * as G from "../../components/use-discard-guard.ts";\nG["useDiscardGuard"](o);`,
    ),
  );
  assert.deepEqual(problems, [
    `${COMPOSER}:1: namespace import of use-discard-guard`,
    `${COMPOSER}: roster expects 1 calls, found 0`,
  ]);
});

test("miss: a new file reaching the guard only through a namespace import", () => {
  const rel = "src/features/x/Namespaced.tsx";
  const problems = scan([
    ...files,
    {
      rel,
      text: 'import * as G from "../components/use-discard-guard";\nconst g = G["use" + "DiscardGuard"](o);',
    },
  ]);
  assert.deepEqual(problems, [
    `${rel}:1: namespace import of use-discard-guard`,
  ]);
});

test("miss: removing a roster file's guard", () => {
  const problems = scan(withFile(COMPOSER, "export const x = 1;"));
  assert.deepEqual(problems, [`${COMPOSER}: roster expects 1 calls, found 0`]);
});

const EXPANDER = "src/features/discussions/CreateDiscussionDialog.tsx";
const EXPAND_IMPORT = 'from "@/components/use-expandable-editor";';
const GUARDED = `import { useDiscardGuard } ${IMPORT}\nconst g = useDiscardGuard(o);\ng.requestClose();\n<Dialog onOpenChange={g.onOpenChange} />;`;

test("miss: an aliased useExpandableEditor import hides the call", () => {
  const problems = scan(
    withFile(
      EXPANDER,
      `${GUARDED}\nimport { useExpandableEditor as useX } ${EXPAND_IMPORT}\nuseX(open);`,
    ),
  );
  assert.deepEqual(problems, [
    `${EXPANDER}:5: useExpandableEditor used other than as a plain call`,
  ]);
});

test("miss: a namespace useExpandableEditor import hides the call", () => {
  const problems = scan(
    withFile(
      EXPANDER,
      `${GUARDED}\nimport * as E ${EXPAND_IMPORT}\nE["useExpandableEditor"](open);`,
    ),
  );
  assert.deepEqual(problems, [
    `${EXPANDER}:5: namespace import of use-expandable-editor`,
  ]);
});

const GEN = "src/features/issues/CreateLocalIssueDialog.tsx";
const genDialog = (guardArg, rest = "s.discard();") =>
  `const s = useFinishAndSurface(r, o, x);\nconst g = useDiscardGuard(${guardArg});\n${rest}\ng.requestClose();\n<Dialog onOpenChange={g.onOpenChange} />;`;

test("hit: a generator dialog's guard naming onDiscard that calls discard()", () => {
  for (const arg of [
    "{ open, onDiscard: () => s.discard() }",
    "{ open, onDiscard }",
    "{ open, onDiscard() { s.discard(); } }",
  ])
    assert.deepEqual(scan(withFile(GEN, genDialog(arg))), [], arg);
});

test("miss: a generator dialog's guard without onDiscard", () => {
  const problems = scan(withFile(GEN, genDialog("{ open, isDirty }")));
  assert.deepEqual(problems, [
    `${GEN}:2: generator dialog guard needs onDiscard`,
  ]);
});

test("miss: onDiscard only inside a nested object", () => {
  const problems = scan(
    withFile(GEN, genDialog("{ open, prompt: { onDiscard: f } }")),
  );
  assert.deepEqual(problems, [
    `${GEN}:2: generator dialog guard needs onDiscard`,
  ]);
});

test("miss: a generator dialog that never calls discard()", () => {
  const problems = scan(
    withFile(GEN, genDialog("{ open, onDiscard: () => {} }", "")),
  );
  assert.deepEqual(problems, [
    `${GEN}: generator dialog never calls .discard()`,
  ]);
});

test("miss: a generator dialog's guard argument that is not a literal", () => {
  const problems = scan(withFile(GEN, genDialog("opts")));
  assert.deepEqual(problems, [
    `${GEN}:2: useDiscardGuard argument is not an inline object literal`,
  ]);
});

test("miss: a relative namespace useExpandableEditor import hides the call", () => {
  const problems = scan(
    withFile(
      EXPANDER,
      `${GUARDED}\nimport * as E from "../../components/use-expandable-editor";\nE["useExpandableEditor"](open);`,
    ),
  );
  assert.deepEqual(problems, [
    `${EXPANDER}:5: namespace import of use-expandable-editor`,
  ]);
});

// RemotePrView keeps one Submit review open flag across pull requests, so the
// dialog closes only through the entity-scoped setter: every <SubmitReviewDialog>
// takes as onOpenChange the const bound to useEntityOpenChange(entityKey,
// setSubmitOpen), and no attribute of it names setSubmitOpen. Not seen: the
// binding reassigned later, or the value reaching the dialog through a wrapper.
const PR_VIEW = "src/features/pulls/RemotePrView.tsx";
const SUBMIT_BINDING =
  /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*useEntityOpenChange\s*\(\s*entityKey\s*,\s*setSubmitOpen\s*\)/g;
const SUBMIT_TAG = /<SubmitReviewDialog(?=[\s/>])/g;

function submitDialogWiring(text) {
  const problems = [];
  const masked = maskNonCode(text, true);
  const bound = [...masked.matchAll(SUBMIT_BINDING)];
  if (bound.length !== 1)
    problems.push(
      `${PR_VIEW}: expected one const bound to useEntityOpenChange(entityKey, setSubmitOpen), found ${bound.length}`,
    );
  const name = bound.length === 1 ? bound[0][1] : null;
  const tags = [...masked.matchAll(SUBMIT_TAG)];
  if (!tags.length)
    problems.push(`${PR_VIEW}: no <SubmitReviewDialog> element`);
  for (const tag of tags) {
    const at = `${PR_VIEW}:${lineOf(masked, tag.index)}`;
    const end = tagEnd(masked, tag.index);
    if (end < 0) {
      problems.push(`${at}: unreadable <SubmitReviewDialog> tag`);
      continue;
    }
    if (hasSpread(masked, tag.index, end))
      problems.push(`${at}: spread attribute on <SubmitReviewDialog>`);
    let handler = null;
    for (let i = tag.index; i < end; i++) {
      if (masked[i] !== "{") continue;
      const close = matchBrace(masked, i);
      if (close < 0 || close > end) {
        problems.push(`${at}: unreadable <SubmitReviewDialog> attribute`);
        break;
      }
      const value = masked.slice(i + 1, close);
      if (/(?<![\w$.])setSubmitOpen(?![\w$])/.test(value))
        problems.push(`${at}: an attribute passes setSubmitOpen`);
      if (/\sonOpenChange\s*=\s*$/.test(masked.slice(tag.index, i)))
        handler = value.trim();
      i = close;
    }
    if (name === null || handler !== name)
      problems.push(
        `${at}: onOpenChange must be the useEntityOpenChange result`,
      );
  }
  return problems;
}

const prView = files.find((file) => file.rel === PR_VIEW);

/** RemotePrView's text with the Submit review dialog's onOpenChange value
 *  replaced, the anchor found inside that element's opening tag. */
function withSubmitHandler(replacement) {
  assert.ok(prView, `${PR_VIEW}: not in corpus`);
  const masked = maskNonCode(prView.text, true);
  const tags = [...masked.matchAll(SUBMIT_TAG)];
  assert.equal(tags.length, 1, `${PR_VIEW}: expected one <SubmitReviewDialog>`);
  const start = tags[0].index;
  const attr = /\sonOpenChange\s*=\s*\{([^{}]*)\}/.exec(
    masked.slice(start, tagEnd(masked, start)),
  );
  assert.ok(attr, `${PR_VIEW}: no onOpenChange on <SubmitReviewDialog>`);
  const from = start + attr.index + attr[0].indexOf("{") + 1;
  return (
    prView.text.slice(0, from) +
    replacement +
    prView.text.slice(from + attr[1].length)
  );
}

test("RemotePrView's Submit review dialog closes through useEntityOpenChange", () => {
  assert.ok(prView, `${PR_VIEW}: not in corpus`);
  assert.deepEqual(submitDialogWiring(prView.text), []);
});

test("mutation: Submit review's onOpenChange back to the raw setter", () => {
  const problems = submitDialogWiring(withSubmitHandler("setSubmitOpen"));
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.match(problems[0], /:\d+: an attribute passes setSubmitOpen$/);
  assert.match(
    problems[1],
    /:\d+: onOpenChange must be the useEntityOpenChange result$/,
  );
});

test("mutation: Submit review's onOpenChange wrapping the raw setter", () => {
  const problems = submitDialogWiring(
    withSubmitHandler("(o) => setSubmitOpen(o)"),
  );
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.match(problems[0], /: an attribute passes setSubmitOpen$/);
});

test("miss: the entity-scoped setter no longer built from the hook", () => {
  const text = prView.text.replace(
    /useEntityOpenChange\(\s*entityKey\s*,\s*setSubmitOpen\s*\)/,
    () => "setSubmitOpen",
  );
  assert.notEqual(text, prView.text);
  const problems = submitDialogWiring(text);
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.match(problems[0], /found 0$/);
});
