import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jiraIssueCreate, jiraIssueList, jiraIssueView } from "@/lib/jira/api";
import {
  jiraIssueDetailOptions,
  jiraIssuesOptions,
  jiraLinkOptions,
  useJiraCreateIssue,
} from "@/lib/jira/queries";
import type { JiraLink } from "@/lib/jira/store";
import type {
  JiraCreatedIssue,
  JiraIssueDetails,
  JiraIssueInfo,
  JiraIssueState,
  JiraStatusCategory,
} from "@/lib/jira/types";

// A created Jira issue stays in the list reads until Jira's search lists it:
// the hold is staged through the real create hook, and the list factory's
// reads merge it.

vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraIssueCreate: vi.fn(),
  jiraIssueList: vi.fn(),
  jiraIssueView: vi.fn(),
}));

const REPO = "C:/repo";
const LINK_A: JiraLink = {
  siteHost: "acme.atlassian.net",
  projectKey: "PROJ",
  projectName: "Project",
};
/** The same project key on another site. */
const LINK_B: JiraLink = {
  siteHost: "other.atlassian.net",
  projectKey: "PROJ",
  projectName: "Project",
};
/** Another project on the same site. */
const LINK_C: JiraLink = {
  siteHost: "acme.atlassian.net",
  projectKey: "OTH",
  projectName: "Other",
};
const CREATED = "PROJ-12";

function row(key: string, statusCategory: JiraStatusCategory): JiraIssueInfo {
  return {
    key,
    summary: `Summary ${key}`,
    statusName: statusCategory === "done" ? "Done" : "To Do",
    statusCategory,
    issueTypeName: "Task",
    issueTypeIconUrl: "",
    priorityName: "Medium",
    assignee: null,
    labels: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    url: `https://acme.atlassian.net/browse/${key}`,
    storyPoints: null,
    sprintName: null,
    sprintState: null,
    parent: null,
    components: [],
    fixVersions: [],
  };
}

const detail = (key: string, statusCategory: JiraStatusCategory) =>
  ({
    ...row(key, statusCategory),
    reporter: null,
    dueDate: null,
    resolutionName: null,
    descriptionMd: "",
    comments: [],
  }) as unknown as JiraIssueDetails;

/** Every list read answers this page, whatever the link or state. */
const answerPage = (page: JiraIssueInfo[]) =>
  vi.mocked(jiraIssueList).mockResolvedValue(page);

/** Every detail read answers under `answerKey` (default: the requested key). */
const answerDetail = (statusCategory: JiraStatusCategory, answerKey?: string) =>
  vi
    .mocked(jiraIssueView)
    .mockImplementation(async (_site, key) =>
      detail(answerKey ?? key, statusCategory),
    );

function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

const createdAnswer = (key: string): JiraCreatedIssue => ({
  key,
  url: `https://acme.atlassian.net/browse/${key}`,
});

/** Creates `key` through the real hook under `link`. */
async function create(
  wrapper: ReturnType<typeof setup>["wrapper"],
  key = CREATED,
  link: JiraLink = LINK_A,
  repo = REPO,
) {
  vi.mocked(jiraIssueCreate).mockResolvedValueOnce(createdAnswer(key));
  const { result } = renderHook(() => useJiraCreateIssue(repo, link), {
    wrapper,
  });
  await act(() =>
    result.current.mutateAsync({ issueTypeId: "10001", summary: "New" }),
  );
}

const read = (
  client: QueryClient,
  state: JiraIssueState,
  link: JiraLink = LINK_A,
) =>
  // Every call reads the server again, as a Refresh would.
  client.fetchQuery({ ...jiraIssuesOptions(REPO, link, state), staleTime: 0 });

const keys = (rows: JiraIssueInfo[]) => rows.map((r) => r.key);

/** The keys the create hook holds under LINK_A, oldest first. */
const heldKeys = (client: QueryClient) =>
  client
    .getQueryData<{ key: string; at: number }[]>([
      "repo",
      REPO,
      "jira-created",
      LINK_A.siteHost,
      LINK_A.projectKey,
    ])
    ?.map((h) => h.key);

beforeEach(() => {
  answerPage([row("PROJ-1", "new")]);
  answerDetail("new");
});

afterEach(() => {
  vi.useRealTimers();
  for (const fn of [jiraIssueCreate, jiraIssueList, jiraIssueView])
    vi.mocked(fn).mockReset();
});

