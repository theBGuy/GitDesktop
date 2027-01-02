import { create } from "zustand";
import type { IssueStateFilter } from "@/lib/git/api/issues";
import { normPath } from "@/lib/git/path";
import type { CommitAuthor, RemoteLens, RepoInfo } from "@/lib/git/types";
import { isMac, isWindows } from "@/lib/hotkeys/binding";
import type { PrSection } from "@/lib/pulls/pr-section";
import type { PrListTab } from "@/lib/remote-state-filter";
import {
  type DepartureCell,
  onRepoTabsChange,
  planRetarget,
  type RetargetPlan,
  tabForPath,
  tabKnownForPath,
} from "@/lib/repo-tabs/store";
import { registerSettingsOpener } from "@/lib/settings-opener";
import {
  DEFAULT_SIDEBAR_TABS,
  type SidebarTabs,
  sameSidebarTabs,
  shownSidebarTabs,
} from "@/lib/sidebar-tabs";
import { draftKeyBranch, retargetAmendPin } from "@/lib/stores/draft-pin";
import {
  type AnchorReader,
  armAnchorReader,
  armCarry,
  armLinkHop,
  type BoardReturnRequest,
  currentEntry,
  currentSegment,
  dropRepository,
  EMPTY_NAV_HISTORY,
  type NavHistory,
  type NavRestoreOptions,
  type NavSegmentTarget,
  type NavSelectionKey,
  type NavTargetCheck,
  navLensHooks,
  onceAnchorReader,
  pruneHiddenTabs,
  readNavAnchor,
  readNavLens,
  recordNavigation,
  registerNavTabProbe,
  replaceCurrentStop,
  respellTrail,
  restoreStep,
  restoreTarget,
  sameFolder,
  syncLens,
  takeAnchorReader,
  takeCarry,
  takeLinkHop,
} from "@/lib/stores/nav-history";
import { holdNavigation } from "@/lib/stores/navigator-hold";
import {
  capturePlace,
  EMPTY_REPOINTED_PLACES,
  placeLandingTab,
  placePatch,
  placeSelectionPatch,
  type RepointedPlaces,
  type RepoPlace,
  repointedPlaceFor,
  repointedPlacesAfter,
  saveRepoPlace,
  takeRepoPlace,
} from "@/lib/stores/repo-place";
import { startViewTransition } from "@/lib/view-transition";

export type AppView =
  "welcome" | "repo" | "settings" | "help" | "explore" | "mywork";
/** The views that can sit UNDER an overlay — where closing one returns to. */
type NonOverlayView = "welcome" | "repo";
/** Views that overlay a real screen. Derived from {@link AppView}, and
 *  `OVERLAY_VIEWS` below is exhaustive over it, so a new AppView member stops
 *  compiling until it is classified as one or the other. */
type OverlayView = Exclude<AppView, NonOverlayView>;
const OVERLAY_VIEWS: Record<OverlayView, true> = {
  settings: true,
  help: true,
  explore: true,
  mywork: true,
};
/** A type predicate rather than a boolean: the else branch has to narrow to
 *  {@link NonOverlayView} for the `previousView` writes to type-check at all. */
function isOverlayView(v: AppView): v is OverlayView {
  return v in OVERLAY_VIEWS;
}
/** Why History offers no single commit for Edit dates: several are selected,
 *  or Search all history is searching. */
export type HistoryDatesHold = "multi-select" | "search";

/** The rows picked in History's list, beside `selectedCommitHash`, the one it shows alone. */
export interface CommitPicks {
  /** Full ids, newest first: in the loaded log's order as of the last pick, or of a later
   *  answer that held them all, any it didn't hold last. Empty when no row is picked but a
   *  Shift step still has an anchor. */
  hashes: readonly string[];
  /** The row a Shift step extends from. */
  anchor: string | null;
  /** Whether no row between the first and the last was left out: false over one that was,
   *  null while that isn't known, since the loaded log doesn't hold a pick and shows no such
   *  row between the others. A pick judges the rows shown; a prune or a new log answer
   *  judges the whole loaded log, and never takes back true. */
  unbroken: boolean | null;
}

/** `picks` without the commits `gone` names: the same object when it names none of
 *  them, null once neither a pick nor the anchor is left. */
export function picksWithout(
  picks: CommitPicks,
  gone: (hash: string) => boolean,
): CommitPicks | null {
  const hashes = picks.hashes.filter((h) => !gone(h));
  const anchor =
    picks.anchor !== null && gone(picks.anchor) ? null : picks.anchor;
  if (hashes.length === picks.hashes.length && anchor === picks.anchor)
    return picks;
  if (hashes.length === 0 && anchor === null) return null;
  return { hashes, anchor, unbroken: picks.unbroken };
}

/** What a prune that leaves `left` of the picks writes. Never the epoch: a prune is no
 *  user action. The last one of several becomes the commit shown, or the list would
 *  highlight a commit the pane doesn't show. A lone pick the prune changed always has an
 *  anchor, itself when none is left, or a Shift step would have no start. */
function picksPrunedTo(
  s: Pick<UiState, "selectedCommitHash" | "commitPicks">,
  left: CommitPicks | null,
): Partial<
  Pick<UiState, "selectedCommitHash" | "commitPicks" | "pendingCommitReveal">
> {
  const lastOne =
    left?.hashes.length === 1 && left !== s.commitPicks ? left.hashes[0] : null;
  if (left === null || lastOne === null) return { commitPicks: left };
  const kept = { ...left, anchor: left.anchor ?? lastOne };
  const ofSeveral = (s.commitPicks?.hashes.length ?? 0) > 1;
  if (!ofSeveral || lastOne === s.selectedCommitHash)
    return { commitPicks: kept };
  return {
    commitPicks: kept,
    selectedCommitHash: lastOne,
    pendingCommitReveal: null,
  };
}

/** `picks` with `from`'s place taken by `to`, the commit a rewrite made of it: the
 *  same object when they hold `from` nowhere. */
function picksRenamed(
  picks: CommitPicks,
  from: string,
  to: string,
): CommitPicks {
  if (picks.anchor !== from && !picks.hashes.includes(from)) return picks;
  return {
    hashes: picks.hashes.map((h) => (h === from ? to : h)),
    anchor: picks.anchor === from ? to : picks.anchor,
    unbroken: picks.unbroken,
  };
}

/** What a Back/Forward step does to History's picks: they yield to a commit other than
 *  the one shown, or the list would highlight one commit and the pane show another. */
function picksAfterStep(
  patch: Partial<UiState>,
  shown: string | null,
): Partial<UiState> {
  return patch.selectedCommitHash !== undefined &&
    patch.selectedCommitHash !== shown
    ? { commitPicks: null }
    : {};
}

export type RepoTab =
  | "changes"
  | "history"
  | "compare"
  | "pulls"
  | "issues"
  | "projects"
  | "discussions"
  | "actions"
  | "findings"
  | "tags"
  | "insights"
  | "code-todos"
  | "tasks"
  | "agent";
/** Where the guide was opened from: the open repository tab, or the screen it was opened over. */
export type GuideOrigin = RepoTab | Exclude<AppView, "repo" | "help">;
/** The paragraph, list item or code block a search result landed on. */
export interface GuideBlockPlace {
  /** Text of the heading above it; null before the first. */
  heading: string | null;
  /** Which of the page's blocks it was, and all its text: Hide AI can move another
   *  one to that position. */
  position: number;
  text: string;
  /** The words searched for, which find the match in it. */
  words: string[];
}
/** The guide page last read and how far down it was, by its text rather than in
 *  pixels, since another window size lays the text out anew. */
export interface GuidePlace {
  page: string;
  /** Text of the heading being read; null before the first. No page repeats one,
   *  and an index would shift when Hide AI takes an earlier heading out. */
  heading: string | null;
  /** How far the pane's top was from that heading to the next one, or to the end
   *  of the text, as a fraction. Below 0 while the heading is still under it. */
  through: number;
  /** What a jump went to, while it is held and in view: a heading by its text, or a
   *  block. The end of the page can keep it below the heading being read. Null
   *  without one. */
  jumped: string | GuideBlockPlace | null;
}
/** Total over {@link RepoTab}, so the runtime check below can't drift from the union. */
const REPO_TAB_KEYS: Record<RepoTab, true> = {
  changes: true,
  history: true,
  compare: true,
  pulls: true,
  issues: true,
  projects: true,
  discussions: true,
  actions: true,
  findings: true,
  tags: true,
  insights: true,
  "code-todos": true,
  tasks: true,
  agent: true,
};
/** Narrows an untrusted value (a hydrated notification's target) to a real tab. */
export function isRepoTab(v: unknown): v is RepoTab {
  return typeof v === "string" && Object.hasOwn(REPO_TAB_KEYS, v);
}
/** A create dialog the command palette / New menus can request from any tab. */
export type CreateKind =
  | "issue"
  | "local-issue"
  | "jira-issue"
  | "pr"
  | "local-pr"
  | "release"
  | "tag"
  | "discussion";
/** The tab each create dialog lives on; requestCreate switches to it. */
const CREATE_TAB: Record<CreateKind, RepoTab> = {
  issue: "issues",
  "local-issue": "issues",
  "jira-issue": "issues",
  pr: "pulls",
  "local-pr": "pulls",
  release: "tags",
  tag: "tags",
  discussion: "discussions",
};
/** A Settings section to open directly (matches SettingsScreen's panel ids). */
export type SettingsTarget =
  | "general"
  | "ai"
  | "mcp-servers"
  | "automations"
  | "notifications"
  | "keyboard"
  | "accounts"
  | "git"
  | "editor"
  | "terminal"
  | "updates"
  | "appearance";
/** Elements inside a Settings panel a deep link can land on, each keyed to the
 *  panel that hosts it: the anchor applies only while that panel is active. */
export const SETTINGS_ANCHOR_PANEL = {
  "agent-sandbox": "ai",
  "folder-menus": "general",
  "github-links": "general",
  "sidebar-tabs": "appearance",
  "terminal-command": "terminal",
  "git-identity": "git",
} as const satisfies Record<string, SettingsTarget>;
export type SettingsAnchor = keyof typeof SETTINGS_ANCHOR_PANEL;

export interface SelectedPr {
  kind: "local" | "remote";
  /** Local PR id, or the remote PR number as a string. */
  id: string;
}

export interface SelectedIssue {
  kind: "local" | "remote" | "jira";
  /** Local issue id, the remote issue number as a string, or the Jira issue key
   *  (e.g. `PROJ-123`). */
  id: string;
}

/** Selected security finding, one variant per category the Findings tab lists.
 *  Alert / code-scanning / secret-scanning numbers are per-category sequences, so
 *  the `type` tag is what keeps two same-numbered findings distinct. */
export type SelectedFinding =
  | { type: "alert"; number: number }
  | { type: "codeScanning"; number: number }
  | { type: "secretScanning"; number: number }
  | { type: "advisory"; ghsaId: string }
  /** GitLab pipeline-report findings. `id` is always a *derived* identity —
   *  `secureFindingId` for SAST/secrets, `codeQualityFindingId` for code
   *  quality — because a report can omit the id or fingerprint outright, and
   *  every finding missing one would otherwise share the empty string. */
  | {
      type: "glFinding";
      category: "sast" | "secretDetection" | "codeQuality";
      id: string;
    }
  /** Bitbucket Code Insights annotations. Both uuids are server-guaranteed, and
   *  an annotation's is unique only within its report, so the pair is what
   *  identifies one row. */
  | { type: "bbFinding"; reportUuid: string; annotationUuid: string };

/** How many rows each Findings category has asked for. In the store (not panel
 *  state) so the list and the detail pane build identical query keys and share
 *  one cache entry. */
export interface FindingsLimits {
  alerts: number;
  codeScanning: number;
  secretScanning: number;
  advisories: number;
  /** Shared by GitLab's three categories — they come from one pipeline query. */
  gitlab: number;
  /** Bounds annotations per Bitbucket report — one query. */
  bitbucket: number;
}

/** One page per category — matches the shared LoadMoreRow PAGE_SIZE. */
const DEFAULT_FINDINGS_LIMITS: FindingsLimits = {
  alerts: 100,
  codeScanning: 100,
  secretScanning: 100,
  advisories: 100,
  gitlab: 100,
  bitbucket: 100,
};

/** The Changes list's kind chips. */
export type ChangesFilterKind =
  "included" | "excluded" | "new" | "modified" | "deleted";

/** The Actions run filters' branch: "This branch" follows HEAD; a branch picked by name
 *  stays put. */
export type RunBranchFacet = { current: true } | { name: string };

/** The Actions tab's server-side run filters. */
export interface RunFacets {
  workflow?: { id: number; name: string };
  event?: string;
  status?: string;
  branch?: RunBranchFacet;
  actor?: { name: string; id: string };
}

/** The repository view's list filters. Part of a tab's place (repo-place.ts), so each
 *  repository tab keeps its own; a Back/Forward entry carries none of them, though a
 *  Back or Forward that re-points the tab back restores them from the tab's
 *  `repointedPlaces`. A list value holds each item once, in the order it was picked. */
export interface ListFilters {
  prState: PrListTab;
  prSearch: string;
  prArchived: boolean;
  prAuthors: readonly string[];
  prLabels: readonly string[];
  prLimit: number;
  issueState: IssueStateFilter;
  issueSearch: string;
  issueArchived: boolean;
  issueAuthors: readonly string[];
  issueLabels: readonly string[];
  issueLimit: number;
  actionsSearch: string;
  actionsFacets: RunFacets;
  discussionsSearch: string;
  discussionsCategory: string | null;
  discussionsLimit: number;
  historySearch: string;
  historySearchAll: boolean;
  changesSearch: string;
  changesKinds: readonly ChangesFilterKind[];
  tagsSearch: string;
  findingsSearch: string;
  todosSearch: string;
  /** The markers turned off, so the default (every marker on) is empty. */
  todoMarkersOff: readonly string[];
  projectsArchived: boolean;
  sessionsSearch: string;
  depsSearch: string;
  depsDirectOnly: boolean;
  insightsAllTime: boolean;
}

/** Every key but `prState` and `issueState`, which only the actions `setPrListState`,
 *  `settlePrAlign`, `setIssueListState` and `settleIssueAlign` move; a repository
 *  change and a place restore replace the whole object, both keys included. */
export type ListFilterKey = Exclude<
  keyof ListFilters,
  "prState" | "issueState"
>;
/** The keys holding a list of picks. */
type ListFilterValuesKey = {
  [K in keyof ListFilters]: ListFilters[K] extends readonly unknown[]
    ? K
    : never;
}[keyof ListFilters];
/** The on/off keys. */
type ListFilterFlagKey = {
  [K in keyof ListFilters]: ListFilters[K] extends boolean ? K : never;
}[keyof ListFilters];
/** A patch of several keys; `prState` and `issueState` are refused. */
type ListFiltersPatch = Partial<Pick<ListFilters, ListFilterKey>> & {
  prState?: never;
  issueState?: never;
};

/** Depths are one page per list — matches the shared LoadMoreRow PAGE_SIZE. */
export const DEFAULT_LIST_FILTERS: ListFilters = {
  prState: "open",
  prSearch: "",
  prArchived: false,
  prAuthors: [],
  prLabels: [],
  prLimit: 100,
  issueState: "open",
  issueSearch: "",
  issueArchived: false,
  issueAuthors: [],
  issueLabels: [],
  issueLimit: 100,
  actionsSearch: "",
  actionsFacets: Object.freeze({}),
  discussionsSearch: "",
  discussionsCategory: null,
  discussionsLimit: 100,
  historySearch: "",
  historySearchAll: false,
  changesSearch: "",
  changesKinds: [],
  tagsSearch: "",
  findingsSearch: "",
  todosSearch: "",
  todoMarkersOff: [],
  projectsArchived: false,
  sessionsSearch: "",
  depsSearch: "",
  depsDirectOnly: false,
  insightsAllTime: false,
};

/** A sidebar tab that has a list scroller: every RepoTab but "projects". */
export type ListScrollKey = Exclude<RepoTab, "projects">;
/** scrollTop of each sidebar list the open tab has shown; an absent key means no stored offset. */
export type ListScroll = Readonly<Partial<Record<ListScrollKey, number>>>;
export const DEFAULT_LIST_SCROLL: ListScroll = Object.freeze({});

const isPlainObject = (v: object): boolean => {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** Equal by content: arrays by index, plain objects (prototype `Object.prototype` or
 *  null) by their enumerable own keys (`Object.keys`, order ignored), each member
 *  compared the same way, anything else by `Object.is`. An object value's nested members
 *  are rebuilt on every pick, so a reference compare would read a re-pick as a change. */
function sameListValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => sameListValue(v, b[i]))
    );
  }
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null ||
    !isPlainObject(a) ||
    !isPlainObject(b)
  ) {
    return false;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every(
      (k) =>
        Object.hasOwn(b, k) &&
        sameListValue(
          (a as Record<string, unknown>)[k],
          (b as Record<string, unknown>)[k],
        ),
    )
  );
}

/** `live` with `patch` applied, list values deduped. `live` itself when nothing would
 *  change, and every key the patch leaves equal keeps its stored reference. */
