import type { Store } from "@tauri-apps/plugin-store";
import type { ReviewContextSize } from "@/lib/ai/review-context-size";
import type { ReviewEffort } from "@/lib/ai/review-effort";
import type { ReviewTimeout } from "@/lib/ai/review-timeout";
import type { AiSettings, ReviewMode } from "@/lib/ai/types";
import { withAppStoreLock } from "@/lib/app-store-lock";
import { repoIdentity } from "@/lib/git/repo-identity";
import {
  memoizedStoreLoader,
  noticeKeptCopy,
  reloadToleratingEmptyStore,
  type StoreFile,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";
import { rehomeServerRepoKeys } from "@/lib/settings/mcp";
import type { SidebarTabPosition, SidebarTabs } from "@/lib/sidebar-tabs";
import type { ThemeSetting } from "@/lib/theme";
import {
  forgetAnswer,
  isLossAnswered,
  setLost,
  useSettingsFile,
} from "./file-state";
import {
  type AGENT_ISOLATIONS,
  type AGENT_TIDY_DAYS,
  type AUTO_FETCH_INTERVALS,
  type AUTOMATION_KIND_FILTERS,
  type CHANGES_VIEW_MODES,
  type DEFAULT_AGENT_IDS,
  DEFAULT_SETTINGS,
  type DIFF_VIEW_MODES,
  type EDIT_HISTORY_ORDERS,
  type FILE_LIST_VIEW_MODES,
  type FLAGGED_CHOICES,
  healLoadedSettings,
  type IMAGE_DIFF_VIEWS,
  type MCP_REPO_STATES,
  type MCP_TRANSPORTS,
  type NODE_VERSIONS,
  type NOTIFICATION_SOURCES,
  type OUTCOME_CLASSES,
  type OUTCOME_FILTERS,
  type PR_CHECK_SCOPE_FILTERS,
} from "./heal";
import {
  isStandIn,
  isUncheckedSettings,
  overStored,
  stampUnchecked,
  standIn,
} from "./stand-in";

// The heal's manifests and defaults live in ./heal, which stays runtime-import-free
// for its installless test; every importer keeps reading them from here.
export {
  AGENT_ISOLATIONS,
  AGENT_TIDY_DAYS,
  AUTO_FETCH_INTERVALS,
  AUTOMATION_KIND_FILTERS,
  CHANGES_VIEW_MODES,
  DEFAULT_AGENT_IDS,
  DEFAULT_SETTINGS,
  DIFF_VIEW_MODES,
  EDIT_HISTORY_ORDERS,
  FILE_LIST_VIEW_MODES,
  FLAGGED_CHOICES,
  healNotifications,
  IMAGE_DIFF_VIEWS,
  isOutcomeSource,
  MCP_REPO_STATES,
  MCP_TRANSPORTS,
  NODE_VERSIONS,
  NOTIFICATION_SOURCES,
  OUTCOME_CLASSES,
  OUTCOME_FILTERS,
  OUTCOME_SOURCES,
  PR_CHECK_SCOPE_FILTERS,
} from "./heal";

export interface RecentRepo {
  path: string;
  name: string;
  lastOpenedAt: string;
  /** User-chosen display name shown in place of the folder name. */
  alias?: string;
  /** Owner (from the origin remote) the repo list groups under. Stored so the list groups
   *  synchronously and never reflows while the async owners query resolves; refreshed in
   *  the background. Absent until first resolved; an empty remote clears it. */
  owner?: string;
  /** The origin remote's host (e.g. "gitlab.com"), stored alongside `owner` so
   *  the context menu names the right provider from the first frame. */
  host?: string;
  /** Repo name as the origin URL spells it, as opposed to `name` — the
   *  checkout's FOLDER basename, which a renamed clone spells differently.
   *  Backfilled by the owner probe like `owner`/`host`, so it is absent until a
   *  probe has touched the row, and an empty remote clears it. */
  repoName?: string;
  /** The provider that host routes to ("github"/"gitlab"/"bitbucket") — resolved
   *  backend-side (it knows glab's self-managed hosts) and stored so labels are right from
   *  the first frame. Absent until first resolved. */
  provider?: string;
  /** The persisted result of the visibility probe ("public" | "private" |
   *  "internal"). Absent = never resolved (the repo list shows no badge, which
   *  must never read as "public"). Cleared when the provider is cleared, so a
   *  stale badge never outlives the remote it was probed from. */
  visibility?: string;
  /** Whether the repo is a fork, resolved in the SAME probe as `visibility` (no extra API
   *  call). Tri-state so the probe converges: `undefined` = never probed (backfill fires),
   *  `false` = probed, not a fork (no re-probe), `true` = a fork. Only `true` on positive
   *  API evidence, so absence never reads as "fork". Cleared with `visibility`. */
  isFork?: boolean;
  /** The upstream repo this fork was made from, as an "owner/repo" slug, when the provider
   *  supplies it. Powers the "Fork of <parent>" label; cleared alongside
   *  `isFork`/`visibility`. */
  forkParent?: string;
}

/** What to call a repo in the UI: its alias when set, else its name. */
export function repoDisplayName(repo: RecentRepo): string {
  return repo.alias?.trim() || repo.name;
}

/**
 * A user-defined minimal grammar for diff syntax highlighting, referenced from
 * `syntaxMap` by its `id`. Built into a highlight.js language at runtime — see
 * features/diff/syntax.ts.
 */
export interface CustomLanguage {
  /** Stable id used as the highlighter language name and the syntaxMap target.
   *  Lowercase token (letters/digits/hyphen). */
  id: string;
  /** Display name shown in pickers. */
  name: string;
  /** Keywords, separated by spaces, commas, or newlines. */
  keywords: string;
  /** Line-comment prefix (e.g. "//" or "#"); empty = none. */
  lineComment: string;
  /** Block-comment delimiters (e.g. "/*" and "*\/"); both empty = none. */
  blockCommentStart: string;
  blockCommentEnd: string;
  /** String delimiter characters (e.g. "\"'`"); empty = none. */
  stringDelimiters: string;
  /** Match keywords case-insensitively. */
  caseInsensitive: boolean;
  /** A full VSCode TextMate grammar (parsed `.tmLanguage.json`). When present,
   *  the diff renders this language with Shiki for VSCode-fidelity highlighting
   *  and the minimal fields above are ignored. */
  tmGrammar?: Record<string, unknown>;
}

/**
 * A user-defined agent slash command, surfaced in the agent composer's `/` menu alongside
 * the built-ins and the repo's own `.claude/commands`. `$ARGUMENTS` (and `$1`..`$9`) are
 * expanded client-side before the prompt reaches the agent.
 */
export interface CustomCommand {
  /** Stable id (uuid) used for list keys. */
  id: string;
  /** Name typed after `/` — letters, digits, `-`, `_` (no spaces). */
  name: string;
  /** Short description shown in the slash menu. */
  description: string;
  /** Prompt template; `$ARGUMENTS`/`$1..` expanded on use. */
  prompt: string;
}

/** One ordered environment variable / request header entry in an MCP server
 *  definition. Secret-bearing entries keep their `value` empty here (the real
 *  value lives in the OS keychain — see `McpServer.secretKeys`). */
export interface McpKeyValue {
  key: string;
  value: string;
}

/**
 * A managed MCP (Model Context Protocol) server the user has registered. GitDesktop passes
 * *exactly* the opted-in servers to the CLI in strict / only-these mode, so a run never
 * silently inherits whatever MCP servers happen to be on the machine. The CLIs are the MCP
 * *hosts* — GitDesktop only generates their config. Secret values live in the OS keychain
 * keyed by `mcp-server/<id>/<entry-key>` and are never written to settings.json;
 * `secretKeys` names which env (stdio) / header (http) entries are secret, resolved at
 * session-launch time.
 */
export interface McpServer {
  /** Stable id (uuid) — list key, per-session opt-in reference, keychain namespace. */
  id: string;
  /** Display name; also the server key in the generated config. Letters, digits,
   *  `-`, `_` (no spaces); unique across the registry. */
  name: string;
  /** Optional human description shown in the list and the composer picker. */
  description: string;
  /** Offered to new sessions by default when true. */
  enabled: boolean;
  /** Where this server is available: "global" (or absent) = every repo; otherwise a repo's
   *  worktree-stable identity key (`repoIdentity`, the git common dir — shared by a repo's
   *  main checkout and all its worktrees). Legacy raw-checkout-path values are still
   *  honored on read and folded onto the identity on write. Organization only — strict mode
   *  still gags un-registered servers. */
  scope?: string;
  /** Per-repo overrides of a GLOBAL server's state, keyed by the repo's worktree-stable
   *  identity (legacy raw-path keys honored on read, folded on write): "on" / "optional" /
   *  "off". Absent for a repo = inherit `enabled`. Meaningless for repo-scoped servers. */
  repoOverrides?: Record<string, (typeof MCP_REPO_STATES)[number]>;
  /** "stdio" = a local subprocess; "http" = a remote streamable-HTTP server. */
  transport: (typeof MCP_TRANSPORTS)[number];
  /** Executable to launch (stdio only), e.g. `npx`. */
  command: string;
  /** Arguments passed to `command` (stdio only). */
  args: string[];
  /** Non-secret environment variables (stdio only). */
  env: McpKeyValue[];
  /** Server URL (http only). */
  url: string;
  /** Non-secret request headers (http only). */
  headers: McpKeyValue[];
  /** env (stdio) / header (http) names whose values live in the OS keychain. */
  secretKeys: string[];
}

/** Background-fetch cadence, in minutes (stored as a string so it binds to the
 *  settings Select directly). */
export type AutoFetchInterval = (typeof AUTO_FETCH_INTERVALS)[number];

/** Delivery channels for one notification source. */
export interface ChannelPrefs {
  /** Record a row in the activity-dock inbox. */
  inApp: boolean;
  /** OS notification (each producer's focus policy governs when). */
  os: boolean;
}

export type NotificationSource = (typeof NOTIFICATION_SOURCES)[number];

export type PrCheckScopeFilter = (typeof PR_CHECK_SCOPE_FILTERS)[number];

export type NotificationOutcome = (typeof OUTCOME_CLASSES)[number];

export type OutcomeFilter = (typeof OUTCOME_FILTERS)[number];

/** The sources carrying an outcome axis. Pinned as a union because its derivation
 *  (`OUTCOME_SOURCES`, in ./heal) only exists at runtime. */
export type OutcomeSource = "prChecks" | "actionRuns";

export type AutomationKindFilter = (typeof AUTOMATION_KIND_FILTERS)[number];

export interface NotificationSettings {
  /** Per-source delivery channels, Record-typed against the manifest. */
  sources: Record<NotificationSource, ChannelPrefs>;
  /** Which PRs the prChecks source watches — orthogonal to its channels. */
  prChecksScope: PrCheckScopeFilter;
  /** Which results notify, per source with an outcome axis — orthogonal to that
   *  source's channels, exactly like the scope. */
  outcomes: Record<OutcomeSource, OutcomeFilter>;
  /** Which automation results notify — the automations source's per-KIND axis,
   *  orthogonal to its channels like the two above. Flat, since exactly one source
   *  carries it. */
  automationKinds: AutomationKindFilter;
}

/** The container-capable agents installable into the managed image. Typing only —
 *  `loadSettings` deliberately does not heal `agentImageProviders` (see
 *  `healEnumerated` in ./heal). */
export const IMAGE_AGENT_IDS = [
  "claude",
  "codex",
  "opencode",
  "copilot",
] as const;

export interface AppSettings {
  ai: AiSettings;
  /** Provider/model for AI PR review (independent of the commit model). */
  reviewAi: AiSettings;
  /** Optional dedicated provider/model for AI security audits; absent = security
   *  audits use `reviewAi`. Not in DEFAULT_SETTINGS — its absence is the meaningful
   *  default, so existing users keep byte-identical behavior until they opt in. */
  securityReviewAi?: AiSettings;
  /** How much diff + prior-discussion context AI reviews send, scaled to the
   *  reviewing model. `"auto"` fits the model's context window (probing Ollama
   *  live); the others force a fixed multiple of the default budget. */
  reviewContextSize?: ReviewContextSize;
  /** How long an agent-CLI review may run before it's stopped (interactive, automated, and
   *  security audits alike). Absent — settings written before this shipped — reads as
   *  `"auto"`, the backend's tier defaults. */
  reviewTimeout?: ReviewTimeout;
  /** How hard an agent-CLI review reasons (interactive, automated, and security audits
   *  alike), via each CLI's own effort lever. Absent/`"auto"` sends nothing — the CLI's
   *  configured default governs, exactly as before the setting shipped. */
  reviewEffort?: ReviewEffort;
  /** Hide every AI surface — commit/PR helpers, review panel, and the AI-related
   *  settings sections (AI, Slash commands, MCP servers, Automations) — and pause
   *  automations: no new automated run starts while set (an in-flight run finishes).
   *  Provider config, API keys, and rules are kept. */
  hideAi: boolean;
  /** Which sources notify, and on which channels. */
  notifications: NotificationSettings;
  /** Hide the app to the system tray on window close (so background work keeps
   *  running) instead of quitting. */
  closeToTray: boolean;
  /** Which agent CLI a new session starts on. Not in DEFAULT_SETTINGS — its absence
   *  is the meaningful "Auto" state: follow the main AI provider when that's an agent
   *  CLI, else Claude. Keyed to the local DEFAULT_AGENT_IDS rather than lib/ai's
   *  `AgentKind` because `lib/ai/agent.ts` imports this module — see that list. */
  defaultAgent?: (typeof DEFAULT_AGENT_IDS)[number];
  /** Where a new session that edits runs unless the user picks: "worktree" = on
   *  this computer; "container" = in a Docker/Podman container of its own, which
   *  confines its writes (opt-in; needs Docker/Podman installed). */
  agentIsolation: (typeof AGENT_ISOLATIONS)[number];
  /** Whether a session cut off mid-turn goes on at the next start. The backend reads
   *  this key itself: absent or null is on, anything but a boolean is off. */
  agentContinueAfterRestart: boolean;
  /** Whether a session's agent may ask another agent for a second opinion. The backend reads
   *  this key itself, by the same rule. */
  letAgentsAskAgents: boolean;
  /** What Claude does in a session when its safety check flags a message. The backend reads
   *  this key itself, before each turn of Claude's that it starts: anything but "ask" or
   *  "switch" is "claude", which leaves it to Claude Code's own setting. */
  agentFlaggedMessage: (typeof FLAGGED_CHOICES)[number];
  /** Days without news after which the list shows a finished session under "Earlier";
   *  0 = never. Only the page reads it. */
  agentTidyAfterDays: (typeof AGENT_TIDY_DAYS)[number];
  /** Node base-image major version for the agent container image (digits, e.g.
   *  "24"). */
  agentImageNodeVersion: (typeof NODE_VERSIONS)[number];
  /** Which container-capable agents to bake into the image. */
  agentImageProviders: (typeof IMAGE_AGENT_IDS)[number][];
  globalInstructions: string;
  /** gitignore-style globs (one per line) excluded from AI context. */
  aiIgnorePatterns: string;
  /** Extra network hosts (`host` or `host:port`) the app may reach for AI inference, beyond
   *  the built-in provider hosts and localhost. The shared AI `fetch` wrapper blocks any
   *  other host and is the effective gate — the Tauri HTTP capability is opened to
   *  `http(s)://*` only as a coarse backstop. */
  aiAllowedHosts: string[];
  /** Path to a program used by "Open in editor" (empty = not configured). */
  externalEditor: string;
  /** Friendly name for the configured editor, used in menu labels. */
  externalEditorName: string;
  /** Terminal kind id for "Open in terminal" (empty = default). */
  terminal: string;
  /** Executable path for the chosen terminal (empty for default/built-ins). */
  terminalPath: string;
  /** Argv command template for the "custom-command" terminal mode. `{path}` is
   *  replaced with the repository path; runs with no shell. Empty otherwise. */
  terminalCommand: string;
  /** @deprecated No longer read. The default branch for new repos now lives in
   *  global git config (`init.defaultBranch`), edited in Settings → Git. Kept so
   *  existing settings.json files round-trip without churn. */
  defaultBranch: string;
  /** Hotkey overrides by action id; null = explicitly unbound. Actions not
   *  present use their registry default. */
  hotkeys: Record<string, string | null>;
  /** Warn before amending a commit that may be on a remote: one the upstream
   *  holds (a force push), one another remote branch holds, or one whose check
   *  failed. Cleared by the dialog's "Don't show this again". */
  confirmAmendForcePush: boolean;
  /** Skip the stash-and-reapply prompt and just recover whenever a pull, an
   *  update from upstream, or a branch update would overwrite uncommitted
   *  changes. Set by the prompt's "Always stash and reapply". */
  autoStashOnPull: boolean;
  /** Pop the stash again on the new branch after "Stash and switch" — the
   *  remembered state of that dialog's "Reapply after switching" checkbox. */
  reapplyStashOnSwitch: boolean;
  /** Show the Ctrl/Shift-click multi-select hint above the changes list.
   *  Cleared by the hint's "Don't show again". */
  showSelectionHint: boolean;
  /** Show the Ctrl/Shift-click multi-select hint above the project board. Its own
   *  key rather than {@link AppSettings.showSelectionHint} above: the two surfaces
   *  teach the same gesture in different places, and dismissing one is no claim
   *  about the other. Cleared by the hint's "Don't show again". */
  showBoardSelectionHint: boolean;
  /** Show the "drag to stage individual lines" hint in the working-tree diff. */
  showLineStageHint: boolean;
  /** Check GitHub Releases for a new version on launch (install stays opt-in). */
  autoCheckUpdates: boolean;
  /** Periodically run a background `git fetch` for the open repo so the
   *  behind-count and incoming commits stay current. Never merges or touches
   *  the working tree; `fastForwardBehind` decides whether other branches move
   *  after it. */
  autoFetch: boolean;
  /** How often the background fetch runs, in minutes. */
  autoFetchInterval: AutoFetchInterval;
  /** After a fetch that names no remote (the default one, or all with Git's
   *  `fetch.all`), a pull that succeeds, or Update from upstream's fetch, move
   *  each local branch that is only behind the remote branch of its own name that
   *  it tracks up to it. Off by default; skips a branch it finds checked out in
   *  any worktree. */
  fastForwardBehind: boolean;
  /** Run the automated first review when a draft PR is created. Off by default — the review
   *  then waits until the draft is marked ready for review. */
  reviewDraftPrs: boolean;
  /** Default new pull requests to draft: the Create-PR dialog's "Create as draft" checkbox
   *  starts ticked. Off by default; still overridable per dialog. */
  createPrsAsDraft: boolean;
  /** Let a link preview in rendered markdown contact the linked site for its
   *  Open Graph title, description, and image. Off, the card still names the
   *  link's destination — nothing leaves the machine. */
  fetchLinkPreviews: boolean;
  /** First-run nudge toward the user guide; set once the user opens or dismisses it. */
  seenGuideNudge: boolean;
  /** Send anonymous usage events to PostHog. Default on (opt-out). */
  analyticsEnabled: boolean;
  /** Record masked session replays. Default off (opt-in, for GDPR/ePrivacy). */
  recordReplay: boolean;
  /** Set once the first-run analytics notice has been dismissed. */
  seenAnalyticsNotice: boolean;
  /** App version last shown to the user, to drive the "What's new" dialog. */
  lastSeenVersion: string;
  /** Diff syntax highlighting: file extension (no dot, lowercase) → a
   *  highlight.js language name or a CustomLanguage id. Overrides built-ins. */
  syntaxMap: Record<string, string>;
  /** User-defined grammars referenced by `syntaxMap`. */
  customLanguages: CustomLanguage[];
  /** User-defined agent slash commands for the agent composer's `/` menu. */
  customCommands: CustomCommand[];
  /** Managed MCP servers an agent session can opt into. Empty = MCP stays off. */
  mcpServers: McpServer[];
  recentRepos: RecentRepo[];
  /** Color theme (Settings → Appearance). "system" follows the OS scheme; "slate" is a
   *  softer dark variant that lifts surfaces off pure black to reduce eye strain. Applied
   *  outside the bulk settings form (apply-on-change), like diffViewMode. */
  theme: ThemeSetting;
  /** GUI zoom level, one of ZOOM_STEPS (Settings → Appearance, the zoom actions,
   *  Ctrl/Cmd+wheel). Applied outside the bulk settings form (apply-on-change),
   *  like theme; the window may apply a lower level when the monitor cannot fit it. */
  zoom: number;
  diffViewMode: (typeof DIFF_VIEW_MODES)[number];
  /** Hide whitespace-only changes in every local diff view (`git diff -w`).
   *  Applied outside the bulk settings form (apply-on-change), like
   *  diffViewMode. */
  diffHideWhitespace: boolean;
  /** Changes panel layout: flat list or compacted directory tree. Applied outside
   *  the bulk settings form (apply-on-change), like diffViewMode. */
  changesViewMode: (typeof CHANGES_VIEW_MODES)[number];
  /** Layout of every file rail beside a diff (a commit's, comparison's, stash's,
   *  pull request's or worktree's files): flat list or compacted directory tree.
   *  Applied outside the bulk settings form (apply-on-change), like changesViewMode. */
  fileListViewMode: (typeof FILE_LIST_VIEW_MODES)[number];
  /** How every image diff compares a changed image's two versions. Applied
   *  outside the bulk settings form (apply-on-change), like changesViewMode. */
  imageDiffView: (typeof IMAGE_DIFF_VIEWS)[number];
  /** Edit history dialog's commit order. Applied outside the bulk settings
   *  form (apply-on-change), like changesViewMode. */
  editHistoryOrder: (typeof EDIT_HISTORY_ORDERS)[number];
  /** Which conversation-list sections the user collapsed, keyed `"<feature>:<kind>"`
   *  (`pulls:local`, `issues:remote`, …); a missing key = expanded. Global and
   *  feature-scoped, so the remote key collapses that section across every repo. */
  collapsedConversationSections: string[];
  /** Collapse the docked comment composer on every conversation surface down to a
   *  one-line peek strip. Global, so the reading space is reclaimed everywhere at
   *  once; the surface's own actions stay docked either way. */
  commentComposerCollapsed: boolean;
  /** Collapse the file-list rail on the diff detail views. Only applies where the
   *  pane is wide enough to show the rail at all; narrower panes hide it regardless. */
  diffFileListCollapsed: boolean;
  /** Collapse the repository view's left sidebar down to a strip of every tab's
   *  icon. Changed only by the user: the toggle, its shortcut, the palette, or
   *  a press on a tab outside the chosen three in the collapsed bar (which
   *  expands it); window width never changes it. */
  sidebarCollapsed: boolean;
  /** The repository sidebar's three chosen tabs, in slot order (Settings →
   *  Appearance): the row's tabs, with every other tab in its More menu, or the
   *  bar's lead, with every other tab in its group. Applied outside the bulk
   *  settings form (apply-on-change), like theme. */
  sidebarTabs: SidebarTabs;
  /** Where the repository sidebar's tabs sit: the row above the list, or a bar
   *  down its left edge listing every tab (Settings → Appearance). Applied
   *  outside the bulk settings form (apply-on-change), like sidebarTabs. */
  sidebarTabPosition: SidebarTabPosition;
  /** Whether the side bar shows names beside its icons; a narrow window shows
   *  icons only either way. Applied outside the bulk settings form, like
   *  sidebarTabs. */
  sidebarTabNames: boolean;
  /** ISO-8601 expiry the user optionally entered for a Bitbucket (Atlassian) API token —
   *  Bitbucket never reports one, so it's user-supplied. null = not provided; cleared on
   *  disconnect. */
  bitbucketTokenExpiresAt: string | null;
}

/**
 * The AI config a review should use for `mode`: security audits use `securityReviewAi` when
 * the user configured one, else `reviewAi`. Centralized so the automation runner and the
 * manual review panel can't disagree on which model runs.
 */
export function effectiveReviewAi(
  settings: AppSettings,
  mode: ReviewMode,
): AiSettings {
  return mode === "security"
    ? (settings.securityReviewAi ?? settings.reviewAi)
    : settings.reviewAi;
}

const MAX_RECENT_REPOS = 200;

/** What the last open failed with because the file couldn't be read, if it did. */
let unreadable: { cause: unknown } | null = null;

const getStore = memoizedStoreLoader("settings.json", async (store, read) => {
  unreadable = null;
  try {
    if ("cause" in read) throw read.cause;
    await noteFile(read.found, store);
  } catch (cause) {
    unreadable = { cause };
    throw cause;
  }
});

/** Whether the file says that its settings are defaults nobody has checked since a loss. The
 *  Rust step writes that key and "keptAt"; the page only reads and removes them. */
const isMarked = async (store: Store) =>
  (await store.get<unknown>("unchecked")) === true;

/** Takes note of a re-read that didn't fail. Values this run had in memory are not lost: the
 *  step that finds the file damaged or empty saves them again at once. While the step fails,
 *  every save rejects too. At the quit the guard writes memory only over a file that is empty
 *  or damaged, and nothing where the file is gone. */
async function noteFile(found: StoreFile, store: Store) {
  const isUnchecked = await isMarked(store);
  const keptAt = isUnchecked ? await store.get<unknown>("keptAt") : null;
  const was = useSettingsFile.getState();
  // Without the mark, another instance's newer file is there.
  if (found === "set-aside" && !isUnchecked) noticeKeptCopy(store, false);
  // Once, as the mark first shows, whoever wrote it: a quit or a reload can come between that
  // and its note. An answer on record is for this mark, since a read without one drops it,
  // unless this very read lost the values again.
  if (
    isUnchecked &&
    !was.isUnchecked &&
    (found === "set-aside" || !isLossAnswered())
  )
    setLost(true);
  if (!isUnchecked) forgetAnswer();
  useSettingsFile.setState({
    isKnown: true,
    isUnreadable: false,
    isUnchecked,
    keptAt: typeof keptAt === "string" ? keptAt : null,
  });
}

/** The settings' MCP registry as a real array of objects — a corrupt container, or
 *  an element that isn't an object at all, reads as absent and is never substituted
 *  in the stored value (see `healEnumerated` in ./heal; the repair path lives in
 *  `McpServersSection`). */
export const asMcpServerArray = (value: unknown): McpServer[] =>
  Array.isArray(value)
    ? value.filter(
        (s): s is McpServer =>
          typeof s === "object" && s !== null && !Array.isArray(s),
      )
    : [];

/** The settings in the plugin's memory, for this module only: it doesn't wait for the chain
 *  below, so outside it a read can meet a write that then fails. Settings read beside the
 *  "unchecked" mark carry the {@link stampUnchecked stamp}. */
async function readSettings(): Promise<AppSettings> {
  try {
    const store = await getStore();
    // Before and after: a write queued in this window can take in another window's marked
    // file between the two, and a mark that goes away meanwhile errs toward doubt.
    const wasMarked = await isMarked(store);
    const values = await store.get<Partial<AppSettings>>("settings");
    const marked = (await isMarked(store)) || wasMarked;
    return stampUnchecked(healLoadedSettings(values), marked);
  } catch (e) {
    if (unreadable?.cause !== e) throw e;
    return standIn();
  }
}

/** A writer's committed settings as a re-read returns them: healed, and stamped as `read`, the
 *  settings it read inside the chain. */
const committedSnapshot = (
  committed: AppSettings,
  read: AppSettings,
): AppSettings =>
  stampUnchecked(healLoadedSettings(committed), isUncheckedSettings(read));

/**
 * Module-private on purpose: a raw save skips the serialized merge chain below,
 * so every write rides one of this module's `serializedRecentRepoWrite` writers
 * (or the `useSaveSettings` hook above them). Un-exported makes that
 * compiler-enforced; the biome `noRestrictedImports` entry stays as the backstop
 * if it is ever re-exported.
 */
async function saveSettings(settings: AppSettings): Promise<void> {
  // Cache-only: the chain's forced save persists it inside the store lock.
  const store = await getStore();
  await store.set("settings", settings);
  stagedSettings = settings;
}

/** The snapshot the running chain entry staged; published once its save lands. */
let stagedSettings: AppSettings | null = null;
const settingsWrittenListeners = new Set<(saved: AppSettings) => void>();

/** Hears every settings snapshot a write persisted, right after its forced save
 *  and before the writer's promise resolves (so ahead of any re-read). A no-op
 *  arm that saves nothing publishes nothing. In-runtime only: another window's
 *  or process's write never reaches it. Returns the unsubscribe. */
export function subscribeSettingsWritten(
  listener: (saved: AppSettings) => void,
): () => void {
  settingsWrittenListeners.add(listener);
  return () => {
    settingsWrittenListeners.delete(listener);
  };
}

function publishSettingsWritten(): void {
  const saved = stagedSettings;
  stagedSettings = null;
  if (saved === null) return;
  // Inside the write's rollback: a throwing listener must neither skip the
  // others nor undo a write that already landed.
  for (const listener of settingsWrittenListeners) {
    try {
      listener(saved);
    } catch (e) {
      console.error("[settings] settings-written listener failed", e);
    }
  }
}

/**
 * Every settings.json read-modify-write runs in one critical section: serialized
 * in-process by this module-level promise chain, and across app instances and windows
 * by the advisory `withAppStoreLock` on the file. Inside it the store is reloaded from
 * disk (so `readSettings` reads current state, not this runtime's launch-time cache) and
 * force-saved after `fn` (autosave is off for this store, so only that save persists).
 * `fn` never awaits {@link loadSettings}, which can queue behind the entry it is called from:
 * the two would wait for each other.
 *
 * The no-op-when-unchanged guards inside each helper MUST stay inside this critical
 * section (they read the reloaded state) — do not hoist them out. The lock is held for
 * `fn`'s whole run, so slow work (a git spawn) resolves before queueing wherever its
 * inputs allow.
 *
 * Entries run in QUEUE order, not call order: writers that pre-resolve identities
 * (`persistRepoOwners`, `persistRepoVisibility`, `relocateRecentRepo`) enter after
 * their awaits, so a sync-queued writer called later can run first. No entry may
 * depend on another's ordering.
 */
let recentRepoWrites: Promise<unknown> = Promise.resolve();
function serializedRecentRepoWrite<T>(fn: () => Promise<T>): Promise<T> {
  const locked = () =>
    withAppStoreLock("settings.json", async () => {
      const store = await getStore();
      await noteFile(await reloadToleratingEmptyStore(store), store);
      return writeWithRollback(store, async () => {
        // A failed entry's staged snapshot never reached disk.
        stagedSettings = null;
        const out = await fn();
        await store.save();
        publishSettingsWritten();
        return out;
      });
    });
  const run = recentRepoWrites.then(locked, locked);
  recentRepoWrites = run.catch(() => undefined);
  return run;
}

/** The settings, healed; a {@link standIn} for a file that can't be read, which the next call
 *  tries again. From memory, unless the page knows of the "unchecked" mark or, by its end, the
 *  read and the page differ on it: a failed save's rollback can take one in, and an answer
 *  removes it in memory before that is saved. Then it is an entry
 *  of the writers' chain that reads the file again: it waits for an answer under way and finds
 *  a file that was put back. When that fails, memory answers, stamped even without the mark,
 *  which a rollback that couldn't restore leaves out. */
export async function loadSettings(): Promise<AppSettings> {
  const isMarkKnown = () => useSettingsFile.getState().isUnchecked;
  if (!isMarkKnown()) {
    const settings = await readSettings();
    if (isUncheckedSettings(settings) === isMarkKnown()) return settings;
  }
  const locked = () =>
    withAppStoreLock("settings.json", async () => {
      try {
        const store = await getStore();
        await noteFile(await reloadToleratingEmptyStore(store), store);
      } catch {
        return stampUnchecked(await readSettings(), true);
      }
      return readSettings();
    });
  const run = recentRepoWrites.then(locked, locked);
  recentRepoWrites = run.catch(() => undefined);
  return run;
}

/**
 * Where new agent sessions run, by the settings.json of now. Null = nobody can say, which
 * {@link useSettingsFile} then has the reason for: the file can't be read, or its values
 * were lost and only the default is left. A missing file without a kept copy is a first run,
 * whose default counts.
 *
 * In the writers' chain and under their lock: a re-read between another writer's `set` and
 * its save would drop what that one staged. The re-read may change the file: a damaged one is
 * moved aside and replaced.
 */
export function readAgentIsolation(): Promise<
  AppSettings["agentIsolation"] | null
> {
  const locked = () =>
    withAppStoreLock("settings.json", async () => {
      const store = await getStore();
      await noteFile(await reloadToleratingEmptyStore(store), store);
      const { agentIsolation } = await readSettings();
      if (!useSettingsFile.getState().isLost) return agentIsolation;
      if (agentIsolation === DEFAULT_SETTINGS.agentIsolation) return null;
      setLost(false);
      return agentIsolation;
    });
  const run = recentRepoWrites.then(locked, locked).catch(() => {
    useSettingsFile.setState({ isUnreadable: true });
    return null;
  });
  recentRepoWrites = run;
  return run;
}

/** The user has seen the defaults: removes the mark and the kept path from settings.json.
 *  `isUnchecked` is false by the time it resolves. When it rejects, it is what the last look
 *  at the file found: false when another window answered first.
 *  A settings chain entry: never call it from inside another one. */
export async function keepSettings(): Promise<void> {
  await serializedRecentRepoWrite(async () => {
    const store = await getStore();
    await store.delete("unchecked");
    await store.delete("keptAt");
  });
  useSettingsFile.setState({ isUnchecked: false, keptAt: null });
  forgetAnswer();
}

/** Moves a repo to the top of the recents and resolves to the committed snapshot
 *  healed as a re-read returns it. Every writer a settings mutation calls resolves
 *  to the snapshot that mutation seeds: that healed committed object, the reloaded
 *  snapshot from a no-op arm (persistRepoOwners, relocateRecentRepo), or `null`
 *  from an arm that never queued. */
export function addRecentRepo(repo: {
  path: string;
  name: string;
}): Promise<AppSettings> {
  return serializedRecentRepoWrite(async () => {
    const settings = await readSettings();
    // Windows paths are case-insensitive; compare them that way to dedupe
    const samePath = (a: string, b: string) =>
      a.toLowerCase() === b.toLowerCase();
    // Reopening a repo must PRESERVE everything backfilled onto its previous entry — the
    // alias AND the derived forge metadata (owner/host/provider/visibility/isFork/
    // forkParent). Spread `previous` first, then `repo`, so the derived fields survive
    // while the fresh `path`/`name` win (Windows case refresh); a brand-new repo starts
    // with just its own fields. Staleness self-corrects — the open-time visibility probe
    // re-persists owner + visibility on every open.
    const previous = settings.recentRepos.find((r) =>
      samePath(r.path, repo.path),
    );
    const recentRepos = [
      {
        ...previous,
        ...repo,
        lastOpenedAt: new Date().toISOString(),
      },
      ...settings.recentRepos.filter((r) => !samePath(r.path, repo.path)),
    ].slice(0, MAX_RECENT_REPOS);
    const committed = { ...settings, recentRepos };
    await saveSettings(committed);
    return committedSnapshot(committed, settings);
  });
}

/** Resolves each probe's identity, and warms the memo for every current recent-repo row,
 *  BEFORE the caller queues: the locked section's row lookups then hit the per-path
 *  {@link repoIdentity} memo instead of waiting on git. A row another instance added
 *  since is the one lookup left to resolve under the lock. */
async function identitiesBeforeLock(
  probes: { path: string }[],
): Promise<string[]> {
  const { recentRepos } = await loadSettings();
  const [ids] = await Promise.all([
    Promise.all(probes.map((p) => repoIdentity(p.path))),
    Promise.all(recentRepos.map((r) => repoIdentity(r.path))),
  ]);
  return ids;
}

/**
 * Stores resolved repo owners (+ hosts + remote repo names) onto the matching recent-repo
 * records so the repo list groups synchronously and the context menu names the right
 * provider from the first frame. Touches only records whose stored values changed (an empty
 * remote clears them) — a no-op write would loop with its own settings refetch.
 *
 * Matched by worktree-stable identity ({@link repoIdentity}, git common dir), not raw
 * checkout path, so a probe from one checkout updates EVERY row for the same underlying
 * repo; rows keep their own `.path`. Falls back to the raw path on a git error.
 */
export async function persistRepoOwners(
  owners: {
    path: string;
    owner: string | null;
    host: string | null;
    provider: string | null;
    repoName: string | null;
  }[],
): Promise<AppSettings | null> {
  if (owners.length === 0) return null;
  const ids = await identitiesBeforeLock(owners);
  return serializedRecentRepoWrite(async () => {
    const settings = await readSettings();
    // Index the probes by repo IDENTITY and resolve each existing row's identity too, so a
    // row matches an entry for a sibling worktree of the same repo.
    const byIdentity = new Map(ids.map((id, i) => [id, owners[i]] as const));
    const rowIdentities = await Promise.all(
      settings.recentRepos.map((r) => repoIdentity(r.path)),
    );
    let changed = false;
    const recentRepos = settings.recentRepos.map((r, i) => {
      const resolved = byIdentity.get(rowIdentities[i]);
      if (!resolved) return r;
      const owner = resolved.owner || undefined;
      const host = resolved.host || undefined;
      const provider = resolved.provider || undefined;
      const repoName = resolved.repoName || undefined;
      // Visibility and fork provenance come from the provider; when the provider is being
      // cleared (remote removed) they can't outlive it — drop them so no stale badge
      // lingers on a now-local-only repo.
      const visibility = provider ? r.visibility : undefined;
      const isFork = provider ? r.isFork : undefined;
      const forkParent = provider ? r.forkParent : undefined;
      if (
        owner === r.owner &&
        host === r.host &&
        provider === r.provider &&
        repoName === r.repoName &&
        visibility === r.visibility &&
        isFork === r.isFork &&
        forkParent === r.forkParent
      )
        return r;
      changed = true;
      return {
        ...r,
        owner,
        host,
        provider,
        repoName,
        visibility,
        isFork,
        forkParent,
      };
    });
    if (!changed) return settings;
    const committed = { ...settings, recentRepos };
    await saveSettings(committed);
    return committedSnapshot(committed, settings);
  });
}

/**
 * Stores the resolved repo visibility plus fork provenance (`isFork` / `forkParent`, from
 * the same probe) onto the matching recent-repo records. A null `visibility` clears all
 * three (no resolvable remote anymore). Touches only changed records, so it never loops
 * with its own settings refetch. Matched by worktree-stable identity like
 * {@link persistRepoOwners}, falling back to the raw path when git can't resolve it.
 */
export async function persistRepoVisibility(
  entries: {
    path: string;
    visibility: string | null;
    /** Whether the repo is a fork; omitted/false when unknown or not a fork. */
    isFork?: boolean;
    /** Upstream "owner/repo" slug when the provider supplies it. */
    forkParent?: string;
  }[],
): Promise<void> {
  if (entries.length === 0) return;
  const ids = await identitiesBeforeLock(entries);
  await serializedRecentRepoWrite(async () => {
    const settings = await readSettings();
    const byIdentity = new Map(ids.map((id, i) => [id, entries[i]] as const));
    const rowIdentities = await Promise.all(
      settings.recentRepos.map((r) => repoIdentity(r.path)),
    );
    let changed = false;
    const recentRepos = settings.recentRepos.map((r, i) => {
      const resolved = byIdentity.get(rowIdentities[i]);
      if (!resolved) return r;
      const visibility = resolved.visibility || undefined;
      // Fork provenance shares visibility's lifecycle: a null visibility (remote gone)
      // clears the fork badge too. On a successful probe `isFork` persists as a REAL
      // boolean (`false` included) so the probe converges — only `undefined` re-probes.
      // `forkParent` stays undefined-when-absent.
      const isFork = visibility ? (resolved.isFork ?? false) : undefined;
      const forkParent = visibility
        ? resolved.forkParent || undefined
        : undefined;
      if (
        visibility === r.visibility &&
        isFork === r.isFork &&
        forkParent === r.forkParent
      )
        return r;
      changed = true;
      return { ...r, visibility, isFork, forkParent };
    });
    if (!changed) return;
    await saveSettings({ ...settings, recentRepos });
  });
}

/** Sets (or clears, with an empty string) the display alias for a repo. */
export function setRepoAlias(
  path: string,
  alias: string,
): Promise<AppSettings> {
  return serializedRecentRepoWrite(async () => {
    const settings = await readSettings();
    const trimmed = alias.trim();
    const committed = {
      ...settings,
      recentRepos: settings.recentRepos.map((r) =>
        r.path === path ? { ...r, alias: trimmed || undefined } : r,
      ),
    };
    await saveSettings(committed);
    return committedSnapshot(committed, settings);
  });
}

export function removeRecentRepo(path: string): Promise<AppSettings> {
  return serializedRecentRepoWrite(async () => {
    const settings = await readSettings();
    const committed = {
      ...settings,
      recentRepos: settings.recentRepos.filter((r) => r.path !== path),
    };
    await saveSettings(committed);
    return committedSnapshot(committed, settings);
  });
}

/**
 * Repoints a recent-repo row from `oldPath` to `newPath` when the folder moved on disk, and
 * re-homes the MCP per-repo keys (`scope`, `repoOverrides`) onto the new location's identity
 * via {@link rehomeServerRepoKeys}. Both land in ONE write on the serialized RMW chain, so the
 * relocate mutation's settings invalidation refetches post-rewrite state.
 *
 * The row keeps everything but its `path` — `name`, `lastOpenedAt`, list order, and every
 * derived field; the follow-up `addRecentRepo` in the open flow refreshes them, and carrying
 * the derived fields verbatim avoids the wipe-on-reopen class fixed there.
 *
 * Row cases: no row at `oldPath` → row untouched (the follow-up add creates one), MCP keys
 * still re-homed. A row ALREADY at `newPath` → MERGE: drop the old row, keep the new-path row
 * in place, adopt the old alias only when the new row has none — never two rows for one path.
 * Otherwise: rewrite in place. Nothing to change in either → no write.
 *
 * Once the write settles, {@link subscribeMcpRehome} listeners hear `{ oldPath, newKey }`
 * (every relocate that reached the chain, write or no-op) so an open Settings draft can
 * re-home its own copy of the keys.
 */
export async function relocateRecentRepo(
  oldPath: string,
  newPath: string,
): Promise<AppSettings | null> {
  // Windows paths are case-insensitive; compare them that way (see addRecentRepo).
  const samePath = (a: string, b: string) =>
    a.toLowerCase() === b.toLowerCase();
  // Picking the folder at its ORIGINAL path (repo restored / moved back) is a
  // no-op — the row already points there. Without this guard the merge branch
  // below would match the row as both `old` and `existing` and drop it.
  if (samePath(oldPath, newPath)) return null;
  // Resolved before queueing so no git process runs under the store lock. Never
  // rejects; a raw-path fallback still matches, as reads key on [path, identity].
  const newKey = await repoIdentity(newPath);
  const result = await serializedRecentRepoWrite(async () => {
    const settings = await readSettings();
    const mcp = rehomeServerRepoKeys(settings.mcpServers, oldPath, newKey);
    const old = settings.recentRepos.find((r) => samePath(r.path, oldPath));
    let recentRepos = settings.recentRepos;
    if (old) {
      const existing = settings.recentRepos.find((r) =>
        samePath(r.path, newPath),
      );
      recentRepos = existing
        ? // Merge: keep the new-path row, drop the old, adopt its alias only if none.
          settings.recentRepos
            .filter((r) => !samePath(r.path, oldPath))
            .map((r) =>
              samePath(r.path, newPath)
                ? { ...r, alias: existing.alias ?? old.alias }
                : r,
            )
        : // Rewrite the old row in place — everything but `path` stays put.
          settings.recentRepos.map((r) =>
            samePath(r.path, oldPath) ? { ...r, path: newPath } : r,
          );
    } else if (!mcp.changed) return settings;
    const committed = {
      ...settings,
      recentRepos,
      mcpServers: mcp.servers,
    };
    await saveSettings(committed);
    return committedSnapshot(committed, settings);
  });
  // The write has landed: a throwing listener must neither skip the others nor
  // fail the relocate.
  for (const listener of mcpRehomeListeners) {
    try {
      listener({ oldPath, newKey });
    } catch (e) {
      console.error("[settings] MCP re-home listener failed", e);
    }
  }
  return result;
}

/** A relocate's MCP key move, as {@link rehomeServerRepoKeys} takes it. */
export interface McpRehome {
  oldPath: string;
  newKey: string;
}

const mcpRehomeListeners = new Set<(rehome: McpRehome) => void>();

/** Hears every {@link relocateRecentRepo} after its write, outside the store lock.
 *  In-runtime only: another window's relocate never reaches this window's listeners.
 *  Listeners must be idempotent (re-homing an already re-homed draft is a no-op).
 *  Returns the unsubscribe. */
export function subscribeMcpRehome(
  listener: (rehome: McpRehome) => void,
): () => void {
  mcpRehomeListeners.add(listener);
  return () => {
    mcpRehomeListeners.delete(listener);
  };
}

/**
 * Sets (or clears, with null) the optional Bitbucket token expiry date. Rides the same
 * serialized chain as the recent-repo writes: it's a top-level settings RMW writing the
 * whole `settings` object, so unserialized it would interleave with a concurrent
 * `addRecentRepo` / visibility backfill and lose one of the two writes.
 */
export function setBitbucketTokenExpiresAt(
  value: string | null,
): Promise<void> {
  return serializedRecentRepoWrite(async () => {
    const settings = await readSettings();
    if (settings.bitbucketTokenExpiresAt === value) return;
    await saveSettings({ ...settings, bitbucketTokenExpiresAt: value });
  });
}

/**
 * Saves a whole settings object built by the UI (which holds a snapshot from before the
 * user started editing) without losing what the chained writers changed meanwhile.
 *
 * Fields owned by other writers are re-pinned from a read taken INSIDE the critical
 * section, since the caller's copy of them is stale by definition: `recentRepos` and
 * `bitbucketTokenExpiresAt` (the chained writers), and every {@link PATCH_OWNED_SETTINGS}
 * field (its field-only patch writer's, so a snapshot's optimistic or failed copy never
 * reaches disk). Every other field is the user's intent. `mcpServers`, which
 * `relocateRecentRepo` also rewrites, stays the caller's: the user edits it here, and an
 * open form re-homes its draft copy via {@link subscribeMcpRehome}.
 *
 * A snapshot built on a stand-in for settings that couldn't be read gives only what was
 * changed on it: its other fields are defaults nobody chose. The same holds for one built on
 * settings read after a loss, once another window has given real ones.
 */
export async function saveSettingsMerged(
  settings: AppSettings,
): Promise<AppSettings> {
  let isPlaceChosen = false;
  const saved = await serializedRecentRepoWrite(async () => {
    const fresh = await readSettings();
    const isDraftOfDoubt =
      isStandIn(settings) ||
      (isUncheckedSettings(settings) && !isUncheckedSettings(fresh));
    const wanted = isDraftOfDoubt ? overStored(settings, fresh) : settings;
    // A save of something else brings the default along, which is no choice.
    isPlaceChosen = wanted.agentIsolation !== fresh.agentIsolation;
    const committed: AppSettings = {
      ...wanted,
      recentRepos: fresh.recentRepos,
      bitbucketTokenExpiresAt: fresh.bitbucketTokenExpiresAt,
    };
    for (const name of PATCH_OWNED_SETTINGS) pinField(committed, fresh, name);
    await saveSettings(committed);
    return committedSnapshot(committed, fresh);
  });
  if (isPlaceChosen) setLost(false);
  return saved;
}

/**
 * Every field a field-only patch writer ({@link saveSettingsPatch}: `useSettingsFieldWriter`,
 * zoom, the Edit history order) owns. No whole-snapshot save writes
 * one (saveSettingsMerged re-pins them from disk), and the Settings draft omits them.
 */
export const PATCH_OWNED_SETTINGS = [
  "theme",
  "sidebarTabs",
  "sidebarCollapsed",
  "sidebarTabPosition",
  "sidebarTabNames",
  "commentComposerCollapsed",
  "zoom",
  "editHistoryOrder",
  "diffHideWhitespace",
  "fileListViewMode",
  "diffFileListCollapsed",
  "diffViewMode",
  "changesViewMode",
  "imageDiffView",
] as const satisfies readonly (keyof AppSettings)[];

function pinField<K extends keyof AppSettings>(
  into: AppSettings,
  from: AppSettings,
  name: K,
) {
  into[name] = from[name];
}

/** What {@link saveSettingsPatch} may write. `recentRepos` and
 *  `bitbucketTokenExpiresAt` belong to the chained writers (saveSettingsMerged
 *  re-pins them from disk). `mcpServers` is the user's intent there, but a patch
 *  can't fold `relocateRecentRepo`'s re-home into a caller's copy, so it may
 *  not carry them. */
export type SettingsPatch = Partial<
  Omit<AppSettings, "recentRepos" | "bitbucketTokenExpiresAt" | "mcpServers">
>;

/**
 * Writes only `patch`'s fields over the settings read INSIDE the critical section, so
 * a write another writer landed meanwhile keeps every field the patch doesn't name.
 * For a single-field toggle whose caller would otherwise send its cached snapshot.
 */
export function saveSettingsPatch(patch: SettingsPatch): Promise<AppSettings> {
  return serializedRecentRepoWrite(async () => {
    const settings = await readSettings();
    const committed = { ...settings, ...patch };
    await saveSettings(committed);
    return committedSnapshot(committed, settings);
  });
}
