// The repository screen under the user guide: hidden with everything typed in it, however
// long the read, its shortcuts, popups, effects and pollers standing down, and mounted
// anew for every other way in.
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  useQuery,
} from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  usePanelActive,
  usePanelPortalContainer,
} from "@/components/panel-portal";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  KeptRepositoryView,
  type KeptScreen,
  nextKeptScreen,
} from "@/features/repository/KeptRepositoryView";
import { TabPanel } from "@/features/repository/TabPanel";
import { useHotkeyAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { type AppView, useUiStore } from "@/lib/stores/ui";

const seen = vi.hoisted(() => ({
  mounts: 0,
  /** Each effect run and cleanup, with the repository its render held. */
  effects: [] as string[],
  toggles: 0,
  innerActive: true,
  /** Where a popup opened outside the tabs, and one inside them, goes. */
  container: { screen: null, tab: null } as Record<
    "screen" | "tab",
    HTMLElement | null | undefined
  >,
  /** The pollers and sweeps running now: name, repository and which mount of it. */
  watching: [] as { what: string; mount: number }[],
  watchMounts: 0,
  thread: ["repo", "/repos/one", "thread"],
  threadReads: 0,
  threadFails: false,
  threadHangs: false,
  threadAborted: false,
}));

vi.mock("@/features/repository/RepositoryView", () => ({
  RepositoryView: ({ stay }: { stay: number }) => <Screen stay={stay} />,
}));
vi.mock("@/features/repository/usePrNotifications", () => ({
  usePrNotifications: (repo: string) => {
    useWatching("pull requests", repo);
    useQuery({ queryKey: ["repo", repo, "pr-poll"], queryFn: () => [1] });
  },
}));
vi.mock("@/features/actions/useRunNotifications", () => ({
  useRunNotifications: (repo: string) => useWatching("runs", repo),
}));
vi.mock("@/features/pulls/useWatchPrHeads", () => ({
  useWatchPrHeads: (repo: string) => useWatching("branch tips", repo),
}));
vi.mock("@/features/pulls/useCleanupResolveWorktrees", () => ({
  useCleanupResolveWorktrees: (repo: string) => useWatching("sweep", repo),
}));
vi.mock("@/features/repository/useRepoVisibilityProbe", () => ({
  useRepoVisibilityProbe: (repo: string) => useWatching("visibility", repo),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/api")>();
  const { DEFAULT_SETTINGS } = await import("@/lib/settings/heal");
  return { ...actual, loadSettings: vi.fn(async () => DEFAULT_SETTINGS) };
});
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: undefined }),
}));

function useWatching(name: string, repo: string) {
  const [mount] = useState(() => ++seen.watchMounts);
  useEffect(() => {
    const entry = { what: `${name} ${repo}`, mount };
    seen.watching.push(entry);
    return () => {
      seen.watching.splice(seen.watching.indexOf(entry), 1);
    };
  }, [name, repo, mount]);
}

/** A thread whose reply box sits below its own read, so the box goes with the read. */
function Thread() {
  const read = useQuery({
    queryKey: seen.thread,
    queryFn: (context) => {
      seen.threadReads += 1;
      if (seen.threadFails) throw new Error("no answer");
      if (seen.threadHangs)
        return new Promise<string>((_, reject) => {
          context.signal.addEventListener("abort", () => {
            seen.threadAborted = true;
            reject(new Error("stopped"));
          });
        });
      return "Looks good";
    },
    retry: 3,
    retryDelay: 1000,
    staleTime: Number.POSITIVE_INFINITY,
  });
  useQuery({
    queryKey: ["repo", "/repos/one", "tip-ahead"],
    queryFn: () => true,
    gcTime: 0,
  });
  if (read.data === undefined) return <p>Loading the thread</p>;
  return <textarea aria-label="Reply" />;
}

/** Stands inside an open tab, as every detail view does. */
function InnerPanel() {
  seen.innerActive = usePanelActive();
  seen.container.tab = usePanelPortalContainer();
  return null;
}

