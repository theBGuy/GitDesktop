// Publish of a local issue that another checkout has closed, over the real issue store and a
// full disk: the refusal is what the user hears, not the disk.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { PromoteLocalIssueDialog } from "@/features/issues/PromoteLocalIssueDialog";
import { forgeIssueCreate, forgeStatus } from "@/lib/git/api";
import type { ForgeStatus } from "@/lib/git/types";
import { type LocalIssue, reloadLocalIssues } from "@/lib/issues/local";
import {
  jiraIssueCreate,
  jiraIssueTypes,
  jiraPermissions,
} from "@/lib/jira/api";
import type { JiraPermissions } from "@/lib/jira/types";
import { useUiStore } from "@/lib/stores/ui";
import { putFile } from "./fixtures/settings-disk";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);
vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgeIssueCreate: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (repo: string) => repo,
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: async () => ({
    siteHost: "acme.atlassian.net",
    projectKey: "PROJ",
    projectName: "Project",
  }),
}));
vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraPermissions: vi.fn(),
  jiraIssueTypes: vi.fn(),
  jiraIssueCreate: vi.fn(),
}));

const REPO = "C:/repo";
const ISSUE: LocalIssue = {
  id: "issue-1",
  title: "Bug",
  body: "",
  status: "open",
  labels: [],
  comments: [],
  createdAt: "2026-11-01T00:00:00Z",
};
const OPEN = JSON.stringify({ [REPO]: [ISSUE] });
const CLOSED = JSON.stringify({ [REPO]: [{ ...ISSUE, status: "closed" }] });

beforeEach(() => {
  vi.clearAllMocks();
  useUiStore.setState({ repoPath: REPO });
  vi.mocked(jiraIssueTypes).mockResolvedValue([
    { id: "10001", name: "Task", iconUrl: "", subtask: false },
  ]);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

it.each([
  ["GitHub", true],
  ["Jira", false],
])(
  "a refused Publish to %s says that the issue isn't open",
  async (where, toForge) => {
    vi.mocked(forgeStatus).mockResolvedValue({
      provider: "github",
      installed: true,
      authenticated: true,
      repo: "me/project",
      host: "github.com",
      login: "me",
      capabilities: {},
      implemented: { issueCreate: toForge },
    } as unknown as ForgeStatus);
    vi.mocked(jiraPermissions).mockResolvedValue({
      createIssues: !toForge,
    } as JiraPermissions);
    const file = putFile("local-issues.json", OPEN);
    await reloadLocalIssues();
    file.text = CLOSED;
    file.isSaveFailing = true;
    const error = vi.spyOn(toast, "error").mockImplementation(() => "");
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <PromoteLocalIssueDialog
          repoPath={REPO}
          issue={ISSUE}
          open
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const publish = await screen.findByRole("button", {
      name: `Publish to ${where}`,
    });
    await waitFor(() => expect(publish).not.toHaveAttribute("aria-disabled"));
    await userEvent.click(publish);
    await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(error.mock.calls[0][0]).toBe(
      "This issue is no longer open, so it wasn't published.",
    );
    expect(file.text).toBe(CLOSED);
    expect(forgeIssueCreate).not.toHaveBeenCalled();
    expect(jiraIssueCreate).not.toHaveBeenCalled();
  },
);