function mergeListFilters(
  live: ListFilters,
  patch: Partial<ListFilters>,
): ListFilters {
  const changed: Record<string, unknown> = {};
  let any = false;
  for (const [key, raw] of Object.entries(patch)) {
    if (raw === undefined) continue;
    const value = Array.isArray(raw) ? [...new Set(raw)] : raw;
    if (sameListValue(live[key as keyof ListFilters], value)) continue;
    changed[key] = value;
    any = true;
  }
  return any ? { ...live, ...(changed as Partial<ListFilters>) } : live;
}

export interface SelectedFile {
  path: string;
  staged: boolean;
  untracked: boolean;
}

/** Which forge sign-in the global ReconnectDialog is driving; null = closed.
 *  `mode: "login"` signs in a new session, `"refresh"` renews an existing one. */
export interface ReconnectTarget {
  provider: "github" | "gitlab";
  host: string;
  mode: "login" | "refresh";
  /** Extra OAuth scopes to request alongside the ones already granted. GitHub
   *  `refresh` only — the backend refuses them on any other arm. */
  scopes?: string[];
}

/** An in-progress commit message, persisted per repo + branch. */
export interface CommitDraft {
  title: string;
  body: string;
  coAuthors: CommitAuthor[];
  aiGenerated: boolean;
  amendingHash: string | null;
  /** The HEAD shown when useAmendCommit ran (`headBranchPin`'s form; on the
   *  force-push route, at confirm), the amend's branch pin beside `amendingHash`.
   *  Null when not amending, or when status was unread then and the oid pin
   *  stands alone. */
  amendingBranch: string | null;
  /** Skip the pre-commit and commit-msg hooks for this draft's commit only: it
   *  leaves with the message when the commit lands. */
  skipHooks: boolean;
}

const EMPTY_COMMIT_DRAFT: CommitDraft = {
  title: "",
  body: "",
  coAuthors: [],
  aiGenerated: false,
  amendingHash: null,
  amendingBranch: null,
  skipHooks: false,
};

/** The part of a repository change a tabbed repository keeps as its place
 *  (repo-place.ts): saved when it is left, restored by a plain return. A new
 *  selection key fails `tsc -b` here until it is classed. */
const PLACE_RESET = {
  compareBranch: null,
  selectedPr: null,
  selectedIssue: null,
  selectedDiscussion: null,
  selectedRunId: null,
  selectedFinding: null,
  findingsLimits: DEFAULT_FINDINGS_LIMITS,
  listFilters: DEFAULT_LIST_FILTERS,
  listScroll: DEFAULT_LIST_SCROLL,
  repointedPlaces: EMPTY_REPOINTED_PLACES,
  selectedTag: null,
  selectedTodo: null,
  selectedFile: null,
  selectedCommitHash: null,
  compareCommitHash: null,
  navHistory: EMPTY_NAV_HISTORY,
} satisfies Pick<
  UiState,
  | NavSelectionKey
  | "findingsLimits"
  | "listFilters"
  | "listScroll"
  | "repointedPlaces"
  | "navHistory"
>;

/** The part every repository change resets, tabbed or not: open dialogs,
 *  one-shots, and the commit box's mirrors of `commitDrafts`, which reload
 *  for the arriving repository and branch. */
const TRANSIENT_RESET: Partial<UiState> = {
  // Absent on purpose: `queuedMerges` keys embed the repoPath (and lens), so
  // entries can't leak across repos, and clearing here would kill the queued-merge
  // chip's promised session persistence on any repo round-trip.
  localPrCreate: null,
  forgePrCreate: null,
  commitDialogOpen: false,
  pendingPrSection: null,
  pendingReviewId: null,
  pendingPrAlign: false,
  pendingIssueAlign: false,
  pendingCommitReveal: null,
  commitPicks: null,
  pendingIssueDraft: null,
  pendingCreate: null,
  repoSettingsRequest: null,
  commitTitle: "",
  commitBody: "",
  commitCoAuthors: [],
  commitAiGenerated: false,
  amendingHash: null,
  amendingBranch: null,
  commitSkipHooks: false,
  activeDraftKey: null,
  draftOnDetachedHead: false,
  draftKeyRemaps: {},
  boardReturn: null,
};

/** What every repository-changing set spreads first; a restored place and the
 *  landing's own fields are spread after it. Staying in the same repository
 *  keeps the user's other selections. */
const CROSS_REPO_RESET: Partial<UiState> = {
  ...TRANSIENT_RESET,
  ...PLACE_RESET,
};

/** Key a queued merge by the SAME identity the PR view uses — repo + number +
 *  lens. The lens is part of it because a fork's origin and upstream can both
 *  carry a pull request numbered 7, and the view flips lens while staying
 *  mounted: without it, one lens's chip shows on the other, and the
 *  clear-on-non-OPEN effect deletes the other's record.
 *
 *  Opaque (never parsed back) and collision-free read from the RIGHT: the lens is
 *  a fixed two-value enum and the number is digits, so neither trailing segment
 *  can contain `#` however exotic the path in front of them is. */
export function queuedMergeKey(
  repoPath: string,
  number: number,
  lens: RemoteLens,
): string {
  return `${repoPath}#${number}#${lens}`;
}

/** Key a commit draft so each repo + branch keeps its own message. A git branch
 *  name can't contain a colon, so the key stays unambiguous. */
export function commitDraftKey(repoPath: string, branch: string): string {
  return `${repoPath}:${branch}`;
}

/** Where the draft captured under `key` lives now, following branch renames.
 *  Remaps are collapsed on write, so one lookup covers a chain of renames. */
export function resolveDraftKey(
  remaps: Record<string, string>,
  key: string | null,
): string | null {
  return key === null ? null : (remaps[key] ?? key);
}

export function isEmptyDraft(d: CommitDraft): boolean {
  return (
    !d.title &&
    !d.body &&
    d.coAuthors.length === 0 &&
    d.amendingHash === null &&
    !d.aiGenerated &&
    !d.skipHooks
  );
}

/** A commit whose outcome is pending: the draft key it was pressed under, and the
 *  key that draft has now. Both are null only when no named branch was loaded first:
 *  a HEAD detached later keeps the last branch's key. */
interface PendingCommit {
  repoPath: string;
  pressedKey: string | null;
  key: string | null;
}
let lastPendingCommit = 0;

/** The commit fields as shown, in a draft's form. */
const liveDraft = (s: UiState): CommitDraft => ({
  title: s.commitTitle,
  body: s.commitBody,
  coAuthors: s.commitCoAuthors,
  aiGenerated: s.commitAiGenerated,
  amendingHash: s.amendingHash,
  amendingBranch: s.amendingBranch,
  skipHooks: s.commitSkipHooks,
});

const hasText = (text: string) => text.trim().length > 0;

/** An older draft (a failed commit's, a renamed branch's or a saved one) together with
 *  what was written since: the older message leads and the newer text goes under it, so
 *  neither is lost. The amend target stays the older draft's. */
function mergeFailedDraft(
  failed: CommitDraft,
  newer: CommitDraft,
): CommitDraft {
  if (isEmptyDraft(newer)) return failed;
  // Editing AI text by hand never clears the flag, so one AI part marks the whole.
  const hasAiText = (d: CommitDraft) =>
    d.aiGenerated && (hasText(d.title) || hasText(d.body));
  const title = hasText(failed.title) ? failed.title : newer.title;
  // Text the failed message already holds isn't repeated under it.
  const under = [
    newer.title.trim() === title.trim() ? "" : newer.title,
    newer.body.trim() === failed.body.trim() ? "" : newer.body,
  ].filter(hasText);
  const credited = new Set(failed.coAuthors.map((a) => a.email.toLowerCase()));
  return {
    ...failed,
    title,
    body:
      under.length === 0
        ? failed.body
        : [failed.body.trimEnd(), ...under].filter(hasText).join("\n\n"),
    coAuthors: [
      ...failed.coAuthors,
      ...newer.coAuthors.filter((a) => !credited.has(a.email.toLowerCase())),
    ],
    aiGenerated: hasAiText(failed) || hasAiText(newer),
    skipHooks: failed.skipHooks || newer.skipHooks,
  };
}

/** `met` without what `early` holds as well, once `early` was joined under `saved`.
 *  {@link mergeFailedDraft} writes what both hold only once, so {@link writtenSince}
 *  would count it as `met`'s. Text goes from `met` too where `saved` has none: what the
 *  join shows there is all `early`'s. */
function metWithoutEarly(
  met: CommitDraft,
  saved: CommitDraft,
  early: CommitDraft,
): CommitDraft {
  const left = (field: "title" | "body") =>
    !hasText(saved[field]) || saved[field].trim() === early[field].trim()
      ? ""
      : met[field];
  const entered = new Set(early.coAuthors.map((a) => a.email.toLowerCase()));
  return {
    ...met,
    title: left("title"),
    body: left("body"),
    coAuthors: met.coAuthors.filter((a) => !entered.has(a.email.toLowerCase())),
    skipHooks: met.skipHooks && !early.skipHooks,
  };
}

/** What the user wrote into `now` since `met` (null = nothing) was there. An edit stores
 *  every field, so only the ones that differ are theirs; an amend begun since brings
 *  its whole text. */
function writtenSince(
  now: CommitDraft,
  met: CommitDraft | null,
): CommitDraft | undefined {
  if (met === null) return now;
  const amends =
    now.amendingHash !== null && now.amendingHash !== met.amendingHash;
  const title = amends || now.title !== met.title ? now.title : "";
  // Text joined under `met`'s body, as mergeFailedDraft does with what was typed before
  // the branch was read, counts without the body above it, which is `met`'s.
  const above = `${met.body.trimEnd()}\n\n`;
  const body = ((): string => {
    switch (true) {
      case amends:
        return now.body;
      case now.body === met.body:
        return "";
      case above.trim() !== "" && now.body.startsWith(above):
        return now.body.slice(above.length);
      default:
        return now.body;
    }
  })();
  const there = new Set(met.coAuthors.map((a) => a.email.toLowerCase()));
  const written: CommitDraft = {
    title,
    body,
    coAuthors: now.coAuthors.filter((a) => !there.has(a.email.toLowerCase())),
    aiGenerated: now.aiGenerated && `${title}${body}`.trim().length > 0,
    amendingHash: amends ? now.amendingHash : null,
    amendingBranch: amends ? now.amendingBranch : null,
    skipHooks: now.skipHooks && !met.skipHooks,
  };
  return isEmptyDraft(written) ? undefined : written;
}

/** What an opener of the hoisted "create local PR" dialog hands in. */
export interface LocalPrSeed {
  defaultHead?: string;
  defaultBase?: string;
  title?: string;
  body?: string;
  /** Stay where the user is after it was created. */
  stays?: boolean;
}

/** What an opener of the hoisted forge create dialog hands in. */
export interface ForgePrSeed {
  head: string;
  /** For a pull request on origin. */
  base?: string;
  /** For one on the parent of a fork, taken where the parent has that branch. With it, a
   *  switch between the two moves a Base that the user didn't pick. */
  parentBase?: string;
  title?: string;
  body?: string;
  /** Refuse the push when the remote has a branch of this name at another commit. */
  creates?: boolean;
}

