import { describe, expect, it } from "vitest";
import {
  eventFacetLabel,
  statusFacetLabel,
} from "@/features/actions/RunFilterChips";
import { EVENT_FACETS, STATUS_FACETS } from "@/features/actions/run-filters";
import { statusLabel } from "@/features/actions/status";

describe("GitLab status facet labels", () => {
  it("name finished statuses exactly as the run rows do", () => {
    // The (status, conclusion) pairs map_ci_status in forge/gitlab.rs gives rows.
    const rows: [string, string, string][] = [
      ["success", "completed", "success"],
      ["failed", "completed", "failure"],
      ["canceled", "completed", "cancelled"],
      ["skipped", "completed", "skipped"],
      ["manual", "completed", "action_required"],
    ];
    for (const [value, status, conclusion] of rows)
      expect(statusFacetLabel("gitlab", value)).toBe(
        statusLabel(status, conclusion),
      );
    expect(statusFacetLabel("gitlab", "canceled")).toBe("Cancelled");
    expect(statusFacetLabel("gitlab", "success")).toBe("Succeeded");
  });

  it("keep every option distinct", () => {
    const labels = STATUS_FACETS.gitlab.map((v) =>
      statusFacetLabel("gitlab", v),
    );
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe("Bitbucket event facet labels", () => {
  it("name each trigger type as friendly_trigger names the run rows", () => {
    // friendly_trigger in forge/bitbucket.rs.
    expect(eventFacetLabel("bitbucket", "PUSH")).toBe("Push");
    expect(eventFacetLabel("bitbucket", "MANUAL")).toBe("Manual");
    expect(eventFacetLabel("bitbucket", "SCHEDULED")).toBe("Scheduled");
    expect(eventFacetLabel("bitbucket", "PARENT_STEP")).toBe("Parent step");
  });

  it("label every listed value, so a new one cannot print raw", () => {
    for (const v of EVENT_FACETS.bitbucket)
      expect(eventFacetLabel("bitbucket", v), v).not.toBe(v);
  });

  it("leave GitHub and unknown values as they are", () => {
    expect(eventFacetLabel("github", "pull_request")).toBe("pull_request");
    expect(eventFacetLabel(undefined, "PUSH")).toBe("PUSH");
    expect(eventFacetLabel("bitbucket", "NOVEL")).toBe("NOVEL");
  });
});

describe("GitLab event facet labels", () => {
  it("name each source as friendly_source names the run rows", () => {
    // friendly_source in forge/gitlab.rs, but the two external sources stay
    // distinct: the rows fold both into "External".
    const labels: [string, string][] = [
      ["push", "Push"],
      ["web", "Manual"],
      ["schedule", "Schedule"],
      ["merge_request_event", "Merge request"],
      ["trigger", "Trigger"],
      ["pipeline", "Multi-project"],
      ["api", "API"],
      ["external", "External"],
      ["external_pull_request_event", "External pull request"],
    ];
    for (const [value, label] of labels)
      expect(eventFacetLabel("gitlab", value)).toBe(label);
  });

  it("keep the sources the rows print raw", () => {
    for (const value of [
      "chat",
      "webide",
      "parent_pipeline",
      "ondemand_dast_scan",
      "ondemand_dast_validation",
      "security_orchestration_policy",
    ])
      expect(eventFacetLabel("gitlab", value)).toBe(value);
  });
});

describe("event facet labels per forge", () => {
  it("never give two options of one forge the same label", () => {
    for (const forge of ["github", "gitlab", "bitbucket"] as const) {
      const labels = EVENT_FACETS[forge].map((v) => eventFacetLabel(forge, v));
      expect(new Set(labels).size, forge).toBe(labels.length);
    }
  });
});

describe("label lookups", () => {
  it("read only a table's own entries, never an inherited member", () => {
    for (const key of ["__proto__", "constructor", "toString"]) {
      for (const forge of ["github", "gitlab", "bitbucket"] as const) {
        expect(eventFacetLabel(forge, key), `${forge} event`).toBe(key);
        expect(statusFacetLabel(forge, key), `${forge} status`).toEqual(
          expect.any(String),
        );
      }
      expect(eventFacetLabel("gitlab", key)).toBe(key);
      expect(statusFacetLabel("gitlab", key)).toBe(key);
      expect(statusFacetLabel("bitbucket", key)).toBe(key);
    }
  });
});
