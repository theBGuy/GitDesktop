// Every single-choice combobox in src/ that renders a combobox trigger wires
// `useTypeToOpen` (src/components/use-type-to-open.ts): its trigger spreads the
// hook's `trigger`, its search box the hook's `input`, and its root is
// controlled by the state the hook reads. Without it a letter typed on the
// closed button picks a row blind, through Base UI's own typeahead.
// A file is found by its trigger tag (`<ComboboxTrigger`, or `.Trigger` on a
// Base UI Combobox namespace) and classified by its roots: `multiple` on every
// root exempts it, since Base UI runs no typeahead there. A file that can't be
// classified fails: no root beside the trigger, roots of both kinds, `multiple`
// with a value, a spread on a root, a renamed or namespace import, or more than
// one single-choice root.
// Wrongly rejected: a single-choice combobox whose input sits outside its popup,
// where the hook does not apply.
// Not covered: a trigger or root reached through a wrapper component of
// another name, the vendored folder's own, a re-export or a dynamic import,
// `React.createElement`, a component held in a variable, and a later spread that
// overrides the hook's props.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  escapeRe,
  lineOf,
  loadCorpus,
  maskNonCode,
  ScanError,
  srcEntries,
  tagEnd,
} from "./lib/ts-mask.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOOK = "src/components/use-type-to-open.ts";
const UI = "@/components/ui/combobox";
// The two modules by the end of their path, so a relative import counts.
const UI_MODULE = /(?:^|\/)combobox(?:\.tsx?)?$/;
const BASE_MODULE = /(?:^|\/)@base-ui\/react(?:\/combobox)?$/;

/** The end of a tag's name and type arguments, whose `>` would otherwise read
 *  as the tag's own. */
function afterTypeArgs(rel, text, masked, at) {
  let i = at;
  while (/\s/.test(masked[i] ?? "")) i++;
  if (masked[i] !== "<") return at;
  let depth = 0;
  for (; i < masked.length; i++) {
    if (masked[i] === "<") depth++;
    else if (masked[i] === ">" && masked[i - 1] !== "=" && --depth === 0)
      return i + 1;
  }
  throw new ScanError(`${rel}:${lineOf(text, at)}: type arguments never end`);
}

/** The attribute text of every opening tag named one of `names`, with each
 *  attribute value blanked but the spreads kept: `[line, attributes]`. */
