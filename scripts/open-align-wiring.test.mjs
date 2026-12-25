// Pins how the issue and pull request list panels wire the one-shot open align
// to its shared module (src/features/conversations/useOpenAlign.ts): each panel
// calls the module's read gate, owed scroll and reveal once, its id test once,
// owes and stamps the re-read once, reads the stamp in its two settled arms,
// and requests its re-reads through the module (four times on each list: on the
// issue list the lens's lists, mark only, and the landing list, then the same
// pair over the Jira lists; on the pull request list the details, the lens's
// lists, mark only, the landing list and the review state); only the issue list
// drops an owed scroll on the user's own tab pick, and neither panel sets the
// owed row itself. Each panel issues exactly one `useQuery(`, its state probe
// (the Issues list's is the Jira detail read, the pull request list's the
// merge-state probe), and neither keeps a local copy: no cancel beyond its
// manual refresh's two, no scroll or layout effect of its own, and no
// answered-after-the-arm check: that check and its cache lookup live in the
// module's read gate, so neither panel names `getQueryCache(` or
// `action.manual`. Each panel's `useOwedAlignScroll(` call names `selected:`
// (read inside that call's own brackets). The module declares each of the five
// names as an exported function. Each arming open in `SITES` (W5) calls its
// list's arming action once and the plain select never, in any call form (bare,
// a member call through the store, or an optional call `selectIssue?.(`),
// counted inside its function alone, since a view's own deselect is a
// legitimate `selectIssue(null)`: the issue view's four in-view opens of
// another issue (`open` in `IssueSubIssues` and in `IssueRelationships`,
// IssueRelations.tsx; `open` in `IssueLinksSection`, RemoteIssueViewParts.tsx;
// `openRef` in `useTimelineReferences`, useTimelineReferences.ts, which both
// timelines share and which arms through the `openIssue` navigator), the issue
// that opens after a create or promote (`openCreatedIssue`,
// CreateIssueDialog.tsx; CreateLocalIssueDialog;
// `promoteForge`, PromoteLocalIssueDialog.tsx), the pull request that opens
// after a local create or a promote (CreateLocalPrDialog; `promote`,
// PromoteLocalPrDialog.tsx), and the Jira issue opened from outside the list
// (CreateJiraIssueDialog; `promoteJira`, PromoteLocalIssueDialog.tsx;
// BranchJiraBadge; `open`, JiraRefRow.tsx; JiraIssueSidebar's parent hop).
// Behaviour is pinned in src/test/open-align-hook.test.tsx,
// src/test/issue-list-open-align.test.tsx,
// src/test/issue-list-jira-align.test.tsx and
// src/test/pr-list-state-tabs.test.tsx; this file pins that both panels keep
// going through the shared pieces.
//
// Each check returns a list of errors, fails closed on an empty or missing file
// and on a shape it can't find, and has in-memory mutants that must turn it
// red. Files are read with CRLF folded to LF, so a Windows checkout and the
// CI's LF checkout give the same verdicts.
//
// CONTRACT. These are source-shape pins over code with comments stripped
// (`stripComments`), so a call left only in a comment does not count. They
// cannot see: a call inside a string literal (stripped code keeps strings, so
// `"rereadAfterAlign("` counts as a call); a copy of a pinned function under
// another name (a local `function reread(...)` that cancels through a
// `queryClient` alias, or a details read through a renamed `useQuery` or
// another query API such as `useQueries(` or `queryClient.fetchQuery(`); a
// plain `invalidateQueries(` or `refetchQueries(` of the list key added beside
// the shared call (neither is counted); whether a pinned call runs (one put
// under `if (false)` still counts); the order of two pinned calls (`owe` must
// run before `awaitReread`, which `owe` resets; the panel suites pin it); or
// what a call is handed beyond the probe's options. An equivalent rewrite that
// moves a count (a helper called twice from one site, a member read through a
// destructured name) turns a pin red by design: re-point the pin. The
// no-local-check pin cannot see the answered-after-the-arm check respelled so
// neither banned name appears (a clock compare, `action["manual"]`, a
// destructured `manual`, an optional call `getQueryCache?.()`). The
// `selected:` pin cannot see the value passed (a literal `null` compiles and
// passes). The in-view open check cannot see an alias of the action
// (`const go = selectIssueWithAlign`), the component's selector binding
// rebound to another action (`const selectIssueWithAlign = useUiStore((s) =>
// s.selectIssue)`, which the per-function count does not resolve), a new
// arming site outside the listed functions, a call left in a string, a
// parenthesized member call (`(store.selectIssue)(`), or the action reached by
// a computed member (`["selectIssue"](`) or through `.call(` or `.apply(`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./check-banned-patterns.mjs";

