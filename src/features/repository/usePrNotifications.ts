import { type Query, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef } from "react";
import { useAutomations } from "@/lib/automations/queries";
import { maybeCatchUpMissedOpen, maybeFireSync } from "@/lib/automations/sync";
import { effectiveActions, repoEntry } from "@/lib/automations/types";
import { forgePrPoll } from "@/lib/git/api";
import {
  forgeFeatureReady,
  useForgeStatus,
  useRepoIdentity,
} from "@/lib/git/queries";
import type { PrInfo, PrPollInfo } from "@/lib/git/types";
import { emitNotification } from "@/lib/notifications/emit";
import {
  anyChannelOn,
  effectiveChecksScope,
} from "@/lib/notifications/overrides";
import { useRepoNotificationOverride } from "@/lib/notifications/queries";
import { PR_NOUN, prRef } from "@/lib/pulls/pr-state";
import type {
  NotificationOutcome,
  NotificationSource,
  OutcomeSource,
} from "@/lib/settings/api";
import { useSettings } from "@/lib/settings/queries";
import { settingsDoubt } from "@/lib/settings/trust";
import {
  type NotificationKind,
  type NotificationTone,
  repoNameFromPath,
} from "@/lib/stores/notifications";
import { mergePollBaseline } from "./pr-poll-baseline";

/**
 * Background PR poller for OS notifications: roughly once a minute (also
 * while the window is unfocused — that's the point), it snapshots the
 * repo's recently-updated PRs and notifies on transitions the user opted
 * into — check rollups finishing, PRs opened/merged/closed, and review
 * decisions on their own PRs. The first poll after opening a repo only
 * primes the snapshot.
 *
 * Returns the proof a hidden tab's watcher hands background sync: `polledAt` is
 * the poll's last answer time while the poll is enabled, else 0 (a disabled
 * observer still serves a cached answer), with the rule flags it found.
 */
