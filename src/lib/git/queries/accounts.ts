import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { bumpMyWorkGeneration } from "@/lib/account-change";
import { useMutation } from "@/lib/started-mutation";
import { COLD_START_NO_GH } from "@/lib/test-mode";
import * as api from "../api";
import type {
  ForgeCapabilities,
  ForgeImplemented,
  ForgeStatus,
} from "../types";
import { MY_WORK_PAGES_KEY, MY_WORK_SOURCES_KEY } from "./forge-repos";
import { outsideShiftChase } from "./projects";

/** Shared by the hook and imperative reads (the checkout route's cache read and
 *  its prefetch). gh is a local spawn, so the read runs whatever
 *  `navigator.onLine` says rather than parking offline. */
export function ghAccountsOptions() {
  return queryOptions({
    queryKey: ["gh-accounts"] as const,
    queryFn: () => api.ghAccounts(),
    staleTime: 60_000,
    retry: false,
    networkMode: "always",
    // query-core defaults this off under "always"; a reconnect inside the
    // staleTime still re-reads a sign-in status read while offline.
    refetchOnReconnect: "always",
  });
}

export function useGhAccounts() {
  return useQuery(ghAccountsOptions());
}

export function useSwitchAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { host: string; login: string }) =>
      api.ghSwitchAccount(args.host, args.login),
    // Local gh-config write — never park it offline.
    networkMode: "always",
    // Deliberately app-wide: the active account changes every gh-derived answer,
    // and switches are rare enough that the collateral refetch beats the
    // narrow-invalidation policy. A failed switch sweeps everything but a board
    // lens a date-shift chase holds; a changed login still resets that lens, as
    // the account-change reset (account-change.ts) does not read the hold.
    // A successful switch first bumps the work inbox's account generation, as a
    // reconnect does (useInvalidateAfterReconnect), since that reset fires only
    // from a forge-status read, which may have no observer. Its sweep then also
    // skips the inbox root, whose observers still sit on the previous
    // generation's entries here. The reset's listener bumps again only when a
    // forge-status read reports a login other than one it recorded for the host.
    onSettled: (_data, error) => {
      if (error !== null) {
        return queryClient.invalidateQueries({ predicate: outsideShiftChase });
      }
      bumpMyWorkGeneration();
      return queryClient.invalidateQueries({
        predicate: (q) =>
          outsideShiftChase(q) && q.queryKey[0] !== MY_WORK_PAGES_KEY[0],
      });
    },
  });
}

/** The saved Bitbucket account (Atlassian API token), or null when none. A fast
 *  keyring check — no network. Connecting/disconnecting invalidates this key and
 *  the forge-status queries so open Bitbucket repos flip ready without a restart. */
export function useBbAccount() {
  return useQuery({
    queryKey: ["bb-account"] as const,
    queryFn: api.forgeBbAccount,
    staleTime: 60_000,
    retry: false,
    // Keychain reads must not park on react-query's default "online" mode
    // offline; the same holds for every `networkMode` in this file.
    networkMode: "always",
  });
}

/** The forge session health for THIS repo's provider — drives the "session
 *  expired" reconnect affordances on the not-ready ladders and the expiry notice.
 *  A `state` of "offline" (inconclusive probe) is treated as "no change" by every
 *  consumer, so a network blip never flips the UI. Repo-keyed (repo at index 1). */
export function useForgeSessionHealth(repoPath: string) {
  return useQuery({
    queryKey: ["repo", repoPath, "forge-session-health"] as const,
    queryFn: () => api.forgeSessionHealth(repoPath),
    staleTime: 5 * 60_000,
    enabled: !!repoPath,
    retry: false,
  });
}

/** The health of every known forge account (gh accounts + glab hosts) — the
 *  Accounts settings section merges this into its rows to badge expired sessions
 *  and warn before a knowable token expiry. */
