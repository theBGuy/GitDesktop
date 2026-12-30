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
import { useUiStore } from "@/lib/stores/ui";
import {
  GUIDE_BLOCK_SELECTOR,
  GUIDE_HEADING_SELECTOR,
  type GuideHeading,
} from "./guide-outline";
import type { GuideTarget } from "./guide-search";

/** The room a jump leaves above its target. */
const JUMP_GAP = 16;
/** How far below the pane's top a heading already counts as reached. More than
 *  JUMP_GAP, or a heading just jumped to would not. */
const REACHED_WITHIN = 32;

export interface GuidePageHandle {
  /** Scrolls to the heading at this index and focuses it. */
  jumpTo: (heading: number) => void;
}

/** The heading a jump named. It stays current until the user scrolls, since the
 *  end of the page can keep it from reaching the top. */
interface Hold {
  heading: number;
  /** The offset our own write left; its scroll event is not the user's. */
  top: number;
  /** The layout `top` was read in. */
  layout: string;
  /** What `heading` indexes: another list ends the hold. */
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

  function land(target: GuideTarget) {
    const scroller = scrollAreaViewport(rootRef.current);
    const main = scroller?.querySelector("main");
    if (!scroller || !main) return;
    const el = targetElement(main, target);
    if (target.kind === "title") scroller.scrollTop = 0;
    else
      scroller.scrollTop +=
        el.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top -
        JUMP_GAP;
    const heading = target.kind === "title" ? -1 : target.heading;
    holdRef.current = {
      heading,
      top: scroller.scrollTop,
      layout: layoutOf(scroller),
      headings,
    };
    onCurrentChange(heading);
    // Focusable by script only, so it adds no Tab stop.
    if (el instanceof HTMLElement) el.tabIndex = -1;
    focusGuarded(el);
  }

  useImperativeHandle(ref, () => ({
    jumpTo: (heading) => land({ page, kind: "heading", heading }),
  }));

  // Reports the current heading: the held one while its hold lasts. `moved` is a
  // scroll; anything else is a new layout. A new layout can shift the offset
  // without the user, and that scroll event comes before the observer's, so the
  // hold follows any offset that arrives with one.
  const readCurrent = useEffectEvent(
    (scroller: HTMLElement, moved: boolean) => {
      const hold = holdRef.current;
      if (hold !== null && hold.headings === headings) {
        const layout = layoutOf(scroller);
        if (!moved || layout !== hold.layout) {
          hold.top = scroller.scrollTop;
          hold.layout = layout;
        }
        if (Math.abs(scroller.scrollTop - hold.top) <= 1) {
          onCurrentChange(hold.heading);
          return;
        }
      }
      holdRef.current = null;
      onCurrentChange(headingAtTop(scroller));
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
    if (place?.page === page) scroller.scrollTop = place.scrollTop;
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
      // React runs a deleted subtree's cleanups before it takes the DOM out, so
      // the offset is still there; an owner that stays mounted would read 0.
      useUiStore
        .getState()
        .setGuidePlace({ page, scrollTop: scroller.scrollTop });
    };
  }, [page]);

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
