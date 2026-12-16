// The side bar's fixed groups and its rows: every tab not hidden sits in the
// bar exactly once, the pins come from the SAVED triple with no stand-in, and a
// group the pins empty is absent.
import { describe, expect, it } from "vitest";
import {
  hiddenSidebarTabs,
  SIDEBAR_TAB_DEFS,
  SIDEBAR_TAB_GROUPS,
  type SidebarTabs,
  sidebarBarRows,
} from "@/lib/sidebar-tabs";
import type { RepoTab } from "@/lib/stores/ui";

const drawn = (saved: SidebarTabs, hidden: readonly RepoTab[]) => {
  const rows = sidebarBarRows(saved, hidden);
  return [...rows.pinned, ...rows.groups.flatMap((g) => g.tabs)];
};

describe("the bar's groups", () => {
  it("hold every catalog tab exactly once", () => {
    const grouped = SIDEBAR_TAB_GROUPS.flatMap((g) => g.tabs);
    expect(grouped).toHaveLength(SIDEBAR_TAB_DEFS.length);
    expect([...grouped].sort()).toEqual(
      SIDEBAR_TAB_DEFS.map((d) => d.tab).sort(),
    );
  });

  it("lists the four groups in drawn order", () => {
    expect(SIDEBAR_TAB_GROUPS.map((g) => [g.id, g.label, [...g.tabs]])).toEqual(
      [
        ["repository", "Repository", ["changes", "history", "compare", "tags"]],
        [
          "collaborate",
          "Collaborate",
          ["pulls", "issues", "discussions", "projects"],
        ],
        ["automation", "Automation", ["actions", "tasks", "agent"]],
        ["code-health", "Code health", ["findings", "code-todos", "insights"]],
      ],
    );
  });
});

describe("sidebarBarRows", () => {
  it("leads with the saved pins and leaves them out of their groups", () => {
    const rows = sidebarBarRows(["changes", "history", "pulls"], []);
    expect(rows.pinned).toEqual(["changes", "history", "pulls"]);
    expect(rows.groups.map((g) => [g.label, [...g.tabs]])).toEqual([
      ["Repository", ["compare", "tags"]],
      ["Collaborate", ["issues", "discussions", "projects"]],
      ["Automation", ["actions", "tasks", "agent"]],
      ["Code health", ["findings", "code-todos", "insights"]],
    ]);
  });

  it("keeps slot order for the pins", () => {
    expect(sidebarBarRows(["tags", "pulls", "changes"], []).pinned).toEqual([
      "tags",
      "pulls",
      "changes",
    ]);
  });

  it("drops a group the pins empty", () => {
    const rows = sidebarBarRows(["actions", "tasks", "agent"], []);
    expect(rows.pinned).toEqual(["actions", "tasks", "agent"]);
    expect(rows.groups.map((g) => g.id)).toEqual([
      "repository",
      "collaborate",
      "code-health",
    ]);
  });

  it("draws no stand-in for a pinned Agent while AI features are off", () => {
    const hidden = hiddenSidebarTabs(false);
    const rows = sidebarBarRows(["agent", "history", "pulls"], hidden);
    expect(rows.pinned).toEqual(["history", "pulls"]);
    // Changes, the row's stand-in, stays in its group, once.
    expect(rows.groups[0].tabs).toEqual(["changes", "compare", "tags"]);
    expect(rows.groups.find((g) => g.id === "automation")?.tabs).toEqual([
      "actions",
      "tasks",
    ]);
  });

  it("hides Agent from its group while AI features are off", () => {
    const tabs = drawn(
      ["changes", "history", "pulls"],
      hiddenSidebarTabs(false),
    );
    expect(tabs).not.toContain("agent");
  });

  const TRIPLES: SidebarTabs[] = [
    ["changes", "history", "pulls"],
    ["agent", "history", "pulls"],
    ["actions", "tasks", "agent"],
    ["insights", "code-todos", "findings"],
    ["tags", "projects", "compare"],
  ];
  it.each(
    TRIPLES.flatMap(
      (saved) =>
        [
          [saved.join(","), "on", saved, true],
          [saved.join(","), "off", saved, false],
        ] as const,
    ),
  )("draws every shown tab exactly once: %s, AI %s", (_s, _a, saved, ai) => {
    const hidden = hiddenSidebarTabs(ai);
    const tabs = drawn(saved, hidden);
    expect(new Set(tabs).size).toBe(tabs.length);
    expect([...tabs].sort()).toEqual(
      SIDEBAR_TAB_DEFS.map((d) => d.tab)
        .filter((t) => !hidden.includes(t))
        .sort(),
    );
  });
});
