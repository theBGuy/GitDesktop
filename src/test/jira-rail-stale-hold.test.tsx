// The Jira side panel after an issue switch: while the previous issue is still
// painted, its edit controls name the loading reason and write nothing; once the
// selected issue is painted they work and write to it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JiraIssueSidebar } from "@/features/issues/JiraIssueSidebar";
import { JiraIssueView } from "@/features/issues/JiraIssueView";
import { ISSUE_SWITCH_LOADING_REASON } from "@/features/issues/RemoteIssueViewParts";
import {
  jiraCommentDelete,
  jiraCommentEdit,
  jiraIssueAssign,
  jiraIssueSetDueDate,
  jiraIssueSetLabels,
  jiraIssueSetOriginalEstimate,
  jiraIssueSetPriority,
  jiraIssueSetRemainingEstimate,
  jiraIssueTransition,
  jiraIssueTransitions,
  jiraIssueTransitionTo,
  jiraIssueView,
  jiraLabels,
  jiraPermissions,
  jiraPriorities,
  jiraUserSearch,
  jiraWorklogAdd,
  jiraWorklogDelete,
  jiraWorklogUpdate,
} from "@/lib/jira/api";
import { getJiraLink, type JiraLink } from "@/lib/jira/store";
import type { JiraIssueDetails, JiraPermissions } from "@/lib/jira/types";
import {
  ACT_PENDING_REASON,
  SAVING_LAST_CHANGE_REASON,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { holdExitAnimations } from "@/test/hold-exit-animations";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/open-external-url", () => ({ openExternalUrl: vi.fn() }));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(),
}));
vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraIssueView: vi.fn(),
  jiraPermissions: vi.fn(),
  jiraPriorities: vi.fn(),
  jiraLabels: vi.fn(),
  jiraUserSearch: vi.fn(),
  jiraIssueTransitions: vi.fn(),
  jiraIssueTransition: vi.fn(),
  jiraIssueTransitionTo: vi.fn(),
  jiraIssueSetPriority: vi.fn(),
  jiraIssueAssign: vi.fn(),
  jiraIssueSetDueDate: vi.fn(),
  jiraIssueSetLabels: vi.fn(),
  jiraIssueSetOriginalEstimate: vi.fn(),
  jiraIssueSetRemainingEstimate: vi.fn(),
  jiraWorklogAdd: vi.fn(),
  jiraWorklogUpdate: vi.fn(),
  jiraWorklogDelete: vi.fn(),
  jiraCommentDelete: vi.fn(),
  jiraCommentEdit: vi.fn(),
}));

// jsdom has no layout: the comment editor scrolls itself into view on focus.
Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repo";
const SITE = "acme.atlassian.net";
const LINK: JiraLink = {
  siteHost: SITE,
  projectKey: "PROJ",
  projectName: "Project",
};
const WRITES = [
  jiraIssueTransition,
  jiraIssueTransitionTo,
  jiraIssueSetPriority,
  jiraIssueAssign,
  jiraIssueSetDueDate,
  jiraIssueSetLabels,
  jiraIssueSetOriginalEstimate,
  jiraIssueSetRemainingEstimate,
  jiraWorklogAdd,
  jiraWorklogUpdate,
  jiraWorklogDelete,
  jiraCommentDelete,
  jiraCommentEdit,
];
const DURATION_REASON = "Enter a Jira duration like 3h 30m or 1d.";

function issue(key: string, label: string): JiraIssueDetails {
  return {
    key,
    summary: `Summary of ${key}`,
    statusName: "In Progress",
    statusCategory: "indeterminate",
    issueTypeName: "Task",
    issueTypeIconUrl: "",
    priorityName: "Medium",
    assignee: null,
    labels: [label],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    url: `https://${SITE}/browse/${key}`,
    storyPoints: null,
    sprintName: null,
    sprintState: null,
    parent: {
      key: "PROJ-90",
      summary: "The parent",
    } as JiraIssueDetails["parent"],
    components: [],
    fixVersions: [],
    reporter: null,
    dueDate: "2030-01-10",
    resolutionName: null,
    descriptionMd: "Words",
    comments: [
      {
        id: `c-${key}`,
        author: null,
        bodyMd: "A comment",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: null,
      },
    ],
    viewerAccountId: "me",
    timeTracking: {
      originalEstimate: "2d",
      remainingEstimate: "1d",
      timeSpent: null,
      originalEstimateSeconds: 57600,
      remainingEstimateSeconds: 28800,
      timeSpentSeconds: null,
    },
    worklogs: [
      {
        id: "w1",
        author: null,
        timeSpent: "3h",
        timeSpentSeconds: 10800,
        started: "2026-01-01T00:00:00Z",
        commentMd: "Old note",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: null,
      },
    ],
    worklogsTotal: 4,
  };
}
const A = issue("PROJ-1", "from-a");
const B = issue("PROJ-2", "from-b");

