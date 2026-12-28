// The keys of a single-choice picker with its search box in the popup, through
// the hook alone: what a character does on the closed button, where focus goes
// on a close, and what Enter leaves open.
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { useTypeToOpen } from "@/components/use-type-to-open";
import { holdExitAnimations } from "./hold-exit-animations";

// "main" is the only match for "ma" but comes second for "i".
const ITEMS = ["alpha", "find", "main", "zeta"];

const onPick = vi.fn();
const onOpen = vi.fn();
let close: () => void;
/** Puts a row above the others. */
let addRow: () => void;

function Harness({
  canOpen,
  picked = "main",
}: {
  canOpen?: () => boolean;
  picked?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(picked);
  const [items, setItems] = useState(ITEMS);
  close = () => setOpen(false);
  addRow = () => setItems(["first", ...ITEMS]);
  const onOpenChange = (next: boolean) => {
    onOpen(next);
    setOpen(next);
  };
  const typeToOpen = useTypeToOpen({ open, onOpenChange, canOpen });
  return (
    <>
      <label htmlFor="pick">Branch</label>
      <Combobox
        {...typeToOpen.root}
        items={items}
        value={value}
        onValueChange={(next: string | null) => {
          onPick(next);
          setValue(next);
        }}
      >
        <ComboboxTrigger {...typeToOpen.trigger} id="pick" aria-label="Pick">
          {value}
        </ComboboxTrigger>
        <ComboboxContent>
          <ComboboxInput
            {...typeToOpen.input}
            showTrigger={false}
            placeholder="Filter"
          />
          <ComboboxEmpty>No match</ComboboxEmpty>
          <ComboboxList>
            {(name: string) => (
              <ComboboxItem key={name} value={name}>
                {name}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      <button type="button">After</button>
    </>
  );
}

const trigger = () =>
  screen.getByRole("combobox", { name: "Pick", hidden: true });
const box = () => screen.getByPlaceholderText("Filter");
const rows = () => screen.queryAllByRole("option").map((o) => o.textContent);
const highlighted = () =>
  document.querySelector("[data-highlighted]")?.textContent ?? null;
const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));

const expectClosed = () =>
  expect(trigger()).toHaveAttribute("aria-expanded", "false");
const expectOpen = () =>
  expect(trigger()).toHaveAttribute("aria-expanded", "true");

async function draw(
  canOpen?: () => boolean,
  { picked, delay }: { picked?: string | null; delay?: number | null } = {},
) {
  onPick.mockClear();
  onOpen.mockClear();
  const user = userEvent.setup(delay === undefined ? {} : { delay });
  render(<Harness canOpen={canOpen} picked={picked} />);
  act(() => trigger().focus());
  await settle();
  return user;
}

/** Whether each keydown of `key` was prevented by the time it left the page. */
function watchKey(key: string) {
  const prevented: boolean[] = [];
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === key) prevented.push(e.defaultPrevented);
  };
  window.addEventListener("keydown", onKeyDown);
  onTestFinished(() => window.removeEventListener("keydown", onKeyDown));
  return prevented;
}

/** One repeat of an Enter held with Shift, on whatever has focus, and whether it
 *  was prevented: a browser clicks a button unless it was. user-event restarts a
 *  held key as a fresh press once another key went down. */
function repeatShiftEnter() {
  const el = document.activeElement as HTMLElement;
  const held = { key: "Enter", shiftKey: true, repeat: true };
  const prevented = !fireEvent.keyDown(el, held);
  if (!prevented) fireEvent.click(el);
  return prevented;
}

/** A mouse press on the button, held long enough for the list to answer it before
 *  the click, as a hand does. */
async function pressButton(user: UserEvent) {
  await user.pointer({ keys: "[MouseLeft>]", target: trigger() });
  await settle();
  await user.pointer({ keys: "[/MouseLeft]", target: trigger() });
}

/** A click on the button's label as Chromium sends it: the press stays on the
 *  label, and the button gets a click that counts as a mouse's. */
