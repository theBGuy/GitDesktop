// Roster of the per-tab list state: every key of `ListFilters`
// (src/lib/stores/ui.ts) maps to the file that reads it, and that file still
// holds the key's quoted literal (`"prSearch"` for prSearch). `prState`, which
// no `useListFilter` call names, keeps the token `listFilters.prState`. A twin
// hook holds the literal of each key it serves, one row per key, so a twin that
// reads only its pr* keys fails. Fails on a dead key (no row, or a row whose
// file lacks the literal), a row for a key the interface no longer has, an
// interface block or roster file it cannot read, and an empty roster.
// Not covered: a NEW panel `useState` holding list state; that stays a review
// concern.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const UI = "src/lib/stores/ui.ts";
const PR_PANEL = "src/features/pulls/PullRequestsPanel.tsx";
const ISSUE_PANEL = "src/features/issues/IssuesPanel.tsx";
const LOCAL_REMOTE = "src/features/conversations/useLocalRemoteFilter.ts";
const REMOTE_LIST = "src/features/conversations/useRemoteListFilter.ts";
const DISCUSSIONS = "src/features/discussions/DiscussionsPanel.tsx";
const HISTORY = "src/features/history/HistoryPanel.tsx";
const CHANGES = "src/features/repository/ChangesPanel.tsx";
const TODOS = "src/features/code-todos/CodeTodosPanel.tsx";
const SESSIONS = "src/features/sessions/SessionList.tsx";
const DEPS = "src/features/repository/insights/DependenciesCard.tsx";

/** [key, file, token]; the token defaults to the key's quoted literal. */
export const ROSTER = [
  ["prState", PR_PANEL, "listFilters.prState"],
  ["prSearch", LOCAL_REMOTE],
  ["prArchived", LOCAL_REMOTE],
  ["prAuthors", REMOTE_LIST],
  ["prLabels", REMOTE_LIST],
  ["prLimit", PR_PANEL],
  ["issueState", ISSUE_PANEL],
  ["issueSearch", LOCAL_REMOTE],
  ["issueArchived", LOCAL_REMOTE],
  ["issueAuthors", REMOTE_LIST],
  ["issueLabels", REMOTE_LIST],
  ["issueLimit", ISSUE_PANEL],
  ["actionsSearch", "src/features/actions/ActionsPanel.tsx"],
  ["discussionsSearch", DISCUSSIONS],
  ["discussionsCategory", DISCUSSIONS],
  ["discussionsLimit", DISCUSSIONS],
  ["historySearch", HISTORY],
  ["historySearchAll", HISTORY],
  ["changesSearch", CHANGES],
  ["changesKinds", CHANGES],
  ["tagsSearch", "src/features/tags/TagsPanel.tsx"],
  ["findingsSearch", "src/features/security-findings/FindingsPanel.tsx"],
  ["todosSearch", TODOS],
  ["todoMarkersOff", TODOS],
  ["projectsArchived", "src/features/projects/ProjectsBoardPanel.tsx"],
  ["sessionsTab", SESSIONS],
  ["sessionsSearch", SESSIONS],
  ["depsSearch", DEPS],
  ["depsDirectOnly", DEPS],
];

/** The member names of `export interface ListFilters { … }`; throws when the
 *  block is missing, unterminated, or holds a line it cannot read. */
export function interfaceKeys(uiText) {
  const lines = uiText.split(/\r?\n/);
  const start = lines.findIndex((l) =>
    /^export interface ListFilters \{\s*$/.test(l),
  );
  if (start < 0) throw new Error(`${UI}: no ListFilters interface block`);
  const keys = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "}") {
      if (keys.length === 0) throw new Error(`${UI}: ListFilters is empty`);
      return keys;
    }
    if (
      line === "" ||
      line.startsWith("/**") ||
      line.startsWith("*") ||
      line.startsWith("//")
    )
      continue;
    const m = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)\??:/.exec(line);
    if (!m) throw new Error(`${UI}: unreadable ListFilters line ${line}`);
    keys.push(m[1]);
  }
  throw new Error(`${UI}: ListFilters block never closes`);
}

/** Every roster problem, given the interface keys and a file reader that
 *  returns null for a file it cannot read. */
export function rosterProblems(keys, roster, readFile) {
  if (roster.length === 0) return ["the roster is empty"];
  const problems = [];
  const rows = new Map(roster.map((r) => [r[0], r]));
  for (const key of keys)
    if (!rows.has(key)) problems.push(`dead key: ${key} has no roster row`);
  for (const [key, file, token = `"${key}"`] of roster) {
    if (!keys.includes(key)) {
      problems.push(`stale row: ${key} is not a ListFilters key`);
      continue;
    }
    const text = readFile(file);
    if (text === null) problems.push(`${key}: cannot read ${file}`);
    else if (!text.includes(token))
      problems.push(`${key}: ${file} no longer holds ${token}`);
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

test("every ListFilters key has its reader", () => {
  const ui = readRepo(UI);
  assert.notEqual(ui, null, `cannot read ${UI}`);
  const keys = interfaceKeys(ui);
  assert.equal(keys.length, ROSTER.length);
  assert.deepEqual(rosterProblems(keys, ROSTER, readRepo), []);
});

test("controls: each failure arm names what failed", () => {
  const keys = interfaceKeys(readRepo(UI));
  // A twin that stops reading its issue key fails on that key and file.
  const withoutIssueSearch = (rel) => {
    const text = readRepo(rel);
    return rel === LOCAL_REMOTE ? text.split('"issueSearch"').join("") : text;
  };
  assert.deepEqual(rosterProblems(keys, ROSTER, withoutIssueSearch), [
    `issueSearch: ${LOCAL_REMOTE} no longer holds "issueSearch"`,
  ]);
  assert.deepEqual(rosterProblems([...keys, "newKey"], ROSTER, readRepo), [
    "dead key: newKey has no roster row",
  ]);
  assert.deepEqual(
    rosterProblems(
      keys.filter((k) => k !== "depsSearch"),
      ROSTER,
      readRepo,
    ),
    ["stale row: depsSearch is not a ListFilters key"],
  );
  assert.deepEqual(
    rosterProblems(keys, ROSTER, (rel) =>
      rel === DEPS ? null : readRepo(rel),
    ),
    [`depsSearch: cannot read ${DEPS}`, `depsDirectOnly: cannot read ${DEPS}`],
  );
  assert.deepEqual(rosterProblems(keys, [], readRepo), ["the roster is empty"]);
  // A multi-line JSDoc above a key reads as the same key list.
  const ui = readRepo(UI);
  const documented = ui.replace(
    /^(export interface ListFilters \{)(\r?\n)/m,
    (_, head, eol) =>
      `${head}${eol}  /**${eol}   * A doc line.${eol}   */${eol}`,
  );
  assert.notEqual(documented, ui);
  assert.deepEqual(interfaceKeys(documented), keys);
  assert.throws(() => interfaceKeys("export const x = 1;\n"), /no ListFilters/);
  assert.throws(
    () => interfaceKeys("export interface ListFilters {\n  a: string;\n"),
    /never closes/,
  );
  assert.throws(
    () =>
      interfaceKeys("export interface ListFilters {\n  [k: string]: x;\n}\n"),
    /unreadable/,
  );
});