let paintB: () => Promise<void>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(getJiraLink).mockResolvedValue(LINK);
  let resolveB: (b: JiraIssueDetails) => void = () => undefined;
  const loadB = new Promise<JiraIssueDetails>((r) => (resolveB = r));
  paintB = () => act(async () => resolveB(B));
  vi.mocked(jiraIssueView).mockImplementation((_site, key) =>
    key === "PROJ-1" ? Promise.resolve(A) : loadB,
  );
  vi.mocked(jiraPermissions).mockResolvedValue({
    transitionIssues: true,
    assignIssues: true,
    scheduleIssues: true,
    editIssues: true,
    workOnIssues: true,
    deleteAllComments: true,
    editAllComments: true,
  } as JiraPermissions);
  vi.mocked(jiraPriorities).mockResolvedValue([
    { id: "1", name: "High", iconUrl: "" },
    { id: "2", name: "Medium", iconUrl: "" },
  ]);
  vi.mocked(jiraLabels).mockResolvedValue(["extra"]);
  vi.mocked(jiraUserSearch).mockResolvedValue([
    { id: "u1", label: "Robin", avatarUrl: "", isBot: false },
  ]);
  vi.mocked(jiraIssueTransitions).mockResolvedValue([
    { id: "31", toStatusName: "Done", toStatusCategory: "done" },
  ] as Awaited<ReturnType<typeof jiraIssueTransitions>>);
  for (const write of WRITES) vi.mocked(write).mockResolvedValue({} as never);
});

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** The view on the first issue, with a switch to the second, which stays
 *  loading until `paintB`. */
async function mountView() {
  const client = newClient();
  const ui = (key: string) => (
    <QueryClientProvider client={client}>
      <JiraIssueView repoPath={REPO} issueKey={key} />
    </QueryClientProvider>
  );
  const view = render(ui("PROJ-1"));
  await screen.findByRole("button", { name: "Edit labels" });
  return {
    client,
    user: userEvent.setup(),
    selectA: () => view.rerender(ui("PROJ-1")),
    showB: () => view.rerender(ui("PROJ-2")),
    selectB: () => {
      view.rerender(ui("PROJ-2"));
      // The switch landed, and the first issue is still what's painted.
      expect(
        screen.getByRole("heading", { hidden: true, name: /PROJ/ }),
      ).toHaveTextContent(/PROJ-2 Summary of PROJ-1/);
    },
  };
}
async function mountHeld() {
  const view = await mountView();
  view.selectB();
  return view;
}
async function mountPaintedB() {
  const view = await mountHeld();
  await paintB();
  await screen.findByRole("heading", { name: /Summary of PROJ-2/ });
  return view;
}

/** The rail alone, whose `stale` flips under a control already in use: the
 *  caller's per-issue key normally rules that out. */
function mountRail() {
  const client = newClient();
  const ui = (stale: boolean) => (
    <QueryClientProvider client={client}>
      <JiraIssueSidebar
        repoPath={REPO}
        issueKey="PROJ-2"
        link={LINK}
        issue={B}
        canAssign
        canSchedule
        canEditIssue
        canLogWork
        canEditOwnWorklogs={false}
        canDeleteOwnWorklogs={false}
        canEditAllWorklogs
        canDeleteAllWorklogs
        stale={stale}
      />
    </QueryClientProvider>
  );
  const view = render(ui(false));
  return {
    user: userEvent.setup(),
    setStale: (stale: boolean) => view.rerender(ui(stale)),
  };
}

/** The view on the first issue, with the second's details and transitions
 *  cached, so `showB` paints it at once and the closing menu keeps its items. */
