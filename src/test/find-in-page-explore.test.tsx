import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useSyncExternalStore } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ExploreDetail } from "@/features/explore/ExploreDetail";
import { ExploreScreen } from "@/features/explore/ExploreScreen";
import { forgeRepoToSearchRepo } from "@/features/explore/explore-utils";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import type { ForgeSearchRepo } from "@/lib/git/types";
import { dispatchAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// One object per state, so a render never re-derives from a fresh read.
const reads = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  features: {
    data: {
      implemented: {
        repoReadme: true,
        repoStar: false,
        repoForkByName: false,
      },
    },
  },
  search: { data: undefined, isPending: true },
  own: {
    data: {
      repos: [
        {
          fullName: "acme/widgets",
          owner: "acme",
          name: "widgets",
          defaultBranch: "main",
          private: false,
          archived: false,
          fork: false,
          cloneUrl: "https://github.com/acme/widgets.git",
          sshUrl: "git@github.com:acme/widgets.git",
          description: "A unicorn of a widget kit.",
          pushedAt: "2026-01-01T00:00:00Z",
        },
      ],
      ownedNamespaces: [] as string[],
    },
    isPending: false,
    isError: false,
    error: null,
  },
  readme: {
    data: "# Widgets\n\nThe zebra widget renders fast." as string | null,
    isPending: false,
  },
}));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeProviderFeatures: () => reads.features,
  useForgeRepos: () => reads.own,
  useForgeSearchRepos: () => reads.search,
  useRepoReadme: () =>
    useSyncExternalStore(
      (l) => {
        reads.listeners.add(l);
        return () => reads.listeners.delete(l);
      },
      () => reads.readme,
    ),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));
// Windows off, so the native find-key guard never prevents a watched chord.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return false;
  },
}));

// jsdom lays nothing out; the repository list's virtualizer needs a viewport.
const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 } as const;
beforeAll(() => {
  for (const [k, v] of Object.entries(CLIENT_SIZE))
    Object.defineProperty(HTMLElement.prototype, k, {
      configurable: true,
      get: () => v,
    });
});
afterAll(() => {
  for (const k of Object.keys(CLIENT_SIZE))
    Reflect.deleteProperty(HTMLElement.prototype, k);
  expect(unmockedCommands).toEqual([]);
});

function setReadme(readme: typeof reads.readme) {
  reads.readme = readme;
  for (const l of reads.listeners) l();
}

const painted: string[][] = [];
const closeExplore = vi.fn();

function Host() {
  useHotkeysListener();
  return <ExploreScreen />;
}

/** Renders the screen and selects the first repository from the search field. */
async function renderExplore() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(search());
  await user.keyboard("{ArrowDown}");
  await screen.findByRole("button", { name: "Clone" });
  return user;
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const field = () => screen.getByRole("textbox", { name: "Find" });
const search = () =>
  screen.getByRole("combobox", { name: "Search repositories" });
const clone = () => screen.getByRole("button", { name: "Clone" });
const lastPaint = () => painted.at(-1) ?? [];
const openByAction = () =>
  act(() => {
    dispatchAction("find-in-page");
  });

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ closeExplore });
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(highlightsSupported).mockReturnValue(true);
  painted.length = 0;
  setPainterForTests(() => ({
    paint: (all) => painted.push(all.map((r) => r.toString())),
    clear: vi.fn(),
  }));
  setReadme({
    data: "# Widgets\n\nThe zebra widget renders fast.",
    isPending: false,
  });
});

afterEach(() => {
  resetFindStoreForTests();
  setPainterForTests(null);
  closeExplore.mockReset();
});

describe("find in an Explore README", () => {
  it("the row heads the detail column, outside the scroller and the Enter target", async () => {
    await renderExplore();
    openByAction();
    const row = bar()?.parentElement as HTMLElement;
    const pane = row.parentElement as HTMLElement;
    expect(pane.firstElementChild).toBe(row);
    expect(pane).toHaveAttribute("tabindex", "-1");
    expect(row.contains(clone())).toBe(false);
    expect(row.nextElementSibling?.contains(clone())).toBe(true);
    expect(pane.contains(search())).toBe(false);
  });

  it("the chord from the search field opens it, and the README paints", async () => {
    const user = await renderExplore();
    expect(document.activeElement).toBe(search());
    await user.keyboard("{Control>}f{/Control}");
    expect(bar()).not.toBeNull();
    expect(document.activeElement).toBe(field());
    await user.type(field(), "zebra");
    expect(lastPaint()).toEqual(["zebra"]);
  });

  it("the description is not searched", async () => {
    const user = await renderExplore();
    openByAction();
    await user.type(field(), "unicorn");
    expect(lastPaint()).toEqual([]);
    // Control: the same word in the README is found.
    act(() => setReadme({ data: "A unicorn README.", isPending: false }));
    await waitFor(() => expect(lastPaint()).toEqual(["unicorn"]));
  });

  it("Enter in the search field still focuses Clone with the bar open", async () => {
    const user = await renderExplore();
    openByAction();
    await user.click(search());
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(clone());
    expect(bar()).not.toBeNull();
  });

  it("Escape closes the bar, then Explore", async () => {
    const user = await renderExplore();
    openByAction();
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(closeExplore).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(closeExplore).toHaveBeenCalledTimes(1);
  });

  it("a loading README and No README open nothing", async () => {
    setReadme({ data: null, isPending: true });
    const user = await renderExplore();
    openByAction();
    expect(bar()).toBeNull();
    act(() => setReadme({ data: null, isPending: false }));
    screen.getByText("No README.");
    openByAction();
    await user.keyboard("{Control>}f{/Control}");
    expect(bar()).toBeNull();
  });

  it("a new default branch on the same repository is a new document: the bar closes", () => {
    const repo = {
      ...forgeRepoToSearchRepo(reads.own.data.repos[0]),
      defaultBranch: "main",
    };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const detail = (defaultBranch: string) => (
      <QueryClientProvider client={client}>
        <DetailHost repo={{ ...repo, defaultBranch }} />
      </QueryClientProvider>
    );
    const view = render(detail("main"));
    openByAction();
    expect(bar()).not.toBeNull();
    // Control: the same selection re-rendered keeps the bar.
    view.rerender(detail("main"));
    expect(bar()).not.toBeNull();
    view.rerender(detail("trunk"));
    expect(bar()).toBeNull();
  });
});

function DetailHost({ repo }: { repo: ForgeSearchRepo }) {
  useHotkeysListener();
  const detailRef = useRef<HTMLDivElement>(null);
  return (
    <ExploreDetail
      provider="github"
      repo={repo}
      features={
        reads.features.data as unknown as Parameters<
          typeof ExploreDetail
        >[0]["features"]
      }
      ownedNamespaces={[]}
      onClone={() => undefined}
      detailRef={detailRef}
    />
  );
}
