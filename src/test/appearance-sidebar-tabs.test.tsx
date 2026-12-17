import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceSection } from "@/features/settings/AppearanceSection";
import {
  type AppSettings,
  loadSettings,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import type { SidebarTabs } from "@/lib/sidebar-tabs";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/zoom/zoom", () => ({ stepZoom: vi.fn(), resetZoom: vi.fn() }));
vi.mock("@/lib/zoom/use-zoom", () => ({
  useZoom: () => ({ level: 1, max: 2, saved: 1 }),
}));

let stored: AppSettings;
let client: QueryClient;

beforeEach(() => {
  stored = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  vi.mocked(saveSettingsPatch).mockReset();
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...patch };
    return structuredClone(stored);
  });
});

async function renderSection(
  tabs: SidebarTabs = ["changes", "history", "pulls"],
  hideAi = false,
  extra: Partial<AppSettings> = {},
) {
  stored = { ...stored, ...extra };
  stored.sidebarTabs = tabs;
  stored.hideAi = hideAi;
  // A non-default theme marks the settings read as landed.
  stored.theme = "light";
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <AppearanceSection />
    </QueryClientProvider>,
  );
  await screen.findByText("Light");
  return userEvent.setup();
}

const picker = (n: "First" | "Second" | "Third") =>
  screen.getByRole("combobox", { name: `${n} sidebar tab` });
const status = () =>
  within(screen.getByRole("group", { name: "Sidebar tabs" })).getByRole(
    "status",
  );
const resetButton = () =>
  screen.getByRole("button", { name: "Reset sidebar tabs" });
const reasonOf = (button: HTMLElement) => {
  const ids = button.getAttribute("aria-describedby")?.split(" ") ?? [];
  return ids.map((id) => document.getElementById(id)?.textContent).join(" ");
};
/** The open picker's option rows, by their full text (label plus hint). */
const optionTexts = () =>
  screen.getAllByRole("option").map((o) => o.textContent?.trim());

async function choose(
  user: ReturnType<typeof userEvent.setup>,
  n: "First" | "Second" | "Third",
  name: RegExp,
) {
  await user.click(picker(n));
  await user.click(await screen.findByRole("option", { name }));
}

/** The tab icon inside a closed picker's value, never the trigger's caret. */
const valueIcon = (n: Parameters<typeof picker>[0]) =>
  picker(n).querySelector('[data-slot="select-value"] svg[aria-hidden]');

