import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Phase, SessionSummary, Turn } from "@/features/agent/contract";
import { type BusyKind, useAgentStore } from "@/features/agent/store";
import { checkFolder, useGoneFolders } from "@/features/agent/store/folders";
import { gitStatus } from "@/lib/git/api";
import type { TurnMark } from "./scopes";
import { mergeSamePathEntries } from "./worktree-entries";

const LIVE_POLL_MS = 1500;
const IDLE_POLL_MS = 5000;

/** Windows can't delete a folder a git child is using, so nothing is read while one is
 *  about to go. A resume clears what is left of one before it builds it again. */
const LEAVING: ReadonlySet<BusyKind | undefined> = new Set<BusyKind>([
  "keep",
  "discard",
  "remove",
  "resume",
]);

export const useIsLeaving = (sessionId: string) =>
  useAgentStore((s) => LEAVING.has(s.busy[sessionId]));

/** How often a read against the working tree repeats. */
export const pollOf = (phase: Phase | undefined) =>
  phase === "idle" ? IDLE_POLL_MS : LIVE_POLL_MS;

const FIELDS = 6;

/** The engine logs a turn before the state it starts from, or a note when that couldn't be
 *  recorded. */
const isStartPending = ({ outcome, before, items }: Turn) =>
  !outcome &&
  !before &&
  !items.some((item) => item.type === "note" && item.code === "snapshotFailed");

/** The turns as the scopes need them. Streaming text changes none of these fields, so it
 *  redraws nothing here. Undefined until the session is open. */
export function useTurnMarks(sessionId: string): TurnMark[] | undefined {
  const flat = useAgentStore(
    useShallow((s) =>
      s.open[sessionId]?.turns.flatMap((turn) => [
        turn.id,
        turn.hidden,
        turn.outcome,
        turn.before,
        turn.checkpoint,
        isStartPending(turn),
      ]),
    ),
  );
  if (!flat) return undefined;
  return Array.from({ length: flat.length / FIELDS }, (_, i) => {
    const [id, hidden, outcome, before, checkpoint, startPending] = flat.slice(
      i * FIELDS,
      (i + 1) * FIELDS,
    );
    return {
      id,
      hidden,
      outcome,
      before,
      checkpoint,
      startPending,
    } as TurnMark;
  });
}

const PACE_STEP_MS = 250;

/** A read that takes longer than its interval would run all the time, so the next one
 *  waits at least twice as long as the last one took. */
export function useReadPace(base: number | false) {
  const [took, setTook] = useState(0);
  // Only a slow read counts, in steps: a new number each time would redraw the pane.
  const poll = base === false || took * 2 <= base ? base : took * 2;
  return { poll, setTook };
}

export function useTimedRead(
  reading: boolean,
  { setTook }: Pick<ReturnType<typeof useReadPace>, "setTook">,
) {
  const started = useRef<number | null>(null);
  useEffect(() => {
    if (reading) {
      started.current = performance.now();
      return;
    }
    if (started.current === null) return;
    const ms = performance.now() - started.current;
    started.current = null;
    setTook(Math.ceil(ms / PACE_STEP_MS) * PACE_STEP_MS);
  }, [reading, setTook]);
}

// ---------------------------------------------------------------- the folder

/** Whether a worktree's folder is missing. Asked while `probe` holds, then until the
 *  folder is back. */
export function useFolderGone(path: string, probe: boolean): boolean {
  const gone = useGoneFolders(({ paths }) => paths.has(path));
  useQuery({
    queryKey: ["agent-panel", "folder", path] as const,
    queryFn: () => checkFolder(path),
    enabled: path !== "" && (probe || gone),
    refetchInterval: gone ? IDLE_POLL_MS : false,
    refetchIntervalInBackground: false,
    retry: false,
    networkMode: "always",
  });
  return gone;
}

// ---------------------------------------------------------------- the status

export function useFolderStatus(
  dir: string,
  { enabled, base }: { enabled: boolean; base: number },
) {
  const pace = useReadPace(base);
  const status = useQuery({
    queryKey: ["agent-panel", "status", dir] as const,
    queryFn: () => gitStatus(dir),
    enabled,
    refetchInterval: pace.poll,
    refetchIntervalInBackground: false,
    networkMode: "always",
  });
  useTimedRead(status.isFetching, pace);
  return status;
}

type StatusRead = ReturnType<typeof useFolderStatus>;

/** The files with edits no commit holds, of a session at rest. Counted only from a read
 *  that started after the last thing that could commit them: an older one would offer
 *  edits that are in a commit by now. */
export function useUncommittedCount(
  status: StatusRead,
  { atRest, moment }: { atRest: boolean; moment: string },
): number {
  const [checked, setChecked] = useState<string | null>(null);
  const { refetch } = status;
  useEffect(() => {
    if (!atRest) return;
    let current = true;
    void refetch().then(({ isSuccess }) => {
      if (current) setChecked(isSuccess ? moment : null);
    });
    return () => {
      current = false;
    };
  }, [atRest, moment, refetch]);
  if (!atRest || checked !== moment || !status.data) return 0;
  return mergeSamePathEntries(status.data.entries).filter(
    (entry) => entry.unstaged || entry.staged,
  ).length;
}

/** Why comments can't be added in this session; null when they can. */
export function commentsOff({
  kept,
  heldElsewhere,
}: Pick<SessionSummary, "kept" | "heldElsewhere">): string | null {
  if (heldElsewhere) return "This session is open in another window.";
  return kept ? "Resume the session to comment on its changes." : null;
}
