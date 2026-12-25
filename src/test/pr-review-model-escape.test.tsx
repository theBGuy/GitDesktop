// The model box of the AI review panel: its name, and Escape, which closes the list and keeps
// the pick.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { PrReviewPanel } from "@/features/pulls/PrReviewPanel";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { type ReviewContext, useReviewRun } from "@/lib/stores/reviews";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/stores/reviews", () => ({
  useReviewRun: vi.fn(),
  reviewRunSeq: vi.fn(),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSecretPreview: () => ({ data: { length: 8, masked: "hidden" } }),
}));
vi.mock("@/lib/pulls/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useReviewHistory: () => ({ data: [] }),
  useReviewPartials: () => ({ data: [] }),
  useExternalReviews: () => ({ data: undefined }),
  useReviewerNotes: () => ({ data: undefined }),
  useDeleteReview: () => ({ mutateAsync: vi.fn() }),
  useClearReviews: () => ({ mutateAsync: vi.fn() }),
  useUpdateReviewText: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useForgeStatus: () => ({ data: { provider: "github" } }),
  usePendingRepoWrites: () => [],
}));
vi.mock("@/lib/ai/models", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAvailableModels: () => ({
    data: { models: ["model-a", "model-b"] },
    isFetching: false,
  }),
}));
vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  detectAgentCli: vi.fn(async () => ({ found: true, authed: "authed" })),
}));
vi.mock("@/lib/pulls/reviews-history", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getLatestPartialReview: vi.fn(async () => null),
}));

const context: ReviewContext = {
  repoPath: "C:/repos/demo",
  lens: "origin",
  title: "Review",
  body: "",
  commitSubjects: [],
  loadDiff: async () => ({ text: "", truncated: false, files: [] }),
};

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(useReviewRun).mockImplementation(
    () =>
      ({
        generate: vi.fn(),
        cancel: vi.fn(),
        reset: vi.fn(),
        dismissQueued: vi.fn(),
        generating: false,
        text: "",
        status: "",
        mode: "general",
        model: "",
        phase: "idle",
        error: "",
        thoughts: "",
        notices: [],
        timedOut: false,
      }) as never,
  );
});

it("keeps what was picked over one press and the next", async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <PrReviewPanel
        context={context}
        prKind="remote"
        prRef="7"
        stale={false}
      />
    </QueryClientProvider>,
  );
  const box = await screen.findByRole("combobox", { name: "Model" });
  await user.click(box);
  await user.click(await screen.findByRole("option", { name: "model-b" }));
  expect(box).toHaveValue("model-b");
  for (let press = 0; press < 2; press++) {
    await act(() => user.keyboard("{Escape}"));
    expect(box).toHaveValue("model-b");
  }
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
});