export function usePrNotifications(repoPath: string): {
  polledAt: number;
  hasPrSync: boolean;
  hasPrOpen: boolean;
} {
  const queryClient = useQueryClient();
  const settings = useSettings();
  const gh = useForgeStatus(repoPath);
  const automations = useAutomations();
  // Automations pause while AI is hidden and until settings that are the user's have
  // been read, so the automation arms below go inert: a head they pass on with AI hidden
  // counts as fired. The poll itself keeps running for the non-AI notifications it also drives.
  const automationsOn =
    settings.data !== undefined &&
    !settings.data.hideAi &&
    !settingsDoubt(settings.data);
  const prefs = settings.data?.notifications;
  const override = useRepoNotificationOverride(repoPath);
  // The emit gate's own resolution, applied once the override is in hand: it reads
  // undefined until the overrides query resolves, so a muted repo can still fire its
  // first poll. Delivery stays correct regardless — emit re-reads the override itself.
  const anyNotif =
    settings.data !== undefined &&
    anyChannelOn(settings.data.notifications, override, [
      "prChecks",
      "prActivity",
      "prReviews",
    ]);
  // The poll only earns its keep when a notification, pr-sync, or pr-open rule wants
  // it — the default (none of those) makes no background call.
  // Rules are keyed by repo IDENTITY so a worktree checkout sees the same rules as
  // main; the raw path is the fallback while identity resolves, once the lookup has
  // failed for good (until a remount refetches it), and for legacy keys.
  const repoId = useRepoIdentity(repoPath).data;
  const hasPrSync = automations.data
    ? effectiveActions(
        automations.data,
        repoEntry(automations.data, repoId ?? repoPath, repoPath),
        "pr-sync",
      ).length > 0
    : false;
  // A pr-open rule also needs the poll: it's how PRs opened OUTSIDE the app
  // (gh/web/bots) get their missed initial review — with only a pr-open rule and no
  // notifications, nothing else would poll and the catch-up would be dead.
  const hasPrOpen = automations.data
    ? effectiveActions(
        automations.data,
        repoEntry(automations.data, repoId ?? repoPath, repoPath),
        "pr-open",
      ).length > 0
    : false;
  // `forge_pr_poll` is provider-neutral, so the poller works on any ready hosted repo.
  // GitLab/Bitbucket return empty check-rollup, review-decision, comment and
  // review-request fields, so those notification branches never fire there (a
  // documented v1 limit); opened/merged/closed activity and remote pr-sync work on
  // all three.
  const enabled =
    repoPath !== "" &&
    forgeFeatureReady(gh.data, "pullRequests") &&
    (anyNotif || ((hasPrSync || hasPrOpen) && automationsOn));

  const poll = useQuery({
    queryKey: ["repo", repoPath, "pr-poll"] as const,
    queryFn: () => forgePrPoll(repoPath),
    enabled,
    refetchInterval: 60_000,
    refetchIntervalInBackground: true,
    staleTime: 55_000,
    retry: false,
  });

  const prev = useRef<Map<number, PrPollInfo> | null>(null);
  const unconfirmedStreaks = useRef<Map<number, number>>(new Map());
  const prevRepo = useRef(repoPath);

  // Effect event: reads the latest prefs/login without re-running the diff
  // when they change. The repo-change reset lives here too (reading the latest
  // repoPath off the render path) so a context switch primes fresh instead of
  // firing a backlog of transition notifications.
  const diff = useEffectEvent((data: PrPollInfo[]) => {
    if (prevRepo.current !== repoPath) {
      prevRepo.current = repoPath;
      prev.current = null;
      unconfirmedStreaks.current = new Map();
    }
    const before = prev.current;
    // An unconfirmed red rollup holds the previous state for up to
    // MAX_UNCONFIRMED_POLLS polls, then GitHub's precomputed rollup stands.
    const { snapshot, streaks } = mergePollBaseline(
      before,
      data,
      unconfirmedStreaks.current,
    );
    prev.current = snapshot;
    unconfirmedStreaks.current = streaks;

    // Re-read the branch lookups a changed request is in (the header's pull request
    // number reads one), and no others. One new to the snapshot counts in any
    // state: GitHub's poll holds only the most recently updated requests, so a merge
    // can bring back one the last poll didn't hold. Ahead of every notification
    // gate, since the number must hold whatever the user is notified about.
    if (before) {
      const heads = new Set<string>();
      const numbers = new Set<number>();
      for (const pr of snapshot.values()) {
        const old = before.get(pr.number);
        if (
          !old ||
          old.state !== pr.state ||
          old.isDraft !== pr.isDraft ||
          old.title !== pr.title ||
          old.headRefName !== pr.headRefName
        ) {
          heads.add(pr.headRefName);
          // A renamed head's old name too: its lookup may still be on a first
          // read, which holds no rows to match by number.
          if (old) heads.add(old.headRefName);
          numbers.add(pr.number);
        }
      }
      if (numbers.size > 0) {
        const lookups = {
          queryKey: ["repo", repoPath, "prs", "origin"],
          // By name, or by a cached row: a renamed copy's lookup holds its old
          // name's requests. A head the provider can't name may be on any branch.
          predicate: (q: Query) =>
            heads.has("") ||
            heads.has(q.queryKey[4] as string) ||
            ((q.state.data as PrInfo[] | undefined)?.some((pr) =>
              numbers.has(pr.number),
            ) ??
              false),
        };
        // Cancel first: an invalidate joins a read that has no data yet, whose
        // older answer would then land as fresh. Silent and in one tick, so a
        // caller awaiting that read (Create PR's duplicate check) gets the
        // replacement's rows while something enabled observes the key; with
        // nothing enabled there, it gets no new answer and has to ask again.
        void queryClient.cancelQueries(lookups, { silent: true });
        void queryClient.invalidateQueries(lookups);
      }
    }

    // pr-sync: auto re-review open remote PRs whose head advanced — covers PRs whose
    // head branch isn't local (forks / pushed elsewhere). Gated on hasPrSync so
    // notification-only users get no fan-out. The poll payload has no body/commit
    // subjects; the runner reads the description from the forge at review time.
    if (hasPrSync && automationsOn) {
      for (const pr of snapshot.values()) {
        if (pr.state === "OPEN" && pr.headSha) {
          maybeFireSync({
            repoPath,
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

    // pr-open catch-up for your own PRs opened outside the app (gh/web/bots), built
    // from the same open+headSha snapshot plus author/createdAt/isDraft.
    // `maybeCatchUpMissedOpen` owns the recency/ownership/draft/already-reviewed
    // gating and fires at most one per tick.
    if (hasPrOpen && automationsOn) {
      const candidates = [...snapshot.values()]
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
        repoPath,
        candidates,
        gh.data?.login ?? null,
        settings.data?.reviewDraftPrs ?? false,
      );
    }

    if (!before || !prefs) return;
    const login = gh.data?.login ?? null;
    // The forge's own sigil and noun: a GitLab merge request reads `!12`.
    const provider = gh.data?.provider;
    const ref = (number: number) => prRef(provider, number);
    const repoName = repoNameFromPath(repoPath);
    // THIS repo's GitHub host, captured now so an author avatar in the global inbox
    // resolves against the row's own repo host, not the active repo's. Mirrors
    // `useForgeGhHost`: null off GitHub (GitLab/Bitbucket logins aren't avatar-derivable).
    const ghHost =
      gh.data?.provider === "github" ? gh.data.host || "github.com" : null;
    // Delivery is entirely emit's: it resolves the source's channels (global prefs
    // merged with this repo's override) and owns the dedupe for both. What stays
    // here is the classification — which transition happened, and whose PR it is.
    const event = (
      kind: NotificationKind,
      tone: NotificationTone,
      title: string,
      pr: PrPollInfo,
      dedupeKey: string,
      opts?: {
        /** Only events that know an author pass one (pr-opened). No avatar URL in the
         *  poll payload — the row derives it from the login + `ghHost` (bot handles via
         *  the bot-avatar API; initials off GitHub / on failure). */
        authorLogin?: string;
        /** The review a review-flavored event is about, so the click-through can
         *  scroll to it. Empty (GitLab/Bitbucket, or an unfetched id) is dropped. */
        reviewId?: string;
      },
    ) => {
      const authorLogin = opts?.authorLogin;
      return {
        row: {
          kind,
          tone,
          title,
          subtitle: pr.title,
          repoPath,
          repoName,
          authorLogin,
          authorGhHost: authorLogin ? (ghHost ?? undefined) : undefined,
          target: {
            type: "pr" as const,
            kind: "remote" as const,
            ref: String(pr.number),
            // The poll pins the ORIGIN slug (see `gh_pr_poll`), so every event it
            // reports happened on the fork's own pull requests.
            lens: "origin" as const,
            reviewId: opts?.reviewId || undefined,
          },
          dedupeKey,
        },
        os: { title, body: pr.title, focus: "unfocused" as const },
      };
    };

    // The sources with no outcome axis. Splitting the two callers is what lets the
    // union emit takes stay exhaustive without a cast at either site.
    const record = (
      source: Exclude<NotificationSource, OutcomeSource>,
      ...rest: Parameters<typeof event>
    ) => emitNotification({ source, ...event(...rest) });

    /** A CI source's event, carrying the result class the outcome filter reads. */
    const recordOutcome = (
      source: OutcomeSource,
      outcome: NotificationOutcome,
      ...rest: Parameters<typeof event>
    ) => emitNotification({ source, outcome, ...event(...rest) });

    // Scope is orthogonal to the prChecks channels — which PRs are watched, not
    // whether the result is delivered (emit owns that).
    const scope = effectiveChecksScope(prefs, override);

    for (const pr of snapshot.values()) {
      const old = before.get(pr.number);
      const mine = login !== null && pr.author === login;

      // An unconfirmed side is an unknown state, never one end of a transition.
      if (
        (scope === "all" || mine) &&
        old &&
        !old.checksUnconfirmed &&
        !pr.checksUnconfirmed &&
        pr.state === "OPEN" &&
        old.checksState !== pr.checksState &&
        (pr.checksState === "SUCCESS" || pr.checksState === "FAILURE")
      ) {
        const passed = pr.checksState === "SUCCESS";
        recordOutcome(
          "prChecks",
          passed ? "success" : "failure",
          passed ? "checks-passed" : "checks-failed",
          passed ? "success" : "danger",
          passed
            ? `Checks passed on ${ref(pr.number)}`
            : `Checks failed on ${ref(pr.number)}`,
          pr,
          `checks:${pr.number}:${pr.checksState}`,
        );
      }

      if (!old && pr.state === "OPEN" && !mine && !pr.isDraft) {
        record(
          "prActivity",
          "pr-opened",
          "info",
          `New ${PR_NOUN[provider ?? "github"]} ${ref(pr.number)}`,
          pr,
          `opened:${pr.number}`,
          { authorLogin: pr.author },
        );
      }
      if (old && old.state === "OPEN" && pr.state !== "OPEN") {
        const merged = pr.state === "MERGED";
        record(
          "prActivity",
          merged ? "pr-merged" : "pr-closed",
          merged ? "merged" : "neutral",
          `${ref(pr.number)} was ${merged ? "merged" : "closed"}`,
          pr,
          `state:${pr.number}:${pr.state}`,
        );
      }

      if (mine && old) {
        if (
          old.reviewDecision !== pr.reviewDecision &&
          (pr.reviewDecision === "APPROVED" ||
            pr.reviewDecision === "CHANGES_REQUESTED")
        ) {
          const approved = pr.reviewDecision === "APPROVED";
          record(
            "prReviews",
            approved ? "pr-approved" : "pr-changes-requested",
            approved ? "success" : "warning",
            approved
              ? `${ref(pr.number)} was approved`
              : `Changes requested on ${ref(pr.number)}`,
            pr,
            `decision:${pr.number}:${pr.reviewDecision}`,
            // A verdict IS a review — same `reviews(last:1)` source as the plain
            // "commented" case below, so it lands on the review card too.
            { reviewId: pr.lastReviewId },
          );
        } else if (
          // A plain "commented" review: count rose, decision unchanged. Skip your
          // OWN (same `last:1` caveat as comments below).
          pr.reviewCount > old.reviewCount &&
          pr.lastReviewAuthor !== login
        ) {
          record(
            "prReviews",
            "pr-review",
            "info",
            `New review on ${ref(pr.number)}`,
            pr,
            `review:${pr.number}:${pr.reviewCount}`,
            { reviewId: pr.lastReviewId },
          );
        }
        // A SEPARATE event from the review decision above — an independent `if`, not
        // chained, so a reviewer who both decides and comments (or two people in one
        // poll) yields both notifications. Self-suppression reads `lastCommentAuthor`,
        // which is the author of the LATEST comment only (the poll's `comments(last:1)`
        // slice), so if someone else comments in the same ~60s window and yours lands
        // last, theirs is missed — an accepted rarity.
        if (
          pr.commentCount > old.commentCount &&
          pr.lastCommentAuthor !== login
        ) {
          record(
            "prReviews",
            "pr-comment",
            "info",
            `New comment on ${ref(pr.number)}`,
            pr,
            `comment:${pr.number}:${pr.commentCount}`,
          );
        }
      }

      // Review requested FROM you — no author guard needed; a forge won't request
      // review from the PR's own author.
      if (
        login !== null &&
        old &&
        pr.reviewRequests.includes(login) &&
        !old.reviewRequests.includes(login)
      ) {
        record(
          "prReviews",
          "review-requested",
          "info",
          `Review requested on ${ref(pr.number)}`,
          pr,
          // Per-viewer event — scope the dedupe to your login so a remove + re-add
          // of a DIFFERENT reviewer can't collide.
          `review-req:${pr.number}:${login}`,
        );
      }
    }
  });

  // One diff per completed poll: identical payloads share structure, so `data`
  // keeps its reference and only `dataUpdatedAt` ticks — the per-poll step the
  // unconfirmed-streak limit counts on.
  useEffect(() => {
    if (poll.data && poll.dataUpdatedAt > 0) diff(poll.data);
  }, [poll.data, poll.dataUpdatedAt]);

  return {
    polledAt: enabled ? poll.dataUpdatedAt : 0,
    hasPrSync,
    hasPrOpen,
  };
}
