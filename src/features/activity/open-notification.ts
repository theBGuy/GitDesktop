import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  keepThenAddTab,
  NEW_TAB_DEPARTURE,
} from "@/features/repo-tabs/use-tab-open";
import {
  claimRepoOpen,
  repoOpenWatermark,
} from "@/features/repository/useOpenRepoByPath";
import { openAutomationResult } from "@/lib/automations/results";
import { validateRepo } from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import { repoIdentity } from "@/lib/git/repo-identity";
import type { RemoteLens, RepoInfo } from "@/lib/git/types";
import type { PrSection } from "@/lib/pulls/pr-section";
import { applyRepoLens } from "@/lib/repo-lens/queries";
import { captureDeparture } from "@/lib/repo-tabs/store";
import { loadSettings } from "@/lib/settings/api";
import {
  markNotificationRead,
  type NotificationClick,
  type NotificationKind,
  type NotificationTarget,
} from "@/lib/stores/notifications";
import { type ActiveRun, taskFolderKey } from "@/lib/stores/taskRun";
import { isRepoTab, useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { toastError } from "@/lib/toast";

/** Click generation, shared by the bell's rows and OS notification clicks so the
 *  newest click of either wins. Module-scoped because the panel unmounts as the
 *  click closes the popover: a continuation compared against a fresh component
 *  ref would pass its own check and navigate the app by itself. */
let clickGen = 0;

type RoutedTarget = Extract<
  NotificationTarget,
  { type: "pr" | "run" | "agent" | "repo" }
>;

/** Whether a notification's plain click opens a repository, so "Open in new
 *  tab" applies to it; `openNotification` routes exactly these. A positive list: a
 *  hydrated row can carry a target type this build does not route. */
export function opensRepository(
  target: NotificationTarget | undefined,
): target is RoutedTarget {
  const type = target?.type;
  return type === "pr" || type === "run" || type === "agent" || type === "repo";
}

/** Whether a click on a notification has anything to open: a stored automation
 *  result, or a target {@link opensRepository} routes. */
export function opensSomething(
  target: NotificationTarget | undefined,
): boolean {
  if (target?.type === "automation-result")
    return typeof target.id === "string";
  return opensRepository(target);
}

/** A live checkout a notification can be opened in. */
interface LiveTarget {
  repoPath: string;
  repoName: string;
}

/** How far down the repo list the last rung looks. The scan is serial git work
 *  behind an already-closed popover, so a match further back than this would read
 *  as a dead click. */
const MAX_RECENTS_SCANNED = 10;

/** Split a path's parent off, or null when it has none — the identity key is the
 *  repo's common git dir, so its parent is the main working tree. */
function parentDir(p: string): string | null {
  const cut = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return cut > 0 ? p.slice(0, cut) : null;
}

/** Whether a live checkout is the repository `stamp` names. Three-valued because
 *  `repoIdentity` answers from memory or with a path stand-in rather than
 *  rejecting, so that equality is UNKNOWN, never a mismatch. Resolve only paths
 *  `validateRepo` has proven live: a dead one's answer is not a fresh fact.
 *  Casefolded `normPath` and the resolver's shared bounded memo are both the
 *  app-wide identity idiom — diverging from either navigates by an identity no
 *  store keys on. */
async function identityVerdict(
  repoPath: string,
  stamp: string,
): Promise<"match" | "mismatch" | "unknown"> {
  const id = await repoIdentity(repoPath);
  if (normPath(id) === normPath(repoPath)) return "unknown";
  return normPath(id) === normPath(stamp) ? "match" : "mismatch";
}

/**
 * Resolve a live checkout for `n`. Its `repoPath` is the checkout captured at emit
 * time, so a worktree removed since turns every row from it into a dangling
 * pointer — following it opens the app in a directory that no longer exists.
 * `repoId` (the worktree-stable identity key) is what survives that, so the ladder
 * tries: the captured path, the repo on screen, the main checkout, then the repo
 * list. Answers null when nothing live matches, which the caller reports instead
 * of navigating — a refusal writes no state.
 *
 * `superseded` is consulted after every await: a later click must not have its
 * navigation stomped by an earlier one settling. Every comparison goes through
 * `normPath` — the keys are forward-slashed as git prints them while the ui store
 * holds `validate_repo`'s backslashed spelling, and Windows compares paths
 * case-insensitively.
 */
async function resolveLiveTarget(
  n: NotificationClick,
  superseded: () => boolean,
): Promise<LiveTarget | null> {
  // Hydrated rows are untrusted, so narrow at use; a row from before the field
  // existed carries none and can only take the captured path or be refused.
  const stamp = typeof n.repoId === "string" ? n.repoId : undefined;
  const captured = await validateRepo(n.repoPath).catch(() => null);
  if (superseded()) return null;
  if (captured) {
    if (stamp === undefined) {
      // With no identity to check, only the stored folder itself is that
      // repository: git's walk-up answers an ENCLOSING repo for a folder that
      // is no longer one, and its pull requests and runs are someone else's.
      if (normPath(captured.root) !== normPath(n.repoPath)) return null;
      return { repoPath: captured.root, repoName: captured.name };
    }
    // Belt check: a folder recreated at the same path is a DIFFERENT repository,
    // so a mismatch falls into the ladder. An unknown identity stands only for the
    // stored folder itself; an enclosing root the walk-up found must match.
    const verdict = await identityVerdict(captured.root, stamp);
    if (superseded()) return null;
    const sameFolder = normPath(captured.root) === normPath(n.repoPath);
    if (verdict === "match" || (verdict === "unknown" && sameFolder)) {
      return { repoPath: captured.root, repoName: captured.name };
    }
  }
  if (stamp === undefined) return null;

  // The repo on screen, retargeted in place: passing the ui store's own spelling
  // keeps the navigators' repo compare equal, so no CROSS_REPO_RESET fires and
  // the user's other selections survive. Validated first — it may ITSELF be the
  // deleted worktree, and the resolver must only ever see a live path.
  const cur = useUiStore.getState().repoPath;
  // The first rung found the stored folder resolving to an enclosing repository,
  // and the identity memo can still answer the stamp for that dead path, so the
  // same folder on screen is not taken here (the stored folder only).
  const storedFolderGone =
    captured !== null &&
    normPath(captured.root) !== normPath(n.repoPath) &&
    cur !== null &&
    normPath(cur) === normPath(n.repoPath);
  if (cur && !storedFolderGone) {
    const info = await validateRepo(cur).catch(() => null);
    if (superseded()) return null;
    if (info) {
      const verdict = await identityVerdict(cur, stamp);
      if (superseded()) return null;
      if (verdict === "match") {
        return {
          repoPath: cur,
          repoName: useUiStore.getState().repoName ?? info.name,
        };
      }
    }
  }

  // The main checkout, whose working tree is the identity key's parent. Navigate
  // with the RETURNED root, never the raw parent: identity keys are
  // forward-slashed while the ui store holds the backslashed spelling, and a
  // mismatched target reads as a repo switch — firing a CROSS_REPO_RESET and
  // re-keying every path-keyed derivative. Proven like any other candidate, since
  // `validate_repo` walks UPWARD and can answer an enclosing repo.
  const main = parentDir(stamp);
  if (main) {
    const info = await validateRepo(main).catch(() => null);
    if (superseded()) return null;
    if (info) {
      const verdict = await identityVerdict(info.root, stamp);
      if (superseded()) return null;
      if (verdict === "match") {
        return { repoPath: info.root, repoName: info.name };
      }
    }
  }

  // Any other clone in the repo list, most recent first.
  const recents = await loadSettings()
    .then((s) => s.recentRepos.slice(0, MAX_RECENTS_SCANNED))
    .catch(() => []);
  if (superseded()) return null;
  for (const entry of recents) {
    const info = await validateRepo(entry.path).catch(() => null);
    if (superseded()) return null;
    if (!info) continue;
    const verdict = await identityVerdict(info.root, stamp);
    if (superseded()) return null;
    if (verdict === "match") {
      return { repoPath: info.root, repoName: info.name };
    }
  }
  return null;
}

/** PR sub-tab a notification's click-through lands on, per event kind. Kinds not
 *  listed get no override (the user's current tab stands) — deliberate for the
 *  checks family, whose rollup renders in the PR header above the tab strip and
 *  is therefore already on screen from every section. A `review-failed` from an
 *  *automation* still points at Review even though the panel shows idle: those
 *  runs use a separate `auto:<n>` key namespace, but Review is where the Run
 *  button lives. `review-posted` means the automation already posted the review
 *  as a PR comment, so it lives in the Conversation timeline; `review-ready` is
 *  saved to the review panel un-posted, so Review is its landing. Read with a
 *  row's plain-string kind — a hydrated row can carry a kind from an older
 *  build, so a lookup must miss, never fail. */
const KIND_SECTION: Partial<Record<NotificationKind, PrSection>> = {
  "review-ready": "review",
  "review-posted": "conversation",
  "review-failed": "review",
  "pr-opened": "conversation",
  "pr-merged": "conversation",
  "pr-closed": "conversation",
  "pr-approved": "conversation",
  "pr-changes-requested": "conversation",
  "pr-review": "conversation",
  "pr-comment": "conversation",
  "review-requested": "conversation",
};

/** Marks the click's inbox row read; a click with no delivered row has none. */
export function markClickRead(n: NotificationClick) {
  if (n.id !== undefined) markNotificationRead(n.id);
}

/** Opens what a notification is about, for a bell row and an OS click alike.
 *  `refused`, asked once a click that still stands has settled its awaits, opens
 *  nothing when true (the caller said why). A later navigator hold isn't covered. */
export function openNotification(
  n: NotificationClick,
  {
    queryClient,
    onClose,
    newTab = false,
    refused,
  }: {
    queryClient: QueryClient;
    onClose: () => void;
    newTab?: boolean;
    refused?: () => boolean;
  },
) {
  const { openPr, openRun, openAgentTab, openRepoView } = useUiStore.getState();
  const t = n.target;
  // Claimed before the first await AND before every early return, so each click
  // supersedes a pending one. The store's `interactionEpoch` is the other half of
  // the guard: every user navigation or selection action bumps it, so a settled
  // continuation strands instead of yanking the user off a newer choice of theirs.
  // The navigators bump only AFTER the final check below, so this click's own
  // landing can't strand itself — a popover click that goes on to navigate is one
  // user action, counted once.
  const gen = ++clickGen;
  const startEpoch = useUiStore.getState().interactionEpoch;
  // Synchronous, ahead of the awaits: the popover closes on the click itself,
  // never a resolution later.
  onClose();
  if (t?.type === "automation-result") {
    if (typeof t.id === "string") {
      // Not a claim: showing a result opens no repository, so it yields to a
      // newer open without retiring a pending one.
      const noNewerOpen = repoOpenWatermark();
      // The stamped identity is the store key the result was written under, so
      // a result stays readable after its checkout is gone.
      void openAutomationResult(
        n.repoPath,
        t.id,
        typeof n.repoId === "string" ? n.repoId : undefined,
        () => {
          if (gen !== clickGen || !noNewerOpen() || refused?.()) return false;
          // Only now: a click that was overtaken or refused keeps its row unread.
          markClickRead(n);
          return true;
        },
      );
    }
    return;
  }
  if (!opensRepository(t)) {
    // Nowhere to navigate (no target, or a kind this build doesn't route) —
    // the click is still an acknowledgement, as it has always been.
    markClickRead(n);
    return;
  }
  // Claimed here, before the first await but after the arms that never open
  // a repo, so only a navigating click retires a pending open (the picker, a
  // held jump); one claimed during the resolve retires this click in turn.
  // Read only ahead of the navigator call, never in its `stillValid`: the
  // navigator claims again, which would retire this one.
  const claimed = claimRepoOpen();
  const departure = newTab
    ? NEW_TAB_DEPARTURE
    : captureDeparture(useUiStore.getState().repoPath);
  const superseded = () =>
    gen !== clickGen ||
    useUiStore.getState().interactionEpoch !== startEpoch ||
    !claimed();
  void (async () => {
    const target = await resolveLiveTarget(n, superseded);
    // A new-tab jump adds the target's tab before the check below, which then
    // also covers that wait; a late or failed add opens nothing.
    let tabReady = true;
    if (newTab && target !== null && !superseded()) {
      const tab = await keepThenAddTab({
        path: target.repoPath,
        name: target.repoName,
      });
      tabReady = tab !== "late" && tab !== "failed";
    }
    if (superseded()) return;
    if (refused?.()) return;
    if (!target) {
      // Unread by design: the row is the retry affordance once the user has a
      // checkout of that repo open again.
      toast.info(
        `The checkout for ${n.repoName} no longer exists, and no other copy was found — nothing was opened.`,
      );
      return;
    }
    if (!tabReady) return;
    // The check above covers SCHEDULING this landing; `stillValid` re-checks when
    // the navigator applies it, which can be after the call returns (crossfaded
    // or not) — generation for a later notification click, epoch for any OTHER
    // user action in that window. The epoch is comparable only because
    // the navigator hands back the value its own synchronous bump produced; this
    // landing's beforeSelect (the lens apply) never bumps.
    const stillValid = (epochAtRequest: number) =>
      gen === clickGen &&
      useUiStore.getState().interactionEpoch === epochAtRequest;
    // Every arm below marks the row read only through `onApplied`, so it
    // reads once its landing applies: a dirty Settings can hold the jump and
    // Keep editing cancel it, a superseded landing never applies, and an
    // agent or named-tab landing redirected to the first shown tab skips it,
    // so in each case the row stays the retry.
    if (t.type === "run") {
      openRun({
        ...target,
        runId: t.runId,
        carryHistory: true,
        stillValid,
        departure,
        onApplied: () => markClickRead(n),
      });
      return;
    }
    if (t.type === "agent") {
      openAgentTab({
        ...target,
        carryHistory: true,
        stillValid,
        departure,
        onApplied: () => markClickRead(n),
      });
      return;
    }
    if (t.type === "repo") {
      openRepoView({
        ...target,
        tab: isRepoTab(t.tab) ? t.tab : undefined,
        carryHistory: true,
        stillValid,
        departure,
        onApplied: () => markClickRead(n),
      });
      return;
    }
    // Land under the lens the event happened under — a fork's two lenses
    // surface different pull requests at the same ref. Session-only
    // (`persist: false`): a click is navigation, not a choice of lens, so the
    // switcher's stored preference is what later sessions still open on.
    // Only for REMOTE rows — a local PR is lens-independent, so applying one
    // there would be a side effect its navigation never implied. Hydrated
    // rows are untrusted, so narrow the stored value the way the lens reader
    // does; a row from before the field existed carries none and keeps
    // today's behavior (whichever lens the repo already sits on). Keyed on the
    // RESOLVED checkout — the lens cache is per checkout path, so writing it
    // under the captured one is a key nothing reads; every rung of the ladder
    // shares this repo's common git dir, so the lens stays meaningful.
    let applyLens: (() => void) | undefined;
    if (t.kind === "remote" && t.lens !== undefined) {
      const lens: RemoteLens = t.lens === "upstream" ? "upstream" : "origin";
      applyLens = () =>
        applyRepoLens(queryClient, target.repoPath, lens, {
          // A sibling selection minted under the other lens would outlive the
          // flip; openPr's own set lands this PR in the same commit.
          clearSelections: true,
          persist: false,
        });
    }
    openPr({
      ...target,
      kind: t.kind,
      ref: t.ref,
      section: KIND_SECTION[n.kind as NotificationKind] ?? null,
      // Hydrated rows are untrusted here too — a non-string can't address a
      // review card, so it reads as "no reveal" rather than travelling on.
      reviewId: typeof t.reviewId === "string" ? t.reviewId : null,
      // Run inside openPr's view-transition callback, so the lens and the
      // selection reach the same commit; applied here it would land a render
      // early and fetch the new lens against the OLD number.
      beforeSelect: applyLens,
      carryHistory: true,
      stillValid,
      departure,
      onApplied: () => markClickRead(n),
    });
  })().catch(() => {
    // best-effort — an unexpected throw degrades the click to a no-op
  });
}

/** Opens a task run's folder on the Tasks tab, guarded like
 *  {@link openNotification} on the same click generation. The folder is validated
 *  first: openRepoView checks none, so a deleted one would open the repository
 *  view on a dead path. */
export function openTaskRun(
  run: ActiveRun,
  { onClose, newTab = false }: { onClose: () => void; newTab?: boolean },
) {
  const { openRepoView } = useUiStore.getState();
  const gen = ++clickGen;
  const startEpoch = useUiStore.getState().interactionEpoch;
  onClose();
  const claimed = claimRepoOpen();
  const departure = newTab
    ? NEW_TAB_DEPARTURE
    : captureDeparture(useUiStore.getState().repoPath);
  const superseded = () =>
    gen !== clickGen ||
    useUiStore.getState().interactionEpoch !== startEpoch ||
    !claimed();
  const missing = () =>
    toast.info(
      `The folder for ${run.repoName} is missing or is no longer a Git repository, so nothing was opened.`,
    );
  void (async () => {
    let info: RepoInfo;
    try {
      info = await validateRepo(run.folder);
    } catch (e) {
      if (superseded()) return;
      // Only a folder the backend answered is no repository is gone; any
      // other failure says what went wrong instead.
      if (isAppError(e) && e.kind === "notARepo") missing();
      else toastError(e);
      return;
    }
    // As in `openNotification`: the add runs before the check, which covers its wait.
    let tabReady = true;
    if (
      newTab &&
      taskFolderKey(info.root) === taskFolderKey(run.folder) &&
      !superseded()
    ) {
      const tab = await keepThenAddTab({
        path: info.root,
        name: run.repoName,
      });
      tabReady = tab !== "late" && tab !== "failed";
    }
    if (superseded()) return;
    const key = taskFolderKey(run.folder);
    // A walk-up to an enclosing repository is not the run's folder either.
    if (taskFolderKey(info.root) !== key) {
      missing();
      return;
    }
    if (!tabReady) return;
    // The folder on screen keeps the store's own spelling, so the navigator's
    // repo compare stays equal and no CROSS_REPO_RESET fires.
    const cur = useUiStore.getState();
    const target =
      cur.repoPath !== null && taskFolderKey(cur.repoPath) === key
        ? { repoPath: cur.repoPath, repoName: cur.repoName ?? run.repoName }
        : { repoPath: info.root, repoName: run.repoName };
    const stillValid = (epochAtRequest: number) =>
      gen === clickGen &&
      useUiStore.getState().interactionEpoch === epochAtRequest;
    openRepoView({
      ...target,
      tab: "tasks",
      carryHistory: true,
      stillValid,
      departure,
    });
  })().catch(() => {
    // best-effort — an unexpected throw degrades the click to a no-op
  });
}
