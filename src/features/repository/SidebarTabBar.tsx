import { SlidersHorizontalIcon } from "@phosphor-icons/react";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { Separator } from "@/components/ui/separator";
import { NeedsYouBadge } from "@/features/agent/list/NeedsYouBadge";
import { needsYouLabel } from "@/features/agent/words/copy";
import { useFocusOnControlsSwap } from "@/features/diff/use-hidden-trigger-focus";
import {
  bindingToAriaKeyshortcuts,
  formatBinding,
  hasChordModifier,
} from "@/lib/hotkeys/binding";
import type { ActionId } from "@/lib/hotkeys/registry";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import {
  PINNED_GROUP_LABEL,
  type SidebarBarRows,
  sidebarTabDef,
} from "@/lib/sidebar-tabs";
import type { RepoTab } from "@/lib/stores/ui";
import { useLatestRef } from "@/lib/use-latest-ref";
import { cn } from "@/lib/utils";
import { SIDEBAR_TAB_ICON } from "./sidebar-tab-icons";

// The names form is width-driven style, so it rides the `repo-body` container
// (RepositoryView's body row) and no state: below 931px of row the bar keeps
// its icons. Every class below that names the query is applied only while the
// bar may show names; otherwise the bar is the icons form at every width.
// Icons, Customize and the heading text share one 16px left edge, so an icon
// sits at the same x in both forms.
const BAR_NAMES_CLASS = "@min-[931px]/repo-body:w-38";
// Beside the list the bar keeps its own 48px and border; alone it fills the
// collapsed aside, whose border is the edge, so its active fill never covers it.
const BESIDE_CLASS = "w-12 shrink-0 border-r";
const ALONE_CLASS = "min-w-0 flex-1";
const NAMES_ONLY_CLASS = "hidden @min-[931px]/repo-body:block";
const ICONS_ONLY_CLASS = "@min-[931px]/repo-body:hidden";
const HEAD_NAMES_CLASS =
  "@min-[931px]/repo-body:justify-between @min-[931px]/repo-body:pl-4";
const ROW_NAMES_CLASS = "@min-[931px]/repo-body:h-7";

const ROW_CLASS =
  "relative flex h-9 w-full shrink-0 items-center gap-2 pr-2 pl-4 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
// Active carries a shape cue as well as the tokens: the vendored tab trigger's
// `after:` underline turned onto the bar's right edge.
const ACTIVE_CLASS =
  "bg-accent text-accent-foreground after:absolute after:inset-y-0 after:right-0 after:w-0.5 after:bg-foreground";
const IDLE_CLASS =
  "text-muted-foreground hover:bg-muted/60 hover:text-foreground";
const TOGGLE_CLASS =
  "flex h-9 w-12 max-w-full shrink-0 items-center justify-center text-muted-foreground outline-none transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
const HEADING_CLASS = "truncate text-xs text-muted-foreground";
// A fixed width: an automatic one follows the scroll area's scrollbar, leaving
// the group dividers shorter than the head and foot ones. The cap keeps a wide
// scrollbar from pushing one out of the area. Decorative: groups carry names.
const DIVIDER_CLASS =
  "my-1 ml-3 max-w-[calc(100%-0.75rem)] data-horizontal:w-6";
// The foot divider is the one the names form draws, and there it spans the bar.
const FOOT_NAMES_CLASS =
  "@min-[931px]/repo-body:mr-3 @min-[931px]/repo-body:data-horizontal:w-auto";

const TASK_DOT = (
  <span
    className="absolute top-1.5 left-7 size-1.5 rounded-full bg-primary ring-2 ring-background"
    aria-hidden
  />
);

/** The label, then the effective binding, then the running-task note. */
function tabTitle(
  label: string,
  binding: string | null,
  taskRunning: boolean,
): string {
  const bound =
    binding === null ? label : `${label} (${formatBinding(binding)})`;
  return taskRunning ? `${bound} — a task is running` : bound;
}

const CUSTOMIZE_LABEL = "Customize sidebar tabs";

/** The tab button inside `nav` that holds focus, else null. */
function focusedTabButton(nav: HTMLElement): HTMLElement | null {
  const focused = document.activeElement;
  return focused instanceof HTMLElement &&
    nav.contains(focused) &&
    focused.matches("[data-rail-tab]")
    ? focused
    : null;
}

/**
 * The repository sidebar's full tab bar: the collapse toggle, the pinned tabs,
 * the fixed groups, then Customize. One element wherever it is drawn
 * (collapsed in either position, and beside the list under Side): its forms
 * differ by class only and its buttons are keyed by tab, so wherever the bar
 * stays drawn through a collapse, an expand or a names change, no button in it
 * remounts.
 */