describe("a created Jira issue Jira's search has not listed yet", () => {
  it.each(["open", "all"] as const)(
    "the %s list lists the created row first",
    async (state) => {
      const { client, wrapper } = setup();
      await create(wrapper);
      const rows = await read(client, state);
      expect(rows[0]?.key).toBe(CREATED);
      expect(keys(rows)).toEqual([CREATED, "PROJ-1"]);
    },
  );

  it("the closed list does not gain a not-Done created issue", async () => {
    const { client, wrapper } = setup();
    await create(wrapper);
    expect(keys(await read(client, "closed"))).toEqual(["PROJ-1"]);
  });

  it("once the page lists the key it appears once and its detail is not read", async () => {
    answerPage([row(CREATED, "new"), row("PROJ-1", "new")]);
    const { client, wrapper } = setup();
    await create(wrapper);
    expect(keys(await read(client, "open"))).toEqual([CREATED, "PROJ-1"]);
    expect(jiraIssueView).not.toHaveBeenCalled();
  });

  it("a hold past the cap adds no row and reads no detail", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, wrapper } = setup();
    await create(wrapper);
    vi.setSystemTime(Date.now() + 121_000);
    expect(keys(await read(client, "open"))).toEqual(["PROJ-1"]);
    expect(jiraIssueView).not.toHaveBeenCalled();
  });

  it("a failed detail read leaves the list answering the page alone", async () => {
    vi.mocked(jiraIssueView).mockRejectedValue({
      kind: "network",
      message: "offline",
    });
    const { client, wrapper } = setup();
    await create(wrapper);
    await expect(read(client, "open").then(keys)).resolves.toEqual(["PROJ-1"]);
  });

  it("a detail answered under another key adds no row", async () => {
    answerDetail("new", "OTHER-7");
    const { client, wrapper } = setup();
    await create(wrapper);
    expect(keys(await read(client, "open"))).toEqual(["PROJ-1"]);
  });

  it("a detail answered under another key of the same project adds no row", async () => {
    answerDetail("new", "PROJ-13");
    const { client, wrapper } = setup();
    await create(wrapper);
    expect(keys(await read(client, "open"))).toEqual(["PROJ-1"]);
  });

  it("a created issue already Done is listed in closed and all, not open", async () => {
    answerDetail("done");
    const { client, wrapper } = setup();
    await create(wrapper);
    expect((await read(client, "closed"))[0]?.key).toBe(CREATED);
    expect((await read(client, "all"))[0]?.key).toBe(CREATED);
    expect(keys(await read(client, "open"))).toEqual(["PROJ-1"]);
  });

  it("a create answered after a relink is held under the link it was created in", async () => {
    const { client, wrapper } = setup();
    let answer!: (created: JiraCreatedIssue) => void;
    vi.mocked(jiraIssueCreate).mockImplementation(
      () =>
        new Promise<JiraCreatedIssue>((resolve) => {
          answer = resolve;
        }),
    );
    const { result, rerender } = renderHook(
      ({ link }: { link: JiraLink }) => useJiraCreateIssue(REPO, link),
      { wrapper, initialProps: { link: LINK_A } },
    );
    let done!: Promise<unknown>;
    act(() => {
      done = result.current.mutateAsync({
        issueTypeId: "10001",
        summary: "New",
      });
    });
    await waitFor(() => expect(jiraIssueCreate).toHaveBeenCalled());
    // The relink, as the dialog's host and the link cache see it.
    rerender({ link: LINK_B });
    client.setQueryData(jiraLinkOptions(REPO).queryKey, LINK_B);
    await act(async () => {
      answer(createdAnswer(CREATED));
      await done;
    });
    expect((await read(client, "open", LINK_A))[0]?.key).toBe(CREATED);
    expect(keys(await read(client, "open", LINK_B))).not.toContain(CREATED);
    expect(keys(await read(client, "open", LINK_C))).not.toContain(CREATED);
  });
});

