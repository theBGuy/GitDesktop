import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { toast } from "sonner";
import {
  repoOpenWatermark,
  reserveRepoOpen,
  useOpenRepoByPath,
} from "@/features/repository/useOpenRepoByPath";
import { track } from "@/lib/analytics";
import { presentError } from "@/lib/error-summary";
import { validateRepo } from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import { peekRepoIdentity, repoIdentityStrict } from "@/lib/git/repo-identity";
import { findReopenRecord } from "@/lib/last-checkout/resolve";
import { getLastCheckoutSnapshot } from "@/lib/last-checkout/store";
import {
  addRepoTab,
  closeOtherRepoTabs,
  closeRepoTab,
  closeRepoTabAt,
  type DepartureCell,
  getRepoTabs,
  moveRepoTab,
  onRepoTabsChange,
  type RepoTabEntry,
  type TabSaveFailure,
  tabForPath,
  tabInstanceListed,
} from "@/lib/repo-tabs/store";
import type { RecentRepo } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { toastComposedError } from "@/lib/toast";
import {
  addTabFailedTitle,
  stillAddingNotice,
  TAB_CHANGE_NOT_SAVED,
} from "./strings";
import { tabViews } from "./tab-model";
import {
  beginOpening,
  cancelOpening,
  clearMissing,
  clearOpening,
  landingPhasePending,
  liveOpeningToken,
  markMissing,
  repeatsOpening,
  setLandingPhase,
} from "./tab-open-state";

export type TabOpenResult =
  | "opened"
  | "returned"
  | "noop"
  | "superseded"
  | "missing"
  | "failed";
export type TabPickVia = "tab" | "overflow" | "action" | "new_tab";

/** How long a requested pick keeps its busy mark while its landing is unseen:
 *  a Settings prompt can cancel the switch, and the route reports no landing. */
export const LANDING_GRACE_MS = 500;
/** How long an add holds its caller before releasing it with a notice; the add
 *  itself keeps running. */
export const ADD_TAB_HOLD_BOUND_MS = 5000;

/** Back to the repository view of the open repository, from another screen. The
 *  store's own path and name, never a tab's spelling: another spelling of the
 *  same folder reads as a repository switch and resets the place. */
export function returnToOpenRepo(): void {
  const { repoPath, repoName, openRepoView } = useUiStore.getState();
  if (repoPath === null || repoName === null) return;
  openRepoView({ repoPath, repoName });
}

// The newest requested pick's landing phase (its busy mark) and its analytics
// watcher. Module-level, so a press from any surface ends the previous one's.
let endLanding: (() => void) | null = null;
let endTabWatch: (() => void) | null = null;
const noop = (): void => undefined;
// Each tab's claimed picks, numbered, and the newest number that reached an
// outcome (it opened the tab's own folder, or its diagnosis settled): a failed
// pick's late diagnosis marks its tab only while no newer pick of that tab
// reached one. A newer pick superseded before any outcome proves nothing about
// the folder.
const pickCounts = new Map<string, number>();
const outcomeCounts = new Map<string, number>();

function noteOutcome(identity: string, count: number): void {
  outcomeCounts.set(
    identity,
    Math.max(outcomeCounts.get(identity) ?? 0, count),
  );
}

/** Whether the open folder has left the one open at the press. A row pick can
 *  start inside its own repository, whose folder already maps to the tab. */
function leftPressFolder(live: string, pressPath: string | null): boolean {
  return pressPath === null || normPath(live) !== normPath(pressPath);
}

function startLanding(token: object, pressPath: string | null): void {
  setLandingPhase(token);
  // Settled on another folder than the press's: its tab is decided.
  const landed = (): boolean => {
    const live = useUiStore.getState().repoPath;
    if (live === null || !leftPressFolder(live, pressPath)) return false;
    return tabForPath(live) !== null || peekRepoIdentity(live) !== undefined;
  };
  if (landed()) {
    clearOpening(token);
    return;
  }
  let unsubscribe = noop;
  const end = () => {
    clearTimeout(timer);
    unsubscribe();
    if (endLanding === end) endLanding = null;
    clearOpening(token);
  };
  const timer = setTimeout(end, LANDING_GRACE_MS);
  unsubscribe = useUiStore.subscribe((s, prev) => {
    if (s.repoPath !== prev.repoPath && landed()) end();
  });
  endLanding = end;
}

