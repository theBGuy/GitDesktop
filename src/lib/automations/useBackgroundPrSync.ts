import { useQuery } from "@tanstack/react-query";
import { loadAutomations, repoAutomationsFor } from "@/lib/automations/store";
import { maybeCatchUpMissedOpen, maybeFireSync } from "@/lib/automations/sync";
import { effectiveActions } from "@/lib/automations/types";
import { forgeBackgroundStatuses, forgePrPoll } from "@/lib/git/api";
import { repoIdentity } from "@/lib/git/repo-identity";
import { watcherCovers } from "@/lib/repo-tabs/watch";
import { loadSettings } from "@/lib/settings/api";
import { settingsDoubt } from "@/lib/settings/trust";
import { useUiStore } from "@/lib/stores/ui";
import { COLD_START_AUTOMATIONS_OFF } from "@/lib/test-mode";

/**
 * Always-mounted background poller that keeps pr-sync automations (auto
 * re-review on push) firing for recent repositories that AREN'T the one
 * currently open.
 *
 * Why it exists: the head-OID poll that detects a remote PR's new commits used
 * to live only in `usePrNotifications`, mounted by RepositoryWatchers for the active
 * repo — so switching repos stopped polling the repo you left, and a push there
 * went undetected until you switched back (a re-review could land 20 minutes
 * late). Everything downstream is already repo-agnostic: the runner resolves
 * rules / diffs / comments / claims per `event.repoPath`, and `maybeFireSync`'s
 * module-level dedup map deliberately survives unmounts. Only the TRIGGER was
 * active-repo-gated, so this hook covers the gap.
 *
 * Cost bound: one forge poll per rule-bearing recent repo per minute, plus one
 * batched readiness call that probes auth once per provider host per tick (gh's
 * registered hosts, each GitLab host, the Bitbucket account; a repo whose host
 * the probe can't key pays a per-repo status probe each tick) — the loop only
 * polls repos that carry an explicit pr-sync rule (an opt-in), so a user with
 * no automations makes no background calls here. React Query runs the first
 * tick immediately on mount (app startup), so the initial settings/automations
 * read happens once at launch; it stays cheap because every forge call is gated
 * behind an explicit rule and an empty-recents early-exit.
 *
 * Active-repo exclusion: the repo open in the app is SKIPPED, because
 * RepositoryWatchers' `usePrNotifications` poller covers it (with the OS
 * notifications this hook deliberately omits) while its screen is shown. Under
 * another screen (Settings, the guide) nothing polls it until the return.
 *
 * Hidden-tab hand-off: a repo whose hidden-tab watcher's PR poll answered within
 * `WATCH_COVER_MS` stands down here only when the watcher's folder, looked up as
 * the watcher looks it up, resolves to the row's own automations entry, and then
 * keeps only the lifecycles the watcher's lookup did not find; a watcher whose
 * folder resolves to another entry (a worktree beside a legacy path-keyed rule)
 * leaves the row both lifecycles. A row the watcher covers entirely is neither
 * polled nor sent to the readiness batch.
 *
 * Double-fire safety: even on an overlap tick (a repo switch mid-poll, where a
 * repo is briefly seen by both pollers), `maybeFireSync`'s shared module-level
 * map dedupes by head, and the runner's cross-instance claim dedupes beyond
 * that — so a PR is never re-reviewed twice for the same head.
 */
