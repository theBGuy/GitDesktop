import {
  ArrowSquareOutIcon,
  GitForkIcon,
  StarIcon,
} from "@phosphor-icons/react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Markdown } from "@/components/markdown/markdown";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useFindScope } from "@/features/find/use-find-scope";
import { rateLimitClause } from "@/lib/forge-backoff";
import {
  useForkRepoByName,
  usePendingFork,
  useRepoReadme,
  useRepoStarred,
  useStarRepo,
} from "@/lib/git/queries";
import {
  type ForgeForkResult,
  type ForgeProvider,
  type ForgeProviderFeatures,
  type ForgeSearchRepo,
  providerLabel,
} from "@/lib/git/types";
import {
  ACT_PENDING_REASON,
  OFFLINE_WRITE_REASON,
  pendingWriteReason,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { useConfirm } from "@/lib/stores/confirm";
import { parseableDate } from "@/lib/time";
import { toastError } from "@/lib/toast";
import type { ExploreCloneTarget } from "./ExploreCloneDialog";
import { starParts } from "./explore-utils";

/** The not-yet-clonable note, shared by the fork toast and the inline fork card
 *  so the two can't drift. */
const FORK_NOT_READY = "It may take a moment before the fork can be cloned.";

/** The Explore detail pane: the selected repo's header, actions (clone / fork /
 *  star / view), and its lazily-fetched README. `features` gates fork/star, and
 *  `ownedNamespaces` (the screen's own-repos query) additionally gates fork; a
 *  selected repo drives the star + README queries. */
export function ExploreDetail({
  provider,
  repo,
  features,
  ownedNamespaces,
  onClone,
  detailRef,
}: {
  provider: ForgeProvider;
  repo: ForgeSearchRepo | null;
  features: ForgeProviderFeatures | undefined;
  /** The owner namespaces that count as the viewer's own; empty while the query
   *  resolves or when the provider's probe failed (both fall back to the
   *  capability-only gate). */
  ownedNamespaces: readonly string[];
  onClone: (target: ExploreCloneTarget) => void;
  /** The detail content alone, never the find row: the search field's Enter
   *  focuses its first enabled button. */
  detailRef: RefObject<HTMLDivElement | null>;
}) {
  if (!repo) {
    return (
      // overflow-hidden contains the content's natural height (vendored Root
      // is `relative`-only), so a long README can't leak a window scrollbar.
      <ScrollArea className="min-w-0 flex-1 overflow-hidden">
        <div ref={detailRef}>
          <Empty className="border-none">
            <EmptyHeader>
              <EmptyTitle>Select a repository</EmptyTitle>
              <EmptyDescription>
                Pick a repository from the list to preview its README and clone,
                fork, or star it.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      </ScrollArea>
    );
  }
  return (
    <ExploreDetailBody
      // Remount per repo so fork success/progress state resets cleanly on switch.
      key={`${provider}:${repo.fullName}`}
      provider={provider}
      repo={repo}
      features={features}
      ownedNamespaces={ownedNamespaces}
      onClone={onClone}
      detailRef={detailRef}
    />
  );
}

function ExploreDetailBody({
  provider,
  repo,
  features,
  ownedNamespaces,
  onClone,
  detailRef,
}: {
  provider: ForgeProvider;
  repo: ForgeSearchRepo;
  features: ForgeProviderFeatures | undefined;
  ownedNamespaces: readonly string[];
  onClone: (target: ExploreCloneTarget) => void;
  detailRef: RefObject<HTMLDivElement | null>;
}) {
  const label = providerLabel(provider);
  // A repo already in a namespace of yours is never a valid fork target — hidden,
  // not disabled, since there's nothing actionable to explain. The backend decides
  // what "yours" means per provider: your login on GitHub and GitLab, so org and
  // group repos stay forkable; on Bitbucket, any workspace you belong to, because it
  // exposes no usable personal-workspace signal and a fork inside a workspace you
  // already have access to carries no contribution meaning. An empty set (resolving,
  // or a failed probe) falls back to the capability gate.
  const canFork =
    (features?.implemented.repoForkByName ?? false) &&
    !ownedNamespaces.includes(repo.owner);
  const canStar = features?.implemented.repoStar ?? false;
  const canReadme = features?.implemented.repoReadme ?? false;

  const starred = useRepoStarred(provider, repo.owner, repo.name, canStar);
  const starMutation = useStarRepo();
  const fork = useForkRepoByName(provider);
  // The cache, not `fork`: this pane is keyed per repo, so switching away and back
  // remounts it on a fresh observer that would re-enable Fork mid-write.
  const forkPending = usePendingFork(provider, repo.owner, repo.name);
  // A fork creates a repository, so it holds offline rather than park: a parked
  // one lands whenever the connection returns, and a second press mints another.
  const offlineHold = useOfflineHold();
  const forkHeldReason = forkPending.pending
    ? pendingWriteReason(forkPending.paused, ACT_PENDING_REASON)
    : offlineHold;
  const [forked, setForked] = useState<ForgeForkResult | null>(null);
  // The fork card below is the in-pane confirmation, but this pane is keyed per
  // repo and unmounts on a switch — so the toast covers only that case, and the
  // ref is what tells the two apart once the fork resolves.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const readme = useRepoReadme(
    provider,
    repo.owner,
    repo.name,
    repo.defaultBranch,
    canReadme,
  );
  // The pane holds the find row above its own scroller: the reveal never
  // scrolls anything above the pane root.
  const find = useFindScope({
    // The README read's own identity: a new default branch is a new document.
    scopeKey: `${provider}:${repo.fullName}:${repo.defaultBranch}`,
    available: canReadme && !readme.isPending && Boolean(readme.data),
    rowPad: "px-4",
  });

  async function toggleStar() {
    try {
      await starMutation.mutateAsync({
        provider,
        owner: repo.owner,
        name: repo.name,
        star: !starred.data,
      });
    } catch (e) {
      // The optimistic flip rolls back on failure, so without this the icon
      // snaps back with nothing explaining why.
      toastError(e);
    }
  }

  // Awaited, not per-call callbacks: this pane is keyed per repo and unmounts on
  // a switch while the fork's readiness poll still runs, and react-query drops
  // per-call callbacks once the observer has no listeners.
  async function onFork() {
    const ok = await useConfirm.getState().ask({
      title: `Fork ${repo.fullName}?`,
      body: `Creates a fork on ${label} in the background. You can clone it once it's ready.`,
      confirmLabel: "Fork",
      holdOffline: true,
      scope: "app",
    });
    if (!ok || refuseWhileOffline()) return;
    try {
      const result = await fork.mutateAsync({
        provider,
        owner: repo.owner,
        name: repo.name,
      });
      // Still here: the card says it, with the Clone action attached. Gone: the
      // toast is the only surface left to say it.
      if (mounted.current) {
        setForked(result);
      } else {
        toast.success(`Forked to ${result.fullName}`, {
          description: result.ready ? undefined : FORK_NOT_READY,
        });
      }
    } catch (e) {
      toastError(e);
    }
  }

  // Only actionable once the starred state has resolved — a click on `undefined`
  // would compute `star: !undefined === true` and always star.
  const starLoaded = starred.data !== undefined;
  const isStarred = starred.data ?? false;
  const starHeldReason = (() => {
    // A read parked offline would otherwise say it is checking until reconnect.
    if (starred.isPaused) return OFFLINE_WRITE_REASON;
    if (!starred.isError) return "Checking star status…";
    return `Couldn't check star status${rateLimitClause(starred.error)}.`;
  })();

  const star = starParts(repo.stars ?? null);

  return (
    <div
      ref={find.paneRef}
      tabIndex={-1}
      onKeyDown={find.onPaneKeyDown}
      className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
    >
      {find.bar}
      {/* overflow-hidden contains the content's natural height (vendored Root
          is `relative`-only), so a long README can't leak a window scrollbar. */}
      <ScrollArea className="min-h-0 flex-1 overflow-hidden">
        <div ref={detailRef}>
          <div className="flex flex-col gap-4 p-4">
            <div className="space-y-2">
              <div className="flex items-start gap-2">
                <h2
                  className="min-w-0 flex-1 truncate font-heading text-sm font-medium"
                  title={repo.fullName}
                >
                  {repo.fullName}
                </h2>
              </div>
              {(repo.private || repo.fork || repo.archived) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {repo.private && (
                    <Badge variant="secondary" className="text-[10px]">
                      Private
                    </Badge>
                  )}
                  {repo.fork && (
                    <Badge variant="secondary" className="text-[10px]">
                      Fork
                    </Badge>
                  )}
                  {repo.archived && (
                    <Badge variant="secondary" className="text-[10px]">
                      Archived
                    </Badge>
                  )}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                {star && (
                  // role="img" prunes the icon AND the number, so the label carries
                  // both the count and its unit.
                  <span
                    role="img"
                    aria-label={star.label}
                    title={star.label}
                    className="flex items-center gap-0.5 tabular-nums"
                  >
                    <StarIcon className="size-3" aria-hidden />
                    {star.text}
                  </span>
                )}
                {repo.language && <span>{repo.language}</span>}
                {repo.updatedAt && parseableDate(repo.updatedAt) && (
                  <span>
                    updated <RelativeTime date={repo.updatedAt} />
                  </span>
                )}
              </div>
              {repo.description && (
                <p className="text-xs/relaxed text-foreground/90">
                  {repo.description}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                onClick={() =>
                  onClone({
                    provider,
                    cloneUrl: repo.cloneUrl,
                    name: repo.name,
                  })
                }
              >
                Clone
              </Button>
              {canFork && (
                <DisabledReasonButton
                  size="sm"
                  variant="outline"
                  onClick={onFork}
                  disabled={forkHeldReason !== undefined}
                  reason={forkHeldReason}
                >
                  {forkPending.pending && !forkPending.paused ? (
                    <>
                      <Spinner />
                      Forking…
                    </>
                  ) : (
                    <>
                      <GitForkIcon />
                      Fork
                    </>
                  )}
                </DisabledReasonButton>
              )}
              {canStar && (
                // Disabled until the starred state resolves — toggling on `undefined`
                // would always star (`!undefined === true`).
                <DisabledReasonButton
                  size="sm"
                  variant="outline"
                  aria-pressed={starLoaded ? isStarred : undefined}
                  disabled={!starLoaded}
                  reason={starHeldReason}
                  onClick={toggleStar}
                >
                  <StarIcon weight={isStarred ? "fill" : "regular"} />
                  {isStarred ? "Unstar" : "Star"}
                </DisabledReasonButton>
              )}
              {repo.webUrl && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => repo.webUrl && openExternalUrl(repo.webUrl)}
                >
                  <ArrowSquareOutIcon />
                  View on {label}
                </Button>
              )}
            </div>

            {/* The card is the only confirmation while the pane is mounted (the toast
          that would otherwise carry it fires once this pane is gone), so it has to
          announce itself. Mounted unconditionally: a live region created together
          with its text announces unreliably, so the region pre-exists and only its
          CONTENT changes, and `sr-only` keeps the empty state out of layout. */}
            <div
              role="status"
              className={
                forked
                  ? "space-y-2 border border-success/40 bg-success/10 p-3"
                  : "sr-only"
              }
            >
              {forked && (
                <>
                  <p className="text-xs font-medium">
                    Forked to {forked.fullName}
                  </p>
                  {!forked.ready && (
                    <p className="text-[11px] text-muted-foreground">
                      {FORK_NOT_READY}
                    </p>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      onClone({
                        provider,
                        cloneUrl: forked.cloneUrl,
                        // Use the fork's OWN name, not repo.name: GitHub renames a
                        // colliding fork (rust → rust-1), so the local folder must
                        // follow the fork's actual name segment.
                        name: forked.fullName.split("/").pop() ?? repo.name,
                      })
                    }
                  >
                    Clone the fork
                  </Button>
                </>
              )}
            </div>

            {canReadme && (
              <>
                <hr className="border-border" />
                <div ref={find.rootRef}>
                  <ReadmeSection
                    loading={readme.isPending}
                    content={readme.data ?? null}
                  />
                </div>
              </>
            )}
          </div>
        </div>
      </ScrollArea>
    </div>
  );
}

function ReadmeSection({
  loading,
  content,
}: {
  loading: boolean;
  content: string | null;
}) {
  if (loading) {
    return (
      <div className="space-y-2">
        {["a", "b", "c", "d"].map((k) => (
          <Skeleton key={k} className="h-4 w-full" />
        ))}
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }
  if (!content) {
    return <p className="text-xs text-muted-foreground">No README.</p>;
  }
  return <Markdown>{content}</Markdown>;
}