export interface UiState {
  view: AppView;
  /** Underlying view to return to when an overlay (settings, help, explore, my
   *  work) closes. */
  previousView: NonOverlayView;
  /** Written by the `openHelp` that shows the guide, in the set that switches the
   *  view: `previousView` can't answer it for a guide opened over another overlay. */
  guideOrigin: GuideOrigin;
  /** Where the guide was last left, for a reopen from the same {@link UiState.guideOrigin};
   *  an open from another one drops it. Kept across repositories, since it names
   *  nothing of theirs. */
  guidePlace: GuidePlace | null;
  /** Settings section to jump to when opening Settings; null = leave as-is.
   *  Consumed (and cleared) by SettingsScreen once applied. */
  settingsTarget: SettingsTarget | null;
  /** Element in that section to scroll to and focus; null = the panel's top.
   *  Consumed once by its host, or dropped by SettingsScreen when the active panel
   *  isn't the anchor's, so a later visit never re-scrolls. */
  settingsAnchor: SettingsAnchor | null;
  /** Whether the MCP-registry browser (Settings → MCP servers) is open. In the store so the
   *  command palette can deep-link to it in one atomic navigation, whether or not the panel
   *  is mounted yet. */
  mcpBrowseOpen: boolean;
  /** Whether the Activity & Notifications popover is open. Held in the store so
   *  the command palette / a hotkey can toggle it regardless of which mount
   *  (header dock or bottom strip) is currently on screen. */
  activityOpen: boolean;
  /** The forge sign-in the global ReconnectDialog is driving; null = closed. Held
   *  in the store so any surface (repo panels, Settings, the palette) can open the
   *  one shared dialog. */
  reconnectTarget: ReconnectTarget | null;
  /** Session-scoped dismissals of the token-expiry notice, keyed
   *  `${provider}|${host}|${expiresAt}`. In-memory only (never persisted), so a
   *  dismissed notice returns next launch until the token is actually renewed. */
  dismissedExpiryNotices: Set<string>;
  /** Pull requests whose merge the forge accepted into a MERGE QUEUE rather than
   *  landing, keyed by {@link queuedMergeKey}. Nothing the app can fetch carries
   *  that state (no mergeStateStatus member reports it), so the accepted outcome
   *  is the only evidence there is — recorded here so the chip survives a switch
   *  away and back. In-memory only: a relaunch forgets, and the PR's own state
   *  takes over once it lands. */
  queuedMerges: Record<string, true>;
  repoPath: string | null;
  repoName: string | null;
  repoTab: RepoTab;
  /** Branch to compare the current branch against, on the Compare tab. */
  compareBranch: string | null;
  /** Selected PR on the Pull Requests tab. */
  selectedPr: SelectedPr | null;
  /** PR sub-tab to land on when the Pulls view next opens a PR — set from a
   *  notification row's click-through so the event's own tab opens; null asks
   *  for no switch. Consumed and cleared by the PR detail views. */
  pendingPrSection: PrSection | null;
  /** Review the Pulls view should scroll to once the opened PR's details land —
   *  set from a review notification's click-through, null when the event names no
   *  review. Consumed by the PR detail view, which hands it to its own reveal
   *  state rather than reading it per render. */
  pendingReviewId: string | null;
  /** One-shot: the Pulls list should align its state tab with the opened PR's
   *  ACTUAL state once that state is known. Raised only by `openPr` and
   *  `selectPrWithAlign`: the opens from outside the list and the PR a local
   *  create or a promote opens, since neither the event behind an open nor the
   *  tab on screen names that PR's state. A restored place and a Back/Forward
   *  step leave it down: the tab is the user's.
   *  Consumed by the panel once the state lands (`settlePrAlign`); a list
   *  reselection clears it, so it can only ever align the PR it opened. */
  pendingPrAlign: boolean;
  /** One-shot: the Issues list should align its state tab with the opened issue's
   *  ACTUAL state once that state is known. Raised only by `openIssue` and
   *  `selectIssueWithAlign`: the opens from outside the list and the issue a create
   *  or promote opens. A restored place and a Back/Forward step leave it down: the
   *  tab is the user's. Consumed by the panel through `settleIssueAlign`; a list
   *  reselection clears it. */
  pendingIssueAlign: boolean;
  /** One-shot: the commit hash an explicit commit open (`openCommit`: Blame, or
   *  History's own off-branch Open commit) asks the commit list to scroll to, even on
   *  a return whose restored offset would otherwise stand. A pick in History's list, a
   *  restored place and a Back/Forward step leave it null. Consumed by the list's
   *  reveal (`settleCommitReveal`). */
  pendingCommitReveal: string | null;
  /** Selected issue on the Issues tab. */
  selectedIssue: SelectedIssue | null;
  /** Selected discussion (by number) on the Discussions tab. */
  selectedDiscussion: { number: number } | null;
  /** A draft to seed the next GitHub-issue create dialog (e.g. "Reference in
   *  new issue" from a discussion, or "Duplicate issue"); consumed and cleared
   *  by IssuesPanel. `labels` (names) carry over when duplicating. */
  pendingIssueDraft: {
    title: string;
    body: string;
    labels?: string[];
  } | null;
  /** A create dialog requested from the palette / a New menu; the owning panel
   *  opens its dialog when this matches its kind, then clears it. Survives the
   *  tab switch requestCreate performs, but not a repo switch (CROSS_REPO_RESET). */
  pendingCreate: CreateKind | null;
  /** The hoisted "create local PR" dialog: null = closed; an object = open, with
   *  optional seeds. Lives at RepositoryView level (outside the tab
   *  <Activity> wrappers) because its success handler navigates to the Pulls tab —
   *  a panel-hosted instance would conceal with the tab that launched it mid-close,
   *  deferring its close and unmount until that tab is next shown. */
  localPrCreate: LocalPrSeed | null;
  /** The hoisted forge create dialog for a branch another tab shows (an agent
   *  session's): null = closed, from the START of the close on, while the popup
   *  still fades. Compare and Pull requests keep dialogs of their own. */
  forgePrCreate: ForgePrSeed | null;
  /** Whether the pop-out commit dialog is open. In the store (not panel state)
   *  because the dialog is hoisted at RepositoryView level and opens from the
   *  palette as well as the commit box — including while the sidebar is
   *  collapsed, where the inline box is Activity-hidden. Not persisted. */
  commitDialogOpen: boolean;
  /** Which opening of the commit dialog this is, so a commit that lands closes only
   *  the one it was pressed in. It only counts up: a repository change that reset it
   *  would hand an earlier opening's number out again. */
  commitDialogSession: number;
  /** Selected workflow run (databaseId) on the Actions tab. */
  selectedRunId: number | null;
  /** Selected finding on the Findings tab. */
  selectedFinding: SelectedFinding | null;
  /** Per-category row limits on the Findings tab; "Load more" bumps one. */
  findingsLimits: FindingsLimits;
  /** The open repository tab's list filters. */
  listFilters: ListFilters;
  /** The open repository tab's sidebar list offsets, written only by `setListScroll`. */
  listScroll: ListScroll;
  /** The list state of the repositories this tab was re-pointed away from, part of its
   *  place; restored only by a Back or Forward that re-points the tab back. */
  repointedPlaces: RepointedPlaces;
  /** A one-shot request to open Repository Settings at a section, raised by
   *  another surface (the Findings tab's "Dependabot is off" card, the
   *  description-ready toast). Stamped with the {@link normPath} repo it was
   *  raised for: CROSS_REPO_RESET already nulls this on every repo switch, so
   *  the stamp is the backstop for a route that ever sets repoPath without it.
   *  The menu that owns the dialog consumes and clears it. */
  repoSettingsRequest: {
    section: "security" | "general";
    repo: string;
  } | null;
  /** Selected tag (by name) on the Tags tab. */
  selectedTag: { tag: string } | null;
  /** Selected TODO on the Code TODOs tab. Carries the scan's authoritative
   *  `marker`/`text` (the Rust scanner gates markers to real comment openers, so
   *  these beat any client-side re-derivation) alongside its path + line. */
  selectedTodo: {
    path: string;
    line: number;
    marker: string;
    text: string;
  } | null;
  selectedFile: SelectedFile | null;
  selectedCommitHash: string | null;
  /** History's picked rows. Null, or without hashes, while none is: the list then
   *  highlights `selectedCommitHash`. Every writer of that field keeps this one in
   *  step in the same set. Not a selection field: Back/Forward and a tab's place
   *  never record it. */
  commitPicks: CommitPicks | null;
  /** Why History's commit detail holds Edit dates: History offers no single
   *  commit to act on. Owned by HistoryPanel's publish effect (null while it
   *  isn't mounted or shown), so no repo switch resets it. Not a selection
   *  field: Back/Forward never records it. */
  historyDatesHold: HistoryDatesHold | null;
  /** Commit selected on the Compare tab. Separate from `selectedCommitHash` (History's) so
   *  neither clobbers the other. Reset when the compare branch changes — a commit from one
   *  branch's compare list may not exist in another's. */
  compareCommitHash: string | null;
  commitTitle: string;
  commitBody: string;
  /** Co-authors credited on the next commit (Co-authored-by trailers). */
  commitCoAuthors: CommitAuthor[];
  generating: boolean;
  /** The draft key the running generation writes to, following renames; null when none
   *  runs or no branch was loaded. Kept apart from `activeDraftKey`, since the user can
   *  leave that draft and come back before the next chunk. */
  generatingDraftKey: string | null;
  /** Whether the current commit draft was produced by AI generation. */
  commitAiGenerated: boolean;
  /** Hash of the commit being amended, or null for a normal commit. */
  amendingHash: string | null;
  /** The live mirror of {@link CommitDraft.amendingBranch}. */
  amendingBranch: string | null;
  /** The live mirror of {@link CommitDraft.skipHooks}. */
  commitSkipHooks: boolean;
  /** Saved commit drafts keyed by repo+branch; survives repo/branch switches.
   *  The live commit fields above mirror the entry for `activeDraftKey`. */
  commitDrafts: Record<string, CommitDraft>;
  activeDraftKey: string | null;
  /** While `activeDraftKey` is null: the status confirmed a detached HEAD, so the
   *  fields weren't written for a branch still unread. In the store because the box and
   *  the dialog both load drafts, and the one that does needn't have seen it. */
  draftOnDetachedHead: boolean;
  /** Draft keys a branch rename moved: captured key -> where that draft lives now.
   *  Lets a generation started before the rename recognise its own draft after it;
   *  a genuine branch switch or a repo switch clears the whole record. */
  draftKeyRemaps: Record<string, string>;
  /** By a running rename's new key: what was saved there when the fields were first
   *  pointed at it (null = nothing), less what the user had entered before the branch
   *  was read, or "moved" once the old name's draft went over early. No switch clears
   *  it, since the rename can settle after one. */
  draftsMetByRename: Record<string, CommitDraft | null | "moved">;
  /** The commits still running, or failed with the message not back yet, by the id
   *  {@link UiState.filePendingCommit} gave. A branch rename moves their keys; no
   *  branch or repository switch clears them, so a failed commit's message reaches its
   *  own branch wherever the user is by then. */
  pendingCommits: Record<number, PendingCommit>;
  /** Back/Forward trail as segments, one per stretch of one repository under one lens.
   *  Written by the recorder at the bottom of this file, by the history-aware actions
   *  (goBack, goForward, syncNavLens, setNavHiddenTabs) and by CROSS_REPO_RESET, which
   *  every repository-changing set spreads, carried ones included: the recorder
   *  rebuilds the trail of a landing with `carryHistory` from the departing state, and
   *  a cross-repository restore or a tabbed repository's plain return overrides the
   *  reset with its own trail in the same set. Rules live in nav-history.ts. */
  navHistory: NavHistory;
  /** Tabs whose panel does not render now (the Agent tab under Hide AI). Written only by
   *  setNavHiddenTabs; the history keeps no entry on one except the current entry. */
  navHiddenTabs: readonly RepoTab[];
  /** The saved sidebar row (the `sidebarTabs` setting), pushed from App. App-wide, so in
   *  neither reset; a landing with no tab of its own reads its first shown tab
   *  (`shownSidebarTabs` against `navHiddenTabs`) at the landing's set. */
  sidebarTabs: SidebarTabs;
  /** One-shot: the Projects panel should return to this anchor. Armed only by goBack,
   *  goForward and a tabbed repository's plain return (openRepo), with the epoch of
   *  the request's own bump, in the same set as any CROSS_REPO_RESET; cleared by the
   *  panel's consume while it is the active tab, by a later restore to an entry
   *  without an anchor, by a syncNavLens re-seed and by CROSS_REPO_RESET (a carried
   *  landing included). */
  boardReturn: BoardReturnRequest | null;
  /** Monotonic count of user navigation/selection actions; an async continuation
   *  snapshots it and strands when it moved. Bumped by every action a USER reaches that
   *  changes what is selected or where they are, overlay screens included (their opens
   *  and closes move `view`, which a landing navigation would flip out from under them);
   *  never by drafts, dialogs, toggles, navigation-owned one-shots, a reactive PRUNE of
   *  a selection the user didn't choose to drop, or an automatic correction the app
   *  performs for itself. A user action whose state lives in a COMPONENT rather than
   *  here bumps through {@link UiState.noteUserInteraction}. Every bump is synchronous at
   *  request time, transition-backed actions included, so a continuation claims its epoch
   *  BEFORE invoking a navigator and never re-reads it after. The one exception: a held
   *  cross-repo navigator's settle-time Settings re-check can bump up to the warm-up
   *  budget late, only while Settings' leave guard is registered (it asks about unsaved
   *  edits, or holds the move while a save is writing; see `openPr`'s hold). */
  interactionEpoch: number;
  /** Advances by one in the set of every landing that applies the cross-repository
   *  reset (`crossRepoReset`), and never resets. A panel that can stay mounted but
   *  hidden across a switch compares it instead of a repoPath change it may never
   *  render. */
  repoVisit: number;
  /** Registered by SettingsScreen while it holds unsaved edits or a save is
   *  writing. Every navigator that can leave Settings from elsewhere consults it
   *  instead of navigating (Settings' own landings and closes are exempt; the
   *  remove-repo close and the worktree promote's landing bypass it); `resume`
   *  re-invokes the intercepted navigation with its original arguments. */
  settingsLeaveGuard: ((resume: () => void) => void) | null;
  setSettingsLeaveGuard: (guard: ((resume: () => void) => void) | null) => void;

