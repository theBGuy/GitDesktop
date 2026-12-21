import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PrReviewPanel } from "@/features/pulls/PrReviewPanel";
import { SHORT_PANE_HOST_CLASS } from "@/lib/detail-column";
import type { PersistedReview } from "@/lib/pulls/reviews-history";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { type ReviewContext, useReviewRun } from "@/lib/stores/reviews";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/stores/reviews", () => ({
  useReviewRun: vi.fn(),
  reviewRunSeq: vi.fn(),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSecretPreview: () => ({ data: { length: 8, masked: "hidden" } }),
}));
const SAVED = vi.hoisted((): { records: unknown[] } => ({ records: [] }));
vi.mock("@/lib/pulls/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/queries")>()),
  useReviewHistory: () => ({ data: SAVED.records }),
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

const LIVE = "The live review of the parser.";
/** Far past the 256 px cap: one paragraph per line. */
const SAVED_TEXT = Array.from(
  { length: 60 },
  (_, i) => `Saved finding ${i}.`,
).join("\n\n");
const saved: PersistedReview = {
  schemaVersion: 1,
  id: "s1",
  kind: "remote",
  ref: "7",
  mode: "general",
  model: "model-b",
  title: "Review",
  text: SAVED_TEXT,
  thoughts: "Thinking about the parser first.",
  headSha: "abc",
  startedAt: 1_700_000_000_000,
  finishedAt: 1_700_000_001_000,
};
const context: ReviewContext = {
  repoPath: "C:/repos/demo",
  lens: "origin",
  title: "Review",
  body: "",
  commitSubjects: [],
  loadDiff: async () => ({ text: "", truncated: false, files: [] }),
};
const classes = (el: Element | null | undefined) =>
  (el?.getAttribute("class") ?? "").split(/\s+/);

const CSS = readFileSync(join(process.cwd(), "src", "App.css"), "utf8");
/** Whether a stylesheet defines the short-pane variant as a `pane` container
 *  under 40rem tall. */
const definesShortPane = (css: string) =>
  /@custom-variant\s+short-pane\s*\{\s*@container\s+pane\s+\(\s*height\s*<\s*40rem\s*\)\s*\{\s*@slot\s*;\s*\}\s*\}/.test(
    css,
  );

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  SAVED.records = [saved];
  vi.mocked(useReviewRun).mockImplementation(() => ({
    generate: vi.fn(),
    cancel: vi.fn(),
    reset: vi.fn(),
    dismissQueued: vi.fn(),
    queuedMode: undefined,
    generating: false,
    text: LIVE,
    status: "",
    mode: "general",
    model: "model-a",
    deltaState: undefined,
    truncatedCoverage: undefined,
    phase: "done",
    error: "",
    thoughts: "",
    startedAt: 1_700_000_000_000,
    endedAt: undefined,
    recordId: undefined,
    timedOut: false,
  }));
});
afterEach(cleanup);
afterAll(() => expect(unmockedCommands).toEqual([]));

// jsdom evaluates no container query, so the variant's tokens are the check; a
// real short panel measured the header, the saved review and the output each
// scrolling on their own inside the panel's one column.
describe("the AI review panel when the panel is short", () => {
  it("defines the short-pane variant once, on the pane container under 40rem", () => {
    expect(definesShortPane(CSS)).toBe(true);
    expect(CSS.match(/@custom-variant\s+short-pane\b/g)).toHaveLength(1);
    // The window-height variant it replaced is gone.
    expect(CSS).not.toMatch(/@media\s*\(\s*max-height:\s*48rem\s*\)/);
    // Without its container query the variant is gone.
    const without = CSS.split("\n")
      .filter((line) => !line.includes("@container pane"))
      .join("\n");
    expect(definesShortPane(without)).toBe(false);
  });

  it("scrolls as one when short and keeps each cap at full height", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <PrReviewPanel
          context={context}
          prKind="remote"
          prRef="7"
          stale={false}
        />
      </QueryClientProvider>,
    );
    const live = await screen.findByText(LIVE);
    fireEvent.click(screen.getByRole("button", { name: /Previous reviews/ }));
    const row = document.querySelector<HTMLElement>('[data-row="s1"]');
    expect(row).not.toBeNull();
    fireEvent.click(row as HTMLElement);
    const finding = await screen.findByText("Saved finding 59.");
    // Its thoughts open inside the same box, adding to its height.
    fireEvent.click(screen.getByRole("button", { name: "Thought process" }));
    const thoughts = screen.getByText("Thinking about the parser first.");

    // The header: shrinks and scrolls at full height, kept whole when short.
    const header = document.querySelector("[data-confirm-host]");
    expect(header).toContainElement(finding);
    expect(classes(header)).toEqual(
      expect.arrayContaining([
        "min-h-24",
        "overflow-y-auto",
        "short-pane:shrink-0",
        "short-pane:overflow-visible",
      ]),
    );

    // The expanded saved review: capped at full height, uncapped when short.
    const review = finding.closest(".max-h-64");
    expect(header).toContainElement(review as HTMLElement);
    expect(review).toContainElement(thoughts);
    expect(classes(review)).toEqual(
      expect.arrayContaining([
        "max-h-64",
        "overflow-y-auto",
        "short-pane:max-h-none",
        "short-pane:overflow-visible",
      ]),
    );

    // The live output: fills the rest at full height, natural height when short.
    const output = live.closest('[data-slot="scroll-area"]');
    expect(classes(output)).toEqual(
      expect.arrayContaining([
        "min-h-24",
        "flex-1",
        "overflow-hidden",
        "short-pane:flex-none",
      ]),
    );

    // Both sit in the find root, which is the scroller left when short.
    const root = header?.parentElement;
    expect(root).toContainElement(output as HTMLElement);
    expect(classes(root)).toEqual(
      expect.arrayContaining(["min-h-0", "flex-1", "overflow-y-auto"]),
    );

    // The panel body is the `pane` container those tokens query, its height
    // set by the column's flex, never by its content.
    const body = root?.parentElement;
    expect(SHORT_PANE_HOST_CLASS.split(" ")).toEqual([
      "[container-type:size]",
      "[container-name:pane]",
    ]);
    expect(classes(body)).toEqual(
      expect.arrayContaining([
        "flex",
        "flex-col",
        "min-h-64",
        "flex-1",
        ...SHORT_PANE_HOST_CLASS.split(" "),
      ]),
    );

    // The trim box: its full-height cap, and a lower one when short so Save fits.
    fireEvent.click(
      screen.getByRole("button", { name: "Trim before re-running" }),
    );
    const trim = screen.getByRole("textbox", {
      name: "Edit the previous review's findings",
    });
    expect(header).toContainElement(trim);
    expect(classes(trim)).toEqual(
      expect.arrayContaining([
        "max-h-72",
        "min-h-24",
        "resize-y",
        "short-pane:max-h-40",
      ]),
    );
    client.clear();
  }, 30_000);
});
