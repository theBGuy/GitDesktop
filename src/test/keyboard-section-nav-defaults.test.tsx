import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, describe, expect, it, vi } from "vitest";
import { resolveBody } from "@/features/help/resolve-body";
import { KeyboardSection } from "@/features/settings/KeyboardSection";
import { settingsFormOpts } from "@/features/settings/settings-form";
import { useAppForm } from "@/lib/form";
import { formatBinding } from "@/lib/hotkeys/binding";
import { effectiveBindings } from "@/lib/hotkeys/default-binding";
import { unmockedCommands } from "./setup";

// The Settings keyboard section resolves the draft the way the listener resolves
// saved settings: an override that takes another action's default leaves that
// action unbound, without writing anything for it.
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
  saveSettingsPatch: vi.fn(),
}));

const OVERRIDE: Record<string, string | null> = {
  "show-branches": "alt+left",
};
const ALT_LEFT = formatBinding("alt+left");

let hotkeys: () => Record<string, string | null>;

function Host({
  hotkeys: initial = OVERRIDE,
}: {
  hotkeys?: Record<string, string | null>;
}) {
  const form = useAppForm({
    ...settingsFormOpts,
    defaultValues: { ...settingsFormOpts.defaultValues, hotkeys: initial },
  });
  hotkeys = () => form.state.values.hotkeys;
  return <KeyboardSection form={form} />;
}

const shortcut = (label: string) =>
  screen.getByRole("button", { name: new RegExp(`^Shortcut for ${label}:`) });
const reset = (label: string) =>
  screen.getByRole("button", { name: `Reset ${label} to default` });

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("Settings → Keyboard over an override that takes Go back's default", () => {
  it("reads Go back as unbound, with nothing to reset", () => {
    render(<Host />);
    expect(shortcut("Go back")).toHaveAccessibleName(
      "Shortcut for Go back: unbound. Click to change.",
    );
    expect(reset("Go back")).toHaveClass("invisible");
    expect(within(shortcut("Show branches")).getByText(ALT_LEFT)).toBeTruthy();
  });

  it("recording Alt+Left on Go back takes it from Show branches", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(shortcut("Go back"));
    await user.keyboard("{Alt>}{ArrowLeft}{/Alt}");
    expect(shortcut("Go back")).toHaveAccessibleName(
      `Shortcut for Go back: ${ALT_LEFT}. Click to change.`,
    );
    expect(shortcut("Show branches")).toHaveAccessibleName(
      "Shortcut for Show branches: unbound. Click to change.",
    );
    // Shown, and announced through the section's status region.
    expect(
      screen.getAllByText(
        `${ALT_LEFT} was taken from "Show branches", which is now unbound.`,
      ),
    ).toHaveLength(2);
    // Go back is back on its own default, so it stores nothing.
    expect(hotkeys()).toEqual({ "show-branches": null });
  });

  it("clearing Go back stores an explicit unbound; its reset leaves it yielding", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(shortcut("Go back"));
    await user.keyboard("{Backspace}");
    expect(hotkeys()).toEqual({ ...OVERRIDE, "go-back": null });
    expect(reset("Go back")).not.toHaveClass("invisible");

    await user.click(reset("Go back"));
    expect(hotkeys()).toEqual(OVERRIDE);
    expect(shortcut("Go back")).toHaveAccessibleName(
      "Shortcut for Go back: unbound. Click to change.",
    );
    expect(reset("Go back")).toHaveClass("invisible");
    expect(shortcut("Show branches")).toHaveAccessibleName(
      `Shortcut for Show branches: ${ALT_LEFT}. Click to change.`,
    );
  });

  const yieldNote = `"Go back" stays unbound: ${ALT_LEFT} is bound to "Show branches".`;

  async function clearThenResetGoBack() {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(shortcut("Go back"));
    await user.keyboard("{Backspace}");
    await user.click(reset("Go back"));
    return user;
  }

  it("a reset that leaves Go back yielding says which action holds its key", async () => {
    await clearThenResetGoBack();
    // Shown, and announced through the section's status region.
    expect(screen.getAllByText(yieldNote)).toHaveLength(2);
  });

  it("a reset whose default is free posts no note", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(reset("Show branches"));
    expect(hotkeys()).toEqual({});
    expect(screen.queryByText(/stays unbound/)).toBeNull();
  });

  it("the reset's note goes away once the draft changes again", async () => {
    const user = await clearThenResetGoBack();
    expect(screen.getAllByText(yieldNote)).toHaveLength(2);
    await user.click(reset("Show branches"));
    expect(screen.queryByText(yieldNote)).toBeNull();
  });

  it("a reset that leaves Go back yielding lands on its shortcut, reading unbound", async () => {
    await clearThenResetGoBack();
    expect(document.activeElement).toBe(shortcut("Go back"));
    expect(shortcut("Go back")).toHaveAccessibleName(
      "Shortcut for Go back: unbound. Click to change.",
    );
  });
});

