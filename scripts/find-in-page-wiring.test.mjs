// Pins how each find-in-page adopter wires its hook's result, read from its
// JSX through the installed TypeScript parser, so a comment, a look-alike
// attribute name (`data-ref=`) or a standalone call never counts as wiring.
// Each reading-pane host binds useFindScope's one call to a const, and:
// - its pane elements are exactly the elements whose `onKeyDown` attribute is
//   `.onPaneKeyDown` (or a const alias of it); there is at least one;
// - every pane element's `ref` attaches `.paneRef`: directly or through a
//   const alias, as an inline callback calling it with its own first
//   parameter, or as a const `useCallback` of such a callback (a call inside
//   a nested function does not count: the ref callback never runs it);
// - some element's `ref` is `.rootRef`, and `.bar` is rendered as a JSX
//   child.
// Each list filter input file binds `useFindFromFilter()` to a const and
// passes it as an `onKeyDown` attribute. Which element takes it is a blind
// spot (a type name can't tell a field from its group): the handler is pinned
// instead to return on a press outside a text field before it reads the
// chord. The two rosters are read from scripts/find-in-page.test.mjs, whose
// installless test checks that they list every importer of either hook.
// SCOPE_OPTIONS pins the options a host passes that keep find off a pane with
// no prose to search (`watchProse`) and off a Raw diff's filter chord
// (`filterChord`).
//
// The guards job runs this file with no node_modules: there every test skips,
// and frontend.yml's installed step, which sets GD_EXPECT_DEPS, is its
// enforced run, where an unresolvable typescript fails instead.
//
// A pinned attribute must be its element's only one of that name, with no
// spread after it but a SAFE_SPREADS helper call.
//
// The pins read syntax, not reachability or types, so they don't see wiring
// in a dead branch (`{false && ...}`, an unused JSX const, a call under
// `if (false)` or after `return`), a decoy element carrying both attributes
// while the real pane's handler is wrapped, a pane that is a component
// element rather than a DOM element, the bar passed inside a fragment in a
// prop, or a shadowed name (members match the bound name anywhere in the
// file). Whether the refs land on what the user reads is a live drive's job.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/** The installed typescript, or null where node_modules is absent: every
 *  test then skips (node:test reads `skip` when `test()` runs, so this
 *  settles before the first call). */
