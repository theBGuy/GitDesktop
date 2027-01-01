// The rows above the box: the queue, and the texts that were not sent.
import type { Icon } from "@phosphor-icons/react";
import {
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import type { DraftContent } from "@/features/agent/store/types";
import {
  eventToBinding,
  formatBinding,
  hasChordModifier,
} from "@/lib/hotkeys/binding";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { cn } from "@/lib/utils";
import { useRowLanding } from "./use-row-landing";

const KEYS_HINT = `${formatBinding("right")} reaches its buttons`;

/** What goes along with a text, by name. */
export const extrasOf = ({
  attachments,
  comments,
  context,
}: DraftContent): string[] => [
  ...attachments.map(({ name }) => name),
  ...comments.map(({ text }) => text),
  ...context.map((block) => ("ref" in block && block.ref) || block.title),
];

/** What a message says in one line; one without text is named by what goes along. */
export const lineOf = (content: DraftContent): string =>
  content.text.trim() || extrasOf(content).join(", ");

type RowProps = HTMLAttributes<HTMLLIElement> & { "data-row": string };

/** A list that is one tab stop: the arrows go from row to row and to the buttons of one. */
export function Rows({
  label,
  ids,
  inputRef,
  onMove,
  newest,
  className,
  children,
}: {
  label: string;
  ids: string[];
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Moves a row by one; absent when their order isn't the user's. */
  onMove?: (index: number, step: 1 | -1) => void;
  /** The last row, when that is the one to see first: a new one scrolls the list to it. */
  newest?: string;
  className?: string;
  children: (rowOf: (id: string) => RowProps) => ReactNode;
}) {
  const [tabStop, setTabStop] = useState<string | null>(null);
  const landing = useRowLanding(ids, inputRef);
  const listRef = useRef<HTMLElement | null>(null);
  // Undefined in a list whose rows can't be moved: what it scrolls to is `newest`'s business.
  const order = onMove && ids.join("\n");
  useLayoutEffect(() => {
    if (order === undefined) return;
    // React leaves the list scrolled as it was, which can hide a row that moved with focus.
    const focused = document.activeElement;
    if (focused && listRef.current?.contains(focused))
      focused.closest("[data-row]")?.scrollIntoView({ block: "nearest" });
  }, [order]);
  useLayoutEffect(() => {
    if (newest !== undefined && listRef.current)
      listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [newest]);
  if (ids.length === 0) return null;
  const stop = tabStop !== null && ids.includes(tabStop) ? tabStop : ids[0];
  const canMove = onMove !== undefined && ids.length > 1;
  const hint = canMove
    ? `${KEYS_HINT}. ${formatBinding("alt+up")} and ${formatBinding("alt+down")} move it`
    : KEYS_HINT;

  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    const target = e.target as HTMLElement;
    // React also brings the keys of a popover that a row opened.
    if (!e.currentTarget.contains(target)) return;
    const row = target.closest<HTMLElement>("[data-row]");
    const index = ids.indexOf(row?.dataset.row ?? "");
    if (!row || index < 0) return;
    const isUp = eventToBinding(e) === "alt+up";
    if (onMove && (isUp || eventToBinding(e) === "alt+down")) {
      e.preventDefault();
      if (!e.repeat) onMove(index, isUp ? -1 : 1);
      return;
    }
    if (hasChordModifier(e)) return;
    const control = target.closest<HTMLElement>("[data-row-control]");
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const stops = [
        row,
        ...row.querySelectorAll<HTMLElement>("[data-row-control]"),
      ];
      const at = stops.indexOf(control ?? row);
      stops[at + (e.key === "ArrowLeft" ? -1 : 1)]?.focus();
      return;
    }
    listKeyboardNav({
      items: ids,
      activeIndex: index,
      onActivate: setTabStop,
      rowKey: (id) => id,
    })(e);
    // On a button, the same one of the next row.
    if (control && document.activeElement instanceof HTMLElement)
      document.activeElement
        .querySelector<HTMLElement>(
          `[data-row-control="${control.dataset.rowControl}"]`,
        )
        ?.focus();
  }

  return (
    <ul
      {...landing}
      ref={(list) => {
        landing.ref(list);
        listRef.current = list;
      }}
      aria-label={label}
      onKeyDown={onKeyDown}
      className={cn(
        "overflow-y-auto bg-muted/40 text-[11px] short-pane:max-h-16",
        className,
      )}
    >
      {children((id) => ({
        "data-row": id,
        tabIndex: id === stop ? 0 : -1,
        title: hint,
        onFocus: () => setTabStop(id),
        className:
          "flex min-h-8 items-center gap-2 px-2.5 outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
      }))}
    </ul>
  );
}

/** What the first row of a list starts with; the others only keep its place. */
export function RowIcon({
  icon: LeadIcon,
  isFirst,
}: {
  icon: Icon;
  isFirst: boolean;
}) {
  return (
    <LeadIcon
      className={cn(
        // Level with the first line of a row that has two.
        "mt-2.25 size-3.5 shrink-0 self-start text-muted-foreground",
        !isFirst && "invisible",
      )}
    />
  );
}

/** Its icon in a narrow pane, where the words would leave the message no room. */
export function RowButton({
  name,
  icon: ButtonIcon,
  label,
  about,
  held = null,
  onClick,
}: {
  name: string;
  icon: Icon;
  label: string;
  about: string;
  held?: string | null;
  onClick: () => void;
}) {
  return (
    <DisabledReasonButton
      variant="ghost"
      size="xs"
      data-row-control={name}
      tabIndex={-1}
      aria-label={`${label}: ${about}`}
      className="px-1.5 text-[11px] text-muted-foreground"
      title={label}
      disabled={held !== null}
      reason={held}
      // The row leaves with the first click of a double click, and the second would fall
      // on the next one.
      onClick={(e) => {
        if (e.detail < 2) onClick();
      }}
    >
      <ButtonIcon className="@[30rem]/composer:hidden" />
      <span className="@max-[30rem]/composer:hidden">{label}</span>
    </DisabledReasonButton>
  );
}
