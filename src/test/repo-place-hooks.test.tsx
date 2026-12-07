import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateRepo } from "@/lib/git/api";
import { remotesOptions } from "@/lib/git/queries";
import {
  useAvailableActions,
  useEffectiveBindings,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import {
  navReach,
  subscribeNavReach,
  useNavHistoryActions,
} from "@/lib/hotkeys/nav-history-actions";
import { lensKey } from "@/lib/repo-lens/queries";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import {
  __resetNavHistoryForTests,
  type NavSegment,
  navLensHooks,
  registerNavTabProbe,
  selectionOf,
} from "@/lib/stores/nav-history";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The lens hooks a tab's plain return applies with: registered by the app-wide
// Back/Forward hook while it is mounted, and the same two functions Back uses.
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
// The tab list's listeners are kept, so a case can deliver a change by hand.
const tabListeners = vi.hoisted(
  () => new Set<(tabs: readonly RepoTabEntry[]) => void>(),
);
// What the tab memo knows (a path missing from `known` is unknown) and the lookup a
// re-pointed Back starts: a case sets both by hand, so no IPC call is made.
const tabMemo = vi.hoisted(() => ({
  known: new Map<string, RepoTabEntry | null>(),
  plan: null as {
    settled: Promise<void>;
    entry: () => RepoTabEntry | null;
    land: () => boolean;
  } | null,
}));
vi.mock("@/lib/repo-tabs/store", () => ({
  tabForPath: () => null,
  tabKnownForPath: (path: string | null) =>
    path === null ? undefined : tabMemo.known.get(path),
  planRetarget: () => tabMemo.plan,
  onRepoTabsChange: (listener: (tabs: readonly RepoTabEntry[]) => void) => {
    tabListeners.add(listener);
    return () => {
      tabListeners.delete(listener);
    };
  },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: vi.fn(),
}));
const toasts = vi.hoisted(() => ({ plain: vi.fn(), error: vi.fn() }));
vi.mock("sonner", async (importOriginal) => {
  const real = await importOriginal<typeof import("sonner")>();
  return {
    ...real,
    toast: Object.assign(toasts.plain, real.toast, { error: toasts.error }),
  };
});

const REPO = "C:/repos/alpha";

function Host() {
  useNavHistoryActions();
  return null;
}

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(validateRepo).mockImplementation(async (path) => ({
    root: path,
    name: path.split("/").pop() ?? path,
  }));
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
});
afterEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
  tabMemo.known.clear();
  tabMemo.plan = null;
  toasts.plain.mockClear();
  toasts.error.mockClear();
});

describe("AC7: useNavHistoryActions registers the lens hooks", () => {
  it("registers while mounted and removes them on unmount", () => {
    expect(navLensHooks()).toBeNull();
    const client = new QueryClient();
    client.setQueryData(remotesOptions(REPO).queryKey, ["origin"]);
    const host = render(
      <QueryClientProvider client={client}>
        <Host />
      </QueryClientProvider>,
    );
    const hooks = navLensHooks();
    expect(hooks).not.toBeNull();
    expect(hooks?.gone(REPO, "upstream")).toBe(true);
    expect(hooks?.gone(REPO, "origin")).toBe(false);
    client.setQueryData(remotesOptions(REPO).queryKey, ["origin", "upstream"]);
    expect(hooks?.gone(REPO, "upstream")).toBe(false);
    const commands = unmockedCommands.length;
    hooks?.apply(REPO, "upstream");
    expect(client.getQueryData(lensKey(REPO))).toBe("upstream");
    expect(unmockedCommands.length).toBe(commands);
    host.unmount();
    expect(navLensHooks()).toBeNull();
  });
});