  /** Opening a tabbed repository again while it is open, by the exact path
   *  spelling it is open under, keeps the live place and resets only dialogs
   *  and one-shots (another spelling of one folder lands fresh). Any other open
   *  lands on the row's first shown tab with a fresh trail, except a move to
   *  another folder: one that re-points the departing repository tab keeps that
   *  tab's trail, and one whose arriving tab has a place saved in that folder
   *  restores it (on the first shown tab when the place's tab is hidden). A move
   *  within one folder neither saves nor restores a place.
   *  `bypassLeaveGuard` is for the worktree promote's landing only (it moves off
   *  a folder it is about to delete), never a user's gesture. `onApplied` runs
   *  inside the transition callback after the set: a call reaching that callback
   *  applies (a skipped transition still runs its update) unless `stillValid`
   *  refuses it, so callers gate with `claimRepoOpen`/`repoOpenWatermark`
   *  before calling. A held move that Settings cancels, replaces or drops never
   *  fires it either. It never bumps the epoch; the request's bump counted the
   *  move. */
  openRepo: (
    info: RepoInfo,
    opts?: {
      bypassLeaveGuard?: boolean;
      onApplied?: () => void;
      /** Asked with this call's epoch as the switch applies, before anything of it
       *  has: false drops the switch without a word. */
      stillValid?: (epochAtRequest: number) => boolean;
      /** A plain open's plan for `info.root`, read by the landing when it runs.
       *  Only with it can the landing re-point the tab the request captured to
       *  `info.root`, keeping that tab's trail with the arrival as a new segment. */
      retarget?: RetargetPlan;
    },
  ) => void;
  closeRepo: () => void;
  /** `closeRepo` that Settings' leave guard never holds, for the
   *  remove-open-repository close alone: it stops status polling before the
   *  repository is removed (and its folder trashed, when asked). */
  closeRepoUnguarded: () => void;
  /** Open a repo (if not already open) and select a PR — used by a notification
   *  row's click-through. `section` is the sub-tab to land on, or null to leave
   *  whichever tab the user is on. One atomic update so the landing target
   *  survives openRepo's own reset. */
  openPr: (target: {
    kind: "remote" | "local";
    repoPath: string;
    repoName: string;
    ref: string;
    section: PrSection | null;
    /** Keep the Back/Forward history when this landing changes the repository, or the
     *  lens of the same repository: it starts a new segment instead of starting over.
     *  A landing that changes neither records as an unflagged one. The departing stop
     *  is read at the landing. From the repo view it takes its selection as it was
     *  before `beforeSelect`, and its anchor from the current tab's provider, read once
     *  during the landing set; from an overlay it is the stored entry whole, selection
     *  and anchor included, and no provider is read. */
    carryHistory?: boolean;
    /** Review to scroll to once the PR's details land; omitted/null = none. */
    reviewId?: string | null;
    /** Store-external state this navigation depends on, run inside the SAME
     *  view-transition callback as the selection, and only when the landing
     *  applies: a caller's repo-lens write, or the board's opener ref that the
     *  history's anchor read takes. With View Transitions the callback runs in a
     *  later task, crossfaded or not, so a lens write made outside it would pair
     *  the new lens with the old PR number and fetch a pair never selected. A
     *  {@link UiState.noteUserInteraction} it makes is dropped: this navigation's
     *  request-time bump covers it, and a late one would retire a newer action. */
    beforeSelect?: () => void;
    /** Re-check for the deferred-apply window, run FIRST inside the transition
     *  callback: an async caller's validity can lapse between scheduling and applying,
     *  and `false` abandons the whole landing. The argument is the epoch THIS
     *  navigation's own bump produced, so an {@link UiState.interactionEpoch} test is
     *  correct only against it — against any snapshot taken before the call, the
     *  request-time bump makes the check always refuse. */
    stillValid?: (epochAtRequest: number) => boolean;
    /** The caller's capture at its own request, for a caller that awaits before this
     *  call: the landing re-points only that tab. Without it the request is this call. */
    departure?: DepartureCell;
    /** The caller's place among the opens: a held landing claims it, not a fresh one. */
    place?: OpenPlace;
    /** Side effect that counts only if this landing applies (a read-mark), run
     *  inside the transition callback after `stillValid` passed, `beforeSelect`
     *  ran and the set applied: a refused landing, a cross-repo one superseded
     *  during its warm-up, or a move Settings held and then cancelled, replaced
     *  or dropped, never fires it. It never bumps the epoch; the request's bump
     *  counted the move. */
    onApplied?: () => void;
  }) => void;
  /** Open a repo (if not already open) and select one of its issues — the
   *  cross-repo path the work inbox navigates by. ONE atomic update: a repo
   *  switch landing apart from its selection pairs the new repo with the old
   *  selection, and fetches an issue the user never picked. */
  openIssue: (target: {
    repoPath: string;
    repoName: string;
    number: number;
    /** Keep the history across this landing; openPr's field of the same name carries the contract. */
    carryHistory?: boolean;
    /** Store-external state this navigation depends on, run inside the SAME
     *  view-transition callback as the selection (openPr's field of the same
     *  name carries the full rationale). */
    beforeSelect?: () => void;
    /** Deferred-apply re-check; openPr's field of the same name carries the contract. */
    stillValid?: (epochAtRequest: number) => boolean;
    /** The caller's earlier capture; openPr's field of the same name carries the contract. */
    departure?: DepartureCell;
    /** The caller's place; openPr's field of the same name carries the contract. */
    place?: OpenPlace;
  }) => void;
  /** Open a repo (if not already) and land on a workflow run in the Actions tab —
   *  used by a notification's click-through. Atomic, like openPr. */
  openRun: (target: {
    repoPath: string;
    repoName: string;
    runId: number;
    /** Keep the history across this landing; openPr's field of the same name carries the contract. */
    carryHistory?: boolean;
    /** Deferred-apply re-check; openPr's field of the same name carries the contract. */
    stillValid?: (epochAtRequest: number) => boolean;
    /** The caller's earlier capture; openPr's field of the same name carries the contract. */
    departure?: DepartureCell;
    /** The caller's place; openPr's field of the same name carries the contract. */
    place?: OpenPlace;
    /** Landing side effect; openPr's field of the same name carries the contract. */
    onApplied?: () => void;
  }) => void;
  /** Open a repo (if not already) and land on its Agent tab, or on the row's
   *  first shown tab when Agent is hidden by the time the landing applies, which
   *  skips `onApplied`: the Agent tab never showed. Atomic. */
  openAgentTab: (target: {
    repoPath: string;
    repoName: string;
    /** Keep the history across this landing; openPr's field of the same name carries the contract. */
    carryHistory?: boolean;
    /** Deferred-apply re-check; openPr's field of the same name carries the contract. */
    stillValid?: (epochAtRequest: number) => boolean;
    /** The caller's earlier capture; openPr's field of the same name carries the contract. */
    departure?: DepartureCell;
    /** The caller's place; openPr's field of the same name carries the contract. */
    place?: OpenPlace;
    /** Landing side effect; openPr's field of the same name carries the contract. */
    onApplied?: () => void;
  }) => void;
  /** Open a repo (if not already) and, when `tab` is given, land on that tab,
   *  or, while that tab is hidden, directly on the row's first shown tab (never
   *  a saved place's) without running `onApplied`. With no tab, a move to
   *  another folder lands on its saved place's tab (the first shown tab when
   *  that is hidden or there is no place), and within one folder the current
   *  tab stands. Atomic. Unlike openRepo, staying on the same repo path (the
   *  exact spelling; another spelling of one folder resets) resets nothing. */
  openRepoView: (target: {
    repoPath: string;
    repoName: string;
    tab?: RepoTab;
    /** Keep the history across this landing; openPr's field of the same name carries the contract. */
    carryHistory?: boolean;
    /** Deferred-apply re-check; openPr's field of the same name carries the contract. */
    stillValid?: (epochAtRequest: number) => boolean;
    /** The caller's earlier capture; openPr's field of the same name carries the contract. */
    departure?: DepartureCell;
    /** The caller's place; openPr's field of the same name carries the contract. */
    place?: OpenPlace;
    /** Landing side effect; openPr's field of the same name carries the contract. */
    onApplied?: () => void;
  }) => void;
  /** Jump to a commit in the History tab (e.g. from the blame gutter). ONE atomic set of
   *  `repoTab` + `selectedCommitHash` — a follow-up `set()` gets clobbered by the deferred
   *  transition sets elsewhere. Pass the full 40-char hash; CommitDetailView fetches by
   *  hash, so any reachable commit resolves even if history hasn't paged that far. */
  openCommit: (hash: string) => void;
  openSettings: (target?: SettingsTarget, anchor?: SettingsAnchor) => void;
  clearSettingsTarget: () => void;
  clearSettingsAnchor: () => void;
  /** Navigate to Settings → MCP servers and open the registry browser, atomically. */
  openMcpBrowse: () => void;
  setMcpBrowseOpen: (open: boolean) => void;
  setActivityOpen: (open: boolean) => void;
  toggleActivity: () => void;
  /** Open the global ReconnectDialog for a forge sign-in. */
  openReconnect: (target: ReconnectTarget) => void;
  closeReconnect: () => void;
  /** Dismiss the token-expiry notice for `key` (session-scoped, not persisted). */
  dismissExpiryNotice: (key: string) => void;
  /** Record / forget that a PR's merge went into the forge's merge queue. */
  markMergeQueued: (key: string) => void;
  clearMergeQueued: (key: string) => void;
  closeSettings: () => void;
  openHelp: () => void;
  closeHelp: () => void;
  /** Record where the guide is being left; never an interaction (no epoch bump). */
  setGuidePlace: (place: GuidePlace) => void;
  openExplore: () => void;
  closeExplore: () => void;
  openMyWork: () => void;
  closeMyWork: () => void;
  setRepoTab: (tab: RepoTab) => void;
  setCompareBranch: (branch: string | null) => void;
  /** `setCompareBranch` for the panel's own default, picked when the target is
   *  unset or no longer offered (deleted, archived, checked out): an automatic
   *  correction, so it never advances {@link UiState.interactionEpoch}. */
  defaultCompareBranch: (branch: string) => void;
  selectPr: (pr: SelectedPr | null) => void;
  /** Drop the REMOTE PR and issue selections (with the PR's one-shot reveal and
   *  align) in one set: the prune a lens flip runs, never a user's pick, so it
   *  never advances {@link UiState.interactionEpoch}. */
  clearRemoteSelections: () => void;
  /** `selectPr` that also arms `pendingPrAlign`, for a pick made off the list or
   *  the PR a local create or a promote opens: the list's state tab can't contain
   *  every such PR, so the panel resolves its real state and aligns the tab. */
  selectPrWithAlign: (pr: SelectedPr) => void;
  setPendingPrSection: (section: PrSection | null) => void;
  setPendingReviewId: (reviewId: string | null) => void;
  selectIssue: (issue: SelectedIssue | null) => void;
  /** `selectIssue` that also arms `pendingIssueAlign`, for a pick made off the list
   *  or the issue a create or promote opens, as `selectPrWithAlign`. */
  selectIssueWithAlign: (issue: SelectedIssue) => void;
  selectDiscussion: (discussion: { number: number } | null) => void;
  setPendingIssueDraft: (
    draft: { title: string; body: string; labels?: string[] } | null,
  ) => void;
  /** Switch to the create's tab and flag its panel to open the dialog. */
  requestCreate: (kind: CreateKind) => void;
  clearPendingCreate: () => void;
  /** Open the hoisted create-local-PR dialog, optionally seeding it. */
  openLocalPrCreate: (seed?: LocalPrSeed) => void;
  closeLocalPrCreate: () => void;
  /** Open / close the hoisted forge create dialog. */
  openForgePrCreate: (seed: ForgePrSeed) => void;
  closeForgePrCreate: () => void;
  /** Open / close the hoisted pop-out commit dialog. */
  openCommitDialog: () => void;
  closeCommitDialog: () => void;
  selectRun: (id: number | null) => void;
  selectFinding: (finding: SelectedFinding | null) => void;
  setFindingsLimits: (limits: FindingsLimits) => void;
  // The list-filter writers. Each is stamped with the repository it was issued for and
  // sets nothing while another one is live (a departing tab's late render or effect must
  // not land on the arriving tab) or when nothing would change. None bumps the epoch.
  /** One key. */
  setListFilter: <K extends ListFilterKey>(
    repoPath: string,
    key: K,
    value: ListFilters[K],
  ) => void;
  /** Several keys moved by one gesture, in one set. */
  patchListFilters: (repoPath: string, patch: ListFiltersPatch) => void;
  /** Adds (`on` true) or removes `value` in the live list; `on` omitted flips it. Built
   *  from the live value, so several toggles in one batch all land. */
  toggleListFilterValue: <K extends ListFilterValuesKey>(
    repoPath: string,
    key: K,
    value: ListFilters[K][number],
    on?: boolean,
  ) => void;
  /** Sets the negation of the live value. */
  flipListFilter: (repoPath: string, key: ListFilterFlagKey) => void;
  /** The user's Pulls state-tab pick: back to the first page, and any pending align
   *  retired, in one set. */
  setPrListState: (repoPath: string, state: PrListTab) => void;
  /** Consumes the pending align, only while it is armed for `expect.pr` in
   *  `expect.repoPath`. A null outcome only disarms; otherwise the state tab moves to
   *  `tab` (back to the first page when it moves) and the archived toggle turns on for
   *  `revealArchived`. `acted` is whether it set anything, `moved` whether the tab moved. */
  settlePrAlign: (
    expect: { repoPath: string; pr: SelectedPr },
    outcome: { tab: PrListTab; revealArchived: boolean } | null,
  ) => { acted: boolean; moved: boolean };
  /** The user's Issues state-tab pick: back to the first page, and any pending align
   *  retired, in one set. */
  setIssueListState: (repoPath: string, state: IssueStateFilter) => void;
  /** Consumes the pending issue align, only while it is armed for `expect.issue` in
   *  `expect.repoPath`. A null outcome only disarms; otherwise the state tab moves to
   *  `tab` (back to the first page when it moves). `acted` is whether it set anything,
   *  `moved` whether the tab moved. */
  settleIssueAlign: (
    expect: { repoPath: string; issue: SelectedIssue },
    outcome: { tab: IssueStateFilter } | null,
  ) => { acted: boolean; moved: boolean };
  /** Stores one sidebar list's scrollTop, stamped like the list-filter writers. Never
   *  bumps the epoch: a scroll is no request, and a bump would retire a pending open. */
  setListScroll: (repoPath: string, key: ListScrollKey, top: number) => void;
  /** Ask whichever surface owns the Repository Settings dialog to open it at
   *  `section`, for the repo `repoPath` names. Cleared by that surface as it
   *  opens (one-shot). */
  requestRepoSettings: (
    section: "security" | "general",
    repoPath: string,
  ) => void;
  clearRepoSettingsRequest: () => void;
  selectTag: (tag: { tag: string } | null) => void;
  setSelectedTodo: (
    todo: {
      path: string;
      line: number;
      marker: string;
      text: string;
    } | null,
  ) => void;
  selectFile: (file: SelectedFile | null) => void;
  /** Drop the file selection because the file is GONE (a reactive prune against fresh
   *  status), not because the user chose to. The non-bumping route: a background poll
   *  must not advance {@link UiState.interactionEpoch} and strand a click's continuation. */
  clearSelectedFile: () => void;
  /** Replace the selection because the selected file LEFT its section and a
   *  successor should show (the Changes advance) — a reactive pick against fresh
   *  status, not a user action, so like {@link clearSelectedFile} it never bumps
   *  {@link UiState.interactionEpoch}. */
  advanceSelectedFile: (file: SelectedFile) => void;
  /** Advance {@link UiState.interactionEpoch} for a USER action whose state lives in a
   *  component rather than this store — a panel-local tab pick is still "where the user
   *  is". Call it BEFORE the local set, so a continuation strands before it can land.
   *  A no-op inside a navigator's `beforeSelect`, whose request-time bump covers it. */
  noteUserInteraction: () => void;
  /** The user's own pick in History's list: `hash` for the pane, `picks` for the rows. */
  pickCommits: (hash: string, picks: CommitPicks) => void;
  /** Change the picks as a prune or a continuation, never as the user's pick: a no-op
   *  while `repoPath` isn't the live repository or nothing is picked, silent when `next`
   *  returns the same object, and never a bump of {@link UiState.interactionEpoch}. The
   *  last one left of several becomes the commit shown. */
  updateCommitPicks: (
    repoPath: string,
    next: (picks: CommitPicks) => CommitPicks | null,
  ) => void;
  /** Drop the History selection, and its commit from the picks, because it left this
   *  branch's history (an undo removed it), not because the user chose to. The last one
   *  left of several picks becomes the commit shown. A prune, so it never bumps
   *  {@link UiState.interactionEpoch}: a pending amend landing must not strand. */
  clearSelectedCommit: () => void;
  /** Consumes {@link UiState.pendingCommitReveal}, only while it still names `hash`, so
   *  an older reveal never clears a newer open's. Never bumps the epoch. */
  settleCommitReveal: (hash: string) => void;
  /** Move the History selection onto a rewrite's new commit after its await lands (the
   *  edit-dates continuation); the picks hold it in the old one's place. A landing, not
   *  a user action, so it never bumps {@link UiState.interactionEpoch}: a late bump would
   *  retire a newer action's continuation. */
  landSelectedCommit: (hash: string) => void;
  /** Publish {@link UiState.historyDatesHold}. Written from an effect, so it
   *  never bumps {@link UiState.interactionEpoch}. */
  setHistoryDatesHold: (hold: HistoryDatesHold | null) => void;
  selectCompareCommit: (hash: string | null) => void;
  setCommitDraft: (title: string, body: string) => void;
  setCommitTitle: (title: string) => void;
  setCommitBody: (body: string) => void;
  setCommitCoAuthors: (coAuthors: CommitAuthor[]) => void;
  setCommitSkipHooks: (on: boolean) => void;
  clearCommitDraft: () => void;
  /** Files a commit at its press, with the draft key it leaves empty; returns the id
   *  that {@link UiState.dropPendingCommit} (it landed) or
   *  {@link UiState.restoreCommitDraft} (it failed) takes it out by. */
  filePendingCommit: (repoPath: string, key: string | null) => number;
  dropPendingCommit: (id: number) => void;
  /** Restore a snapshot for the draft pending commit `id` was pressed under (into its
   *  `commitDrafts` entry, and into the live fields only if they still show that draft).
   *  Undoes an optimistic clear when a commit fails, keeping what was written there since
   *  below the restored message. A draft pressed before any named branch was loaded has
   *  no entry, so its message is lost unless that repository, still with none loaded, is
   *  the one open. */
  restoreCommitDraft: (draft: CommitDraft, id: number) => void;
  setGenerating: (generating: boolean) => void;
  setCommitAiGenerated: (generated: boolean) => void;
  /** Ends amend mode, oid and branch pins together; amend mode starts only through
   *  {@link UiState.landAmend}, which takes both pins. */
  clearAmending: () => void;
  /** Lands an amend on the Changes tab: the commit's message and amend mode in ONE
   *  set. It never bumps {@link UiState.interactionEpoch}: it runs after the commit
   *  lookup's await, so the amend's request bumped instead (see useAmendCommit). */
  landAmend: (
    hash: string,
    branch: string | null,
    title: string,
    body: string,
  ) => void;
  /** Point the live commit fields at `key`'s saved draft (load on repo/branch
   *  switch). Text written before any branch of that repository was loaded goes with
   *  them, below a saved message; its skip-hooks flag does too, unless HEAD was
   *  detached, since the flag was set for a commit there. */
  loadCommitDraft: (key: string) => void;
  /** Sets {@link UiState.draftOnDetachedHead} for `repoPath`, the open repository. */
  noteDetachedHead: (repoPath: string) => void;
  /** Records in {@link UiState.draftsMetByRename} what `key` holds. A later call doesn't
   *  replace the first record, so coming back to the branch can't pass typed text off as
   *  the draft that was there. */
  noteDraftMetByRename: (key: string) => void;
  /** Moves the draft while the rename still runs, and marks it so the settle's own
   *  {@link UiState.migrateCommitDraft} moves nothing: the old name can be a new branch
   *  with its own draft by then. */
  migrateCommitDraftEarly: (
    repoPath: string,
    fromBranch: string,
    toBranch: string,
  ) => void;
  /** Drops the record of a rename that didn't happen, which would otherwise answer for
   *  the next rename to that name. */
  forgetDraftMetByRename: (repoPath: string, toBranch: string) => void;
  /** Carry a commit draft across a branch rename: moves its `commitDrafts` entry
   *  and, when the renamed branch owns the live fields, retargets `activeDraftKey`.
   *  Moves the pending commits' keys too, and always records the old -> new remap
   *  so the generation guard, which holds the old key, resolves to the renamed
   *  draft — key identity, not stream survival: a poll that flips the key first
   *  has already cancelled an in-flight generation's next chunk. */
  migrateCommitDraft: (
    repoPath: string,
    fromBranch: string,
    toBranch: string,
  ) => void;
  /** One step through {@link UiState.navHistory}. Inside the current segment: one set
   *  that bumps the epoch once. Into another segment: a navigation bumped at the press,
   *  held for another repository on its warm-up and `opts.validate`, and landed with the
   *  segment's lens applied ahead of one set. A target the check answers "gone" or
   *  "refused" instead loses every stop of its repository, with `opts.onDead` called
   *  once; one it answers "unknown" keeps them all, sets nothing and calls
   *  `opts.onUnchecked` once. An empty direction, or any view but the repo, performs
   *  no set at all. */
  goBack: (opts?: NavRestoreOptions) => void;
  goForward: (opts?: NavRestoreOptions) => void;
  /** Marks the NEXT ui-store change as a link hop; call it on the line immediately
   *  before the select it describes. The mark dies with its task. The selecting
   *  navigators (openPr, openIssue, openRun, openCommit) mark their own landing, and a
   *  tab-only one needs no mark since a tab change always pushes, so a caller never
   *  marks before a navigator. */
  markLinkHop: () => void;
  /** Brings the current segment's lens stamp in step with the live lens of `repoPath`,
   *  re-seeding the current segment alone at the current location on a mismatch. Never
   *  bumps the epoch. */
  syncNavLens: (repoPath: string, lens: RemoteLens) => void;
  /** Records which tabs do not render and prunes their entries; a user on a newly hidden
   *  tab moves to the sidebar row's first tab shown under the new set, in the same set.
   *  Never bumps. */
  setNavHiddenTabs: (tabs: readonly RepoTab[]) => void;
  /** Mirrors the saved sidebar row. Never bumps, sets nothing for an equal triple, and
   *  never moves `repoTab` or the trail: only later landings read it. */
  setSidebarTabs: (tabs: SidebarTabs) => void;
  clearBoardReturn: () => void;
}

/** An open's place, taken at its request. `claim` answers null once a newer open was
 *  claimed, else the check that place holds from then on. */
export interface OpenPlace {
  claim: () => (() => boolean) | null;
}

/** Starts the repo-shell warm-up for `root` and claims the open, at `place` when
 *  given; `stillCurrent` fails once a newer open or any navigation arrived, from the
 *  start when `place` no longer stands. */
export type RepoShellWarmup = (
  root: string,
  place?: OpenPlace,
) => {
  settled: Promise<void>;
  stillCurrent: () => boolean;
};

// Injected rather than imported: the warm-up and the open claims live in
// src/features/repository, and src/lib never imports from src/features.
let repoShellWarmup: { warm: RepoShellWarmup } | null = null;

/** Installs the warm-up every cross-repo landing holds on. Replaces any earlier
 *  one, so a module re-evaluated by HMR re-registers cleanly. Returns its
 *  unregister, which clears only while this registration is still the current
 *  one (each call is its own registration, even for the same `fn`) and never
 *  restores an earlier provider (that one may have been disposed). */
export function registerRepoShellWarmup(fn: RepoShellWarmup): () => void {
  const registration = { warm: fn };
  repoShellWarmup = registration;
  return () => {
    if (repoShellWarmup === registration) repoShellWarmup = null;
  };
}

// Each claim's retarget plan, keyed by the claim object `claimWarmRepoShell`
// returned: only the landing holding that object takes it, once, in its repository,
// even after a newer claim retired it, since the plan re-points only the tab its
// request captured. A claim with no plan has none.
const claimedRetargets = new WeakMap<
  ReturnType<RepoShellWarmup>,
  { root: string; plan: RetargetPlan }
>();

// Set on the line before restoreNav's claim and consumed by that claim: a restore
// plans its own lookup, and only over a re-pointed boundary.
let skipNextRetargetPlan = false;
function skipRetargetPlan(): void {
  skipNextRetargetPlan = true;
}

/** The registered warm-up for `root`, or null before registration —
 *  callers land immediately then (fail open), and no retarget lookup starts.
 *  With a provider it also starts the lookup a re-point of the open repository's
 *  tab needs, unless {@link skipRetargetPlan} ran first, and `settled` waits for
 *  both. */
export function claimWarmRepoShell(
  root: string,
  place?: OpenPlace,
): ReturnType<RepoShellWarmup> | null {
  const skipPlan = skipNextRetargetPlan;
  skipNextRetargetPlan = false;
  if (!repoShellWarmup) return null;
  const warm = place
    ? repoShellWarmup.warm(root, place)
    : repoShellWarmup.warm(root);
  const plan = skipPlan
    ? null
    : planRetarget(useUiStore.getState().repoPath, { path: root }, "open");
  if (!plan) return warm;
  const claim = {
    settled: Promise.all([warm.settled, plan.settled]).then(() => undefined),
    stillCurrent: warm.stillCurrent,
  };
  claimedRetargets.set(claim, { root, plan });
  return claim;
}

/** Takes `claim`'s plan when it was planned for `root`, whether or not that claim is
 *  still current; null for no claim or one with no plan. */
function takeClaimedRetarget(
  root: string,
  claim: ReturnType<RepoShellWarmup> | null,
): RetargetPlan | null {
  const slot = claim === null ? undefined : claimedRetargets.get(claim);
  if (claim === null || slot === undefined || slot.root !== root) return null;
  claimedRetargets.delete(claim);
  return slot.plan;
}

