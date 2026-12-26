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
  onTestFinished,
  vi,
} from "vitest";
import { create } from "zustand";
import {
  getSnapshot,
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { PrReviewPanel } from "@/features/pulls/PrReviewPanel";
import { TabPanel } from "@/features/repository/TabPanel";
import { getAvailableSnapshot } from "@/lib/hotkeys/handler-registry";
import {
  dispatchAction,
  useEffectiveBindings,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import {
  getLatestPartialReview,
  type PersistedReview,
} from "@/lib/pulls/reviews-history";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import {
  type ReviewContext,
  type ReviewPhase,
  useReviewRun,
} from "@/lib/stores/reviews";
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
  useReviewHistory: (
    _repo: string,
    _lens: string,
    _kind: string,
    ref: string,
  ) => ({
    data: useSaved((s) => s.byRef[ref] ?? NO_RECORDS),
  }),
  useReviewPartials: (
    _repo: string,
    _lens: string,
    _kind: string,
    ref: string,
  ) => ({
    data: useSaved((s) => s.partialsByRef[ref] ?? NO_RECORDS),
  }),
  useExternalReviews: () => ({ data: undefined }),
  useReviewerNotes: () => ({ data: undefined }),
  // Drops the record as the real delete's refetch would.
  useDeleteReview: (
    _repo: string,
    _lens: string,
    _kind: string,
    ref: string,
  ) => ({
    mutateAsync: vi.fn(async (id: string) => dropSaved(ref, id)),
  }),
  // Empties the scope, kept partials included, as the real clear does.
  useClearReviews: (
    _repo: string,
    _lens: string,
    _kind: string,
    ref: string,
  ) => ({
    mutateAsync: vi.fn(async () => clearSaved(ref)),
  }),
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

const NO_RECORDS: PersistedReview[] = [];
const useSaved = create<{
  byRef: Record<string, PersistedReview[]>;
  partialsByRef: Record<string, PersistedReview[]>;
}>(() => ({
  byRef: {},
  partialsByRef: {},
}));
function clearSaved(ref: string) {
  useSaved.setState((s) => ({
    byRef: { ...s.byRef, [ref]: NO_RECORDS },
    partialsByRef: { ...s.partialsByRef, [ref]: NO_RECORDS },
  }));
}
function dropSaved(ref: string, id: string) {
  useSaved.setState((s) => ({
    byRef: {
      ...s.byRef,
      [ref]: (s.byRef[ref] ?? NO_RECORDS).filter((r) => r.id !== id),
    },
  }));
}
function saved(
  id: string,
  text: string,
  finishedAt: number,
  extra: Partial<PersistedReview> = {},
): PersistedReview {
  return {
    schemaVersion: 1,
    id,
    kind: "remote",
    ref: "7",
    mode: "general",
    model: "model-b",
    title: "Review",
    text,
    headSha: "abc",
    startedAt: finishedAt - 1_000,
    finishedAt,
    ...extra,
  };
}
const SAVED_TEXT = "A second look at the parser.";

// Opens the Previous reviews list if it is folded, then toggles the row.
function toggleSaved(id: string) {
  const list = screen.getByRole("button", { name: /Previous reviews/ });
  if (list.getAttribute("aria-expanded") !== "true") fireEvent.click(list);
  const row = document.querySelector<HTMLElement>(`[data-row="${id}"]`);
  if (!row) throw new Error(`no row ${id}`);
  fireEvent.click(row);
}

let currentMatch: Range | null = null;

const TEXT = "Check the zebra and the second zebra.";
const useLive = create<{ text: string; phase: ReviewPhase }>(() => ({
  text: TEXT,
  phase: "done",
}));
const context: ReviewContext = {
  repoPath: "C:/repos/demo",
  lens: "origin",
  title: "Review",
  body: "",
  commitSubjects: [],
  loadDiff: async () => ({ text: "", truncated: false, files: [] }),
};
const copy = () => screen.getByRole("button", { name: "Copy" });

function mountView(stale: boolean) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = (prRef: string, shown = true) => (
    <QueryClientProvider client={client}>
      <Host>
        <TabPanel active={shown}>
          <PrReviewPanel
            context={context}
            prKind="remote"
            prRef={prRef}
            stale={stale}
          />
        </TabPanel>
      </Host>
    </QueryClientProvider>
  );
  return { client, view };
}

async function mount(stale = false) {
  const { client, view } = mountView(stale);
  const result = render(view("7"));
  await screen.findByText("mod+f");
  await waitFor(() => expect(client.isFetching()).toBe(0));
  return async () => {
    result.rerender(view("8"));
    await waitFor(() => expect(client.isFetching()).toBe(0));
  };
}

/** Mounts PR 7 in a tab panel; the returned setter hides or shows its tab. */
async function mountTab() {
  const { client, view } = mountView(false);
  const result = render(view("7"));
  await screen.findByText("mod+f");
  await waitFor(() => expect(client.isFetching()).toBe(0));
  return (shown: boolean) => act(() => result.rerender(view("7", shown)));
}

const PARTIAL = "Check the zebra.";
function keepPartial() {
  useLive.setState({ phase: "idle", text: "" });
  vi.mocked(getLatestPartialReview).mockResolvedValueOnce({
    schemaVersion: 1,
    id: "partial",
    kind: "remote",
    ref: "7",
    mode: "general",
    model: "model-a",
    title: context.title,
    text: PARTIAL,
    headSha: "abc",
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_001_000,
    phase: "error",
  });
}
async function mountPartial() {
  keepPartial();
  await mount();
  await screen.findByText(PARTIAL);
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const openByAction = () =>
  act(() => {
    dispatchAction("find-in-page");
  });

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(highlightsSupported).mockReturnValue(true);
  useLive.setState({ text: TEXT, phase: "done" });
  vi.mocked(useReviewRun).mockImplementation(() => {
    const { text, phase } = useLive();
    return {
      generate: vi.fn(),
      cancel: vi.fn(),
      reset: vi.fn(),
      dismissQueued: vi.fn(),
      queuedMode: undefined,
      generating: phase === "running" || phase === "queued",
      text,
      status: "",
      mode: "general",
      model: "model-a",
      deltaState: undefined,
      truncatedCoverage: undefined,
      phase,
      error: "",
      thoughts: "",
      notices: [],
      startedAt: 1_700_000_000_000,
      endedAt: undefined,
      recordId: undefined,
      timedOut: false,
    };
  });
  useSaved.setState({ byRef: {}, partialsByRef: {} });
  currentMatch = null;
  setPainterForTests(() => ({
    paint: (_all, current) => {
      currentMatch = current;
    },
    clear: vi.fn(),
  }));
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

  it("shows a kept partial review whose first read failed, without a remount", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    vi.mocked(getLatestPartialReview).mockRejectedValueOnce(new Error("held"));
    keepPartial();
    await mount();
    expect(screen.queryByText(PARTIAL)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(screen.getByText(PARTIAL)).toBeInTheDocument();
  });

  it("counts a match in a kept partial review with no live text", async () => {
    await mountPartial();
    openByAction();
    const field = screen.getByRole("textbox", { name: "Find" });
    await userEvent.setup().type(field, "zebra");
    await waitFor(() => expect(screen.getByText("1 of 1")).toBeVisible());
  });

  it("withholds find while a new run hides a kept partial review", async () => {
    await mountPartial();
    expect(getAvailableSnapshot().has("find-in-page")).toBe(true);
    act(() => useLive.setState({ phase: "running" }));
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    await waitFor(() =>
      expect(getAvailableSnapshot().has("find-in-page")).toBe(false),
    );
  });

  it("opens over text streamed before a review failed", async () => {
    useLive.setState({ phase: "error" });
    await mount();
    expect(screen.getByText(/The review failed/)).toBeInTheDocument();
    expect(screen.getByText(TEXT)).toBeInTheDocument();
    openByAction();
    await waitFor(() => expect(bar()).not.toBeNull());
  });

  it("withholds find when a failed review has no streamed text", async () => {
    await mountPartial();
    expect(getAvailableSnapshot().has("find-in-page")).toBe(true);
    act(() => useLive.setState({ phase: "error" }));
    expect(screen.getByText(/The review failed/)).toBeInTheDocument();
    await waitFor(() =>
      expect(getAvailableSnapshot().has("find-in-page")).toBe(false),
    );
  });

  it("draws the bar's row above the header", async () => {
    await mount();
    openByAction();
    const search = await screen.findByRole("search", { name: "Find in page" });
    const row = search.parentElement;
    const header = copy().closest("[data-confirm-host]");
    const output = screen.getByText(TEXT).closest('[data-slot="scroll-area"]');
    expect(row?.previousElementSibling).toBeNull();
    const below = row?.nextElementSibling;
    expect(below?.children[0]).toBe(header);
    expect(below?.children[1]).toBe(output);
    await waitFor(() => expect(below?.children).toHaveLength(2));
  });

  // jsdom has no layout, so the classes that share a short column are the contract:
  // the header shrinks and scrolls to its floor, the output keeps its own floor, and
  // the root scrolls the two floors when they don't both fit.
  it("gives the header and the output the shrink, floor and scroll classes a short panel needs", async () => {
    await mount();
    const header = copy().closest<HTMLElement>("[data-confirm-host]");
    const output = screen
      .getByText(TEXT)
      .closest<HTMLElement>('[data-slot="scroll-area"]');
    const root = header?.parentElement;
    expect(output?.parentElement).toBe(root);
    expect([...(root?.classList ?? [])]).toEqual(
      expect.arrayContaining(["min-h-0", "flex-1", "overflow-y-auto", "pb-2"]),
    );
    expect([...(header?.classList ?? [])]).toEqual(
      expect.arrayContaining(["min-h-24", "overflow-y-auto", "p-3"]),
    );
    expect(header?.classList.contains("shrink-0")).toBe(false);
    expect([...(output?.classList ?? [])]).toEqual(
      expect.arrayContaining(["min-h-24", "flex-1", "overflow-hidden"]),
    );
    await waitFor(() =>
      expect(output?.classList.contains("min-h-0")).toBe(false),
    );
  });

  it("counts an expanded saved review's match before the live one", async () => {
    useSaved.setState({ byRef: { "7": [saved("s1", SAVED_TEXT, 1_700_000)] } });
    await mount();
    toggleSaved("s1");
    expect(screen.getByText(SAVED_TEXT)).toBeInTheDocument();
    openByAction();
    const field = screen.getByRole("textbox", { name: "Find" });
    await userEvent.setup().type(field, "second");
    await waitFor(() => expect(screen.getByText("1 of 2")).toBeVisible());
    const header = screen
      .getByText(SAVED_TEXT)
      .closest<HTMLElement>("[data-confirm-host]");
    await waitFor(() =>
      expect(header?.contains(currentMatch?.startContainer ?? null)).toBe(true),
    );
  });

  it("opens nothing while the panel is stale", async () => {
    await mount(true);
    expect(screen.getByText(TEXT)).toBeInTheDocument();
    openByAction();
    expect(bar()).toBeNull();
  });

  it("opens nothing while a run has streamed no text", async () => {
    useLive.setState({ phase: "running", text: "" });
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

const available = () => getAvailableSnapshot().has("find-in-page");
const field = () => screen.getByRole("textbox", { name: "Find" });

// Live output empty, so only the saved list can offer find.
async function mountSavedOnly(
  byRef: Record<string, PersistedReview[]>,
  stale = false,
) {
  useLive.setState({ text: "", phase: "idle" });
  useSaved.setState({ byRef });
  const changePullRequest = await mount(stale);
  expect(available()).toBe(false);
  return changePullRequest;
}

describe("find over saved reviews in the review panel", () => {
  it("offers find over an expanded saved review and counts its match", async () => {
    await mountSavedOnly({ "7": [saved("s1", SAVED_TEXT, 1_700_000)] });
    toggleSaved("s1");
    expect(available()).toBe(true);
    openByAction();
    await userEvent.setup().type(field(), "second");
    await waitFor(() => expect(screen.getByText("1 of 1")).toBeVisible());
  });

  it("closes when the saved review's row collapses", async () => {
    await mountSavedOnly({ "7": [saved("s1", SAVED_TEXT, 1_700_000)] });
    toggleSaved("s1");
    openByAction();
    expect(bar()).not.toBeNull();
    toggleSaved("s1");
    expect(bar()).toBeNull();
    await waitFor(() => expect(available()).toBe(false));
  });

  it("closes when the Previous reviews list folds", async () => {
    await mountSavedOnly({ "7": [saved("s1", SAVED_TEXT, 1_700_000)] });
    toggleSaved("s1");
    openByAction();
    expect(bar()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Previous reviews/ }));
    expect(bar()).toBeNull();
    await waitFor(() => expect(available()).toBe(false));
  });

  it("closes on Trim and leaves focus in the trim box", async () => {
    await mountSavedOnly({ "7": [saved("s1", SAVED_TEXT, 1_700_000)] });
    toggleSaved("s1");
    openByAction();
    expect(bar()).not.toBeNull();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /Trim before re-running/ }));
    expect(bar()).toBeNull();
    expect(available()).toBe(false);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("textbox", {
          name: "Edit the previous review's findings",
        }),
      ),
    );
  });

  it("withholds find over an expanded saved review with blank text", async () => {
    await mountSavedOnly({ "7": [saved("s1", "  ", 1_700_000)] });
    toggleSaved("s1");
    expect(
      document.querySelector('[data-row="s1"]')?.getAttribute("aria-expanded"),
    ).toBe("true");
    openByAction();
    expect(bar()).toBeNull();
    await waitFor(() => expect(available()).toBe(false));
  });

  it("withholds find over an expanded saved review while stale", async () => {
    await mountSavedOnly({ "7": [saved("s1", SAVED_TEXT, 1_700_000)] }, true);
    toggleSaved("s1");
    expect(screen.getByText(SAVED_TEXT)).toBeInTheDocument();
    openByAction();
    expect(bar()).toBeNull();
    await waitFor(() => expect(available()).toBe(false));
  });

  it("offers find over live text whatever the saved list shows", async () => {
    useSaved.setState({ byRef: { "7": [saved("s1", SAVED_TEXT, 1_700_000)] } });
    await mount();
    expect(available()).toBe(true);
    toggleSaved("s1");
    toggleSaved("s1");
    await waitFor(() => expect(available()).toBe(true));
  });

  it("offers find over a blank saved review's thought process only while it is open", async () => {
    await mountSavedOnly({
      "7": [
        saved("s1", "  ", 1_700_000, { thoughts: "Walked the lexer first." }),
      ],
    });
    toggleSaved("s1");
    expect(available()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /Thought process/ }));
    await waitFor(() => expect(available()).toBe(true));
    openByAction();
    await userEvent.setup().type(field(), "lexer");
    await waitFor(() => expect(getSnapshot().count).toBe(1));
  });

  it("searches a saved review's thought process only while it is open", async () => {
    await mountSavedOnly({
      "7": [
        saved("s1", SAVED_TEXT, 1_700_000, {
          thoughts: "Walked the lexer first.",
        }),
      ],
    });
    toggleSaved("s1");
    openByAction();
    await userEvent.setup().type(field(), "lexer");
    await waitFor(() => expect(getSnapshot().query).toBe("lexer"));
    expect(getSnapshot().count).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: /Thought process/ }));
    await waitFor(() => expect(getSnapshot().count).toBe(1));
  });

  it("stays open through a run start over an expanded saved review", async () => {
    useSaved.setState({ byRef: { "7": [saved("s1", SAVED_TEXT, 1_700_000)] } });
    await mount();
    toggleSaved("s1");
    openByAction();
    await userEvent.setup().type(field(), "second");
    await waitFor(() => expect(screen.getByText("1 of 2")).toBeVisible());
    act(() => useLive.setState({ text: "", phase: "queued" }));
    expect(bar()).not.toBeNull();
    await waitFor(() => expect(getSnapshot().count).toBe(1));
    act(() => useLive.setState({ phase: "running" }));
    expect(bar()).not.toBeNull();
    act(() => useLive.setState({ text: "The second pass." }));
    await waitFor(() => {
      expect(getSnapshot().count).toBe(2);
      expect(bar()).not.toBeNull();
    });
  });

  it("lands focus on the pane when a refresh drops the expanded review", async () => {
    await mountSavedOnly({
      "7": [
        saved("s1", SAVED_TEXT, 1_700_002),
        saved("s2", "Another pass over the parser.", 1_700_001),
      ],
    });
    toggleSaved("s1");
    openByAction();
    const pane = bar()?.parentElement?.parentElement;
    act(() => field().focus());
    expect(document.activeElement).toBe(field());
    act(() => dropSaved("7", "s1"));
    expect(bar()).toBeNull();
    expect(available()).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(pane));
  });

  it("closes when the expanded review is deleted and keeps focus off the page", async () => {
    await mountSavedOnly({
      "7": [
        saved("s1", SAVED_TEXT, 1_700_002),
        saved("s2", "Another pass over the parser.", 1_700_001),
      ],
    });
    toggleSaved("s1");
    openByAction();
    expect(bar()).not.toBeNull();
    const row = document
      .querySelector('[data-row="s1"]')
      ?.closest<HTMLElement>('[role="listitem"]');
    const trash = row?.querySelector<HTMLElement>(
      '[aria-label="Delete this review from history"]',
    );
    if (!trash) throw new Error("no delete button");
    // The delete asks first; no prompt host here, so the answer is Delete.
    const ask = useConfirm.getState().ask;
    useConfirm.setState({ ask: async () => true });
    try {
      await userEvent.setup().click(trash);
    } finally {
      useConfirm.setState({ ask });
    }
    await waitFor(() => expect(bar()).toBeNull());
    expect(available()).toBe(false);
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(
        document.querySelector('[data-row="s2"]'),
      );
    });
  });

  it("closes on a pull request switch and stays withheld there", async () => {
    const changePullRequest = await mountSavedOnly({
      "7": [saved("s1", SAVED_TEXT, 1_700_000)],
      "8": [
        saved("s2", "Another pass over the parser.", 1_700_001, { ref: "8" }),
      ],
    });
    toggleSaved("s1");
    openByAction();
    expect(bar()).not.toBeNull();
    await changePullRequest();
    expect(document.querySelector('[data-row="s2"]')).not.toBeNull();
    expect(bar()).toBeNull();
    await waitFor(() => expect(available()).toBe(false));
  });

  it("finds the text of an expanded kept partial", async () => {
    useSaved.setState({
      partialsByRef: {
        "7": [
          saved("p1", "Stopped while reading the lexer.", 1_700_000, {
            phase: "error",
          }),
        ],
      },
    });
    await mountSavedOnly({});
    expect(screen.queryByText(/Stopped early/)).toBeNull();
    toggleSaved("p1");
    expect(screen.getByText("Stopped early")).toBeInTheDocument();
    expect(available()).toBe(true);
    openByAction();
    await userEvent.setup().type(field(), "lexer");
    await waitFor(() => expect(screen.getByText("1 of 1")).toBeVisible());
  });

  it("closes on a confirmed clear and lands focus on the provider picker", async () => {
    await mountSavedOnly({ "7": [saved("s1", SAVED_TEXT, 1_700_000)] });
    toggleSaved("s1");
    openByAction();
    expect(bar()).not.toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Clear history" }));
    await user.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(bar()).toBeNull());
    expect(available()).toBe(false);
    expect(screen.queryByRole("button", { name: /Previous reviews/ })).toBe(
      null,
    );
    const picker = document.querySelector(
      "[data-confirm-host] [data-confirm-fallback]",
    );
    expect(picker).not.toBeNull();
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(picker);
    });
  });

  it("offers find again when its tab is hidden and shown with a saved review expanded", async () => {
    useLive.setState({ text: "", phase: "idle" });
    useSaved.setState({ byRef: { "7": [saved("s1", SAVED_TEXT, 1_700_000)] } });
    const setShown = await mountTab();
    expect(available()).toBe(false);
    toggleSaved("s1");
    expect(available()).toBe(true);
    openByAction();
    expect(bar()).not.toBeNull();
    setShown(false);
    await waitFor(() => expect(available()).toBe(false));
    setShown(true);
    expect(
      document.querySelector('[data-row="s1"]')?.getAttribute("aria-expanded"),
    ).toBe("true");
    await waitFor(() => expect(available()).toBe(true));
    openByAction();
    await userEvent.setup().type(field(), "second");
    await waitFor(() => expect(screen.getByText("1 of 1")).toBeVisible());
  });
});

