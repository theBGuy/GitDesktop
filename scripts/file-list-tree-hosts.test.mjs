// Every file rail with a filter offers the tree view: each production caller
// of `useFileListFilter` is pinned in HOSTS to the file that calls
// `useFileListTree`, hands its result's `rail` to `<DetailRail filter>` and
// renders `<FileTreeRows` for it (itself, or the child a host hands its filter
// to), and the host calls `useFoldHidden` (useFileListTree's development check
// proves the filter carries a fold identity with the same key and entity).
// Neither this scan nor the development check validates the `hidden` predicate.
// A host makes exactly one filter call, the one the table pairs. The caller
// scan covers every .ts/.tsx under src/ (src/test/ excluded), skipping only
// the file declaring `export function useFileListFilter`. It counts calls in
// `maskNonCode`'s output. The masker can mistake division for a regex and hide
// a direct call in `i++ / useFileListFilter(opts).visible.length / 2`.
// Comments and string text normally disappear, but JSX type arguments keep
// both. The scan counts a spurious call in each of
// `<X</* useFileListFilter() */ number> />` and `<X<"useFileListFilter()"> />`.
// Not covered: a call through an alias or a re-export
// under another name, a member call through a namespace import
// (`filters.useFileListFilter(...)`), a call through the hook's own `call` or
// `apply` (`useFileListFilter.call(undefined, options)`), a parenthesized
// callee (`(useFileListFilter)(options)`), an optional or non-null callee
// (`useFileListFilter?.(options)`, `useFileListFilter!(options)`: the call
// reader takes only whitespace and generics before the `(`), a call spread
// straight into an object (`{ ...useFileListFilter(options) }`: the
// member-call lookbehind reads the spread's last dot), a tree hook result read
// through destructuring (it fails as no tree rail), which `<DetailRail` the
// rail reaches when a file renders several, a later JSX spread on the same
// `<DetailRail` that overrides `filter=` (the rail check reads the attribute
// alone), and JSX nested in another attribute's expression on that tag
// (`data-preview={<Preview filter={tree.rail} />}`), which satisfies the rail
// check though the outer rail takes no tree: the check reads the whole tag.
// Nor which rows `<FileTreeRows` renders: the rows check reads the tag's name
// alone, so `tree={{ ...tree, rows: tree.rows.filter(…) }}` passes.
// The component-name checks also accept JSX member expressions, so a host
// rendering `<FileTreeRows.Flat …>` passes.
// The caller inventory also misses an immediately invoked bound hook
// (`useFileListFilter.bind(undefined)(options)`) and a call through
// `Reflect.apply(useFileListFilter, undefined, [options])`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  escapeRe,
  loadCorpus,
  maskNonCode,
  srcEntries,
  tagEnd,
} from "./lib/ts-mask.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** Filter caller -> the file holding its tree hook and rows. */
const HOSTS = {
  "src/features/compare/BranchDiffView.tsx":
    "src/features/compare/BranchDiffView.tsx",
  "src/features/history/CommitDetailView.tsx":
    "src/features/history/CommitDetailView.tsx",
  "src/features/pulls/PrCommitDetail.tsx":
    "src/features/pulls/PrCommitDetail.tsx",
  "src/features/pulls/RemotePrView.tsx":
    "src/features/pulls/RemotePrViewParts.tsx",
  "src/features/repository/StashesDialog.tsx":
    "src/features/repository/StashesDialog.tsx",
  "src/features/sessions/WorktreeChangesView.tsx":
    "src/features/sessions/WorktreeChangesView.tsx",
};

/** Where the `(` of a call to `name` sits when `name` starts at `at` in `code`:
 *  after optional whitespace and an optional balanced `<...>` generic argument
 *  list (nested lists count, an arrow's `=>` is skipped); -1 when no call. */
function callParen(code, name, at) {
  let i = at + name.length;
  const skipSpace = () => {
    while (/\s/.test(code[i] ?? "")) i++;
  };
  skipSpace();
  if (code[i] === "<") {
    let depth = 0;
    for (; i < code.length; i++) {
      if (code[i] === "=" && code[i + 1] === ">") i++;
      else if (code[i] === "<") depth++;
      else if (code[i] === ">" && --depth === 0) break;
    }
    if (depth !== 0) return -1;
    i++;
    skipSpace();
  }
  return code[i] === "(" ? i : -1;
}

