// Guard: a react-query options object whose queryFn reads LOCAL state (git IPC,
// app-data stores, the keychain, local files, local process and CLI probes) sets
// `networkMode: "always"`. react-query's default "online" mode parks a fetch while the
// OS reports no connection, and a parked query is neither loading nor errored — the
// surface waits forever with nothing on screen saying why.
//
// Scope: every .ts/.tsx file under src/. The unit is an object literal carrying a
// `queryFn:` key; that same object must set `networkMode: "always"` at its own top
// level. A queryFn counts as local when it names a callee from LOCAL_CALLEE_FAMILIES
// or LOCAL_CALLEES (bare, or qualified as `api.`), or invokes a command from
// LOCAL_COMMANDS; a raw `invoke` of any other command fails until it is classified.
// Blind spots, by design: a local read behind a helper whose name matches no callee
// entry; options spread into the object from somewhere the scan doesn't follow; and
// a `queryFn` spelled as a quoted key or reached through `.bind()`. The `git` family
// also claims the rare networked git IPC inside a queryFn, forcing "always" there —
// failing fast instead of parking, sanctioned only where the queryFn absorbs that
// failure (CreatePrDialog's upstream fetch).
//
// Second rule: an "always" object whose queryFn crosses the network in a way this
// scan recognizes (NETWORK_CALLEES, the NETWORK_CALLEE_FAMILIES,
// NETWORK_COMMANDS, MIXED_COMMANDS) must be listed in NETWORKED_ALWAYS and state
// `refetchOnReconnect` at its own top level. query-core defaults that option to
// false under "always", so an unset one silently loses recovery when the
// connection returns. Not exhaustive: a `fetch…` helper, a raw `fetch()`, or a
// networked helper named in a local family goes unseen, and NETWORKED_ALWAYS
// can't hold such a read (an entry matching no recognized read fails as stale).
// Route its callee through a name the scan recognizes first (a NETWORK_CALLEES
// entry or a forge/gh/jira name; a misfiled command moves to NETWORK_COMMANDS or
// MIXED_COMMANDS), then list it. This rule's blind spot mirrors the first's: a
// spread placed AFTER a stated `refetchOnReconnect` reads as present here but can
// override it at runtime.
//
// Runs in CI's installless `guards` job, so node built-ins ONLY.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLOSE,
  escapeRe,
  lineOf,
  maskNonCode,
  matchBrace,
  OPEN,
  ScanError,
  sourceFiles,
} from "./lib/ts-mask.mjs";

/** camelCase name families that read local state in this codebase: `gitX` IPC
 *  wrappers, `listX`/`loadX`/`getX`/`readX` store and file reads, `detectX` probes.
 *  Matched only as a camelCase word (`gitStatus`, never `github…`). */
const LOCAL_CALLEE_FAMILIES = ["git", "list", "load", "get", "read", "detect"];

/** Local reads whose names fit no family. */
const LOCAL_CALLEES = [
  "checkGitInstalled",
  "pathIsDir",
  "committedPathKind",
  "dependabotGet",
  "fundingGet",
  "commitOnRemote",
  "commitRemotes",
  "forgeWebRemotes",
  "conflictSides",
  "repoIdentity",
  "repoIdentityStrict",
  "jiraAccount",
  "forgeBbAccount",
  "forgeGitlabReviewTokenStatus",
  "forgeProviderFeatures",
  "forgeMyWorkSources",
  "customImageStatus",
  "pathLauncherStatus",
  "terminalCommandStatus",
  "githubLinksStatus",
  "folderMenuStatus",
  "mcpLauncherPath",
  "mcpGlobalStatus",
  "resolveTaskInterpreter",
];

/** Reads that cross the network, whatever family their name fits. */
const NETWORK_CALLEES = [
  "gitFetch",
  "gitFetchRemote",
  "gitFetchObjects",
  "gitPull",
  "gitPush",
  // Local checks, then one `ls-remote` of the remote it names.
  "gitRemoteRenameCheck",
  "forgeStatus",
];

/** camelCase name families that cross the network: the `forgeX`, `ghX` and `jiraX`
 *  wrappers. Matched like LOCAL_CALLEE_FAMILIES (`ghRunList`, never `ghost…` or
 *  `forget…`), and a LOCAL_CALLEES name (`forgeBbAccount`, `jiraAccount`) is never
 *  one of them. */
