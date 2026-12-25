import {
  canSettle,
  groupOf,
  isSnoozed,
  needsUser,
  useAgentStore,
  useTidyDays,
} from "@/features/agent/store";
import { configure, markUnread } from "@/features/agent/store/actions";
import { useAskedName } from "@/features/agent/store/use-asked";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";

/** The row menu's own items for the open session, each live while the menu offers it. */
export function useRowHotkeys(now: number) {
  const summary = useAgentStore((s) =>
    s.activeId === null ? undefined : s.summaries[s.activeId],
  );
  const daysOf = useTidyDays();
  const free = summary !== undefined && !summary.heldElsewhere;
  const working = free && !summary.kept;
  const id = summary?.id ?? "";
  const askedWaits = useAskedName(id) !== null;
  useHotkeyAction(
    "agent-pin-session",
    () => void configure(id, { pinned: !summary?.pinned }),
    free,
  );
  useHotkeyAction(
    "agent-snooze-session",
    () => void configure(id, { snoozedUntil: 0 }),
    working &&
      !isSnoozed(summary, now, askedWaits) &&
      !needsUser(summary, askedWaits),
  );
  useHotkeyAction(
    "agent-settle-session",
    () => void configure(id, { settledAt: Date.now() }),
    free &&
      canSettle(
        summary,
        groupOf(summary, now, daysOf(summary), askedWaits),
        askedWaits,
      ),
  );
  useHotkeyAction(
    "agent-mark-unread",
    () => void markUnread(id),
    working && !summary.unread,
  );
}
