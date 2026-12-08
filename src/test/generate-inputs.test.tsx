import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrParentBranchesOptions,
  parentTargetBase,
} from "@/features/pulls/create-pr-parent";
import {
  createPrRunInputs,
  resolveParentRange,
  resolvePrLens,
} from "@/features/pulls/pr-generate-inputs";
import {
  type ResolvePrInputs,
  useGeneratePrDescription,
} from "@/features/pulls/useGeneratePrDescription";
import type { ResolveIssueCandidates } from "@/features/pulls/useLinkedIssueChips";
import { createAiClient } from "@/lib/ai/client";
import {
  awaitQueryInput,
  GENERATE_INPUT_WAIT_MS,
  raceInput,
  startInputWait,
} from "@/lib/ai/generate-inputs";
import {
  forgeRepoLabels,
  gitBranchDiff,
  gitFetchRemote,
  readRepoInstructions,
} from "@/lib/git/api";
import {
  branchAheadOptions,
  forgeStatusOptions,
  remotesOptions,
} from "@/lib/git/queries";
import type { ForgeStatus, RepoLabel } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/ai/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranchDiff: vi.fn(),
  readRepoInstructions: vi.fn(),
  gitFetchRemote: vi.fn(),
  gitRemoteBranches: vi.fn(async () => []),
  gitRemoteDefaultBranch: vi.fn(async () => "main"),
  forgeRepoLabels: vi.fn(),
}));

const REPO = "C:/repo";
const KEY = ["repo", REPO, "probe"] as const;

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const macrotask = () => new Promise((r) => setTimeout(r, 0));

/** A query function answering by call number; `pending` holds calls from that number on. */
function counting(answers: string[], pendingFrom = Number.POSITIVE_INFINITY) {
  const held = deferred<string>();
  let calls = 0;
  const answer = vi.fn(() => {
    calls += 1;
    if (calls >= pendingFrom) return held.promise;
    return Promise.resolve(answers[calls - 1] ?? "new");
  });
  return { answer, held, count: () => calls };
}

afterEach(() => {
  vi.useRealTimers();
  onlineManager.setOnline(true);
});

