import { CheckCircleIcon, CircleDashedIcon } from "@phosphor-icons/react";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ForgeUserAvatar } from "@/components/forge-user-avatar";
import { usePanelPortalContainer } from "@/components/panel-portal";
import {
  PARTIAL_FAILURE_MESSAGE,
  showsPartialFailure,
} from "@/features/conversations/mention-ref-rank";
import type {
  MentionCandidate,
  MentionSource,
  MentionTrigger,
} from "@/features/conversations/useMentionCandidates";
import { FIND_MIRROR_ATTR } from "@/features/find/find-dom";
import { clipTitleFromText } from "@/lib/clip-title";
import { eventToBinding, isImeKeydown } from "@/lib/hotkeys/binding";
import { type PrNoun, prPill } from "@/lib/pulls/pr-state";
import { getCaretCoordinates } from "@/lib/textarea-caret";
import { cn } from "@/lib/utils";

/** Every trigger char, whichever provider is in play: a token's query never spans
 *  one, so `@a#b` opens on `#b` rather than completing `a#b`. */
const ALL_TRIGGERS = "@#!";

/** `w-72` — the popover's fixed width, needed before it is laid out to clamp it. */
const POPOVER_WIDTH = 288;
/** Ceiling the viewport clamp works down from, in px: eight 28px ref rows plus
 *  the box's 1px borders, so a full list scrolls only when the pinned status
 *  line takes its share. No class carries it; the placement applies the
 *  clamped result as an inline `maxHeight`. */
const MAX_LIST_HEIGHT = 226;
/** Keeps the popover off the viewport edges. */
const GUTTER = 8;
/** Enough of a row to estimate the list's height before it renders. */
const ROW_HEIGHT = 28;
/** The pinned status line under rows (padding, one 11px line, its border-t):
 *  the scroll region gives it up, so placement has to reserve it too. */
const FOOTER_HEIGHT = 34;
/** Floor under the computed `maxHeight` on whichever side is chosen, so a caret
 *  with almost no room still shows a usable list — at extreme heights it wins over
 *  the gutter and the box overhangs the viewport edge. No input to the flip test. */
const MIN_LIST_HEIGHT = 72;

/** Keys that can move the caret without changing the text — the token has to be
 *  recomputed after them or a popover outlives the token it belongs to. The
 *  vertical arrows only qualify when the popover declined them (no matches to
 *  walk), which is when the caret actually moves. */
const RESYNC_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
]);

/** Whether the text after a completed token already begins with whitespace. */
const FOLLOWED_BY_WHITESPACE = /^\s/;

/** Cached per trigger set: the token regexes are rebuilt on every keystroke otherwise. */
const REGEX_CACHE = new Map<string, RegExp>();

/** A trigger char at the start of the text or after whitespace, then the query. */
function tokenRegex(triggers: readonly MentionTrigger[]): RegExp {
  const key = triggers.join("");
  const cached = REGEX_CACHE.get(key);
  if (cached) return cached;
  const re = new RegExp(`(?:^|\\s)([${key}])([^\\s${ALL_TRIGGERS}]*)$`);
  REGEX_CACHE.set(key, re);
  return re;
}

/** An open token plus the viewport-fixed box the popover was placed in for it. */
interface ActiveToken {
  trigger: MentionTrigger;
  query: string;
  /** Index of the trigger char in the draft. */
  start: number;
  left: number;
  /** Set when the popover hangs below the caret line; `bottom` is set instead when
   *  it was flipped above. */
  top: number | null;
  bottom: number | null;
  maxHeight: number;
}

/** Place the popover against the caret: below its line by default, flipped above
 *  when the space under it can't hold the list, and always inside the gutters. */
