import { pullShown } from "@/features/agent/words/branch";
import { PR_AUDIT_TONE, type PrAudit } from "@/lib/pulls/audit";
import { PR_AUDIT_ICON } from "@/lib/pulls/pr-state";
import { cn } from "@/lib/utils";

/** The pull request on a session's branch, and the way to it. Icon and text carry its state,
 *  never the color alone. */
export function PrAuditChip({
  audit,
  open,
}: {
  audit: PrAudit;
  /** Null = there is none to open. */
  open: { label: string; run: () => void } | null;
}) {
  const Icon = PR_AUDIT_ICON[audit.state];
  const look = cn(
    "inline-flex shrink-0 items-center gap-1 font-medium whitespace-nowrap",
    PR_AUDIT_TONE[audit.state],
  );
  const shown = (
    <>
      <Icon aria-hidden weight="bold" className="size-3" />
      {pullShown(audit)}
    </>
  );
  return open ? (
    <button
      type="button"
      title={open.label}
      onClick={open.run}
      className={cn(
        look,
        "cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-ring",
      )}
    >
      {shown}
    </button>
  ) : (
    <span className={look}>{shown}</span>
  );
}