function Screen({ stay }: { stay: number }) {
  const [instance] = useState(() => ++seen.mounts);
  const repoPath = useUiStore((s) => s.repoPath);
  seen.container.screen = usePanelPortalContainer();
  useEffect(() => {
    seen.effects.push(`run ${repoPath}`);
    return () => {
      seen.effects.push(`stop ${repoPath}`);
    };
  }, [repoPath]);
  useHotkeyAction("toggle-sidebar", () => {
    seen.toggles += 1;
  });
  return (
    <div data-testid="repo" data-instance={instance} data-stay={stay}>
      <textarea aria-label="Comment" />
      <Popover>
        <PopoverTrigger>Branches</PopoverTrigger>
        <PopoverContent>Branch list</PopoverContent>
      </Popover>
      <TabPanel active>
        <InnerPanel />
        <Thread />
      </TabPanel>
    </div>
  );
}

function Shell() {
  useHotkeysListener();
  const openHelp = useUiStore((s) => s.openHelp);
  useHotkeyAction("show-help", openHelp);
  return <KeptRepositoryView />;
}

let client: QueryClient;
const Host = () => (
  <QueryClientProvider client={client}>
    <Shell />
  </QueryClientProvider>
);

const ui = () => useUiStore.getState();
const at = (view: AppView) =>
  act(() => {
    useUiStore.setState((s) => ({
      view,
      previousView: s.view === "repo" ? "repo" : s.previousView,
    }));
  });
/** What every landing on another repository sets, in one update. */
const landOn = (repoPath: string) =>
  act(() => {
    useUiStore.setState((s) => ({
      view: "repo",
      previousView: "repo",
      repoPath,
      repoVisit: s.repoVisit + 1,
    }));
  });
const comment = () => screen.getByLabelText("Comment");
const instance = () => screen.getByTestId("repo").dataset.instance;
const stay = () => screen.getByTestId("repo").dataset.stay;

beforeEach(() => {
  seen.mounts = 0;
  seen.effects = [];
  seen.toggles = 0;
  seen.innerActive = true;
  seen.watching = [];
  seen.watchMounts = 0;
  seen.thread = ["repo", "/repos/one", "thread"];
  seen.threadReads = 0;
  seen.threadFails = false;
  seen.threadHangs = false;
  seen.threadAborted = false;
  client = new QueryClient();
  useUiStore.setState({
    ...useUiStore.getInitialState(),
    view: "repo",
    previousView: "repo",
    repoPath: "/repos/one",
    repoVisit: 4,
  });
});

afterEach(() => {
  vi.useRealTimers();
  client.clear();
});