async function mountWithBCached() {
  const view = await mountPaintedB();
  cacheTransitions(view.client);
  view.selectA();
  await screen.findByRole("heading", { name: /Summary of PROJ-1/ });
  return view;
}
function cacheTransitions(client: QueryClient) {
  client.setQueryData(
    ["repo", REPO, "jira-transitions", SITE, "PROJ-2"],
    [{ id: "31", toStatusName: "Done", toStatusCategory: "done" }],
  );
}
const OTHER_SITE = "other.atlassian.net";
/** Links the repository to a site and waits for that site's reads. */
async function linkTo(client: QueryClient, siteHost: string) {
  await act(async () =>
    client.setQueryData(["jira-link", REPO], { ...LINK, siteHost }),
  );
  await waitFor(() => expect(client.isFetching()).toBe(0));
}
async function openStatusMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(statusMenu());
  return screen.findByRole("menuitem", { name: "Done" });
}
/** Once the last menu is gone, a fresh one writes to the second issue, once. */
async function expectFreshPickOnB(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  await user.click(await openStatusMenu(user));
  await waitFor(() =>
    expect(jiraIssueTransitionTo).toHaveBeenCalledWith(SITE, "PROJ-2", "31"),
  );
  await flush();
  expect(jiraIssueTransitionTo).toHaveBeenCalledTimes(1);
}

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));
async function expectNoWrite() {
  await flush();
  for (const write of WRITES) expect(write).not.toHaveBeenCalled();
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const priority = () => button("Priority: Medium. Change priority");
const labels = () => button("Edit labels");
const log = () => button("Log");
const statusMenu = () => button("Status: In Progress. Change status");
const field = (name: string) =>
  screen.getByLabelText<HTMLInputElement>(name, { selector: "input" });
const assigneeBox = () => screen.getByRole<HTMLInputElement>("combobox");
/** Every Clear in the rail, in order: due date, original, remaining. */
const clears = () => screen.getAllByRole("button", { name: "Clear" });

/** A button held by the loading reason: still a tab stop, and inert. */
async function expectHeldButton(
  user: ReturnType<typeof userEvent.setup>,
  el: HTMLElement,
) {
  expect(el).toHaveAttribute("aria-disabled", "true");
  expect(el).not.toBeDisabled();
  expect(el).toHaveAccessibleDescription(ISSUE_SWITCH_LOADING_REASON);
  await user.click(el);
  act(() => el.focus());
  expect(el).toHaveFocus();
  await user.keyboard("{Enter}");
  await user.keyboard(" ");
}
/** A native input held by the loading reason, which its wrapper carries. */
function expectHeldInput(el: HTMLElement) {
  expect(el).toBeDisabled();
  expect(el.closest("[title]")).toHaveAttribute(
    "title",
    ISSUE_SWITCH_LOADING_REASON,
  );
}
function leaveWith(el: HTMLElement, value: string) {
  fireEvent.change(el, { target: { value } });
  fireEvent.blur(el);
}

describe("while the previous issue is painted", () => {
  it("priority names the loading reason and opens nothing", async () => {
    const { user } = await mountHeld();
    await expectHeldButton(user, priority());
    expect(screen.queryByRole("menu")).toBeNull();
    await expectNoWrite();
  });

  it("labels names the loading reason and its popover doesn't open", async () => {
    const { user } = await mountHeld();
    await expectHeldButton(user, labels());
    expect(
      screen.queryByRole("textbox", { name: "Filter or add a label" }),
    ).toBeNull();
    await expectNoWrite();
  });

  it("assignee names the loading reason and offers no users", async () => {
    const { user } = await mountHeld();
    expectHeldInput(assigneeBox());
    await user.click(assigneeBox());
    const group = assigneeBox().closest<HTMLElement>("[title]");
    expect(group).not.toBeNull();
    const trigger = within(group as HTMLElement).getByRole("button", {
      hidden: true,
    });
    expect(trigger).toBeDisabled();
    await user.click(trigger);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(jiraUserSearch).not.toHaveBeenCalled();
    await expectNoWrite();
  });

  it("the due date and its Clear name the loading reason", async () => {
    const { user } = await mountHeld();
    expectHeldInput(field("Due date"));
    await expectHeldButton(user, clears()[0]);
    leaveWith(field("Due date"), "2031-02-02");
    await expectNoWrite();
  });

  it.each([
    ["Set original estimate", 1],
    ["Set remaining estimate", 2],
  ])("%s and its Clear name the loading reason", async (name, clearIndex) => {
    const { user } = await mountHeld();
    expectHeldInput(field(name));
    await expectHeldButton(user, clears()[clearIndex]);
    leaveWith(field(name), "3d");
    await expectNoWrite();
  });

  it("log work takes a draft, but Enter and Log send nothing", async () => {
    const { user } = await mountHeld();
    await user.type(field("Log work"), "3h{Enter}");
    await user.type(field("Worklog note"), "Pairing{Enter}");
    expect(field("Log work")).toHaveValue("3h");
    expect(field("Worklog note")).toHaveValue("Pairing");
    await expectHeldButton(user, log());
    await expectNoWrite();

    // The draft was typed for the selected issue, so it goes there.
    await paintB();
    await screen.findByRole("heading", { name: /Summary of PROJ-2/ });
    await user.click(log());
    await waitFor(() =>
      expect(jiraWorklogAdd).toHaveBeenCalledWith(
        SITE,
        "PROJ-2",
        "3h",
        "Pairing",
      ),
    );
  });

  it("the parent link and the worklogs' link-out stay live", async () => {
    const { user } = await mountHeld();
    await user.click(button("View all 4 in Jira"));
    expect(openExternalUrl).toHaveBeenCalledWith(A.url);
    await user.click(button("Open parent issue PROJ-90"));
    await waitFor(() =>
      expect(useUiStore.getState().selectedIssue).toEqual({
        kind: "jira",
        id: "PROJ-90",
      }),
    );
  });

  it("the header's status controls hold too", async () => {
    const { user } = await mountHeld();
    await expectHeldButton(user, statusMenu());
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    await expectNoWrite();
  });
});

describe("a control already open when the switch starts", () => {
  it("the rail's open popovers close with the rail, saving nothing", async () => {
    const { user, selectB } = await mountView();
    await user.click(labels());
    await user.click(await screen.findByRole("checkbox", { name: "extra" }));
    selectB();
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Filter or add a label" }),
      ).toBeNull(),
    );
    await expectNoWrite();
  });

  // Control: drop StatusMenu's close on `stale`; red: the menu's absence.
  it("the status menu closes, leaving focus on its trigger", async () => {
    const { user, selectB } = await mountView();
    await user.click(statusMenu());
    await screen.findByRole("menuitem", { name: "Done" });
    selectB();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(statusMenu()).toHaveFocus());
    await expectNoWrite();
  });

  // Control: drop `apply`'s guard; red: the write.
  it("a pick in the status menu while it animates out writes nothing", async () => {
    const { client, user, selectB } = await mountView();
    // The next issue's transitions are cached, so the closing menu keeps its
    // items rather than swapping them for a loading row.
    client.setQueryData(
      ["repo", REPO, "jira-transitions", SITE, "PROJ-2"],
      [{ id: "31", toStatusName: "Done", toStatusCategory: "done" }],
    );
    await user.click(statusMenu());
    const done = await screen.findByRole("menuitem", { name: "Done" });
    selectB();
    expect(done.isConnected, "the closing menu is still up").toBe(true);
    fireEvent.click(done);
    await expectNoWrite();
  });

  // Controls: compare without the identity; red: the menu's close. Drop
  // `apply`'s guard; red: the write.
  it("the status menu closes on a switch to a cached issue, and a pick while it fades writes nothing", async () => {
    const { user, showB } = await mountWithBCached();
    const done = await openStatusMenu(user);
    const { release } = holdExitAnimations();
    showB();
    expect(
      screen.getByRole("heading", { hidden: true, name: /PROJ/ }),
    ).toHaveTextContent(/Summary of PROJ-2/);
    expect(screen.getByRole("menu")).toHaveAttribute("data-closed");
    expect(done.isConnected, "the closing menu is still up").toBe(true);
    fireEvent.click(done);
    await expectNoWrite();
    await act(async () => release());
    await expectFreshPickOnB(user);
  });

  // Control: drop `apply`'s guard; red: the write.
  it("a pick in the fading status menu writes nothing once the next issue has landed", async () => {
    const { client, user, selectB } = await mountView();
    cacheTransitions(client);
    const done = await openStatusMenu(user);
    const { release } = holdExitAnimations();
    selectB();
    await paintB();
    await screen.findByRole("heading", {
      hidden: true,
      name: /Summary of PROJ-2/,
    });
    expect(done.isConnected, "the closing menu is still up").toBe(true);
    fireEvent.click(done);
    await expectNoWrite();
    await act(async () => release());
    await expectFreshPickOnB(user);
  });

  // Control: leave the site out of `issueIdentity`; red: the menu's close.
  it("the status menu closes when the repository is linked to another Jira site", async () => {
    const { client, user } = await mountView();
    // Visited once, the other site's reads are cached and paint at once.
    await linkTo(client, OTHER_SITE);
    await linkTo(client, SITE);
    const trigger = statusMenu();
    await openStatusMenu(user);
    await linkTo(client, OTHER_SITE);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(statusMenu(), "the menu's owner stayed mounted").toBe(trigger);
    await expectNoWrite();
  });

  // Control: leave the site out of `issueIdentity`; red: the empty box.
  it("a comment draft stays with its site when the repository is linked to another", async () => {
    vi.mocked(jiraPermissions).mockResolvedValue({
      addComments: true,
      editIssues: true,
    } as JiraPermissions);
    const { client, user } = await mountPaintedB();
    await linkTo(client, OTHER_SITE);
    await linkTo(client, SITE);
    const box = () => screen.getByRole("textbox", { name: "Leave a comment" });
    await user.type(box(), "For the first site");
    await linkTo(client, OTHER_SITE);
    expect(box()).toHaveValue("");
    await linkTo(client, SITE);
    expect(box()).toHaveValue("For the first site");
  });

  // Control: leave the site out of `shownIdentity`; red: the editor's absence.
  it("a comment edit closes when the repository is linked to a site with the same issue key and comment id", async () => {
    const { client, user } = await mountPaintedB();
    await linkTo(client, OTHER_SITE);
    await linkTo(client, SITE);
    await user.click(button("Comment actions"));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    const editor = () =>
      screen.queryByRole("textbox", { name: "Edit comment" });
    await waitFor(() => expect(editor()).not.toBeNull());
    await user.type(editor() as HTMLElement, " revised");
    await linkTo(client, OTHER_SITE);
    expect(editor()).toBeNull();
    expect(screen.getByText("A comment")).toBeInTheDocument();
    await expectNoWrite();
  });

  // Control: drop the reset in StatusMenu; red: the menu reopens.
  it("the status menu stays closed on a switch away and back", async () => {
    const { user, selectA, showB } = await mountWithBCached();
    await openStatusMenu(user);
    showB();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    selectA();
    await flush();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(statusMenu()).toHaveAttribute("aria-expanded", "false");
    await expectNoWrite();
  });

  // Controls: gate `canSubmit` on `stale` instead of passing `heldReason`; red:
  // the native disable. Drop the chord's `heldReason` test; red: the caret,
  // which a refused save moves to the end.
  it("a comment edit's Save holds with the reason, and saves once its issue is painted again", async () => {
    const { user, selectA, selectB } = await mountView();
    await user.click(button("Comment actions"));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    const box = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Edit comment",
    });
    await user.type(box, " revised");
    const save = button("Save");
    act(() => save.focus());
    selectB();
    expect(button("Save")).toBe(save);
    expect(save).toHaveFocus();
    // A native disable would drop this focus in a browser; jsdom keeps it.
    await expectHeldButton(user, save);

    act(() => box.focus());
    box.setSelectionRange(0, 0);
    await user.keyboard("{Control>}{Enter}{/Control}");
    await expectNoWrite();
    expect(box).toHaveFocus();
    expect(box.selectionStart).toBe(0);
    expect(box).toHaveValue("A comment revised");

    selectA();
    expect(save).not.toHaveAttribute("aria-disabled", "true");
    await user.click(save);
    await waitFor(() =>
      expect(jiraCommentEdit).toHaveBeenCalledWith(
        SITE,
        "PROJ-1",
        "c-PROJ-1",
        "A comment revised",
      ),
    );
  });

  it("a pick in an open priority menu writes nothing", async () => {
    const { user, setStale } = mountRail();
    await user.click(priority());
    const high = await screen.findByRole("menuitemcheckbox", { name: /High$/ });
    setStale(true);
    fireEvent.click(high);
    await expectNoWrite();
  });

  it("a pick in an open assignee list writes nothing", async () => {
    const { user, setStale } = mountRail();
    await user.click(assigneeBox());
    const robin = await screen.findByRole("option", { name: /Robin$/ });
    setStale(true);
    fireEvent.click(robin);
    await expectNoWrite();
  });

  it("closing a changed labels popover writes nothing", async () => {
    const { user, setStale } = mountRail();
    await user.click(labels());
    await user.click(await screen.findByRole("checkbox", { name: "extra" }));
    setStale(true);
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Filter or add a label" }),
      ).toBeNull(),
    );
    await expectNoWrite();
  });
});