const filterBox = () =>
  screen.getByRole("textbox", { name: "Filter shortcuts" });
const resetAll = () =>
  screen.getByRole("button", { name: "Reset all to defaults" });
const recordingRow = () =>
  screen.queryByRole("button", { name: /^Recording shortcut for/ });
const reasonOf = (button: HTMLElement) => {
  const ids = button.getAttribute("aria-describedby")?.split(" ") ?? [];
  return ids.map((id) => document.getElementById(id)?.textContent).join(" ");
};
const MOD_B = formatBinding("mod+b");

describe("Settings → Keyboard keeps focus through a reset", () => {
  it("a clicked reset lands on the row's shortcut, showing the default", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(reset("Show branches"));
    expect(document.activeElement).toBe(shortcut("Show branches"));
    expect(shortcut("Show branches")).toHaveAccessibleName(
      `Shortcut for Show branches: ${MOD_B}. Click to change.`,
    );
  });

  it("a reset pressed with Enter lands the same way", async () => {
    const user = userEvent.setup();
    render(<Host />);
    reset("Show branches").focus();
    await user.keyboard("{Enter}");
    expect(hotkeys()).toEqual({});
    expect(document.activeElement).toBe(shortcut("Show branches"));
    expect(recordingRow()).toBeNull();
  });

  it("a reset whose row the filter no longer lists lands in the filter", async () => {
    const user = userEvent.setup();
    render(<Host hotkeys={{ "go-back": null }} />);
    await user.type(filterBox(), "unbound");
    expect(shortcut("Go back")).toBeInTheDocument();
    await user.click(reset("Go back"));
    expect(hotkeys()).toEqual({});
    expect(
      screen.queryByRole("button", { name: /^Shortcut for Go back:/ }),
    ).toBeNull();
    expect(document.activeElement).toBe(filterBox());
  });

  it("the reset arrow transitions colors only, shown or hidden", () => {
    render(<Host />);
    for (const label of ["Show branches", "Go back"]) {
      expect(reset(label)).toHaveClass("transition-colors");
      expect(reset(label)).not.toHaveClass("transition-all");
    }
    expect(reset("Go back")).toHaveClass("invisible");
  });

  it("a reset ends recording on its own row", async () => {
    const user = userEvent.setup();
    render(<Host hotkeys={{ "go-back": null }} />);
    await user.click(shortcut("Go back"));
    expect(recordingRow()).not.toBeNull();
    await user.click(reset("Go back"));
    expect(recordingRow()).toBeNull();
    expect(document.activeElement).toBe(shortcut("Go back"));
    await user.keyboard("x");
    expect(hotkeys()).toEqual({});
  });

  it("a reset ends recording on another row and lands on the reset row", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(shortcut("Go back"));
    expect(recordingRow()).not.toBeNull();
    await user.click(reset("Show branches"));
    expect(recordingRow()).toBeNull();
    expect(document.activeElement).toBe(shortcut("Show branches"));
    await user.keyboard("x");
    expect(hotkeys()).toEqual({});
  });

  it("a reset click that moves no focus leaves focus where it was", () => {
    render(<Host />);
    filterBox().focus();
    fireEvent.click(reset("Show branches"));
    expect(hotkeys()).toEqual({});
    expect(document.activeElement).toBe(filterBox());
  });

  it("a reset that took no focus leaves no landing for a later commit", () => {
    render(<Host />);
    filterBox().focus();
    fireEvent.click(reset("Show branches"));
    filterBox().blur();
    expect(document.activeElement).toBe(document.body);
    // A later commit while focus is lost, the row still listed.
    fireEvent.change(filterBox(), { target: { value: "show" } });
    expect(shortcut("Show branches")).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  it("Reset all keeps focus on itself and then explains why it is held", async () => {
    const user = userEvent.setup();
    render(<Host />);
    const btn = resetAll();
    expect(btn).not.toHaveAttribute("aria-disabled");
    await user.click(btn);
    expect(hotkeys()).toEqual({});
    expect(resetAll()).toBe(btn);
    expect(document.activeElement).toBe(btn);
    expect(btn).toHaveAttribute("aria-disabled", "true");
    expect(btn).not.toBeDisabled();
    expect(reasonOf(btn)).toBe("Every shortcut is at its default");
  });

  it("a press on the held Reset all does nothing", async () => {
    const user = userEvent.setup();
    render(<Host hotkeys={{}} />);
    // A press that went through would end this recording.
    await user.click(shortcut("Go back"));
    expect(recordingRow()).not.toBeNull();
    await user.click(resetAll());
    expect(recordingRow()).not.toBeNull();
  });

  it("Reset all is held from the first render when nothing is overridden", () => {
    render(<Host hotkeys={{}} />);
    expect(resetAll()).toHaveAttribute("aria-disabled", "true");
    expect(resetAll()).not.toBeDisabled();
    expect(reasonOf(resetAll())).toBe("Every shortcut is at its default");
  });

  it("Reset all ends a recording", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(shortcut("Go back"));
    expect(recordingRow()).not.toBeNull();
    await user.click(resetAll());
    expect(recordingRow()).toBeNull();
  });

  it("an Enter still held from the reset doesn't start recording on the landing", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(reset("Show branches"));
    const landed = shortcut("Show branches");
    expect(fireEvent.keyDown(landed, { key: "Enter", repeat: true })).toBe(
      false,
    );
    expect(recordingRow()).toBeNull();
    expect(fireEvent.keyDown(landed, { key: "Enter" })).toBe(true);
  });

  it("a held Space resets once at release and lands without recording", async () => {
    const user = userEvent.setup();
    render(<Host />);
    reset("Show branches").focus();
    await user.keyboard("{ >3/}");
    expect(hotkeys()).toEqual({});
    expect(document.activeElement).toBe(shortcut("Show branches"));
    expect(recordingRow()).toBeNull();
  });
});