async function clickLabel() {
  const label = screen.getByText("Branch");
  fireEvent.pointerDown(label);
  fireEvent.mouseDown(label);
  fireEvent.pointerUp(label);
  fireEvent.mouseUp(label);
  fireEvent.click(trigger(), { detail: 1 });
}

/** Opens the list with Enter and waits until the search box has focus. */
async function openList(user: UserEvent) {
  await user.keyboard("{Enter}");
  await waitFor(() => expect(box()).toHaveFocus());
  await settle();
}

describe("a character on the closed button", () => {
  it("opens the list and types into the search box, without a pick", async () => {
    const user = await draw();
    await user.keyboard("z");
    expectOpen();
    expect(box()).toHaveFocus();
    expect(box()).toHaveValue("z");
    await waitFor(() => expect(rows()).toEqual(["zeta"]));
    expect(onPick).not.toHaveBeenCalled();
  });

  it("loses none of several typed without a pause", async () => {
    const user = userEvent.setup({ delay: null });
    render(<Harness />);
    act(() => trigger().focus());
    await user.keyboard("alpha");
    expect(box()).toHaveValue("alpha");
  });

  it("types the shifted character", async () => {
    const user = await draw();
    await user.keyboard("{Shift>}Z{/Shift}");
    expect(box()).toHaveValue("Z");
  });

  it("types a character made with AltGraph, which reports Ctrl and Alt", async () => {
    const user = await draw();
    const prevented = watchKey("z");
    await user.keyboard("{Control>}{Alt>}{AltGraph>}z");
    expect(prevented).toEqual([false]);
    expectOpen();
    expect(box()).toHaveFocus();
    // A browser types the letter now; user-event doesn't with Ctrl and Alt down.
    fireEvent.input(box(), { target: { value: "z" }, inputType: "insertText" });
    await waitFor(() => expect(rows()).toEqual(["zeta"]));
    expect(onPick).not.toHaveBeenCalled();
  });

  it.each([
    ["a letter outside the Basic Multilingual Plane", [0x10428]],
    ["two letters made by one key, lam and alef", [0x0644, 0x0627]],
  ])("opens the list for %s", async (_, codePoints) => {
    await draw();
    const key = String.fromCodePoint(...codePoints);
    // True: not prevented, so a browser types it into the search box.
    expect(fireEvent.keyDown(trigger(), { key })).toBe(true);
    expectOpen();
    expect(box()).toHaveFocus();
    await settle();
    expect(box()).toHaveFocus();
    expect(onPick).not.toHaveBeenCalled();
  });

  it.each(["Unidentified", "Dead", "F2"])(
    "opens nothing for %s, a key's name",
    async (key) => {
      await draw();
      expect(fireEvent.keyDown(trigger(), { key })).toBe(true);
      await settle();
      expectClosed();
      expect(onOpen).not.toHaveBeenCalled();
      expect(onPick).not.toHaveBeenCalled();
      expect(trigger()).toHaveFocus();
    },
  );

  it("opens once for a held letter, and types its repeats into the search box", async () => {
    const user = await draw();
    await user.keyboard("{z>4/}");
    await settle();
    expect(onOpen.mock.calls).toEqual([[true]]);
    expect(box()).toHaveFocus();
    expect(box()).toHaveValue("zzzz");
    expect(onPick).not.toHaveBeenCalled();
  });

  it.each(["Control", "Meta", "Alt"])(
    "leaves it alone with %s held, its default action included",
    async (modifier) => {
      const user = await draw();
      const prevented = watchKey("z");
      await user.keyboard(`{${modifier}>}z{/${modifier}}`);
      await settle();
      expect(prevented).toEqual([false]);
      expectClosed();
      expect(onOpen).not.toHaveBeenCalled();
      expect(onPick).not.toHaveBeenCalled();
      expect(trigger()).toHaveFocus();
    },
  );

  it.each([{ keyCode: 229 }, { isComposing: true }])(
    "leaves a key the input method owns alone, and picks nothing by it (%j)",
    async (owned) => {
      await draw();
      fireEvent.keyDown(trigger(), { key: "z", ...owned });
      await settle();
      expect(onPick).not.toHaveBeenCalled();
      expectClosed();
      expect(onOpen).not.toHaveBeenCalled();
    },
  );

  it.each([
    [" ", "Space"],
    ["{ArrowDown}", "an arrow"],
  ])("leaves %j to open an unfiltered list", async (key) => {
    const user = await draw();
    await user.keyboard(key);
    await waitFor(() => expect(box()).toHaveFocus());
    expect(box()).toHaveValue("");
    expect(rows()).toEqual(ITEMS);
  });

  it.each([
    ["a letter", (user: UserEvent) => user.keyboard("z")],
    ["Enter", (user: UserEvent) => user.keyboard("{Enter}")],
    ["Space", (user: UserEvent) => user.keyboard(" ")],
    ["ArrowDown", (user: UserEvent) => user.keyboard("{ArrowDown}")],
    ["a mouse press", pressButton],
  ])(
    "does nothing on %s while the caller refuses, a pick included",
    async (_, open) => {
      const user = await draw(() => false);
      await open(user);
      await settle();
      expectClosed();
      expect(onOpen).not.toHaveBeenCalled();
      expect(onPick).not.toHaveBeenCalled();
      expect(trigger()).toHaveFocus();
    },
  );
});