describe("once the selected issue is painted", () => {
  it("priority writes to it", async () => {
    const { user } = await mountPaintedB();
    await user.click(priority());
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: /High$/ }),
    );
    await waitFor(() =>
      expect(jiraIssueSetPriority).toHaveBeenCalledWith(SITE, "PROJ-2", "1"),
    );
  });

  it("assignee writes to it", async () => {
    const { user } = await mountPaintedB();
    expect(assigneeBox().closest("[title]")).toBeNull();
    await user.click(assigneeBox());
    await user.click(await screen.findByRole("option", { name: /Robin$/ }));
    await waitFor(() =>
      expect(jiraIssueAssign).toHaveBeenCalledWith(SITE, "PROJ-2", "u1"),
    );
  });

  it("the due date and its Clear write to it", async () => {
    const { user } = await mountPaintedB();
    leaveWith(field("Due date"), "2031-02-02");
    await waitFor(() =>
      expect(jiraIssueSetDueDate).toHaveBeenLastCalledWith(
        SITE,
        "PROJ-2",
        "2031-02-02",
      ),
    );
    await waitFor(() => expect(clears()[0]).toBeEnabled());
    await user.click(clears()[0]);
    await waitFor(() =>
      expect(jiraIssueSetDueDate).toHaveBeenLastCalledWith(
        SITE,
        "PROJ-2",
        null,
      ),
    );
  });

  it("labels seeds from its own labels and saves that set to it", async () => {
    const { user } = await mountPaintedB();
    await user.click(labels());
    expect(
      await screen.findByRole("checkbox", { name: "from-b" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("checkbox", { name: "from-a" })).toBeNull();
    await user.click(await screen.findByRole("checkbox", { name: "extra" }));
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(jiraIssueSetLabels).toHaveBeenCalledWith(SITE, "PROJ-2", [
        "extra",
        "from-b",
      ]),
    );
  });

  it.each([
    ["Set original estimate", 1, jiraIssueSetOriginalEstimate],
    ["Set remaining estimate", 2, jiraIssueSetRemainingEstimate],
  ])("%s and its Clear write to it", async (name, clearIndex, write) => {
    const { user } = await mountPaintedB();
    await user.clear(field(name));
    await user.type(field(name), "3d{Enter}");
    await waitFor(() =>
      expect(write).toHaveBeenLastCalledWith(SITE, "PROJ-2", "3d"),
    );
    await waitFor(() =>
      expect(clears()[clearIndex]).not.toHaveAttribute("aria-disabled", "true"),
    );
    await user.click(clears()[clearIndex]);
    await waitFor(() =>
      expect(write).toHaveBeenLastCalledWith(SITE, "PROJ-2", null),
    );
  });

  it("Enter in the log-work field writes to it", async () => {
    const { user } = await mountPaintedB();
    await user.type(field("Log work"), "1h{Enter}");
    await waitFor(() =>
      expect(jiraWorklogAdd).toHaveBeenCalledWith(
        SITE,
        "PROJ-2",
        "1h",
        undefined,
      ),
    );
  });
});

