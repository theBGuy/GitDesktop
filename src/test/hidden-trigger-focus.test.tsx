import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useHiddenTriggerFocus } from "@/features/diff/use-hidden-trigger-focus";

let close: () => void = () => undefined;

/** Both hosts' shape: a landing span holding the wrap the query hides, the
 *  trigger inside the wrap, a portaled popup's control and a field outside
 *  the strip. */
function Host() {
  const { wrapRef, controlsRef, returnFocusIfTriggerHidden } =
    useHiddenTriggerFocus();
  close = returnFocusIfTriggerHidden;
  return (
    <>
      <span ref={controlsRef} tabIndex={-1} data-testid="landing">
        <span ref={wrapRef} data-testid="wrap">
          <button type="button">Trigger</button>
        </span>
      </span>
      <button type="button">In the popup</button>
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

  it("rescues focus still in the closing popup at the frame", async () => {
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

  it("does nothing while the trigger is laid out", async () => {
    renderHost({ laidOut: true });
    close();
    await nextFrame();
    expect(document.activeElement).toBe(document.body);
  });
});
