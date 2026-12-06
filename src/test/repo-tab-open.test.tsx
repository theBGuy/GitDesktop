import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MISSING_FOLDER,
  stillAddingNotice,
} from "@/features/repo-tabs/strings";
import {
  clearTabOpenState,
  useTabOpenState,
} from "@/features/repo-tabs/tab-open-state";
import {
  ADD_TAB_HOLD_BOUND_MS,
  LANDING_GRACE_MS,
  type TabPickVia,
  useOpenInNewTab,
  useOpenTab,
  useTabCommands,
} from "@/features/repo-tabs/use-tab-open";
import {
  claimRepoOpen,
  repoOpenWatermark,
  reserveRepoOpen,
} from "@/features/repository/useOpenRepoByPath";
import { track } from "@/lib/analytics";
import type { RepoInfo } from "@/lib/git/types";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { toastComposedError } from "@/lib/toast";

// The tab pick's own logic over a mocked recents route: the place reserved at
// the press, failed versus superseded, the busy and missing marks, the overlay
// return, the tab analytics event and the bounded add. The route itself is
// driven for real in repo-tab-landing.test.tsx.
const h = vi.hoisted(() => ({
  tabs: [] as RepoTabEntry[],
  tabListeners: new Set<(tabs: readonly RepoTabEntry[]) => void>(),
  open: vi.fn<
    (
      path: string,
      source?: "recent" | "picker",
      stillCurrent?: () => boolean,
      opts?: { preferMain?: boolean; tab?: "pick" },
    ) => Promise<boolean>
  >(),
  strict: vi.fn<(path: string) => Promise<string>>(),
  peek: vi.fn<(path: string) => string | undefined>(),
  validate: vi.fn<(path: string) => Promise<RepoInfo>>(),
  add: vi.fn<(repo: { path: string; name: string }) => Promise<RepoTabEntry>>(),
}));

const fold = (p: string) => p.replace(/\\/g, "/").toLowerCase();

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastComposedError: vi.fn(),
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
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: (path: string) => h.validate(path),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: (path: string) => h.strict(path),
  peekRepoIdentity: (path: string) => h.peek(path),
}));
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/store")>()),
  getRepoTabs: () => h.tabs,
  onRepoTabsChange: (listener: (tabs: readonly RepoTabEntry[]) => void) => {
    h.tabListeners.add(listener);
    return () => {
      h.tabListeners.delete(listener);
    };
  },
  tabForPath: (path: string | null) => {
    if (path === null) return null;
    const byPath = h.tabs.find((t) => fold(t.path) === fold(path));
    const id = h.peek(path);
    return byPath ?? h.tabs.find((t) => t.identity === id) ?? null;
  },
  addRepoTab: (repo: { path: string; name: string }) => h.add(repo),
  closeRepoTab: vi.fn(),
}));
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

const A: RepoTabEntry = {
  identity: "id-a",
  path: "C:\\repos\\alpha",
  name: "alpha",
};
const B: RepoTabEntry = {
  identity: "id-b",
  path: "C:\\repos\\beta",
  name: "beta",
};
const OTHER = "C:\\repos\\other";

function deferred<T>() {
  const gate: { resolve?: (value: T) => void } = {};
  const promise = new Promise<T>((resolve) => {
    gate.resolve = resolve;
  });
  return { promise, resolve: (value: T) => gate.resolve?.(value) };
}

/** The tabs with their busy and missing marks, as the strip will show them. */
function Marks() {
  const { opening, missing } = useTabOpenState();
  return (
    <ul>
      {h.tabs.map((t) => (
        <li
          key={t.identity}
          data-testid={t.identity}
          aria-busy={opening?.identity === t.identity ? "true" : undefined}
        >
          {missing.has(t.identity) ? <span title={MISSING_FOLDER} /> : null}
        </li>
      ))}
    </ul>
  );
}

function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, { recentRepos: [] });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<Marks />, { wrapper });
  return renderHook(
    () => ({
      openTab: useOpenTab(),
      openInNewTab: useOpenInNewTab(),
      commands: useTabCommands(),
    }),
    { wrapper },
  ).result.current;
}

const openedPaths = () => h.open.mock.calls.map(([path]) => path);
const tabEvents = () =>
  vi
    .mocked(track)
    .mock.calls.filter(([event]) => event.name === "repo_tab_opened")
    .map(([event]) => event.properties);
const busy = (tab: RepoTabEntry) =>
  screen.getByTestId(tab.identity).getAttribute("aria-busy");
/** Replaces the tab list and notifies its subscribers, as the store does. */
const setTabs = (tabs: RepoTabEntry[]) =>
  act(() => {
    h.tabs = tabs;
    for (const listener of h.tabListeners) listener(tabs);
  });
/** A route that lands only while the pick's claim is still current, as the
 *  recents route does, once `gate` is released. */
function heldRoute() {
  const gate = deferred<void>();
  h.open.mockImplementation(async (path, _source, stillCurrent) => {
    await gate.promise;
    if (stillCurrent?.() === false) return false;
    useUiStore.setState({ repoPath: path, repoName: "landed", view: "repo" });
    return true;
  });
  return gate;
}

