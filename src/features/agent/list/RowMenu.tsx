import type { ComponentProps } from "react";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import type { SessionSummary } from "@/features/agent/contract";
import {
  canSettle,
  canStop,
  discardReason,
  endHold,
  endReason,
  groupOf,
  heldFor,
  isReaderHold,
  isSnoozed,
  needsUser,
  useAgentStore,
  useTidyDays,
} from "@/features/agent/store";
import {
  configure,
  discard,
  markRead,
  markUnread,
  remove,
  resume,
  stop,
} from "@/features/agent/store/actions";
import { useIsFolderGone } from "@/features/agent/store/folders";
import { useAskedName } from "@/features/agent/store/use-asked";
import { useCutOff } from "@/features/agent/store/use-cut-off";
import { type Keeping, useKeep } from "@/features/agent/store/use-keep";
import { rowStatus } from "@/features/agent/words/status";
import { END_HOLD_REASON, endHoldText } from "@/features/agent/words/timeline";
import { pickFound } from "./pick";

const HOUR = 3_600_000;
const MONDAY = 1;

/** 9:00 local time, `days` calendar days from `now`. */
function morningIn(days: number, now: number): number {
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  return date.setHours(9, 0, 0, 0);
}

const daysToMonday = (now: number) =>
  (MONDAY - new Date(now).getDay() + 7) % 7 || 7;

/** A menu item that stays listed while it can't be used, with the reason in its label. "" = no
 *  reason, for a moment only. */
function Item({
  held,
  children,
  ...props
}: Omit<ComponentProps<typeof ContextMenuItem>, "disabled" | "className"> & {
  held?: string;
}) {
  return (
    <ContextMenuItem
      {...props}
      disabled={held !== undefined}
      className={MENU_HELD_ROW_CLASS}
    >
      <span>
        {children}
        {held && ` (${held})`}
      </span>
    </ContextMenuItem>
  );
}

