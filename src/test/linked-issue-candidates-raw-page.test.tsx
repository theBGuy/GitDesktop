import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type IssueCandidate,
  useLinkedIssueChips,
} from "@/features/pulls/useLinkedIssueChips";
import { startInputWait } from "@/lib/ai/generate-inputs";
import { forgeIssueList, forgeIssueView } from "@/lib/git/api";
import type { IssueInfo } from "@/lib/git/types";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeIssueList: vi.fn(),
  forgeIssueView: vi.fn(),
}));

const row = (number: number, title: string, state: string): IssueInfo => ({
  number,
  url: `https://github.com/o/r/issues/${number}`,
  title,
  state,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  author: null,
  labels: [],
});

// A list read can lag a close, so the open page may still carry a closed row.
const PAGE = [row(12, "Crash on save", "CLOSED"), row(5, "A thing", "OPEN")];

beforeEach(() => {
  vi.mocked(forgeIssueList).mockReset().mockResolvedValue(PAGE);
  vi.mocked(forgeIssueView).mockReset();
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

/** No chips: the run's own subjects are the only reference. */
function renderChips() {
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
        headBranch: null,
        commitSubjects: [],
      }),
    { wrapper },
  );
}

describe("issue candidates: number lookups read the raw open page", () => {
  // Controls: make the extraction lookup in `deriveIssueCandidates` read
  // `openRows`, first failure A1; file `issueNumbersToProbe`'s page by state,
  // first failure A2.
  it("finds a referenced issue the open page lists as closed, unprobed", async () => {
    const { result } = renderChips();
    await waitFor(() => expect(forgeIssueList).toHaveBeenCalled());
    const resolve = result.current.pinCandidates();
    const { wait, stop } = startInputWait(new AbortController().signal);
    let candidates: IssueCandidate[] = [];
    await act(async () => {
      candidates = await resolve(true, wait, {
        commitSubjects: ["Fix crash on save (#12)"],
      }).finally(stop);
    });
    // A1
    expect(candidates[0]).toEqual({
      number: 12,
      title: "Crash on save",
      state: "CLOSED",
    });
    // A2
    expect(forgeIssueView).not.toHaveBeenCalled();
  });

  // Control: make the untitled-chip lookup in `deriveIssueCandidates` read
  // `openRows`; first failure A1.
  it("titles an untitled chip the open page lists as closed", async () => {
    let answerPage!: (rows: IssueInfo[]) => void;
    vi.mocked(forgeIssueList).mockReturnValue(
      new Promise((r) => {
        answerPage = r;
      }),
    );
    // The seed's own probe finds nothing, so only the page can title the chip.
    vi.mocked(forgeIssueView).mockRejectedValue(new Error("no view"));
    const { result } = renderChips();
    await waitFor(() => expect(forgeIssueList).toHaveBeenCalled());
    // Seeded before the page answers, so the chip is pinned untitled.
    act(() => result.current.resetWith([{ number: 12, keyword: "closes" }]));
    const resolve = result.current.pinCandidates();
    const { wait, stop } = startInputWait(new AbortController().signal);
    let candidates: IssueCandidate[] = [];
    await act(async () => {
      const run = resolve(true, wait, { commitSubjects: [] });
      answerPage(PAGE);
      candidates = await run.finally(stop);
    });
    // A1
    expect(candidates[0]).toEqual({
      number: 12,
      title: "Crash on save",
      state: "CLOSED",
    });
  });
});
