import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { RepoTabActions } from "@/features/repo-tabs/RepoTabActions";
import {
  ADD_REPO_TO_TABS,
  CLOSE_OTHER_REPO_TABS,
  CLOSE_REPO_TAB,
  goToRepoTabLabel,
  MOVE_REPO_TAB_LEFT,
  MOVE_REPO_TAB_RIGHT,
  NEXT_REPO_TAB,
  OPEN_REPO_IN_NEW_TAB,
  PREVIOUS_REPO_TAB,
} from "@/features/repo-tabs/strings";
import { clearTabOpenState } from "@/features/repo-tabs/tab-open-state";
import { claimRepoOpen } from "@/features/repository/useOpenRepoByPath";
import { track } from "@/lib/analytics";
import { dispatchShortcut, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import {
  ACTIONS,
  type ActionId,
  MAC_DEFAULT_BINDINGS,
} from "@/lib/hotkeys/registry";
import { closeRepoTab, type RepoTabEntry } from "@/lib/repo-tabs/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The 13 tab actions over the real listener and the real tab routes, with the
// recents route and the tab store mocked at their module seams. jsdom is not
// macOS: mod is Ctrl.
const h = vi.hoisted(() => ({
  tabs: [] as RepoTabEntry[],
  settled: true,
  open: vi.fn<
    (
      path: string,
      source?: "recent" | "picker",
      stillCurrent?: () => boolean,
      opts?: { preferMain?: boolean; tab?: "pick" },
    ) => Promise<boolean>
  >(),
  add: vi.fn<(repo: { path: string; name: string }) => Promise<RepoTabEntry>>(),
}));

const fold = (p: string) => p.replace(/\\/g, "/").toLowerCase();
const tabAt = (path: string | null) =>
  path === null
    ? null
    : (h.tabs.find((t) => fold(t.path) === fold(path)) ?? null);

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: vi.fn(),
}));
vi.mock("@/lib/view-transition", () => ({
  startViewTransition: (update: () => void) => {
    update();
  },
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (p: string) => p,
  peekRepoIdentity: () => undefined,
}));
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/store")>()),
  getRepoTabs: () => h.tabs,
  tabInstanceListed: (id: string) => {
    const t = h.tabs.find((x) => x.identity === id);
    return () => t !== undefined && h.tabs.includes(t);
  },
  tabForPath: (path: string | null) => tabAt(path),
  addRepoTab: (repo: { path: string; name: string }) => h.add(repo),
  closeRepoTab: vi.fn(async () => null),
}));
vi.mock("@/lib/repo-tabs/hooks", async () => {
  const { useUiStore: store } = await import("@/lib/stores/ui");
  return {
    useRepoTabs: () => h.tabs,
    useRepoTabsLoaded: () => true,
    useCurrentTab: () => tabAt(store((s) => s.repoPath)),
    useCurrentTabSettled: () => h.settled,
  };
});
vi.mock("@/lib/last-checkout/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/last-checkout/store")>()),
  getLastCheckoutSnapshot: () => [],
}));
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: () => Promise.resolve(),
  }),
);
vi.mock("@/features/repository/useOpenRepoByPath", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repository/useOpenRepoByPath")
  >()),
  useOpenRepoByPath: () => h.open,
}));

const tab = (id: string): RepoTabEntry => ({
  identity: `id-${id}`,
  path: `C:\\repos\\${id}`,
  name: id,
});
const A = tab("alpha");
const B = tab("beta");
const C = tab("gamma");
const UNTABBED = "C:\\repos\\loose";

const NEXT = "{Control>}{Alt>}{ArrowRight}{/Alt}{/Control}";
const PREVIOUS = "{Control>}{Alt>}{ArrowLeft}{/Alt}{/Control}";

/** The route lands where it is asked to: the open repository becomes `path`. */
function landing(path: string) {
  act(() => useUiStore.setState({ repoPath: path, repoName: "x" }));
  return true;
}

