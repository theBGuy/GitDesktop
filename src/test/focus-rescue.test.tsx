import { act, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFocusHandoff } from "@/lib/focus-handoff";
import { focusIsLost } from "@/lib/focus-lost";
import { installFocusRescue } from "@/lib/focus-rescue";

let frames: FrameRequestCallback[] = [];
const stops: (() => void)[] = [];

beforeEach(() => {
  frames = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function install() {
  const stop = installFocusRescue();
  stops.push(stop);
  return stop;
}

/** The observer's callback is a microtask after the removal. */
const observed = () => act(async () => undefined);
const flushFrames = () =>
  act(() => {
    for (const cb of frames.splice(0)) cb(performance.now());
  });

function mount(html: string) {
  document.body.innerHTML = html;
  const byId = (id: string) => document.getElementById(id) as HTMLElement;
  return byId;
}

const NESTED = `
  <div id="outer" data-focus-rescue tabindex="-1">
    <div id="inner" data-focus-rescue tabindex="-1">
      <button id="child" type="button">Child</button>
    </div>
    <button id="sibling" type="button">Sibling</button>
  </div>
  <div id="portal"><button id="popup" type="button">Popup</button></div>`;

describe("focus rescue", () => {
  it("lands on the owner a frame after the focused element leaves", async () => {
    install();
    const $ = mount(NESTED);
    $("child").focus();
    $("child").remove();
    await observed();
    expect($("inner")).not.toHaveFocus();
    await flushFrames();
    expect($("inner")).toHaveFocus();
    // The landing is provisional: still lost to any taker, until focus moves.
    expect(focusIsLost()).toBe(true);
    $("sibling").focus();
    expect(focusIsLost()).toBe(false);
    $("inner").focus();
    expect(focusIsLost()).toBe(false);
  });

  it("retires a standing landing's mark when the rescue stops", async () => {
    // Also queued for afterEach: a red assertion must not leak the holder.
    const stop = install();
    const $ = mount(NESTED);
    $("child").focus();
    $("child").remove();
    await observed();
    await flushFrames();
    expect($("inner")).toHaveFocus();
    expect(focusIsLost()).toBe(true);
    stop();
    expect(focusIsLost()).toBe(false);
  });

  it("retires the mark on a press, which focus never left", async () => {
    install();
    const $ = mount(NESTED);
    $("child").focus();
    $("child").remove();
    await observed();
    await flushFrames();
    expect(focusIsLost()).toBe(true);
    fireEvent.pointerDown($("inner"));
    expect($("inner")).toHaveFocus();
    expect(focusIsLost()).toBe(false);
  });

  it("lands on the nearest connected owner", async () => {
    install();
    const $ = mount(NESTED);
    $("child").focus();
    $("inner").remove();
    await observed();
    await flushFrames();
    expect($("outer")).toHaveFocus();
  });

  it("skips a hidden owner for the next one out, else lands nowhere", async () => {
    install();
    const $ = mount(NESTED);
    $("child").focus();
    $("inner").style.display = "none";
    $("child").remove();
    await observed();
    await flushFrames();
    expect($("outer")).toHaveFocus();

    const $$ = mount(NESTED);
    $$("child").focus();
    $$("outer").style.display = "none";
    $$("child").remove();
    await observed();
    await flushFrames();
    expect(document.activeElement).toBe(document.body);
  });

  it("does nothing while the focused element stays connected", async () => {
    install();
    const $ = mount(NESTED);
    $("child").focus();
    $("outer").append(document.createElement("span"));
    await observed();
    expect(frames).toHaveLength(0);
    expect($("child")).toHaveFocus();
  });

  it("drops the record when the user blurs focus to nowhere", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    install();
    const $ = mount(NESTED);
    $("child").focus();
    // A press on something unfocusable: focus leaves for <body>, no focusin.
    $("child").blur();
    await observed();
    $("child").remove();
    await observed();
    expect(frames).toHaveLength(0);
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps the record when the window loses focus", async () => {
    // An app switch: focus leaves for nowhere while the element stays.
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    install();
    const $ = mount(NESTED);
    $("child").focus();
    $("child").blur();
    await observed();
    $("child").remove();
    await observed();
    await flushFrames();
    expect($("inner")).toHaveFocus();
  });

  it("keeps the record when focus leaves with its element", async () => {
    install();
    const $ = mount(NESTED);
    $("child").focus();
    // An engine that fires focusout on removal, before the node leaves.
    $("child").dispatchEvent(
      new FocusEvent("focusout", { bubbles: true, relatedTarget: null }),
    );
    $("child").remove();
    await observed();
    await flushFrames();
    expect($("inner")).toHaveFocus();
  });

  it("leaves a later taker of lost focus free to land after the rescue", async () => {
    install();
    const $ = mount(NESTED);
    let settle: () => void = () => undefined;
    const awaited = new Promise<void>((resolve) => {
      settle = resolve;
    });
    // A continuation that takes only lost focus, as a job action's does.
    const taken = awaited.then(() => {
      if (focusIsLost()) $("sibling").focus();
    });
    $("child").focus();
    $("child").remove();
    await observed();
    await flushFrames();
    expect($("inner")).toHaveFocus();
    settle();
    await taken;
    expect($("sibling")).toHaveFocus();
  });

  it("rescues nothing for focus held outside every owner", async () => {
    install();
    const $ = mount(NESTED);
    $("child").focus();
    $("popup").focus();
    $("popup").remove();
    $("child").remove();
    await observed();
    await flushFrames();
    expect(document.activeElement).toBe(document.body);
  });

  it("leaves focus moved elsewhere before the frame", async () => {
    install();
    const $ = mount(NESTED);
    $("child").focus();
    $("child").remove();
    await observed();
    expect(frames).toHaveLength(1);
    // A move that a later commit undoes still retires the record.
    $("sibling").focus();
    $("sibling").blur();
    await flushFrames();
    expect(document.activeElement).toBe(document.body);
  });

  it("lets a handoff frame requested in the same commit land first", async () => {
    install();
    const landed: string[] = [];
    function View() {
      const [shown, setShown] = useState(true);
      const target = useRef<HTMLButtonElement>(null);
      const handoff = useFocusHandoff<string>();
      useLayoutEffect(() => {
        handoff.commit(
          () => shown === false,
          () => target.current?.focus(),
        );
      }, [handoff, shown]);
      return (
        <div
          data-testid="owner"
          data-focus-rescue=""
          tabIndex={-1}
          onFocus={(e) =>
            landed.push(
              e.target === e.currentTarget
                ? "owner"
                : `${e.target.textContent}`,
            )
          }
        >
          {shown && (
            <button
              type="button"
              onClick={() => {
                handoff.arm("leave");
                setShown(false);
              }}
            >
              Leave
            </button>
          )}
          <button ref={target} type="button">
            Target
          </button>
        </div>
      );
    }
    render(<View />);
    const leave = screen.getByRole("button", { name: "Leave" });
    act(() => leave.focus());
    landed.length = 0;
    act(() => {
      fireEvent.click(leave);
    });
    await observed();
    // Both frames were requested: the handoff's in the commit, the rescue's
    // after it, so the rescue finds focus no longer lost.
    expect(frames).toHaveLength(2);
    await flushFrames();
    expect(landed).toEqual(["Target"]);
    expect(screen.getByRole("button", { name: "Target" })).toHaveFocus();
  });

  it("stops listening and observing once every holder stops", async () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const first = installFocusRescue();
    const second = installFocusRescue();
    const $ = mount(NESTED);
    $("child").focus();
    expect(observe).toHaveBeenCalledTimes(1);
    first();
    first();
    expect(remove).not.toHaveBeenCalled();
    second();
    for (const type of ["focusin", "focusout", "pointerdown"]) {
      const calls = (spy: typeof add) =>
        spy.mock.calls.filter(([t]) => t === type);
      expect(calls(add)).toHaveLength(1);
      expect(calls(remove)).toEqual([[...calls(add)[0]]]);
    }
    expect(disconnect).toHaveBeenCalledTimes(observe.mock.calls.length);
    $("child").remove();
    await observed();
    await flushFrames();
    expect(frames).toHaveLength(0);
    expect(document.activeElement).toBe(document.body);
  });
});
