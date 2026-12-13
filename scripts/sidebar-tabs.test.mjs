// Pins src/lib/sidebar-tabs.ts, the repository sidebar's tab catalog and slot
// rules: the catalog holds every RepoTab once, in label order, each row on its
// tab's switch action; the shown row's stand-in for a hidden tab; the More rows;
// the pick/swap rule; and the heal. In-memory mutants of the sort, the stand-in's
// skip of saved tabs, its last fallback and the swap arm must each fail a named
// assertion.
//
// Runs in CI's installless `guards` job, so node built-ins ONLY. The module is
// imported through the shared src hooks; mutants load from memory under its URL
// plus a query, so nothing is written to disk.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { installSrcHooks } from "./lib/src-import-hooks.mjs";

const MODULE_URL = new URL("../src/lib/sidebar-tabs.ts", import.meta.url).href;

const hooks = installSrcHooks();
const mutants = new Map();
const loads = registerHooks({
  load(url, context, next) {
    const source = mutants.get(url);
    if (source === undefined) return next(url, context);
    return { format: "module-typescript", source, shortCircuit: true };
  },
});
after(() => {
  loads.deregister();
  hooks.deregister();
});

const real = await import(MODULE_URL);
const moduleSrc = readFileSync(new URL(MODULE_URL), "utf8").replace(
  /\r\n/g,
  "\n",
);
const read = (rel) =>
  readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** Imports the module with `from` replaced by `to`, from memory. */
async function importMutated(from, to) {
  assert.equal(
    moduleSrc.split(from).length,
    2,
    `mutation anchor appears exactly once: ${from}`,
  );
  const url = `${MODULE_URL}?mutant=${mutants.size}`;
  mutants.set(
    url,
    moduleSrc.replace(from, () => to),
  );
  return import(url);
}