// The issue's own write is pending first, so its reason shows before the loading
// reason takes over.
describe("a pending write under the loading hold", () => {
  const never = () => new Promise<never>(() => undefined);

  it("priority names the loading reason", async () => {
    vi.mocked(jiraIssueSetPriority).mockImplementation(never);
    const { user, setStale } = mountRail();
    await user.click(priority());
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: /High$/ }),
    );
    await waitFor(() =>
      expect(priority()).toHaveAccessibleDescription(ACT_PENDING_REASON),
    );
    setStale(true);
    expect(priority()).toHaveAccessibleDescription(ISSUE_SWITCH_LOADING_REASON);
  });

  it("the due date names the loading reason", async () => {
    vi.mocked(jiraIssueSetDueDate).mockImplementation(never);
    const { setStale } = mountRail();
    leaveWith(field("Due date"), "2031-02-02");
    await waitFor(() =>
      expect(clears()[0]).toHaveAccessibleDescription(
        SAVING_LAST_CHANGE_REASON,
      ),
    );
    setStale(true);
    expect(clears()[0]).toHaveAccessibleDescription(
      ISSUE_SWITCH_LOADING_REASON,
    );
    expectHeldInput(field("Due date"));
  });

  it.each([
    ["Set original estimate", 1, jiraIssueSetOriginalEstimate],
    ["Set remaining estimate", 2, jiraIssueSetRemainingEstimate],
  ])("%s names the loading reason", async (name, clearIndex, write) => {
    vi.mocked(write).mockImplementation(never);
    const { setStale } = mountRail();
    leaveWith(field(name), "3d");
    await waitFor(() =>
      expect(clears()[clearIndex]).toHaveAccessibleDescription(
        ACT_PENDING_REASON,
      ),
    );
    expect(field(name).closest("[title]")).toHaveAttribute(
      "title",
      ACT_PENDING_REASON,
    );
    setStale(true);
    expect(clears()[clearIndex]).toHaveAccessibleDescription(
      ISSUE_SWITCH_LOADING_REASON,
    );
    expectHeldInput(field(name));
  });

  it("Log names the loading reason", async () => {
    vi.mocked(jiraWorklogAdd).mockImplementation(never);
    const { user, setStale } = mountRail();
    await user.type(field("Log work"), "1h{Enter}");
    await waitFor(() =>
      expect(log()).toHaveAccessibleDescription(ACT_PENDING_REASON),
    );
    setStale(true);
    expect(log()).toHaveAccessibleDescription(ISSUE_SWITCH_LOADING_REASON);
  });
});