describe("how long a created issue is held", () => {
  const LATER = "PROJ-13";

  it("a second create long after the first is still held", async () => {
    // The cache's collection timer runs on these fakes; real time still moves.
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout"],
      shouldAdvanceTime: true,
    });
    const { client, wrapper } = setup();
    await create(wrapper, CREATED);
    await act(async () => {
      vi.advanceTimersByTime(299_000);
    });
    await create(wrapper, LATER);
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    const rows = await read(client, "open");
    expect(keys(rows)).toContain(LATER);
    expect(keys(rows)).toEqual([LATER, "PROJ-1"]);
  });

  it("two creates seconds apart list newest first, before the page", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, wrapper } = setup();
    await create(wrapper, CREATED);
    vi.setSystemTime(Date.now() + 5_000);
    await create(wrapper, LATER);
    expect(keys(await read(client, "open"))).toEqual([
      LATER,
      CREATED,
      "PROJ-1",
    ]);
  });

  it("the hold ends once a page lists the issue", async () => {
    const { client, wrapper } = setup();
    await create(wrapper);
    expect(keys(await read(client, "open"))).toEqual([CREATED, "PROJ-1"]);
    answerPage([row(CREATED, "new"), row("PROJ-1", "new")]);
    expect(keys(await read(client, "open"))).toEqual([CREATED, "PROJ-1"]);
    answerPage([row("PROJ-1", "new")]);
    const before = vi.mocked(jiraIssueView).mock.calls.length;
    expect(keys(await read(client, "open"))).toEqual(["PROJ-1"]);
    expect(vi.mocked(jiraIssueView).mock.calls.length).toBe(before);
  });

  it("a held issue shows its current state", async () => {
    const { client, wrapper } = setup();
    await create(wrapper);
    client.setQueryData(
      jiraIssueDetailOptions(REPO, LINK_A.siteHost, CREATED).queryKey,
      detail(CREATED, "new"),
    );
    answerDetail("done");
    expect(keys(await read(client, "open"))).toEqual(["PROJ-1"]);
    expect((await read(client, "closed"))[0]?.key).toBe(CREATED);
  });

  it("an answer in another letter case still matches", async () => {
    answerDetail("new", CREATED.toLowerCase());
    const { client, wrapper } = setup();
    await create(wrapper);
    expect(keys(await read(client, "open"))).toEqual([CREATED, "PROJ-1"]);
  });

  it("a page that lists the held key in another letter case ends the hold", async () => {
    const { client, wrapper } = setup();
    await create(wrapper);
    answerPage([row(CREATED.toLowerCase(), "new"), row("PROJ-1", "new")]);
    expect(keys(await read(client, "open"))).toEqual([
      CREATED.toLowerCase(),
      "PROJ-1",
    ]);
    expect(jiraIssueView).not.toHaveBeenCalled();
    expect(heldKeys(client)).toEqual([]);
  });

  it("a held detail read that never answers lets the list answer the page once 3 s pass", async () => {
    const { client, wrapper } = setup();
    await create(wrapper);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let started!: () => void;
    const begun = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(jiraIssueView).mockImplementation(() => {
      started();
      return new Promise<JiraIssueDetails>(() => undefined);
    });
    let answered: JiraIssueInfo[] | undefined;
    void read(client, "open").then((rows) => {
      answered = rows;
    });
    // The deadline is armed in the same turn as the detail read.
    await begun;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_999);
    });
    expect(answered).toBeUndefined();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(answered && keys(answered)).toEqual(["PROJ-1"]);
    expect(heldKeys(client)).toEqual([CREATED]);
    answerDetail("new");
    expect(keys(await read(client, "open"))).toEqual([CREATED, "PROJ-1"]);
  });

  it("a list read whose held detail answers leaves no timer behind", async () => {
    const { client, wrapper } = setup();
    await create(wrapper);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // No collection timer for the list entry, so only the read's own count.
    const rows = await client.fetchQuery({
      ...jiraIssuesOptions(REPO, LINK_A, "open"),
      staleTime: 0,
      gcTime: Number.POSITIVE_INFINITY,
    });
    expect(keys(rows)).toEqual([CREATED, "PROJ-1"]);
    // Runs the cache's zero-delay notifications only.
    vi.advanceTimersByTime(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a create after an earlier entry's cap leaves only the new key held", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, wrapper } = setup();
    await create(wrapper, CREATED);
    vi.setSystemTime(Date.now() + 121_000);
    await create(wrapper, LATER);
    expect(heldKeys(client)).toEqual([LATER]);
  });

  it("a key just inside the cap is still held", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, wrapper } = setup();
    await create(wrapper);
    vi.setSystemTime(Date.now() + 119_000);
    expect(keys(await read(client, "open"))).toEqual([CREATED, "PROJ-1"]);
  });

  it("another repository's create is not held here", async () => {
    const { client, wrapper } = setup();
    await create(wrapper, CREATED, LINK_A, "C:/other");
    expect(keys(await read(client, "open"))).toEqual(["PROJ-1"]);
  });
});
