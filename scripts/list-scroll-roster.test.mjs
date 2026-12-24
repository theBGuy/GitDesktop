// Roster of the per-tab list scroll: every `RepoTab` (src/lib/stores/ui.ts) but
// the exempt ones maps to the file whose `useListScroll(` call keeps that tab's
// sidebar list, and that call's `tab:` member is the tab's quoted key. A twin
// that serves several tabs passes `tab: scrollTab`, and each tab's row then names
// the file that renders it with `scrollTab="<key>"` (or `{"<key>"}`) on its
// `<ConversationListPanel` tag; the prop on any other tag never counts. Fails
// on a tab with no row, a row for a tab the union lost, a file with no call or
// whose calls carry another tab, a prop file without the tab's `scrollTab`, an
// unreadable union, call, tag or file, and an empty roster. Calls and props are
// found in the source as `maskNonCode` leaves it, so one inside a comment or a
// string never counts: a sidebar tab whose call or prop was never added, was
// removed or was commented out fails.
// Not covered: whether the call's other members (scroller, ready, scrollTo) are
// right; the panel tests and the hook tests own that.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { maskNonCode, tagEnd } from "./lib/ts-mask.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const UI = "src/lib/stores/ui.ts";
const CONVERSATIONS = "src/features/conversations/ConversationListPanel.tsx";
const PR_PANEL = "src/features/pulls/PullRequestsPanel.tsx";
const ISSUE_PANEL = "src/features/issues/IssuesPanel.tsx";
const TAGS = "src/features/tags/TagsPanel.tsx";

/** Tabs with no sidebar list, and why. */
export const EXEMPT = {
  projects:
    "its sidebar panel is static text (RepositoryView.tsx), so there is no list to scroll",
};

/** [tab, file holding the `useListScroll(` call, file passing `scrollTab` when
 *  the call takes the tab from that prop]. */
export const ROSTER = [
  ["changes", "src/features/repository/ChangesPanel.tsx"],
  ["history", "src/features/history/HistoryPanel.tsx"],
  ["compare", "src/features/compare/ComparePanel.tsx"],
  ["pulls", CONVERSATIONS, PR_PANEL],
  ["issues", CONVERSATIONS, ISSUE_PANEL],
  ["discussions", "src/features/discussions/DiscussionsPanel.tsx"],
  ["actions", "src/features/actions/ActionsPanel.tsx"],
  ["findings", "src/features/security-findings/FindingsPanel.tsx"],
  ["tags", TAGS],
  ["insights", "src/features/repository/insights/InsightsPanel.tsx"],
  ["code-todos", "src/features/code-todos/CodeTodosPanel.tsx"],
  ["tasks", "src/features/scripts/TasksPanel.tsx"],
  ["agent", "src/features/agent/list/AgentSidebar.tsx"],
];

/** The members of `export type RepoTab = | "a" | "b";`, one per line; throws
 *  when the block is missing, unterminated, empty, or holds a line it cannot
 *  read. */
export function unionTabs(uiText) {
  const lines = uiText.split(/\r?\n/);
  const start = lines.findIndex((l) => /^export type RepoTab =\s*$/.test(l));
  if (start < 0) throw new Error(`${UI}: no RepoTab union`);
  const tabs = [];
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^\s*\|\s*"([a-z][a-z-]*)"\s*(;?)\s*$/.exec(lines[i]);
    if (!m) throw new Error(`${UI}: unreadable RepoTab line ${lines[i]}`);
    tabs.push(m[1]);
    if (m[2] === ";") return tabs;
  }
  throw new Error(`${UI}: RepoTab union never closes`);
}

/** `text` with comments, strings, template text and (for .tsx) JSX text blanked,
 *  every offset kept; throws, naming the file, on source the mask cannot read. */
function masked(text, file) {
  try {
    return maskNonCode(text, file.endsWith(".tsx"));
  } catch (e) {
    throw new Error(`${file}: unreadable source (${e.message})`);
  }
}

/** The `tab:` value of every `useListScroll(` call in `text`, as written (the
 *  text up to the member's top-level `,` or the object's `}`). Calls and
 *  brackets are found in the masked source, so a call inside a comment or a
 *  string never counts; the value is read from the original at the same
 *  offsets. Throws on a call it cannot read: an argument that is not one object
 *  literal, a bracket that never closes, or no `tab:` member. */
