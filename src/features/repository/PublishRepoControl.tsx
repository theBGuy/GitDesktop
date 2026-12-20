import { CaretDownIcon, UploadSimpleIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  useForgeStatus,
  usePendingPublishes,
  usePublishTargets,
  useRepoIdentity,
} from "@/lib/git/queries";
import { useUiStore } from "@/lib/stores/ui";
import { cn } from "@/lib/utils";
import { PublishDialog } from "./PublishDialog";
import {
  PUBLISH_IDENTITY_PENDING,
  PUBLISH_PROVIDER_LABELS,
  publishingHold,
} from "./PublishPendingBanner";

type PublishProviderId = "github" | "gitlab" | "bitbucket";

export interface PublishProvider {
  id: PublishProviderId;
  label: string;
}

/** The disabled Publish's reason while the provider probes are still out. */
export const PUBLISH_ACCOUNTS_PENDING = "Checking publish accounts…";

/** The same hold while offline. Never the generic offline-write promise: the
 *  check may settle to no account after reconnect, and Publish never comes. */
export const PUBLISH_ACCOUNTS_OFFLINE =
  "You're offline — publish accounts are checked once you're back online.";

/** The pending reason every Publish host shows before the probes settle. Offline
 *  outranks it: the targets probe parks offline, so nothing is checking until
 *  the connection returns. */
export function publishPendingReason(offlineHold: string | undefined): string {
  return offlineHold ? PUBLISH_ACCOUNTS_OFFLINE : PUBLISH_ACCOUNTS_PENDING;
}

/**
 * The READY publish providers, in a stable GitHub → GitLab → Bitbucket order.
 * `enabled` gates the targets probe (`{ providers: [], settled: true }` when
 * false): pass it exactly while the caller shows a Publish arm, which can
 * outlast `origin` while a publish runs, so the probe runs nowhere else. Hooks
 * are called unconditionally so this is safe to invoke at the top level
 * regardless of `enabled`. `settled` is false until both probes have answered
 * (data, or a failure with nothing loaded): an empty list before then means
 * "not known yet", never "nobody signed in". The failure arm is sticky
 * (`errorUpdateCount`), since a never-loaded errored query goes back to
 * pending on every refetch.
 */
export function usePublishProviders(
  repoPath: string,
  enabled: boolean,
): { providers: PublishProvider[]; settled: boolean } {
  const gh = useForgeStatus(repoPath);
  const targets = usePublishTargets(repoPath, enabled);
  if (!enabled) return { providers: [], settled: true };
  const settled =
    (gh.data !== undefined || gh.errorUpdateCount > 0) &&
    (targets.data !== undefined || targets.errorUpdateCount > 0);

  // GitHub stays eligible off the (warm) CLI status while the explicit probe is
  // still in flight, matching the pre-generalized behavior — avoids a flash of
  // disabled for the common GitHub case.
  const ghCliReady = Boolean(gh.data?.installed && gh.data?.authenticated);
  const ready: Array<{ id: PublishProviderId; ready: boolean | undefined }> = [
    { id: "github", ready: ghCliReady || targets.data?.github },
    { id: "gitlab", ready: targets.data?.gitlab },
    { id: "bitbucket", ready: targets.data?.bitbucket },
  ];
  return {
    providers: ready
      .filter((p) => p.ready)
      .map(({ id }) => ({ id, label: PUBLISH_PROVIDER_LABELS[id] })),
    settled,
  };
}

/**
 * The single "Publish repository…" affordance shared by the sync bar
 * (SyncControls) and the tab empty states (ForgeNotReady), so the two can't
 * drift. Renders a plain button when exactly one provider can publish, a caret
 * DropdownMenu when 2+ can, and — only when `disabledTitle` is supplied — a
 * disabled button carrying it as its reason when none can. The single and
 * disabled arms share one DisabledReasonButton node, so focus survives a
 * disabled → single settle; the dropdown arm is its own trigger and remounts.
 * While the repo has a publish in flight, from any host, whichever arm shows
 * holds as a spinning "Publishing…" carrying the publish as its reason.
 * `reserveCaret` gives every arm the dropdown's width while unfolded (an
 * invisible caret where no real one shows), for a host whose neighbours must
 * not move; folded, the invisible caret goes and the dropdown keeps its own.
 * `foldClassName`, the header host's alone, hides the label and the invisible
 * caret under that host's container breakpoint, leaving an icon button on the
 * same element; the label names the button through `aria-label`, since
 * `display: none` text leaves the name, and the menu gets a width floor.
 * Owns the publish dialog itself.
 */
