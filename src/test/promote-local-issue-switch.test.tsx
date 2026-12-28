// A running Publish of a local issue across a repository switch: the issue view stays mounted
// and takes the other repository's props, and the run goes on where it was pressed.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { LocalIssueView } from "@/features/issues/LocalIssueView";
import { focusIsLost } from "@/lib/focus-lost";
import { forgeIssueCreate, forgeStatus } from "@/lib/git/api";
import type { ForgeStatus } from "@/lib/git/types";
import {
  type LocalIssue,
  listLocalIssues,
  updateLocalIssue,
} from "@/lib/issues/local";
import { localIssueKey } from "@/lib/issues/queries";
import {
  jiraIssueCreate,
  jiraIssueTypes,
  jiraPermissions,
} from "@/lib/jira/api";
import { getJiraLink } from "@/lib/jira/store";
import type { JiraPermissions } from "@/lib/jira/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("sonner", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
  },
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgeIssueCreate: vi.fn(),
}));
// Plugin-store reads bypass the rejecting transport, so each is mocked here.
vi.mock("@/lib/issues/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/issues/local")>()),
  listLocalIssues: vi.fn(),
  updateLocalIssue: vi.fn(),
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(),
}));
vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraPermissions: vi.fn(),
  jiraIssueTypes: vi.fn(),
  jiraIssueCreate: vi.fn(),
}));

const REPO = "C:/repo";
const OTHER_REPO = "C:/other";
const PROJECT = { [REPO]: "PROJ", [OTHER_REPO]: "OTHER" };
const CREATED = { number: 7, url: "https://x.test/7" };

const issue = (id: string, title: string): LocalIssue => ({
  id,
  title,
  body: "",
  status: "open",
  labels: [],
  comments: [],
  createdAt: "2026-01-01T00:00:00Z",
});
const OTHER = issue("b", "Issue in the other repository");

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}
const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));

/** The stored issue of each repository. */
let stores: Record<string, LocalIssue>;

/** Where Publish can go: the forge, each repository's own linked Jira project, or either. */
function publishesTo(where: "forge" | "jira" | "both") {
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    installed: true,
    authenticated: true,
    repo: "me/project",
    host: "github.com",
    login: "me",
    capabilities: {},
    implemented: { issueCreate: where !== "jira" },
  } as unknown as ForgeStatus);
  vi.mocked(getJiraLink).mockImplementation(async (repo) =>
    where !== "forge"
      ? {
          siteHost: "acme.atlassian.net",
          projectKey: PROJECT[repo as keyof typeof PROJECT],
          projectName: "Project",
        }
      : null,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  stores = { [REPO]: issue("a", "Issue A"), [OTHER_REPO]: OTHER };
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(listLocalIssues).mockImplementation(async (repo) => [stores[repo]]);
  vi.mocked(updateLocalIssue)
    .mockReset()
    .mockImplementation(async (repo, id, mutate) => {
      // As the store: a write for an issue of another repository finds none.
      if (stores[repo].id !== id) throw new Error(`no local issue ${id}`);
      stores[repo] = mutate(stores[repo]);
      return stores[repo];
    });
  vi.mocked(forgeIssueCreate).mockReset();
  vi.mocked(jiraIssueCreate).mockReset();
  vi.mocked(jiraPermissions).mockResolvedValue({
    createIssues: true,
  } as JiraPermissions);
  vi.mocked(jiraIssueTypes).mockResolvedValue([
    { id: "10001", name: "Task", iconUrl: "", subtask: false },
  ]);
  publishesTo("forge");
});

afterAll(() => expect(unmockedCommands).toEqual([]));

/** The view over the first repository's issue. `switchAway` moves it to the other one's, as
 *  the app does: the same view, with other props. */
async function open() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  onTestFinished(() => client.clear());
  // Read already, so no loading page stands between the two and unmounts the dialog.
  client.setQueryData(localIssueKey(OTHER_REPO), [stores[OTHER_REPO]]);
  const ui = (repo: string, id: string) => (
    <QueryClientProvider client={client}>
      <LocalIssueView repoPath={repo} id={id} />
    </QueryClientProvider>
  );
  const select = (repoPath: string, id: string) =>
    act(() =>
      useUiStore.setState({ repoPath, selectedIssue: { kind: "local", id } }),
    );
  select(REPO, "a");
  const { rerender } = render(ui(REPO, "a"));
  await screen.findByRole("heading", { name: /Issue A/ });
  return async () => {
    const { id, title } = stores[OTHER_REPO];
    select(OTHER_REPO, id);
    rerender(ui(OTHER_REPO, id));
    await screen.findByRole("heading", { name: new RegExp(title) });
  };
}

