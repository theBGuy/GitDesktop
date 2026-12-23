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
import { repoOriginPath, validateRepo } from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import {
  peekRepoIdentity,
  repoIdentityUnmemoized,
} from "@/lib/git/repo-identity";
import type { RemoteLens, RepoInfo, RepoOrigin } from "@/lib/git/types";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import { withDeadline } from "@/lib/local-landing/deadline";
import type { PrSection } from "@/lib/pulls/pr-section";
import {
  applyRepoLens,
  refreshUpstreamLens,
  type UpstreamLensGap,
  upstreamLensGap,
} from "@/lib/repo-lens/queries";
import { captureDeparture } from "@/lib/repo-tabs/store";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import {
  AI_NOTIFICATION_KINDS,
  hasNotification,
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
): target is
  | RoutedTarget
  | Extract<NotificationTarget, { type: "automation-result" }> {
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

/** Whether a live checkout is the repository `stamp` names, on git's own answer: the
 *  memo outlives a folder another repository took over, so it never settles a match.
 *  Git answering the path itself found no repository there, a mismatch like any
 *  other. Only a failed read is "unknown", and not even that where the memo last held
 *  another repository. Casefolded `normPath` is the app-wide path compare. */
async function identityVerdict(
  repoPath: string,
  stamp: string,
): Promise<"match" | "mismatch" | "unknown"> {
  const names = (id: string, other: string) => normPath(id) === normPath(other);
  const fresh = await repoIdentityUnmemoized(repoPath).catch(() => null);
  if (fresh !== null) return names(fresh, stamp) ? "match" : "mismatch";
  const known = peekRepoIdentity(repoPath);
  return known === undefined || names(known, stamp) || names(known, repoPath)
    ? "unknown"
    : "mismatch";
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
  // deleted worktree. It must be its own root: the store holds the root the open
  // validated, so another answer is an enclosing repository, and landing here would
  // keep the dead folder.
  const cur = useUiStore.getState().repoPath;
  if (cur) {
    const info = await validateRepo(cur).catch(() => null);
    if (superseded()) return null;
    if (info && normPath(info.root) === normPath(cur)) {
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

/** Whether `n` is about an AI feature the user has hidden, saying so when it is.
 *  Read from the settings cache at each ask, since a save can land while the click
 *  waits; with no settings cached nothing counts as hidden. */
export function refusedByHiddenAi(
  queryClient: QueryClient,
  n: NotificationClick,
): boolean {
  if (!AI_NOTIFICATION_KINDS.has(n.kind)) return false;
  const settings = queryClient.getQueryData<AppSettings>(settingsKeys.settings);
  if (!settings?.hideAi) return false;
  toast.info("AI features are hidden, so nothing was opened.");
  return true;
}

/** Whether an open dialog refuses `click`, the bell's or the OS's, saying so when it
 *  does: one opened since the click can hold a draft the opening would drop. At a
 *  landing Settings' unsaved-changes prompt doesn't count, since a jump it held
 *  resumes as the user answers it, while it is still open. Any other does: Settings
 *  also holds a jump in silence behind a write. */
export function refusedByDialog(
  click: NotificationClick,
  atLanding = false,
): boolean {
  if (!anyOpenModal({ ignoreLeavePrompt: atLanding })) return false;
  toast.info(
    hasNotification(click.id)
      ? "A dialog is open, so the notification wasn't opened. Close the dialog, then open it from the bell."
      : "A dialog is open, so the notification wasn't opened.",
  );
  return true;
}

/** How long an upstream pull request's click waits for the reads its landing rests
 *  on. They go on past it, and a forge status that answers late is what a second
 *  click finds; the remotes are read again on every click. */
const UPSTREAM_READ_BUDGET_MS = 5_000;

/** How one of those reads ended: a failure keeps its error for the notice. */
type UpstreamRead<T> = { value: T } | "late" | { error: unknown };

/** Each read waits on its own, so one's failure or delay can't drop the other's
 *  answer. */
function readBy<T>(
  read: Promise<T>,
  deadline: number,
): Promise<UpstreamRead<T>> {
  return withDeadline<UpstreamRead<T>>(
    read.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    ),
    deadline,
    "late",
  );
}

/** The reads for every upstream click: the lens gate's caches, and the `upstream`
 *  remote, whose `provider` is still `origin`'s. */
interface UpstreamReads {
  lens: UpstreamRead<void>;
  remote: UpstreamRead<RepoOrigin>;
}

/** Why an upstream pull request can't open in the checkout `name`; "late" is the
 *  spent {@link UPSTREAM_READ_BUDGET_MS}, "repointed" {@link refusedByProject}'s. */
const UPSTREAM_REFUSAL: Record<
  UpstreamLensGap | "late",
  (name: string) => string
> & {
  repointed: (name: string, project: string, now: string) => string;
} = {
  noRemote: (name) =>
    `This pull request is in the upstream repository, and ${name} has no upstream remote now, so nothing was opened.`,
  notGitHub: (name) =>
    `This pull request is in the upstream repository, and ${name} isn't a GitHub repository now, so nothing was opened.`,
  rateLimited: (name) =>
    `This pull request is in the upstream repository, and ${name} can't be checked while GitHub's API rate limit is in effect, so nothing was opened. Try again later.`,
  unconfirmed: (name) =>
    `This pull request is in the upstream repository, and GitDesktop couldn't confirm access to GitHub for ${name}, so nothing was opened. Check your GitHub sign-in.`,
  unread: (name) =>
    `This pull request is in the upstream repository, and ${name} has to be checked with GitHub again, so nothing was opened. Try again.`,
  late: (name) =>
    `This pull request is in the upstream repository, and ${name} couldn't be checked in time, so nothing was opened. Try again.`,
  repointed: (name, project, now) =>
    `This notification is about ${project}, and ${name}'s upstream remote now points to ${now}, so nothing was opened.`,
};

/** Whether `read` ended without its answer, saying why when it did. */
function refusedByRead(
  target: LiveTarget,
  read: UpstreamRead<unknown>,
): boolean {
  if (read === "late") {
    toast.info(UPSTREAM_REFUSAL.late(target.repoName));
    return true;
  }
  if ("error" in read) {
    toastError(read.error);
    return true;
  }
  return false;
}

/** Whether `target`'s `origin` is on another host than GitHub, saying so when it is.
 *  The view reads by `origin`'s host, where the lens means nothing, so it would show
 *  that host's request of the same number. "" is a missing remote, not a host. */
function refusedByProvider(target: LiveTarget, provider: string): boolean {
  if (provider === "github" || provider === "") return false;
  toast.info(UPSTREAM_REFUSAL.notGitHub(target.repoName));
  return true;
}

/** Whether `target`'s upstream remote, naming `now`, has left the `project` an
 *  upstream pull request is in, saying so when it has. Only the path is compared:
 *  the host changes with the address's form (an ssh alias), not the project.
 *  `now` can be up to five seconds old (`REMOTE_URL_TTL`, remotes.rs), so the view's
 *  own later read can be newer, and a change made outside the app while a landing is
 *  held goes unseen. */
function refusedByProject(
  target: LiveTarget,
  project: string,
  now: string,
): boolean {
  if (now.toLowerCase() === project.toLowerCase()) return false;
  toast.info(
    now === ""
      ? UPSTREAM_REFUSAL.noRemote(target.repoName)
      : UPSTREAM_REFUSAL.repointed(target.repoName, project, now),
  );
  return true;
}

/** Whether `target`'s view would read an upstream pull request's number on the fork
 *  instead, saying why when it would. */
function refusedByLens(queryClient: QueryClient, target: LiveTarget): boolean {
  const gap = upstreamLensGap(queryClient, target.repoPath);
  if (gap === null) return false;
  toast.info(UPSTREAM_REFUSAL[gap](target.repoName));
  return true;
}

/** Opens what a notification is about, for a bell row and an OS click alike. A click
 *  that still stands asks for open dialogs right before a stored result shows, or
 *  once its awaits settle and again as its landing applies. */
export function openNotification(
  n: NotificationClick,
  {
    queryClient,
    onClose,
    newTab = false,
  }: {
    queryClient: QueryClient;
    onClose: () => void;
    newTab?: boolean;
  },
) {
  const { openPr, openRun, openAgentTab, openRepoView } = useUiStore.getState();
  const t = n.target;
  // The click is still an acknowledgement, but it opens nothing, so it returns
  // ahead of the generation and an earlier click still waiting keeps its jump.
  if (!opensSomething(t)) {
    onClose();
    markClickRead(n);
    return;
  }
  // Claimed before the first await and before either arm, so each click with
  // something to open supersedes a pending one. The store's `interactionEpoch` is
  // the other half of the guard: every user navigation or selection action bumps
  // it, so a settled continuation strands instead of yanking the user off a newer
  // choice of theirs.
  // The navigators bump only AFTER the final check below, so this click's own
  // landing can't strand itself — a popover click that goes on to navigate is one
  // user action, counted once.
  const gen = ++clickGen;
  const startEpoch = useUiStore.getState().interactionEpoch;
  // Synchronous, ahead of the awaits: the popover closes on the click itself,
  // never a resolution later.
  onClose();
  if (t.type === "automation-result") {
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
        if (gen !== clickGen || !noNewerOpen()) return false;
        if (refusedByHiddenAi(queryClient, n) || refusedByDialog(n))
          return false;
        // Only now: a click that was overtaken or refused keeps its row unread.
        markClickRead(n);
        return true;
      },
    );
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
    // Until the view's own gate holds, it shows the fork's pull request of the same
    // number, so an upstream one waits here for the reads that gate rests on, and for
    // the remote's: its provider, and its project when the stamp (untrusted, as
    // `repoId`) says which one the pull request is in.
    const needsUpstream =
      t.type === "pr" && t.kind === "remote" && t.lens === "upstream";
    const project =
      needsUpstream && typeof t.upstreamProject === "string"
        ? t.upstreamProject
        : "";
    let reads: UpstreamReads | undefined;
    if (target !== null && needsUpstream && !superseded()) {
      const deadline = Date.now() + UPSTREAM_READ_BUDGET_MS;
      const [lens, remote] = await Promise.all([
        readBy(refreshUpstreamLens(queryClient, target.repoPath), deadline),
        readBy(repoOriginPath(target.repoPath, "upstream"), deadline),
      ]);
      reads = { lens, remote };
    }
    if (superseded()) return;
    if (refusedByHiddenAi(queryClient, n) || refusedByDialog(n)) return;
    if (!target) {
      // Unread by design: the row is the retry affordance once the user has a
      // checkout of that repo open again.
      toast.info(
        `The checkout for ${n.repoName} no longer exists, and no other copy was found — nothing was opened.`,
      );
      return;
    }
    if (reads) {
      const { lens, remote } = reads;
      if (refusedByRead(target, lens)) return;
      // With no project to compare, a click the remote didn't answer still lands.
      if (project !== "" && refusedByRead(target, remote)) return;
      if (typeof remote === "object" && "value" in remote) {
        const { provider, path } = remote.value;
        if (refusedByProvider(target, provider)) return;
        if (project !== "" && refusedByProject(target, project, path)) return;
      }
    }
    if (needsUpstream && refusedByLens(queryClient, target)) return;
    // A new-tab jump adds the target's tab only past every refusal above; a late
    // or failed add opens nothing, and the check below covers its wait.
    let tabReady = true;
    if (newTab) {
      const tab = await keepThenAddTab({
        path: target.repoPath,
        name: target.repoName,
      });
      tabReady = tab !== "late" && tab !== "failed";
    }
    if (superseded()) return;
    if (!tabReady) return;
    // The checks above cover SCHEDULING this landing; `stillValid` re-checks when
    // the navigator applies it, which can be after the call returns (crossfaded,
    // held on a warm-up or by Settings) — generation for a later notification
    // click, epoch for any OTHER user action in that window. The epoch is
    // comparable only because the navigator hands back the value its own
    // synchronous bump produced; this landing's beforeSelect (the lens apply)
    // never bumps. The refusals come last, so a stale landing says nothing.
    const stillValid = (epochAtRequest: number) =>
      gen === clickGen &&
      useUiStore.getState().interactionEpoch === epochAtRequest &&
      !refusedByHiddenAi(queryClient, n) &&
      !refusedByDialog(n, true) &&
      !(needsUpstream && refusedByLens(queryClient, target));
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
      section: Object.hasOwn(KIND_SECTION, n.kind)
        ? (KIND_SECTION[n.kind as NotificationKind] ?? null)
        : null,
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
