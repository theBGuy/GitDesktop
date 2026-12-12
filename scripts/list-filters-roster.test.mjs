// Roster of the per-tab list state: every key of `ListFilters`
// (src/lib/stores/ui.ts) maps to the file that reads it, and that file still
// holds the key's quoted literal (`"prSearch"` for prSearch). `prState` and
// `issueState`, which no `useListFilter` call names, keep the tokens
// `listFilters.prState` and `listFilters.issueState`. A twin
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
const ACTIONS = "src/features/actions/ActionsPanel.tsx";

/** [key, file, token]; the token defaults to the key's quoted literal. */
export const ROSTER = [
  ["prState", PR_PANEL, "listFilters.prState"],
  ["prSearch", LOCAL_REMOTE],
  ["prArchived", LOCAL_REMOTE],
  ["prAuthors", REMOTE_LIST],
  ["prLabels", REMOTE_LIST],
  ["prLimit", PR_PANEL],
  ["issueState", ISSUE_PANEL, "listFilters.issueState"],
  ["issueSearch", LOCAL_REMOTE],
  ["issueArchived", LOCAL_REMOTE],
  ["issueAuthors", REMOTE_LIST],
  ["issueLabels", REMOTE_LIST],
  ["issueLimit", ISSUE_PANEL],
  ["actionsSearch", ACTIONS],
  ["actionsFacets", ACTIONS],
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
  ["insightsAllTime", "src/features/repository/insights/InsightsBoard.tsx"],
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
  let inComment = false;
  for (let i = start + 1; i < lines.length; i++) {
    // Block comments that open at a line's start drop out wherever they close,
    // so a member that follows one on its line is still read.
    let line = lines[i].trim();
    for (;;) {
      if (inComment) {
        const end = line.indexOf("*/");
        if (end < 0) break;
        line = line.slice(end + 2).trim();
        inComment = false;
      }
      if (!line.startsWith("/*")) break;
      inComment = true;
      line = line.slice(2);
    }
    if (inComment) continue;
    if (line === "}") {
      if (keys.length === 0) throw new Error(`${UI}: ListFilters is empty`);
      return keys;
    }
    // Every member on the line is read; a part that isn't one fails.
    for (const part of memberParts(line)) {
      if (part.startsWith("//")) break;
      const m = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)\??:/.exec(part);
      if (!m) throw new Error(`${UI}: unreadable ListFilters line ${line}`);
      keys.push(m[1]);
    }
  }
  throw new Error(`${UI}: ListFilters block never closes`);
}

/** A line split at the `;` and `,` that sit outside every bracket, trimmed,
 *  empty parts dropped. */
function memberParts(line) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if ("{[(<".includes(c)) depth++;
    else if ("}])".includes(c) || (c === ">" && line[i - 1] !== "=")) depth--;
    else if ((c === ";" || c === ",") && depth === 0) {
      parts.push(line.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(line.slice(from));
  return parts.map((p) => p.trim()).filter((p) => p !== "");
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
  // A member after a comment closed on the member's line, or after a
  // multi-line comment that closes there, is still read.
  assert.deepEqual(
    interfaceKeys(
      "export interface ListFilters {\n  /** x */ a: string;\n  /*\n   * y\n   */ b?: number;\n}\n",
    ),
    ["a", "b"],
  );
  assert.throws(
    () =>
      interfaceKeys(
        "export interface ListFilters {\n  /** x */ [k: string]: x;\n}\n",
      ),
    /unreadable/,
  );
  // Two members on one line read as both; a second part that isn't a member
  // fails.
  assert.deepEqual(
    interfaceKeys(
      "export interface ListFilters {\n  prSearch: string; secondarySearch?: string;\n  m: Record<string, number>;\n}\n",
    ),
    ["prSearch", "secondarySearch", "m"],
  );
  assert.throws(
    () =>
      interfaceKeys(
        "export interface ListFilters {\n  a: string; [k: string]: x;\n}\n",
      ),
    /unreadable/,
  );
});
