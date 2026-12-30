// The repository screen under the user guide: hidden with everything typed in it, however
// long the read, its shortcuts, popups, effects and pollers standing down, and mounted
// anew for every other way in.
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePanelActive } from "@/components/panel-portal";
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
  /** The pollers and sweeps running now, each with its repository. */
  watching: new Set<string>(),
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
  useEffect(() => {
    const entry = `${name} ${repo}`;
    seen.watching.add(entry);
    return () => {
      seen.watching.delete(entry);
    };
  }, [name, repo]);
}

/** A thread whose reply box sits below its own read, so the box goes with the read. */
function Thread() {
  const read = useQuery({
    queryKey: ["repo", "/repos/one", "thread"],
    queryFn: () => "Looks good",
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
  return null;
}

function Screen({ stay }: { stay: number }) {
  const [instance] = useState(() => ++seen.mounts);
  const repoPath = useUiStore((s) => s.repoPath);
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
  seen.watching.clear();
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

  it("keeps a reply typed below a read of its own", async () => {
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
    render(<Host />);
    expect([...seen.watching].sort()).toEqual(all);
    act(() => ui().openHelp());
    expect([...seen.watching]).toEqual([]);
    act(() => ui().closeHelp());
    expect([...seen.watching].sort()).toEqual(all);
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
    // Inside the hidden subtree, so CSS alone conceals it, before any cleanup runs.
    expect(list.closest("[data-panel-portal]")).not.toBe(null);
    act(() => ui().openHelp());
    expect(list).not.toBeVisible();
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
