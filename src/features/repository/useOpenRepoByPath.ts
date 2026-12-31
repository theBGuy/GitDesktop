import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useCallback } from "react";
import { toast } from "sonner";
import { relocateRepo } from "@/features/agent/store";
import { knownAiShown } from "@/features/agent/store/ai-shown";
import { track } from "@/lib/analytics";
import { presentError } from "@/lib/error-summary";
import { validateRepo } from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import { userWorktreesOptions } from "@/lib/git/queries";
import {
  identityContradictsWithin,
  peekRepoIdentity,
  repoIdentityStrict,
  repoIdentityUnmemoized,
} from "@/lib/git/repo-identity";
import type { RepoInfo } from "@/lib/git/types";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import {
  findReopenRecord,
  type ReopenRecordView,
  resolveReopenTarget,
} from "@/lib/last-checkout/resolve";
import {
  getLastCheckoutSnapshot,
  lastCheckoutReady,
  refreshLastCheckout,
} from "@/lib/last-checkout/store";
import { queryClient as appQueryClient } from "@/lib/query-client";
import { migrateRepoData } from "@/lib/repo-data-migration";
import {
  captureDeparture,
  type DepartureCell,
  planRetarget,
} from "@/lib/repo-tabs/store";
import { scriptsKeys } from "@/lib/scripts/queries";
import { repoDisplayName } from "@/lib/settings/api";
import {
  useAddRecentRepo,
  useRelocateRecentRepo,
  useRemoveRecentRepo,
  useSettings,
} from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { registerRepoShellWarmup, useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { toastComposedError, toastError } from "@/lib/toast";
import { offerToInit } from "./init-folder";
import { createOpenClaims } from "./open-claims";
import { settleWithin } from "./repo-shell-budget";
import { warmRepoShell } from "./repo-shell-prefetch";

/** Counts the sessions of a moved repository that didn't follow. The backend gives no
 *  reason: another window can hold them, or their files couldn't be written. */
function sayLeftBehind({ length }: string[]) {
  if (length === 0 || !knownAiShown()) return;
  toast.info(
    length === 1
      ? "1 agent session still points at the old folder. It may be open in another window."
      : `${length} agent sessions still point at the old folder. They may be open in another window.`,
  );
}

function sayNotRelocated(error: unknown) {
  if (!knownAiShown()) return;
  toastComposedError({
    title: "Agent sessions couldn't be pointed at the new folder.",
    errors: [error],
    description: presentError(error).summary,
  });
}

/** How long a recents redirect waits for the record re-read, so a landing write
 *  queued behind a slow git read holds the click for no longer; the re-read
 *  itself still runs and lands late. The readiness wait before it is unbounded
 *  until a load lands. */
const RECORD_REFRESH_BOUND_MS = 1500;

/** Every open this module makes, recorded or worktree, and every held repo
 *  switch the store makes through the warm-up registered below, numbered against
 *  the store's `interactionEpoch` (its settle-late contract). The two direct
 *  `openRepo` sites retire pending opens through the epoch bump; both also claim
 *  through `claimWarmRepoShell`, which RepoDialogs' failure reopen honours and a
 *  worktree promote's landing ignores. */
const openClaims = createOpenClaims(
  () => useUiStore.getState().interactionEpoch,
);

// Each claim's departing tab, keyed by the check that claim returned.
const claimedDepartures = new WeakMap<() => boolean, DepartureCell>();

/** The check an open made just now holds: `claimed` plus `mayLand`, with the
 *  departing tab captured beside it. */
function withDeparture(
  claimed: () => boolean,
  mayLand?: () => boolean,
): () => boolean {
  const stillCurrent = mayLand ? () => claimed() && mayLand() : claimed;
  claimedDepartures.set(
    stillCurrent,
    captureDeparture(useUiStore.getState().repoPath),
  );
  return stillCurrent;
}

/** Claims an open at its REQUEST; the check fails once a newer open or any
 *  navigation arrives. It also captures the departing tab's cell then, so a
 *  re-point is judged against the tab on screen at the request. `mayLand` adds a
 *  condition the check also reads, only while the claim itself still holds. */
export const claimRepoOpen = (mayLand?: () => boolean): (() => boolean) =>
  withDeparture(openClaims.claim(), mayLand);

/** The departure captured at `stillCurrent`'s claim; a check that captured none
 *  (one from {@link reserveRepoOpen}) captures here instead. */
function departureOf(stillCurrent: () => boolean): DepartureCell {
  return (
    claimedDepartures.get(stillCurrent) ??
    captureDeparture(useUiStore.getState().repoPath)
  );
}

/** A held claim that also needs `mayLand`, asked first: a terminal's claim remembers an
 *  open dialog as its own refusal and reports it. The departing tab stays the one
 *  captured at the claim. */
function narrowClaim(
  stillCurrent: () => boolean,
  mayLand: () => boolean,
): () => boolean {
  const narrowed = () => mayLand() && stillCurrent();
  claimedDepartures.set(narrowed, departureOf(stillCurrent));
  return narrowed;
}

/** Notes the latest open without claiming one; the check fails once a newer
 *  open or any navigation arrives. */
export const repoOpenWatermark = openClaims.watermark;

/** Claims an open at its REQUEST; the check fails only once a newer open is
 *  claimed, whatever navigation happens meanwhile. */
export const claimRepoOpenOrder = openClaims.claimOrder;

/** Takes an open's place at its REQUEST without claiming it; calling the result
 *  claims that place, or returns null once a newer open or any navigation came. */
export const reserveRepoOpen = openClaims.reserve;

/** Takes an open's place at its REQUEST, for one that lands after a wait no
 *  navigation may cancel. `claim` returns null once a newer open is claimed, else
 *  a check like {@link claimRepoOpen}'s for that place: the departing tab and the
 *  navigations it answers to are those of the claim, not of the request. */
export const reserveRepoOpenOrder = () => {
  const place = openClaims.reserveOrder();
  return {
    ...place,
    claim: (mayLand?: () => boolean): (() => boolean) | null => {
      const claimed = place.claim();
      return claimed && withDeparture(claimed, mayLand);
    },
  };
};
export type RepoOpenPlace = ReturnType<typeof reserveRepoOpenOrder>;

// The store's cross-repo landings hold on this (src/lib can't import it). Below
// `openClaims`, which it closes over; the module-level client is the app's. The
// departure a `place` captures goes unread: a navigator captures its own in its plan.
// A place that no longer stands answers a check that fails, never null, which means
// "no provider" and lands at once.
registerRepoShellWarmup((root, place) => {
  const stillCurrent = place ? place.claim() : openClaims.claim();
  if (stillCurrent === null)
    return { settled: Promise.resolve(), stillCurrent: () => false };
  return { settled: warmRepoShell(appQueryClient, root), stillCurrent };
});

/**
 * The shared tail for opening a repo the user picked, once its path has
 * validated: warm the repo's shell reads, record it in recents, wait out the
 * warm-up budget, then switch, unless a newer open or navigation arrived meanwhile
 * (silently: that newer action is what the user sees). The other repo switches
 * warm too: {@link useOpenWorktree} without recording, the store navigators'
 * cross-repo arms (notification and My work jumps) through the warm-up
 * registered above, and the failure reopen in RepoDialogs and a promote's
 * landing in worktree-removal by awaiting `claimWarmRepoShell` before `openRepo`.
 *
 * The recents write finishes BEFORE the switch, so the row exists when
 * RepositoryWatchers' open-time visibility probe persists onto it; a
 * superseded open still records its repo. A recents redirect records the
 * clicked main row (`recordAs`) and opens a worktree, whose probe still
 * reaches that row: the probe writes match rows by repo identity.
 * The write is best-effort, since a settings-write failure must never block
 * opening. Resolves true once the switch was REQUESTED: a dirty Settings may
 * still hold it behind its Unsaved changes prompt, whose Keep editing cancels
 * it, and one with nothing unsaved but a save still writing holds it until the
 * save lands (a failed save, a later move or a newer open drops it).
 * `stillValid` can refuse it even then, as it applies.
 * Callers whose own awaits are part of the open request (drop, Recents, the
 * folder picker, a submodule opened as a repo) claim before those awaits and
 * pass `stillCurrent`, as {@link useOpenWorktree} claims before its own; the
 * re-point is planned from the departure that claim captured, so a tab kept or
 * left during those awaits never changes which tab it re-points. A caller
 * whose pre-open await may end in something other than an open (BranchSwitcher's
 * worktree lookups) takes {@link repoOpenWatermark} and yields to a newer open
 * instead. Clone, create, and Explore's clone open their own result through
 * {@link openFinishedRepo}: they reserve their place at the press and claim it at
 * their completion, unless a newer open was claimed in between or another dialog
 * is open; either one stops the switch until it is requested, and that of a clone a
 * link asked for until it applies.
 */
export function useOpenRecordedRepo() {
  const openRepo = useUiStore((s) => s.openRepo);
  const { mutateAsync: addRecent } = useAddRecentRepo();
  const queryClient = useQueryClient();
  return useCallback(
    async (
      info: RepoInfo,
      stillCurrent: () => boolean = claimRepoOpen(),
      // `onApplied` rides to `openRepo`, firing only when the switch lands, and so
      // does `stillValid`, which it asks as the switch applies.
      // `recordAs` is the row recents records when it isn't the one opened.
      // `tab: "pick"` (a tab pick or new-tab open) never re-points a tab.
      // `beforeSwitch` is one more wait of the caller's: after the ones here, and right
      // before `stillCurrent` is asked.
      {
        recordAs,
        tab,
        beforeSwitch,
        ...base
      }: {
        onApplied?: () => void;
        stillValid?: (epochAtRequest: number) => boolean;
        recordAs?: RepoInfo;
        tab?: "pick";
        beforeSwitch?: () => Promise<void>;
      } = {},
    ): Promise<boolean> => {
      const warmed = warmRepoShell(queryClient, info.root);
      const plan =
        tab === "pick"
          ? null
          : planRetarget(
              departureOf(stillCurrent),
              { path: info.root, name: info.name },
              "open",
            );
      const recorded = recordAs ?? info;
      await addRecent({ path: recorded.root, name: recorded.name }).catch(
        () => undefined,
      );
      await warmed;
      // Only a plan or `beforeSwitch` adds a turn: with neither, the switch follows
      // the warm-up at once, so a claim queued behind the warm-up can't overtake it.
      if (plan !== null) await plan.settled;
      if (beforeSwitch !== undefined) await beforeSwitch();
      if (!stillCurrent()) return false;
      // The landing reads the plan live, so an entry or a departure read that
      // answers after this settle still counts.
      const opts = plan === null ? base : { ...base, retarget: plan };
      openRepo(info, opts);
      return true;
    },
    [addRecent, openRepo, queryClient],
  );
}

/**
 * Opens what a finished clone or create made, unless a newer request took over
 * or another dialog is open: then the repository is only recorded, and a toast
 * names it and offers Open. Any open dialog but the run's own counts, one stacked
 * over that own dialog included, because the switch can close it or change the
 * repository under it. `place` is a {@link reserveRepoOpenOrder} taken before the
 * caller's first await; `ownDialog` answers the popup element of the
 * dialog this run was started from while the run still owns it, else null. The
 * dialog check runs again when the switch is requested, since a dialog can open
 * during the recents write and the warm-up. A clone a link asked for is checked once
 * more as its switch applies, and ends in the same toast ({@link offerFinishedRepo}).
 * Resolves whether the switch was requested.
 */
export async function openFinishedRepo(
  openRecorded: ReturnType<typeof useOpenRecordedRepo>,
  info: RepoInfo,
  {
    verb,
    place,
    ownDialog,
  }: {
    verb: "Cloned" | "Created";
    place: RepoOpenPlace;
    ownDialog: () => Element | null;
  },
): Promise<boolean> {
  const noOtherDialog = () => !anyOpenModal({ except: ownDialog() });
  // Yielding to a dialog claims nothing: a claim would retire an older open still
  // on its way.
  const stillCurrent = noOtherDialog() ? place.claim(noOtherDialog) : null;
  let opened = false;
  if (stillCurrent === null) await openRecorded(info, () => false);
  else opened = await openRecorded(info, stillCurrent);
  if (!opened) offerFinishedRepo(openRecorded, info, verb);
  return opened;
}

/**
 * Ends an open whose folder Git calls no repository: offers to make it one
 * ({@link offerToInit}), then opens the result through `open` with the request's own
 * claim; for a repository made here, no dialog may be open either when the switch is
 * requested. One made here that isn't opened, because something newer was asked for or a
 * dialog is open, is recorded in recents all the same and named in a toast that offers
 * Open. `lastWait` runs right before the offer shows; one ahead of the switch is up to
 * `open`. Resolves whether the switch was requested.
 */
export async function openOrOfferInit(
  path: string,
  stillCurrent: () => boolean,
  openRecorded: ReturnType<typeof useOpenRecordedRepo>,
  open: (info: RepoInfo, stillCurrent: () => boolean) => Promise<boolean>,
  lastWait?: () => Promise<void>,
): Promise<boolean> {
  const answer = await offerToInit(path, stillCurrent, lastWait);
  if (answer === null) return false;
  const { info, made } = answer;
  if (!made) return await open(info, stillCurrent);
  // Asked at the landing, since a dialog can open during the recents write and the
  // warm-up, and the switch would close it with the user's text in it.
  const opened = await open(
    info,
    narrowClaim(stillCurrent, () => !anyOpenModal()),
  );
  if (opened) toast.success(`Created ${info.name}`);
  else offerFinishedRepo(openRecorded, info, "Created");
  return opened;
}

/** Names a finished clone or create that wasn't opened and offers a plain open of it. */
export function offerFinishedRepo(
  openRecorded: ReturnType<typeof useOpenRecordedRepo>,
  info: RepoInfo,
  verb: "Cloned" | "Created",
): void {
  toast.success(`${verb} ${info.name}.`, {
    // It ends a wait of minutes and can hold the only way back.
    duration: 10_000,
    action: { label: "Open", onClick: () => void openRecorded(info) },
  });
}

/**
 * Opens a repository by path: validates it, records it in recents, and switches
 * the app to it. A `source: "recent"` path that's no longer a git repo offers a
 * toast to **Locate…** the folder's new home (moved on disk) or **Remove** the
 * stale row; a `source: "picker"`, `"terminal"` or `"folder_menu"` one is a folder the
 * user just named rather than a recents row to repair, so it goes to
 * {@link openOrOfferInit}, which offers to make it a repository or says why it can't.
 * Those three differ only in what usage data records.
 * Resolves whether the switch was requested: false on a failure (which toasts),
 * when that offer is turned down (silent), and when a newer open or navigation
 * superseded this one (silent, but a folder that is no repository is named all the
 * same, and so is a repository made of one); a dirty
 * Settings may still hold the switch behind its Unsaved changes prompt, whose
 * Keep editing cancels it, and one with nothing unsaved but a save still
 * writing holds it until the save lands (a failed save, a later move or a newer
 * open drops it).
 * A `source: "recent"` click on a main row reopens the worktree its repo was
 * last left in, unless `opts.preferMain`, that repo is the open one, or the
 * worktree no longer checks out; every miss opens main silently. A recents
 * click retired by a newer open or a navigation before it starts opening
 * resolves false without recording its row, which would otherwise jump to the
 * top of recents after the user moved on; a superseded picker, terminal,
 * folder menu or relocate open still records its repo, and so does a submodule open
 * once it reaches this hook (useOpenSubmoduleAsRepo drops one retired during its own
 * probe).
 * Callers: the shared recents list, macOS File → Open Recent, the folder
 * picker in {@link usePickAndOpenRepo}, a launch from a terminal or a folder menu
 * (useLaunchRequests), and a submodule opened as its own repository through
 * useOpenSubmoduleAsRepo.
 */
export function useOpenRepoByPath() {
  const openRecorded = useOpenRecordedRepo();
  const removeRecent = useRemoveRecentRepo();
  const relocate = useRelocateRecentRepo();
  const settings = useSettings();
  const recentRepos = settings.data?.recentRepos;
  const queryClient = useQueryClient();

  // Counted when the switch lands, never at the request: a dirty Settings can
  // hold it, and Keep editing cancels it.
  const recordOpenAndTrack = useCallback(
    (
      info: RepoInfo,
      source: "recent" | "picker" | "terminal" | "folder_menu" | "relocate",
      stillCurrent: () => boolean,
      opts?: {
        recordAs?: RepoInfo;
        tab?: "pick";
        onApplied?: (opened: RepoInfo) => void;
        beforeSwitch?: () => Promise<void>;
      },
    ) =>
      openRecorded(info, stillCurrent, {
        ...opts,
        onApplied: () => {
          track({ name: "repo_opened", properties: { source } });
          opts?.onApplied?.(info);
        },
      }),
    [openRecorded],
  );

  // A recents row whose folder moved: pick the new folder, validate it, repoint
  // the existing row in place (preserving alias + probed metadata), then open.
  const locateAndReopen = useCallback(
    async (oldPath: string) => {
      const picked = await openDialog({
        directory: true,
        title: "Locate repository",
      });
      if (typeof picked !== "string") return;
      try {
        const info = await validateRepo(picked);
        // Any git repo validates, but the OLD folder is gone so we can't verify
        // it's the SAME repo — picking a different one would irreversibly fold
        // this repo's app data into another's identity keys. Confirm first (the
        // house rule for destructive paths). The name comes from the recents row
        // (alias or name), else the moved folder's basename.
        const oldRow = recentRepos?.find((r) => r.path === oldPath);
        const oldName =
          (oldRow && repoDisplayName(oldRow)) || repoNameFromPath(oldPath);
        const confirmed = await useConfirm.getState().ask({
          title: `Relocate "${oldName}"?`,
          body: `GitDesktop will point this entry at ${info.root} — its alias, local PRs, issues, review history, and settings will follow the folder. If this is a different repository, that data is merged in and can't be undone.`,
          confirmLabel: "Relocate",
          scope: "app",
        });
        if (!confirmed) return;
        // Claimed past the prompt, which the user answers in place: the window
        // this guards is the relocate, re-home, and open that follow.
        const stillCurrent = claimRepoOpen();
        // Best-effort, like the addRecent write below — a settings failure must
        // never block opening. Repoint before addRecent so the follow-up write
        // finds the row at its new path and just refreshes name/order.
        await relocate
          .mutateAsync({ oldPath, newPath: info.root })
          .catch(() => undefined);
        // Re-home every per-repo app-data store (local PRs/issues, review history,
        // automations, Jira link, …) onto the new location's identity key. Purely
        // best-effort — a migration failure must never block opening the repo.
        await migrateRepoData(oldPath, info.root).catch(() => undefined);
        // The task config is cached under one global key, and a save made from a
        // pre-migration snapshot would persist the old scope keys back over the
        // re-home — in their identity form, which folding won't repair. Reset
        // rather than invalidate: observers drop to pending (a brief skeleton)
        // instead of serving stale tasks through the refetch. Not awaited, so it
        // can never hold up the open.
        void queryClient
          .resetQueries({ queryKey: scriptsKeys.config })
          .catch(() => undefined);
        // Agent sessions, and the unsent message with them. Not awaited: the
        // backend can be busy with other sessions, and the open doesn't need it.
        void relocateRepo(oldPath, info.root).then(
          sayLeftBehind,
          sayNotRelocated,
        );
        await recordOpenAndTrack(info, "relocate", stillCurrent);
      } catch (e) {
        if (isAppError(e) && e.kind === "notARepo") {
          // The picked folder isn't a repo — no Locate/Remove actions here (no
          // recursion; the original row is still in the list to re-offer).
          toast.error(`${picked} is not a git repository.`);
        } else {
          toastError(e);
        }
      }
    },
    [relocate, recordOpenAndTrack, recentRepos, queryClient],
  );

  return useCallback(
    async (
      path: string,
      source: "recent" | "picker" | "terminal" | "folder_menu" = "recent",
      // Claimed before validating (a default evaluates at call entry), so the
      // latest intent wins: a newer open retires this one even when that newer
      // open then fails. A caller with awaits of its own ahead of this call
      // claims before them and passes the claim.
      stillCurrent: () => boolean = claimRepoOpen(),
      // true = the Shift escape / "Open in main workspace": never redirect.
      // `onApplied` gets the repository opened, only once the switch lands.
      // `beforeSwitch` runs before the switch, and before an offer to make the folder
      // a repository as well.
      opts?: {
        preferMain?: boolean;
        tab?: "pick";
        onApplied?: (opened: RepoInfo) => void;
        beforeSwitch?: () => Promise<void>;
      },
    ): Promise<boolean> => {
      // Pinned at the request: every later step compares against the repo that
      // was open when the user clicked, never wherever the app has moved since.
      const openPathPinned = useUiStore.getState().repoPath;
      try {
        const info = await validateRepo(path);
        // A retired recents click records nothing: its row would jump to the
        // top of recents after the user moved on (a newer open or navigation).
        if (source === "recent" && !stillCurrent()) return false;
        if (source === "recent" && !opts?.preferMain) {
          // Unbounded: a click over a cold, empty snapshot would open main,
          // whose landing then overwrites the remembered worktree.
          await lastCheckoutReady();
          if (!stillCurrent()) return false;
          // Re-read on the write chain so an earlier landing still queued, or
          // another instance's newer record, is seen. Past the bound the click
          // goes on, so a queued write slower than that can still read stale.
          await settleWithin([refreshLastCheckout()], RECORD_REFRESH_BOUND_MS);
          if (!stillCurrent()) return false;
          const record = findReopenRecord(
            getLastCheckoutSnapshot(),
            info.root,
            openPathPinned,
            Date.now(),
          );
          if (record) {
            const target = await resolveRedirectTarget(
              queryClient,
              record,
              info.root,
              openPathPinned,
              stillCurrent,
            );
            // Retired: record nothing, as above. A failed redirect opens the
            // clicked main row.
            if (!stillCurrent()) return false;
            if (target)
              return await recordOpenAndTrack(target, source, stillCurrent, {
                recordAs: info,
                tab: opts?.tab,
                onApplied: opts?.onApplied,
                beforeSwitch: opts?.beforeSwitch,
              });
          }
        }
        return await recordOpenAndTrack(info, source, stillCurrent, {
          tab: opts?.tab,
          onApplied: opts?.onApplied,
          beforeSwitch: opts?.beforeSwitch,
        });
      } catch (e) {
        if (isAppError(e) && e.kind === "notARepo") {
          if (source !== "recent") {
            // The user is acting on a folder they just named, not on a recents
            // row, so the row-repair actions (Locate/Remove) don't apply here.
            return await openOrOfferInit(
              path,
              stillCurrent,
              openRecorded,
              (info, claim) =>
                recordOpenAndTrack(info, source, claim, {
                  tab: opts?.tab,
                  onApplied: opts?.onApplied,
                  beforeSwitch: opts?.beforeSwitch,
                }),
              opts?.beforeSwitch,
            );
          } else {
            toast.error(`${path} is no longer a git repository.`, {
              duration: 10_000,
              action: {
                label: "Locate…",
                onClick: () => void locateAndReopen(path),
              },
              cancel: {
                label: "Remove",
                onClick: () =>
                  void removeRecent.mutateAsync(path).catch(() => undefined),
              },
            });
          }
        } else {
          // A folder git can't read is still a repository: git's own message,
          // and no Locate/Remove offer to drop it from recents.
          const row = recentRepos?.find((r) => r.path === path);
          const name = (row && repoDisplayName(row)) || repoNameFromPath(path);
          toastComposedError({
            title: `Couldn't open ${name}`,
            errors: [e],
            description: presentError(e).summary,
          });
        }
        return false;
      }
    },
    [
      openRecorded,
      recordOpenAndTrack,
      locateAndReopen,
      removeRecent,
      recentRepos,
      queryClient,
    ],
  );
}

/**
 * The validated worktree a recents click on `clickedRoot`'s row reopens, or
 * null for main. Reads the open repo's identity beside a FRESH list (no
 * staleTime: a removed worktree must show), then requires the candidate to
 * validate as its own root under the record's identity, since another repo
 * may live at the remembered path now. That identity is asked of git past the
 * memo, and an in-window memo answer contradicting it (under either the
 * record's spelling or the validated root's) opens main instead. Null once
 * `stillCurrent` fails.
 */
async function resolveRedirectTarget(
  queryClient: QueryClient,
  record: ReopenRecordView,
  clickedRoot: string,
  openPathPinned: string | null,
  stillCurrent: () => boolean,
): Promise<RepoInfo | null> {
  const [openIdentity, worktrees] = await Promise.all([
    openPathPinned === null
      ? null
      : repoIdentityStrict(openPathPinned).catch(() => "unresolved" as const),
    queryClient
      .fetchQuery({ ...userWorktreesOptions(clickedRoot), retry: false })
      .catch(() => null),
  ]);
  if (!stillCurrent()) return null;
  const candidate = resolveReopenTarget({
    clickedRoot,
    record,
    preferMain: false,
    openIdentity,
    worktrees,
  });
  if (candidate === null) return null;
  const info = await validateRepo(candidate).catch(() => null);
  if (!stillCurrent() || info === null) return null;
  if (normPath(info.root) !== normPath(candidate)) return null;
  // Git is asked past the memo to catch a replaced folder, and the memo must
  // agree too: the landing's stores key on it, so a contradicted memo opens main.
  const landed = await repoIdentityUnmemoized(candidate).catch(() => null);
  if (!stillCurrent() || landed === null) return null;
  const want = normPath(record.identity);
  if (normPath(landed) !== want) return null;
  // The memo keys raw spellings and the landing opens `info.root`, so both are
  // checked. An in-window answer naming another repo (or the raw-path
  // no-identity fallback) vetoes, since the landing would key on it; one older
  // than the TTL re-resolves at landing whenever git answers, and can't
  // mis-key the landing.
  const contradicted = [candidate, info.root].some((key) =>
    identityContradictsWithin(key, record.identity),
  );
  return contradicted ? null : info;
}

/** `//server/share` of a {@link normPath} network path; "" for a local one. */
const networkShare = (path: string): string =>
  /^\/\/[^/]+\/[^/]+/.exec(path)?.[0] ?? "";

/** The identity of the repository at `repoPath`, or the last one learned for it; null
 *  when neither names one, as for a folder that is gone, or with a line break: git before
 *  2.31 prints `--path-format` back on a line of its own, so its answers never match. */
async function knownIdentity(repoPath: string): Promise<string | null> {
  const isNamed = (identity: string | undefined): identity is string =>
    identity !== undefined &&
    !identity.includes("\n") &&
    normPath(identity) !== normPath(repoPath);
  const resolved = await repoIdentityStrict(repoPath).catch(() => undefined);
  if (isNamed(resolved)) return resolved;
  const learned = peekRepoIdentity(repoPath);
  return isNamed(learned) ? learned : null;
}

/**
 * Whether the checkout at `root` answers another repository identity than
 * `repoPath`. Asked past the memo, which can predate a folder that was replaced. With
 * nothing to compare it says no, since opening the main workspace is the way out of a
 * worktree whose folder is gone. So it does across network shares, where one folder has
 * two spellings. Rejects when git can't answer for `root`.
 */
async function isAnotherRepository(
  root: string,
  repoPath: string,
): Promise<boolean> {
  const [theirs, ours] = await Promise.all([
    repoIdentityUnmemoized(root).then(normPath),
    knownIdentity(repoPath),
  ]);
  if (ours === null) return false;
  const known = normPath(ours);
  return networkShare(theirs) === networkShare(known) && theirs !== known;
}

/**
 * Switches the active repo to a linked worktree directory. A worktree's `.git`
 * is a pointer file, but `validateRepo` runs `rev-parse --show-toplevel`, which
 * resolves it to the worktree root — so opening it Just Works. Unlike
 * {@link useOpenRepoByPath} this does NOT record the path in recents: worktrees
 * are child checkouts of a repo already in the switcher, not first-class repos.
 *
 * Resolves true once the switch was REQUESTED — false when the open failed or
 * another repository stands at the path now (both toast), when the user switched
 * repos, navigated, or asked for another open meanwhile, or when `stillWanted`
 * retired it (all silent). A requested switch can still be held by a dirty
 * Settings, whose Keep editing cancels it, so a caller that reports the
 * navigation to the user does so from `opts.onApplied`, which runs only when the
 * switch lands, and `opts.stillValid` can refuse it as it applies. `opts.place`
 * is a {@link reserveRepoOpenOrder} this open claims instead of a fresh place, for
 * a caller that asks later whether it still stands. The guard reads the live repo
 * when this is CALLED, so a caller that awaits something else FIRST needs its own
 * check before calling.
 *
 * @param repoPath The repository whose worktree list named the paths this opens; the
 * check compares with it. Not the one on screen: a toast's button can be pressed after
 * the user went elsewhere.
 *
 * The returned open re-checks `stillWanted` after its awaits, for a caller that
 * sequences several opens: a newer one can start while those run, and the repo is
 * unchanged in that case, so only the caller knows it is stale. A standalone open
 * passes nothing.
 */
export function useOpenWorktree(repoPath: string) {
  const openRepo = useUiStore((s) => s.openRepo);
  const queryClient = useQueryClient();
  return useCallback(
    async (
      path: string,
      stillWanted?: () => boolean,
      {
        place,
        ...opts
      }: {
        onApplied?: () => void;
        stillValid?: (epochAtRequest: number) => boolean;
        place?: RepoOpenPlace;
      } = {},
    ) => {
      // `openRepo` writes GLOBAL navigation state, so it may only fire while the
      // app is still where this call started — the user can switch repositories,
      // open Settings, or start another open while the awaits below run, and an
      // unguarded write would yank them back into the previous repo's worktree.
      // The toasts stay unconditional: the open was refused wherever they are now.
      //
      // `stillWanted` covers what those checks can't: a caller sequencing
      // several opens (the branch switcher) can have the user pick again while
      // THIS open is pending, and nothing global moves in that case. A caller
      // whose open stands alone passes nothing.
      const firedOn = useUiStore.getState().repoPath;
      const stillCurrent = place ? place.claim() : claimRepoOpen();
      if (stillCurrent === null) return false;
      try {
        const info = await validateRepo(path);
        if (await isAnotherRepository(info.root, repoPath)) {
          toast.error(`Another repository is at ${path} now`, {
            description:
              "Git still lists that folder as a worktree, so it wasn't opened. To open the repository that is there now, use Open repository…",
            duration: 10_000,
          });
          return false;
        }
        await warmRepoShell(queryClient, info.root);
        if (useUiStore.getState().repoPath !== firedOn) return false;
        if (!stillCurrent()) return false;
        if (stillWanted && !stillWanted()) return false;
        openRepo(info, opts);
        return true;
      } catch (e) {
        toastError(e);
        return false;
      }
    },
    [openRepo, queryClient, repoPath],
  );
}

/**
 * Prompts for a local folder, then opens it as a repository (validate, record
 * in recents, switch to it). App is the sole caller — it registers this as the
 * `add-local-repository` action, and every surface offering "Open repository…"
 * dispatches that action rather than calling here.
 */
export function usePickAndOpenRepo() {
  const openByPath = useOpenRepoByPath();
  return useCallback(async () => {
    const path = await openDialog({
      directory: true,
      title: "Open repository",
    });
    if (typeof path === "string") await openByPath(path, "picker");
  }, [openByPath]);
}