beforeEach(() => {
  clearTabOpenState();
  h.tabs = [A, B, C];
  h.settled = true;
  h.open.mockReset().mockImplementation(async (path) => landing(path));
  h.add.mockReset();
  vi.mocked(closeRepoTab).mockReset();
  vi.mocked(loadSettings).mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
  useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
  vi.mocked(track).mockClear();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function Listener() {
  useHotkeysListener();
  return null;
}

/** The app's mount: one listener, the actions at page scope, and optionally an
 *  open dialog (the actions stay outside it, as in App). */
function Harness({
  dialog = false,
  actionsInDialog = false,
  actions = true,
}: {
  dialog?: boolean;
  actionsInDialog?: boolean;
  actions?: boolean;
}) {
  return (
    <Providers>
      <Listener />
      {actions && !actionsInDialog && <RepoTabActions />}
      <input aria-label="Field" />
      <Dialog open={dialog}>
        <DialogContent>
          <DialogTitle>Dialog</DialogTitle>
          <DialogDescription>Open</DialogDescription>
          {actionsInDialog && <RepoTabActions />}
        </DialogContent>
      </Dialog>
    </Providers>
  );
}

const openedPaths = () => h.open.mock.calls.map((c) => c[0]);

describe("registry rows", () => {
  const row = (id: string) => ACTIONS.find((a) => a.id === id);
  it("registers the 16 repo-tab actions as literal rows with the table's labels", () => {
    expect(row("next-repo-tab")).toEqual({
      id: "next-repo-tab",
      label: NEXT_REPO_TAB,
      category: "Navigation",
      defaultBinding: "mod+alt+right",
    });
    expect(row("previous-repo-tab")).toEqual({
      id: "previous-repo-tab",
      label: PREVIOUS_REPO_TAB,
      category: "Navigation",
      defaultBinding: "mod+alt+left",
    });
    for (let n = 1; n <= 9; n++)
      expect(row(`go-to-repo-tab-${n}`)).toEqual({
        id: `go-to-repo-tab-${n}`,
        label: goToRepoTabLabel(n),
        category: "Navigation",
        defaultBinding: null,
      });
    expect(row("add-repo-tab")).toEqual({
      id: "add-repo-tab",
      label: ADD_REPO_TO_TABS,
      category: "Repository",
      defaultBinding: null,
    });
    expect(row("close-repo-tab")).toEqual({
      id: "close-repo-tab",
      label: CLOSE_REPO_TAB,
      category: "Repository",
      defaultBinding: null,
    });
    expect(ACTIONS.filter((a) => a.id.includes("repo-tab"))).toHaveLength(16);
    expect(Object.keys(MAC_DEFAULT_BINDINGS)).toEqual([
      "go-back",
      "go-forward",
    ]);
  });

  it("the four labels equal the registry rows", () => {
    const rows = [
      ["open-repo-in-new-tab", OPEN_REPO_IN_NEW_TAB],
      ["close-other-repo-tabs", CLOSE_OTHER_REPO_TABS],
      ["move-repo-tab-left", MOVE_REPO_TAB_LEFT],
      ["move-repo-tab-right", MOVE_REPO_TAB_RIGHT],
    ] as const;
    for (const [id, label] of rows)
      expect(row(id)).toEqual({
        id,
        label,
        category: "Repository",
        defaultBinding: null,
      });
    // The picker's label ends in one ellipsis character, never three dots.
    expect(OPEN_REPO_IN_NEW_TAB.endsWith("tab…")).toBe(true);
    // In the Repository group, directly after Close repository tab.
    const at = ACTIONS.findIndex((a) => a.id === "close-repo-tab");
    expect(ACTIONS.slice(at + 1, at + 5).map((a) => a.id)).toEqual(
      rows.map(([id]) => id),
    );
  });
});

describe("next and previous repository tab", () => {
  it("steps from the current tab by chord, wrapping, and counts the landing as an action pick", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.keyboard(NEXT);
    await waitFor(() => expect(openedPaths()).toEqual([B.path]));
    expect(h.open).toHaveBeenLastCalledWith(
      B.path,
      "recent",
      expect.any(Function),
      { preferMain: false, tab: "pick" },
    );
    await waitFor(() => expect(useUiStore.getState().repoPath).toBe(B.path));
    expect(vi.mocked(track)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(track)).toHaveBeenCalledWith({
      name: "repo_tab_opened",
      properties: { via: "action", tab_count: 3 },
    });

    act(() => useUiStore.setState({ repoPath: C.path }));
    await user.keyboard(NEXT);
    await waitFor(() => expect(openedPaths()).toEqual([B.path, A.path]));
    await user.keyboard(PREVIOUS);
    await waitFor(() =>
      expect(openedPaths()).toEqual([B.path, A.path, C.path]),
    );
    // No shortcut adds a tab.
    expect(h.add).not.toHaveBeenCalled();
  });

  it("goes to the first or last tab when no repository is open, and fires from a text field", async () => {
    useUiStore.setState({ repoPath: null, repoName: null, view: "welcome" });
    const user = userEvent.setup();
    render(<Harness />);
    screen.getByRole("textbox", { name: "Field" }).focus();
    await user.keyboard(NEXT);
    await waitFor(() => expect(openedPaths()).toEqual([A.path]));
    act(() => useUiStore.setState({ repoPath: null, repoName: null }));
    await user.keyboard(PREVIOUS);
    await waitFor(() => expect(openedPaths()).toEqual([A.path, C.path]));
  });

  it("steps from an untabbed repository to the first or last tab", async () => {
    useUiStore.setState({ repoPath: UNTABBED, repoName: "loose" });
    const user = userEvent.setup();
    render(<Harness />);
    await user.keyboard(PREVIOUS);
    await waitFor(() => expect(openedPaths()).toEqual([C.path]));
  });

  it("steps from the tab being opened while a pick is in flight", async () => {
    let release: (ok: boolean) => void = () => undefined;
    h.open.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<Harness />);
    await user.keyboard(NEXT);
    await waitFor(() => expect(openedPaths()).toEqual([B.path]));
    // B is opening and A is still current: the next step starts from B.
    await user.keyboard(NEXT);
    await waitFor(() => expect(openedPaths()).toEqual([B.path, C.path]));
    await act(async () => release(false));
  });

  it("Next steps from the current tab once the opening pick was retired", async () => {
    let release: (ok: boolean) => void = () => undefined;
    h.open.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<Harness />);
    await user.keyboard(NEXT);
    await waitFor(() => expect(openedPaths()).toEqual([B.path]));
    // Another open retires B's pick while its route still waits; A is current.
    act(() => {
      claimRepoOpen();
    });
    await user.keyboard(NEXT);
    await waitFor(() => expect(openedPaths()).toEqual([B.path, B.path]));
    await act(async () => release(false));
  });

  it("a step back to the current tab retires the pick it stepped past", async () => {
    let release: () => void = () => undefined;
    h.open.mockImplementationOnce(async (path, _source, stillCurrent) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      // The recents route lands only while the pick's claim is current.
      if (stillCurrent?.() === false) return false;
      return landing(path);
    });
    const user = userEvent.setup();
    render(<Harness />);
    await user.keyboard(NEXT);
    await waitFor(() => expect(openedPaths()).toEqual([B.path]));
    await user.keyboard(PREVIOUS);
    await act(async () => {
      release();
      await h.open.mock.results[0]?.value;
    });
    expect(openedPaths()).toEqual([B.path]);
    expect(useUiStore.getState().repoPath).toBe(A.path);
    expect(vi.mocked(track)).not.toHaveBeenCalled();
  });

  it("is disabled with no tabs, and with one tab that is already current on the repository view", async () => {
    const user = userEvent.setup();
    h.tabs = [];
    const view = render(<Harness />);
    await user.keyboard(NEXT);
    h.tabs = [A];
    view.unmount();
    render(<Harness />);
    await user.keyboard(NEXT);
    await user.keyboard(PREVIOUS);
    expect(h.open).not.toHaveBeenCalled();
    // Positive control: the same single tab off the repository view returns.
    act(() => useUiStore.setState({ view: "help" }));
    await user.keyboard(NEXT);
    await waitFor(() => expect(useUiStore.getState().view).toBe("repo"));
    expect(h.open).not.toHaveBeenCalled();
  });
});