/** Sends `repo_tab_opened` once, when the pick's landing is seen: now, or on the
 *  next repository change, whichever comes first; the next press ends it. It
 *  never outlives the pick: once `newest` fails (a newer open claimed, or any
 *  navigation moved the epoch) it ends without sending, so another route's
 *  landing in the tab's repository never counts as the pick. */
function watchTabLanding(
  tab: RepoTabEntry,
  alsoPaths: readonly string[],
  pressPath: string | null,
  via: TabPickVia,
  newest: () => boolean,
): void {
  const folders = [tab.path, ...alsoPaths].map(normPath);
  const isThisTab = (live: string | null): boolean =>
    live !== null &&
    leftPressFolder(live, pressPath) &&
    (tabForPath(live)?.identity === tab.identity ||
      folders.includes(normPath(live)));
  const send = () =>
    track({
      name: "repo_tab_opened",
      properties: { via, tab_count: getRepoTabs().length },
    });
  if (isThisTab(useUiStore.getState().repoPath)) {
    send();
    return;
  }
  let unsubscribe = noop;
  const stop = () => {
    unsubscribe();
    if (endTabWatch === stop) endTabWatch = null;
  };
  // Settings resumes a held move (five sites) by clearing its leave guard and
  // running the move at once, so that move's own epoch bump is the next epoch
  // move. A clear seen while the pick is still the newest request does not prove
  // the pick resumed ("Keep editing" then a save clears the guard with no move):
  // it opens a short window, ended by the next epoch move or the microtask, in
  // which a synchronous resume's epoch move re-arms the check. A pick resumed
  // after another request claimed under the prompt lands uncounted. A save
  // landing under the prompt clears the guard twice, and the second clear moves
  // nothing.
  let current = newest;
  let resuming = false;
  unsubscribe = useUiStore.subscribe((s, prev) => {
    const resumed =
      resuming && s.interactionEpoch === prev.interactionEpoch + 1;
    if (s.interactionEpoch !== prev.interactionEpoch) resuming = false;
    if (resumed) current = repoOpenWatermark();
    if (!current()) {
      stop();
      return;
    }
    if (
      s.view === "settings" &&
      prev.settingsLeaveGuard !== null &&
      s.settingsLeaveGuard === null
    ) {
      resuming = true;
      queueMicrotask(() => {
        resuming = false;
      });
    }
    if (s.repoPath === prev.repoPath) return;
    stop();
    if (isThisTab(s.repoPath)) send();
  });
  endTabWatch = stop;
}

/** A folder git no longer reads as this repository: not a repository at all, or
 *  inside another root. A folder git can't read is still a repository. */
async function folderGone(path: string): Promise<boolean> {
  try {
    const info = await validateRepo(path);
    return normPath(info.root) !== normPath(path);
  } catch (e) {
    return isAppError(e) && e.kind === "notARepo";
  }
}

/**
 * The one route for picking a tab. A pick of the open repository's tab does
 * nothing on the repository view and returns to it from any other screen;
 * otherwise it is a recents click on the tab's main row, so it lands where that
 * click lands. A ROW pick (`row`, the clicked recents row's own path) is current
 * only on that folder and otherwise opens that row, so it lands where the header
 * picker's click on it lands. The place is reserved and the watermark taken at
 * the press, before any await, and every read is live at the call (the palette
 * closes before it dispatches). A failed pick shows the route's own toast; the
 * tab only takes the missing mark.
 */
