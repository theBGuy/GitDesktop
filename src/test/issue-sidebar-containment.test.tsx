import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { JiraIssueSidebar } from "@/features/issues/JiraIssueSidebar";
import { IssueRail } from "@/features/issues/RemoteIssueViewParts";
import type { JiraIssueDetails } from "@/lib/jira/types";

/** jsdom has no layout, so the class is the pin: an `sr-only` copy is absolutely
 *  positioned, and one in a scroller that isn't positioned grows the detail column
 *  around it, which then scrolls into blank space. */
function expectContainsHiddenCopies(aside: HTMLElement) {
  expect(aside).toHaveClass("overflow-y-auto", "relative");
}

const JIRA: JiraIssueDetails = {
  key: "PROJ-7",
  summary: "Jira seven",
  statusName: "In Progress",
  statusCategory: "indeterminate",
  issueTypeName: "Task",
  issueTypeIconUrl: "",
  priorityName: "Medium",
  assignee: null,
  labels: [],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  url: "https://acme.atlassian.net/browse/PROJ-7",
  storyPoints: null,
  sprintName: null,
  sprintState: null,
  parent: null,
  components: [],
  fixVersions: [],
  reporter: null,
  dueDate: null,
  resolutionName: null,
  descriptionMd: "Jira words",
  comments: [],
  viewerAccountId: null,
  timeTracking: null,
  worklogs: [],
  worklogsTotal: 0,
};

it("the issue sidebar keeps its hidden copies in its own scroller", () => {
  render(
    <IssueRail rows={[{ key: "a", when: true, render: () => <p>A row</p> }]} />,
  );
  expectContainsHiddenCopies(screen.getByRole("complementary"));
});

it("the Jira sidebar keeps its hidden copies in its own scroller", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <JiraIssueSidebar
        repoPath="C:/repo"
        issueKey={JIRA.key}
        link={null}
        issue={JIRA}
        canAssign={false}
        canSchedule={false}
        canEditIssue={false}
        canLogWork={false}
        canEditOwnWorklogs={false}
        canDeleteOwnWorklogs={false}
        canEditAllWorklogs={false}
        canDeleteAllWorklogs={false}
        className="transition-opacity"
      />
    </QueryClientProvider>,
  );
  expectContainsHiddenCopies(screen.getByRole("complementary"));
});
