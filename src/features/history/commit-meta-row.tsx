import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A meta-row item's leading separator, hung in the item's left padding. */
export function MetaSeparator({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("absolute left-0 w-5 text-center", className)}
    >
      •
    </span>
  );
}

/** A commit header's meta row, which wraps by item. Each separator hangs in its
 *  item's leading slot (`relative pl-5`) and the lane is pulled left by that
 *  slot inside a clip box, so a line-starting item's separator never paints and
 *  none ends a line. The clip box's 4px pad keeps focus rings inside it. */
export function MetaLane({ children }: { children: ReactNode }) {
  return (
    <div className="-m-1 overflow-hidden p-1">
      <div className="-ml-5 flex flex-wrap items-center gap-y-1 text-xs text-muted-foreground">
        {children}
      </div>
    </div>
  );
}
