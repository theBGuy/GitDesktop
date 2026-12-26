// Every backend the composer reaches, for its test files. Imported before anything else.
import { vi } from "vitest";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./store-harness")).fakeApi,
);
vi.mock("@/features/agent/agentNumber", () => {
  const state = { numbers: {}, ensure: () => undefined };
  return {
    useAgentNumbers: Object.assign(
      (select: (s: typeof state) => unknown) => select(state),
      { getState: () => state },
    ),
    useAgentNumber: () => undefined,
  };
});
vi.mock("@/features/terminal/session-shells", () => ({
  endSessionShell: async () => undefined,
  releaseFolder: async () => ({
    forget: async () => undefined,
    done: () => undefined,
  }),
}));
vi.mock("@/lib/stores/worktree-removal", () => ({
  certainRemoveRefusal: async () => null,
}));
// A start reads settings.json again, which `composerClient` writes.
vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("../settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("../settings-disk")).withStoreStep(await original()),
);
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { info: vi.fn(), error: vi.fn() }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/ai/sandbox-queries", () => ({
  useContainerStatus: vi.fn(() => ({ data: undefined, isError: false })),
}));
vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listAgentModels: async () => [],
  listAgentEffortLevels: async () => ({
    perModel: false,
    levels: [],
    reason: null,
  }),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // The composer asks again every few seconds.
  gitStatus: vi.fn(async () => ({
    branch: { head: "main", oid: "c0ffee" },
    entries: [],
  })),
  gitListTracked: vi.fn(async () =>
    ["src/reports/weekly.ts", "src/reports/daily.ts", "README.md"].map(
      (path) => ({ path }),
    ),
  ),
  readAgentCommands: vi.fn(async () => []),
  readTextFile: vi.fn(async () => ""),
  forgeAssignableUsers: vi.fn(async () => []),
  forgeIssueList: vi.fn(async () => []),
  forgePrList: vi.fn(async () => []),
  forgeIssueView: vi.fn(),
  forgePrView: vi.fn(),
  fetchPrHead: vi.fn(),
  gitBranchTips: vi.fn(async () => ({})),
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
}));