/** Every index at which `code` calls `name`, not a member or a longer name. */
function callSites(code, name) {
  const word = new RegExp(
    String.raw`(?<![\w$.])${escapeRe(name)}(?![\w$])`,
    "g",
  );
  return [...code.matchAll(word)]
    .filter((m) => callParen(code, name, m.index) !== -1)
    .map((m) => m.index);
}

const FILTER = "useFileListFilter";
const TREE = "useFileListTree";
const FOLDS = "useFoldHidden";
const FILTER_DECL = /(?<![\w$.])export\s+function\s+useFileListFilter(?![\w$])/;
const ROWS = /<FileTreeRows(?![\w$])/;
const RAIL = /<DetailRail(?![\w$])/g;
const TREE_BINDING =
  /(?<![\w$.])const\s+([\w$]+)\s*=\s*(?=useFileListTree(?![\w$]))/g;

/** Whether a `<DetailRail` opening tag passes `filter={<tree>.rail}`, where
 *  `<tree>` is the name a `const <tree> = useFileListTree(` call binds. */
function railTakesTree(code) {
  const binding = [...code.matchAll(TREE_BINDING)].find(
    (m) => callParen(code, TREE, m.index + m[0].length) !== -1,
  )?.[1];
  if (binding === undefined) return false;
  const attr = new RegExp(
    String.raw`(?<=\s)filter\s*=\s*\{\s*${escapeRe(binding)}\s*\.\s*rail\s*\}`,
  );
  for (const m of code.matchAll(RAIL)) {
    const end = tagEnd(code, m.index);
    if (end !== -1 && attr.test(code.slice(m.index, end))) return true;
  }
  return false;
}

/** Every broken pin, as `<file>: <what is missing>`. */
function violations(corpus) {
  const masked = new Map(
    [...corpus].map(([rel, text]) => [
      rel,
      maskNonCode(text, rel.endsWith(".tsx")),
    ]),
  );
  const out = [];
  const defining = [...masked].filter(([, code]) => FILTER_DECL.test(code));
  if (defining.length !== 1)
    out.push(
      `${defining.length} files declare useFileListFilter, one expected`,
    );
  for (const [rel, code] of masked) {
    if (FILTER_DECL.test(code) || callSites(code, FILTER).length === 0)
      continue;
    if (!Object.hasOwn(HOSTS, rel)) out.push(`${rel}: unlisted filter caller`);
  }
  for (const [host, treeFile] of Object.entries(HOSTS)) {
    const hostCode = masked.get(host);
    const treeCode = masked.get(treeFile);
    const filterCalls = callSites(hostCode ?? "", FILTER).length;
    if (filterCalls === 0) out.push(`${host}: no useFileListFilter call`);
    else if (filterCalls > 1)
      out.push(`${host}: ${filterCalls} useFileListFilter calls, one listed`);
    else if (callSites(hostCode, FOLDS).length === 0)
      out.push(`${host}: no useFoldHidden call`);
    if (treeCode === undefined) {
      out.push(`${treeFile}: missing`);
      continue;
    }
    if (callSites(treeCode, TREE).length === 0)
      out.push(`${treeFile}: no useFileListTree call`);
    else if (!railTakesTree(treeCode))
      out.push(`${treeFile}: no <DetailRail filter={<tree>.rail}>`);
    if (!ROWS.test(treeCode)) out.push(`${treeFile}: no <FileTreeRows`);
  }
  return out;
}

const CORPUS = loadCorpus(
  srcEntries(ROOT, (rel) => !rel.startsWith("src/test/")),
);

test("every filter caller is a listed host whose rail offers the tree view", () => {
  assert.deepEqual(violations(CORPUS), []);
});

const edited = (rel, edit) =>
  new Map([...CORPUS].map(([r, t]) => [r, r === rel ? edit(t) : t]));