export function useBackgroundPrSync(): void {
  useQuery({
    queryKey: ["background-pr-sync"] as const,
    // Polling while the window is unfocused is the point — a push to a repo you
    // aren't looking at is exactly what this catches.
    refetchInterval: 60_000,
    refetchIntervalInBackground: true,
    staleTime: 55_000,
    retry: false,
    queryFn: async () => {
      // A cold-start instance runs no automations unless opted in, so this poller
      // makes no forge calls — and, gating first, no store reads either.
      if (COLD_START_AUTOMATIONS_OFF) return { polled: 0 };
      const settings = await loadSettings();
      // Settings in doubt pause automations too, for as long as the doubt lasts.
      if (settingsDoubt(settings)) return { polled: 0 };
      // Hiding AI features pauses automations, so a paused tick makes no forge call.
      // Settings are read per tick, so flipping it takes effect on the next one.
      if (settings.hideAi) return { polled: 0 };
      // No recents → nothing to watch; skip the config read and the loop.
      if (settings.recentRepos.length === 0) return { polled: 0 };
      const config = await loadAutomations();
      // Read the active repo imperatively at poll time (not reactively) so the
      // exclusion reflects wherever the user is right now. Resolve its
      // worktree-stable identity once (memoized) so a WORKTREE of the active repo
      // — a different checkout path but the SAME identity — is excluded too: a raw
      // path compare would miss it and double-fire against usePrNotifications.
      const activeRepo = useUiStore.getState().repoPath;
      const activeIdentity = activeRepo ? await repoIdentity(activeRepo) : null;
      // One clock read per tick, so every row's coverage is judged at one moment.
      const now = Date.now();

      const targets: {
        path: string;
        hasPrSync: boolean;
        hasPrOpen: boolean;
      }[] = [];
      for (const repo of settings.recentRepos) {
        const path = repo.path;
        // The active repo is covered by usePrNotifications (with notifications).
        if (path === activeRepo) continue;
        try {
          // Identity-resolved override lookup (with legacy-path fallback), then
          // the rule gate: only repos carrying a pr-sync OR a pr-open rule are
          // worth a forge poll (pr-open earns the poll for the missed-open
          // catch-up, exactly as it does in usePrNotifications).
          const entry = await repoAutomationsFor(config, path);
          let hasPrSync = effectiveActions(config, entry, "pr-sync").length > 0;
          let hasPrOpen = effectiveActions(config, entry, "pr-open").length > 0;
          if (!hasPrSync && !hasPrOpen) continue;
          // Resolved once, after the rule gate so only rule-bearing repos pay it;
          // repoAutomationsFor above already warmed this path's memoized identity.
          const identity = await repoIdentity(path);
          // Skip a worktree/alias of the active repo: same identity, different
          // path (usePrNotifications already polls that identity).
          if (identity === activeIdentity) continue;
          const cover = watcherCovers(identity, now);
          // A watcher on another entry runs that entry's actions, not this row's.
          // Its folder resolves its own identity, which git may spell differently.
          if (
            cover &&
            (await repoAutomationsFor(config, cover.folder)) === entry
          ) {
            hasPrSync = hasPrSync && !cover.prSync;
            hasPrOpen = hasPrOpen && !cover.prOpen;
            if (!hasPrSync && !hasPrOpen) continue;
          }
          targets.push({ path, hasPrSync, hasPrOpen });
        } catch {
          // One bad repo (deleted/moved path) must not sink the batch.
        }
      }
      if (targets.length === 0) return { polled: 0 };

      // Forge-ready gate, one call for the whole batch: skips repos whose hosted
      // integration isn't wired up for PRs (unauth'd on their host, non-hosted,
      // or a provider we haven't built yet).
      const statuses = await forgeBackgroundStatuses(
        targets.map((t) => t.path),
      ).catch(() => null);
      if (!statuses) return { polled: 0 };
      const readiness = new Map(statuses.map((s) => [s.path, s]));

      let polled = 0;
      for (const { path, hasPrSync, hasPrOpen } of targets) {
        const status = readiness.get(path);
        if (!status?.ready) continue;
        try {
          const prs = await forgePrPoll(path);
          polled++;
          if (hasPrSync) {
            for (const pr of prs) {
              if (pr.state === "OPEN" && pr.headSha) {
                maybeFireSync({
                  repoPath: path,
                  kind: "remote",
                  ref: String(pr.number),
                  currentHeadSha: pr.headSha,
                  base: pr.baseRefName,
                  head: pr.headRefName,
                  title: pr.title,
                  body: "",
                  commitSubjects: [],
                });
              }
            }
          }
          // pr-open catch-up for PRs opened outside the app — the viewer login
          // comes from the batch readiness status above.
          if (hasPrOpen) {
            const candidates = prs
              .filter((pr) => pr.state === "OPEN" && pr.headSha)
              .map((pr) => ({
                ref: String(pr.number),
                currentHeadSha: pr.headSha,
                base: pr.baseRefName,
                head: pr.headRefName,
                title: pr.title,
                author: pr.author,
                createdAt: pr.createdAt,
                isDraft: pr.isDraft,
              }));
            maybeCatchUpMissedOpen(
              path,
              candidates,
              status.login,
              settings.reviewDraftPrs,
            );
          }
        } catch {
          // One bad repo (deleted/moved path, transient forge error) must not
          // sink the batch — skip it and keep polling the rest.
        }
      }

      // A queryFn must not return undefined; a small summary is enough.
      return { polled };
    },
  });
}