describe("go to repository tab N", () => {
  it("opens tab N in full strip order, and does nothing for the current tab on the repository view", async () => {
    render(<Harness />);
    await act(async () => dispatchShortcut("go-to-repo-tab-1" as ActionId));
    expect(h.open).not.toHaveBeenCalled();
    await act(async () => dispatchShortcut("go-to-repo-tab-3" as ActionId));
    await waitFor(() => expect(openedPaths()).toEqual([C.path]));
    await act(async () => dispatchShortcut("go-to-repo-tab-4" as ActionId));
    expect(openedPaths()).toEqual([C.path]);
  });

  it("opens each of nine tabs at its own number", async () => {
    const NINE = Array.from({ length: 9 }, (_, i) => tab(`t${i + 1}`));
    h.tabs = NINE;
    useUiStore.setState({
      repoPath: NINE[0].path,
      repoName: "t1",
      view: "repo",
    });
    render(<Harness />);
    await act(async () => dispatchShortcut("go-to-repo-tab-1" as ActionId));
    expect(h.open).not.toHaveBeenCalled();
    for (let n = 2; n <= 9; n++) {
      await act(async () =>
        dispatchShortcut(`go-to-repo-tab-${n}` as ActionId),
      );
      await waitFor(() =>
        expect(useUiStore.getState().repoPath).toBe(NINE[n - 1].path),
      );
    }
    expect(openedPaths()).toEqual(NINE.slice(1).map((t) => t.path));
  });

  it("returns to the repository view for the current tab from another screen, untouched", async () => {
    useUiStore.setState({ view: "help", repoTab: "history" });
    render(<Harness />);
    await act(async () => dispatchShortcut("go-to-repo-tab-1" as ActionId));
    await waitFor(() => expect(useUiStore.getState().view).toBe("repo"));
    expect(useUiStore.getState().repoPath).toBe(A.path);
    expect(useUiStore.getState().repoTab).toBe("history");
    expect(h.open).not.toHaveBeenCalled();
    expect(vi.mocked(track)).not.toHaveBeenCalled();
  });

  it("runs for the current tab while another tab is opening, retiring that pick", async () => {
    let release: () => void = () => undefined;
    h.open.mockImplementationOnce(async (path, _source, stillCurrent) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      // The recents route lands only while the pick's claim is current.
      if (stillCurrent?.() === false) return false;
      return landing(path);
    });
    render(<Harness />);
    await act(async () => dispatchShortcut("go-to-repo-tab-2" as ActionId));
    await waitFor(() => expect(openedPaths()).toEqual([B.path]));
    await act(async () => dispatchShortcut("go-to-repo-tab-1" as ActionId));
    await act(async () => {
      release();
      await h.open.mock.results[0]?.value;
    });
    expect(openedPaths()).toEqual([B.path]);
    expect(useUiStore.getState().repoPath).toBe(A.path);
    expect(vi.mocked(track)).not.toHaveBeenCalled();
  });
});

