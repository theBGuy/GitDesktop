import {
  type ComponentProps,
  type UIEvent,
  useDeferredValue,
  useLayoutEffect,
  useRef,
} from "react";
import { focusGuarded } from "@/components/confirm-swap-focus";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { FIND_MIRROR_ATTR } from "./find-dom";

/** Each layer decides alone whether it shows a scrollbar, and can keep one the
 *  other has dropped. Reserving its width in both leaves nothing to disagree
 *  on: their lines always wrap at the same width. */
const STABLE_WRAP = "[scrollbar-gutter:stable]";

/** The textarea drawn over a mirror: always its next sibling. */
function textareaOf(
  mirror: Element | null | undefined,
): HTMLTextAreaElement | null {
  const next = mirror?.nextElementSibling;
  return next instanceof HTMLTextAreaElement ? next : null;
}

/**
 * A textarea that find in page can search. Find reads and marks drawn text
 * only, so a mirror behind the transparent textarea draws the same text
 * invisibly in the same box. `className` goes on both, so nothing a caller
 * passes can drift; the vendored Textarea's own padding, text size and border
 * are repeated on the mirror, and searchable-textarea.test.tsx compares them.
 * Of the other props, all but `value`, `wrapperClassName` and
 * `concealed` reach the textarea alone.
 */
export function SearchableTextarea({
  value,
  className,
  wrapperClassName,
  concealed = false,
  onScroll,
  ...props
}: Omit<ComponentProps<typeof Textarea>, "value" | "defaultValue"> & {
  value: string;
  wrapperClassName?: string;
  /** Out of the layout and out of find (Preview is showing). */
  concealed?: boolean;
}) {
  const mirrorRef = useRef<HTMLDivElement>(null);
  // The offset both layers last agreed on. A scroll event arrives a frame late,
  // so one that finds its layer still there is the echo of the other's write:
  // copying it back would undo a scroll that has moved on since.
  const agreedRef = useRef(0);
  // Deferred, so a keystroke in a long text paints before its copy is laid out.
  // Newlines are folded as the textarea's own `value` folds them, which keeps
  // the two texts' offsets equal.
  const text = useDeferredValue(value).replace(/\r\n?/g, "\n");

  const followTextarea = () => {
    const mirror = mirrorRef.current;
    const area = textareaOf(mirror);
    if (!mirror || !area) return;
    mirror.scrollTop = area.scrollTop;
    agreedRef.current = mirror.scrollTop;
  };

  // A mirror behind on its text clamps short of the textarea's offset, and one
  // out of the layout takes none, so either catches up here.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the text and the showing are the intentional triggers
  useLayoutEffect(followTextarea, [text, concealed]);

  const onAreaScroll = (e: UIEvent<HTMLTextAreaElement>) => {
    onScroll?.(e);
    if (e.currentTarget.scrollTop !== agreedRef.current) followTextarea();
  };

  // Find's reveal scrolls the mirror; the textarea goes with it.
  const onMirrorScroll = (e: UIEvent<HTMLDivElement>) => {
    const mirror = e.currentTarget;
    const area = textareaOf(mirror);
    if (!area || mirror.scrollTop === agreedRef.current) return;
    area.scrollTop = mirror.scrollTop;
    agreedRef.current = area.scrollTop;
  };

  return (
    <div
      className={cn(
        "relative flex flex-col bg-transparent dark:bg-input/30",
        wrapperClassName,
      )}
      hidden={concealed}
    >
      {/* First, so the textarea's text, caret and selection paint over it. The
          negative tabindex keeps it from being a Tab stop, which a scroller
          with nothing focusable inside otherwise is. */}
      <div
        ref={mirrorRef}
        {...{ [FIND_MIRROR_ATTR]: "" }}
        aria-hidden="true"
        tabIndex={-1}
        onScroll={onMirrorScroll}
        className={cn(
          "absolute inset-0 border px-2.5 py-2 text-xs",
          className,
          STABLE_WRAP,
          "ph-no-capture pointer-events-none resize-none select-none overflow-y-auto overflow-x-hidden border-transparent text-transparent",
        )}
      >
        <pre className="wrap-break-word m-0 whitespace-pre-wrap [font:inherit]">
          {text}
          {/* A `<pre>` draws no line for a final newline; a textarea does. */}
          {text === "" || text.endsWith("\n") ? <br /> : null}
        </pre>
      </div>
      <Textarea
        {...props}
        value={value}
        onScroll={onAreaScroll}
        className={cn(
          "relative bg-transparent dark:bg-transparent",
          className,
          STABLE_WRAP,
        )}
      />
    </div>
  );
}

/** Selects the match in the textarea its mirror stands behind and focuses it
 *  without scrolling; an Enter still held from the close button's press types
 *  no newline over the selection. False when there is none, when it can't take
 *  focus, when the text under the match was replaced (the live range collapses),
 *  or when the mirror is behind it, so the offsets no longer hold the same
 *  words. */
export function landOnTextareaMatch(match: Range): boolean {
  if (match.collapsed) return false;
  const area = textareaOf(
    match.startContainer.parentElement?.closest(`[${FIND_MIRROR_ATTR}]`),
  );
  if (!area) return false;
  const { startOffset, endOffset } = match;
  if (area.value.slice(startOffset, endOffset) !== match.toString())
    return false;
  area.setSelectionRange(startOffset, endOffset);
  return focusGuarded(area);
}
