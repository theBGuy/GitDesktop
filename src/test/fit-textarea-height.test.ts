import { afterEach, describe, expect, it } from "vitest";
import { fitTextareaHeight } from "@/lib/fit-textarea-height";

/** A browser's view of a scroller: while `field` is collapsed to
 *  `height: auto` its content is `collapsed` px tall, else `natural` px, and
 *  the scroll stays clamped to that range (jsdom lays nothing out). */
function scroller(
  field: HTMLElement,
  geometry: { client: number; natural: number; collapsed: number },
) {
  const box = document.createElement("div");
  const max = () =>
    (field.style.height === "auto" ? geometry.collapsed : geometry.natural) -
    geometry.client;
  let top = 0;
  Object.defineProperty(box, "scrollTop", {
    configurable: true,
    get: () => {
      top = Math.min(top, max());
      return top;
    },
    set: (v: number) => {
      top = Math.max(0, Math.min(v, max()));
    },
  });
  return box;
}

/** A textarea whose content measures `content` px; reading it lays out. */
function measuredField(content: number, layout?: () => void) {
  const field = document.createElement("textarea");
  Object.defineProperty(field, "scrollHeight", {
    configurable: true,
    get: () => {
      layout?.();
      return content;
    },
  });
  return field;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("fitTextareaHeight", () => {
  it("puts every scrolled ancestor back after the measuring collapse", () => {
    const boxes: HTMLElement[] = [];
    const field = measuredField(300, () => {
      for (const b of boxes) void b.scrollTop;
    });
    const outer = scroller(field, {
      client: 100,
      natural: 500,
      collapsed: 150,
    });
    const middle = scroller(field, {
      client: 100,
      natural: 400,
      collapsed: 120,
    });
    const unscrolled = scroller(field, {
      client: 100,
      natural: 300,
      collapsed: 100,
    });
    boxes.push(outer, middle, unscrolled);
    outer.append(middle);
    middle.append(unscrolled);
    unscrolled.append(field);
    document.body.append(outer);
    outer.scrollTop = 350;
    middle.scrollTop = 260;

    fitTextareaHeight(field, 120);

    expect(field.style.height).toBe("120px");
    expect(outer.scrollTop).toBe(350);
    expect(middle.scrollTop).toBe(260);
    expect(unscrolled.scrollTop).toBe(0);
  });

  it("grows to the content below the cap and stops at the cap above it", () => {
    const short = measuredField(48);
    document.body.append(short);
    fitTextareaHeight(short, 120);
    expect(short.style.height).toBe("48px");

    const tall = measuredField(121);
    document.body.append(tall);
    fitTextareaHeight(tall, 120);
    expect(tall.style.height).toBe("120px");

    const atCap = measuredField(160);
    document.body.append(atCap);
    fitTextareaHeight(atCap, 160);
    expect(atCap.style.height).toBe("160px");
  });
});
