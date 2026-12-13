import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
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
  useEffectiveBindings,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

// `isWindows` is read once at import: a getter lets a case pick the platform.
const platformIs = vi.hoisted(() => ({ windows: true }));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return platformIs.windows;
  },
}));

// user-event spellings: modifiers held, then the key (doubled for a repeat).
const FIND_KEYS: [string, string[], string][] = [
  ["mod+f", ["Control"], "f"],
  ["f3", [], "F3"],
  ["shift+f3", ["Shift"], "F3"],
  ["mod+g", ["Control"], "g"],
  ["mod+shift+g", ["Control", "Shift"], "G"],
];

function chord(mods: string[], key: string, repeat = false): string {
  const down = mods.map((m) => `{${m}>}`).join("");
  const up = [...mods]
    .reverse()
    .map((m) => `{/${m}}`)
    .join("");
  return `${down}${repeat ? `{${key}>2/}` : `{${key}}`}${up}`;
}

/** Types the chord and returns the last keydown of its key, read by a window
 *  listener added after the app's, so it sees the app listener's verdict. */
async function pressChord(mods: string[], key: string, repeat = false) {
  const seen: KeyboardEvent[] = [];
  const record = (e: KeyboardEvent) => {
    if (e.key.toLowerCase() === key.toLowerCase()) seen.push(e);
  };
  window.addEventListener("keydown", record);
  await userEvent.setup().keyboard(chord(mods, key, repeat));
  window.removeEventListener("keydown", record);
  const last = seen.at(-1);
  if (!last) throw new Error(`no keydown seen for ${key}`);
  return last;
}

const userAction = vi.fn();

/** The app listener alone, a text field, and optionally an open modal. */
function Host({ modal = false }: { modal?: boolean }) {
  useHotkeysListener();
  return (
    <>
      <input aria-label="field" />
      {modal ? <div data-slot="dialog-content" data-open="" /> : null}
    </>
  );
}

/** next-conflict's handler, with its effective binding shown. */
function BindingHost() {
  useHotkeysListener();
  useHotkeyAction("next-conflict", userAction);
  const binding = useEffectiveBindings().get("next-conflict");
  return <span>{binding ?? "unbound"}</span>;
}

function renderHost(host: ReactNode = <Host />) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{host}</QueryClientProvider>,
  );
}

function press(target: EventTarget, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  platformIs.windows = true;
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
});

afterEach(() => userAction.mockReset());

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("Windows native find-key guard", () => {
  it.each(FIND_KEYS)(
    "%s is consumed with no handler live",
    async (_, mods, key) => {
      renderHost();
      expect((await pressChord(mods, key)).defaultPrevented).toBe(true);
    },
  );

  it.each(FIND_KEYS)("%s is consumed in a text field", async (_, mods, key) => {
    renderHost();
    screen.getByLabelText("field").focus();
    expect((await pressChord(mods, key)).defaultPrevented).toBe(true);
  });

  it.each(FIND_KEYS)("%s is consumed on a repeat", async (_, mods, key) => {
    renderHost();
    const event = await pressChord(mods, key, true);
    expect(event.repeat).toBe(true);
    expect(event.defaultPrevented).toBe(true);
  });

  it.each(FIND_KEYS)(
    "%s is consumed under an open modal",
    async (_, mods, key) => {
      renderHost(<Host modal />);
      expect((await pressChord(mods, key)).defaultPrevented).toBe(true);
    },
  );

  it("a non-find key with no live handler keeps its default", async () => {
    renderHost();
    expect((await pressChord(["Control"], "w")).defaultPrevented).toBe(false);
  });

  it("an input-method key is never consumed", () => {
    renderHost();
    for (const shiftKey of [false, true])
      expect(
        press(document.body, { key: "F3", code: "F3", shiftKey, keyCode: 229 })
          .defaultPrevented,
      ).toBe(false);
  });

  it("a user binding on F3 still dispatches its action once", async () => {
    vi.mocked(loadSettings).mockImplementation(async () => ({
      ...structuredClone(DEFAULT_SETTINGS),
      hotkeys: { "next-conflict": "f3" },
    }));
    renderHost(<BindingHost />);
    await screen.findByText("f3");
    expect(
      press(document.body, { key: "F3", code: "F3" }).defaultPrevented,
    ).toBe(true);
    expect(userAction).toHaveBeenCalledTimes(1);
  });

  // The guard is for the five physical chords: `mod` also reads Meta (the
  // Windows key), and F3 carries no Ctrl, Alt or Meta. The Ctrl chords above
  // are the controls.
  it.each([
    ["Meta+F", ["Meta"], "f"],
    ["Meta+G", ["Meta"], "g"],
    ["Meta+Shift+G", ["Meta", "Shift"], "G"],
    ["Ctrl+Meta+F", ["Control", "Meta"], "f"],
    ["Meta+F3", ["Meta"], "F3"],
    ["Ctrl+F3", ["Control"], "F3"],
    ["Alt+F3", ["Alt"], "F3"],
  ])("%s keeps its default on Windows", async (_, mods, key) => {
    renderHost();
    expect((await pressChord(mods, key)).defaultPrevented).toBe(false);
  });

  it.each(FIND_KEYS)("%s is left alone off Windows", async (_, mods, key) => {
    platformIs.windows = false;
    renderHost();
    expect((await pressChord(mods, key)).defaultPrevented).toBe(false);
  });
});
