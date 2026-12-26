import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWatchPrHeads } from "@/features/pulls/useWatchPrHeads";
import { triggerAutomations } from "@/lib/automations/runner";
import { maybeFireSync } from "@/lib/automations/sync";
import { gitBranchTips } from "@/lib/git/api";
import type { LocalPr } from "@/lib/pulls/local";
import type { AppSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsIn } from "./fixtures/settings-doubt";

const REPO = "/r";
const SHA = "a".repeat(40);

const pr = (id: string, head: string): LocalPr =>
  ({
    id,
    head,
    base: "main",
    title: `PR ${id}`,
    body: "",
    status: "open",
  }) as LocalPr;

// One stable array per case: the hook's effect keys on the memoized open list.
const h = vi.hoisted(() => ({
  prs: [] as LocalPr[],
  settings: undefined as AppSettings | undefined,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/pulls/queries", () => ({
  useLocalPrs: () => ({ data: h.prs }),
}));
vi.mock("@/lib/settings/queries", () => ({
  useSettings: () => ({ data: h.settings }),
}));
vi.mock("@/lib/automations/runner", () => ({
  triggerAutomations: vi.fn(),
  cachedPrNoun: () => "pull request",
}));
vi.mock("@/lib/automations/sync", () => ({ maybeFireSync: vi.fn() }));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranchTips: vi.fn(),
}));

let view: { rerender: (p: { repo: string }) => void; unmount: () => void };
function mount(
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  view = renderHook(({ repo }) => useWatchPrHeads(repo), {
    wrapper,
    initialProps: { repo: REPO },
  });
  return client;
}

const tipsState = (client: QueryClient) =>
  client.getQueryCache().find({ queryKey: ["branch-tips", REPO], exact: false })
    ?.state;

