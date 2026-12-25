import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { PathText } from "@/components/path-text";
import { useForgeStatus } from "@/lib/git/queries";
import { forgeReferenceUrl } from "@/lib/git/reference-url";
import { providerLabel } from "@/lib/git/types";
import { openExternalUrl } from "@/lib/open-external-url";
import { cn } from "@/lib/utils";

/** The one arm for an issue-view row whose item belongs to another repository: its
 *  number means nothing here, so it names its repository and opens in the browser,
 *  or stays plain text when `forgeReferenceUrl` refuses its url. */
export function OtherRepoLink({
  repoPath,
  repo,
  refText,
  title,
  url,
  viewedUrl,
  lead,
  breadcrumb = false,
  className,
}: {
  /** The viewed checkout, whose forge status vouches for `url`'s host. */
  repoPath: string;
  /** The other repository's full path. */
  repo: string;
  /** `#12`, or `!12` for a merge request. */
  refText: string;
  title: string;
  url: string;
  /** The web address of the issue on screen. It vouches for a `url` on its own
   *  origin, for a GitLab whose web host isn't its git remote's host. */
  viewedUrl?: string;
  /** Icons and hidden state text shown before the reference. */
  lead?: ReactNode;
  /** The parent line: muted as a whole, brightening on hover instead of
   *  underlining, with "Parent: " opening its tooltip. */
  breadcrumb?: boolean;
  className?: string;
}) {
  const forge = useForgeStatus(repoPath).data;
  const href = forgeReferenceUrl(url, forge, viewedUrl);
  const label = `${breadcrumb ? "Parent: " : ""}${repo}${refText} ${title}`;
  const tooltip =
    href === null
      ? label
      : `${label} (opens on ${providerLabel(forge?.provider)})`;
  const muted = breadcrumb ? undefined : "text-muted-foreground";
  // `relative` keeps the hidden copies inside whichever scroller holds the row.
  const row = cn(
    "relative flex min-w-0 items-start gap-1.5 text-xs",
    className,
  );
  const body = (
    <>
      {lead && (
        <span className="flex h-4 shrink-0 items-center gap-1.5">{lead}</span>
      )}{" "}
      {/* The title sits beside the reference when all of it fits there, else it takes
          a second line and truncates only there. The spaces between the parts don't
          show in a flex row; they keep the parts apart in the row's text. */}
      <span className="flex min-w-0 flex-wrap gap-x-2">
        <span className={cn("flex min-w-0 max-w-full", muted)}>
          <PathText path={repo} title={tooltip} />
          <span className="shrink-0">{refText}</span>
        </span>{" "}
        <span className="min-w-0 max-w-full truncate">{title}</span>
      </span>
    </>
  );
  if (href === null)
    return (
      <span
        className={cn(row, breadcrumb && "text-muted-foreground")}
        title={tooltip}
      >
        {body}
      </span>
    );
  return (
    <button
      type="button"
      onClick={() => void openExternalUrl(href)}
      className={cn(
        row,
        "cursor-pointer text-left focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring/50",
        breadcrumb
          ? "text-muted-foreground hover:text-foreground"
          : "underline-offset-2 hover:underline",
      )}
      title={tooltip}
    >
      {body}
      <ArrowSquareOutIcon
        aria-hidden
        className={cn("mt-0.5 size-3 shrink-0", muted)}
      />
    </button>
  );
}
