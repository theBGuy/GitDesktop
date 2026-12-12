// A popup whose focus manager puts its opening focus on the first tabbable
// lands on a link when a `<Markdown>` body leads it: Enter then follows the link
// and the link's preview card pops open unasked. So in every .tsx under src/
// (src/test/ and the vendored src/components/ui/ left out), a `<Markdown>` tag
// inside the element range of such a popup in the same file requires that
// popup's opening tag to pass `initialFocus`; the innermost enclosing popup is
// the one judged. Those popups: the vendored `DialogContent`, `SheetContent`,
// `AlertDialogContent` and `PopoverContent`, and a raw `<Name.Popup>` whose
// `Name` the file imports from `@base-ui/react/dialog`, `alert-dialog` or
// `popover` (aliases followed). Other Base UI parts' popups (preview card,
// tooltip, menu, select, combobox) take no opening focus onto body content and
// are skipped; a `.Popup` whose namespace resolves to no Base UI import fails.
// The compliant hosts are pinned in ROSTER as file, popup tag and count, so a
// new host, or a row whose host is gone, is a reviewed change either way.
// Fails closed on: a judged popup tag with a spread (the prop can't be seen),
// a tag or element that never ends, a roster file missing from the corpus, a
// corpus with zero files, `<Markdown>` tags or popups, `Markdown` or a
// vendored popup wrapper imported under an alias, and a namespace import of
// the Markdown module, a vendored ui module or the `@base-ui/react` root.
// Out of sight: a body reached through another component (the editor Preview
// and the diff panes' Markdown preview, which is why they are not hosts here;
// the card's own focus guard in markdown.tsx covers them), a popup passed in
// through a prop or `children`, a popup under another tag name (vaul's
// `DrawerContent` included), a `lazy()` alias of Markdown, a namespace import
// through a relative path, and whether the `initialFocus` value names a sound
// target.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  elementRanges,
  hasSpread,
  lineOf,
  loadCorpus,
  maskNonCode,
  ScanError,
  srcEntries,
  tagEnd,
} from "./lib/ts-mask.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VENDORED = "src/components/ui/";
const TESTS = "src/test/";

const MARKDOWN_OPEN = /<Markdown(?![\w.$-])/g;
const RAW_POPUP_OPEN = /<([A-Za-z_$][\w$]*)\.Popup(?![\w.$-])/g;
const VENDORED_POPUPS = [
  "DialogContent",
  "SheetContent",
  "AlertDialogContent",
  "PopoverContent",
];
/** Base UI parts whose popup puts its opening focus on the first tabbable. */
const FOCUS_PARTS = new Set(["dialog", "alert-dialog", "popover"]);
/** Names the scan reads by spelling, so an alias would hide them. */
const UNALIASABLE = new Set(["Markdown", ...VENDORED_POPUPS]);

/** The direct hosts: file, popup tag, how many such popups hold a body. */
const ROSTER = [
  ["src/features/updates/WhatsNew.tsx", "DialogContent", 1],
  ["src/features/automations/AutomationResultDialog.tsx", "DialogContent", 1],
  ["src/features/actions/DebugJobDialog.tsx", "DialogContent", 1],
  ["src/features/projects/BoardCard.tsx", "Popover.Popup", 1],
  ["src/features/projects/TableCell.tsx", "Popover.Popup", 1],
];

/** Modules whose namespace import would hide a name the scan reads by spelling
 *  (a Base UI part subpath's namespace is followed instead). */
const NAMESPACE_HIDES =
  /^@base-ui\/react$|^@\/components\/ui\/|^@\/components\/markdown\/markdown$/;