function place(
  textarea: HTMLTextAreaElement,
  caret: number,
  rowCount: number,
  /** A status line shows under the rows (not in place of them). */
  footed: boolean,
): Omit<ActiveToken, "trigger" | "query" | "start"> {
  const rect = textarea.getBoundingClientRect();
  const coords = getCaretCoordinates(textarea, caret);
  const caretTop = rect.top + coords.top - textarea.scrollTop;
  const caretBottom = caretTop + coords.height;
  const left = Math.min(
    Math.max(rect.left + coords.left - textarea.scrollLeft, GUTTER),
    Math.max(window.innerWidth - POPOVER_WIDTH - GUTTER, GUTTER),
  );
  const wanted = Math.min(
    MAX_LIST_HEIGHT,
    Math.max(rowCount, 1) * ROW_HEIGHT + (footed ? FOOTER_HEIGHT : 0) + GUTTER,
  );
  const spaceBelow = window.innerHeight - caretBottom - 2 - GUTTER;
  const spaceAbove = caretTop - 2 - GUTTER;
  // Flip only when the space above is actually the better of the two — a caret with
  // no room on either side keeps the reading direction it started in.
  if (spaceBelow < wanted && spaceAbove > spaceBelow) {
    return {
      left,
      top: null,
      bottom: window.innerHeight - caretTop + 2,
      maxHeight: Math.max(
        Math.min(MAX_LIST_HEIGHT, spaceAbove),
        MIN_LIST_HEIGHT,
      ),
    };
  }
  return {
    left,
    top: caretBottom + 2,
    bottom: null,
    maxHeight: Math.max(Math.min(MAX_LIST_HEIGHT, spaceBelow), MIN_LIST_HEIGHT),
  };
}

/**
 * GitHub-style `@`/`#`/`!` completion for a textarea: token detection, the caret-
 * anchored listbox, and the keyboard contract the popover owns while a token is
 * open. Opt-in — with no `mentions` source, or one offering no trigger, nothing
 * is listened to, queried or rendered, so the surfaces that don't wire it behave
 * and look as before.
 *
 * Ported from the session composer's mention mechanics; two details there are
 * load-bearing and kept verbatim: rows commit on `mousedown` with `preventDefault`
 * so the textarea never blurs before the splice lands, and the insert goes through
 * `document.execCommand` so one undo reverts the whole completion.
 */