describe("awaitQueryInput", () => {
  it("answers stale idle data at once, with no request", async () => {
    // Control: call `fetchQuery` alone; first failure: the call-count assertion.
    const qc = client();
    const { answer, count } = counting(["old", "old"]);
    await qc.fetchQuery({ queryKey: KEY, queryFn: answer });
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(
      await awaitQueryInput(qc, { queryKey: KEY, queryFn: answer }, wait),
    ).toBe("old");
    expect(count()).toBe(1);
    stop();
  });

  it("answers stale data under a refetch in flight without joining it", async () => {
    // Control: call `fetchQuery` alone; first failure: the resolved-value
    // assertion (a join stays pending with call 2).
    const qc = client();
    const { answer, held, count } = counting(["old"], 2);
    await qc.fetchQuery({ queryKey: KEY, queryFn: answer });
    const refetch = qc.fetchQuery({
      queryKey: KEY,
      queryFn: answer,
      staleTime: 0,
    });
    const { wait, stop } = startInputWait(new AbortController().signal);
    let got: string | undefined = "unset";
    void awaitQueryInput(qc, { queryKey: KEY, queryFn: answer }, wait).then(
      (v) => {
        got = v;
      },
    );
    await macrotask();
    expect(got).toBe("old");
    expect(count()).toBe(2);
    held.resolve("new");
    await refetch;
    stop();
  });

  it("answers an errored idle read with undefined and no new call", async () => {
    const qc = client();
    const answer = vi.fn(() => Promise.reject(new Error("boom")));
    await qc
      .fetchQuery({ queryKey: KEY, queryFn: answer })
      .catch(() => undefined);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(
      await awaitQueryInput(qc, { queryKey: KEY, queryFn: answer }, wait),
    ).toBeUndefined();
    expect(answer).toHaveBeenCalledTimes(1);
    stop();
  });

  it("answers undefined offline without starting a read", async () => {
    const qc = client();
    const answer = vi.fn(() => Promise.resolve("x"));
    onlineManager.setOnline(false);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(
      await awaitQueryInput(qc, { queryKey: KEY, queryFn: answer }, wait),
    ).toBeUndefined();
    expect(answer).not.toHaveBeenCalled();
    stop();
  });

  it("starts no request once the wait ended", async () => {
    const qc = client();
    const answer = vi.fn(() => Promise.resolve("x"));
    const { wait, stop } = startInputWait(new AbortController().signal);
    stop();
    expect(
      await awaitQueryInput(qc, { queryKey: KEY, queryFn: answer }, wait),
    ).toBeUndefined();
    expect(answer).not.toHaveBeenCalled();
  });

  it("joins a read in flight with no data", async () => {
    const qc = client();
    const { answer, held, count } = counting([], 1);
    const first = qc.fetchQuery({ queryKey: KEY, queryFn: answer });
    const { wait, stop } = startInputWait(new AbortController().signal);
    const joined = awaitQueryInput(
      qc,
      { queryKey: KEY, queryFn: answer },
      wait,
    );
    held.resolve("answer");
    expect(await joined).toBe("answer");
    await first;
    expect(count()).toBe(1);
    stop();
  });

  it("answers undefined for a joined read cancelled by cancelQueries", async () => {
    const qc = client();
    const { answer } = counting([], 1);
    const first = qc
      .fetchQuery({ queryKey: KEY, queryFn: answer })
      .catch(() => undefined);
    const { wait, stop } = startInputWait(new AbortController().signal);
    const joined = awaitQueryInput(
      qc,
      { queryKey: KEY, queryFn: answer },
      wait,
    );
    await qc.cancelQueries({ queryKey: KEY });
    expect(await joined).toBeUndefined();
    await first;
    stop();
  });

  it("gives up on a never-answering read at the bound", async () => {
    vi.useFakeTimers();
    const qc = client();
    const { answer, held } = counting([], 1);
    const { wait, stop } = startInputWait(new AbortController().signal);
    let got: string | undefined = "unset";
    void awaitQueryInput(qc, { queryKey: KEY, queryFn: answer }, wait).then(
      (v) => {
        got = v;
      },
    );
    await vi.advanceTimersByTimeAsync(GENERATE_INPUT_WAIT_MS - 1);
    expect(got).toBe("unset");
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toBeUndefined();
    held.resolve("late");
    stop();
  });
});

