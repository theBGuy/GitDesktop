import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, type ReactNode, useRef, useState } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  CommandPalette,
  type PaletteOpener,
  readPaletteOpener,
} from "@/features/shortcuts/CommandPalette";
import { dispatchShortcut } from "@/lib/hotkeys/dispatch-shortcut";
import { useHotkeyAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

// With `off` set, the palette's popup gets `finalFocus={false}`, so these
// tests see only the palette's own return. After the input's autoFocus,
// Base UI has no opener recorded for this palette and can fall back to
// an earlier connected target.
const baseUiReturn = vi.hoisted(() => ({ off: true }));

vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/components/ui/dialog")>();
  function DialogContent(props: ComponentProps<typeof actual.DialogContent>) {
    return (
      <actual.DialogContent
        {...props}
        {...(baseUiReturn.off ? { finalFocus: false } : {})}
      />
    );
  }
  return { ...actual, DialogContent };
});

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

beforeEach(() => {
  baseUiReturn.off = true;
  vi.mocked(loadSettings).mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
});

afterEach(() => {
  baseUiReturn.off = true;
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

// The palette's open state and opener capture, as App.tsx wires them.
function PaletteHost() {
  useHotkeysListener();
  const [open, setOpen] = useState(false);
  const openerRef = useRef<PaletteOpener | null>(null);
  useHotkeyAction("command-palette", () => {
    openerRef.current = readPaletteOpener();
    setOpen(true);
  });
  return (
    <CommandPalette open={open} onOpenChange={setOpen} openerRef={openerRef} />
  );
}

function SettingsAction({ run }: { run: () => void }) {
  useHotkeyAction("open-settings", run);
  return null;
}

function renderPalette(
  children: ReactNode,
  run: () => void = vi.fn(),
): ReturnType<typeof render> {
  return render(
    <Providers>
      {children}
      <SettingsAction run={run} />
      <PaletteHost />
    </Providers>,
  );
}

async function openFrom(opener: PaletteOpener) {
  act(() => opener.focus());
  act(() => {
    dispatchShortcut("command-palette");
  });
  const search = await screen.findByRole("textbox", {
    name: "Search commands",
  });
  await waitFor(() => expect(document.activeElement).toBe(search));
}

async function paletteClosed() {
  await waitFor(() =>
    expect(
      screen.queryByRole("textbox", { name: "Search commands" }),
    ).toBeNull(),
  );
}

// A chart surface with a tab stop, as Recharts' accessibility layer renders.
const chart = (
  <svg tabIndex={0} role="img" aria-label="Chart">
    <title>Chart</title>
  </svg>
);

describe("the command palette returns focus to its opener", () => {
  it("Escape returns focus to the opener button", async () => {
    renderPalette(<button type="button">Opener</button>);
    const opener = screen.getByRole("button", { name: "Opener" });
    await openFrom(opener);
    await userEvent.keyboard("{Escape}");
    await paletteClosed();
    expect(document.activeElement).toBe(opener);
  });

  it("Escape returns focus to an opener input with its caret kept", async () => {
    renderPalette(
      <input aria-label="Opener field" defaultValue="hello world" />,
    );
    const field = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Opener field",
    });
    act(() => {
      field.focus();
      field.setSelectionRange(3, 3);
    });
    await openFrom(field);
    await userEvent.keyboard("{Escape}");
    await paletteClosed();
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([3, 3]);
  });

  it("a pick runs its action with focus already back on the opener", async () => {
    let focusAtRun: Element | null = null;
    const run = vi.fn(() => {
      focusAtRun = document.activeElement;
    });
    renderPalette(<button type="button">Opener</button>, run);
    const opener = screen.getByRole("button", { name: "Opener" });
    await openFrom(opener);
    await userEvent.keyboard("Open settings");
    await screen.findByRole("button", { name: /Open settings/ });
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(focusAtRun).toBe(opener);
    await paletteClosed();
    expect(document.activeElement).toBe(opener);
  });

  it("an outside press leaves focus where the press put it", async () => {
    // This press targets the modal palette's backdrop (Base UI's dialog
    // outsidePress). The backdrop takes no focus, so the press leaves focus
    // on <body> and the palette must not pull it back to the opener. Production's
    // own finalFocus reaches Base UI here. Skip React's bare autoFocus call
    // so Base UI records the connected opener before its own initial focus
    // moves to Search. Without suppression it would return to that button.
    // Base UI permits focus return on a nested popup's outside press or a
    // virtual press, and otherwise only where focus() reads `preventScroll`
    // (FloatingFocusManager, 1.10.0). The return still depends on finalFocus,
    // the target and the active element. This press is top-level and, under
    // jsdom, never virtual, so the spy reads the option to permit the return.
    baseUiReturn.off = false;
    const focus = HTMLElement.prototype.focus;
    const spy = vi
      .spyOn(HTMLElement.prototype, "focus")
      .mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
        if (this instanceof HTMLInputElement && options === undefined) return;
        void options?.preventScroll;
        focus.call(this, options);
      });
    onTestFinished(() => spy.mockRestore());
    renderPalette(<button type="button">Opener</button>);
    const opener = screen.getByRole("button", { name: "Opener" });
    await openFrom(opener);
    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"]',
    );
    expect(backdrop).not.toBeNull();
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(backdrop as HTMLElement);
    await paletteClosed();
    expect(document.activeElement).not.toBe(opener);
    expect(document.activeElement).toBe(document.body);
  });

  it("an opener removed while open: closing neither throws nor focuses a detached node", async () => {
    // Base UI's own return is the fallback here, so it stays on.
    baseUiReturn.off = false;
    function Removable() {
      const [shown, setShown] = useState(true);
      return (
        <>
          {shown && <button type="button">Opener</button>}
          <button
            type="button"
            data-testid="remove"
            onClick={() => setShown(false)}
          >
            Remove
          </button>
        </>
      );
    }
    renderPalette(<Removable />);
    const opener = screen.getByRole("button", { name: "Opener" });
    await openFrom(opener);
    const remove = screen.getByTestId("remove");
    act(() => remove.click());
    expect(opener.isConnected).toBe(false);
    // jsdom ignores focus() on a detached node, so only a spy sees the call.
    const focus = vi.spyOn(opener, "focus");
    await userEvent.keyboard("{Escape}");
    await paletteClosed();
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement?.isConnected).toBe(true);
  });

  it("Escape returns focus to a focusable SVG opener", async () => {
    renderPalette(chart);
    const opener = screen.getByRole("img", { name: "Chart" });
    expect(opener).toBeInstanceOf(SVGElement);
    await openFrom(opener as unknown as SVGElement);
    await userEvent.keyboard("{Escape}");
    await paletteClosed();
    expect(document.activeElement).toBe(opener);
  });

  it("a pick runs its action with focus already back on an SVG opener", async () => {
    let focusAtRun: Element | null = null;
    const run = vi.fn(() => {
      focusAtRun = document.activeElement;
    });
    renderPalette(chart, run);
    const opener = screen.getByRole("img", { name: "Chart" });
    await openFrom(opener as unknown as SVGElement);
    await userEvent.keyboard("Open settings");
    await screen.findByRole("button", { name: /Open settings/ });
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(focusAtRun).toBe(opener);
  });
});