beforeEach(() => {
  useUiStore.setState({
    repoPath: null,
    repoName: null,
    view: "welcome",
    settingsLeaveGuard: null,
  });
  clearTabOpenState();
  h.tabs = [A, B];
  h.open.mockReset();
  // A requested switch that lands at once.
  h.open.mockImplementation(async (path) => {
    useUiStore.setState({ repoPath: path, repoName: "landed", view: "repo" });
    return true;
  });
  h.strict.mockReset();
  h.strict.mockImplementation(async (path) => `id:${fold(path)}`);
  h.peek.mockReset();
  h.peek.mockReturnValue(undefined);
  h.validate.mockReset();
  h.validate.mockImplementation(async (path) => ({ root: path, name: "x" }));
  h.add.mockReset();
  vi.mocked(track).mockClear();
  vi.mocked(toast).mockClear();
  vi.mocked(toastComposedError).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the current tab", () => {
  it("does nothing on the repository view and claims nothing", async () => {
    useUiStore.setState({
      repoPath: "C:/repos/alpha",
      repoName: "alpha",
      view: "repo",
    });
    const { openTab } = setup();
    const elsewhere = claimRepoOpen();
    await expect(openTab(A, { via: "tab" })).resolves.toBe("noop");
    expect(elsewhere()).toBe(true);
    expect(h.open).not.toHaveBeenCalled();
    expect(tabEvents()).toEqual([]);
  });

  it("returns to the repository view from Help, in the store's spelling, keeping the place", async () => {
    useUiStore.setState({
      repoPath: "C:/repos/alpha",
      repoName: "alpha",
      view: "help",
      repoTab: "tags",
      selectedTag: { tag: "v1" },
    });
    const { openTab } = setup();
    await expect(openTab(A, { via: "tab" })).resolves.toBe("returned");
    await vi.waitFor(() => expect(useUiStore.getState().view).toBe("repo"));
    const s = useUiStore.getState();
    expect(s.selectedTag).toEqual({ tag: "v1" });
    expect(s.repoTab).toBe("tags");
    expect(s.repoPath).toBe("C:/repos/alpha");
    expect(h.open).not.toHaveBeenCalled();
    expect(tabEvents()).toEqual([]);
  });

  it("raises the Settings leave prompt on the way back", async () => {
    const guard = vi.fn();
    useUiStore.setState({
      repoPath: A.path,
      repoName: "alpha",
      view: "settings",
      settingsLeaveGuard: guard,
    });
    const { openTab } = setup();
    await expect(openTab(A, { via: "action" })).resolves.toBe("returned");
    expect(guard).toHaveBeenCalledOnce();
    expect(useUiStore.getState().view).toBe("settings");
  });

  it("is decided after the open repository's identity read when no path matches", async () => {
    useUiStore.setState({ repoPath: "C:\\wt\\alpha-fix", view: "repo" });
    h.strict.mockImplementation(async (path) => {
      h.peek.mockImplementation((p) => (p === path ? A.identity : undefined));
      return A.identity;
    });
    const { openTab } = setup();
    await expect(openTab(A, { via: "tab" })).resolves.toBe("noop");
    expect(h.open).not.toHaveBeenCalled();
  });

  it("a pick held on that identity read while Settings opens is superseded and leaves Settings open", async () => {
    useUiStore.setState({ repoPath: "C:\\wt\\alpha-fix", view: "repo" });
    const held = deferred<string>();
    h.strict.mockImplementationOnce(() => held.promise);
    const { openTab } = setup();
    const pick = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(h.strict).toHaveBeenCalledOnce());
    useUiStore.getState().openSettings();
    expect(useUiStore.getState().view).toBe("settings");
    h.peek.mockImplementation((p) =>
      p === "C:\\wt\\alpha-fix" ? A.identity : undefined,
    );
    held.resolve(A.identity);
    await expect(pick).resolves.toBe("superseded");
    expect(useUiStore.getState().view).toBe("settings");
    expect(h.open).not.toHaveBeenCalled();
  });
});

describe("two picks in flight", () => {
  it("a press on the current tab retires another tab's pending pick at once", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    const gate = heldRoute();
    const { openTab } = setup();
    const pickB = openTab(B, { via: "tab" });
    await vi.waitFor(() => expect(busy(B)).toBe("true"));
    await act(async () => {
      await expect(openTab(A, { via: "tab" })).resolves.toBe("noop");
    });
    expect(busy(B)).toBeNull();
    gate.resolve();
    await expect(pickB).resolves.toBe("superseded");
    expect(useUiStore.getState().repoPath).toBe(A.path);
    expect(busy(B)).toBeNull();
  });

  it("a press on the current tab leaves an open claimed after the pending pick alone", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    const gate = heldRoute();
    const { openTab } = setup();
    const pickB = openTab(B, { via: "tab" });
    await vi.waitFor(() => expect(busy(B)).toBe("true"));
    const elsewhere = claimRepoOpen();
    await expect(openTab(A, { via: "tab" })).resolves.toBe("noop");
    expect(elsewhere()).toBe(true);
    gate.resolve();
    await expect(pickB).resolves.toBe("superseded");
  });

  it("a later press on the current folder outranks an older row pick that claimed after it", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "help" });
    const gate = heldRoute();
    const { openTab } = setup();
    // Two adds held, B's pressed first: each press took its place then.
    const older = {
      reservation: reserveRepoOpen(),
      watermark: repoOpenWatermark(),
    };
    const later = {
      reservation: reserveRepoOpen(),
      watermark: repoOpenWatermark(),
    };
    // B's add finishes first: it claims and begins opening.
    const pickB = openTab(B, { via: "new_tab", ...older, row: B.path });
    await vi.waitFor(() => expect(h.open).toHaveBeenCalledOnce());
    // A's add finishes next: a row pick of the open folder.
    await expect(
      openTab(A, { via: "new_tab", ...later, row: A.path }),
    ).resolves.toBe("returned");
    expect(useUiStore.getState().view).toBe("repo");
    gate.resolve();
    await expect(pickB).resolves.toBe("superseded");
    expect(useUiStore.getState().repoPath).toBe(A.path);
    expect(busy(B)).toBeNull();
  });

  it("a later press on the current folder returns after an older row pick that claimed and failed", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "help" });
    h.open.mockResolvedValue(false);
    const { openTab } = setup();
    const older = {
      reservation: reserveRepoOpen(),
      watermark: repoOpenWatermark(),
    };
    const later = {
      reservation: reserveRepoOpen(),
      watermark: repoOpenWatermark(),
    };
    // B's add finishes first: it claims, and its route answers false.
    await expect(
      openTab(B, { via: "new_tab", ...older, row: B.path }),
    ).resolves.toBe("failed");
    await expect(
      openTab(A, { via: "new_tab", ...later, row: A.path }),
    ).resolves.toBe("returned");
    expect(useUiStore.getState().view).toBe("repo");
    expect(useUiStore.getState().repoPath).toBe(A.path);
  });

  it("O2a: a pick held on the identity read is superseded by a later one that lands", async () => {
    useUiStore.setState({ repoPath: OTHER, repoName: "other", view: "repo" });
    const held = deferred<string>();
    h.strict.mockImplementationOnce(() => held.promise);
    const { openTab } = setup();
    const first = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(h.strict).toHaveBeenCalledOnce());
    await expect(openTab(B, { via: "tab" })).resolves.toBe("opened");
    held.resolve("id:other");
    await expect(first).resolves.toBe("superseded");
    // A was never opened.
    expect(openedPaths()).toEqual([B.path]);
  });

  it("O2b: the earlier pick settling never clears the later pick's busy mark", async () => {
    const gates = [deferred<boolean>(), deferred<boolean>()];
    let call = 0;
    h.open.mockImplementation(() => {
      const gate = gates[call++];
      if (!gate) throw new Error("a third open");
      return gate.promise;
    });
    const { openTab } = setup();
    const first = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(busy(A)).toBe("true"));
    const second = openTab(B, { via: "tab" });
    await vi.waitFor(() => expect(busy(B)).toBe("true"));
    expect(busy(A)).toBeNull();
    gates[0]?.resolve(false);
    await expect(first).resolves.toBe("superseded");
    // B's tab is still aria-busy.
    expect(busy(B)).toBe("true");
    gates[1]?.resolve(true);
    await expect(second).resolves.toBe("opened");
    expect(tabEvents()).toEqual([]);
  });

  it("ignores a second press on the tab already opening", async () => {
    const gate = deferred<boolean>();
    h.open.mockImplementation(() => gate.promise);
    const { openTab } = setup();
    const first = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(busy(A)).toBe("true"));
    await expect(openTab(A, { via: "tab" })).resolves.toBe("noop");
    gate.resolve(false);
    await first;
    expect(h.open).toHaveBeenCalledOnce();
  });
});