test("control: a host without its tree hook fails", () => {
  const corpus = edited("src/features/compare/BranchDiffView.tsx", (t) =>
    t.replace(/useFileListTree\(/g, "useFileListTreeGone("),
  );
  assert.deepEqual(violations(corpus), [
    "src/features/compare/BranchDiffView.tsx: no useFileListTree call",
  ]);
  const child = edited("src/features/pulls/RemotePrViewParts.tsx", (t) =>
    t.replace(/<FileTreeRows/g, "<FileListRowsGone"),
  );
  assert.deepEqual(violations(child), [
    "src/features/pulls/RemotePrViewParts.tsx: no <FileTreeRows",
  ]);
});

test("control: a new filter caller fails the closure", () => {
  const corpus = new Map(CORPUS);
  corpus.set(
    "src/features/x/NewRail.tsx",
    "const f = useFileListFilter<File>({ scope });\n",
  );
  assert.deepEqual(violations(corpus), [
    "src/features/x/NewRail.tsx: unlisted filter caller",
  ]);
});

test("control: a commented-out or quoted call is not counted", () => {
  const corpus = new Map(CORPUS);
  corpus.set(
    "src/features/x/Notes.tsx",
    '// useFileListFilter({ scope });\nconst s = "useFileListFilter(";\n',
  );
  assert.deepEqual(violations(corpus), []);
  const hidden = edited("src/features/sessions/WorktreeChangesView.tsx", (t) =>
    t.replace(/useFoldHidden\(/g, "/* useFoldHidden( */ noFolds("),
  );
  assert.deepEqual(violations(hidden), [
    "src/features/sessions/WorktreeChangesView.tsx: no useFoldHidden call",
  ]);
});

test("control: a second filter call in a host file fails", () => {
  const corpus = edited("src/features/compare/BranchDiffView.tsx", (t) =>
    t.replace(
      "const filter = useFileListFilter(",
      "const extra = useFileListFilter({ scope });\nconst filter = useFileListFilter(",
    ),
  );
  assert.deepEqual(violations(corpus), [
    "src/features/compare/BranchDiffView.tsx: 2 useFileListFilter calls, one listed",
  ]);
});

test("control: a rail handed the filter's rail in place of the tree's fails", () => {
  for (const rel of [
    "src/features/sessions/WorktreeChangesView.tsx",
    "src/features/repository/StashesDialog.tsx",
    "src/features/pulls/RemotePrViewParts.tsx",
  ]) {
    const corpus = edited(rel, (t) =>
      t.replace("filter={tree.rail}", "filter={filter.rail}"),
    );
    assert.deepEqual(violations(corpus), [
      `${rel}: no <DetailRail filter={<tree>.rail}>`,
    ]);
  }
});

test("control: a second filter call with nested generic arguments fails", () => {
  const corpus = edited("src/features/compare/BranchDiffView.tsx", (t) =>
    t.replace(
      "const filter = useFileListFilter(",
      'const extra = useFileListFilter<Pick<File, "path">>(options);\nconst filter = useFileListFilter(',
    ),
  );
  assert.deepEqual(violations(corpus), [
    "src/features/compare/BranchDiffView.tsx: 2 useFileListFilter calls, one listed",
  ]);
});

test("control: a filter call in a former closure-excluded file fails", () => {
  for (const rel of [
    "src/components/file-tree-rows.tsx",
    "src/components/use-file-list-tree.ts",
  ]) {
    const corpus = edited(
      rel,
      (t) =>
        `${t}\nfunction Extra() {\n  return useFileListFilter({ scope });\n}\n`,
    );
    assert.deepEqual(violations(corpus), [`${rel}: unlisted filter caller`]);
  }
});

test("control: a corpus without the filter's declaration fails", () => {
  const corpus = edited("src/components/use-file-list-filter.ts", (t) =>
    t.replace("export function useFileListFilter", "function useFilterGone"),
  );
  assert.deepEqual(violations(corpus), [
    "0 files declare useFileListFilter, one expected",
  ]);
});

test("control: a rail attribute that only ends in filter fails", () => {
  const corpus = edited("src/features/compare/BranchDiffView.tsx", (t) =>
    t.replace("filter={tree.rail}", "data-filter={tree.rail}"),
  );
  assert.deepEqual(violations(corpus), [
    "src/features/compare/BranchDiffView.tsx: no <DetailRail filter={<tree>.rail}>",
  ]);
});