function SnoozeMenu({
  summary,
  askedWaits,
  held,
  now,
}: {
  summary: SessionSummary;
  askedWaits: boolean;
  held?: string;
  now: number;
}) {
  const snooze = (until: (now: number) => number) => () =>
    void configure(summary.id, { snoozedUntil: until(Date.now()) });
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger
        disabled={held !== undefined}
        className={`${MENU_HELD_ROW_CLASS} data-disabled:opacity-50`}
      >
        Snooze{held && ` (${held})`}
      </ContextMenuSubTrigger>
      <ContextMenuSubContent>
        <Item onClick={snooze((at) => at + HOUR)}>For 1 hour</Item>
        <Item onClick={snooze((at) => morningIn(1, at))}>Until tomorrow</Item>
        {daysToMonday(now) > 1 && (
          <Item onClick={snooze((at) => morningIn(daysToMonday(at), at))}>
            Until Monday
          </Item>
        )}
        <Item
          held={needsUser(summary, askedWaits) ? "it needs you now" : undefined}
          onClick={snooze(() => 0)}
        >
          Until it needs you
        </Item>
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

/** Held while git counts, so that no press gets there before the choice does. */
function KeepItems({
  keeping: { choices, isWorthIt, isCounting },
  ending,
  waitClosed,
}: {
  keeping: Keeping;
  ending?: string;
  waitClosed: () => Promise<void>;
}) {
  const counting = isCounting ? "" : undefined;
  const held = ending ?? counting ?? (isWorthIt ? undefined : "no changes yet");
  return choices.map(({ way, label, run }) => (
    <Item key={way} held={held} onClick={() => void waitClosed().then(run)}>
      {label}
    </Item>
  ));
}

/** What can be done to one session from the list. */
export function RowMenuItems({
  summary,
  foundId,
  now,
  waitClosed,
}: {
  summary: SessionSummary;
  /** The conversation beside it that the search found, as a click on the row takes it. */
  foundId?: string;
  /** When the menu opened: an item never turns into its opposite under the pointer. */
  now: number;
  /** Resolves once the menu gave focus back, so a prompt that opens keeps its own. */
  waitClosed: () => Promise<void>;
}) {
  const { id, kept, pinned, unread, workspace } = summary;
  const busy = useAgentStore((s) => s.busy[id]);
  const daysOf = useTidyDays();
  const askedWaits = useAskedName(id) !== null;
  const group = groupOf(summary, now, daysOf(summary), askedWaits);
  const snoozed = isSnoozed(summary, now, askedWaits);
  const elsewhere = summary.heldElsewhere
    ? END_HOLD_REASON.elsewhere.short
    : undefined;
  const cutOff = useCutOff(id);
  const taken =
    elsewhere ??
    (busy || cutOff?.isRunning
      ? rowStatus(summary, { busy }).note.toLowerCase()
      : undefined);
  const hold = useAgentStore((s) => endHold(s, id));
  const reason = useAgentStore((s) => endReason(s, id));
  const discards = useAgentStore((s) => discardReason(s, id));
  const busyOne = useAgentStore((s) => heldFor(s, id, endReason(s, id)));
  const needer = useAgentStore((s) => heldFor(s, id, discardReason(s, id)));
  const isGone = useIsFolderGone(id);
  const keeping = useKeep(summary);
  const isCutOff = cutOff !== null;
  const ending =
    taken ?? (reason ? endHoldText(reason, busyOne).short : undefined);
  // Put there by the user or by its age; what has no news stays there anyway.
  const canLeaveEarlier =
    group === "earlier" &&
    groupOf({ ...summary, settledAt: 0 }, now) !== "earlier";
  return (
    <>
      <Item onClick={() => pickFound(id, foundId)}>Open</Item>
      {canStop(summary) && (
        <Item held={taken} onClick={() => void stop(id)}>
          Stop
        </Item>
      )}
      <ContextMenuSeparator />
      {!kept && workspace.mode === "worktree" && (
        <KeepItems keeping={keeping} ending={ending} waitClosed={waitClosed} />
      )}
      {(kept || isCutOff || isGone) && (
        <Item
          // Whoever only reads in the folder is in nobody's way.
          held={isReaderHold(hold) ? taken : ending}
          onClick={() => void resume(id)}
        >
          Resume
        </Item>
      )}
      <Item
        held={elsewhere}
        onClick={() => void configure(id, { pinned: !pinned })}
      >
        {pinned ? "Unpin" : "Pin"}
      </Item>
      {snoozed && !kept && (
        <Item
          held={elsewhere}
          // Its age counts from here. The list's own time: a later one is still a snooze.
          onClick={() => void configure(id, { snoozedUntil: now })}
        >
          Stop snoozing
        </Item>
      )}
      {!snoozed && !kept && (
        <SnoozeMenu
          summary={summary}
          askedWaits={askedWaits}
          held={elsewhere}
          now={now}
        />
      )}
      {canSettle(summary, group, askedWaits) && (
        <Item
          held={elsewhere}
          onClick={() => void configure(id, { settledAt: Date.now() })}
        >
          Move to Earlier
        </Item>
      )}
      {canLeaveEarlier && (
        <Item
          held={elsewhere}
          onClick={() => void configure(id, { settledAt: 0 })}
        >
          Move out of Earlier
        </Item>
      )}
      {!kept && (
        <Item
          held={elsewhere}
          onClick={() => void (unread ? markRead(id) : markUnread(id))}
        >
          {unread ? "Mark as read" : "Mark as unread"}
        </Item>
      )}
      <ContextMenuSeparator />
      <Item
        variant="destructive"
        held={
          taken ?? (discards ? endHoldText(discards, needer).short : undefined)
        }
        onClick={() =>
          void waitClosed().then(() => (kept ? remove(id) : discard(id)))
        }
      >
        {kept ? "Delete…" : "Discard…"}
      </Item>
    </>
  );
}
