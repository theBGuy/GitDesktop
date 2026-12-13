import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useJiraMentionChips,
  useLinkedIssueChips,
} from "@/features/pulls/useLinkedIssueChips";
import { startInputWait } from "@/lib/ai/generate-inputs";
import { forgeIssueList, forgeIssueView } from "@/lib/git/api";
import type { IssueDetails, IssueInfo } from "@/lib/git/types";
import { jiraIssueList, jiraIssueView } from "@/lib/jira/api";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeIssueList: vi.fn(),
  forgeIssueView: vi.fn(),
}));

vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraIssueList: vi.fn(),
  jiraIssueView: vi.fn(),
}));

const OPEN_FIVE: IssueInfo = {
  number: 5,
  url: "https://github.com/o/r/issues/5",
  title: "A thing",
  state: "OPEN",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  author: null,
  labels: [],
};

/** What gh's `issue view` answers for #85, under the given web URL. */
const probed = (url: string) =>
  ({
    number: 85,
    title: "f9drive: own PR probe",
    state: "MERGED",
    url,
  }) as IssueDetails;

function renderChips() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    ({ enabled }: { enabled: boolean }) =>
      useLinkedIssueChips({
        repoPath: "C:/r/app",
        lens: "origin",
        enabled,
        headBranch: "f26a-pushfail",
        commitSubjects: ["Merge pull request #85 from o/x", "fix: thing (#5)"],
      }),
    { wrapper, initialProps: { enabled: true } },
  );
}

describe("linked-issue extraction", () => {
  beforeEach(() => {
    vi.mocked(forgeIssueList).mockReset().mockResolvedValue([OPEN_FIVE]);
    vi.mocked(forgeIssueView).mockReset();
  });

  it("adds no chip for a probed number that is a pull request", async () => {
    vi.mocked(forgeIssueView).mockResolvedValue(
      probed("https://github.com/o/r/pull/85"),
    );
    const { result } = renderChips();
    await waitFor(() => expect(forgeIssueView).toHaveBeenCalledTimes(1));
    expect(vi.mocked(forgeIssueView).mock.calls[0][1]).toBe(85);
    // Let the probe's answer and its `.then` settle before reading the chips.
    await act(async () => {
      await vi.mocked(forgeIssueView).mock.results[0].value;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.chips.map((c) => c.number)).toEqual([5]);
  });

  it("adds a probed number that is an issue", async () => {
    vi.mocked(forgeIssueView).mockResolvedValue(
      probed("https://github.com/o/r/issues/85"),
    );
    const { result } = renderChips();
    await waitFor(() =>
      expect(result.current.chips.map((c) => c.number)).toEqual([5, 85]),
    );
  });

  it("adds no chip from a probe that lands while disabled, and probes again once enabled", async () => {
    let answer: (issue: IssueDetails) => void = () => undefined;
    vi.mocked(forgeIssueView).mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve)),
    );
    vi.mocked(forgeIssueView).mockResolvedValue(
      probed("https://github.com/o/r/issues/85"),
    );
    const { result, rerender } = renderChips();
    await waitFor(() => expect(forgeIssueView).toHaveBeenCalledTimes(1));
    rerender({ enabled: false });
    await act(async () => {
      answer(probed("https://github.com/o/r/issues/85"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.chips.map((c) => c.number)).toEqual([5]);
    rerender({ enabled: true });
    await waitFor(() =>
      expect(result.current.chips.map((c) => c.number)).toEqual([5, 85]),
    );
  });
});

type JiraView = Awaited<ReturnType<typeof jiraIssueView>>;

/** What `jira_issue_view` answers for PROJ-7. */
const jiraProbed = {
  key: "PROJ-7",
  summary: "Fix the thing",
  statusCategory: "indeterminate",
} as JiraView;

function renderJiraChips() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    ({ enabled }: { enabled: boolean }) =>
      useJiraMentionChips({
        repoPath: "C:/r/app",
        enabled,
        headBranch: "proj-7-fix",
        commitSubjects: [],
        link: {
          siteHost: "acme.atlassian.net",
          projectKey: "PROJ",
          projectName: "Project",
        },
      }),
    { wrapper, initialProps: { enabled: true } },
  );
}