describe("a guide left open past the cache's five minutes", () => {
  const SIX_MINUTES = 6 * 60_000;

  // An agent session's panel reads its own worktree, under keys that name no repository.
  it.each([
    ["of the open repository", ["repo", "/repos/one", "thread"]],
    ["of another folder", ["agent-panel", "status", "/worktrees/session"]],
  ])("keeps a reply typed below a read %s", async (_, key) => {
    seen.thread = key;
    const user = userEvent.setup();
    render(<Host />);
    await user.type(await screen.findByLabelText("Reply"), "one more thing");
    vi.useFakeTimers();
    act(() => ui().openHelp());
    act(() => vi.advanceTimersByTime(SIX_MINUTES));
    act(() => ui().closeHelp());
    expect(screen.getByLabelText("Reply")).toHaveValue("one more thing");
    expect(screen.queryByText("Loading the thread")).toBe(null);
  });

  it("reads nothing meanwhile, and what went stale once on the way back", async () => {
    render(<Host />);
    await screen.findByLabelText("Reply");
    act(() => ui().openHelp());
    await act(() => client.invalidateQueries({ queryKey: seen.thread }));
    expect(seen.threadReads).toBe(1);
    act(() => ui().closeHelp());
    await waitFor(() => expect(seen.threadReads).toBe(2));
  });

  // What a write does to show its result: the local pull request's strip waits on it.
  it("still takes a refetch that asks for reads nobody observes", async () => {
    render(<Host />);
    await screen.findByLabelText("Reply");
    act(() => ui().openHelp());
    await act(() =>
      client.refetchQueries({ queryKey: seen.thread, type: "all" }),
    );
    expect(seen.threadReads).toBe(2);
  });

  it("stops a read still running that can be stopped, and keeps what it had", async () => {
    render(<Host />);
    await screen.findByLabelText("Reply");
    seen.threadHangs = true;
    act(() => {
      void client.refetchQueries({ queryKey: seen.thread });
    });
    await waitFor(() => expect(seen.threadReads).toBe(2));
    expect(seen.threadAborted).toBe(false);
    act(() => ui().openHelp());
    await waitFor(() => expect(seen.threadAborted).toBe(true));
    expect(client.getQueryData(seen.thread)).toBe("Looks good");
  });

  it("puts each read's own time back once the guide closes", async () => {
    render(<Host />);
    await screen.findByLabelText("Reply");
    const thread = client.getQueryCache().find({ queryKey: seen.thread });
    const own = thread?.gcTime;
    act(() => ui().openHelp());
    expect(thread?.gcTime).toBe(Number.POSITIVE_INFINITY);
    act(() => ui().closeHelp());
    expect(thread?.gcTime).toBe(own);
    // Unless a reader that joined meanwhile, and is still there, asked for longer.
    act(() => ui().openHelp());
    const longer = 30 * 60_000;
    const leave = new QueryObserver(client, {
      queryKey: seen.thread,
      enabled: false,
      gcTime: longer,
    }).subscribe(() => undefined);
    at("settings");
    expect(thread?.gcTime).toBe(longer);
    leave();
  });

  it("ends the retries of a read that was failing, and reads it on the way back", async () => {
    render(<Host />);
    await screen.findByLabelText("Reply");
    vi.useFakeTimers();
    seen.threadFails = true;
    await act(async () => {
      void client.refetchQueries({ queryKey: seen.thread });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(seen.threadReads).toBe(2);
    act(() => ui().openHelp());
    await act(() => vi.advanceTimersByTimeAsync(SIX_MINUTES));
    expect(seen.threadReads).toBe(2);
    seen.threadFails = false;
    act(() => ui().closeHelp());
    expect(screen.getByLabelText("Reply")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(seen.threadReads).toBe(3);
  });

  it("lets go of the pull request poll, which must not prime from an old answer", async () => {
    render(<Host />);
    const poll = ["repo", "/repos/one", "pr-poll"];
    await waitFor(() => expect(client.getQueryData(poll)).toEqual([1]));
    vi.useFakeTimers();
    act(() => ui().openHelp());
    act(() => vi.advanceTimersByTime(SIX_MINUTES));
    expect(client.getQueryData(poll)).toBe(undefined);
  });

  it("lets go of a read that asks to go with its last reader", async () => {
    render(<Host />);
    const tip = ["repo", "/repos/one", "tip-ahead"];
    await waitFor(() => expect(client.getQueryData(tip)).toBe(true));
    vi.useFakeTimers();
    act(() => ui().openHelp());
    act(() => vi.advanceTimersByTime(1));
    expect(client.getQueryData(tip)).toBe(undefined);
  });

  it("lets go of what it held once the screen is left for good", async () => {
    render(<Host />);
    await screen.findByLabelText("Reply");
    vi.useFakeTimers();
    act(() => ui().openHelp());
    at("settings");
    act(() => vi.advanceTimersByTime(SIX_MINUTES));
    expect(client.getQueryCache().getAll()).toEqual([]);
  });
});

describe("the user guide over the repository screen", () => {
  it("stops every poller and sweep, and starts each anew on the way back", () => {
    const all = [
      "branch tips",
      "pull requests",
      "runs",
      "sweep",
      "visibility",
    ].map((name) => `${name} /repos/one`);
    const running = () => seen.watching.map(({ what }) => what).sort();
    render(<Host />);
    expect(running()).toEqual(all);
    const before = new Set(seen.watching.map(({ mount }) => mount));
    act(() => ui().openHelp());
    expect(running()).toEqual([]);
    act(() => ui().closeHelp());
    expect(running()).toEqual(all);
    // A hide would run the same cleanups and keep each one's baseline.
    expect(seen.watching.filter(({ mount }) => before.has(mount))).toEqual([]);
  });

  it("keeps a half-written comment through F1 and back", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.type(comment(), "half a thought");
    await user.keyboard("{F1}");
    expect(ui().view).toBe("help");
    expect(comment()).not.toBeVisible();
    act(() => ui().closeHelp());
    await waitFor(() => expect(comment()).toBeVisible());
    expect(comment()).toHaveValue("half a thought");
    expect(instance()).toBe("1");
  });

  it("stops the screen's effects and its shortcuts while it is hidden", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.keyboard("{Control>}{Shift>}b{/Shift}{/Control}");
    expect(seen.toggles).toBe(1);
    act(() => ui().openHelp());
    expect(seen.effects).toEqual(["run /repos/one", "stop /repos/one"]);
    await user.keyboard("{Control>}{Shift>}b{/Shift}{/Control}");
    expect(seen.toggles).toBe(1);
    act(() => ui().closeHelp());
    expect(seen.effects.at(-1)).toBe("run /repos/one");
    await user.keyboard("{Control>}{Shift>}b{/Shift}{/Control}");
    expect(seen.toggles).toBe(2);
  });

  it("takes an open popup off the screen with it", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(screen.getByRole("button", { name: "Branches" }));
    const list = await screen.findByText("Branch list");
    await waitFor(() => expect(list).toBeVisible());
    act(() => ui().openHelp());
    expect(list).toBeInTheDocument();
    expect(list).not.toBeVisible();
    // Open again on the way back, as after a switch of tabs.
    act(() => ui().closeHelp());
    await waitFor(() => expect(screen.getByText("Branch list")).toBeVisible());
  });

  // In the panel, a header list opened at <body> would cover the menu of its own rows.
  it("gives a target to what opens inside the tabs, and none to the rest", () => {
    render(<Host />);
    expect(seen.container.tab).toBeInstanceOf(HTMLElement);
    expect(seen.container.screen).toBe(undefined);
  });

  it("tells the open tab's dialogs they are hidden, though their tab stays picked", () => {
    render(<Host />);
    expect(seen.innerActive).toBe(true);
    act(() => ui().openHelp());
    expect(seen.innerActive).toBe(false);
    act(() => ui().closeHelp());
    expect(seen.innerActive).toBe(true);
  });

  it("mounts another repository anew, never showing it the one left behind", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.type(comment(), "for one");
    act(() => ui().openHelp());
    seen.effects = [];
    landOn("/repos/two");
    expect(comment()).toBeVisible();
    expect(comment()).toHaveValue("");
    expect(instance()).toBe("2");
    expect(seen.effects).toEqual(["run /repos/two"]);
  });

  it("counts a new stay for each return, and none for a repository switch", () => {
    render(<Host />);
    landOn("/repos/two");
    expect([instance(), stay()]).toEqual(["1", "0"]);
    act(() => ui().openHelp());
    expect([instance(), stay()]).toEqual(["1", "0"]);
    act(() => ui().closeHelp());
    expect([instance(), stay()]).toEqual(["1", "1"]);
  });
});