const ENTER_REFUSAL = /^Enter activates the focused control/;

describe("Settings → Keyboard recording ignores a held key", () => {
  /** Starts recording on Go back by click, as the first Enter of a held press would. */
  async function recordGoBack() {
    const user = userEvent.setup();
    render(<Host hotkeys={{}} />);
    await user.click(shortcut("Go back"));
    const row = recordingRow();
    expect(row).not.toBeNull();
    return row as HTMLElement;
  }
  const held = (target: HTMLElement, init: KeyboardEventInit) =>
    fireEvent.keyDown(target, { ...init, repeat: true });

  it("an Enter still held after starting the recording posts no refusal", async () => {
    const row = await recordGoBack();
    for (let i = 0; i < 3; i++) expect(held(row, { key: "Enter" })).toBe(false);
    expect(recordingRow()).toBe(row);
    expect(screen.queryByText(ENTER_REFUSAL)).toBeNull();
    expect(hotkeys()).toEqual({});
    // A fresh Enter is still refused, and recording carries on.
    expect(fireEvent.keyDown(row, { key: "Enter" })).toBe(false);
    expect(screen.getAllByText(ENTER_REFUSAL).length).toBeGreaterThan(0);
    expect(recordingRow()).toBe(row);
    expect(hotkeys()).toEqual({});
  });

  it("an Enter held on the shortcut leaves it recording and refuses nothing", async () => {
    const user = userEvent.setup();
    render(<Host hotkeys={{}} />);
    shortcut("Go back").focus();
    await user.keyboard("{Enter>3}");
    expect(recordingRow()).not.toBeNull();
    expect(screen.queryByText(ENTER_REFUSAL)).toBeNull();
    await user.keyboard("{/Enter}");
    expect(recordingRow()).not.toBeNull();
    expect(hotkeys()).toEqual({});
  });

  it("a held modifier's repeats wait, and a fresh K then binds", async () => {
    const row = await recordGoBack();
    const user = userEvent.setup();
    // user-event marks every press after the first `repeat`.
    await user.keyboard("{Control>3}");
    expect(recordingRow()).toBe(row);
    expect(hotkeys()).toEqual({});
    await user.keyboard("k{/Control}");
    expect(recordingRow()).toBeNull();
    expect(hotkeys()["go-back"]).toBe("mod+k");
  });

  it("held letters, Escape and Backspace neither bind, cancel nor unbind", async () => {
    const row = await recordGoBack();
    for (const init of [
      { key: "k", code: "KeyK" },
      { key: "k", code: "KeyK", altKey: true },
      { key: "Escape" },
      { key: "Backspace" },
      { key: "Delete" },
    ]) {
      expect(held(row, init)).toBe(false);
      expect(recordingRow()).toBe(row);
    }
    expect(hotkeys()).toEqual({});
    expect(screen.queryByText(/stays quiet|so this shortcut needs/)).toBeNull();
  });

  it.each([
    ["F1", "{F1}", "f1", null],
    ["F8", "{F8}", "f8", null],
    ["Shift+F9", "{Shift>}{F9}{/Shift}", "shift+f9", null],
    [
      "Shift+F10",
      "{Shift>}{F10}{/Shift}",
      "shift+f10",
      "Shift+F10 stays quiet while you're typing, and fires anywhere else.",
    ],
    [
      "Q",
      "q",
      "q",
      "Q stays quiet while you're typing or in a menu or picker, and fires anywhere else.",
    ],
  ])(
    "%s is recorded, noted only where it stays quiet",
    async (_, keys, binding, note) => {
      await recordGoBack();
      // Where the app's own listener sits: a recorded F1 never opens the guide.
      const heard = vi.fn();
      window.addEventListener("keydown", heard);
      await userEvent.setup().keyboard(keys);
      window.removeEventListener("keydown", heard);
      expect(heard).not.toHaveBeenCalled();
      expect(recordingRow()).toBeNull();
      expect(hotkeys()["go-back"]).toBe(binding);
      if (note === null) expect(screen.queryByText(/stays quiet/)).toBeNull();
      else expect(screen.getAllByText(note)).toHaveLength(2);
    },
  );

  // The recorder stops the press short of the reload guard, so it prevents it itself.
  it.each([
    ["F5", "{F5}", "f5"],
    ["Ctrl+R", "{Control>}r{/Control}", "mod+r"],
  ])("%s is recorded without reloading the app", async (_, keys, binding) => {
    await recordGoBack();
    const pressed: KeyboardEvent[] = [];
    const record = (e: KeyboardEvent) => pressed.push(e);
    document.addEventListener("keydown", record, true);
    window.addEventListener("keydown", record, true);
    await userEvent.setup().keyboard(keys);
    document.removeEventListener("keydown", record, true);
    window.removeEventListener("keydown", record, true);
    expect(pressed.at(-1)?.defaultPrevented).toBe(true);
    expect(hotkeys()["go-back"]).toBe(binding);
  });

  it("a fresh Escape cancels and a fresh Backspace unbinds", async () => {
    const row = await recordGoBack();
    expect(fireEvent.keyDown(row, { key: "Escape" })).toBe(false);
    expect(recordingRow()).toBeNull();
    expect(hotkeys()).toEqual({});
    fireEvent.click(shortcut("Go back"));
    expect(
      fireEvent.keyDown(recordingRow() as HTMLElement, { key: "Backspace" }),
    ).toBe(false);
    expect(recordingRow()).toBeNull();
    expect(hotkeys()).toEqual({ "go-back": null });
  });

  it("Tab cancels without being prevented, held or fresh", async () => {
    const row = await recordGoBack();
    expect(held(row, { key: "Tab" })).toBe(true);
    expect(recordingRow()).toBeNull();
    fireEvent.click(shortcut("Go back"));
    expect(
      fireEvent.keyDown(recordingRow() as HTMLElement, { key: "Tab" }),
    ).toBe(true);
    expect(recordingRow()).toBeNull();
    expect(hotkeys()).toEqual({});
  });
});

describe("the user guide's Go back token", () => {
  it("reads as unbound while Go back yields its default to another action", () => {
    expect(
      resolveBody("Press {{kbd:go-back}}.", true, effectiveBindings(OVERRIDE)),
    ).toBe("Press unbound.");
    expect(
      resolveBody("Press {{kbd:go-back}}.", true, effectiveBindings({})),
    ).toBe(`Press ${ALT_LEFT}.`);
  });
});