export function useMentionAutocomplete({
  mentions,
  textareaRef,
  value,
  onChange,
  onPick,
  suspended,
}: {
  mentions: MentionSource | undefined;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  /** A candidate was completed; runs after `onChange` got the text that holds it. */
  onPick?: (trigger: MentionTrigger, candidate: MentionCandidate) => void;
  /** Preview mode or a disabled editor: no token opens and an open one closes. */
  suspended: boolean;
}) {
  const [token, setToken] = useState<ActiveToken | null>(null);
  // The highlighted candidate by key, so rows landing above it never move it;
  // null (and a key that left the list) means the first row.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Swallows the one onChange an accepted completion produces (see `insert`).
  const skipSync = useRef(false);
  // Which keys the popover consumed, each read and cleared by its own keyup —
  // one shared flag would let a second key's keydown clear the first key's mark.
  const consumedKeys = useRef(new Set<string>());
  // Keys the input method owned at keydown, by physical key: a composing keydown
  // can name `Process` where its keyup names the key, and that keyup can arrive
  // after the composition ended.
  const imeKeys = useRef(new Set<string>());
  // A token the user dismissed at this index, so a caret move inside it doesn't
  // reopen what they just closed.
  const dismissed = useRef<{ start: number; trigger: MentionTrigger } | null>(
    null,
  );
  const listId = useId();
  const portalContainer = usePanelPortalContainer();

  // Render-time reset, not an effect — neither state may survive a commit. A
  // popover must never paint over a preview pane, a frozen editor or a source
  // that lost its triggers (signed out, which also unmounts the announcer); and
  // external writes to `value` (a submit clearing the draft, a quote-reply fill,
  // an error restore) never reach `sync`, so the token's validity derives from
  // `value` rather than from the events that set it.
  if (
    token &&
    (suspended ||
      !mentions ||
      mentions.triggers.length === 0 ||
      value.slice(token.start, token.start + 1 + token.query.length) !==
        token.trigger + token.query)
  ) {
    setToken(null);
  }

  const open = token !== null && !suspended && !!mentions;
  const result = open ? mentions.query(token.trigger, token.query) : null;
  const items = result?.items ?? [];
  const activeIndex = Math.max(
    items.findIndex((c) => c.key === activeKey),
    0,
  );
  const rowCount = items.length;
  const status = result
    ? statusLine(items.length, result.loading, result.isError)
    : null;
  const footed = rowCount > 0 && status !== null;

  // Re-place the open token's box against the caret it already names. Placement
  // measures the DOM, so it must run from the effect rather than from a state
  // updater (React runs those during render, twice under StrictMode).
  const rePlace = useEffectEvent((ta: HTMLTextAreaElement) => {
    if (!token) return;
    setToken({
      ...token,
      ...place(ta, token.start + 1 + token.query.length, rowCount, footed),
    });
  });

  // The lazy queries only enable as the first token opens, so a token is always
  // placed against an empty list first; re-place once the candidates land, before
  // paint, or the box keeps the flip and height it chose for zero rows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `rowCount` and `footed` are the triggers — the effect event reads them live, so dropping them here would stop the re-place from ever running.
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!open || !ta) return;
    rePlace(ta);
  }, [open, rowCount, footed, textareaRef]);

  useEffect(() => {
    if (!open) return;
    const onScroll = (e: Event) => {
      // The listbox scrolls itself as you arrow through it; only the page moving
      // underneath invalidates the caret anchor.
      const list = listRef.current;
      if (list && e.target instanceof Node && list.contains(e.target)) return;
      const ta = textareaRef.current;
      if (ta && e.target === ta) {
        // The anchor scrolled, not the page — typing across a wrap boundary in a
        // capped composer does this. Placement nets out scrollTop, so following
        // the caret is correct where dismissing would drop the query mid-word.
        rePlace(ta);
        return;
      }
      // The find mirror behind the textarea scrolls with it, whichever of the
      // two moved first, and the textarea's own scroll event re-places the box.
      const behind = ta?.previousElementSibling;
      if (behind?.hasAttribute(FIND_MIRROR_ATTR) && e.target === behind) return;
      setToken(null);
    };
    const onResize = () => setToken(null);
    const opts = { capture: true, passive: true } as const;
    window.addEventListener("scroll", onScroll, opts);
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll, opts);
      window.removeEventListener("resize", onResize);
    };
  }, [open, textareaRef]);

  // The consumed set lives per interaction: a closed token must not leave a key
  // marked, or the next one's keyup would skip the re-sync it needs.
  useEffect(() => {
    if (!open) consumedKeys.current.clear();
  }, [open]);

  /**
   * Recompute the token from the text up to the caret, and re-place the popover.
   * `fromInput` distinguishes typing from a bare caret move: typing always reopens
   * a dismissed token (as github.com does), a caret move never does.
   */
  function sync(next: string, caret: number, fromInput = true) {
    const ta = textareaRef.current;
    if (skipSync.current) {
      setToken(null);
      return;
    }
    if (fromInput) dismissed.current = null;
    if (!mentions || suspended || !ta || mentions.triggers.length === 0) {
      setToken(null);
      return;
    }
    const m = next.slice(0, caret).match(tokenRegex(mentions.triggers));
    if (!m) {
      setToken(null);
      return;
    }
    const trigger = m[1] as MentionTrigger;
    const query = m[2];
    const start = caret - query.length - 1;
    const wasDismissed = dismissed.current;
    if (wasDismissed?.start === start && wasDismissed.trigger === trigger) {
      return;
    }
    // A token at another index is a different one, so the old dismissal lapses.
    dismissed.current = null;
    mentions.onActive();
    setActiveKey(null);
    const found = mentions.query(trigger, query);
    const count = found.items.length;
    setToken({
      trigger,
      query,
      start,
      ...place(
        ta,
        caret,
        count,
        count > 0 && statusLine(count, found.loading, found.isError) !== null,
      ),
    });
  }

  /** Re-sync from the live caret — for the keys that move it without editing. */
  function resync() {
    const ta = textareaRef.current;
    if (ta) sync(ta.value, ta.selectionStart ?? ta.value.length, false);
  }

  /** Close the popover and remember the token, so only typing reopens it. */
  function dismiss() {
    if (token)
      dismissed.current = { start: token.start, trigger: token.trigger };
    setToken(null);
  }

  function insert(candidate: MentionCandidate) {
    const ta = textareaRef.current;
    if (!token || !ta) return;
    const end = token.start + 1 + token.query.length;
    const rest = value.slice(end);
    // The completion supplies its own separator only when nothing already
    // separates it from what follows — a newline or tab counts.
    const text = `${token.trigger}${candidate.insert}${FOLLOWED_BY_WHITESPACE.test(rest) ? "" : " "}`;
    dismissed.current = null;
    setToken(null);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(token.start, end);
    // execCommand keeps the textarea's native undo stack intact, so one Ctrl+Z
    // reverts the whole completion (see the editor's runAction for the same reason).
    // Its synchronous `input` event reaches the editor's onChange, which would
    // re-open the token it just completed when the completion needed no trailing
    // space (the caret then still sits at the end of `@login`).
    skipSync.current = true;
    const ok = document.execCommand("insertText", false, text);
    skipSync.current = false;
    if (!ok) {
      // Fallback (not expected on our webviews): a controlled rewrite, which lands
      // one frame later and so has to restore the caret itself.
      onChange(value.slice(0, token.start) + text + rest);
      const pos = token.start + text.length;
      requestAnimationFrame(() => {
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(pos, pos);
      });
    }
    onPick?.(token.trigger, candidate);
  }

  function handleKey(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!open || !token) return false;
    // The submit chord always reaches the consumer, popover or not.
    if (e.key === "Enter" && eventToBinding(e)?.startsWith("mod+"))
      return false;
    // An Enter that commits an IME composition belongs to the composition: the
    // reference titles searched here are frequently CJK, so consuming it would
    // splice a suggestion in place of the text being typed. The token survives and
    // re-syncs on the commit's own onChange.
    if (e.key === "Enter" && e.nativeEvent.isComposing) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      // The line-widget composers close themselves on Escape; dismissing a
      // suggestion must not also throw away the box it was typed in.
      e.stopPropagation();
      dismiss();
      return true;
    }
    if (items.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveKey(items[(activeIndex + 1) % items.length].key);
        return true;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveKey(
          items[(activeIndex - 1 + items.length) % items.length].key,
        );
        return true;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        insert(items[activeIndex]);
        return true;
      }
    } else if (e.key === "Enter" || e.key === "Tab") {
      // Token open with nothing to complete: dismiss rather than submit the
      // half-typed reference.
      e.preventDefault();
      dismiss();
      return true;
    }
    return false;
  }

  /** Returns true when the popover consumed the key. An input-method key is
   *  only marked, never consumed: the caller owns its propagation. Marks are
   *  taken only while wired, where the keyup and blur that clear them exist,
   *  and a fresh keydown of the same physical key drops a stale one. */
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (isImeKeydown(e)) {
      if (wired) imeKeys.current.add(e.code || e.key);
      return false;
    }
    imeKeys.current.delete(e.code || e.key);
    const consumed = handleKey(e);
    if (consumed) consumedKeys.current.add(e.key);
    else consumedKeys.current.delete(e.key);
    return consumed;
  }

  // A source whose provider offers no trigger never opens a token, so it gets no
  // handlers and advertises no autocomplete.
  const wired = !!mentions && mentions.triggers.length > 0;

  const textareaProps = wired
    ? {
        // No `aria-expanded`: the textarea's implicit textbox role doesn't support
        // it, so it announces nothing; the three below carry the pattern.
        "aria-autocomplete": "list" as const,
        "aria-controls": open ? listId : undefined,
        "aria-activedescendant":
          open && items.length > 0 ? `${listId}-${activeIndex}` : undefined,
        onBlur: () => {
          consumedKeys.current.clear();
          imeKeys.current.clear();
          dismissed.current = null;
          setToken(null);
        },
        onMouseDown: () => setToken(null),
        onKeyUp: (e: KeyboardEvent<HTMLTextAreaElement>) => {
          // Only a key the popover declined and the input method didn't own
          // moved the caret; re-syncing after either would reset the row that
          // arrow just highlighted.
          const ime = imeKeys.current.delete(e.code || e.key);
          const consumed = consumedKeys.current.delete(e.key);
          if (!ime && !consumed && RESYNC_KEYS.has(e.key)) resync();
        },
      }
    : undefined;

  // The announcer lives as long as a wired composer: a live region inserted
  // together with its text is not announced, so it must exist before a popover
  // opens on a line, and no token opens before `wired` is true. Closing empties
  // it, so re-opening on the same line is announced again. Portalled like the
  // popover: a trailing child would break the host's `space-y` stack, which
  // leaves its last child's margin off. The explicit aria-live keeps it audible
  // under a modal: Base UI aria-hides every body child but `[aria-live]` ones,
  // and the portal target can be body.
  const announcer = wired
    ? createPortal(
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="sr-only"
        >
          {status}
        </div>,
        portalContainer ?? document.body,
      )
    : null;

  const popover = (
    <>
      {announcer}
      {open && token ? (
        <MentionPopover
          listId={listId}
          listRef={listRef}
          items={items}
          status={status}
          activeIndex={activeIndex}
          ghHost={mentions.ghHost}
          prNoun={mentions.prNoun}
          token={token}
          onPick={insert}
          onHover={(i) => setActiveKey(items[i].key)}
        />
      ) : null}
    </>
  );

  return { textareaProps, sync, onKeyDown, popover };
}

