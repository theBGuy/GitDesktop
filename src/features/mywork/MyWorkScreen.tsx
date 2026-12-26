import { Toggle } from "@base-ui/react/toggle";
import {
  ArrowLeftIcon,
  ArrowSquareOutIcon,
  ArrowsClockwiseIcon,
  CheckIcon,
  CircleDashedIcon,
  CircleNotchIcon,
  DownloadSimpleIcon,
  GitPullRequestIcon,
} from "@phosphor-icons/react";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  defaultRangeExtractor,
  type Range,
  useVirtualizer,
} from "@tanstack/react-virtual";
import {
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ListRowSkeletons } from "@/components/list-row-skeleton";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { ProviderIcon } from "@/components/provider-icon";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup } from "@/components/ui/toggle-group";
import {
  OFFLINE_ROWS_NOTICE,
  offlinePendingMessage,
  refreshFailed,
} from "@/features/conversations/remote-section-state";
import { useFocusOnControlsSwap } from "@/features/diff/use-hidden-trigger-focus";
import { ExploreCloneDialog } from "@/features/explore/ExploreCloneDialog";
import {
  OPEN_IN_NEW_TAB,
  OPEN_IN_NEW_TAB_HELD,
} from "@/features/repo-tabs/strings";
import { dropHeldActivation } from "@/features/repo-tabs/strip-focus";
import {
  keepThenAddTab,
  NEW_TAB_DEPARTURE,
  newTabAddBusy,
  useNewTabAddBusy,
} from "@/features/repo-tabs/use-tab-open";
import { mergePinnedIndexes } from "@/features/repository/BranchSwitcherRows";
import { claimRepoOpen } from "@/features/repository/useOpenRepoByPath";
import { probeAndPersistVisibility } from "@/features/repository/useRepoVisibilityProbe";
import { clipTitleFromText } from "@/lib/clip-title";
import { copyText } from "@/lib/clipboard";
import {
  openContextMenuFromKey,
  suppressContextMenu,
} from "@/lib/context-menu";
import { composedErrorPresentation, presentError } from "@/lib/error-summary";
import { rateLimitSummary } from "@/lib/forge-backoff";
import {
  forgeClone,
  forgeRepoCloneUrl,
  gitRepoOwners,
  validateRepo,
} from "@/lib/git/api";
import { useForgeMyWork, useMyWorkSources } from "@/lib/git/queries";
import {
  type ForgeProvider,
  type MyWorkItem,
  type MyWorkReviewState,
  providerLabel,
  type RepoInfo,
} from "@/lib/git/types";
import { sameOpenCheckout } from "@/lib/git/worktree-default-path";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import {
  keepNonRowPressOffList,
  listKeyboardNav,
} from "@/lib/list-keyboard-nav";
import { resolveAtClick } from "@/lib/local-landing/click-proof";
import {
  LOCAL_LANDING_BUDGET_MS,
  withDeadline,
} from "@/lib/local-landing/deadline";
import {
  type LocalLandingTarget,
  openableMatches,
  openingStatus,
  PENDING_AFFORDANCE_MS,
  urlAuthority,
} from "@/lib/local-landing/match";
import {
  CANNOT_LAND_REASON,
  isCannotLand,
  type OpenKind,
  openKind,
} from "@/lib/local-landing/open-kind";
import {
  cachedRemoteIdentity,
  forkClonePaths,
  type RemoteIdentityOf,
  useRemoteIdentities,
} from "@/lib/local-landing/remote-identity";
import { type LocalLanding, originProven } from "@/lib/local-landing/resolve";
import {
  beginReviewClone,
  dismissAllReviewClones,
  dismissReviewClone,
  endReviewClone,
  isReviewCloneInFlight,
  reviewCloneKey,
  useReviewClonesInFlight,
} from "@/lib/local-landing/review-clones";
import { useMenuKeyFollowUpCanceller } from "@/lib/menu-key-follow-up";
import { openExternalUrl } from "@/lib/open-external-url";
import { PR_NOUN } from "@/lib/pulls/pr-state";
import { applyRepoLens } from "@/lib/repo-lens/queries";
import { captureDeparture } from "@/lib/repo-tabs/store";
import { persistRepoOwners, type RecentRepo } from "@/lib/settings/api";
import {
  settingsKeys,
  useAddRecentRepo,
  useSettings,
} from "@/lib/settings/queries";
import { useErrorDialog } from "@/lib/stores/error-dialog";
import { useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { parseableDate } from "@/lib/time";
import { toastError } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useFilterScroll } from "@/lib/use-filter-scroll";
import { cn } from "@/lib/utils";
import {
  filterMyWork,
  lateRowsMayMatch,
  MY_WORK_LISTBOX_ID,
  type MyWorkReviewPick,
  type MyWorkSource,
  type MyWorkTab,
  mergeMyWorkPages,
  myWorkFacets,
  myWorkMatchesKind,
  myWorkMatchesSource,
  myWorkMatchesText,
  myWorkOptionId,
  myWorkRef,
  myWorkSourceKey,
  myWorkSources,
  pendingRowMayMatch,
  reviewStateOf,
} from "./mywork-utils";

/** Stable empty default, so a settings read that hasn't landed doesn't hand a
 *  fresh array to every render. */
const NO_RECENTS: RecentRepo[] = [];

/** A request row's glyph name: its forge's own noun, capitalized. */
function requestLabel(provider: ForgeProvider): string {
  const noun = PR_NOUN[provider];
  return `${noun.charAt(0).toUpperCase()}${noun.slice(1)}`;
}

// Per-provider copy as Records rather than ternary chains, so adding a forge is
// one entry per surface and no sentence can silently keep another's wording.

const FETCH_NOTICE: Record<ForgeProvider, string> = {
  github: "Fetching from GitHub…",
  gitlab: "Fetching from GitLab…",
  bitbucket: "Fetching from Bitbucket…",
};

const FAILURE_NOTICE: Record<ForgeProvider, string> = {
  github:
    "GitHub couldn't be reached. Check that gh is installed and signed in.",
  gitlab: "GitLab couldn't be reached.",
  bitbucket: "Bitbucket couldn't be reached.",
};

const SIGN_IN_TITLE: Record<ForgeProvider, string> = {
  github: "GitHub CLI (gh) not found",
  gitlab: "GitLab CLI (glab) not found",
  bitbucket: "Bitbucket account not connected",
};

const SIGN_IN_BODY: Record<ForgeProvider, string> = {
  github:
    "Install the GitHub CLI (gh) and run gh auth login to see your pull requests and issues here.",
  gitlab:
    "Install the GitLab CLI (glab) and run glab auth login to see your merge requests and issues here.",
  bitbucket:
    "Add an Atlassian API token in Settings → Accounts to see your Bitbucket pull requests here.",
};

/** The failure kinds a sign-in fixes, so a lone broken provider can name the
 *  remedy instead of echoing an IPC message. Reached two ways: the sources
 *  probe reads local config, so a CLI uninstalled while its hosts file
 *  survives still enables the leg and fails here loudly; and a sign-out
 *  inside the probe's 5-minute window does the same. */
const SIGN_IN_KINDS = new Set([
  "ghNotFound",
  "glabNotFound",
  "bitbucketNotConfigured",
]);

/** The sources probe's own failure. Its command folds every provider probe to
 *  false internally, so reaching this means the IPC call itself didn't land. */
const SOURCES_NOTICE = "Couldn't check which forges are connected.";

/** Which forges answer account-wide. Bitbucket has no cross-repo search, so its
 *  leg is asked per opened checkout and must never ride a claim about every repo
 *  you're involved in. */
const ACCOUNT_WIDE: Record<ForgeProvider, boolean> = {
  github: true,
  gitlab: true,
  bitbucket: false,
};

/** The empty state's second sentence when exactly one forge is configured. */
const EMPTY_SCOPE: Record<ForgeProvider, string> = {
  github: "This searches every repo you're involved in, not just local ones.",
  gitlab:
    "This searches every project you're involved in, not just local ones.",
  bitbucket: "This searches the Bitbucket repositories you've opened here.",
};

/** "A" / "A and B" — the configured set is at most three. */
const joinLabels = (labels: string[]) =>
  labels.length > 1
    ? `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`
    : labels[0];

/** What the configured legs actually cover, so an empty inbox never claims a
 *  reach it doesn't have. One forge speaks for itself; a mix names which part is
 *  account-wide and which is bounded by the checkouts you've opened. */
function scopeSentence(providers: ForgeProvider[]): string {
  if (providers.length === 1) return EMPTY_SCOPE[providers[0]];
  const wide = providers.filter((p) => ACCOUNT_WIDE[p]).map(providerLabel);
  const scoped = providers.filter((p) => !ACCOUNT_WIDE[p]).map(providerLabel);
  const parts: string[] = [];
  if (wide.length > 0) {
    parts.push(
      `${joinLabels(wide)} ${wide.length > 1 ? "cover" : "covers"} every repo you're involved in, not just local ones.`,
    );
  }
  if (scoped.length > 0) {
    parts.push(
      `${joinLabels(scoped)} ${scoped.length > 1 ? "cover" : "covers"} the repositories you've opened here.`,
    );
  }
  return parts.join(" ");
}

/** The Review switch's caption. My work mounts once, so a constant id is unique. */
const REVIEW_CAPTION_ID = "my-work-review-caption";

/** Why the Review switch holds on the Issues tab. */
const REVIEW_HELD_REASON = "Issues have no review state";

const REVIEW_PICKS: readonly MyWorkReviewPick[] = [
  "any",
  "requested",
  "reviewed",
];

const REVIEW_PICK_LABEL: Record<MyWorkReviewPick, string> = {
  any: "Any",
  requested: "To review",
  reviewed: "Reviewed",
};

/** What the filtered-empty line calls the current tab's rows. */
const KIND_NOUN: Record<MyWorkTab, string> = {
  all: "items",
  prs: "pull requests",
  issues: "issues",
};

/** The row badge per review state. A state the forge couldn't report gets
 *  none: the badge text is the meaning, so it is never a guess. */
const REVIEW_BADGE: Record<
  MyWorkReviewState,
  { label: string; variant: "secondary" | "outline"; check: boolean } | null
> = {
  none: null,
  requested: { label: "To review", variant: "secondary", check: false },
  reviewed: { label: "Reviewed", variant: "outline", check: true },
  notRequested: null,
  unknown: null,
  pending: null,
};

/** Which providers' review reads can add rows (GitHub's reviewed-by-only pull
 *  requests), so an empty or filtered inbox may still fill while one runs. */
