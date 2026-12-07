import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { forgeRepoUrl } from "@/lib/git/api";
import { useActiveGhHost } from "@/lib/git/host";
import { openExternalUrl } from "@/lib/open-external-url";
import { toastError } from "@/lib/toast";

// Insights surfaces GitHub only renders on the web (no usable API) — link out
// rather than show an empty panel. See [[api-hardstop-github-link]].
const LINKS: { label: string; suffix: string; publicOnly?: boolean }[] = [
  { label: "Pulse", suffix: "/pulse" },
  { label: "Network graph", suffix: "/network" },
  // "Dependents" only exists for public repos that others depend on; it 404s otherwise.
  { label: "Dependents", suffix: "/network/dependents", publicOnly: true },
  { label: "Actions usage", suffix: "/actions/metrics/usage" },
  { label: "Actions performance", suffix: "/actions/metrics/performance" },
];

// GitLab's analytics equivalents also only render on the web. Branch-scoped
// pages (contributor graphs) are omitted — their URLs need a ref and don't
// redirect reliably.
const GITLAB_LINKS: { label: string; suffix: string }[] = [
  { label: "Activity", suffix: "/activity" },
  { label: "CI/CD analytics", suffix: "/-/pipelines/charts" },
  {
    label: "Value stream analytics",
    suffix: "/-/analytics/value_stream_analytics",
  },
];

// Bitbucket's equivalents also only render on the web. It has no analytics
// dashboards, but these views (commits, branches, pipelines) have no usable API
// here — link out rather than show an empty panel.
const BITBUCKET_LINKS: { label: string; suffix: string }[] = [
  { label: "Commits", suffix: "/commits/" },
  { label: "Branches", suffix: "/branches/" },
  { label: "Pipelines", suffix: "/pipelines" },
  { label: "Deployments", suffix: "/deployments" },
];

export function GitLabLinkOutsCard({ repoPath }: { repoPath: string }) {
  async function open(suffix: string) {
    try {
      const url = await forgeRepoUrl(repoPath);
      await openExternalUrl(`${url}${suffix}`);
    } catch (e) {
      toastError(e);
    }
  }
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        These insights only render on the web:
      </p>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {GITLAB_LINKS.map((l) => (
          <Button
            key={l.label}
            variant="outline"
            size="sm"
            className="cursor-pointer justify-start"
            onClick={() => open(l.suffix)}
          >
            <ArrowSquareOutIcon data-icon="inline-start" />
            {l.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

export function BitbucketLinkOutsCard({ repoPath }: { repoPath: string }) {
  async function open(suffix: string) {
    try {
      const url = await forgeRepoUrl(repoPath);
      await openExternalUrl(`${url}${suffix}`);
    } catch (e) {
      toastError(e);
    }
  }
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        These views only render on the web:
      </p>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {BITBUCKET_LINKS.map((l) => (
          <Button
            key={l.label}
            variant="outline"
            size="sm"
            className="cursor-pointer justify-start"
            onClick={() => open(l.suffix)}
          >
            <ArrowSquareOutIcon data-icon="inline-start" />
            {l.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** The GitHub link-outs' shape while the forge is still being detected: the
 *  lead line and every button cell, Dependents and Stars over time included. */
export function LinkOutsSkeleton() {
  return (
    <div aria-hidden className="space-y-2">
      <div className="text-xs">
        <Skeleton className="inline-block h-[1em] w-48 align-middle" />
      </div>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {[...LINKS.map((l) => l.label), "Stars over time"].map((label) => (
          <Skeleton key={label} className="h-7" />
        ))}
      </div>
    </div>
  );
}

/** `isPublic` undefined = visibility still loading (the public-only cell is
 *  held); false hides that link. */
export function LinkOutsCard({
  repoPath,
  isPublic,
}: {
  repoPath: string;
  isPublic?: boolean;
}) {
  async function open(suffix: string) {
    try {
      const url = await forgeRepoUrl(repoPath);
      await openExternalUrl(`${url}${suffix}`);
    } catch (e) {
      toastError(e);
    }
  }
  // Stars-over-time has no native GitHub page; star-history.com is the de-facto
  // tool, but it only covers github.com — hidden on Enterprise hosts.
  const host = useActiveGhHost();
  const canStarHistory = host === "github.com";
  async function openStars() {
    try {
      const url = await forgeRepoUrl(repoPath);
      const slug = url
        .replace(/^https?:\/\/github\.com\//, "")
        .replace(/\/$/, "");
      await openExternalUrl(`https://star-history.com/#${slug}&Date`);
    } catch (e) {
      toastError(e);
    }
  }
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        These insights only render on the web:
      </p>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {LINKS.filter((l) => !l.publicOnly || isPublic !== false).map((l) =>
          // Visibility not known yet: hold the public-only link's cell rather
          // than adding a row under the user once it resolves public.
          l.publicOnly && isPublic === undefined ? (
            <Skeleton key={l.label} aria-hidden className="h-7" />
          ) : (
            <Button
              key={l.label}
              variant="outline"
              size="sm"
              className="cursor-pointer justify-start"
              onClick={() => open(l.suffix)}
            >
              <ArrowSquareOutIcon data-icon="inline-start" />
              {l.label}
            </Button>
          ),
        )}
        {canStarHistory && (
          <Button
            variant="outline"
            size="sm"
            className="cursor-pointer justify-start"
            onClick={openStars}
          >
            <ArrowSquareOutIcon data-icon="inline-start" />
            Stars over time
          </Button>
        )}
      </div>
    </div>
  );
}
