import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import { PathText } from "@/components/path-text";

/**
 * The folder row's box, minus indent. `padY` is the host list's row padding
 * ("py-1" in the Changes list, "py-1.5" in a file rail, its file rows'
 * padding); `padRight` puts the "(n)" count on the host's right column ("pr-2"
 * in the Changes list, "pr-3" in a file rail, whose file rows are `px-3`).
 * Callers pass the literals, never a computed string, so Tailwind's source
 * scan sees every class.
 */
export function pathTreeFolderRowClass(
  padY: "py-1" | "py-1.5",
  padRight: "pr-2" | "pr-3",
): string {
  return `flex cursor-pointer items-center gap-1 ${padY} ${padRight} text-xs text-muted-foreground hover:bg-muted/60`;
}

/** Caret, compacted label, count: the inside of a directory row. The caret,
 *  the indent and the count carry the structure, never the colour alone. */
export function PathTreeFolderContent({
  label,
  path,
  fileCount,
  collapsed,
  heldReason,
}: {
  label: string;
  path: string;
  fileCount: number;
  collapsed: boolean;
  /** A held row's reason. The clipped label's tooltip wins the hover over the
   *  row's own title, so it must carry the reason beside the path. */
  heldReason?: string | null;
}) {
  return (
    <>
      {collapsed ? (
        <CaretRightIcon className="size-3 shrink-0" />
      ) : (
        <CaretDownIcon className="size-3 shrink-0" />
      )}
      <PathText
        path={label}
        title={heldReason ? `${path} — ${heldReason}` : path}
        className="min-w-0 flex-1"
      />
      <span className="shrink-0 tabular-nums">({fileCount})</span>
    </>
  );
}