type RefGlyphData = NonNullable<MentionCandidate["refGlyph"]>;

/** Glyph for a suggested reference: a PR takes `prPill`, whose shape carries
 *  its state, and the issue arm mirrors the Issues panel's `StateIcon` (local
 *  rather than imported so the editor doesn't pull the issue-relations module
 *  into its chunk). */
function RefGlyph({
  refGlyph,
  noun,
}: {
  refGlyph: RefGlyphData;
  noun: PrNoun;
}) {
  if (refGlyph.isPr) {
    const pill = prPill(refGlyph.state, refGlyph.isDraft, noun);
    return <pill.Icon className={cn("size-3.5 shrink-0", pill.tone)} />;
  }
  return refGlyph.state === "CLOSED" ? (
    <CheckCircleIcon className="size-3.5 shrink-0 text-merged" />
  ) : (
    <CircleDashedIcon className="size-3.5 shrink-0 text-success" />
  );
}

/** An issue row's state as words, mirroring the reference card's issue pill;
 *  a state this build doesn't know keeps the forge's word. */
const ISSUE_WORD: Partial<Record<string, string>> = {
  OPEN: "Open issue",
  CLOSED: "Closed issue",
};

/** State AND kind for a reader, on every ref row: the glyph alone is silent. */
function refStateWord(refGlyph: RefGlyphData, noun: PrNoun): string {
  if (refGlyph.isPr) return prPill(refGlyph.state, refGlyph.isDraft, noun).word;
  return ISSUE_WORD[refGlyph.state] ?? `${refGlyph.state} issue`;
}

