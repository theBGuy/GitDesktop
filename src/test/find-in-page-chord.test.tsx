import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import {
  useFindFromFilter,
  useFindScope,
} from "@/features/find/use-find-scope";
import {
  useEffectiveBindings,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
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

// `isMac` and `isWindows` are read once at import, and jsdom's empty platform
// reads as neither: getters let a case pick macOS. Windows stays off, so the
// native find-key guard never prevents a chord these cases watch.
const platformIs = vi.hoisted(() => ({ mac: false }));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return false;
  },
  get isMac() {
    return platformIs.mac;
  },
}));

// Counts the document-wide modal query, to pin that a key no arm owns reads
// no DOM.
vi.mock("@/lib/hotkeys/open-modal", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/hotkeys/open-modal")>();
  return { ...real, anyOpenModal: vi.fn(real.anyOpenModal) };
});

let stored: AppSettings = DEFAULT_SETTINGS;

function FilterList({ popup = false }: { popup?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  const findFromFilter = useFindFromFilter();
  useHotkeyAction(
    "focus-filter",
    () => ref.current?.focus(),
    true,
    popup ? { tier: "popup" } : undefined,
  );
  return (
    <input
      ref={ref}
      aria-label={popup ? "popup filter" : "filter"}
      onKeyDown={findFromFilter}
    />
  );
}

function Pane({ available }: { available: boolean }) {
  const find = useFindScope({ scopeKey: "a", available, rowPad: "px-4" });
  return (
    <div
      ref={find.paneRef}
      tabIndex={-1}
      onKeyDown={find.onPaneKeyDown}
      data-testid="pane"
    >
      <header>Head</header>
      {find.bar}
      <div ref={find.rootRef}>
        <div className="markdown-body">
          <p>foo bar foo</p>
        </div>
        <button type="button">in pane</button>
        <textarea aria-label="reply" />
      </div>
    </div>
  );
}

interface ScreenProps {
  filter?: boolean;
  popup?: boolean;
  scope?: boolean;
  available?: boolean;
}

function Screen({
  filter = true,
  popup = false,
  scope = true,
  available = true,
}: ScreenProps) {
  useHotkeysListener();
  const binding = useEffectiveBindings().get("focus-filter");
  return (
    <>
      <span data-testid="binding">{binding ?? "unbound"}</span>
      <button type="button">outside</button>
      {filter && <FilterList />}
      {popup && <FilterList popup />}
      {scope && <Pane available={available} />}
    </>
  );
}

/** Renders the screen and waits for the stored settings to apply. */
async function renderScreen(props: ScreenProps = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Screen {...props} />
    </QueryClientProvider>,
  );
  const expected =
    stored.hotkeys?.["focus-filter"] === null
      ? "unbound"
      : (stored.hotkeys?.["focus-filter"] ?? "mod+f");
  await screen.findByText(expected);
}

// A capture listener keeps each event and reads `defaultPrevented` once the
// dispatch is over.
let seen: KeyboardEvent[] = [];
const onWindowKey = (e: KeyboardEvent) => {
  seen.push(e);
};
const lastPrevented = (key: string) =>
  seen.filter((e) => e.key === key).at(-1)?.defaultPrevented;

const MOD_F = "{Control>}f{/Control}";
const MOD_SHIFT_K = "{Control>}{Shift>}k{/Shift}{/Control}";
const CMD_F = "{Meta>}f{/Meta}";

async function chordOn(target: HTMLElement | "body", chord = MOD_F) {
  const user = userEvent.setup();
  act(() => {
    if (target === "body")
      (document.activeElement as HTMLElement | null)?.blur();
    else target.focus();
  });
  await user.keyboard(chord);
  return user;
}

const inPane = () => screen.getByRole("button", { name: "in pane" });
const outside = () => screen.getByRole("button", { name: "outside" });
const filterInput = () => screen.getByRole("textbox", { name: "filter" });
const reply = () => screen.getByRole("textbox", { name: "reply" });
const findField = () => screen.getByRole("textbox", { name: "Find" });
const bar = () => screen.queryByRole("search", { name: "Find in page" });

beforeEach(() => {
  stored = DEFAULT_SETTINGS;
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  vi.mocked(highlightsSupported).mockReturnValue(true);
  platformIs.mac = false;
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
  seen = [];
  window.addEventListener("keydown", onWindowKey, true);
});

