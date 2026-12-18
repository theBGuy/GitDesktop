import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useMutation } from "@/lib/started-mutation";
import * as api from "../api";
import { primeCommitAuthorIndex } from "../commit-avatar";
import type { ForgeRepoWriteAccess, RemoteLens } from "../types";
import { useForgeStatus } from "./accounts";
import { invalidateKeyHealingStraddles, repoKeys } from "./core";
import { cachedStarSeries, invalidateStarHistory } from "./insights";
import { useRepoMutation } from "./internal";
import { noteRemoteChanged } from "./remote-epoch";

export function useForkRepo(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    // A fork re-points origin at the new repository (`gh repo fork --remote`)
    // before its call returns, so the start and every settle bump the
    // checkout's remote epoch, as the remote writes do.
    async (contributeToParent: boolean) => {
      noteRemoteChanged(queryClient, repo);
      try {
        return await api.ghRepoFork(repo, contributeToParent);
      } finally {
        noteRemoteChanged(queryClient, repo);
      }
    },
    // `invalidate` replaces the default, so the repo subtree is named again
    // (on every settle: its forge status moves star history to the fork's
    // series) alongside the own-repos list the new fork joins. GitHub by
    // construction: the GitLab and Bitbucket menu arms open the host's fork page
    // instead, so only GitHub reaches this gh-backed command.
    { invalidate: [repoKeys.all(repo), ["forge-repos", "github"]] },
  );
}