// Back/Forward presses that took effect, so a pin answers only for its own press.
let navPresses = 0;
// A destination whose tab state was unknown at its press reads as having no tab of its
// own for that press alone: the lookup that warms the memo must not retire the press
// at its own settle. Dropped on any epoch change (the recorder at the end of this
// file), by the press's arms that return, and inside its landing. A press its settle
// refuses with no epoch move keeps it until the next bump, since the hold callback
// must open with that refusal; a later press's own walk sets it aside.
let retargetPin: { repoPath: string; epoch: number; press: number } | null =
  null;

function dropRetargetPin(press: number): void {
  if (retargetPin?.press === press) retargetPin = null;
}

/** From memory alone: the identity of `repoPath`'s tab when that tab is not the open
 *  repository's, false when it has none or that one, undefined when memory cannot
 *  tell. */
function ownTabIdentity(repoPath: string): string | false | undefined {
  const tab = tabKnownForPath(repoPath);
  if (tab === undefined) return undefined;
  if (tab === null) return false;
  return tab.identity === tabForPath(useUiStore.getState().repoPath)?.identity
    ? false
    : tab.identity;
}

/** {@link ownTabIdentity} as a yes or no. */
function hasOwnTab(repoPath: string): boolean | undefined {
  const identity = ownTabIdentity(repoPath);
  return identity === undefined ? undefined : identity !== false;
}

