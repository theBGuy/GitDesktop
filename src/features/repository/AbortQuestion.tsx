import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, type RefObject, useEffect, useState } from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import {
  type RunningRepoOp,
  repoKeys,
  useOpAbortLosses,
} from "@/lib/git/queries";
import type { OpAbortLosses, RepoOp } from "@/lib/git/types";
import { abortLossesCopy } from "./conflict-confirms";

const CHECKING = "Checking for other changes…";
/** The read takes 190 to 640 ms, measured with 16 and with 100,000 files. Shown sooner,
 *  the line would come and go within a few frames and move the dialog twice. */
const CHECKING_AFTER_MS = 700;

/** The names drawn at first, and added at each scroll near the end. An abort can take
 *  thousands of files, and drawing them all at once would hold up the dialog. */
const ROWS_PER_STEP = 500;

const UNKNOWN: OpAbortLosses = { paths: null, keep: "nothing" };

/** Mounted only while the read runs, so every wait starts its own clock. */
function CheckingLine() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), CHECKING_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  return late ? <p className="mt-4 text-muted-foreground">{CHECKING}</p> : null;
}

function LostFiles({ paths }: { paths: string[] }) {
  const [drawn, setDrawn] = useState(ROWS_PER_STEP);
  const more = paths.length - drawn;
  return (
    <div
      role="group"
      aria-label="Files that lose changes"
      // A tab stop, so keyboard users can scroll a box with no controls.
      tabIndex={0}
      onScroll={(e) => {
        const { scrollHeight, scrollTop, clientHeight } = e.currentTarget;
        // Within one more box height of the end.
        if (more > 0 && scrollHeight - scrollTop <= 2 * clientHeight)
          setDrawn(drawn + ROWS_PER_STEP);
      }}
      className="relative mt-1.5 max-h-33 overflow-y-auto border px-2 py-1.5 font-mono text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <ul>
        {paths.slice(0, drawn).map((path) => (
          <li key={path}>
            <PathText path={path} />
          </li>
        ))}
        {more > 0 ? (
          <li className="text-muted-foreground">and {more} more</li>
        ) : null}
      </ul>
    </div>
  );
}

/** The inside of the banner's Abort dialog. Mounted only while the popup is, so every
 *  opening reads afresh which other edits would go; until then Abort is held. */
export function AbortQuestion({
  repoPath,
  op,
  isOpen,
  children,
  running,
  busyReason,
  keepGoingRef,
  onKeepGoing,
  onAbort,
}: {
  repoPath: string;
  op: RepoOp;
  /** False while the popup plays its exit, when nothing should be read any more. */
  isOpen: boolean;
  /** The dialog's header. */
  children: ReactNode;
  running: RunningRepoOp | null;
  /** Why Abort is held while `running`. */
  busyReason: string;
  /** The dialog's initial focus. */
  keepGoingRef: RefObject<HTMLButtonElement | null>;
  onKeepGoing: () => void;
  /** Gets every name of the answer on screen, drawn yet or not, and null where the question
   *  says that it couldn't check. The cache can already hold an answer that no render has
   *  shown. */
  onAbort: (shown: string[] | null) => void;
}) {
  const busy = running !== null;
  const read = useOpAbortLosses(repoPath, op, isOpen && !busy);
  const queryClient = useQueryClient();
  // An answer that lands during the exit would change the question as it fades.
  useEffect(() => {
    if (isOpen) return;
    void queryClient.cancelQueries({
      queryKey: repoKeys.opAbortLosses(repoPath, op),
    });
  }, [isOpen, queryClient, repoPath, op]);
  // A later refresh neither holds the button again nor keeps names it couldn't confirm.
  const answered = read.isFetched;
  const losses = (read.isError ? undefined : read.data) ?? UNKNOWN;
  const copy = answered ? abortLossesCopy(op, losses) : null;

  return (
    <>
      <div>
        {children}
        <div role="status">
          {answered || busy ? null : <CheckingLine />}
          {copy ? (
            // A screen reader hears a new node, and other names can come in the same words.
            <p key={JSON.stringify(losses.paths)} className="mt-4 font-medium">
              {copy.lead}
            </p>
          ) : null}
        </div>
        {copy && losses.paths ? <LostFiles paths={losses.paths} /> : null}
        {copy?.keep ? (
          <p className="mt-1.5 text-muted-foreground">{copy.keep}</p>
        ) : null}
      </div>
      <DialogFooter>
        <Button ref={keepGoingRef} variant="outline" onClick={onKeepGoing}>
          Keep going
        </Button>
        <DisabledReasonButton
          variant="destructive"
          wrapperClassName="max-sm:flex-col"
          disabled={busy || !answered}
          reason={busy ? busyReason : CHECKING}
          // New names can free the button under the press that brought them: neither its
          // second click nor its held Enter has read them.
          onKeyDown={ignoreHeldEnter}
          onClick={(e) => {
            if (e.detail < 2) onAbort(losses.paths);
          }}
        >
          {running === "abort" && <Spinner data-icon="inline-start" />}
          Abort {op}
        </DisabledReasonButton>
      </DialogFooter>
    </>
  );
}
