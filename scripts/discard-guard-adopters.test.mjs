// Every useExpandableEditor caller also calls useDiscardGuard. DISCARD_ADOPTERS
// pins the number of guard calls per file. Each result has its own plain const
// binding and a requestClose read. In dialogs the same result also supplies
// onOpenChange on a <Dialog> opening tag.
// Comments, literal bodies and JSX text are masked. Only a plain call or a
// named import from the hook's module may mention the hook. Unreadable files
// and an empty corpus fail the scan. Whether isDirty describes the text at
// risk and whether the visible Cancel reads requestClose are behavioral checks.
// Per-<Dialog> wiring is not pinned: any <Dialog> in an adopter file that takes
// the result's onOpenChange satisfies it, so a second text dialog in that file
// would pass unguarded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  escapeRe,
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

/** Hook calls per dialog file. */
const DIALOG_ADOPTERS = {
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
  "src/features/tags/CreateReleaseDialog.tsx": 1,
};

const DISCARD_ADOPTERS = {
  ...DIALOG_ADOPTERS,
  "src/features/conversations/CommentEditor.tsx": 1,
  "src/features/pulls/CommitComments.tsx": 1,
  "src/features/pulls/ReviewComposer.tsx": 1,
  "src/features/pulls/ReviewThreads.tsx": 1,
};

/** Offsets of unaliased value imports. Only the masked specifier's bytes
 *  come from the original source. */
function namedImports(masked, text) {
  const offsets = new Set();
  const named = /\bimport\s*\{([^{}]*)\}\s*from\s*(["'])/g;
  for (const m of masked.matchAll(named)) {
    const start = m.index + m[0].length;
    if (!text.startsWith(`@/components/use-discard-guard${m[2]}`, start))
      continue;
    let at = m.index + m[0].indexOf("{") + 1;
    for (const spec of m[1].split(",")) {
      if (spec.trim() === "useDiscardGuard")
        offsets.add(at + spec.indexOf("useDiscardGuard"));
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

function scan(files) {
  const problems = [];
  const calls = new Map();
  if (!files.length) problems.push("no files scanned");
  for (const { rel, text } of files) {
    if (!/useDiscardGuard|useExpandableEditor/.test(text)) continue;
    const masked = maskNonCode(text, rel.endsWith(".tsx"));
    const imports = namedImports(masked, text);
    const names = new Set();
    const handlers = Object.hasOwn(DIALOG_ADOPTERS, rel)
      ? dialogHandlers(masked)
      : new Set();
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
    `${COMPOSER}: roster expects 1 calls, found 0`,
  ]);
});

test("miss: removing a roster file's guard", () => {
  const problems = scan(withFile(COMPOSER, "export const x = 1;"));
  assert.deepEqual(problems, [`${COMPOSER}: roster expects 1 calls, found 0`]);
});
