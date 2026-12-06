import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import {
  __resetNavHistoryForTests,
  type BoardAnchor,
  registerNavAnchorProvider,
} from "@/lib/stores/nav-history";
import {
  __resetRepoPlacesForTests,
  takeRepoPlace,
} from "@/lib/stores/repo-place";
import { useUiStore } from "@/lib/stores/ui";

// Tab places are taken, saved and restored inside the landing's transition callback,
// never at request time. This queue holds each callback until the test flushes it, so
// a change made between a request and its landing is visible to the landing.
const transitions = vi.hoisted(() => {
  const queue: (() => void)[] = [];
  return {
    queue,
    flush: () => {
      for (const update of queue.splice(0)) update();
    },
  };
});
vi.mock("@/lib/view-transition", () => ({
  startViewTransition: (update: () => void) => {
    transitions.queue.push(update);
  },
}));
const tabMock = vi.hoisted(() => ({
  listeners: new Set<(tabs: readonly RepoTabEntry[]) => void>(),
  closed: new Set<string>(),
}));
vi.mock("@/lib/repo-tabs/store", () => ({
  tabForPath: (path: string | null) => {
    const identity = path?.split("/").pop();
    if (!identity || identity === "untabbed" || tabMock.closed.has(identity))
      return null;
    return { identity, path, name: identity };
  },
  onRepoTabsChange: (listener: (tabs: readonly RepoTabEntry[]) => void) => {
    tabMock.listeners.add(listener);
    return () => {
      tabMock.listeners.delete(listener);
    };
  },
}));

const A = "C:/repos/alpha";
const B = "C:/repos/beta";
const U = "C:/repos/untabbed";

const st = () => useUiStore.getState();
const card = (itemId: string): BoardAnchor => ({
  projectId: "p1",
  viewId: "v1",
  itemId,
  showArchived: false,
});
function enter(root: string) {
  st().openRepo({ root, name: root.split("/").pop() ?? root });
  transitions.flush();
}

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
  transitions.queue.length = 0;
  tabMock.closed.clear();
});
afterEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
});

describe("AC11: places move at the landing, never at the request", () => {
  it("the save reads the state at the landing", () => {
    enter(A);
    useUiStore.setState({ selectedTag: { tag: "v1" } });
    st().openRepo({ root: U, name: "untabbed" });
    useUiStore.setState({ selectedTag: { tag: "v2" } });
    transitions.flush();
    enter(A);
    expect(st().selectedTag).toEqual({ tag: "v2" });
  });

  it("two queued opens both apply in order and lose no place", () => {
    enter(A);
    useUiStore.setState({ selectedTag: { tag: "a" } });
    st().openRepo({ root: B, name: "beta" });
    st().openRepo({ root: U, name: "untabbed" });
    transitions.flush();
    expect(st().repoPath).toBe(U);
    enter(A);
    expect(st().selectedTag).toEqual({ tag: "a" });
    expect(takeRepoPlace("beta")).not.toBeNull();
  });

  it("a tab closed between a request and its landing is read as closed", () => {
    enter(A);
    useUiStore.setState({ selectedTag: { tag: "a" } });
    st().openRepo({ root: U, name: "untabbed" });
    tabMock.closed.add("alpha");
    transitions.flush();
    tabMock.closed.clear();
    expect(takeRepoPlace("alpha")).toBeNull();
  });

  it("a landing its stillValid refuses saves and takes nothing", () => {
    enter(A);
    useUiStore.setState({ selectedTag: { tag: "a" } });
    enter(B);
    st().openRun({
      repoPath: A,
      repoName: "alpha",
      runId: 1,
      stillValid: () => false,
    });
    transitions.flush();
    expect(st().repoPath).toBe(B);
    expect(takeRepoPlace("beta")).toBeNull();
    expect(takeRepoPlace("alpha")?.selection.selectedTag).toEqual({ tag: "a" });
  });

  it("a restore press retired before its landing saves and takes nothing", () => {
    enter(A);
    useUiStore.setState({ selectedTag: { tag: "a" } });
    st().openRepoView({ repoPath: B, repoName: "beta", carryHistory: true });
    transitions.flush();
    st().goBack();
    st().setRepoTab("history");
    transitions.flush();
    expect(st().repoPath).toBe(B);
    expect(takeRepoPlace("beta")).toBeNull();
    expect(takeRepoPlace("alpha")?.selection.selectedTag).toEqual({ tag: "a" });
  });
});

describe("AC8: the board return carries openRepo's own request epoch", () => {
  it("a bump between the request and the landing does not restamp it", () => {
    registerNavAnchorProvider("projects", () => card("c1"));
    enter(A);
    st().setRepoTab("projects");
    enter(U);
    st().openRepo({ root: A, name: "alpha" });
    const epoch = st().interactionEpoch;
    st().noteUserInteraction();
    transitions.flush();
    expect(st().boardReturn).toEqual({ anchor: card("c1"), epoch });
  });
});
