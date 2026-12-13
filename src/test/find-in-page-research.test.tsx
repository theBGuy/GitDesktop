import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { ResearchView } from "@/features/research/ResearchView";
import { type ResearchRun, useResearchStore } from "@/features/research/store";
import {
  dispatchAction,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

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
vi.mock("@/features/research/persistence", () => ({
  loadPersistedResearch: vi.fn(async () => []),
  savePersistedResearch: vi.fn(async () => undefined),
}));
vi.mock("@/features/plan/persistence", () => ({
  loadPersistedPlans: vi.fn(async () => []),
  savePersistedPlans: vi.fn(async () => undefined),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));

const RUN: ResearchRun = {
  id: "a",
  repoPath: "C:/repo",
  agent: "claude",
  model: "",
  effort: "",
  depth: "deep",
  sessionId: "sid-a",
  nativeSessionId: "native-a",
  origin: { topic: "Topic", depth: "deep" },
  seed: null,
  generating: false,
  stopped: false,
  text: "# Findings\n\nThe zebra cache is per repo.",
  status: "",
  segments: [],
  currentPrompt: "Where does the unicorn live?",
  report: { title: "T", report: "# Findings\n\nThe zebra cache is per repo." },
  costUsd: null,
  reportPath: null,
  error: null,
};

const painted: string[][] = [];

/** A live list-filter handler, as the app's list panes mount: with it, no
 *  document fallback opens find, so only the pane arm can. */
const filterFocused = vi.fn();

function Host() {
  useHotkeysListener();
  useHotkeyAction("focus-filter", filterFocused);
  return <ResearchView />;
}

function renderView() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

function seed(...runs: ResearchRun[]) {
  useResearchStore.setState({ runs, activeResearchId: runs[0].id });
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const field = () => screen.getByRole("textbox", { name: "Find" });
const box = () =>
  screen.getByRole("textbox", { name: "Continue the research" });
const lastPaint = () => painted.at(-1) ?? [];
const openByAction = () =>
  act(() => {
    dispatchAction("find-in-page");
  });

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(highlightsSupported).mockReturnValue(true);
  painted.length = 0;
  filterFocused.mockClear();
  setPainterForTests(() => ({
    paint: (all) => painted.push(all.map((r) => r.toString())),
    clear: vi.fn(),
  }));
  seed(RUN);
});

afterEach(() => {
  resetFindStoreForTests();
  setPainterForTests(null);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("find in a research run", () => {
  it("the row heads the result pane, below the header, above the scroller", () => {
    renderView();
    openByAction();
    const row = bar()?.parentElement as HTMLElement;
    const pane = row.parentElement as HTMLElement;
    expect(pane.firstElementChild).toBe(row);
    expect(pane).toHaveAttribute("tabindex", "-1");
    expect(pane.contains(box())).toBe(true);
    expect(pane.contains(screen.getByText("Topic"))).toBe(false);
    expect(row.nextElementSibling?.textContent).toContain("zebra cache");
  });

  it("the action and the chord in the follow-up box open it; the report paints", async () => {
    const user = renderView();
    await user.click(box());
    await user.keyboard("{Control>}f{/Control}");
    expect(bar()).not.toBeNull();
    expect(filterFocused).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field());
    await user.type(field(), "zebra");
    expect(lastPaint()).toEqual(["zebra"]);
  });

  it("the prompt is not searched", async () => {
    const user = renderView();
    openByAction();
    await user.type(field(), "unicorn");
    expect(lastPaint()).toEqual([]);
    // Control: the same word in the report is found.
    act(() =>
      seed({ ...RUN, text: "A unicorn report.", currentPrompt: "Where?" }),
    );
    await waitFor(() => expect(lastPaint()).toEqual(["unicorn"]));
  });

  it("a run on Starting… with no history opens nothing", async () => {
    seed({ ...RUN, text: "", report: null });
    const user = renderView();
    screen.getByText("Starting…");
    openByAction();
    expect(bar()).toBeNull();
    // The chord in the pane, and on F3, open nothing either.
    await user.click(screen.getByText("Starting…"));
    await user.keyboard("{Control>}f{/Control}");
    await user.keyboard("{F3}");
    expect(bar()).toBeNull();
    // The chord fell through to the list filter, as on a pane with no find.
    expect(filterFocused).toHaveBeenCalledTimes(1);
  });

  it("a failed run with no history opens nothing", () => {
    seed({ ...RUN, error: "It broke." });
    renderView();
    openByAction();
    expect(bar()).toBeNull();
  });

  it("an open bar closes when a run with no history fails", () => {
    renderView();
    openByAction();
    expect(bar()).not.toBeNull();
    act(() => seed({ ...RUN, error: "It broke." }));
    expect(bar()).toBeNull();
  });

  it("a follow-up keeps the open bar on the earlier report, through a failure too", async () => {
    const user = renderView();
    openByAction();
    await user.type(field(), "zebra");
    const count = () => within(bar() as HTMLElement).getByRole("status");
    await waitFor(() => expect(count()).toHaveTextContent("1 of 1"));
    const history = [
      {
        prompt: "",
        segments: RUN.segments,
        text: RUN.text,
        report: RUN.report,
        costUsd: null,
      },
    ];
    const followUp = {
      ...RUN,
      history,
      currentPrompt: "And the cache?",
      text: "",
      report: null,
      generating: true,
    };
    act(() => seed(followUp));
    expect(bar()).not.toBeNull();
    await waitFor(() => expect(count()).toHaveTextContent("1 of 1"));
    act(() => seed({ ...followUp, generating: false, error: "It broke." }));
    expect(bar()).not.toBeNull();
  });

  it("a run change closes the bar", () => {
    seed(RUN, { ...RUN, id: "b", sessionId: "sid-b" });
    renderView();
    openByAction();
    expect(bar()).not.toBeNull();
    act(() => useResearchStore.getState().setActiveResearch("b"));
    expect(bar()).toBeNull();
  });
});