describe("add and close repository tab", () => {
  it("adds the open untabbed repository, only once its tab is decided", async () => {
    useUiStore.setState({ repoPath: UNTABBED, repoName: "loose" });
    h.settled = false;
    h.add.mockResolvedValue(tab("loose"));
    const view = render(<Harness />);
    await act(async () => dispatchShortcut("add-repo-tab" as ActionId));
    expect(h.add).not.toHaveBeenCalled();
    h.settled = true;
    view.unmount();
    render(<Harness />);
    await act(async () => dispatchShortcut("add-repo-tab" as ActionId));
    expect(h.add).toHaveBeenCalledWith({ path: UNTABBED, name: "loose" });
    expect(h.open).not.toHaveBeenCalled();
  });

  it("does not add a tabbed repository, and closes its tab with no navigation", async () => {
    render(<Harness />);
    await act(async () => dispatchShortcut("add-repo-tab" as ActionId));
    expect(h.add).not.toHaveBeenCalled();
    await act(async () => dispatchShortcut("close-repo-tab" as ActionId));
    expect(closeRepoTab).toHaveBeenCalledWith(A.identity);
    expect(useUiStore.getState().repoPath).toBe(A.path);
    expect(h.open).not.toHaveBeenCalled();
  });

  it("closes nothing while the open repository has no tab, and works with zero tabs", async () => {
    h.tabs = [];
    useUiStore.setState({ repoPath: UNTABBED, repoName: "loose" });
    h.add.mockResolvedValue(tab("loose"));
    render(<Harness />);
    await act(async () => dispatchShortcut("close-repo-tab" as ActionId));
    expect(closeRepoTab).not.toHaveBeenCalled();
    await act(async () => dispatchShortcut("add-repo-tab" as ActionId));
    expect(h.add).toHaveBeenCalledTimes(1);
  });
});

/** Presses `keys` at the focused element; whether the app listener left the
 *  arrow's keydown default-prevented (the hotkey-modal-gate idiom). */
async function arrowPrevented(keys: string) {
  let prevented: boolean | undefined;
  const spy = (e: KeyboardEvent) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft")
      prevented = e.defaultPrevented;
  };
  window.addEventListener("keydown", spy);
  try {
    await userEvent.setup().keyboard(keys);
  } finally {
    window.removeEventListener("keydown", spy);
  }
  return prevented;
}

function blurToBody() {
  act(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });
}

describe("under an open dialog", () => {
  // From inside the dialog an arrow never reaches the app listener: Base UI's
  // DialogPopup stops propagation of composite keys. With focus lost under the
  // dialog the listener sees the chord, consumes it and dispatches nothing.
  it("does nothing and is consumed; the same press runs with the dialog closed", async () => {
    const user = userEvent.setup();
    const view = render(<Harness dialog />);
    const dialog = await screen.findByRole("dialog");
    // The dialog takes focus a frame after it opens; move focus once it has.
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    const close = screen.getByRole("button", { name: "Close" });
    act(() => close.focus());
    await user.keyboard(NEXT);
    await user.keyboard(PREVIOUS);
    expect(h.open).not.toHaveBeenCalled();
    blurToBody();
    expect(await arrowPrevented(NEXT)).toBe(true);
    expect(await arrowPrevented(PREVIOUS)).toBe(true);
    expect(h.open).not.toHaveBeenCalled();

    view.rerender(<Harness />);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.keyboard(NEXT);
    await waitFor(() => expect(openedPaths()).toEqual([B.path]));
  });

  it("leaves the chord unconsumed under a dialog when no tab action is registered", async () => {
    render(<Harness dialog actions={false} />);
    const dialog = await screen.findByRole("dialog");
    // The dialog's initial focus lands after its mount; blur only once it has.
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    blurToBody();
    expect(await arrowPrevented(NEXT)).toBe(false);
  });
});
