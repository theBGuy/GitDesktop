// Function keys in a text field, through the real window listener, and the guard
// that keeps the webview's reload keys from dropping what was typed.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useFilterChord } from "@/features/agent/panel/filter-chord";
import { firesInEditable } from "@/lib/hotkeys/binding";
import {
  useEffectiveBindings,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { ACTIONS, type ActionId } from "@/lib/hotkeys/registry";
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

const KEYS = Array.from({ length: 24 }, (_, i) => i + 1).flatMap((n) => [
  { binding: `f${n}`, key: `F${n}`, n, shiftKey: false },
  { binding: `shift+f${n}`, key: `F${n}`, n, shiftKey: true },
]);
const FIELD_MENU = "shift+f10";

let hotkeys: Record<string, string | null> = {};

beforeEach(() => {
  platformIs.windows = true;
  hotkeys = {};
  vi.mocked(loadSettings).mockImplementation(async () => ({
    ...structuredClone(DEFAULT_SETTINGS),
    hotkeys,
  }));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

// The flags of user-event's own press with Ctrl held, since the platform
// modifier is never spelled here: the reload chords are the physical Ctrl key's.
const ctrlDown: KeyboardEventInit = {};
beforeAll(async () => {
  let pressed: KeyboardEvent | undefined;
  const record = (e: KeyboardEvent) => {
    if (e.key === "k") pressed = e;
  };
  window.addEventListener("keydown", record);
  await userEvent.setup().keyboard("{Control>}k{/Control}");
  window.removeEventListener("keydown", record);
  if (pressed === undefined) throw new Error("no key recorded");
  for (const flag of Object.getOwnPropertyNames(KeyboardEvent.prototype))
    if (flag.endsWith("Key"))
      Object.assign(ctrlDown, { [flag]: pressed[flag as keyof KeyboardEvent] });
});

type Init = KeyboardEventInit & { ctrl?: true };

/** Every key code the webview reports for the keys pressed here. */
const codeOf = (key: string) =>
  /^F\d+$/.test(key)
    ? 111 + Number(key.slice(1))
    : key.toUpperCase().charCodeAt(0);

function press(target: EventTarget, key: string, init: Init = {}) {
  const { ctrl, ...rest } = init;
  const event = new KeyboardEvent("keydown", {
    key,
    code: key,
    keyCode: codeOf(key),
    bubbles: true,
    cancelable: true,
    ...(ctrl ? ctrlDown : {}),
    ...rest,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

/** Renders `ui` once the effective binding of `id` reads `binding`. */
async function mount(
  ui: ReactNode,
  id: ActionId = "fetch",
  binding: string | null = "f5",
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Probe id={id} />
      {ui}
    </QueryClientProvider>,
  );
  await screen.findByText(`binding: ${binding ?? "none"}`);
}

function Probe({ id }: { id: ActionId }) {
  useHotkeysListener();
  return <span>{`binding: ${useEffectiveBindings().get(id) ?? "none"}`}</span>;
}

function Action({
  id,
  run,
  enabled,
}: {
  id: ActionId;
  run: () => void;
  enabled?: boolean;
}) {
  useHotkeyAction(id, run, enabled);
  return null;
}

function Fields() {
  return (
    <>
      <input aria-label="input" />
      <textarea aria-label="textarea" />
      {/* jsdom has no isContentEditable, which the webview reports. */}
      <div
        contentEditable
        suppressContentEditableWarning
        data-testid="editable"
        ref={(el) => {
          if (el)
            Object.defineProperty(el, "isContentEditable", {
              value: true,
              configurable: true,
            });
        }}
      />
    </>
  );
}

const FIELDS: [string, () => HTMLElement][] = [
  ["an input", () => screen.getByLabelText("input")],
  ["a textarea", () => screen.getByLabelText("textarea")],
  ["a contenteditable", () => screen.getByTestId("editable")],
];

describe("which bindings fire in a text field", () => {
  it.each(KEYS)("$binding", ({ binding }) => {
    expect(firesInEditable(binding)).toBe(binding !== FIELD_MENU);
  });

  it.each([
    "a",
    "shift+a",
    "5",
    "f",
    "shift+f",
    "space",
    "enter",
    "shift+enter",
    "insert",
    "f0",
    "f25",
    "f100",
    "mod+z",
    "mod+shift+v",
  ])("%s doesn't", (binding) => {
    expect(firesInEditable(binding)).toBe(false);
  });

  it.each(["mod+f", "alt+left", "mod+shift+f10", "alt+f4"])(
    "%s still does",
    (binding) => {
      expect(firesInEditable(binding)).toBe(true);
    },
  );
});

describe("a key bound to an action, pressed in a text field", () => {
  // One action per key, so one render covers all 48 in each field.
  const bound = KEYS.map((k, i) => ({ ...k, id: ACTIONS[i].id as ActionId }));

  it.each(FIELDS)("every function key runs its action in %s", async (_, at) => {
    hotkeys = Object.fromEntries(bound.map((b) => [b.id, b.binding]));
    const ran: string[] = [];
    await mount(
      <>
        {bound.map((b) => (
          <Action key={b.id} id={b.id} run={() => ran.push(b.binding)} />
        ))}
        <Fields />
      </>,
      bound[0].id,
      "f1",
    );
    const prevented = KEYS.filter(
      ({ key, shiftKey }) => press(at(), key, { shiftKey }).defaultPrevented,
    ).map((k) => k.binding);
    const expected = KEYS.map((k) => k.binding).filter((b) => b !== FIELD_MENU);
    expect(ran).toEqual(expected);
    expect(prevented).toEqual(expected);
    // Positive control: outside a field the menu key runs its action too.
    press(document.body, "F10", { shiftKey: true });
    expect(ran.at(-1)).toBe(FIELD_MENU);
  });

  it.each([
    ["a letter", "q", "q"],
    ["a digit", "5", "5"],
    ["Space", "space", " "],
  ])("%s stays the field's", async (_, binding, key) => {
    hotkeys = { fetch: binding };
    const run = vi.fn();
    await mount(
      <>
        <Action id="fetch" run={run} />
        <Fields />
      </>,
      "fetch",
      binding,
    );
    for (const [, at] of FIELDS)
      expect(press(at(), key).defaultPrevented).toBe(false);
    expect(run).not.toHaveBeenCalled();
    press(document.body, key);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a held key and a key inside a composition run nothing", async () => {
    const run = vi.fn();
    await mount(
      <>
        <Action id="show-help" run={run} />
        <Fields />
      </>,
    );
    const input = screen.getByLabelText("input");
    press(input, "F1", { repeat: true });
    press(input, "F1", { isComposing: true });
    press(input, "F1", { keyCode: 229 });
    expect(run).not.toHaveBeenCalled();
    press(input, "F1");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("F3 runs the action a user bound to it", async () => {
    hotkeys = { fetch: "f3" };
    const run = vi.fn();
    await mount(
      <>
        <Action id="fetch" run={run} />
        <Fields />
      </>,
      "fetch",
      "f3",
    );
    press(screen.getByLabelText("input"), "F3");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("the agent's file filter chord answers from a field in its pane", async () => {
    hotkeys = { "focus-filter": "f8" };
    const run = vi.fn((_: ReactKeyboardEvent<HTMLElement>) => undefined);
    function Pane() {
      const onKeyDown = useFilterChord(run);
      return (
        <section onKeyDown={onKeyDown}>
          <Fields />
        </section>
      );
    }
    await mount(<Pane />, "focus-filter", "f8");
    expect(
      press(screen.getByLabelText("textarea"), "F8").defaultPrevented,
    ).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("F1 in a dialog's field", () => {
  it("opens no guide behind the dialog", async () => {
    const openHelp = vi.fn();
    await mount(
      <>
        <Action id="show-help" run={openHelp} />
        <Dialog open>
          <DialogContent>
            <DialogTitle>Clone</DialogTitle>
            <input aria-label="address" />
          </DialogContent>
        </Dialog>
      </>,
    );
    expect(press(screen.getByLabelText("address"), "F1").defaultPrevented).toBe(
      true,
    );
    expect(openHelp).not.toHaveBeenCalled();
  });
});

describe("the webview's reload keys on Windows", () => {
  const RELOADS: [string, string, Init][] = [
    ["F5", "F5", {}],
    ["Shift+F5", "F5", { shiftKey: true }],
    ["Ctrl+F5", "F5", { ctrl: true }],
    ["Ctrl+R", "r", { ctrl: true }],
    ["Ctrl+Shift+R", "R", { ctrl: true, shiftKey: true }],
    // The letter key R on a Russian layout.
    [
      "Ctrl+R on a Russian layout",
      String.fromCharCode(0x43a),
      { ctrl: true, keyCode: 82 },
    ],
  ];

  it.each(RELOADS)(
    "%s is prevented with no action live, in a field and out",
    async (_, key, init) => {
      await mount(<Fields />);
      for (const [, at] of FIELDS)
        expect(press(at(), key, init).defaultPrevented).toBe(true);
      expect(press(document.body, key, init).defaultPrevented).toBe(true);
      expect(
        press(document.body, key, { ...init, repeat: true }).defaultPrevented,
      ).toBe(true);
    },
  );

  it("F5 in a field fetches", async () => {
    const run = vi.fn();
    await mount(
      <>
        <Action id="fetch" run={run} />
        <Fields />
      </>,
    );
    expect(press(screen.getByLabelText("input"), "F5").defaultPrevented).toBe(
      true,
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+R in a field runs the shortcut it is bound to, once", async () => {
    const run = vi.fn();
    await mount(
      <>
        <Action id="create-pr" run={run} />
        <Fields />
      </>,
      "create-pr",
      "mod+r",
    );
    const event = press(screen.getByLabelText("input"), "r", { ctrl: true });
    expect(event.defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  // Off Windows nothing but the shortcut itself keeps the key.
  it.each([true, false])(
    "F5 in a field is prevented while Fetch is disabled (Windows: %s)",
    async (windows) => {
      platformIs.windows = windows;
      const run = vi.fn();
      await mount(
        <>
          <Action id="fetch" run={run} enabled={false} />
          <Fields />
        </>,
      );
      expect(press(screen.getByLabelText("input"), "F5").defaultPrevented).toBe(
        true,
      );
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("an F5 something on screen already took runs nothing", async () => {
    const run = vi.fn();
    await mount(
      <>
        <Action id="fetch" run={run} />
        <input aria-label="taker" onKeyDown={(e) => e.preventDefault()} />
      </>,
    );
    press(screen.getByLabelText("taker"), "F5");
    expect(run).not.toHaveBeenCalled();
  });

  // The Markdown editor, the palette and the board stop a composing key there.
  it("F5 inside a composition is prevented where a surface stops the key", async () => {
    const run = vi.fn();
    await mount(
      <>
        <Action id="fetch" run={run} />
        <input aria-label="stopper" onKeyDown={(e) => e.stopPropagation()} />
        <Fields />
      </>,
    );
    const composing = { isComposing: true };
    const stopper = screen.getByLabelText("stopper");
    expect(press(stopper, "F5", composing).defaultPrevented).toBe(true);
    const input = screen.getByLabelText("input");
    expect(press(input, "F5", composing).defaultPrevented).toBe(true);
    for (const shiftKey of [false, true])
      expect(
        press(stopper, "r", { ...composing, ctrl: true, shiftKey })
          .defaultPrevented,
      ).toBe(true);
    // Controls: the input method's own key, and another key it composes with.
    expect(
      press(input, "F5", { isComposing: true, keyCode: 229 }).defaultPrevented,
    ).toBe(false);
    expect(press(input, "F6", composing).defaultPrevented).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("leaves every reload chord alone once the app's listener is gone", async () => {
    await mount(<Fields />);
    cleanup();
    for (const [, key, init] of RELOADS)
      for (const isComposing of [false, true])
        expect(
          press(document.body, key, { ...init, isComposing }).defaultPrevented,
        ).toBe(false);
  });

  it.each([
    ["the letter r", "r", {}],
    ["R with Shift", "R", { shiftKey: true }],
    ["Alt+F5", "F5", { altKey: true }],
    [
      "a character typed with AltGr on the R key",
      "r",
      { ctrl: true, altKey: true },
    ],
    ["F6", "F6", {}],
  ] as [string, string, Init][])(
    "%s keeps its default",
    async (_, key, init) => {
      await mount(<Fields />);
      expect(
        press(screen.getByLabelText("input"), key, init).defaultPrevented,
      ).toBe(false);
    },
  );

  it.each(RELOADS)("%s is left alone off Windows", async (_, key, init) => {
    platformIs.windows = false;
    await mount(<Fields />);
    expect(press(document.body, key, init).defaultPrevented).toBe(false);
    expect(
      press(document.body, key, { ...init, isComposing: true })
        .defaultPrevented,
    ).toBe(false);
  });
});
