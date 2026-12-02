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

  it("leave GitHub, GitLab and unknown values as they are", () => {
    expect(eventFacetLabel("github", "pull_request")).toBe("pull_request");
    expect(eventFacetLabel("gitlab", "merge_request_event")).toBe(
      "merge_request_event",
    );
    expect(eventFacetLabel("gitlab", "PUSH")).toBe("PUSH");
    expect(eventFacetLabel(undefined, "PUSH")).toBe("PUSH");
    expect(eventFacetLabel("bitbucket", "NOVEL")).toBe("NOVEL");
  });
});
