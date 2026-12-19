import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ResearchComposer,
  ResearchView,
} from "@/features/research/ResearchView";
import { type ResearchRun, useResearchStore } from "@/features/research/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  listAgentModels: vi.fn(async () => []),
}));
vi.mock("@/features/research/persistence", () => ({
  loadPersistedResearch: vi.fn(async () => []),
  savePersistedResearch: vi.fn(async () => undefined),
}));
vi.mock("@/features/plan/persistence", () => ({
  loadPersistedPlans: vi.fn(async () => []),
  savePersistedPlans: vi.fn(async () => undefined),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));

const RUN: ResearchRun = {
  id: "a",
  repoPath: "C:/repo",
  agent: "antigravity",
  model: "",
  effort: "",
  depth: "deep",
  sessionId: "sid-a",
  nativeSessionId: "native-a",
  origin: { topic: "Topic", depth: "deep" },
  seed: null,
  generating: false,
  stopped: false,
  text: "# Findings",
  status: "",
  segments: [],
  report: { title: "T", report: "# Findings" },
  costUsd: null,
  reportPath: null,
  error: null,
};

function renderIn(node: ReactNode) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      {node}
    </QueryClientProvider>,
  );
}

/** The closest ancestor of the submit button that also holds the model field. */
function controlsRow(submit: string): HTMLElement {
  const model = screen.getByRole("combobox", { name: "Agent model" });
  let el = screen.getByRole("button", { name: submit }).parentElement;
  while (el && !el.contains(model)) el = el.parentElement;
  if (!el) throw new Error(`no row holds both ${submit} and the model field`);
  return el;
}

// jsdom lays nothing out, so the wrap class stands in for the layout; the live
// drive at a narrow window is the proof that the submit control stays in view.
describe("research controls rows wrap when they run out of width", () => {
  afterEach(() => {
    expect(unmockedCommands).toEqual([]);
  });

  beforeEach(() => {
    unmockedCommands.length = 0;
    vi.mocked(loadSettings).mockImplementation(async () =>
      structuredClone(DEFAULT_SETTINGS),
    );
  });

  it("the start row wraps", () => {
    renderIn(<ResearchComposer repoPath="C:/repo" seed={null} />);
    expect(controlsRow("Research")).toHaveClass("flex-wrap");
  });

  it("the follow-up row wraps", () => {
    useResearchStore.setState({ runs: [RUN], activeResearchId: "a" });
    renderIn(<ResearchView />);
    expect(controlsRow("Send")).toHaveClass("flex-wrap");
  });
});
