import { afterEach, describe, expect, it } from "vitest";
import {
  MENU_KEY_ANCHOR_INSET_PX,
  openContextMenuFromKey,
} from "@/lib/context-menu";

afterEach(() => {
  document.body.replaceChildren();
});

function row(rect: Partial<DOMRect>): HTMLElement {
  const el = document.createElement("div");
  el.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      width: 0,
      height: 0,
      right: 0,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
      ...rect,
    }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

/** The one `contextmenu` that reaches the document, and its target. */
function capture(): { events: MouseEvent[]; stop: () => void } {
  const events: MouseEvent[] = [];
  const onMenu = (e: MouseEvent) => {
    events.push(e);
  };
  document.addEventListener("contextmenu", onMenu);
  return {
    events,
    stop: () => document.removeEventListener("contextmenu", onMenu),
  };
}

describe("openContextMenuFromKey", () => {
  it("sends the contextmenu a right-click sends, anchored inside the row", () => {
    const target = row({ left: 100.4, top: 50.2, height: 31 });
    const seen = capture();
    openContextMenuFromKey(target);
    seen.stop();
    expect(seen.events).toHaveLength(1);
    const [e] = seen.events;
    expect(e).toBeInstanceOf(window.MouseEvent);
    expect(e.type).toBe("contextmenu");
    expect(e.target).toBe(target);
    expect(e.bubbles).toBe(true);
    expect(e.cancelable).toBe(true);
    expect(e.button).toBe(2);
    expect(e.clientX).toBe(Math.round(100.4 + MENU_KEY_ANCHOR_INSET_PX));
    expect(e.clientX).toBe(112);
    expect(e.clientY).toBe(Math.round(50.2 + 31 / 2));
    expect(e.clientY).toBe(66);
  });

  it("anchors a zero-size row at its own corner plus the inset", () => {
    const target = row({});
    const seen = capture();
    openContextMenuFromKey(target);
    seen.stop();
    expect(seen.events.map((e) => [e.clientX, e.clientY])).toEqual([
      [MENU_KEY_ANCHOR_INSET_PX, 0],
    ]);
  });
});
