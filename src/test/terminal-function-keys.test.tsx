// Function keys pressed in one of the app's own terminals, through its session, its view
// and the real xterm: the program's, never a shortcut's.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  closeLeftoverTerminals,
  disposeTerminalSessionsUnder,
  startTerminalSession,
} from "@/features/terminal/sessions";
import { Terminal } from "@/features/terminal/Terminal";
import { useHotkeyAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

const pty = vi.hoisted(() => ({
  ptyOpen: vi.fn(async () => undefined),
  ptyClose: vi.fn(async () => undefined),
  ptyWrite: vi.fn(async (_id: string, _data: string) => undefined),
  ptyResize: vi.fn(async () => undefined),
}));

vi.mock("@/lib/pty", () => pty);
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) =>
      cmd === "pty_close_all" ? Promise.resolve() : actual.invoke(cmd, args),
    ),
  };
});
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

const showHelp = vi.fn();
const fetchNow = vi.fn();
const nextConflict = vi.fn();
const previousConflict = vi.fn();

const CWD = "C:/Repos/Keys";
let seq = 0;

/** Every action a function key opens by default, live beside one terminal. */
function Host({ id }: { id: string }) {
  useHotkeysListener();
  useHotkeyAction("show-help", showHelp);
  useHotkeyAction("fetch", fetchNow);
  useHotkeyAction("next-conflict", nextConflict);
  useHotkeyAction("previous-conflict", previousConflict);
  return <Terminal sessionId={id} />;
}

let textarea: HTMLElement;

async function openTerminal(hotkeys: AppSettings["hotkeys"] = {}) {
  vi.mocked(loadSettings).mockImplementation(async () => ({
    ...structuredClone(DEFAULT_SETTINGS),
    hotkeys,
  }));
  const id = `keys-${++seq}`;
  startTerminalSession(id, {
    kind: "task",
    cwd: CWD,
    ports: [],
    interpreter: "bash",
    body: "htop",
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { container } = render(
    <QueryClientProvider client={client}>
      <Host id={id} />
    </QueryClientProvider>,
  );
  textarea = await waitFor(() => {
    const found = container.querySelector<HTMLElement>(
      "textarea.xterm-helper-textarea",
    );
    if (!found) throw new Error("no terminal yet");
    return found;
  });
  await waitFor(() =>
    expect(
      client.getQueryCache().findAll({ type: "active" })[0]?.state.data,
    ).toBeDefined(),
  );
}

function keydown(init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", {
    ...init,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    textarea.dispatchEvent(event);
  });
  return event;
}
const press = (n: number, shiftKey = false) =>
  keydown({ key: `F${n}`, code: `F${n}`, keyCode: 111 + n, shiftKey });
/** What the program was sent. */
const sent = () => pty.ptyWrite.mock.calls.map(([, data]) => data);
const expectNoShortcut = () => {
  for (const run of [showHelp, fetchNow, nextConflict, previousConflict])
    expect(run).not.toHaveBeenCalled();
};

beforeAll(() => closeLeftoverTerminals());
beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  await disposeTerminalSessionsUnder(CWD);
  expect(unmockedCommands).toEqual([]);
});

// What htop, nano and mc read for each key, alone and with Shift.
const ESC = String.fromCharCode(27);
const CODES = [
  ...["P", "Q", "R", "S"].map((c) => [`O${c}`, `[1;2${c}`]),
  ...[15, 17, 18, 19, 20, 21, 23, 24].map((c) => [`[${c}~`, `[${c};2~`]),
];
const F1_TO_F12 = CODES.map((_, i) => i + 1);

describe.each(F1_TO_F12)("F%i in a terminal", (n) => {
  it("goes to the terminal's program alone", async () => {
    await openTerminal();
    expect(press(n).defaultPrevented).toBe(true);
    expect(press(n, true).defaultPrevented).toBe(true);
    expect(sent()).toEqual(CODES[n - 1].map((code) => ESC + code));
    expectNoShortcut();
  });

  // xterm drops the key that follows one, unsent and unprevented.
  it.each([
    ["AltGr pressed alone", "AltGraph", false],
    ["AltGr pressed alone, with Shift", "AltGraph", true],
    ["an accent key waiting for its letter", "Dead", false],
  ])("runs no shortcut right after %s", async (_, key, shiftKey) => {
    await openTerminal();
    keydown({ key, code: "AltRight", keyCode: 18 });
    // No shortcut runs on Shift+F10 from a text box, so its menu is left to open.
    expect(press(n, shiftKey).defaultPrevented).toBe(!(shiftKey && n === 10));
    expect(sent()).toEqual([]);
    expectNoShortcut();
    press(n, shiftKey);
    expect(sent()).toHaveLength(1);
    expectNoShortcut();
  });
});

it("leaves a function key to the input method that is using it", async () => {
  await openTerminal();
  const event = keydown({
    key: "F7",
    code: "F7",
    keyCode: 229,
    isComposing: true,
  });
  expect(event.defaultPrevented).toBe(false);
  expect(sent()).toEqual([]);
  expectNoShortcut();
});

// xterm has no code for these, so the shortcut takes nothing from the program.
it("a key past F12 runs the shortcut bound to it, since no program gets it", async () => {
  await openTerminal({ "show-help": "f13" });
  press(13);
  expect(sent()).toEqual([]);
  expect(showHelp).toHaveBeenCalledTimes(1);
});