export function PublishRepoControl({
  repoPath,
  providers,
  disabledTitle,
  reserveCaret = false,
  foldClassName,
}: {
  repoPath: string;
  providers: PublishProvider[];
  disabledTitle?: string;
  reserveCaret?: boolean;
  foldClassName?: string;
}) {
  const repoName = useUiStore((s) => s.repoName);
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishProvider, setPublishProvider] =
    useState<PublishProviderId>("github");

  function openPublish(provider: PublishProviderId) {
    setPublishProvider(provider);
    setPublishOpen(true);
  }

  const soleTarget = providers[0];
  // Read from the cache, not this instance's dialog: the other host's publish
  // holds this trigger too, and it outranks `disabledTitle`.
  const pending = usePendingPublishes(repoPath);
  const busyReason = pending[0] ? publishingHold(pending[0]) : undefined;
  // Fails closed while the repo identity resolves: the publish's key carries it,
  // so sibling worktrees see the publish. An identity error is settled (the
  // path-only key), never a hold.
  const identity = useRepoIdentity(repoPath);
  const identityHold =
    identity.data === undefined && !identity.isError
      ? PUBLISH_IDENTITY_PENDING
      : undefined;
  const lead = busyReason ? (
    <Spinner data-icon="inline-start" aria-hidden />
  ) : (
    <UploadSimpleIcon data-icon="inline-start" />
  );
  const label = busyReason ? "Publishing…" : "Publish repository…";
  // `data-icon="inline-end"` keeps the size's trailing-icon padding, so the
  // placeholder matches the real caret's footprint exactly.
  const caretSpace = reserveCaret ? (
    <CaretDownIcon
      data-icon="inline-end"
      aria-hidden
      className={cn("invisible", foldClassName)}
    />
  ) : null;
  const folds = foldClassName !== undefined;

  return (
    <>
      {providers.length >= 2 ? (
        // Multiple CLIs/accounts are ready: the button becomes a provider choice.
        <DropdownMenu>
          <DropdownMenuTrigger
            // Always the held composition, so a busy flip never swaps the
            // trigger's component and remounts the focused node.
            render={
              <DisabledReasonButton
                variant="outline"
                size="sm"
                disabled={!!busyReason || !!identityHold}
                reason={busyReason ?? identityHold}
                aria-label={folds ? label : undefined}
                // The header host's hover name, at every width; none while
                // held, where the reason rides the wrapper's title.
                title={
                  folds && !busyReason && !identityHold ? label : undefined
                }
              />
            }
          >
            {lead}
            <span className={foldClassName}>{label}</span>
            <CaretDownIcon data-icon="inline-end" />
          </DropdownMenuTrigger>
          {/* An icon-wide trigger would size the menu below its rows. */}
          <DropdownMenuContent
            align="end"
            className={folds ? "min-w-48" : undefined}
          >
            {providers.map((p) => (
              <DropdownMenuItem key={p.id} onClick={() => openPublish(p.id)}>
                Publish to {p.label}…
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : soleTarget || disabledTitle ? (
        <DisabledReasonButton
          variant="outline"
          size="sm"
          disabled={!soleTarget || !!busyReason || !!identityHold}
          // A structural reason (no provider) outranks the identity hold.
          reason={busyReason ?? (soleTarget ? identityHold : disabledTitle)}
          onClick={() => soleTarget && openPublish(soleTarget.id)}
          // No idle hint while busy: a title here would hover-show instead of
          // the publishing reason, which rides the wrapper's title.
          title={
            soleTarget && !busyReason && !identityHold
              ? `Create a ${soleTarget.label} repository and push this one`
              : undefined
          }
          aria-label={folds ? label : undefined}
        >
          {lead}
          <span className={foldClassName}>{label}</span>
          {caretSpace}
        </DisabledReasonButton>
      ) : null}
      <PublishDialog
        repoPath={repoPath}
        provider={publishProvider}
        defaultName={repoName ?? ""}
        open={publishOpen}
        onOpenChange={setPublishOpen}
      />
    </>
  );
}
