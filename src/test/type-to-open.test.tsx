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
import { describe, expect, it, vi } from "vitest";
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

function Harness({ canOpen }: { canOpen?: () => boolean }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<string | null>("main");
  close = () => setOpen(false);
  const onOpenChange = (next: boolean) => {
    onOpen(next);
    setOpen(next);
  };
  const typeToOpen = useTypeToOpen({ open, onOpenChange, canOpen });
  return (
    <>
      <Combobox
        items={ITEMS}
        value={value}
        onValueChange={(next: string | null) => {
          onPick(next);
          setValue(next);
        }}
        open={open}
        onOpenChange={onOpenChange}
      >
        <ComboboxTrigger {...typeToOpen.trigger} aria-label="Pick">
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

async function draw(canOpen?: () => boolean) {
  onPick.mockClear();
  onOpen.mockClear();
  const user = userEvent.setup();
  render(<Harness canOpen={canOpen} />);
  act(() => trigger().focus());
  await settle();
  return user;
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

  it.each(["Control", "Meta", "Alt"])(
    "leaves it alone with %s held",
    async (modifier) => {
      const user = await draw();
      await user.keyboard(`{${modifier}>}m{/${modifier}}`);
      await settle();
      expectClosed();
      expect(onOpen).not.toHaveBeenCalled();
      expect(trigger()).toHaveFocus();
    },
  );

  it("leaves a key the input method owns alone", async () => {
    await draw();
    fireEvent.keyDown(trigger(), { key: "z", keyCode: 229 });
    await settle();
    expectClosed();
    expect(onOpen).not.toHaveBeenCalled();
  });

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

  it("does nothing while the caller refuses, a pick included", async () => {
    const user = await draw(() => false);
    await user.keyboard("z");
    await settle();
    expectClosed();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onPick).not.toHaveBeenCalled();
    expect(trigger()).toHaveFocus();
  });
});

describe("Enter in the search box", () => {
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

  it("puts focus on the button when no key caused it", async () => {
    const user = await draw();
    await openList(user);
    holdExitAnimations();
    act(() => close());
    expect(trigger()).toHaveFocus();
  });

  it("leaves no old search text behind when the caller made it", async () => {
    const user = await draw();
    await openList(user);
    await user.keyboard("ma");
    await waitFor(() => expect(rows()).toEqual(["main"]));
    const exit = holdExitAnimations();
    act(() => close());
    expect(screen.queryByPlaceholderText("Filter")).not.toBeNull();
    await user.keyboard("i");
    expect(box()).toHaveFocus();
    expect(box()).toHaveValue("i");
    await waitFor(() => expect(rows()).toEqual(["find", "main"]));
    await user.keyboard("{ArrowDown}");
    expect(highlighted()).toBe("find");
    await act(async () => exit.release());
  });

  it("starts at the first match after an Escape right after opening", async () => {
    const user = await draw();
    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}");
    await user.keyboard("i");
    expect(box()).toHaveValue("i");
    await waitFor(() => expect(rows()).toEqual(["find", "main"]));
    await user.keyboard("{ArrowDown}");
    expect(highlighted()).toBe("find");
  });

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