export function callTabs(text, file) {
  const code = masked(text, file);
  const tabs = [];
  for (const m of code.matchAll(/\buseListScroll\(/g)) {
    let i = m.index + m[0].length;
    while (/\s/.test(code[i] ?? "")) i++;
    if (code[i] !== "{")
      throw new Error(`${file}: a useListScroll( call takes no object literal`);
    const open = i;
    let depth = 0;
    let value = null;
    let member = open + 1;
    for (; i < code.length; i++) {
      const c = code[i];
      if ("{[(".includes(c)) depth++;
      else if ("}])".includes(c)) depth--;
      // A member ends at a top-level `,` or at the object's closing brace.
      const ends = (c === "," && depth === 1) || (c === "}" && depth === 0);
      if (ends) {
        const key = /^\s*tab\s*:/.exec(code.slice(member, i));
        if (key)
          value = text
            .slice(member + key[0].length, i)
            .replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "")
            .trim();
        member = i + 1;
      }
      if (depth === 0) break;
    }
    if (depth !== 0)
      throw new Error(`${file}: a useListScroll( call never closes`);
    if (value === null)
      throw new Error(`${file}: a useListScroll( call has no tab: member`);
    tabs.push(value);
  }
  return tabs;
}

/** The value of every `scrollTab="<key>"` or `scrollTab={"<key>"}` attribute on a
 *  `<ConversationListPanel` opening tag in code (not in a comment or text), read
 *  from the original at the masked match's offsets. Throws on a tag that never
 *  closes. */