describe("a held Enter on the button", () => {
  it("leaves the list open when it repeats before focus reaches the search box", async () => {
    // No delay: both keydowns land before the frame that moves focus.
    const user = await draw(undefined, { delay: null });
    await user.keyboard("{Enter>2/}");
    await settle();
    expect(onOpen.mock.calls).toEqual([[true]]);
    expectOpen();
    expect(box()).toHaveFocus();
    expect(onPick).not.toHaveBeenCalled();
  });

  it("closes an open list once, and doesn't open it again", async () => {
    const user = await draw(undefined, { delay: 20 });
    await openList(user);
    await user.tab({ shift: true });
    expect(trigger()).toHaveFocus();
    expectOpen();
    onOpen.mockClear();
    await user.keyboard("{Enter>4/}");
    await settle();
    expect(onOpen.mock.calls).toEqual([[false]]);
    expectClosed();
    expect(onPick).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    await waitFor(() => expectOpen());
  });

  it("doesn't reopen the list after a pick once Shift goes down too", async () => {
    const user = await draw();
    await openList(user);
    await user.keyboard("z");
    await user.keyboard("{ArrowDown}");
    expect(highlighted()).toBe("zeta");
    onOpen.mockClear();
    await user.keyboard("{Enter>}");
    expect(trigger()).toHaveFocus();
    await user.keyboard("{Shift>}");
    const prevented = [repeatShiftEnter(), repeatShiftEnter()];
    await user.keyboard("{/Shift}{/Enter}");
    await settle();
    expect(onPick.mock.calls).toEqual([["zeta"]]);
    expect(onOpen.mock.calls).toEqual([[false]]);
    expect(prevented).toEqual([true, true]);
    expectClosed();
    await user.keyboard("{Enter}");
    await waitFor(() => expectOpen());
  });
});