describe("a pick that fails", () => {
  it("marks a missing folder: the tab shows the missing glyph", async () => {
    h.open.mockResolvedValue(false);
    h.validate.mockRejectedValue({ kind: "notARepo", message: "gone" });
    const { openTab } = setup();
    await expect(openTab(A, { via: "tab" })).resolves.toBe("missing");
    // The tab shows the missing glyph.
    expect(screen.getByTitle(MISSING_FOLDER)).toBeTruthy();
    expect(busy(A)).toBeNull();
    // The route already toasted; the strip adds nothing.
    expect(toast).not.toHaveBeenCalled();
    expect(toastComposedError).not.toHaveBeenCalled();
    // A pick that lands clears the mark.
    h.open.mockImplementation(async (path) => {
      useUiStore.setState({ repoPath: path, repoName: "alpha", view: "repo" });
      return true;
    });
    await expect(openTab(A, { via: "tab" })).resolves.toBe("opened");
    expect(screen.queryByTitle(MISSING_FOLDER)).toBeNull();
  });

  it("marks a folder that now validates to another root", async () => {
    h.open.mockResolvedValue(false);
    h.validate.mockResolvedValue({ root: "C:\\repos", name: "repos" });
    const { openTab } = setup();
    await expect(openTab(A, { via: "tab" })).resolves.toBe("missing");
    expect(screen.getByTitle(MISSING_FOLDER)).toBeTruthy();
  });

  it("leaves a folder git can't read unmarked", async () => {
    h.open.mockResolvedValue(false);
    h.validate.mockRejectedValue({ kind: "git", message: "fatal", code: 128 });
    const { openTab } = setup();
    await expect(openTab(A, { via: "tab" })).resolves.toBe("failed");
    expect(screen.queryByTitle(MISSING_FOLDER)).toBeNull();
  });

  it("writes no mark for a tab closed while its pick ran", async () => {
    const gate = deferred<boolean>();
    h.open.mockImplementation(() => gate.promise);
    h.validate.mockRejectedValue({ kind: "notARepo", message: "gone" });
    const { openTab } = setup();
    const pick = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(h.open).toHaveBeenCalledOnce());
    setTabs([B]);
    gate.resolve(false);
    await expect(pick).resolves.toBe("missing");
    // A is back in the list the hook reads, so a stored mark would show.
    setTabs([A, B]);
    expect(screen.getByTestId(A.identity)).toBeTruthy();
    expect(screen.queryByTitle(MISSING_FOLDER)).toBeNull();
  });

  it("a late diagnosis writes no mark once a newer pick of the tab opened it", async () => {
    h.open.mockResolvedValueOnce(false);
    const held: { reject: (e: unknown) => void } = { reject: () => undefined };
    h.validate.mockImplementationOnce(
      () =>
        new Promise<RepoInfo>((_, reject) => {
          held.reject = reject;
        }),
    );
    const { openTab } = setup();
    const first = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(h.validate).toHaveBeenCalledOnce());
    await expect(openTab(A, { via: "tab" })).resolves.toBe("opened");
    held.reject({ kind: "notARepo", message: "gone" });
    await expect(first).resolves.toBe("superseded");
    expect(screen.queryByTitle(MISSING_FOLDER)).toBeNull();
  });

  it("a late diagnosis still marks when the newer pick was superseded before any outcome", async () => {
    h.open.mockResolvedValueOnce(false);
    const held: { reject: (e: unknown) => void } = { reject: () => undefined };
    h.validate.mockImplementationOnce(
      () =>
        new Promise<RepoInfo>((_, reject) => {
          held.reject = reject;
        }),
    );
    const gate = deferred<boolean>();
    const { openTab } = setup();
    const first = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(h.validate).toHaveBeenCalledOnce());
    h.open.mockImplementationOnce(() => gate.promise);
    const second = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(h.open).toHaveBeenCalledTimes(2));
    claimRepoOpen();
    gate.resolve(false);
    await expect(second).resolves.toBe("superseded");
    held.reject({ kind: "notARepo", message: "gone" });
    await expect(first).resolves.toBe("missing");
    await vi.waitFor(() =>
      expect(screen.getByTitle(MISSING_FOLDER)).toBeTruthy(),
    );
  });

  it("a row pick of another folder that lands leaves the tab's missing mark", async () => {
    h.open.mockResolvedValueOnce(false);
    h.validate.mockRejectedValue({ kind: "notARepo", message: "gone" });
    h.add.mockResolvedValue(A);
    const { openTab, openInNewTab } = setup();
    await expect(openTab(A, { via: "tab" })).resolves.toBe("missing");
    expect(screen.getByTitle(MISSING_FOLDER)).toBeTruthy();
    await expect(
      openInNewTab({ path: "C:\\wt\\alpha-fix", name: "alpha-fix" }),
    ).resolves.toBe(true);
    expect(openedPaths()).toEqual([A.path, "C:\\wt\\alpha-fix"]);
    expect(screen.getByTitle(MISSING_FOLDER)).toBeTruthy();
  });

  /** A first pick of A whose route fails and whose diagnosis is held. */
  function heldDiagnosis() {
    h.open.mockResolvedValueOnce(false);
    const held: { reject: (e: unknown) => void } = { reject: () => undefined };
    h.validate.mockImplementationOnce(
      () =>
        new Promise<RepoInfo>((_, reject) => {
          held.reject = reject;
        }),
    );
    return held;
  }

  it("a late diagnosis still marks when only a linked-row pick of the tab opened meanwhile", async () => {
    h.add.mockResolvedValue(A);
    const held = heldDiagnosis();
    const { openTab, openInNewTab } = setup();
    const first = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(h.validate).toHaveBeenCalledOnce());
    await expect(
      openInNewTab({ path: "C:\\wt\\alpha-fix", name: "alpha-fix" }),
    ).resolves.toBe(true);
    held.reject({ kind: "notARepo", message: "gone" });
    await expect(first).resolves.toBe("missing");
    await vi.waitFor(() =>
      expect(screen.getByTitle(MISSING_FOLDER)).toBeTruthy(),
    );
  });

  it("marks the same when the diagnosis answers before the linked-row pick opens", async () => {
    h.add.mockResolvedValue(A);
    const gate = heldRoute();
    const held = heldDiagnosis();
    const { openTab, openInNewTab } = setup();
    const first = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(h.validate).toHaveBeenCalledOnce());
    const row = openInNewTab({ path: "C:\\wt\\alpha-fix", name: "alpha-fix" });
    await vi.waitFor(() => expect(h.open).toHaveBeenCalledTimes(2));
    held.reject({ kind: "notARepo", message: "gone" });
    await expect(first).resolves.toBe("missing");
    gate.resolve();
    await expect(row).resolves.toBe(true);
    await vi.waitFor(() =>
      expect(screen.getByTitle(MISSING_FOLDER)).toBeTruthy(),
    );
  });
});

