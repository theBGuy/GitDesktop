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
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { HeaderHelpSettings } from "@/features/repository/HeaderHelpSettings";
import { formatBinding } from "@/lib/hotkeys/binding";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import {
  expectStaysInFlow,
  laidOutWrap,
  RecordingResizeObserver,
  transitionsVisibility,
} from "./narrow-layout";
import { unmockedCommands } from "./setup";

const update = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("@/features/updates/useUpdateCheck", () => ({
  useUpdateCheck: () => ({ data: update.data }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

const PAIR =
  "flex items-center gap-2 @max-5xl/repo-header:invisible @max-5xl/repo-header:-ms-1 @max-5xl/repo-header:size-0 @max-5xl/repo-header:overflow-hidden";
const MENU =
  "flex @5xl/repo-header:invisible @5xl/repo-header:-ms-2 @5xl/repo-header:size-0 @5xl/repo-header:overflow-hidden";

const initialUi = useUiStore.getState();
beforeEach(() => {
  RecordingResizeObserver.made = [];
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  update.data = undefined;
});
afterEach(() => {
  vi.unstubAllGlobals();
  useUiStore.setState(initialUi, true);
});
afterAll(() => expect(unmockedCommands).toEqual([]));

/** jsdom applies no container query, so the pair and the menu button both
 *  render; `laidOutWrap` stands in for the resize that hides one. */
function mount(hotkeys: Record<string, string | null> = {}) {
  const settings = { ...DEFAULT_SETTINGS, hotkeys };
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(settings),
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(settingsKeys.settings, settings);
  render(
    <QueryClientProvider client={queryClient}>
      <HeaderHelpSettings />
      <input aria-label="Elsewhere" />
    </QueryClientProvider>,
  );
  const button = (name: RegExp) => screen.getByRole("button", { name });
  const guide = button(/^User guide/);
  const settingsButton = button(/^Settings/);
  const menuButton = document.querySelector<HTMLElement>(
    '[aria-haspopup="menu"]',
  ) as HTMLElement;
  return {
    user: userEvent.setup(),
    guide,
    settingsButton,
    menuButton,
    elsewhere: screen.getByRole("textbox", { name: "Elsewhere" }),
    pairWrap: guide.parentElement as HTMLElement,
    menuWrap: menuButton.parentElement as HTMLElement,
  };
}

const rows = () => screen.getAllByRole("menuitem");
const nextFrame = () =>
  act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

describe("the fold's two sides", () => {
  it("collapse in flow, and nothing in them transitions visibility", () => {
    const m = mount();
    expect(transitionsVisibility(m.settingsButton)).toBe(false);
    expect(transitionsVisibility(m.guide)).toBe(false);
    expect(transitionsVisibility(m.menuButton)).toBe(false);
    for (const [wrap, classes] of [
      [m.pairWrap, PAIR],
      [m.menuWrap, MENU],
    ] as const) {
      expect(wrap.className).toBe(classes);
      expectStaysInFlow(wrap);
      expect(transitionsVisibility(wrap)).toBe(false);
    }
    expect(m.pairWrap.nextElementSibling).toBe(m.menuWrap);
  });

  it.each([
    ["no update", undefined, "", 0],
    ["an update", { version: "9.9.9" }, " — update available", 1],
  ])(
    "%s: names, hover text, dot and Settings row",
    async (_, data, suffix, dots) => {
      update.data = data;
      const m = mount();
      const name = `Help and settings${suffix}`;
      expect(m.menuButton).toHaveAccessibleName(name);
      expect(m.menuButton).toHaveAttribute("title", name);
      expect(m.menuButton).not.toHaveAttribute("aria-label");
      expect(m.menuButton.querySelectorAll("span.bg-primary")).toHaveLength(
        dots,
      );

      expect(m.guide).toHaveAccessibleName("User guide");
      expect(m.guide).toHaveAttribute("title", "User guide (F1)");
      expect(m.settingsButton).toHaveAccessibleName(`Settings${suffix}`);
      expect(m.settingsButton).toHaveAttribute("title", `Settings${suffix}`);
      expect(m.settingsButton.querySelectorAll("span.bg-primary")).toHaveLength(
        dots,
      );

      await m.user.click(m.menuButton);
      await screen.findByRole("menu");
      expect(within(rows()[1]).getByText(`Settings${suffix}`)).toBe(rows()[1]);
    },
  );
});

describe("the Help and settings menu", () => {
  it.each([
    ["the defaults", {}, "f1", "F1", "mod+,", "Control+,"],
    ["an override", { "show-help": "f2" }, "f2", "F2", "mod+,", "Control+,"],
    ["Settings unbound", { "open-settings": null }, "f1", "F1", null, null],
    [
      "F1 taken by another action",
      { "show-repositories": "f1" },
      null,
      null,
      "mod+,",
      "Control+,",
    ],
  ])(
    "%s: each row shows its effective binding",
    async (_, hotkeys, help, helpAria, settings, settingsAria) => {
      const m = mount(hotkeys);
      expect(m.guide).toHaveAttribute(
        "title",
        help === null ? "User guide" : `User guide (${formatBinding(help)})`,
      );
      await m.user.click(m.menuButton);
      await screen.findByRole("menu");
      expect(rows().map((r) => r.textContent)).toEqual([
        `User guide${help === null ? "" : formatBinding(help)}`,
        `Settings${settings === null ? "" : formatBinding(settings)}`,
      ]);
      expect(rows()[0]).toHaveAccessibleName("User guide");
      expect(rows()[1]).toHaveAccessibleName("Settings");
      expect(rows().map((r) => r.getAttribute("aria-keyshortcuts"))).toEqual([
        helpAria,
        settingsAria,
      ]);
    },
  );

  // jsdom lays nothing out: these pin the classes that size the popup to its
  // widest row, in place of the vendored anchor width.
  it.each([
    ["no update", undefined, "min-w-56", "min-w-72"],
    ["an update", { version: "9.9.9" }, "min-w-72", "min-w-56"],
  ])(
    "%s: the popup takes a long shortcut's width",
    async (_, data, floor, otherFloor) => {
      update.data = data;
      const binding = "mod+shift+pagedown";
      const m = mount({ "show-help": binding });
      await m.user.click(m.menuButton);
      const menu = await screen.findByRole("menu");
      expect(within(rows()[0]).getByText(formatBinding(binding))).toBeTruthy();
      expect(menu).toHaveClass("w-auto", "max-w-(--available-width)", floor);
      expect(menu).not.toHaveClass("w-(--anchor-width)");
      expect(menu).not.toHaveClass(otherFloor);
    },
  );

  it.each([
    ["User guide", "{Enter}", "help"],
    ["Settings", "{ArrowDown}{Enter}", "settings"],
  ])("%s opens from the keyboard", async (_, keys, view) => {
    const m = mount();
    m.menuButton.focus();
    await m.user.keyboard("{ArrowDown}");
    await screen.findByRole("menu");
    await waitFor(() => expect(rows()[0]).toHaveFocus());
    await m.user.keyboard(keys);
    await waitFor(() => expect(useUiStore.getState().view).toBe(view));
  });

  it("an Enter still held from opening it picks no row", async () => {
    const m = mount();
    const { view } = useUiStore.getState();
    m.menuButton.focus();
    await m.user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await waitFor(() => expect(rows()[0]).toHaveFocus());
    fireEvent.keyDown(rows()[0], { key: "Enter", repeat: true });
    expect(useUiStore.getState().view).toBe(view);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(m.menuButton).toHaveAttribute("aria-expanded", "true");
    await m.user.keyboard("{Enter}");
    await waitFor(() => expect(useUiStore.getState().view).toBe("help"));
  });

  it("Escape closes it back onto its button", async () => {
    const m = mount();
    laidOutWrap(m.menuWrap);
    m.menuButton.focus();
    await m.user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await waitFor(() => expect(rows()[0]).toHaveFocus());
    await m.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBe(null));
    await waitFor(() => expect(m.menuButton).toHaveFocus());
  });
});

describe("focus across the swap", () => {
  it.each(["guide", "settingsButton"] as const)(
    "narrowing moves focus from the pair's %s to the menu button",
    async (from) => {
      const m = mount();
      const hide = laidOutWrap(m.pairWrap);
      act(() => m[from].focus());
      hide();
      expect(m.menuButton).toHaveFocus();
      await nextFrame();
      expect(m.menuButton).toHaveFocus();
    },
  );

  it("widening closes the open menu and lands on Settings", async () => {
    const m = mount();
    const hide = laidOutWrap(m.menuWrap);
    await m.user.click(m.menuButton);
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(menu.contains(document.activeElement)).toBe(true),
    );
    hide();
    expect(m.menuButton).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(screen.queryByRole("menu")).toBe(null));
    await nextFrame();
    expect(m.settingsButton).toHaveFocus();
  });

  it("widening with the menu closed moves focus from its button to Settings", async () => {
    const m = mount();
    const hide = laidOutWrap(m.menuWrap);
    act(() => m.menuButton.focus());
    hide();
    await nextFrame();
    expect(m.settingsButton).toHaveFocus();
  });

  it.each(["pairWrap", "menuWrap"] as const)(
    "a hidden %s leaves focus elsewhere alone",
    async (wrap) => {
      const m = mount();
      const hide = laidOutWrap(m[wrap]);
      act(() => m.elsewhere.focus());
      hide();
      await nextFrame();
      expect(m.elsewhere).toHaveFocus();
    },
  );
});
