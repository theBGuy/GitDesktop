import {
  ArrowBendUpLeftIcon,
  ArrowCounterClockwiseIcon,
  GitCommitIcon,
  GitForkIcon,
} from "@phosphor-icons/react";
import { useId } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { NO_COMMIT, useIsUnborn } from "@/features/agent/composer/no-commit";
import type { Turn } from "@/features/agent/contract";
import { addAnswer, answerOf, isInBox } from "@/features/agent/panel/ask-side";
import { useAgentStore } from "@/features/agent/store";
import { refusedWhy, turnFooter } from "@/features/agent/words/timeline";
import { formatUsd } from "@/lib/ai/cost";
import { formatDuration } from "@/lib/time";
import { useStepScope } from "./context";
import {
  editFromHere,
  forkIntoWorktree,
  forkNote,
  forkReadOnly,
} from "./rewind";

function footerText(turn: Turn): string {
  const { startedAt, endedAt, costUsd } = turn;
  return [
    turnFooter(turn),
    startedAt !== undefined &&
      endedAt !== undefined &&
      endedAt >= startedAt &&
      formatDuration(endedAt - startedAt),
    costUsd !== undefined && formatUsd(costUsd),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Held while the commit it would start from is being made, or isn't there. */
function ForkIntoWorktree({ turn }: { turn: Turn }) {
  const { sessionId, isCommitting } = useStepScope();
  const noteId = useId();
  const isWaiting = isCommitting && turn.checkpoint === undefined;
  const record = useAgentStore((s) => s.open[sessionId]?.record);
  const isUnborn = useIsUnborn(record?.repoPath ?? "");
  // A worktree has commits of its own to start from.
  const needsCommit = isUnborn && record?.workspace.mode !== "worktree";
  const files = useAgentStore((s) => {
    const session = s.open[sessionId];
    return session ? forkNote(session, turn.id) : "";
  });
  const why = (() => {
    if (isWaiting) return "This turn's changes are still being committed.";
    return needsCommit ? NO_COMMIT : null;
  })();
  const note = why ?? files;
  return (
    <DropdownMenuItem
      aria-label="Fork into a new worktree"
      aria-describedby={note ? noteId : undefined}
      disabled={why !== null}
      className={MENU_HELD_ROW_CLASS}
      onClick={() => void forkIntoWorktree(sessionId, turn.id)}
    >
      <span className="flex min-w-0 flex-col gap-0.5">
        Fork into a new worktree
        {note && (
          <span
            id={noteId}
            className="text-[11px] leading-4 wrap-anywhere opacity-80"
          >
            {note}
          </span>
        )}
      </span>
    </DropdownMenuItem>
  );
}

/** What a finished turn came to, and the ways to go on from it. */
export function TurnFooter({ turn }: { turn: Turn }) {
  const { asideOf } = useStepScope();
  const { error, checkpoint } = turn;
  const why = [...new Set([error, refusedWhy(turn)])].filter(Boolean);
  return (
    <div className="flex flex-col gap-1 text-[11px] leading-4 text-muted-foreground">
      {why.map((line) => (
        <p
          key={line}
          className="max-w-180 wrap-break-word whitespace-pre-wrap text-destructive"
        >
          {line}
        </p>
      ))}
      <div className="flex min-h-6 flex-wrap items-center gap-x-1">
        <span className="mr-1.5 flex items-center gap-1.5">
          {checkpoint?.type === "commit" && (
            <GitCommitIcon aria-hidden className="size-3 shrink-0" />
          )}
          {footerText(turn)}
        </span>
        {asideOf === undefined ? (
          <GoOn turn={turn} />
        ) : (
          <AddToChat turn={turn} parentId={asideOf} />
        )}
      </div>
    </div>
  );
}

function GoOn({ turn }: { turn: Turn }) {
  const { sessionId, rewindHold, forkHold } = useStepScope();
  const { id } = turn;
  return (
    <>
      <DisabledReasonButton
        size="xs"
        variant="ghost"
        className="text-[11px]"
        disabled={rewindHold !== null}
        reason={rewindHold}
        onClick={(e) => void editFromHere(sessionId, id, e.currentTarget)}
      >
        <ArrowCounterClockwiseIcon aria-hidden />
        Edit from here
      </DisabledReasonButton>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <DisabledReasonButton
              size="xs"
              variant="ghost"
              className="text-[11px]"
              disabled={forkHold !== null}
              reason={forkHold}
            />
          }
        >
          <GitForkIcon aria-hidden />
          Fork
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-auto min-w-52 max-w-80">
          <ForkIntoWorktree turn={turn} />
          <DropdownMenuItem onClick={() => void forkReadOnly(sessionId, id)}>
            Fork without editing
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

/** Brings an answer from beside a session into the box of that session. */
function AddToChat({ turn, parentId }: { turn: Turn; parentId: string }) {
  const { sessionId } = useStepScope();
  const chat = useAgentStore((s) => s.summaries[sessionId]);
  const isAdded = useAgentStore(({ drafts }) =>
    isInBox(drafts[parentId]?.context ?? [], turn, chat),
  );
  const hold = (() => {
    if (!answerOf(turn)) return "This turn has no answer to add.";
    return isAdded ? "This is in the session's message box already." : null;
  })();
  return (
    <DisabledReasonButton
      size="xs"
      variant="ghost"
      className="text-[11px]"
      disabled={hold !== null}
      reason={hold}
      onClick={() => addAnswer(parentId, turn, chat)}
    >
      <ArrowBendUpLeftIcon aria-hidden />
      Add to chat
    </DisabledReasonButton>
  );
}
