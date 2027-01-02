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
  type CreatePrIdentityInput,
  createPrIdentity,
  createPrParentBranchesOptions,
  isSameBranchRef,
  parentTargetBase,
  sameCreatePrIdentity,
} from "@/features/pulls/create-pr-parent";
import {
  type CreatePrDialogState,
  type CreatePrPress,
  cachedCreatePrIdentity,
  createPrRunInputs,
  resolveIdentityRange,
  resolvePrLens,
} from "@/features/pulls/pr-generate-inputs";
import {
  labelPickChoices,
  REFUSED_RANGE,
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
import { aiExcludePatterns } from "@/lib/ai/ignore";
import {
  forgeRepoLabels,
  gitBranchDiff,
  gitFetchRemote,
  gitRemoteBranches,
  readRepoInstructions,
} from "@/lib/git/api";
import {
  branchAheadOptions,
  forgeStatusOptions,
  remoteBranchesOptions,
  remotesOptions,
  repoLabelsOptions,
} from "@/lib/git/queries";
import type { ForgeStatus, RemoteLens, RepoLabel } from "@/lib/git/types";
import { jiraLinkOptions } from "@/lib/jira/queries";
import { reviewNoteKey } from "@/lib/review-notes/queries";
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

  // Control: park offline on any mode but a literal "always"; first failure:
  // the offlineFirst call assertion.
  it("reads offline under a mode that doesn't park, its own or the client's", async () => {
    onlineManager.setOnline(false);
    const { wait, stop } = startInputWait(new AbortController().signal);
    const own = client();
    const first = vi.fn(() => Promise.resolve("first"));
    expect(
      await awaitQueryInput(
        own,
        { queryKey: KEY, queryFn: first, networkMode: "offlineFirst" },
        wait,
      ),
    ).toBe("first");
    expect(first).toHaveBeenCalledTimes(1);
    const defaulted = client();
    defaulted.setQueryDefaults(KEY, { networkMode: "always" });
    const always = vi.fn(() => Promise.resolve("always"));
    expect(
      await awaitQueryInput(
        defaulted,
        { queryKey: KEY, queryFn: always },
        wait,
      ),
    ).toBe("always");
    expect(always).toHaveBeenCalledTimes(1);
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
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, github);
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

describe("createPrIdentity", () => {
  const input = (
    over: Partial<CreatePrIdentityInput> = {},
  ): CreatePrIdentityInput => ({
    lens: "upstream",
    base: "main",
    head: "feat",
    draft: 1,
    parent: { pending: false, names: ["dev", "rel"], base: "dev" },
    proposal: null,
    isBaseHeld: false,
    forkNames: ["main", "feat"],
    forkBase: () => "main",
    presetBase: null,
    ...over,
  });

  it("maps a base the parent lacks to its default, the reconcile's write", () => {
    expect(createPrIdentity(input())).toEqual({
      identity: {
        lens: "upstream",
        baseRef: "refs/remotes/upstream/dev",
        head: "feat",
        draft: 1,
      },
      base: "dev",
      reseed: "dev",
    });
  });

  it("keeps a base the parent has, and the seed while its read is pending", () => {
    expect(createPrIdentity(input({ base: "rel" }))).toMatchObject({
      identity: { baseRef: "refs/remotes/upstream/rel" },
      reseed: null,
    });
    const pending = createPrIdentity(
      input({ parent: { pending: true, names: [], base: "" } }),
    );
    expect(pending.reseed).toBeNull();
    expect(pending.identity.baseRef).toBeNull();
  });

  it("reseeds a fork base that isn't local, and keeps a local one", () => {
    expect(createPrIdentity(input({ lens: "origin", base: "dev" }))).toEqual({
      identity: {
        lens: "origin",
        baseRef: "refs/heads/main",
        head: "feat",
        draft: 1,
      },
      base: "main",
      reseed: "main",
    });
    expect(createPrIdentity(input({ lens: "origin" }))).toMatchObject({
      identity: { baseRef: "refs/heads/main" },
      reseed: null,
    });
  });

  it("reads a selected preset's own ref on either side", () => {
    const presetBase = { name: "x", ref: "refs/remotes/upstream/x" };
    for (const lens of ["upstream", "origin"] as const)
      expect(
        createPrIdentity(input({ lens, base: "x", presetBase })),
      ).toMatchObject({
        identity: { baseRef: "refs/remotes/upstream/x" },
        reseed: null,
      });
  });

  it("matches only a decided identity, on every axis", () => {
    const a = createPrIdentity(input()).identity;
    expect(sameCreatePrIdentity(a, { ...a })).toBe(true);
    expect(sameCreatePrIdentity(a, { ...a, lens: "origin" })).toBe(false);
    expect(sameCreatePrIdentity(a, { ...a, baseRef: "refs/heads/dev" })).toBe(
      false,
    );
    expect(sameCreatePrIdentity(a, { ...a, head: "x" })).toBe(false);
    expect(sameCreatePrIdentity(a, { ...a, draft: 2 })).toBe(false);
    const undecided = { ...a, baseRef: null };
    expect(sameCreatePrIdentity(undecided, { ...undecided })).toBe(false);
  });
});

describe("cachedCreatePrIdentity", () => {
  const state: CreatePrDialogState = {
    target: "upstream",
    base: "main",
    head: "feat",
    draft: 1,
    forkNames: ["main", "feat"],
    forkBase: () => "main",
    wantedOnParent: undefined,
    proposal: null,
    preset: undefined,
  };
  const seedGate = (qc: QueryClient, remotes: string[]) => {
    qc.setQueryData(remotesOptions(REPO).queryKey, remotes);
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, github);
  };

  // Control: compute the lens from `state.target` alone; first failure: the
  // closed-gate assertion.
  it("follows the gate both ways, the reconcile applied", () => {
    const open = client();
    seedGate(open, ["origin", "upstream"]);
    open.setQueryData(createPrParentBranchesOptions(REPO).queryKey, {
      names: ["dev"],
      defaultBase: "dev",
      fetchError: null,
    });
    expect(cachedCreatePrIdentity(open, REPO, state).identity).toEqual({
      lens: "upstream",
      baseRef: "refs/remotes/upstream/dev",
      head: "feat",
      draft: 1,
    });
    const closed = client();
    seedGate(closed, ["origin"]);
    expect(
      cachedCreatePrIdentity(closed, REPO, { ...state, base: "dev" }).identity,
    ).toEqual({
      lens: "origin",
      baseRef: "refs/heads/main",
      head: "feat",
      draft: 1,
    });
  });

  it("gives a proposal of the other target's way to this one's, a pick's not", () => {
    const open = client();
    seedGate(open, ["origin", "upstream"]);
    open.setQueryData(createPrParentBranchesOptions(REPO).queryKey, {
      names: ["main", "release"],
      defaultBase: "main",
      fetchError: null,
    });
    const wanting = { ...state, wantedOnParent: "release" };
    const refOf = (lens: RemoteLens | null) =>
      cachedCreatePrIdentity(open, REPO, {
        ...wanting,
        proposal: lens && { lens, isFallback: false },
      }).identity.baseRef;
    expect(refOf("origin")).toBe("refs/remotes/upstream/release");
    expect(refOf("upstream")).toBe("refs/remotes/upstream/main");
    expect(refOf(null)).toBe("refs/remotes/upstream/main");
  });

  // Control: read the parent as answered; first failure: the reseed.
  it("holds the seed undecided while the parent's read is pending", () => {
    const qc = client();
    seedGate(qc, ["origin", "upstream"]);
    expect(cachedCreatePrIdentity(qc, REPO, state)).toMatchObject({
      identity: { lens: "upstream", baseRef: null },
      reseed: null,
    });
  });
});

describe("resolveIdentityRange", () => {
  const aheadKey = (base: string) =>
    branchAheadOptions(REPO, base, "refs/heads/feat").queryKey;
  const subjects = [{ subject: "one" }, { subject: "two" }] as never;
  const identity = (lens: RemoteLens, baseRef: string | null) => ({
    lens,
    baseRef,
    head: "feat",
    draft: 1,
  });

  it("reads the parent's range from its remote-tracking ref", async () => {
    const qc = client();
    qc.setQueryData(aheadKey("refs/remotes/upstream/dev"), subjects);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(
      await resolveIdentityRange(
        qc,
        REPO,
        {
          identity: identity("upstream", "refs/remotes/upstream/dev"),
          base: "dev",
        },
        wait,
      ),
    ).toEqual({
      base: "dev",
      commitSubjects: ["one", "two"],
      baseDiffRef: "refs/remotes/upstream/dev",
    });
    stop();
  });

  it("reads origin's copy on the fork when the remote-branch read lists it", async () => {
    const qc = client();
    qc.setQueryData(remoteBranchesOptions(REPO).queryKey, [
      { name: "main", remote: "origin", lastCommitDate: "" },
    ]);
    qc.setQueryData(aheadKey("refs/remotes/origin/main"), subjects);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(
      await resolveIdentityRange(
        qc,
        REPO,
        { identity: identity("origin", "refs/heads/main"), base: "main" },
        wait,
      ),
    ).toMatchObject({ baseDiffRef: "refs/remotes/origin/main" });
    stop();
  });

  it("answers undefined for an undecided base or a failed commits read", async () => {
    const qc = client();
    await qc
      .fetchQuery({
        queryKey: aheadKey("refs/remotes/upstream/dev"),
        queryFn: () => Promise.reject(new Error("no ref")),
      })
      .catch(() => undefined);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(
      await resolveIdentityRange(
        qc,
        REPO,
        { identity: identity("upstream", null), base: "" },
        wait,
      ),
    ).toBeUndefined();
    expect(
      await resolveIdentityRange(
        qc,
        REPO,
        {
          identity: identity("upstream", "refs/remotes/upstream/dev"),
          base: "dev",
        },
        wait,
      ),
    ).toBeUndefined();
    stop();
  });

  const onOrigin = {
    identity: identity("origin", "refs/heads/main"),
    base: "main",
  };

  // Control: read an unanswered remote-branch read as "no origin copy" again;
  // first failure A1.
  it("answers undefined when the remote-branch read doesn't answer in time", async () => {
    const qc = client();
    vi.mocked(gitRemoteBranches).mockReturnValueOnce(
      new Promise(() => undefined),
    );
    qc.setQueryData(aheadKey("refs/heads/main"), subjects);
    const { wait, stop } = startInputWait(new AbortController().signal, 20);
    // A1
    expect(
      await resolveIdentityRange(qc, REPO, onOrigin, wait),
    ).toBeUndefined();
    stop();
  });

  it("reads the local base once the remote-branch read failed", async () => {
    const qc = client();
    vi.mocked(gitRemoteBranches).mockRejectedValueOnce(new Error("no git"));
    qc.setQueryData(aheadKey("refs/heads/main"), subjects);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(await resolveIdentityRange(qc, REPO, onOrigin, wait)).toMatchObject({
      baseDiffRef: "refs/heads/main",
    });
    stop();
  });

  it("reads the local base when the remote-branch read lists no origin copy", async () => {
    const qc = client();
    vi.mocked(gitRemoteBranches).mockResolvedValueOnce([
      { name: "main", remote: "upstream", lastCommitDate: "" },
    ] as never);
    qc.setQueryData(aheadKey("refs/heads/main"), subjects);
    const { wait, stop } = startInputWait(new AbortController().signal);
    expect(await resolveIdentityRange(qc, REPO, onOrigin, wait)).toMatchObject({
      baseDiffRef: "refs/heads/main",
    });
    stop();
  });
});

describe("isSameBranchRef", () => {
  it.each([
    ["refs/heads/feat", "feat", true],
    ["refs/heads/main", "feat", false],
    ["refs/remotes/upstream/feat", "feat", false],
    [null, "feat", false],
    ["refs/heads/", "", false],
    [null, "", false],
  ] as const)("base ref %j, head %j gives %j", (baseRef, head, expected) => {
    expect(isSameBranchRef(baseRef, head)).toBe(expected);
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

  /** A press on `main` → `feat`, shown under `lens`. */
  const pressOf = (
    over: {
      target?: RemoteLens;
      lens?: RemoteLens;
      notes?: string;
      notesOwned?: boolean;
    } = {},
  ): CreatePrPress => {
    const lens = over.lens ?? "origin";
    return {
      repoPath: REPO,
      state: {
        target: over.target ?? "upstream",
        base: "main",
        head: "feat",
        draft: 1,
        forkNames: ["main", "feat"],
        forkBase: () => "main",
        wantedOnParent: undefined,
        proposal: null,
        preset: undefined,
      },
      identity: {
        lens,
        baseRef:
          lens === "upstream"
            ? "refs/remotes/upstream/main"
            : "refs/heads/main",
        head: "feat",
        draft: 1,
      },
      notes: over.notes ?? "",
      notesOwned: over.notesOwned ?? false,
    };
  };
  const lensesRead = () =>
    vi.mocked(forgeRepoLabels).mock.calls.map(([, lens]) => lens);
  const noCandidates = () => ({
    issues: vi.fn<ResolveIssueCandidates>(async () => []),
    jira: vi.fn(async () => []),
  });

  beforeEach(() => {
    vi.mocked(forgeRepoLabels).mockReset();
  });

  // Control: in `resolvePrLens`, decide the gate over `forge()`'s answer in
  // place of the cache; first failure A1.
  it("awaits the parent's range when a sign-in lands before remotes answer", async () => {
    const qc = client();
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, {
      ...github,
      authenticated: false,
    });
    const remotes = deferred<string[]>();
    void qc.fetchQuery({
      queryKey: remotesOptions(REPO).queryKey,
      queryFn: () => remotes.promise,
    });
    const parent = deferred<{
      names: string[];
      defaultBase: string;
      fetchError: string | null;
    }>();
    void qc.fetchQuery({
      queryKey: createPrParentBranchesOptions(REPO).queryKey,
      queryFn: () => parent.promise,
    });
    qc.setQueryData(
      branchAheadOptions(REPO, "refs/remotes/upstream/main", "refs/heads/feat")
        .queryKey,
      [{ subject: "parent one" }] as never,
    );
    qc.setQueryData(repoLabelsOptions(REPO, "upstream").queryKey, []);
    qc.setQueryData(repoLabelsOptions(REPO, "origin").queryKey, []);
    const run = createPrRunInputs(qc, pressOf(), noCandidates());
    const { wait, stop } = startInputWait(new AbortController().signal);
    // The run's forge read answers at once, signed out.
    const inputs = run.inputs(wait);
    await macrotask();
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, github);
    remotes.resolve(["origin", "upstream"]);
    await macrotask();
    parent.resolve({ names: ["main"], defaultBase: "main", fetchError: null });
    // A1
    expect(await run.range(wait)).toEqual({
      base: "main",
      commitSubjects: ["parent one"],
      baseDiffRef: "refs/remotes/upstream/main",
    });
    expect(run.fellBackFrom()).toBeNull();
    expect(run.target()).toEqual({ repoPath: REPO, lens: "upstream" });
    await inputs;
    stop();
  });

  // Control: drop the decided lens from the run's `cachedCreatePrIdentity`
  // call; first failure A1.
  it("keeps its decided lens when the gate closes during the parent read", async () => {
    const qc = client();
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, github);
    qc.setQueryData(remotesOptions(REPO).queryKey, ["origin", "upstream"]);
    const parent = deferred<{
      names: string[];
      defaultBase: string;
      fetchError: string | null;
    }>();
    void qc.fetchQuery({
      queryKey: createPrParentBranchesOptions(REPO).queryKey,
      queryFn: () => parent.promise,
    });
    qc.setQueryData(
      branchAheadOptions(REPO, "refs/remotes/upstream/main", "refs/heads/feat")
        .queryKey,
      [{ subject: "parent one" }] as never,
    );
    const run = createPrRunInputs(qc, pressOf(), noCandidates());
    const { wait, stop } = startInputWait(new AbortController().signal);
    const range = run.range(wait);
    await macrotask();
    // The run decided upstream; the gate closes before the parent answers.
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, {
      ...github,
      authenticated: false,
    });
    parent.resolve({ names: ["main"], defaultBase: "main", fetchError: null });
    // A1
    expect(await range).toMatchObject({
      baseDiffRef: "refs/remotes/upstream/main",
    });
    expect(run.identity().lens).toBe("upstream");
    stop();
  });

  // Control: drop the run's same-branch refusal in its range; first failure
  // A1.
  it("refuses a range the closing gate moves onto the head branch", async () => {
    const qc = client();
    // Pressed on the parent: main -> main is a real range there.
    const press: CreatePrPress = {
      ...pressOf({ lens: "upstream" }),
      identity: {
        lens: "upstream",
        baseRef: "refs/remotes/upstream/main",
        head: "main",
        draft: 1,
      },
    };
    press.state = { ...press.state, head: "main" };
    // The gate has closed by the run's read: signed out, so the run decides
    // origin, where the base settles on the head branch itself.
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, {
      ...github,
      authenticated: false,
    });
    qc.setQueryData(remotesOptions(REPO).queryKey, ["origin", "upstream"]);
    qc.setQueryData(remoteBranchesOptions(REPO).queryKey, []);
    qc.setQueryData(
      branchAheadOptions(REPO, "refs/heads/main", "refs/heads/main").queryKey,
      [],
    );
    const run = createPrRunInputs(qc, press, noCandidates());
    const { wait, stop } = startInputWait(new AbortController().signal);
    // A1
    expect(await run.range(wait)).toBe(REFUSED_RANGE);
    expect(run.fellBackFrom()).toBeNull();
    expect(run.identity()).toEqual(press.identity);
    expect(run.target()).toEqual({ repoPath: REPO, lens: "upstream" });
    stop();
  });

  // Control: start the label read after `await range(wait)`; first failure A1.
  it("reads labels while a slow range is still pending", async () => {
    vi.useFakeTimers();
    const qc = client();
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, github);
    // The gate is closed, so a parent press moves to the fork's range.
    qc.setQueryData(remotesOptions(REPO).queryKey, ["origin"]);
    qc.setQueryData(remoteBranchesOptions(REPO).queryKey, []);
    void qc.fetchQuery({
      queryKey: branchAheadOptions(REPO, "refs/heads/main", "refs/heads/feat")
        .queryKey,
      queryFn: () =>
        new Promise((r) =>
          setTimeout(() => r([{ subject: "fork one" }] as never), 4_000),
        ),
    });
    vi.mocked(forgeRepoLabels).mockImplementation(
      (_repo, lens) =>
        new Promise((r) => setTimeout(() => r([label(`${lens}-late`)]), 2_000)),
    );
    const run = createPrRunInputs(
      qc,
      pressOf({ lens: "upstream" }),
      noCandidates(),
    );
    const { wait, stop } = startInputWait(new AbortController().signal);
    let inputs: Awaited<ReturnType<typeof run.inputs>> | undefined;
    void run.inputs(wait).then((v) => {
      inputs = v;
    });
    await vi.advanceTimersByTimeAsync(GENERATE_INPUT_WAIT_MS);
    expect(run.target()).toEqual({ repoPath: REPO, lens: "origin" });
    // A1
    expect(inputs?.availableLabels).toEqual([
      { name: "origin-late", description: "origin-late desc" },
    ]);
    stop();
  });

  // Control: keep the upstream target when the parent range is undefined;
  // first failure: the target assertion.
  it("falls back to origin whole when the parent range never answers", async () => {
    vi.useFakeTimers();
    const qc = client();
    qc.setQueryData(remotesOptions(REPO).queryKey, ["origin", "upstream"]);
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, github);
    qc.setQueryData(repoLabelsOptions(REPO, "origin").queryKey, [
      label("fork-only"),
    ]);
    const fetch = deferred<void>();
    vi.mocked(gitFetchRemote).mockReturnValue(fetch.promise);
    vi.mocked(forgeRepoLabels).mockImplementation(async (_repo, lens) => [
      label(`${lens}-read`),
    ]);
    const issues = vi.fn<ResolveIssueCandidates>(async () => []);
    const press = pressOf();
    const run = createPrRunInputs(qc, press, {
      issues,
      jira: vi.fn(async () => []),
    });
    const { wait, stop } = startInputWait(new AbortController().signal);
    let inputs: Awaited<ReturnType<typeof run.inputs>> | undefined;
    void run.inputs(wait).then((v) => {
      inputs = v;
    });
    await vi.advanceTimersByTimeAsync(GENERATE_INPUT_WAIT_MS);
    // The parent range was asked for and never answered within the wait.
    expect(gitFetchRemote).toHaveBeenCalledTimes(1);
    expect(await run.range(wait)).toBeUndefined();
    expect(run.target()).toEqual({ repoPath: REPO, lens: "origin" });
    expect(run.fellBackFrom()).toBe("upstream");
    expect(run.identity()).toEqual(press.identity);
    expect(inputs?.availableLabels).toEqual([
      { name: "fork-only", description: "fork-only desc" },
    ]);
    // The decided lens's labels were read too, and the fallback left them.
    expect(lensesRead()).toEqual(["upstream"]);
    expect(issues).toHaveBeenCalledWith(expect.anything(), wait, {
      sig: { repoPath: REPO, lens: "origin" },
      commitSubjects: undefined,
    });
    fetch.resolve();
    stop();
  });

  // Control: start the Jira read after the lens resolves; first failure: the
  // first `jira` assertion.
  it("reads Jira candidates while the lens gate is still pending", async () => {
    const qc = client();
    const remotes = deferred<string[]>();
    void qc.fetchQuery({
      queryKey: remotesOptions(REPO).queryKey,
      queryFn: () => remotes.promise,
    });
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, {
      provider: "bitbucket",
      authenticated: true,
    } as ForgeStatus);
    const link = {
      siteHost: "acme.atlassian.net",
      projectKey: "KEY",
      projectName: "Key",
    };
    qc.setQueryData(jiraLinkOptions(REPO).queryKey, link);
    qc.setQueryData(repoLabelsOptions(REPO, "origin").queryKey, []);
    // The closed gate moves the run to the fork's range.
    qc.setQueryData(
      branchAheadOptions(REPO, "refs/heads/main", "refs/heads/feat").queryKey,
      [],
    );
    const jira = vi.fn(async () => []);
    const run = createPrRunInputs(qc, pressOf({ lens: "upstream" }), {
      issues: vi.fn(async () => []),
      jira,
    });
    const { wait, stop } = startInputWait(new AbortController().signal);
    const inputs = run.inputs(wait);
    await macrotask();
    expect(jira).toHaveBeenCalledWith(link, wait);
    remotes.resolve(["origin"]);
    expect((await inputs).jiraCandidates).toEqual([]);
    stop();
  });

  // Control: pin the pressed field's value whenever a deposit read answered at
  // the press; first failure: the `after` assertion.
  it("pins an owned field's value, else the pressed head's deposit", async () => {
    const qc = client();
    qc.setQueryData(forgeStatusOptions(REPO).queryKey, github);
    qc.setQueryData(repoLabelsOptions(REPO, "origin").queryKey, []);
    const note = deferred<{ body: string; savedAt: string } | null>();
    void qc.fetchQuery({
      queryKey: reviewNoteKey(REPO, "feat"),
      queryFn: () => note.promise,
    });
    const runWith = (over: { notes?: string; notesOwned?: boolean }) =>
      createPrRunInputs(qc, pressOf({ target: "origin", ...over }), {
        issues: vi.fn(async () => []),
        jira: vi.fn(async () => []),
      });
    const { wait, stop } = startInputWait(new AbortController().signal);
    const typed = runWith({ notes: "Typed note", notesOwned: true }).inputs(
      wait,
    );
    const cleared = runWith({ notesOwned: true }).inputs(wait);
    const empty = runWith({}).inputs(wait);
    // Another head's seed still showing never stands in for this head's.
    const otherSeed = runWith({ notes: "Seed of another head" }).inputs(wait);
    note.resolve({ body: "Deposited note", savedAt: "" });
    expect((await typed).reviewNotes).toBe("Typed note");
    expect((await cleared).reviewNotes).toBeUndefined();
    expect((await empty).reviewNotes).toBe("Deposited note");
    expect((await otherSeed).reviewNotes).toBe("Deposited note");
    // An answered deposit the field hasn't seeded yet still reaches the run.
    const after = runWith({}).inputs(wait);
    expect((await after).reviewNotes).toBe("Deposited note");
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
        // Labels and issue candidates ride the system part, so both are kept.
        stream: (req: { system?: string; prompt: string }) => {
          prompts.push(`${req.system ?? ""}\n${req.prompt}`);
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

  it("streams the labels and candidates its resolver answers", async () => {
    const { result } = renderGenerator();
    act(() => {
      void result.current.generate(
        "main",
        "feat",
        ["work"],
        vi.fn(),
        async () => ({
          availableLabels: [{ name: "bug", description: "" }],
          issueCandidates: [
            { number: 12, title: "Parser crash on save", state: "OPEN" },
          ],
        }),
      );
    });
    await waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]).toContain("## Labels");
    expect(prompts[0]).toContain("bug");
    // A candidate line; the prompt's own examples spell `#123`.
    expect(prompts[0]).toMatch(/^- #12 /m);
  });

  // Control: answer a leaked label when the resolver rejects; first failure:
  // the "## Labels" assertion.
  it("streams without labels or candidates when the resolver rejects (c)", async () => {
    const { result } = renderGenerator();
    act(() => {
      void result.current.generate("main", "feat", ["work"], vi.fn(), () =>
        Promise.reject(new Error("inputs failed")),
      );
    });
    await waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]).not.toContain("## Labels");
    // No candidate line; the system part's own examples spell `#123`.
    expect(prompts[0]).not.toMatch(/^- #\d+ /m);
  });

  // Control: make the branch-diff supplier ignore the refusal; first failure
  // A1.
  it("ends a refused range's run before the diff and the model", async () => {
    vi.mocked(gitBranchDiff).mockResolvedValue(diffWith(0) as never);
    const { result } = renderGenerator();
    let final: Promise<unknown> = Promise.resolve();
    act(() => {
      final = result.current.generate(
        "main",
        "main",
        [],
        vi.fn(),
        async () => ({ availableLabels: [] }),
        undefined,
        undefined,
        { range: async () => REFUSED_RANGE },
      );
    });
    expect(await act(() => final)).toBeNull();
    // A1
    expect(gitBranchDiff).not.toHaveBeenCalled();
    expect(createAiClient).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  // Controls: await the instructions read in one `Promise.all` with the diff,
  // first failure A1 on "instructions"; await the ignore read ahead of the
  // range, first failure A1 on "ignore".
  it.each([
    [
      "instructions",
      () =>
        vi
          .mocked(readRepoInstructions)
          .mockRejectedValue(new Error("unreadable")),
    ],
    [
      "ignore",
      () =>
        vi
          .mocked(aiExcludePatterns)
          .mockRejectedValueOnce(new Error("unreadable")),
    ],
  ])(
    "ends a refused range's run silently when its %s read fails",
    async (_read, fail) => {
      fail();
      const { result } = renderGenerator();
      let final: Promise<unknown> = Promise.resolve();
      act(() => {
        final = result.current.generate(
          "main",
          "main",
          [],
          vi.fn(),
          async () => ({ availableLabels: [] }),
          undefined,
          undefined,
          { range: async () => REFUSED_RANGE },
        );
      });
      expect(await act(() => final)).toBeNull();
      // A1
      expect(toast.error).not.toHaveBeenCalled();
      expect(gitBranchDiff).not.toHaveBeenCalled();
      expect(createAiClient).not.toHaveBeenCalled();
    },
  );

  it("surfaces a normal run's failed instructions read", async () => {
    vi.mocked(readRepoInstructions).mockRejectedValue(new Error("unreadable"));
    const { result } = renderGenerator();
    let final: Promise<unknown> = Promise.resolve();
    act(() => {
      final = result.current.generate(
        "main",
        "feat",
        ["work"],
        vi.fn(),
        async () => ({
          availableLabels: [],
        }),
      );
    });
    expect(await act(() => final)).toBeNull();
    expect(gitBranchDiff).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(createAiClient).not.toHaveBeenCalled();
  });

  // Control: drop the abort check right after the diff; first failure A1 on
  // "a ranged".
  it.each([
    ["a ranged", true],
    ["an unranged", false],
  ])(
    "ends %s run cancelled during its empty diff without a toast",
    async (_kind, ranged) => {
      const diff = deferred<ReturnType<typeof diffWith>>();
      vi.mocked(gitBranchDiff).mockReturnValue(diff.promise as never);
      // A ranged run waits on the instructions only after the diff.
      const instructions = deferred<string>();
      if (ranged)
        vi.mocked(readRepoInstructions).mockReturnValue(instructions.promise);
      const { result } = renderGenerator();
      let settled = false;
      act(() => {
        void result.current
          .generate(
            "main",
            "feat",
            [],
            vi.fn(),
            async () => ({ availableLabels: [] }),
            undefined,
            undefined,
            ranged ? { range: async () => undefined } : undefined,
          )
          .then((r) => {
            settled = r === null;
          });
      });
      await waitFor(() => expect(gitBranchDiff).toHaveBeenCalledTimes(1));
      act(() => result.current.cancel());
      await act(async () => diff.resolve(diffWith(0)));
      await act(macrotask);
      // A1
      expect(settled).toBe(true);
      expect(toast.error).not.toHaveBeenCalled();
      await act(async () => instructions.resolve(""));
    },
  );

  // Control: drop the abort check after the instructions read; first failure
  // A1.
  it("ends a run cancelled while its instructions read is pending without a toast", async () => {
    vi.mocked(gitBranchDiff).mockResolvedValue(diffWith(0) as never);
    const instructions = deferred<string>();
    vi.mocked(readRepoInstructions).mockReturnValue(instructions.promise);
    const { result } = renderGenerator();
    let final: Promise<unknown> = Promise.resolve();
    act(() => {
      final = result.current.generate(
        "main",
        "feat",
        [],
        vi.fn(),
        async () => ({ availableLabels: [] }),
        undefined,
        undefined,
        { range: async () => undefined },
      );
    });
    await waitFor(() => expect(gitBranchDiff).toHaveBeenCalledTimes(1));
    await act(macrotask);
    act(() => result.current.cancel());
    await act(async () => instructions.resolve(""));
    expect(await act(() => final)).toBeNull();
    // A1
    expect(toast.error).not.toHaveBeenCalled();
  });

  // Control: hold the instructions failure on every run; first failure A1.
  it("surfaces a failed instructions read while a supplied diff is still pending", async () => {
    vi.mocked(readRepoInstructions).mockRejectedValue(new Error("unreadable"));
    const supplied = deferred<ReturnType<typeof diffWith>>();
    const supplier = vi.fn(() => supplied.promise);
    const { result } = renderGenerator();
    let final: Promise<unknown> = Promise.resolve();
    act(() => {
      final = result.current.generateFromDiff(
        supplier as never,
        "main",
        "feat",
        [],
        vi.fn(),
        async () => ({ availableLabels: [] }),
      );
    });
    await waitFor(() => expect(supplier).toHaveBeenCalled());
    // A1
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(await act(() => final)).toBeNull();
    expect(createAiClient).not.toHaveBeenCalled();
    await act(async () => supplied.resolve(diffWith(1)));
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

describe("labelPickChoices", () => {
  it("offers the structured pick only the labels its prompt lists", () => {
    const many = Array.from({ length: 150 }, (_, i) => ({
      name: `label-${String(i).padStart(3, "0")}`,
      description: null,
    }));
    const choices = labelPickChoices(many);
    if (choices === null) throw new Error("no choices");
    const first100 = many.slice(0, 100).map((l) => l.name);
    expect(choices.names).toEqual(first100);
    expect(
      choices.schema.shape.labels.element.options,
      "the schema offers exactly the first 100 names",
    ).toEqual(first100);
    expect(
      choices.schema.safeParse({ labels: ["label-000", "label-099"] }).success,
    ).toBe(true);
    expect(
      choices.schema.safeParse({ labels: ["label-100"] }).success,
      "the first label past the prompt's list is not offered",
    ).toBe(false);
  });

  it("keeps case twins as separate choices, only those inside the prompt's list", () => {
    const repo = (at: number, atToo: number) =>
      Array.from({ length: 120 }, (_, i) => ({
        name: i === at ? "bug" : i === atToo ? " Bug " : `label-${i}`,
        description: null,
      }));
    const both = labelPickChoices(repo(3, 7));
    if (both === null) throw new Error("no choices");
    expect(both.names.filter((n) => n.toLowerCase() === "bug")).toEqual([
      "bug",
      "Bug",
    ]);
    expect(both.schema.safeParse({ labels: ["Bug"] }).success).toBe(true);
    const one = labelPickChoices(repo(3, 110));
    if (one === null) throw new Error("no choices");
    expect(one.names.filter((n) => n.toLowerCase() === "bug")).toEqual(["bug"]);
    expect(
      one.schema.safeParse({ labels: ["Bug"] }).success,
      "the twin past the prompt's list is not offered",
    ).toBe(false);
  });
});
