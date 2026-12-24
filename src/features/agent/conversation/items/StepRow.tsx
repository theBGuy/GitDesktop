import { CaretRightIcon, type Icon } from "@phosphor-icons/react";
import type { MouseEvent, ReactNode } from "react";
import { DiffStat } from "@/components/diff-stat";
import { PathText } from "@/components/path-text";
import type { ToolFile } from "@/features/agent/contract";
import { clipTitleFromText } from "@/lib/clip-title";
import { cn } from "@/lib/utils";
import { lineTotals } from "../group";

/** What a step worked on, on one line. */
export function StepTarget({
  text,
  isPath,
  title,
}: {
  text: string;
  isPath: boolean;
  /** The path as the CLI spelled it. */
  title?: string;
}) {
  return isPath ? (
    <PathText path={text} title={title} />
  ) : (
    <span onMouseEnter={clipTitleFromText} className="min-w-0 truncate">
      {text}
    </span>
  );
}

/** Nothing when one of the files wasn't counted. */
export function LineCounts({ files }: { files: ToolFile[] }) {
  const counts = lineTotals(files);
  if (!counts) return null;
  return <DiffStat added={counts.added} deleted={counts.deleted} />;
}

/** One line of the timeline: a caret when it opens, an icon, a verb, what it was about,
 *  and what stands at its end. Controls go in `end`, never inside the opener. */
export function StepRow({
  icon: StepIcon,
  verb,
  state,
  children,
  end,
  open,
  onToggle,
}: {
  icon: Icon;
  verb: string;
  /** Said beside the verb when the step didn't go as asked. */
  state?: ReactNode;
  children?: ReactNode;
  end?: ReactNode;
  open?: boolean;
  /** Absent = nothing to open. */
  onToggle?: () => void;
}) {
  const line = (
    <>
      <CaretRightIcon
        aria-hidden
        className={cn(
          "size-2.5 shrink-0 text-muted-foreground motion-safe:transition-transform",
          open && "rotate-90",
          !onToggle && "invisible",
        )}
      />
      <StepIcon
        aria-hidden
        className="size-3.5 shrink-0 text-muted-foreground"
      />
      <span className="shrink-0 text-muted-foreground">{verb}</span>{" "}
      {/* The spaces are for the name read out; a flex row draws none. */}
      {state} {children}
    </>
  );
  return (
    <div className="flex min-h-6.5 items-center gap-2 bg-muted/40 pr-2 text-[11px] leading-4">
      {onToggle ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-h-6.5 min-w-0 flex-1 items-center gap-1.75 pl-2 text-left outline-none hover:bg-muted/60 focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {line}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-1.75 pl-2">
          {line}
        </div>
      )}
      {end && (
        <div className="flex shrink-0 items-center gap-2 text-muted-foreground">
          {end}
        </div>
      )}
    </div>
  );
}

/** A small text control at the end of a row. */
export function RowAction({
  children,
  label,
  onClick,
}: {
  children: ReactNode;
  /** The accessible name, when the text alone doesn't say which row. */
  label?: string;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="cursor-pointer text-foreground underline underline-offset-2 outline-none hover:text-primary focus-visible:ring-1 focus-visible:ring-ring"
    >
      {children}
    </button>
  );
}
