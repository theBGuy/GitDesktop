import { act, screen, waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";

/** The open link preview card, or null. */
export const card = () =>
  document.querySelector('[data-slot="hover-card-content"]');

/** Two animation frames, the card's focus route being one. */
export async function flushFrames() {
  for (let i = 0; i < 2; i++) {
    await act(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
  }
}

/** jsdom's `:focus-visible` heuristic answers from the last key or pointer
 *  event and from earlier evaluations (it reads false under full-suite load),
 *  not from how the browser would judge a keyboard-modality focus; this stands
 *  in for a real engine's answer, TRUE unless `visible` says otherwise. */
export function stubFocusVisible(el: Element, visible = true) {
  const matches = Element.prototype.matches;
  vi.spyOn(el, "matches").mockImplementation(function (
    this: Element,
    selector: string,
  ) {
    return selector === ":focus-visible"
      ? visible
      : matches.call(this, selector);
  });
}

/** Its focus moved inside the popup: Base UI focuses a microtask plus one frame
 *  after the open. */
export async function openedPopup() {
  const popup = await screen.findByRole("dialog");
  await waitFor(() =>
    expect(popup.contains(document.activeElement)).toBe(true),
  );
  return popup;
}

/** The popup's scroll viewport; throws when none rendered. */
export function viewportIn(popup: HTMLElement) {
  const viewport = popup.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  );
  if (viewport === null) throw new Error("no viewport rendered");
  return viewport;
}