export function useOpenTab(): (
  tab: RepoTabEntry,
  opts: {
    via: TabPickVia;
    reservation?: () => (() => boolean) | null;
    watermark?: () => boolean;
    preferMain?: boolean;
    row?: string;
  },
) => Promise<TabOpenResult> {
  const open = useOpenRepoByPath();
  const queryClient = useQueryClient();
  return useCallback(
    async (tab, opts) => {
      const preferMain = opts.preferMain === true;
      if (repeatsOpening(tab.identity, opts.row, preferMain)) return "noop";
      // The tab instance pressed: a close of it cancels a pick still opening,
      // and only it can take the pick's missing mark.
      const listed = tabInstanceListed(tab.identity);
      const reservation = opts.reservation ?? reserveRepoOpen();
      const unmoved = opts.watermark ?? repoOpenWatermark();
      const live = () => useUiStore.getState();
      const current = await isCurrentPick(tab, opts.row);
      // A tab closed during the lookup cancels its press before it claims, so
      // an older pick keeps its place.
      if (!listed()) return "superseded";
      if (current) {
        const onRepoView = live().view === "repo";
        // While a pick is opening, or once anything moved since the press, the
        // reservation decides on every view: null is "superseded", else a
        // pending pick's slot is cleared. With nothing pending or moved it
        // claims nothing. A press that stands also ends the previous pick's
        // watcher, a backup to the watcher's own newest-request check, except
        // in that pick's landing phase: its own queued switch must still count.
        const pending = liveOpeningToken();
        if (pending !== null || !unmoved()) {
          if (reservation() === null) return "superseded";
          if (pending !== null) clearOpening(pending);
        }
        if (!landingPhasePending()) endTabWatch?.();
        if (onRepoView) return "noop";
        returnToOpenRepo();
        return "returned";
      }
      const claim = reservation();
      if (claim === null) return "superseded";
      const stillCurrent = () => claim() && listed();
      // Only a press that takes effect ends the previous pick's marks.
      endLanding?.();
      endTabWatch?.();
      const recents = queryClient.getQueryData<{
        recentRepos?: RecentRepo[];
      }>(settingsKeys.settings)?.recentRepos;
      const rowPath =
        opts.row ?? tabViews([tab], recents)[0]?.rowPath ?? tab.path;
      const token = beginOpening(tab.identity, stillCurrent, {
        path: rowPath,
        preferMain,
      });
      // At the close itself: the route can wait long before its next check.
      // Removes itself once it cancels, since the route may never return.
      const endCancel = onRepoTabsChange(() => {
        if (listed()) return;
        cancelOpening(token);
        endCancel();
      });
      const count = (pickCounts.get(tab.identity) ?? 0) + 1;
      pickCounts.set(tab.identity, count);
      let result: TabOpenResult = "failed";
      try {
        const at = live().repoPath;
        // Primes the identity memo, so the landing's tab is known when it lands;
        // the route decides where that is.
        void repoIdentityStrict(tab.path).catch(() => undefined);
        if (opts.row !== undefined)
          void repoIdentityStrict(opts.row).catch(() => undefined);
        const record = findReopenRecord(
          getLastCheckoutSnapshot(),
          opts.row ?? tab.path,
          at,
          Date.now(),
        );
        if (record) void repoIdentityStrict(record.path).catch(() => undefined);
        const ok = await open(rowPath, "recent", stillCurrent, {
          preferMain,
          tab: "pick",
        });
        if (ok) {
          result = "opened";
          // The mark and the late diagnosis are about the tab's own folder;
          // another row opening says nothing about it.
          if (
            opts.row === undefined ||
            normPath(opts.row) === normPath(tab.path)
          ) {
            noteOutcome(tab.identity, count);
            clearMissing(tab.identity);
          }
          startLanding(token, at);
          const also = [record?.path, opts.row].filter(
            (p): p is string => p !== undefined,
          );
          // Taken after the route's own request (its claim and epoch bump), so
          // only something newer fails it.
          watchTabLanding(tab, also, at, opts.via, repoOpenWatermark());
          return result;
        }
        if (!stillCurrent()) {
          result = "superseded";
          return result;
        }
        // The route failed and toasted: the busy mark ends with it, so the tab
        // can be picked again while the folder is diagnosed.
        clearOpening(token);
        // An open landing in the tab's folder during the check, by any route,
        // makes its verdict stale.
        const folder = normPath(tab.path);
        let landedMeanwhile = false;
        const endLandingWatch = useUiStore.subscribe((s, prev) => {
          if (s.repoPath === prev.repoPath || s.repoPath === null) return;
          if (normPath(s.repoPath) === folder) landedMeanwhile = true;
        });
        const gone = await folderGone(tab.path);
        endLandingWatch();
        if ((outcomeCounts.get(tab.identity) ?? 0) > count) {
          result = "superseded";
          return result;
        }
        noteOutcome(tab.identity, count);
        result = gone ? "missing" : "failed";
        if (gone && listed() && !landedMeanwhile)
          markMissing(tab.identity, tab.path, listed);
        return result;
      } finally {
        endCancel();
        if (result !== "opened") clearOpening(token);
      }
    },
    [open, queryClient],
  );
}

