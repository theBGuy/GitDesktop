import { normPath } from "@/lib/git/path";
import type { RemoteLens } from "@/lib/git/types";
import {
  onRepoTabsChange,
  type RepoTabEntry,
  removalUndone,
} from "@/lib/repo-tabs/store";
import {
  type AnchorReader,
  departingTrail,
  NAV_SELECTION_KEYS,
  type NavHistory,
  type NavSelectionKey,
  pruneHiddenTabs,
  replaceCurrentStop,
  sameFolder,
  syncLens,
} from "@/lib/stores/nav-history";
import type { FindingsLimits, RepoTab, UiState } from "@/lib/stores/ui";

// Where each tabbed repository was left, keyed by its tab's identity. Imports from ui.ts
// are type-only so ui.ts can import this module at runtime. Held in memory only: after a
// restart every tab opens on the sidebar row's first shown tab.

/** Where a tabbed repository was left. In memory only, so it does not outlive the app. */
export interface RepoPlace {
  /** The checkout it was saved in (the store's `repoPath` then); restored only into this path. */
  path: string;
  repoTab: RepoTab;
  /** All eleven NavSelectionKey fields, each present (null when unset). */
  selection: Pick<UiState, NavSelectionKey>;
  findingsLimits: FindingsLimits;
  listFilters: UiState["listFilters"];
  listScroll: UiState["listScroll"];
  repointedPlaces: RepointedPlaces;
  /** The tab's own trail, current on the stop that was left. */
  navHistory: NavHistory;
}

/** The list state a tab had in a repository it was re-pointed away from. */
export interface RepointedPlace {
  /** The store's `repoPath` then; restored only into this folder. */
  path: string;
  findingsLimits: FindingsLimits;
  listFilters: UiState["listFilters"];
  listScroll: UiState["listScroll"];
}

/** Keyed by `normPath` of each entry's `path`. */
export type RepointedPlaces = Readonly<Record<string, RepointedPlace>>;

export const EMPTY_REPOINTED_PLACES: RepointedPlaces = Object.freeze({});

/** What a landing that re-points the tab off `from` into `to` stores: `from`'s map plus
 *  the departing repository's list state, minus `to`'s entry, and minus every entry
 *  whose repository has no segment in `from`'s trail, which no marked crossing can
 *  reach. The trail is the departing one: segments the landing's record truncates are
 *  pruned at the next write. `from.repoPath` is non-null. */
export function repointedPlacesAfter(
  from: UiState,
  to: string,
): RepointedPlaces {
  if (from.repoPath === null) {
    throw new Error("repointedPlacesAfter needs an open repository.");
  }
  const departing = normPath(from.repoPath);
  const inTrail = new Set(
    from.navHistory.segments.map((seg) => normPath(seg.repoPath)),
  );
  const next: Record<string, RepointedPlace> = {};
  for (const [key, entry] of Object.entries(from.repointedPlaces)) {
    if (inTrail.has(key)) next[key] = entry;
  }
  next[departing] = {
    path: from.repoPath,
    findingsLimits: from.findingsLimits,
    listFilters: from.listFilters,
    listScroll: from.listScroll,
  };
  delete next[normPath(to)];
  return next;
}

/** The entry `to` restores: the one under its key, only when it was saved in that
 *  folder (`sameFolder`), since `normPath` folds case on every platform. */
export function repointedPlaceFor(
  places: RepointedPlaces,
  to: string,
  foldCase: boolean,
): RepointedPlace | null {
  const key = normPath(to);
  if (!Object.hasOwn(places, key)) return null;
  const entry = places[key];
  return sameFolder(entry.path, to, foldCase) ? entry : null;
}

/** `from.repoPath` is non-null. `lens` is the lens reader's answer for it, read when `from` was
 *  (null when it cannot tell): a non-null answer syncs the saved trail's stamp (`syncLens`). */
export function capturePlace(
  from: UiState,
  lens: RemoteLens | null,
  anchorFor: AnchorReader,
): RepoPlace {
  if (from.repoPath === null) {
    throw new Error("capturePlace needs an open repository.");
  }
  const trail = departingTrail(from, anchorFor);
  const navHistory =
    lens === null
      ? trail
      : syncLens({ ...from, navHistory: trail }, lens).navHistory;
  const selection = {} as Pick<UiState, NavSelectionKey>;
  for (const key of NAV_SELECTION_KEYS) {
    Object.assign(selection, { [key]: from[key] ?? null });
  }
  return {
    path: from.repoPath,
    repoTab: from.repoTab,
    selection,
    findingsLimits: from.findingsLimits,
    listFilters: from.listFilters,
    listScroll: from.listScroll,
    repointedPlaces: from.repointedPlaces,
    navHistory,
  };
}

