import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PromoteLocalIssueDialog } from "@/features/issues/PromoteLocalIssueDialog";
import { mayHaveLanded, presentError } from "@/lib/error-summary";
import {
  forgeIssueComment,
  forgeIssueCreate,
  forgeStatus,
} from "@/lib/git/api";
import { type LocalIssue, updateLocalIssue } from "@/lib/issues/local";
import {
  jiraIssueComment,
  jiraIssueCreate,
  jiraIssueTypes,
  jiraPermissions,
} from "@/lib/jira/api";
import { getJiraLink, type JiraLink } from "@/lib/jira/store";
import type { JiraPermissions } from "@/lib/jira/types";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  // Never answered: the destination stays the forge and nothing gates on it.
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  forgeIssueCreate: vi.fn(),
  forgeIssueComment: vi.fn(async () => ({ failedAttachments: [] })),
}));
vi.mock("@/lib/issues/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/issues/local")>()),
  updateLocalIssue: vi.fn(),
}));
// Spied through; a case overrides the predicate by identity, so no Rust sentence
// is spelled here (its meaning is pinned where it is defined).
vi.mock("@/lib/error-summary", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/error-summary")>();
  return { ...real, mayHaveLanded: vi.fn(real.mayHaveLanded) };
});
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(async () => null),
}));
vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraPermissions: vi.fn(),
  jiraIssueTypes: vi.fn(),
  jiraIssueCreate: vi.fn(),
  jiraIssueComment: vi.fn(),
}));
// A landed promote sets the origin lens, which persists.
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  saveRepoLens: vi.fn(async () => undefined),
}));

const REPO = "C:/repo";

const ISSUE: LocalIssue = {
  id: "issue-1",
  title: "Bug",
  body: "",
  status: "open",
  labels: [],
  comments: [{ id: "c1", body: "Carry me", createdAt: "2026-11-01T00:00:00Z" }],
  createdAt: "2026-11-01T00:00:00Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  useUiStore.setState({
    repoPath: REPO,
    selectedIssue: { kind: "local", id: ISSUE.id },
  });
  vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("PromoteLocalIssueDialog over an issue whose number couldn't be read", () => {
  it.each([
    {
      variant: "with comments to carry",
      issue: ISSUE,
      title:
        "Opened issue, but its number couldn't be read. Its comments weren't carried over and the local issue isn't linked to it.",
    },
    {
      variant: "with no comments",
      issue: { ...ISSUE, comments: [] },
      title:
        "Opened issue, but its number couldn't be read. The local issue isn't linked to it.",
    },
  ])(
    "warns it opened $variant, and links, comments on and selects nothing",
    async ({ issue, title: expected }) => {
      const url = "https://github.com/me/project/issues/new";
      vi.mocked(updateLocalIssue).mockResolvedValue({
        ...issue,
        status: "closed",
      });
      vi.mocked(forgeIssueCreate).mockResolvedValue({
        number: 0,
        url,
      } as never);
      const success = vi.spyOn(toast, "success").mockImplementation(() => "");
      const warning = vi.spyOn(toast, "warning").mockImplementation(() => "");
      const onOpenChange = vi.fn();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={client}>
          <PromoteLocalIssueDialog
            repoPath={REPO}
            issue={issue}
            open
            onOpenChange={onOpenChange}
          />
        </QueryClientProvider>,
      );
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: /Publish to / }));
      await waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
      expect(success).not.toHaveBeenCalled();
      const [title, options] = warning.mock.calls[0];
      expect(title).toBe(expected);
      expect(options).toMatchObject({
        description: url,
        action: { label: "View" },
      });
      // The local close is the only local write: no back-link follows it.
      expect(updateLocalIssue).toHaveBeenCalledTimes(1);
      expect(forgeIssueComment).not.toHaveBeenCalled();
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(useUiStore.getState().selectedIssue).toEqual({
        kind: "local",
        id: ISSUE.id,
      });
    },
  );
});

describe("PromoteLocalIssueDialog over a promote that lands", () => {
  it("a promoted issue opens with the align armed", async () => {
    // The file never resets the store, so the flag starts down here.
    useUiStore.setState({ pendingIssueAlign: false });
    const url = "https://github.com/me/project/issues/12";
    vi.mocked(updateLocalIssue).mockResolvedValue({
      ...ISSUE,
      status: "closed",
    });
    vi.mocked(forgeIssueCreate).mockResolvedValue({
      number: 12,
      url,
    } as never);
    vi.spyOn(toast, "success").mockImplementation(() => "");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <PromoteLocalIssueDialog
          repoPath={REPO}
          issue={ISSUE}
          open
          onOpenChange={() => undefined}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
      expect.stringContaining(
        "If GitDesktop can't read the new issue's number",
      ),
    );
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /Publish to / }));
    await waitFor(() =>
      expect(useUiStore.getState().selectedIssue).toEqual({
        kind: "remote",
        id: "12",
      }),
    );
    expect(useUiStore.getState().pendingIssueAlign).toBe(true);
  });
});