/** The RepoTab union's members, read from its declaration in ui.ts. */
function repoTabIds() {
  const decl = /export type RepoTab =([^;]*);/.exec(
    read("../src/lib/stores/ui.ts"),
  );
  assert.ok(decl, "RepoTab declaration found");
  return [...decl[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

const LABEL_ORDER = [
  "Actions",
  "Agent",
  "Changes",
  "Code TODOs",
  "Compare",
  "Discussions",
  "Findings",
  "History",
  "Insights",
  "Issues",
  "Projects",
  "Pull Requests",
  "Tags",
  "Tasks",
];

/** Catalog order check, shared with the sort's mutant. */
function assertLabelOrder(mod) {
  assert.deepEqual(
    mod.SIDEBAR_TAB_DEFS.map((d) => d.label),
    LABEL_ORDER,
    "catalog in label order",
  );
}

test("the catalog holds every RepoTab once, in label order, on its own action", () => {
  const ids = repoTabIds();
  assert.equal(ids.length, 14);
  const tabs = real.SIDEBAR_TAB_DEFS.map((d) => d.tab);
  assert.deepEqual([...tabs].sort(), [...ids].sort());
  assertLabelOrder(real);
  const registry = read("../src/lib/hotkeys/registry.ts");
  for (const d of real.SIDEBAR_TAB_DEFS) {
    assert.equal(d.action, `tab-${d.tab}`, d.tab);
    assert.ok(registry.includes(`id: "${d.action}"`), `${d.action} registered`);
    assert.equal(real.sidebarTabDef(d.tab), d);
    assert.equal(d.rowLabel, d.tab === "pulls" ? "PRs" : d.label, d.tab);
    assert.equal(d.ai === true, d.tab === "agent", d.tab);
  }
  assert.deepEqual(real.DEFAULT_SIDEBAR_TABS, ["changes", "history", "pulls"]);
  assert.deepEqual(real.SLOT_CAPTIONS, ["First", "Second", "Third"]);
  assert.deepEqual(real.hiddenSidebarTabs(false), ["agent"]);
  assert.deepEqual(real.hiddenSidebarTabs(true), []);
  assert.equal(real.hiddenSidebarTabs(false), real.hiddenSidebarTabs(false));
  assert.equal(real.hiddenSidebarTabs(true), real.hiddenSidebarTabs(true));
});

/** Every shown-row data shape, shared with the stand-in's mutant. */
function assertShownRows(mod) {
  const { shownSidebarTabs: shown, DEFAULT_SIDEBAR_TABS: def } = mod;
  assert.equal(shown(def, []), def, "no hidden tab returns saved itself");
  const own = ["changes", "history", "compare"];
  assert.equal(shown(own, []), own);
  const agentOn = ["agent", "compare", "tags"];
  assert.equal(shown(agentOn, []), agentOn, "AI on keeps Agent");
  const rows = [
    [
      ["agent", "history", "pulls"],
      ["changes", "history", "pulls"],
    ],
    [
      ["changes", "agent", "history"],
      ["changes", "pulls", "history"],
    ],
    [
      ["compare", "tags", "agent"],
      ["compare", "tags", "changes"],
    ],
    [
      ["agent", "changes", "history"],
      ["pulls", "changes", "history"],
    ],
  ];
  for (const [saved, want] of rows)
    assert.deepEqual(shown(saved, ["agent"]), want, `stand-in for ${saved}`);
  // Exhaustion arms: no default qualifies, so the first free catalog tab.
  assert.deepEqual(
    shown(["history", "compare", "tags"], ["history", "changes", "pulls"]),
    ["actions", "compare", "tags"],
  );
  // No tab qualifies at all, so the saved tab shows.
  const allButRow = mod.SIDEBAR_TAB_DEFS.map((d) => d.tab).filter(
    (t) => t !== "compare" && t !== "tags",
  );
  assert.deepEqual(
    shown(["history", "compare", "tags"], allButRow),
    ["history", "compare", "tags"],
    "saved tab when none qualifies",
  );
}

test("the shown row stands in for a hidden tab", () => assertShownRows(real));

test("the More rows list every other unhidden tab with its binding", () => {
  const def = real.DEFAULT_SIDEBAR_TABS;
  const none = new Map();
  const on = real.moreTabRows(def, [], none);
  assert.deepEqual(
    on.map((r) => r.label),
    [
      "Actions",
      "Agent",
      "Code TODOs",
      "Compare",
      "Discussions",
      "Findings",
      "Insights",
      "Issues",
      "Projects",
      "Tags",
      "Tasks",
    ],
  );
  const off = real.moreTabRows(def, ["agent"], none);
  assert.equal(off.length, 10);
  assert.ok(!off.some((r) => r.tab === "agent"));
  const custom = real.moreTabRows(["compare", "issues", "tags"], [], none);
  assert.deepEqual(
    custom.map((r) => r.label).filter((l) => /^(Changes|History|Pull)/.test(l)),
    ["Changes", "History", "Pull Requests"],
  );
  assert.ok(!custom.some((r) => ["compare", "issues", "tags"].includes(r.tab)));
  const bindings = new Map([
    ["tab-compare", "mod+shift+9"],
    ["tab-tags", null],
  ]);
  const rows = real.moreTabRows(def, [], bindings);
  assert.equal(rows.find((r) => r.tab === "compare").binding, "mod+shift+9");
  assert.equal(rows.find((r) => r.tab === "tags").binding, null);
  assert.equal(rows.find((r) => r.tab === "issues").binding, null);
});

/** Every pick shape, shared with the swap arm's mutant. */
function assertPicks(mod) {
  const { pickSidebarTab: pick, DEFAULT_SIDEBAR_TABS: def } = mod;
  assert.equal(pick(def, 1, "history"), null, "same tab");
  assert.deepEqual(
    pick(def, 0, "pulls"),
    {
      next: ["pulls", "history", "changes"],
      moved: { tab: "changes", slot: 2 },
    },
    "a held tab swaps with the slot",
  );
  assert.deepEqual(pick(def, 2, "compare"), {
    next: ["changes", "history", "compare"],
    moved: null,
  });
  // A hidden saved Agent swaps like any tab.
  assert.deepEqual(pick(["agent", "history", "pulls"], 1, "agent"), {
    next: ["history", "agent", "pulls"],
    moved: { tab: "history", slot: 0 },
  });
  assert.deepEqual(def, ["changes", "history", "pulls"], "saved not mutated");
}

test("a pick swaps with the slot holding the tab, else replaces", () =>
  assertPicks(real));

test("the heal keeps three distinct known tabs and defaults the rest", () => {
  const { healSidebarTabs: heal, DEFAULT_SIDEBAR_TABS: def } = real;
  for (const junk of [
    undefined,
    null,
    "changes",
    {},
    [],
    ["changes", "history"],
    ["changes", "history", "pulls", "tags"],
    ["changes", "changes", "pulls"],
    ["changes", "history", "nope"],
    ["changes", "history", "constructor"],
    ["changes", "history", "__proto__"],
    ["changes", "history", 7],
    // A hole, which `every` skips.
    Object.assign(new Array(3), { 1: "history", 2: "pulls" }),
  ])
    assert.equal(heal(junk), def, JSON.stringify(junk));
  const saved = ["agent", "compare", "tags"];
  assert.equal(heal(saved), saved, "a valid triple is returned itself");
  assert.equal(heal(heal(saved)), saved, "idempotent");
  assert.ok(
    real.sameSidebarTabs(
      ["tags", "agent", "pulls"],
      ["tags", "agent", "pulls"],
    ),
  );
  assert.ok(!real.sameSidebarTabs(def, ["history", "changes", "pulls"]));
});

test("each mutant fails its named assertion", async () => {
  const unsorted = await importMutated(
    ').sort((a, b) => a.label.localeCompare(b.label, "en"));',
    ");",
  );
  assert.throws(() => assertLabelOrder(unsorted), /catalog in label order/);
  const noSkip = await importMutated(
    "!hidden.includes(t) && !inRow.has(t)",
    "!hidden.includes(t)",
  );
  assert.throws(() => assertShownRows(noSkip), /stand-in for /);
  const noLastArm = await importMutated(
    "?.tab ??\n      tab;",
    '?.tab ??\n      "changes";',
  );
  assert.throws(
    () => assertShownRows(noLastArm),
    /saved tab when none qualifies/,
  );
  const noSwap = await importMutated("next[other] = saved[slot];", "");
  assert.throws(() => assertPicks(noSwap), /a held tab swaps with the slot/);
});
