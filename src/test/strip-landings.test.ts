import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackActivationKeys } from "@/features/repo-tabs/strip-focus";
import {
  createLandingQueue,
  type Landing,
  type LandingQueue,
} from "@/features/repo-tabs/strip-landings";

// Identities are matched by dataset value, never through a selector.
const A = '/repo/a "quoted" \\ b';
const B = "/repo/b";
const FOLDED = "/repo/folded";

interface Fixture {
  nav: HTMLElement;
  column: HTMLElement;
  outside: HTMLButtonElement;
  picker: HTMLButtonElement;
  item: (key: string) => HTMLElement;
  queue: LandingQueue;
  /** What `env.nav()` answers; null stands for "no tab listed". */
  setNav: (el: HTMLElement | null) => void;
}

const stops: (() => void)[] = [];

beforeEach(() => {
  stops.push(trackActivationKeys());
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function button(parent: HTMLElement, key?: string): HTMLButtonElement {
  const el = document.createElement("button");
  if (key !== undefined) {
    el.dataset.stripItem = key;
    el.tabIndex = -1;
  }
  parent.appendChild(el);
  return el;
}

function setup(opts: { start?: boolean } = {}): Fixture {
  const column = document.createElement("div");
  const nav = document.createElement("nav");
  for (const key of [A, B, "more", "keep", "plus"]) button(nav, key);
  // B is the roving stop.
  (nav.children[1] as HTMLElement).tabIndex = 0;
  column.appendChild(nav);
  const outside = button(document.body);
  outside.textContent = "outside";
  document.body.prepend(column);
  const picker = button(document.body);
  picker.dataset.repoPickerTrigger = "";
  let shown: HTMLElement | null = nav;
  const listed = new Set([A, B, FOLDED]);
  const queue = createLandingQueue({
    nav: () => shown,
    column: () => column,
    listed: (id) => listed.has(id),
  });
  if (opts.start !== false) stops.push(queue.start());
  const item = (key: string) => {
    for (const el of nav.querySelectorAll<HTMLElement>("[data-strip-item]"))
      if (el.dataset.stripItem === key) return el;
    throw new Error(`no item ${key}`);
  };
  return {
    nav,
    column,
    outside,
    picker,
    item,
    queue,
    setNav: (el) => {
      shown = el;
    },
  };
}

const holdKey = (key = "Enter") => fireEvent.keyDown(document.body, { key });
const releaseKey = (key = "Enter") => fireEvent.keyUp(document.body, { key });

const tab = (id: string): Landing => ({ kind: "tab", id });

describe("landing queue: timing", () => {
  it("U1 runs at once with no key held", () => {
    const f = setup();
    expect(f.queue.enqueue(tab(A))).toBe(true);
    expect(document.activeElement).toBe(f.item(A));
  });

  it.each([
    ["Enter", "Enter"],
    ["Space", " "],
  ])("U2 waits for the keyup of a held %s", (_name, key) => {
    const f = setup();
    holdKey(key);
    expect(f.queue.enqueue(tab(A))).toBe(true);
    expect(document.activeElement).toBe(document.body);
    releaseKey(key);
    expect(document.activeElement).toBe(f.item(A));
  });

  it("U2 runs on a window blur while the key is held", () => {
    const f = setup();
    holdKey();
    f.queue.enqueue(tab(A));
    expect(document.activeElement).toBe(document.body);
    fireEvent.blur(window);
    expect(document.activeElement).toBe(f.item(A));
  });

  it("U18 a second activation key pressed and released under a held one releases nothing", () => {
    const f = setup();
    holdKey("Enter");
    f.queue.enqueue(tab(A));
    holdKey(" ");
    releaseKey(" ");
    expect(document.activeElement).toBe(document.body);
    releaseKey("Enter");
    expect(document.activeElement).toBe(f.item(A));
  });

  it("U18 the landing waits for the last of two held keys, whichever goes up first", () => {
    const f = setup();
    holdKey("Enter");
    holdKey(" ");
    f.queue.enqueue(tab(A));
    releaseKey("Enter");
    expect(document.activeElement).toBe(document.body);
    releaseKey(" ");
    expect(document.activeElement).toBe(f.item(A));
  });

  it("U18 a window blur clears every held key", () => {
    const f = setup();
    holdKey("Enter");
    holdKey(" ");
    f.queue.enqueue(tab(A));
    fireEvent.blur(window);
    expect(document.activeElement).toBe(f.item(A));
    (document.activeElement as HTMLElement).blur();
    // No key is held after the blur: a new move runs at once.
    f.queue.enqueue(tab(B));
    expect(document.activeElement).toBe(f.item(B));
  });

  it("U18 the last stop clears every held key", () => {
    const f = setup();
    holdKey("Enter");
    holdKey(" ");
    for (const stop of stops.splice(0)) stop();
    stops.push(trackActivationKeys(), f.queue.start());
    f.queue.enqueue(tab(A));
    expect(document.activeElement).toBe(f.item(A));
  });

  it("U19 a keyup of the held physical key releases, whatever key it reports", () => {
    const f = setup();
    fireEvent.keyDown(document.body, { key: "Enter", code: "Enter" });
    f.queue.enqueue(tab(A));
    expect(document.activeElement).toBe(document.body);
    // A modifier pressed in between changes the reported key, not the code.
    const other = String.fromCharCode(160);
    fireEvent.keyUp(document.body, { key: other, code: "Enter" });
    expect(document.activeElement).toBe(f.item(A));
  });

  it("U19 Enter and keypad Enter held together: nothing lands until both are up", () => {
    const f = setup();
    fireEvent.keyDown(document.body, { key: "Enter", code: "Enter" });
    fireEvent.keyDown(document.body, { key: "Enter", code: "NumpadEnter" });
    f.queue.enqueue(tab(A));
    fireEvent.keyUp(document.body, { key: "Enter", code: "NumpadEnter" });
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyUp(document.body, { key: "Enter", code: "Enter" });
    expect(document.activeElement).toBe(f.item(A));
  });

  it('U19 two keys whose code is "Unidentified" stay apart: nothing lands until both are up', () => {
    const f = setup();
    fireEvent.keyDown(document.body, { key: "Enter", code: "Unidentified" });
    fireEvent.keyDown(document.body, { key: " ", code: "Unidentified" });
    f.queue.enqueue(tab(A));
    fireEvent.keyUp(document.body, { key: " ", code: "Unidentified" });
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyUp(document.body, { key: "Enter", code: "Unidentified" });
    expect(document.activeElement).toBe(f.item(A));
  });
});

describe("landing queue: one slot", () => {
  it("U3 under one held key only the newer move lands", () => {
    const f = setup();
    const older = vi.spyOn(f.item(A), "focus");
    holdKey();
    f.queue.enqueue(tab(A));
    f.queue.enqueue(tab(B));
    releaseKey();
    expect(document.activeElement).toBe(f.item(B));
    expect(older).not.toHaveBeenCalled();
  });

  it("U4 drop empties a waiting slot", () => {
    const f = setup();
    const spy = vi.spyOn(f.item(A), "focus");
    holdKey();
    f.queue.enqueue(tab(A));
    f.queue.drop();
    releaseKey();
    expect(spy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });

  it("U5 drop empties a held slot: its release does nothing", () => {
    const f = setup();
    const release = f.queue.hold(tab(A));
    f.queue.drop();
    release();
    expect(document.activeElement).toBe(document.body);
  });

  it("U6 a focus move to a place the origin allows drops a waiting move", () => {
    const f = setup();
    const spy = vi.spyOn(f.item(A), "focus");
    holdKey();
    f.queue.enqueue(tab(A));
    f.item(B).focus();
    releaseKey();
    expect(spy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(f.item(B));
  });

  it("U7 hold after enqueue replaces the waiting move", () => {
    const f = setup();
    const spy = vi.spyOn(f.item(A), "focus");
    holdKey();
    f.queue.enqueue(tab(A));
    const release = f.queue.hold(tab(B));
    releaseKey();
    expect(spy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
    release();
    expect(document.activeElement).toBe(f.item(B));
  });

  it("U7 enqueue after hold replaces the held move: its release does nothing", () => {
    const f = setup();
    const spy = vi.spyOn(f.item(A), "focus");
    holdKey();
    const release = f.queue.hold(tab(A));
    f.queue.enqueue(tab(B));
    release();
    releaseKey();
    expect(spy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(f.item(B));
  });
});

describe("landing queue: held moves", () => {
  it("U8 a held move survives a focus move and lands after its release", () => {
    const f = setup();
    holdKey();
    const release = f.queue.hold(tab(A));
    f.item(B).focus();
    release();
    expect(document.activeElement).toBe(f.item(B));
    releaseKey();
    expect(document.activeElement).toBe(f.item(A));
  });

  it("U9 the release checks the origin: refused with focus outside the row", () => {
    const f = setup();
    const spy = vi.spyOn(f.item(A), "focus");
    const release = f.queue.hold(tab(A));
    f.outside.focus();
    release();
    expect(spy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(f.outside);
  });

  it("U9b a release refused under a held key stays refused once its focus place goes unrendered", () => {
    const f = setup();
    const spy = vi.spyOn(f.item(A), "focus");
    holdKey();
    const release = f.queue.hold(tab(A));
    f.outside.focus();
    release();
    // Hiding the focused element sends no focusin, and settle would read it as lost.
    f.outside.style.display = "none";
    releaseKey();
    expect(spy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(f.outside);
  });

  it("U16 a move held with `anywhere` acts from outside the row, at release and at settle", () => {
    const f = setup();
    holdKey();
    const release = f.queue.hold(tab(A), true);
    f.outside.focus();
    release();
    expect(document.activeElement).toBe(f.outside);
    releaseKey();
    expect(document.activeElement).toBe(f.item(A));
  });

  it("U16 the same move held without the flag is refused there", () => {
    const f = setup();
    holdKey();
    const release = f.queue.hold(tab(A));
    f.outside.focus();
    release();
    releaseKey();
    expect(document.activeElement).toBe(f.outside);
  });
});

type Place = "lost" | "unrendered" | "keep" | "row" | "outside";

const SAMPLE: Record<Landing["kind"], Landing> = {
  kept: { kind: "kept", id: A },
  "keep-return": { kind: "keep-return" },
  "item-left": { kind: "item-left", id: A },
  tab: { kind: "tab", id: A },
  moved: { kind: "moved", id: A },
  "menu-closed": { kind: "menu-closed", closing: FOLDED, before: [FOLDED, A] },
  closed: { kind: "closed", closing: FOLDED, before: [FOLDED, A] },
};

const ORIGINS: Record<Landing["kind"], Record<Place, boolean>> = {
  kept: {
    lost: true,
    unrendered: true,
    keep: true,
    row: false,
    outside: false,
  },
  "keep-return": {
    lost: true,
    unrendered: true,
    keep: true,
    row: true,
    outside: false,
  },
  "item-left": {
    lost: true,
    unrendered: true,
    keep: false,
    row: false,
    outside: false,
  },
  tab: { lost: true, unrendered: true, keep: true, row: true, outside: false },
  moved: {
    lost: true,
    unrendered: true,
    keep: true,
    row: true,
    outside: false,
  },
  "menu-closed": {
    lost: true,
    unrendered: true,
    keep: true,
    row: true,
    outside: false,
  },
  closed: {
    lost: true,
    unrendered: true,
    keep: false,
    row: false,
    outside: false,
  },
};

function focusPlace(f: Fixture, place: Place): void {
  const focusers: Record<Place, () => void> = {
    lost: () => {
      (document.activeElement as HTMLElement | null)?.blur();
    },
    unrendered: () => {
      const hidden = document.createElement("div");
      document.body.appendChild(hidden);
      button(hidden).focus();
      hidden.style.display = "none";
    },
    keep: () => f.item("keep").focus(),
    row: () => f.item(B).focus(),
    outside: () => f.outside.focus(),
  };
  focusers[place]();
}

describe("landing queue: origins", () => {
  const kinds = Object.keys(SAMPLE) as Landing["kind"][];
  const places: Place[] = ["lost", "unrendered", "keep", "row", "outside"];
  it.each(
    kinds.flatMap((kind) => places.map((place) => [kind, place] as const)),
  )("U10 %s with focus %s", (kind, place) => {
    const f = setup();
    focusPlace(f, place);
    holdKey();
    expect(f.queue.enqueue(SAMPLE[kind])).toBe(ORIGINS[kind][place]);
    f.queue.drop();
  });

  it("U11 a refused offer leaves the pending move in place, and it still lands", () => {
    const f = setup();
    f.item(B).focus();
    holdKey();
    expect(f.queue.enqueue(tab(A))).toBe(true);
    expect(f.queue.enqueue({ kind: "item-left", id: B })).toBe(false);
    releaseKey();
    expect(document.activeElement).toBe(f.item(A));
  });

  it("U12 the origin is read again when the move runs", () => {
    const f = setup();
    const spy = vi.spyOn(f.item(A), "focus");
    f.outside.focus();
    f.outside.style.display = "none";
    holdKey();
    expect(f.queue.enqueue(tab(A))).toBe(true);
    f.outside.style.display = "";
    releaseKey();
    expect(spy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(f.outside);
  });

  it("U15 enqueue answers a boolean", () => {
    const f = setup();
    holdKey();
    expect(f.queue.enqueue(tab(A))).toBe(true);
    f.outside.focus();
    expect(f.queue.enqueue(tab(A))).toBe(false);
  });
});

describe("landing queue: derivations (no key held)", () => {
  it("U13 kept and tab focus nothing when their tab is not on screen", () => {
    const f = setup();
    expect(f.queue.enqueue({ kind: "kept", id: FOLDED })).toBe(true);
    expect(document.activeElement).toBe(document.body);
    expect(f.queue.enqueue(tab(FOLDED))).toBe(true);
    expect(document.activeElement).toBe(document.body);
    f.setNav(null);
    f.queue.enqueue(tab(A));
    expect(document.activeElement).toBe(document.body);
  });

  it("U13 kept focuses its tab", () => {
    const f = setup();
    f.item("keep").focus();
    f.queue.enqueue({ kind: "kept", id: A });
    expect(document.activeElement).toBe(f.item(A));
  });

  it("U13 keep-return focuses Keep, and nothing once Keep is gone", () => {
    const f = setup();
    f.item(A).focus();
    f.queue.enqueue({ kind: "keep-return" });
    expect(document.activeElement).toBe(f.item("keep"));
    const keep = f.item("keep");
    keep.remove();
    f.queue.enqueue({ kind: "keep-return" });
    expect(document.activeElement).toBe(document.body);
  });

  it("U13 item-left: the item itself when it is on screen again", () => {
    const f = setup();
    f.queue.enqueue({ kind: "item-left", id: A });
    expect(document.activeElement).toBe(f.item(A));
  });

  it('U13 item-left: a listed tab that is folded hands focus to "N more"', () => {
    const f = setup();
    f.queue.enqueue({ kind: "item-left", id: FOLDED });
    expect(document.activeElement).toBe(f.item("more"));
  });

  it('U13 item-left: the roving stop without "N more", and for a row control', () => {
    const f = setup();
    f.item("more").remove();
    f.queue.enqueue({ kind: "item-left", id: FOLDED });
    expect(document.activeElement).toBe(f.item(B));
    (document.activeElement as HTMLElement).blur();
    f.item("keep").remove();
    f.queue.enqueue({ kind: "item-left", id: "keep" });
    expect(document.activeElement).toBe(f.item(B));
  });

  it("U13 item-left: nothing when the row is gone", () => {
    const f = setup();
    f.setNav(null);
    f.queue.enqueue({ kind: "item-left", id: A });
    expect(document.activeElement).toBe(document.body);
  });

  it("U17 moved: the tab itself while it is on screen", () => {
    const f = setup();
    f.queue.enqueue({ kind: "moved", id: A });
    expect(document.activeElement).toBe(f.item(A));
  });

  it('U17 moved: a listed tab that is folded hands focus to "N more"', () => {
    const f = setup();
    const more = f.item("more");
    f.queue.enqueue({ kind: "moved", id: FOLDED });
    expect(document.activeElement).toBe(more);
  });

  it("U17 moved: nothing for a tab no longer listed, nor once the row is gone", () => {
    const f = setup();
    f.queue.enqueue({ kind: "moved", id: "/repo/gone" });
    expect(document.activeElement).toBe(document.body);
    f.setNav(null);
    f.queue.enqueue({ kind: "moved", id: A });
    expect(document.activeElement).toBe(document.body);
  });

  it("U13 closed: nothing while the closed tab is on screen again", () => {
    const f = setup();
    f.queue.enqueue({ kind: "closed", closing: A, before: [A, B] });
    expect(document.activeElement).toBe(document.body);
  });

  it("U13 closed: folded ids leave `before` before the close rule", () => {
    const f = setup();
    f.queue.enqueue({
      kind: "closed",
      closing: "/repo/gone",
      before: [A, "/repo/gone", FOLDED, B],
    });
    expect(document.activeElement).toBe(f.item(B));
  });

  it("U13 closed: Keep, then +, when no tab neighbours the closed one", () => {
    const f = setup();
    f.queue.enqueue({
      kind: "closed",
      closing: "/repo/gone",
      before: ["/repo/gone"],
    });
    expect(document.activeElement).toBe(f.item("keep"));
    (document.activeElement as HTMLElement).blur();
    f.item("keep").remove();
    f.queue.enqueue({
      kind: "closed",
      closing: "/repo/gone",
      before: ["/repo/gone"],
    });
    expect(document.activeElement).toBe(f.item("plus"));
  });

  it("U13 closed: the repository picker once the row is gone", () => {
    const f = setup();
    f.nav.remove();
    f.queue.enqueue({ kind: "closed", closing: A, before: [A] });
    expect(document.activeElement).toBe(f.picker);
    (document.activeElement as HTMLElement).blur();
    f.setNav(null);
    f.queue.enqueue({ kind: "closed", closing: A, before: [A] });
    expect(document.activeElement).toBe(f.picker);
  });

  it("U13 closed: the column's first tabbable when the picker refuses focus", () => {
    const f = setup();
    f.nav.remove();
    const first = button(f.column);
    f.picker.style.display = "none";
    f.queue.enqueue({ kind: "closed", closing: A, before: [A] });
    expect(document.activeElement).toBe(first);
  });

  it("U13 menu-closed: the close rule while the row is connected, nothing once it is gone", () => {
    const f = setup();
    f.queue.enqueue({
      kind: "menu-closed",
      closing: "/repo/gone",
      before: [A, "/repo/gone", B],
    });
    expect(document.activeElement).toBe(f.item(B));
    (document.activeElement as HTMLElement).blur();
    f.queue.enqueue({ kind: "menu-closed", closing: A, before: [A, B] });
    expect(document.activeElement).toBe(document.body);
    f.nav.remove();
    f.queue.enqueue({ kind: "menu-closed", closing: A, before: [A] });
    expect(document.activeElement).toBe(document.body);
    f.setNav(null);
    f.queue.enqueue({ kind: "menu-closed", closing: A, before: [A] });
    expect(document.activeElement).toBe(document.body);
  });
});

describe("landing queue: start and stop", () => {
  it("U14 the stop empties the slot", () => {
    const f = setup({ start: false });
    const stop = f.queue.start();
    holdKey();
    f.queue.enqueue(tab(A));
    stop();
    releaseKey();
    expect(document.activeElement).toBe(document.body);
  });

  it("U14 the stop removes the focus listener", () => {
    const f = setup({ start: false });
    f.queue.start()();
    holdKey();
    f.queue.enqueue(tab(A));
    f.item(B).focus();
    releaseKey();
    expect(document.activeElement).toBe(f.item(A));
  });
});
