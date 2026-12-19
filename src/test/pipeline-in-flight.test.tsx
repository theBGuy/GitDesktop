import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgeGlMrMergeState } from "@/lib/git/api";
import { PIPELINE_IN_FLIGHT, useGlMrMergeState } from "@/lib/git/queries";
import type { GitLabMrMergeState } from "@/lib/git/types";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeGlMrMergeState: vi.fn(),
}));

afterEach(() => cleanup());

const state = (over: Partial<GitLabMrMergeState>): GitLabMrMergeState =>
  ({
    autoMergeEnabled: false,
    detailedMergeStatus: "ci_still_running",
    pipelineStatus: "",
    pipelineUrl: "",
    ...over,
  }) as GitLabMrMergeState;

/** The interval the hook's poll asks for once `data` has landed. */
async function intervalFor(data: GitLabMrMergeState): Promise<unknown> {
  vi.mocked(forgeGlMrMergeState).mockResolvedValue(data);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useGlMrMergeState("C:/r", 4), {
    wrapper,
  });
  await waitFor(() => expect(result.current.data).toMatchObject(data));
  const query = client
    .getQueryCache()
    .find({ queryKey: ["repo", "C:/r", "pr", "origin", 4, "gl-merge-state"] });
  if (!query) throw new Error("merge-state query not cached");
  const interval = query.observers[0]?.options.refetchInterval;
  if (typeof interval !== "function") throw new Error("no interval function");
  return interval(query);
}

describe("GitLab pipelines in flight", () => {
  it("are GitLab's active statuses plus created, and nothing ending or blocked", () => {
    expect(PIPELINE_IN_FLIGHT).toEqual([
      "created",
      "waiting_for_resource",
      "preparing",
      "waiting_for_callback",
      "pending",
      "running",
    ]);
  });

  it("poll fast while the pipeline waits on a callback, auto-merge off", async () => {
    expect(
      await intervalFor(state({ pipelineStatus: "waiting_for_callback" })),
    ).toBe(8_000);
  });

  it("poll slowly while the pipeline is ending or blocked", async () => {
    for (const pipelineStatus of ["canceling", "scheduled", "manual"])
      expect(await intervalFor(state({ pipelineStatus }))).toBe(30_000);
  });
});
