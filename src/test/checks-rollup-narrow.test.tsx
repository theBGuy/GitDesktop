import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChecksRollup } from "@/features/pulls/ChecksRollup";
import { forgeRepoWriteAccess, forgeStatus } from "@/lib/git/api";
import type { ForgeStatus, PrCheckOut } from "@/lib/git/types";
import type { RunJob } from "@/lib/github/actions";
import { expectStaysInFlow } from "./narrow-layout";
import { unmockedCommands } from "./setup";

const HEAD_SHA = "a".repeat(40);
const RUNNING_RUN = "30";
const STEP = "Run the integration tests";

const fake = vi.hoisted(() => ({
  headRuns: { data: undefined as unknown, isError: false },
  runJobs: { data: undefined as unknown },
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgeRepoWriteAccess: vi.fn(),
}));

vi.mock("@/lib/github/actions", async (importOriginal) => {
  const idle = {
    data: undefined,
    error: null,
    isPending: true,
    isError: false,
    isPaused: false,
    isFetching: false,
    refetch: () => Promise.resolve(),
  };
  return {
    ...(await importOriginal<typeof import("@/lib/github/actions")>()),
    useHeadRuns: () => fake.headRuns,
    useRunJobs: () => fake.runJobs,
    useRunDetail: () => idle,
    useJobLogs: () => idle,
    useRunFailedLogs: () => idle,
  };
});

vi.mock("@/lib/repo-lens/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/queries")>()),
  useRepoLens: () => "origin",
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY_MS).toISOString();