const ROOT = new URL("../", import.meta.url);
const MODULE = "src/features/conversations/useOpenAlign.ts";
const MODULE_SPEC = "@/features/conversations/useOpenAlign";
const ISSUES = "src/features/issues/IssuesPanel.tsx";
const PULLS = "src/features/pulls/PullRequestsPanel.tsx";

const NAMES = [
  "useOpenAlignRead",
  "useOwedAlignScroll",
  "useOwedAlignReveal",
  "openAlignNumber",
  "rereadAfterAlign",
];

/** Per panel: how many `rereadAfterAlign(` calls it makes, whether the user's
 *  own tab pick drops the owed scroll, how many `useQuery(` calls it makes, and
 *  the options factory each of those calls must name. */
const PANELS = {
  [ISSUES]: {
    reread: 4,
    drop: 1,
    useQuery: 1,
    probe: "jiraIssueDetailOptions(",
  },
  [PULLS]: {
    reread: 4,
    drop: 0,
    useQuery: 1,
    probe: "glMrMergeStateAlignOptions(",
  },
};

function read(rel) {
  const text = readFileSync(new URL(rel, ROOT), "utf8").replace(/\r\n/g, "\n");
  if (text.trim() === "") throw new Error(`${rel} is empty`);
  return text;
}

/** Source with comments removed, so a pinned shape left only in a comment fails. */
const uncommented = (text) => stripComments(text.split("\n")).join("\n");

const count = (text, needle) => text.split(needle).length - 1;
/** Calls of a bare name: not a member, not the tail of a longer name. */
const callsOf = (text, name) =>
  text.match(new RegExp(`(?<![\\w$.])${name}\\(`, "g"))?.length ?? 0;
const USE_QUERY = /(?<![\w$.])useQuery(?:<[^>]*>)?\(/g;

/** The text from `open` (an index of an opening bracket) to its matching close,
 *  or null when the brackets never balance. */
function balanced(text, open) {
  const pairs = { "(": ")", "{": "}", "[": "]" };
  const close = pairs[text[open]];
  if (close === undefined) return null;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth += 1;
    else if (text[i] === close && --depth === 0) return text.slice(open, i + 1);
  }
  return null;
}

/** W1: each shared piece is called the stated number of times. */
function checkCalls(panel, spec) {
  const code = uncommented(panel);
  const errors = [];
  const want = [
    ["useOpenAlignRead(", callsOf(code, "useOpenAlignRead"), 1],
    ["useOwedAlignScroll(", callsOf(code, "useOwedAlignScroll"), 1],
    ["useOwedAlignReveal(", callsOf(code, "useOwedAlignReveal"), 1],
    ["openAlignNumber(", callsOf(code, "openAlignNumber"), 1],
    ["rereadAfterAlign(", callsOf(code, "rereadAfterAlign"), spec.reread],
    [".owe(", count(code, ".owe("), 1],
    [".awaitReread(", count(code, ".awaitReread("), 1],
    [".answeredSince(", count(code, ".answeredSince("), 2],
    ["owedScroll.drop(", count(code, "owedScroll.drop("), spec.drop],
    [".setRow(", count(code, ".setRow("), 0],
  ];
  for (const [what, got, n] of want)
    if (got !== n) errors.push(`${what} appears ${got} times, want ${n}`);
  return errors;
}

/** W2: one import from the module, naming all five pieces. */
function checkImport(panel) {
  const code = uncommented(panel);
  const re = new RegExp(
    `import\\s*\\{([^}]*)\\}\\s*from\\s*"${MODULE_SPEC}";`,
    "g",
  );
  const imports = [...code.matchAll(re)];
  if (imports.length !== 1)
    return [`want one import from ${MODULE_SPEC}, found ${imports.length}`];
  const named = new Set(
    imports[0][1]
      .split(",")
      .map((n) => n.trim())
      .filter((n) => n !== ""),
  );
  return NAMES.filter((n) => !named.has(n)).map(
    (n) => `${n} is not imported from ${MODULE_SPEC}`,
  );
}