let ts = null;
let skip = false;
try {
  ts = (await import("typescript")).default;
} catch (err) {
  if (process.env.GD_EXPECT_DEPS || err?.code !== "ERR_MODULE_NOT_FOUND")
    throw err;
  skip =
    "needs node_modules (typescript), frontend.yml's installed step is the enforced run";
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROSTER_FILE = "scripts/find-in-page.test.mjs";

/** Line endings folded to LF, so a mutation anchor written with `\n` matches
 *  a CRLF checkout too. */
const lf = (text) => text.replace(/\r\n/g, "\n");

/** A source file's LF-folded text; fails on a missing or empty file. */
function readSource(rel) {
  const text = readFileSync(join(REPO_ROOT, rel), "utf8");
  assert.ok(text.trim().length > 0, `${rel}: empty`);
  return lf(text);
}

/** Replaces every occurrence of `from`, asserting there are exactly `count`,
 *  so a control never runs unmutated. */
function replaceCount(source, from, to, count = 1) {
  const parts = lf(source).split(from);
  assert.equal(parts.length - 1, count, `expected ${count} "${from}"`);
  return parts.join(to);
}

/** Replaces only the `n`th (0-based) of exactly `count` occurrences. */
function replaceNth(source, from, to, n, count) {
  const parts = lf(source).split(from);
  assert.equal(parts.length - 1, count, `expected ${count} "${from}"`);
  return parts
    .map((p, i) => (i === 0 ? p : (i === n + 1 ? to : from) + p))
    .join("");
}

/** The source parsed as TSX (JS for an .mjs file); a parse error throws, so a
 *  broken mutation can never pass as unwired. */
function parse(text, file) {
  const kind = file.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TSX;
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  // A runtime property of TypeScript's SourceFile, absent from its .d.ts.
  const [diag] = sf.parseDiagnostics;
  if (diag)
    throw new Error(
      `${file}: does not parse: ${ts.flattenDiagnosticMessageText(diag.messageText, " ")}`,
    );
  return sf;
}

/** Every node under `root`. */
function nodes(root) {
  const out = [];
  const visit = (n) => {
    out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

const bare = (e) => {
  let x = e;
  while (x && ts.isParenthesizedExpression(x)) x = x.expression;
  return x;
};

const lineOf = (sf, node) =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

/** Every `const <identifier> = <initializer>` declaration in the file. */
const constDecls = (all) =>
  all.filter(
    (n) =>
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      ts.isVariableDeclarationList(n.parent) &&
      (n.parent.flags & ts.NodeFlags.Const) !== 0,
  );

const isCallOf = (e, name) =>
  !!e &&
  ts.isCallExpression(e) &&
  ts.isIdentifier(e.expression) &&
  e.expression.text === name;

/** Whether `e` is exactly `<obj>.<member>`. */
function isMemberOf(e, obj, member) {
  const x = bare(e);
  return (
    !!x &&
    ts.isPropertyAccessExpression(x) &&
    ts.isIdentifier(x.expression) &&
    x.expression.text === obj &&
    ts.isIdentifier(x.name) &&
    x.name.text === member
  );
}

/** A test for `<find>.<member>` or an identifier declared `const X =
 *  <find>.<member>` in the file. */
function memberReader(decls, find, member) {
  const aliases = new Set(
    decls
      .filter((d) => isMemberOf(d.initializer, find, member))
      .map((d) => d.name.text),
  );
  return (e) => {
    const x = bare(e);
    return (
      isMemberOf(x, find, member) ||
      (!!x && ts.isIdentifier(x) && aliases.has(x.text))
    );
  };
}

/** The real JSX attributes named exactly `name` (`data-ref` is another name). */
const jsxAttrs = (all, name) =>
  all.filter((n) => ts.isJsxAttribute(n) && n.name.getText() === name);

/** Helpers whose call may be spread after a pinned attribute, by the file
 *  that declares each; their declared return type must name neither `ref`
 *  nor `onKeyDown` (pinned below). */
const SAFE_SPREADS = { heldParentProps: "src/components/held-frame.tsx" };

/** Why React may not apply `attr` on its element, or null: another attribute
 *  of the same name (refused before or after, so the pinned one is the only
 *  one), or a spread after it that isn't a SAFE_SPREADS call. A spread before
 *  it is fine: the named attribute wins. */
function overrideOf(attr) {
  const props = attr.parent.properties;
  const name = attr.name.getText();
  if (
    props.some(
      (p) => p !== attr && ts.isJsxAttribute(p) && p.name.getText() === name,
    )
  )
    return `a second ${name} attribute`;
  const later = props.slice(props.indexOf(attr) + 1).find((p) => {
    if (!ts.isJsxSpreadAttribute(p)) return false;
    const x = bare(p.expression);
    return !(
      x &&
      ts.isCallExpression(x) &&
      ts.isIdentifier(x.expression) &&
      Object.hasOwn(SAFE_SPREADS, x.expression.text)
    );
  });
  return later ? `a spread after ${name}` : null;
}

/** Fails unless some of `attrs` (each already wired) is not overridden. */
function assertKept(sf, file, attrs) {
  const reasons = attrs.map(overrideOf);
  const i = reasons.indexOf(null);
  assert.ok(
    i >= 0,
    `${file}:${lineOf(sf, attrs[0])}: ${attrs[0].name.getText()} can be overridden on its element (${reasons[0]})`,
  );
}

/** An attribute's `{...}` expression, or undefined for a string or a bare
 *  attribute. */
const attrValue = (a) =>
  a.initializer && ts.isJsxExpression(a.initializer)
    ? a.initializer.expression
    : undefined;

/** Whether `fn` is an arrow or function expression whose body calls
 *  `isTarget` with the function's own first parameter: as an expression body,
 *  or anywhere in a block body outside a nested function. */
function callsWithOwnParam(fn, isTarget) {
  if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)))
    return false;
  const first = fn.parameters[0];
  if (!first || !ts.isIdentifier(first.name)) return false;
  const param = first.name.text;
  const isCall = (n) => {
    const x = bare(n);
    if (!x || !ts.isCallExpression(x) || !isTarget(x.expression)) return false;
    const [arg, ...rest] = x.arguments;
    const a = bare(arg);
    return rest.length === 0 && !!a && ts.isIdentifier(a) && a.text === param;
  };
  if (!ts.isBlock(fn.body)) return isCall(fn.body);
  let found = false;
  const visit = (n) => {
    if (found || ts.isFunctionLike(n)) return;
    if (isCall(n)) found = true;
    else ts.forEachChild(n, visit);
  };
  ts.forEachChild(fn.body, visit);
  return found;
}