export function useRepoStarStatus(repo: string, enabled: boolean) {
  return useQuery({
    queryKey: ["repo", repo, "star-status"] as const,
    queryFn: () => api.forgeRepoStarStatus(repo),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export function useSetRepoStar(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (starred: boolean) => api.forgeRepoSetStar(repo, starred),
    // The keys and the star series are read HERE, at mutate time, and the settle
    // callbacks read them back from the context, so the rollback and the refresh
    // name the repository the write fired on, whatever origin or render it
    // settles through.
    onMutate: async (starred: boolean) => {
      const key = ["repo", repo, "star-status"] as const;
      const series = cachedStarSeries(queryClient, repo);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<boolean>(key);
      queryClient.setQueryData<boolean>(key, starred);
      return {
        previous,
        key,
        repo,
        series,
        community: repoKeys.communityInsights(repo),
      };
    },
    onError: (_e, _starred, ctx) => {
      if (ctx) queryClient.setQueryData(ctx.key, ctx.previous);
    },
    // A landed toggle moves the count both Insights cards show; the whole-repo
    // write settle skips star history, so this is its one refresh, of every
    // cached read of the toggled series, each healed over a read in flight.
    onSuccess: (_d, _starred, ctx) => {
      void invalidateStarHistory(queryClient, ctx.repo, ctx.series);
      void invalidateKeyHealingStraddles(queryClient, ctx.community);
    },
    onSettled: (_d, _e, _starred, ctx) =>
      ctx && queryClient.invalidateQueries({ queryKey: ctx.key }),
  });
}

/** The settings-management probe ({admin, owner}), behind the abstraction —
 *  GitHub admin, or GitLab Maintainer/Owner. Gates the settings surface. */
export function useRepoAdmin(repo: string, enabled: boolean) {
  return useQuery({
    queryKey: ["repo", repo, "admin"] as const,
    queryFn: () => api.forgeRepoAdmin(repo),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** The viewer's push permission on the repo behind `lens` — the PERMISSION axis
 *  the per-action forge flags don't answer. `retry: false` keeps a failed probe
 *  from a retry storm; consumers fail open on anything but `canPush === false`. */
export function useRepoWriteAccess(
  repo: string,
  lens: RemoteLens | undefined,
  enabled: boolean,
) {
  // Signed out the probe can't answer — every caller waits for sign-in.
  const signedIn = Boolean(useForgeStatus(repo).data?.authenticated);
  const query = useQuery({
    queryKey: ["repo", repo, "write-access", lens ?? "origin"] as const,
    queryFn: () => api.forgeRepoWriteAccess(repo, lens),
    enabled: enabled && signedIn,
    staleTime: 5 * 60_000,
    retry: false,
  });
  // Signed out, cached access is another account's truth — masked; the sign-out
  // cache reset itself is the account-change-reset-residuals backlog item.
  return signedIn ? query : { ...query, data: undefined };
}

/** The compact reasons appended to a disabled MENU ITEM's label: a disabled item
 *  drops pointer events, so a `title` never surfaces there and the explanation
 *  has to live in the label. Headline buttons use the reason helpers below. */
export const WRITE_ACCESS_ITEM_REASON = "requires write access";

export const TRIAGE_ACCESS_ITEM_REASON = "requires triage access";

/** The disabled-reason string for PUSH-gated controls, or undefined while the
 *  probe hasn't positively denied access (pending / errored / unknown all read
 *  as "allowed" so a probe outage never strips controls). */
export function writeAccessReason(
  access: ForgeRepoWriteAccess | undefined,
): string | undefined {
  if (access?.canPush !== false) return undefined;
  return `Requires write access to ${access.repo ?? "this repository"}`;
}

/** The disabled-reason for TRIAGE-gated controls (labels, assignees,
 *  milestones, review requests, hiding comments, close/reopen) — a lower tier
 *  than push, so it must be read off its own axis or a triager loses controls
 *  they hold. Pin is write-tier; locking is write-tier on GitHub but Reporter
 *  (triage) on GitLab. Same fail-open rule. */
export function triageAccessReason(
  access: ForgeRepoWriteAccess | undefined,
): string | undefined {
  if (access?.canTriage !== false) return undefined;
  return `Requires triage access to ${access.repo ?? "this repository"}`;
}

/** The active gh token's OAuth scopes — for "this needs gh auth refresh -s X"
 *  prompts on governance controls. Account-wide, so not repo-keyed. */
export function useGhScopes(host?: string) {
  return useQuery({
    queryKey: ["gh", "token-scopes", host ?? null] as const,
    queryFn: () => api.ghTokenScopes(host),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** The real avatar URL for a GitHub bot, via `gh api users/<name>[bot]` — bot logins
 *  have no `<host>/<login>.png`. Pass the bare name from bot-login.ts's `botLoginName`,
 *  or `null` for a non-bot / off-GitHub handle. Cached hard (the URL is stable);
 *  `retry: false` keeps a 404/offline miss from a retry storm — the caller falls back
 *  to initials on `""`. */
export function useBotAvatarUrl(name: string | null) {
  return useQuery({
    queryKey: ["bot-avatar", name] as const,
    queryFn: () => api.ghBotAvatar(name ?? ""),
    enabled: name !== null,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 24 * 60 * 60 * 1000,
    retry: false,
  });
}

/** Batch-resolves commit-author `email → GitHub avatar` for the recent-commits window
 *  and primes the commit-avatar module, so History rows for authors with no GitHub
 *  no-reply and no Gravatar upgrade from initials. GitHub-only (gated on the detected
 *  provider, so a GitLab/Bitbucket repo never fires the commits API, and on sign-in,
 *  since a signed-out status still names a github.com repo). 15min staleTime —
 *  the window shifts as commits land. Best-effort: `retry: false`, and the backend
 *  returns `[]` on empty-repo/offline. */
export function useCommitAuthorAvatarIndex(repo: string) {
  const forge = useForgeStatus(repo).data;
  const query = useQuery({
    queryKey: ["commit-author-avatars", repo] as const,
    queryFn: () => api.ghCommitAuthorAvatars(repo),
    enabled:
      repo !== "" &&
      forge?.provider === "github" &&
      Boolean(forge.authenticated),
    staleTime: 15 * 60 * 1000,
    retry: false,
  });
  // Prime the commit-avatar module whenever fresh data arrives, notifying mounted
  // rows so already-painted initials/Gravatars upgrade to the real avatar.
  const entries = query.data;
  useEffect(() => {
    if (entries) primeCommitAuthorIndex(entries);
  }, [entries]);
  return query;
}
