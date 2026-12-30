import { ArrowLeftIcon } from "@phosphor-icons/react";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { focusGuarded } from "@/components/confirm-swap-focus";
import { Markdown } from "@/components/markdown/markdown";
import { NavRail } from "@/components/NavRail";
import { Button } from "@/components/ui/button";
import { useFindScope } from "@/features/find/use-find-scope";
import { focusIsLost } from "@/lib/focus-lost";
import { isImeKeydown } from "@/lib/hotkeys/binding";
import { useEffectiveBindings } from "@/lib/hotkeys/hotkeys";
import { useAiEnabled } from "@/lib/settings/queries";
import { revealRow } from "@/lib/stores/list-scroll";
import { useUiStore } from "@/lib/stores/ui";
import { useContainerWidth } from "@/lib/use-container-width";
import { cn } from "@/lib/utils";
import { GUIDE_SECTIONS } from "./content";
import { GuideOutlineColumn, GuideOutlineRow } from "./GuideOutline";
import { GuidePage, type GuidePageHandle } from "./GuidePage";
import {
  GuideSearchField,
  GuideSearchResults,
  GuideSearchStatus,
  useGuideSearch,
} from "./GuideSearch";
import { guideNav } from "./guide-groups";
import { openingPage } from "./guide-origin";
import { readGuidePage } from "./guide-outline";
import type { GuideTarget } from "./guide-search";
import { resolveBody } from "./resolve-body";
import { useRevealOnResize } from "./use-reveal-on-resize";

/** The window width from which the outline has a column of its own. */
const OUTLINE_COLUMN_FROM = 960;

export function HelpScreen() {
  const closeHelp = useUiStore((s) => s.closeHelp);
  const guideOrigin = useUiStore((s) => s.guideOrigin);
  const aiEnabled = useAiEnabled();
  const bindings = useEffectiveBindings();

  // Drop AI-only sections when "Hide AI features" is on.
  const sections = useMemo(
    () => GUIDE_SECTIONS.filter((s) => aiEnabled || !s.ai),
    [aiEnabled],
  );
  const nav = useMemo(() => guideNav(sections), [sections]);
  const railGroups = useMemo(
    () =>
      nav.map((group) => ({
        label: group.label,
        items: group.sections.map((s) => ({ id: s.id, label: s.label })),
      })),
    [nav],
  );

  const [pageId, setPageId] = useState(
    () =>
      openingPage(sections, guideOrigin, useUiStore.getState().guidePlace).id,
  );
  // A page that just got hidden gives way to the origin's own, which is then the
  // open page: showing AI again must not move the reader back.
  const open = sections.find((s) => s.id === pageId);
  const active = open ?? openingPage(sections, guideOrigin, null);
  if (!open) setPageId(active.id);
  const body = useMemo(
    () => resolveBody(active.body, aiEnabled, bindings),
    [active.body, aiEnabled, bindings],
  );
  const headings = useMemo(() => readGuidePage(body).headings, [body]);
  const [current, setCurrent] = useState(-1);

  const pageRef = useRef<GuidePageHandle>(null);
  const landingRef = useRef<GuideTarget | null>(null);
  const search = useGuideSearch({
    nav,
    aiEnabled,
    bindings,
    openPageId: active.id,
    onOpen: (target) => {
      // The page takes it as it mounts, in the commit this causes.
      landingRef.current = target;
      setPageId(target.page);
    },
  });
  const { searching } = search;
  const find = useFindScope({
    scopeKey: active.id,
    available: !searching,
    rowPad: "px-3",
  });

  const columnsRef = useRef<HTMLDivElement | null>(null);
  const [measureRef, width] = useContainerWidth<HTMLDivElement>();
  const setColumns = useCallback(
    (node: HTMLDivElement | null) => {
      columnsRef.current = node;
      measureRef(node);
    },
    [measureRef],
  );
  const wide = width !== null && width >= OUTLINE_COLUMN_FROM;
  const outlined = width !== null && !searching && headings.length > 0;
  const outline = {
    headings,
    current,
    onJump: (heading: number) => pageRef.current?.jumpTo(heading),
  };

  // The page list is taller than a small window, so its open entry can start out
  // of view.
  const listRef = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another page or column width can move the entry out of view
  useLayoutEffect(() => {
    const list = listRef.current;
    revealRow(list, list?.querySelector('[aria-current="page"]'));
  }, [active.id, wide]);
  useRevealOnResize(listRef, "[aria-current=page]");

  // The row's menu is drawn outside every focus-rescue owner, so when the row
  // leaves with its menu open nothing else takes the focus the menu held.
  const rowMenuRef = useRef(false);
  const rowPage = outlined && !wide ? active.id : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a page's row leaves
  useLayoutEffect(() => {
    if (!rowMenuRef.current) return;
    rowMenuRef.current = false;
    if (focusIsLost()) focusGuarded(columnsRef.current);
  }, [rowPage]);

  // Esc clears a search, else closes the guide. A held one does neither, so one
  // hold never does both. Guarded so Base UI popups (which mark the event
  // consumed) get first claim; an effect event reads the latest state.
  const onEscape = useEffectEvent(() => {
    if (search.query === "") closeHelp();
    else search.setText("");
  });
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.repeat || isImeKeydown(e)) return;
      onEscape();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Back"
          onClick={closeHelp}
        >
          <ArrowLeftIcon />
        </Button>
        <span className="text-sm font-medium">User guide</span>
        <GuideSearchStatus search={search} />
      </header>

      {/* The measured box: its width never depends on the columns in it, so the
          fold can't flip back and forth. It takes the focus an outline loses when
          the width swaps it. */}
      <div
        ref={setColumns}
        tabIndex={-1}
        data-focus-rescue=""
        className="flex min-h-0 flex-1 outline-none"
      >
        <div
          className={cn(
            "flex shrink-0 flex-col border-r",
            wide ? "w-54" : "w-44",
          )}
        >
          <div className="shrink-0 p-2 pb-0">
            <GuideSearchField search={search} />
          </div>
          {/* Thin, as in the two other lists: a full-width scrollbar wraps the
              names. */}
          <div
            ref={listRef}
            className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]"
          >
            <NavRail
              ariaLabel="Guide sections"
              groups={railGroups}
              activeId={active.id}
              onSelect={(id) => {
                search.setText("");
                setPageId(id);
              }}
              className="p-2"
            />
          </div>
        </div>
        {/* The unkeyed column is find's pane root: it holds the find row and the
            scroller, and survives a section change to take focus the bar lost. */}
        <div
          ref={find.paneRef}
          tabIndex={-1}
          className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
          onKeyDown={find.onPaneKeyDown}
        >
          {find.bar}
          {rowPage === null ? null : (
            <GuideOutlineRow
              // Prefixed: the page below is its sibling, keyed by the bare id.
              key={`row-${rowPage}`}
              {...outline}
              onMenuChange={(open) => {
                rowMenuRef.current = open;
              }}
            />
          )}
          {searching ? <GuideSearchResults search={search} /> : null}
          {/* Held back until the width is known, so a place is restored into the
              layout that is shown. */}
          {searching || width === null ? null : (
            <GuidePage
              key={active.id}
              ref={pageRef}
              page={active.id}
              headings={headings}
              landingRef={landingRef}
              onCurrentChange={setCurrent}
            >
              <main ref={find.rootRef} className="mx-auto w-full max-w-2xl p-6">
                <Markdown>{body}</Markdown>
              </main>
            </GuidePage>
          )}
        </div>
        {outlined && wide ? (
          <GuideOutlineColumn key={active.id} {...outline} />
        ) : null}
      </div>
    </div>
  );
}