describe("readPaletteOpener", () => {
  it("records no opener while <body> has focus", () => {
    render(<button type="button">Elsewhere</button>);
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    expect(readPaletteOpener()).toBeNull();
  });

  it("records a focused HTML control and a focused SVG surface", () => {
    render(
      <>
        <button type="button">Control</button>
        {chart}
      </>,
    );
    const control = screen.getByRole("button", { name: "Control" });
    act(() => control.focus());
    expect(readPaletteOpener()).toBe(control);
    const svg = screen.getByRole("img", { name: "Chart" });
    act(() => (svg as unknown as SVGElement).focus());
    expect(readPaletteOpener()).toBe(svg);
  });
});

describe("a held key that closed the palette never reaches the opener", () => {
  function renderTextareaOpener(run?: () => void) {
    const seen = vi.fn();
    renderPalette(<textarea aria-label="Description" onKeyDown={seen} />, run);
    const field = screen.getByRole("textbox", { name: "Description" });
    return { field, seen };
  }

  // True when nothing default-prevented the keydown.
  function keyDown(target: Element, key: string, repeat: boolean) {
    return fireEvent.keyDown(target, { key, code: key, repeat });
  }

  function enterDown(target: Element, repeat: boolean) {
    return keyDown(target, "Enter", repeat);
  }

  async function pickOpenSettings(keys: string) {
    await userEvent.keyboard("Open settings");
    await screen.findByRole("button", { name: /Open settings/ });
    await userEvent.keyboard(keys);
  }

  it("swallows the repeats until that Enter's keyup, then lets a fresh Enter through", async () => {
    const { field, seen } = renderTextareaOpener();
    await openFrom(field);
    // Press without release: the pick returns focus to the field mid-press.
    await pickOpenSettings("{Enter>}");
    expect(document.activeElement).toBe(field);
    expect(enterDown(field, true)).toBe(false);
    expect(enterDown(field, true)).toBe(false);
    expect(seen).not.toHaveBeenCalled();
    fireEvent.keyUp(field, { key: "Enter", code: "Enter" });
    // The keyup alone ended it: a repeat after it is no longer swallowed.
    expect(enterDown(field, true)).toBe(true);
    expect(enterDown(field, false)).toBe(true);
    expect(seen).toHaveBeenCalledTimes(2);
    await paletteClosed();
  });

  it("a held Enter on a Tab-focused result picks once and its repeats stay off the opener", async () => {
    const run = vi.fn();
    const { field, seen } = renderTextareaOpener(run);
    await openFrom(field);
    await userEvent.keyboard("Open settings");
    const result = await screen.findByRole("button", { name: /Open settings/ });
    await userEvent.tab();
    expect(document.activeElement).toBe(result);
    await userEvent.keyboard("{Enter>}");
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(document.activeElement).toBe(field);
    expect(enterDown(field, true)).toBe(false);
    expect(enterDown(field, true)).toBe(false);
    expect(seen).not.toHaveBeenCalled();
    fireEvent.keyUp(field, { key: "Enter", code: "Enter" });
    expect(enterDown(field, false)).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    await paletteClosed();
  });

  it("a held Escape closes the palette once and its repeats stay off the opener", async () => {
    const { field, seen } = renderTextareaOpener();
    await openFrom(field);
    await userEvent.keyboard("{Escape>}");
    await paletteClosed();
    expect(document.activeElement).toBe(field);
    expect(keyDown(field, "Escape", true)).toBe(false);
    expect(keyDown(field, "Escape", true)).toBe(false);
    expect(seen).not.toHaveBeenCalled();
    fireEvent.keyUp(field, { key: "Escape", code: "Escape" });
    keyDown(field, "Escape", false);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen.mock.calls[0]?.[0]).toMatchObject({ key: "Escape" });
  });

  it("stops swallowing on a window blur, so a missed keyup can't leave it armed", async () => {
    const { field, seen } = renderTextareaOpener();
    await openFrom(field);
    await pickOpenSettings("{Enter>}");
    fireEvent.blur(window);
    expect(enterDown(field, true)).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
    await paletteClosed();
  });

  it("a row click pick swallows nothing", async () => {
    const { field, seen } = renderTextareaOpener();
    await openFrom(field);
    await userEvent.keyboard("Open settings");
    await userEvent.click(
      await screen.findByRole("button", { name: /Open settings/ }),
    );
    expect(document.activeElement).toBe(field);
    expect(keyDown(field, "s", true)).toBe(true);
    expect(enterDown(field, true)).toBe(true);
    expect(seen).toHaveBeenCalledTimes(2);
    await paletteClosed();
  });
});