export const useUiStore = create<UiState>()((set, get) => {
  type DraftFieldsPatch = Partial<{
    commitTitle: string;
    commitBody: string;
    commitCoAuthors: CommitAuthor[];
    commitAiGenerated: boolean;
    amendingHash: string | null;
    amendingBranch: string | null;
    commitSkipHooks: boolean;
  }>;
  // Mirror the live commit-draft fields into commitDrafts[activeDraftKey] on
  // every edit so a draft survives repo/branch switches; empty drafts are
  // pruned so the map doesn't accumulate blanks.
  const draftFieldsPatch = (
    s: UiState,
    patch: DraftFieldsPatch,
  ): Partial<UiState> => {
    const next = {
      commitTitle: s.commitTitle,
      commitBody: s.commitBody,
      commitCoAuthors: s.commitCoAuthors,
      commitAiGenerated: s.commitAiGenerated,
      amendingHash: s.amendingHash,
      amendingBranch: s.amendingBranch,
      commitSkipHooks: s.commitSkipHooks,
      ...patch,
    };
    const result: Partial<UiState> = { ...patch };
    if (s.activeDraftKey) {
      const draft: CommitDraft = {
        title: next.commitTitle,
        body: next.commitBody,
        coAuthors: next.commitCoAuthors,
        aiGenerated: next.commitAiGenerated,
        amendingHash: next.amendingHash,
        amendingBranch: next.amendingBranch,
        skipHooks: next.commitSkipHooks,
      };
      const drafts = { ...s.commitDrafts };
      if (isEmptyDraft(draft)) delete drafts[s.activeDraftKey];
      else drafts[s.activeDraftKey] = draft;
      result.commitDrafts = drafts;
    }
    return result;
  };
  const setDraftFields = (patch: DraftFieldsPatch) =>
    set((s) => draftFieldsPatch(s, patch));

  // Advance the epoch NOW, ahead of a transition-backed navigation's scheduling:
  // with View Transitions, startViewTransition applies its patch in a later task
  // (under a crossfade, or without animation after any pending transition's
  // update; only reduced motion or a missing API applies it synchronously), so an
  // epoch riding inside the callback would land after a settling continuation's
  // guard had passed.
  // Safe outside the transition — the epoch has no visual subscribers, so this set
  // can't disturb the snapshot the transition captures. Returns the value it produced,
  // which a navigator hands to `stillValid` as the only epoch its re-check can compare
  // against (read back via `get()`: `set` applies synchronously, and that is how the
  // rest of this store reads fresh state).
  const bumpEpochNow = (): number => {
    set((s) => ({ interactionEpoch: s.interactionEpoch + 1 }));
    return get().interactionEpoch;
  };

  // Every set that changes repository spreads this, never the bare reset, so the visit
  // advances in the landing's own set whether or not a hidden panel renders it.
  const crossRepoReset = (): Partial<UiState> => ({
    ...CROSS_REPO_RESET,
    repoVisit: get().repoVisit + 1,
  });

  // The repo-view navigators (openRepo, openPr, openIssue, openRun, openAgentTab,
  // openRepoView) crossfade only when they change the top-level view: a
  // repo→repo swap or an in-repo landing skips the animation, since a crossfade
  // there double-exposes two differently laid-out headers. Read at REQUEST time.
  const repoViewMotion = () => ({ animate: get().view !== "repo" });

  // Hands a move off a dirty or saving Settings to its guard. Bumps for the
  // request first, so an older continuation (a claimed repo open) retires and
  // any hold carries this request's epoch; resume rules live in requestLeave.
  const interceptSettingsLeave = (resume: () => void): boolean => {
    const { view, settingsLeaveGuard } = get();
    if (view !== "settings" || settingsLeaveGuard === null) return false;
    bumpEpochNow();
    settingsLeaveGuard(resume);
    return true;
  };

  // Set while a navigator runs its caller's `beforeSelect`. That navigator bumped
  // at request time, so a note requested here (a lens switch's) is already
  // covered, and landing it now would retire a newer action claimed before the
  // callback ran, such as a pending repo open.
  let inBeforeSelect = false;

  // The departing stop a landing reports: the state, and the open repository's lens by
  // the registered reader, both read before `beforeSelect` runs (it may clear the
  // selection and flip the lens the departing segment was under).
  type Departure = { state: UiState; lensFrom: RemoteLens | null };
  const departureNow = (): Departure => {
    const state = get();
    return {
      state,
      lensFrom: state.repoPath === null ? null : readNavLens(state.repoPath),
    };
  };
  // Published by every runBeforeSelect at entry and again on exit, so a navigator
  // reading it on the line after its run gets its own run's record, nested runs
  // included.
  let beforeSelectDeparture: Departure | null = null;

  const runBeforeSelect = (beforeSelect: (() => void) | undefined) => {
    const departure = departureNow();
    beforeSelectDeparture = departure;
    if (!beforeSelect) return;
    // Restored, not cleared: a navigator applied synchronously from inside a
    // `beforeSelect` (reduced motion, no API) must not end the outer run early.
    const outer = inBeforeSelect;
    inBeforeSelect = true;
    try {
      beforeSelect();
    } finally {
      inBeforeSelect = outer;
      beforeSelectDeparture = departure;
    }
  };

  // Reports the landing set that follows; call it immediately before that set, since
  // any store write in between would spend it. Every `openPr` and `openIssue` landing
  // reports, since its `beforeSelect` may clear the departing selection; `carryHistory`
  // alone opts a landing into `recordNavigation`'s rule C.
  // `retargets` marks the arrival segment as reached by re-pointing the departing tab.
  const armCarryTo = (
    repoPath: string,
    departure: Departure | null,
    keepsHistory: boolean,
    retargets: boolean,
  ) => {
    if (departure === null) return;
    armCarry({
      keepsHistory,
      ...(retargets ? { retargets: true as const } : {}),
      lensFrom: departure.lensFrom,
      lens: readNavLens(repoPath),
      live: departure.state,
    });
  };

  // The one place a landing decides whether it re-points a tab: `plan.land` re-points
  // only the tab its request captured, and only while that tab (and `given`, a caller's
  // own earlier capture) is the departing repository's. Called only by a landing that
  // moves to another folder, before its arms and set (a tab-list listener may write a
  // store), with the departure read before `beforeSelect`. true: the tab now shows the
  // target.
  const retabAt = (
    departure: Departure | null,
    plan: RetargetPlan | null,
    given?: DepartureCell,
  ): boolean =>
    plan !== null &&
    departure !== null &&
    plan.land(departure.state.repoPath, given);
  // A landing that re-pointed the tab (`retabAt` true) keeps the departing repository's
  // list state in the tab's `repointedPlaces`; spread after the reset, in the landing's
  // one set. Any other landing writes nothing here.
  const repointedPatch = (
    retabbed: boolean,
    departure: Departure | null,
    to: string,
  ): Partial<UiState> =>
    retabbed && departure !== null
      ? { repointedPlaces: repointedPlacesAfter(departure.state, to) }
      : {};

  // Tab places (repo-place.ts). Called only inside a landing's transition callback,
  // before its arms and set, and never when the departing and arriving paths are one
  // folder (`oneFolder`): that hop takes the ordinary same-folder reset, never a place.
  // Neither writes the store.
  const oneFolder = (from: string | null, to: string) =>
    from !== null && normPath(from) === normPath(to);
  // Takes the arriving tab's place; it is restored only into the folder it was saved
  // in, and taken (so discarded) either way when the tab is known.
  const takePlace = (to: string): RepoPlace | null => {
    const tab = tabForPath(to);
    if (tab == null) return null;
    const place = takeRepoPlace(tab.identity);
    return place && sameFolder(place.path, to, isWindows || isMac)
      ? place
      : null;
  };
  // Saves the departing repository's place when it is tabbed. `departure` was read
  // before any `beforeSelect` or lens apply; the anchor read runs now, after them.
  const savePlace = (departure: Departure, anchorFor: AnchorReader) => {
    const tab = tabForPath(departure.state.repoPath);
    if (departure.state.repoPath === null || tab == null) return;
    saveRepoPlace(
      tab.identity,
      capturePlace(departure.state, departure.lensFrom, anchorFor),
    );
  };
  // A place's lens step, restoreNav's crossing rule: the lens it was left under is
  // applied session-only before the set (clearing the live remote selections, which
  // are the departing repository's), unless the hooks know it gone. Returns lensGone.
  const placeLensGone = (place: RepoPlace, repoPath: string): boolean => {
    const lens = currentSegment(place.navHistory)?.lens ?? null;
    const hooks = navLensHooks();
    if (lens === null || hooks === null) return false;
    const lensGone = hooks.gone(repoPath, lens);
    if (!lensGone) runBeforeSelect(() => hooks.apply(repoPath, lens));
    return lensGone;
  };
  // Beneath a target that owns the lens, a place's remote items stay only under the
  // lens they were minted in, a null stamp counting as "origin"; an unanswered reader
  // passes for "origin" only on proof that no `upstream` remote exists.
  const keepsRemote = (
    place: RepoPlace,
    repoPath: string,
    landed: RemoteLens | null,
  ): boolean => {
    const minted = currentSegment(place.navHistory)?.lens ?? "origin";
    if (landed !== null) return landed === minted;
    return (
      minted === "origin" && navLensHooks()?.gone(repoPath, "upstream") === true
    );
  };
  // Where a landing with no tab of its own goes: the row's first shown tab, read live at
  // the landing's set, so a held landing uses the slots in effect when it applies.
  const firstShownTab = (): RepoTab => {
    const { sidebarTabs, navHiddenTabs } = get();
    return shownSidebarTabs(sidebarTabs, navHiddenTabs)[0];
  };
  // A named destination hidden by the time a held landing applies (Hide AI turned on
  // during the hold) would show no panel, so it lands on the row's first shown tab
  // directly, never on a saved place's tab as an untabbed landing can.
  const shownOrFirst = (tab: RepoTab): RepoTab =>
    get().navHiddenTabs.includes(tab) ? firstShownTab() : tab;
  // The plain return: the place whole, its trail re-spelled to `repoPath` so the
  // recorder keeps it. A gone lens drops the remote items and re-seeds the current
  // segment as "origin", as restoreNav does, and then arms no board return.
  const restoredPlace = (
    place: RepoPlace,
    repoPath: string,
    lensGone: boolean,
    epoch: number,
  ): Partial<UiState> => {
    const s = get();
    const navHistory = respellTrail(
      place.navHistory,
      repoPath,
      s.navHiddenTabs,
      isWindows || isMac,
    );
    const patch = placePatch(
      { ...place, navHistory },
      !lensGone,
      s.navHiddenTabs,
      firstShownTab(),
    );
    const trail = patch.navHistory ?? EMPTY_NAV_HISTORY;
    const reseed = lensGone
      ? syncLens({ ...s, ...CROSS_REPO_RESET, ...patch, repoPath }, "origin")
      : null;
    const entry = currentEntry(trail);
    const anchor =
      !reseed?.reseeded && entry?.tab === "projects" ? entry.anchor : null;
    return {
      ...patch,
      navHistory: reseed ? reseed.navHistory : trail,
      boardReturn: anchor ? { anchor, epoch } : null,
    };
  };

  // Whether a cross-segment restore still stands, at its settle and again at its
  // landing: the press's epoch unmoved (any navigation or selection since bumped it),
  // the repo view, and the step from the live history still crossing into `repoPath`
  // (a non-bumping prune or lens re-seed can move or remove the target meanwhile).
  const restoreIsCurrent = (
    epoch: number,
    delta: -1 | 1,
    repoPath: string,
  ): boolean => {
    const s = get();
    if (s.view !== "repo" || s.interactionEpoch !== epoch) return false;
    const target = restoreTarget(s, delta);
    return target?.kind === "segment" && target.repoPath === repoPath;
  };

  // A step inside the current segment is one plain set: it stays in the repository and
  // lens already shown. A step into another segment bumps at the press and lands with
  // that segment's recorded lens applied first. Into the same repository under the
  // other lens it lands with no hold; into another repository it also claims the
  // warm-up at the press and holds on the warm-up and validation, and a press made
  // during that hold replaces the pending one. At the settle an "unknown" check sets
  // nothing, and "gone" and "refused" share one non-bumping drop of the repository's
  // stops; only "open" lands. Over a re-pointed boundary nothing lands in a
  // destination memory places in a tab of its own, at the settle or at a queued
  // landing; one whose tab state is still unknown lands un-kept. No Settings re-check:
  // opening Settings bumps the epoch, which retires it. The view is tested by
  // comparison so no view key is spelled here (the leave-guard scan fails a view write
  // outside the store's members).
  const restoreNav = (delta: -1 | 1, opts?: NavRestoreOptions) => {
    const s = get();
    // This press walks without an older press's pin, which would read that press's
    // destination as free for this one too. The pin is back once the walk has read,
    // and a press that bumps then drops it with the epoch. Off the repo view nothing
    // walks, so nothing is set aside.
    const olderPin = retargetPin;
    if (s.view === "repo") retargetPin = null;
    if (s.view !== "repo") return;
    const target = restoreTarget(s, delta);
    retargetPin = olderPin;
    if (target === null) return;
    if (target.kind === "entry") {
      const step = restoreStep(s, delta, readNavAnchor);
      if (step === null) return;
      navPresses += 1;
      const epoch = s.interactionEpoch + 1;
      set({
        ...step.patch,
        ...picksAfterStep(step.patch, s.selectedCommitHash),
        navHistory: step.navHistory,
        interactionEpoch: epoch,
        boardReturn: step.anchor ? { anchor: step.anchor, epoch } : null,
      });
      return;
    }
    const dest: NavSegmentTarget = {
      repoPath: target.repoPath,
      repoName: target.repoName,
      lens: target.lens,
    };
    const epochAtRequest = bumpEpochNow();
    navPresses += 1;
    const press = navPresses;
    // Over a re-pointed boundary only: the lookup the tab's re-point needs, and the
    // pin while the destination's tab state is unknown. The pin follows the bump,
    // which dropped any older one.
    if (target.retargets && hasOwnTab(dest.repoPath) === undefined)
      retargetPin = { repoPath: dest.repoPath, epoch: epochAtRequest, press };
    const plan = target.retargets
      ? planRetarget(
          s.repoPath,
          { path: dest.repoPath, name: dest.repoName ?? undefined },
          "history",
        )
      : null;
    // Over a re-pointed boundary, a destination memory now places in a tab of its own
    // refuses the landing.
    const ownTabNow = () =>
      target.retargets === true && hasOwnTab(dest.repoPath) === true;
    // Reads nothing until the landing, which lands once: its one provider read serves
    // the step and the departing tab's saved place. A landing the own-tab test refuses
    // reads nothing, since a read spends the departing board's opener. The test is
    // asked on every call, so nothing may read through this reader after the landing's
    // own re-point, which makes the test true for a landing that lands.
    const readOnce = onceAnchorReader();
    const reader: AnchorReader = (tab) =>
      ownTabNow() ? undefined : readOnce(tab);
    // The departing entry and the anchor are read from live state here, at the
    // landing: they describe the stop being left, whatever happened during the hold.
    const land = () =>
      startViewTransition(
        () => {
          if (!restoreIsCurrent(epochAtRequest, delta, dest.repoPath)) return;
          const step = restoreStep(get(), delta, reader);
          // The step has read the pin; a queued landing still needed it.
          dropRetargetPin(press);
          const crossing = step?.crossing;
          if (!step || crossing?.repoPath !== dest.repoPath) return;
          // A stop of the same repository behind a boundary marked otherwise than the
          // press's (the walk changed during the hold) is another target: nothing
          // changes, silently, as for a tab-list change that moves the target.
          if ((crossing.retargets === true) !== (target.retargets === true))
            return;
          // A queued landing whose destination memory now places in a tab of its own
          // changes nothing, as the hold's own-tab arm.
          if (ownTabNow()) {
            opts?.onOwnTab?.(dest, delta);
            return;
          }
          // The state the step read: nothing has written the store since.
          const departure = departureNow();
          const { lens } = crossing;
          const moving =
            get().repoPath !== crossing.repoPath &&
            !oneFolder(get().repoPath, crossing.repoPath);
          // Undoing a re-point re-points the tab back; the departing place goes with
          // its identity, so no place is taken or saved, and the list state the tab
          // had in the arriving folder comes back from its `repointedPlaces`.
          const retabbed =
            moving && crossing.retargets === true && retabAt(departure, plan);
          const place =
            moving && !retabbed ? takePlace(crossing.repoPath) : null;
          const repointed = retabbed
            ? repointedPlaceFor(
                departure.state.repointedPlaces,
                crossing.repoPath,
                isWindows || isMac,
              )
            : null;
          if (moving && !retabbed) savePlace(departure, reader);
          // A lens whose remote is known gone is not applied, and the remote item
          // minted under it is dropped, as a lens flip drops it: its number would
          // resolve against the other repository.
          const lensGone =
            lens !== null && opts?.lensGone?.(crossing.repoPath, lens) === true;
          // Inside the landing, before its set, so no commit sees the restored
          // selection under the lens it was not recorded in.
          const applyLens = opts?.applyLens;
          const applied = lens !== null && applyLens !== undefined && !lensGone;
          if (applied)
            runBeforeSelect(() => applyLens(crossing.repoPath, lens));
          // The lens the stop lands under; the place beneath it keeps its remote items
          // only under the lens they were minted in.
          let landed = applied ? lens : readNavLens(crossing.repoPath);
          if (lensGone) landed = "origin";
          const patch = {
            repoPath: crossing.repoPath,
            repoName: crossing.repoName,
            ...(get().repoPath !== crossing.repoPath ? crossRepoReset() : {}),
            ...repointedPatch(retabbed, departure, crossing.repoPath),
            ...(place
              ? placeSelectionPatch(
                  place,
                  keepsRemote(place, crossing.repoPath, landed),
                )
              : {}),
            ...(repointed
              ? {
                  findingsLimits: repointed.findingsLimits,
                  listFilters: repointed.listFilters,
                  listScroll: repointed.listScroll,
                }
              : {}),
            ...step.patch,
            ...picksAfterStep(step.patch, get().selectedCommitHash),
            ...(lensGone && step.patch.selectedPr?.kind === "remote"
              ? { selectedPr: null, pendingPrAlign: false }
              : {}),
            ...(lensGone && step.patch.selectedIssue?.kind === "remote"
              ? { selectedIssue: null, pendingIssueAlign: false }
              : {}),
          };
          // The landed segment's other stops hold numbers minted under the gone lens,
          // so it is re-seeded as "origin" in this set, as the lens sync would later:
          // an in-segment step must never restore one. Its anchor names a project of
          // the gone lens's catalog, so no board return is armed.
          const reseed = lensGone
            ? syncLens(
                { ...get(), ...patch, navHistory: step.navHistory },
                "origin",
              )
            : null;
          set({
            ...patch,
            navHistory: reseed ? reseed.navHistory : step.navHistory,
            boardReturn:
              reseed?.reseeded || !step.anchor
                ? null
                : { anchor: step.anchor, epoch: epochAtRequest },
          });
        },
        { animate: false },
      );
    if (dest.repoPath === s.repoPath) {
      land();
      return;
    }
    // The claim reads the epoch, so it follows the bump; validation runs beside the
    // warm-up, never after it. The claim plans no lookup of its own.
    skipRetargetPlan();
    const warm = claimWarmRepoShell(dest.repoPath);
    let check: NavTargetCheck = "open";
    const validating = opts?.validate?.(dest).then((answer) => {
      check = answer;
    });
    if (!warm && !validating && !plan) {
      land();
      return;
    }
    holdNavigation(
      {
        settled: Promise.all([warm?.settled, validating, plan?.settled]),
        stillCurrent: () => warm?.stillCurrent() ?? true,
      },
      () => {
        if (!restoreIsCurrent(epochAtRequest, delta, dest.repoPath)) return;
        if (check === "unknown") {
          // A check that could not tell keeps every stop, so the same press can
          // be tried again; no set at all. Over a marked boundary whose destination
          // is now known to have a tab of its own, the next press passes over it
          // instead, so that is what it says.
          dropRetargetPin(press);
          if (target.retargets && hasOwnTab(dest.repoPath) === true)
            opts?.onOwnTab?.(dest, delta);
          else opts?.onUnchecked?.(dest, delta);
          return;
        }
        if (check !== "open") {
          dropRetargetPin(press);
          // Never bumps: the user stays put, and the next press resolves against
          // the pruned history.
          const { navHistory, navHiddenTabs } = get();
          set({
            navHistory: dropRepository(
              navHistory,
              dest.repoPath,
              navHiddenTabs,
            ),
          });
          opts?.onDead?.(dest, delta, check);
          return;
        }
        if (target.retargets && hasOwnTab(dest.repoPath) === true) {
          // Learned only at the settle: nothing changes, and the memo now warm makes
          // the next press pass over it.
          dropRetargetPin(press);
          opts?.onOwnTab?.(dest, delta);
          return;
        }
        land();
      },
    );
  };

  return {
    view: "welcome",
    previousView: "welcome",
    guideOrigin: "welcome",
    guidePlace: null,
    settingsTarget: null,
    settingsAnchor: null,
    mcpBrowseOpen: false,
    activityOpen: false,
    reconnectTarget: null,
    dismissedExpiryNotices: new Set<string>(),
    queuedMerges: {},
    repoPath: null,
    repoName: null,
    repoTab: "changes",
    compareBranch: null,
    selectedPr: null,
    pendingPrSection: null,
    pendingReviewId: null,
    pendingPrAlign: false,
    pendingCommitReveal: null,
    selectedIssue: null,
    pendingIssueAlign: false,
    selectedDiscussion: null,
    pendingIssueDraft: null,
    pendingCreate: null,
    localPrCreate: null,
    forgePrCreate: null,
    commitDialogOpen: false,
    commitDialogSession: 0,
    selectedRunId: null,
    selectedFinding: null,
    findingsLimits: DEFAULT_FINDINGS_LIMITS,
    listFilters: DEFAULT_LIST_FILTERS,
    listScroll: DEFAULT_LIST_SCROLL,
    repointedPlaces: EMPTY_REPOINTED_PLACES,
    repoSettingsRequest: null,
    selectedTag: null,
    selectedTodo: null,
    selectedFile: null,
    selectedCommitHash: null,
    commitPicks: null,
    historyDatesHold: null,
    compareCommitHash: null,
    commitTitle: "",
    commitBody: "",
    commitCoAuthors: [],
    generating: false,
    generatingDraftKey: null,
    commitAiGenerated: false,
    amendingHash: null,
    amendingBranch: null,
    commitSkipHooks: false,
    commitDrafts: {},
    activeDraftKey: null,
    draftOnDetachedHead: false,
    draftKeyRemaps: {},
    draftsMetByRename: {},
    pendingCommits: {},
    navHistory: EMPTY_NAV_HISTORY,
    navHiddenTabs: [],
    sidebarTabs: DEFAULT_SIDEBAR_TABS,
    boardReturn: null,
    interactionEpoch: 0,
    repoVisit: 0,
    settingsLeaveGuard: null,
    setSettingsLeaveGuard: (guard) => set({ settingsLeaveGuard: guard }),

    openRepo: (info, opts) => {
      if (
        !opts?.bypassLeaveGuard &&
        interceptSettingsLeave(() => get().openRepo(info, opts))
      )
        return;
      const epochAtRequest = bumpEpochNow();
      startViewTransition(() => {
        if (opts?.stillValid?.(epochAtRequest) === false) return;
        const departure = departureNow();
        const from = departure.state.repoPath;
        if (from === info.root && tabForPath(from) != null) {
          // The live state is this tab's place, so it stays, trail and commit box
          // included: nothing would reload the commit mirrors, since neither the
          // path nor the branch moves. Dialogs and one-shots close as on any open.
          set({
            view: "repo",
            previousView: "repo",
            repoPath: info.root,
            repoName: info.name,
            localPrCreate: null,
            forgePrCreate: null,
            commitDialogOpen: false,
            pendingIssueDraft: null,
            pendingCreate: null,
            repoSettingsRequest: null,
            boardReturn: null,
          });
        } else {
          const moving = !oneFolder(from, info.root);
          // A re-point takes and saves no place: the departing identity leaves the
          // list, its place with it, and the arrival has none. The departing list
          // state rides the tab's `repointedPlaces`, for a Back that re-points it back.
          const retabbed = moving && retabAt(departure, opts?.retarget ?? null);
          const place = moving && !retabbed ? takePlace(info.root) : null;
          const lensGone = place !== null && placeLensGone(place, info.root);
          const reader = onceAnchorReader();
          if (moving && !retabbed) savePlace(departure, reader);
          // The re-pointed tab keeps its trail, a return to a tab's saved place
          // restores that place's trail, and any other open starts over.
          if (retabbed) armCarryTo(info.root, departure, true, true);
          armAnchorReader(reader);
          set({
            view: "repo",
            previousView: "repo",
            repoPath: info.root,
            repoName: info.name,
            repoTab: firstShownTab(),
            // Clear the live fields; the previous repo's draft stays in
            // commitDrafts (keyed by repo+branch) and CommitBox reloads the new
            // repo's draft once its branch is known.
            ...crossRepoReset(),
            ...repointedPatch(retabbed, departure, info.root),
            ...(place
              ? restoredPlace(place, info.root, lensGone, epochAtRequest)
              : {}),
          });
        }
        opts?.onApplied?.();
      }, repoViewMotion());
    },
    closeRepo: () => {
      if (interceptSettingsLeave(() => get().closeRepo())) return;
      get().closeRepoUnguarded();
    },
    closeRepoUnguarded: () => {
      bumpEpochNow();
      startViewTransition(() => {
        savePlace(departureNow(), readNavAnchor);
        set({
          view: "welcome",
          previousView: "welcome",
          repoPath: null,
          repoName: null,
          repoTab: "changes",
          ...crossRepoReset(),
        });
      });
    },
    openPr: (target) => {
      if (interceptSettingsLeave(() => get().openPr(target))) return;
      const epochAtRequest = bumpEpochNow();
      // Read at request time (repoViewMotion), so a warm-up hold can't move it.
      const motion = repoViewMotion();
      const land = () =>
        startViewTransition(() => {
          // Nothing lands once the caller says the request has lapsed: the patch below
          // can apply in a later task, so its preconditions are re-checked here, not
          // at request time. The caller gets this navigation's own epoch to compare
          // against.
          if (target.stillValid?.(epochAtRequest) === false) return;
          // Before the set, inside this callback: react-query updates an
          // observer's result synchronously, so the flush below renders the
          // caller's write and this selection in one pass.
          runBeforeSelect(target.beforeSelect);
          const departure = beforeSelectDeparture;
          const switchingRepo = get().repoPath !== target.repoPath;
          // The caller's `beforeSelect` owns the lens, so the place's is never applied.
          const moving =
            switchingRepo && !oneFolder(get().repoPath, target.repoPath);
          // As in openRepo, with the plan this navigator's claim made.
          const retabbed =
            moving &&
            retabAt(
              departure,
              takeClaimedRetarget(target.repoPath, warm),
              target.departure,
            );
          const place = moving && !retabbed ? takePlace(target.repoPath) : null;
          const reader = onceAnchorReader();
          if (moving && !retabbed && departure) savePlace(departure, reader);
          const landed = readNavLens(target.repoPath);
          // After `beforeSelect`, which can write the store and would spend the marks.
          armLinkHop();
          armCarryTo(
            target.repoPath,
            departure,
            target.carryHistory === true || retabbed,
            retabbed,
          );
          armAnchorReader(reader);
          set({
            view: "repo",
            previousView: "repo",
            repoPath: target.repoPath,
            repoName: target.repoName,
            repoTab: "pulls",
            // Switching repos clears the rest the way openRepo does; staying in
            // the same repo keeps your other selections and just retargets the PR.
            // The explicit PR keys come AFTER the spread so it can't null them,
            // nor a tab's place restored beneath them.
            ...(switchingRepo ? crossRepoReset() : {}),
            ...repointedPatch(retabbed, departure, target.repoPath),
            ...(place
              ? placeSelectionPatch(
                  place,
                  keepsRemote(place, target.repoPath, landed),
                )
              : {}),
            selectedPr: { kind: target.kind, id: target.ref },
            pendingPrSection: target.section,
            // In THIS set, not a follow-up one: a second set() would be clobbered
            // (see openCommit's note), and the reveal target must land with the
            // selection it belongs to.
            pendingReviewId: target.reviewId ?? null,
            // The list's state tab can't contain every PR a navigation opens —
            // arm the align here, where the selection lands, and let the panel resolve
            // the PR's real state.
            pendingPrAlign: true,
          });
          target.onApplied?.();
        }, motion);
      // A cross-repo jump holds on the new repo's shell warm-up, as a picked
      // open does, and yields to any newer open or navigation; a same-repo jump
      // (or one made before a warm-up is registered) lands now, unchanged.
      const warm =
        get().repoPath !== target.repoPath
          ? claimWarmRepoShell(target.repoPath, target.place)
          : null;
      if (!warm) {
        land();
        return;
      }
      holdNavigation(warm, () => {
        // A jump its caller retired (`stillValid`) yields first, silently.
        // Settings' guard can be registered during the hold without a bump, so
        // re-check before leaving; the resume re-requests this jump. That bump
        // is the epoch contract's one late bump, made only while Settings' guard
        // is registered: a later action that snapshotted the epoch without
        // bumping or claiming is dropped.
        if (target.stillValid?.(epochAtRequest) === false) return;
        if (interceptSettingsLeave(() => get().openPr(target))) return;
        land();
      });
    },
    openIssue: (target) => {
      if (interceptSettingsLeave(() => get().openIssue(target))) return;
      const epochAtRequest = bumpEpochNow();
      const motion = repoViewMotion();
      const land = () =>
        startViewTransition(() => {
          if (target.stillValid?.(epochAtRequest) === false) return;
          runBeforeSelect(target.beforeSelect);
          const departure = beforeSelectDeparture;
          const switchingRepo = get().repoPath !== target.repoPath;
          // As in openPr: the caller's `beforeSelect` owns the lens.
          const moving =
            switchingRepo && !oneFolder(get().repoPath, target.repoPath);
          const retabbed =
            moving &&
            retabAt(
              departure,
              takeClaimedRetarget(target.repoPath, warm),
              target.departure,
            );
          const place = moving && !retabbed ? takePlace(target.repoPath) : null;
          const reader = onceAnchorReader();
          if (moving && !retabbed && departure) savePlace(departure, reader);
          const landed = readNavLens(target.repoPath);
          armLinkHop();
          armCarryTo(
            target.repoPath,
            departure,
            target.carryHistory === true || retabbed,
            retabbed,
          );
          armAnchorReader(reader);
          set({
            view: "repo",
            previousView: "repo",
            repoPath: target.repoPath,
            repoName: target.repoName,
            repoTab: "issues",
            // Switching repos clears the rest the way openRepo does; the issue
            // comes AFTER the spread so the reset can't null the very selection
            // this navigation is landing on, nor a place restored beneath it.
            ...(switchingRepo ? crossRepoReset() : {}),
            ...repointedPatch(retabbed, departure, target.repoPath),
            ...(place
              ? placeSelectionPatch(
                  place,
                  keepsRemote(place, target.repoPath, landed),
                )
              : {}),
            selectedIssue: { kind: "remote", id: String(target.number) },
            // Armed with the selection, as openPr arms its align.
            pendingIssueAlign: true,
          });
        }, motion);
      // Held across repos like openPr, which carries the rationale.
      const warm =
        get().repoPath !== target.repoPath
          ? claimWarmRepoShell(target.repoPath, target.place)
          : null;
      if (!warm) {
        land();
        return;
      }
      holdNavigation(warm, () => {
        if (target.stillValid?.(epochAtRequest) === false) return;
        if (interceptSettingsLeave(() => get().openIssue(target))) return;
        land();
      });
    },
    openRun: (target) => {
      if (interceptSettingsLeave(() => get().openRun(target))) return;
      const epochAtRequest = bumpEpochNow();
      const motion = repoViewMotion();
      const land = () =>
        startViewTransition(() => {
          if (target.stillValid?.(epochAtRequest) === false) return;
          const departure = departureNow();
          const switchingRepo = get().repoPath !== target.repoPath;
          // Nothing else picks a lens here, so the place's is applied as on a plain
          // return.
          const moving =
            switchingRepo && !oneFolder(get().repoPath, target.repoPath);
          const retabbed =
            moving &&
            retabAt(
              departure,
              takeClaimedRetarget(target.repoPath, warm),
              target.departure,
            );
          const place = moving && !retabbed ? takePlace(target.repoPath) : null;
          const lensGone =
            place !== null && placeLensGone(place, target.repoPath);
          const reader = onceAnchorReader();
          if (moving && !retabbed) savePlace(departure, reader);
          armLinkHop();
          if (target.carryHistory || retabbed)
            armCarryTo(target.repoPath, departure, true, retabbed);
          armAnchorReader(reader);
          set({
            view: "repo",
            previousView: "repo",
            repoPath: target.repoPath,
            repoName: target.repoName,
            repoTab: "actions",
            ...(switchingRepo ? crossRepoReset() : {}),
            ...repointedPatch(retabbed, departure, target.repoPath),
            ...(place ? placeSelectionPatch(place, !lensGone) : {}),
            // After the reset (which nulls it) so the run stays selected.
            selectedRunId: target.runId,
          });
          target.onApplied?.();
        }, motion);
      // Held across repos like openPr, which carries the rationale.
      const warm =
        get().repoPath !== target.repoPath
          ? claimWarmRepoShell(target.repoPath, target.place)
          : null;
      if (!warm) {
        land();
        return;
      }
      holdNavigation(warm, () => {
        if (target.stillValid?.(epochAtRequest) === false) return;
        if (interceptSettingsLeave(() => get().openRun(target))) return;
        land();
      });
    },
    openAgentTab: (target) => {
      if (interceptSettingsLeave(() => get().openAgentTab(target))) return;
      const epochAtRequest = bumpEpochNow();
      const motion = repoViewMotion();
      const land = () =>
        startViewTransition(() => {
          if (target.stillValid?.(epochAtRequest) === false) return;
          const departure = departureNow();
          const switchingRepo = get().repoPath !== target.repoPath;
          // As in openRun: the place's lens is applied.
          const moving =
            switchingRepo && !oneFolder(get().repoPath, target.repoPath);
          const retabbed =
            moving &&
            retabAt(
              departure,
              takeClaimedRetarget(target.repoPath, warm),
              target.departure,
            );
          const place = moving && !retabbed ? takePlace(target.repoPath) : null;
          const lensGone =
            place !== null && placeLensGone(place, target.repoPath);
          const reader = onceAnchorReader();
          if (moving && !retabbed) savePlace(departure, reader);
          if (target.carryHistory || retabbed)
            armCarryTo(target.repoPath, departure, true, retabbed);
          armAnchorReader(reader);
          const tab = shownOrFirst("agent");
          set({
            view: "repo",
            previousView: "repo",
            repoPath: target.repoPath,
            repoName: target.repoName,
            repoTab: tab,
            ...(switchingRepo ? crossRepoReset() : {}),
            ...repointedPatch(retabbed, departure, target.repoPath),
            ...(place ? placeSelectionPatch(place, !lensGone) : {}),
          });
          // A redirected landing showed nothing the caller asked for.
          if (tab === "agent") target.onApplied?.();
        }, motion);
      // Held across repos like openPr, which carries the rationale.
      const warm =
        get().repoPath !== target.repoPath
          ? claimWarmRepoShell(target.repoPath, target.place)
          : null;
      if (!warm) {
        land();
        return;
      }
      holdNavigation(warm, () => {
        if (target.stillValid?.(epochAtRequest) === false) return;
        if (interceptSettingsLeave(() => get().openAgentTab(target))) return;
        land();
      });
    },
    openRepoView: (target) => {
      if (interceptSettingsLeave(() => get().openRepoView(target))) return;
      const epochAtRequest = bumpEpochNow();
      const motion = repoViewMotion();
      const land = () =>
        startViewTransition(() => {
          if (target.stillValid?.(epochAtRequest) === false) return;
          const departure = departureNow();
          const switchingRepo = get().repoPath !== target.repoPath;
          // As in openRun: the place's lens is applied.
          const moving =
            switchingRepo && !oneFolder(get().repoPath, target.repoPath);
          const retabbed =
            moving &&
            retabAt(
              departure,
              takeClaimedRetarget(target.repoPath, warm),
              target.departure,
            );
          const place = moving && !retabbed ? takePlace(target.repoPath) : null;
          const lensGone =
            place !== null && placeLensGone(place, target.repoPath);
          const reader = onceAnchorReader();
          if (moving && !retabbed) savePlace(departure, reader);
          if (target.carryHistory || retabbed)
            armCarryTo(target.repoPath, departure, true, retabbed);
          armAnchorReader(reader);
          // With no tab named, the place's tab is the destination; a move with no place
          // (a re-point included), or a place whose tab is hidden, lands on the row's
          // first shown tab. Within one folder the live tab stays.
          let untabbedLanding: RepoTab | null = null;
          if (!target.tab && place)
            untabbedLanding = placeLandingTab(
              place,
              get().navHiddenTabs,
              firstShownTab(),
            );
          else if (!target.tab && moving) untabbedLanding = firstShownTab();
          const named = target.tab ? shownOrFirst(target.tab) : null;
          set({
            view: "repo",
            previousView: "repo",
            repoPath: target.repoPath,
            repoName: target.repoName,
            ...(named ? { repoTab: named } : {}),
            ...(switchingRepo ? crossRepoReset() : {}),
            ...repointedPatch(retabbed, departure, target.repoPath),
            ...(place ? placeSelectionPatch(place, !lensGone) : {}),
            ...(untabbedLanding ? { repoTab: untabbedLanding } : {}),
          });
          // A redirected landing showed nothing the caller asked for.
          if (named === target.tab || target.tab === undefined)
            target.onApplied?.();
        }, motion);
      // Held across repos like openPr, which carries the rationale.
      const warm =
        get().repoPath !== target.repoPath
          ? claimWarmRepoShell(target.repoPath, target.place)
          : null;
      if (!warm) {
        land();
        return;
      }
      holdNavigation(warm, () => {
        if (target.stillValid?.(epochAtRequest) === false) return;
        if (interceptSettingsLeave(() => get().openRepoView(target))) return;
        land();
      });
    },
    setRepoTab: (tab) =>
      set((s) => ({ repoTab: tab, interactionEpoch: s.interactionEpoch + 1 })),
    openCommit: (hash) => {
      armLinkHop();
      set((s) => ({
        repoTab: "history",
        selectedCommitHash: hash,
        commitPicks: null,
        pendingCommitReveal: hash,
        interactionEpoch: s.interactionEpoch + 1,
      }));
    },
    // Atomic (a follow-up set() would be clobbered); rationale in the compareCommitHash doc.
    setCompareBranch: (branch) =>
      set((s) => ({
        compareBranch: branch,
        compareCommitHash: null,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    defaultCompareBranch: (branch) =>
      set({ compareBranch: branch, compareCommitHash: null }),
    // Clears any armed reveal AND tab align in the SAME set (openPr's atomicity):
    // both belong to the PR the notification opened, and picking another from the
    // list would leave them armed to fire on a later return to that one.
    selectPr: (pr) =>
      set((s) => ({
        selectedPr: pr,
        pendingReviewId: null,
        pendingPrAlign: false,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    clearRemoteSelections: () =>
      set((s) => ({
        ...(s.selectedPr?.kind === "remote"
          ? { selectedPr: null, pendingReviewId: null, pendingPrAlign: false }
          : {}),
        ...(s.selectedIssue?.kind === "remote"
          ? { selectedIssue: null, pendingIssueAlign: false }
          : {}),
      })),
    setPendingPrSection: (section) => set({ pendingPrSection: section }),
    setPendingReviewId: (reviewId) => set({ pendingReviewId: reviewId }),
    // selectPr plus the tab align, in ONE set: selectPr clears the flag, so a
    // follow-up arming set() would race it.
    selectPrWithAlign: (pr) =>
      set((s) => ({
        selectedPr: pr,
        pendingReviewId: null,
        pendingPrAlign: true,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    selectIssue: (issue) =>
      set((s) => ({
        selectedIssue: issue,
        pendingIssueAlign: false,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    // selectIssue plus the tab align, in ONE set, as selectPrWithAlign.
    selectIssueWithAlign: (issue) =>
      set((s) => ({
        selectedIssue: issue,
        pendingIssueAlign: true,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    selectDiscussion: (discussion) =>
      set((s) => ({
        selectedDiscussion: discussion,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    setPendingIssueDraft: (draft) => set({ pendingIssueDraft: draft }),
    // Bumps for the tab switch, not the one-shot: this lands the user on another tab.
    requestCreate: (kind) =>
      set((s) => ({
        repoTab: CREATE_TAB[kind],
        pendingCreate: kind,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    clearPendingCreate: () => set({ pendingCreate: null }),
    openLocalPrCreate: (seed) => set({ localPrCreate: seed ?? {} }),
    closeLocalPrCreate: () => set({ localPrCreate: null }),
    openForgePrCreate: (seed) => set({ forgePrCreate: seed }),
    closeForgePrCreate: () => set({ forgePrCreate: null }),
    openCommitDialog: () =>
      set((s) =>
        s.commitDialogOpen
          ? {}
          : {
              commitDialogOpen: true,
              commitDialogSession: s.commitDialogSession + 1,
            },
      ),
    closeCommitDialog: () => set({ commitDialogOpen: false }),
    selectRun: (id) =>
      set((s) => ({
        selectedRunId: id,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    selectFinding: (finding) =>
      set((s) => ({
        selectedFinding: finding,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    setFindingsLimits: (limits) => set({ findingsLimits: limits }),
    setListFilter: (repoPath, key, value) => {
      const s = get();
      if (s.repoPath !== repoPath) return;
      const next = mergeListFilters(s.listFilters, { [key]: value });
      if (next !== s.listFilters) set({ listFilters: next });
    },
    patchListFilters: (repoPath, patch) => {
      const s = get();
      if (s.repoPath !== repoPath) return;
      const next = mergeListFilters(s.listFilters, patch);
      if (next !== s.listFilters) set({ listFilters: next });
    },
    toggleListFilterValue: (repoPath, key, value, on) => {
      const s = get();
      if (s.repoPath !== repoPath) return;
      const live: readonly unknown[] = s.listFilters[key];
      const add = on ?? !live.includes(value);
      const list = add ? [...live, value] : live.filter((v) => v !== value);
      const next = mergeListFilters(s.listFilters, { [key]: list });
      if (next !== s.listFilters) set({ listFilters: next });
    },
    flipListFilter: (repoPath, key) => {
      const s = get();
      if (s.repoPath !== repoPath) return;
      set({
        listFilters: { ...s.listFilters, [key]: !s.listFilters[key] },
      });
    },
    setPrListState: (repoPath, state) => {
      const s = get();
      if (s.repoPath !== repoPath) return;
      const next = mergeListFilters(s.listFilters, {
        prState: state,
        prLimit: DEFAULT_LIST_FILTERS.prLimit,
      });
      if (next !== s.listFilters || s.pendingPrAlign)
        set({ listFilters: next, pendingPrAlign: false });
    },
    // The flag and the selection are re-checked here, at the settle: the effect that
    // calls this can run after a reselection, a list pick or a repository move.
    settlePrAlign: (expect, outcome) => {
      const s = get();
      const pr = s.selectedPr;
      if (
        s.repoPath !== expect.repoPath ||
        !s.pendingPrAlign ||
        pr?.kind !== expect.pr.kind ||
        pr.id !== expect.pr.id
      )
        return { acted: false, moved: false };
      if (outcome === null) {
        set({ pendingPrAlign: false });
        return { acted: true, moved: false };
      }
      const live = s.listFilters;
      const moved = live.prState !== outcome.tab;
      set({
        pendingPrAlign: false,
        listFilters: mergeListFilters(live, {
          prState: outcome.tab,
          prArchived: live.prArchived || outcome.revealArchived,
          ...(moved ? { prLimit: DEFAULT_LIST_FILTERS.prLimit } : {}),
        }),
      });
      return { acted: true, moved };
    },
    setIssueListState: (repoPath, state) => {
      const s = get();
      if (s.repoPath !== repoPath) return;
      const next = mergeListFilters(s.listFilters, {
        issueState: state,
        issueLimit: DEFAULT_LIST_FILTERS.issueLimit,
      });
      if (next !== s.listFilters || s.pendingIssueAlign)
        set({ listFilters: next, pendingIssueAlign: false });
    },
    // Re-checked at the settle for the same reason as settlePrAlign.
    settleIssueAlign: (expect, outcome) => {
      const s = get();
      const issue = s.selectedIssue;
      if (
        s.repoPath !== expect.repoPath ||
        !s.pendingIssueAlign ||
        issue?.kind !== expect.issue.kind ||
        issue.id !== expect.issue.id
      )
        return { acted: false, moved: false };
      if (outcome === null) {
        set({ pendingIssueAlign: false });
        return { acted: true, moved: false };
      }
      const live = s.listFilters;
      const moved = live.issueState !== outcome.tab;
      set({
        pendingIssueAlign: false,
        listFilters: mergeListFilters(live, {
          issueState: outcome.tab,
          ...(moved ? { issueLimit: DEFAULT_LIST_FILTERS.issueLimit } : {}),
        }),
      });
      return { acted: true, moved };
    },
    setListScroll: (repoPath, key, top) => {
      const s = get();
      if (s.repoPath !== repoPath || s.listScroll[key] === top) return;
      set({ listScroll: { ...s.listScroll, [key]: top } });
    },
    requestRepoSettings: (section, repoPath) =>
      set({ repoSettingsRequest: { section, repo: normPath(repoPath) } }),
    clearRepoSettingsRequest: () => set({ repoSettingsRequest: null }),
    selectTag: (tag) =>
      set((s) => ({
        selectedTag: tag,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    setSelectedTodo: (todo) =>
      set((s) => ({
        selectedTodo: todo,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    pickCommits: (hash, picks) =>
      set((s) => ({
        selectedCommitHash: hash,
        commitPicks: picks,
        pendingCommitReveal: null,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    updateCommitPicks: (repoPath, next) => {
      const s = get();
      if (s.repoPath !== repoPath || s.commitPicks === null) return;
      const picks = next(s.commitPicks);
      if (picks !== s.commitPicks) set(picksPrunedTo(s, picks));
    },
    clearSelectedCommit: () =>
      set((s) => ({
        selectedCommitHash: null,
        pendingCommitReveal: null,
        ...picksPrunedTo(
          s,
          s.commitPicks &&
            picksWithout(s.commitPicks, (h) => h === s.selectedCommitHash),
        ),
      })),
    settleCommitReveal: (hash) => {
      if (get().pendingCommitReveal === hash)
        set({ pendingCommitReveal: null });
    },
    landSelectedCommit: (hash) =>
      set((s) => ({
        selectedCommitHash: hash,
        commitPicks:
          s.commitPicks && s.selectedCommitHash !== null
            ? picksRenamed(s.commitPicks, s.selectedCommitHash, hash)
            : s.commitPicks,
      })),
    setHistoryDatesHold: (hold) => {
      if (get().historyDatesHold !== hold) set({ historyDatesHold: hold });
    },
    selectCompareCommit: (hash) =>
      set((s) => ({
        compareCommitHash: hash,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    openSettings: (target, anchor) => {
      bumpEpochNow();
      startViewTransition(() => {
        const { view } = get();
        set({
          view: "settings",
          settingsTarget: target ?? null,
          settingsAnchor: anchor ?? null,
          previousView: isOverlayView(view) ? get().previousView : view,
        });
      });
    },
    clearSettingsTarget: () => set({ settingsTarget: null }),
    clearSettingsAnchor: () => set({ settingsAnchor: null }),
    // One atomic update (inside the view transition) so the browse flag isn't
    // clobbered by the deferred set the transition schedules.
    openMcpBrowse: () => {
      bumpEpochNow();
      startViewTransition(() => {
        const { view } = get();
        set({
          view: "settings",
          settingsTarget: "mcp-servers",
          settingsAnchor: null,
          mcpBrowseOpen: true,
          previousView: isOverlayView(view) ? get().previousView : view,
        });
      });
    },
    setMcpBrowseOpen: (open) => set({ mcpBrowseOpen: open }),
    setActivityOpen: (open) => set({ activityOpen: open }),
    toggleActivity: () => set((s) => ({ activityOpen: !s.activityOpen })),
    openReconnect: (target) => set({ reconnectTarget: target }),
    closeReconnect: () => set({ reconnectTarget: null }),
    dismissExpiryNotice: (key) =>
      set((s) => ({
        dismissedExpiryNotices: new Set(s.dismissedExpiryNotices).add(key),
      })),
    markMergeQueued: (key) =>
      set((s) => ({ queuedMerges: { ...s.queuedMerges, [key]: true } })),
    clearMergeQueued: (key) =>
      set((s) => {
        if (!s.queuedMerges[key]) return {};
        const { [key]: _gone, ...rest } = s.queuedMerges;
        return { queuedMerges: rest };
      }),
    closeSettings: () => {
      bumpEpochNow();
      startViewTransition(() => set({ view: get().previousView }));
    },
    openHelp: () => {
      if (interceptSettingsLeave(() => get().openHelp())) return;
      bumpEpochNow();
      startViewTransition(() => {
        const { view, repoTab, guideOrigin, guidePlace } = get();
        // Asked here, not at the press: a pending close may still have to land.
        if (view === "help") return;
        const origin: GuideOrigin = view === "repo" ? repoTab : view;
        set({
          view: "help",
          previousView: isOverlayView(view) ? get().previousView : view,
          guideOrigin: origin,
          guidePlace: origin === guideOrigin ? guidePlace : null,
        });
      });
    },
    closeHelp: () => {
      bumpEpochNow();
      startViewTransition(() => set({ view: get().previousView }));
    },
    setGuidePlace: (place) => {
      if (sameListValue(get().guidePlace, place)) return;
      set({ guidePlace: place });
    },
    openExplore: () => {
      if (interceptSettingsLeave(() => get().openExplore())) return;
      bumpEpochNow();
      startViewTransition(() => {
        const { view } = get();
        set({
          view: "explore",
          previousView: isOverlayView(view) ? get().previousView : view,
        });
      });
    },
    closeExplore: () => {
      bumpEpochNow();
      startViewTransition(() => set({ view: get().previousView }));
    },
    openMyWork: () => {
      if (interceptSettingsLeave(() => get().openMyWork())) return;
      bumpEpochNow();
      startViewTransition(() => {
        const { view } = get();
        set({
          view: "mywork",
          previousView: isOverlayView(view) ? get().previousView : view,
        });
      });
    },
    closeMyWork: () => {
      bumpEpochNow();
      startViewTransition(() => set({ view: get().previousView }));
    },
    selectFile: (file) =>
      set((s) => ({
        selectedFile: file,
        interactionEpoch: s.interactionEpoch + 1,
      })),
    clearSelectedFile: () => set({ selectedFile: null }),
    advanceSelectedFile: (file) => set({ selectedFile: file }),
    noteUserInteraction: () => {
      if (!inBeforeSelect) bumpEpochNow();
    },
    setCommitDraft: (title, body) =>
      setDraftFields({ commitTitle: title, commitBody: body }),
    setCommitTitle: (title) => setDraftFields({ commitTitle: title }),
    setCommitBody: (body) => setDraftFields({ commitBody: body }),
    setCommitCoAuthors: (coAuthors) =>
      setDraftFields({ commitCoAuthors: coAuthors }),
    setCommitSkipHooks: (on) => setDraftFields({ commitSkipHooks: on }),
    clearCommitDraft: () =>
      set((s) => {
        const drafts = { ...s.commitDrafts };
        if (s.activeDraftKey) delete drafts[s.activeDraftKey];
        return {
          commitTitle: "",
          commitBody: "",
          commitCoAuthors: [],
          commitAiGenerated: false,
          amendingHash: null,
          amendingBranch: null,
          commitSkipHooks: false,
          commitDrafts: drafts,
        };
      }),
    filePendingCommit: (repoPath, key) => {
      const id = ++lastPendingCommit;
      set((s) => ({
        pendingCommits: {
          ...s.pendingCommits,
          [id]: { repoPath, pressedKey: key, key },
        },
        // Committing the draft a rename met there makes its text the user's, so a
        // failure that puts the same text back isn't taken for the gone branch's.
        ...(key !== null && typeof s.draftsMetByRename[key] === "object"
          ? { draftsMetByRename: { ...s.draftsMetByRename, [key]: null } }
          : {}),
      }));
      return id;
    },
    dropPendingCommit: (id) =>
      set((s) => {
        const pendingCommits = { ...s.pendingCommits };
        delete pendingCommits[id];
        return { pendingCommits };
      }),
    restoreCommitDraft: (draft, id) =>
      set((s) => {
        const pending = s.pendingCommits[id];
        if (!pending) return {};
        const { repoPath, pressedKey: key, key: target } = pending;
        const pendingCommits = { ...s.pendingCommits };
        delete pendingCommits[id];
        const result: Partial<UiState> = { pendingCommits };
        // The amend's branch pin follows that rename too, as migrateCommitDraft's
        // does: the emptied draft gave the rename nothing to carry.
        const failed =
          key !== null && target !== null
            ? {
                ...draft,
                amendingBranch: retargetAmendPin(
                  draft.amendingBranch,
                  repoPath,
                  key,
                  target,
                ),
              }
            : draft;
        // Read from the draft's own slot, since another branch may own the live
        // fields; a draft with no key has no slot and lives only in them.
        const newer: CommitDraft | undefined =
          target !== null ? s.commitDrafts[target] : liveDraft(s);
        const restored = newer ? mergeFailedDraft(failed, newer) : failed;
        // Put the message back into the draft it belonged to.
        if (target) {
          const drafts = { ...s.commitDrafts };
          if (isEmptyDraft(restored)) delete drafts[target];
          else drafts[target] = restored;
          result.commitDrafts = drafts;
        }
        // Only touch the live fields if that draft is still the active one —
        // if the user switched branches mid-commit, leave their current draft
        // alone (the restored message reappears when they switch back). Two
        // repositories with no named branch loaded share the null key, so there
        // the repository decides.
        if (
          s.activeDraftKey === target &&
          (target !== null || s.repoPath === repoPath)
        ) {
          result.commitTitle = restored.title;
          result.commitBody = restored.body;
          result.commitCoAuthors = restored.coAuthors;
          result.commitAiGenerated = restored.aiGenerated;
          result.amendingHash = restored.amendingHash;
          result.amendingBranch = restored.amendingBranch;
          result.commitSkipHooks = restored.skipHooks;
        }
        return result;
      }),
    setGenerating: (generating) =>
      set((s) => ({
        generating,
        generatingDraftKey: generating ? s.activeDraftKey : null,
      })),
    setCommitAiGenerated: (generated) =>
      setDraftFields({ commitAiGenerated: generated }),
    clearAmending: () =>
      setDraftFields({ amendingHash: null, amendingBranch: null }),
    landAmend: (hash, branch, title, body) =>
      set((s) => ({
        ...draftFieldsPatch(s, {
          commitTitle: title,
          commitBody: body,
          amendingHash: hash,
          amendingBranch: branch,
        }),
        repoTab: "changes",
      })),
    loadCommitDraft: (key) =>
      set((s) => {
        if (key === s.activeDraftKey) return {};
        const saved = s.commitDrafts[key];
        // Only a draft with a key is mirrored in commitDrafts. One written before this
        // repository's branch was known has none, so it goes along to `key`; an amend's
        // message doesn't, since it belongs to the commit it rewrites.
        const written = liveDraft(s);
        const live = s.draftOnDetachedHead
          ? { ...written, skipHooks: false }
          : written;
        const carries =
          s.activeDraftKey === null &&
          s.repoPath !== null &&
          draftKeyBranch(s.repoPath, key) !== null &&
          live.amendingHash === null &&
          !isEmptyDraft(live);
        const d = ((): CommitDraft => {
          if (!carries) return saved ?? EMPTY_COMMIT_DRAFT;
          return saved ? mergeFailedDraft(saved, live) : live;
        })();
        const met = s.draftsMetByRename[key];
        return {
          activeDraftKey: key,
          draftOnDetachedHead: false,
          ...(carries ? { commitDrafts: { ...s.commitDrafts, [key]: d } } : {}),
          ...(carries && met && met !== "moved"
            ? {
                draftsMetByRename: {
                  ...s.draftsMetByRename,
                  [key]: metWithoutEarly(
                    met,
                    saved ?? EMPTY_COMMIT_DRAFT,
                    live,
                  ),
                },
              }
            : {}),
          // A real switch retires the rename record: the generation it was kept
          // for is bound to the key we're leaving. A pending commit outlives the
          // switch, so its key is kept apart, in `pendingCommits`.
          draftKeyRemaps: {},
          commitTitle: d.title,
          commitBody: d.body,
          commitCoAuthors: d.coAuthors,
          commitAiGenerated: d.aiGenerated,
          amendingHash: d.amendingHash,
          amendingBranch: d.amendingBranch,
          commitSkipHooks: d.skipHooks,
        };
      }),
    noteDetachedHead: (repoPath) =>
      set((s) =>
        s.activeDraftKey === null && s.repoPath === repoPath
          ? { draftOnDetachedHead: true }
          : {},
      ),
    noteDraftMetByRename: (key) =>
      set((s) =>
        key in s.draftsMetByRename
          ? {}
          : {
              draftsMetByRename: {
                ...s.draftsMetByRename,
                [key]: s.commitDrafts[key] ?? null,
              },
            },
      ),
    migrateCommitDraftEarly: (repoPath, fromBranch, toBranch) => {
      get().migrateCommitDraft(repoPath, fromBranch, toBranch);
      set((s) => ({
        draftsMetByRename: {
          ...s.draftsMetByRename,
          [commitDraftKey(repoPath, toBranch)]: "moved",
        },
      }));
    },
    forgetDraftMetByRename: (repoPath, toBranch) =>
      set((s) => {
        const {
          [commitDraftKey(repoPath, toBranch)]: _,
          ...draftsMetByRename
        } = s.draftsMetByRename;
        return { draftsMetByRename };
      }),
    migrateCommitDraft: (repoPath, fromBranch, toBranch) =>
      set((s) => {
        const oldKey = commitDraftKey(repoPath, fromBranch);
        const newKey = commitDraftKey(repoPath, toBranch);
        if (oldKey === newKey) return {};
        const { [newKey]: met, ...stillMet } = s.draftsMetByRename;
        const retargeting = s.activeDraftKey === oldKey;
        // The fields were on the new name already, so an old name on screen now is a new
        // branch: its draft and the live key are its own.
        if (met === "moved" || (met !== undefined && retargeting))
          return { draftsMetByRename: stillMet };
        const result: Partial<UiState> = {};
        const carried = s.commitDrafts[oldKey];
        // An amend's branch pin names the branch, so it follows the rename too.
        const moved =
          carried?.amendingBranch === fromBranch
            ? { ...carried, amendingBranch: toBranch }
            : carried;
        if (met !== undefined) result.draftsMetByRename = stillMet;
        const there = s.commitDrafts[newKey];
        const typed =
          there && met !== undefined ? writtenSince(there, met) : undefined;
        // A pending commit emptied its draft. With no record of what the live new key
        // held, its text may be the user's, so it stays.
        const emptied =
          s.activeDraftKey !== newKey &&
          Object.values(s.pendingCommits).some((p) => p.key === oldKey);
        // A draft already under the new name belongs to a branch that no longer answers
        // to it, so the state carried across the rename wins, an empty one included.
        // Only text typed there during the rename is kept, under the carried message.
        const next =
          moved && typed ? mergeFailedDraft(moved, typed) : (moved ?? typed);
        const replaces =
          moved || ((retargeting || emptied || met !== undefined) && there);
        if (replaces) {
          const drafts = { ...s.commitDrafts };
          delete drafts[oldKey];
          if (next) drafts[newKey] = next;
          else delete drafts[newKey];
          result.commitDrafts = drafts;
        }
        // Recorded for every rename, not just the retargeting one: the status
        // poll can flip the key first, and a generation still holds the old key.
        // Collapse existing entries onto the new key so a chain of renames stays
        // one lookup deep, dropping any identities.
        const remaps: Record<string, string> = {};
        for (const [from, to] of Object.entries(s.draftKeyRemaps)) {
          const next = to === oldKey ? newKey : to;
          if (next !== from) remaps[from] = next;
        }
        remaps[oldKey] = newKey;
        // A freshly claimed name has no live owner elsewhere, so any surviving
        // mapping AWAY from it is dead — left in place it would hijack the key.
        delete remaps[newKey];
        result.draftKeyRemaps = remaps;
        result.pendingCommits = Object.fromEntries(
          Object.entries(s.pendingCommits).map(([id, p]) => [
            id,
            p.key === oldKey ? { ...p, key: newKey } : p,
          ]),
        );
        if (s.generatingDraftKey === oldKey) result.generatingDraftKey = newKey;
        if (retargeting) {
          result.activeDraftKey = newKey;
          if (s.amendingBranch === fromBranch) result.amendingBranch = toBranch;
        }
        // The status poll can point the fields at the new name before this runs, so
        // they take the draft that name ends up with.
        if (replaces && (retargeting || s.activeDraftKey === newKey)) {
          const shown = next ?? EMPTY_COMMIT_DRAFT;
          result.commitTitle = shown.title;
          result.commitBody = shown.body;
          result.commitCoAuthors = shown.coAuthors;
          result.commitAiGenerated = shown.aiGenerated;
          result.amendingHash = shown.amendingHash;
          result.amendingBranch = shown.amendingBranch;
          result.commitSkipHooks = shown.skipHooks;
        }
        return result;
      }),
    goBack: (opts) => restoreNav(-1, opts),
    goForward: (opts) => restoreNav(1, opts),
    markLinkHop: () => armLinkHop(),
    syncNavLens: (repoPath, lens) => {
      const s = get();
      // A lens read for another repository says nothing about this history.
      if (s.view !== "repo" || s.repoPath === null) return;
      if (s.repoPath !== repoPath) return;
      const { navHistory, reseeded } = syncLens(s, lens);
      if (navHistory === s.navHistory) return;
      // A re-seed drops the board entry a pending return was armed from.
      if (reseeded) set({ navHistory, boardReturn: null });
      else set({ navHistory });
    },
    setNavHiddenTabs: (tabs) => {
      const s = get();
      const { navHiddenTabs, navHistory } = s;
      const next = new Set(tabs);
      const same =
        next.size === new Set(navHiddenTabs).size &&
        navHiddenTabs.every((tab) => next.has(tab));
      if (same) return;
      // A hidden tab renders no panel, so the user on it moves to the row's first tab shown
      // under the new set, whose stop takes the hidden one's place in the trail
      // (placePatch's rule on a restore); under any view.
      if (next.has(s.repoTab)) {
        const landing = shownSidebarTabs(s.sidebarTabs, tabs)[0];
        set({
          navHiddenTabs: tabs,
          repoTab: landing,
          navHistory: replaceCurrentStop(navHistory, tabs, landing, s),
        });
        return;
      }
      set({
        navHiddenTabs: tabs,
        navHistory: pruneHiddenTabs(navHistory, tabs),
      });
    },
    setSidebarTabs: (tabs) => {
      if (sameSidebarTabs(get().sidebarTabs, tabs)) return;
      set({ sidebarTabs: tabs });
    },
    clearBoardReturn: () => set({ boardReturn: null }),
  };
});

// The Back/Forward recorder: the one observer of committed location changes, since the
// navigators apply in a later task and many writers move the location. Registered here,
// ahead of every other module's subscriber. Its own write re-enters it, and that pass
// records nothing, since the history itself moved. The write re-runs every listener, so
// each later one is called twice per recorded change (nested, then the outer pass): a
// listener registered after it must react to a field change, never to the call itself.
// The outer pass reads the live state, so `navHistory` itself reads as changed in both.
useUiStore.subscribe((next, prev) => {
  if (next.interactionEpoch !== prev.interactionEpoch) retargetPin = null;
  const hop = takeLinkHop();
  const carry = takeCarry();
  const navHistory = recordNavigation(
    next,
    prev,
    hop,
    takeAnchorReader(),
    carry,
  );
  if (navHistory !== next.navHistory) useUiStore.setState({ navHistory });
});

// The tab probe Back and Forward's walk asks about a stop behind a re-pointed
// boundary, and about a stop next to one it passed over. It names the tab by its
// identity, one name for every folder of the repository, and never names one for a
// path memory cannot place: a stop it cannot tell about stays reachable.
registerNavTabProbe((repoPath) => {
  const pin = retargetPin;
  if (
    pin !== null &&
    pin.repoPath === repoPath &&
    pin.press === navPresses &&
    pin.epoch === useUiStore.getState().interactionEpoch
  )
    return false;
  return ownTabIdentity(repoPath);
});

registerSettingsOpener((...args) =>
  useUiStore.getState().openSettings(...args),
);

// `repointedPlaces` belongs to the open repository's tab: a delivered list that
// leaves the open repository known to have no tab parks it under `repoVisit` and
// empties it. Any list naming that tab again restores it while the same visit shows
// that folder (`sameFolder`) with the map still empty, else discards it; memory that
// can't tell keeps it.
let repointedPark: {
  repoPath: string;
  places: RepointedPlaces;
  visit: number;
} | null = null;

/** Test-only: forgets the parked re-pointed list state. */
export function __resetRepointedParkForTests(): void {
  repointedPark = null;
}

const stopRepointedPark = onRepoTabsChange(() => {
  const isEmpty = (places: RepointedPlaces) => Object.keys(places).length === 0;
  const park = repointedPark;
  if (park === null && isEmpty(useUiStore.getState().repointedPlaces)) return;
  if (park !== null && tabKnownForPath(park.repoPath)) {
    repointedPark = null;
    const { repoPath, repointedPlaces, repoVisit } = useUiStore.getState();
    if (
      repoVisit === park.visit &&
      repoPath !== null &&
      sameFolder(repoPath, park.repoPath, isWindows || isMac) &&
      isEmpty(repointedPlaces)
    )
      useUiStore.setState({ repointedPlaces: park.places });
  }
  const { repoPath, repointedPlaces, repoVisit } = useUiStore.getState();
  if (
    repoPath === null ||
    isEmpty(repointedPlaces) ||
    tabKnownForPath(repoPath) !== null
  )
    return;
  repointedPark = { repoPath, places: repointedPlaces, visit: repoVisit };
  useUiStore.setState({ repointedPlaces: EMPTY_REPOINTED_PLACES });
});

// A dev re-execution of this module would otherwise stack a second listener.
import.meta.hot?.dispose(() => stopRepointedPark());