describe("a row pick while a pick of its repository is opening", () => {
  const W = "C:\\wt\\alpha-fix";

  it("goes on for another row: the route opens it and the tab pick is superseded", async () => {
    const gate = deferred<void>();
    h.open.mockImplementationOnce(async (_path, _source, stillCurrent) => {
      await gate.promise;
      return stillCurrent?.() !== false;
    });
    h.add.mockResolvedValue(A);
    const { openTab, openInNewTab } = setup();
    const tabPick = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(busy(A)).toBe("true"));
    await expect(openInNewTab({ path: W, name: "alpha-fix" })).resolves.toBe(
      true,
    );
    gate.resolve();
    await expect(tabPick).resolves.toBe("superseded");
    expect(openedPaths()).toEqual([A.path, W]);
    expect(useUiStore.getState().repoPath).toBe(W);
  });

  it("ignores the same row picked again while it is opening", async () => {
    const gate = heldRoute();
    h.add.mockResolvedValue(A);
    const { openInNewTab } = setup();
    const first = openInNewTab({ path: W, name: "alpha-fix" });
    await vi.waitFor(() => expect(h.open).toHaveBeenCalledOnce());
    await expect(openInNewTab({ path: W, name: "alpha-fix" })).resolves.toBe(
      false,
    );
    gate.resolve();
    await expect(first).resolves.toBe(true);
    expect(openedPaths()).toEqual([W]);
  });

  it("goes on for the same row picked with preferMain, and ignores it picked plainly again", async () => {
    const gate = heldRoute();
    h.add.mockResolvedValue(A);
    const { openInNewTab } = setup();
    const first = openInNewTab({ path: W, name: "alpha-fix" });
    await vi.waitFor(() => expect(h.open).toHaveBeenCalledOnce());
    await expect(openInNewTab({ path: W, name: "alpha-fix" })).resolves.toBe(
      false,
    );
    expect(h.open).toHaveBeenCalledOnce();
    const main = openInNewTab(
      { path: W, name: "alpha-fix" },
      { preferMain: true },
    );
    await vi.waitFor(() => expect(h.open).toHaveBeenCalledTimes(2));
    expect(h.open.mock.calls[1]?.[0]).toBe(W);
    expect(h.open.mock.calls[1]?.[3]).toEqual({
      preferMain: true,
      tab: "pick",
    });
    gate.resolve();
    await expect(main).resolves.toBe(true);
    await expect(first).resolves.toBe(false);
  });

  it("ignores a tab press on the tab whose row pick is opening", async () => {
    const gate = heldRoute();
    h.add.mockResolvedValue(A);
    const { openTab, openInNewTab } = setup();
    const first = openInNewTab({ path: W, name: "alpha-fix" });
    await vi.waitFor(() => expect(h.open).toHaveBeenCalledOnce());
    await expect(openTab(A, { via: "tab" })).resolves.toBe("noop");
    gate.resolve();
    await expect(first).resolves.toBe(true);
    expect(openedPaths()).toEqual([W]);
  });
});

describe("the landing phase", () => {
  it("keeps the tab busy until LANDING_GRACE_MS while its landing is unseen, then a press opens it again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.open.mockResolvedValue(true);
    const { openTab } = setup();
    await act(async () => {
      await expect(openTab(B, { via: "tab" })).resolves.toBe("opened");
    });
    expect(busy(B)).toBe("true");
    await act(() => vi.advanceTimersByTimeAsync(LANDING_GRACE_MS - 1));
    expect(busy(B)).toBe("true");
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(busy(B)).toBeNull();
    await act(async () => {
      await expect(openTab(B, { via: "tab" })).resolves.toBe("opened");
    });
    expect(openedPaths()).toEqual([B.path, B.path]);
  });

  it("clears the busy mark when the landing arrives through the store before the bound", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.open.mockResolvedValue(true);
    const { openTab } = setup();
    await act(async () => {
      await expect(openTab(B, { via: "tab" })).resolves.toBe("opened");
    });
    expect(busy(B)).toBe("true");
    act(() => useUiStore.setState({ repoPath: B.path, repoName: "beta" }));
    expect(busy(B)).toBeNull();
  });
});