/** Whether a press picks what is already open. A tab pick asks whether the open
 *  repository is the tab's, reading its identity when no path answers; a row
 *  pick compares folders only, since another checkout of the same repository is
 *  a different row. */
async function isCurrentPick(
  tab: RepoTabEntry,
  row: string | undefined,
): Promise<boolean> {
  const pressed = useUiStore.getState().repoPath;
  if (row !== undefined)
    return pressed !== null && normPath(pressed) === normPath(row);
  if (pressed === null) return tabForPath(pressed)?.identity === tab.identity;
  const current = await tabAfterIdentityRead(
    pressed,
    () => useUiStore.getState().repoPath,
  );
  return current?.identity === tab.identity;
}

/** The one "has a tab" read behind a press: `path`'s tab, or, when neither a
 *  path nor a memoized identity answers, the tab of `after()` once `path`'s
 *  identity read settles. */
async function tabAfterIdentityRead(
  path: string,
  after: () => string | null,
): Promise<RepoTabEntry | null> {
  const tab = tabForPath(path);
  if (tab !== null || peekRepoIdentity(path) !== undefined) return tab;
  await repoIdentityStrict(path).catch(() => undefined);
  return tabForPath(after());
}

function toastAddFailed(name: string, error: unknown): void {
  toastComposedError({
    title: addTabFailedTitle(name),
    errors: [error],
    description: presentError(error).summary,
  });
}

/** Holds the caller on an add of `name`'s tab: its value, "failed" after its
 *  toast, or "late" once ADD_TAB_HOLD_BOUND_MS passed. A late add keeps
 *  running: a later save shows nothing and moves nothing, a later failure
 *  toasts. */
async function holdAdd<T>(
  name: string,
  adding: Promise<T>,
): Promise<T | "late" | "failed"> {
  const added = adding.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ADD_TAB_HOLD_BOUND_MS);
  });
  const first = await Promise.race([added, late]);
  clearTimeout(timer);
  if (first === "late") {
    toast(stillAddingNotice(name));
    void added.then((settled) => {
      if ("error" in settled) toastAddFailed(name, settled.error);
    });
    return "late";
  }
  if ("error" in first) {
    toastAddFailed(name, first.error);
    return "failed";
  }
  return first.value;
}

/** The one add path: the saved tab, "failed" after its toast, or "late" once
 *  ADD_TAB_HOLD_BOUND_MS passed. */
export async function addTabBounded(repo: {
  path: string;
  name: string;
}): Promise<RepoTabEntry | "late" | "failed"> {
  return holdAdd(repo.name, addRepoTab(repo));
}

/** Adds `repo`'s tab unless a path, or its identity read when no path answers,
 *  finds one: null then. */
async function addUnlessTabbed(repo: {
  path: string;
  name: string;
}): Promise<RepoTabEntry | null> {
  const tab = await tabAfterIdentityRead(repo.path, () => repo.path);
  return tab === null ? addRepoTab(repo) : null;
}

/** A new-tab jump's capture: it names no tab, so the landing it rides
 *  re-points nothing. */
export const NEW_TAB_DEPARTURE: DepartureCell = {
  path: null,
  state: () => "none",
  tab: () => null,
  settled: Promise.resolve(),
};

// How many keepThenAddTab calls are running. Module-level, so a surface that
// unmounts at the press (the dock) still reads the add it started.
let addsRunning = 0;
const busyListeners = new Set<() => void>();

function setAddsRunning(next: number): void {
  addsRunning = next;
  for (const listener of [...busyListeners]) listener();
}

