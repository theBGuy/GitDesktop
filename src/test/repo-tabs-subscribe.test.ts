import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/lib/repo-tabs/subscribe";
import { useUiStore } from "@/lib/stores/ui";

// The module registers its subscription once, at import.
const h = vi.hoisted(() => ({
  heal: vi.fn<(repo: { path: string; name: string }) => Promise<void>>(
    async () => undefined,
  ),
  load: vi.fn<() => Promise<void>>(async () => undefined),
}));

vi.mock("@/lib/repo-tabs/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/store")>()),
  healRepoTab: (repo: { path: string; name: string }) => h.heal(repo),
  loadRepoTabs: () => h.load(),
}));

// Read before the config clears mock calls between tests.
const loadCallsAtImport = h.load.mock.calls.length;

beforeEach(() => {
  useUiStore.setState({ repoPath: null, repoName: null });
  h.heal.mockClear();
});

describe("repo-tabs subscription", () => {
  it("starts the launch load once, at import", () => {
    expect(loadCallsAtImport).toBe(1);
  });

  it("checks the tab once per landing, under the repository's name", () => {
    useUiStore.setState({ repoPath: "C:/repos/a", repoName: "Alpha" });
    useUiStore.setState({ repoPath: "C:/repos/b", repoName: "Bravo" });
    expect(h.heal.mock.calls).toEqual([
      [{ path: "C:/repos/a", name: "Alpha" }],
      [{ path: "C:/repos/b", name: "Bravo" }],
    ]);
  });

  it.each([null, ""])("uses the folder's name when the name is %j", (name) => {
    const repoPath = "C:\\repos\\proj\\feat";
    useUiStore.setState({ repoPath, repoName: name });
    expect(h.heal.mock.calls).toEqual([[{ path: repoPath, name: "feat" }]]);
  });

  it("skips a close and a change that leaves the path alone", () => {
    useUiStore.setState({ repoPath: "C:/repos/a", repoName: "a" });
    useUiStore.setState({ repoPath: "C:/repos/a", repoName: "renamed" });
    useUiStore.setState({
      interactionEpoch: useUiStore.getState().interactionEpoch + 1,
    });
    useUiStore.setState({ repoPath: null, repoName: null });
    expect(h.heal.mock.calls).toEqual([[{ path: "C:/repos/a", name: "a" }]]);
  });
});