describe("Enter in the search box", () => {
  // The delay lets focus reach the search box between two repeats.
  const HELD = "{Enter>8/}";
  /** Whether HELD's keydowns were prevented: its fresh press opens the list. */
  const ONLY_REPEATS = [false, ...Array(7).fill(true)];

  it("picks nothing by the repeats of the Enter that opened the list", async () => {
    const user = await draw(undefined, { delay: 20 });
    const prevented = watchKey("Enter");
    await user.keyboard(HELD);
    await settle();
    expect(prevented).toEqual(ONLY_REPEATS);
    expect(onPick).not.toHaveBeenCalled();
    expect(onOpen.mock.calls).toEqual([[true]]);
    expectOpen();
    expect(box()).toHaveFocus();
    expect(highlighted()).toBe("main");
    await user.keyboard("{Enter}");
    expect(onPick.mock.calls).toEqual([["main"]]);
  });

  it("picks nothing by the repeats of an Enter that reopened a fading list", async () => {
    const user = await draw(undefined, { picked: null, delay: 20 });
    await openList(user);
    await user.keyboard("{ArrowDown}");
    expect(highlighted()).toBe("alpha");
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    expectClosed();
    onOpen.mockClear();
    const prevented = watchKey("Enter");
    await user.keyboard(HELD);
    await settle();
    expect(prevented).toEqual(ONLY_REPEATS);
    expect(onPick).not.toHaveBeenCalled();
    expect(onOpen.mock.calls).toEqual([[true]]);
    expectOpen();
    expect(box()).toHaveFocus();
    await act(async () => exit.release());
  });

  it("picks nothing by a repeat with Shift held", async () => {
    const user = await draw();
    await openList(user);
    await user.keyboard("z");
    await user.keyboard("{ArrowDown}");
    expect(highlighted()).toBe("zeta");
    onOpen.mockClear();
    const held = { key: "Enter", shiftKey: true, repeat: true };
    // False: the default was prevented.
    expect(fireEvent.keyDown(box(), held)).toBe(false);
    await settle();
    expect(onPick).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    expectOpen();
  });

  it("closes a list with no match, and it stays closed", async () => {
    const user = await draw();
    await openList(user);
    await user.keyboard("qq");
    await waitFor(() => expect(rows()).toEqual([]));
    onOpen.mockClear();
    await user.keyboard("{Enter}");
    await settle();
    expectClosed();
    expect(onOpen.mock.calls).toEqual([[false]]);
    expect(trigger()).toHaveFocus();
    expect(onPick).not.toHaveBeenCalled();
  });

  it("picks the highlighted row once while held, and the list stays closed", async () => {
    const user = await draw();
    await openList(user);
    await user.keyboard("z");
    await user.keyboard("{ArrowDown}");
    expect(highlighted()).toBe("zeta");
    onOpen.mockClear();
    await user.keyboard("{Enter>8/}");
    await settle();
    expect(onPick.mock.calls).toEqual([["zeta"]]);
    expect(onOpen.mock.calls).toEqual([[false]]);
    expectClosed();
    // A fresh press is the button's own again.
    await user.keyboard("{Enter}");
    await waitFor(() => expectOpen());
  });

  it.each([{ keyCode: 229 }, { isComposing: true }])(
    "picks no row when the input method owns it (%j)",
    async (owned) => {
      const user = await draw();
      await openList(user);
      await user.keyboard("z");
      await user.keyboard("{ArrowDown}");
      expect(highlighted()).toBe("zeta");
      onOpen.mockClear();
      // True: the default action, which ends the composition, is left alone.
      const key = { key: "Enter", ...owned };
      expect(fireEvent.keyDown(box(), key)).toBe(true);
      expect(fireEvent.keyDown(box(), { ...key, repeat: true })).toBe(true);
      await settle();
      expect(onPick).not.toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();
      expectOpen();
      expect(highlighted()).toBe("zeta");
    },
  );
});