describe("useWatchPrHeads", () => {
  beforeEach(() => {
    h.settings = DEFAULT_SETTINGS;
    vi.mocked(maybeFireSync).mockReset();
    vi.mocked(gitBranchTips).mockReset();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.info).mockClear();
  });

  it("never reads an inherited member as the tip of a head named like an Object.prototype key", async () => {
    h.prs = [pr("1", "constructor"), pr("2", "feat/a")];
    vi.mocked(gitBranchTips).mockResolvedValue({ "feat/a": SHA });
    mount();
    await waitFor(() => expect(maybeFireSync).toHaveBeenCalled());
    expect(maybeFireSync).toHaveBeenCalledTimes(1);
    expect(vi.mocked(maybeFireSync).mock.calls[0][0]).toMatchObject({
      ref: "2",
      head: "feat/a",
      currentHeadSha: SHA,
    });
  });

  it("keeps watching a head named __proto__ across refetches whose answers differ", async () => {
    const [A, B, C] = ["a", "b", "c"].map((c) => c.repeat(40));
    h.prs = [pr("1", "__proto__"), pr("2", "feat/a")];
    // JSON.parse makes an own key; an object literal would set the prototype.
    const answer = (proto: string, feat: string) =>
      JSON.parse(`{"__proto__":"${proto}","feat/a":"${feat}"}`);
    const protoSyncs = () =>
      vi
        .mocked(maybeFireSync)
        .mock.calls.filter(([e]) => e.ref === "1")
        .map(([e]) => e.currentHeadSha);
    vi.mocked(gitBranchTips).mockResolvedValueOnce(answer(A, A));
    const client = mount();
    await waitFor(() => expect(protoSyncs()).toEqual([A]));
    // Another key differs, so structural sharing rebuilds the answer.
    vi.mocked(gitBranchTips).mockResolvedValueOnce(answer(A, B));
    await act(() => client.refetchQueries({ queryKey: ["branch-tips", REPO] }));
    await waitFor(() => expect(protoSyncs()).toEqual([A, A]));
    // The __proto__ branch itself moves.
    vi.mocked(gitBranchTips).mockResolvedValueOnce(answer(C, B));
    await act(() => client.refetchQueries({ queryKey: ["branch-tips", REPO] }));
    await waitFor(() => expect(protoSyncs()).toEqual([A, A, C]));
  });

  it("pins, with no fix to revert: a tips read that rejects after a success fires nothing more", async () => {
    h.prs = [pr("2", "feat/a")];
    vi.mocked(gitBranchTips).mockResolvedValueOnce({ "feat/a": SHA });
    const client = mount();
    await waitFor(() => expect(maybeFireSync).toHaveBeenCalledTimes(1));
    vi.mocked(gitBranchTips).mockRejectedValueOnce({
      kind: "git",
      message: "fatal: not a git repository",
    });
    await act(() => client.refetchQueries({ queryKey: ["branch-tips", REPO] }));
    expect(tipsState(client)?.status).toBe("error");
    expect(tipsState(client)?.data).toEqual([["feat/a", SHA]]);
    expect(maybeFireSync).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("a first tips read that rejects fires nothing and reads once per poll", async () => {
    h.prs = [pr("2", "feat/a")];
    vi.mocked(gitBranchTips).mockRejectedValue({
      kind: "git",
      message: "fatal: not a git repository",
    });
    // react-query's own retry default, so only the query's option can stop it.
    const client = mount(new QueryClient());
    await waitFor(() => expect(tipsState(client)?.status).toBe("error"));
    expect(gitBranchTips).toHaveBeenCalledTimes(1);
    await act(() => client.refetchQueries({ queryKey: ["branch-tips", REPO] }));
    expect(tipsState(client)?.status).toBe("error");
    expect(gitBranchTips).toHaveBeenCalledTimes(2);
    expect(maybeFireSync).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });
});

describe("a head that a run gave back", () => {
  const [A1, A2, B1] = ["1", "2", "3"].map((c) => c.repeat(40));
  let ids = 0;
  /** What reached the runner, with the real dedupe before it. */
  const fired = () =>
    vi
      .mocked(triggerAutomations)
      .mock.calls.map(([e]) => (e.kind === "commit" ? "" : e.headSha))
      .sort();
  const giveAllBack = () => {
    for (const [, , back] of vi.mocked(triggerAutomations).mock.calls) back?.();
    vi.mocked(triggerAutomations).mockClear();
  };
  const become = (settings: AppSettings, repo = REPO) => {
    h.settings = settings;
    act(() => view.rerender({ repo }));
  };
  /** The next poll waits until the case lets it answer. */
  function holdPoll(tips: Record<string, string>) {
    let answer = () => undefined as void;
    vi.mocked(gitBranchTips).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(tips);
        }),
    );
    return () => act(async () => answer());
  }

  beforeEach(async () => {
    const real = await vi.importActual<typeof import("@/lib/automations/sync")>(
      "@/lib/automations/sync",
    );
    vi.mocked(maybeFireSync).mockReset().mockImplementation(real.maybeFireSync);
    vi.mocked(triggerAutomations).mockReset();
    vi.mocked(gitBranchTips)
      .mockReset()
      .mockResolvedValue({ "feat/a": A1, "feat/b": B1 });
    h.settings = DEFAULT_SETTINGS;
    // The dedupe lasts as long as the module, so each case has pull requests of its own.
    h.prs = [pr(`a${++ids}`, "feat/a"), pr(`b${ids}`, "feat/b")];
  });
  afterEach(() => vi.useRealTimers());

  const PAUSES: [string, AppSettings][] = [
    ["unreadable settings", settingsIn("unreadable")],
    ["unchecked settings", settingsIn("unchecked")],
    ["hidden AI", { ...DEFAULT_SETTINGS, hideAi: true }],
  ];
  // With the clock standing, the tips from before the pause, the resume and the first poll
  // after it all share one millisecond.
  it.each(
    PAUSES.flatMap(([name, paused]) =>
      [false, true].map((isStill) => ({ name, paused, isStill })),
    ),
  )(
    "waits for the first poll after $name, clock standing: $isStill",
    async ({ paused, isStill }) => {
      if (isStill) vi.useFakeTimers({ toFake: ["Date"] });
      const client = mount();
      await waitFor(() => expect(fired()).toEqual([A1, B1]));
      giveAllBack();
      become(paused);
      const poll = holdPoll({ "feat/a": A2, "feat/b": B1 });
      const polls = vi.mocked(gitBranchTips).mock.calls.length;
      become(DEFAULT_SETTINGS);
      await waitFor(() =>
        expect(gitBranchTips).toHaveBeenCalledTimes(polls + 1),
      );
      expect(fired()).toEqual([]);
      await poll();
      await waitFor(() => expect(fired()).toEqual([A2, B1]));
      vi.mocked(gitBranchTips).mockResolvedValue({
        "feat/a": A2,
        "feat/b": B1,
      });
      await act(() =>
        client.refetchQueries({ queryKey: ["branch-tips", REPO] }),
      );
      expect(fired()).toEqual([A2, B1]);
    },
  );

  it("waits for the first poll of a view that opens after the pause", async () => {
    const client = mount();
    await waitFor(() => expect(fired()).toEqual([A1, B1]));
    giveAllBack();
    view.unmount();
    const poll = holdPoll({ "feat/a": A2, "feat/b": B1 });
    mount(client);
    expect(fired()).toEqual([]);
    await poll();
    await waitFor(() => expect(fired()).toEqual([A2, B1]));
  });

  it("drops the answer of a poll that was still running when the pause began", async () => {
    const early = holdPoll({ "feat/a": A1, "feat/b": B1 });
    mount();
    become(settingsIn("unchecked"));
    const poll = holdPoll({ "feat/a": A2, "feat/b": B1 });
    become(DEFAULT_SETTINGS);
    await early();
    expect(fired()).toEqual([]);
    await poll();
    await waitFor(() => expect(fired()).toEqual([A2, B1]));
  });

  /** What the view watches besides, and the way there and back. */
  const AWAY: [string, () => void, () => void][] = [
    [
      "another repository",
      () => become(DEFAULT_SETTINGS, "/other"),
      () => become(DEFAULT_SETTINGS),
    ],
    [
      "another set of heads",
      () => {
        both = h.prs;
        h.prs = [both[0]];
        become(DEFAULT_SETTINGS);
      },
      () => {
        h.prs = both;
        become(DEFAULT_SETTINGS);
      },
    ],
  ];
  let both: LocalPr[] = [];

  it.each(AWAY)("waits for the first poll after %s", async (_, go, back) => {
    mount();
    await waitFor(() => expect(fired()).toEqual([A1, B1]));
    giveAllBack();
    go();
    await waitFor(() => expect(fired()).not.toEqual([]));
    giveAllBack();
    const poll = holdPoll({ "feat/a": A2, "feat/b": B1 });
    const polls = vi.mocked(gitBranchTips).mock.calls.length;
    back();
    await waitFor(() => expect(gitBranchTips).toHaveBeenCalledTimes(polls + 1));
    expect(fired()).toEqual([]);
    await poll();
    await waitFor(() => expect(fired()).toEqual([A2, B1]));
  });

  it.each(AWAY)(
    "drops the answer of a poll that %s overtook",
    async (_, go, back) => {
      const early = holdPoll({ "feat/a": A1, "feat/b": B1 });
      mount();
      holdPoll({});
      go();
      // Longer than an answer nobody reads would be kept with a cache time of 0.
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      const poll = holdPoll({ "feat/a": A2, "feat/b": B1 });
      back();
      await early();
      expect(fired()).toEqual([]);
      await poll();
      await waitFor(() => expect(fired()).toEqual([A2, B1]));
    },
  );
});