const actionsCheck = (
  name: string,
  runId: string,
  jobId: string,
  over: Partial<PrCheckOut> = {},
): PrCheckOut => ({
  name,
  status: "SUCCESS",
  detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/${jobId}`,
  runId,
  jobId,
  startedAt: daysAgo(1),
  completedAt: daysAgo(1),
  ...over,
});

const LINT = actionsCheck("lint", "10", "101", { status: "FAILURE" });
const UNIT = actionsCheck("unit", "10", "102", { status: "FAILURE" });
const PASSED = actionsCheck("build", "20", "201");

const RUNNING_JOB: RunJob = {
  id: "301",
  name: "integration",
  status: "in_progress",
  conclusion: "",
  startedAt: daysAgo(0),
  completedAt: "",
  url: "",
  steps: [
    {
      name: STEP,
      status: "in_progress",
      conclusion: "",
      number: 1,
      startedAt: daysAgo(0),
      completedAt: "",
    },
  ],
};

beforeEach(() => {
  fake.headRuns = { data: [], isError: false };
  fake.runJobs = { data: undefined };
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    installed: true,
    authenticated: true,
    repo: "o/r",
    host: "github.com",
    login: "me",
    capabilities: {},
    implemented: { ciRerun: true, ciJobRerun: true },
  } as unknown as ForgeStatus);
  vi.mocked(forgeRepoWriteAccess).mockResolvedValue({
    canPush: true,
  } as never);
});

// jsdom has no scrollIntoView, which the list's arrow keys call.
Element.prototype.scrollIntoView ??= () => undefined;

afterAll(() => expect(unmockedCommands).toEqual([]));

function renderRollup(checks: PrCheckOut[], unmetRequiredContexts?: string[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ChecksRollup
        checks={checks}
        checksUnknown={false}
        checksTruncated={false}
        detailsPaused={false}
        repoPath="C:/a"
        provider="github"
        headSha={HEAD_SHA}
        crossRepository={false}
        stale={false}
        unmetRequiredContexts={unmetRequiredContexts}
      />
    </QueryClientProvider>,
  );
}

/** A check's own row button, told from its Re-run button (whose name holds the
 *  check's too) by the disclosure state only the row button carries. */
const disclosure = (name: string) =>
  screen.getByRole("button", { name: new RegExp(name), expanded: false });

/** The check's Re-run button once the write probe answered and released it. */
async function readyRerun(name: string) {
  const button = await screen.findByRole("button", {
    name: `Re-run job ${name}`,
  });
  await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled"));
  return button;
}

describe("the checks summary in a narrow pane", () => {
  // Control: take `flex-wrap` off the segments' box; red: its class assertion.
  it("wraps between the counts, never inside one", () => {
    renderRollup([
      PASSED,
      actionsCheck("pack", "20", "202"),
      LINT,
      actionsCheck("queued", "60", "601", {
        status: "PENDING",
        completedAt: undefined,
      }),
      actionsCheck("docs", "70", "701", { status: "SKIPPED" }),
    ]);
    const counts = ["2 passed", "1 failed", "1 pending", "1 skipped"];
    const button = screen.getByRole("button", { name: /2 passed/ });
    // jsdom's name computation puts no space between the segments.
    expect(button).toHaveAccessibleName(counts.join(""));
    expect(button).toHaveClass("flex", "min-w-0", "items-start");
    const box = button.lastElementChild as HTMLElement;
    expect(box).toHaveClass("flex", "flex-wrap", "min-w-0");
    expect(box.children).toHaveLength(counts.length);
    for (const count of counts) {
      const segment = within(box).getByText(count);
      expect(segment).toHaveClass("whitespace-nowrap");
      expect(segment.parentElement?.parentElement).toBe(box);
    }
  });
});

describe("the checks list in a narrow pane", () => {
  // Control: the Open full run label's token as `…:hidden`; red: its fold-token
  // assertion.
  it("folds both trailing buttons to their icons under one list container", async () => {
    // Same name twice: rows are keyed by job id, and both keep their buttons.
    const twin = actionsCheck("twin", "40", "401");
    const twin2 = actionsCheck("twin", "41", "411");
    const external: PrCheckOut = {
      name: "preview deploy",
      status: "SUCCESS",
      detailsUrl: "https://example.com/deploy",
    };
    renderRollup([LINT, PASSED, twin, twin2, external]);
    const rerun = await readyRerun("lint");
    const row = disclosure("lint").parentElement as HTMLElement;
    const list = row.closest('[class~="@container/checks-list"]');
    expect(list).not.toBeNull();
    expect(list).toHaveClass("overflow-y-auto");
    const names = ["lint", "build", "twin", "twin", "preview deploy"];
    const rows = Array.from(list?.querySelectorAll("[data-row]") ?? []);
    expect(rows).toHaveLength(names.length);
    rows.forEach((r, i) => {
      expect(r).toHaveTextContent(names[i]);
      expect(r.parentElement).toHaveClass("relative");
      // A row is never its own container.
      expect(r.closest('[class*="@container"]')).toBe(list);
    });
    const open = within(row).getByRole("button", { name: "Open full run" });
    expect(row).toContainElement(rerun);
    expect(within(rerun).getByText("Re-run")).toHaveClass(
      "@max-[28rem]/checks-list:sr-only",
    );
    expect(within(open).getByText("Open full run")).toHaveClass(
      "@max-[28rem]/checks-list:sr-only",
    );
    expect(rerun).toHaveClass("@max-[28rem]/checks-list:pr-1.5");
    expect(open).toHaveClass(
      "inline-flex",
      "@max-[28rem]/checks-list:size-6",
      "@max-[28rem]/checks-list:justify-center",
    );
    expect(rerun).toHaveAttribute(
      "title",
      "Re-run this job and any jobs that depend on it",
    );
    expect(open).toHaveAttribute("title", "Open the full run");
  });

  // Control: drop the row's `reason`; red: `aria-disabled`, since a hold without
  // a reason is a native disable.
  it("a held Re-run keeps its reason", async () => {
    const reason = "GitHub can't re-run runs older than 30 days";
    renderRollup([{ ...LINT, startedAt: daysAgo(31) }]);
    const rerun = await screen.findByRole("button", {
      name: "Re-run job lint",
    });
    expect(rerun).toHaveAttribute("aria-disabled", "true");
    // The write probe's own hold comes first, and gives way to this one.
    await waitFor(() => expect(rerun).toHaveAccessibleDescription(reason));
    expect(rerun.parentElement).toHaveAttribute("title", reason);
  });

  // Control: remove the wrapper's column token; red: its assertion.
  it("stacks the required word under the name", () => {
    const required = actionsCheck("deploy", "50", "501", {
      status: "CANCELLED",
    });
    renderRollup([required, PASSED], ["deploy"]);
    const name = screen.getByText("deploy");
    const word = screen.getByText("· required");
    const wrapper = name.parentElement as HTMLElement;
    expect(word.parentElement).toBe(wrapper);
    expect(wrapper).toHaveClass(
      "flex",
      "@max-[28rem]/checks-list:flex-col",
      "@max-[28rem]/checks-list:items-stretch",
    );
    expect(name).toHaveClass("@max-[28rem]/checks-list:flex-none");
    // Visible text at every width.
    expect(word.className).toBe("shrink-0 text-muted-foreground");
    const plain = screen.getByText("build");
    expect(plain.parentElement).toBe(disclosure("build"));
    expect(plain).not.toHaveClass("@max-[28rem]/checks-list:flex-none");
  });

  // Control: `size-0` as `sr-only`; red: the `size-0` assertion.
  it("a running check's step collapses in flow and stays in the row's name", async () => {
    fake.headRuns = {
      data: [
        {
          id: Number(RUNNING_RUN),
          status: "in_progress",
          conclusion: "",
          createdAt: daysAgo(0),
          startedAt: daysAgo(0),
          updatedAt: daysAgo(0),
        },
      ],
      isError: false,
    };
    fake.runJobs = { data: [RUNNING_JOB] };
    // The failed check opens the list by itself.
    renderRollup([
      LINT,
      actionsCheck("integration", RUNNING_RUN, "301", {
        status: "IN_PROGRESS",
        completedAt: undefined,
      }),
    ]);
    const step = await screen.findByText(`· ${STEP}`);
    expect(step).toHaveClass("@max-[28rem]/checks-list:size-0");
    expect(step).toHaveClass("@max-[28rem]/checks-list:-me-2", "truncate");
    expectStaysInFlow(step);
    expect(
      Array.from(step.classList).filter((c) => c.endsWith("invisible")),
    ).toEqual([]);
    expect(disclosure("integration")).toHaveAccessibleName(
      expect.stringContaining(STEP),
    );
  });

  // Control: move `data-row` with the second row's id onto its Re-run button;
  // red: the focus assertion.
  it("arrow keys step rows past the trailing buttons", async () => {
    renderRollup([LINT, UNIT]);
    await readyRerun("unit");
    const first = disclosure("lint");
    const second = disclosure("unit");
    act(() => first.focus());
    await userEvent.keyboard("{ArrowDown}");
    expect(second).toHaveFocus();
  });
});