const NETWORK_CALLEE_FAMILIES = ["forge", "gh", "jira"];

/** Tauri commands a queryFn may `invoke` directly, classified. An unlisted command
 *  fails the guard: a raw invoke carries no name for the families to match. A MIXED
 *  command reads local state AND crosses the network, so both rules apply to it. */
const LOCAL_COMMANDS = ["resolve_task_script"];
const NETWORK_COMMANDS = [];
// system_health probes local CLIs, but its gh/glab auth checks validate online.
const MIXED_COMMANDS = ["system_health"];

/** The sanctioned networked reads under "always", each absorbing its transport
 *  failure rather than parking offline. Matched like EXEMPT; an entry matching no
 *  networked "always" object this scan recognizes fails, and so does a recognized
 *  one missing from this list. */
const NETWORKED_ALWAYS = [
  {
    file: "src/features/pulls/create-pr-parent.ts",
    queryKey: '["repo", repoPath, "create-pr-parent-branches"]',
    reason:
      "the upstream fetch's failure is caught, so offline still lists the local upstream refs",
  },
  {
    file: "src/lib/git/queries/accounts.ts",
    queryKey: '["repo", repo, "forge-status"]',
    reason:
      "a probe that can't reach its host rejects, settling on the can't-reach arm",
  },
  {
    file: "src/lib/system/health.ts",
    queryKey: '["system-health"]',
    reason:
      "the About screen's diagnostics are most wanted offline; a failed auth check maps to a status",
  },
  {
    file: "src/lib/attachments/use-attachment-support.ts",
    queryKey: '["system-health"]',
    reason:
      "a pending or failed probe leaves the attach gate open, and Rust refuses the post with the same sentence",
  },
  {
    file: "src/lib/git/queries/accounts.ts",
    queryKey: '["gh-accounts"]',
    reason:
      "gh spawns the gh CLI locally; must run regardless of navigator.onLine, like system-health",
  },
];

/** Justified misses: the file, the query's key literal as its source spells it (so a
 *  second query in the file is never exempted along with it), and why the object stays
 *  without `networkMode: "always"`. An entry matching no offender fails. */
const EXEMPT = [
  {
    file: "src/lib/automations/useBackgroundPrSync.ts",
    queryKey: '["background-pr-sync"]',
    reason:
      "a forge poller: its store reads only gate the network calls, so parking it offline is the intent",
  },
  {
    file: "src/lib/git/queries/branches.ts",
    queryKey: '"remote-rename-check"',
    reason:
      "the remote rename's check runs ls-remote against the remote, so it must pause offline rather than fail as if the remote were unreachable",
  },
];

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(REPO_ROOT, "src");

/** Floors for the scanned corpus (714 files, 261 queryFn keys reached, and 122 local
 *  sites measured when this guard was written). A walk, key match or callee list that
 *  goes inert finds nothing and reports OK, so the counts are asserted rather than
 *  trusted; the site floor sits near the measure so a partly-inert match trips it too. */
const FILE_FLOOR = 500;
const QUERYFN_KEY_FLOOR = 230;
const LOCAL_SITE_FLOOR = 115;