const REVIEWS_ADD_ROWS: Record<ForgeProvider, boolean> = {
  github: true,
  gitlab: false,
  bitbucket: false,
};

const NO_NOTES: string[] = [];
const NO_SOURCES: string[] = [];

/** A chip's label: the forge alone, or with its host once that forge has two
 *  or more hosts in the rows. */
function sourceLabel(source: MyWorkSource): string {
  const name = providerLabel(source.provider);
  return source.multiHost && source.host ? `${name} · ${source.host}` : name;
}

/** The note for one source's pull requests a review pick leaves out because
 *  the forge couldn't say. */
function unreportedLine(source: MyWorkSource, n: number): string {
  const noun = `${PR_NOUN[source.provider]}${n === 1 ? "" : "s"}`;
  const shown = n === 1 ? "it isn't" : "they aren't";
  return `${sourceLabel(source)} couldn't report your review state for ${n} ${noun}, so ${shown} shown under this filter.`;
}

/** The note for a source whose review read is still running, or parked
 *  offline. */
const REVIEW_CHECK_LINE: Record<
  "checking" | "offline",
  (label: string) => string
> = {
  checking: (label) => `Checking your review state on ${label}…`,
  offline: (label) => offlinePendingMessage(`your review state on ${label}`),
};

/** The labels a leg's running or parked review read speaks for: each source
 *  with a row still waiting on it, and, while the read can add rows and no
 *  previous answer is held, every source of that provider (the forge alone
 *  when it has no rows yet). */
function reviewCheckLabels(
  leg: MyWorkLeg,
  items: readonly MyWorkItem[],
  sourceList: readonly MyWorkSource[],
): string[] {
  const own = sourceList.filter((s) => s.provider === leg.provider);
  const waiting = new Set(
    items
      .filter(
        (i) => i.provider === leg.provider && reviewStateOf(i) === "pending",
      )
      .map(myWorkSourceKey),
  );
  const labels = own.filter((s) => waiting.has(s.key)).map(sourceLabel);
  if (REVIEWS_ADD_ROWS[leg.provider] && leg.query.reviewsHeld !== true) {
    labels.push(
      ...(own.length > 0
        ? own.map(sourceLabel)
        : [providerLabel(leg.provider)]),
    );
  }
  return labels;
}

/** A configured leg whose review read may still add rows to its current page:
 *  it has a page of its own, no outcome of its own for it, and no previous
 *  answer held. An absent phase (a faked leg) never holds. */
const rowsMayJoin = (leg: MyWorkLeg) =>
  REVIEWS_ADD_ROWS[leg.provider] &&
  leg.query.reviewsPhase !== undefined &&
  leg.query.reviewsPhase !== "landed" &&
  leg.query.reviewsPhase !== "failed" &&
  leg.query.reviewsHeld !== true &&
  hasOwnData(leg);

/** Marks a control as holding focus, for useFocusOnControlsSwap's leaving
 *  edge. A blur to nowhere keeps the mark: a focused control removed from the
 *  DOM, or a click on blank space, leaves focus lost either way. */
function focusMark(ref: RefObject<boolean>) {
  return {
    onFocus: () => {
      ref.current = true;
    },
    onBlur: (e: ReactFocusEvent) => {
      if (e.relatedTarget !== null) ref.current = false;
    },
  };
}

/** One provider's slice of the inbox: whether it is configured at all, and the
 *  query carrying its rows. */
type MyWorkLeg = {
  provider: ForgeProvider;
  enabled: boolean;
  query: ReturnType<typeof useForgeMyWork>;
};

/** Which provider a failure came from, or null for the sources probe itself. */
type LegError = { provider: ForgeProvider | null; error: unknown };

/** A leg has ANSWERED for its current key. Placeholder rows belong to the
 *  previous one — a recents change re-keys the Bitbucket leg — so they stay on
 *  screen without being an answer this screen may count or speak for. */
const hasAnswered = (leg: MyWorkLeg) =>
  leg.query.isSuccess && !leg.query.isPlaceholderData;

/** A leg has settled, either way. `isPending` can't stand in for this: a leg
 *  the sources probe left disabled stays pending forever. */
const settled = (leg: MyWorkLeg) => hasAnswered(leg) || leg.query.isError;

/** The leg holds a page of its OWN, not the previous key's placeholder. */
const hasOwnData = (leg: MyWorkLeg) =>
  leg.query.data !== undefined && !leg.query.isPlaceholderData;

/** A leg has settled on what it shows NOW: a failure being refetched, or one
 *  parked offline with nothing of its own loaded, hasn't, so it can't let an
 *  empty inbox claim to be complete. A park over its own loaded page has: that
 *  page is still this leg's answer. */
const settledNow = (leg: MyWorkLeg) =>
  hasAnswered(leg) ||
  refreshFailed(leg.query) ||
  (leg.query.isPaused && hasOwnData(leg));

/**
 * What the error screen speaks for. The sources probe answers only when it left
 * nothing behind to ask: its data survives a failed refetch, so legs that are
 * still configured have their own answers and those are the truth — the probe's
 * failure drops to a notice rather than replacing a forge's real reply. Legs
 * speak only once every one of them has failed and settled: a leg parked
 * offline is waiting, not failing, and its Retry would only park again.
 */
function failedLegs(sourcesError: unknown, legs: MyWorkLeg[]): LegError[] {
  if (legs.length === 0) {
    return sourcesError === null
      ? []
      : [{ provider: null, error: sourcesError }];
  }
  if (!legs.every((l) => refreshFailed(l.query))) return [];
  return legs.map((l) => ({ provider: l.provider, error: l.query.error }));
}

/** Stable empty defaults, so a suppressed notice, error list or unpainted row
 *  set doesn't hand a fresh array to every render. */
const NO_LEGS: MyWorkLeg[] = [];
const NO_ERRORS: LegError[] = [];
const NO_ITEMS: MyWorkItem[] = [];

/** How long the skeleton holds after the FIRST forge answers, waiting for the
 *  rest. Owner-ratified trade: one clean paint beats fastest-first rows — a
 *  handful of rows landing and then reshuffling as a slower leg arrives reads
 *  worse than a brief wait. Sized to cover a cold `gh search` pair (measured
 *  2-4s), the slowest common leg; a forge slower than this still paints late
 *  under its "Fetching from…" notice. */
const FIRST_PAINT_GRACE_MS = 3500;

/** Open generation. Module-scoped because MyWorkScreen unmounts on every view
 *  change: against a component ref, a continuation from a previous mount would
 *  compare with a fresh counter, pass its own supersede check, and navigate the
 *  app by itself. Read only from handlers and continuations, never in render. */
let openGen = 0;

/** Moves the open generation on from outside the component, so a new writer adds
 *  no React Compiler bail-out reason of its own. */
function bumpOpenGen(): number {
  openGen += 1;
  return openGen;
}

/** What the shared resolver needs to know about a row. The authority comes from
 *  the row's URL, the only place a My Work item carries its port. */
function landingTarget(item: MyWorkItem): LocalLandingTarget {
  return {
    provider: item.provider,
    host: item.host,
    authority: urlAuthority(item.url),
    repoOwner: item.repoOwner,
    repoName: item.repoName,
    repoFullName: item.repoFullName,
    number: item.number,
    isPullRequest: item.isPullRequest,
  };
}

/** The store's own spelling when `path` is the open checkout, since the store
 *  tells a same-repository landing by string equality; `path` otherwise. */
function navPathOf(path: string): string {
  const openPath = useUiStore.getState().repoPath;
  return openPath !== null && sameOpenCheckout(path, openPath)
    ? openPath
    : path;
}

/** A review clone whose origin wasn't proven to be the item's repository (a
 *  mismatch, a failed read or a spent budget alike): the item opens on the web
 *  instead, and the toast says why once the browser opened: an opener that
 *  fails shows only its own error. */
function openClonedInBrowser(item: MyWorkItem, root: string) {
  void openExternalUrl(item.url).then((opened) => {
    if (opened) {
      toast.error(
        `GitDesktop couldn't confirm that the clone at ${root} is ${item.repoFullName}, so ${myWorkRef(item)} opened in your browser.`,
      );
    }
  });
}

/** Why a row opens in the browser, after "Opens on <host> — ". */
const BROWSER_REASON: Record<Exclude<OpenKind, "local" | "clone">, string> = {
  browser: "not a local repository",
  ...CANNOT_LAND_REASON,
};

const CLONE_HINT = "Not a local repository — offers to clone it for review";

/** A row's hint beside its glyph, or null for a row that opens locally. */
function rowHint(item: MyWorkItem, kind: OpenKind): string | null {
  if (kind === "local") return null;
  if (kind === "clone") return CLONE_HINT;
  return `Opens on ${item.host || providerLabel(item.provider)} — ${BROWSER_REASON[kind]}`;
}

/** The host a clone-address read addresses. GitHub's gh logins are keyed by
 *  authority, so its item URL's port rides along; glab addresses the spelling
 *  the My work read used, and Bitbucket has one host. */
const CLONE_HOST: Record<ForgeProvider, (item: MyWorkItem) => string> = {
  github: (item) => urlAuthority(item.url) ?? item.host,
  gitlab: (item) => item.host,
  bitbucket: (item) => item.host,
};

/** The pull request landing in a fresh review clone, under its origin lens. The
 *  store's own spelling when the clone is the open checkout, since the store
 *  tells a same-repository landing by string equality. */
function clonedPrTarget(
  item: MyWorkItem,
  info: RepoInfo,
  queryClient: QueryClient,
) {
  const { repoPath: openPath, repoName: openName } = useUiStore.getState();
  const here = openPath !== null && sameOpenCheckout(info.root, openPath);
  const repoPath = here ? openPath : info.root;
  return {
    kind: "remote" as const,
    repoPath,
    repoName: (here ? openName : null) ?? info.name,
    ref: String(item.number),
    section: null,
    beforeSelect: () =>
      applyRepoLens(queryClient, repoPath, "origin", {
        clearSelections: true,
        persist: false,
      }),
  };
}

/**
 * Writes a fresh clone's forge identity onto its recents row and re-reads the
 * row, so the row matches as local once its clone key is released. The owners
 * write is awaited on its own: the shared probe starts it beside a network
 * visibility read and can reject before it lands. The visibility and fork probe
 * then runs unawaited, since neither the match nor the landing reads it.
 * Best-effort throughout: the clone landed either way.
 */
