// The repository sidebar's tab catalog and the rules for its three chosen
// slots: the row, the bar, the row's More menu, the Appearance pickers and the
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
  /** The name on the row's trigger; the bar's buttons read `label`. */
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

/** Where the tabs sit: the row above the list, or a bar down the sidebar's
 *  left edge that lists every tab. */
export const SIDEBAR_TAB_POSITIONS = ["top", "side"] as const;
export type SidebarTabPosition = (typeof SIDEBAR_TAB_POSITIONS)[number];
export const DEFAULT_SIDEBAR_TAB_POSITION: SidebarTabPosition = "top";

/** The saved position when it is one of {@link SIDEBAR_TAB_POSITIONS}, else
 *  the default. */
export function healSidebarTabPosition(value: unknown): SidebarTabPosition {
  return (
    SIDEBAR_TAB_POSITIONS.find((p) => p === value) ??
    DEFAULT_SIDEBAR_TAB_POSITION
  );
}

/** Whether the side bar draws names beside its icons: only a saved `false`
 *  turns them off, so a missing or non-boolean value reads as on. */
export function healSidebarTabNames(value: unknown): boolean {
  return value !== false;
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

/** The row's More menu rows: every tab outside the shown row and not hidden, in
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

export type SidebarTabGroupId =
  | "repository"
  | "collaborate"
  | "automation"
  | "code-health";

/** A fixed group of the side bar and the collapsed bar: ids and labels only,
 *  since icons live in the feature layer (sidebar-tab-icons.ts). */
export interface SidebarTabGroup {
  id: SidebarTabGroupId;
  label: string;
  tabs: readonly RepoTab[];
}

/** Identity at runtime; at compile time it refuses a group list that leaves
 *  any `RepoTab` out, naming the missing tabs. */
function totalOverTabs<const G extends readonly SidebarTabGroup[]>(
  groups: G &
    ([Exclude<RepoTab, G[number]["tabs"][number]>] extends [never]
      ? unknown
      : { ungrouped: Exclude<RepoTab, G[number]["tabs"][number]> }),
): G {
  return groups;
}

/** The bar's groups in drawn order, each tab's order within its group fixed.
 *  Total over RepoTab, so a new tab fails to compile until it is in a group. */
export const SIDEBAR_TAB_GROUPS: readonly SidebarTabGroup[] = totalOverTabs([
  {
    id: "repository",
    label: "Repository",
    tabs: ["changes", "history", "compare", "tags"],
  },
  {
    id: "collaborate",
    label: "Collaborate",
    tabs: ["pulls", "issues", "discussions", "projects"],
  },
  {
    id: "automation",
    label: "Automation",
    tabs: ["actions", "tasks", "agent"],
  },
  {
    id: "code-health",
    label: "Code health",
    tabs: ["findings", "code-todos", "insights"],
  },
]);

/** The bar's caption over the pinned tabs. */
export const PINNED_GROUP_LABEL = "Pinned";

export interface SidebarBarRows {
  /** The saved triple less the hidden tabs, in slot order. No stand-in: only
   *  the user's visible picks lead the bar and switch in place, and a stand-in
   *  would lift a tab they did not choose out of its group and give it that
   *  rule. */
  pinned: readonly RepoTab[];
  /** Each group's tabs less the pinned and hidden ones, in group order; a
   *  group left empty is absent. */
  groups: readonly SidebarTabGroup[];
}

/** The bar's rows, from the SAVED triple (never `shownSidebarTabs`) and the
 *  hidden set. The collapsed bar's switch-in-place rule reads `pinned` too. */
export function sidebarBarRows(
  saved: SidebarTabs,
  hidden: readonly RepoTab[],
): SidebarBarRows {
  const pinned = saved.filter((tab) => !hidden.includes(tab));
  const groups: SidebarTabGroup[] = [];
  for (const group of SIDEBAR_TAB_GROUPS) {
    const tabs = group.tabs.filter(
      (tab) => !pinned.includes(tab) && !hidden.includes(tab),
    );
    if (tabs.length > 0) groups.push({ ...group, tabs });
  }
  return { pinned, groups };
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
