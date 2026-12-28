// The links' notices on the real Toaster, on a clock the cases move.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Toaster } from "@/components/ui/sonner";
import {
  showLinkBlock,
  showLinkFileThere,
  showLinkRefused,
} from "@/features/launch/link-notices";
import { useUiStore } from "@/lib/stores/ui";

const OFF = '"Open with GitHub Desktop" links are turned off in GitDesktop.';
const IN_A_DIALOG = "Close the open dialog, then open the link again.";

/** Frame by frame, since sonner starts its fade from an effect. */
async function pass(ms: number) {
  let left = ms;
  do {
    const step = Math.min(left, 16);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(step);
    });
    left -= step;
  } while (left > 0);
}
const toasts = (state = "") =>
  [...document.querySelectorAll(`[data-sonner-toast]${state}`)].map(
    (el) => el.querySelector("[data-title]")?.textContent,
  );
const isClosing = () => toasts('[data-removed="true"]').length > 0;
const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

const off = () => showLinkRefused("off");
const there = () =>
  showLinkFileThere("file", "docs/a.md", () => Promise.resolve(null));
const newer = () => showLinkBlock("dialog");

beforeEach(async () => {
  vi.useFakeTimers();
  render(<Toaster closeButton />);
  await pass(0);
});
afterEach(async () => {
  act(() => void toast.dismiss());
  await pass(1_000);
  vi.useRealTimers();
  act(() => useUiStore.setState(useUiStore.getInitialState(), true));
});

const WAYS: [string, () => void, () => unknown][] = [
  ["its time ran out", off, () => pass(9_900)],
  ["the close button", off, () => press("Close toast")],
  ["Open Settings", off, () => press("Open Settings")],
  ["Show in folder, which showed it", there, () => press("Show in folder")],
];
it.each(
  WAYS.flatMap(([way, show, close]) =>
    // One frame, then two: sonner closes a dismissed toast over both.
    [0, 17, 34, 150].map((after) => ({ way, show, close, after })),
  ),
)(
  "one that comes $after ms after the last one closed stays: $way",
  async ({ show, close, after }) => {
    act(show);
    await pass(100);
    expect(toasts()).toHaveLength(1);
    await close();
    await pass(after);
    if (after === 150) expect(isClosing(), "still drawn").toBe(true);
    act(newer);
    await pass(1_000);
    expect(toasts()).toEqual([IN_A_DIALOG]);
  },
);

it("are one while the first is on screen, however many come", async () => {
  for (const show of [off, there, newer]) {
    act(show);
    await pass(100);
    expect(toasts()).toHaveLength(1);
  }
  expect(toasts()).toEqual([IN_A_DIALOG]);
});

it("are one again after a closed one was told late that it closed", async () => {
  act(there);
  await pass(100);
  press("Show in folder");
  await pass(0);
  // Before sonner tells the first that it is gone.
  act(newer);
  await pass(1_000);
  act(off);
  await pass(1_000);
  expect(toasts()).toEqual([OFF]);
});