describe("raceInput", () => {
  it("handles a work that rejects after the wait ended", async () => {
    // Control: return early on `wait.isEnded()` before attaching to `work`;
    // first failure: the listener assertion of the already-ended case.
    const unhandled: unknown[] = [];
    const listener = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", listener);
    try {
      const ended = startInputWait(new AbortController().signal);
      ended.stop();
      const late = deferred<string>();
      expect(await raceInput(late.promise, ended.wait)).toBeUndefined();
      late.reject(new Error("late"));
      await macrotask();
      expect(unhandled).toEqual([]);

      const running = startInputWait(new AbortController().signal);
      const work = deferred<string>();
      const raced = raceInput(work.promise, running.wait);
      running.stop();
      expect(await raced).toBeUndefined();
      work.reject(new Error("late"));
      await macrotask();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("ends on the run's abort", async () => {
    const abort = new AbortController();
    const { wait } = startInputWait(abort.signal);
    const raced = raceInput(deferred<string>().promise, wait);
    abort.abort();
    expect(await raced).toBeUndefined();
    expect(wait.isEnded()).toBe(true);
  });
});

const github = { provider: "github", authenticated: true } as ForgeStatus;

describe("resolvePrLens", () => {
  it("follows the gate once remotes and forge status answer", async () => {
    const qc = client();
    qc.setQueryData(remotesOptions(REPO).queryKey, ["origin", "upstream"]);
    const { wait, stop } = startInputWait(new AbortController().signal);
    const forge = () => Promise.resolve(github);
    expect(await resolvePrLens(qc, REPO, "upstream", wait, forge)).toBe(
      "upstream",
    );
    expect(await resolvePrLens(qc, REPO, "origin", wait, forge)).toBe("origin");
    stop();
  });

  it("reads origin from remotes without upstream, forge still pending", async () => {
    // Control: await forge first; first failure: this case.
    const qc = client();
    qc.setQueryData(remotesOptions(REPO).queryKey, ["origin"]);
    const { wait, stop } = startInputWait(new AbortController().signal);
    const forge = vi.fn(() => deferred<ForgeStatus | undefined>().promise);
    expect(await resolvePrLens(qc, REPO, "upstream", wait, forge)).toBe(
      "origin",
    );
    expect(forge).not.toHaveBeenCalled();
    stop();
  });

  it("reads origin when the remotes read failed", async () => {
    // Control: default an unanswered gate to open; first failure: this case.
    const qc = client();
    await qc
      .fetchQuery({
        queryKey: remotesOptions(REPO).queryKey,
        queryFn: () => Promise.reject(new Error("no remotes")),
      })
      .catch(() => undefined);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(
      await resolvePrLens(qc, REPO, "upstream", wait, () =>
        Promise.resolve(github),
      ),
    ).toBe("origin");
    stop();
  });

  it("reads origin at the bound when remotes never answer", async () => {
    vi.useFakeTimers();
    const qc = client();
    const held = deferred<string[]>();
    void qc.fetchQuery({
      queryKey: remotesOptions(REPO).queryKey,
      queryFn: () => held.promise,
    });
    const { wait, stop } = startInputWait(new AbortController().signal);
    let lens: string | undefined;
    void resolvePrLens(qc, REPO, "upstream", wait, () =>
      Promise.resolve(github),
    ).then((l) => {
      lens = l;
    });
    await vi.advanceTimersByTimeAsync(GENERATE_INPUT_WAIT_MS);
    expect(lens).toBe("origin");
    held.resolve(["origin"]);
    stop();
  });
});

describe("resolveParentRange", () => {
  const pressed = { base: "main", head: "feat" };
  const aheadKey = (base: string) =>
    branchAheadOptions(REPO, `refs/remotes/upstream/${base}`, "refs/heads/feat")
      .queryKey;
  const parentKey = createPrParentBranchesOptions(REPO).queryKey;

  it("gives the whole parent range", async () => {
    const qc = client();
    qc.setQueryData(parentKey, {
      names: ["main", "dev"],
      defaultBase: "dev",
      fetchError: null,
    });
    qc.setQueryData(aheadKey("main"), [
      { subject: "up one" },
      { subject: "up two" },
    ] as never);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(await resolveParentRange(qc, REPO, pressed, wait)).toEqual({
      base: "main",
      commitSubjects: ["up one", "up two"],
      baseDiffRef: "refs/remotes/upstream/main",
    });
    stop();
  });

  it("moves a base the parent lacks to its default, empty ahead included", async () => {
    const qc = client();
    qc.setQueryData(parentKey, {
      names: ["trunk"],
      defaultBase: "trunk",
      fetchError: null,
    });
    qc.setQueryData(aheadKey("trunk"), [] as never);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(await resolveParentRange(qc, REPO, pressed, wait)).toEqual({
      base: "trunk",
      commitSubjects: [],
      baseDiffRef: "refs/remotes/upstream/trunk",
    });
    stop();
  });

  it("keeps the pressed range on a failed parent read or an empty base", async () => {
    const failed = client();
    await failed
      .fetchQuery({
        queryKey: parentKey,
        queryFn: () => Promise.reject(new Error("no upstream")),
      })
      .catch(() => undefined);
    const empty = client();
    empty.setQueryData(parentKey, {
      names: [],
      defaultBase: "",
      fetchError: null,
    });
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(
      await resolveParentRange(failed, REPO, pressed, wait),
    ).toBeUndefined();
    expect(
      await resolveParentRange(empty, REPO, pressed, wait),
    ).toBeUndefined();
    stop();
  });

  it("keeps the pressed range when the ahead read fails", async () => {
    // Control: return { base, baseDiffRef } with the pressed subjects when the
    // ahead read fails; first failure: this case.
    const qc = client();
    qc.setQueryData(parentKey, {
      names: ["main"],
      defaultBase: "main",
      fetchError: null,
    });
    await qc
      .fetchQuery({
        queryKey: aheadKey("main"),
        queryFn: () => Promise.reject(new Error("no ref")),
      })
      .catch(() => undefined);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(await resolveParentRange(qc, REPO, pressed, wait)).toBeUndefined();
    stop();
  });

  it("keeps the pressed range when the parent read never answers", async () => {
    vi.useFakeTimers();
    const qc = client();
    const held = deferred<never>();
    void qc
      .fetchQuery({ queryKey: parentKey, queryFn: () => held.promise })
      .catch(() => undefined);
    const { wait, stop } = startInputWait(new AbortController().signal);
    let range: unknown = "unset";
    void resolveParentRange(qc, REPO, pressed, wait).then((r) => {
      range = r;
    });
    await vi.advanceTimersByTimeAsync(GENERATE_INPUT_WAIT_MS);
    expect(range).toBeUndefined();
    held.reject(new Error("late"));
    stop();
  });
});

describe("parentTargetBase", () => {
  const names = ["main", "dev"];
  it.each([
    ["", false, "dev"],
    ["feat", false, "dev"],
    ["feat", true, null],
    ["main", false, null],
  ])("base %j, preset %j gives %j", (base, presetActive, expected) => {
    expect(
      parentTargetBase({
        base,
        parentNames: names,
        parentBase: "dev",
        presetActive,
      }),
    ).toBe(expected);
  });

  it("fires with the value the field already holds", () => {
    expect(
      parentTargetBase({
        base: "feat",
        parentNames: names,
        parentBase: "feat",
        presetActive: false,
      }),
    ).toBe("feat");
  });
});

describe("createPrRunInputs", () => {
  const label = (name: string) =>
    ({
      id: `L_${name}`,
      name,
      description: `${name} desc`,
      color: "ededed",
    }) as RepoLabel;

  // Control: start the labels read after the range resolves; first failure:
  // the availableLabels assertion.
  it("reads the parent's labels while the parent range is still pending", async () => {
    vi.useFakeTimers();
    // No observer caches anything: only the run's own reads can answer.
    const qc = client();
    qc.setQueryData(remotesOptions(REPO).queryKey, ["origin", "upstream"]);
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, github);
    const fetch = deferred<void>();
    vi.mocked(gitFetchRemote).mockReturnValue(fetch.promise);
    vi.mocked(forgeRepoLabels).mockImplementation(async (_repo, lens) => [
      label(lens === "upstream" ? "parent-area" : "fork-only"),
    ]);
    const issues = vi.fn<ResolveIssueCandidates>(async () => []);
    const run = createPrRunInputs(
      qc,
      {
        repoPath: REPO,
        target: "upstream",
        lens: "origin",
        base: "main",
        head: "feat",
        rangeFixed: false,
      },
      { issues, jira: vi.fn(async () => []) },
    );
    const { wait, stop } = startInputWait(new AbortController().signal);
    let inputs: Awaited<ReturnType<typeof run.inputs>> | undefined;
    void run.inputs(wait).then((v) => {
      inputs = v;
    });
    await vi.advanceTimersByTimeAsync(GENERATE_INPUT_WAIT_MS);
    expect(inputs?.availableLabels).toEqual([
      { name: "parent-area", description: "parent-area desc" },
    ]);
    // The parent range was asked for and never answered within the wait.
    expect(gitFetchRemote).toHaveBeenCalledTimes(1);
    expect(await run.range(wait)).toBeUndefined();
    expect(run.target()).toEqual({ repoPath: REPO, lens: "upstream" });
    expect(issues).toHaveBeenCalledWith(expect.anything(), wait, {
      sig: { repoPath: REPO, lens: "upstream" },
      commitSubjects: undefined,
    });
    expect(inputs?.targetAcceptsLabels).toBe(false);
    fetch.resolve();
    stop();
  });
});

describe("useGeneratePrDescription waits for its inputs inside the run", () => {
  let prompts: string[] = [];
  const diffWith = (files: number) => ({
    text: files ? "diff --git a/a.ts b/a.ts\n+x\n" : "",
    truncated: false,
    files: files ? [{ path: "a.ts", additions: 1, deletions: 0 }] : [],
    excludedFiles: 0,
    unreadableFiles: 0,
  });
  const wrap =
    (qc: QueryClient) =>
    ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
  const renderGenerator = () =>
    renderHook(() => useGeneratePrDescription(REPO), {
      wrapper: wrap(client()),
    });

  beforeEach(() => {
    prompts = [];
    vi.mocked(loadSettings).mockReset().mockResolvedValue(DEFAULT_SETTINGS);
    vi.mocked(readRepoInstructions).mockReset().mockResolvedValue("");
    vi.mocked(gitBranchDiff)
      .mockReset()
      .mockResolvedValue(diffWith(1) as never);
    vi.mocked(createAiClient)
      .mockReset()
      .mockResolvedValue({
        stream: (req: { prompt: string }) => {
          prompts.push(req.prompt);
          return (async function* () {
            yield "Title: T\n\nBody";
          })();
        },
        testConnection: async () => ({ ok: true }),
      } as never);
    vi.spyOn(toast, "error").mockClear();
  });

  // Control: drop the timer arm of `startInputWait`; first failure: the
  // stream-called assertion after the advance.
  it("streams without an unanswered input once the bound passes (a)", async () => {
    vi.useFakeTimers();
    const qc = client();
    const inputs: ResolvePrInputs = async (wait) => ({
      availableLabels:
        (await awaitQueryInput(
          qc,
          { queryKey: KEY, queryFn: () => new Promise<never>(() => undefined) },
          wait,
        )) ?? [],
    });
    const { result } = renderGenerator();
    act(() => {
      void result.current.generate("main", "feat", ["work"], vi.fn(), inputs);
    });
    await act(() => vi.advanceTimersByTimeAsync(GENERATE_INPUT_WAIT_MS - 1));
    expect(createAiClient).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(createAiClient).toHaveBeenCalledTimes(1);
    expect(prompts[0]).not.toContain("## Labels");
  });

  it("streams without labels or candidates when the resolver rejects (c)", async () => {
    const { result } = renderGenerator();
    act(() => {
      void result.current.generate("main", "feat", ["work"], vi.fn(), () =>
        Promise.reject(new Error("inputs failed")),
      );
    });
    await waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]).not.toContain("## Labels");
    expect(prompts[0]).not.toMatch(/#\d+/);
  });

  // Control: await the inputs ahead of the bail on every scope; first failure:
  // the toast assertion.
  it("says a branch range is empty while its inputs are still pending (d)", async () => {
    vi.mocked(gitBranchDiff).mockResolvedValue(diffWith(0) as never);
    const held = deferred<{ availableLabels: [] }>();
    const { result } = renderGenerator();
    act(() => {
      void result.current.generate(
        "main",
        "feat",
        [],
        vi.fn(),
        () => held.promise,
      );
    });
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "No changes between these branches to describe.",
      ),
    );
    await act(async () => held.resolve({ availableLabels: [] }));
  });

  // Control: bail before awaiting the inputs, with no provider; first failure
  // A1 (it toasts at once, and says "pull request").
  it("names a GitLab change request's noun once its inputs answer (d)", async () => {
    const held = deferred<{ provider: "gitlab"; availableLabels: [] }>();
    const supplier = vi.fn(async () => diffWith(0));
    const { result } = renderGenerator();
    act(() => {
      void result.current.generateFromDiff(
        supplier as never,
        "main",
        "feat",
        [],
        vi.fn(),
        () => held.promise,
      );
    });
    await waitFor(() => expect(supplier).toHaveBeenCalled());
    await act(macrotask);
    // A1
    expect(toast.error).not.toHaveBeenCalled();
    await act(async () =>
      held.resolve({ provider: "gitlab", availableLabels: [] }),
    );
    // A2
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(
      "No changes in this merge request to describe.",
    );
    // A3
    expect(createAiClient).not.toHaveBeenCalled();
  });
});
