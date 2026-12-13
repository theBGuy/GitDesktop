import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { DEFAULT_SIDEBAR_TABS } from "@/lib/sidebar-tabs";
import {
  __resetNavHistoryForTests,
  currentEntry,
  currentSegment,
} from "@/lib/stores/nav-history";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import { useUiStore } from "@/lib/stores/ui";

// The store side of the chosen sidebar row: the live hide moves a user on a hidden tab
// to the row's first shown tab, `setSidebarTabs` only mirrors the setting, and the
// Customize tabs deep link opens Settings on Appearance at the pickers. jsdom has no
// View Transitions API, so every navigator applies synchronously, except while a
// test holds the transition queue below to land a request later.

const transitions = vi.hoisted(() => {
  const queue: (() => void)[] = [];
  return {
    hold: false,
    queue,
    flush: () => {
      for (const update of queue.splice(0)) update();
    },
  };
});
vi.mock("@/lib/view-transition", () => ({
  startViewTransition: (update: () => void) => {
    if (transitions.hold) transitions.queue.push(update);
    else update();
  },
}));
vi.mock("@/lib/repo-tabs/store", () => ({
  tabForPath: () => null,
  onRepoTabsChange:
    (_listener: (tabs: readonly RepoTabEntry[]) => void) => () =>
      undefined,
}));

const REPO = "C:/repos/alpha";
const st = () => useUiStore.getState();
const tabs = () =>
  currentSegment(st().navHistory)?.entries.map((e) => e.tab) ?? [];

function resetAll() {
  transitions.hold = false;
  transitions.queue.length = 0;
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
}
/** The repository open, the user moved Issues then Agent. */
function onAgent() {
  st().openRepo({ root: REPO, name: "alpha" });
  st().setRepoTab("issues");
  st().setRepoTab("agent");
}

beforeEach(resetAll);
afterEach(resetAll);

describe("hiding the open tab lands on the row's first shown tab", () => {
  it("an Agent first slot hands over to its stand-in, trail stop included", () => {
    st().setSidebarTabs(["agent", "changes", "history"]);
    onAgent();
    const epoch = st().interactionEpoch;
    st().setNavHiddenTabs(["agent"]);
    expect(st().repoTab).toBe("pulls");
    expect(currentEntry(st().navHistory)?.tab).toBe("pulls");
    expect(tabs()).not.toContain("agent");
    expect(st().interactionEpoch).toBe(epoch);
  });

  it("a row without Agent lands on its first slot", () => {
    st().setSidebarTabs(["compare", "tags", "tasks"]);
    onAgent();
    st().setNavHiddenTabs(["agent"]);
    expect(st().repoTab).toBe("compare");
    expect(currentEntry(st().navHistory)?.tab).toBe("compare");
  });

  it("the default row still lands on Changes", () => {
    onAgent();
    st().setNavHiddenTabs(["agent"]);
    expect(st().repoTab).toBe("changes");
  });

  it("un-hiding afterwards moves nothing", () => {
    st().setSidebarTabs(["agent", "changes", "history"]);
    onAgent();
    st().setNavHiddenTabs(["agent"]);
    const trail = st().navHistory;
    st().setNavHiddenTabs([]);
    expect(st().repoTab).toBe("pulls");
    expect(st().navHistory).toBe(trail);
  });

  it("a hide while on a tab that stays shown moves nothing", () => {
    st().setSidebarTabs(["agent", "changes", "history"]);
    st().openRepo({ root: REPO, name: "alpha" });
    st().setRepoTab("issues");
    st().setNavHiddenTabs(["agent"]);
    expect(st().repoTab).toBe("issues");
  });
});

describe("a held openRepo", () => {
  it("lands on the first slot live at its settle, not at its request", () => {
    st().setSidebarTabs(["history", "changes", "pulls"]);
    transitions.hold = true;
    st().openRepo({ root: REPO, name: "alpha" });
    expect(transitions.queue).toHaveLength(1);
    st().setSidebarTabs(["compare", "tags", "tasks"]);
    transitions.flush();
    expect(st().repoPath).toBe(REPO);
    expect(st().repoTab).toBe("compare");
  });
});

describe("a held landing on a tab hidden before it applies", () => {
  // The order a held navigation crosses a Hide AI flip in: request, hide, land.
  function heldThenHidden(request: () => void) {
    st().setSidebarTabs(["history", "changes", "pulls"]);
    st().openRepo({ root: REPO, name: "alpha" });
    st().setRepoTab("issues");
    transitions.hold = true;
    request();
    expect(transitions.queue).toHaveLength(1);
    st().setNavHiddenTabs(["agent"]);
    transitions.flush();
  }

  it("openAgentTab lands on the row's first shown tab, without its landing side effect", () => {
    const onApplied = vi.fn();
    heldThenHidden(() =>
      st().openAgentTab({ repoPath: REPO, repoName: "alpha", onApplied }),
    );
    expect(st().repoTab).toBe("history");
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("openRepoView's named tab lands on the row's first shown tab, without its landing side effect", () => {
    const onApplied = vi.fn();
    heldThenHidden(() =>
      st().openRepoView({
        repoPath: REPO,
        repoName: "alpha",
        tab: "agent",
        onApplied,
      }),
    );
    expect(st().repoTab).toBe("history");
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("a named tab still shown lands as named, with its landing side effect", () => {
    const onApplied = vi.fn();
    heldThenHidden(() =>
      st().openRepoView({
        repoPath: REPO,
        repoName: "alpha",
        tab: "tags",
        onApplied,
      }),
    );
    expect(st().repoTab).toBe("tags");
    expect(onApplied).toHaveBeenCalledTimes(1);
  });
});

describe("a landing on a shown named tab", () => {
  it("openAgentTab runs its landing side effect on Agent", () => {
    st().openRepo({ root: REPO, name: "alpha" });
    const onApplied = vi.fn();
    st().openAgentTab({ repoPath: REPO, repoName: "alpha", onApplied });
    expect(st().repoTab).toBe("agent");
    expect(onApplied).toHaveBeenCalledTimes(1);
  });

  it("openRepoView with no tab runs its landing side effect", () => {
    st().openRepo({ root: REPO, name: "alpha" });
    const onApplied = vi.fn();
    st().openRepoView({ repoPath: REPO, repoName: "alpha", onApplied });
    expect(onApplied).toHaveBeenCalledTimes(1);
  });
});

describe("setSidebarTabs", () => {
  it("starts on the default row", () => {
    expect(st().sidebarTabs).toBe(DEFAULT_SIDEBAR_TABS);
  });

  it("sets nothing for an element-equal row", () => {
    const before = st();
    st().setSidebarTabs(["changes", "history", "pulls"]);
    expect(st()).toBe(before);
  });

  it("never bumps the epoch or moves the tab or the trail", () => {
    st().openRepo({ root: REPO, name: "alpha" });
    st().setRepoTab("issues");
    const { interactionEpoch, navHistory } = st();
    st().setSidebarTabs(["compare", "tags", "tasks"]);
    expect(st().sidebarTabs).toEqual(["compare", "tags", "tasks"]);
    expect(st().interactionEpoch).toBe(interactionEpoch);
    expect(st().repoTab).toBe("issues");
    expect(st().navHistory).toBe(navHistory);
  });
});

describe("the Customize tabs deep link", () => {
  it("opens Settings on Appearance at the sidebar tabs anchor", () => {
    st().openSettings("appearance", "sidebar-tabs");
    expect(st().view).toBe("settings");
    expect(st().settingsTarget).toBe("appearance");
    expect(st().settingsAnchor).toBe("sidebar-tabs");
  });
});