describe("repo_tab_opened", () => {
  it.each<TabPickVia>(["tab", "overflow", "action"])(
    "a %s pick that lands sends one event with the tab count",
    async (via) => {
      const setItem = vi.spyOn(Storage.prototype, "setItem");
      const { openTab } = setup();
      await expect(openTab(B, { via })).resolves.toBe("opened");
      expect(tabEvents()).toEqual([{ via, tab_count: 2 }]);
      expect(openedPaths()).toEqual([B.path]);
      // Only the route opened anything: no tab was added, nothing persisted.
      expect(h.add).not.toHaveBeenCalled();
      expect(setItem).not.toHaveBeenCalled();
      setItem.mockRestore();
    },
  );

  it("a new_tab pick that lands sends one event", async () => {
    h.add.mockResolvedValue(B);
    const { openInNewTab } = setup();
    await expect(openInNewTab({ path: B.path, name: "beta" })).resolves.toBe(
      true,
    );
    expect(tabEvents()).toEqual([{ via: "new_tab", tab_count: 2 }]);
  });

  it("superseded, failed, returned and no-op picks send none", async () => {
    const gate = deferred<boolean>();
    h.open.mockImplementationOnce(() => gate.promise);
    const { openTab } = setup();
    const superseded = openTab(A, { via: "tab" });
    await vi.waitFor(() => expect(h.open).toHaveBeenCalledOnce());
    claimRepoOpen();
    gate.resolve(false);
    await expect(superseded).resolves.toBe("superseded");
    h.open.mockResolvedValueOnce(false);
    await expect(openTab(A, { via: "tab" })).resolves.toBe("failed");
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "help" });
    await expect(openTab(A, { via: "tab" })).resolves.toBe("returned");
    await expect(openTab(A, { via: "tab" })).resolves.toBe("noop");
    expect(tabEvents()).toEqual([]);
  });

  it("counts a landing applied in a later task once", async () => {
    h.open.mockResolvedValue(true);
    const { openTab } = setup();
    await expect(openTab(B, { via: "action" })).resolves.toBe("opened");
    expect(tabEvents()).toEqual([]);
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        useUiStore.setState({ repoPath: B.path, repoName: "beta" });
        resolve();
      }, 0),
    );
    expect(tabEvents()).toEqual([{ via: "action", tab_count: 2 }]);
    useUiStore.setState({ repoPath: A.path });
    useUiStore.setState({ repoPath: B.path });
    expect(tabEvents()).toHaveLength(1);
  });

  it("an older row pick superseded once its add finishes leaves the newer pick's event", async () => {
    const add = deferred<RepoTabEntry>();
    h.add.mockImplementation(() => add.promise);
    // The route answers ok before the repository changes, as a Settings leave
    // prompt does.
    h.open.mockResolvedValue(true);
    const { openTab, openInNewTab } = setup();
    const older = openInNewTab({
      path: "C:\\wt\\alpha-fix",
      name: "alpha-fix",
    });
    await expect(openTab(B, { via: "tab" })).resolves.toBe("opened");
    add.resolve(A);
    await expect(older).resolves.toBe(false);
    expect(h.open).toHaveBeenCalledOnce();
    useUiStore.setState({ repoPath: B.path, repoName: "beta" });
    expect(tabEvents()).toEqual([{ via: "tab", tab_count: 2 }]);
  });

  it("a return to the current tab ends an earlier pick's watcher once its landing phase passed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "help" });
    // The route answers ok with the repository unchanged.
    h.open.mockResolvedValue(true);
    const { openTab } = setup();
    await act(async () => {
      await expect(openTab(B, { via: "tab" })).resolves.toBe("opened");
    });
    await act(() => vi.advanceTimersByTimeAsync(LANDING_GRACE_MS));
    expect(busy(B)).toBeNull();
    await act(async () => {
      await expect(openTab(A, { via: "tab" })).resolves.toBe("returned");
    });
    expect(useUiStore.getState().view).toBe("repo");
    // Another route opens B.
    act(() => useUiStore.setState({ repoPath: B.path, repoName: "beta" }));
    expect(tabEvents()).toEqual([]);
  });

  it("sends none when the next repository change is another one", async () => {
    h.open.mockResolvedValue(true);
    const { openTab } = setup();
    await openTab(B, { via: "tab" });
    useUiStore.setState({ repoPath: OTHER });
    useUiStore.setState({ repoPath: B.path });
    expect(tabEvents()).toEqual([]);
  });
});

describe("a pick's watcher never outlives the pick", () => {
  /** A pick of B whose landing a Settings prompt cancelled: the route answered
   *  ok, the repository stayed A, and the grace passed. */
  async function cancelledPick() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    h.open.mockResolvedValue(true);
    const { openTab } = setup();
    await act(async () => {
      await expect(openTab(B, { via: "tab" })).resolves.toBe("opened");
    });
    await act(() => vi.advanceTimersByTimeAsync(LANDING_GRACE_MS));
    expect(busy(B)).toBeNull();
    vi.useRealTimers();
  }

  it("Y1a: a later plain open of the pick's repository sends nothing", async () => {
    await cancelledPick();
    claimRepoOpen();
    act(() => useUiStore.setState({ repoPath: B.path, repoName: "beta" }));
    expect(tabEvents()).toEqual([]);
  });

  it("Y1b: a later navigator landing in the pick's repository sends nothing", async () => {
    await cancelledPick();
    act(() =>
      useUiStore
        .getState()
        .openRepoView({ repoPath: B.path, repoName: "beta" }),
    );
    await vi.waitFor(() => expect(useUiStore.getState().repoPath).toBe(B.path));
    expect(tabEvents()).toEqual([]);
  });

  it("Y1b: a later Back landing in the pick's repository sends nothing", async () => {
    await cancelledPick();
    const entries = [
      {
        tab: "changes" as const,
        selection: { selectedFile: null },
        anchor: null,
      },
    ];
    useUiStore.setState({
      repoTab: "changes",
      navHistory: {
        segments: [
          { repoPath: B.path, repoName: "beta", lens: null, entries },
          { repoPath: A.path, repoName: "alpha", lens: null, entries },
        ],
        segment: 1,
        index: 0,
      },
    });
    act(() => useUiStore.getState().goBack());
    await vi.waitFor(() => expect(useUiStore.getState().repoPath).toBe(B.path));
    expect(tabEvents()).toEqual([]);
  });
});