describe("Settings → Appearance sidebar tabs", () => {
  it("lays out three named pickers, Reset and the help line", async () => {
    await renderSection();
    const group = screen.getByRole("group", { name: "Sidebar tabs" });
    for (const caption of ["First", "Second", "Third"])
      expect(within(group).getByText(caption)).toBeInTheDocument();
    expect(picker("First")).toHaveTextContent("Changes");
    expect(picker("Second")).toHaveTextContent("History");
    expect(picker("Third")).toHaveTextContent("Pull Requests");
    // Each closed field shows its tab's icon beside the name.
    for (const n of ["First", "Second", "Third"] as const)
      expect(valueIcon(n)).not.toBeNull();
    // Wrapping rows and fluid pickers: nothing carries a fixed width.
    const trigger = picker("First");
    expect(trigger).toHaveClass("w-full");
    const cell = trigger.parentElement as HTMLElement;
    const row = cell.parentElement as HTMLElement;
    const outer = row.parentElement as HTMLElement;
    expect(row).toHaveClass("flex-wrap");
    expect(outer).toHaveClass("flex-wrap");
    for (const el of [trigger, cell])
      expect(el.className).not.toMatch(/(^|\s)w-\[/);
    expect(cell).toHaveClass("min-w-[min(120px,100%)]", "max-w-44");
    expect(
      screen.getByText(
        "The other tabs stay in the row's More ▾ menu. Each tab keeps its shortcut wherever it sits. Picking a tab that is already in another slot swaps the two.",
      ),
    ).toBeInTheDocument();
    expect(resetButton()).toHaveAttribute("aria-disabled", "true");
    expect(reasonOf(resetButton())).toBe("Already the default");
    expect(resetButton()).toHaveTextContent("Reset");
    expect(status()).toHaveTextContent("");
  });

  it("lists every tab in label order with a hint on tabs held by another slot", async () => {
    const user = await renderSection();
    await user.click(picker("First"));
    await screen.findAllByRole("option");
    expect(optionTexts()).toEqual([
      "Actions",
      "Agent",
      "Changes",
      "Code TODOs",
      "Compare",
      "Discussions",
      "Findings",
      "History second",
      "Insights",
      "Issues",
      "Projects",
      "Pull Requests third",
      "Tags",
      "Tasks",
    ]);
    // The hint reads as its own word in the option's accessible name.
    expect(
      screen.getByRole("option", { name: "History second" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "Pull Requests third" }),
    ).toBeInTheDocument();
    for (const option of screen.getAllByRole("option")) {
      expect(option.querySelector(".truncate")).toBeNull();
      expect(option.querySelector("svg[aria-hidden]")).not.toBeNull();
    }
  });

  it("swaps a tab held by another slot and says so; focus stays on the picker", async () => {
    const user = await renderSection();
    await choose(user, "Third", /^History/);
    expect(saveSettingsPatch).toHaveBeenCalledExactlyOnceWith({
      sidebarTabs: ["changes", "pulls", "history"],
    });
    expect(status()).toHaveTextContent(
      "Pull Requests moved to the second slot.",
    );
    await waitFor(() => expect(picker("Third")).toHaveFocus());
    expect(picker("Second")).toHaveTextContent("Pull Requests");
    expect(picker("Third")).toHaveTextContent("History");
  });

  it("writes nothing on a re-pick and clears the line on a replace", async () => {
    const user = await renderSection();
    await choose(user, "Third", /^History/);
    await choose(user, "Third", /^History/);
    expect(saveSettingsPatch).toHaveBeenCalledTimes(1);
    expect(status()).toHaveTextContent(
      "Pull Requests moved to the second slot.",
    );
    await choose(user, "First", /^Compare/);
    expect(saveSettingsPatch).toHaveBeenLastCalledWith({
      sidebarTabs: ["compare", "pulls", "history"],
    });
    expect(status()).toHaveTextContent("");
  });

  it("picks from the keyboard: typeahead and Enter, Escape writes nothing", async () => {
    const user = await renderSection();
    picker("Second").focus();
    await user.keyboard("{Enter}");
    await screen.findAllByRole("option");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
    expect(saveSettingsPatch).not.toHaveBeenCalled();
    expect(picker("Second")).toHaveFocus();
    await user.keyboard("{Enter}");
    await screen.findAllByRole("option");
    await user.keyboard("Tag");
    await waitFor(() =>
      expect(screen.getByRole("option", { name: "Tags" })).toHaveFocus(),
    );
    await user.keyboard("{Enter}");
    expect(saveSettingsPatch).toHaveBeenCalledExactlyOnceWith({
      sidebarTabs: ["changes", "tags", "pulls"],
    });
    await waitFor(() => expect(picker("Second")).toHaveFocus());
  });

  it("Reset applies the default and keeps focus on the button", async () => {
    const user = await renderSection(["compare", "history", "pulls"]);
    expect(resetButton()).not.toHaveAttribute("aria-disabled");
    await user.click(resetButton());
    expect(saveSettingsPatch).toHaveBeenCalledExactlyOnceWith({
      sidebarTabs: ["changes", "history", "pulls"],
    });
    expect(status()).toHaveTextContent(
      "Back to Changes, History, Pull Requests.",
    );
    expect(resetButton()).toHaveFocus();
    expect(resetButton()).toHaveAttribute("aria-disabled", "true");
  });

  it("retires an action's line when its write rolls back", async () => {
    vi.mocked(saveSettingsPatch).mockRejectedValue(new Error("disk full"));
    const user = await renderSection();
    await choose(user, "Third", /^History/);
    await waitFor(() => expect(picker("Third")).toHaveTextContent("Pull"));
    expect(status()).toHaveTextContent("");
    // Retired, not hidden: the saved triple coming back to the line's own
    // triple (another write) doesn't bring the line back.
    stored.sidebarTabs = ["changes", "pulls", "history"];
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s ? { ...s, sidebarTabs: stored.sidebarTabs } : s,
      );
    });
    await waitFor(() => expect(picker("Third")).toHaveTextContent("History"));
    expect(status()).toHaveTextContent("");
  });

  // Customize lands focus on the First picker, and the Enter that pressed it
  // can still be held: its repeats arrive here.
  it("ignores a held Enter on the landed picker; a fresh Enter opens it", async () => {
    // jsdom has no scrollIntoView, which the landing calls on the group.
    Element.prototype.scrollIntoView = vi.fn();
    act(() => useUiStore.setState({ settingsAnchor: "sidebar-tabs" }));
    try {
      const user = await renderSection(["agent", "changes", "history"], true);
      await waitFor(() => expect(picker("First")).toHaveFocus());
      for (let i = 0; i < 2; i++) {
        const target = document.activeElement as HTMLElement;
        const unprevented = fireEvent.keyDown(target, {
          key: "Enter",
          repeat: true,
        });
        // A browser activates a button on an Enter keydown left unprevented.
        if (unprevented) fireEvent.click(target);
        expect(unprevented, `repeat ${i}`).toBe(false);
      }
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(screen.queryByRole("option")).toBeNull();
      expect(saveSettingsPatch).not.toHaveBeenCalled();
      await user.keyboard("{Enter}");
      expect(await screen.findAllByRole("option")).not.toHaveLength(0);
    } finally {
      act(() => useUiStore.setState({ settingsAnchor: null }));
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  describe("position and tab names", () => {
    const TOP_HELP =
      "The other tabs stay in the row's More ▾ menu. Each tab keeps its shortcut wherever it sits. Picking a tab that is already in another slot swaps the two.";
    const SIDE_HELP =
      "Your chosen tabs lead the bar. The other tabs follow in groups, so every tab is one click away. Each tab keeps its shortcut wherever it sits. Picking a tab that is already in another slot swaps the two.";
    const HELD = "Applies when the tabs are on the side";
    const NARROW = "In a narrow window the bar shows icons only.";
    const positionGroup = () => screen.getByRole("group", { name: "Position" });
    const segment = (name: "Top" | "Side") =>
      within(positionGroup()).getByRole("button", { name });
    const namesSwitch = () =>
      screen.getByRole("switch", { name: "Show tab names" });

    it("shows the saved position and writes only the position on a pick", async () => {
      const user = await renderSection();
      expect(segment("Top")).toHaveAttribute("aria-pressed", "true");
      expect(segment("Side")).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByText(TOP_HELP)).toBeInTheDocument();
      await user.click(segment("Side"));
      expect(saveSettingsPatch).toHaveBeenCalledExactlyOnceWith({
        sidebarTabPosition: "side",
      });
      await waitFor(() =>
        expect(segment("Side")).toHaveAttribute("aria-pressed", "true"),
      );
      expect(screen.getByText(SIDE_HELP)).toBeInTheDocument();
      expect(screen.queryByText(TOP_HELP)).toBeNull();
    });

    it.each([
      ["top", "Top"],
      ["side", "Side"],
    ] as const)(
      "writes nothing on a re-press of %s and keeps it selected",
      async (position, name) => {
        const user = await renderSection(undefined, false, {
          sidebarTabPosition: position,
        });
        await user.click(segment(name));
        await user.click(segment(name));
        expect(saveSettingsPatch).not.toHaveBeenCalled();
        expect(segment(name)).toHaveAttribute("aria-pressed", "true");
      },
    );

    it.each([true, false])(
      "holds the names switch under Top with its reason (saved %s)",
      async (saved) => {
        const user = await renderSection(undefined, false, {
          sidebarTabNames: saved,
        });
        const sw = namesSwitch();
        expect(sw).toHaveAttribute("aria-disabled", "true");
        expect(sw).toHaveAttribute("aria-checked", String(saved));
        expect(sw).not.toHaveAttribute("tabindex", "-1");
        // The reason is announced once: the visible line is not a describer.
        expect(reasonOf(sw)).toBe(HELD);
        expect(screen.getByText(HELD, { selector: "p" })).toBeInTheDocument();
        await user.click(sw);
        sw.focus();
        await user.keyboard(" ");
        await user.keyboard("{Enter}");
        expect(saveSettingsPatch).not.toHaveBeenCalled();
        expect(sw).toHaveAttribute("aria-checked", String(saved));
        expect(sw).toHaveFocus();
      },
    );

    it("flips only the names field under Side", async () => {
      const user = await renderSection(undefined, false, {
        sidebarTabPosition: "side",
      });
      const sw = namesSwitch();
      expect(sw).not.toHaveAttribute("aria-disabled");
      expect(sw).toHaveAttribute("aria-checked", "true");
      expect(screen.getByText(NARROW)).toBeInTheDocument();
      expect(screen.queryByText(HELD)).toBeNull();
      await user.click(sw);
      expect(saveSettingsPatch).toHaveBeenCalledExactlyOnceWith({
        sidebarTabNames: false,
      });
      await waitFor(() => expect(sw).toHaveAttribute("aria-checked", "false"));
    });

    it("describes the names switch with the narrow-window line under Side", async () => {
      await renderSection(undefined, false, { sidebarTabPosition: "side" });
      expect(namesSwitch()).toHaveAccessibleDescription(NARROW);
    });

    // Under Top the line repeats the hold reason, which the switch already
    // carries as its description.
    it("describes the held names switch by its reason alone under Top", async () => {
      await renderSection(undefined, false, { sidebarTabPosition: "top" });
      // An exact match: the visible line, the same sentence, adds no second
      // reading.
      expect(namesSwitch()).toHaveAccessibleDescription(HELD);
      expect(screen.getByText(HELD, { selector: "p" })).toBeInTheDocument();
    });

    // jsdom lays out nothing, so the class tokens are the pin: the basis gives
    // the column a 12rem preferred width on Position's wrapping row.
    it("gives the names column a 12rem basis in a wrapping row", async () => {
      await renderSection(undefined, false, { sidebarTabPosition: "side" });
      // The column holds the switch and its hint line.
      const column = screen.getByText(NARROW).parentElement;
      expect(column).toContainElement(namesSwitch());
      expect(column).toHaveClass("min-w-0", "grow", "basis-48");
      expect(column?.parentElement).toContainElement(positionGroup());
      expect(column?.parentElement).toHaveClass("flex", "flex-wrap");
    });

    it("Reset changes neither field", async () => {
      const user = await renderSection(["compare", "history", "pulls"], false, {
        sidebarTabPosition: "side",
        sidebarTabNames: false,
      });
      await user.click(resetButton());
      expect(saveSettingsPatch).toHaveBeenCalledExactlyOnceWith({
        sidebarTabs: ["changes", "history", "pulls"],
      });
      expect(segment("Side")).toHaveAttribute("aria-pressed", "true");
      expect(namesSwitch()).toHaveAttribute("aria-checked", "false");
    });

    it("says Agent is out of the bar under Side with AI features off", async () => {
      await renderSection(["agent", "history", "pulls"], true, {
        sidebarTabPosition: "side",
      });
      expect(status()).toHaveTextContent(
        "AI features are off, so Agent is out of the bar until they are back on. Its slot is kept.",
      );
    });
  });

  describe("with AI features off", () => {
    it("offers no Agent and names the stand-in of a saved Agent slot", async () => {
      const user = await renderSection(["agent", "history", "pulls"], true);
      const first = picker("First");
      expect(first).toHaveTextContent("Agent (AI off)");
      for (const n of ["First", "Second", "Third"] as const)
        expect(valueIcon(n)).not.toBeNull();
      expect(status()).toHaveTextContent(
        "AI features are off, so the tab row's first slot shows Changes until they are back on.",
      );
      // A saved Agent is not the default, whatever the row shows.
      expect(resetButton()).not.toHaveAttribute("aria-disabled");
      await user.click(picker("Second"));
      await screen.findAllByRole("option");
      const texts = optionTexts();
      expect(texts).not.toContain("Agent");
      expect(texts.some((t) => t?.startsWith("Agent"))).toBe(false);
      // The stand-in is display-only: Changes carries no hint.
      expect(texts).toContain("Changes");
      await user.click(screen.getByRole("option", { name: "Changes" }));
      expect(saveSettingsPatch).toHaveBeenCalledExactlyOnceWith({
        sidebarTabs: ["agent", "changes", "pulls"],
      });
      expect(status()).toHaveTextContent(
        "AI features are off, so the tab row's first slot shows History until they are back on.",
      );
    });

    it("opens the First picker over a saved Agent and picks from the keyboard", async () => {
      const user = await renderSection(["agent", "history", "pulls"], true);
      picker("First").focus();
      await user.keyboard("{Enter}");
      await screen.findAllByRole("option");
      expect(optionTexts()).not.toContain("Agent");
      expect(optionTexts()).toHaveLength(13);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
      expect(saveSettingsPatch).not.toHaveBeenCalled();
      expect(picker("First")).toHaveFocus();
      await user.keyboard("{Enter}");
      await screen.findAllByRole("option");
      // No item holds the value, so the open lands on the first option.
      await waitFor(() =>
        expect(screen.getByRole("option", { name: "Actions" })).toHaveFocus(),
      );
      await user.keyboard("{ArrowDown}");
      expect(screen.getByRole("option", { name: "Changes" })).toHaveFocus();
      for (let i = 0; i < 6; i++) await user.keyboard("{ArrowDown}");
      expect(screen.getByRole("option", { name: "Insights" })).toHaveFocus();
      await user.keyboard("{ArrowUp}");
      expect(
        screen.getByRole("option", { name: "History second" }),
      ).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(saveSettingsPatch).toHaveBeenCalledExactlyOnceWith({
        sidebarTabs: ["history", "agent", "pulls"],
      });
      // The swap moved Agent to the second slot, whose AI-off line outranks
      // the swap's own.
      expect(status()).toHaveTextContent(
        "AI features are off, so the tab row's second slot shows Changes until they are back on.",
      );
      await waitFor(() => expect(picker("First")).toHaveFocus());
      expect(picker("First")).toHaveTextContent("History");
      expect(picker("Second")).toHaveTextContent("Agent (AI off)");
    });

    it.each([
      [["history", "agent", "pulls"] as const, "second", "Changes"],
      [["changes", "history", "agent"] as const, "third", "Pull Requests"],
    ])(
      "names the stand-in for Agent saved in %o",
      async (tabs, slot, label) => {
        await renderSection(tabs, true);
        expect(status()).toHaveTextContent(
          `AI features are off, so the tab row's ${slot} slot shows ${label} until they are back on.`,
        );
      },
    );
  });
});
