import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useHiddenTriggerFocus } from "@/features/diff/use-hidden-trigger-focus";
import { RecordingResizeObserver } from "./narrow-layout";

let returnFocus: () => void = () => undefined;

/** The hosts' shape: a landing span holding the wrap the query hides and a
 *  sibling control, the trigger inside the wrap naming its popup through
 *  `aria-controls` (as Base UI's PopoverTrigger does), the popup still mounted
 *  elsewhere, and a field outside the strip. The popover's open state is
 *  controlled here, as the hosts control theirs. */
function Host({
  initiallyOpen = false,
  onClose,
}: {
  initiallyOpen?: boolean;
  /** Runs inside the close, as work the close commit does. */
  onClose?: () => void;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const { wrapRef, controlsRef, returnFocusIfTriggerHidden } =
    useHiddenTriggerFocus({
      open,
      close: () => {
        onClose?.();
        setOpen(false);
      },
    });
  returnFocus = returnFocusIfTriggerHidden;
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
      <div
        id="closing-popup"
        role="dialog"
        data-state={open ? "open" : "closed"}
      >
        <button type="button">In the popup</button>
      </div>
      <input aria-label="Elsewhere" />
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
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

describe("useHiddenTriggerFocus at a close", () => {
  it("rescues focus lost to <body> with the hidden trigger", async () => {
    const landing = renderHost();
    returnFocus();
    await nextFrame();
    expect(document.activeElement).toBe(landing);
  });

  it("rescues focus still on the hidden trigger", async () => {
    const landing = renderHost();
    screen.getByRole("button", { name: "Trigger" }).focus();
    returnFocus();
    await nextFrame();
    expect(document.activeElement).toBe(landing);
  });

  it("rescues focus an Escape left inside the still-mounted popup", async () => {
    const landing = renderHost();
    screen.getByRole("button", { name: "In the popup" }).focus();
    returnFocus();
    await nextFrame();
    expect(document.activeElement).toBe(landing);
  });

  it("leaves focus an outside press moved after the close alone", async () => {
    renderHost();
    screen.getByRole("button", { name: "In the popup" }).focus();
    returnFocus();
    const field = screen.getByRole("textbox", { name: "Elsewhere" });
    field.focus();
    await nextFrame();
    expect(document.activeElement).toBe(field);
  });

  it("leaves focus an outside control held before the close alone", async () => {
    renderHost();
    const field = screen.getByRole("textbox", { name: "Elsewhere" });
    field.focus();
    returnFocus();
    await nextFrame();
    expect(document.activeElement).toBe(field);
  });

  it("leaves focus a Tab moved onto a sibling inside the landing spot alone", async () => {
    renderHost();
    screen.getByRole("button", { name: "In the popup" }).focus();
    returnFocus();
    const options = screen.getByRole("button", { name: "Diff options" });
    options.focus();
    await nextFrame();
    expect(document.activeElement).toBe(options);
  });

  it("does nothing while the trigger is laid out", async () => {
    renderHost({ laidOut: true });
    returnFocus();
    await nextFrame();
    expect(document.activeElement).toBe(document.body);
  });
});

/** Mounts the host with its wrapper laid out (a width that shows the
 *  trigger) and returns a resize that shows or hides it, delivering the
 *  observer's notification as the browser would after layout. `inside` runs
 *  within the same act, right after the notification. */
function mountResizable({
  open = false,
  onClose,
}: {
  open?: boolean;
  onClose?: () => void;
} = {}) {
  const view = render(<Host initiallyOpen={open} onClose={onClose} />);
  const wrap = screen.getByTestId("wrap");
  let laidOut = true;
  Object.defineProperty(wrap, "offsetParent", {
    configurable: true,
    get: () => (laidOut ? document.body : null),
  });
  const observers = RecordingResizeObserver.made.filter((o) =>
    o.observed.includes(wrap),
  );
  expect(observers).toHaveLength(1);
  const [observer] = observers;
  const notify = () =>
    observer.callback(
      [{ target: wrap } as unknown as ResizeObserverEntry],
      observer as unknown as ResizeObserver,
    );
  // The first notification an observer delivers, at its observe().
  act(notify);
  const resize = (show: boolean, inside?: () => void) =>
    act(() => {
      laidOut = show;
      notify();
      inside?.();
    });
  return {
    view,
    wrap,
    observer,
    landing: screen.getByTestId("landing"),
    // By role with hidden nodes too: a resize close takes the popup off the
    // accessibility tree as it hides it.
    popupState: () =>
      screen.getByRole("dialog", { hidden: true }).getAttribute("data-state"),
    hide: (inside?: () => void) => resize(false, inside),
    show: () => resize(true),
    /** The engine that blurs a node going display:none: the wrapper is
     *  hidden first, then focus falls to `<body>` with a focusout whose
     *  `relatedTarget` is null, then the observer reports. */
    hideBlurring: (focused: HTMLElement) =>
      act(() => {
        laidOut = false;
        focused.blur();
        notify();
      }),
  };
}

describe("useHiddenTriggerFocus at a resize", () => {
  beforeEach(() => {
    RecordingResizeObserver.made = [];
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("closes an open popover in the notification itself, before the frame paints", () => {
    const { hide, popupState } = mountResizable({ open: true });
    expect(popupState()).toBe("open");
    let atNotification: string | null = null;
    hide(() => {
      atNotification = popupState();
    });
    expect(atNotification).toBe("closed");
  });

  it("takes the popup off screen with no exit animation at the resize close", () => {
    const { hide } = mountResizable({ open: true });
    const popup = screen.getByRole("dialog");
    let atNotification: string | null = null;
    hide(() => {
      atNotification = popup.getAttribute("style");
    });
    expect(atNotification).toBe(
      "animation: none; transition-property: none; visibility: hidden;",
    );
  });

  it("keeps transitions off when the close commit drops Base UI's opening transition shorthand", () => {
    // A close in the opening frame removes Base UI's inline `transition: none`,
    // which in a browser clears the longhand with it; jsdom's style model
    // keeps longhands, so the removal is made here as that commit's work.
    const { hide } = mountResizable({
      open: true,
      onClose: () =>
        document
          .getElementById("closing-popup")
          ?.style.removeProperty("transition-property"),
    });
    hide();
    expect(
      screen.getByRole("dialog", { hidden: true }).style.transitionProperty,
    ).toBe("none");
  });

  it("brings a reused popup's visibility back with transitions still off and style flushed", () => {
    const { hide } = mountResizable({ open: true });
    hide();
    const popup = screen.getByRole("dialog", { hidden: true });
    const steps: string[] = [];
    const remove = CSSStyleDeclaration.prototype.removeProperty;
    vi.spyOn(
      CSSStyleDeclaration.prototype,
      "removeProperty",
    ).mockImplementation(function (this: CSSStyleDeclaration, name: string) {
      if (this === popup.style) steps.push(`remove ${name}`);
      return remove.call(this, name);
    });
    const computed = window.getComputedStyle;
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      if (el === popup) steps.push("flush");
      return computed(el, pseudo);
    });
    act(() => {
      screen.getByRole("button", { name: "Open" }).click();
    });
    expect(steps.slice(0, 2)).toEqual(["remove visibility", "flush"]);
    expect(steps.slice(2).sort()).toEqual([
      "remove animation",
      "remove transition-property",
    ]);
  });

  it("shows a reused popup again on a reopen after the resize close", () => {
    const { hide, popupState } = mountResizable({ open: true });
    hide();
    act(() => {
      screen.getByRole("button", { name: "Open" }).click();
    });
    expect(popupState()).toBe("open");
    const popup = screen.getByRole("dialog");
    expect(popup.style.animation).toBe("");
    expect(popup.style.transitionProperty).toBe("");
    expect(popup.style.visibility).toBe("");
  });

  it("lands focus left in the popup when the trigger goes hidden", async () => {
    const { hide, landing, popupState } = mountResizable({ open: true });
    screen.getByRole("button", { name: "In the popup" }).focus();
    hide();
    expect(popupState()).toBe("closed");
    expect(document.activeElement).toBe(landing);
    await nextFrame();
    expect(document.activeElement).toBe(landing);
  });

  it("lands focus left on the hidden trigger, with no event from the engine", () => {
    const { hide, landing } = mountResizable();
    screen.getByRole("button", { name: "Trigger" }).focus();
    hide();
    expect(document.activeElement).toBe(landing);
  });

  it("lands focus an engine blurred to <body> as the trigger went hidden", () => {
    const { hideBlurring, landing } = mountResizable();
    const trigger = screen.getByRole("button", { name: "Trigger" });
    trigger.focus();
    hideBlurring(trigger);
    expect(document.activeElement).toBe(landing);
  });

  it("lands focus an engine blurred to <body> out of the popup as the trigger went hidden", () => {
    const { hideBlurring, landing, popupState } = mountResizable({
      open: true,
    });
    const inPopup = screen.getByRole("button", { name: "In the popup" });
    inPopup.focus();
    hideBlurring(inPopup);
    expect(popupState()).toBe("closed");
    expect(document.activeElement).toBe(landing);
  });

  it("leaves focus on an unrelated control alone, the popover still closing", async () => {
    const { hide, popupState } = mountResizable({ open: true });
    const field = screen.getByRole("textbox", { name: "Elsewhere" });
    field.focus();
    hide();
    expect(popupState()).toBe("closed");
    expect(document.activeElement).toBe(field);
    await nextFrame();
    expect(document.activeElement).toBe(field);
  });

  it("leaves focus the user had already let go to <body> alone", () => {
    const { hide } = mountResizable();
    const trigger = screen.getByRole("button", { name: "Trigger" });
    trigger.focus();
    // A press on nothing focusable while the trigger is still laid out.
    trigger.blur();
    hide();
    expect(document.activeElement).toBe(document.body);
  });

  it("acts only on the edge that hides the wrapper", () => {
    const { hide, show, landing } = mountResizable();
    show();
    expect(document.activeElement).toBe(document.body);
    hide();
    const options = screen.getByRole("button", { name: "Diff options" });
    options.focus();
    // Still hidden: a further notification is no new hide.
    hide();
    expect(document.activeElement).toBe(options);
    // Widened then narrowed again: a laid-out trigger keeps its focus.
    show();
    const trigger = screen.getByRole("button", { name: "Trigger" });
    trigger.focus();
    show();
    expect(document.activeElement).toBe(trigger);
    hide();
    expect(document.activeElement).toBe(landing);
  });

  it("keeps a popover opened over an already hidden trigger open through later notifications", () => {
    const { hide, popupState } = mountResizable();
    hide();
    act(() => {
      screen.getByRole("button", { name: "Open" }).click();
    });
    expect(popupState()).toBe("open");
    // Still hidden: no new edge, so nothing closes it.
    hide();
    expect(popupState()).toBe("open");
  });

  it("treats a wrapper collapsed to visibility: hidden as hidden", () => {
    const { wrap, landing, observer, popupState } = mountResizable({
      open: true,
    });
    screen.getByRole("button", { name: "In the popup" }).focus();
    act(() => {
      wrap.style.visibility = "hidden";
      observer.callback(
        [{ target: wrap } as unknown as ResizeObserverEntry],
        observer as unknown as ResizeObserver,
      );
    });
    expect(popupState()).toBe("closed");
    expect(document.activeElement).toBe(landing);
  });

  it("leaves focus already let go elsewhere alone a frame after closing an open popover", async () => {
    const { hide, popupState } = mountResizable({ open: true });
    const options = screen.getByRole("button", { name: "Diff options" });
    options.focus();
    // A press on nothing focusable while the trigger is still laid out.
    options.blur();
    hide();
    expect(popupState()).toBe("closed");
    await nextFrame();
    expect(document.activeElement).toBe(document.body);
  });

  it("lets go of the observer and the focus listeners when it unmounts", () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const { view, observer } = mountResizable();
    const added = add.mock.calls.filter(
      ([type]) => type === "focusin" || type === "focusout",
    );
    expect(added).toHaveLength(2);
    view.unmount();
    expect(observer.disconnected).toBe(true);
    for (const [type, listener, options] of added)
      expect(remove).toHaveBeenCalledWith(type, listener, options);
  });
});

/** The hosts' shape over the vendored Popover, open from the start: a pick
 *  inside the popup closes it directly, as the language pickers' rows do, and
 *  every other close goes through `onOpenChange`. */
function PopoverHost() {
  const [open, setOpen] = useState(true);
  const { wrapRef, controlsRef, returnFocusIfTriggerHidden } =
    useHiddenTriggerFocus({ open, close: () => setOpen(false) });
  return (
    <>
      <span ref={controlsRef} tabIndex={-1} data-testid="landing">
        <span ref={wrapRef} data-testid="wrap">
          <Popover
            open={open}
            onOpenChange={(next) => {
              setOpen(next);
              if (!next) returnFocusIfTriggerHidden();
            }}
          >
            <PopoverTrigger>Trigger</PopoverTrigger>
            <PopoverContent>
              <button type="button">In the popup</button>
              <button type="button" onClick={() => setOpen(false)}>
                Pick
              </button>
            </PopoverContent>
          </Popover>
        </span>
      </span>
      <input aria-label="Elsewhere" />
    </>
  );
}

describe("useHiddenTriggerFocus over the vendored Popover", () => {
  beforeEach(() => {
    RecordingResizeObserver.made = [];
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mountPopover() {
    render(<PopoverHost />);
    const wrap = screen.getByTestId("wrap");
    let laidOut = true;
    Object.defineProperty(wrap, "offsetParent", {
      configurable: true,
      get: () => (laidOut ? document.body : null),
    });
    const [observer] = RecordingResizeObserver.made.filter((o) =>
      o.observed.includes(wrap),
    );
    const notify = () =>
      observer.callback(
        [{ target: wrap } as unknown as ResizeObserverEntry],
        observer as unknown as ResizeObserver,
      );
    act(notify);
    const resize = (show: boolean) =>
      act(() => {
        laidOut = show;
        notify();
      });
    return {
      popup: screen.getByRole("dialog"),
      landing: screen.getByTestId("landing"),
      hide: () => resize(false),
      show: () => resize(true),
    };
  }

  const marked = (popup: HTMLElement) => ({
    animation: popup.style.animation,
    transitionProperty: popup.style.transitionProperty,
    visibility: popup.style.visibility,
  });
  const MARKED = {
    animation: "none",
    transitionProperty: "none",
    visibility: "hidden",
  };
  const UNMARKED = { animation: "", transitionProperty: "", visibility: "" };
  const pressEscape = (popup: HTMLElement) =>
    act(() => {
      fireEvent.keyDown(popup, { key: "Escape" });
    });
  /** A mouse press outside the popup, in the browser's order: focus moves at
   *  the mousedown, to `target` or, on nothing focusable, to `<body>`. */
  const pressOutside = (target: HTMLElement) =>
    act(() => {
      fireEvent.pointerDown(target, { pointerType: "mouse", button: 0 });
      fireEvent.mouseDown(target, { button: 0, detail: 1 });
      if (target === document.body)
        (document.activeElement as HTMLElement | null)?.blur();
      else target.focus();
      fireEvent.pointerUp(target, { pointerType: "mouse", button: 0 });
      fireEvent.mouseUp(target, { button: 0, detail: 1 });
      fireEvent.click(target, { button: 0, detail: 1 });
    });
  /** Keeps the popup mounted past its close, as a running exit animation
   *  does, until the returned call ends it. */
  const holdExit = (popup: HTMLElement) => {
    let end = () => undefined as void;
    const finished = new Promise<void>((resolve) => {
      end = resolve;
    });
    popup.getAnimations = () => [
      { finished, playState: "running" } as unknown as Animation,
    ];
    return end;
  };
  const twoFrames = async () => {
    await nextFrame();
    await nextFrame();
  };

  // jsdom runs no animation or transition (setup.ts stubs getAnimations to
  // none), so these pin the mark and focus, not the painted frames.
  it("keeps the mark on the vendored popup through the resize close until it unmounts", async () => {
    const { hide, popup, landing } = mountPopover();
    screen.getByRole("button", { name: "In the popup" }).focus();
    hide();
    expect(popup.isConnected).toBe(true);
    expect(popup.hasAttribute("data-closed")).toBe(true);
    expect(marked(popup)).toEqual(MARKED);
    expect(document.activeElement).toBe(landing);
    await twoFrames();
    expect(popup.isConnected).toBe(false);
    expect(document.activeElement).toBe(landing);
  });

  it("leaves an Escape close its exit animation and Base UI's focus return", async () => {
    const { popup } = mountPopover();
    screen.getByRole("button", { name: "In the popup" }).focus();
    pressEscape(popup);
    expect(popup.hasAttribute("data-closed")).toBe(true);
    expect(popup.isConnected).toBe(true);
    expect(marked(popup)).toEqual(UNMARKED);
    await twoFrames();
    expect(popup.isConnected).toBe(false);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Trigger" }),
    );
  });

  it("marks a popup an Escape left fading and lands focus from it when a resize hides the trigger", async () => {
    const { hide, popup, landing } = mountPopover();
    screen.getByRole("button", { name: "In the popup" }).focus();
    pressEscape(popup);
    expect(popup.isConnected).toBe(true);
    hide();
    expect(marked(popup)).toEqual(MARKED);
    expect(document.activeElement).toBe(landing);
    await twoFrames();
    expect(popup.isConnected).toBe(false);
    expect(document.activeElement).toBe(landing);
  });

  it("marks a popup a pick left fading and lands focus from it when a resize hides the trigger", async () => {
    const { hide, popup, landing } = mountPopover();
    const pick = screen.getByRole("button", { name: "Pick" });
    pick.focus();
    act(() => {
      pick.click();
    });
    expect(popup.hasAttribute("data-closed")).toBe(true);
    expect(popup.isConnected).toBe(true);
    hide();
    expect(marked(popup)).toEqual(MARKED);
    expect(document.activeElement).toBe(landing);
    await twoFrames();
    expect(document.activeElement).toBe(landing);
  });

  it("marks a fading popup but leaves focus held elsewhere alone", async () => {
    const { hide, popup } = mountPopover();
    const field = screen.getByRole("textbox", { name: "Elsewhere" });
    pressEscape(popup);
    field.focus();
    hide();
    expect(marked(popup)).toEqual(MARKED);
    expect(document.activeElement).toBe(field);
    await twoFrames();
    expect(document.activeElement).toBe(field);
  });

  it("lands focus an outside press dropped to <body> when a resize hides the trigger of the fading popup", async () => {
    const { hide, popup, landing } = mountPopover();
    screen.getByRole("button", { name: "In the popup" }).focus();
    const endExit = holdExit(popup);
    pressOutside(document.body);
    // Past the close's own frame, whose rescue finds the trigger still shown.
    await twoFrames();
    expect(popup.hasAttribute("data-closed")).toBe(true);
    expect(popup.isConnected).toBe(true);
    expect(document.activeElement).toBe(document.body);
    hide();
    await nextFrame();
    expect(document.activeElement).toBe(landing);
    expect(popup.isConnected).toBe(true);
    endExit();
    await twoFrames();
    expect(popup.isConnected).toBe(false);
    expect(document.activeElement).toBe(landing);
  });

  it("leaves focus an outside press moved to a field alone when a resize hides the trigger of the fading popup", async () => {
    const { hide, popup } = mountPopover();
    screen.getByRole("button", { name: "In the popup" }).focus();
    const field = screen.getByRole("textbox", { name: "Elsewhere" });
    const endExit = holdExit(popup);
    pressOutside(field);
    // Past the close's own frame, whose rescue finds the trigger still shown.
    await twoFrames();
    expect(popup.hasAttribute("data-closed")).toBe(true);
    expect(popup.isConnected).toBe(true);
    expect(document.activeElement).toBe(field);
    hide();
    await nextFrame();
    expect(document.activeElement).toBe(field);
    expect(popup.isConnected).toBe(true);
    endExit();
    await twoFrames();
    expect(popup.isConnected).toBe(false);
    expect(document.activeElement).toBe(field);
  });

  it("gives a popup reopened before it unmounted Base UI's initial focus, unmarked", async () => {
    const { hide, popup } = mountPopover();
    hide();
    expect(popup.isConnected).toBe(true);
    act(() => {
      screen.getByRole("button", { name: "Trigger", hidden: true }).click();
    });
    const reopened = screen.getByRole("dialog");
    expect(marked(reopened)).toEqual(UNMARKED);
    await twoFrames();
    expect(reopened.isConnected).toBe(true);
    expect(reopened.contains(document.activeElement)).toBe(true);
  });

  it("keeps a resize-closed popup marked when the trigger shows again before it unmounts", async () => {
    const { hide, show, popup } = mountPopover();
    hide();
    show();
    expect(marked(popup)).toEqual(MARKED);
    await twoFrames();
    expect(popup.isConnected).toBe(false);
  });

  it("lets go of an unmounted popup, so a later resize marks nothing", async () => {
    const { hide, popup, landing } = mountPopover();
    pressEscape(popup);
    await twoFrames();
    expect(popup.isConnected).toBe(false);
    const trigger = screen.getByRole("button", { name: "Trigger" });
    trigger.focus();
    hide();
    expect(marked(popup)).toEqual(UNMARKED);
    expect(document.activeElement).toBe(landing);
  });
});