/** The 15 non-trail place fields (the eleven selections, findingsLimits, listFilters,
 *  listScroll, repointedPlaces) plus `pendingPrAlign` and `pendingIssueAlign`, always
 *  false: a restored pull request or issue comes back under the list filters the tab
 *  was left with, which only an open from outside the list may move.
 *  `pendingCommitReveal` is always null for the same reason: a restored commit keeps
 *  the list's restored offset. With `keepRemote` false, a remote `selectedPr` and a
 *  remote `selectedIssue` come back null. What a targeted landing spreads. */
export function placeSelectionPatch(
  place: RepoPlace,
  keepRemote: boolean,
): Partial<UiState> {
  const { selectedPr, selectedIssue } = place.selection;
  const pr = !keepRemote && selectedPr?.kind === "remote" ? null : selectedPr;
  const issue =
    !keepRemote && selectedIssue?.kind === "remote" ? null : selectedIssue;
  return {
    ...place.selection,
    selectedPr: pr,
    selectedIssue: issue,
    findingsLimits: place.findingsLimits,
    listFilters: place.listFilters,
    listScroll: place.listScroll,
    repointedPlaces: place.repointedPlaces,
    pendingPrAlign: false,
    pendingIssueAlign: false,
    pendingCommitReveal: null,
  };
}

/** The sidebar tab a place lands on: `landing` (the row's first shown tab, which the
 *  caller guarantees is not in `hidden`) when its own tab is in `hidden`, since a hidden
 *  tab renders no panel. */
export function placeLandingTab(
  place: Pick<RepoPlace, "repoTab">,
  hidden: readonly RepoTab[],
  landing: RepoTab,
): RepoTab {
  return hidden.includes(place.repoTab) ? landing : place.repoTab;
}

/** `placeSelectionPatch` plus `repoTab` (`placeLandingTab`) and the trail pruned for
 *  `hidden`: the plain restore. A hidden tab's current stop is replaced in place by the
 *  `landing` stop, so the store's location and the trail's current stop agree.
 *  Neither patch holds `view`, `previousView`, `repoPath`, `repoName`, `boardReturn` or an epoch. */
export function placePatch(
  place: RepoPlace,
  keepRemote: boolean,
  hidden: readonly RepoTab[],
  landing: RepoTab,
): Partial<UiState> {
  const selection = placeSelectionPatch(place, keepRemote);
  const repoTab = placeLandingTab(place, hidden, landing);
  return {
    ...selection,
    repoTab,
    navHistory:
      repoTab === place.repoTab
        ? pruneHiddenTabs(place.navHistory, hidden)
        : replaceCurrentStop(
            place.navHistory,
            hidden,
            repoTab,
            selection as Pick<UiState, NavSelectionKey>,
          ),
  };
}

// Both maps key by normPath(identity), so another spelling of a tab's identity
// finds its place.
const places = new Map<string, RepoPlace>();
// The places of identities a delivery omitted, each with the id of the change whose
// delivery parked it (none when no change made it), kept until the identity is
// listed again; takeRepoPlace never reads them.
const parked = new Map<string, { place: RepoPlace; change?: number }>();

export function saveRepoPlace(identity: string, place: RepoPlace): void {
  places.set(normPath(identity), place);
}

/** Reads and removes. */
export function takeRepoPlace(identity: string): RepoPlace | null {
  const key = normPath(identity);
  const place = places.get(key) ?? null;
  places.delete(key);
  return place;
}

/** Test-only: forgets every saved place. */
export function __resetRepoPlacesForTests(): void {
  places.clear();
  parked.clear();
}

// An identity a delivered list omits has no tab, so its place is parked with the
// delivering change's id, or none when no change made the delivery (a load, a save
// bringing in another instance's list). A rollback that lists it again restores it
// when `removalUndone` holds for that change, unless the identity holds a place now;
// any other re-list discards it, so a deliberate re-add opens fresh and a saved
// close's park stays gone. Writes nothing else, the UI store included.
const unsubscribe = onRepoTabsChange(
  (tabs: readonly RepoTabEntry[], delivery) => {
    const kept = new Set(tabs.map((t) => normPath(t.identity)));
    for (const [key, place] of places) {
      if (kept.has(key)) continue;
      parked.set(key, { place, change: delivery?.change });
      places.delete(key);
    }
    for (const [key, entry] of parked) {
      if (!kept.has(key)) continue;
      parked.delete(key);
      if (
        delivery?.rollback === true &&
        !places.has(key) &&
        removalUndone(key, entry.change)
      )
        places.set(key, entry.place);
    }
  },
);

// A dev re-execution of this module would otherwise stack a second listener.
import.meta.hot?.dispose(() => unsubscribe());
