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
import { PlanView } from "@/features/plan/PlanView";
import { type PlanRun, usePlanStore } from "@/features/plan/store";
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
// The plan canvas reads the forge status for its issue handoff only.
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: undefined }),
}));
vi.mock("@/features/plan/persistence", () => ({
  loadPersistedPlans: vi.fn(async () => []),
  savePersistedPlans: vi.fn(async () => undefined),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));

const BODY = "## Plan\n\nMove the zebra cache into the store.";
const RUN: PlanRun = {
  id: "p1",
  repoPath: "C:/repo",
  agent: "claude",
  model: "",
  effort: "",
  sessionId: "sid-p1",
  nativeSessionId: null,
  origin: { goal: "Cache the unicorn", issueTitle: null },
  seed: null,
  generating: false,
  stopped: false,
  text: BODY,
  status: "",
  segments: [{ type: "text", text: BODY }],
  draft: { title: "Plan", body: BODY, unverified: [] },
  costUsd: null,
  implementedSessionId: null,
  error: null,
};

const painted: string[][] = [];

/** A live list-filter handler, as the app's list panes mount: with it, no
 *  document fallback opens find, so only the pane arm can. */
const filterFocused = vi.fn();

function Host() {
  useHotkeysListener();
  useHotkeyAction("focus-filter", filterFocused);
  return <PlanView repoPath="C:/repo" />;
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

function seed(...runs: PlanRun[]) {
  usePlanStore.setState({ runs, activePlanId: runs[0].id });
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const field = () => screen.getByRole("textbox", { name: "Find" });
const lastPaint = () => painted.at(-1) ?? [];
const openByAction = () =>
  act(() => {
    dispatchAction("find-in-page");
  });
/** The follow-up box: the canvas's one textarea. */
const followUp = () =>
  screen
    .getAllByRole("textbox")
    .find((el) => el.tagName === "TEXTAREA") as HTMLTextAreaElement;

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

describe("find in a plan run", () => {
  it("the row heads the result pane, below the header, above the scroller", () => {
    renderView();
    openByAction();
    const row = bar()?.parentElement as HTMLElement;
    const pane = row.parentElement as HTMLElement;
    expect(pane.firstElementChild).toBe(row);
    expect(pane).toHaveAttribute("tabindex", "-1");
    expect(pane.contains(followUp())).toBe(true);
    expect(pane.contains(screen.getByText("Cache the unicorn"))).toBe(false);
    expect(row.nextElementSibling?.textContent).toContain("zebra cache");
  });

  it("the chord in the follow-up box opens it, and the plan paints", async () => {
    const user = renderView();
    await user.click(followUp());
    await user.keyboard("{Control>}f{/Control}");
    expect(bar()).not.toBeNull();
    expect(filterFocused).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field());
    await user.type(field(), "zebra");
    expect(lastPaint()).toEqual(["zebra"]);
  });

  it("the header's goal is not searched", async () => {
    const user = renderView();
    openByAction();
    await user.type(field(), "unicorn");
    expect(lastPaint()).toEqual([]);
  });

  it("a plan on Starting… opens nothing", () => {
    seed({ ...RUN, text: "", segments: [], draft: null });
    renderView();
    screen.getByText("Starting…");
    openByAction();
    expect(bar()).toBeNull();
  });

  it("a refinement's restart keeps the open bar on no matches until text streams in", async () => {
    const user = renderView();
    openByAction();
    await user.type(field(), "zebra");
    const count = () => within(bar() as HTMLElement).getByRole("status");
    act(() =>
      usePlanStore.setState({
        runs: [{ ...RUN, text: "", segments: [], draft: null }],
      }),
    );
    screen.getByText("Starting…");
    expect(bar()).not.toBeNull();
    await waitFor(() => expect(count()).toHaveTextContent("No matches"));
    act(() => usePlanStore.setState({ runs: [RUN] }));
    await waitFor(() => expect(count()).toHaveTextContent("1 of 1"));
  });

  it("a failed plan opens nothing", () => {
    seed({ ...RUN, error: "It broke.", draft: null });
    renderView();
    openByAction();
    expect(bar()).toBeNull();
  });

  it("an open bar closes when its plan fails", () => {
    renderView();
    openByAction();
    expect(bar()).not.toBeNull();
    act(() =>
      usePlanStore.setState({
        runs: [{ ...RUN, error: "It broke.", draft: null }],
      }),
    );
    expect(bar()).toBeNull();
  });

  it("a run change closes the bar", () => {
    seed(RUN, { ...RUN, id: "p2", sessionId: "sid-p2" });
    renderView();
    openByAction();
    expect(bar()).not.toBeNull();
    act(() => usePlanStore.getState().setActivePlan("p2"));
    expect(bar()).toBeNull();
  });
});