/** Pins one reading-pane host; returns its pane element count. */
function pinPaneHost(text, file) {
  const sf = parse(lf(text), file);
  const all = nodes(sf);
  const calls = all.filter((n) => isCallOf(n, "useFindScope"));
  assert.equal(calls.length, 1, `${file}: calls useFindScope exactly once`);
  const decl = calls[0].parent;
  assert.ok(
    ts.isVariableDeclaration(decl) &&
      decl.initializer === calls[0] &&
      constDecls([decl]).length === 1,
    `${file}: binds useFindScope's result to a const`,
  );
  const find = decl.name.text;
  const decls = constDecls(all);
  const isPaneRef = memberReader(decls, find, "paneRef");
  const isPaneKeyDown = memberReader(decls, find, "onPaneKeyDown");
  const wiresPaneRef = (e) => {
    const x = bare(e);
    if (!x) return false;
    if (isPaneRef(x) || callsWithOwnParam(x, isPaneRef)) return true;
    return (
      ts.isIdentifier(x) &&
      decls.some(
        (d) =>
          d.name.text === x.text &&
          isCallOf(d.initializer, "useCallback") &&
          callsWithOwnParam(bare(d.initializer.arguments[0]), isPaneRef),
      )
    );
  };
  const keyDowns = jsxAttrs(all, "onKeyDown").filter((a) =>
    isPaneKeyDown(attrValue(a)),
  );
  assert.ok(
    keyDowns.length > 0,
    `${file}: no element takes .onPaneKeyDown as its onKeyDown`,
  );
  for (const keyDown of keyDowns) {
    // An attribute's parent is the JsxAttributes list; its parent the tag.
    const tag = keyDown.parent.parent;
    const refs = tag.attributes.properties.filter(
      (p) =>
        ts.isJsxAttribute(p) &&
        p.name.getText() === "ref" &&
        wiresPaneRef(attrValue(p)),
    );
    assert.ok(
      refs.length > 0,
      `${file}:${lineOf(sf, tag)}: the pane element's ref does not attach .paneRef`,
    );
    assertKept(sf, file, [keyDown]);
    assertKept(sf, file, refs);
  }
  const roots = jsxAttrs(all, "ref").filter((a) =>
    isMemberOf(attrValue(a), find, "rootRef"),
  );
  assert.ok(roots.length > 0, `${file}: no element's ref is .rootRef`);
  assertKept(sf, file, roots);
  assert.ok(
    all.some(
      (n) =>
        ts.isJsxExpression(n) &&
        isMemberOf(n.expression, find, "bar") &&
        (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent)),
    ),
    `${file}: .bar is not rendered as a JSX child`,
  );
  return keyDowns.length;
}

/** Pins one list filter input file; returns how many onKeyDown attributes
 *  pass the handler. */
function pinFilterInput(text, file) {
  const sf = parse(lf(text), file);
  const all = nodes(sf);
  const decl = constDecls(all).find(
    (d) =>
      isCallOf(d.initializer, "useFindFromFilter") &&
      d.initializer.arguments.length === 0,
  );
  assert.ok(decl, `${file}: binds useFindFromFilter()`);
  const inputs = jsxAttrs(all, "onKeyDown").filter((a) => {
    const v = bare(attrValue(a));
    return !!v && ts.isIdentifier(v) && v.text === decl.name.text;
  });
  assert.ok(
    inputs.length > 0,
    `${file}: no onKeyDown attribute passes ${decl.name.text} (blind spot: which element takes it is not read; the handler acts only on a press in a text field inside that element)`,
  );
  assertKept(sf, file, inputs);
  return inputs.length;
}

/** Fails unless the helper's declared return type is an object type naming
 *  neither `ref` nor `onKeyDown`. */