/** W3: no panel-local copy of a shared piece: no details read of its own, no
 *  cancel beyond the manual refresh's two, no scroll or layout effect, no
 *  cache subscription or manual-write test of its own. */
function checkNoCopy(panel, spec) {
  const code = uncommented(panel);
  const errors = [];
  const reads = [...code.matchAll(USE_QUERY)];
  if (reads.length !== spec.useQuery)
    errors.push(
      `useQuery( called ${reads.length} times, want ${spec.useQuery}`,
    );
  else
    for (const m of reads) {
      const args = balanced(code, m.index + m[0].length - 1);
      if (args === null || !args.includes(spec.probe))
        errors.push(`a useQuery( call is not the probe ${spec.probe}`);
    }
  const cancels = count(code, "cancelQueries(");
  if (cancels !== 2)
    errors.push(`cancelQueries( appears ${cancels} times, want 2`);
  for (const name of [
    "scrollIntoView",
    "useLayoutEffect",
    "alignScrollAfter",
    "getQueryCache(",
    "action.manual",
  ])
    if (code.includes(name)) errors.push(`the panel names ${name}`);
  return errors;
}

/** W6: the panel's `useOwedAlignScroll(` call hands the hook its selection. */
function checkOwedSelected(panel) {
  const code = uncommented(panel);
  const call = /(?<![\w$.])useOwedAlignScroll\(/.exec(code);
  if (call === null) return ["no useOwedAlignScroll( call"];
  const args = balanced(code, call.index + call[0].length - 1);
  if (args === null) return ["the useOwedAlignScroll( call never closes"];
  return /(?<![\w$])selected\s*:/.test(args)
    ? []
    : ["the useOwedAlignScroll( call passes no selected:"];
}

/** W4: the module declares each piece as an exported function. */
function checkModule(text) {
  const code = uncommented(text);
  return NAMES.filter(
    (n) => !new RegExp(`(?<![\\w$])export function ${n}\\s*[<(]`).test(code),
  ).map((n) => `${MODULE} does not declare export function ${n}`);
}

/** Every check over one panel. */
const checkPanel = (panel, spec) => [
  ...checkCalls(panel, spec),
  ...checkImport(panel),
  ...checkNoCopy(panel, spec),
  ...checkOwedSelected(panel),
];

/** The body of `function <name>(…) {…}` (a declaration, not a longer name), or
 *  null when it is missing or its brackets never balance. */
function functionBody(text, name) {
  const head = new RegExp(`(?<![\\w$])function ${name}\\s*\\(`).exec(text);
  if (head === null) return null;
  const params = balanced(text, head.index + head[0].length - 1);
  if (params === null) return null;
  const brace = text.indexOf(
    "{",
    head.index + head[0].length - 1 + params.length,
  );
  return brace === -1 ? null : balanced(text, brace);
}

const RELATIONS = "src/features/issues/IssueRelations.tsx";
const PARTS = "src/features/issues/RemoteIssueViewParts.tsx";
const TIMELINE_REFERENCES =
  "src/features/conversations/useTimelineReferences.ts";
const CREATE_ISSUE = "src/features/issues/CreateIssueDialog.tsx";
const CREATE_LOCAL_ISSUE = "src/features/issues/CreateLocalIssueDialog.tsx";
const PROMOTE_ISSUE = "src/features/issues/PromoteLocalIssueDialog.tsx";
const CREATE_LOCAL_PR = "src/features/pulls/CreateLocalPrDialog.tsx";
const PROMOTE_PR = "src/features/pulls/PromoteLocalPrDialog.tsx";
const CREATE_JIRA = "src/features/issues/CreateJiraIssueDialog.tsx";
const BRANCH_BADGE = "src/features/actions/BranchJiraBadge.tsx";
const JIRA_REF_ROW = "src/features/issues/JiraRefRow.tsx";
const JIRA_SIDEBAR = "src/features/issues/JiraIssueSidebar.tsx";

/** The arming action and the plain select it replaces, per list. */
const ISSUE_PAIR = { arm: "selectIssueWithAlign", plain: "selectIssue" };
const PR_PAIR = { arm: "selectPrWithAlign", plain: "selectPr" };

/** W5: the opens that arm the align, each a function path (enclosing
 *  component, then the function) in its file, with its action pair. */
const SITES = [
  [RELATIONS, ["IssueSubIssues", "open"], ISSUE_PAIR],
  [RELATIONS, ["IssueRelationships", "open"], ISSUE_PAIR],
  [PARTS, ["IssueLinksSection", "open"], ISSUE_PAIR],
  [
    TIMELINE_REFERENCES,
    ["useTimelineReferences", "openRef"],
    { arm: "openIssue", plain: "selectIssue" },
  ],
  [CREATE_ISSUE, ["CreateIssueDialog", "openCreatedIssue"], ISSUE_PAIR],
  [CREATE_LOCAL_ISSUE, ["CreateLocalIssueDialog"], ISSUE_PAIR],
  [PROMOTE_ISSUE, ["PromoteLocalIssueDialog", "promoteForge"], ISSUE_PAIR],
  [CREATE_LOCAL_PR, ["CreateLocalPrDialog"], PR_PAIR],
  [PROMOTE_PR, ["PromoteLocalPrDialog", "promote"], PR_PAIR],
  [CREATE_JIRA, ["CreateJiraIssueDialog"], ISSUE_PAIR],
  [PROMOTE_ISSUE, ["PromoteLocalIssueDialog", "promoteJira"], ISSUE_PAIR],
  [BRANCH_BADGE, ["BranchJiraBadge"], ISSUE_PAIR],
  [JIRA_REF_ROW, ["JiraRefRow", "open"], ISSUE_PAIR],
  [JIRA_SIDEBAR, ["JiraIssueSidebar"], ISSUE_PAIR],
];

/** Calls of the plain select in any form: bare, a member call through the
 *  store (`useUiStore.getState().selectIssue(`) or an optional call
 *  (`selectIssue?.(`); the arming action never matches. */
const plainSelect = (plain) =>
  new RegExp(`(?<![\\w$])${plain}\\s*(?:\\?\\.\\s*)?\\(`, "g");

/** W5: the function at `path` is declared once in its scope and arms the align:
 *  one bare call of the pair's arming action, no plain select of any form. */
function checkSite(text, path, { arm, plain }) {
  let scope = uncommented(text);
  for (const name of path) {
    const decls = scope.match(
      new RegExp(`(?<![\\w$])function ${name}\\s*\\(`, "g"),
    );
    if ((decls?.length ?? 0) !== 1)
      return [`function ${name} is declared ${decls?.length ?? 0} times`];
    const body = functionBody(scope, name);
    if (body === null) return [`function ${name} has no balanced body`];
    scope = body;
  }
  const where = path.join(" > ");
  const errors = [];
  const aligned = callsOf(scope, arm);
  if (aligned !== 1) errors.push(`${where} calls ${arm}( ${aligned} times`);
  const plainCalls = scope.match(plainSelect(plain))?.length ?? 0;
  if (plainCalls !== 0)
    errors.push(`${where} calls ${plain}( ${plainCalls} times`);
  return errors;
}

/** The text with `body` (a slice of it) rewritten by `edit`, asserting a change. */
function within(text, body, edit) {
  assert.ok(body !== null && text.includes(body), "mutant region not found");
  const next = edit(body);
  assert.notEqual(next, body, "mutant changed nothing");
  return text.replace(body, () => next);
}

const panels = Object.fromEntries(
  Object.keys(PANELS).map((rel) => [rel, read(rel)]),
);
const moduleText = read(MODULE);

/** Applies one literal replacement, asserting the literal is present. */
function mutate(text, from, to) {
  assert.ok(text.includes(from), `mutant literal not found: ${from}`);
  return text.replace(from, () => to);
}

for (const [rel, spec] of Object.entries(PANELS)) {
  const panel = panels[rel];

  test(`W1: ${rel} calls each shared piece the stated number of times`, () => {
    assert.deepEqual(checkCalls(panel, spec), []);
    for (const name of NAMES)
      assert.notDeepEqual(
        checkCalls(mutate(panel, `${name}(`, `${name}X(`), spec),
        [],
        `${name} renamed`,
      );
    for (const member of [".owe(", ".awaitReread(", ".answeredSince("])
      assert.notDeepEqual(
        checkCalls(mutate(panel, member, `${member.slice(0, -1)}X(`), spec),
        [],
        `${member} renamed`,
      );
    const stamp = /\n[^\n]*\.awaitReread\(\);/.exec(panel);
    assert.ok(stamp, "no .awaitReread(); statement to remove");
    assert.notDeepEqual(
      checkCalls(mutate(panel, stamp[0], ""), spec),
      [],
      ".awaitReread( removed",
    );
    // A call moved into a comment no longer counts.
    const reread = /\n(\s*)(rereadAfterAlign\()/.exec(panel);
    assert.ok(reread, "no rereadAfterAlign( call to comment out");
    assert.notDeepEqual(
      checkCalls(
        panel.replace(reread[0], () => `\n${reread[1]}// ${reread[2]}`),
        spec,
      ),
      [],
      "rereadAfterAlign( left only in a comment",
    );
    assert.notDeepEqual(
      checkCalls(`${panel}\nrereadAfterAlign(queryClient, filters);`, spec),
      [],
      "a second rereadAfterAlign( call",
    );
    assert.notDeepEqual(
      checkCalls(`${panel}\nowedScroll.setRow(null);`, spec),
      [],
      "the panel sets the owed row",
    );
    const drop =
      spec.drop === 1
        ? mutate(panel, "owedScroll.drop();", "")
        : `${panel}\nowedScroll.drop();`;
    assert.notDeepEqual(
      checkCalls(drop, spec),
      [],
      "the tab-pick drop flipped",
    );
  });

  test(`W2: ${rel} imports all five pieces from the module`, () => {
    assert.deepEqual(checkImport(panel), []);
    for (const name of NAMES)
      assert.notDeepEqual(
        checkImport(mutate(panel, `  ${name},\n`, "")),
        [],
        `${name} import dropped`,
      );
    assert.notDeepEqual(
      checkImport(mutate(panel, `from "${MODULE_SPEC}";`, 'from "./copy";')),
      [],
      "imported from elsewhere",
    );
  });

  test(`W3: ${rel} keeps no local copy of a shared piece`, () => {
    assert.deepEqual(checkNoCopy(panel, spec), []);
    const mutants = {
      "a panel-local details read": `${panel}\nconst alignDetails = useQuery({ ...issueDetailsOptions(repoPath, 7, lens), staleTime: 0 });`,
      "a local cancel": `${panel}\nvoid queryClient.cancelQueries({ queryKey: [] });`,
      "a scroll of its own": `${panel}\nrow.scrollIntoView({ block: "nearest" });`,
      "a layout effect": `${panel}\nuseLayoutEffect(() => {}, []);`,
      "the old stamp": `${panel}\nconst [alignScrollAfter] = useState(0);`,
      "a cache subscription of its own": `${panel}\nqueryClient.getQueryCache().subscribe(() => undefined);`,
      "a manual-write test of its own": `${panel}\nconst manual = event.action.manual;`,
    };
    for (const [label, m] of Object.entries(mutants))
      assert.notDeepEqual(checkNoCopy(m, spec), [], label);
    if (spec.useQuery === 1)
      assert.notDeepEqual(
        checkNoCopy(
          mutate(panel, spec.probe, spec.probe.replace(/\($/, "Copy(")),
          spec,
        ),
        [],
        "the one useQuery( is not the probe",
      );
  });

  test(`W6: ${rel} hands useOwedAlignScroll( its selection`, () => {
    assert.deepEqual(checkOwedSelected(panel), []);
    const call = /(?<![\w$.])useOwedAlignScroll\(/.exec(panel);
    assert.ok(call, "no useOwedAlignScroll( call to mutate");
    const args = balanced(panel, call.index + call[0].length - 1);
    assert.notDeepEqual(
      checkOwedSelected(
        within(panel, args, (a) => a.replace(/\n[^\S\n]*selected:[^\n]*/, "")),
      ),
      [],
      "selected: removed from the useOwedAlignScroll( call",
    );
    assert.notDeepEqual(
      checkOwedSelected(panel.slice(0, call.index + call[0].length + 1)),
      [],
      "the call never closes",
    );
  });
}

/** The text with the body of the function at `path` rewritten by `edit`, each
 *  step located inside the one before it (two sites share a function's text). */
function mutateSite(text, path, edit) {
  const [name, ...rest] = path;
  const body = functionBody(text, name);
  assert.ok(body !== null, `no function ${name} to mutate`);
  return within(text, body, (b) =>
    rest.length === 0 ? edit(b) : mutateSite(b, rest, edit),
  );
}

/** The text with the declaration of `path`'s last function renamed. */
function renameSite(text, path) {
  const name = path[path.length - 1];
  const rename = (s) => s.replace(`function ${name}(`, `function ${name}X(`);
  return path.length === 1
    ? within(text, text, rename)
    : mutateSite(text, path.slice(0, -1), rename);
}

const siteTexts = new Map(SITES.map(([rel]) => [rel, read(rel)]));

for (const [rel, path, pair] of SITES) {
  const text = siteTexts.get(rel);
  const where = `${rel} ${path.join(" > ")}`;
  const { arm, plain } = pair;

  test(`W5: ${where} arms the align`, () => {
    assert.deepEqual(checkSite(text, path, pair), []);
    const swapped = mutateSite(text, path, (b) =>
      b.replace(`${arm}(`, `${plain}(`),
    );
    assert.deepEqual(
      checkSite(swapped, path, pair),
      [
        `${path.join(" > ")} calls ${arm}( 0 times`,
        `${path.join(" > ")} calls ${plain}( 1 times`,
      ],
      "the open selects without the align",
    );
    for (const call of [`${plain}(x)`, `${plain}?.(x)`]) {
      const member = mutateSite(
        text,
        path,
        (b) => `${b.slice(0, -1)}useUiStore.getState().${call};\n}`,
      );
      assert.deepEqual(
        checkSite(member, path, pair),
        [`${path.join(" > ")} calls ${plain}( 1 times`],
        `a store-qualified ${call} call`,
      );
    }
    // Comments the call out wherever it sits, mid-line after an `if` included.
    const commented = mutateSite(text, path, (b) =>
      b.replace(new RegExp(`(?<![\\w$.])${arm}\\(`), `// ${arm}(`),
    );
    assert.notDeepEqual(
      checkSite(commented, path, pair),
      [],
      "the call left only in a comment",
    );
    for (let k = 1; k <= path.length; k++)
      assert.notDeepEqual(
        checkSite(renameSite(text, path.slice(0, k)), path, pair),
        [],
        `${path[k - 1]} renamed`,
      );
    const CUT = "@@CUT@@";
    const cut = mutateSite(text, path, (b) => `${b.slice(0, -1)}${CUT}`);
    assert.notDeepEqual(
      checkSite(cut.slice(0, cut.indexOf(CUT)), path, pair),
      [],
      "the body never closes",
    );
  });
}

test("W4: the module declares each piece as an exported function", () => {
  assert.deepEqual(checkModule(moduleText), []);
  for (const name of NAMES) {
    assert.notDeepEqual(
      checkModule(
        mutate(moduleText, `export function ${name}`, `function ${name}`),
      ),
      [],
      `${name} not exported`,
    );
    assert.notDeepEqual(
      checkModule(
        mutate(
          moduleText,
          `export function ${name}`,
          `export const ${name} = function`,
        ),
      ),
      [],
      `${name} not a function declaration`,
    );
  }
});

test("the checks fail closed on a shape they can't find", () => {
  for (const spec of Object.values(PANELS)) {
    assert.notDeepEqual(checkCalls("", spec), []);
    assert.notDeepEqual(checkNoCopy("", spec), []);
    assert.notDeepEqual(checkPanel("", spec), []);
  }
  assert.notDeepEqual(checkImport(""), []);
  assert.notDeepEqual(checkModule(""), []);
  assert.notDeepEqual(checkOwedSelected(""), []);
  for (const [, path, pair] of SITES)
    assert.notDeepEqual(checkSite("", path, pair), []);
  assert.throws(() => read("src/features/issues/__no_such_file__.tsx"));
});
