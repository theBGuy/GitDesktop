import {
  ChatCircleDotsIcon,
  ChatCircleIcon,
  CircleHalfIcon,
  type Icon,
  PushPinIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import { memo } from "react";
import { DiffStat } from "@/components/diff-stat";
import { useAgentNumber } from "@/features/agent/agentNumber";
import type { Changes, SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { askedBy, type SideNews } from "@/features/agent/store/side";
import { agentShown, sessionLabel } from "@/features/agent/words/copy";
import { goalNote, isNews } from "@/features/agent/words/goal";
import { rowStatus } from "@/features/agent/words/status";
import {
  rowTime,
  shortAgo,
  snoozedUntilText,
} from "@/features/agent/words/time";
import { clipTitle, clipTitleFromText } from "@/lib/clip-title";
import type { PrAudit } from "@/lib/pulls/audit";
import { cn } from "@/lib/utils";
import { pickFound } from "./pick";

/** The words at the right end of a row. They are the row's prop in place of the clock, so
 *  a tick redraws only the rows whose words changed. */
export function rowClock(
  summary: SessionSummary,
  now: number,
  askedSince?: number,
): string {
  const until = snoozedUntilText(summary.snoozedUntil, now);
  if (until) return until;
  const at = rowTime(summary, askedSince);
  return at === undefined ? "" : shortAgo(at, now);
}

function RowTime({
  summary,
  clock,
  askedSince,
  number,
}: {
  summary: SessionSummary;
  clock: string;
  askedSince: number | undefined;
  number: number | undefined;
}) {
  const at = clock.startsWith("until ")
    ? summary.snoozedUntil
    : rowTime(summary, askedSince);
  if (!clock || at === undefined) return null;
  const date = new Date(at);
  return (
    <time
      dateTime={date.toISOString()}
      title={[date.toLocaleString(), number && `#${number}`]
        .filter(Boolean)
        .join(", ")}
      className="ml-auto shrink-0 pl-1.5"
    >
      {clock}
    </time>
  );
}

function RowCounts({
  changes,
  active,
}: {
  changes: Changes | undefined;
  active: boolean;
}) {
  if (!changes) return null;
  return (
    <DiffStat
      added={changes.additions}
      deleted={changes.deletions}
      // Its colors fall below 4.5:1 on the accent; the signs carry the meaning.
      className={active ? "[&>span]:text-inherit" : undefined}
    />
  );
}

const SIDE_NEWS: Record<SideNews, { icon: Icon; tone: string; words: string }> =
  {
    needsYou: {
      icon: ChatCircleDotsIcon,
      tone: "text-warning",
      words: "A side chat needs you",
    },
    answered: {
      icon: ChatCircleIcon,
      tone: "text-primary",
      words: "A side chat has a new answer",
    },
  };

function SideMark({ news }: { news: SideNews }) {
  const { icon: MarkIcon, tone, words } = SIDE_NEWS[news];
  return (
    <span title={words} className="shrink-0">
      <MarkIcon aria-hidden weight="fill" className={cn("size-3", tone)} />
      <span className="sr-only">{words}</span>
    </span>
  );
}

/** One session in the list. Memoized: an event of one session leaves the others alone. */
export const SessionRow = memo(function SessionRow({
  summary,
  clock,
  audit,
  side,
  asked,
  askedSince,
  foundId,
  foundIn,
  active,
  tabStop,
}: {
  summary: SessionSummary;
  /** `rowClock`'s words. */
  clock: string;
  audit: PrAudit | undefined;
  /** What its side chats, which have no rows, have to say. */
  side: SideNews | null;
  /** An agent it asked that waits for the user, by name. */
  asked: string | null;
  /** When that one began to. */
  askedSince?: number;
  /** The conversation beside it that the search found, not this one, and where that is. */
  foundId?: string;
  foundIn?: string;
  active: boolean;
  tabStop: boolean;
}) {
  const { id, links, groupId, pinned, changes } = summary;
  const goal = goalNote(summary);
  const unread = isNews(summary);
  const busy = useAgentStore((s) => s.busy[id]);
  const request = useAgentStore((s) =>
    s.open[id]?.requests.find(({ type }) => type === "approval"),
  );
  const number = useAgentNumber(id);
  const status = rowStatus(summary, { busy, request, audit, asked });
  const { icon: StatusIcon } = status;
  const label = sessionLabel(summary);
  const origin = (() => {
    if (askedBy(summary) !== null) return "Asked by another agent";
    return links.some(({ type }) => type === "sideOf") && "Side chat";
  })();
  return (
    <button
      type="button"
      data-row={id}
      aria-current={active ? "true" : undefined}
      tabIndex={tabStop ? 0 : -1}
      onClick={() => pickFound(id, foundId)}
      className={cn(
        // Rows out of view aren't laid out; every row has this height.
        "relative flex w-full gap-2 px-2.5 py-1.75 text-left text-xs outline-none [contain-intrinsic-height:auto_33px] [content-visibility:auto] focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
        active ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
      )}
    >
      <StatusIcon
        aria-hidden
        weight={status.weight}
        className={cn(
          "mt-px size-3.5 shrink-0",
          status.tone,
          status.spin && "animate-spin motion-reduce:animate-none",
        )}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="flex items-center gap-1.5">
          <span
            dir="auto"
            // The number stands on the time, and here in a row without one.
            title={!clock && number ? `${label}, #${number}` : undefined}
            onMouseEnter={!clock && number ? undefined : clipTitle(label)}
            className="min-w-0 flex-1 truncate font-medium"
          >
            {label}
          </span>
          {pinned && (
            <>
              <PushPinIcon
                aria-hidden
                className="size-3 shrink-0 text-muted-foreground"
              />
              <span className="sr-only">Pinned</span>
            </>
          )}
          {side && <SideMark news={side} />}
          {unread && (
            <>
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full bg-primary"
              />
              <span className="sr-only">Unread</span>
            </>
          )}
        </span>
        <span
          className={cn(
            "flex items-center gap-1.5 text-[11px] leading-4",
            active ? "text-accent-foreground/80" : "text-muted-foreground",
          )}
        >
          {groupId !== undefined && (
            <>
              <UsersThreeIcon aria-hidden className="size-3 shrink-0" />
              <span className="sr-only">
                One of several agents on this task
              </span>
            </>
          )}
          <span onMouseEnter={clipTitleFromText} className="min-w-0 truncate">
            {[foundIn, agentShown(summary), origin, goal, status.note]
              .filter(Boolean)
              .join(" · ")}
          </span>
          {/* The half circle is the one state whose words count files. */}
          <RowCounts
            changes={StatusIcon === CircleHalfIcon ? changes : undefined}
            active={active}
          />
          <RowTime
            summary={summary}
            clock={clock}
            askedSince={askedSince}
            number={number}
          />
        </span>
      </span>
    </button>
  );
});