function pinSafeSpread(text, file, name) {
  const all = nodes(parse(lf(text), file));
  const fns = all.filter(
    (n) => ts.isFunctionDeclaration(n) && n.name?.text === name,
  );
  assert.equal(fns.length, 1, `${file}: one function ${name}`);
  const type = fns[0].type;
  assert.ok(
    type && ts.isTypeLiteralNode(type),
    `${file}: ${name} declares no object return type`,
  );
  const keys = type.members.map((m) =>
    m.name?.getText().replace(/^["']|["']$/g, ""),
  );
  assert.ok(
    keys.every((k) => k && k !== "ref" && k !== "onKeyDown"),
    `${file}: ${name}'s return type may carry ref or onKeyDown`,
  );
}

/** A string-array roster `const <name> = [...]` read from `text`, which
 *  defaults to ROSTER_FILE's source. */
function roster(name, text = readSource(ROSTER_FILE)) {
  const all = nodes(parse(text, ROSTER_FILE));
  const decls = constDecls(all).filter((d) => d.name.text === name);
  assert.equal(decls.length, 1, `${ROSTER_FILE}: one const ${name}`);
  const list = decls[0].initializer;
  assert.ok(ts.isArrayLiteralExpression(list), `${name}: not an array`);
  return list.elements.map((e) => {
    assert.ok(ts.isStringLiteral(e), `${name}: a non-string entry`);
    return e.text;
  });
}

const M = {
  call: /calls useFindScope exactly once/,
  bind: /binds useFindScope's result/,
  pane: /no element takes \.onPaneKeyDown/,
  ref: /the pane element's ref does not attach \.paneRef/,
  root: /no element's ref is \.rootRef/,
  bar: /\.bar is not rendered as a JSX child/,
  filterBind: /binds useFindFromFilter\(\)/,
  filterKey: /no onKeyDown attribute passes/,
  secondRef: /ref can be overridden on its element \(a second ref attribute\)/,
  spreadRef: /ref can be overridden on its element \(a spread after ref\)/,
  secondKey:
    /onKeyDown can be overridden on its element \(a second onKeyDown attribute\)/,
  spreadKey:
    /onKeyDown can be overridden on its element \(a spread after onKeyDown\)/,
};

const HELP = "src/features/help/HelpScreen.tsx";
const DISCUSSION = "src/features/discussions/DiscussionView.tsx";
const REMOTE_PR = "src/features/pulls/RemotePrView.tsx";
const REMOTE_ISSUE = "src/features/issues/RemoteIssueView.tsx";
const TAG_DETAIL = "src/features/tags/TagDetailView.tsx";
const FINDING = "src/features/security-findings/FindingDetailView.tsx";
const TAGS_PANEL = "src/features/tags/TagsPanel.tsx";

test("each reading-pane host wires its pane, search root and bar in JSX", {
  skip,
}, () => {
  const hosts = roster("PANE_HOSTS");
  assert.equal(hosts.length, 18);
  const counts = hosts.map((file) => [
    file,
    pinPaneHost(readSource(file), file),
  ]);
  assert.equal(counts.length, 18, "hosts visited");
  for (const [file, n] of counts) assert.ok(n > 0, `${file}: no pane element`);
  assert.equal(Object.fromEntries(counts)[FINDING], 5);
});

test("each list filter input passes the find handler as its onKeyDown", {
  skip,
}, () => {
  const files = roster("FILTER_INPUTS");
  assert.equal(files.length, 8);
  const counts = files.map((file) => pinFilterInput(readSource(file), file));
  assert.equal(counts.length, 8, "filter files visited");
  for (const n of counts) assert.ok(n > 0);
});

test("control: the rail's field group without the find handler fails", {
  skip,
}, () => {
  const file = "src/components/detail-rail.tsx";
  const text = replaceCount(
    readSource(file),
    " onKeyDown={findFromFilter}>",
    ">",
  );
  assert.throws(
    () => pinFilterInput(text, file),
    /no onKeyDown attribute passes findFromFilter/,
  );
});

test("control: the Changes filter input without the find handler fails", {
  skip,
}, () => {
  const file = "src/features/repository/ChangesPanel.tsx";
  const text = replaceCount(
    readSource(file),
    "                onKeyDown={findFromFilter}\n",
    "",
  );
  assert.throws(
    () => pinFilterInput(text, file),
    /no onKeyDown attribute passes findFromFilter/,
  );
});

test("control: a look-alike attribute, a comment or a standalone call does not wire", {
  skip,
}, () => {
  const fails = (file, text, message) =>
    assert.throws(() => pinPaneHost(text, file), message, file);
  const help = readSource(HELP);
  const standalone = "\nfind.paneRef(null);\n";
  // The pane ref renamed away (direct, inline callback, a
  // useCallback const), a standalone call left behind.
  for (const [file, from, to] of [
    [HELP, "ref={find.paneRef}", "data-ref={find.paneRef}"],
    [DISCUSSION, "ref={(node) => {", "data-ref={(node) => {"],
    [REMOTE_PR, "ref={setFramedNode}", "data-ref={setFramedNode}"],
    [REMOTE_ISSUE, "ref={(node) => {", "data-ref={(node) => {"],
    [TAG_DETAIL, "ref={setReleaseRoot}", ""],
  ])
    fails(file, replaceCount(readSource(file), from, to) + standalone, M.ref);
  // The search root renamed away.
  fails(
    HELP,
    replaceCount(help, "ref={find.rootRef}", "data-ref={find.rootRef}"),
    M.root,
  );
  // The pane keydown renamed away: no pane element is left.
  fails(
    HELP,
    replaceCount(
      help,
      "onKeyDown={find.onPaneKeyDown}",
      "data-onKeyDown={find.onPaneKeyDown}",
    ),
    M.pane,
  );
  // The ref moved to an inner element that takes no keydown.
  fails(
    HELP,
    replaceCount(
      replaceCount(help, "ref={find.paneRef}", ""),
      "{find.bar}",
      "<div ref={find.paneRef} />{find.bar}",
    ),
    M.ref,
  );
  // The bar as an attribute value, not a child.
  fails(
    HELP,
    replaceCount(
      replaceCount(help, "{find.bar}", ""),
      "onKeyDown={find.onPaneKeyDown}",
      "onKeyDown={find.onPaneKeyDown}\n          data-bar={find.bar}",
    ),
    M.bar,
  );
  // The ref, then the whole pane wiring, left only in comments.
  const refInComment = replaceCount(
    help,
    "ref={find.paneRef}",
    "/* ref={find.paneRef} */",
  );
  fails(HELP, refInComment, M.ref);
  fails(
    HELP,
    replaceCount(
      refInComment,
      "onKeyDown={find.onPaneKeyDown}",
      "/* onKeyDown={find.onPaneKeyDown} */",
    ),
    M.pane,
  );
  // Each of FindingDetailView's five arms losing its ref.
  const finding = readSource(FINDING);
  for (let n = 0; n < 5; n++)
    fails(FINDING, replaceNth(finding, "ref={setPaneNode}", "", n, 5), M.ref);
  // A callback calling the pane ref with something other than its own
  // parameter, or only from a nested function it never runs.
  for (const to of [
    "findPaneRef(null);",
    "queueMicrotask(() => findPaneRef(node));",
  ])
    fails(FINDING, replaceCount(finding, "findPaneRef(node);", to), M.ref);
  fails(
    DISCUSSION,
    replaceCount(
      readSource(DISCUSSION),
      "find.paneRef(node);",
      "find.paneRef(null);",
    ),
    M.ref,
  );
  // The hook's call renamed, or left only in a comment.
  const tags = readSource(TAG_DETAIL);
  fails(
    TAG_DETAIL,
    replaceCount(tags, "useFindScope(", "useOtherScope("),
    M.call,
  );
  fails(
    TAG_DETAIL,
    replaceCount(
      tags,
      "= useFindScope(",
      "= useOtherScope(/* useFindScope( */",
    ),
    M.call,
  );
  fails(
    TAG_DETAIL,
    replaceCount(
      tags,
      "const find = useFindScope(",
      "let find = useFindScope(",
    ),
    M.bind,
  );
  // Each member renamed away in one host.
  for (const [member, message] of [
    ["paneRef", M.ref],
    ["rootRef", M.root],
    ["onPaneKeyDown", M.pane],
    ["bar", M.bar],
  ]) {
    const mutated = tags.replaceAll(`find.${member}`, "find.other");
    assert.notEqual(mutated, tags, `control: no find.${member} to rename`);
    fails(TAG_DETAIL, mutated, message);
  }
});

test("control: a pinned attribute React would override fails", { skip }, () => {
  const fails = (file, text, message) =>
    assert.throws(() => pinPaneHost(text, file), message, file);
  const help = readSource(HELP);
  const paneRef = "ref={find.paneRef}";
  const keyDown = "onKeyDown={find.onPaneKeyDown}";
  const rootRef = "ref={find.rootRef}";
  for (const [from, to, message] of [
    [paneRef, `${paneRef}\n          {...{ ref: null }}`, M.spreadRef],
    [paneRef, `${paneRef}\n          ref={null}`, M.secondRef],
    [paneRef, `ref={null}\n          ${paneRef}`, M.secondRef],
    [keyDown, `${keyDown}\n          {...rest}`, M.spreadKey],
    [keyDown, `${keyDown}\n          onKeyDown={undefined}`, M.secondKey],
    [rootRef, `${rootRef} {...props}`, M.spreadRef],
    [rootRef, `${rootRef} ref={null}`, M.secondRef],
  ])
    fails(HELP, replaceCount(help, from, to), message);
  // A trailing spread of any helper but an allowed one.
  fails(
    REMOTE_PR,
    replaceCount(
      readSource(REMOTE_PR),
      "{...heldParentProps(hold.holding)}",
      "{...otherProps(hold.holding)}",
    ),
    M.spreadKey,
  );
  const tags = readSource(TAGS_PANEL);
  for (const [to, message] of [
    ["onKeyDown={findFromFilter} {...rest}", M.spreadKey],
    ["onKeyDown={findFromFilter} onKeyDown={undefined}", M.secondKey],
  ])
    assert.throws(
      () =>
        pinFilterInput(
          replaceCount(tags, "onKeyDown={findFromFilter}", to),
          TAGS_PANEL,
        ),
      message,
    );
});

test("positive: a spread before the pinned attribute, or an allowed helper's after it, still pins", {
  skip,
}, () => {
  const help = readSource(HELP);
  pinPaneHost(
    replaceCount(
      help,
      "ref={find.paneRef}",
      "{...rest}\n          {...{ ref: null, onKeyDown: null }}\n          ref={find.paneRef}",
    ),
    HELP,
  );
  pinFilterInput(
    replaceCount(
      readSource(TAGS_PANEL),
      "onKeyDown={findFromFilter}",
      "{...rest} onKeyDown={findFromFilter}",
    ),
    TAGS_PANEL,
  );
  // RemotePrView and RemoteIssueView spread heldParentProps after the keydown.
  for (const file of [REMOTE_PR, REMOTE_ISSUE]) {
    const text = readSource(file);
    assert.ok(text.includes("{...heldParentProps(hold.holding)}"), file);
    pinPaneHost(text, file);
  }
});

test("each allowed trailing spread helper declares a return type without ref or onKeyDown", {
  skip,
}, () => {
  const entries = Object.entries(SAFE_SPREADS);
  assert.equal(entries.length, 1);
  for (const [name, file] of entries)
    pinSafeSpread(readSource(file), file, name);
  const [[name, file]] = entries;
  const source = readSource(file);
  for (const to of [
    '{ "aria-busy"?: true; ref?: null }',
    '{ "aria-busy"?: true; onKeyDown?: null }',
  ])
    assert.throws(
      () =>
        pinSafeSpread(
          replaceCount(source, '{ "aria-busy"?: true }', to),
          file,
          name,
        ),
      /return type may carry ref or onKeyDown/,
    );
  assert.throws(
    () =>
      pinSafeSpread(
        replaceCount(source, '): { "aria-busy"?: true } {', ") {"),
        file,
        name,
      ),
    /declares no object return type/,
  );
});

test("control: each member unwired but still read fails, in every host", {
  skip,
}, () => {
  const unwire = {
    paneRef: [
      [/\bref=\{(\s*(?:find\.paneRef|findPaneRef)\s*)\}/g, "data-x={$1}"],
      [/\b(find\.paneRef|findPaneRef)\(/g, "void $1; ("],
    ],
    rootRef: [[/\bref=\{(\s*find\.rootRef\s*)\}/g, "data-x={$1}"]],
    onPaneKeyDown: [
      [/\bonKeyDown=\{(\s*find\.onPaneKeyDown\s*)\}/g, "onKeyUp={$1}"],
    ],
    bar: [[/\{(\s*find\.bar\s*)\}/g, "{void $1}"]],
  };
  const messages = {
    paneRef: M.ref,
    rootRef: M.root,
    onPaneKeyDown: M.pane,
    bar: M.bar,
  };
  for (const file of roster("PANE_HOSTS")) {
    const text = readSource(file);
    for (const member of Object.keys(unwire)) {
      let mutated = text;
      for (const [re, to] of unwire[member]) mutated = mutated.replace(re, to);
      assert.notEqual(mutated, text, `${file}: no ${member} wiring to unwire`);
      assert.throws(
        () => pinPaneHost(mutated, file),
        messages[member],
        `${file}: ${member}`,
      );
    }
  }
});

test("positive: other spellings of the same wiring still pin", { skip }, () => {
  // A useCallback with an expression body, or an inner block before the call.
  const finding = readSource(FINDING);
  const composedBody =
    "=> {\n      hostRef(node);\n      findPaneRef(node);\n    },";
  for (const to of [
    "=> findPaneRef(node),",
    "=> {\n      if (node) {\n        hostRef(node);\n      }\n      findPaneRef(node);\n    },",
  ])
    assert.equal(
      pinPaneHost(replaceCount(finding, composedBody, to), FINDING),
      5,
    );
  // A typed parameter on an inline callback.
  const discussion = readSource(DISCUSSION);
  pinPaneHost(
    replaceCount(
      discussion,
      "ref={(node) => {",
      "ref={(node: HTMLDivElement | null) => {",
    ),
    DISCUSSION,
  );
  // The pane's opening tag on one line, and the ref's value split over lines.
  const help = readSource(HELP);
  const tag =
    '<div\n          ref={find.paneRef}\n          tabIndex={-1}\n          className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"\n          onKeyDown={find.onPaneKeyDown}\n        >';
  for (const to of [
    '<div ref={find.paneRef} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col outline-none" onKeyDown={find.onPaneKeyDown}>',
    tag.replace(
      "ref={find.paneRef}",
      "ref={\n            find.paneRef\n          }",
    ),
  ])
    pinPaneHost(replaceCount(help, tag, to), HELP);
});

test("control: an unwired or renamed filter input fails", { skip }, () => {
  for (const file of roster("FILTER_INPUTS")) {
    const text = readSource(file);
    assert.throws(
      () =>
        pinFilterInput(
          replaceCount(text, "onKeyDown={findFromFilter}", ""),
          file,
        ),
      M.filterKey,
      file,
    );
  }
  // A look-alike attribute name.
  const tags = readSource(TAGS_PANEL);
  assert.throws(
    () =>
      pinFilterInput(
        replaceCount(
          tags,
          "onKeyDown={findFromFilter}",
          "data-onKeyDown={findFromFilter}",
        ),
        TAGS_PANEL,
      ),
    M.filterKey,
  );
  assert.throws(
    () =>
      pinFilterInput(
        replaceCount(tags, "useFindFromFilter();", "useFindFromFilter(1);"),
        TAGS_PANEL,
      ),
    M.filterBind,
  );
  assert.throws(() => pinFilterInput("", "control"), M.filterBind);
});

test("an unparsable source, or a roster that isn't a string array, fails", {
  skip,
}, () => {
  assert.throws(
    () => pinPaneHost(`${readSource(HELP)}\n<div`, HELP),
    /does not parse/,
  );
  assert.throws(
    () => readSource("src/features/find/missing-file.ts"),
    /ENOENT/,
  );
  assert.throws(() => roster("NO_SUCH_ROSTER"), /one const NO_SUCH_ROSTER/);
  assert.throws(() => roster("X", "const X = 1;"), /X: not an array/);
  assert.throws(() => roster("X", "const X = [1];"), /X: a non-string entry/);
  assert.deepEqual(roster("X", 'const X = ["a", "b"];'), ["a", "b"]);
});

/** The options a host's useFindScope call must pass, by their source text. */
const SCOPE_OPTIONS = {
  "src/features/diff/DiffSurface.tsx": {
    watchProse: "true",
    filterChord: "previewShown",
  },
  "src/features/diff/DiffViewer.tsx": {
    watchProse: "true",
    filterChord: "previewOn",
  },
  "src/features/pulls/PrReviewPanel.tsx": { watchProse: "true" },
};

/** Fails unless the file's one useFindScope call passes an object literal
 *  holding each of `expected` exactly once, by its value's source text, with
 *  no spread after it that could override it. */
function pinScopeOptions(text, file, expected) {
  const all = nodes(parse(lf(text), file));
  const calls = all.filter((n) => isCallOf(n, "useFindScope"));
  assert.equal(calls.length, 1, `${file}: calls useFindScope exactly once`);
  const options = bare(calls[0].arguments[0]);
  assert.ok(
    options && ts.isObjectLiteralExpression(options),
    `${file}: useFindScope's options are not an object literal`,
  );
  const props = options.properties;
  for (const [key, value] of Object.entries(expected)) {
    const named = props.filter((p) => p.name?.getText() === key);
    const at = named.length === 1 ? props.indexOf(named[0]) : -1;
    const p = named[0];
    const shown = p
      ? ts.isShorthandPropertyAssignment(p)
        ? p.name.text
        : ts.isPropertyAssignment(p)
          ? p.initializer.getText()
          : null
      : null;
    // A later spread or computed key may name the option at run time.
    const overridable = props
      .slice(at + 1)
      .some(
        (q) =>
          ts.isSpreadAssignment(q) ||
          (q.name !== undefined && ts.isComputedPropertyName(q.name)),
      );
    assert.ok(
      at >= 0 && shown === value && !overridable,
      `${file}: useFindScope's options do not pass ${key}: ${value}`,
    );
  }
}

/** Fails unless useFindFromFilter's handler returns on a press outside a text
 *  field (`if (!isTextEntry(<event>.target)) return;`) before any statement
 *  that reads the chord. */
function pinFromFilterGate(text, file) {
  const all = nodes(parse(lf(text), file));
  const fns = all.filter(
    (n) => ts.isFunctionDeclaration(n) && n.name?.text === "useFindFromFilter",
  );
  assert.equal(fns.length, 1, `${file}: one function useFindFromFilter`);
  const ret = fns[0].body.statements.find((s) => ts.isReturnStatement(s));
  const handler = bare(ret?.expression);
  assert.ok(
    handler && ts.isArrowFunction(handler) && ts.isBlock(handler.body),
    `${file}: useFindFromFilter returns no block-bodied arrow`,
  );
  const event = handler.parameters[0]?.name.getText();
  const statements = handler.body.statements;
  const reads = (s) =>
    nodes(s).some(
      (n) => isCallOf(n, "takesFilterChord") || isCallOf(n, "answeringScope"),
    );
  const firstRead = statements.findIndex(reads);
  const gate = statements.findIndex((s) => {
    if (!ts.isIfStatement(s) || s.elseStatement) return false;
    const not = bare(s.expression);
    const call =
      not &&
      ts.isPrefixUnaryExpression(not) &&
      not.operator === ts.SyntaxKind.ExclamationToken &&
      bare(not.operand);
    const body = ts.isBlock(s.thenStatement)
      ? s.thenStatement.statements
      : [s.thenStatement];
    return (
      !!call &&
      isCallOf(call, "isTextEntry") &&
      call.arguments.length === 1 &&
      isMemberOf(call.arguments[0], event, "target") &&
      body.length === 1 &&
      ts.isReturnStatement(body[0]) &&
      !body[0].expression
    );
  });
  assert.ok(
    firstRead >= 0 && gate >= 0 && gate < firstRead,
    `${file}: useFindFromFilter's handler does not return on a press outside a text field before it reads the chord`,
  );
}

const HOOK_FILE = "src/features/find/use-find-scope.tsx";

test("the diff and review hosts pass their prose watch and filter chord", {
  skip,
}, () => {
  for (const [file, expected] of Object.entries(SCOPE_OPTIONS))
    pinScopeOptions(readSource(file), file, expected);
});

test("control: a host without its prose watch or filter chord fails", {
  skip,
}, () => {
  for (const [file, expected] of Object.entries(SCOPE_OPTIONS)) {
    const text = readSource(file);
    for (const [key, value] of Object.entries(expected)) {
      const line = new RegExp(`\\n\\s*${key}: ${RegExp.escape(value)},\\n`);
      const found = text.match(line);
      assert.ok(found, `${file}: one ${key} line to drop`);
      const without = replaceCount(text, found[0], "\n");
      const message = new RegExp(`do not pass ${key}: ${RegExp.escape(value)}`);
      assert.throws(
        () => pinScopeOptions(without, file, expected),
        message,
        `${file} without ${key}`,
      );
      // A changed value, or a spread after it, fails the same way.
      assert.throws(
        () =>
          pinScopeOptions(
            replaceCount(text, found[0], `\n${key}: !${value},\n`),
            file,
            expected,
          ),
        message,
      );
      for (const later of ["...extra,", `[name]: false,`, `["${key}"]: false,`])
        assert.throws(
          () =>
            pinScopeOptions(
              replaceCount(text, found[0], `${found[0]}${later}\n`),
              file,
              expected,
            ),
          message,
          `${file}: ${later} after ${key}`,
        );
    }
  }
});

test("the filter handler acts only on a press in a text field", {
  skip,
}, () => {
  pinFromFilterGate(readSource(HOOK_FILE), HOOK_FILE);
});

test("control: a filter handler without its text-field gate, or with it late, fails", {
  skip,
}, () => {
  const text = readSource(HOOK_FILE);
  const gate = "    if (!isTextEntry(e.target)) return;\n";
  const message = /does not return on a press outside a text field/;
  assert.throws(
    () => pinFromFilterGate(replaceCount(text, gate, ""), HOOK_FILE),
    message,
  );
  const read = "    if (!takesFilterChord(e, binding, ownsChord)) return;\n";
  const late = replaceCount(replaceCount(text, gate, ""), read, read + gate);
  assert.throws(() => pinFromFilterGate(late, HOOK_FILE), message);
  assert.throws(
    () =>
      pinFromFilterGate(
        replaceCount(text, gate, gate.replace("e.target", "e.currentTarget")),
        HOOK_FILE,
      ),
    message,
  );
});