describe("H1: Go back's enabled flag follows what a press can reach", () => {
  const OTHER = "C:/repos/beta";

  function Keys() {
    useHotkeysListener();
    useNavHistoryActions();
    const available = useAvailableActions();
    const key = useEffectiveBindings().get("go-back");
    return (
      <>
        <output>{key ?? "unbound"}</output>
        <span data-testid="go-back">
          {available.has("go-back") ? "enabled" : "disabled"}
        </span>
      </>
    );
  }

  const seg = (repoPath: string, marked: boolean): NavSegment => ({
    repoPath,
    repoName: repoPath.split("/").pop() ?? null,
    lens: null,
    entries: [
      {
        tab: "changes",
        selection: selectionOf("changes", useUiStore.getInitialState()),
        anchor: null,
      },
    ],
    ...(marked ? { retargeted: true as const } : {}),
  });
  const deliver = () =>
    act(() => {
      for (const listener of [...tabListeners]) listener([]);
    });

  it("blocked by the probe it is disabled and its chord still consumed; one tab delivery enables it", async () => {
    let blocked = true;
    const unregister = registerNavTabProbe((path) =>
      path === REPO ? blocked : undefined,
    );
    try {
      useUiStore.setState({
        view: "repo",
        repoPath: OTHER,
        repoName: "beta",
        repoTab: "changes",
        navHistory: {
          segments: [seg(REPO, false), seg(OTHER, true)],
          segment: 1,
          index: 0,
        },
      });
      const client = new QueryClient();
      const { findByText, getByTestId } = render(
        <QueryClientProvider client={client}>
          <Keys />
        </QueryClientProvider>,
      );
      await findByText("alt+left");
      expect(getByTestId("go-back").textContent).toBe("disabled");
      const { navHistory, interactionEpoch } = useUiStore.getState();
      const chord = new KeyboardEvent("keydown", {
        key: "ArrowLeft",
        code: "ArrowLeft",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(chord);
      });
      expect(chord.defaultPrevented).toBe(true);
      expect(useUiStore.getState().navHistory).toBe(navHistory);
      expect(useUiStore.getState().interactionEpoch).toBe(interactionEpoch);

      // The subscription notifies only on a changed answer.
      const heard = vi.fn();
      const stop = subscribeNavReach(heard);
      try {
        act(() => useUiStore.setState({ commitTitle: "draft" }));
        deliver();
        expect(heard).not.toHaveBeenCalled();
        blocked = false;
        deliver();
        expect(heard).toHaveBeenCalledTimes(1);
        expect(getByTestId("go-back").textContent).toBe("enabled");
      } finally {
        stop();
      }
    } finally {
      unregister();
    }
  });

  // The press's own lookup teaches the memo that alpha has a tab of its own, which
  // neither the ui store nor the tab list announces; the cached flag must follow. A
  // check that could not tell gives the own-tab notice too, entry or not.
  const NOTICES = [
    ["the own-tab notice", "open"],
    ["the own-tab notice from an unknown check", "unknown"],
  ] as const;
  it.each(NOTICES)("H2 after %s Go back reads disabled", async (_, check) => {
    const alphaTab: RepoTabEntry = {
      identity: `${REPO}/.git`,
      path: REPO,
      name: "alpha",
    };
    let release: () => void = () => undefined;
    tabMemo.plan = {
      settled: new Promise<void>((r) => {
        release = r;
      }),
      entry: () => (check === "open" ? alphaTab : null),
      land: () => false,
    };
    if (check === "unknown")
      vi.mocked(validateRepo).mockRejectedValue(new Error("stalled"));
    useUiStore.setState({
      view: "repo",
      repoPath: OTHER,
      repoName: "beta",
      repoTab: "changes",
      navHistory: {
        segments: [seg(REPO, false), seg(OTHER, true)],
        segment: 1,
        index: 0,
      },
    });
    const client = new QueryClient();
    const { findByText, getByTestId } = render(
      <QueryClientProvider client={client}>
        <Keys />
      </QueryClientProvider>,
    );
    await findByText("alt+left");
    expect(getByTestId("go-back").textContent).toBe("enabled");
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowLeft",
          code: "ArrowLeft",
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    tabMemo.known.set(REPO, alphaTab);
    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(toasts.plain).toHaveBeenCalledWith(
      "Can't go back to alpha in this tab. It has its own tab. Press again to go past it.",
    );
    expect(toasts.error).not.toHaveBeenCalled();
    expect(useUiStore.getState().repoPath).toBe(OTHER);
    expect(navReach().back).toBe(false);
    expect(getByTestId("go-back").textContent).toBe("disabled");
  });

  it("H3 subscribing keeps the cached answer when nothing changed", () => {
    useUiStore.setState({
      view: "repo",
      repoPath: OTHER,
      repoName: "beta",
      repoTab: "changes",
      navHistory: {
        segments: [seg(REPO, false), seg(OTHER, false)],
        segment: 1,
        index: 0,
      },
    });
    const before = navReach();
    expect(before).toEqual({ back: true, forward: false });
    const stop = subscribeNavReach(() => undefined);
    try {
      expect(navReach()).toBe(before);
    } finally {
      stop();
    }
  });
});
