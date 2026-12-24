import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import { MERMAID_SETTLE_MS } from "@/components/markdown/markdown-mermaid";
import { renderMermaidSvg } from "@/components/markdown/markdown-mermaid-engine";
import { DebugJobDialog } from "@/features/actions/DebugJobDialog";
import { PrReviewPanel } from "@/features/pulls/PrReviewPanel";
import type { RunJob } from "@/lib/github/actions";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import {
  type ReviewContext,
  type ReviewPhase,
  useReviewRun,
} from "@/lib/stores/reviews";
import { useUiStore } from "@/lib/stores/ui";
import {
  diagramsIn,
  fence,
  flowchart,
  flush,
  installPalette,
  MERMAID_SVG,
  renderWithClient,
  settle,
} from "./markdown-mermaid-fixtures";

// Each view that renders a reply while its run streams holds that reply's
// fences as code until the run ends, however long the text pauses.

vi.mock("@/components/markdown/markdown-mermaid-engine", async (orig) => ({
  ...(await orig<
    typeof import("@/components/markdown/markdown-mermaid-engine")
  >()),
  renderMermaidSvg: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: { provider: "github" } }),
  usePendingRepoWrites: () => [],
}));
// The review panel's own reads, as find-in-page-review-panel.test.tsx stubs them.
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
// The debug dialog's stream: generating and text as the test sets them.
const useStream = create<{ generating: boolean; text: string }>(() => ({
  generating: false,
  text: "",
}));
vi.mock("@/lib/ai/stream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/stream")>()),
  useAiTextStream: () => ({
    ...useStream(),
    run: async () => useStream.getState().text,
    cancel: () => undefined,
    reset: () => undefined,
    status: "",
  }),
}));

Element.prototype.scrollIntoView ??= () => undefined;

const engine = vi.mocked(renderMermaidSvg);
let removePalette: () => void;

let seq = 0;
/** The reply as it streams: a half-written diagram, the whole diagram, then
 *  more prose after it. Only the whole diagram draws; any other source fails,
 *  so a fence drawn mid-stream shows the failed note. */
function growing() {
  const name = `V${++seq}`;
  const whole = flowchart(name);
  const texts = [
    `Intro.\n\n${fence(`graph TD\n  ${name}`)}`,
    `Intro.\n\n${fence(whole)}`,
    `Intro.\n\n${fence(whole)}\n\nMore prose.`,
  ];
  engine.mockImplementation(async (source) => {
    if (source === whole) return MERMAID_SVG;
    throw new Error("half-written");
  });
  return { whole, texts };
}

const quietPeriods = () =>
  act(() => vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS * 4));

/** Streams `texts` through `put`, a quiet period after each, and checks the
 *  fences stayed code throughout. */
async function streamHeld(texts: string[], put: (text: string) => void) {
  for (const text of texts) {
    act(() => put(text));
    await quietPeriods();
    await flush();
  }
  expect(engine).not.toHaveBeenCalled();
  expect(document.querySelector("[data-mermaid-note]")).toBeNull();
  expect(document.querySelector("[data-mermaid-block]")).toBeNull();
  expect(document.querySelector("pre[data-mermaid-source]")).not.toBeNull();
}

/** The run's end draws the whole diagram, once. */
async function expectDrawn(whole: string) {
  await settle();
  expect(engine.mock.calls.map(([source]) => source)).toEqual([whole]);
  expect(diagramsIn(document.body)).toHaveLength(1);
  expect(document.querySelector("[data-mermaid-note]")).toBeNull();
}

beforeEach(() => {
  vi.useFakeTimers();
  removePalette = installPalette();
  engine.mockReset();
  useUiStore.setState(useUiStore.getInitialState(), true);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
});
afterEach(() => {
  cleanup();
  removePalette();
  vi.useRealTimers();
});

const useLive = create<{ text: string; phase: ReviewPhase }>(() => ({
  text: "",
  phase: "running",
}));
const context: ReviewContext = {
  repoPath: "C:/repos/demo",
  lens: "origin",
  title: "Review",
  body: "",
  commitSubjects: [],
  loadDiff: async () => ({ text: "", truncated: false, files: [] }),
};

describe("the AI review panel", () => {
  beforeEach(() => {
    useLive.setState({ text: "", phase: "running" });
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
  });

  it.each<ReviewPhase>(["done", "cancelled", "error"])(
    "holds the review's fences while it runs, then draws when it is %s",
    async (phase) => {
      const { whole, texts } = growing();
      renderWithClient(
        <PrReviewPanel context={context} prKind="remote" prRef="7" />,
      );
      await flush();
      await streamHeld(texts, (text) => useLive.setState({ text }));
      act(() => useLive.setState({ phase }));
      await expectDrawn(whole);
    },
  );
});

const JOB: RunJob = {
  id: "11",
  name: "build",
  status: "completed",
  conclusion: "failure",
  startedAt: "2026-12-01T00:00:00Z",
  completedAt: "2026-12-01T00:01:00Z",
  url: "https://example.com/job/11",
  steps: [],
};

describe("Debug with AI", () => {
  it("holds the diagnosis's fences while it streams, then draws", async () => {
    const { whole, texts } = growing();
    useStream.setState({ generating: true, text: "" });
    renderWithClient(
      <DebugJobDialog
        repoPath="C:/repos/demo"
        workflowName="CI"
        job={JOB}
        open
        onOpenChange={() => undefined}
      />,
    );
    await flush();
    await streamHeld(texts, (text) => useStream.setState({ text }));
    act(() => useStream.setState({ generating: false }));
    await expectDrawn(whole);
  });
});
