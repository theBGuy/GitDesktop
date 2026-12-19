import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadPersistedResearch } from "@/features/research/persistence";

// The saved research list, served by a store that never touches disk.
const saved = vi.hoisted(() => ({ runs: [] as unknown[] }));

vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: () => async () => ({
    get: async () => saved.runs,
    set: async () => undefined,
  }),
}));

const run = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  repoPath: "C:/repo",
  agent: "claude",
  model: "",
  effort: "",
  depth: "standard",
  sessionId: `s-${id}`,
  currentPrompt: "",
  stopped: false,
  text: "",
  segments: [],
  report: "",
  ...extra,
});

const TURN = (prompt: string) => ({
  prompt,
  text: `${prompt} answered`,
  segments: [],
  report: `# ${prompt}`,
});

beforeEach(() => {
  saved.runs = [];
});

describe("loading saved research runs", () => {
  it("keeps a run whose earlier turns answered when its last turn is empty", async () => {
    saved.runs = [
      run("kept", {
        history: [TURN("first"), TURN("second")],
        currentPrompt: "third",
        stopped: true,
      }),
    ];
    const loaded = await loadPersistedResearch();
    expect(loaded.map((r) => r.id)).toEqual(["kept"]);
    expect(loaded[0]?.history?.map((h) => h.prompt)).toEqual([
      "first",
      "second",
    ]);
    expect(loaded[0]).toMatchObject({ generating: false, status: "" });
  });

  it("still drops an empty run with no earlier turns", async () => {
    saved.runs = [
      run("empty"),
      run("empty-history", { history: [] }),
      run("answered", { text: "an answer" }),
    ];
    const loaded = await loadPersistedResearch();
    expect(loaded.map((r) => r.id)).toEqual(["answered"]);
  });
});