describe("PromoteLocalIssueDialog over a promote to Jira that lands", () => {
  const LINK: JiraLink = {
    siteHost: "acme.atlassian.net",
    projectKey: "PROJ",
    projectName: "Project",
  };

  afterEach(() => {
    vi.mocked(getJiraLink).mockImplementation(async () => null);
  });

  it("a Jira issue promoted from a local one opens with the align armed", async () => {
    useUiStore.setState({ pendingIssueAlign: false });
    vi.mocked(getJiraLink).mockResolvedValue(LINK);
    vi.mocked(jiraPermissions).mockResolvedValue({
      createIssues: true,
    } as JiraPermissions);
    vi.mocked(jiraIssueTypes).mockResolvedValue([
      { id: "10001", name: "Task", iconUrl: "", subtask: false },
    ]);
    vi.mocked(jiraIssueCreate).mockResolvedValue({
      key: "PROJ-9",
      url: "https://acme.atlassian.net/browse/PROJ-9",
    } as Awaited<ReturnType<typeof jiraIssueCreate>>);
    vi.mocked(jiraIssueComment).mockResolvedValue(
      {} as Awaited<ReturnType<typeof jiraIssueComment>>,
    );
    vi.mocked(updateLocalIssue).mockResolvedValue({
      ...ISSUE,
      status: "closed",
    });
    vi.spyOn(toast, "success").mockImplementation(() => "");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <PromoteLocalIssueDialog
          repoPath={REPO}
          issue={ISSUE}
          open
          onOpenChange={() => undefined}
        />
      </QueryClientProvider>,
    );
    const publish = await screen.findByRole("button", {
      name: /Publish to Jira/,
    });
    // Held (focusable, aria-disabled) until the project's issue types load.
    await waitFor(() => {
      expect(publish).toBeEnabled();
      expect(publish).not.toHaveAttribute("aria-disabled", "true");
    });
    // Jira links by key, so the numberless note stays off its description.
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAccessibleDescription(
      expect.stringContaining("then linked to the new issue"),
    );
    expect(dialog).not.toHaveAccessibleDescription(
      expect.stringContaining("number"),
    );
    await userEvent.setup().click(publish);
    await waitFor(() =>
      expect(useUiStore.getState().selectedIssue).toEqual({
        kind: "jira",
        id: "PROJ-9",
      }),
    );
    expect(jiraIssueComment).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().pendingIssueAlign).toBe(true);
  });
});

describe("PromoteLocalIssueDialog when the create and the reopen both fail (T30)", () => {
  const rejection = { kind: "timeout", message: "may have landed" };
  const REOPEN =
    "The local issue couldn't be reopened — reopen it from its view.";

  /** The close lands, the forge create rejects, the reopen rejects too. */
  async function failBoth() {
    vi.mocked(updateLocalIssue)
      .mockResolvedValueOnce({ ...ISSUE, status: "closed" })
      .mockRejectedValueOnce(new Error("reopen refused"));
    vi.mocked(forgeIssueCreate).mockRejectedValueOnce(rejection);
    const error = vi.spyOn(toast, "error").mockImplementation(() => "");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <PromoteLocalIssueDialog
          repoPath={REPO}
          issue={ISSUE}
          open
          onOpenChange={() => undefined}
        />
      </QueryClientProvider>,
    );
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /Publish to / }));
    await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(updateLocalIssue).toHaveBeenCalledTimes(2);
    return error.mock.calls[0] as [string, { description?: string }];
  }

  it("titles the toast with the error alone when the write may have landed", async () => {
    vi.mocked(mayHaveLanded).mockImplementation((e) => e === rejection);
    const [title, options] = await failBoth();
    expect(title).toBe(presentError(rejection).summary);
    expect(options.description).toBe(REOPEN);
  });

  it("says the issue wasn't created when the write can't have landed", async () => {
    vi.mocked(mayHaveLanded).mockImplementation(() => false);
    const [title, options] = await failBoth();
    expect(title).toBe(
      `Couldn't create the GitHub issue: ${presentError(rejection).summary}`,
    );
    expect(options.description).toBe(REOPEN);
  });
});