/** The one muted row shown when there is nothing to pick. A list still loading
 *  outranks a failed one: a list merged from reads that resolve separately is
 *  worth waiting on before it is called broken. */
function emptyMessage(loading: boolean, isError: boolean): string {
  if (loading) return "Loading…";
  return isError ? "Couldn't load suggestions" : "No matches";
}

/** The line under the options, if any; the announcer and the visible line both
 *  read this one result so they can never disagree. */
function statusLine(
  count: number,
  loading: boolean,
  isError: boolean,
): string | null {
  if (count === 0) return emptyMessage(loading, isError);
  return showsPartialFailure(count, isError) ? PARTIAL_FAILURE_MESSAGE : null;
}

/** The caret-anchored suggestion listbox. Portalled out and fixed-positioned:
 *  the composer sits inside overflow containers that would clip it. It lands in
 *  the surrounding tab panel when there is one, so hiding that panel conceals it. */
function MentionPopover({
  listId,
  listRef,
  items,
  status,
  activeIndex,
  ghHost,
  prNoun,
  token,
  onPick,
  onHover,
}: {
  listId: string;
  listRef: RefObject<HTMLDivElement | null>;
  items: MentionCandidate[];
  /** The line under the options; the hook's announcer reads it out. */
  status: string | null;
  activeIndex: number;
  ghHost: string | null;
  prNoun: PrNoun;
  token: ActiveToken;
  onPick: (candidate: MentionCandidate) => void;
  onHover: (i: number) => void;
}) {
  const portalContainer = usePanelPortalContainer();

  // Keep the keyboard-highlighted row visible while arrowing through a list that
  // is taller than the box.
  useEffect(() => {
    document
      .getElementById(`${listId}-${activeIndex}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [listId, activeIndex]);

  return createPortal(
    <div
      ref={listRef}
      // Dragging the list's own scrollbar must not blur the textarea, which would
      // dismiss the popover out from under the drag.
      onMouseDown={(e) => e.preventDefault()}
      style={{
        position: "fixed",
        left: token.left,
        top: token.top ?? undefined,
        bottom: token.bottom ?? undefined,
        maxHeight: token.maxHeight,
      }}
      className="z-50 flex w-72 flex-col border bg-popover shadow-md ring-1 ring-foreground/10"
    >
      {/* Only the rows scroll: the status line under them stays pinned in view,
          and this region gives up its height under the same maxHeight. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div id={listId} role="listbox" aria-label="Mention suggestions">
          {items.map((c, i) => (
            <button
              key={c.key}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === activeIndex}
              type="button"
              // Selection rides aria-activedescendant on the textarea, which keeps
              // focus; a portalled row in the tab order would be reachable behind it.
              tabIndex={-1}
              // mousedown (not click) so the textarea doesn't blur before the insert
              onMouseDown={(e) => {
                e.preventDefault();
                // The side buttons go back and forward.
                if (e.button === 0) onPick(c);
              }}
              onMouseMove={() => onHover(i)}
              className={cn(
                "flex w-full min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left text-xs",
                i === activeIndex
                  ? "bg-accent text-accent-foreground"
                  : "hover:bg-muted/60",
              )}
            >
              {c.user && (
                <ForgeUserAvatar user={c.user} ghHost={ghHost} decorative />
              )}
              {c.refGlyph && (
                <>
                  <RefGlyph refGlyph={c.refGlyph} noun={prNoun} />
                  <span className="sr-only">{`${refStateWord(c.refGlyph, prNoun)} `}</span>
                  <span className="shrink-0 font-mono text-muted-foreground">
                    {c.refGlyph.numberLabel}
                  </span>
                </>
              )}
              <span className="truncate" onMouseEnter={clipTitleFromText}>
                {c.label}
              </span>
              {c.detail && (
                <span
                  className="truncate text-[11px] text-muted-foreground"
                  onMouseEnter={clipTitleFromText}
                >
                  {c.detail}
                </span>
              )}
              {/* Open non-draft rows stay unmarked; the sr-only word already
                  names the state, so the visible one is hidden from a reader. */}
              {c.refGlyph &&
                (c.refGlyph.state !== "OPEN" || c.refGlyph.isDraft) && (
                  <span
                    aria-hidden="true"
                    className="ml-auto shrink-0 text-[11px] text-muted-foreground capitalize"
                  >
                    {c.refGlyph.isDraft && c.refGlyph.state === "OPEN"
                      ? "draft"
                      : c.refGlyph.state.toLowerCase()}
                  </span>
                )}
            </button>
          ))}
        </div>
      </div>
      {/* Outside the listbox, which may own options alone; hidden from a reader,
          who hears it through the hook's announcer instead. */}
      {status !== null && (
        <p
          aria-hidden="true"
          className={cn(
            "shrink-0 px-2.5 py-2 text-[11px] text-muted-foreground",
            items.length > 0 && "border-t",
          )}
        >
          {status}
        </p>
      )}
    </div>,
    portalContainer ?? document.body,
  );
}
