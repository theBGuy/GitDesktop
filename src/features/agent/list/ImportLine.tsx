import { CircleNotchIcon } from "@phosphor-icons/react";
import type { ImportStore } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import type { ImportState } from "@/features/agent/store/types";

const STORE_NAME: Record<ImportStore, string> = {
  delegate: "agent sessions",
  plan: "plans",
  research: "research",
  unknown: "sessions",
};

const AGAIN = "GitDesktop tries again at the next start.";

/** What couldn't be brought over; null when everything was. */
export function importProblem({
  stopped,
  failed,
  unreadable,
}: ImportState): string | null {
  const lines: string[] = [];
  if (stopped) lines.push("Older sessions couldn't be brought over.");
  if (unreadable.length > 0) {
    const names = [...new Set(unreadable.map((store) => STORE_NAME[store]))];
    lines.push(`Older ${names.join(" and ")} couldn't be read.`);
  }
  if (failed > 0)
    lines.push(
      failed === 1
        ? "1 older session couldn't be brought over."
        : `${failed} older sessions couldn't be brought over.`,
    );
  return lines.length > 0 ? [...lines, AGAIN].join(" ") : null;
}

/** Under the list, where it moves no row when it comes and goes. */
export function ImportLine() {
  const state = useAgentStore((s) => s.importState);
  const problem = state && !state.running ? importProblem(state) : null;
  const isShown = !!state?.running || problem !== null;
  return (
    <div
      role="status"
      className={
        isShown
          ? "flex shrink-0 items-start gap-2 border-t px-3 py-2 text-[11px] leading-4 text-muted-foreground"
          : "sr-only"
      }
    >
      {state?.running ? (
        <>
          <CircleNotchIcon
            aria-hidden
            weight="bold"
            className="mt-0.5 size-3 shrink-0 animate-spin text-primary motion-reduce:animate-none"
          />
          Bringing over older sessions…
        </>
      ) : (
        problem
      )}
    </div>
  );
}
