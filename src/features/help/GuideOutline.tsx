import { CaretDownIcon } from "@phosphor-icons/react";
import {
  type FocusEvent,
  Fragment,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { dropHeldActivation } from "@/features/repo-tabs/strip-focus";
import { clipTitleFromText } from "@/lib/clip-title";
import { useRovingRows } from "@/lib/list-keyboard-nav";
import { revealRow } from "@/lib/stores/list-scroll";
import { cn } from "@/lib/utils";
import { type GuideHeading, nestHeadings } from "./guide-outline";
import { useRevealOnResize } from "./use-reveal-on-resize";

const TITLE = "On this page";

interface OutlineProps {
  /** Entries are keyed by text, which a page never repeats: an index would hand a
   *  focused entry another heading when Hide AI takes an earlier one out. */
  headings: GuideHeading[];
  /** Index of the heading being read; -1 before the first. */
  current: number;
  /** Scrolls to a heading and focuses it. */
  onJump: (heading: number) => void;
}

const INDENT: Record<GuideHeading["level"], string> = {
  2: "pl-2.5",
  3: "pl-6",
};

/** The page's headings in a column beside the text. Mount it keyed by page. */
export function GuideOutlineColumn({
  headings,
  current,
  onJump,
}: OutlineProps) {
  const titleId = useId();
  const navRef = useRef<HTMLElement>(null);
  const { onRowKeyDown, rowProps } = useRovingRows({
    items: headings.map((h) => h.text),
    rowKey: (text) => text,
  });

  // An entry in focus stays in view, since Enter acts on it. As state, so that a
  // jump, which takes the focus along, changes both in one commit and moves the
  // outline once, to the new entry. An entry removed with its focus sends no blur,
  // hence the look at the document.
  const [focusInside, setFocusInside] = useState(false);
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav || (focusInside && nav.contains(document.activeElement))) return;
    if (headings[current]) revealRow(nav, nav.querySelector("[aria-current]"));
    else nav.scrollTop = 0;
  }, [headings, current, focusInside]);
  useRevealOnResize(navRef, "[aria-current]");

  const entry = (i: number) => {
    const { level, text } = headings[i];
    return (
      <button
        type="button"
        {...rowProps(text)}
        aria-current={i === current ? "location" : undefined}
        onClick={() => onJump(i)}
        className={cn(
          "block w-full border-l py-1 pr-2 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          INDENT[level],
          i === current
            ? "border-primary font-medium text-primary"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        {text}
      </button>
    );
  };

  return (
    <nav
      ref={navRef}
      aria-labelledby={titleId}
      className="w-54 shrink-0 overflow-y-auto py-6 pr-4 [scrollbar-width:thin]"
      onKeyDown={onRowKeyDown}
      onFocus={() => setFocusInside(true)}
      onBlur={(e) => {
        // A window that is left keeps its active element.
        const now = e.relatedTarget ?? document.activeElement;
        if (!e.currentTarget.contains(now)) setFocusInside(false);
      }}
    >
      <p id={titleId} className="px-2.5 pb-1.5 text-xs font-semibold">
        {TITLE}
      </p>
      <ul>
        {nestHeadings(headings).map(({ heading, under }) => (
          <li key={headings[heading].text}>
            {entry(heading)}
            {under.length === 0 ? null : (
              <ul>
                {under.map((i) => (
                  <li key={headings[i].text}>{entry(i)}</li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** Scrolls the opening menu, and nothing else, to its current entry. An observer,
 *  since the menu gets its height limit only once it has been positioned; it
 *  still runs before the first paint. */
function revealCurrentOnOpen(menu: HTMLElement | null) {
  if (!menu) return;
  const observer = new ResizeObserver(() => {
    observer.disconnect();
    const row = menu.querySelector("[aria-current]");
    // The opening zoom shrinks the boxes this measures, so a pass stops a little
    // short; each one leaves a twentieth of the way.
    for (let pass = 0; pass < 3; pass++) revealRow(menu, row);
  });
  observer.observe(menu);
  return () => observer.disconnect();
}

/** The same headings in a menu above the text, where the column doesn't fit.
 *  Mount it keyed by page, so another page closes the menu. */
export function GuideOutlineRow({
  headings,
  current,
  onJump,
  onMenuChange,
}: OutlineProps & {
  /** Whether the menu may hold focus: from its opening until it has closed. */
  onMenuChange: (open: boolean) => void;
}) {
  // A pick has already focused its heading, so the closing menu keeps off. The
  // boolean, since any `finalFocus` function would also pull focus back from
  // what an outside press focused.
  const [picked, setPicked] = useState(false);
  const openingRef = useRef(false);
  const here = headings[current]?.text;

  // Opened from the keyboard, the menu focuses its first or last entry, and has
  // no prop to start on another. Its own first focus is the one to move: any
  // earlier and the menu would undo it, any later and it is the user's.
  const startOnCurrent = (e: FocusEvent<HTMLElement>) => {
    if (!openingRef.current) return;
    openingRef.current = false;
    // A press focuses the menu itself, and stays there.
    if (e.target === e.currentTarget) return;
    e.currentTarget
      .querySelector<HTMLElement>("[aria-current]")
      ?.focus({ preventScroll: true });
  };

  const entry = (i: number) => {
    const { level, text } = headings[i];
    return (
      <DropdownMenuItem
        key={text}
        // The style keys on the attribute being there, so never `false`.
        inset={level === 3 || undefined}
        aria-current={i === current ? "location" : undefined}
        className={cn(i === current && "font-semibold text-primary")}
        onKeyDown={dropHeldActivation}
        onClick={() => {
          setPicked(true);
          onJump(i);
        }}
      >
        {text}
      </DropdownMenuItem>
    );
  };

  return (
    <div className="shrink-0 border-b px-3 py-1">
      <DropdownMenu
        onOpenChange={(open) => {
          openingRef.current = open;
          if (!open) return;
          setPicked(false);
          onMenuChange(true);
        }}
        onOpenChangeComplete={(open) => {
          if (!open) onMenuChange(false);
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start gap-2 px-1"
            />
          }
        >
          <span className="shrink-0 font-normal text-muted-foreground">
            {TITLE}
          </span>{" "}
          {here === undefined ? null : (
            <span
              className="min-w-0 truncate font-medium"
              onMouseEnter={clipTitleFromText}
            >
              {here}
            </span>
          )}
          <CaretDownIcon data-icon="inline-end" className="ml-auto" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          ref={revealCurrentOnOpen}
          onFocus={startOnCurrent}
          finalFocus={picked ? false : undefined}
        >
          {nestHeadings(headings).map(({ heading, under }) => (
            <Fragment key={headings[heading].text}>
              {entry(heading)}
              {under.length === 0 ? null : (
                <DropdownMenuGroup aria-label={headings[heading].text}>
                  {under.map(entry)}
                </DropdownMenuGroup>
              )}
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
