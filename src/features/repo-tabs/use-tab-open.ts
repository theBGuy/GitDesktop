import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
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
  closeRepoTab,
  getRepoTabs,
  type RepoTabEntry,
  tabForPath,
} from "@/lib/repo-tabs/store";
import type { RecentRepo } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { toastComposedError } from "@/lib/toast";
import { addTabFailedTitle, stillAddingNotice } from "./strings";
import { tabViews } from "./tab-model";
import {
  beginOpening,
  clearMissing,
  clearOpening,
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
 *  next repository change, whichever comes first; the next press ends it. */
function watchTabLanding(
  tab: RepoTabEntry,
  alsoPaths: readonly string[],
  pressPath: string | null,
  via: TabPickVia,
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
  unsubscribe = useUiStore.subscribe((s, prev) => {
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
      const reservation = opts.reservation ?? reserveRepoOpen();
      const unmoved = opts.watermark ?? repoOpenWatermark();
      const live = () => useUiStore.getState();
      if (await isCurrentPick(tab, opts.row)) {
        const onRepoView = live().view === "repo";
        // The last press wins. When something may have superseded it, its
        // reservation decides: an older claim still answers, a newer open or a
        // navigation does not, and claiming retires only requests made before
        // the press. With nothing pending or moved it claims nothing, so it never
        // retires an open made elsewhere. A press that stands ends the previous
        // pick's watcher, or a later open by another route would count as it.
        const pending = liveOpeningToken();
        if (pending !== null || (!onRepoView && !unmoved())) {
          if (reservation() === null) return "superseded";
          if (pending !== null) clearOpening(pending);
        }
        endTabWatch?.();
        if (onRepoView) return "noop";
        returnToOpenRepo();
        return "returned";
      }
      const stillCurrent = reservation();
      if (stillCurrent === null) return "superseded";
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
        const ok = await open(rowPath, "recent", stillCurrent, { preferMain });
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
          watchTabLanding(tab, also, at, opts.via);
          return result;
        }
        if (!stillCurrent()) {
          result = "superseded";
          return result;
        }
        // The route failed and toasted: the busy mark ends with it, so the tab
        // can be picked again while the folder is diagnosed.
        clearOpening(token);
        const gone = await folderGone(tab.path);
        if ((outcomeCounts.get(tab.identity) ?? 0) > count) {
          result = "superseded";
          return result;
        }
        noteOutcome(tab.identity, count);
        result = gone ? "missing" : "failed";
        if (gone && getRepoTabs().some((t) => t.identity === tab.identity))
          markMissing(tab.identity, tab.path);
        return result;
      } finally {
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
  let current = tabForPath(pressed);
  if (
    pressed !== null &&
    current === null &&
    peekRepoIdentity(pressed) === undefined
  ) {
    await repoIdentityStrict(pressed).catch(() => undefined);
    current = tabForPath(useUiStore.getState().repoPath);
  }
  return current?.identity === tab.identity;
}

function toastAddFailed(name: string, error: unknown): void {
  toastComposedError({
    title: addTabFailedTitle(name),
    errors: [error],
    description: presentError(error).summary,
  });
}

/** The one add path: the saved tab, "failed" after its toast, or "late" once
 *  ADD_TAB_HOLD_BOUND_MS passed. A late add keeps running: a later save shows
 *  nothing and moves nothing, a later failure toasts. */
export async function addTabBounded(repo: {
  path: string;
  name: string;
}): Promise<RepoTabEntry | "late" | "failed"> {
  const added = addRepoTab(repo).then(
    (tab) => ({ tab }),
    (error: unknown) => ({ error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ADD_TAB_HOLD_BOUND_MS);
  });
  const first = await Promise.race([added, late]);
  clearTimeout(timer);
  if (first === "late") {
    toast(stillAddingNotice(repo.name));
    void added.then((settled) => {
      if ("error" in settled) toastAddFailed(repo.name, settled.error);
    });
    return "late";
  }
  if ("error" in first) {
    toastAddFailed(repo.name, first.error);
    return "failed";
  }
  return first.tab;
}

/** Adds the repository's tab, then opens the clicked row as a row pick. An add
 *  that fails or passes its bound opens nothing; an open retired by a newer one
 *  still keeps the tab. */
export function useOpenInNewTab(): (
  repo: { path: string; name: string },
  opts?: { preferMain?: boolean },
) => Promise<boolean> {
  const openTab = useOpenTab();
  return useCallback(
    async (repo, opts) => {
      const reservation = reserveRepoOpen();
      const watermark = repoOpenWatermark();
      const tab = await addTabBounded(repo);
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

/** Keep (the open repository becomes a tab) and close, shared by every route.
 *  Keep answers the add's outcome, or null with no repository open. */
export function useTabCommands(): {
  keepOpenRepo: () => Promise<RepoTabEntry | "late" | "failed" | null>;
  closeTab: (identity: string) => void;
} {
  const keepOpenRepo = useCallback(async () => {
    const { repoPath, repoName } = useUiStore.getState();
    if (repoPath === null || repoName === null) return null;
    return addTabBounded({ path: repoPath, name: repoName });
  }, []);
  const closeTab = useCallback((identity: string) => {
    closeRepoTab(identity);
  }, []);
  return { keepOpenRepo, closeTab };
}
