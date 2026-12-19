import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useHiddenTriggerFocus } from "@/features/diff/use-hidden-trigger-focus";

let close: () => void = () => undefined;

/** The hosts' shape: a landing span holding the wrap the query hides and a
 *  sibling control, the trigger inside the wrap naming its popup through
 *  `aria-controls` (as Base UI's PopoverTrigger does), the popup still mounted
 *  elsewhere, and a field outside the strip. */
function Host() {
  const { wrapRef, controlsRef, returnFocusIfTriggerHidden } =
    useHiddenTriggerFocus();
  close = returnFocusIfTriggerHidden;
  return (
    <>
      <span ref={controlsRef} tabIndex={-1} data-testid="landing">
        <span ref={wrapRef} data-testid="wrap">
          <button type="button" aria-controls="closing-popup">
            Trigger
          </button>
        </span>
        <button type="button">Diff options</button>
      </span>
      <div id="closing-popup" role="dialog">
        <button type="button">In the popup</button>
      </div>
      <input aria-label="Elsewhere" />
    </>
  );
}

const nextFrame = () =>
  act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

/** jsdom reports every `offsetParent` as null, i.e. a hidden trigger. */
function renderHost({ laidOut = false } = {}) {
  render(<Host />);
  if (laidOut)
    Object.defineProperty(screen.getByTestId("wrap"), "offsetParent", {
      configurable: true,
      get: () => document.body,
    });
  return screen.getByTestId("landing");
}

describe("useHiddenTriggerFocus", () => {
  it("rescues focus lost to <body> with the hidden trigger", async () => {
    const landing = renderHost();
    close();
    await nextFrame();
    expect(document.activeElement).toBe(landing);
  });

  it("rescues focus still on the hidden trigger", async () => {
    const landing = renderHost();
    screen.getByRole("button", { name: "Trigger" }).focus();
    close();
    await nextFrame();
    expect(document.activeElement).toBe(landing);
  });

  it("rescues focus an Escape left inside the still-mounted popup", async () => {
    const landing = renderHost();
    screen.getByRole("button", { name: "In the popup" }).focus();
    close();
    await nextFrame();
    expect(document.activeElement).toBe(landing);
  });

  it("leaves focus an outside press moved after the close alone", async () => {
    renderHost();
    screen.getByRole("button", { name: "In the popup" }).focus();
    close();
    const field = screen.getByRole("textbox", { name: "Elsewhere" });
    field.focus();
    await nextFrame();
    expect(document.activeElement).toBe(field);
  });

  it("leaves focus an outside control held before the close alone", async () => {
    renderHost();
    const field = screen.getByRole("textbox", { name: "Elsewhere" });
    field.focus();
    close();
    await nextFrame();
    expect(document.activeElement).toBe(field);
  });

  it("leaves focus a Tab moved onto a sibling inside the landing spot alone", async () => {
    renderHost();
    screen.getByRole("button", { name: "In the popup" }).focus();
    close();
    const options = screen.getByRole("button", { name: "Diff options" });
    options.focus();
    await nextFrame();
    expect(document.activeElement).toBe(options);
  });

  it("does nothing while the trigger is laid out", async () => {
    renderHost({ laidOut: true });
    close();
    await nextFrame();
    expect(document.activeElement).toBe(document.body);
  });
});
