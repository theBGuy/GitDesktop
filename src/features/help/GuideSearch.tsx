import { MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import {
  type KeyboardEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { useFindFromFilter } from "@/features/find/use-find-scope";
import {
  clampHighlight,
  stepHighlight,
} from "@/features/shortcuts/palette-highlight";
import { hasChordModifier, isImeKeydown } from "@/lib/hotkeys/binding";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import type { ActionId } from "@/lib/hotkeys/registry";
import { keepNonRowPressOffList } from "@/lib/list-keyboard-nav";
import { revealRow } from "@/lib/stores/list-scroll";
import { cn } from "@/lib/utils";
import type { GuideNavGroup } from "./guide-groups";
import { readGuidePage } from "./guide-outline";
import {
  buildGuideIndex,
  GUIDE_QUERY_LIMIT,
  type GuideResult,
  type GuideTarget,
  guideTokens,
  markParts,
  searchGuide,
} from "./guide-search";
import { resolveBody } from "./resolve-body";
import { useRevealOnResize } from "./use-reveal-on-resize";

const LISTBOX_ID = "guide-search-results";
const MAX_RESULTS = 50;
const NO_MATCH = "Nothing in the guide matches. Try fewer words.";

export type GuideSearch = ReturnType<typeof useGuideSearch>;

/** The guide search's text, its results and the one cursor over them. */
export function useGuideSearch({
  nav,
  aiEnabled,
  bindings,
  openPageId,
  onOpen,
}: {
  nav: GuideNavGroup[];
  aiEnabled: boolean;
  bindings: Map<ActionId, string | null>;
  openPageId: string;
  onOpen: (target: GuideTarget) => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [hasFocused, setHasFocused] = useState(false);

  const tokens = guideTokens(query);
  // Spaces and hyphens alone search for nothing.
  const searching = tokens.length > 0;
  // Reading every page takes tens of milliseconds, so it waits for the field's
  // first focus.
  const needed = hasFocused || searching;
  const index = useMemo(
    () =>
      needed
        ? buildGuideIndex(
            nav.flatMap((group) =>
              group.sections.map(({ id, label, body }) => ({
                id,
                label,
                text: readGuidePage(resolveBody(body, aiEnabled, bindings)),
              })),
            ),
          )
        : [],
    [needed, nav, aiEnabled, bindings],
  );
  const { total, results } = searchGuide(index, query, openPageId, MAX_RESULTS);
  const optionCount = results.length;
  const active = clampHighlight(activeIndex, optionCount);

  const setText = (text: string) => {
    setQuery(text);
    setActiveIndex(0);
  };
  const open = (result: GuideResult) => {
    setText("");
    onOpen(result.target);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKeydown(e) || hasChordModifier(e)) return;
    switch (e.key) {
      case "Escape":
        // An empty field leaves the key to the guide, which closes. A held
        // Escape is left too: the guide ignores its repeats.
        if (query === "" || e.repeat) return;
        e.preventDefault();
        setText("");
        return;
      case "Enter": {
        // A held Enter can come from the control that moved focus here.
        const found = results[active];
        if (!found || e.repeat) return;
        e.preventDefault();
        open(found);
        return;
      }
      case "ArrowDown":
        if (e.shiftKey || optionCount === 0) return;
        e.preventDefault();
        setActiveIndex(stepHighlight(activeIndex, optionCount, 1));
        return;
      case "ArrowUp":
        if (e.shiftKey || optionCount === 0) return;
        e.preventDefault();
        setActiveIndex(stepHighlight(activeIndex, optionCount, -1));
        return;
    }
  };

  return {
    query,
    setText,
    tokens,
    searching,
    total,
    results,
    active,
    activeId: active < 0 ? undefined : `guide-result-${active}`,
    open,
    onKeyDown,
    onFocus: () => setHasFocused(true),
  };
}

/** The search field. It answers the filter chord from outside the reading column. */
export function GuideSearchField({ search }: { search: GuideSearch }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const findFromFilter = useFindFromFilter();
  useHotkeyAction("focus-filter", () => {
    inputRef.current?.focus();
    inputRef.current?.select();
  });
  const listed = search.results.length > 0;
  // The Clear button leaves with the text, so the field takes its focus.
  const clear = () => {
    search.setText("");
    inputRef.current?.focus();
  };

  return (
    <InputGroup className="h-7" onKeyDown={findFromFilter}>
      <InputGroupAddon>
        <MagnifyingGlassIcon />
      </InputGroupAddon>
      <InputGroupInput
        ref={inputRef}
        value={search.query}
        maxLength={GUIDE_QUERY_LIMIT}
        onChange={(e) => search.setText(e.target.value)}
        onKeyDown={search.onKeyDown}
        onFocus={search.onFocus}
        placeholder="Search the guide"
        aria-label="Search the guide"
        role="combobox"
        aria-expanded={listed}
        // The list is mounted only while it has rows.
        aria-controls={listed ? LISTBOX_ID : undefined}
        aria-autocomplete="list"
        aria-activedescendant={search.activeId}
        autoComplete="off"
        spellCheck={false}
        className="h-full"
      />
      {search.query === "" ? null : (
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            aria-label="Clear search"
            title="Clear search"
            onClick={clear}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || e.repeat || isImeKeydown(e)) return;
              e.preventDefault();
              clear();
            }}
          >
            <XIcon />
          </InputGroupButton>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}

function countLine({ total, results }: GuideSearch): string {
  switch (true) {
    case total === 0:
      return NO_MATCH;
    case total > results.length:
      return `Best ${results.length} of ${total} matches`;
    case total === 1:
      return "1 match";
    default:
      return `${total} matches`;
  }
}

/** Speaks the count. Mounted with the screen: a live region that arrives
 *  together with its text is not announced. */
export function GuideSearchStatus({ search }: { search: GuideSearch }) {
  return (
    <p role="status" className="sr-only">
      {search.searching ? countLine(search) : ""}
    </p>
  );
}

function Marked({ text, tokens }: { text: string; tokens: string[] }) {
  return markParts(text, tokens).map((part, i) =>
    part.hit ? (
      <mark key={i} className="bg-transparent font-semibold text-primary">
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  );
}

/** On the count line's box and the list alike, so both center their text in the
 *  same width, whether or not the list has a scrollbar. */
const GUTTER_CLASS = "[scrollbar-gutter:stable] [scrollbar-width:thin]";

/** The matches, in the reading column's place. Focus stays in the field. */
export function GuideSearchResults({ search }: { search: GuideSearch }) {
  const { results, tokens, active, activeId } = search;
  const listRef = useRef<HTMLDivElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: new rows can move the active one
  useLayoutEffect(() => {
    const list = listRef.current;
    revealRow(list, list?.querySelector(`#${activeId}`));
  }, [activeId, results]);
  useRevealOnResize(listRef, "[aria-selected=true]", results.length > 0);

  return (
    <>
      {/* A press here must leave focus in the field, which owns the keys. */}
      <div
        onMouseDown={(e) => e.preventDefault()}
        className={cn("shrink-0 overflow-hidden", GUTTER_CLASS)}
      >
        <p className="mx-auto w-full max-w-2xl px-6 pt-4 pb-2 text-xs text-muted-foreground">
          {countLine(search)}
        </p>
      </div>
      {results.length === 0 ? null : (
        // -1: Chromium makes an overflowing scroller of unfocusable rows a Tab
        // stop.
        <div
          ref={listRef}
          role="listbox"
          id={LISTBOX_ID}
          aria-label="Search results"
          tabIndex={-1}
          onMouseDown={keepNonRowPressOffList}
          className={cn("min-h-0 flex-1 overflow-y-auto pb-6", GUTTER_CLASS)}
        >
          {results.map((result, i) => (
            <button
              key={i}
              type="button"
              role="option"
              id={`guide-result-${i}`}
              aria-selected={i === active}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => search.open(result)}
              className={cn(
                "mx-auto block w-full max-w-2xl border-b px-6 py-2 text-left text-xs break-words",
                // The ring says it without color alone, as focus is in the field.
                i === active
                  ? "bg-accent text-accent-foreground ring-2 ring-ring ring-inset"
                  : "hover:bg-muted/60",
              )}
            >
              <span className="block">
                <Marked text={result.title} tokens={tokens} />
              </span>
              {result.context === "" ? null : (
                <span
                  className={cn(
                    "block text-[11px]",
                    i !== active && "text-muted-foreground",
                  )}
                >
                  <Marked text={result.context} tokens={tokens} />
                </span>
              )}
              {result.excerpt === null ? null : (
                <span className="mt-0.5 block">
                  <Marked text={result.excerpt} tokens={tokens} />
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