describe("open in new tab", () => {
  it("adds a repository with no tab, then opens it", async () => {
    h.tabs = [A];
    h.add.mockImplementation(async () => {
      h.tabs = [A, B];
      return B;
    });
    const { openInNewTab } = setup();
    await expect(openInNewTab({ path: B.path, name: "beta" })).resolves.toBe(
      true,
    );
    expect(h.add).toHaveBeenCalledExactlyOnceWith({
      path: B.path,
      name: "beta",
    });
    expect(openedPaths()).toEqual([B.path]);
  });

  it("opens the tab a repository already has", async () => {
    h.add.mockResolvedValue(A);
    const { openInNewTab } = setup();
    await expect(
      openInNewTab({ path: "c:/REPOS/alpha", name: "alpha" }),
    ).resolves.toBe(true);
    expect(h.add).toHaveBeenCalledOnce();
    // The route opens the clicked row, in its own spelling.
    expect(openedPaths()).toEqual(["c:/REPOS/alpha"]);
    expect(h.tabs).toEqual([A, B]);
  });

  it("keeps the tab and Help open when Help opened while the open repository's add ran", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    const gate = deferred<RepoTabEntry>();
    h.add.mockImplementation(() => gate.promise);
    const { openInNewTab } = setup();
    const pick = openInNewTab({ path: A.path, name: "alpha" });
    useUiStore.getState().openHelp();
    expect(useUiStore.getState().view).toBe("help");
    gate.resolve(A);
    await expect(pick).resolves.toBe(false);
    expect(h.add).toHaveBeenCalledExactlyOnceWith({
      path: A.path,
      name: "alpha",
    });
    expect(useUiStore.getState().view).toBe("help");
    expect(h.open).not.toHaveBeenCalled();
  });

  it("adds the open repository's tab and opens nothing, claiming nothing", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    h.add.mockResolvedValue(A);
    const { openInNewTab } = setup();
    const elsewhere = claimRepoOpen();
    await expect(openInNewTab({ path: A.path, name: "alpha" })).resolves.toBe(
      false,
    );
    expect(h.add).toHaveBeenCalledOnce();
    expect(h.open).not.toHaveBeenCalled();
    expect(elsewhere()).toBe(true);
  });

  it("an add that rejects toasts once and opens nothing", async () => {
    const error = new Error("store down");
    h.add.mockRejectedValue(error);
    const { openInNewTab } = setup();
    await expect(openInNewTab({ path: B.path, name: "beta" })).resolves.toBe(
      false,
    );
    expect(toastComposedError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Couldn't add beta as a tab",
        errors: [error],
      }),
    );
    expect(h.open).not.toHaveBeenCalled();
  });

  it.each(["saves", "rejects"] as const)(
    "an add that hangs releases after the bound, then %s late opening nothing",
    async (name) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const gate: {
        resolve: (tab: RepoTabEntry) => void;
        reject: (e: unknown) => void;
      } = { resolve: () => undefined, reject: () => undefined };
      h.add.mockImplementation(
        () =>
          new Promise<RepoTabEntry>((resolve, reject) => {
            gate.resolve = resolve;
            gate.reject = reject;
          }),
      );
      const { openInNewTab } = setup();
      let released: boolean | undefined;
      const pick = openInNewTab({ path: B.path, name: "beta" }).then((ok) => {
        released = ok;
        return ok;
      });
      await vi.advanceTimersByTimeAsync(ADD_TAB_HOLD_BOUND_MS - 1);
      expect(released).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pick).resolves.toBe(false);
      expect(toast).toHaveBeenCalledExactlyOnceWith(stillAddingNotice("beta"));
      if (name === "saves") gate.resolve(B);
      else gate.reject(new Error("no"));
      await vi.advanceTimersByTimeAsync(10);
      expect(h.open).not.toHaveBeenCalled();
      expect(toastComposedError).toHaveBeenCalledTimes(
        name === "rejects" ? 1 : 0,
      );
    },
  );
});