function tagsOf(rel, text, masked, names) {
  const out = [];
  if (names.length === 0) return out;
  const open = new RegExp(
    `<(?:${names.map(escapeRe).join("|")})(?![\\w.$-])`,
    "g",
  );
  for (const m of masked.matchAll(open)) {
    const from = afterTypeArgs(rel, text, masked, m.index + m[0].length);
    const end = tagEnd(masked, from - 1);
    if (end < 0)
      throw new ScanError(`${rel}:${lineOf(text, m.index)}: tag never ends`);
    let depth = 0;
    let attributes = "";
    for (let i = from; i < end; i++) {
      if (masked[i] === "{") {
        const spread =
          depth === 0 && /^\{\s*(\.\.\.[^{}]*)\}/.exec(masked.slice(i, end));
        if (spread) attributes += ` {${spread[1].replace(/\s+/g, "")}} `;
        else if (depth === 0 && /^\{\s*\.\.\./.test(masked.slice(i, end)))
          attributes += " {...?} ";
        depth++;
      } else if (masked[i] === "}") depth--;
      else if (depth === 0) attributes += masked[i];
    }
    out.push([lineOf(text, m.index), attributes]);
  }
  return out;
}

const has = (attributes, name) =>
  new RegExp(`(?:^|\\s)${name}(?![\\w-])`).test(attributes);

/** The Base UI Combobox namespaces a file binds, and the import, if any, that
 *  hides a part from a scan that knows them by name. */
function importsOf(text, masked) {
  const namespaces = [];
  let hidden = null;
  for (const m of masked.matchAll(
    /\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?(?:\{([^}]*)\}|\*\s*as\s+[\w$]+)\s*from\s*(["'])/g,
  )) {
    const at = m.index + m[0].length;
    const from = text.slice(at, text.indexOf(m[2], at));
    const base = BASE_MODULE.test(from);
    const vendored = !base && UI_MODULE.test(from);
    if (!base && !vendored) continue;
    if (m[1] === undefined) {
      hidden = "imports a combobox module as a namespace";
      continue;
    }
    for (const item of m[1].split(",")) {
      const [name, , local = name] = item
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+/);
      if (base && name === "Combobox") namespaces.push(local);
      if (vendored && local !== name)
        hidden = "renames a vendored combobox part";
    }
  }
  return { namespaces, hidden };
}

/** Null for a file with no combobox trigger, else its kind and what is wrong. */
function classify(rel, text) {
  // Masking is strict, so only files that name a combobox pay for it.
  if (!/combobox/i.test(text)) return null;
  const masked = maskNonCode(text, true);
  const { namespaces, hidden } = importsOf(text, masked);
  if (hidden) return { kind: "unknown", problems: [hidden] };
  const tags = (part, vendored) =>
    tagsOf(rel, text, masked, [
      vendored,
      ...namespaces.map((ns) => `${ns}.${part}`),
    ]);
  const triggers = tags("Trigger", "ComboboxTrigger");
  if (triggers.length === 0) return null;
  const roots = tags("Root", "Combobox");
  const unknown = (why) => ({ kind: "unknown", problems: [why] });
  if (roots.length === 0) return unknown("a trigger without a root beside it");
  if (roots.some(([, a]) => /\{\.\.\./.test(a)))
    return unknown("a spread on the root can hide `multiple`");
  if (roots.some(([, a]) => /(?:^|\s)multiple\s*=/.test(a)))
    return unknown("`multiple` takes a value");
  const multiple = roots.filter(([, a]) => has(a, "multiple")).length;
  if (multiple === roots.length) return { kind: "multiple", problems: [] };
  if (multiple > 0) return unknown("roots of both kinds in one file");
  if (roots.length > 1) return unknown("more than one single-choice root");

  const problems = [];
  const hook = /\bconst\s+(\w+)\s*=\s*useTypeToOpen\s*\(/.exec(masked)?.[1];
  if (!hook) problems.push("no `const … = useTypeToOpen(…)`");
  if (!has(roots[0][1], "open") || !has(roots[0][1], "onOpenChange"))
    problems.push("the root isn't controlled by `open` and `onOpenChange`");
  const parts = [
    ["trigger", triggers],
    ["input", tags("Input", "ComboboxInput")],
  ];
  for (const [part, found] of parts) {
    if (found.length !== 1) {
      problems.push(`${found.length} ${part} tags, wanted 1`);
      continue;
    }
    const [line, attributes] = found[0];
    if (!attributes.includes(`{...${hook}.${part}}`))
      problems.push(`line ${line}: the ${part} doesn't spread the hook's`);
    for (const own of ["ref", "onKeyDown"])
      if (has(attributes, own))
        problems.push(`line ${line}: the ${part} has its own ${own}`);
  }
  return { kind: "single", problems };
}

function scan(files) {
  const kinds = { single: [], multiple: [], unknown: [] };
  const problems = files.size === 0 ? ["the walk read zero files"] : [];
  for (const [rel, text] of files) {
    const got = classify(rel, text);
    if (!got) continue;
    kinds[got.kind].push(rel);
    problems.push(...got.problems.map((why) => `${rel}: ${why}`));
  }
  return { kinds, problems };
}

const CORPUS = loadCorpus(
  srcEntries(
    ROOT,
    (rel) =>
      rel.endsWith(".tsx") &&
      !rel.startsWith("src/components/ui/") &&
      !rel.startsWith("src/test/"),
  ),
);
const COMPARE = "src/features/compare/CompareBranchCombobox.tsx";
const LABELS = "src/features/conversations/LabelPicker.tsx";

/** The problems after `from` became `to` once in `rel`, the rest untouched. */
function mutate(rel, from, to) {
  const real = CORPUS.get(rel);
  assert.ok(real, `${rel} missing`);
  assert.equal(real.split(from).length, 2, `${rel}: one ${from}`);
  return scan(new Map([...CORPUS, [rel, real.replace(from, () => to)]]))
    .problems;
}

test("every single-choice combobox trigger wires useTypeToOpen", () => {
  assert.deepEqual(scan(CORPUS).problems, []);
});

test("the scan sees pickers of both kinds, and the hook is where it says", () => {
  const { kinds } = scan(CORPUS);
  assert.ok(kinds.single.includes(COMPARE), kinds.single.join(", "));
  assert.ok(kinds.multiple.includes(LABELS), kinds.multiple.join(", "));
  const [[, hook] = []] = [...srcEntries(ROOT, (rel) => rel === HOOK)];
  assert.match(hook ?? "", /export function useTypeToOpen\(/);
});

test("mutation: a trigger or an input without the hook's spread fails", () => {
  for (const [part, spread] of [
    ["trigger", "{...typeToOpen.trigger}"],
    ["input", "{...typeToOpen.input}"],
  ]) {
    const got = mutate(COMPARE, spread, "");
    assert.equal(got.length, 1, got.join("\n"));
    assert.match(got[0], new RegExp(`the ${part} doesn't spread the hook's`));
    // Named in a comment, or in another prop's value, it wires nothing.
    assert.equal(mutate(COMPARE, spread, `/* ${spread} */`).length, 1);
    assert.equal(mutate(COMPARE, spread, `data-x={{ ${spread} }}`).length, 1);
  }
});

test("mutation: a ref or a key handler beside the spread fails", () => {
  for (const own of ["ref={x}", "onKeyDown={x}"]) {
    const spread = "{...typeToOpen.trigger}";
    const got = mutate(COMPARE, spread, `${spread} ${own}`);
    assert.equal(got.length, 1, got.join("\n"));
    assert.match(got[0], /the trigger has its own/);
  }
});

test("mutation: a multi-select root that loses `multiple` fails", () => {
  const got = mutate(LABELS, "\n      multiple\n", "\n");
  assert.ok(got.length > 0);
  assert.ok(
    got.every((line) => line.startsWith(LABELS)),
    got.join("\n"),
  );
});

const NEW = "src/features/zz/New.tsx";
const picker = ({
  root = "<Combobox items={x} open={o} onOpenChange={s}>",
  close = "</Combobox>",
  hook = "const t = useTypeToOpen({ open: o, onOpenChange: s });",
  imports = `import { Combobox, ComboboxInput, ComboboxTrigger } from "${UI}";`,
  trigger = "<ComboboxTrigger {...t.trigger}>x</ComboboxTrigger>",
  input = "<ComboboxInput {...t.input} />",
} = {}) =>
  `${imports}\nexport function New() {\n  ${hook}\n  return (\n    ${root}\n      ${trigger}\n      ${input}\n    ${close}\n  );\n}\n`;
const only = (src) => scan(new Map([[NEW, src]])).problems;

test("a new single-choice file passes with the hook and fails without it", () => {
  assert.deepEqual(only(picker()), []);
  const got = only(
    picker({
      hook: "",
      trigger: "<ComboboxTrigger>x</ComboboxTrigger>",
      input: "<ComboboxInput />",
    }),
  );
  assert.equal(got.length, 3, got.join("\n"));
  assert.match(got[0], /no `const … = useTypeToOpen/);
  assert.match(only(picker({ root: "<Combobox items={x}>" }))[0], /controlled/);
});

test("a Base UI namespace under any name is read, type arguments included", () => {
  const base = {
    imports: 'import { Combobox as Base } from "@base-ui/react";',
    root: "<Base.Root<Item, () => void> open={o} onOpenChange={s}>",
    close: "</Base.Root>",
    input: "<Base.Input {...t.input} />",
  };
  const wired = "<Base.Trigger {...t.trigger}>x</Base.Trigger>";
  assert.deepEqual(only(picker({ ...base, trigger: wired })), []);
  const bare = "<Base.Trigger>x</Base.Trigger>";
  assert.equal(only(picker({ ...base, trigger: bare })).length, 1);
  const many = "<Base.Root<Item, true> multiple items={x}>";
  assert.deepEqual(only(picker({ ...base, trigger: bare, root: many })), []);
});

test("fails closed on a file it can't classify", () => {
  const cases = [
    [{ root: "<div>", close: "</div>" }, /without a root/],
    [{ root: "<Combobox {...p}>" }, /spread on the root/],
    [{ root: "<Combobox multiple={m}>" }, /takes a value/],
    [
      {
        root: "<><Combobox multiple></Combobox><Combobox>",
        close: "</Combobox></>",
      },
      /both kinds/,
    ],
    [
      { root: "<><Combobox></Combobox><Combobox>", close: "</Combobox></>" },
      /more than one/,
    ],
    [
      { imports: `import { ComboboxTrigger as T } from "${UI}";` },
      /renames a vendored/,
    ],
    [
      {
        imports: `import * as C from "${UI}";`,
        root: "<C.Combobox items={x}>",
        close: "</C.Combobox>",
        trigger: "<C.ComboboxTrigger>x</C.ComboboxTrigger>",
        input: "<C.ComboboxInput />",
      },
      /as a namespace/,
    ],
    [
      {
        imports: 'import * as Base from "@base-ui/react";',
        root: "<Base.Combobox.Root items={x}>",
        close: "</Base.Combobox.Root>",
        trigger: "<Base.Combobox.Trigger>x</Base.Combobox.Trigger>",
        input: "<Base.Combobox.Input />",
      },
      /as a namespace/,
    ],
    [
      {
        imports:
          'import { Combobox, ComboboxInput, ComboboxTrigger as T } from "../../components/ui/combobox";',
        trigger: "<T>x</T>",
      },
      /renames a vendored/,
    ],
  ];
  for (const [change, why] of cases) {
    const got = only(picker(change));
    assert.equal(got.length, 1, got.join("\n"));
    assert.match(got[0], why);
  }
  assert.throws(
    () => only('import "combobox";\nconst a = <Combobox'),
    ScanError,
  );
  assert.deepEqual(scan(new Map()).problems, ["the walk read zero files"]);
});