describe("Jira mention extraction", () => {
  beforeEach(() => {
    // An empty open page, so the extracted key is probed.
    vi.mocked(jiraIssueList).mockReset().mockResolvedValue([]);
    vi.mocked(jiraIssueView).mockReset();
  });

  it("adds no chip from a probe that lands while inactive, and probes again once active", async () => {
    let answer: (issue: JiraView) => void = () => undefined;
    vi.mocked(jiraIssueView).mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve)),
    );
    vi.mocked(jiraIssueView).mockResolvedValue(jiraProbed);
    const { result, rerender } = renderJiraChips();
    await waitFor(() => expect(jiraIssueView).toHaveBeenCalledTimes(1));
    expect(vi.mocked(jiraIssueView).mock.calls[0][1]).toBe("PROJ-7");
    rerender({ enabled: false });
    await act(async () => {
      answer(jiraProbed);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.chips.map((c) => c.key)).toEqual([]);
    rerender({ enabled: true });
    await waitFor(() =>
      expect(result.current.chips.map((c) => c.key)).toEqual(["PROJ-7"]),
    );
    expect(jiraIssueView).toHaveBeenCalledTimes(2);
  });

  it.each([
    { answered: "PROJ-8", chips: [] },
    { answered: "proj-7", chips: ["proj-7"] },
  ])(
    "a probe answered under $answered adds the chips $chips",
    async ({ answered, chips }) => {
      vi.mocked(jiraIssueView).mockResolvedValue({
        ...jiraProbed,
        key: answered,
      });
      const { result } = renderJiraChips();
      await waitFor(() => expect(jiraIssueView).toHaveBeenCalledTimes(1));
      expect(vi.mocked(jiraIssueView).mock.calls[0][1]).toBe("PROJ-7");
      await act(async () => {
        await vi.mocked(jiraIssueView).mock.results[0].value;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(result.current.chips.map((c) => c.key)).toEqual(chips);
    },
  );

  // A chip the text named keeps its key whatever the probe answers.
  it.each([
    { answered: "PROJ-6", summary: "" },
    { answered: "proj-5", summary: "Fix the thing" },
  ])(
    "a summary probe answered under $answered gives the chip the summary $summary",
    async ({ answered, summary }) => {
      vi.mocked(jiraIssueView).mockImplementation(async (_site, key) =>
        key === "PROJ-5" ? { ...jiraProbed, key: answered } : jiraProbed,
      );
      const { result } = renderJiraChips();
      await act(async () => result.current.resetWith(["PROJ-5"]));
      await waitFor(() =>
        expect(jiraIssueView).toHaveBeenCalledWith(
          "acme.atlassian.net",
          "PROJ-5",
        ),
      );
      await act(async () => {
        await Promise.all(
          vi.mocked(jiraIssueView).mock.results.map((r) => r.value),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const chip = result.current.chips.find((c) => c.key === "PROJ-5");
      expect(chip?.summary).toBe(summary);
    },
  );
});

function deferredOf<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const row = (number: number, title: string): IssueInfo => ({
  ...OPEN_FIVE,
  number,
  url: `https://github.com/o/r/issues/${number}`,
  title,
});

/** A run's input wait, ended by `stop` or after `ms`. */
const inputWait = (ms?: number) =>
  startInputWait(new AbortController().signal, ms);

function renderPinned(opts: {
  headBranch: string | null;
  commitSubjects: string[];
}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    () =>
      useLinkedIssueChips({
        repoPath: "C:/r/app",
        lens: "origin",
        enabled: true,
        ...opts,
      }),
    { wrapper },
  );
}

describe("pinCandidates: a run's issue candidates, read under its wait (T3)", () => {
  beforeEach(() => {
    vi.mocked(forgeIssueList).mockReset();
    vi.mocked(forgeIssueView).mockReset();
  });

  // Control: drop the page-pin arm of the candidate derivation; first failure:
  // the #12 assertion.
  it("pins a branch-named issue from a page that answers after the pin (a)", async () => {
    const page = deferredOf<IssueInfo[]>();
    vi.mocked(forgeIssueList).mockImplementation(() => page.promise);
    const { result } = renderPinned({
      headBranch: "fix/12-labels",
      commitSubjects: [],
    });
    const resolve = result.current.pinCandidates();
    const { wait, stop } = inputWait();
    const out = resolve(true, wait);
    const outranking = Array.from({ length: 9 }, (_, i) =>
      row(20 + i, `Fix labels ${i}`),
    );
    await act(async () => page.resolve([...outranking, row(12, "Unrelated")]));
    const got = await out;
    stop();
    expect(got.map((c) => c.number)).toContain(12);
  });

  it("joins a probed issue, never a probed pull request or an unanswered probe (b)", async () => {
    vi.mocked(forgeIssueList).mockResolvedValue([OPEN_FIVE]);
    const unanswered = deferredOf<IssueDetails>();
    vi.mocked(forgeIssueView).mockImplementation(async (_repo, n) => {
      if (n === 40)
        return {
          ...probed("https://github.com/o/r/issues/40"),
          number: 40,
          title: "Forty",
          state: "OPEN",
        };
      if (n === 41)
        return { ...probed("https://github.com/o/r/pull/41"), number: 41 };
      return unanswered.promise;
    });
    const { result } = renderPinned({
      headBranch: "main",
      commitSubjects: ["a (#40)", "b (#41)", "c (#42)"],
    });
    const resolve = result.current.pinCandidates();
    const { wait, stop } = inputWait(200);
    let got: { number: number }[] = [];
    await act(async () => {
      got = await resolve(true, wait);
    });
    stop();
    const numbers = got.map((c) => c.number);
    expect(numbers).toContain(40);
    expect(numbers).not.toContain(41);
    expect(numbers).not.toContain(42);
    await act(async () =>
      unanswered.resolve(probed("https://github.com/o/r/issues/42")),
    );
  });

  it("titles an untitled chip from the page that answers after the pin (c)", async () => {
    const page = deferredOf<IssueInfo[]>();
    vi.mocked(forgeIssueList).mockImplementation(() => page.promise);
    const { result } = renderPinned({ headBranch: "main", commitSubjects: [] });
    act(() => result.current.resetWith([{ number: 5, keyword: "closes" }]));
    const resolve = result.current.pinCandidates();
    const { wait, stop } = inputWait();
    const out = resolve(true, wait);
    await act(async () => page.resolve([OPEN_FIVE]));
    const got = await out;
    stop();
    expect(got[0]).toEqual({ number: 5, title: "A thing", state: "OPEN" });
  });

  it("answers nothing when unusable, and feeds nothing to a cycle reset during the wait (d)", async () => {
    const page = deferredOf<IssueInfo[]>();
    vi.mocked(forgeIssueList).mockImplementation(() => page.promise);
    const { result } = renderPinned({ headBranch: "main", commitSubjects: [] });
    const { wait, stop } = inputWait();
    expect(await result.current.pinCandidates()(false, wait)).toEqual([]);
    const resolve = result.current.pinCandidates();
    const out = resolve(true, wait);
    act(() => result.current.resetWith([]));
    await act(async () => page.resolve([OPEN_FIVE]));
    expect((await out).map((c) => c.number)).toEqual([5]);
    stop();
    act(() => result.current.upsertFromDraft({ closes: [5], relates: [] }));
    expect(result.current.chips).toEqual([]);
  });

  it("reads the page and bucket of the lens its run names (e)", async () => {
    vi.mocked(forgeIssueList).mockImplementation(async (_r, _s, _l, lens) =>
      lens === "upstream" ? [row(31, "Parent crash")] : [row(77, "Fork chore")],
    );
    const { result } = renderPinned({ headBranch: "main", commitSubjects: [] });
    act(() => result.current.resetWith([{ number: 7, keyword: "relates" }]));
    const resolve = result.current.pinCandidates();
    const { wait, stop } = inputWait();
    let got: { number: number }[] = [];
    await act(async () => {
      got = await resolve(true, wait, {
        sig: { repoPath: "C:/r/app", lens: "upstream" },
      });
    });
    stop();
    expect(got.map((c) => c.number)).toEqual([31]);
    expect(
      vi.mocked(forgeIssueList).mock.calls.some((c) => c[3] === "upstream"),
    ).toBe(true);
  });

  // Control: read the generation inside the resolver call instead of in
  // pinCandidates; first failure A2.
  it("keeps the pressed cycle's candidates and feeds no reseeded cycle (g)", async () => {
    vi.mocked(forgeIssueList).mockResolvedValue([row(12, "Twelve")]);
    const { result } = renderPinned({ headBranch: "main", commitSubjects: [] });
    await waitFor(() => expect(forgeIssueList).toHaveBeenCalled());
    await act(async () => undefined);
    const resolve = result.current.pinCandidates();
    act(() => result.current.resetWith([]));
    const { wait, stop } = inputWait();
    let got: { number: number }[] = [];
    await act(async () => {
      got = await resolve(true, wait);
    });
    stop();
    // A1
    expect(got.map((c) => c.number)).toContain(12);
    act(() => result.current.upsertFromDraft({ closes: [12], relates: [] }));
    // A2
    expect(result.current.chips).toEqual([]);
  });

  // Control: invert the resolver's generation check; first failure: the chip
  // assertion.
  it("adds the model's issue from a run of the same cycle (g, positive)", async () => {
    vi.mocked(forgeIssueList).mockResolvedValue([row(12, "Twelve")]);
    const { result } = renderPinned({ headBranch: "main", commitSubjects: [] });
    await waitFor(() => expect(forgeIssueList).toHaveBeenCalled());
    await act(async () => undefined);
    const resolve = result.current.pinCandidates();
    const { wait, stop } = inputWait();
    await act(async () => {
      await resolve(true, wait);
    });
    stop();
    act(() => result.current.upsertFromDraft({ closes: [12], relates: [] }));
    expect(result.current.chips.map((c) => c.number)).toEqual([12]);
  });
});

const LINK = {
  siteHost: "acme.atlassian.net",
  projectKey: "PROJ",
  projectName: "Project",
};
const jiraRow = (key: string, summary: string) =>
  ({
    key,
    summary,
    statusCategory: "new",
    updatedAt: "2026-01-01T00:00:00Z",
  }) as Awaited<ReturnType<typeof jiraIssueList>>[number];

function renderPinnedJira(headBranch: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    () =>
      useJiraMentionChips({
        repoPath: "C:/r/app",
        enabled: true,
        headBranch,
        commitSubjects: [],
        link: LINK,
      }),
    { wrapper },
  );
}

describe("pinCandidates: a run's Jira candidates, read under its wait (T3)", () => {
  beforeEach(() => {
    vi.mocked(jiraIssueList).mockReset();
    vi.mocked(jiraIssueView).mockReset();
  });

  it("orders chips, then page-hit keys, then ranked rows, with no per-key probe (f)", async () => {
    const page = deferredOf<Awaited<ReturnType<typeof jiraIssueList>>>();
    vi.mocked(jiraIssueList).mockImplementation(() => page.promise);
    // The hook's own seeding probes an untitled chip; the run never does.
    vi.mocked(jiraIssueView).mockResolvedValue({
      ...jiraProbed,
      key: "PROJ-1",
    });
    const { result } = renderPinnedJira("proj-7-fix");
    await act(async () => result.current.resetWith(["PROJ-1"]));
    const resolve = result.current.pinCandidates();
    const { wait, stop } = inputWait();
    expect(await resolve(null, wait)).toEqual([]);
    const probesBefore = vi.mocked(jiraIssueView).mock.calls.length;
    const out = resolve(LINK, wait);
    await act(async () =>
      page.resolve([
        jiraRow("PROJ-3", "Other work"),
        jiraRow("PROJ-7", "Fix the thing"),
        jiraRow("PROJ-1", "The chip"),
      ]),
    );
    const got = await out;
    stop();
    expect(got.map((c) => c.key)).toEqual(["PROJ-1", "PROJ-7", "PROJ-3"]);
    expect(vi.mocked(jiraIssueView).mock.calls.length).toBe(probesBefore);
  });

  // Control: read the generation inside the resolver call instead of in
  // pinCandidates; first failure: the no-chip assertion.
  it("keeps the pressed cycle's candidates and feeds no reseeded cycle (g)", async () => {
    vi.mocked(jiraIssueList).mockResolvedValue([jiraRow("PROJ-7", "Seven")]);
    const { result } = renderPinnedJira("main");
    await waitFor(() => expect(jiraIssueList).toHaveBeenCalled());
    await act(async () => undefined);
    const resolve = result.current.pinCandidates();
    act(() => result.current.resetWith([]));
    const { wait, stop } = inputWait();
    let got: { key: string }[] = [];
    await act(async () => {
      got = await resolve(LINK, wait);
    });
    stop();
    expect(got.map((c) => c.key)).toContain("PROJ-7");
    act(() => result.current.upsertFromDraft({ jiraMentions: ["PROJ-7"] }));
    expect(result.current.chips).toEqual([]);
  });

  // Control: invert the resolver's generation check; first failure: the chip
  // assertion.
  it("adds the model's mention from a run of the same cycle (g, positive)", async () => {
    vi.mocked(jiraIssueList).mockResolvedValue([jiraRow("PROJ-7", "Seven")]);
    const { result } = renderPinnedJira("main");
    await waitFor(() => expect(jiraIssueList).toHaveBeenCalled());
    await act(async () => undefined);
    const resolve = result.current.pinCandidates();
    const { wait, stop } = inputWait();
    await act(async () => {
      await resolve(LINK, wait);
    });
    stop();
    act(() => result.current.upsertFromDraft({ jiraMentions: ["PROJ-7"] }));
    expect(result.current.chips.map((c) => c.key)).toEqual(["PROJ-7"]);
  });
});
