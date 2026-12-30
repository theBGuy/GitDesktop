import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { Terminal } from "@xterm/xterm";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { useHotkeyAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

const showHelp = vi.fn();
const fetchNow = vi.fn();
const nextConflict = vi.fn();
const previousConflict = vi.fn();

/** Every action a function key opens by default, live. */
function Host() {
  useHotkeysListener();
  useHotkeyAction("show-help", showHelp);
  useHotkeyAction("fetch", fetchNow);
  useHotkeyAction("next-conflict", nextConflict);
  useHotkeyAction("previous-conflict", previousConflict);
  return null;
}

let terminal: Terminal;
let host: HTMLElement;
let sent: string[];

beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  host = document.body.appendChild(document.createElement("div"));
  terminal = new Terminal();
  terminal.open(host);
  sent = [];
  terminal.onData((data) => sent.push(data));
});

afterEach(() => {
  terminal.dispose();
  host.remove();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function press(n: number, shiftKey = false) {
  const event = new KeyboardEvent("keydown", {
    key: `F${n}`,
    code: `F${n}`,
    keyCode: 111 + n,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    (terminal.textarea as HTMLElement).dispatchEvent(event);
  });
  return event;
}

const F1_TO_F12 = Array.from({ length: 12 }, (_, i) => i + 1);

// The escape codes xterm sends are what htop, nano and mc read.
it.each(F1_TO_F12)("F%i goes to the terminal's program alone", (n) => {
  expect(press(n).defaultPrevented).toBe(true);
  expect(press(n, true).defaultPrevented).toBe(true);
  expect(sent).toHaveLength(2);
  for (const code of sent) expect(code.startsWith("\u001b")).toBe(true);
  for (const run of [showHelp, fetchNow, nextConflict, previousConflict])
    expect(run).not.toHaveBeenCalled();
});
