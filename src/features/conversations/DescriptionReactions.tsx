import { Skeleton } from "@/components/ui/skeleton";
import type { IssueReactions } from "@/lib/git/types";
import { cn } from "@/lib/utils";
import { DegradedListNotice } from "./ConversationListPanel";
import { ReactionBar } from "./ReactionBar";
import { sectionReadNotice } from "./remote-section-state";

/** What the reaction buttons read off a conversation's reactions query. */
interface ReactionsRead {
  data: IssueReactions | undefined;
  isError: boolean;
  isPaused: boolean;
  isFetching: boolean;
  refetch: () => unknown;
}

/** What a read with nothing loaded says about itself: a failure, a wait for a
 *  connection, or null while it loads. */
function unreadNotice(read: ReactionsRead) {
  return sectionReadNotice({
    noun: "reactions",
    loadFailed: "Couldn't load reactions.",
    rowCount: undefined,
    isError: read.isError,
    isPaused: read.isPaused,
    isFetching: read.isFetching,
  });
}

/** Why every reaction button of a conversation waits, or null once its reactions
 *  have loaded. Without them a reaction the viewer gave looks ungiven, so a press
 *  would add it again where it should take it back. */
export function reactionsWaitReason(read: ReactionsRead): string | null {
  if (read.data !== undefined) return null;
  return unreadNotice(read)?.message ?? "Loading reactions…";
}

/** A description's reactions: a placeholder of the bar's height until the read
 *  answers, then the bar. A read that couldn't load says so beside the button it
 *  holds, on the bar's own row: that line, its Retry and the placeholder share one
 *  height wherever the line fits the width. */
export function DescriptionReactions({
  read,
  onToggle,
  disabled = false,
  reason,
  held,
}: {
  read: ReactionsRead;
  onToggle: (content: string, active: boolean) => void;
  /** Holds the buttons for the caller's own `reason`, which outranks the read's. */
  disabled?: boolean;
  reason?: string | null;
  /** {@link ReactionBar}'s `held`. */
  held?: boolean;
}) {
  const waitReason = reactionsWaitReason(read);
  const notice = waitReason === null ? null : unreadNotice(read);
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-1.5",
        // Beside a discussion's upvote button the line wraps in the room left.
        notice !== null && "min-w-0 flex-1",
      )}
    >
      {waitReason !== null && notice === null ? (
        <div aria-hidden className="flex h-6 items-center">
          <Skeleton className="h-5 w-12" />
        </div>
      ) : (
        <ReactionBar
          reactions={read.data?.body ?? []}
          disabled={disabled || waitReason !== null}
          reason={reason ?? waitReason}
          held={held}
          onToggle={onToggle}
        />
      )}
      <DegradedListNotice
        noun="reactions"
        degraded={notice !== null}
        message={notice?.message}
        retryLabel={notice?.retryLabel}
        onRetry={notice?.retry ? () => void read.refetch() : undefined}
        className="min-w-0 flex-1 px-0 pb-0"
      />
    </div>
  );
}