describe("open in new tab from an un-kept repository keeps it first", () => {
  const C: RepoTabEntry = {
    identity: "id-c",
    path: "C:\\repos\\charlie",
    name: "charlie",
  };
  const KEPT: RepoTabEntry = { identity: "id-o", path: OTHER, name: "other" };
  const added = () => h.add.mock.calls.map(([repo]) => repo);
  /** An add that lists the repository it was asked for. */
  const listingAdd = (repo: { path: string }) => {
    const tab = [KEPT, A, B, C].find((t) => fold(t.path) === fold(repo.path));
    if (!tab) throw new Error(`no tab for ${repo.path}`);
    if (!h.tabs.includes(tab)) h.tabs = [...h.tabs, tab];
    return Promise.resolve(tab);
  };

  beforeEach(() => {
    useUiStore.setState({ repoPath: OTHER, repoName: "other", view: "repo" });
    h.add.mockImplementation(listingAdd);
  });

  it("R9: keeps the open repository, then adds and opens the pick", async () => {
    const { openInNewTab } = setup();
    await expect(openInNewTab({ path: C.path, name: "charlie" })).resolves.toBe(
      true,
    );
    expect(added()).toEqual([
      { path: OTHER, name: "other" },
      { path: C.path, name: "charlie" },
    ]);
    expect(h.tabs).toEqual([A, B, KEPT, C]);
    expect(openedPaths()).toEqual([C.path]);
    expect(h.open.mock.calls[0]?.[3]).toEqual({
      preferMain: false,
      tab: "pick",
    });
    expect(tabEvents()).toEqual([{ via: "new_tab", tab_count: 4 }]);
  });

  it("R9: keeps nothing when the open repository already has a tab", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha" });
    const { openInNewTab } = setup();
    await expect(openInNewTab({ path: C.path, name: "charlie" })).resolves.toBe(
      true,
    );
    expect(added()).toEqual([{ path: C.path, name: "charlie" }]);
  });

  it("R9: keeps nothing when the open repository's tab is found by its identity", async () => {
    useUiStore.setState({ repoPath: "C:\\wt\\alpha-fix", repoName: "fix" });
    h.strict.mockImplementation(async (path) => {
      h.peek.mockImplementation((p) => (p === path ? A.identity : undefined));
      return A.identity;
    });
    const { openInNewTab } = setup();
    await expect(openInNewTab({ path: C.path, name: "charlie" })).resolves.toBe(
      true,
    );
    expect(added()).toEqual([{ path: C.path, name: "charlie" }]);
  });

  it("Y2: a press superseded during the open repository's identity read still keeps it and opens nothing", async () => {
    const read = deferred<string>();
    h.strict.mockImplementation((path) =>
      fold(path) === fold(OTHER) ? read.promise : Promise.resolve(path),
    );
    const { openInNewTab } = setup();
    const pick = openInNewTab({ path: C.path, name: "charlie" });
    await vi.waitFor(() => expect(h.strict).toHaveBeenCalledWith(OTHER));
    claimRepoOpen();
    read.resolve("id-o");
    await expect(pick).resolves.toBe(false);
    expect(added()).toEqual([
      { path: OTHER, name: "other" },
      { path: C.path, name: "charlie" },
    ]);
    expect(h.open).not.toHaveBeenCalled();
  });

  it("Q3: an older reservation claiming during the identity read leaves the press its keep and its open", async () => {
    const older = reserveRepoOpen();
    const read = deferred<string>();
    h.strict.mockImplementation((path) =>
      fold(path) === fold(OTHER) ? read.promise : Promise.resolve(path),
    );
    const { openInNewTab } = setup();
    const pick = openInNewTab({ path: C.path, name: "charlie" });
    await vi.waitFor(() => expect(h.strict).toHaveBeenCalledWith(OTHER));
    expect(older()).not.toBeNull();
    read.resolve("id-o");
    await expect(pick).resolves.toBe(true);
    expect(added()).toEqual([
      { path: OTHER, name: "other" },
      { path: C.path, name: "charlie" },
    ]);
    expect(h.tabs).toEqual([A, B, KEPT, C]);
    expect(openedPaths()).toEqual([C.path]);
  });

  it("Q2: an identity read that outlasts the bound holds the press no longer, and keeps once it answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const read = deferred<string>();
    h.strict.mockImplementation((path) =>
      fold(path) === fold(OTHER) ? read.promise : Promise.resolve(path),
    );
    const { openInNewTab } = setup();
    const pick = openInNewTab({ path: B.path, name: "beta" });
    await vi.advanceTimersByTimeAsync(ADD_TAB_HOLD_BOUND_MS - 1);
    expect(added()).toEqual([]);
    expect(h.open).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pick).resolves.toBe(true);
    expect(toast).toHaveBeenCalledExactlyOnceWith(stillAddingNotice("other"));
    expect(openedPaths()).toEqual([B.path]);
    read.resolve("id-o");
    await vi.advanceTimersByTimeAsync(10);
    expect(added()).toEqual([
      { path: B.path, name: "beta" },
      { path: OTHER, name: "other" },
    ]);
    expect(h.tabs).toEqual([A, B, KEPT]);
    expect(openedPaths()).toEqual([B.path]);
  });

  it("R10: a keep that fails toasts once and the pick still opens", async () => {
    const error = new Error("store down");
    h.add.mockImplementation((repo) =>
      repo.path === OTHER ? Promise.reject(error) : listingAdd(repo),
    );
    const { openInNewTab } = setup();
    await expect(openInNewTab({ path: C.path, name: "charlie" })).resolves.toBe(
      true,
    );
    expect(toastComposedError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Couldn't add other as a tab",
        errors: [error],
      }),
    );
    expect(openedPaths()).toEqual([C.path]);
  });

  it("R11: a keep that runs late holds the pick for the bound, then the pick still opens", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const keep = deferred<RepoTabEntry>();
    h.add.mockImplementation((repo) =>
      repo.path === OTHER ? keep.promise : listingAdd(repo),
    );
    const { openInNewTab } = setup();
    const pick = openInNewTab({ path: C.path, name: "charlie" });
    await vi.advanceTimersByTimeAsync(ADD_TAB_HOLD_BOUND_MS - 1);
    expect(added()).toEqual([{ path: OTHER, name: "other" }]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pick).resolves.toBe(true);
    expect(toast).toHaveBeenCalledExactlyOnceWith(stillAddingNotice("other"));
    expect(openedPaths()).toEqual([C.path]);
    keep.resolve(KEPT);
    await vi.advanceTimersByTimeAsync(10);
    expect(openedPaths()).toEqual([C.path]);
  });

  it("V1: an identity read answering just inside the bound leaves its add only what remains of it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const read = deferred<string>();
    const keep = deferred<RepoTabEntry>();
    h.strict.mockImplementation((path) =>
      fold(path) === fold(OTHER) ? read.promise : Promise.resolve(path),
    );
    h.add.mockImplementation((repo) =>
      repo.path === OTHER ? keep.promise : listingAdd(repo),
    );
    const { openInNewTab } = setup();
    const pick = openInNewTab({ path: C.path, name: "charlie" });
    await vi.advanceTimersByTimeAsync(ADD_TAB_HOLD_BOUND_MS - 100);
    expect(added()).toEqual([]);
    read.resolve("id-o");
    await vi.advanceTimersByTimeAsync(99);
    expect(added()).toEqual([{ path: OTHER, name: "other" }]);
    expect(h.open).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(openedPaths()).toEqual([C.path]);
    await expect(pick).resolves.toBe(true);
    expect(toast).toHaveBeenCalledExactlyOnceWith(stillAddingNotice("other"));
    keep.resolve(KEPT);
    await vi.advanceTimersByTimeAsync(10);
    expect(openedPaths()).toEqual([C.path]);
  });

  it("R11b: a pick that already has a tab still keeps the open repository first", async () => {
    const { openInNewTab } = setup();
    await expect(openInNewTab({ path: B.path, name: "beta" })).resolves.toBe(
      true,
    );
    expect(added()).toEqual([
      { path: OTHER, name: "other" },
      { path: B.path, name: "beta" },
    ]);
    expect(openedPaths()).toEqual([B.path]);
  });

  it("R12: a pick of the open repository adds it once and toasts nothing", async () => {
    const { openInNewTab } = setup();
    await expect(openInNewTab({ path: OTHER, name: "other" })).resolves.toBe(
      false,
    );
    expect(added()).toEqual([{ path: OTHER, name: "other" }]);
    expect(toast).not.toHaveBeenCalled();
    expect(toastComposedError).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
  });
});

