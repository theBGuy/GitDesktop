import { ClockIcon } from "@phosphor-icons/react";
import { useRelativeNow } from "@/components/relative-time";
import { useAgentStore } from "@/features/agent/store";
import { showSchedules, useSchedules } from "@/features/agent/store/schedules";
import {
  SCHEDULES_UNREADABLE,
  scheduleCount,
} from "@/features/agent/words/schedule";
import { useSettings } from "@/lib/settings/queries";
import { settingsDoubt } from "@/lib/settings/trust";

/** The way to the repository's schedules, under the list, where it moves no row. */
export function ScheduleLine({ repoPath }: { repoPath: string }) {
  const schedules = useSchedules(repoPath);
  const isUnreadable = useAgentStore((s) => s.schedulesUnreadable);
  const doubt = settingsDoubt(useSettings().data);
  const now = useRelativeNow();
  if (!isUnreadable && schedules.length === 0) return null;
  return (
    <button
      type="button"
      onClick={() => showSchedules(repoPath)}
      className="flex shrink-0 items-start gap-2 border-t px-3 py-2 text-left text-[11px] leading-4 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <ClockIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
      {isUnreadable
        ? SCHEDULES_UNREADABLE
        : scheduleCount(schedules, now, doubt)}
    </button>
  );
}
