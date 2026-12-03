import { XIcon } from "@phosphor-icons/react";
import type { Ref } from "react";
import { Button } from "@/components/ui/button";
import { clipTitle } from "@/lib/clip-title";
import type { ForgeProvider } from "@/lib/git/types";
import {
  chipFacets,
  chipLabel,
  type FacetKind,
  type Facets,
} from "./run-filters";
import { statusLabel } from "./status";

const GITHUB_STATUS_KINDS = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
  "completed",
]);

/** A table's own label for a value: the tables are plain objects, and a value
 *  such as "constructor" must not read an inherited member. */
function ownLabel(
  table: Record<string, string>,
  value: string,
): string | undefined {
  return Object.hasOwn(table, value) ? table[value] : undefined;
}

/** statusLabel folds both into "Queued"; as filter values they differ. */
const GITHUB_STATUS_OVERRIDES: Record<string, string> = {
  requested: "Requested",
  pending: "Pending",
};

/** GitLab's finished statuses as the run rows carry them (`map_ci_status` in
 *  forge/gitlab.rs), so their options read exactly as the rows they return. */
const GITLAB_FINISHED_CONCLUSIONS: Record<string, string> = {
  success: "success",
  failed: "failure",
  canceled: "cancelled",
  skipped: "skipped",
  manual: "action_required",
};

/** In-flight statuses the rows fold together keep their own names, as GitHub's
 *  requested and pending do. */
const GITLAB_STATUS_LABELS: Record<string, string> = {
  created: "Created",
  waiting_for_resource: "Waiting for resource",
  preparing: "Preparing",
  waiting_for_callback: "Waiting for callback",
  pending: "Pending",
  running: "Running",
  canceling: "Canceling",
  scheduled: "Scheduled",
};

const BITBUCKET_STATUS_LABELS: Record<string, string> = {
  PARSING: "Parsing",
  PENDING: "Pending",
  PAUSED: "Paused",
  HALTED: "Halted",
  BUILDING: "Building",
  PASSED: "Passed",
  FAILED: "Failed",
  STOPPED: "Stopped",
  UNKNOWN: "Unknown",
};

const STATUS_LABELERS: Record<ForgeProvider, (value: string) => string> = {
  // Through statusLabel, so a chip and the run rows name a status alike.
  github: (v) =>
    ownLabel(GITHUB_STATUS_OVERRIDES, v) ??
    (GITHUB_STATUS_KINDS.has(v)
      ? statusLabel(v, "")
      : statusLabel("completed", v)),
  gitlab: (v) => {
    const conclusion = ownLabel(GITLAB_FINISHED_CONCLUSIONS, v);
    return conclusion
      ? statusLabel("completed", conclusion)
      : (ownLabel(GITLAB_STATUS_LABELS, v) ?? v);
  },
  bitbucket: (v) => ownLabel(BITBUCKET_STATUS_LABELS, v) ?? v,
};

/** A status filter value's label; an unrecognized host routes through gh. */
export function statusFacetLabel(
  provider: ForgeProvider | null | undefined,
  value: string,
): string {
  return STATUS_LABELERS[provider ?? "github"](value);
}

/** Bitbucket's `trigger_type` values as the run rows name them (`friendly_trigger`
 *  in forge/bitbucket.rs). Every `EVENT_FACETS.bitbucket` value needs an entry. */
const BITBUCKET_EVENT_LABELS: Record<string, string> = {
  PUSH: "Push",
  MANUAL: "Manual",
  SCHEDULED: "Scheduled",
  PARENT_STEP: "Parent step",
};

/** GitLab's pipeline sources as the run rows name them (`friendly_source` in
 *  forge/gitlab.rs), except the two external sources: the rows fold both into
 *  "External", which would leave two options reading alike. */
const GITLAB_EVENT_LABELS: Record<string, string> = {
  push: "Push",
  web: "Manual",
  schedule: "Schedule",
  merge_request_event: "Merge request",
  trigger: "Trigger",
  pipeline: "Multi-project",
  api: "API",
  external: "External",
  external_pull_request_event: "External pull request",
};

const EVENT_LABELERS: Record<ForgeProvider, (value: string) => string> = {
  // GitHub run rows name the workflow, so its options keep gh's raw event
  // names; GitLab and Bitbucket mirror the trigger names their rows print.
  github: (v) => v,
  gitlab: (v) => ownLabel(GITLAB_EVENT_LABELS, v) ?? v,
  bitbucket: (v) => ownLabel(BITBUCKET_EVENT_LABELS, v) ?? v,
};

/** An event filter value's label; an unrecognized host routes through gh. */
export function eventFacetLabel(
  provider: ForgeProvider | null | undefined,
  value: string,
): string {
  return EVENT_LABELERS[provider ?? "github"](value);
}

/** Per-facet labelers for a chip's shown value; the rest show it as set. */
const CHIP_VALUE_LABELERS: Partial<
  Record<
    FacetKind,
    (provider: ForgeProvider | null | undefined, value: string) => string
  >
> = {
  status: statusFacetLabel,
  event: eventFacetLabel,
};

/** A chip's facet word and its shown value (statuses and events labelled). */
export function shownChip(
  kind: FacetKind,
  facets: Facets,
  provider: ForgeProvider | null | undefined,
): { facet: string; value: string } {
  const { facet, value } = chipLabel(kind, facets);
  const label = CHIP_VALUE_LABELERS[kind];
  return { facet, value: label ? label(provider, value) : value };
}

/** The set facets as removable chips. Each chip's text isn't a stop of its
 *  own: its remove button names the full value, even when the text truncates. */
export function RunFilterChips({
  facets,
  provider,
  onRemove,
  onClearAll,
  rowRef,
}: {
  facets: Facets;
  provider: ForgeProvider | null | undefined;
  onRemove: (kind: FacetKind) => void;
  onClearAll: () => void;
  /** On the row itself, so a focus rescue sees focus inside it as it leaves. */
  rowRef?: Ref<HTMLDivElement>;
}) {
  const kinds = chipFacets(facets);
  if (kinds.length === 0) return null;
  return (
    <div
      ref={rowRef}
      role="group"
      aria-label="Active run filters"
      className="flex flex-wrap gap-1"
    >
      {kinds.map((kind) => {
        const { facet, value } = shownChip(kind, facets, provider);
        const text = `${facet}: ${value}`;
        return (
          <span
            key={kind}
            className="inline-flex h-6 max-w-full min-w-0 items-center border bg-muted/40 pl-2 text-[11px]"
          >
            <span className="min-w-0 truncate" onMouseEnter={clipTitle(text)}>
              {text}
            </span>
            <button
              type="button"
              data-chip-remove={kind}
              aria-label={`Remove filter ${text}`}
              className="flex size-6 shrink-0 cursor-pointer items-center justify-center text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => onRemove(kind)}
            >
              <XIcon aria-hidden className="size-3" />
            </button>
          </span>
        );
      })}
      {kinds.length >= 2 && (
        <Button variant="ghost" size="xs" onClick={onClearAll}>
          Clear filters
        </Button>
      )}
    </div>
  );
}