async function openPublish() {
  await userEvent.click(
    await screen.findByRole("button", { name: /^Publish( to |$)/ }),
  );
  return screen.findByRole("dialog");
}

/** The dialog's own Publish, once nothing holds it. */
async function confirmOf(dialog: HTMLElement) {
  const confirm = within(dialog).getByRole("button", { name: /Publish to / });
  await waitFor(() => expect(confirm).not.toHaveAttribute("aria-disabled"));
  return confirm;
}

/** Holds the next write of a local issue until it is let go. */
function holdClose() {
  const close = deferred<void>();
  const write = vi.mocked(updateLocalIssue).getMockImplementation();
  vi.mocked(updateLocalIssue).mockImplementationOnce(async (...args) => {
    await close.promise;
    return write?.(...args) as Promise<LocalIssue>;
  });
  return close;
}

/** The first repository's issue is closed and linked to `url`; the other one's issue, its open
 *  `dialog` and the selection are as they were. */
async function expectOnlyFirstPublished(url: string, dialog: HTMLElement) {
  expect(stores[REPO].status).toBe("closed");
  expect(stores[REPO].comments.map((c) => c.body)).toEqual([
    expect.stringContaining(url),
  ]);
  expect(stores[OTHER_REPO]).toBe(OTHER);
  expect(dialog).toBeInTheDocument();
  await confirmOf(dialog);
  expect(useUiStore.getState().selectedIssue).toEqual({
    kind: "local",
    id: "b",
  });
}