const IMPORT = /\bimport\s+(type\s+)?([\w$\s,{}*]*?)\s*from\s*(["'])/g;

/** `PascalCase` → `kebab-case`, the subpath Base UI exports a part under. */
const partPath = (name) =>
  name.replace(/[a-z0-9][A-Z]/g, (p) => `${p[0]}-${p[1]}`).toLowerCase();

/** Per file, the Base UI part each local name binds (`Popover` →
 *  `popover`), and the import forms the scan can't follow. Matched on the
 *  masked source; the specifier is read from the raw text between its quotes. */
function importsOf(rel, text, masked) {
  const parts = new Map();
  const hard = [];
  for (const m of masked.matchAll(IMPORT)) {
    if (m[1]) continue;
    const clause = m[2];
    const q = m.index + m[0].length - 1;
    const end = masked.indexOf(m[3], q + 1);
    if (end < 0) throw new ScanError(`${rel}: an import specifier never ends`);
    const from = text.slice(q + 1, end);
    const line = lineOf(text, m.index);
    const sub = /^@base-ui\/react(?:\/([\w-]+))?$/.exec(from);
    const ns = /\*\s*as\s+([\w$]+)/.exec(clause);
    if (ns && sub?.[1]) parts.set(ns[1], sub[1]);
    else if (ns && NAMESPACE_HIDES.test(from)) {
      hard.push(`${rel}:${line}: namespace import of ${from}`);
    }
    const braced = /\{([^}]*)\}/.exec(clause);
    for (const spec of braced ? braced[1].split(",") : []) {
      const a = /^\s*(type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(spec);
      if (!a || a[1]) continue;
      const local = a[3] ?? a[2];
      if (a[3] && UNALIASABLE.has(a[2])) {
        hard.push(`${rel}:${line}: ${a[2]} imported as ${a[3]}`);
      }
      if (sub) parts.set(local, sub[1] ?? partPath(a[2]));
    }
  }
  return { parts, hard };
}

/** Whether the opening tag at `masked[start, tagClose)` passes `name`: the
 *  attribute name not preceded by a name character, dot, colon or hyphen, its
 *  `=` not starting `==` or `=>`, and at brace depth 0 of the tag. Diverges
 *  from markdown-hosted-images-roster.test.mjs's `passesProp`, which it
 *  restates: there a nested element's prop (`render={<div initialFocus=…/>}`)
 *  would count as the popup's. */
function passesProp(masked, start, tagClose, name) {
  const tag = masked.slice(start, tagClose);
  const re = new RegExp(`(?<![\\w$.:-])${name}\\s*=(?![=>])`, "g");
  for (const m of tag.matchAll(re)) {
    let depth = 0;
    for (let i = 0; i < m.index; i++) {
      if (tag[i] === "{") depth++;
      else if (tag[i] === "}") depth--;
    }
    if (depth === 0) return true;
  }
  return false;
}

/** One file's judged popups, the compliant hosts (popup tag → count), the
 *  bodies under a popup with no `initialFocus`, and the unreadable forms. */
function scanFile(rel, text) {
  const masked = maskNonCode(text, true);
  const { parts, hard } = importsOf(rel, text, masked);
  const popups = [];
  const judged = new Set(VENDORED_POPUPS);
  for (const m of masked.matchAll(RAW_POPUP_OPEN)) {
    const part = parts.get(m[1]);
    if (part === undefined) {
      hard.push(
        `${rel}:${lineOf(text, m.index)}: <${m[1]}.Popup> names no Base UI import`,
      );
    } else if (FOCUS_PARTS.has(part)) judged.add(`${m[1]}.Popup`);
  }
  for (const name of judged) {
    for (const [from, to] of elementRanges(rel, text, masked, name)) {
      popups.push({ name, from, to });
    }
  }
  const hosts = new Map();
  const counted = new Set();
  const violations = [];
  let markdowns = 0;
  for (const m of masked.matchAll(MARKDOWN_OPEN)) {
    markdowns++;
    let inner;
    for (const p of popups) {
      if (p.from < m.index && m.index < p.to && (!inner || p.from > inner.from))
        inner = p;
    }
    if (!inner) continue;
    const close = tagEnd(masked, inner.from) + 1;
    const at = `${rel}:${lineOf(text, inner.from)}`;
    if (hasSpread(masked, inner.from, close)) {
      hard.push(`${at}: <${inner.name}> takes a spread over a <Markdown> body`);
    } else if (!passesProp(masked, inner.from, close, "initialFocus")) {
      violations.push(
        `${at}: <${inner.name}> renders <Markdown> with no initialFocus`,
      );
    } else if (!counted.has(inner.from)) {
      counted.add(inner.from);
      hosts.set(inner.name, (hosts.get(inner.name) ?? 0) + 1);
    }
  }
  return { hosts, violations, hard, markdowns, popups: popups.length };
}

function problems(files, roster = ROSTER) {
  if (files.size === 0) return ["the walk read zero files"];
  const out = [];
  const hosts = new Map();
  let markdowns = 0;
  let popups = 0;
  for (const [rel, text] of files) {
    const r = scanFile(rel, text);
    out.push(...r.hard, ...r.violations);
    markdowns += r.markdowns;
    popups += r.popups;
    if (r.hosts.size > 0) hosts.set(rel, r.hosts);
  }
  if (markdowns === 0) out.push("no <Markdown> tags found");
  if (popups === 0) out.push("no popup ranges found");
  const pinned = new Set();
  for (const [rel, name, count] of roster) {
    pinned.add(`${rel} ${name}`);
    if (!files.has(rel)) {
      out.push(`${rel}: roster file not in the corpus`);
      continue;
    }
    const got = hosts.get(rel)?.get(name) ?? 0;
    if (got !== count) {
      out.push(
        `${rel}: ${got} <${name}> host(s) of <Markdown>, roster says ${count}`,
      );
    }
  }
  for (const [rel, byName] of hosts) {
    for (const [name, count] of byName) {
      if (!pinned.has(`${rel} ${name}`)) {
        out.push(
          `${rel}: ${count} <${name}> host(s) of <Markdown> outside the roster`,
        );
      }
    }
  }
  return out;
}

const CORPUS = loadCorpus(
  srcEntries(
    ROOT,
    (rel) =>
      rel.endsWith(".tsx") &&
      !rel.startsWith(VENDORED) &&
      !rel.startsWith(TESTS),
  ),
);

test("every popup rendering <Markdown> directly names its initialFocus", () => {
  assert.deepEqual(problems(CORPUS), []);
});

/** `text` with the `initialFocus={…}` attribute of the popup tag that opens at
 *  the first match of `tag` removed. */
function withoutInitialFocus(text, tag) {
  const masked = maskNonCode(text, true);
  const s = masked.indexOf(tag);
  assert.ok(s >= 0, `no ${tag} tag`);
  const e = tagEnd(masked, s);
  const attr = /(?<![\w$.:-])initialFocus\s*=\s*/.exec(masked.slice(s, e));
  assert.ok(attr, `${tag} carries no initialFocus`);
  const open = s + attr.index + attr[0].length;
  assert.equal(masked[open], "{");
  let depth = 0;
  let close = open;
  for (; close < e; close++) {
    if (masked[close] === "{") depth++;
    else if (masked[close] === "}" && --depth === 0) break;
  }
  return text.slice(0, s + attr.index) + text.slice(close + 1);
}

test("C1: each roster host without its initialFocus is reported as exactly that host", () => {
  for (const [rel, name] of ROSTER) {
    const real = CORPUS.get(rel);
    assert.ok(real, `${rel} missing from the corpus`);
    const r = scanFile(rel, withoutInitialFocus(real, `<${name}`));
    assert.equal(r.violations.length, 1, rel);
    assert.match(
      r.violations[0],
      new RegExp(
        `^${rel}:\\d+: <${name.replace(".", "\\.")}> renders <Markdown> with no initialFocus$`,
      ),
    );
    assert.deepEqual(r.hard, [], rel);
    const files = new Map(CORPUS);
    files.set(rel, withoutInitialFocus(real, `<${name}`));
    assert.ok(
      problems(files).includes(r.violations[0]),
      `${rel}: the corpus run misses the dropped prop`,
    );
  }
});

test("C2: a body rendered outside the dialog, or a MarkdownEditor inside one, is no host", () => {
  for (const rel of [
    "src/features/projects/ProjectStatusStrip.tsx",
    "src/features/pulls/SubmitReviewDialog.tsx",
  ]) {
    const text = readFileSync(join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
    const r = scanFile(rel, text);
    assert.ok(r.popups > 0, `${rel}: no popup read`);
    assert.deepEqual([r.hosts.size, r.violations, r.hard], [0, [], []], rel);
  }
});

const DIALOG = 'import { DialogContent } from "@/components/ui/dialog";\n';
const MD = 'import { Markdown } from "@/components/markdown/markdown";\n';
const POPOVER = 'import { Popover } from "@base-ui/react/popover";\n';
const scanOf = (body) => scanFile("src/Synthetic.tsx", body);

test("C3: a body under DialogContent needs the prop; data-initialFocus is not it", () => {
  const ok = scanOf(
    `${DIALOG}${MD}const A = () => (\n  <DialogContent initialFocus={r}>\n    <Markdown>{x}</Markdown>\n  </DialogContent>\n);\n`,
  );
  assert.deepEqual([...ok.hosts], [["DialogContent", 1]]);
  assert.deepEqual(ok.violations, []);
  const bare = scanOf(
    `${DIALOG}${MD}const A = () => (\n  <DialogContent>\n    <Markdown>{x}</Markdown>\n  </DialogContent>\n);\n`,
  );
  assert.deepEqual(bare.violations, [
    "src/Synthetic.tsx:4: <DialogContent> renders <Markdown> with no initialFocus",
  ]);
  const data = scanOf(
    `${DIALOG}${MD}const A = () => (\n  <DialogContent data-initialFocus={r}>\n    <Markdown>{x}</Markdown>\n  </DialogContent>\n);\n`,
  );
  assert.equal(data.violations.length, 1);
  const editor = scanOf(
    `${DIALOG}const A = () => (\n  <DialogContent>\n    <MarkdownEditor value={x} />\n  </DialogContent>\n);\n`,
  );
  assert.deepEqual([editor.hosts.size, editor.violations], [0, []]);
});

test("C4: raw popovers are judged through their import, aliases included; other parts are skipped", () => {
  const raw = scanOf(
    `${POPOVER}${MD}const A = () => (\n  <Popover.Popup>\n    <Markdown>{x}</Markdown>\n  </Popover.Popup>\n);\n`,
  );
  assert.deepEqual(raw.violations, [
    "src/Synthetic.tsx:4: <Popover.Popup> renders <Markdown> with no initialFocus",
  ]);
  const aliased = scanOf(
    `import { Popover as P } from "@base-ui/react/popover";\n${MD}const A = () => (\n  <P.Popup>\n    <Markdown>{x}</Markdown>\n  </P.Popup>\n);\n`,
  );
  assert.equal(aliased.violations.length, 1);
  const barrel = scanOf(
    `import { AlertDialog } from "@base-ui/react";\n${MD}const A = () => (\n  <AlertDialog.Popup>\n    <Markdown>{x}</Markdown>\n  </AlertDialog.Popup>\n);\n`,
  );
  assert.equal(barrel.violations.length, 1);
  const preview = scanOf(
    `import { PreviewCard } from "@base-ui/react/preview-card";\n${MD}const A = () => (\n  <PreviewCard.Popup>\n    <Markdown>{x}</Markdown>\n  </PreviewCard.Popup>\n);\n`,
  );
  assert.deepEqual(
    [preview.popups, preview.violations, preview.hard],
    [0, [], []],
  );
});

test("C5: an unresolvable .Popup, a spread, or an aliased name fails closed", () => {
  const unresolved = scanOf(
    `${MD}const A = () => (\n  <Pop.Popup>\n    <Markdown>{x}</Markdown>\n  </Pop.Popup>\n);\n`,
  );
  assert.deepEqual(unresolved.hard, [
    "src/Synthetic.tsx:3: <Pop.Popup> names no Base UI import",
  ]);
  const spread = scanOf(
    `${DIALOG}${MD}const A = () => (\n  <DialogContent {...p} initialFocus={r}>\n    <Markdown>{x}</Markdown>\n  </DialogContent>\n);\n`,
  );
  assert.deepEqual(spread.hard, [
    "src/Synthetic.tsx:4: <DialogContent> takes a spread over a <Markdown> body",
  ]);
  const aliasMd = scanOf(
    `import { Markdown as Md } from "@/components/markdown/markdown";\n`,
  );
  assert.deepEqual(aliasMd.hard, [
    "src/Synthetic.tsx:1: Markdown imported as Md",
  ]);
  for (const from of [
    "@base-ui/react",
    "@/components/ui/dialog",
    "@/components/ui/alert-dialog",
    "@/components/markdown/markdown",
  ]) {
    assert.deepEqual(scanOf(`import * as Ns from "${from}";\n`).hard, [
      `src/Synthetic.tsx:1: namespace import of ${from}`,
    ]);
  }
  const partNs = scanOf(
    `import * as P from "@base-ui/react/popover";\n${MD}const A = () => (\n  <P.Popup>\n    <Markdown>{x}</Markdown>\n  </P.Popup>\n);\n`,
  );
  assert.deepEqual(partNs.hard, []);
  assert.equal(partNs.violations.length, 1);
  const aliasDialog = scanOf(
    'import { DialogContent as Body } from "@/components/ui/dialog";\n',
  );
  assert.deepEqual(aliasDialog.hard, [
    "src/Synthetic.tsx:1: DialogContent imported as Body",
  ]);
});

test("C6: the innermost enclosing popup is the one judged", () => {
  const innerBare = scanOf(
    `${DIALOG}${POPOVER}${MD}const A = () => (\n  <DialogContent initialFocus={r}>\n    <Popover.Popup>\n      <Markdown>{x}</Markdown>\n    </Popover.Popup>\n  </DialogContent>\n);\n`,
  );
  assert.deepEqual(innerBare.violations, [
    "src/Synthetic.tsx:6: <Popover.Popup> renders <Markdown> with no initialFocus",
  ]);
  const innerSet = scanOf(
    `${DIALOG}${POPOVER}${MD}const A = () => (\n  <DialogContent>\n    <Popover.Popup initialFocus={r}>\n      <Markdown>{x}</Markdown>\n    </Popover.Popup>\n  </DialogContent>\n);\n`,
  );
  assert.deepEqual(
    [[...innerSet.hosts], innerSet.violations],
    [[["Popover.Popup", 1]], []],
  );
});

test("C7: roster drift either way, a missing roster file and an empty corpus fail", () => {
  const rel = "src/features/updates/WhatsNew.tsx";
  const extra = new Map(CORPUS);
  extra.set(
    "src/Synthetic.tsx",
    `${DIALOG}${MD}const A = () => (\n  <DialogContent initialFocus={r}>\n    <Markdown>{x}</Markdown>\n  </DialogContent>\n);\n`,
  );
  assert.deepEqual(problems(extra), [
    "src/Synthetic.tsx: 1 <DialogContent> host(s) of <Markdown> outside the roster",
  ]);
  const missing = new Map(CORPUS);
  missing.delete(rel);
  assert.deepEqual(problems(missing), [
    `${rel}: roster file not in the corpus`,
  ]);
  const stale = [
    ...ROSTER,
    ["src/features/updates/WhatsNew.tsx", "SheetContent", 1],
  ];
  assert.deepEqual(problems(CORPUS, stale), [
    `${rel}: 0 <SheetContent> host(s) of <Markdown>, roster says 1`,
  ]);
  assert.deepEqual(problems(new Map()), ["the walk read zero files"]);
  const empty = new Map([["src/Synthetic.tsx", "export const x = 1;\n"]]);
  assert.deepEqual(problems(empty, []), [
    "no <Markdown> tags found",
    "no popup ranges found",
  ]);
  assert.throws(
    () => scanOf(`${DIALOG}${MD}const A = () => (\n  <DialogContent\n`),
    ScanError,
  );
});

test("C8: a prop on a nested element in the tag is not the popup's", () => {
  const nested = scanOf(
    `${POPOVER}${MD}const A = () => (\n  <Popover.Popup render={<div initialFocus={r} />}>\n    <Markdown>{x}</Markdown>\n  </Popover.Popup>\n);\n`,
  );
  assert.deepEqual(nested.violations, [
    "src/Synthetic.tsx:4: <Popover.Popup> renders <Markdown> with no initialFocus",
  ]);
});

test("C9: a comparison or an arrow is not the prop, and type-only imports are skipped", () => {
  const prop = (tag) => passesProp(tag, 0, tag.length, "initialFocus");
  assert.deepEqual(
    [
      prop("<X initialFocus==r>"),
      prop("<X initialFocus=>r>"),
      prop("<X initialFocus = {r}>"),
    ],
    [false, false, true],
  );
  const typeOnly = scanOf(
    'import type { Markdown as Md } from "@/components/markdown/markdown";\n',
  );
  const typeSpec = scanOf(
    'import { type DialogContent as Body } from "@/components/ui/dialog";\n',
  );
  assert.deepEqual([typeOnly.hard, typeSpec.hard], [[], []]);
});
