import { clipTitle } from "@/lib/clip-title";
import { cn } from "@/lib/utils";

/**
 * A one-line label that truncates, but never below its own drawn width or
 * `floorClassName`'s cap (a `max-w-*`), whichever is less. The grid track counts
 * the shown text as zero toward the minimum width; the zero-height copy, in a
 * pseudo-element so no text is doubled, supplies it instead. The flex item its
 * row shrinks must carry no `min-w-0` or `overflow-hidden`: either drops the
 * floor.
 */
export function FlooredLabel({
  text,
  floorClassName,
  className,
}: {
  text: string;
  floorClassName: string;
  className?: string;
}) {
  return (
    <span className={cn("flex flex-col", className)}>
      <span className="grid grid-cols-[minmax(0,max-content)]">
        {/* Keyed because the title is set outside React: a reused span would
            keep the previous name's. */}
        <span key={text} className="truncate" onMouseEnter={clipTitle(text)}>
          {text}
        </span>
      </span>
      <span
        aria-hidden
        data-text={text}
        className={cn(
          "h-0 overflow-hidden whitespace-nowrap before:content-[attr(data-text)]",
          floorClassName,
        )}
      />
    </span>
  );
}