export function SidebarTabBar({
  rows,
  repoTab,
  names,
  beside,
  taskRunning,
  needsYou,
  bindings,
  onSelectTab,
  onCustomize,
  renderToggle,
  activeTabRef,
}: {
  rows: SidebarBarRows;
  /** The tab the bar marks open: the store's, or the one it lands on an effect
   *  later. */
  repoTab: RepoTab;
  /** The names form may show (Side, open, Show tab names on); the width then
   *  decides through the container query. */
  names: boolean;
  /** The list panel is drawn beside the bar. */
  beside: boolean;
  /** A task runs in the open folder and the open tab isn't Tasks. */
  taskRunning: boolean;
  /** The agent sessions of the repository that wait for the user. */
  needsYou: number;
  bindings: ReadonlyMap<ActionId, string | null>;
  /** A press, Enter or Space on a tab; the arrows only move focus. */
  onSelectTab: (tab: RepoTab) => void;
  onCustomize: () => void;
  /** The collapse toggle, given the bar's class for it. An action, not a tab:
   *  outside the arrow order and every group. */
  renderToggle: (className: string) => ReactNode;
  /** Kept on the open tab's button, for the host's position-flip rescue. */
  activeTabRef: RefObject<HTMLButtonElement | null>;
}) {
  const order = [...rows.pinned, ...rows.groups.flatMap((g) => g.tabs)];
  // The roving stop is the tab that last took focus while focus stays among
  // the tab buttons; once it leaves them, the open tab's (else the first).
  const [focusedTab, setFocusedTab] = useState<RepoTab | null>(null);
  const preferred = focusedTab ?? repoTab;
  const stop = order.includes(preferred) ? preferred : order[0];
  const nav = listKeyboardNav<RepoTab>({
    items: order,
    activeIndex: order.indexOf(stop),
    onActivate: (tab) => setFocusedTab(tab),
    // The helper focuses the button whose `data-rail-tab` equals this key and
    // scrolls it into view.
    rowKey: (tab) => tab,
    rowAttr: "data-rail-tab",
  });

  // A pin or hidden-set change moves a tab between Pinned and its group, so
  // its button remounts. The record of the tab that last held focus must
  // survive that removal, so a blur clears it only on a move to another
  // element; a removal's own blur must not.
  const buttons = useRef(new Map<RepoTab, HTMLButtonElement>());
  const lastFocused = useRef<RepoTab | null>(null);
  const rescueRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const drawn = buttons.current;
    const last = lastFocused.current;
    rescueRef.current =
      (last === null ? undefined : drawn.get(last)) ??
      drawn.get(repoTab) ??
      null;
    // Cleared after the rescue target is taken, once its button is gone or
    // doesn't hold focus: a stale record would send a later change's landing
    // from `<body>` to a tab focus has already left.
    if (last !== null) {
      const button = drawn.get(last);
      if (button === undefined || button !== document.activeElement)
        lastFocused.current = null;
    }
    const active = drawn.get(repoTab) ?? null;
    activeTabRef.current = active;
    return () => {
      if (activeTabRef.current === active) activeTabRef.current = null;
    };
  });
  const rowsKey = [
    rows.pinned.join(","),
    ...rows.groups.map((g) => g.tabs.join(",")),
  ].join("|");
  useFocusOnControlsSwap(rowsKey, rescueRef);

  // A shortcut pressed outside the bar switches tabs with no focus move, so the
  // open tab comes into view on every switch or re-group while no tab button
  // holds focus; while one does, the bar's scroll is left alone. Focus never
  // moves.
  const navRef = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a re-group may remount the open tab's button, which may land out of view.
  useEffect(() => {
    const nav = navRef.current;
    if (nav === null || focusedTabButton(nav) !== null) return;
    buttons.current.get(repoTab)?.scrollIntoView({ block: "nearest" });
  }, [repoTab, rowsKey]);

  // A collapse, an expand, a names change or the width query re-lays the rows,
  // so a resize of the bar brings the focused tab button back into view, else
  // the open tab's. A scroll alone never triggers it.
  const repoTabRef = useLatestRef(repoTab);
  useEffect(() => {
    const nav = navRef.current;
    if (nav === null) return;
    const observer = new ResizeObserver(() => {
      const target =
        focusedTabButton(nav) ?? buttons.current.get(repoTabRef.current);
      target?.scrollIntoView({ block: "nearest" });
    });
    observer.observe(nav);
    return () => observer.disconnect();
  }, []);

  const customizeBinding = bindings.get("customize-sidebar-tabs") ?? null;

  function tabButton(tab: RepoTab) {
    const Icon = SIDEBAR_TAB_ICON[tab];
    const { label, action } = sidebarTabDef(tab);
    const asking = tab === "agent" ? needsYou : 0;
    const name = asking > 0 ? needsYouLabel(asking) : label;
    const binding = bindings.get(action) ?? null;
    const running = taskRunning && tab === "tasks";
    const active = tab === repoTab;
    return (
      <button
        key={tab}
        ref={(el) => {
          if (el === null) return;
          buttons.current.set(tab, el);
          return () => {
            if (buttons.current.get(tab) === el) buttons.current.delete(tab);
          };
        }}
        type="button"
        data-rail-tab={tab}
        tabIndex={tab === stop ? 0 : -1}
        aria-current={active ? "page" : undefined}
        aria-label={name}
        aria-keyshortcuts={
          binding === null ? undefined : bindingToAriaKeyshortcuts(binding)
        }
        title={tabTitle(name, binding, running)}
        onFocus={() => {
          setFocusedTab(tab);
          lastFocused.current = tab;
        }}
        onBlur={(e) => {
          if (e.relatedTarget !== null) lastFocused.current = null;
        }}
        onClick={(e) => {
          // WebKit doesn't focus a clicked button; the tab stop follows focus,
          // so the click takes it explicitly, before the select can unmount it.
          // The button is under the pointer, so no scroll is wanted.
          e.currentTarget.focus({ preventScroll: true });
          onSelectTab(tab);
        }}
        className={cn(
          ROW_CLASS,
          names && ROW_NAMES_CLASS,
          active ? ACTIVE_CLASS : IDLE_CLASS,
        )}
      >
        <Icon className="size-4 shrink-0" />
        {names && (
          <span aria-hidden className={cn(NAMES_ONLY_CLASS, "truncate")}>
            {label}
          </span>
        )}
        {running && TASK_DOT}
        {asking > 0 && (
          <span
            className={cn(
              "absolute top-1 left-7 flex ring-2 ring-background",
              names && ICONS_ONLY_CLASS,
            )}
          >
            <NeedsYouBadge count={asking} />
          </span>
        )}
        {asking > 0 && names && (
          <span className={cn(NAMES_ONLY_CLASS, "ml-auto leading-none")}>
            <NeedsYouBadge count={asking} />
          </span>
        )}
      </button>
    );
  }

  return (
    <nav
      ref={navRef}
      aria-label="Repository tabs"
      data-repo-sidebar-tabs
      className={cn(
        "flex flex-col",
        beside ? BESIDE_CLASS : ALONE_CLASS,
        names && BAR_NAMES_CLASS,
      )}
      onKeyDown={(e) => {
        // No control in the bar acts on a held Enter: one still held from an
        // earlier press (a rebound shortcut, a restored collapse) repeats here.
        ignoreHeldEnter(e);
        // A chord belongs to the window listener, which may bind modified
        // arrows.
        if (hasChordModifier(e)) return;
        // Only the tab buttons rove: the toggle and Customize are actions.
        if (!(e.target instanceof HTMLElement)) return;
        if (e.target.closest("[data-rail-tab]") === null) return;
        nav(e);
      }}
      // Focus leaving the tab buttons drops the roving stop, so the next Tab
      // in lands on the open tab.
      onBlur={(e) => {
        const to = e.relatedTarget;
        if (
          !(to instanceof Element) ||
          !e.currentTarget.contains(to) ||
          to.closest("[data-rail-tab]") === null
        )
          setFocusedTab(null);
      }}
    >
      {/* The head line: the Pinned caption at the left and the toggle at the
          right in the names form; the toggle alone, centred, as icons. */}
      <div
        className={cn(
          "flex shrink-0 items-center justify-center",
          names && HEAD_NAMES_CLASS,
        )}
      >
        {names && (
          <span aria-hidden className={cn(NAMES_ONLY_CLASS, HEADING_CLASS)}>
            {PINNED_GROUP_LABEL}
          </span>
        )}
        {renderToggle(TOGGLE_CLASS)}
      </div>
      <Separator
        aria-hidden
        className={cn(DIVIDER_CLASS, names && ICONS_ONLY_CLASS)}
      />
      {/* A full-width scrollbar would take a third of the icon bar. */}
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]">
        {rows.pinned.length > 0 && (
          <div role="group" aria-label={PINNED_GROUP_LABEL}>
            {rows.pinned.map(tabButton)}
          </div>
        )}
        {rows.groups.map((group) => (
          <div key={group.id} role="group" aria-label={group.label}>
            <Separator
              aria-hidden
              className={cn(DIVIDER_CLASS, names && ICONS_ONLY_CLASS)}
            />
            {names && (
              <div
                aria-hidden
                className={cn(
                  NAMES_ONLY_CLASS,
                  HEADING_CLASS,
                  "px-4 pt-2 pb-1",
                )}
              >
                {group.label}
              </div>
            )}
            {group.tabs.map(tabButton)}
          </div>
        ))}
      </div>
      <Separator
        aria-hidden
        className={cn(DIVIDER_CLASS, names && FOOT_NAMES_CLASS)}
      />
      <button
        type="button"
        aria-label={CUSTOMIZE_LABEL}
        aria-keyshortcuts={
          customizeBinding === null
            ? undefined
            : bindingToAriaKeyshortcuts(customizeBinding)
        }
        title={tabTitle(CUSTOMIZE_LABEL, customizeBinding, false)}
        onClick={onCustomize}
        className={cn(ROW_CLASS, names && ROW_NAMES_CLASS, IDLE_CLASS)}
      >
        <SlidersHorizontalIcon className="size-4 shrink-0" />
        {names && (
          <span aria-hidden className={cn(NAMES_ONLY_CLASS, "truncate")}>
            Customize
          </span>
        )}
      </button>
    </nav>
  );
}
