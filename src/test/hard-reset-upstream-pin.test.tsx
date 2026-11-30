import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitReset } from "@/lib/git/api";
import { useHardResetToCommit } from "@/lib/git/queries";

// The api module is the seam; everything else in it stays real.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitReset: vi.fn(),
}));

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => {
  vi.mocked(gitReset).mockReset();
});

describe("useHardResetToCommit's upstream pin", () => {
  it("forwards expectedUpstream as gitReset's sixth argument", async () => {
    vi.mocked(gitReset).mockResolvedValue(undefined);
    const { result } = renderHook(() => useHardResetToCommit("/r"), {
      wrapper,
    });
    await act(() =>
      result.current.mutateAsync({
        hash: "t",
        expectedHead: "l",
        expectedBranch: "main",
        expectedUpstream: "t",
      }),
    );
    expect(gitReset).toHaveBeenCalledWith("/r", "t", "hard", "l", "main", "t");
  });

  it("sends no upstream pin when the caller gives none", async () => {
    vi.mocked(gitReset).mockResolvedValue(undefined);
    const { result } = renderHook(() => useHardResetToCommit("/r"), {
      wrapper,
    });
    await act(() =>
      result.current.mutateAsync({
        hash: "t",
        expectedHead: "l",
        expectedBranch: "main",
      }),
    );
    expect(gitReset).toHaveBeenCalledWith(
      "/r",
      "t",
      "hard",
      "l",
      "main",
      undefined,
    );
  });
});
