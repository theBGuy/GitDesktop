import {
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  CheckCircleIcon,
  CircleDashedIcon,
  KanbanIcon,
} from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ForgeUserAvatar } from "@/components/forge-user-avatar";
import { RelativeTime } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import { SessionExpiryNotice } from "@/features/accounts/SessionExpiryNotice";
import { ConversationFilterPopover } from "@/features/conversations/ConversationFilterPopover";
import {
  ConversationListPanel,
  DegradedListNotice,
} from "@/features/conversations/ConversationListPanel";
import { ConversationPresetSwitcher } from "@/features/conversations/ConversationPresetSwitcher";
import { PAGE_SIZE } from "@/features/conversations/LoadMoreRow";
import { RepoLensSwitcher } from "@/features/conversations/RepoLensSwitcher";
import {
  DEGRADED_ACTION_CLASS,
  isPermanentListError,
  parkedUnlessPermanent,
} from "@/features/conversations/remote-section-state";
import { useCollapsedSections } from "@/features/conversations/useCollapsedSections";
import { useLoadMoreGuard } from "@/features/conversations/useLoadMoreGuard";
import { useLocalRemoteFilter } from "@/features/conversations/useLocalRemoteFilter";
import {
  openAlignNumber,
  rereadAfterAlign,
  useOpenAlignRead,
  useOwedAlignReveal,
  useOwedAlignScroll,
} from "@/features/conversations/useOpenAlign";
import {
  gitlabAxisCap,
  useRemoteListFilter,
} from "@/features/conversations/useRemoteListFilter";
import { useScopeProbeReason } from "@/features/conversations/useScopeProbeReason";
import { presentError } from "@/lib/error-summary";
import type { IssueStateFilter } from "@/lib/git/api";
import {
  forgeFeatureReady,
  forgeProbeReason,
  forgeProbeState,
  issueDetailsOptions,
  repoKeys,
  useForgeStatus,
  useHoverPrefetch,
  useIssueListPage,
  usePrefetchIssue,
  useRemotes,
} from "@/lib/git/queries";
import {
  type ForgeProvider,
  listPageRows,
  remoteListFilterKey,
  savedProvider,
  shownProvider,
  shownProviderLabel,
  UNKNOWN_HOST,
} from "@/lib/git/types";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { reloadLocalIssues } from "@/lib/issues/local";
import { localIssueKey, useLocalIssues } from "@/lib/issues/queries";
import { extractJiraKeys } from "@/lib/jira/keys";
import {
  inJiraState,
  jiraIssueDetailOptions,
  jiraIssuesKey,
  jiraIssuesOptions,
  useJiraIssues,
  useJiraLink,
  useJiraPermissions,
} from "@/lib/jira/queries";
import { formatStoryPoints, type JiraIssueInfo } from "@/lib/jira/types";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { openExternalUrl } from "@/lib/open-external-url";
import {
  localStateMatches,
  remoteStateMatches,
} from "@/lib/remote-state-filter";
import {
  useLensState,
  useRemoteSlug,
  useSetRepoLens,
} from "@/lib/repo-lens/queries";
import { useSettings } from "@/lib/settings/queries";
import { useListFilter } from "@/lib/stores/list-filters";
import { type SelectedIssue, useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { parseableDate } from "@/lib/time";
import { isUnread } from "@/lib/unread-store";
import { cn } from "@/lib/utils";
import { CreateIssueDialog } from "./CreateIssueDialog";
import { CreateJiraIssueDialog } from "./CreateJiraIssueDialog";
import { CreateLocalIssueDialog } from "./CreateLocalIssueDialog";
import { RepoJiraDialog } from "./RepoJiraDialog";

/** Where the "New" menu's forge item creates the issue. An unrecognized or
 *  absent provider routes through gh, so GitHub is the fallback (mirrors
 *  `providerLabel`). */
const NEW_ISSUE_LABEL: Record<ForgeProvider, string> = {
  github: "Issue on GitHub…",
  gitlab: "Issue on GitLab…",
  bitbucket: "Issue on Bitbucket…",
};

/** Names only the forges whose issues this app reads and creates: Bitbucket's
 *  tracker is retired, and Jira has its own New item. */
const NO_REMOTE_ISSUE_REASON =
  "Add a GitHub or GitLab remote to open an issue here.";

/** Bitbucket has retired its native issue tracker (deleted platform-wide
 *  2026-08-20); issues moved to Jira. When the repo has no Jira link yet, invite
 *  the user to link one — that's the only issue story for a Bitbucket repo. */
function BitbucketLinkJiraCta({ onLink }: { onLink: () => void }) {
  return (
    <div className="space-y-2.5 px-3 py-4 text-xs text-muted-foreground">
      <p>
        Bitbucket has retired its native issue tracker — link a Jira project to
        browse its issues here.
      </p>
      <Button size="sm" className="cursor-pointer" onClick={onLink}>
        <KanbanIcon data-icon="inline-start" />
        Link your Jira project
      </Button>
    </div>
  );
}

/** The Jira status chip: category picks the open/closed icon+token, the REAL
 *  status name is the text (meaning is never color-only). */
function JiraStatusChip({ issue }: { issue: JiraIssueInfo }) {
  const done = issue.statusCategory === "done";
  const Icon = done ? CheckCircleIcon : CircleDashedIcon;
  return (
    <span className="inline-flex w-fit items-center gap-1 whitespace-nowrap border px-1 py-px text-[10px] text-muted-foreground">
      <Icon
        className={`size-3 shrink-0 ${done ? "text-merged" : "text-success"}`}
      />
      {issue.statusName}
    </span>
  );
}

export function IssuesPanel({
  repoPath,
  detailKey,
}: {
  repoPath: string;
  /** The detail pane's item key; see ConversationListPanel's `detailKey`. */
  detailKey?: string | null;
}) {
  const gh = useForgeStatus(repoPath);
  const provider = gh.data?.provider;
  const isGitLab = provider === "gitlab";
  const isBitbucket = provider === "bitbucket";
  // Copy names the saved provider until the probe answers; gates keep the raw probe.
  const settings = useSettings();
  const shown = shownProvider(
    gh.data,
    savedProvider(settings.data?.recentRepos, repoPath),
  );
  const hostName = shownProviderLabel(shown);
  // The origin|upstream lens (GitHub forks only) scopes ONLY the remote section
  // below — local + Jira issues are lens-independent. It decides which repo feeds
  // `remotes`, not how rows are partitioned.
  const {
    lens,
    gate: lensGate,
    settled: lensSettled,
    storedLens,
    storedLensKnown,
    storedLensPending,
  } = useLensState(repoPath);
  const setLens = useSetRepoLens(repoPath);
  const upstreamSlug = useRemoteSlug(repoPath, "upstream", lens === "upstream");
  const providerName = hostName ?? UNKNOWN_HOST;
  // When browsing the parent, the remote section header names the parent slug.
  const remoteLabel =
    lens === "upstream" ? (upstreamSlug ?? "Upstream") : (hostName ?? "Remote");
  // Issue *reads* are provider-neutral (the panel-level `issues` flag); issue
  // *creation* follows its own per-action write flag — ready GitHub AND GitLab
  // repos both offer the create dialog (which hides GitHub-only fields per
  // provider), while a not-ready repo gets a disabled item with the reason.
  const ghReady = forgeFeatureReady(gh.data, "issues");
  const canCreateGh = forgeFeatureReady(gh.data, "issueCreate");
  // The provider's own capability, read separately from `forgeFeatureReady` so a
  // not-yet-connected repo never gets told its PROVIDER lacks assignee filtering.
  const implemented = gh.data?.implemented;
  const canFilterMine = forgeFeatureReady(gh.data, "listFilterMine");
  const probe = forgeProbeState(gh);
  const scopeProbeReason = useScopeProbeReason(repoPath);
  const canFilterAuthor = forgeFeatureReady(gh.data, "listFilterAuthor");
  // Borrowed from the label-editing flag: a provider with no issue labels has
  // nothing for the forge to filter by — the pick runs client-side there.
  const canFilterLabel = forgeFeatureReady(gh.data, "issueLabels");
  // The tab and the depth are the repository tab's list state, kept in its place.
  const stateFilter = useUiStore((s) => s.listFilters.issueState);
  // How many remote issues to load; "Load more" bumps it. A state-tab pick resets it.
  const [requestedLimit, setLimit] = useListFilter(repoPath, "issueLimit");
  const setIssueListState = useUiStore((s) => s.setIssueListState);
  const noteUserInteraction = useUiStore((s) => s.noteUserInteraction);
  const onIssuesTab = useUiStore((s) => s.repoTab) === "issues";
  // Issues carry the assignee axis only — no reviewers, no teams, no grouping.
  const listFilter = useRemoteListFilter({
    repoPath,
    feature: "issues",
    lens,
    canFilterMine,
    canFilterTeam: false,
    canFilterAuthor,
    canFilterLabel,
    canGroupByReview: false,
    tabActive: onIssuesTab,
  });
  // A failed "Load more" rolls the list back to the rows it had; `limit` is
  // the guarded one, so every reader below keys on what the list really shows.
  const more = useLoadMoreGuard({
    identity: `${repoPath}\n${lens}\n${stateFilter}\n${remoteListFilterKey(listFilter.filter)}`,
    limit: requestedLimit,
    setLimit,
  });
  const limit = more.limit;
  // `scopeReady` in the gate: a repo with a stored filter would otherwise fetch
  // once unfiltered and again filtered, flashing rows the scope excludes. The wait
  // is covered by the same skeletons a cold load already shows (a held query reports
  // `isPending`, which is what `listPending` below renders).
  // Here it reduces to "the prefs have been read": the gate's other leg waits on a
  // saved TEAM choice to validate, and this panel passes `canFilterTeam: false`, so
  // its chosen-teams list is always empty and that leg is always satisfied. The
  // shared gate is used anyway rather than the narrower one, so the panels can't
  // drift if issues ever gain an axis that needs validating.
  const issueList = useIssueListPage(
    repoPath,
    ghReady && listFilter.scopeReady,
    stateFilter,
    limit,
    lens,
    listFilter.filter,
  );
  const loadMore = more.observe(issueList);
  // Every row read below takes this one extraction, so the rows and the option
  // source see the cached page's own `rows` reference.
  const issueRows = listPageRows(issueList.data);
  // Only a settled read may claim the horizon: a placeholder carries another
  // tab's or limit's flag.
  const capped =
    issueList.data?.capped === true && !issueList.isPlaceholderData;
  // Only a remotes read that answered empty: pending or failed keeps today's copy.
  const remotes = useRemotes(repoPath);
  const noRemote = remotes.data !== undefined && remotes.data.length === 0;
  // A fork (issues off by default on GitHub) surfaces a typed error here. It's a
  // permanent repo condition, not a transient fetch failure, so the section shows
  // an informative notice with no Retry — and issue creation is offered as
  // disabled-with-reason rather than a call that can only ever fail.
  const issuesDisabled =
    issueList.isError &&
    isAppError(issueList.error) &&
    issueList.error.kind === "issuesDisabled";
  // Creation is possible only when the forge allows it AND the repo hasn't turned
  // issues off, and only with a remote — gates every path that opens the GitHub
  // create dialog.
  const canOpenGhCreate = canCreateGh && !issuesDisabled && !noRemote;
  const ghCreateReason = (() => {
    switch (true) {
      case canOpenGhCreate:
        return undefined;
      // Ahead of the probe: a repository with no remote never has a forge.
      case noRemote:
        return NO_REMOTE_ISSUE_REASON;
      case probe !== null:
        return forgeProbeReason(probe, "open an issue");
      case isBitbucket:
        return "Bitbucket has retired its native issue tracker — link a Jira project to track issues.";
      case isGitLab && Boolean(gh.data?.installed):
        return "Sign in to GitLab (glab auth login) to open issues here.";
      case isGitLab:
        return "Install the GitLab CLI (glab) to open issues here.";
      case issuesDisabled:
        return "Issues are disabled on this repository — enable them in the repository settings on GitHub.";
      default:
        return "Connect this repository to GitHub to open an issue.";
    }
  })();
  const selectedIssue = useUiStore((s) => s.selectedIssue);
  const selectIssue = useUiStore((s) => s.selectIssue);
  const prefetchIssue = usePrefetchIssue(repoPath, lens);
  const hoverPrefetch = useHoverPrefetch();
  const filterRef = useRef<HTMLInputElement>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createLocalOpen, setCreateLocalOpen] = useState(false);
  const [createJiraOpen, setCreateJiraOpen] = useState(false);
  const [jiraOpen, setJiraOpen] = useState(false);
  const localIssues = useLocalIssues(repoPath);
  // A linked Jira project is a third issue source, independent of the git host.
  const jiraLink = useJiraLink(repoPath);
  const link = jiraLink.data ?? null;
  const jiraIssues = useJiraIssues(repoPath, link, stateFilter);
  // Per-project write permissions gate the Jira "New" option: present only when
  // linked AND the user can create issues (a failed probe → `?? false` → absent).
  const jiraPerms = useJiraPermissions(repoPath, link);
  const canCreateJira = !!link && (jiraPerms.data?.createIssues ?? false);
  const pendingIssueDraft = useUiStore((s) => s.pendingIssueDraft);
  const setPendingIssueDraft = useUiStore((s) => s.setPendingIssueDraft);
  const pendingCreate = useUiStore((s) => s.pendingCreate);
  const clearPendingCreate = useUiStore((s) => s.clearPendingCreate);
  const [issueDraft, setIssueDraft] = useState<
    { title: string; body: string; labels?: string[] } | undefined
  >();

  // CANCEL before invalidate: a read already in flight would otherwise resolve
  // afterwards and stamp itself fresh, erasing the invalidation. The Jira pass is
  // unconditional — a no-op on a repo with no linked project.
  const queryClient = useQueryClient();
  function refreshIssueList() {
    for (const queryKey of [
      repoKeys.issueList(repoPath),
      jiraIssuesKey(repoPath),
    ])
      void queryClient
        .cancelQueries({ queryKey })
        .then(() => queryClient.invalidateQueries({ queryKey }))
        .catch(() => {
          // Best-effort, like the local arm below: an invalidate's refetch can
          // settle as a rejection, which would otherwise surface as an
          // unhandled rejection rather than a stale list.
        });
    // The local records ride along — the control speaks for the whole list —
    // but reload FIRST: the MCP writes that store file from another process and
    // tauri-plugin-store serves its in-memory copy, so a bare invalidate
    // refetches the stale snapshot (the pair App.tsx's focus sweep makes).
    const localKey = localIssueKey(repoPath);
    void reloadLocalIssues()
      .then(() => queryClient.cancelQueries({ queryKey: localKey }))
      .then(() => queryClient.invalidateQueries({ queryKey: localKey }))
      .catch(() => {
        // Best-effort: a failed reload leaves the last known records.
      });
  }
  // The local arm contributes nothing here: a store reload has no `isFetching`
  // to read (same as the PR twin).
  const refreshing = issueList.isFetching || jiraIssues.isFetching;

  // Land on the tab that lists an issue opened from outside the list: the tab is
  // list state such an open doesn't set, so a closed issue can arrive selected on
  // a tab that never lists it. One-shot, retired as soon as it's answered.
  const pendingIssueAlign = useUiStore((s) => s.pendingIssueAlign);
  const settleIssueAlign = useUiStore((s) => s.settleIssueAlign);
  const {
    number: alignRemoteNumber,
    answered: alignDetailsAnswered,
    state: alignRemoteState,
  } = useOpenAlignRead({
    pending: pendingIssueAlign,
    onTab: onIssuesTab,
    forgeReady: ghReady,
    lensSettled,
    selected: selectedIssue,
    repoPath,
    lens,
    details: issueDetailsOptions,
  });
  const owedScroll = useOwedAlignScroll({
    repoPath,
    lens,
    pending: pendingIssueAlign,
    selected: selectedIssue,
  });
  // The user's own pick: bump FIRST, as the Pulls panel does, so a settling
  // continuation can't re-arm the align against the tab just chosen;
  // `setIssueListState` retires a pending align in the same set. Any press here,
  // the active tab's included, also gives up a scroll still owed: the user has
  // taken the list over, and another tab's page can predate the re-read the
  // settle requested.
  const onUserStateFilter = (s: IssueStateFilter) => {
    noteUserInteraction();
    setIssueListState(repoPath, s);
    owedScroll.drop();
  };
  // The store settles against the repository and issue this render holds, and the
  // panel acts only on a settle the store took. A remote or Jira settle re-reads
  // the landing tab's list once when the tab moved (a page younger than its stale
  // time can predate the state change) or when the loaded page, not the drawn
  // rows, lacks the row under the landing state. A re-read also marks the other
  // pages stale unread: the page the issue left can still list it.
  const settleAlign = useEffectEvent((target: IssueStateFilter) => {
    if (!selectedIssue) return;
    const result = settleIssueAlign(
      { repoPath, issue: selectedIssue },
      { tab: target },
    );
    if (!result.acted) return;
    owedScroll.owe(`${selectedIssue.kind}:${selectedIssue.id}`);
    const remotePageHoldsRow =
      alignRemoteNumber !== null &&
      !issueList.isPlaceholderData &&
      (issueRows?.some(
        (i) =>
          i.number === alignRemoteNumber && remoteStateMatches(i.state, target),
      ) ??
        false);
    const jiraPageHoldsRow =
      jiraIssues.isSuccess &&
      jiraIssues.data.some(
        (i) =>
          i.key === selectedIssue.id && inJiraState(i.statusCategory, target),
      );
    const needReread = (
      {
        remote: result.moved || !remotePageHoldsRow,
        jira: result.moved || !jiraPageHoldsRow,
        local: false,
      } satisfies Record<SelectedIssue["kind"], boolean>
    )[selectedIssue.kind];
    if (needReread) {
      owedScroll.awaitReread();
      if (selectedIssue.kind === "remote") {
        rereadAfterAlign(
          queryClient,
          { queryKey: [...repoKeys.issueList(repoPath), lens] },
          "none",
        );
        rereadAfterAlign(queryClient, {
          queryKey: [...repoKeys.issueList(repoPath), lens, target],
        });
      } else if (selectedIssue.kind === "jira") {
        rereadAfterAlign(
          queryClient,
          { queryKey: jiraIssuesKey(repoPath) },
          "none",
        );
        rereadAfterAlign(queryClient, {
          queryKey: jiraIssuesOptions(repoPath, link, target).queryKey,
        });
      }
    }
  });
  /** Retires the align without moving the tab, under the same checks as a settle. */
  const disarmAlign = useEffectEvent(() => {
    if (selectedIssue)
      settleIssueAlign({ repoPath, issue: selectedIssue }, null);
  });
  useEffect(() => {
    if (alignRemoteNumber === null || !alignDetailsAnswered) return;
    settleAlign(
      remoteStateMatches(alignRemoteState ?? "", "open") ? "open" : "closed",
    );
  }, [alignRemoteNumber, alignDetailsAnswered, alignRemoteState]);
  const selectedLocalIssue =
    selectedIssue?.kind === "local"
      ? localIssues.data?.find((i) => i.id === selectedIssue.id)
      : undefined;
  useEffect(() => {
    if (!pendingIssueAlign || selectedIssue?.kind !== "local") return;
    // The records are served while refetching, so a status changed since that
    // snapshot would be consumed as final; a failure keeps the align armed.
    if (!localIssues.isSuccess || localIssues.isFetching) return;
    // No tab can show a record that is gone.
    if (!selectedLocalIssue) {
      disarmAlign();
      return;
    }
    settleAlign(
      localStateMatches(selectedLocalIssue.status, "open") ? "open" : "closed",
    );
  }, [
    pendingIssueAlign,
    selectedIssue,
    localIssues.isSuccess,
    localIssues.isFetching,
    selectedLocalIssue,
  ]);
  // A Jira issue's state comes from its detail, read with `staleTime: 0`, which
  // re-reads a cached state instead of settling on it; only the linked
  // project's keys are listed, compared whole because the key scan allows an
  // underscore before the match. The tab term guards a cached success a
  // disabled read reports.
  const jiraArmedKey =
    pendingIssueAlign && selectedIssue?.kind === "jira"
      ? selectedIssue.id
      : null;
  const jiraListable =
    jiraArmedKey !== null &&
    link !== null &&
    extractJiraKeys(jiraArmedKey, link.projectKey)[0] ===
      jiraArmedKey.toUpperCase();
  const jiraAlignRead = useQuery({
    ...jiraIssueDetailOptions(repoPath, link?.siteHost ?? "", jiraArmedKey),
    enabled: onIssuesTab && jiraListable,
    staleTime: 0,
  });
  const jiraAnswerKey = jiraAlignRead.data?.key;
  useEffect(() => {
    if (jiraArmedKey === null) return;
    // Pending or unread: which project is linked isn't known, so the align stays armed.
    if (jiraLink.data === undefined) return;
    if (!jiraListable) {
      disarmAlign();
      return;
    }
    if (!onIssuesTab) return;
    // A failed read keeps the align armed, as the remote arm does.
    if (
      !jiraAlignRead.isSuccess ||
      jiraAlignRead.isFetching ||
      jiraAlignRead.isPaused
    )
      return;
    // An answer under another key (an issue Jira moved) is not the armed issue,
    // so it picks no tab.
    if (jiraAnswerKey?.toUpperCase() !== jiraArmedKey.toUpperCase()) {
      disarmAlign();
      return;
    }
    settleAlign(
      inJiraState(jiraAlignRead.data.statusCategory, "closed")
        ? "closed"
        : "open",
    );
  }, [
    jiraArmedKey,
    jiraLink.data,
    jiraListable,
    onIssuesTab,
    jiraAlignRead.isSuccess,
    jiraAlignRead.isFetching,
    jiraAlignRead.isPaused,
    jiraAnswerKey,
    jiraAlignRead.data?.statusCategory,
  ]);
  // A remote id no read can be issued for retires its align at once.
  useEffect(() => {
    if (
      pendingIssueAlign &&
      selectedIssue?.kind === "remote" &&
      openAlignNumber(selectedIssue.id) === null
    )
      disarmAlign();
  }, [pendingIssueAlign, selectedIssue]);

  useHotkeyAction("focus-filter", () => filterRef.current?.focus());
  // Tab-gated like the scope actions below: both panels stay mounted under
  // <Activity>, so an ungated registration would refresh this list from Pull
  // Requests.
  useHotkeyAction("refresh-issue-list", () => refreshIssueList(), onIssuesTab);
  useHotkeyAction("create-issue", () => setCreateOpen(true), canOpenGhCreate);
  useHotkeyAction(
    "create-jira-issue",
    () => setCreateJiraOpen(true),
    canCreateJira,
  );
  useHotkeyAction("link-jira-project", () => setJiraOpen(true));
  // Each scope action mirrors its toolbar segment's availability, and adds the
  // tab (`onIssuesTab`, hoisted above): both panels stay mounted under <Activity>,
  // so an ungated registration would rewrite this repo's issue filter from the
  // Pull Requests tab unseen.
  useHotkeyAction(
    "issue-preset-all",
    () => listFilter.setPreset("all"),
    onIssuesTab && canFilterMine && listFilter.prefsReady,
  );
  useHotkeyAction(
    "issue-preset-mine",
    () => listFilter.setPreset("mine"),
    onIssuesTab && canFilterMine && listFilter.prefsReady,
  );

  // "Reference in new issue" / "Duplicate issue" seeds + opens the create dialog.
  // Re-check the gate (like the PR panel): the seeder's own gate can lag this
  // panel's — never open a create dialog that can't submit.
  useEffect(() => {
    if (pendingIssueDraft) {
      if (canOpenGhCreate) {
        setIssueDraft(pendingIssueDraft);
        setCreateOpen(true);
      }
      setPendingIssueDraft(null);
    }
  }, [pendingIssueDraft, setPendingIssueDraft, canOpenGhCreate]);

  // Opened from the command palette / New menu via requestCreate (works from any
  // tab — RepositoryView switches here first, then this fires).
  useEffect(() => {
    if (pendingCreate === "issue") {
      if (canOpenGhCreate) setCreateOpen(true);
      clearPendingCreate();
    } else if (pendingCreate === "local-issue") {
      setCreateLocalOpen(true);
      clearPendingCreate();
    } else if (pendingCreate === "jira-issue") {
      // Re-check the gate: RepositoryView's fallback fired from another tab, so
      // its snapshot of the permission can lag this panel's — never open a
      // create dialog that can't submit (mirrors the canCreateGh guard above).
      if (canCreateJira) setCreateJiraOpen(true);
      clearPendingCreate();
    }
  }, [pendingCreate, clearPendingCreate, canOpenGhCreate, canCreateJira]);

  const {
    filterText,
    setFilterText,
    showArchived,
    toggleArchived,
    authors,
    labels,
    stateLocal,
    stateRemote: issues,
    visibleLocal,
    archivedLocalCount,
    visibleRemote: visible,
    authorCount,
    labelCount,
  } = useLocalRemoteFilter({
    feature: "issues",
    repoPath,
    locals: localIssues.data ?? [],
    remotes: issueRows ?? [],
    stateFilter,
    remotesArePlaceholder: issueList.isPlaceholderData,
    authorFilter: listFilter.authorFilter,
    labelFilter: listFilter.labelFilter,
    mineActive: listFilter.mineActive,
    labelsServerSide: listFilter.labelsServerSide,
    // `useIssueList`'s key up to the state axis: every cached page for this lens
    // and state feeds the author/label options and counts, whatever limit or
    // filter produced it, so they don't collapse to the active filter.
    optionSourcePrefix: [...repoKeys.issueList(repoPath), lens, stateFilter],
  });

  // Jira issues aren't part of the local/remote filter hook (their author/label
  // vocabulary is Jira's, not the repo host's); apply just the free-text search
  // so the shared search box narrows them too. An author, label or assignee
  // selection has no Jira analogue, so it excludes the whole section (matching
  // how it excludes locals).
  const jiraQuery = filterText.trim().toLowerCase();
  const visibleJira =
    listFilter.authorFilter.size > 0 ||
    listFilter.labelFilter.size > 0 ||
    listFilter.assignedToMe
      ? []
      : (jiraIssues.data ?? []).filter(
          (i) =>
            !jiraQuery ||
            i.key.toLowerCase().includes(jiraQuery) ||
            i.summary.toLowerCase().includes(jiraQuery),
        );

  const { localCollapsed, remoteCollapsed, toggleLocal, toggleRemote } =
    useCollapsedSections("issues");

  // Arrow keys walk the visible rows: local → remote → jira, matching the render
  // order (navTargets is flattened for the shared keyboard-nav helper). A
  // collapsed section's rows leave the registry (its body is unmounted), so an
  // arrow key can never land on an invisible row. The Jira section isn't
  // collapsible, so it always contributes.
  const navTargets = [
    ...(localCollapsed
      ? []
      : visibleLocal.map((i) => ({ kind: "local" as const, id: i.id }))),
    ...(remoteCollapsed
      ? []
      : visible.map((i) => ({
          kind: "remote" as const,
          id: String(i.number),
        }))),
    ...visibleJira.map((i) => ({ kind: "jira" as const, id: i.key })),
  ];

  // The owed row is drawn once `navTargets` holds it (filtered out, collapsed or
  // past the loaded page, it never is); a remote row counts only off a
  // placeholder page, which holds another query's rows. The remote or Jira list
  // settles only at rest, since a cache write re-dates a page while a read is in
  // flight or parked, and after a requested re-read only on a page or error dated
  // after the request, which covers the gap before that read starts. A Jira row
  // the list holds also waits for the remote list's first page for this tab,
  // which lands above it.
  const selectedRowKey = selectedIssue
    ? `${selectedIssue.kind}:${selectedIssue.id}`
    : null;
  // A ready forge's read waits on its filter prefs, so it holds while they are
  // unread. With them in, a paused read, or one that never starts, is not
  // fetching and holds nothing; a collapsed section's page lands in no rows.
  const remoteFirstLoad =
    !remoteCollapsed &&
    (issueList.isLoading ||
      (issueList.isPlaceholderData && issueList.isFetching) ||
      (ghReady && !listFilter.scopeReady));
  const owedRowHeld =
    owedScroll.row !== null &&
    navTargets.some((t) => `${t.kind}:${t.id}` === owedScroll.row);
  const alignScrollDrawn =
    owedRowHeld &&
    (selectedIssue?.kind !== "remote" || !issueList.isPlaceholderData) &&
    (selectedIssue?.kind !== "jira" || !remoteFirstLoad);
  const listAtRest = (read: {
    isFetching: boolean;
    isPaused: boolean;
    isError: boolean;
    isSuccess: boolean;
    isPlaceholderData: boolean;
    errorUpdatedAt: number;
    dataUpdatedAt: number;
  }) =>
    !read.isFetching &&
    !read.isPaused &&
    ((read.isError && owedScroll.answeredSince(read.errorUpdatedAt)) ||
      (read.isSuccess &&
        !read.isPlaceholderData &&
        owedScroll.answeredSince(read.dataUpdatedAt)));
  // With no link the Jira section is gone, so nothing holds the scroll.
  const alignScrollSettled = selectedIssue
    ? (
        {
          remote: listAtRest(issueList),
          jira:
            (link === null || listAtRest(jiraIssues)) &&
            (!owedRowHeld || !remoteFirstLoad),
          local: true,
        } satisfies Record<SelectedIssue["kind"], boolean>
      )[selectedIssue.kind]
    : true;
  const panelRef = useRef<HTMLDivElement>(null);
  useOwedAlignReveal(owedScroll, {
    root: panelRef,
    selectedRowKey,
    drawn: alignScrollDrawn,
    settled: alignScrollSettled,
  });

  // The stored lens or scope still decides the remote section's page.
  const remotePageUndecided = storedLensPending || !listFilter.scopeReady;
  const scrollFilter = {
    // Stored choices only: the forge status gates the effective ones, so one that
    // settles late would move the list with no action of the user's.
    key: [
      storedLensKnown ? storedLens : null,
      listFilter.prefsReady ? listFilter.savedPicksKey : null,
      JSON.stringify([
        stateFilter,
        filterText.trim().toLowerCase(),
        [...listFilter.authorFilter],
        [...listFilter.labelFilter],
      ]),
    ],
    // Rows kept while a grown page loads answer this same filter.
    drawn:
      remoteCollapsed ||
      !ghReady ||
      parkedUnlessPermanent(issueList) ||
      loadMore.growing ||
      !issueList.isPlaceholderData,
    // No target while about to move: a remote row among another filter's rows, a
    // Jira row while the remote page above it is still to land.
    row:
      (selectedIssue?.kind === "remote" &&
        (remotePageUndecided ||
          (issueList.isPlaceholderData && !loadMore.growing))) ||
      (selectedIssue?.kind === "jira" &&
        !remoteCollapsed &&
        (remotePageUndecided || remoteFirstLoad || gh.isPending))
        ? null
        : selectedRowKey,
  };

  const onListKeyDown = listKeyboardNav({
    items: navTargets,
    activeIndex: navTargets.findIndex(
      (t) => t.kind === selectedIssue?.kind && t.id === selectedIssue.id,
    ),
    onActivate: (target) => selectIssue(target),
    rowKey: (target) => `${target.kind}:${target.id}`,
  });

  const RowIcon = stateFilter === "open" ? CircleDashedIcon : CheckCircleIcon;

  // Held "Mine" rows say which reason holds them: no status yet
  // (`forgeProbeReason`), the provider can't express the axis, or this repo isn't
  // connected yet.
  const mineReason = (() => {
    if (canFilterMine) return null;
    if (probe !== null) return forgeProbeReason(probe, "filter by assignee");
    if (implemented && !implemented.listFilterMine)
      return `${providerName} issues have no assignees to filter by`;
    return `Connect this repository to ${providerName} to filter by assignee`;
  })();
  // Same shape as mineReason above, and the order matters: the provider claim is
  // only made where `implemented` actually refutes the axis, so a status that
  // hasn't answered takes `forgeProbeReason`, and a provider that DOES support
  // authors but isn't connected yet takes the connect line. Left null, the rows
  // would stay live while the axis was dropped from the query, and a pick would
  // silently empty the local section under a zero badge.
  const authorReason = (() => {
    if (canFilterAuthor) return null;
    if (probe !== null) return forgeProbeReason(probe, "filter by author");
    if (implemented && !implemented.listFilterAuthor)
      return `${providerName} can't filter issues by author here`;
    return `Connect this repository to ${providerName} to filter by author`;
  })();
  const axisCap = isGitLab ? gitlabAxisCap(providerName) : undefined;

  // The Bitbucket remote (host) section never has issues — its tracker is
  // retired. Unlinked, it invites linking a Jira project; linked, the Jira
  // section below IS the content, so the host section collapses to a one-line
  // pointer rather than the ForgeNotReady connection ladder. Non-BB repos never
  // see a Jira CTA here (quiet promotion — dialog via menu/palette).
  const bitbucketNotReadySlot = isBitbucket ? (
    <>
      <DegradedListNotice
        noun="this repository's Jira link"
        degraded={isUnread(jiraLink)}
        message="Couldn't load this repository's Jira link."
        onRetry={() => void jiraLink.refetch()}
        className="py-2"
      />
      {link ? (
        <p className="px-3 py-2 text-[11px] text-muted-foreground">
          Issues for this repository live in Jira, below.
        </p>
      ) : (
        jiraLink.data === null && (
          <BitbucketLinkJiraCta onLink={() => setJiraOpen(true)} />
        )
      )}
    </>
  ) : undefined;

  return (
    <div ref={panelRef} className="flex min-h-0 flex-1 flex-col">
      <SessionExpiryNotice repoPath={repoPath} />
      <ConversationListPanel
        repoPath={repoPath}
        detailKey={detailKey}
        scrollArrival={owedScroll.arrival}
        scrollFilter={scrollFilter}
        feature="issues"
        remoteLabel={remoteLabel}
        stateFilter={stateFilter}
        onStateFilter={onUserStateFilter}
        presetControl={
          <ConversationPresetSwitcher
            feature="issues"
            preset={listFilter.preset}
            storedPreset={listFilter.storedPreset}
            onPreset={listFilter.setPreset}
            canFilterMine={canFilterMine}
            canGroupByReview={false}
            disabledReason={listFilter.prefsReason}
            probeReason={scopeProbeReason}
          />
        }
        lensControl={<RepoLensSwitcher repoPath={repoPath} />}
        newMenu={{
          ghLabel:
            shown === undefined || noRemote
              ? "Remote issue…"
              : NEW_ISSUE_LABEL[shown ?? "github"],
          // Issues disabled on the repo (a fork's default) also blocks creation, even
          // when the forge is otherwise ready — gate it with the reason so "New" isn't
          // a button that can only fail.
          ghDisabled: !canOpenGhCreate,
          ghReason: ghCreateReason,
          onGh: () => setCreateOpen(true),
          localLabel: "Local issue…",
          onLocal: () => setCreateLocalOpen(true),
          jiraLabel: canCreateJira
            ? `Jira issue in ${link?.projectKey}…`
            : undefined,
          onJira: canCreateJira ? () => setCreateJiraOpen(true) : undefined,
        }}
        filterSlot={
          <ConversationFilterPopover
            authors={authors}
            labels={labels}
            authorFilter={listFilter.authorFilter}
            labelFilter={listFilter.labelFilter}
            toggle={listFilter.toggleValue}
            activeFilterCount={listFilter.activeFilterCount}
            authorCount={authorCount}
            labelCount={labelCount}
            authorReason={authorReason}
            axisCap={axisCap}
            disabledReason={listFilter.prefsReason}
            mine={{
              label: "Mine",
              disabledReason: mineReason,
              rows: [
                {
                  key: "assigned",
                  label: "Assigned to me",
                  checked: listFilter.assignedToMe,
                  onToggle: listFilter.setAssignedToMe,
                },
              ],
            }}
          />
        }
        toolbarActions={
          // Never `disabled` and never gated on `isFetching`: cancel-then-
          // invalidate is idempotent against a read in flight, so a guard would
          // only swallow presses. The spin plus `aria-busy` carry the state, and
          // both arms feed it — on a host with no issue tracker (Bitbucket) the
          // Jira list is the only read that feeds the spin.
          <Button
            variant="outline"
            size="icon-sm"
            aria-label="Refresh issues"
            title="Refresh issues"
            aria-busy={refreshing}
            onClick={refreshIssueList}
          >
            <ArrowClockwiseIcon className={cn(refreshing && "animate-spin")} />
          </Button>
        }
        filterRef={filterRef}
        filterText={filterText}
        onFilterText={setFilterText}
        onListKeyDown={onListKeyDown}
        localRead={localIssues}
        stateLocal={stateLocal}
        visibleLocal={visibleLocal}
        localKey={(issue) => issue.id}
        isLocalActive={(issue) =>
          selectedIssue?.kind === "local" && selectedIssue.id === issue.id
        }
        onSelectLocal={(issue) => selectIssue({ kind: "local", id: issue.id })}
        renderLocalRow={(issue) => (
          <>
            <p className="flex items-center gap-1.5 text-xs font-medium">
              <RowIcon className="size-3 shrink-0 text-muted-foreground" />
              <span className="truncate" title={issue.title}>
                {issue.title}
              </span>
            </p>
            <p className="mt-0.5 truncate pl-4 text-[11px] text-muted-foreground">
              local · <RelativeTime date={issue.createdAt} />
              {issue.archived ? " · archived" : ""}
            </p>
          </>
        )}
        archivedLocalCount={archivedLocalCount}
        showArchived={showArchived}
        onToggleArchived={toggleArchived}
        localCollapsed={localCollapsed}
        remoteCollapsed={remoteCollapsed}
        onToggleLocal={toggleLocal}
        onToggleRemote={toggleRemote}
        ghPending={gh.isPending}
        ghProbeFailed={gh.errorUpdateCount > 0}
        ghReady={ghReady}
        scrollTab="issues"
        remoteProbeAnswered={gh.data !== undefined}
        remoteNotReadySlot={bitbucketNotReadySlot}
        listPending={issueList.isPending}
        remoteError={issueList.isError}
        remoteErrorSettled={isPermanentListError(issueList.error)}
        remoteErrorSlot={
          issuesDisabled ? (
            <div className="space-y-1 px-3 py-4 text-xs text-muted-foreground">
              <p>Issues are disabled on this repository.</p>
              <p className="text-[11px]">
                Forks start with issues turned off — enable them in the
                repository settings on GitHub.
              </p>
              {/* This disabled state only ever renders for the origin (fork) lens by
                construction; when the repo is a GitHub fork, offer browsing the
                parent's issues instead of a dead end. */}
              {lensGate && lens === "origin" && (
                <div className="space-y-1.5 pt-1.5">
                  <p className="text-[11px]">
                    Your fork has issues disabled — switch to Upstream to browse
                    the parent repository's issues.
                  </p>
                  <Button
                    variant="outline"
                    size="sm"
                    className="cursor-pointer"
                    onClick={() => setLens("upstream")}
                  >
                    Switch to upstream
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2 px-3 py-4 text-xs text-muted-foreground">
              <p>Couldn't load issues.</p>
              {/* The filter refusals this panel can provoke — a fan-out too wide
                  for the provider, a rejected author/label term, an advanced search
                  the host doesn't offer — are PERMANENT, and each already carries
                  the sentence that says how to get out of it. Retry is withheld
                  from the ones typed as permanent and stays for the rest, which
                  can't tell a refusal from a transient failure. */}
              {issueList.error != null && (
                <p className="text-[11px]">
                  {presentError(issueList.error).summary}
                </p>
              )}
              {!isPermanentListError(issueList.error) && (
                <Button
                  variant="outline"
                  size="sm"
                  className="cursor-pointer"
                  onClick={() => issueList.refetch()}
                >
                  Retry
                </Button>
              )}
            </div>
          )
        }
        // Disabled issues are a permanent repo condition a retry can't clear.
        remoteRetry={issuesDisabled ? undefined : () => issueList.refetch()}
        // A park can't clear a permanent verdict (disabled issues, a refused
        // filter), so its explanation stays up instead of the offline line.
        remotePaused={parkedUnlessPermanent(issueList)}
        remoteFetching={issueList.isFetching}
        remotePlaceholder={issueList.isPlaceholderData && !loadMore.growing}
        loadMoreFailed={loadMore.loadMoreFailed}
        onRetryLoadMore={loadMore.retryLoadMore}
        // More may exist server-side exactly when this page filled the requested
        // limit (compared against the raw loaded count, not the filtered view).
        // A grow in flight serves the previous page, shorter than the new limit,
        // so the row stays mounted and busy then, even while the read is parked.
        hasMore={loadMore.growing || (issueRows?.length ?? 0) === limit}
        remoteCapped={capped}
        remoteCount={issues.length}
        loadingMore={issueList.isFetching || loadMore.growing}
        onLoadMore={() =>
          setLimit(useUiStore.getState().listFilters.issueLimit + PAGE_SIZE)
        }
        stateRemote={issues}
        visibleRemote={visible}
        remoteKey={(issue) => String(issue.number)}
        isRemoteActive={(issue) =>
          selectedIssue?.kind === "remote" &&
          selectedIssue.id === String(issue.number)
        }
        onSelectRemote={(issue) =>
          selectIssue({ kind: "remote", id: String(issue.number) })
        }
        onRemoteHover={(issue) =>
          hoverPrefetch(() => prefetchIssue(issue.number))
        }
        renderRemoteRow={(issue) => (
          <>
            <p className="flex items-center gap-1.5 text-xs font-medium">
              <RowIcon className="size-3 shrink-0 text-muted-foreground" />
              <span className="truncate" title={issue.title}>
                {issue.title}
              </span>
            </p>
            <p className="mt-0.5 truncate pl-4 text-[11px] text-muted-foreground">
              #{issue.number}
              {issue.author ? ` · ${issue.author.login}` : ""}
              {parseableDate(issue.createdAt) && (
                <>
                  {" · "}
                  <RelativeTime date={issue.createdAt} />
                </>
              )}
            </p>
          </>
        )}
        remoteSkeletonRows={3}
        localNoun="issues"
        remoteNoun="issues"
        jira={
          link
            ? {
                header: `Jira · ${link.projectKey}`,
                headerAction: (
                  <Button
                    variant="ghost"
                    size="xs"
                    className="cursor-pointer text-muted-foreground"
                    onClick={() =>
                      openExternalUrl(
                        `https://${link.siteHost}/browse/${link.projectKey}`,
                      )
                    }
                    title={`Open ${link.projectKey} in Jira`}
                  >
                    <ArrowSquareOutIcon data-icon="inline-start" />
                    View in Jira
                  </Button>
                ),
                pending: jiraIssues.isPending,
                isError: jiraIssues.isError,
                paused: jiraIssues.isPaused,
                fetching: jiraIssues.isFetching,
                errorSlot: (
                  <div className="space-y-2 px-3 py-4 text-xs text-muted-foreground">
                    <p>
                      Couldn't load {link.projectKey} — your Jira credential may
                      have expired.
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      className="cursor-pointer"
                      onClick={() => setJiraOpen(true)}
                    >
                      Reconnect
                    </Button>
                  </div>
                ),
                items: visibleJira,
                itemKey: (issue: JiraIssueInfo) => issue.key,
                isActive: (issue: JiraIssueInfo) =>
                  selectedIssue?.kind === "jira" &&
                  selectedIssue.id === issue.key,
                onSelect: (issue: JiraIssueInfo) =>
                  selectIssue({ kind: "jira", id: issue.key }),
                // Three-line layout so the textual Jira status name never wraps
                // inside its chip and squeezes the title: (1) status chip left +
                // assignee avatar right, (2) full-width truncating title, (3)
                // key · updated. Row heights stay consistent with/without an
                // assignee (line 1 always reserves the avatar's height via the
                // chip).
                renderRow: (issue: JiraIssueInfo) => (
                  <>
                    <div className="flex min-h-6 items-center gap-1.5">
                      <JiraStatusChip issue={issue} />
                      {issue.storyPoints != null && (
                        <span
                          className="w-fit whitespace-nowrap border px-1 py-px text-[10px] text-muted-foreground"
                          title="Story points"
                          aria-label={`${formatStoryPoints(issue.storyPoints)} story points`}
                        >
                          {formatStoryPoints(issue.storyPoints)}
                        </span>
                      )}
                      {issue.assignee && (
                        <span className="ml-auto shrink-0">
                          <ForgeUserAvatar
                            user={issue.assignee}
                            ghHost={null}
                          />
                        </span>
                      )}
                    </div>
                    <p
                      className="mt-0.5 truncate text-xs font-medium"
                      title={issue.summary}
                    >
                      {issue.summary}
                    </p>
                    <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                      {issue.key}
                      {parseableDate(issue.updatedAt) && (
                        <>
                          {" · "}
                          <RelativeTime date={issue.updatedAt} />
                        </>
                      )}
                    </p>
                  </>
                ),
                skeletonRows: 3,
                emptyLabel: `No ${stateFilter} issues in ${link.projectKey} — switch the filter or view the project in Jira.`,
              }
            : undefined
        }
        jiraRetry={() => jiraIssues.refetch()}
        // Beside Retry, since an expired credential fails every retry and
        // cached rows keep the no-rows Reconnect slot from rendering. The panel
        // offers it on a failed refresh only, never under the offline notice.
        jiraDegradedAction={
          link ? (
            <button
              type="button"
              aria-label={`Reconnect ${link.projectKey}`}
              onClick={() => setJiraOpen(true)}
              className={DEGRADED_ACTION_CLASS}
            >
              Reconnect
            </button>
          ) : undefined
        }
      >
        <CreateIssueDialog
          repoPath={repoPath}
          lens={lens}
          open={createOpen}
          onOpenChange={(o) => {
            setCreateOpen(o);
            if (!o) setIssueDraft(undefined);
          }}
          initialDraft={issueDraft}
          host="issues-panel"
        />
        <CreateLocalIssueDialog
          repoPath={repoPath}
          open={createLocalOpen}
          onOpenChange={setCreateLocalOpen}
        />
        {link && (
          <CreateJiraIssueDialog
            repoPath={repoPath}
            link={link}
            open={createJiraOpen}
            onOpenChange={setCreateJiraOpen}
          />
        )}
        <RepoJiraDialog
          repoPath={repoPath}
          open={jiraOpen}
          onOpenChange={setJiraOpen}
        />
      </ConversationListPanel>
    </div>
  );
}