// A natively disabled button drops the focus it holds to <body> in a browser;
// jsdom keeps it, so these also check that the native attribute never lands.
describe("focus on Log", () => {
  const expectHeldForDuration = () => {
    expect(log()).toHaveFocus();
    expect(log()).not.toBeDisabled();
    expect(log()).toHaveAttribute("aria-disabled", "true");
    expect(log()).toHaveAccessibleDescription(DURATION_REASON);
  };

  it("survives the loading hold ending over an empty duration", async () => {
    const { user } = await mountHeld();
    const held = log();
    act(() => held.focus());
    await paintB();
    await screen.findByRole("heading", { name: /Summary of PROJ-2/ });
    expect(log()).toBe(held);
    expectHeldForDuration();
    await user.keyboard("{Enter}");
    await expectNoWrite();

    await user.type(field("Log work"), "3h");
    expect(log()).not.toHaveAttribute("aria-disabled", "true");
    expect(log()).toHaveAccessibleDescription("");
    await user.clear(field("Log work"));
    await user.type(field("Log work"), "soon");
    expect(log()).toHaveAccessibleDescription(DURATION_REASON);
  });

  it("survives a successful Log by keyboard, which clears the fields", async () => {
    const { user } = await mountPaintedB();
    await user.type(field("Log work"), "1h");
    act(() => log().focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(field("Log work")).toHaveValue(""));
    expect(jiraWorklogAdd).toHaveBeenCalledTimes(1);
    expectHeldForDuration();
  });
});

