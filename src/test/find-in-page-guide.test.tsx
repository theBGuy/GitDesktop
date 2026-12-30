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
import { HelpScreen } from "@/features/help/HelpScreen";
import {
  dispatchAction,
  useEffectiveBindings,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The guide's one IPC seam is the settings read (Hide AI, rebindings).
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

const painted: string[][] = [];
const closeHelp = vi.fn();

function Guide() {
  useHotkeysListener();
  const filterBinding = useEffectiveBindings().get("focus-filter");
  return (
    <>
      <span data-testid="filter-binding">{filterBinding ?? "unbound"}</span>
      <HelpScreen />
    </>
  );
}

async function renderGuide() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Guide />
    </QueryClientProvider>,
  );
  await screen.findByRole("main");
  return userEvent.setup();
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const field = () => screen.getByRole("textbox", { name: "Find" });
const nav = () => screen.getByRole("navigation", { name: "Guide sections" });
/** The pane root: the unkeyed column around the text, holding the find row
 *  and the scroller. */
const column = () =>
  nav().closest("[data-focus-rescue]")?.children[1] as HTMLElement;
const search = () =>
  screen.getByRole<HTMLInputElement>("combobox", { name: "Search the guide" });
const CHORD = "{Control>}f{/Control}";

function toBody() {
  act(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });
}

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ closeHelp });
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(highlightsSupported).mockReturnValue(true);
  painted.length = 0;
  setPainterForTests(() => ({
    paint: (all) => painted.push(all.map((r) => r.toString())),
    clear: vi.fn(),
  }));
});

afterEach(() => {
  resetFindStoreForTests();
  setPainterForTests(null);
  closeHelp.mockReset();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("find in the user guide", () => {
  it("the filter chord on the body focuses the search, with no bar", async () => {
    const user = await renderGuide();
    toBody();
    await user.keyboard(CHORD);
    expect(document.activeElement).toBe(search());
    expect(bar()).toBeNull();
  });

  it("the filter chord in the text opens the bar in the content column", async () => {
    const user = await renderGuide();
    await user.click(screen.getByRole("main"));
    expect(column().contains(document.activeElement)).toBe(true);
    await user.keyboard(CHORD);
    const opened = bar();
    expect(opened).not.toBeNull();
    expect(document.activeElement).toBe(field());
    const pane = column();
    expect(pane).not.toBeNull();
    expect(pane?.contains(opened)).toBe(true);
    expect(pane?.contains(nav())).toBe(false);
    // The row sits above the scroller, both inside the pane root.
    const row = opened?.parentElement as HTMLElement;
    expect(row.parentElement).toBe(pane);
    expect(pane?.firstElementChild).toBe(row);
    expect(screen.getByRole("main")).not.toHaveAttribute("tabindex");
  });

  it("the filter chord in the empty search field opens the bar", async () => {
    const user = await renderGuide();
    await user.click(search());
    await user.keyboard(CHORD);
    expect(bar()).not.toBeNull();
    expect(document.activeElement).toBe(field());
  });

  it("the filter chord in the field during a search selects its text", async () => {
    const user = await renderGuide();
    await user.type(search(), "branch");
    await user.keyboard(CHORD);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(search());
    expect(search().selectionStart).toBe(0);
    expect(search().selectionEnd).toBe(6);
  });

  it("the action opens it, and a query from the first section paints", async () => {
    const user = await renderGuide();
    act(() => {
      dispatchAction("find-in-page");
    });
    await user.type(field(), "repository");
    expect(painted.at(-1)?.length).toBeGreaterThan(0);
    expect(painted.at(-1)?.[0].toLowerCase()).toBe("repository");
  });

  it("Escape closes the bar without closing the guide", async () => {
    const user = await renderGuide();
    act(() => {
      dispatchAction("find-in-page");
    });
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(closeHelp).not.toHaveBeenCalled();
    // Control: the same key with no bar open closes the guide.
    await user.keyboard("{Escape}");
    expect(closeHelp).toHaveBeenCalledTimes(1);
  });

  it("the filter chord in the open bar's field selects its text again", async () => {
    const user = await renderGuide();
    act(() => {
      dispatchAction("find-in-page");
    });
    await user.type(field(), "guide");
    await user.keyboard("{ArrowLeft}");
    await user.keyboard("{Control>}f{/Control}");
    expect(bar()).not.toBeNull();
    expect(field()).toHaveProperty("selectionStart", 0);
    expect(field()).toHaveProperty("selectionEnd", 5);
  });

  it("a section change closes the bar and lands focus on the column", async () => {
    await renderGuide();
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(document.activeElement).toBe(field());
    // A click that leaves focus in the bar (a pointer press would move it to
    // the rail button first).
    act(() => {
      within(nav()).getByRole("button", { name: "Repositories" }).click();
    });
    expect(bar()).toBeNull();
    expect(column()).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toBe(column());
  });

  it("Escape with focus in the text closes the bar, not the guide", async () => {
    const user = await renderGuide();
    act(() => {
      dispatchAction("find-in-page");
    });
    // A press in the text: ends the opening focus hold, focuses the column.
    await user.click(screen.getByRole("main"));
    expect(column().contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(field());
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(closeHelp).not.toHaveBeenCalled();
    // Control: with the bar closed the same key closes the guide.
    await user.keyboard("{Escape}");
    expect(closeHelp).toHaveBeenCalledTimes(1);
  });

  it("Focus filter rebound to F3 focuses the search from the body", async () => {
    vi.mocked(loadSettings).mockImplementation(async () => ({
      ...structuredClone(DEFAULT_SETTINGS),
      hotkeys: { "focus-filter": "f3" },
    }));
    const user = await renderGuide();
    await waitFor(() =>
      expect(screen.getByTestId("filter-binding")).toHaveTextContent("f3"),
    );
    toBody();
    await user.keyboard("{F3}");
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(search());
  });

  it("closed-bar F3 on the body opens the bar", async () => {
    const user = await renderGuide();
    toBody();
    await user.keyboard("{F3}");
    expect(bar()).not.toBeNull();
    expect(document.activeElement).toBe(field());
  });
});