export function useAccountsHealth() {
  return useQuery({
    queryKey: ["accounts-health"] as const,
    queryFn: api.forgeAccountsHealth,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** Refresh everything a successful reconnect can change: the accounts-health list,
 *  every repo's forge-status (a dead session flips a repo back to ready) and
 *  forge-session-health, admin access, the gh-accounts list (the active account),
 *  gh token scopes (a reconnect can grant new ones), and the repo-settings lists a
 *  scope hint sends users here from — secrets, variables and webhooks all fail
 *  closed on a missing scope, so their error cards must retry the call themselves,
 *  as do the six GitHub Projects reads (catalog, memberships, field values, a
 *  board's field definitions, its saved views, and its items): a granted `project`
 *  scope has to light the picker, the rail's field lines, the field editor and the
 *  Projects board up without a restart, and the work inbox's sources probe (a
 *  `login` mode reconnect is how a forge becomes a source in the first place),
 *  plus a bump of the inbox's account generation.
 *  Call from a reconnect's `finished: ok` handler. */
export function useInvalidateAfterReconnect() {
  const queryClient = useQueryClient();
  return useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["accounts-health"] });
    queryClient.invalidateQueries({ queryKey: ["gh-accounts"] });
    // Partial key: covers every host variant of useGhScopes' key.
    queryClient.invalidateQueries({ queryKey: ["gh", "token-scopes"] });
    queryClient.invalidateQueries({
      // Partial keys with a repo path in slot 1, so match on the axis instead.
      // Its charter is SCOPE-GRANT RECOVERY only: every axis listed here is one a
      // newly granted scope can change the answer to. Cache identity across
      // ACCOUNTS belongs to src/lib/account-change.ts: the reset that fires off
      // forge-status's login, and the inbox generation this callback bumps
      // below — never a wider sweep here.
      predicate: (q) =>
        q.queryKey[0] === "repo" &&
        (q.queryKey[2] === "forge-status" ||
          q.queryKey[2] === "forge-session-health" ||
          q.queryKey[2] === "admin" ||
          q.queryKey[2] === "secrets" ||
          q.queryKey[2] === "variables" ||
          q.queryKey[2] === "webhooks" ||
          q.queryKey[2] === "projects-available" ||
          q.queryKey[2] === "item-projects" ||
          q.queryKey[2] === "item-field-values" ||
          q.queryKey[2] === "project-fields" ||
          q.queryKey[2] === "project-views" ||
          // Slot 2, so every LENS of a board is covered: the items key carries
          // the saved view's filter after the board id.
          q.queryKey[2] === "project-items"),
    });
    // A `login` here is a real source change for the work inbox — its probe gates
    // each forge's leg on a 5-minute window, so without this a session signed in
    // from the dialog reads as "not connected" until the window lapses. The pages
    // follow: what a leg returns depends on the session that fetched it, so the
    // generation bump moves every leg to keys the previous session never wrote.
    queryClient.invalidateQueries({ queryKey: MY_WORK_SOURCES_KEY });
    bumpMyWorkGeneration();
  }, [queryClient]);
}

const gitlabReviewBotKey = ["settings", "gitlab-review-bot"] as const;

/** The configured GitLab review-bot login, or null when none. A fast keyring
 *  check — no network. The stored value is only ever the returned login; the
 *  token itself never lands in query data. */
export function useGitlabReviewBotStatus() {
  return useQuery({
    queryKey: gitlabReviewBotKey,
    queryFn: api.forgeGitlabReviewTokenStatus,
    staleTime: 60_000,
    retry: false,
    networkMode: "always",
  });
}

/** Save a GitLab review-bot token (validated backend-side); returns the bot login,
 *  which is what the status query then reflects. */
export function useSetGitlabReviewToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (token: string) => api.forgeGitlabReviewTokenSet(token),
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: gitlabReviewBotKey }),
  });
}

/** Clear the configured GitLab review-bot token. */
export function useClearGitlabReviewToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.forgeGitlabReviewTokenClear(),
    // Local keychain write — never park it offline.
    networkMode: "always",
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: gitlabReviewBotKey }),
  });
}

/** The "no hosted integration" status cold-start test mode forces. */
const NO_FORGE_STATUS: ForgeStatus = {
  provider: null,
  installed: false,
  authenticated: false,
  login: null,
  repo: null,
  host: null,
  capabilities: {
    pullRequests: false,
    draftPrs: false,
    issues: false,
    labels: false,
    milestones: false,
    reactions: false,
    discussions: false,
    stars: false,
    ci: false,
    webhooks: false,
    approvals: false,
    securityFindings: false,
  },
  implemented: {
    pullRequests: false,
    issues: false,
    ci: false,
    releases: false,
    insights: false,
    repoActions: false,
    repoSearch: false,
    repoForkByName: false,
    repoStar: false,
    repoReadme: false,
    publish: false,
    issueComment: false,
    issueState: false,
    mrComment: false,
    mrState: false,
    mrApprove: false,
    mrMerge: false,
    mrAutoMerge: false,
    issueLabels: false,
    mrLabels: false,
    issueAssignees: false,
    issueCreate: false,
    mrCreate: false,
    ciRerun: false,
    ciCancel: false,
    ciDispatch: false,
    releaseCreate: false,
    releaseEdit: false,
    mrAssignees: false,
    mrRequestChanges: false,
    mrReviewers: false,
    issueEdit: false,
    mrEdit: false,
    mrCommentEdit: false,
    issueCommentEdit: false,
    issueMilestone: false,
    issueReactions: false,
    mrReactions: false,
    issueLock: false,
    issueTransfer: false,
    issueDelete: false,
    issueConfidential: false,
    issueDueDate: false,
    repoSettings: false,
    ciJobPlay: false,
    ciJobRerun: false,
    timeTracking: false,
    issueLinks: false,
    prTasks: false,
    mrReviewThreads: false,
    mrThreadReply: false,
    mrThreadResolve: false,
    mrThreadCommentEdit: false,
    commitComments: false,
    mrThreadCreate: false,
    mrReviewSubmit: false,
    mrDraftToggle: false,
    forkActivity: false,
    forkCompare: false,
    listFilterMine: false,
    listFilterTeam: false,
    listFilterAuthor: false,
    reviewGrouping: false,
  },
  probeError: null,
};