it.each<AppView>(["settings", "explore", "mywork", "welcome"])(
  "unmounts the screen for %s, also from the guide",
  (view) => {
    render(<Host />);
    at(view);
    expect(screen.queryByTestId("repo")).toBe(null);
    at("repo");
    expect(instance()).toBe("2");
    at("help");
    at(view);
    expect(screen.queryByTestId("repo")).toBe(null);
  },
);

it("mounts nothing for a guide opened from another screen", () => {
  useUiStore.setState({ view: "settings", previousView: "repo" });
  render(<Host />);
  at("help");
  expect(screen.queryByTestId("repo")).toBe(null);
  expect(seen.mounts).toBe(0);
});

describe("nextKeptScreen", () => {
  const shown: KeptScreen = { key: 3, visit: 5, stay: 1, shown: true };
  const hidden: KeptScreen = { ...shown, shown: false };

  it("gives the same object back when nothing changed", () => {
    expect(nextKeptScreen(shown, "repo", 5)).toBe(shown);
    expect(nextKeptScreen(hidden, "help", 5)).toBe(hidden);
    expect(nextKeptScreen(null, "welcome", 5)).toBe(null);
  });

  it("drops a hidden screen whose repository was left while the guide stayed open", () => {
    expect(nextKeptScreen(hidden, "help", 6)).toBe(null);
  });

  it("names a new instance only for a return to another visit", () => {
    expect(nextKeptScreen(hidden, "repo", 5)).toEqual({ ...shown, stay: 2 });
    expect(nextKeptScreen(hidden, "repo", 6)).toEqual({
      key: 6,
      visit: 6,
      stay: 0,
      shown: true,
    });
    expect(nextKeptScreen(shown, "repo", 6)).toEqual({ ...shown, visit: 6 });
  });
});