describe("a press on the current folder (AC-C)", () => {
  it("R13 row 2: with a pick pending and its reservation retired, it is superseded and the pending pick stays busy", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    const gate = heldRoute();
    const { openTab } = setup();
    const press = {
      reservation: reserveRepoOpen(),
      watermark: repoOpenWatermark(),
    };
    const pickB = openTab(B, { via: "tab" });
    await vi.waitFor(() => expect(busy(B)).toBe("true"));
    await expect(
      openTab(A, { via: "new_tab", ...press, row: A.path }),
    ).resolves.toBe("superseded");
    expect(busy(B)).toBe("true");
    gate.resolve();
    await expect(pickB).resolves.toBe("opened");
  });

  it("R13 row 4: on the repository view, moved but still claimable, it does nothing", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    h.open.mockResolvedValue(false);
    const { openTab } = setup();
    const older = {
      reservation: reserveRepoOpen(),
      watermark: repoOpenWatermark(),
    };
    const later = {
      reservation: reserveRepoOpen(),
      watermark: repoOpenWatermark(),
    };
    await expect(
      openTab(B, { via: "new_tab", ...older, row: B.path }),
    ).resolves.toBe("failed");
    const olderClaim = h.open.mock.calls[0]?.[2];
    expect(olderClaim?.()).toBe(true);
    await expect(
      openTab(A, { via: "new_tab", ...later, row: A.path }),
    ).resolves.toBe("noop");
    // The press claimed its place, retiring the older pick's claim.
    expect(olderClaim?.()).toBe(false);
  });

  it("R13 row 5: on the repository view, moved and retired, it is superseded", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    const { openTab } = setup();
    const press = {
      reservation: reserveRepoOpen(),
      watermark: repoOpenWatermark(),
    };
    claimRepoOpen();
    await expect(
      openTab(A, { via: "new_tab", ...press, row: A.path }),
    ).resolves.toBe("superseded");
  });

  it("R14: a stale press after the grace is superseded and keeps the newer pick's event", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    // The route answers ok with the repository unchanged, as a Settings leave
    // prompt does.
    h.open.mockResolvedValue(true);
    const { openTab } = setup();
    const stale = {
      reservation: reserveRepoOpen(),
      watermark: repoOpenWatermark(),
    };
    await act(async () => {
      await expect(openTab(B, { via: "tab" })).resolves.toBe("opened");
    });
    await act(() => vi.advanceTimersByTimeAsync(LANDING_GRACE_MS));
    expect(busy(B)).toBeNull();
    await expect(
      openTab(A, { via: "new_tab", ...stale, row: A.path }),
    ).resolves.toBe("superseded");
    act(() => useUiStore.setState({ repoPath: B.path, repoName: "beta" }));
    expect(tabEvents()).toEqual([{ via: "tab", tab_count: 2 }]);
  });

  it("R14: a press inside the previous pick's landing phase keeps its event", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    h.open.mockResolvedValue(true);
    const { openTab } = setup();
    await act(async () => {
      await expect(openTab(B, { via: "tab" })).resolves.toBe("opened");
    });
    expect(busy(B)).toBe("true");
    await expect(openTab(A, { via: "tab" })).resolves.toBe("noop");
    act(() => useUiStore.setState({ repoPath: B.path, repoName: "beta" }));
    expect(tabEvents()).toEqual([{ via: "tab", tab_count: 2 }]);
  });

  it("R16: a pick whose landing never applied sends nothing when another tabbed repository lands", async () => {
    useUiStore.setState({ repoPath: A.path, repoName: "alpha", view: "repo" });
    h.open.mockResolvedValue(true);
    const { openTab } = setup();
    await act(async () => {
      await expect(openTab(B, { via: "tab" })).resolves.toBe("opened");
    });
    expect(busy(B)).toBe("true");
    // A plain open re-points A's tab to C and lands there.
    const C: RepoTabEntry = {
      identity: "id-c",
      path: "C:\\repos\\charlie",
      name: "charlie",
    };
    setTabs([C, B]);
    act(() => useUiStore.setState({ repoPath: C.path, repoName: "charlie" }));
    expect(tabEvents()).toEqual([]);
  });
});

describe("tab commands", () => {
  it("keeps the open repository as a tab with the path and name read at the press", async () => {
    useUiStore.setState({ repoPath: OTHER, repoName: "other", view: "repo" });
    const kept: RepoTabEntry = { identity: "id-o", path: OTHER, name: "other" };
    const gate = deferred<RepoTabEntry>();
    h.add.mockImplementation(() => gate.promise);
    const { commands } = setup();
    const keep = commands.keepOpenRepo();
    useUiStore.setState({ repoPath: A.path, repoName: "alpha" });
    gate.resolve(kept);
    await expect(keep).resolves.toBe(kept);
    expect(h.add).toHaveBeenCalledExactlyOnceWith({
      path: OTHER,
      name: "other",
    });
    expect(h.open).not.toHaveBeenCalled();
  });

  it("keeps nothing with no repository open", async () => {
    const { commands } = setup();
    await expect(commands.keepOpenRepo()).resolves.toBeNull();
    expect(h.add).not.toHaveBeenCalled();
  });
});
