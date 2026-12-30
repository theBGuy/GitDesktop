import {
  type ReactNode,
  type Ref,
  type RefObject,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";
import { focusGuarded } from "@/components/confirm-swap-focus";
import { ScrollArea } from "@/components/ui/scroll-area";
import { scrollAreaViewport } from "@/lib/stores/list-scroll";
import { type GuidePlace, useUiStore } from "@/lib/stores/ui";
import {
  GUIDE_BLOCK_SELECTOR,
  GUIDE_HEADING_SELECTOR,
  type GuideHeading,
} from "./guide-outline";
import { type GuideTarget, matchIn } from "./guide-search";

/** The room a jump leaves above its target. */
const JUMP_GAP = 16;
/** How far below the pane's top a heading already counts as reached. More than
 *  JUMP_GAP, or a heading just jumped to would not. */
const REACHED_WITHIN = 32;

export interface GuidePageHandle {
  /** Scrolls to the heading at this index and focuses it. */
  jumpTo: (heading: number) => void;
}

/** The heading a jump named, which the end of the page can keep from reaching the
 *  top. A scroll ends the hold; a layout that takes its target out of view only
 *  pauses it. New text replaces every element and empties every range, so the old
 *  target is never in view again and its index is not read. */
interface Hold {
  heading: number;
  /** What the jump went to: the match in a block, else the element. The block may
   *  well show without it, and a reopening goes to the match. */
  target: Element | Range;
  /** What the place keeps of it. */
  jumped: GuidePlace["jumped"];
  /** The offset our own write left; its scroll event is not the user's. */
  top: number;
  /** The layout `top` was read in. */
  layout: string;
}

/** The place, and all that has to be the same for it to still be right. */
interface Taken {
  place: GuidePlace;
  top: number;
  layout: string;
  headings: GuideHeading[];
}

/** The sizes that change when the text re-wraps or the pane is resized. */
const layoutOf = (scroller: HTMLElement) =>
  [scroller.clientWidth, scroller.clientHeight, scroller.scrollHeight].join();

function targetElement(main: Element, target: GuideTarget): Element {
  const found = (() => {
    switch (target.kind) {
      case "title":
        return main.querySelector("h1");
      case "heading":
        return main.querySelectorAll(GUIDE_HEADING_SELECTOR)[target.heading];
      case "block":
        return main.querySelectorAll(GUIDE_BLOCK_SELECTOR)[target.position];
    }
  })();
  return found ?? main;
}

/** The last heading at or above the reading line; -1 before the first. */
function headingAtTop(scroller: HTMLElement): number {
  const line = scroller.getBoundingClientRect().top + REACHED_WITHIN;
  let at = -1;
  for (const heading of scroller.querySelectorAll(GUIDE_HEADING_SELECTOR)) {
    if (heading.getBoundingClientRect().top > line) break;
    at += 1;
  }
  return at;
}

/** Whether any of `part` is in the pane's view; touching its edge is not. */
function inView(scroller: HTMLElement, part: Element | Range): boolean {
  const box = scroller.getBoundingClientRect();
  const at = part.getBoundingClientRect();
  return at.bottom > box.top && at.top < box.bottom;
}

/** Whether all of `part` is in the pane's view. */
function allInView(scroller: HTMLElement, part: Element | Range): boolean {
  const box = scroller.getBoundingClientRect();
  const at = part.getBoundingClientRect();
  return at.top >= box.top && at.bottom <= box.bottom;
}

/** Scrolls to `el`, and on to the match in it when that isn't in view yet: a long
 *  block can hold it below the pane's end. */
function goTo(scroller: HTMLElement, el: Element, match: Range | null) {
  const { top, height } = scroller.getBoundingClientRect();
  scroller.scrollTop += el.getBoundingClientRect().top - top - JUMP_GAP;
  if (match && !allInView(scroller, match))
    scroller.scrollTop += match.getBoundingClientRect().top - top - height / 3;
}

/** The index of the heading a place names, -1 for the text before the first; null
 *  when the page no longer has it. */
function indexOf(headings: GuideHeading[], text: string | null): number | null {
  if (text === null) return -1;
  const at = headings.findIndex((h) => h.text === text);
  return at === -1 ? null : at;
}

/** The text from `heading` to the next one, or to its end: where it starts,
 *  below the pane's top, and its height. Null for a heading that isn't there. */
function stretchOf(scroller: HTMLElement, heading: number) {
  const main = scroller.querySelector("main");
  const headings = scroller.querySelectorAll(GUIDE_HEADING_SELECTOR);
  const from = heading === -1 ? main : headings[heading];
  if (!main || !from) return null;
  const { top } = from.getBoundingClientRect();
  const end =
    headings[heading + 1]?.getBoundingClientRect().top ??
    main.getBoundingClientRect().bottom;
  return {
    top: top - scroller.getBoundingClientRect().top,
    height: end - top,
  };
}

/** Where the pane's top is in the text; `reading` is what headingAtTop gave and
 *  `held` the hold whose target is in view. */
function placeOf(
  scroller: HTMLElement,
  page: string,
  headings: GuideHeading[],
  reading: number,
  held: Hold | null,
): GuidePlace {
  const stretch = stretchOf(scroller, reading);
  return {
    page,
    heading: headings[reading]?.text ?? null,
    through: stretch && stretch.height > 0 ? -stretch.top / stretch.height : 0,
    jumped: held?.jumped ?? null,
  };
}

/** Where the text `block` draws itself holds the match for `words`, which can
 *  span elements; null without one. */
function drawnMatch(block: Element, words: string[]): Range | null {
  const nodes: { node: Text; end: number }[] = [];
  let text = "";
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    // A block nested in this one is a result of its own.
    if (node.parentElement?.closest(GUIDE_BLOCK_SELECTOR) !== block) continue;
    text += node.data;
    nodes.push({ node, end: text.length });
  }
  const found = matchIn(text, words);
  if (!found) return null;
  const [start, end] = found;
  const first = nodes.find((n) => start < n.end);
  const last = nodes.find((n) => end <= n.end);
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.node, start - (first.end - first.node.length));
  range.setEnd(last.node, end - (last.end - last.node.length));
  return range;
}

