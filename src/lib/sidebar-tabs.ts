// The repository sidebar's tab catalog and the rules for its three chosen
// slots: the row, the rail, the More menus, the Appearance pickers and the
// landing all read these, never a local list. Type-only imports in the
// `import type` declaration form, so the installless suites (heal.ts's among
// them) load this module with no install.

import type { ActionId } from "@/lib/hotkeys/registry";
import type { RepoTab } from "@/lib/stores/ui";

/** The saved tabs of the row's three slots, in slot order. */
export type SidebarTabs = readonly [RepoTab, RepoTab, RepoTab];
export type SidebarSlot = 0 | 1 | 2;

export const DEFAULT_SIDEBAR_TABS: SidebarTabs = [
  "changes",
  "history",
  "pulls",
];

export const SLOT_CAPTIONS = ["First", "Second", "Third"] as const;

export interface SidebarTabDef {
  tab: RepoTab;
  /** The tab's name in menus and pickers. */
  label: string;
  /** The name on the row's trigger and the rail's button. */
  rowLabel: string;
  /** The tab's switch action, whose effective binding the menus show. */
  action: ActionId;
  /** Offered only while AI features are on. */
  ai?: true;
}

// Total over RepoTab, so a new tab fails to compile until it has a row here.
const CATALOG: { [T in RepoTab]: SidebarTabDef & { tab: T } } = {
  changes: {
    tab: "changes",
    label: "Changes",
    rowLabel: "Changes",
    action: "tab-changes",
  },
  history: {
    tab: "history",
    label: "History",
    rowLabel: "History",
    action: "tab-history",
  },
  pulls: {
    tab: "pulls",
    label: "Pull Requests",
    rowLabel: "PRs",
    action: "tab-pulls",
  },
  compare: {
    tab: "compare",
    label: "Compare",
    rowLabel: "Compare",
    action: "tab-compare",
  },
  agent: {
    tab: "agent",
    label: "Agent",
    rowLabel: "Agent",
    action: "tab-agent",
    ai: true,
  },
  issues: {
    tab: "issues",
    label: "Issues",
    rowLabel: "Issues",
    action: "tab-issues",
  },
  projects: {
    tab: "projects",
    label: "Projects",
    rowLabel: "Projects",
    action: "tab-projects",
  },
  "code-todos": {
    tab: "code-todos",
    label: "Code TODOs",
    rowLabel: "Code TODOs",
    action: "tab-code-todos",
  },
  discussions: {
    tab: "discussions",
    label: "Discussions",
    rowLabel: "Discussions",
    action: "tab-discussions",
  },
  actions: {
    tab: "actions",
    label: "Actions",
    rowLabel: "Actions",
    action: "tab-actions",
  },
  findings: {
    tab: "findings",
    label: "Findings",
    rowLabel: "Findings",
    action: "tab-findings",
  },
  tags: { tab: "tags", label: "Tags", rowLabel: "Tags", action: "tab-tags" },
  tasks: {
    tab: "tasks",
    label: "Tasks",
    rowLabel: "Tasks",
    action: "tab-tasks",
  },
  insights: {
    tab: "insights",
    label: "Insights",
    rowLabel: "Insights",
    action: "tab-insights",
  },
};

/** Every tab, sorted by label: the number keys bind per tab, not by menu
 *  position, so the order is free to follow the labels. */
export const SIDEBAR_TAB_DEFS: readonly SidebarTabDef[] = (
  Object.values(CATALOG) as SidebarTabDef[]
).sort((a, b) => a.label.localeCompare(b.label, "en"));

export function sidebarTabDef(tab: RepoTab): SidebarTabDef {
  return CATALOG[tab];
}

const AI_TABS: readonly RepoTab[] = SIDEBAR_TAB_DEFS.filter((d) => d.ai).map(
  (d) => d.tab,
);
const NO_TABS: readonly RepoTab[] = [];

/** The tabs hidden while AI features are off; one stable array per state. */
export function hiddenSidebarTabs(aiEnabled: boolean): readonly RepoTab[] {
  return aiEnabled ? NO_TABS : AI_TABS;
}

function isCatalogTab(value: unknown): value is RepoTab {
  return typeof value === "string" && Object.hasOwn(CATALOG, value);
}

/** The saved value itself when it is three distinct catalog tabs (a saved Agent
 *  included, whatever Hide AI says), else the default. `Array.from` reads a hole
 *  as undefined, which `every` alone would skip. */
export function healSidebarTabs(value: unknown): SidebarTabs {
  if (
    Array.isArray(value) &&
    value.length === 3 &&
    Array.from(value).every(isCatalogTab) &&
    new Set(value).size === 3
  )
    return value as unknown as SidebarTabs;
  return DEFAULT_SIDEBAR_TABS;
}

export function sameSidebarTabs(a: SidebarTabs, b: SidebarTabs): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** What the row shows: a slot whose saved tab is hidden shows a stand-in, so
 *  the saved pick comes back when the tab does. The stand-in is the first
 *  default tab that is neither hidden nor already in the row, else the first
 *  such tab in catalog label order, else the saved tab itself; that last arm
 *  never runs while the catalog holds more free tabs than three slots and the
 *  hidden set take. Returns `saved` itself when no slot is hidden. */
export function shownSidebarTabs(
  saved: SidebarTabs,
  hidden: readonly RepoTab[],
): SidebarTabs {
  if (!saved.some((tab) => hidden.includes(tab))) return saved;
  const inRow = new Set<RepoTab>(saved);
  const standIn = (tab: RepoTab): RepoTab => {
    const free = (t: RepoTab) => !hidden.includes(t) && !inRow.has(t);
    const pick =
      DEFAULT_SIDEBAR_TABS.find(free) ??
      SIDEBAR_TAB_DEFS.find((d) => free(d.tab))?.tab ??
      tab;
    inRow.add(pick);
    return pick;
  };
  const shown = saved.map((tab) => (hidden.includes(tab) ? standIn(tab) : tab));
  return [shown[0], shown[1], shown[2]];
}

/** The More menus' rows: every tab outside the shown row and not hidden, in
 *  label order, each with its action's effective binding (null = unbound). */
export function moreTabRows(
  shown: SidebarTabs,
  hidden: readonly RepoTab[],
  bindings: ReadonlyMap<ActionId, string | null>,
): (SidebarTabDef & { binding: string | null })[] {
  return SIDEBAR_TAB_DEFS.filter(
    (d) => !shown.includes(d.tab) && !hidden.includes(d.tab),
  ).map((d) => ({ ...d, binding: bindings.get(d.action) ?? null }));
}

/** Puts `tab` in `slot` of the SAVED triple. Null when the slot already holds
 *  it; a tab held by another slot swaps with this slot's (`moved` names where
 *  this slot's tab went); any other tab replaces it. */
export function pickSidebarTab(
  saved: SidebarTabs,
  slot: SidebarSlot,
  tab: RepoTab,
): {
  next: SidebarTabs;
  moved: { tab: RepoTab; slot: SidebarSlot } | null;
} | null {
  if (saved[slot] === tab) return null;
  const next: [RepoTab, RepoTab, RepoTab] = [saved[0], saved[1], saved[2]];
  const from = saved.indexOf(tab);
  next[slot] = tab;
  if (from === -1) return { next, moved: null };
  const other = from as SidebarSlot;
  next[other] = saved[slot];
  return { next, moved: { tab: saved[slot], slot: other } };
}