describe("an input method's keys in the other rail fields", () => {
  it("the label field adds nothing and keeps focus until a plain Enter", async () => {
    const { user } = mountRail();
    await user.click(labels());
    const box = await screen.findByRole("textbox", {
      name: "Filter or add a label",
    });
    await user.type(box, "fresh");
    const added = () => screen.queryByRole("checkbox", { name: "fresh" });
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      expect(fireEvent.keyDown(box, { key: "Enter", ...composing })).toBe(true);
      expect(added()).toBeNull();
      expect(box).toHaveValue("fresh");
    }
    expect(
      fireEvent.keyDown(box, { key: "ArrowDown", isComposing: true }),
    ).toBe(true);
    expect(box).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(added()).toHaveAttribute("aria-checked", "true");
    expect(box).toHaveValue("");
  });

  it("the estimate field keeps focus and writes nothing until a plain Enter", async () => {
    const { user } = mountRail();
    const estimate = field("Set original estimate");
    await user.clear(estimate);
    await user.type(estimate, "3d");
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      fireEvent.keyDown(estimate, { key: "Enter", ...composing });
      expect(estimate).toHaveFocus();
    }
    await expectNoWrite();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(jiraIssueSetOriginalEstimate).toHaveBeenCalledWith(
        SITE,
        "PROJ-2",
        "3d",
      ),
    );
  });
});

describe("a held Enter in the other rail fields", () => {
  it("adds no label", async () => {
    const { user } = mountRail();
    await user.click(labels());
    const box = await screen.findByRole("textbox", {
      name: "Filter or add a label",
    });
    await user.type(box, "fresh");
    expect(fireEvent.keyDown(box, { key: "Enter", repeat: true })).toBe(false);
    expect(screen.queryByRole("checkbox", { name: "fresh" })).toBeNull();
    expect(box).toHaveValue("fresh");
  });

  it("leaves the estimate field focused and unsaved", async () => {
    const { user } = mountRail();
    const estimate = field("Set original estimate");
    await user.clear(estimate);
    await user.type(estimate, "3d");
    fireEvent.keyDown(estimate, { key: "Enter", repeat: true });
    expect(estimate).toHaveFocus();
    await expectNoWrite();
  });
});

describe("focus in the log-work fields", () => {
  it.each([
    ["Log work", "composing", { isComposing: true }],
    ["Log work", "keyCode 229", { keyCode: 229 }],
    ["Worklog note", "composing", { isComposing: true }],
    ["Worklog note", "keyCode 229", { keyCode: 229 }],
  ])(
    "an input method's Enter in %s (%s) sends nothing and is left alone",
    async (name, _, composing) => {
      const { user } = mountRail();
      await user.type(field("Log work"), "1h");
      expect(
        fireEvent.keyDown(field(name), { key: "Enter", ...composing }),
      ).toBe(true);
      await expectNoWrite();
      await user.click(field(name));
      await user.keyboard("{Enter}");
      await waitFor(() => expect(jiraWorklogAdd).toHaveBeenCalledTimes(1));
    },
  );

  // Control: `disabled` in place of `readOnly` on the field; red: the native
  // disable, which drops focus to <body> in a browser.
  it.each(["Log work", "Worklog note"])(
    "%s keeps it while the write runs, frozen, and a second Enter sends nothing",
    async (name) => {
      vi.mocked(jiraWorklogAdd).mockImplementation(
        () => new Promise<never>(() => undefined),
      );
      const { user } = mountRail();
      await user.type(field("Worklog note"), "Pairing");
      await user.type(field("Log work"), "1h");
      const pressed = field(name);
      const text = pressed.value;
      await user.click(pressed);
      await user.keyboard("{Enter}");
      await waitFor(() =>
        expect(log()).toHaveAccessibleDescription(ACT_PENDING_REASON),
      );
      expect(pressed).not.toBeDisabled();
      expect(pressed).toHaveFocus();
      await user.keyboard("9{Enter}");
      await flush();
      expect(pressed).toHaveValue(text);
      expect(jiraWorklogAdd).toHaveBeenCalledTimes(1);
    },
  );

  // Control: drop `!e.repeat` from that field's handler; red: the call count
  // after the repeats.
  it.each(["Log work", "Worklog note"])(
    "an Enter held in %s after a failed log sends nothing until a new press",
    async (name) => {
      let fail: (e: Error) => void = () => undefined;
      vi.mocked(jiraWorklogAdd).mockImplementationOnce(
        () => new Promise<never>((_, reject) => (fail = reject)),
      );
      const { user } = mountRail();
      await user.type(field("Log work"), "1h");
      await user.click(field(name));
      await user.keyboard("{Enter}");
      await waitFor(() =>
        expect(log()).toHaveAccessibleDescription(ACT_PENDING_REASON),
      );
      await act(async () => fail(new Error("no answer")));
      await waitFor(() =>
        expect(log()).not.toHaveAttribute("aria-disabled", "true"),
      );
      expect(field("Log work")).toHaveValue("1h");

      for (let i = 0; i < 3; i++)
        expect(
          fireEvent.keyDown(field(name), { key: "Enter", repeat: true }),
        ).toBe(false);
      await flush();
      expect(jiraWorklogAdd).toHaveBeenCalledTimes(1);

      await user.keyboard("{Enter}");
      await waitFor(() => expect(jiraWorklogAdd).toHaveBeenCalledTimes(2));
    },
  );

  // A held Log prevents Enter by itself, so the duration comes first.
  // Control: drop `onKeyDown` from Log; red: the prevented repeat.
  it("an Enter held on Log is prevented, so the browser sends no click", async () => {
    const { user } = mountRail();
    await user.type(field("Log work"), "1h");
    expect(log()).not.toHaveAttribute("aria-disabled", "true");
    expect(fireEvent.keyDown(log(), { key: "Enter", repeat: true })).toBe(
      false,
    );
    await expectNoWrite();
  });
});