describe("a close", () => {
  it("puts focus on the button at once, so the next character starts a new search", async () => {
    const user = await draw();
    await openList(user);
    await user.keyboard("ma");
    await waitFor(() => expect(rows()).toEqual(["main"]));
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    expectClosed();
    expect(trigger()).toHaveFocus();
    expect(screen.queryByPlaceholderText("Filter")).not.toBeNull();
    await user.keyboard("i");
    expect(box()).toHaveFocus();
    expect(box()).toHaveValue("i");
    await waitFor(() => expect(rows()).toEqual(["find", "main"]));
    await user.keyboard("{ArrowDown}");
    expect(highlighted()).toBe("find");
    await act(async () => exit.release());
  });

  it("keeps focus in the search box after a letter reopened a fading list", async () => {
    const user = await draw();
    await openList(user);
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    const left = vi.fn();
    fireEvent.keyDown(trigger(), { key: "z" });
    expect(box()).toHaveFocus();
    // A browser types the letter a task later, into whatever has focus then.
    box().addEventListener("blur", left);
    await settle();
    expect(left).not.toHaveBeenCalled();
    expect(box()).toHaveFocus();
    await act(async () => exit.release());
  });

  it("lets the list fade after a mouse press on the button closed it", async () => {
    const user = await draw();
    await openList(user);
    const exit = holdExitAnimations();
    await pressButton(user);
    await settle();
    expectClosed();
    expect(screen.queryByPlaceholderText("Filter")).not.toBeNull();
    await act(async () => exit.release());
  });

  it("puts focus on the button when no key caused it", async () => {
    const user = await draw();
    await openList(user);
    holdExitAnimations();
    act(() => close());
    expect(trigger()).toHaveFocus();
  });

  it("starts at the first match after an Escape right after opening", async () => {
    const user = await draw();
    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}");
    expectClosed();
    expect(trigger()).toHaveFocus();
    await user.keyboard("i");
    expect(box()).toHaveValue("i");
    await waitFor(() => expect(rows()).toEqual(["find", "main"]));
    await user.keyboard("{ArrowDown}");
    expect(highlighted()).toBe("find");
  });

  describe.each([
    ["Enter", (user: UserEvent) => user.keyboard("{Enter}")],
    ["Space", (user: UserEvent) => user.keyboard(" ")],
    ["ArrowDown", (user: UserEvent) => user.keyboard("{ArrowDown}")],
    ["ArrowUp", (user: UserEvent) => user.keyboard("{ArrowUp}")],
    ["a mouse press", pressButton],
    // Assistive tech can send the click alone.
    ["a bare click", async () => fireEvent.click(trigger())],
    ["a click on its label", clickLabel],
  ])("still fading, then reopened by %s", (_, reopen) => {
    it("lights no row when none is picked and a row arrived above", async () => {
      const user = await draw(undefined, { picked: null });
      await openList(user);
      await user.keyboard("{ArrowDown}{ArrowDown}");
      expect(highlighted()).toBe("find");
      const exit = holdExitAnimations();
      await user.keyboard("{Escape}");
      act(() => addRow());
      await settle();
      expectClosed();
      expect(rows()).toEqual(["first", ...ITEMS]);
      await reopen(user);
      await settle();
      expectOpen();
      expect(highlighted()).toBeNull();
      expect(box()).toHaveFocus();
      expect(rows()).toEqual(["first", ...ITEMS]);
      expect(onPick).not.toHaveBeenCalled();
      await act(async () => exit.release());
    });

    it("lights the pick in the whole list", async () => {
      const user = await draw();
      await openList(user);
      await user.keyboard("i");
      await waitFor(() => expect(rows()).toEqual(["find", "main"]));
      const exit = holdExitAnimations();
      await user.keyboard("{Escape}");
      await settle();
      expectClosed();
      expect(rows()).toEqual(["find", "main"]);
      await reopen(user);
      await settle();
      expectOpen();
      expect(highlighted()).toBe("main");
      expect(box()).toHaveValue("");
      expect(rows()).toEqual(ITEMS);
      expect(onPick).not.toHaveBeenCalled();
      await act(async () => exit.release());
    });
  });

  it.each(["ArrowDown", "ArrowUp"])(
    "keeps the pick lit when a row arrives after %s reopened a fading list",
    async (key) => {
      const user = await draw();
      await openList(user);
      const exit = holdExitAnimations();
      await user.keyboard("{Escape}");
      await settle();
      expectClosed();
      await user.keyboard(`{${key}}`);
      await settle();
      expectOpen();
      expect(highlighted()).toBe("main");
      act(() => addRow());
      await settle();
      expect(rows()).toEqual(["first", ...ITEMS]);
      expect(highlighted()).toBe("main");
      await user.keyboard("{Enter}");
      expect(onPick.mock.calls).toEqual([["main"]]);
      await act(async () => exit.release());
    },
  );

  it("leaves focus where Tab put it", async () => {
    const user = await draw();
    await openList(user);
    await user.tab();
    await settle();
    expectClosed();
    expect(screen.getByRole("button", { name: "After" })).toHaveFocus();
  });

  it("moves nothing when focus is outside the list", async () => {
    const user = await draw();
    await openList(user);
    const after = screen.getByRole("button", { name: "After", hidden: true });
    holdExitAnimations();
    act(() => after.focus());
    act(() => close());
    expect(after).toHaveFocus();
  });

  it("takes no focus on the first mount", () => {
    render(<Harness />);
    expect(document.body).toHaveFocus();
  });
});
