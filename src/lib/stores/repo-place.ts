import type { RemoteLens } from "@/lib/git/types";
import { onRepoTabsChange, type RepoTabEntry } from "@/lib/repo-tabs/store";
import {
  type AnchorReader,
  departingTrail,
  NAV_SELECTION_KEYS,
  type NavHistory,
  type NavSelectionKey,
  pruneHiddenTabs,
  replaceCurrentStop,
  syncLens,
} from "@/lib/stores/nav-history";
import type { FindingsLimits, RepoTab, UiState } from "@/lib/stores/ui";

// Where each tabbed repository was left, keyed by its tab's identity. Imports from ui.ts
// are type-only so ui.ts can import this module at runtime. Held in memory only: after a
// restart every tab opens on Changes.

/** Where a tabbed repository was left. In memory only, so it does not outlive the app. */
export interface RepoPlace {
  /** The checkout it was saved in (the store's `repoPath` then); restored only into this path. */
  path: string;
  repoTab: RepoTab;
  /** All eleven NavSelectionKey fields, each present (null when unset). */
  selection: Pick<UiState, NavSelectionKey>;
  findingsLimits: FindingsLimits;
  listFilters: UiState["listFilters"];
  /** The tab's own trail, current on the stop that was left. */
  navHistory: NavHistory;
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
    navHistory,
  };
}

/** The 13 non-trail place fields (the eleven selections, findingsLimits, listFilters) plus
 *  `pendingPrAlign`, always false: a restored pull request comes back under the list
 *  filters the tab was left with, which only an open from outside the list may move.
 *  With `keepRemote` false, a remote `selectedPr` and a remote `selectedIssue` come back
 *  null. What a targeted landing spreads. */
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
    pendingPrAlign: false,
  };
}

/** The sidebar tab a place lands on: Changes when its own tab is in `hidden`, since a
 *  hidden tab renders no panel. */
export function placeLandingTab(
  place: Pick<RepoPlace, "repoTab">,
  hidden: readonly RepoTab[],
): RepoTab {
  return hidden.includes(place.repoTab) ? "changes" : place.repoTab;
}

/** `placeSelectionPatch` plus `repoTab` (`placeLandingTab`) and the trail pruned for
 *  `hidden`: the plain restore. A hidden tab's current stop is replaced in place by the
 *  landing's Changes stop, so the store's location and the trail's current stop agree.
 *  Neither patch holds `view`, `previousView`, `repoPath`, `repoName`, `boardReturn` or an epoch. */
export function placePatch(
  place: RepoPlace,
  keepRemote: boolean,
  hidden: readonly RepoTab[],
): Partial<UiState> {
  const selection = placeSelectionPatch(place, keepRemote);
  const repoTab = placeLandingTab(place, hidden);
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

const places = new Map<string, RepoPlace>();

export function saveRepoPlace(identity: string, place: RepoPlace): void {
  places.set(identity, place);
}

/** Reads and removes. */
export function takeRepoPlace(identity: string): RepoPlace | null {
  const place = places.get(identity) ?? null;
  places.delete(identity);
  return place;
}

/** Test-only: forgets every saved place. */
export function __resetRepoPlacesForTests(): void {
  places.clear();
}

// A delivered list is the whole truth: an identity it omits has no tab any more, so its
// place goes. Writes nothing else, the UI store included.
const unsubscribe = onRepoTabsChange((tabs: readonly RepoTabEntry[]) => {
  const kept = new Set(tabs.map((t) => t.identity));
  for (const identity of places.keys()) {
    if (!kept.has(identity)) places.delete(identity);
  }
});

// A dev re-execution of this module would otherwise stack a second listener.
import.meta.hot?.dispose(() => unsubscribe());