function subscribeBusy(listener: () => void): () => void {
  busyListeners.add(listener);
  return () => {
    busyListeners.delete(listener);
  };
}

/** True while any keepThenAddTab runs; the fire-time read. */
export function newTabAddBusy(): boolean {
  return addsRunning > 0;
}

/** True while any keepThenAddTab runs; the render-time read. */
export function useNewTabAddBusy(): boolean {
  return useSyncExternalStore(subscribeBusy, newTabAddBusy);
}

/** The keep-then-add half of "Open in new tab", for the row pick and for a
 *  row's own jump. Keeps an un-kept open repository unless `repo` is that
 *  folder (normPath), then adds `repo`'s tab. The keep, its identity read
 *  included, holds for one add bound and is late as an add is: it goes on, so
 *  a read answering after the bound still keeps. Its outcome is not consulted
 *  (its own toast or notice reports it). The saved tab, or "late" / "failed"
 *  after the add's own notice or toast. */
export async function keepThenAddTab(repo: {
  path: string;
  name: string;
}): Promise<RepoTabEntry | "late" | "failed"> {
  setAddsRunning(addsRunning + 1);
  try {
    const { repoPath, repoName } = useUiStore.getState();
    if (
      repoPath !== null &&
      repoName !== null &&
      normPath(repoPath) !== normPath(repo.path)
    )
      await holdAdd(
        repoName,
        addUnlessTabbed({ path: repoPath, name: repoName }),
      );
    return await addTabBounded(repo);
  } finally {
    setAddsRunning(addsRunning - 1);
  }
}

/** keepThenAddTab, then opens the clicked row as a row pick. An add that fails
 *  or passes its bound opens nothing; a press retired by a newer open still
 *  keeps both tabs. */
export function useOpenInNewTab(): (
  repo: { path: string; name: string },
  opts?: { preferMain?: boolean },
) => Promise<boolean> {
  const openTab = useOpenTab();
  return useCallback(
    async (repo, opts) => {
      const reservation = reserveRepoOpen();
      const watermark = repoOpenWatermark();
      const tab = await keepThenAddTab(repo);
      if (tab === "late" || tab === "failed") return false;
      const result = await openTab(tab, {
        via: "new_tab",
        reservation,
        watermark,
        preferMain: opts?.preferMain,
        row: repo.path,
      });
      return result === "opened";
    },
    [openTab],
  );
}

function toastSaveFailed(failure: TabSaveFailure): void {
  if (failure === null) return;
  toastComposedError({
    title: TAB_CHANGE_NOT_SAVED,
    errors: [failure.error],
    description: presentError(failure.error).summary,
  });
}

/** The tab writes every route shares. Keep answers the add's outcome, or null
 *  with no repository open. A close, Close other tabs and a move show one
 *  notice when their save fails; the close by folder shows none, since it
 *  serves a removal made while no tab was on screen. */
export function useTabCommands(): {
  keepOpenRepo: () => Promise<RepoTabEntry | "late" | "failed" | null>;
  closeTab: (identity: string) => void;
  closeOtherTabs: (identity: string) => void;
  moveTab: (identity: string, toIndex: number) => void;
  closeTabAt: (path: string) => void;
} {
  const keepOpenRepo = useCallback(async () => {
    const { repoPath, repoName } = useUiStore.getState();
    if (repoPath === null || repoName === null) return null;
    return addTabBounded({ path: repoPath, name: repoName });
  }, []);
  const closeTab = useCallback((identity: string) => {
    void closeRepoTab(identity).then(toastSaveFailed);
  }, []);
  const closeOtherTabs = useCallback((identity: string) => {
    void closeOtherRepoTabs(identity).then(toastSaveFailed);
  }, []);
  const moveTab = useCallback((identity: string, toIndex: number) => {
    void moveRepoTab(identity, toIndex).then(toastSaveFailed);
  }, []);
  const closeTabAt = useCallback((path: string) => {
    void closeRepoTabAt(path);
  }, []);
  return { keepOpenRepo, closeTab, closeOtherTabs, moveTab, closeTabAt };
}