async function backfillClonedRow(root: string, queryClient: QueryClient) {
  try {
    const [owner] = await gitRepoOwners([root]);
    if (owner) await persistRepoOwners([owner]);
  } catch {
    // The open-time probe retries when the repository opens.
  }
  void probeAndPersistVisibility(root)
    .then(() =>
      queryClient.invalidateQueries({ queryKey: settingsKeys.settings }),
    )
    .catch(() => undefined);
  await queryClient
    .invalidateQueries({ queryKey: settingsKeys.settings })
    .catch(() => undefined);
}

/**
 * The finished-clone toast's action: lands on the pull request in the PINNED
 * clone folder, never a recents lookup a later change could retarget. A fresh
 * request from wherever the user is, so it has no view term.
 */
async function openClonedPr(
  item: MyWorkItem,
  info: RepoInfo,
  queryClient: QueryClient,
) {
  const gen = bumpOpenGen();
  const claimed = claimRepoOpen();
  const departure = captureDeparture(useUiStore.getState().repoPath);
  const superseded = () => gen !== openGen || !claimed();
  // One budget for the folder check and the origin proof: a stalled check
  // spends it and the pull request opens in the browser.
  const deadline = Date.now() + LOCAL_LANDING_BUDGET_MS;
  const checked = await withDeadline<{ error: unknown } | "valid" | null>(
    validateRepo(info.root).then(
      () => "valid" as const,
      (error: unknown) => ({ error }),
    ),
    deadline,
    null,
  );
  if (superseded()) return;
  if (checked !== null && checked !== "valid") {
    const e = checked.error;
    if (isAppError(e) && e.kind === "notARepo") {
      toast.error(`${info.root} is no longer a git repository.`);
    } else {
      toastError(e);
    }
    return;
  }
  const proved =
    checked === "valid" &&
    (await originProven(landingTarget(item), info.root, deadline));
  if (superseded()) return;
  if (!proved) {
    openClonedInBrowser(item, info.root);
    return;
  }
  const stillValid = (epochAtRequest: number) =>
    gen === openGen &&
    useUiStore.getState().interactionEpoch === epochAtRequest;
  useUiStore.getState().openPr({
    ...clonedPrTarget(item, info, queryClient),
    stillValid,
    departure,
  });
}

/**
 * Opens a row's context menu from the keyboard.
 *
 * A real `contextmenu` event on the row is the only route: Base UI takes the
 * popup's anchor solely from such an event's coordinates (its trigger's handler
 * is what calls `setAnchor`, and the public actions ref exposes only
 * close/unmount), and the list's own capture handler reads the row out of the
 * event target. Dispatching one drives both, exactly as a right-click does.
 */
function openRowContextMenu(url: string): void {
  const row = document.getElementById(myWorkOptionId(url));
  if (!row) return;
  openContextMenuFromKey(row);
}

/**
 * The cross-repo work inbox — every open pull request and issue involving you on
 * GitHub, GitLab and Bitbucket, newest first, without switching repositories to
 * find them. Each forge loads on its own, so a provider you aren't signed in to
 * (or one that is down) never decides what the others can show.
 * Changes nothing while browsing: Enter (or a click) opens the item. A matching
 * recent repository (a fork clone counts through its `upstream` remote) is a
 * candidate, and the click-time proof decides whether the item opens there or
 * in the browser. With no match it opens in the browser, except a pull request,
 * which offers a clone ("Clone to review"), even when a checkout that was never
 * added sits on disk. Palette-reachable and
 * launched from the Welcome screen; Back / Esc return to the previous view.
 */
