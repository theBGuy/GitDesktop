import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LevelButtons } from "@/features/agent/composer/Level";
import { PunchCard } from "@/features/repository/insights/PunchCard";
import { unmockedCommands } from "./setup";

// Go back and Go forward default to Alt+Left / Alt+Right, and the window
// listener skips an event a component already consumed, so a bare-arrow handler
// outside a modal must leave chorded arrows alone. Consumption is read where
// the window listener would read it: `defaultPrevented` after the component's
// handlers ran, or `fireEvent`'s return value (false once a handler prevented).

const CHORD_MODIFIERS = ["Alt", "Control", "Meta"];
const HORIZONTAL = ["ArrowLeft", "ArrowRight"];

/** Presses every chord modifier with each horizontal arrow on the focused
 *  element and returns whether any press arrived default-prevented. */
async function anyChordConsumed(): Promise<boolean> {
  const consumed: boolean[] = [];
  const record = (e: KeyboardEvent) => {
    if (HORIZONTAL.includes(e.key)) consumed.push(e.defaultPrevented);
  };
  document.addEventListener("keydown", record);
  try {
    for (const key of HORIZONTAL) {
      for (const mod of CHORD_MODIFIERS) {
        await userEvent.keyboard(`{${mod}>}{${key}}{/${mod}}`);
      }
    }
  } finally {
    document.removeEventListener("keydown", record);
  }
  expect(consumed).toHaveLength(HORIZONTAL.length * CHORD_MODIFIERS.length);
  return consumed.some(Boolean);
}

afterEach(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("PunchCard", () => {
  function renderCard() {
    const grid = Array.from({ length: 7 }, () => Array(24).fill(0) as number[]);
    grid[3][9] = 4;
    render(<PunchCard grid={grid} />);
    return screen.getByRole("gridcell", { name: /^Sun 12am/ });
  }

  it("passes a chorded horizontal arrow through", async () => {
    const cell = renderCard();
    cell.focus();
    expect(await anyChordConsumed()).toBe(false);
    expect(document.activeElement).toBe(cell);
    // The live caption still names the focused cell: nothing stepped.
    expect(document.querySelector("figcaption")?.textContent).toMatch(
      /^Sun 12am/,
    );
  });

  it("still steps on a bare arrow", () => {
    const cell = renderCard();
    cell.focus();
    expect(fireEvent.keyDown(cell, { key: "ArrowRight" })).toBe(false);
    expect(document.activeElement?.getAttribute("data-cell")).toBe("0-1");
  });
});

describe("the composer's level buttons", () => {
  function renderLevels() {
    const onPick = vi.fn();
    render(<LevelButtons value="research" onPick={onPick} />);
    return { onPick, button: screen.getByRole("button", { pressed: true }) };
  }

  it("pass a chorded horizontal arrow through", async () => {
    const { onPick, button } = renderLevels();
    button.focus();
    expect(await anyChordConsumed()).toBe(false);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("still move the pick on a bare arrow", () => {
    const { onPick, button } = renderLevels();
    expect(fireEvent.keyDown(button, { key: "ArrowRight" })).toBe(false);
    expect(onPick).toHaveBeenCalledWith("plan");
  });
});
