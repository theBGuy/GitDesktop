// A bare shortcut against a closed picker, through the real window listener and
// the real typing hook: typed text is the picker's, a named key the shortcut's.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { useTypeToOpen } from "@/components/use-type-to-open";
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

afterAll(() => expect(unmockedCommands).toEqual([]));

const ITEMS = ["alpha", "main"];

function Host({ run }: { run: () => void }) {
  useHotkeysListener();
  useHotkeyAction("focus-filter", run);
  const binding = useEffectiveBindings().get("focus-filter");
  const [open, setOpen] = useState(false);
  const typeToOpen = useTypeToOpen({ open, onOpenChange: setOpen });
  return (
    <>
      <output>{binding}</output>
      <button type="button">Plain</button>
      <Combobox {...typeToOpen.root} items={ITEMS} defaultValue="main">
        <ComboboxTrigger {...typeToOpen.trigger} aria-label="Pick">
          main
        </ComboboxTrigger>
        <ComboboxContent>
          <ComboboxInput
            {...typeToOpen.input}
            showTrigger={false}
            placeholder="Filter"
          />
          <ComboboxList>
            {(name: string) => (
              <ComboboxItem key={name} value={name}>
                {name}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </>
  );
}

/** Draws the host with the action bound to `binding`, once the binding is live. */
async function draw(binding: string) {
  vi.mocked(loadSettings).mockResolvedValue({
    ...structuredClone(DEFAULT_SETTINGS),
    hotkeys: { "focus-filter": binding },
  });
  const run = vi.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host run={run} />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe(binding),
  );
  return run;
}

const plain = () => screen.getByRole("button", { name: "Plain" });
const picker = () =>
  screen.getByRole("combobox", { name: "Pick", hidden: true });

/** Whether a keydown of `key` on `target` was prevented. */
const pressPrevented = (target: Element, key: string) =>
  !fireEvent.keyDown(target, { key });

describe("a shortcut bound to a bare key", () => {
  it.each([
    ["a letter outside the Basic Multilingual Plane", [0x10428]],
    ["two letters made by one key, lam and alef", [0x0644, 0x0627]],
  ])("yields to a closed picker: %s", async (_, codePoints) => {
    const key = String.fromCodePoint(...codePoints);
    const run = await draw(key);
    // Positive control: the shortcut runs on a plain button.
    expect(pressPrevented(plain(), key)).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    run.mockClear();

    act(() => picker().focus());
    const prevented = pressPrevented(picker(), key);
    expect(run).not.toHaveBeenCalled();
    expect(prevented).toBe(false);
    expect(picker()).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByPlaceholderText("Filter")).toHaveFocus();
  });

  it("runs from a closed picker when the key is a named one", async () => {
    const run = await draw("f2");
    act(() => picker().focus());
    expect(pressPrevented(picker(), "F2")).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(picker()).toHaveAttribute("aria-expanded", "false");
  });
});