// The panel inside its PR view's scrolling detail column. jsdom resolves no
// Tailwind class and lays nothing out: the stand-in column's inline overflow is
// what find's scroll-host lookup reads, and its geometry is stubbed.
describe("find in the review panel inside the detail column", () => {
  const rangeRect = Range.prototype.getBoundingClientRect;
  afterEach(() => {
    Range.prototype.getBoundingClientRect = rangeRect;
  });

  async function mountInColumn(focusable = true) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <Host>
          <div data-testid="column" tabIndex={focusable ? -1 : undefined}>
            <PrReviewPanel context={context} prKind="remote" prRef="7" />
          </div>
        </Host>
      </QueryClientProvider>,
    );
    await screen.findByText("mod+f");
    await waitFor(() => expect(client.isFetching()).toBe(0));
    const column = screen.getByTestId("column");
    column.style.overflowY = "auto";
    let scrolled = 0;
    Object.defineProperties(column, {
      clientHeight: { value: 100, configurable: true },
      scrollHeight: { value: 2_000, configurable: true },
      scrollTop: {
        get: () => scrolled,
        set: (v: number) => {
          scrolled = v;
        },
        configurable: true,
      },
    });
    column.getBoundingClientRect = () => new DOMRect(0, 0, 800, 100);
    return { column, scrolled: () => scrolled };
  }

  it("scrolls the column to a match below its fold", async () => {
    const user = userEvent.setup();
    const { column, scrolled } = await mountInColumn();
    // The scroller inside the column that holds the match: 200 px tall, its
    // top 50 px down the column's content. Each box's top is its base offset
    // less the scroll of every stubbed scroller above it.
    const inner = screen
      .getAllByText(/zebra/)[0]
      .closest<HTMLElement>(".overflow-y-auto");
    if (!inner || inner === column) throw new Error("no inner scroller");
    inner.style.overflowY = "auto";
    let innerScrolled = 0;
    Object.defineProperties(inner, {
      clientHeight: { value: 200, configurable: true },
      scrollHeight: { value: 2_000, configurable: true },
      scrollTop: {
        get: () => innerScrolled,
        set: (v: number) => {
          innerScrolled = v;
        },
        configurable: true,
      },
    });
    inner.getBoundingClientRect = () =>
      new DOMRect(0, 50 - scrolled(), 800, 200);
    // Every match draws 500 px down the column's content, below both folds.
    Range.prototype.getBoundingClientRect = function (this: Range) {
      const inside = inner.contains(this.startContainer) ? innerScrolled : 0;
      return new DOMRect(0, 500 - scrolled() - inside, 40, 16);
    };
    openByAction();
    await waitFor(() => expect(bar()).not.toBeNull());
    await user.type(bar()?.querySelector("input") as HTMLElement, "zebra");
    await waitFor(() => expect(innerScrolled).toBeGreaterThan(0));
    await waitFor(() => expect(scrolled()).toBeGreaterThan(0));
    // The match ends inside both client boxes.
    const at = 500 - scrolled() - innerScrolled;
    expect(at).toBeGreaterThanOrEqual(50 - scrolled());
    expect(at + 16).toBeLessThanOrEqual(250 - scrolled());
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at + 16).toBeLessThanOrEqual(100);
  });

  /** Opens from Copy, both it and the panel root drawn below the column's
   *  box, then closes with Escape; where focus lands. */
  async function escapeLanding(focusable: boolean) {
    const user = userEvent.setup();
    const { column } = await mountInColumn(focusable);
    const root = column.firstElementChild as HTMLElement;
    root.getBoundingClientRect = () => new DOMRect(0, 300, 800, 400);
    const opener = copy();
    opener.getBoundingClientRect = () => new DOMRect(0, 320, 50, 20);
    act(() => opener.focus());
    openByAction();
    await waitFor(() => expect(bar()).not.toBeNull());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(bar()).toBeNull());
    return { column, root };
  }

  it("lands Escape on the column when the opener and the panel are out of view", async () => {
    const { column } = await escapeLanding(true);
    expect(document.activeElement).toBe(column);
  });

  it("control: a column without a tabindex leaves focus on the panel root", async () => {
    const { root } = await escapeLanding(false);
    expect(document.activeElement).toBe(root);
  });
});