/**
 * Provider-neutral hosted-integration status — the gate every hosted panel reads
 * (GitHub, GitLab and Bitbucket all dispatch behind it). Honors the cold-start test
 * mode; the probe hits the real CLIs otherwise. A GitHub, GitLab or Bitbucket probe
 * that can't reach its host REJECTS rather than reading signed-out, so an outage
 * keeps the last good status in `data` (beside `error`) until a later refetch
 * succeeds.
 */
export function useForgeStatus(repo: string) {
  return useQuery(forgeStatusOptions(repo));
}

/** {@link useForgeStatus}'s query, shared with click-time `fetchQuery` reads so
 *  both run under the same offline and retry rules. */
export function forgeStatusOptions(repo: string) {
  return queryOptions({
    queryKey: ["repo", repo, "forge-status"] as const,
    queryFn: COLD_START_NO_GH
      ? (): Promise<ForgeStatus> => Promise.resolve(NO_FORGE_STATUS)
      : () => api.forgeStatus(repo),
    staleTime: 60_000,
    // Runs offline too, so a cold start with no connection settles on the
    // can't-reach arm instead of parking on skeletons. Safe ONLY while every
    // provider's status probe REJECTS on a transport failure: one that resolved
    // signed-out would paint the sign-in ladder over a network outage. Reconnect
    // refetch is set explicitly: query-core's defaultQueryOptions flips its
    // default to false under networkMode "always".
    networkMode: "always",
    refetchOnReconnect: true,
    retry: false,
    // A mount-retry with no cached data resets the query to pending, so the panel
    // that mounted ForgeNotReady on the error swaps back to its skeleton and the
    // remount retries again: ~6 fetches/s until the network returns. The window-focus
    // pass's error arm (refetchRepoQueriesOnFocus) stays the retry path.
    retryOnMount: false,
  });
}

/** Whether a repo's hosted integration is ready: tooling installed, signed in, and
 *  pointing at a recognized hosted repo. The provider-neutral gate hosted panels check
 *  before fetching or offering hosted actions. */
export function forgeReady(status: ForgeStatus | undefined | null): boolean {
  return Boolean(status?.installed && status?.authenticated && status?.repo);
}

/** Whether the repo's provider supports a given hosted capability — the gate for
 *  a control that some platforms lack (GitLab has no Discussions; Bitbucket has no
 *  labels/milestones/stars/reactions). GitHub is all-true, so this is a no-op gate
 *  there; it's the seam GitLab/Bitbucket need to hide what they can't do. */
export function forgeSupports(
  status: ForgeStatus | undefined | null,
  capability: keyof ForgeCapabilities,
): boolean {
  return Boolean(status?.capabilities[capability]);
}

/** Whether a hosted *feature* is usable here: the integration is ready AND GitDesktop
 *  has built that feature for this provider. Exactly `forgeReady` on GitHub; false on a
 *  *ready* GitLab/Bitbucket repo whose panel isn't wired yet, so it shows "coming
 *  soon". Its `"pullRequests"` reading (with `forgeReady`) has a Rust twin,
 *  `pull_requests_ready` in src-tauri/src/forge/background.rs — change both together. */
export function forgeFeatureReady(
  status: ForgeStatus | undefined | null,
  feature: keyof ForgeImplemented,
): boolean {
  return forgeReady(status) && Boolean(status?.implemented[feature]);
}

export type ForgeProbe = "unreachable" | "checking";

/** What a `useForgeStatus` read that holds no status says about the host, for
 *  disabled-reason derivations: "unreachable" (rejected with nothing cached),
 *  "checking" (no answer yet), or null once a status is in hand. A non-null
 *  state outranks every setup or connect reason, since with no status the
 *  provider (and so which setup is missing) is unknown. */
export function forgeProbeState(q: {
  data: ForgeStatus | undefined;
  isError: boolean;
  isPending: boolean;
}): ForgeProbe | null {
  if (q.isError && q.data === undefined) return "unreachable";
  if (q.isPending) return "checking";
  return null;
}

/** Whether a control may still wait on the forge's FIRST answer: "checking" and
 *  never failed. A refetch of a read that failed with nothing cached goes
 *  pending again and reads "checking", so without the never-failed axis every
 *  focus or reconnect would re-show a waiting control the failure had settled. */
export function forgeAwaitingFirstAnswer(q: {
  data: ForgeStatus | undefined;
  isError: boolean;
  isPending: boolean;
  errorUpdateCount: number;
}): boolean {
  return forgeProbeState(q) === "checking" && q.errorUpdateCount === 0;
}

const FORGE_PROBE_REASONS: Record<ForgeProbe, (action: string) => string> = {
  unreachable: (action) =>
    `GitDesktop couldn't reach this repository's host, so you can't ${action} right now. Check your network connection.`,
  checking: () => "Checking this repository's host…",
};

/** The held-control reason for a {@link forgeProbeState} answer. `action`
 *  completes "you can't … right now". With no status the provider is unknown, so
 *  a provider's noun in `action` comes from the shown provider (`shownProvider`),
 *  never from the status. A caller checks this ahead of its setup and
 *  connect arms, which would misdirect here. */
export function forgeProbeReason(probe: ForgeProbe, action: string): string {
  return FORGE_PROBE_REASONS[probe](action);
}