export function propTabs(text, file) {
  const code = masked(text, file);
  const out = [];
  for (const tag of code.matchAll(/<ConversationListPanel\b/g)) {
    const end = tagEnd(code, tag.index);
    if (end < 0)
      throw new Error(`${file}: a <ConversationListPanel tag never closes`);
    const span = code.slice(tag.index, end);
    for (const m of span.matchAll(/(?<=\s)scrollTab=(?:\{\s*)?"/g)) {
      const at = tag.index + m.index + m[0].length;
      const close = code.indexOf('"', at);
      if (close >= 0 && close < end) out.push(text.slice(at, close));
    }
  }
  return out;
}

/** Every roster problem, given the union's tabs and a file reader that returns
 *  null for a file it cannot read. */
export function rosterProblems(tabs, roster, readFile) {
  if (roster.length === 0) return ["the roster is empty"];
  const problems = [];
  const rows = new Map(roster.map((r) => [r[0], r]));
  for (const tab of tabs)
    if (!rows.has(tab) && !Object.hasOwn(EXEMPT, tab))
      problems.push(`dead tab: ${tab} has no roster row`);
  for (const [tab, file, propFile] of roster) {
    if (!tabs.includes(tab)) {
      problems.push(`stale row: ${tab} is not a RepoTab`);
      continue;
    }
    const text = readFile(file);
    if (text === null) {
      problems.push(`${tab}: cannot read ${file}`);
      continue;
    }
    let values;
    try {
      values = callTabs(text, file);
    } catch (e) {
      problems.push(`${tab}: ${e.message}`);
      continue;
    }
    if (values.length === 0) {
      problems.push(`${tab}: ${file} has no useListScroll( call`);
      continue;
    }
    const want =
      propFile === undefined
        ? [`"${tab}"`]
        : ["scrollTab", "scrollTab ?? null"];
    if (!values.some((v) => want.includes(v))) {
      problems.push(
        `${tab}: no useListScroll( call in ${file} carries tab: ${want[0]} (found ${values.join(", ")})`,
      );
      continue;
    }
    if (propFile === undefined) continue;
    const props = readFile(propFile);
    if (props === null) problems.push(`${tab}: cannot read ${propFile}`);
    else if (!propTabs(props, propFile).includes(tab))
      problems.push(`${tab}: ${propFile} passes no scrollTab="${tab}"`);
  }
  return problems;
}

const readRepo = (rel) => {
  try {
    return readFileSync(path.join(ROOT, rel), "utf8");
  } catch {
    return null;
  }
};

test("every sidebar tab keeps its list scroll", () => {
  const ui = readRepo(UI);
  assert.notEqual(ui, null, `cannot read ${UI}`);
  const tabs = unionTabs(ui);
  assert.equal(tabs.length, ROSTER.length + Object.keys(EXEMPT).length);
  assert.deepEqual(rosterProblems(tabs, ROSTER, readRepo), []);
});

test("controls: each failure arm names what failed", () => {
  const tabs = unionTabs(readRepo(UI));
  const editing = (file, edit) => (rel) => {
    const text = readRepo(rel);
    return rel === file ? edit(text) : text;
  };
  // A tab the union gained with no row.
  assert.deepEqual(rosterProblems([...tabs, "newtab"], ROSTER, readRepo), [
    "dead tab: newtab has no roster row",
  ]);
  // A row for a tab the union lost.
  assert.deepEqual(
    rosterProblems(
      tabs.filter((t) => t !== "tags"),
      ROSTER,
      readRepo,
    ),
    ["stale row: tags is not a RepoTab"],
  );
  // A file without the call.
  assert.deepEqual(
    rosterProblems(
      tabs,
      ROSTER,
      editing(TAGS, (t) => t.split("useListScroll(").join("useOtherHook(")),
    ),
    [`tags: ${TAGS} has no useListScroll( call`],
  );
  // The call carries another tab, while the key's literal stays elsewhere in
  // the file: two unrelated tokens do not pass.
  const moved = editing(
    TAGS,
    (t) => `${t.replace('tab: "tags"', "tab: TAB")}\nconst TAB = "tags";\n`,
  );
  assert.ok(moved(TAGS).includes('"tags"'));
  assert.deepEqual(rosterProblems(tabs, ROSTER, moved), [
    `tags: no useListScroll( call in ${TAGS} carries tab: "tags" (found TAB)`,
  ]);
  // A prop-fed tab whose prop file stops passing it.
  assert.deepEqual(
    rosterProblems(
      tabs,
      ROSTER,
      editing(PR_PANEL, (t) =>
        t.replace('scrollTab="pulls"', 'scrollTab="issues"'),
      ),
    ),
    [`pulls: ${PR_PANEL} passes no scrollTab="pulls"`],
  );
  // An unreadable file.
  assert.deepEqual(
    rosterProblems(tabs, ROSTER, (rel) =>
      rel === TAGS ? null : readRepo(rel),
    ),
    [`tags: cannot read ${TAGS}`],
  );
  // An empty roster.
  assert.deepEqual(rosterProblems(tabs, [], readRepo), ["the roster is empty"]);
  // Unreadable calls.
  assert.throws(
    () => callTabs("useListScroll(options);", "f"),
    /no object literal/,
  );
  assert.throws(() => callTabs("useListScroll({ tab: f(", "f"), /never closes/);
  assert.throws(
    () => callTabs('useListScroll({ tab: "a', "f"),
    /unreadable source/,
  );
  // A commented-out call or prop is no wiring.
  assert.deepEqual(
    rosterProblems(
      tabs,
      ROSTER,
      editing(TAGS, (t) =>
        t
          .split("useListScroll(")
          .join("useOtherHook(")
          .concat('\n// useListScroll({ tab: "tags" })\n'),
      ),
    ),
    [`tags: ${TAGS} has no useListScroll( call`],
  );
  assert.deepEqual(
    rosterProblems(
      tabs,
      ROSTER,
      editing(PR_PANEL, (t) =>
        t
          .replace('scrollTab="pulls"', 'scrollTab="issues"')
          .concat('\nconst c = <div>{/* scrollTab="pulls" */}</div>;\n'),
      ),
    ),
    [`pulls: ${PR_PANEL} passes no scrollTab="pulls"`],
  );
  // Only the twin's own tag carries the prop: another component's, or a data
  // attribute, is no wiring; the braced spelling is.
  const pullsProblem = [`pulls: ${PR_PANEL} passes no scrollTab="pulls"`];
  assert.deepEqual(
    rosterProblems(
      tabs,
      ROSTER,
      editing(PR_PANEL, (t) =>
        t
          .replace('scrollTab="pulls"', 'scrollTab="issues"')
          .concat('\nconst c = <Other scrollTab="pulls" />;\n'),
      ),
    ),
    pullsProblem,
  );
  assert.deepEqual(
    rosterProblems(
      tabs,
      ROSTER,
      editing(PR_PANEL, (t) =>
        t.replace('scrollTab="pulls"', 'data-scrollTab="pulls"'),
      ),
    ),
    pullsProblem,
  );
  assert.deepEqual(
    rosterProblems(
      tabs,
      ROSTER,
      editing(PR_PANEL, (t) =>
        t.replace('scrollTab="pulls"', 'scrollTab={"pulls"}'),
      ),
    ),
    [],
  );
  assert.deepEqual(
    propTabs('const a = <ConversationListPanel scrollTab="pulls" />;', "f.tsx"),
    ["pulls"],
  );
  assert.throws(
    () => propTabs("const a = <ConversationListPanel x={1}", "f.tsx"),
    /never closes|unreadable source/,
  );
  assert.throws(
    () => callTabs("useListScroll({ repoPath, ready: true });", "f"),
    /no tab: member/,
  );
  // Comments, strings and nested brackets in the call do not end a member.
  assert.deepEqual(
    callTabs(
      'useListScroll({\n  // "tab: \\"x\\"" (a note, don\'t read)\n  ready: f({ a: [1, 2] }, "}"),\n  tab: "y", // trailing\n  scrollTo: (t) => g(t),\n});',
      "f",
    ),
    ['"y"'],
  );
  assert.deepEqual(callTabs("useListScroll({ tab: scrollTab ?? null })", "f"), [
    "scrollTab ?? null",
  ]);
  // An unreadable union.
  assert.throws(() => unionTabs("export const x = 1;\n"), /no RepoTab union/);
  assert.throws(
    () => unionTabs('export type RepoTab =\n  | "a"\n  | "b"'),
    /never closes/,
  );
  assert.throws(
    () => unionTabs('export type RepoTab =\n  | "a"\n  | string;\n'),
    /unreadable/,
  );
  assert.deepEqual(unionTabs('export type RepoTab =\n  | "a"\n  | "b-c";\n'), [
    "a",
    "b-c",
  ]);
});