/**
 * One page's scroller: restores or lands the scroll position as it mounts,
 * reports the heading being read, and records the place as it unmounts. Mount it
 * keyed by page, so every page starts from its own effect.
 */
export function GuidePage({
  ref,
  page,
  headings,
  landingRef,
  onCurrentChange,
  children,
}: {
  ref: Ref<GuidePageHandle>;
  page: string;
  headings: GuideHeading[];
  /** Where a search result asked to land, armed before the page mounts. */
  landingRef: RefObject<GuideTarget | null>;
  /** The index of the heading being read; -1 before the first. */
  onCurrentChange: (heading: number) => void;
  /** The `<main>` that holds the page's text. */
  children: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const holdRef = useRef<Hold | null>(null);
  // Taken at every move, not as the page unmounts: the commit that unmounts it
  // may have taken the outline out first, and the text has then re-wrapped.
  const takenRef = useRef<Taken | null>(null);

  function hold(
    scroller: HTMLElement,
    jump: Pick<Hold, "heading" | "target" | "jumped">,
  ) {
    holdRef.current = {
      ...jump,
      top: scroller.scrollTop,
      layout: layoutOf(scroller),
    };
  }

  function take(scroller: HTMLElement, place: GuidePlace) {
    takenRef.current = {
      place,
      top: scroller.scrollTop,
      layout: layoutOf(scroller),
      headings,
    };
  }

  /** Reports the current heading, the held one while its target is in view, and
   *  takes the place if anything has moved since it was taken. */
  function report(scroller: HTMLElement) {
    const now = holdRef.current;
    const held = now && inView(scroller, now.target) ? now : null;
    const reading = headingAtTop(scroller);
    const taken = takenRef.current;
    if (
      taken?.top !== scroller.scrollTop ||
      taken.layout !== layoutOf(scroller) ||
      taken.headings !== headings
    )
      take(scroller, placeOf(scroller, page, headings, reading, held));
    onCurrentChange(held?.heading ?? reading);
  }

  /** Holds what the place kept of a jump, if the page still has it. */
  function holdAgain(scroller: HTMLElement, jumped: GuidePlace["jumped"]) {
    if (jumped === null) return;
    const block = typeof jumped === "string" ? null : jumped;
    const text = typeof jumped === "string" ? jumped : jumped.heading;
    const heading = indexOf(headings, text);
    if (heading === null) return;
    const el = block
      ? scroller.querySelectorAll(GUIDE_BLOCK_SELECTOR)[block.position]
      : scroller.querySelectorAll(GUIDE_HEADING_SELECTOR)[heading];
    if (!el || (block && el.textContent !== block.text)) return;
    const match = block && drawnMatch(el, block.words);
    const target = match ?? el;
    // A lower window can cut off what a taller one showed.
    if (!allInView(scroller, target)) goTo(scroller, el, match);
    hold(scroller, { heading, target, jumped });
  }

  function land(target: GuideTarget) {
    const scroller = scrollAreaViewport(rootRef.current);
    const main = scroller?.querySelector("main");
    if (!scroller || !main) return;
    const el = targetElement(main, target);
    if (target.kind === "title") {
      scroller.scrollTop = 0;
      hold(scroller, { heading: -1, target: el, jumped: null });
    } else {
      const { heading } = target;
      const text = headings[heading]?.text ?? null;
      const block = target.kind === "block" ? target : null;
      const match = block && drawnMatch(el, block.words);
      goTo(scroller, el, match);
      const jumped = block && {
        heading: text,
        position: block.position,
        text: el.textContent,
        words: block.words,
      };
      hold(scroller, { heading, target: match ?? el, jumped: jumped ?? text });
    }
    // A jump can name another target without moving the text.
    takenRef.current = null;
    report(scroller);
    // Focusable by script only, so it adds no Tab stop.
    if (el instanceof HTMLElement) el.tabIndex = -1;
    focusGuarded(el);
  }

  useImperativeHandle(ref, () => ({
    jumpTo: (heading) => land({ page, kind: "heading", heading }),
  }));

  // `moved` is a scroll; anything else is a new layout. A new layout can shift the
  // offset without the user, and that scroll event comes before the observer's, so
  // the hold follows any offset that arrives with one. Its target can be out of
  // view then: for one report while the window folds, or because find scrolled in
  // the commit that changed the layout.
  const readCurrent = useEffectEvent(
    (scroller: HTMLElement, moved: boolean) => {
      const held = holdRef.current;
      if (held) {
        const layout = layoutOf(scroller);
        if (!moved || layout !== held.layout) {
          held.top = scroller.scrollTop;
          held.layout = layout;
        }
        if (Math.abs(scroller.scrollTop - held.top) > 1) holdRef.current = null;
      }
      report(scroller);
    },
  );

  const landOrRestore = useEffectEvent((scroller: HTMLElement) => {
    const target = landingRef.current;
    landingRef.current = null;
    if (target?.page === page) {
      land(target);
      return;
    }
    // Read here, never during render: the page this one replaces records its own
    // place in this same commit, and that is what starts this one at the top.
    const place = useUiStore.getState().guidePlace;
    if (place?.page !== page) return;
    const reading = indexOf(headings, place.heading);
    // A heading that is gone leaves the page at its top.
    const stretch = reading === null ? null : stretchOf(scroller, reading);
    if (stretch)
      scroller.scrollTop += stretch.top + place.through * stretch.height;
    holdAgain(scroller, place.jumped);
    // As it was, not read again: a zoomed WebKit lands up to a step short, and
    // every opening would lose another. Only a jump the page no longer has goes.
    if (stretch)
      take(scroller, { ...place, jumped: holdRef.current?.jumped ?? null });
  });

  useLayoutEffect(() => {
    const scroller = scrollAreaViewport(rootRef.current);
    if (!scroller) return;
    landOrRestore(scroller);
    const onScroll = () => readCurrent(scroller, true);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const observer = new ResizeObserver(() => readCurrent(scroller, false));
    observer.observe(scroller);
    const main = scroller.querySelector("main");
    if (main) observer.observe(main);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      observer.disconnect();
      if (takenRef.current)
        useUiStore.getState().setGuidePlace(takenRef.current.place);
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: new text moves the headings
  useLayoutEffect(() => {
    const scroller = scrollAreaViewport(rootRef.current);
    if (scroller) readCurrent(scroller, false);
  }, [headings]);

  // overflow-hidden contains the content's natural height (vendored Root is
  // `relative`-only) so a long guide page can't leak a window scrollbar.
  return (
    <ScrollArea ref={rootRef} className="min-h-0 flex-1 overflow-hidden">
      {children}
    </ScrollArea>
  );
}
