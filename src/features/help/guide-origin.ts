import type { GuideOrigin, GuidePlace } from "@/lib/stores/ui";
import type { GuideSection } from "./content";

/** The page the guide opens on, by where it was opened from. */
export const ORIGIN_PAGE: Record<GuideOrigin, string> = {
  changes: "changes",
  history: "history",
  compare: "branches",
  pulls: "pull-requests",
  issues: "issues",
  projects: "projects",
  discussions: "discussions",
  actions: "actions",
  findings: "findings",
  tags: "releases",
  insights: "insights",
  "code-todos": "code-todos",
  tasks: "tasks",
  agent: "agent",
  welcome: "getting-started",
  settings: "settings",
  explore: "explore",
  mywork: "my-work",
};

/**
 * The page to open on, out of the visible `sections`: the one last left, else the
 * origin's own. Hide AI can have removed either one since.
 */
export function openingPage(
  sections: GuideSection[],
  origin: GuideOrigin,
  place: GuidePlace | null,
): GuideSection {
  return (
    sections.find((s) => s.id === place?.page) ??
    sections.find((s) => s.id === ORIGIN_PAGE[origin]) ??
    sections[0]
  );
}
