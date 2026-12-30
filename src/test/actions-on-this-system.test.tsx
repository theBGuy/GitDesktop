import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KeyboardSection } from "@/features/settings/KeyboardSection";
import { settingsFormOpts } from "@/features/settings/settings-form";
import { ShortcutsDialog } from "@/features/shortcuts/ShortcutsDialog";
import { useAppForm } from "@/lib/form";
import { formatBinding } from "@/lib/hotkeys/binding";
import { useHotkeyAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { ACTIONS } from "@/lib/hotkeys/registry";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";

const host = vi.hoisted(() => ({
  platform: "windows" as "windows" | "mac" | "linux",
}));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get platform() {
    return host.platform;
  },
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

type Hotkeys = Record<string, string | null>;
const LABEL = 'Set up "Open in GitDesktop" in folder menus';
const NEIGHBOR = 'Set up "Open with GitHub Desktop" links';
const MOD_B = formatBinding("mod+b");

let hotkeys: () => Hotkeys;
function Section({ stored }: { stored: Hotkeys }) {
  const form = useAppForm({
    ...settingsFormOpts,
    defaultValues: { ...settingsFormOpts.defaultValues, hotkeys: stored },
  });
  hotkeys = () => form.state.values.hotkeys;
  return <KeyboardSection form={form} />;
}
const shortcut = (label: string) =>
  screen.getByRole("button", { name: new RegExp(`^Shortcut for ${label}:`) });
const nameOf = (label: string, binding: string) =>
  `Shortcut for ${label}: ${binding}. Click to change.`;
/** Every sentence about a key that another action holds. */
const conflicts = () => screen.queryAllByText(/was taken from|stays unbound/);
const resetAll = () =>
  screen.getByRole("button", { name: "Reset all to defaults" });
const reasonOf = (button: HTMLElement) => {
  const ids = button.getAttribute("aria-describedby")?.split(" ") ?? [];
  return ids.map((id) => document.getElementById(id)?.textContent).join(" ");
};

beforeEach(() => {
  host.platform = "windows";
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
});

describe.each([
  { on: "windows", missing: 0 },
  { on: "linux", missing: 0 },
  { on: "mac", missing: 1 },
] as const)("the lists of actions on $on", ({ on, missing }) => {
  beforeEach(() => {
    host.platform = on;
  });

  it("the shortcuts dialog", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ShortcutsDialog open onOpenChange={() => undefined} />
      </QueryClientProvider>,
    );
    const builtIn = screen
      .getByRole("heading", { name: "Built-in" })
      .closest("section");
    if (builtIn === null) throw new Error("no Built-in section");
    expect(screen.getByText(NEIGHBOR)).toBeInTheDocument();
    expect(screen.queryAllByText(LABEL)).toHaveLength(1 - missing);
    expect(
      screen.getAllByRole("listitem").length -
        within(builtIn).getAllByRole("listitem").length,
    ).toBe(ACTIONS.length - missing);
  });

  it("Settings → Keyboard, its filter and its count", async () => {
    render(<Section stored={{}} />);
    expect(
      screen.getAllByRole("button", { name: /^Shortcut for/ }),
    ).toHaveLength(ACTIONS.length - missing);
    expect(screen.getByText(NEIGHBOR)).toBeInTheDocument();
    expect(screen.queryAllByText(LABEL)).toHaveLength(1 - missing);
    await userEvent
      .setup()
      .type(
        screen.getByRole("textbox", { name: "Filter shortcuts" }),
        "folder menus",
      );
    expect(screen.queryAllByText(LABEL)).toHaveLength(1 - missing);
    expect(
      screen.getByText(missing ? "0 shortcuts shown" : "1 shortcut shown"),
    ).toBeInTheDocument();
  });
});