const CALLEE_NAME = String.raw`(?:(?:${LOCAL_CALLEE_FAMILIES.join("|")})(?=[A-Z])[\w$]*|(?:${LOCAL_CALLEES.map(escapeRe).join("|")})(?![\w$]))`;
// A callee is bare (not a property of some other object) or qualified as `api.`,
// and is called or IS the value's tail (`queryFn: loadSettings`, `… : api.gitX`) —
// never a mere argument such as a `gitRef` variable.
const LOCAL_CALL_RE = new RegExp(
  String.raw`(?:\bapi\.|(?<![\w$.]))${CALLEE_NAME}(?=\s*(?:[(<]|$))`,
  "g",
);
const NETWORK_NAME = String.raw`(?:(?:${NETWORK_CALLEES.map(escapeRe).join("|")})(?![\w$])|(?!(?:${LOCAL_CALLEES.map(escapeRe).join("|")})(?![\w$]))(?:${NETWORK_CALLEE_FAMILIES.join("|")})(?=[A-Z])[\w$]*)`;
const NETWORK_CALL_RE = new RegExp(
  String.raw`(?:\bapi\.|(?<![\w$.]))${NETWORK_NAME}(?=\s*(?:[(<]|$))`,
  "g",
);
const NAMED_LOCAL_RE = new RegExp(`^${CALLEE_NAME}$`);
const INVOKE_RE = /(?<![\w$.])invoke\s*(?:<[^()]*?>)?\s*\(/g;
const INVOKE_COMMAND_RE = /^invoke\s*(?:<[^()]*?>)?\s*\(\s*(["'])([\w-]+)\1/;
/** A brace that opens a TYPE body, read from the masked text before it: an
 *  interface's, a `type X =` alias's, or an `&` / `|` operand's (no options
 *  object follows a single `&` or `|`). Any other type position (`o: { … }`)
 *  is read as an object, so a member there still fails as a non-key. An
 *  alias's type parameters hold no declaration keyword: without a semicolon
 *  the alias's statement would otherwise run on to the next one's `= {`. */
const TYPE_BODY_RE =
  /(?:\binterface\s+[\w$]+[^{};=]*|\btype\s+[\w$]+\s*(?:<(?:(?!\b(?:const|let|var)\b)[^{};])*>)?\s*=\s*|(?<![&|])[&|]\s*)$/;

/** Whether `index` sits at nesting depth zero between `from` and itself. */
function atTopLevel(masked, from, index) {
  let depth = 0;
  for (let i = from; i < index; i++) {
    if (OPEN.has(masked[i])) depth++;
    else if (CLOSE.has(masked[i])) depth--;
  }
  return depth === 0;
}

/**
 * One file's verdict: `sites` counts queryFns making a local read, `offenders` are
 * those whose object lacks a top-level `networkMode: "always"`, `networked` are the
 * "always" objects whose queryFn crosses the network (each noting whether it states
 * `refetchOnReconnect`), and `ambiguities` are shapes the scan can't read (each fails
 * the guard).
 */
function scanSource(source, file) {
  const offenders = [];
  const networked = [];
  const ambiguities = [];
  let sites = 0;
  let keys = 0;
  let masked;
  try {
    masked = maskNonCode(source, file.endsWith(".tsx"));
  } catch (e) {
    if (!(e instanceof ScanError)) throw e;
    return {
      keys,
      sites,
      offenders,
      networked,
      ambiguities: [`${file}: ${e.message}`],
    };
  }
  // A renamed import hides a local callee from the name match: `* as x` of a
  // first-party module, or `{ gitStatus as s }`. Read from the SOURCE (the mask blanks
  // the module path), keeping only imports the mask shows as code.
  for (const m of source.matchAll(
    /\bimport\s+(?!type\b)([^;]*?)\s+from\s+["']([^"']+)["']/g,
  )) {
    if (masked.slice(m.index, m.index + 6) !== "import") continue;
    const [, clause, from] = m;
    const at = `${file}:${lineOf(source, m.index)}`;
    const ns = /\*\s*as\s+([\w$]+)/.exec(clause);
    if (ns && ns[1] !== "api" && /^(\.|@\/)/.test(from))
      ambiguities.push(
        `${at}: imports the first-party module "${from}" as namespace \`${ns[1]}\` — its calls are invisible to this scan; import the names, or use \`* as api\``,
      );
    for (const r of clause.matchAll(/([\w$]+)\s+as\s+([\w$]+)/g))
      if (r[1] !== r[2] && NAMED_LOCAL_RE.test(r[1]))
        ambiguities.push(
          `${at}: renames the local callee \`${r[1]}\` to \`${r[2]}\` — import it under its own name`,
        );
  }
  for (const m of masked.matchAll(/\bqueryFn\b/g)) {
    const at = m.index;
    const site = `${file}:${lineOf(source, at)}`;
    // A property READ (`options.queryFn`) is not an options object.
    if (/\.\s*$/.test(masked.slice(Math.max(0, at - 4), at))) continue;
    let open = -1;
    for (let i = at - 1, depth = 0; i >= 0; i--) {
      if (masked[i] === "}") depth++;
      else if (masked[i] === "{") {
        if (depth === 0) {
          open = i;
          break;
        }
        depth--;
      }
    }
    // A type member (`queryFn?: …` in an interface or alias) is no options object.
    if (
      open !== -1 &&
      TYPE_BODY_RE.test(masked.slice(Math.max(0, open - 400), open))
    )
      continue;
    const colon = /^\s*:/.exec(masked.slice(at + "queryFn".length));
    if (!colon) {
      ambiguities.push(
        `${site}: \`queryFn\` is not a \`queryFn: …\` key (shorthand or destructure) — spell the key out`,
      );
      continue;
    }
    const close = open === -1 ? -1 : matchBrace(masked, open);
    if (close === -1) {
      ambiguities.push(`${site}: no balanced object encloses this queryFn`);
      continue;
    }
    keys++;
    const valueStart = at + "queryFn".length + colon[0].length;
    // A top-level comma ends the value only when the next property follows: a
    // comma inside type arguments (`invoke<Record<string, X>>(`) sits at the same
    // bracket depth. Anything else runs on, over-reading rather than cutting short.
    let valueEnd = close;
    for (let i = valueStart, depth = 0; i < close; i++) {
      if (OPEN.has(masked[i])) depth++;
      else if (CLOSE.has(masked[i])) depth--;
      else if (
        masked[i] === "," &&
        depth === 0 &&
        /^,\s*(?:[\w$]+\s*:|\.\.\.|$)/.test(masked.slice(i, close))
      ) {
        valueEnd = i;
        break;
      }
    }
    const value = masked.slice(valueStart, valueEnd);
    const calls = [...value.matchAll(LOCAL_CALL_RE)].map((c) => c[0]);
    const netCalls = [...value.matchAll(NETWORK_CALL_RE)].map((c) => c[0]);
    for (const inv of value.matchAll(INVOKE_RE)) {
      const command = INVOKE_COMMAND_RE.exec(
        source.slice(valueStart + inv.index),
      )?.[2];
      const local =
        LOCAL_COMMANDS.includes(command) || MIXED_COMMANDS.includes(command);
      const network =
        NETWORK_COMMANDS.includes(command) || MIXED_COMMANDS.includes(command);
      if (local) calls.push(`invoke:${command}`);
      if (network) netCalls.push(`invoke:${command}`);
      if (!local && !network)
        ambiguities.push(
          `${site}: queryFn invokes ${command ? `"${command}"` : "a non-literal command"} — classify it in LOCAL_COMMANDS, NETWORK_COMMANDS or MIXED_COMMANDS`,
        );
    }
    if (calls.length === 0 && netCalls.length === 0) continue;
    const topLevelKeys = (name) =>
      [
        ...masked
          .slice(open + 1, close)
          .matchAll(new RegExp(String.raw`\b${name}\s*:`, "g")),
      ].filter((k) => atTopLevel(masked, open + 1, open + 1 + k.index));
    const modes = topLevelKeys("networkMode");
    // The value is read from the SOURCE: the mask blanks string contents.
    const always = modes.some((k) =>
      /^networkMode\s*:\s*(["'])always\1/.test(
        source.slice(open + 1 + k.index),
      ),
    );
    const object = source.slice(open, close + 1);
    if (calls.length > 0) {
      sites++;
      if (!always)
        offenders.push({
          site,
          file,
          calls: [...new Set(calls)],
          why: modes.length > 0 ? "sets another networkMode" : "sets none",
          object,
        });
    }
    if (netCalls.length > 0 && always)
      networked.push({
        site,
        file,
        calls: [...new Set(netCalls)],
        reconnect: topLevelKeys("refetchOnReconnect").length > 0,
        object,
      });
  }
  return { keys, sites, offenders, networked, ambiguities };
}

test("the scan flags a local queryFn without networkMode (negative control)", () => {
  const bare = scanSource(
    "const q = useQuery({\n  queryKey: k,\n  queryFn: () => api.gitStatus(repo),\n});\n",
    "fixture.ts",
  );
  assert.equal(bare.sites, 1, "the local-callee match went inert");
  assert.equal(bare.offenders.length, 1, "a bare local queryFn passed");
  assert.deepEqual(bare.offenders[0].calls, ["api.gitStatus"]);

  for (const family of LOCAL_CALLEE_FAMILIES) {
    const r = scanSource(
      `useQuery({ queryFn: () => ${family}Thing(repo) });`,
      "f.ts",
    );
    assert.equal(r.offenders.length, 1, `the ${family}X family went inert`);
  }
  for (const callee of LOCAL_CALLEES) {
    const r = scanSource(`useQuery({ queryFn: () => ${callee}(r) });`, "f.ts");
    assert.equal(r.offenders.length, 1, `${callee} no longer counts as local`);
  }
  for (const command of [...LOCAL_COMMANDS, ...MIXED_COMMANDS]) {
    const r = scanSource(
      `useQuery({ queryFn: () => invoke<X>("${command}", {}) });`,
      "f.ts",
    );
    assert.equal(r.offenders.length, 1, `"${command}" no longer counts`);
  }

  const typeArgs = scanSource(
    "useQuery({ queryFn: () => wrap<A, B>(gitStatus(r)), enabled });",
    "fixture.ts",
  );
  assert.equal(
    typeArgs.offenders.length,
    1,
    "a comma inside type arguments ended the queryFn value early",
  );

  const online = scanSource(
    'useQuery({ queryFn: () => gitStatus(repo), networkMode: "online" });',
    "fixture.ts",
  );
  assert.equal(
    online.offenders.length,
    1,
    'a networkMode other than "always" satisfied the guard',
  );

  const nested = scanSource(
    'useQuery({\n  queryFn: async () => {\n    await c.fetchQuery({ queryKey: k, queryFn: f, networkMode: "always" });\n    return api.gitLog(repo);\n  },\n});\n',
    "fixture.ts",
  );
  assert.equal(
    nested.offenders.length,
    1,
    "a networkMode nested inside the queryFn body satisfied the OUTER object",
  );

  const lateKey = scanSource(
    'queryOptions({ queryKey: ["}"], queryFn: () => api.gitBlame(repo, `${a}/${b}`) });',
    "fixture.ts",
  );
  assert.equal(
    lateKey.offenders.length,
    1,
    "braces inside a string or template threw the enclosing-object walk off",
  );
});

test("a regex after a keyword is masked, so its text can't pose as code", () => {
  for (const keyword of ["return", "throw", "typeof", "case", "in"]) {
    const r = scanSource(
      `function f(s) {\n  ${keyword} /queryFn: { x/.test(s);\n}\nuseQuery({ queryFn: () => gitLog(r) });\n`,
      "fixture.ts",
    );
    assert.deepEqual(r.ambiguities, [], `${keyword} /re/: read as code`);
    assert.equal(r.sites, 1, `${keyword} /re/: its body was scanned as a site`);
    assert.equal(r.offenders.length, 1, `${keyword} /re/: the real site lost`);
  }
});

test("JSX is read as markup, its expressions as code", () => {
  const r = scanSource(
    [
      "export function V() {",
      "  const q = useQuery({ queryFn: () => gitStatus(p) });",
      "  return (",
      '    <div className="a{b}" title={x ? "}" : `{`}>',
      "      Couldn't load {n} // not a comment",
      "      {/* queryFn: { */}",
      "      <Row data={{ a: 1 }} onClick={() => go()} />",
      '      <button type="b" // a gap comment',
      "        /* another */ disabled>x</button>",
      "      {ok && <><b>it's</b></>}",
      "      <List<{ render: () => Node }, true> items={xs} />",
      "    </div>",
      "  );",
      "}",
    ].join("\n"),
    "fixture.tsx",
  );
  assert.deepEqual(r.ambiguities, [], "a JSX construct went unread");
  assert.equal(r.sites, 1, "JSX text or attributes posed as a site");
  assert.equal(r.offenders.length, 1, "the component's local query was lost");
  const generic = scanSource(
    "const s = useState<Set<string>>(new Set());\nconst t = a < b;\nconst u = <K extends keyof D>(k: K) => k;\nconst v = <T,>(x: T) => x;\n",
    "fixture.tsx",
  );
  assert.deepEqual(generic.ambiguities, [], "a type argument opened JSX");
});

test("the scan passes what it should", () => {
  const cases = {
    "carries networkMode":
      'useQuery({ queryFn: () => api.gitStatus(repo), networkMode: "always" });',
    "as const": `const o = { queryFn: () => gitLog(r), networkMode: "always" as const };`,
    "single quotes":
      "useQuery({ queryFn: () => gitLog(r), networkMode: 'always' });",
    "forge call": "useQuery({ queryFn: () => api.forgePrList(repo) });",
    "github is not git": "useQuery({ queryFn: () => api.githubThing(repo) });",
    "another object's getter":
      "useQuery({ queryFn: () => client.getQueryData(k) ?? fetchX() });",
    "a local-looking argument":
      "useQuery({ queryFn: () => ghDispatch(repo, gitRef), enabled });",
    "local call only in a comment":
      "useQuery({ queryFn: () => /* api.gitLog */ api.forgeView(repo) });",
    "local call in a sibling key":
      "useQuery({ queryFn: () => api.forgeView(repo), select: () => api.gitLog });",
    "property read":
      "const f = opts.queryFn;\nuseQuery({ queryFn: f, networkMode: 'always' });",
    "type import": 'import type { Foo } from "../api";',
    "plain named import": 'import { gitStatus } from "@/lib/git/api";',
  };
  for (const [name, src] of Object.entries(cases)) {
    const r = scanSource(src, "fixture.ts");
    assert.deepEqual(r.offenders, [], `${name}: flagged`);
    assert.deepEqual(r.ambiguities, [], `${name}: ambiguous`);
  }
});

test("shapes the scan can't read fail closed", () => {
  const cases = {
    "shorthand key": "useQuery({ queryKey, queryFn });",
    "unterminated block comment":
      "useQuery({ queryFn: () => api.gitLog(repo) /* never closed });",
    "unterminated string": 'useQuery({ queryFn: () => api.gitLog("repo) });',
    "unbalanced object": "queryFn: () => api.gitLog(repo) });",
    "unclassified invoke":
      'useQuery({ queryFn: () => invoke("brand_new_command") });',
    "non-literal invoke": "useQuery({ queryFn: () => invoke(cmd) });",
    "unclassified invoke behind comma'd type arguments":
      'useQuery({ queryFn: () => invoke<Record<string, X>>("brand_new_cmd"), enabled });',
    "renamed local callee": 'import { gitStatus as s } from "@/lib/git/api";',
    "other api alias": 'import * as git from "../api";',
    "first-party namespace":
      'import * as store from "@/lib/pulls/local";\nuseQuery({ queryFn: () => store.listLocalPrs(repo) });',
  };
  for (const [name, src] of Object.entries(cases)) {
    const r = scanSource(src, "fixture.ts");
    assert.notDeepEqual(r.ambiguities, [], `${name}: read as unambiguous`);
  }
  const jsx = scanSource("const v = <div>never closed;\n", "fixture.tsx");
  assert.notDeepEqual(jsx.ambiguities, [], "unterminated JSX read cleanly");
});

test("a type member is no options object, and only type bodies are skipped", () => {
  const types = {
    "interface member":
      "interface O {\n  queryKey: K;\n  queryFn?: () => ReturnType<typeof gitStatus>;\n}\n",
    "interface with extends":
      "interface O<T> extends Base<T> { queryFn: () => gitLog(r); }",
    "type alias": "type O = { queryFn?: () => Promise<T> };",
    "generic alias": "type O<T> = { queryFn: (k: K) => T };",
    "intersection operand":
      "type O<T> = Base & { readonly queryFn?: () => T };",
    "union operand": "type O = A | { queryFn(): T };",
  };
  for (const [name, src] of Object.entries(types)) {
    const r = scanSource(src, "fixture.ts");
    assert.equal(r.keys, 0, `${name}: read as an options object`);
    assert.deepEqual(r.ambiguities, [], `${name}: ambiguous`);
  }
  const objects = {
    "beside an interface":
      "interface O { queryFn?: () => T }\nuseQuery({ queryFn: () => api.gitStatus(repo) });",
    "after &&": "const o = on && { queryFn: () => gitLog(r) };",
    "after ||": "const o = given || { queryFn: () => gitLog(r) };",
    "after =": "const o = { queryFn: () => gitLog(r) };",
    "after a semicolon-free generic alias":
      "type Id<T> = T\nconst opts: QueryOptions<Data> = { queryFn: () => gitLog(r) };",
  };
  for (const [name, src] of Object.entries(objects)) {
    const r = scanSource(src, "fixture.ts");
    assert.equal(
      r.offenders.length,
      1,
      `${name}: a local options object passed`,
    );
  }
  const param = scanSource(
    "function f(o: { queryFn?: () => T }) {}",
    "fixture.ts",
  );
  assert.notDeepEqual(
    param.ambiguities,
    [],
    "a member in a type position the skip doesn't read was skipped",
  );
});

test('a networked read under "always" is seen, with its refetchOnReconnect', () => {
  for (const callee of NETWORK_CALLEES) {
    const r = scanSource(
      `useQuery({ queryFn: () => api.${callee}(r), networkMode: "always" });`,
      "f.ts",
    );
    assert.equal(
      r.networked.length,
      1,
      `${callee} no longer counts as networked`,
    );
    assert.equal(
      r.networked[0].reconnect,
      false,
      `${callee}: an unset refetchOnReconnect read as stated`,
    );
  }
  for (const command of [...NETWORK_COMMANDS, ...MIXED_COMMANDS]) {
    const r = scanSource(
      `useQuery({ queryFn: () => invoke<X>("${command}"), networkMode: "always" });`,
      "f.ts",
    );
    assert.equal(r.networked.length, 1, `"${command}" no longer counts`);
  }
  for (const family of NETWORK_CALLEE_FAMILIES) {
    const r = scanSource(
      `useQuery({ queryFn: () => ${family}Thing(r), networkMode: "always" });`,
      "f.ts",
    );
    assert.equal(r.networked.length, 1, `the ${family}X family went inert`);
  }
  for (const [name, call] of [
    ["a forge list read", "api.forgePrList(r)"],
    ["a gh read", "ghRunList(r)"],
    ["a jira list read", "api.jiraIssueList(site, project)"],
  ]) {
    const r = scanSource(
      `useQuery({ queryFn: () => ${call}, networkMode: "always" });`,
      "f.ts",
    );
    assert.equal(r.networked.length, 1, `${name} under "always" went unseen`);
  }
  // A local name inside a networked family stays local.
  for (const callee of LOCAL_CALLEES.filter((c) =>
    NETWORK_CALLEE_FAMILIES.some((f) => new RegExp(`^${f}[A-Z]`).test(c)),
  )) {
    const r = scanSource(
      `useQuery({ queryFn: () => api.${callee}(r), networkMode: "always" });`,
      "f.ts",
    );
    assert.deepEqual(r.networked, [], `${callee} read as networked`);
  }
  for (const callee of ["forgeBbAccount", "forgeMyWorkSources"]) {
    const r = scanSource(
      `useQuery({ queryFn: () => api.${callee}(r), networkMode: "always" });`,
      "f.ts",
    );
    assert.deepEqual(r.networked, [], `${callee} read as networked`);
  }

  const stated = scanSource(
    'useQuery({ queryFn: () => api.gitFetchRemote(r, "u"), networkMode: "always", refetchOnReconnect: true });',
    "fixture.ts",
  );
  assert.equal(
    stated.networked[0].reconnect,
    true,
    "a stated option was missed",
  );
  const statedAlways = scanSource(
    'useQuery({ queryFn: () => api.forgeStatus(r), networkMode: "always", refetchOnReconnect: "always" });',
    "fixture.ts",
  );
  assert.equal(
    statedAlways.networked[0].reconnect,
    true,
    'refetchOnReconnect: "always" was missed',
  );

  const nested = scanSource(
    'useQuery({\n  queryFn: async () => {\n    await c.fetchQuery({ queryKey: k, queryFn: f, refetchOnReconnect: true });\n    return api.forgeStatus(r);\n  },\n  networkMode: "always",\n});\n',
    "fixture.ts",
  );
  assert.equal(nested.networked.length, 1);
  assert.equal(
    nested.networked[0].reconnect,
    false,
    "a refetchOnReconnect nested inside the queryFn body satisfied the OUTER object",
  );

  const cases = {
    "default online mode keeps the reconnect default":
      "useQuery({ queryFn: () => api.forgeStatus(r) });",
    "a longer name in a networked family":
      'useQuery({ queryFn: () => api.gitFetchRemoteLog(r), networkMode: "always" });',
    "networked call only in a comment":
      'useQuery({ queryFn: () => /* api.gitFetch */ api.gitLog(r), networkMode: "always" });',
  };
  for (const [name, src] of Object.entries(cases)) {
    const r = scanSource(src, "fixture.ts");
    assert.deepEqual(r.networked, [], `${name}: read as networked`);
    assert.deepEqual(r.ambiguities, [], `${name}: ambiguous`);
  }
});

test('every local query in src/ sets networkMode: "always", and every networked one under it is sanctioned and states refetchOnReconnect', (t) => {
  const files = [...sourceFiles(SRC)];
  assert.ok(
    files.length >= FILE_FLOOR,
    `SCOPE PIN FAILED — found ${files.length} .ts/.tsx files under src/, below the floor ${FILE_FLOOR}; the walk went inert`,
  );
  let keys = 0;
  let sites = 0;
  const offenders = [];
  const networked = [];
  const ambiguities = [];
  for (const full of files) {
    const file = relative(REPO_ROOT, full).split(/[\\/]/).join("/");
    const r = scanSource(readFileSync(full, "utf8"), file);
    keys += r.keys;
    sites += r.sites;
    offenders.push(...r.offenders);
    networked.push(...r.networked);
    ambiguities.push(...r.ambiguities);
  }
  t.diagnostic(
    `${files.length} files, ${keys} queryFn keys, ${sites} local sites, ${networked.length} networked "always" reads`,
  );
  assert.ok(
    keys >= QUERYFN_KEY_FLOOR,
    `SCOPE PIN FAILED — reached ${keys} queryFn keys, below the floor ${QUERYFN_KEY_FLOOR}; the key match went inert`,
  );
  assert.ok(
    sites >= LOCAL_SITE_FLOOR,
    `SCOPE PIN FAILED — ${sites} local queryFn sites, below the floor ${LOCAL_SITE_FLOOR}; the callee match went inert`,
  );
  assert.deepEqual(
    ambiguities,
    [],
    `Shapes this guard can't read:\n${ambiguities.join("\n")}`,
  );
  const exempted = (o) =>
    EXEMPT.find((e) => e.file === o.file && o.object.includes(e.queryKey));
  const stale = EXEMPT.filter(
    (e) => !offenders.some((o) => exempted(o) === e),
  ).map((e) => `${e.file}: ${e.queryKey}`);
  assert.deepEqual(
    stale,
    [],
    `Stale EXEMPT entries (they match no bare local query — drop them):\n${stale.join("\n")}`,
  );
  const bare = offenders
    .filter((o) => !exempted(o))
    .map(
      (o) =>
        `${o.site}: queryFn calls ${o.calls.join(", ")} but its options ${o.why} — set \`networkMode: "always"\`, or EXEMPT it with a reason if the read is genuinely remote`,
    );
  assert.deepEqual(
    bare,
    [],
    `Local reads park offline without networkMode "always":\n${bare.join("\n")}`,
  );

  const sanctioned = (n) =>
    NETWORKED_ALWAYS.find(
      (e) => e.file === n.file && n.object.includes(e.queryKey),
    );
  const staleNetworked = NETWORKED_ALWAYS.filter(
    (e) => !networked.some((n) => sanctioned(n) === e),
  ).map((e) => `${e.file}: ${e.queryKey}`);
  assert.deepEqual(
    staleNetworked,
    [],
    `Stale NETWORKED_ALWAYS entries (they match no networked "always" query — drop them, or the networked match went inert):\n${staleNetworked.join("\n")}`,
  );
  const unsanctioned = networked
    .filter((n) => !sanctioned(n))
    .map(
      (n) =>
        `${n.site}: queryFn calls ${n.calls.join(", ")} under networkMode "always" — list it in NETWORKED_ALWAYS with the reason its transport failure can't strand the surface`,
    );
  assert.deepEqual(
    unsanctioned,
    [],
    `Networked reads under "always" not in NETWORKED_ALWAYS:\n${unsanctioned.join("\n")}`,
  );
  const noReconnect = networked
    .filter((n) => !n.reconnect)
    .map(
      (n) =>
        `${n.site}: queryFn calls ${n.calls.join(", ")} under networkMode "always" without \`refetchOnReconnect\` — query-core defaults it to false in that mode; state it`,
    );
  assert.deepEqual(
    noReconnect,
    [],
    `Networked "always" reads that won't recover on reconnect:\n${noReconnect.join("\n")}`,
  );
});
