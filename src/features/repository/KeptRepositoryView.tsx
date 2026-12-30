import {
  type Query,
  type QueryClient,
  QueryObserver,
  useQueryClient,
} from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import { type AppView, useUiStore } from "@/lib/stores/ui";
import { RepositoryView } from "./RepositoryView";
import { RepositoryWatchers } from "./RepositoryWatchers";
import { ScreenPanel } from "./ScreenPanel";

/** One mounted repository screen: `key` names the instance, `visit` the repository
 *  visit (`repoVisit`) it last showed, and `stay` counts its returns from under the
 *  user guide. */
export interface KeptScreen {
  key: number;
  visit: number;
  stay: number;
  shown: boolean;
}

/** The screen to mount after a move to `view`, or null for none. The same object comes
 *  back when nothing changed. */
export function nextKeptScreen(
  prev: KeptScreen | null,
  view: AppView,
  visit: number,
): KeptScreen | null {
  if (view === "repo") {
    // A hidden screen renders no switch, so on another visit it would come back for one
    // commit as the repository the user left, and run that one's effects.
    if (prev === null || (!prev.shown && prev.visit !== visit))
      return { key: visit, visit, stay: 0, shown: true };
    if (!prev.shown) return { ...prev, stay: prev.stay + 1, shown: true };
    return prev.visit === visit ? prev : { ...prev, visit };
  }
  if (view !== "help" || prev === null || prev.visit !== visit) return null;
  return prev.shown ? { ...prev, shown: false } : prev;
}

/** Whether a read is held. Any read on screen may be the open tab's, whatever its key
 *  (a session's worktree is another folder), so the hold takes them all. Not one
 *  without data: a failed one is normally asked again on the return, held or not, and
 *  the view has to keep its text through that (`useFeedLatch`), while a `forge-status`
 *  held in its error never would be. Nor one that asks to go with its last reader
 *  (`gcTime: 0`), nor the pull request poll, whose old snapshot would prime into a
 *  burst of alerts. */
const isHeldRead = (query: Query) =>
  query.getObserversCount() > 0 &&
  query.state.data !== undefined &&
  query.gcTime !== 0 &&
  !(query.queryKey[0] === "repo" && query.queryKey[2] === "pr-poll");

/** Sets how long `read` stays in the cache once nobody observes it. Options can only raise
 *  that time, and a clean-up already scheduled keeps the old one, so a read nobody observes
 *  now is joined and left once, which schedules it anew. */
function setKeepTime(queryClient: QueryClient, read: Query, gcTime: number) {
  read.gcTime = gcTime;
  // A running fetch schedules the clean-up itself when it ends.
  if (read.getObserversCount() > 0 || read.state.fetchStatus !== "idle") return;
  // Removed meanwhile: an observer would add it again, empty.
  if (queryClient.getQueryCache().get(read.queryHash) !== read) return;
  const leave = new QueryObserver(queryClient, {
    ...read.options,
    queryKey: read.queryKey,
    enabled: false,
  }).subscribe(() => undefined);
  leave();
}

/** Keeps what the covered screen had loaded for as long as the guide stays open. A read
 *  nobody observes leaves the cache after its gcTime (5 minutes unless it says more), and
 *  a view that finds its read gone starts over on its loading frame, dropping the text
 *  typed below it. Only that clean-up is put off, so the reads otherwise behave as after an
 *  unmount: an observer held on each would refuse the refetches an unobserved read takes. */
function HeldReads() {
  const queryClient = useQueryClient();
  // Taken in the render that covers the screen, before its own observers let go.
  const [reads] = useState(() =>
    queryClient
      .getQueryCache()
      .findAll({ predicate: isHeldRead })
      .map((read) => ({ read, gcTime: read.gcTime })),
  );
  // A layout effect, which runs before those observers go and start the clean-up timer.
  useLayoutEffect(() => {
    for (const { read } of reads)
      setKeepTime(queryClient, read, Number.POSITIVE_INFINITY);
    return () => {
      // Its options say what a reader that joined meanwhile asked for.
      for (const { read, gcTime } of reads)
        setKeepTime(
          queryClient,
          read,
          Math.max(gcTime, read.options.gcTime ?? 0),
        );
    };
  }, [queryClient, reads]);
  return null;
}

/**
 * The repository screen, hidden instead of unmounted while the user guide covers it, so
 * a half-written comment in the open tab is still there on the way back, however long
 * the read. A hide runs every effect cleanup, as an unmount does, but keeps state; the
 * header, where no comment is written, starts over on the return. Any other screen, and
 * a return to another repository visit, unmounts it all.
 */
export function KeptRepositoryView() {
  const view = useUiStore((s) => s.view);
  const visit = useUiStore((s) => s.repoVisit);
  const [kept, setKept] = useState<KeptScreen | null>(null);
  const screen = nextKeptScreen(kept, view, visit);
  if (screen !== kept) setKept(screen);
  if (screen === null) return null;
  return (
    <>
      <ScreenPanel key={screen.key} active={screen.shown}>
        <RepositoryView stay={screen.stay} />
      </ScreenPanel>
      {screen.shown ? <RepositoryWatchers /> : <HeldReads />}
    </>
  );
}