describe("a key stored for the action a Mac doesn't have", () => {
  const STORED = { "set-up-folder-menus": "mod+b" };

  it("goes without a word to the row that records it on a Mac", async () => {
    host.platform = "mac";
    const stored = { "set-up-folder-menus": "mod+alt+j" };
    const user = userEvent.setup();
    render(<Section stored={stored} />);
    await user.click(shortcut("Go back"));
    await user.keyboard("{Control>}{Alt>}j{/Alt}{/Control}");
    expect(shortcut("Go back")).toHaveAccessibleName(
      nameOf("Go back", formatBinding("mod+alt+j")),
    );
    expect(conflicts()).toEqual([]);
    expect(hotkeys(), "the stored key is left alone").toEqual({
      ...stored,
      "go-back": "mod+alt+j",
    });
  });

  it("is said to be taken from the action whose default it is on a Mac", async () => {
    host.platform = "mac";
    const user = userEvent.setup();
    render(<Section stored={STORED} />);
    expect(shortcut("Show branches")).toHaveAccessibleName(
      nameOf("Show branches", MOD_B),
    );
    await user.click(shortcut("Go back"));
    await user.keyboard("{Control>}b{/Control}");
    expect(conflicts().map((node) => node.textContent)).toEqual(
      Array(2).fill(
        `${MOD_B} was taken from "Show branches", which is now unbound.`,
      ),
    );
    expect(hotkeys(), "the stored key is left alone").toEqual({
      ...STORED,
      "show-branches": null,
      "go-back": "mod+b",
    });
  });

  it("goes without a word to the row whose default it is, recorded or reset, on a Mac", async () => {
    host.platform = "mac";
    const user = userEvent.setup();
    const view = render(<Section stored={STORED} />);
    await user.click(shortcut("Show branches"));
    await user.keyboard("{Control>}b{/Control}");
    expect(shortcut("Show branches")).toHaveAccessibleName(
      nameOf("Show branches", MOD_B),
    );
    expect(conflicts()).toEqual([]);
    expect(hotkeys(), "the stored key is left alone").toEqual(STORED);
    view.unmount();

    render(<Section stored={{ ...STORED, "show-branches": "mod+k" }} />);
    await user.click(
      screen.getByRole("button", { name: "Reset Show branches to default" }),
    );
    expect(shortcut("Show branches")).toHaveAccessibleName(
      nameOf("Show branches", MOD_B),
    );
    expect(conflicts()).toEqual([]);
    expect(hotkeys(), "the stored key is left alone").toEqual(STORED);
  });

  it("is never named as the holder in place of the action that holds it on a Mac", async () => {
    host.platform = "mac";
    render(
      <Section
        stored={{ ...STORED, "go-back": "mod+b", "show-branches": "mod+k" }}
      />,
    );
    await userEvent
      .setup()
      .click(
        screen.getByRole("button", { name: "Reset Show branches to default" }),
      );
    expect(
      screen.getAllByText(
        `"Show branches" stays unbound: ${MOD_B} is bound to "Go back".`,
      ),
    ).toHaveLength(2);
  });

  it("leaves Reset all held on a Mac when it is the only one", async () => {
    host.platform = "mac";
    render(<Section stored={STORED} />);
    expect(resetAll()).toHaveAttribute("aria-disabled", "true");
    expect(resetAll()).not.toBeDisabled();
    expect(reasonOf(resetAll())).toBe("Every shortcut is at its default");
    await userEvent.setup().click(resetAll());
    expect(hotkeys()).toEqual(STORED);
  });

  it("stays through a Reset all on a Mac", async () => {
    host.platform = "mac";
    render(<Section stored={{ ...STORED, "go-back": "mod+k" }} />);
    expect(resetAll()).not.toHaveAttribute("aria-disabled");
    await userEvent.setup().click(resetAll());
    expect(hotkeys()).toEqual(STORED);
    expect(resetAll()).toHaveAttribute("aria-disabled", "true");
  });

  it("goes with a Reset all on Windows", async () => {
    render(<Section stored={STORED} />);
    expect(resetAll()).not.toHaveAttribute("aria-disabled");
    await userEvent.setup().click(resetAll());
    expect(hotkeys()).toEqual({});
  });

  it.each([
    { on: "mac", ran: ["branches"] },
    { on: "windows", ran: ["folder menus"] },
  ] as const)("runs $ran on $on when pressed", async ({ on, ran }) => {
    host.platform = on;
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      hotkeys: STORED,
    });
    const runs: string[] = [];
    function Listener() {
      useHotkeysListener();
      useHotkeyAction("show-branches", () => runs.push("branches"));
      useHotkeyAction("set-up-folder-menus", () => runs.push("folder menus"));
      return null;
    }
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <Listener />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(client.getQueryState(settingsKeys.settings)?.status).toBe(
        "success",
      ),
    );
    // A task later, the listener has rendered with what was read.
    await act(() => new Promise((r) => setTimeout(r, 5)));
    await userEvent.setup().keyboard("{Control>}b{/Control}");
    expect(runs).toEqual(ran);
  });

  it("is named as taken, or as the holder, on Windows", async () => {
    const user = userEvent.setup();
    const view = render(<Section stored={STORED} />);
    await user.click(shortcut("Go back"));
    await user.keyboard("{Control>}b{/Control}");
    expect(
      screen.getAllByText(
        `${MOD_B} was taken from "${LABEL}", which is now unbound.`,
      ),
    ).toHaveLength(2);
    view.unmount();

    render(<Section stored={{ ...STORED, "show-branches": "mod+k" }} />);
    await user.click(
      screen.getByRole("button", { name: "Reset Show branches to default" }),
    );
    expect(
      screen.getAllByText(
        `"Show branches" stays unbound: ${MOD_B} is bound to "${LABEL}".`,
      ),
    ).toHaveLength(2);
    expect(hotkeys()).toEqual(STORED);
  });
});
