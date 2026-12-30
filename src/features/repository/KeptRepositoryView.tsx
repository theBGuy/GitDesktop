import {
  type Query,
  QueryObserver,
  useQueryClient,
} from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import { type AppView, useUiStore } from "@/lib/stores/ui";
import { RepositoryView } from "./RepositoryView";
import { RepositoryWatchers } from "./RepositoryWatchers";
import { TabPanel } from "./TabPanel";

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

/** Whether the covered screen's read is held. Not one without data: the screen shows no
 *  text over it, and an errored `forge-status` would never be asked again. Nor one that
 *  asks to go with its last reader (`gcTime: 0`), nor the pull request poll, whose old
 *  snapshot would prime into a burst of alerts. */
const isHeldRead = (query: Query) =>
  query.getObserversCount() > 0 &&
  query.state.data !== undefined &&
  query.gcTime !== 0 &&
  query.queryKey[2] !== "pr-poll";

/** Keeps what the covered screen had loaded for as long as the guide stays open. A read
 *  nobody observes leaves the cache after its gcTime (5 minutes unless it says more), and
 *  a view that finds its read gone starts over on its loading frame, dropping the text
 *  typed below it. Fetches nothing: every hold is disabled. So `refetchQueries` skips a
 *  held read, also with `type: "all"`; one marked stale meanwhile is read on the return. */
function HeldReads() {
  const queryClient = useQueryClient();
  // Taken in the render that covers the screen, before its own observers let go.
  const [reads] = useState(() =>
    queryClient.getQueryCache().findAll({ predicate: isHeldRead }),
  );
  useLayoutEffect(() => {
    const drops = reads.map((read) =>
      new QueryObserver(queryClient, {
        ...read.options,
        queryKey: read.queryKey,
        enabled: false,
      }).subscribe(() => undefined),
    );
    return () => {
      for (const drop of drops) drop();
    };
  }, [queryClient, reads]);
  return null;
}

/**
 * The repository screen, hidden instead of unmounted while the user guide covers it, so
 * a half-written comment in the open tab is still there on the way back, however long
 * the read. A hide runs every effect cleanup, as an unmount does, but keeps state and
 * refs; the header, where no comment is written, starts over on the return. Any other
 * screen, and a return to another repository visit, unmounts it all.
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
      <TabPanel key={screen.key} active={screen.shown}>
        <RepositoryView stay={screen.stay} />
      </TabPanel>
      {screen.shown ? <RepositoryWatchers /> : <HeldReads />}
    </>
  );
}
