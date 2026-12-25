import { ArrowCounterClockwiseIcon, XIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  useAnyLocalPrUpdateStarting,
  useDismissOplog,
  useOplogCheck,
} from "@/lib/git/queries";
import { openPendingUpdate } from "@/lib/pulls/local";
import { useLocalPrs } from "@/lib/pulls/queries";
import { toastError } from "@/lib/toast";
import { OperationHistoryDialog } from "./OperationHistoryDialog";
import { StashesDialog } from "./StashesDialog";

/**
 * A calm, inform-only recovery line shown when GitDesktop's operation journal
 * finds that a risky compound op was interrupted (e.g. by a crash or restart).
 * It attributes WHAT was interrupted and WHERE the repo was before it started;
 * it never resets or continues anything — the git-native Continue/Abort live in
 * ConflictBanner (in the Changes panel) when the op is mid-flight. Renders as a
 * full-width bar at the top of the repo view, or nothing when no op was interrupted.
 */
export function OpRecoveryBanner({ repoPath }: { repoPath: string }) {
  const check = useOplogCheck(repoPath);
  const dismiss = useDismissOplog(repoPath);
  const localPrs = useLocalPrs(repoPath);
  const updateStarting = useAnyLocalPrUpdateStarting();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [recoverOpen, setRecoverOpen] = useState(false);

  // An entry whose local PR still records it as paused work (an into-base merge's
  // `pendingMerge`, an open PR's unfinished update) is that PR's to finish or
  // discard, never reported here as interrupted.
  const guidedOpIds = new Set(
    (localPrs.data ?? [])
      .flatMap((p) => [p.pendingMerge?.opId, openPendingUpdate(p)?.opId])
      .filter((id): id is string => Boolean(id)),
  );
  // A start in flight journals its entry as pending before any record names it, so
  // its own kind can't be judged interrupted until no start is running. Nor can either
  // kind until the local PRs are read, since Dismiss would end a PR's own entry.
  const recordsUnknown = localPrs.data === undefined;
  const op = check.data?.find(
    (o) =>
      !guidedOpIds.has(o.id) &&
      !(recordsUnknown && o.op === "merge_local_pr") &&
      !((recordsUnknown || updateStarting) && o.op === "update_local_pr_head"),
  );
  if (!op) return null;

  const sha7 = op.originalSha ? op.originalSha.slice(0, 7) : "";
  // A detached start is recorded as the string "HEAD"; show it as "detached HEAD".
  const refLabel =
    op.originalRef && op.originalRef !== "HEAD"
      ? op.originalRef
      : "detached HEAD";

  return (
    // Full-width single line: the interrupted op + where the repo was, then the
    // recovery actions. Inform-only — no reset/continue (those live in ConflictBanner
    // in the Changes panel when the op is mid-flight).
    <div className="flex items-center justify-between gap-x-3 border-b px-3 py-1.5 text-xs">
      <span className="flex min-w-0 items-center gap-1.5">
        <ArrowCounterClockwiseIcon className="size-3.5 shrink-0 text-warning" />
        <span
          className="min-w-0 truncate"
          title={`Interrupted: ${op.label} · was on ${refLabel}${sha7 ? ` @ ${sha7}` : ""}`}
        >
          <span className="text-warning">Interrupted: {op.label}</span>
          <span className="text-muted-foreground">
            {" · "}was on {refLabel}
            {sha7 ? ` @ ${sha7}` : ""}
          </span>
        </span>
      </span>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button variant="ghost" size="xs" onClick={() => setHistoryOpen(true)}>
          History
        </Button>
        <Button variant="ghost" size="xs" onClick={() => setRecoverOpen(true)}>
          Recover…
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Dismiss"
          disabled={dismiss.isPending}
          onClick={() => void dismiss.mutateAsync(op.id).catch(toastError)}
        >
          {dismiss.isPending ? <Spinner /> : <XIcon />}
        </Button>
      </div>

      <OperationHistoryDialog
        repoPath={repoPath}
        open={historyOpen}
        onOpenChange={setHistoryOpen}
      />
      <StashesDialog
        repoPath={repoPath}
        open={recoverOpen}
        onOpenChange={setRecoverOpen}
        initialView="recoverable"
      />
    </div>
  );
}
