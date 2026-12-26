import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCommitSubmit } from "@/features/commit/useCommitSubmit";
import { useUiStore } from "@/lib/stores/ui";

// The skip-hooks flag through a commit's optimistic clear and its settle.
const h = vi.hoisted(() => ({ commit: vi.fn() }));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useRepoStatus: () => ({
    data: {
      branch: { name: "main", oid: "1111111" },
      entries: [{ path: "a.txt", staged: "modified", unstaged: null }],
    },
  }),
  useCommit: () => ({ mutateAsync: h.commit, isPending: false }),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (repo: string) => `${repo}/.git`,
}));
vi.mock("@/lib/commit-options/queries", () => ({
  useCommitOptions: () => ({
    read: {
      status: "ready",
      options: { signoff: false, pushAfterCommit: false },
    },
    retry: () => undefined,
  }),
  useSaveCommitOption: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/lib/branch-rules/queries", () => ({
  useEffectiveBranchRules: () => ({}),
  useEffectiveBranchRulesSettling: () => false,
}));
vi.mock("@/lib/branch-rules/match", () => ({
  requiresPullRequest: () => false,
}));
vi.mock("@/features/commit/useGenerateCommitMessage", () => ({
  useGenerateCommitMessage: () => ({
    generate: () => undefined,
    cancel: () => undefined,
    generating: false,
  }),
}));
vi.mock("@/lib/automations/runner", () => ({
  triggerAutomations: () => undefined,
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: () => undefined,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => false,
  useAiConfigured: () => false,
}));

const ui = () => useUiStore.getState();

beforeEach(() => {
  h.commit.mockReset();
  useUiStore.setState(useUiStore.getInitialState(), true);
});

/** A commit pressed with the flag on, held until the test settles it. */
async function press() {
  let resolve: (value: unknown) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  h.commit.mockReturnValue(
    new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    }),
  );
  const client = new QueryClient();
  const { result } = renderHook(
    () => useCommitSubmit("C:/repo", { active: true }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  act(() => {
    ui().setCommitTitle("Fix");
    ui().setCommitSkipHooks(true);
  });
  let done: Promise<void> = Promise.resolve();
  await act(async () => {
    done = result.current.doCommit();
  });
  expect(h.commit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ noVerify: true }),
  );
  expect(ui().commitSkipHooks).toBe(false);
  return {
    land: () =>
      act(async () => {
        resolve({ hash: "abc1234", unconfirmed: false, raced: null });
        await done;
      }),
    fail: () =>
      act(async () => {
        reject({ kind: "git", message: "fatal: hook said no" });
        await done;
      }),
  };
}

describe("skip hooks through a commit", () => {
  it("comes back with the message when the commit fails", async () => {
    const run = await press();
    await run.fail();
    expect(ui().commitTitle).toBe("Fix");
    expect(ui().commitSkipHooks).toBe(true);
  });

  it("stays off once the commit lands", async () => {
    const run = await press();
    await run.land();
    expect(ui().commitTitle).toBe("");
    expect(ui().commitSkipHooks).toBe(false);
  });
});