export function MyWorkScreen() {
  const closeMyWork = useUiStore((s) => s.closeMyWork);
  const openPr = useUiStore((s) => s.openPr);
  const openIssue = useUiStore((s) => s.openIssue);
  const [tab, setTab] = useState<MyWorkTab>("all");
  const [filter, setFilter] = useState("");
  // The active row is tracked by URL (unique per item) rather than by index, so
  // a filter change can't silently retarget the selection to a different item.
  const [activeUrl, setActiveUrl] = useState<string | null>(null);
  // The row whose open is still resolving where to land, with the sentence its
  // wait speaks (fixed at the open's start), or null.
  const [pendingOpen, setPendingOpen] = useState<{
    url: string;
    status: string;
  } | null>(null);
  // Latches the first paint: set when every configured leg has answered, or when
  // the grace window closes, whichever comes first. Never unset — a leg that
  // becomes configured later (a sign-in mid-session) and every refetch arrive
  // underneath the rows already on screen instead of dropping back to a
  // skeleton. Component state because the screen unmounts on close, so each open
  // gets its own window.
  const [firstPaint, setFirstPaint] = useState(false);
  // The forge pick (source keys) and the review pick. Component state, so both
  // reset each time My work opens.
  const [sourcePick, setSourcePick] = useState<string[]>([]);
  // Counts the user's own source picks, which move the list; a release by the rows
  // doesn't, and no value tells a source pressed again from one never released.
  const [sourcePresses, setSourcePresses] = useState(0);
  const [reviewPick, setReviewPick] = useState<MyWorkReviewPick>("any");
  // The pull request whose "Clone to review" dialog is open, or null. The last
  // one offered is kept so the dialog's copy holds through its exit animation.
  const [cloneOffer, setCloneOffer] = useState<MyWorkItem | null>(null);
  const [reviewItem, setReviewItem] = useState<MyWorkItem | null>(null);
  // The offer whose dialog closed while its clone ran: the exit fade keeps the
  // held "cloning" form after the key is released, never the idle one.
  const [heldThroughExit, setHeldThroughExit] = useState<MyWorkItem | null>(
    null,
  );
  const [cloneError, setCloneError] = useState<string | null>(null);

  const settings = useSettings();
  const recents = settings.data?.recentRepos ?? NO_RECENTS;
  // Until settings answer, recents is empty, so a "clone" kind is no verdict.
  const recentsLoaded = settings.data !== undefined;
  // One leg per forge, each gated on the sources probe: a provider with no
  // sign-in behind it is never asked, so it can neither fail nor delay the rows
  // the others already have. Bitbucket has no account-wide search, so its leg
  // takes EVERY recent path: `bitbucket_my_work` gates each on its own origin,
  // which costs a `git remote get-url` per recent on essentially every fetch
  // (that cache's TTL is far shorter than the gap between opens). Filtering on
  // the stored `provider` here would instead hide Bitbucket work forever for
  // anyone who never opens the repo list that backfills it.
  const sources = useMyWorkSources(true);
  const recentPaths = useMemo(
    () => recents.map((r) => r.path).sort(),
    [recents],
  );
  // Fork clones' `upstream` remotes, read ahead so a row on a parent repository
  // can say why its fork clone won't open it.
  const forkPaths = useMemo(() => forkClonePaths(recents), [recents]);
  const upstreamOf = useRemoteIdentities(forkPaths, "upstream", true);
  const clonesInFlight = useReviewClonesInFlight();
  const { mutateAsync: addRecent } = useAddRecentRepo();
  const githubOn = sources.data?.github === true;
  const gitlabOn = sources.data?.gitlab === true;
  const bitbucketOn = sources.data?.bitbucket === true;
  const github = useForgeMyWork("github", githubOn);
  const gitlab = useForgeMyWork("gitlab", gitlabOn);
  const bitbucket = useForgeMyWork("bitbucket", bitbucketOn, recentPaths);
  const legs: MyWorkLeg[] = [
    { provider: "github", enabled: githubOn, query: github },
    { provider: "gitlab", enabled: gitlabOn, query: gitlab },
    { provider: "bitbucket", enabled: bitbucketOn, query: bitbucket },
  ];
  const enabledLegs = legs.filter((l) => l.enabled);
  // The legs that actually ANSWERED. Only these may describe what an empty inbox
  // covers: a forge that failed has no reach to claim, and saying otherwise makes
  // a page that is hiding items look complete.
  const answeredLegs = enabledLegs.filter(hasAnswered);
  // Only configured legs contribute rows: a provider the probe has since turned
  // off keeps its cached page, and serving rows nothing can refresh would also
  // leave the combobox pointing at a listbox no branch mounts.
  const page = mergeMyWorkPages(enabledLegs.map((l) => l.query.data));
  const queryClient = useQueryClient();
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Which open generation lit the pending row, so an older open finishing late
  // can't darken an affordance a newer one owns.
  const pendingGenRef = useRef(0);

  const items = page.items;
  const hasPullRequest = items.some((i) => i.isPullRequest);
  const sourceList = myWorkSources(items);
  // A pick narrows only while its control is on screen: a pressed source with
  // no rows left, or any pick once the chips hide at one source, applies
  // nothing (and is released below), and with no pull request the review pick
  // is kept but applies nothing. Keyed on the sources, never on `loading`, so a
  // refresh keeps the pick.
  const effectiveSources =
    sourceList.length >= 2
      ? sourcePick.filter((key) => sourceList.some((s) => s.key === key))
      : NO_SOURCES;
  const effectiveReview = hasPullRequest ? reviewPick : "any";
  const facets = myWorkFacets(items, {
    tab,
    sources: effectiveSources,
    review: effectiveReview,
  });
  const visible = filterMyWork(items, tab, filter, {
    sources: effectiveSources,
    review: effectiveReview,
  });

  const anySettled = enabledLegs.some(settled);
  const allSettled = enabledLegs.every(settled);
  // A review read that can still add rows keeps an empty inbox from claiming
  // it is empty, and its count from reading 0.
  const rowsJoining = enabledLegs.some(rowsMayJoin);
  const sourcesPending = sources.isPending;
  // Everything configured has answered — or the probe came back with nothing to
  // configure — so there is no window left to wait out. Read during render, not
  // only from the latch effect below: a reopen with every leg still cached is
  // due on its FIRST render, and waiting for the effect would paint one
  // skeleton frame the single-query screen never had.
  const paintDue = !sourcesPending && allSettled;
  const loading = !firstPaint && !paintDue;
  // The latch. A leg's settled state is monotonic within a mount, so the window
  // arms at most once — when the first forge answers — and is cleared again the
  // moment the rest catch up inside it. Latching even when `paintDue` already
  // painted is what stops a leg configured LATER from dropping rows back to a
  // skeleton.
  useEffect(() => {
    if (firstPaint) return;
    if (paintDue) {
      setFirstPaint(true);
      return;
    }
    // Nothing to hold yet: the probe is still out, or no forge has answered.
    if (sourcesPending || !anySettled) return;
    const timer = setTimeout(() => setFirstPaint(true), FIRST_PAINT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [firstPaint, paintDue, sourcesPending, anySettled]);

  // The rows a user can actually act on. The grace window holds skeletons over a
  // settled leg's rows, so `visible` alone would let arrows reach — and Enter
  // OPEN — an item never painted, and would point the combobox's ARIA ids at a
  // listbox no branch has mounted. Keyboard, ARIA and the painted list read this
  // one set, which is `visible` itself the moment anything paints.
  const interactive = loading ? NO_ITEMS : visible;
  // The initial paint gate: every page-derived total in the shell rides the
  // body's paint gate together, since a partial number sitting above skeletons
  // and then changing as the held-back legs land is one defect, not one per tab.
  // Header and tab strip share it so they can't disagree: numbers appear once
  // something is on screen for them to describe — rows, or a forge that answered
  // empty. The load's skeletons, "no accounts connected" and the all-failed
  // screen get none; the review-pick skeleton hides only the review-dependent
  // numbers (`reviewCounts`). Deliberately NOT
  // gated on allSettled while rows show: totals grow as legs land and the
  // per-provider pending notice is the disclosure — hiding numbers above
  // rendered rows would desync the header from the list it describes.
  const showCounts =
    !loading &&
    (items.length > 0 ||
      (allSettled && answeredLegs.length > 0 && !rowsJoining));
  const counts = showCounts
    ? facets.tabs
    : { all: null, prs: null, issues: null };
  // Derived, never stored: a row the filter has hidden simply stops being
  // active, and arrow keys restart from the ends of the new visible set.
  const activeIndex = interactive.findIndex((i) => i.url === activeUrl);
  const activeId =
    activeIndex >= 0 ? myWorkOptionId(interactive[activeIndex].url) : undefined;
  // The second toolbar row's state. The switch holds on Issues, which keeps the
  // pick for the other tabs.
  const reviewHeld = tab === "issues";
  const reviewInEffect = effectiveReview !== "any" && !reviewHeld;
  const query = filter.trim();
  const filtering =
    effectiveSources.length > 0 || reviewInEffect || query !== "";
  const showSourceChips = !loading && sourceList.length >= 2;
  const showReviewSwitch = !loading && hasPullRequest;
  // Under a review pick, a row still waiting on a running review read could
  // yet match it when its forge could still give it that badge, and so could
  // a row that read may still add, so an empty result is no answer: the body
  // holds a skeleton instead of the filtered-empty line. A read parked offline
  // doesn't hold.
  const checkingProviders = new Set(
    enabledLegs
      .filter((l) => l.query.reviewsPhase === "checking")
      .map((l) => l.provider),
  );
  const pendingMayMatch = () =>
    items.some(
      (i) =>
        reviewStateOf(i) === "pending" &&
        checkingProviders.has(i.provider) &&
        pendingRowMayMatch(i.provider, effectiveReview) &&
        myWorkMatchesKind(i, tab) &&
        myWorkMatchesSource(i, effectiveSources) &&
        myWorkMatchesText(i, filter),
    );
  // A pick waits on joins only while a joining row could carry it, which the
  // leg's phase-1 seed decides; `data` keeps that seed while its read checks.
  const joinsMayMatch = () =>
    enabledLegs.some(
      (l) =>
        rowsMayJoin(l) &&
        l.query.reviewsPhase === "checking" &&
        l.query.data !== undefined &&
        lateRowsMayMatch(l.query.data, effectiveReview) &&
        (effectiveSources.length === 0 ||
          sourceList.some(
            (s) =>
              s.provider === l.provider && effectiveSources.includes(s.key),
          )),
    );
  const reviewPickHeld =
    reviewInEffect &&
    visible.length === 0 &&
    (pendingMayMatch() || joinsMayMatch());
  // The review-pick skeleton gets no review-dependent numbers, for the same
  // reason as `showCounts`: its waiting rows count under neither pick yet.
  const reviewCounts = showCounts && !reviewPickHeld;
  // The body's filtered-empty branch, which is where Clear filters renders.
  const clearShown =
    !loading &&
    items.length > 0 &&
    visible.length === 0 &&
    filtering &&
    !reviewPickHeld;
  const filterParts = [
    ...sourceList
      .filter((s) => effectiveSources.includes(s.key))
      .map(sourceLabel),
    ...(reviewInEffect ? [REVIEW_PICK_LABEL[effectiveReview]] : []),
    ...(query !== "" ? [`“${query}”`] : []),
  ];
  const filteredEmpty = filtering
    ? `No ${KIND_NOUN[tab]} match these filters: ${filterParts.join(", ")}.`
    : null;
  const reviewNotes = loading
    ? NO_NOTES
    : sourceList.flatMap((s) => {
        const n = facets.unreported[s.key] ?? 0;
        return n > 0 ? [unreportedLine(s, n)] : [];
      });
  const reviewChecks = enabledLegs.flatMap((leg) => {
    const phase = leg.query.reviewsPhase;
    if (phase !== "checking" && phase !== "offline") return [];
    return reviewCheckLabels(leg, items, sourceList).map(
      REVIEW_CHECK_LINE[phase],
    );
  });
  // Only a total failure earns the error screen — one failed leg among several
  // is a quiet notice under the rows the rest supplied.
  const errors = failedLegs(
    sources.isError ? sources.error : null,
    enabledLegs,
  );
  // And only when there is nothing for it to replace: rows an earlier fetch or
  // another leg supplied outlive the failure, which drops to a notice line.
  const fatal = errors.length > 0 && items.length === 0;
  // Nothing drawn, a leg parked before it ever answered, and every other leg
  // parked or settled: the inbox waits for the connection, never an endless
  // skeleton or an empty claim. A leg that answered empty doesn't count: zero
  // rows is a loaded answer, so the empty copy stays and the notice line beneath
  // says it's parked.
  const offline =
    !fatal &&
    items.length === 0 &&
    enabledLegs.some((l) => l.query.isPaused && !hasOwnData(l)) &&
    enabledLegs.every((l) => l.query.isPaused || settledNow(l));
  const refreshing =
    sources.isFetching || enabledLegs.some((l) => l.query.isFetching);
  // Refetches the sources probe too: a sign-in that landed while the inbox was
  // open only shows up as a newly configured leg.
  function refresh() {
    void sources.refetch();
    for (const leg of enabledLegs) void leg.query.refetch();
  }

  // A pressed source whose rows are gone is released, so it comes back
  // unpressed; the other pressed sources stand.
  const sourcePickDropped = effectiveSources.length < sourcePick.length;
  const releaseDroppedSources = useEffectEvent(() =>
    setSourcePick(effectiveSources),
  );
  useEffect(() => {
    if (sourcePickDropped) releaseDroppedSources();
  }, [sourcePickDropped]);

  function pickSources(next: string[]) {
    setSourcePick(next);
    setSourcePresses((n) => n + 1);
  }

  // Clears what the filtered-empty line names; the kind tab is the slice, not a
  // filter, so it stays, and a pick that isn't in effect (held on Issues, or
  // with no pull request listed) waits for the rows it applies to.
  function clearFilters() {
    pickSources([]);
    if (reviewInEffect) setReviewPick("any");
    setFilter("");
  }
  const reviewOperable = showReviewSwitch && !reviewHeld;
  useHotkeyAction(
    "my-work-review-any",
    () => setReviewPick("any"),
    reviewOperable,
  );
  useHotkeyAction(
    "my-work-review-requested",
    () => setReviewPick("requested"),
    reviewOperable,
  );
  useHotkeyAction(
    "my-work-review-reviewed",
    () => setReviewPick("reviewed"),
    reviewOperable,
  );
  useHotkeyAction("my-work-clear-filters", clearFilters, filtering);

  // A filter control that unmounts while holding focus hands it to the filter
  // input, the list's driving control.
  const inputRef = useRef<HTMLInputElement>(null);
  const chipsFocusRef = useRef(false);
  const reviewFocusRef = useRef(false);
  const clearFocusRef = useRef(false);
  useFocusOnControlsSwap(showSourceChips, inputRef, chipsFocusRef);
  useFocusOnControlsSwap(showReviewSwitch, inputRef, reviewFocusRef);
  useFocusOnControlsSwap(clearShown, inputRef, clearFocusRef);
  // WebKit doesn't focus a button on click, so the Clear button's rescue may
  // never arm: its press lands focus on the input itself.
  function clearFromButton() {
    clearFilters();
    inputRef.current?.focus();
  }
  // One chip leaving while the group stays (its source's rows went) unmounts
  // the focused node with no swap for the hook above to see. The mark keeps
  // the hook's rule: only focus that chip held, now on <body>, is moved.
  const focusedChipRef = useRef<string | null>(null);
  const sourceKeys = sourceList.map((s) => s.key).join("\n");
  useLayoutEffect(() => {
    const key = focusedChipRef.current;
    if (key === null || sourceKeys.split("\n").includes(key)) return;
    focusedChipRef.current = null;
    if (document.activeElement === document.body) inputRef.current?.focus();
  }, [sourceKeys]);
  // Held by aria-disabled, never the trigger's `disabled` prop: Base UI keeps a
  // disabled tab focusable and swallows every key but Tab on it, Escape included.
  const reviewHold = useDisabledReason({
    disabled: reviewHeld,
    reason: REVIEW_HELD_REASON,
  });
  // The list's Menu-key route to a row, registered by MyWorkList.
  const revealRowRef = useRef<((url: string) => void) | null>(null);

  // Esc closes the inbox. Guarded so Base UI popups (which mark the event
  // consumed) get first claim; an effect event reads the latest closeMyWork.
  // The clone dialog's own Escape closes only the dialog.
  const onEscape = useEffectEvent(() => {
    if (cloneOffer !== null) return;
    closeMyWork();
  });
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented) onEscape();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // openItem clears its own timer on every exit path; this catches an unmount
  // while one is still armed — and retires the mount's continuations: a quick
  // reopen restores view === "mywork", so the view guard alone can't see it.
  useEffect(() => {
    return () => {
      openGen += 1;
      // A review clone still running reports through a toast from here on.
      dismissAllReviewClones();
      if (pendingTimerRef.current !== null) {
        clearTimeout(pendingTimerRef.current);
      }
    };
  }, []);

  // Every navigation goes through an atomic navigator: an openRepo followed by a
  // select would pair the new repo with the old selection, because the
  // view-transition callback that carries the selection is deferred.
  // `preferWorktree: false` is the escape hatch back to the main workspace
  // (Shift+Enter, shift-click, or the context menu); everything else lands where
  // the branch actually is.
  async function openItem(
    item: MyWorkItem,
    opts?: { preferWorktree?: boolean; newTab?: boolean },
  ) {
    // Claim the generation before any early return, so EVERY open — including
    // the browser arm, which never awaits — supersedes a pending one; a stale
    // continuation must strand rather than stomp the newer action or yank the
    // user back. The counter outlives the screen (this one unmounts on every
    // view change), so a continuation from a previous mount stays superseded;
    // the view is read live because the screen can be gone entirely.
    const gen = ++openGen;
    // A newer open clears an older one's wait at once, browser-only opens
    // included; the older wait is never announced as done.
    setPendingOpen(null);
    // The same set and kind the row's affordances render from, so a local-looking
    // row is never one this refuses over a provider or a fork clone's upstream.
    // Both open arms below start here, so PRs and issues are gated alike.
    const candidates = openableMatches(item, recents);
    const kind = openKind(
      landingTarget(item),
      candidates,
      cachedRemoteIdentity(queryClient, "upstream"),
    );
    // A pull request with no clone offers one; while that repository's clone
    // runs, the row is pending and a press starts and reopens nothing.
    if (kind === "clone" && recentsLoaded) {
      if (!isReviewCloneInFlight(reviewCloneKey(item))) {
        setCloneError(null);
        setHeldThroughExit(null);
        setReviewItem(item);
        setCloneOffer(item);
      }
      return;
    }
    // These open the browser before the claim below: a "clone" read before
    // recents loaded has no candidate to prove and no clone to offer yet, and a
    // fork-unsupported verdict rests on the provider, which no re-read moves.
    // Every other kind takes the resolver, a cannot-land verdict re-read first.
    if (kind === "browser" || kind === "fork-unsupported" || kind === "clone") {
      void openExternalUrl(item.url);
      return;
    }
    // Claimed here, before the first await but after the browser-only arm, so a
    // browser-only click leaves opens made elsewhere (the picker, a held
    // notification jump) alone; this screen's own it retires by `openGen`. A newer
    // open claimed elsewhere retires this one. Read only before the navigator
    // call, whose own claim would retire it.
    const claimed = claimRepoOpen();
    const departure = opts?.newTab
      ? NEW_TAB_DEPARTURE
      : captureDeparture(useUiStore.getState().repoPath);
    const superseded = () =>
      gen !== openGen || !claimed() || useUiStore.getState().view !== "mywork";
    // Fixed at the open's start, so a refetch that drops or retitles the row
    // can't blank or change the sentence mid-wait.
    const status = openingStatus(item);
    // Armed before the first await: the resolve's first folder check can take its
    // whole budget, and a freeze the row doesn't acknowledge reads as a dropped
    // keypress. Held locally as well as on the ref: the ref is what an unmount can
    // reach, but only this generation may clear its own timer out of it.
    const timer = setTimeout(() => {
      if (!superseded()) setPendingOpen({ url: item.url, status });
    }, PENDING_AFFORDANCE_MS);
    pendingTimerRef.current = timer;
    // Ownership is claimed at ARM time, not fire time: a successor open must
    // own the affordance from its first instant, or the superseded open's
    // cleanup darkens a row the successor is still resolving.
    pendingGenRef.current = gen;
    let landing: LocalLanding;
    try {
      landing = await resolveAtClick(
        queryClient,
        landingTarget(item),
        candidates,
        {
          preferWorktree: opts?.preferWorktree ?? true,
          superseded,
          recheck: isCannotLand(kind),
          navPath: navPathOf,
        },
      );
    } finally {
      clearTimeout(timer);
      if (pendingTimerRef.current === timer) pendingTimerRef.current = null;
      // Only the generation that owns the affordance may darken it.
      if (pendingGenRef.current === gen) {
        pendingGenRef.current = 0;
        setPendingOpen(null);
      }
    }
    // Above the check below, so a newer open made during the add retires this
    // one; a late or failed add opens nothing, a target on screen included.
    let tabReady = true;
    if (
      opts?.newTab &&
      landing.kind !== "superseded" &&
      landing.kind !== "browser" &&
      !superseded()
    ) {
      const tab = await keepThenAddTab({
        path: landing.path,
        name: landing.name,
      });
      tabReady = tab !== "late" && tab !== "failed";
    }
    if (superseded()) return;
    if (landing.kind === "superseded") return;
    if (landing.kind === "browser") {
      // No proven clone keeps the row a working link. A stale recents folder
      // also names its path; repair lives in the repo list.
      void openExternalUrl(item.url);
      if (landing.reason === "stale") {
        // Only a real notARepo earns the stale-path sentence — a missing CLI or
        // an IPC failure would be misdescribed by it, so it takes the generic
        // toast.
        if (isAppError(landing.error) && landing.error.kind === "notARepo") {
          toast.error(`${landing.path} is no longer a git repository.`);
        } else {
          toastError(landing.error);
        }
      }
      return;
    }
    if (!tabReady) return;
    // Recents can spell the open checkout differently, and the store tells a
    // same-repository landing by strict string equality, so the store's own path.
    const { repoPath: openPath, repoName: openName } = useUiStore.getState();
    const here = openPath !== null && sameOpenCheckout(landing.path, openPath);
    const targetPath = here ? openPath : landing.path;
    const targetName = (here ? openName : null) ?? landing.name;
    // Land under the lens the clone matched on: the number is valid only in the
    // repository that remote names (a fork clone's parent is its "upstream").
    // Keyed on the path actually navigated to, since a worktree carries its own
    // lens. The lens write is session-only. Clears are safe: an unchanged lens
    // short-circuits before them, and a real flip drops old-lens siblings before
    // the landing set.
    const applyLens = () =>
      applyRepoLens(queryClient, targetPath, landing.side, {
        clearSelections: true,
        persist: false,
      });
    // Re-checked when the navigator applies, a frame or a warm-up hold after this
    // call: generation for a later click here (a browser-only one claims nothing
    // and moves no epoch), epoch for any other action. Never `claimed()`: the
    // navigator claims again, which would retire this open.
    const stillValid = (epochAtRequest: number) =>
      gen === openGen &&
      useUiStore.getState().interactionEpoch === epochAtRequest;
    if (item.isPullRequest) {
      openPr({
        kind: "remote",
        repoPath: targetPath,
        repoName: targetName,
        ref: String(item.number),
        section: null,
        // Inside the navigator's view-transition callback, so the lens and the
        // selection reach the same commit; applied here it would land a render
        // early and fetch the new lens against the OLD number.
        beforeSelect: applyLens,
        stillValid,
        departure,
      });
    } else {
      openIssue({
        repoPath: targetPath,
        repoName: targetName,
        number: item.number,
        beforeSelect: applyLens,
        stillValid,
        departure,
      });
    }
  }

  // The row menu's browser open retires a pending local open the way openItem's
  // browser-only arm does: generation first, then the wait. It claims nothing, so
  // an open made elsewhere stands.
  function openOnWeb(item: MyWorkItem) {
    bumpOpenGen();
    setPendingOpen(null);
    void openExternalUrl(item.url);
  }

  // Every route out of the clone dialog. A clone still running carries on and
  // settles through a toast instead.
  function closeCloneOffer() {
    if (cloneOffer !== null) {
      const key = reviewCloneKey(cloneOffer);
      if (isReviewCloneInFlight(key)) setHeldThroughExit(cloneOffer);
      dismissReviewClone(key);
    }
    setCloneOffer(null);
    setCloneError(null);
  }

  // The filter box drives the list, so the dialog hands focus back there
  // whatever had it at the open (a kind tab a mouse open left focused). Once My
  // work is gone the landing owns focus.
  function cloneDialogFinalFocus() {
    if (useUiStore.getState().view !== "mywork") return false;
    return inputRef.current ?? true;
  }

  // The dialog's submit, which returns at once: the clone outlives the dialog
  // and this screen, so its settle lands only while nothing superseded it and
  // otherwise offers the landing in a toast. Its recents row is written and
  // re-read before the repository's key is released, so the row is pending or
  // local, never a second offer.
  async function cloneForReview(
    item: MyWorkItem,
    opts: { destination: string; recurseSubmodules: boolean },
  ) {
    const key = reviewCloneKey(item);
    const run = beginReviewClone(key);
    if (run === null) return;
    const gen = bumpOpenGen();
    setCloneError(null);
    const claimed = claimRepoOpen();
    const departure = captureDeparture(useUiStore.getState().repoPath);
    const superseded = () =>
      run.dismissed ||
      gen !== openGen ||
      !claimed() ||
      useUiStore.getState().view !== "mywork";
    let info: RepoInfo;
    try {
      // The address the forge reports, never one built from host and name.
      const cloneUrl = await forgeRepoCloneUrl(
        item.provider,
        CLONE_HOST[item.provider](item),
        item.repoFullName,
        urlAuthority(item.url) ?? undefined,
      );
      const clonedPath = await forgeClone(
        item.provider,
        cloneUrl,
        opts.destination,
        item.repoName,
        opts.recurseSubmodules,
      );
      info = await validateRepo(clonedPath);
      // A failed recents write keeps the clone and its landing, which reads the
      // pinned folder, not a recents row; the toast says why no row matches it.
      const recentsFailure = await addRecent({
        path: info.root,
        name: info.name,
      }).then(
        () => null,
        (error: unknown) => ({ error }),
      );
      if (recentsFailure) {
        toast.warning(
          `Cloned ${item.repoFullName}, but couldn't add it to recent repositories.`,
          { description: presentError(recentsFailure.error).summary },
        );
      }
      await backfillClonedRow(info.root, queryClient);
    } catch (e) {
      endReviewClone(key);
      if (run.dismissed) toastError(e);
      else setCloneError(presentError(e).summary);
      return;
    }
    // A fresh clone lands only once its origin proves to be the item's. The key
    // holds until the landing is decided, so through the proof the dialog still
    // shows the running clone and nothing can start a second one into its folder.
    const proved = superseded()
      ? false
      : await originProven(landingTarget(item), info.root);
    if (superseded()) {
      endReviewClone(key);
      // A dialog still open on this clone closes with it: the toast offers the
      // landing, and an idle form would offer the clone again.
      if (!run.dismissed) {
        setHeldThroughExit(item);
        setCloneOffer((cur) => (cur === item ? null : cur));
      }
      const cloned = info;
      toast.success(`Cloned ${item.repoFullName}.`, {
        duration: 10_000,
        action: {
          label: `Open ${myWorkRef(item)}`,
          onClick: () => void openClonedPr(item, cloned, queryClient),
        },
      });
    }
    if (superseded()) return;
    setCloneOffer(null);
    setHeldThroughExit(item);
    endReviewClone(key);
    if (!proved) {
      openClonedInBrowser(item, info.root);
      return;
    }
    // As openItem's: generation for a later press here, epoch for any other
    // action, never the claim the navigator itself re-takes.
    const stillValid = (epochAtRequest: number) =>
      gen === openGen &&
      useUiStore.getState().interactionEpoch === epochAtRequest;
    openPr({
      ...clonedPrTarget(item, info, queryClient),
      stillValid,
      departure,
    });
  }

  const cloneReview = reviewItem && {
    repoFullName: reviewItem.repoFullName,
    ref: myWorkRef(reviewItem),
    title: reviewItem.title,
    openOnHostLabel: `Open on ${reviewItem.host || providerLabel(reviewItem.provider)}`,
    onOpenOnHost: () => {
      openOnWeb(reviewItem);
      closeCloneOffer();
    },
    start: (opts: { destination: string; recurseSubmodules: boolean }) => {
      // Recents can gain a match while the dialog is open: the row then opens
      // through the normal path instead of a second clone.
      const kind = openKind(
        landingTarget(reviewItem),
        openableMatches(reviewItem, recents),
        cachedRemoteIdentity(queryClient, "upstream"),
      );
      if (kind !== "clone") {
        closeCloneOffer();
        void openItem(reviewItem);
        return;
      }
      void cloneForReview(reviewItem, opts);
    },
    cloning:
      clonesInFlight.has(reviewCloneKey(reviewItem)) ||
      (cloneOffer === null && heldThroughExit === reviewItem),
    error: cloneError,
  };

  const armMenuKeyFollowUp = useMenuKeyFollowUpCanceller();

  // Arrow keys from the filter input move the selection through the visible
  // rows and Enter opens it, so a keyboard user goes type → arrows → Enter
  // without ever leaving the input. Shift+Enter is the keyboard route to the
  // main workspace.
  const onInputArrow = listKeyboardNav({
    items: interactive,
    activeIndex,
    onActivate: (item) => setActiveUrl(item.url),
  });
  function onInputKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      const item = interactive[activeIndex];
      if (!item) return;
      e.preventDefault();
      if (e.repeat) return;
      void openItem(item, { preferWorktree: !e.shiftKey });
      return;
    }
    // The menu keys reach the row's context menu from here because focus never
    // leaves this input: pressed on the input they would target it instead, and
    // it sits outside the list's menu trigger, so the rows' only menu route is
    // this one. Targets the active row, which the menu already acts on.
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      const item = interactive[activeIndex];
      // Swallowed whenever a row is active, so the input's own edit menu never
      // answers. The row's menu opens when the active row is mounted (the
      // virtualizer keeps it mounted and the reveal scrolls it into view); with
      // no rendered row (an unmeasured or zero-height list) no menu opens. With
      // no active row the input's menu stays reachable.
      if (item) {
        e.preventDefault();
        revealRowRef.current?.(item.url);
        if (e.key === "ContextMenu") armMenuKeyFollowUp();
      }
      return;
    }
    onInputArrow(e);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Back"
          onClick={closeMyWork}
        >
          <ArrowLeftIcon />
        </Button>
        <span className="text-sm font-medium">My work</span>
        {showCounts && (
          <span className="text-xs tabular-nums text-muted-foreground">
            {items.length}
          </span>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          className="ml-auto"
          aria-label="Refresh"
          title="Refresh"
          disabled={refreshing}
          onClick={refresh}
        >
          {refreshing ? <Spinner /> : <ArrowsClockwiseIcon />}
        </Button>
      </header>

      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <Tabs value={tab} onValueChange={(v) => setTab(v as MyWorkTab)}>
          <TabsList>
            <TabsTrigger value="all">
              All
              <Count n={reviewCounts ? counts.all : null} />
            </TabsTrigger>
            <TabsTrigger value="prs">
              Pull requests
              <Count n={reviewCounts ? counts.prs : null} />
            </TabsTrigger>
            <TabsTrigger value="issues">
              Issues
              <Count n={counts.issues} />
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={onInputKeyDown}
          placeholder="Filter by title, repository, or number"
          aria-label="Filter your work"
          role="combobox"
          aria-expanded={interactive.length > 0}
          // Same predicate as aria-expanded, and the same set the list renders:
          // the listbox only mounts in the list branch, so pointing at its id
          // from any other state — including the grace window's skeletons —
          // would reference a node that isn't there.
          aria-controls={
            interactive.length > 0 ? MY_WORK_LISTBOX_ID : undefined
          }
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          className="h-8 min-w-40 flex-1"
          ref={inputRef}
        />
      </div>
      {(showSourceChips || showReviewSwitch) && (
        <div className="flex flex-wrap items-center gap-2 border-b px-3 py-1.5">
          {showSourceChips && (
            <ToggleGroup
              aria-label="Forges"
              multiple
              spacing={1}
              value={effectiveSources}
              onValueChange={(next) => pickSources(next as string[])}
              className="flex-wrap"
              {...focusMark(chipsFocusRef)}
            >
              {sourceList.map((source) => (
                <Toggle
                  key={source.key}
                  value={source.key}
                  onFocus={() => {
                    focusedChipRef.current = source.key;
                  }}
                  onBlur={(e) => {
                    if (e.relatedTarget !== null) focusedChipRef.current = null;
                  }}
                  render={
                    <Button
                      variant={
                        effectiveSources.includes(source.key)
                          ? "secondary"
                          : "ghost"
                      }
                      size="xs"
                    />
                  }
                >
                  <ProviderIcon
                    provider={source.provider}
                    className="size-3 shrink-0"
                  />
                  {sourceLabel(source)}
                  <Count
                    n={reviewCounts ? (facets.sources[source.key] ?? 0) : null}
                  />
                </Toggle>
              ))}
            </ToggleGroup>
          )}
          {showReviewSwitch && (
            <div
              className="ml-auto flex items-center gap-2"
              {...focusMark(reviewFocusRef)}
            >
              <span
                id={REVIEW_CAPTION_ID}
                className="text-xs text-muted-foreground"
              >
                Review
              </span>
              <span
                className={cn(
                  "inline-flex",
                  reviewHold.blockedReason !== null && "cursor-not-allowed",
                )}
                title={reviewHold.wrapperTitle}
              >
                <Tabs
                  value={reviewPick}
                  onValueChange={(v) => {
                    if (!reviewHeld) setReviewPick(v as MyWorkReviewPick);
                  }}
                >
                  <TabsList aria-labelledby={REVIEW_CAPTION_ID}>
                    {REVIEW_PICKS.map((pick) => (
                      <TabsTrigger
                        key={pick}
                        value={pick}
                        aria-disabled={reviewHeld || undefined}
                        aria-describedby={reviewHold.describedBy}
                        className={ARIA_DISABLED_CLASS}
                      >
                        {REVIEW_PICK_LABEL[pick]}
                        <Count
                          n={
                            pick === "any" || !reviewCounts
                              ? null
                              : facets.review[pick]
                          }
                        />
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
                {reviewHold.blockedReason !== null && (
                  <span id={reviewHold.reasonId} className="sr-only">
                    {reviewHold.blockedReason}
                  </span>
                )}
              </span>
            </div>
          )}
        </div>
      )}

      <MyWorkBody
        loading={loading}
        offline={offline}
        errors={fatal ? errors : NO_ERRORS}
        // "Items may be missing", never "the page is full": a leg hit its
        // server-side cap, the merged union overshot, or a provider lost part of
        // its results. True on a page that arrives short, so the copy it drives
        // may only claim incompleteness.
        capped={page.truncated}
        noSources={sources.isSuccess && enabledLegs.length === 0}
        answered={answeredLegs.map((l) => l.provider)}
        allSettled={enabledLegs.every(settledNow) && !rowsJoining}
        items={items}
        visible={visible}
        filter={JSON.stringify([
          tab,
          query.toLowerCase(),
          sourcePresses,
          reviewPick,
        ])}
        reviewPickHeld={reviewPickHeld}
        activeIndex={activeIndex}
        recents={recents}
        recentsLoaded={recentsLoaded}
        pendingOpenUrl={pendingOpen?.url ?? null}
        onRetry={refresh}
        onSelect={setActiveUrl}
        onOpen={(item, opts) => void openItem(item, opts)}
        onOpenOnWeb={openOnWeb}
        filteredEmpty={filteredEmpty}
        onClearFilters={clearFromButton}
        clearFocusRef={clearFocusRef}
        revealRef={revealRowRef}
        upstreamOf={upstreamOf}
      />
      {/* Outside every body branch and never unmounted: a live region announces
          CHANGES, so one that appears already carrying its first line is silent.
          While the error screen owns the message it gets no legs and no
          sources failure, but its review lines stay live there. */}
      <MyWorkNotices
        legs={fatal ? NO_LEGS : enabledLegs}
        bodyOffline={offline}
        sourcesFailed={!fatal && sources.isError}
        // A review read can still run, and add rows, under the error screen.
        reviewChecks={reviewChecks}
        reviewNotes={reviewNotes}
      />
      {/* A slow open's spoken wait, mounted empty for the same reason. Nothing
          visible: the row's spinner is the sighted cue, and focus stays put. */}
      <div role="status" className="sr-only">
        {pendingOpen?.status}
      </div>
      {/* Focus returns to the filter box on close, so aria-activedescendant
          still names the originating row while that row is still listed. */}
      <ExploreCloneDialog
        target={
          cloneOffer && {
            provider: cloneOffer.provider,
            cloneUrl: "",
            name: cloneOffer.repoName,
          }
        }
        onOpenChange={(open) => {
          if (!open) closeCloneOffer();
        }}
        review={cloneReview ?? undefined}
        finalFocus={cloneDialogFinalFocus}
      />
    </div>
  );
}

/** Opens an item, optionally overriding the worktree preference. */
type OpenItem = (
  item: MyWorkItem,
  opts?: { preferWorktree?: boolean; newTab?: boolean },
) => void;

/** The body's state machine: offline → loading → error → no sources → empty →
 *  filtered-empty → list. Split from the shell so the virtualizer below only
 *  ever mounts with rows. */
function MyWorkBody({
  loading,
  offline,
  errors,
  capped,
  noSources,
  answered,
  allSettled,
  items,
  visible,
  filter,
  reviewPickHeld,
  activeIndex,
  recents,
  recentsLoaded,
  pendingOpenUrl,
  onRetry,
  onSelect,
  onOpen,
  onOpenOnWeb,
  filteredEmpty,
  onClearFilters,
  clearFocusRef,
  revealRef,
  upstreamOf,
}: {
  loading: boolean;
  /** Nothing drawn while a leg waits offline: a parked first fetch never ends
   *  the paint window, so this outranks `loading`. */
  offline: boolean;
  errors: LegError[];
  capped: boolean;
  noSources: boolean;
  /** The forges that ANSWERED — the only ones the empty state may speak for. */
  answered: ForgeProvider[];
  allSettled: boolean;
  items: MyWorkItem[];
  visible: MyWorkItem[];
  /** Every filter the user set, as one string. A refresh that changes what applies
   *  leaves it alone. */
  filter: string;
  /** A review pick matched nothing yet while a running review read could
   *  still supply a match, so no filtered-empty claim may render. */
  reviewPickHeld: boolean;
  activeIndex: number;
  recents: readonly RecentRepo[];
  recentsLoaded: boolean;
  pendingOpenUrl: string | null;
  onRetry: () => void;
  onSelect: (url: string) => void;
  onOpen: OpenItem;
  onOpenOnWeb: (item: MyWorkItem) => void;
  /** The filtered-empty line naming the filters in effect, or null with none. */
  filteredEmpty: string | null;
  onClearFilters: () => void;
  clearFocusRef: RefObject<boolean>;
  revealRef: RefObject<((url: string) => void) | null>;
  /** Fork clones' `upstream` identities, by path. */
  upstreamOf: RemoteIdentityOf;
}) {
  if (offline) {
    return <QuietLine>{offlinePendingMessage("your work")}</QuietLine>;
  }
  if (loading) {
    return <ListRowSkeletons rows={8} lines={1} name="your work" />;
  }
  if (errors.length > 0) {
    return <MyWorkError errors={errors} onRetry={onRetry} />;
  }
  if (noSources) {
    // The cold-start landing for a machine with no CLI installed: the sources
    // probe folds a missing gh to "not configured", so this line, not the error
    // screen, is where a first run needs the sign-in commands.
    return (
      <QuietLine>
        No forge accounts connected. Run gh auth login or glab auth login for
        GitHub or GitLab, or add an Atlassian API token in Settings → Accounts
        for Bitbucket.
      </QuietLine>
    );
  }
  // Rows appear on the first leg's data, but "nothing involves you" answers for
  // EVERY forge — a leg that settles instantly and empty (Bitbucket with no
  // local checkouts) must not speak for one still fetching.
  if (items.length === 0 && !allSettled) {
    return <ListRowSkeletons rows={8} lines={1} name="your work" />;
  }
  if (items.length === 0) {
    // Every claim here is scoped to the forges that ANSWERED, so a failed leg's
    // reach is never spoken for; the notice below names it instead. One answering
    // forge names itself; several can only speak neutrally, since the empty
    // answer is every one of theirs. A capped EMPTY page carries its own sentence
    // rather than CapNote: the note's filter advice has nothing to narrow, but
    // the page must not read as "nothing exists".
    const sole = answered.length === 1 ? answered[0] : null;
    const source = sole ? providerLabel(sole) : "Your forges";
    const nothing = sole
      ? `Nothing on ${providerLabel(sole)} involves you right now.`
      : "Nothing involves you right now.";
    return capped ? (
      <QuietLine>
        {`${source} didn't return everything. There may be work this view can't show.`}
      </QuietLine>
    ) : (
      <QuietLine>{`${nothing} ${scopeSentence(answered)}`}</QuietLine>
    );
  }
  if (visible.length === 0 && reviewPickHeld) {
    return <ListRowSkeletons rows={8} lines={1} name="your work" />;
  }
  if (visible.length === 0) {
    return (
      <>
        {filteredEmpty === null ? (
          <QuietLine>No items match.</QuietLine>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
            <p className="max-w-sm text-xs text-muted-foreground">
              {filteredEmpty}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onClearFilters}
              {...focusMark(clearFocusRef)}
            >
              Clear filters
            </Button>
          </div>
        )}
        {capped && <CapNote />}
      </>
    );
  }
  return (
    <>
      <MyWorkList
        items={visible}
        filter={filter}
        activeIndex={activeIndex}
        recents={recents}
        recentsLoaded={recentsLoaded}
        pendingOpenUrl={pendingOpenUrl}
        onSelect={onSelect}
        onOpen={onOpen}
        onOpenOnWeb={onOpenOnWeb}
        revealRef={revealRef}
        upstreamOf={upstreamOf}
      />
      {capped && <CapNote />}
    </>
  );
}

/** The virtualized row list, plus one shared context menu for the whole list
 *  (capture phase records the row before the menu opens). */
function MyWorkList({
  items,
  filter,
  activeIndex,
  recents,
  recentsLoaded,
  pendingOpenUrl,
  onSelect,
  onOpen,
  onOpenOnWeb,
  revealRef,
  upstreamOf,
}: {
  items: MyWorkItem[];
  /** Every filter the user set, as one string. */
  filter: string;
  activeIndex: number;
  recents: readonly RecentRepo[];
  recentsLoaded: boolean;
  pendingOpenUrl: string | null;
  onSelect: (url: string) => void;
  onOpen: OpenItem;
  onOpenOnWeb: (item: MyWorkItem) => void;
  /** Filled with this list's route to a row's menu while it is mounted. */
  revealRef: RefObject<((url: string) => void) | null>;
  upstreamOf: RemoteIdentityOf;
}) {
  // The kind the open itself decides by, so no row or menu entry promises a
  // landing the open refuses.
  const kindOf = (item: MyWorkItem) =>
    openKind(landingTarget(item), openableMatches(item, recents), upstreamOf);
  const clonesInFlight = useReviewClonesInFlight();
  const parentRef = useRef<HTMLDivElement>(null);
  const [menuItem, setMenuItem] = useState<MyWorkItem | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // Gated on the menu's open state, so a closing menu keeps the label clicked.
  const newTabBusy = useNewTabAddBusy();
  const newTabHeld = menuOpen && newTabBusy;
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 33,
    overscan: 12,
    // The active row stays mounted however far the list scrolled, so
    // aria-activedescendant always names an element in the document.
    rangeExtractor: (range: Range) =>
      mergePinnedIndexes(
        defaultRangeExtractor(range),
        [activeIndex],
        items.length,
      ),
  });

  // The Menu key's route to a row: scroll it into the window, then open its
  // menu. scrollToIndex writes the offset synchronously and the pin keeps the
  // row mounted, so the anchor read right after is the revealed row's.
  useLayoutEffect(() => {
    revealRef.current = (url) => {
      const index = items.findIndex((i) => i.url === url);
      if (index >= 0) virtualizer.scrollToIndex(index, { align: "auto" });
      openRowContextMenu(url);
    };
    return () => {
      revealRef.current = null;
    };
  }, [items, virtualizer, revealRef]);

  // Armed by a right-click, consumed by the very next run of the align effect:
  // the menu opens anchored to the cursor, so aligning the row it selected would
  // slide the list out from under it.
  const skipAlignRef = useRef(false);

  // Keep the keyboard-selected row in view. Keyed on the active ITEM, not its
  // index: a re-scroll on any list change would fight the user's own scrolling
  // on every unrelated re-render (the shared clock ticks these rows every 30s),
  // and a later provider's rows merging in ABOVE the selection shift its index
  // without moving it — re-aligning there yanks a user who scrolled elsewhere.
  const activeItemUrl = activeIndex >= 0 ? items[activeIndex].url : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the selection moves
  useEffect(() => {
    if (skipAlignRef.current) {
      skipAlignRef.current = false;
      return;
    }
    if (activeIndex >= 0) {
      virtualizer.scrollToIndex(activeIndex, { align: "auto" });
    }
  }, [activeItemUrl]);
  useFilterScroll(filter, () => {
    if (activeIndex >= 0)
      virtualizer.scrollToIndex(activeIndex, { align: "auto" });
    else virtualizer.scrollToOffset(0);
  });

  // A right-click on blank space hits no row — suppress the menu rather than
  // show an empty popup.
  function onContextMenu(e: ReactMouseEvent) {
    const url = (e.target as HTMLElement)
      .closest("[data-my-work-url]")
      ?.getAttribute("data-my-work-url");
    const item = url ? items.find((i) => i.url === url) : undefined;
    if (item) {
      setMenuItem(item);
      // Move the highlight with the menu, so it can't act on a row other than
      // the one aria-activedescendant is pointing at — but arm the skip only
      // when the index will actually change, or the flag would outlive this
      // click and swallow the next keyboard scroll.
      if (item.url !== items[activeIndex]?.url) skipAlignRef.current = true;
      onSelect(item.url);
    } else {
      setMenuItem(null);
      suppressContextMenu(e);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ContextMenu onOpenChange={setMenuOpen}>
        {/* The scroll element keeps its own ref rather than riding the Trigger's
            render prop — the virtualizer needs that node, and a merged-ref miss
            would leave the list unmeasured and blank. */}
        <ContextMenuTrigger
          render={
            <div
              onContextMenuCapture={onContextMenu}
              className="flex min-h-0 flex-1 flex-col"
            />
          }
        >
          {/* -1: Chromium makes an overflowing scroller of unfocusable rows a
              Tab stop. */}
          <div
            ref={parentRef}
            className="min-h-0 flex-1 overflow-y-auto"
            role="listbox"
            id={MY_WORK_LISTBOX_ID}
            aria-label="Your work"
            tabIndex={-1}
            onMouseDown={keepNonRowPressOffList}
          >
            <div
              className="relative w-full"
              style={{ height: `${virtualizer.getTotalSize()}px` }}
            >
              {virtualizer.getVirtualItems().map((v) => {
                const item = items[v.index];
                const kind = kindOf(item);
                return (
                  <div
                    key={v.key}
                    data-index={v.index}
                    ref={virtualizer.measureElement}
                    // Presentation wrapper so the virtualizer's positioning div
                    // doesn't sit between the listbox and its options.
                    role="presentation"
                    className="absolute top-0 left-0 w-full"
                    style={{ transform: `translateY(${v.start}px)` }}
                  >
                    <MyWorkRow
                      item={item}
                      // An unread recents list promises no clone: no mark.
                      kind={kind === "clone" && !recentsLoaded ? "local" : kind}
                      opensInNewTab={kind === "local"}
                      active={v.index === activeIndex}
                      pending={
                        item.url === pendingOpenUrl ||
                        (kind === "clone" &&
                          clonesInFlight.has(reviewCloneKey(item)))
                      }
                      onSelect={onSelect}
                      onOpen={onOpen}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-44">
          {menuItem && (
            <>
              {kindOf(menuItem) === "local" && (
                <ContextMenuItem
                  className={MENU_HELD_ROW_CLASS}
                  disabled={newTabHeld}
                  onClick={() => onOpen(menuItem, { newTab: true })}
                  onKeyDown={dropHeldActivation}
                >
                  {newTabHeld ? OPEN_IN_NEW_TAB_HELD : OPEN_IN_NEW_TAB}
                </ContextMenuItem>
              )}
              {/* The escape hatch from the worktree-aware default: only ever
                  offered for a PR that resolves to a checkout the open would
                  actually take — same set, so the entry can't promise a landing
                  the provider gate refuses. */}
              {menuItem.isPullRequest && kindOf(menuItem) === "local" && (
                <ContextMenuItem
                  onClick={() => onOpen(menuItem, { preferWorktree: false })}
                >
                  Open in main workspace
                </ContextMenuItem>
              )}
              <ContextMenuItem onClick={() => onOpenOnWeb(menuItem)}>
                {`Open on ${providerLabel(menuItem.provider)}`}
              </ContextMenuItem>
              <ContextMenuItem
                onClick={() => copyText(menuItem.url, "Link copied")}
              >
                Copy link
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
    </div>
  );
}

/** One muted line per configured leg that is still working or already broken,
 *  under whatever the body rendered, plus the sources probe's own failure. The
 *  caller keeps this mounted through every body state — a live region announces
 *  changes to itself, never the content it first appears holding — so with
 *  nothing to say it renders an empty, zero-height container. */
function MyWorkNotices({
  legs,
  bodyOffline,
  sourcesFailed,
  reviewChecks,
  reviewNotes,
}: {
  legs: MyWorkLeg[];
  /** The body already says the inbox waits offline; parked legs add nothing. */
  bodyOffline: boolean;
  sourcesFailed: boolean;
  /** One line per source whose review state is still being checked. */
  reviewChecks: string[];
  /** One line per source whose unreported pull requests a review pick hides. */
  reviewNotes: string[];
}) {
  const lines = legs.flatMap((leg) => {
    // A parked leg is waiting, not failing: no failure line. Its drawn rows are
    // its last loaded ones only when they aren't another key's placeholder.
    if (leg.query.isPaused) {
      if (bodyOffline) return [];
      return hasOwnData(leg)
        ? [OFFLINE_ROWS_NOTICE]
        : [offlinePendingMessage(`${providerLabel(leg.provider)} work`)];
    }
    if (refreshFailed(leg.query)) return [FAILURE_NOTICE[leg.provider]];
    return settledNow(leg) ? [] : [FETCH_NOTICE[leg.provider]];
  });
  if (sourcesFailed) lines.push(SOURCES_NOTICE);
  lines.push(...reviewChecks, ...reviewNotes);
  return (
    <div aria-live="polite" className="px-3 text-[11px] text-muted-foreground">
      {/* Deduped: several parked legs share the one offline line. */}
      {[...new Set(lines)].map((line) => (
        <p key={line} className="py-1">
          {line}
        </p>
      ))}
    </div>
  );
}

/** The one-page-of-results note. Rendered by the body, not the list, so it
 *  survives a filter that matches nothing. */
function CapNote() {
  return (
    <p className="px-3 py-2 text-center text-[11px] text-muted-foreground">
      This list may be missing items. Filter to narrow what's loaded.
    </p>
  );
}

/** One inbox row — a `role="option"` in the listbox. Single line: type glyph,
 *  number, title, repository, and when it last moved. */
function MyWorkRow({
  item,
  kind,
  opensInNewTab,
  active,
  pending,
  onSelect,
  onOpen,
}: {
  item: MyWorkItem;
  kind: OpenKind;
  /** The row's true kind is local, so a middle-click opens it in a new tab;
   *  `kind` is the display kind, which can read local before recents load. */
  opensInNewTab: boolean;
  active: boolean;
  pending: boolean;
  onSelect: (url: string) => void;
  onOpen: OpenItem;
}) {
  const Icon = item.isPullRequest ? GitPullRequestIcon : CircleDashedIcon;
  const typeLabel = item.isPullRequest ? requestLabel(item.provider) : "Issue";
  const hint = rowHint(item, kind);
  // ↗ means "opens in the browser"; a row that offers a clone says so instead.
  const HintIcon = kind === "clone" ? DownloadSimpleIcon : ArrowSquareOutIcon;
  return (
    <button
      type="button"
      id={myWorkOptionId(item.url)}
      data-my-work-url={item.url}
      role="option"
      aria-selected={active}
      aria-busy={pending}
      // The combobox input owns focus and drives the selection, so an option
      // must not also be a Tab stop.
      tabIndex={-1}
      // tabIndex alone doesn't stop a CLICK from focusing the button, which
      // would move focus off the combobox input and kill arrow/Enter nav;
      // suppressing mousedown's default keeps focus without affecting activation.
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        // One multi-click gesture opens once: a second browser page or resolve
        // would duplicate the first. A keyboard-synthesized click has detail 0.
        if (e.detail > 1) return;
        onSelect(item.url);
        // Shift-click mirrors Shift+Enter: open the main workspace instead of
        // the worktree holding the head branch.
        onOpen(item, { preferWorktree: !e.shiftKey });
      }}
      // The middle button does what the menu's "Open in new tab" does, and only
      // where the menu offers it and no tab add holds it.
      onAuxClick={(e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        onSelect(item.url);
        if (opensInNewTab && !newTabAddBusy()) onOpen(item, { newTab: true });
      }}
      className={cn(
        "flex w-full items-center gap-2 border-b px-3 py-2 text-left text-xs",
        active ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
      )}
    >
      {/* role="img" prunes the glyph's own markup, so the label is what carries
          the PR-vs-issue distinction to readers — never the shape alone. */}
      <span
        role="img"
        aria-label={typeLabel}
        title={typeLabel}
        className="flex shrink-0 items-center text-muted-foreground"
      >
        <Icon className="size-3.5" aria-hidden />
      </span>
      <span className="shrink-0 tabular-nums text-muted-foreground">
        {myWorkRef(item)}
      </span>
      <span
        className="min-w-0 flex-1 truncate"
        onMouseEnter={clipTitleFromText}
      >
        {item.title}
      </span>
      {item.isDraft && (
        <Badge variant="secondary" className="h-4">
          Draft
        </Badge>
      )}
      <ReviewBadge item={item} />
      {/* The glyph is decorative, so the forge rides the row's ACCESSIBLE text,
          announced after the name (rows are scanned by repo): one name can live
          on several forges, and a shape says nothing to a screen reader.
          `sr-only` is absolutely positioned, so the name's truncation is
          untouched. Kept on ↗ rows too — their hint names the HOST, which on a
          self-managed server doesn't reveal the forge. */}
      <span className="flex max-w-56 shrink-0 items-center gap-1 text-muted-foreground">
        <ProviderIcon provider={item.provider} className="size-3 shrink-0" />
        <span className="min-w-0 truncate" onMouseEnter={clipTitleFromText}>
          {item.repoFullName}
        </span>
        <span className="sr-only">, {providerLabel(item.provider)}</span>
      </span>
      {hint !== null && (
        <span
          role="img"
          aria-label={hint}
          title={hint}
          className="flex shrink-0 items-center text-muted-foreground"
        >
          <HintIcon className="size-3" aria-hidden />
        </span>
      )}
      {pending && (
        <span
          className="flex shrink-0 items-center text-muted-foreground"
          aria-hidden
        >
          <CircleNotchIcon className="size-3.5 animate-spin" />
        </span>
      )}
      {parseableDate(item.updatedAt) && (
        <span className="shrink-0 text-muted-foreground">
          <RelativeTime date={item.updatedAt} />
        </span>
      )}
    </button>
  );
}

/** A tab's item count. Null while the list is still resolving: the tab keeps its
 *  label, but a total that would change as held-back legs land shows nothing. */
function Count({ n }: { n: number | null }) {
  if (n === null) return null;
  return (
    <span className="ml-1.5 text-[10px] tabular-nums text-muted-foreground">
      {n}
    </span>
  );
}

/** A pull request's review badge, sized like Draft. Its text is part of the
 *  option's accessible text, so the meaning never rides color alone. */
function ReviewBadge({ item }: { item: MyWorkItem }) {
  const badge = REVIEW_BADGE[reviewStateOf(item)];
  if (badge === null) return null;
  return (
    <Badge variant={badge.variant} className="h-4">
      {badge.check && <CheckIcon aria-hidden />}
      {badge.label}
    </Badge>
  );
}

function QuietLine({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
      <span className="max-w-sm">{children}</span>
    </p>
  );
}

/** The lines under the error title: a lone provider whose sign-in is the fixable
 *  thing gets that remedy, a lone provider otherwise gets its own summary, and
 *  several failing at once each get a labelled one. Summaries, never raw text:
 *  forge CLI output is multi-line, and an outage reads as the shared
 *  "Couldn't reach …" line. */
function errorLines(
  errors: LegError[],
  signIn: ForgeProvider | null,
): string[] {
  if (signIn !== null) return [SIGN_IN_BODY[signIn]];
  if (errors.length === 1) return [presentError(errors[0].error).summary];
  return errors.map((e) => {
    const label = providerLabel(e.provider);
    const summary = presentError(e.error).summary;
    // The outage and rate-limit sentences already name their forge; a limit an
    // app headline wraps reads as that headline, so it keeps the label.
    return summary.startsWith(`Couldn't reach ${label}`) ||
      rateLimitSummary(e.error) !== null
      ? summary
      : `${label}: ${summary}`;
  });
}

/** Shown only when every configured forge failed, so it never hides rows another
 *  provider supplied. Offers a retry either way. */
function MyWorkError({
  errors,
  onRetry,
}: {
  errors: LegError[];
  onRetry: () => void;
}) {
  const soleProvider = errors.length === 1 ? errors[0].provider : null;
  const soleError = errors.length === 1 ? errors[0].error : null;
  const soleKind = isAppError(soleError) ? soleError.kind : "";
  const signIn =
    soleProvider !== null && SIGN_IN_KINDS.has(soleKind) ? soleProvider : null;
  // The lines above show summaries only, so Details is the one route to the raw
  // forge text (an outage's host and OS reason ride only there).
  const details =
    errors.length === 1
      ? presentError(errors[0].error)
      : composedErrorPresentation(
          "Couldn't load your work",
          errors.map((e) => e.error),
          errors.map((e) => providerLabel(e.provider)),
        );
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <p className="text-xs font-medium">
        {signIn !== null ? SIGN_IN_TITLE[signIn] : "Couldn't load your work"}
      </p>
      <div className="max-w-xs text-xs text-muted-foreground">
        {errorLines(errors, signIn).map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => useErrorDialog.getState().open(details)}
        >
          Details
        </Button>
      </div>
    </div>
  );
}
