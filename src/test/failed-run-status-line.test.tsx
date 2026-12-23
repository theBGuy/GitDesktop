import { act, cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlanView } from "@/features/plan/PlanView";
import { type PlanRun, usePlanStore } from "@/features/plan/store";
import { ResearchView } from "@/features/research/ResearchView";
import { type ResearchRun, useResearchStore } from "@/features/research/store";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { renderWithClient } from "./markdown-mermaid-fixtures";

// An agent can report its failure and take a while to exit. Until it has, the
// line beside Stop says so, and the reason stands once, in the document.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => structuredClone(DEFAULT_SETTINGS)),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: { provider: "github" } }),
  usePendingRepoWrites: () => [],
}));
vi.mock("@/features/plan/persistence", () => ({
  loadPersistedPlans: vi.fn(async () => []),
  savePersistedPlans: vi.fn(async () => undefined),
}));
vi.mock("@/features/research/persistence", () => ({
  loadPersistedResearch: vi.fn(async () => []),
  savePersistedResearch: vi.fn(async () => undefined),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));

Element.prototype.scrollIntoView ??= () => undefined;

const REASON = "stream disconnected before completion";
const WAITING = "Waiting for the agent to exit…";

const SHARED = {
  repoPath: "C:/repo",
  agent: "codex",
  model: "",
  effort: "",
  nativeSessionId: null,
  seed: null,
  generating: true,
  stopped: false,
  text: "",
  status: "",
  segments: [],
  costUsd: null,
  error: null,
} as const;
const PLAN = {
  ...SHARED,
  id: "p1",
  sessionId: "sid-p1",
  origin: { goal: "Cache the unicorn", issueTitle: null },
  draft: null,
  implementedSessionId: null,
} as unknown as PlanRun;
const RESEARCH = {
  ...SHARED,
  id: "r1",
  depth: "deep",
  sessionId: "sid-r1",
  origin: { topic: "Topic", depth: "deep" },
  currentPrompt: "Where does the unicorn live?",
  report: null,
  reportPath: null,
} as unknown as ResearchRun;

type Patch = Pick<Partial<PlanRun>, "status" | "error" | "generating">;
const VIEWS = [
  [
    "plan",
    "Exploring the repository…",
    () => {
      usePlanStore.setState({ runs: [PLAN], activePlanId: PLAN.id });
      renderWithClient(<PlanView repoPath="C:/repo" />);
      return (patch: Patch) =>
        usePlanStore.setState((s) => ({
          runs: s.runs.map((run) => ({ ...run, ...patch })),
        }));
    },
  ],
  [
    "research",
    "Researching the web…",
    () => {
      useResearchStore.setState({
        runs: [RESEARCH],
        activeResearchId: RESEARCH.id,
      });
      renderWithClient(<ResearchView />);
      return (patch: Patch) =>
        useResearchStore.setState((s) => ({
          runs: s.runs.map((run) => ({ ...run, ...patch })),
        }));
    },
  ],
] as const;

afterEach(cleanup);

describe.each(VIEWS)("a failed %s run", (_, exploring, open) => {
  it("shows its reason once while the agent is still exiting", () => {
    const put = open();
    expect(screen.getByText(exploring)).toBeTruthy();

    act(() => put({ status: "Reconnecting... 3/3" }));
    expect(screen.getByText("Reconnecting... 3/3")).toBeTruthy();

    act(() => put({ status: REASON, error: REASON }));
    expect(screen.getAllByText(REASON)).toHaveLength(1);
    expect(screen.getByText(WAITING)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();

    act(() => put({ status: "", generating: false }));
    expect(screen.getAllByText(REASON)).toHaveLength(1);
    expect(screen.queryByText(WAITING)).toBeNull();
    expect(screen.queryByText(exploring)).toBeNull();
  });
});
