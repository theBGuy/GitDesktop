import { useNeedsYouCount } from "@/features/agent/store";
import { useAgentsShown } from "@/features/agent/store/app-watch";

/** How many sessions of the repository wait for the user; 0 while the AI features are
 *  hidden or the settings are still loading. */
export function useNeedsYou(repoPath: string): number {
  const count = useNeedsYouCount(repoPath);
  return useAgentsShown() ? count : 0;
}

/** The mark of the control that leads to the Agent tab; its name says the count
 *  (`needsYouLabel`). */
export function NeedsYouBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span
      aria-hidden
      className="inline-flex h-3.5 min-w-3.5 shrink-0 items-center justify-center bg-warning px-0.5 text-[10px] font-bold text-background tabular-nums"
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}