afterEach(() => {
  window.removeEventListener("keydown", onWindowKey, true);
  for (const el of document.querySelectorAll("[data-test-modal]")) el.remove();
  resetFindStoreForTests();
  setPainterForTests(null);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("the filter chord routes by focus (A7, A8)", () => {
  it("a press in the pane opens find and leaves the filter unfocused", async () => {
    await renderScreen();
    await chordOn(inPane());
    expect(bar()).not.toBeNull();
    expect(document.activeElement).toBe(findField());
    expect(lastPrevented("f")).toBe(true);
  });

  it("a press on the body focuses the filter", async () => {
    await renderScreen();
    await chordOn("body");
    expect(document.activeElement).toBe(filterInput());
    expect(bar()).toBeNull();
  });

  it("a second press from inside the filter opens find", async () => {
    await renderScreen();
    const user = await chordOn("body");
    expect(document.activeElement).toBe(filterInput());
    await user.keyboard(MOD_F);
    expect(bar()).not.toBeNull();
    expect(document.activeElement).toBe(findField());
  });

  it("rebound, the arms follow the new chord and leave the old one", async () => {
    stored = {
      ...DEFAULT_SETTINGS,
      hotkeys: { "focus-filter": "mod+shift+k" },
    } as AppSettings;
    await renderScreen();
    await chordOn(inPane());
    expect(bar()).toBeNull();
    expect(lastPrevented("f")).toBe(false);
    await chordOn(inPane(), MOD_SHIFT_K);
    expect(bar()).not.toBeNull();
  });

  it("unbound, no arm acts and only find-in-page's own chord opens the bar", async () => {
    stored = {
      ...DEFAULT_SETTINGS,
      hotkeys: { "focus-filter": null },
    } as AppSettings;
    await renderScreen();
    await chordOn(inPane());
    expect(bar()).toBeNull();
    expect(lastPrevented("f")).toBe(false);
    await chordOn(inPane(), "{Control>}{Alt>}f{/Alt}{/Control}");
    expect(bar()).not.toBeNull();
  });

  it("a chord an earlier action owns is never taken", async () => {
    // command-palette comes before focus-filter in ACTIONS: it owns the chord.
    stored = {
      ...DEFAULT_SETTINGS,
      hotkeys: {
        "command-palette": "mod+shift+k",
        "focus-filter": "mod+shift+k",
      },
    } as AppSettings;
    await renderScreen();
    await chordOn(inPane(), MOD_SHIFT_K);
    expect(bar()).toBeNull();
    expect(lastPrevented("k")).toBe(false);
  });

  it("under an open modal no arm acts", async () => {
    await renderScreen({ filter: false });
    const modal = document.createElement("div");
    modal.setAttribute("data-slot", "dialog-content");
    modal.setAttribute("data-open", "");
    modal.setAttribute("data-test-modal", "");
    document.body.append(modal);
    await chordOn(inPane());
    expect(bar()).toBeNull();
    await chordOn("body");
    expect(bar()).toBeNull();
    expect(lastPrevented("f")).toBe(false);
  });

  it("an unavailable scope leaves the chord to the filter", async () => {
    await renderScreen({ available: false });
    await chordOn(inPane());
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(filterInput());
  });

  it("rebound to F3, the pane arm opens find and the list keeps the body's press", async () => {
    stored = {
      ...DEFAULT_SETTINGS,
      hotkeys: { "focus-filter": "f3" },
    } as AppSettings;
    await renderScreen();
    await chordOn(inPane(), "{F3}");
    expect(bar()).not.toBeNull();
    expect(lastPrevented("F3")).toBe(true);
    await userEvent.setup().keyboard("{Escape}");
    await chordOn("body", "{F3}");
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(filterInput());
  });

  it.each(["F3", "F8"])(
    "rebound to %s, it opens find from the pane's text field and from the filter",
    async (key) => {
      stored = {
        ...DEFAULT_SETTINGS,
        hotkeys: { "focus-filter": key.toLowerCase() },
      } as AppSettings;
      await renderScreen();
      await chordOn(reply(), `{${key}}`);
      expect(bar()).not.toBeNull();
      expect(lastPrevented(key)).toBe(true);
      await userEvent.setup().keyboard("{Escape}");
      expect(bar()).toBeNull();
      await chordOn(filterInput(), `{${key}}`);
      expect(bar()).not.toBeNull();
    },
  );

  it("the chord in the open bar's field keeps it open and selects the query", async () => {
    await renderScreen();
    const user = await chordOn(inPane());
    await user.type(findField(), "foo");
    await user.keyboard("{ArrowLeft}");
    expect(findField()).toHaveProperty("selectionStart", 2);
    await user.keyboard(MOD_F);
    expect(bar()).not.toBeNull();
    expect(document.activeElement).toBe(findField());
    expect(findField()).toHaveProperty("selectionStart", 0);
    expect(findField()).toHaveProperty("selectionEnd", 3);
  });
});

describe("a screen with no live list filter", () => {
  it.each([
    ["the body", () => "body" as const],
    ["a control outside the pane", outside],
  ])("opens find from %s", async (_, target) => {
    await renderScreen({ filter: false });
    await chordOn(target());
    expect(bar()).not.toBeNull();
    expect(lastPrevented("f")).toBe(true);
  });

  it("does nothing while a popup-tier filter handler is live", async () => {
    await renderScreen({ filter: false, popup: true });
    await chordOn("body");
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("textbox", { name: "popup filter" }),
    );
  });

  it("an ordinary key reads no modal state, in a text field or on the body", async () => {
    await renderScreen({ filter: false });
    vi.mocked(anyOpenModal).mockClear();
    const user = userEvent.setup();
    act(() => reply().focus());
    await user.keyboard("ab");
    await chordOn("body", "x");
    expect(vi.mocked(anyOpenModal)).not.toHaveBeenCalled();
    // Control: the filter chord itself does ask.
    await chordOn("body");
    expect(vi.mocked(anyOpenModal)).toHaveBeenCalled();
  });

  it("leaves the chord alone with no scope mounted", async () => {
    await renderScreen({ filter: false, scope: false });
    await chordOn("body");
    expect(bar()).toBeNull();
    expect(lastPrevented("f")).toBe(false);
  });
});

describe("an unsupported webview shows the notice on every route that opens find", () => {
  let info: MockInstance<typeof toast.info>;
  beforeEach(() => {
    vi.mocked(highlightsSupported).mockReturnValue(false);
    info = vi.spyOn(toast, "info").mockImplementation(() => 0);
  });
  afterEach(() => info.mockRestore());

  it("the pane arm takes the chord", async () => {
    await renderScreen();
    await chordOn(inPane());
    expect(info).toHaveBeenCalledTimes(1);
    expect(lastPrevented("f")).toBe(true);
    expect(document.activeElement).toBe(inPane());
    expect(bar()).toBeNull();
  });

  it("control: an unavailable pane leaves it to the filter, no notice", async () => {
    await renderScreen({ available: false });
    await chordOn(inPane());
    expect(info).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(filterInput());
  });

  it("the list keeps its first press; the filter arm's second press notices", async () => {
    await renderScreen();
    const user = await chordOn("body");
    expect(document.activeElement).toBe(filterInput());
    expect(info).not.toHaveBeenCalled();
    await user.keyboard(MOD_F);
    expect(info).toHaveBeenCalledTimes(1);
    expect(lastPrevented("f")).toBe(true);
    expect(bar()).toBeNull();
  });

  it("a screen with no live filter notices from anywhere", async () => {
    await renderScreen({ filter: false });
    await chordOn("body");
    expect(info).toHaveBeenCalledTimes(1);
    expect(lastPrevented("f")).toBe(true);
  });

  it("control: with no scope mounted nothing notices or takes the chord", async () => {
    await renderScreen({ filter: false, scope: false });
    await chordOn("body");
    expect(info).not.toHaveBeenCalled();
    expect(lastPrevented("f")).toBe(false);
  });
});

describe("the macOS Ctrl alias", () => {
  beforeEach(() => {
    platformIs.mac = true;
  });

  it("a Ctrl-only press in a text field is left to the text system", async () => {
    await renderScreen({ filter: false });
    await chordOn(reply());
    expect(bar()).toBeNull();
    expect(lastPrevented("f")).toBe(false);
  });

  it("the same press with Cmd opens find", async () => {
    await renderScreen({ filter: false });
    await chordOn(reply(), CMD_F);
    expect(bar()).not.toBeNull();
  });

  it("a Ctrl-only press on a button opens find", async () => {
    await renderScreen({ filter: false });
    await chordOn(inPane());
    expect(bar()).not.toBeNull();
  });

  it("with a filter handler live the Ctrl-only press in a text field opens find", async () => {
    await renderScreen();
    await chordOn(reply());
    expect(bar()).not.toBeNull();
  });
});