describe("LocalIssueView, Publish across a repository switch", () => {
  it("a close that lands after the switch goes on in the repository it was pressed in", async () => {
    const close = holdClose();
    vi.mocked(forgeIssueCreate).mockResolvedValue(CREATED as never);
    const switchAway = await open();
    await userEvent.click(await confirmOf(await openPublish()));
    await waitFor(() => expect(updateLocalIssue).toHaveBeenCalledTimes(1));
    await switchAway();
    const dialog = await openPublish();
    await act(async () => close.resolve());
    await waitFor(() => expect(forgeIssueCreate).toHaveBeenCalledTimes(1));
    expect(vi.mocked(forgeIssueCreate).mock.calls[0].slice(0, 2)).toEqual([
      REPO,
      "Issue A",
    ]);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await expectOnlyFirstPublished(CREATED.url, dialog);
  });

  it("a close that lands after the switch creates in the Jira project of the repository it was pressed in", async () => {
    publishesTo("jira");
    const close = holdClose();
    const url = "https://acme.atlassian.net/browse/PROJ-9";
    vi.mocked(jiraIssueCreate).mockResolvedValue({
      key: "PROJ-9",
      url,
    } as Awaited<ReturnType<typeof jiraIssueCreate>>);
    const switchAway = await open();
    await userEvent.click(await confirmOf(await openPublish()));
    await waitFor(() => expect(updateLocalIssue).toHaveBeenCalledTimes(1));
    await switchAway();
    // Its button shows once the other repository's own link has been read.
    const dialog = await openPublish();
    await act(async () => close.resolve());
    await waitFor(() => expect(jiraIssueCreate).toHaveBeenCalledTimes(1));
    expect(vi.mocked(jiraIssueCreate).mock.calls[0].slice(0, 4)).toEqual([
      "acme.atlassian.net",
      PROJECT[REPO],
      "10001",
      "Issue A",
    ]);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(forgeIssueCreate).not.toHaveBeenCalled();
    await expectOnlyFirstPublished(url, dialog);
  });

  it("a create that fails after the switch opens the issue it closed again", async () => {
    const create = deferred<never>();
    vi.mocked(forgeIssueCreate).mockReturnValue(create.promise);
    const switchAway = await open();
    await userEvent.click(await confirmOf(await openPublish()));
    await waitFor(() => expect(forgeIssueCreate).toHaveBeenCalledTimes(1));
    expect(stores[REPO].status).toBe("closed");
    await switchAway();
    await act(async () => create.reject({ kind: "gh", message: "HTTP 500" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    // The error names the repository, which is no longer the one on screen.
    expect(toast.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ description: "In repo" }),
    );
    expect(stores[REPO]).toMatchObject({ status: "open", comments: [] });
    expect(stores[REPO].closedAt).toBeUndefined();
    expect(stores[OTHER_REPO]).toBe(OTHER);
  });

  it("a dialog that is open at the switch goes, and leaves the page usable and focused", async () => {
    const switchAway = await open();
    await openPublish();
    await switchAway();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(document.querySelector("[inert], [data-base-ui-inert]")).toBeNull();
    expect(focusIsLost()).toBe(false);
    // Nothing of the old dialog holds the new one.
    await confirmOf(await openPublish());
    expect(updateLocalIssue).not.toHaveBeenCalled();
  });

  it("a dialog that is open goes at a switch to another checkout of the same issue, and opens fresh there", async () => {
    publishesTo("both");
    // Both checkouts list the issue: a sibling worktree shares its id.
    stores[OTHER_REPO] = stores[REPO];
    const switchAway = await open();
    const jira = (dialog: HTMLElement) =>
      within(dialog).findByRole("button", { name: "Jira" });
    const first = await jira(await openPublish());
    await userEvent.click(first);
    expect(first).toHaveAttribute("aria-pressed", "true");
    await switchAway();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await jira(await openPublish())).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it.each(["forge", "jira"] as const)(
    "an issue whose publish to %s runs in another checkout isn't published again from a list that still has it open",
    async (where) => {
      publishesTo(where);
      const create = { forge: forgeIssueCreate, jira: jiraIssueCreate }[where];
      vi.mocked(create).mockReturnValue(new Promise<never>(() => undefined));
      const listed = stores[REPO];
      stores[OTHER_REPO] = listed;
      let shared = listed;
      vi.mocked(listLocalIssues).mockImplementation(async (repo) => [
        repo === OTHER_REPO ? listed : shared,
      ]);
      vi.mocked(updateLocalIssue).mockImplementation(
        async (_repo, _id, mutate) => {
          shared = mutate(shared);
          return shared;
        },
      );
      const switchAway = await open();
      await userEvent.click(await confirmOf(await openPublish()));
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      const closed = shared;
      expect(closed.status).toBe("closed");
      await switchAway();
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      const dialog = await openPublish();
      await userEvent.click(await confirmOf(dialog));
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(
        "This issue is no longer open, so it wasn't published.",
      );
      expect(create).toHaveBeenCalledTimes(1);
      expect(shared).toBe(closed);
      expect(dialog).toBeInTheDocument();
    },
  );

  it.each(["forge", "jira"] as const)(
    "a publish to %s that fails opens the issue again, though the page it was pressed on lists it as closed",
    async (where) => {
      publishesTo(where);
      const create = { forge: forgeIssueCreate, jira: jiraIssueCreate }[where];
      const first = deferred<never>();
      vi.mocked(create)
        .mockReturnValueOnce(first.promise)
        .mockRejectedValueOnce({ kind: "gh", message: "HTTP 500" });
      const listed = stores[REPO];
      stores[OTHER_REPO] = listed;
      let shared = listed;
      // The other checkout's list is older until its own press has it read again.
      let isOlder = true;
      vi.mocked(listLocalIssues).mockImplementation(async (repo) => [
        repo === OTHER_REPO && isOlder ? listed : shared,
      ]);
      vi.mocked(updateLocalIssue).mockImplementation(
        async (_repo, _id, mutate) => {
          shared = mutate(shared);
          return shared;
        },
      );
      const switchAway = await open();
      await userEvent.click(await confirmOf(await openPublish()));
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      await switchAway();
      const dialog = await openPublish();
      const confirm = await confirmOf(dialog);
      isOlder = false;
      await userEvent.click(confirm);
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      // Behind the dialog, the page now shows the issue as closed.
      await screen.findByRole("button", { name: "Reopen", hidden: true });

      await act(async () => first.reject({ kind: "gh", message: "HTTP 500" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
      expect(shared.status).toBe("open");
      expect(
        screen.getByRole("button", { name: "Reopen", hidden: true }),
      ).toBeInTheDocument();

      await userEvent.click(await confirmOf(dialog));
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(3));
      expect(create).toHaveBeenCalledTimes(2);
      expect(shared.status).toBe("open");
      expect(shared.closedAt).toBeUndefined();
    },
  );
});
