import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useRef } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { create } from "zustand";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { PrReviewPanel } from "@/features/pulls/PrReviewPanel";
import {
  dispatchAction,
  useEffectiveBindings,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { type ReviewContext, useReviewRun } from "@/lib/stores/reviews";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));

vi.mock("@/lib/stores/reviews", () => ({
  useReviewRun: vi.fn(),
  reviewRunSeq: vi.fn(),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSecretPreview: () => ({ data: { length: 8, masked: "hidden" } }),
}));
vi.mock("@/lib/pulls/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/queries")>()),
  useReviewHistory: () => ({ data: [] }),
  useReviewPartials: () => ({ data: [] }),
  useExternalReviews: () => ({ data: undefined }),
  useReviewerNotes: () => ({ data: undefined }),
  useDeleteReview: () => ({ mutateAsync: vi.fn() }),
  useClearReviews: () => ({ mutateAsync: vi.fn() }),
  useUpdateReviewText: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: { provider: "github" } }),
  usePendingRepoWrites: () => [],
}));
vi.mock("@/lib/ai/models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/models")>()),
  useAvailableModels: () => ({ data: { models: [] }, isFetching: false }),
}));
vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  detectAgentCli: vi.fn(async () => ({ found: true, authed: "authed" })),
}));
vi.mock("@/lib/pulls/reviews-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/reviews-history")>()),
  getLatestPartialReview: vi.fn(async () => null),
}));

function Host({ children }: { children: ReactNode }) {
  useHotkeysListener();
  const filter = useRef<HTMLInputElement>(null);
  useHotkeyAction("focus-filter", () => filter.current?.focus());
  const binding = useEffectiveBindings().get("focus-filter");
  return (
    <>
      <input ref={filter} aria-label="filter" />
      <span>{binding}</span>
      {children}
    </>
  );
}

const TEXT = "Check the zebra and the second zebra.";
const useLive = create(() => ({ text: TEXT, generating: false }));
const context: ReviewContext = {
  repoPath: "C:/repos/demo",
  lens: "origin",
  title: "Review",
  body: "",
  commitSubjects: [],
  loadDiff: async () => ({ text: "", truncated: false, files: [] }),
};
const copy = () => screen.getByRole("button", { name: "Copy" });

async function mount(stale = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = (prRef: string) => (
    <QueryClientProvider client={client}>
      <Host>
        <PrReviewPanel
          context={context}
          prKind="remote"
          prRef={prRef}
          stale={stale}
        />
      </Host>
    </QueryClientProvider>
  );
  const result = render(view("7"));
  await screen.findByText("mod+f");
  await waitFor(() => expect(client.isFetching()).toBe(0));
  return async () => {
    result.rerender(view("8"));
    await waitFor(() => expect(client.isFetching()).toBe(0));
  };
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const openByAction = () =>
  act(() => {
    dispatchAction("find-in-page");
  });

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(highlightsSupported).mockReturnValue(true);
  useLive.setState({ text: TEXT, generating: false });
  vi.mocked(useReviewRun).mockImplementation(() => {
    const { text, generating } = useLive();
    return {
      generate: vi.fn(),
      cancel: vi.fn(),
      reset: vi.fn(),
      dismissQueued: vi.fn(),
      queuedMode: undefined,
      generating,
      text,
      status: "",
      mode: "general",
      model: "model-a",
      deltaState: undefined,
      truncatedCoverage: undefined,
      phase: generating ? "running" : "done",
      error: "",
      thoughts: "",
      startedAt: 1_700_000_000_000,
      endedAt: undefined,
      recordId: undefined,
      timedOut: false,
    };
  });
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
});

afterEach(() => {
  cleanup();
  resetFindStoreForTests();
  setPainterForTests(null);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("find in the pull request review panel", () => {
  it("opens over a finished review", async () => {
    await mount();
    expect(screen.getByText(TEXT)).toBeInTheDocument();
    openByAction();
    await waitFor(() => expect(bar()).not.toBeNull());
  });

  it("draws the bar's row between the header and the output", async () => {
    await mount();
    openByAction();
    const search = await screen.findByRole("search", { name: "Find in page" });
    const row = search.parentElement;
    const header = copy().closest("[data-confirm-host]");
    const output = screen.getByText(TEXT).closest('[data-slot="scroll-area"]');
    expect(row?.previousElementSibling).toBe(header);
    expect(row?.nextElementSibling).toBe(output);
  });

  it("opens nothing while the panel is stale", async () => {
    await mount(true);
    expect(screen.getByText(TEXT)).toBeInTheDocument();
    openByAction();
    expect(bar()).toBeNull();
  });

  it("opens nothing while a run has streamed no text", async () => {
    useLive.setState({ generating: true, text: "" });
    await mount();
    expect(screen.getByText(/Starting review/)).toBeInTheDocument();
    openByAction();
    expect(bar()).toBeNull();
    act(() => useLive.setState({ text: TEXT }));
    openByAction();
    await waitFor(() => expect(bar()).not.toBeNull());
  });

  it("closes when the output is cleared", async () => {
    await mount();
    openByAction();
    expect(bar()).not.toBeNull();
    act(() => useLive.setState({ text: "" }));
    expect(bar()).toBeNull();
  });

  it("closes when the panel moves to another pull request", async () => {
    const changePullRequest = await mount();
    openByAction();
    expect(bar()).not.toBeNull();
    await changePullRequest();
    expect(screen.getByText(TEXT)).toBeInTheDocument();
    expect(bar()).toBeNull();
  });

  it("closes on Escape pressed in the pane", async () => {
    await mount();
    openByAction();
    expect(bar()).not.toBeNull();
    const control = copy();
    act(() => control.focus());
    expect(document.activeElement).toBe(control);
    fireEvent.keyDown(control, { key: "Escape", code: "Escape" });
    expect(bar()).toBeNull();
  });

  it("opens on the filter chord pressed in the pane", async () => {
    await mount();
    const user = userEvent.setup();
    const chord = "{Control>}f{/Control}";
    act(() => copy().focus());
    await user.keyboard(chord);
    expect(bar()).not.toBeNull();
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement).toBe(document.body);
    await user.keyboard(chord);
    expect(document.activeElement).toBe(screen.getByLabelText("filter"));
    expect(bar()).toBeNull();
  });
});
