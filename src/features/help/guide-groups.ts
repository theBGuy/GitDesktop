import type { GuideSection } from "./content";

export type GuideGroupId = GuideSection["group"];

/** The page list's groups and their pages, in the order they are shown. It is
 *  separate from `GUIDE_SECTIONS`, whose array order is not the reading order. */
export const GUIDE_GROUPS: readonly {
  id: GuideGroupId;
  label: string;
  pages: readonly string[];
}[] = [
  {
    id: "start",
    label: "Start here",
    pages: [
      "getting-started",
      "repositories",
      "explore",
      "my-work",
      "keyboard",
    ],
  },
  {
    id: "git",
    label: "Everyday Git",
    pages: ["changes", "history", "branches", "syncing", "hooks", "code-todos"],
  },
  {
    id: "hosting",
    label: "Pull requests and hosting",
    pages: [
      "pull-requests",
      "issues",
      "projects",
      "discussions",
      "actions",
      "releases",
      "findings",
      "insights",
      "bitbucket",
      "repo-settings",
    ],
  },
  { id: "ai", label: "AI", pages: ["agent", "ai"] },
  { id: "app", label: "App", pages: ["tasks", "settings"] },
];

export interface GuideNavGroup {
  id: GuideGroupId;
  label: string;
  sections: GuideSection[];
}

/**
 * The visible sections in guide order, by group. A group with none is left out,
 * and a section the table doesn't list goes last in its group rather than missing.
 */
export function guideNav(sections: GuideSection[]): GuideNavGroup[] {
  return GUIDE_GROUPS.map(({ id, label, pages }) => {
    const rank = (s: GuideSection) => {
      const at = pages.indexOf(s.id);
      return at === -1 ? pages.length : at;
    };
    return {
      id,
      label,
      sections: sections
        .filter((s) => s.group === id)
        .sort((a, b) => rank(a) - rank(b)),
    };
  }).filter((group) => group.sections.length > 0);
}