describe("the worklog editor's Save", () => {
  const saveButton = () => button("Save");

  it.each([
    ["composing", { isComposing: true }],
    ["keyCode 229", { keyCode: 229 }],
  ])(
    "leaves an input method's Enter and Escape alone (%s)",
    async (_, composing) => {
      const { user } = mountRail();
      await user.click(button("Edit worklog"));
      const note = () =>
        screen.queryByRole("textbox", { name: "Edit worklog note" });
      // Unedited, so an Escape that got through would close without a prompt.
      expect(
        fireEvent.keyDown(field("Edit worklog note"), {
          key: "Escape",
          ...composing,
        }),
      ).toBe(true);
      expect(note()).not.toBeNull();
      await user.type(field("Edit worklog note"), " more");
      expect(saveButton()).not.toHaveAttribute("aria-disabled", "true");
      expect(
        fireEvent.keyDown(field("Edit worklog note"), {
          key: "Enter",
          ...composing,
        }),
      ).toBe(true);
      await expectNoWrite();
      expect(note()).not.toBeNull();
      await user.click(field("Edit worklog note"));
      await user.keyboard("{Enter}");
      await waitFor(() => expect(jiraWorklogUpdate).toHaveBeenCalledTimes(1));
    },
  );

  it("names an invalid duration, then a removed note, and saves once both are right", async () => {
    const { user } = mountRail();
    await user.click(button("Edit worklog"));
    await user.clear(field("Edit time spent"));
    await user.clear(field("Edit worklog note"));
    expect(saveButton()).toHaveAttribute("aria-disabled", "true");
    expect(saveButton()).toHaveAccessibleDescription(DURATION_REASON);
    await user.type(field("Edit time spent"), "4h");
    expect(saveButton()).toHaveAccessibleDescription(
      /^A note can't be removed once set/,
    );
    await user.type(field("Edit worklog note"), "New note");
    expect(saveButton()).not.toHaveAttribute("aria-disabled", "true");
    await user.click(saveButton());
    await waitFor(() =>
      expect(jiraWorklogUpdate).toHaveBeenCalledWith(
        SITE,
        "PROJ-2",
        "w1",
        "4h",
        "New note",
      ),
    );
  });

  it("names the pending save, then the loading reason over it", async () => {
    vi.mocked(jiraWorklogUpdate).mockImplementation(
      () => new Promise<never>(() => undefined),
    );
    const { user, setStale } = mountRail();
    await user.click(button("Edit worklog"));
    await user.click(saveButton());
    await waitFor(() =>
      expect(saveButton()).toHaveAccessibleDescription(ACT_PENDING_REASON),
    );
    setStale(true);
    expect(saveButton()).toHaveAccessibleDescription(
      ISSUE_SWITCH_LOADING_REASON,
    );
  });
});

describe("a delete confirm under the loading hold", () => {
  it("a comment's holds with the reason, and deletes once its issue is selected again", async () => {
    const { user, selectA, selectB } = await mountView();
    await user.click(button("Comment actions"));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    await screen.findByRole("dialog", { name: "Delete comment?" });
    selectB();
    await expectHeldButton(user, button("Delete comment"));
    await expectNoWrite();

    selectA();
    expect(button("Delete comment")).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.click(button("Delete comment"));
    await waitFor(() =>
      expect(jiraCommentDelete).toHaveBeenCalledWith(
        SITE,
        "PROJ-1",
        "c-PROJ-1",
      ),
    );
  });

  it("a comment's goes away with its row once the selected issue is painted", async () => {
    const { user, selectB } = await mountView();
    await user.click(button("Comment actions"));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    await screen.findByRole("dialog", { name: "Delete comment?" });
    selectB();
    await paintB();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expectNoWrite();
  });

  it("a worklog's holds with the reason, and deletes once the hold ends", async () => {
    const { user, setStale } = mountRail();
    await user.click(button("Delete worklog"));
    const dialog = await screen.findByRole("dialog", {
      name: "Delete worklog?",
    });
    const confirm = within(dialog).getByRole("button", {
      name: "Delete worklog",
    });
    setStale(true);
    await expectHeldButton(user, confirm);
    await expectNoWrite();
    setStale(false);
    await user.click(confirm);
    await waitFor(() =>
      expect(jiraWorklogDelete).toHaveBeenCalledWith(SITE, "PROJ-2", "w1"),
    );
  });
});
