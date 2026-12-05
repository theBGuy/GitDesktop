import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useSyncExternalStore } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { offlinePendingMessage } from "@/features/conversations/remote-section-state";
import { MyWorkScreen } from "@/features/mywork/MyWorkScreen";
import { myWorkOptionId } from "@/features/mywork/mywork-utils";
import {
  bumpMyWorkGeneration,
  installAccountChangeReset,
  myWorkGeneration,
  shouldResetOnAccountChange,
  subscribeMyWorkGeneration,
} from "@/lib/account-change";
import {
  MY_WORK_PAGES_KEY,
  myWorkPageEntryKey,
  myWorkPageKey,
  myWorkReviewsKey,
  myWorkReviewsPrefix,
  useForgeMyWork,
  useInvalidateAfterReconnect,
  useSwitchAccount,
} from "@/lib/git/queries";
import type {
  ForgeProvider,
  MyWorkItem,
  MyWorkPage,
  MyWorkReviewSeed,
  MyWorkReviewState,
  MyWorkReviews,
} from "@/lib/git/types";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Every read is a deferred the test settles, recorded per provider in call
// order, so a test sees exactly when each read was asked for.
const reads = vi.hoisted(() => ({
  sources: { github: true, gitlab: false, bitbucket: false } as Record<
    string,
    boolean
  >,
  pages: {} as Record<string, Deferred<unknown>[]>,
  reviews: {} as Record<string, Deferred<unknown>[]>,
  switchFails: false,
  // When set, gh's switch waits on it, so a test decides when it lands.
  switchGate: null as { promise: Promise<unknown> } | null,
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeMyWorkSources: vi.fn(async () => reads.sources),
  forgeMyWork: vi.fn((provider: string) => {
    const d = deferred<unknown>();
    reads.pages[provider] ??= [];
    reads.pages[provider].push(d);
    return d.promise;
  }),
  forgeMyWorkReviews: vi.fn((provider: string) => {
    const d = deferred<unknown>();
    reads.reviews[provider] ??= [];
    reads.reviews[provider].push(d);
    return d.promise;
  }),
  ghSwitchAccount: vi.fn(async () => {
    if (reads.switchGate !== null) await reads.switchGate.promise;
    if (reads.switchFails) throw new Error("gh refused the switch");
  }),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: { recentRepos: [] } }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const pageCalls = (p: ForgeProvider) => reads.pages[p] ?? [];
const reviewCalls = (p: ForgeProvider) => reads.reviews[p] ?? [];

let seq = 0;
function pr(
  provider: ForgeProvider,
  reviewState: MyWorkReviewState,
  opts: { host?: string; minute?: number } = {},
): MyWorkItem {
  seq += 1;
  const host = opts.host ?? `${provider}.com`;
  return {
    number: seq,
    title: `${provider} item ${seq}`,
    isPullRequest: true,
    isDraft: false,
    repoFullName: `acme/r${seq}`,
    repoOwner: "acme",
    repoName: `r${seq}`,
    host,
    url: `https://${host}/acme/r${seq}/pull/${seq}`,
    updatedAt: new Date(
      Date.UTC(2026, 0, 1, 0, opts.minute ?? 100 - seq),
    ).toISOString(),
    provider,
    reviewState,
  };
}

const SEED: MyWorkReviewSeed = {
  requestedIncomplete: false,
  requestedHiddenUrls: [],
  requestedHiddenOnlyCause: false,
  cutUrls: [],
  reviewerClearUrls: [],
  pendingHosts: [],
};

const page = (
  items: MyWorkItem[],
  seed: Partial<MyWorkReviewSeed> = {},
): MyWorkPage => ({
  items,
  truncated: false,
  reviewSeed: { ...SEED, ...seed },
});

const ghFacts = (urls: string[], rows: MyWorkItem[] = []): MyWorkReviews => ({
  provider: "github",
  urls,
  incomplete: false,
  rows,
  limit: 200,
});

/** Lets every settled promise and the renders it causes run. */
const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });

const settle = async (d: Deferred<unknown> | undefined, value: unknown) => {
  if (d === undefined) throw new Error("that read was never asked for");
  d.resolve(value);
  await flush();
};
const fail = async (d: Deferred<unknown> | undefined) => {
  if (d === undefined) throw new Error("that read was never asked for");
  d.reject(new Error("forge down"));
  await flush();
};

beforeEach(() => {
  seq = 0;
  reads.sources = { github: true, gitlab: false, bitbucket: false };
  reads.pages = {};
  reads.reviews = {};
  reads.switchFails = false;
  reads.switchGate = null;
  useUiStore.setState({ view: "mywork", closeMyWork: vi.fn() });
});
afterEach(() => cleanup());
afterAll(() => expect(unmockedCommands).toEqual([]));

const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 } as const;
beforeAll(() => {
  for (const [k, v] of Object.entries(CLIENT_SIZE)) {
    Object.defineProperty(HTMLElement.prototype, k, {
      configurable: true,
      get: () => v,
    });
  }
});
afterAll(() => {
  for (const k of Object.keys(CLIENT_SIZE)) {
    Reflect.deleteProperty(HTMLElement.prototype, k);
  }
});

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

async function mount(client = newClient()) {
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={client}>
      <MyWorkScreen />
    </QueryClientProvider>,
  );
  await flush();
  const input = screen.getByRole("combobox", { name: "Filter your work" });
  input.focus();
  return { ...view, client, user, input };
}

/** Hands the in-app sign-in path's refresh to the test. */
function Reconnect({ capture }: { capture: (run: () => void) => void }) {
  const run = useInvalidateAfterReconnect();
  useEffect(() => capture(run), [capture, run]);
  return null;
}

async function mountWithReconnect(client = newClient()) {
  let run: (() => void) | undefined;
  const capture = (next: () => void) => {
    run = next;
  };
  render(
    <QueryClientProvider client={client}>
      <MyWorkScreen />
      <Reconnect capture={capture} />
    </QueryClientProvider>,
  );
  await flush();
  return {
    client,
    reconnect: async () => {
      if (run === undefined)
        throw new Error("the sign-in refresh never mounted");
      const reconnected = run;
      act(() => reconnected());
      await flush();
    },
  };
}

/** Hands Settings → Switch to the test. */
function Switch({
  capture,
}: {
  capture: (run: () => Promise<unknown>) => void;
}) {
  const { mutateAsync } = useSwitchAccount();
  useEffect(
    () => capture(() => mutateAsync({ host: "github.com", login: "b" })),
    [capture, mutateAsync],
  );
  return null;
}

async function mountWithSwitch(client = newClient()) {
  let run: (() => Promise<unknown>) | undefined;
  const capture = (next: () => Promise<unknown>) => {
    run = next;
  };
  render(
    <QueryClientProvider client={client}>
      <MyWorkScreen />
      <Switch capture={capture} />
    </QueryClientProvider>,
  );
  await flush();
  return {
    client,
    switchAccount: async () => {
      if (run === undefined) throw new Error("the switch never mounted");
      const switched = run;
      // Not awaited: a failed switch settles only after the page re-read its
      // sweep starts, which the test answers.
      act(() => {
        void switched().catch(() => undefined);
      });
      await flush();
    },
  };
}

const notices = () =>
  [...(document.querySelector('[aria-live="polite"]')?.children ?? [])].map(
    (p) => p.textContent,
  );
const CHECKING_GH = "Checking your review state on GitHub…";
const option = (item: MyWorkItem) =>
  document.getElementById(myWorkOptionId(item.url));
const badge = (item: MyWorkItem, text: string) => {
  const el = option(item);
  return el === null ? null : within(el).queryByText(text);
};
const shown = () =>
  screen
    .queryAllByRole("option")
    .map((o) => o.getAttribute("data-my-work-url"));
const refreshButton = () => screen.getByRole("button", { name: "Refresh" });
const countOf = (el: HTMLElement) =>
  Number(el.textContent?.match(/(\d+)$/)?.[1] ?? Number.NaN);

describe("two-phase load", () => {
  it("paints rows before the review read lands, then fills review state in", async () => {
    const requested = pr("github", "requested");
    const waiting = pr("github", "pending");
    await mount();
    expect(pageCalls("github")).toHaveLength(1);
    expect(reviewCalls("github")).toHaveLength(0);

    await settle(pageCalls("github")[0], page([requested, waiting]));
    expect(shown()).toEqual([requested.url, waiting.url]);
    expect(badge(requested, "To review")).not.toBeNull();
    expect(option(waiting)?.textContent).not.toMatch(/To review|Reviewed/);
    expect(notices()).toEqual([CHECKING_GH]);
    expect(refreshButton()).toBeEnabled();
    expect(reviewCalls("github")).toHaveLength(1);

    await settle(reviewCalls("github")[0], ghFacts([waiting.url]));
    expect(badge(waiting, "Reviewed")).not.toBeNull();
    expect(notices()).toEqual([]);
    expect(reviewCalls("github")).toHaveLength(1);
  });

  it("falls back to today's couldn't-say states when the review read fails", async () => {
    const waiting = pr("github", "pending");
    await mount();
    await settle(pageCalls("github")[0], page([waiting]));
    await fail(reviewCalls("github")[0]);
    expect(option(waiting)?.textContent).not.toMatch(/To review|Reviewed/);
    expect(notices()).toEqual([]);
    expect(screen.getByText(/This list may be missing items/)).toBeVisible();
  });

  it("holds the last load's state on a refresh, then the newest outcome only", async () => {
    const a = pr("github", "pending");
    const b = pr("github", "pending");
    const late = pr("github", "pending");
    const { user } = await mount();
    await settle(pageCalls("github")[0], page([a]));
    await settle(
      reviewCalls("github")[0],
      ghFacts([a.url, b.url, late.url], [late]),
    );
    expect(badge(a, "Reviewed")).not.toBeNull();
    expect(badge(late, "Reviewed")).not.toBeNull();

    // Load 2: the previous outcome is held over the rows it listed.
    await user.click(refreshButton());
    expect(reviewCalls("github")).toHaveLength(1);
    await settle(pageCalls("github")[1], page([a, b]));
    expect(reviewCalls("github")).toHaveLength(2);
    expect(badge(a, "Reviewed")).not.toBeNull();
    expect(badge(late, "Reviewed")).not.toBeNull();
    expect(badge(b, "Reviewed")).toBeNull();
    expect(notices()).toEqual([CHECKING_GH]);

    // Load 2's read fails: its fallbacks replace the held state.
    await fail(reviewCalls("github")[1]);
    expect(badge(a, "Reviewed")).toBeNull();
    expect(option(late)).toBeNull();

    // Load 3 holds load 2's failure, never load 1's answer.
    await user.click(refreshButton());
    await settle(pageCalls("github")[2], page([a, b]));
    expect(reviewCalls("github")).toHaveLength(3);
    expect(badge(a, "Reviewed")).toBeNull();
    expect(option(late)).toBeNull();
    // Held as couldn't-say rows, not as rows still waiting on a check.
    const reviewSwitch = screen.getByRole("tablist", { name: "Review" });
    await user.click(
      within(reviewSwitch).getByRole("tab", { name: /^Reviewed/ }),
    );
    expect(notices()).toContain(
      "GitHub couldn't report your review state for 2 pull requests, so they aren't shown under this filter.",
    );
    expect(screen.queryByText("Loading your work…")).toBeNull();
  });

  it("keeps the held state when My work reopens before the new read lands", async () => {
    const a = pr("github", "pending");
    const b = pr("github", "pending");
    const late = pr("github", "pending");
    const client = newClient();
    const first = await mount(client);
    await settle(pageCalls("github")[0], page([a]));
    await settle(reviewCalls("github")[0], ghFacts([a.url, late.url], [late]));
    await first.user.click(refreshButton());
    await settle(pageCalls("github")[1], page([a, b]));
    expect(reviewCalls("github")).toHaveLength(2);
    first.unmount();

    await mount(client);
    expect(reviewCalls("github")).toHaveLength(2);
    expect(badge(a, "Reviewed")).not.toBeNull();
    expect(badge(late, "Reviewed")).not.toBeNull();
    expect(badge(b, "Reviewed")).toBeNull();
  });

  it("holds the state of a previous late row that is now a page row", async () => {
    const a = pr("github", "pending");
    const b = pr("github", "pending");
    const late = pr("github", "pending");
    const { user } = await mount();
    await settle(pageCalls("github")[0], page([a]));
    await settle(reviewCalls("github")[0], ghFacts([late.url, b.url], [late]));
    expect(badge(late, "Reviewed")).not.toBeNull();

    // Load 2 returns the late row as a page row, still pending on its wire.
    await user.click(refreshButton());
    await settle(pageCalls("github")[1], page([a, late, b]));
    expect(reviewCalls("github")).toHaveLength(2);
    expect(badge(late, "Reviewed")).not.toBeNull();
    expect(badge(b, "Reviewed")).toBeNull();
    expect(notices()).toEqual([CHECKING_GH]);
  });

  it("keeps the highlighted row when late rows land above it", async () => {
    const top = pr("github", "pending", { minute: 50 });
    const second = pr("github", "pending", { minute: 40 });
    const late = pr("github", "pending", { minute: 90 });
    const scrolls = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrolls,
    });
    try {
      const { user, input } = await mount();
      await settle(pageCalls("github")[0], page([top, second]));
      await user.keyboard("{ArrowDown}{ArrowDown}");
      expect(input).toHaveAttribute(
        "aria-activedescendant",
        myWorkOptionId(second.url),
      );
      await flush();
      const before = scrolls.mock.calls.length;
      expect(before).toBeGreaterThan(0);
      await settle(reviewCalls("github")[0], ghFacts([late.url], [late]));
      expect(shown()).toEqual([late.url, top.url, second.url]);
      expect(input).toHaveAttribute(
        "aria-activedescendant",
        myWorkOptionId(second.url),
      );
      expect(document.activeElement).toBe(input);
      expect(scrolls.mock.calls.length).toBe(before);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
    }
  });
});

describe("the held display lives with the page", () => {
  it("holds a load's phase-1 badges while its read is still out", async () => {
    const requested = pr("github", "requested");
    const waiting = pr("github", "pending");
    const nowPending = { ...requested, reviewState: "pending" as const };
    const { user } = await mount();
    await settle(pageCalls("github")[0], page([requested, waiting]));
    expect(badge(requested, "To review")).not.toBeNull();

    // Two refreshes land while load 1's read never answers.
    for (const load of [1, 2]) {
      await user.click(refreshButton());
      await settle(pageCalls("github")[load], page([nowPending, waiting]));
      expect(reviewCalls("github")).toHaveLength(load + 1);
      expect(badge(requested, "To review")).not.toBeNull();
      expect(option(waiting)?.textContent).not.toMatch(/To review|Reviewed/);
      expect(notices()).toEqual([CHECKING_GH]);
    }
  });

  it("still waits on an empty inbox refreshed before its first check lands", async () => {
    const { user } = await mount();
    await settle(pageCalls("github")[0], page([]));
    await user.click(refreshButton());
    await settle(pageCalls("github")[1], page([]));
    expect(reviewCalls("github")).toHaveLength(2);
    expect(screen.queryByText(/involves you/)).toBeNull();
    expect(screen.getByText("Loading your work…")).toBeTruthy();
    expect(notices()).toEqual([CHECKING_GH]);
  });

  it("holds an outgoing answer that landed while the new page was read", async () => {
    const requested = pr("github", "requested");
    const waiting = pr("github", "pending");
    const late = pr("github", "pending");
    const nowPending = { ...requested, reviewState: "pending" as const };
    const { user } = await mount();
    await settle(pageCalls("github")[0], page([requested, waiting]));
    await user.click(refreshButton());
    expect(pageCalls("github")).toHaveLength(2);
    await settle(
      reviewCalls("github")[0],
      ghFacts([waiting.url, late.url], [late]),
    );
    await settle(pageCalls("github")[1], page([nowPending, waiting]));
    expect(reviewCalls("github")).toHaveLength(2);
    expect(badge(requested, "To review")).not.toBeNull();
    expect(badge(waiting, "Reviewed")).not.toBeNull();
    expect(badge(late, "Reviewed")).not.toBeNull();

    // Load 3 lands while load 2's read is out: it holds load 2's held display.
    await user.click(refreshButton());
    await settle(pageCalls("github")[2], page([nowPending, waiting]));
    expect(reviewCalls("github")).toHaveLength(3);
    expect(badge(requested, "To review")).not.toBeNull();
    expect(badge(waiting, "Reviewed")).not.toBeNull();
    expect(badge(late, "Reviewed")).not.toBeNull();
    expect(notices()).toEqual([]);
  });

  it("restores the same hold on a remount, never a read that landed after it", async () => {
    const a = pr("github", "pending");
    const b = pr("github", "pending");
    const late1 = pr("github", "pending");
    const late2 = pr("github", "pending");
    const client = newClient();
    const first = await mount(client);
    await settle(pageCalls("github")[0], page([a]));
    await settle(
      reviewCalls("github")[0],
      ghFacts([a.url, late1.url], [late1]),
    );
    await first.user.click(refreshButton());
    await settle(pageCalls("github")[1], page([a, b]));
    await first.user.click(refreshButton());
    await settle(pageCalls("github")[2], page([a, b]));
    // Load 2's read answers only after load 3 was displayed.
    await settle(
      reviewCalls("github")[1],
      ghFacts([a.url, b.url, late2.url], [late2]),
    );
    const held = () => {
      expect(badge(a, "Reviewed")).not.toBeNull();
      expect(badge(late1, "Reviewed")).not.toBeNull();
      expect(badge(b, "Reviewed")).toBeNull();
      expect(option(late2)).toBeNull();
    };
    held();
    first.unmount();

    await mount(client);
    expect(reviewCalls("github")).toHaveLength(3);
    held();
  });

  it("holds nothing after a bump of the account generation", async () => {
    const a = pr("github", "pending");
    await mount();
    await settle(pageCalls("github")[0], page([a]));
    await settle(reviewCalls("github")[0], ghFacts([a.url]));
    expect(badge(a, "Reviewed")).not.toBeNull();
    act(() => bumpMyWorkGeneration());
    await flush();
    await settle(pageCalls("github")[1], page([a]));
    expect(badge(a, "Reviewed")).toBeNull();
    expect(notices()).toEqual([CHECKING_GH]);
  });

  it("holds nothing after an in-app sign-in", async () => {
    const a = pr("github", "pending");
    const { reconnect } = await mountWithReconnect();
    await settle(pageCalls("github")[0], page([a]));
    await settle(reviewCalls("github")[0], ghFacts([a.url]));
    expect(badge(a, "Reviewed")).not.toBeNull();
    await reconnect();
    expect(pageCalls("github")).toHaveLength(2);
    await settle(pageCalls("github")[1], page([a]));
    expect(badge(a, "Reviewed")).toBeNull();
    expect(notices()).toEqual([CHECKING_GH]);
  });

  it("holds nothing after a login change", async () => {
    const a = pr("github", "pending");
    const client = newClient();
    installAccountChangeReset(client, { invalidateKeys: [] });
    const status = ["repo", "C:/r", "forge-status"];
    client.setQueryData(status, { host: "github.com", login: "a" });
    await mount(client);
    await settle(pageCalls("github")[0], page([a]));
    await settle(reviewCalls("github")[0], ghFacts([a.url]));
    expect(badge(a, "Reviewed")).not.toBeNull();
    act(() => {
      client.setQueryData(status, { host: "github.com", login: "b" });
    });
    await flush();
    expect(pageCalls("github")).toHaveLength(2);
    await settle(pageCalls("github")[1], page([a]));
    expect(badge(a, "Reviewed")).toBeNull();
    expect(notices()).toEqual([CHECKING_GH]);
  });

  it("never brings back a badge for a row the last refresh left out", async () => {
    const a = pr("github", "pending");
    const dropped = pr("github", "pending");
    const { user } = await mount();
    await settle(pageCalls("github")[0], page([a, dropped]));
    await settle(reviewCalls("github")[0], ghFacts([a.url, dropped.url]));
    expect(badge(dropped, "Reviewed")).not.toBeNull();

    // Load 2 no longer lists it, and its read never answers.
    await user.click(refreshButton());
    await settle(pageCalls("github")[1], page([a]));
    expect(option(dropped)).toBeNull();
    expect(badge(a, "Reviewed")).not.toBeNull();

    // Load 3 lists it again, pending: load 2 showed no state for it.
    await user.click(refreshButton());
    await settle(pageCalls("github")[2], page([a, dropped]));
    expect(reviewCalls("github")).toHaveLength(3);
    expect(badge(a, "Reviewed")).not.toBeNull();
    expect(option(dropped)).not.toBeNull();
    expect(badge(dropped, "Reviewed")).toBeNull();
    expect(notices()).toEqual([CHECKING_GH]);
  });

  it("holds nothing after a bump once the held read was cleaned up", async () => {
    const a = pr("github", "pending");
    const late = pr("github", "pending");
    // gcTime 0; the assertion below shows load 1's settled read is gone.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const { user } = await mount(client);
    await settle(pageCalls("github")[0], page([a]));
    await settle(reviewCalls("github")[0], ghFacts([a.url, late.url], [late]));
    await user.click(refreshButton());
    await settle(pageCalls("github")[1], page([a]));
    expect(reviewCalls("github")).toHaveLength(2);
    expect(badge(late, "Reviewed")).not.toBeNull();
    await flush();
    const reviewReads = client.getQueryCache().findAll({
      queryKey: myWorkReviewsPrefix("github", myWorkGeneration()),
    });
    // Load 2's read, still in flight: the filter does find review reads.
    expect(
      reviewReads.filter((q) => q.state.fetchStatus === "fetching"),
    ).toHaveLength(1);
    expect(reviewReads.filter((q) => q.state.data !== undefined)).toEqual([]);

    act(() => bumpMyWorkGeneration());
    await flush();
    await settle(pageCalls("github")[2], page([a]));
    expect(option(late)).toBeNull();
    expect(badge(a, "Reviewed")).toBeNull();
    expect(notices()).toEqual([CHECKING_GH]);
  });
});

describe("Settings → Switch", () => {
  const loadOne = async () => {
    const a = pr("github", "pending");
    const late = pr("github", "pending");
    const { switchAccount } = await mountWithSwitch();
    await settle(pageCalls("github")[0], page([a]));
    await settle(reviewCalls("github")[0], ghFacts([a.url, late.url], [late]));
    expect(badge(late, "Reviewed")).not.toBeNull();
    return { a, late, switchAccount };
  };

  it("resets My work after a successful switch, with one page read", async () => {
    const { a, late, switchAccount } = await loadOne();
    await switchAccount();
    expect(pageCalls("github")).toHaveLength(2);
    await settle(pageCalls("github")[1], page([a]));
    expect(pageCalls("github")).toHaveLength(2);
    expect(option(late)).toBeNull();
    expect(badge(a, "Reviewed")).toBeNull();
    expect(notices()).toEqual([CHECKING_GH]);
  });

  it("keeps the held display after a failed switch", async () => {
    reads.switchFails = true;
    const { a, late, switchAccount } = await loadOne();
    await switchAccount();
    expect(pageCalls("github")).toHaveLength(2);
    await settle(pageCalls("github")[1], page([a]));
    expect(badge(a, "Reviewed")).not.toBeNull();
    expect(badge(late, "Reviewed")).not.toBeNull();
  });
});

describe("an account change across the whole inbox", () => {
  it("the inbox key builders carry the generation after the provider", () => {
    const g = myWorkGeneration();
    const pageKey = myWorkPageEntryKey("github", g, null);
    const reviewKey = myWorkReviewsKey("github", g, 7);
    expect(pageKey).toEqual(["forge-my-work", "github", g, null]);
    expect(reviewKey).toEqual(["forge-my-work", "github", g, "reviews", 7]);
    expect(myWorkReviewsPrefix("github", g)).toEqual(reviewKey.slice(0, -1));
    for (const key of [pageKey, reviewKey])
      expect(key.slice(0, 2)).toEqual([...myWorkPageKey("github")]);
  });

  it("the account-change reset leaves the inbox's keys to their generation", () => {
    const g = myWorkGeneration();
    for (const queryKey of [
      myWorkPageEntryKey("github", g, null),
      myWorkReviewsKey("github", g, 1),
    ])
      expect(shouldResetOnAccountChange({ queryKey, options: {} })).toBe(false);
  });

  const routes = {
    "an in-app sign-in": async (client: QueryClient) =>
      (await mountWithReconnect(client)).reconnect,
    "Settings → Switch": async (client: QueryClient) =>
      (await mountWithSwitch(client)).switchAccount,
    "a login change": async (client: QueryClient) => {
      installAccountChangeReset(client, { invalidateKeys: [] });
      const status = ["repo", "C:/r", "forge-status"];
      client.setQueryData(status, { host: "github.com", login: "a" });
      await mount(client);
      return async () => {
        act(() => {
          client.setQueryData(status, { host: "github.com", login: "b" });
        });
        await flush();
      };
    },
  };

  it.each(Object.keys(routes) as (keyof typeof routes)[])(
    "after %s, once the outstanding reads settle (gcTime 0), every cached inbox entry is the new generation's",
    async (route) => {
      const a = pr("github", "pending");
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      const run = await routes[route](client);
      const user = userEvent.setup();
      await settle(pageCalls("github")[0], page([a]));
      await settle(reviewCalls("github")[0], ghFacts([a.url]));
      await user.click(refreshButton());
      await flush();
      expect(pageCalls("github")).toHaveLength(2);
      const inbox = () =>
        client.getQueryCache().findAll({ queryKey: MY_WORK_PAGES_KEY });

      await run();
      expect(inbox().some((q) => q.queryKey[2] !== myWorkGeneration())).toBe(
        true,
      );
      expect(pageCalls("github")).toHaveLength(3);
      await settle(pageCalls("github")[1], page([a]));
      await settle(pageCalls("github")[2], page([a]));
      expect(badge(a, "Reviewed")).toBeNull();
      expect(notices()).toEqual([CHECKING_GH]);
      await settle(reviewCalls("github")[1], ghFacts([]));
      await flush();
      expect(inbox().length).toBeGreaterThan(0);
      expect(
        inbox().filter((q) => q.queryKey[2] !== myWorkGeneration()),
      ).toEqual([]);
    },
  );
});

describe("an empty inbox while the review read runs", () => {
  it.each([
    ["with rows", true],
    ["empty", false],
  ])("holds the skeleton until it lands %s", async (_name, withRows) => {
    await mount();
    await settle(pageCalls("github")[0], page([]));
    expect(screen.queryByText(/involves you/)).toBeNull();
    expect(screen.getByText("Loading your work…")).toBeTruthy();
    expect(notices()).toEqual([CHECKING_GH]);
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    for (const tab of tabs) expect(countOf(tab)).toBeNaN();
    expect(document.querySelector("header")?.textContent).not.toMatch(/\d/);

    const late = pr("github", "pending");
    await settle(
      reviewCalls("github")[0],
      withRows ? ghFacts([late.url], [late]) : ghFacts([]),
    );
    expect(notices()).toEqual([]);
    if (withRows) {
      expect(shown()).toEqual([late.url]);
      expect(badge(late, "Reviewed")).not.toBeNull();
    } else {
      expect(screen.getByText(/Nothing on GitHub involves you/)).toBeVisible();
    }
    expect(countOf(screen.getByRole("tab", { name: /^All/ }))).toBe(
      withRows ? 1 : 0,
    );
  });
});

describe("a review pick while the review read runs", () => {
  it.each([
    ["a match", true],
    ["no match", false],
  ])("waits for the read, then lists %s", async (_name, matches) => {
    const requested = pr("github", "requested");
    const waiting = pr("github", "pending");
    const { user } = await mount();
    await settle(pageCalls("github")[0], page([requested, waiting]));
    const reviewSwitch = screen.getByRole("tablist", { name: "Review" });
    await user.click(
      within(reviewSwitch).getByRole("tab", { name: /^Reviewed/ }),
    );
    expect(screen.getByText("Loading your work…")).toBeTruthy();
    expect(screen.queryByText(/match these filters/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    expect(notices()).toContain(CHECKING_GH);

    await settle(
      reviewCalls("github")[0],
      ghFacts(matches ? [waiting.url] : []),
    );
    if (matches) {
      expect(shown()).toEqual([waiting.url]);
    } else {
      expect(screen.getByText(/match these filters/)).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Clear filters" }),
      ).toBeVisible();
    }
  });
});

describe("when the review read runs", () => {
  const starts = {
    landed: (d: Deferred<unknown>) => settle(d, ghFacts([])),
    failed: (d: Deferred<unknown>) => fail(d),
    // Left running: the re-read joins it, never restarts it.
    "in flight": () => Promise.resolve(),
  };

  it.each(Object.keys(starts) as (keyof typeof starts)[])(
    "an invalidation with the old read %s waits for the page re-read",
    async (start) => {
      const { client } = await mount();
      await settle(pageCalls("github")[0], page([pr("github", "pending")]));
      await starts[start](reviewCalls("github")[0]);
      act(() => {
        void client.invalidateQueries({ queryKey: MY_WORK_PAGES_KEY });
      });
      await flush();
      expect(pageCalls("github")).toHaveLength(2);
      expect(reviewCalls("github")).toHaveLength(1);
      await settle(pageCalls("github")[1], page([pr("github", "pending")]));
      expect(reviewCalls("github")).toHaveLength(2);
    },
  );

  it("a bump waits for the page re-read", async () => {
    await mount();
    await settle(pageCalls("github")[0], page([pr("github", "pending")]));
    await settle(reviewCalls("github")[0], ghFacts([]));
    act(() => bumpMyWorkGeneration());
    await flush();
    expect(pageCalls("github")).toHaveLength(2);
    expect(reviewCalls("github")).toHaveLength(1);
    await settle(pageCalls("github")[1], page([pr("github", "pending")]));
    expect(reviewCalls("github")).toHaveLength(2);
  });

  it("keeps the checking line beside the error screen", async () => {
    const client = newClient();
    client.setQueryData(
      myWorkPageEntryKey("github", myWorkGeneration(), null),
      { ...page([]), loadId: -1 },
      { updatedAt: Date.now() - 120_000 },
    );
    await mount(client);
    await fail(pageCalls("github")[0]);
    expect(screen.getByRole("button", { name: /Retry/ })).toBeVisible();
    expect(reviewCalls("github")).toHaveLength(1);
    expect(notices()).toContain(CHECKING_GH);
  });

  it("is never stuck behind a stale page whose refetch fails", async () => {
    const client = newClient();
    const waiting = pr("github", "pending");
    client.setQueryData(
      myWorkPageEntryKey("github", myWorkGeneration(), null),
      { ...page([waiting]), loadId: -1 },
      { updatedAt: Date.now() - 120_000 },
    );
    await mount(client);
    expect(pageCalls("github")).toHaveLength(1);
    expect(reviewCalls("github")).toHaveLength(0);
    await fail(pageCalls("github")[0]);
    expect(reviewCalls("github")).toHaveLength(1);
    expect(refreshButton()).toBeEnabled();
    expect(notices()).toContain(CHECKING_GH);
    await settle(reviewCalls("github")[0], ghFacts([waiting.url]));
    expect(notices()).not.toContain(CHECKING_GH);
    expect(badge(waiting, "Reviewed")).not.toBeNull();
  });

  it("runs once for a page read that landed while My work was closed", async () => {
    const client = newClient();
    const first = await mount(client);
    first.unmount();
    await settle(pageCalls("github")[0], page([pr("github", "pending")]));
    expect(reviewCalls("github")).toHaveLength(0);
    const second = await mount(client);
    expect(reviewCalls("github")).toHaveLength(1);
    await settle(reviewCalls("github")[0], ghFacts([]));
    second.unmount();
    await mount(client);
    expect(pageCalls("github")).toHaveLength(1);
    expect(reviewCalls("github")).toHaveLength(1);
  });

  it("parks offline instead of failing", async () => {
    await mount();
    onlineManager.setOnline(false);
    try {
      await settle(pageCalls("github")[0], page([pr("github", "pending")]));
      expect(reviewCalls("github")).toHaveLength(0);
      expect(notices()).toContain(
        offlinePendingMessage("your review state on GitHub"),
      );
      expect(notices()).not.toContain(CHECKING_GH);
    } finally {
      onlineManager.setOnline(true);
      await flush();
    }
  });
});

describe("other forges", () => {
  it("fills GitLab states per host, checking each source meanwhile", async () => {
    reads.sources = { github: false, gitlab: true, bitbucket: false };
    const a = pr("gitlab", "pending", { host: "gitlab.com" });
    const b = pr("gitlab", "pending", { host: "gl.example" });
    await mount();
    await settle(
      pageCalls("gitlab")[0],
      page([a, b], {
        pendingHosts: [
          { host: "gitlab.com", urls: [a.url] },
          { host: "gl.example", urls: [b.url] },
        ],
      }),
    );
    expect(notices()).toEqual([
      "Checking your review state on GitLab · gitlab.com…",
      "Checking your review state on GitLab · gl.example…",
    ]);
    await settle(reviewCalls("gitlab")[0], {
      provider: "gitlab",
      hosts: [
        { host: "gitlab.com", states: { [a.url]: "requested" } },
        { host: "gl.example", states: { [b.url]: "reviewed" } },
      ],
    });
    expect(badge(a, "To review")).not.toBeNull();
    expect(badge(b, "Reviewed")).not.toBeNull();
    expect(notices()).toEqual([]);
  });

  it("never asks for Bitbucket review state", async () => {
    reads.sources = { github: false, gitlab: false, bitbucket: true };
    const row = pr("bitbucket", "none");
    await mount();
    await settle(pageCalls("bitbucket")[0], page([row]));
    expect(shown()).toEqual([row.url]);
    expect(notices()).toEqual([]);
    expect(reviewCalls("bitbucket")).toHaveLength(0);
  });
});

/** One provider leg, its rows listed by URL. */
/** One commit of a leg, as the race tests read it. */
type LegCommit = {
  generation: number;
  placeholder: boolean;
  rows: [url: string, review: MyWorkReviewState][];
  reviewsHeld: boolean;
  reviewsPhase: string;
};

function Leg({
  provider,
  enabled,
  paths,
  log,
}: {
  provider: ForgeProvider;
  enabled: boolean;
  paths?: string[];
  log?: LegCommit[];
}) {
  const leg = useForgeMyWork(provider, enabled, paths);
  const generation = useSyncExternalStore(
    subscribeMyWorkGeneration,
    myWorkGeneration,
  );
  const commit: LegCommit = {
    generation,
    placeholder: leg.isPlaceholderData,
    rows: (leg.data?.items ?? []).map((i) => [i.url, i.reviewState]),
    reviewsHeld: leg.reviewsHeld,
    reviewsPhase: leg.reviewsPhase,
  };
  useEffect(() => {
    log?.push(commit);
  });
  return (
    <ul aria-label="leg">
      {leg.data?.items.map((i) => (
        <li key={i.url}>{i.url}</li>
      ))}
    </ul>
  );
}

describe("no previous account's rows survive an account change", () => {
  type LegKit = {
    client: QueryClient;
    signIn?: () => void;
    switchAccount?: () => Promise<unknown>;
  };
  const resets = {
    "an in-app sign-in": (kit: LegKit) => {
      if (kit.signIn === undefined) throw new Error("no sign-in mounted");
      kit.signIn();
    },
    "Settings → Switch": (kit: LegKit) => {
      if (kit.switchAccount === undefined) throw new Error("no switch mounted");
      void kit.switchAccount().catch(() => undefined);
    },
    "a login change": (kit: LegKit) => {
      installAccountChangeReset(kit.client, { invalidateKeys: [] });
      const status = ["repo", "C:/r", "forge-status"];
      kit.client.setQueryData(status, { host: "github.com", login: "a" });
      kit.client.setQueryData(status, { host: "github.com", login: "b" });
    },
  };
  const routes = Object.keys(resets) as (keyof typeof resets)[];

  const legRows = () =>
    within(screen.getByRole("list", { name: "leg" }))
      .queryAllByRole("listitem")
      .map((li) => li.textContent);

  async function renderLeg(
    props: Parameters<typeof Leg>[0],
    client = newClient(),
  ) {
    const kit: LegKit = { client };
    const captureSignIn = (run: () => void) => {
      kit.signIn = run;
    };
    const captureSwitch = (run: () => Promise<unknown>) => {
      kit.switchAccount = run;
    };
    const tree = (legProps: Parameters<typeof Leg>[0]) => (
      <QueryClientProvider client={client}>
        <Leg {...legProps} />
        <Reconnect capture={captureSignIn} />
        <Switch capture={captureSwitch} />
      </QueryClientProvider>
    );
    const view = render(tree(props));
    await flush();
    const rerender = async (next: Parameters<typeof Leg>[0]) => {
      view.rerender(tree(next));
      await flush();
    };
    return { client, kit, rerender };
  }

  it.each(routes)(
    "a source switched off across %s comes back without them",
    async (route) => {
      const before = pr("github", "none");
      const after = pr("github", "none");
      const { kit, rerender } = await renderLeg({
        provider: "github",
        enabled: true,
      });
      await settle(pageCalls("github")[0], page([before]));
      expect(legRows()).toEqual([before.url]);
      await rerender({ provider: "github", enabled: false });
      act(() => resets[route](kit));
      await flush();
      expect(pageCalls("github")).toHaveLength(1);
      await rerender({ provider: "github", enabled: true });
      expect(pageCalls("github")).toHaveLength(2);
      expect(legRows()).toEqual([]);
      await settle(pageCalls("github")[1], page([after]));
      expect(legRows()).toEqual([after.url]);
    },
  );

  it.each(routes)(
    "a new repository set loading across %s never shows them",
    async (route) => {
      const before = pr("bitbucket", "none");
      const after = pr("bitbucket", "none");
      const { kit, rerender } = await renderLeg({
        provider: "bitbucket",
        enabled: true,
        paths: ["C:/one"],
      });
      await settle(pageCalls("bitbucket")[0], page([before]));
      await rerender({
        provider: "bitbucket",
        enabled: true,
        paths: ["C:/two"],
      });
      // The outgoing set's rows stand in while the new set loads.
      expect(legRows()).toEqual([before.url]);
      act(() => resets[route](kit));
      await flush();
      expect(legRows()).toEqual([]);
      const calls = pageCalls("bitbucket");
      await settle(calls[calls.length - 1], page([after]));
      expect(legRows()).toEqual([after.url]);
    },
  );

  it.each(routes)(
    "an evicted outgoing set never stands in after %s",
    async (route) => {
      const before = pr("bitbucket", "none");
      const after = pr("bitbucket", "none");
      // gcTime 0; the assertion below shows the outgoing entry is gone.
      const { client, kit, rerender } = await renderLeg(
        { provider: "bitbucket", enabled: true, paths: ["C:/one"] },
        new QueryClient({
          defaultOptions: { queries: { retry: false, gcTime: 0 } },
        }),
      );
      await settle(pageCalls("bitbucket")[0], page([before]));
      await rerender({
        provider: "bitbucket",
        enabled: true,
        paths: ["C:/two"],
      });
      await fail(pageCalls("bitbucket")[1]);
      const outgoing = client.getQueryCache().find({
        queryKey: myWorkPageEntryKey("bitbucket", myWorkGeneration(), [
          "C:/one",
        ]),
      });
      expect(outgoing).toBeUndefined();

      act(() => resets[route](kit));
      await flush();
      expect(pageCalls("bitbucket")).toHaveLength(3);
      expect(legRows()).toEqual([]);
      await settle(pageCalls("bitbucket")[2], page([after]));
      expect(legRows()).toEqual([after.url]);
    },
  );
});

const RACE_ROUTES = [
  "an in-app sign-in",
  "Settings → Switch",
  "a login change",
] as const;
type RaceRoute = (typeof RACE_ROUTES)[number];
const RACE_SHAPES = ["a first load", "a refresh"] as const;
type RaceShape = (typeof RACE_SHAPES)[number];
const RACE_OFFSETS = [-3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8];
const RACE_STATUS = ["repo", "C:/r", "forge-status"];

/** The GitHub leg beside one account-change route under one client, logging
 *  every commit. `arm` starts what the route waits on; `fire` changes the
 *  account. `listen` also installs the login-change listener. */
async function mountRace(
  route: RaceRoute,
  client = newClient(),
  listen = route === "a login change",
) {
  const log: LegCommit[] = [];
  let run: (() => unknown) | undefined;
  const capture = (next: () => unknown) => {
    run = next;
  };
  if (listen) {
    installAccountChangeReset(client, { invalidateKeys: [] });
    client.setQueryData(RACE_STATUS, { host: "github.com", login: "a" });
  }
  render(
    <QueryClientProvider client={client}>
      <Leg provider="github" enabled log={log} />
      {route === "an in-app sign-in" && <Reconnect capture={capture} />}
      {route === "Settings → Switch" && <Switch capture={capture} />}
    </QueryClientProvider>,
  );
  await flush();
  const gate = deferred<unknown>();
  const arm = async () => {
    if (route !== "Settings → Switch") return;
    if (run === undefined) throw new Error("the switch never mounted");
    reads.switchGate = gate;
    const started = run;
    act(() => {
      void Promise.resolve(started()).catch(() => undefined);
    });
    await flush();
  };
  const changeLogin = () =>
    client.setQueryData(RACE_STATUS, { host: "github.com", login: "b" });
  const fire = () => {
    if (route === "a login change") changeLogin();
    else if (route === "Settings → Switch") gate.resolve(undefined);
    else if (run === undefined) throw new Error("the sign-in never mounted");
    else run();
  };
  return { client, log, arm, fire, changeLogin };
}

const raceRows = () =>
  within(screen.getByRole("list", { name: "leg" }))
    .queryAllByRole("listitem")
    .map((li) => li.textContent);

const itemUrls = (data: unknown) =>
  ((data as MyWorkPage | undefined)?.items ?? []).map((i) => i.url);

type RaceRowsOfA = { onlyA: MyWorkItem; lateA: MyWorkItem; shared: MyWorkItem };

/** (a): the commits under a generation other than `before` that show any of
 *  A's rows, `shared` in a state B's reads never gave it, or a held display.
 *  B's own landed read may settle `shared` (to "none" for facts naming no URL),
 *  so a test that lands it passes `sharedOk`. */
const crossed = (
  log: LegCommit[],
  before: number,
  a: RaceRowsOfA,
  sharedOk: (state: MyWorkReviewState) => boolean = (s) => s === "pending",
) =>
  log
    .filter((c) => c.generation !== before)
    .filter(
      (c) =>
        c.reviewsHeld ||
        c.rows.some(
          ([url, state]) =>
            url === a.onlyA.url ||
            url === a.lateA.url ||
            (url === a.shared.url && !sharedOk(state)),
        ),
    );

/** A's rows, the read of A that races the route, and what it answers. */
async function raceShape(shape: RaceShape, client: QueryClient) {
  const onlyA = pr("github", "pending");
  const shared = pr("github", "pending");
  const lateA = pr("github", "pending");
  const onlyB = pr("github", "pending");
  if (shape === "a refresh") {
    await settle(pageCalls("github")[0], page([shared]));
    await settle(
      reviewCalls("github")[0],
      ghFacts([shared.url, lateA.url], [lateA]),
    );
    act(() => {
      void client.invalidateQueries({ queryKey: MY_WORK_PAGES_KEY });
    });
    await flush();
  }
  const calls = pageCalls("github");
  const racing = calls[calls.length - 1];
  if (racing === undefined) throw new Error("A's read was never asked for");
  return { onlyA, shared, lateA, onlyB, racing, aPage: page([onlyA, shared]) };
}

describe("a read of the previous account racing an account change", () => {
  const members = RACE_ROUTES.flatMap((route) =>
    RACE_SHAPES.flatMap((shape) =>
      RACE_OFFSETS.map((offset) => [route, shape, offset] as const),
    ),
  );

  it.each(members)("%s, %s, offset %i", async (route, shape, offset) => {
    const { client, log, arm, fire } = await mountRace(route);
    const race = await raceShape(shape, client);
    await arm();
    const before = pageCalls("github").length;
    const reviewsBefore = reviewCalls("github").length;
    const g = myWorkGeneration();
    await act(async () => {
      if (offset >= 0) {
        race.racing.resolve(race.aPage);
        for (let i = 0; i < offset; i++) await Promise.resolve();
        fire();
      } else {
        fire();
        for (let i = 0; i < -offset; i++) await Promise.resolve();
        race.racing.resolve(race.aPage);
      }
    });
    await flush();
    // (b)
    expect(raceRows()).toEqual([]);
    expect(pageCalls("github")).toHaveLength(before + 1);
    expect(myWorkGeneration()).toBe(g + 1);
    // (d)
    expect(
      itemUrls(client.getQueryData(myWorkPageEntryKey("github", g, null))),
    ).toContain(race.onlyA.url);
    // (c)
    await settle(pageCalls("github")[before], page([race.shared, race.onlyB]));
    expect(raceRows()).toEqual([race.shared.url, race.onlyB.url]);
    expect(log.at(-1)?.reviewsPhase).toBe("checking");
    expect(reviewCalls("github")).toHaveLength(reviewsBefore + 1);
    // (a)
    expect(crossed(log, g, race)).toEqual([]);
  });

  it.each(
    RACE_ROUTES.flatMap((route) =>
      RACE_SHAPES.map((shape) => [route, shape] as const),
    ),
  )(
    "%s, %s, fired and rendered before A's read lands",
    async (route, shape) => {
      const { client, log, arm, fire } = await mountRace(route);
      const race = await raceShape(shape, client);
      await arm();
      const before = pageCalls("github").length;
      const g = myWorkGeneration();
      await act(async () => fire());
      await flush();
      await act(async () => race.racing.resolve(race.aPage));
      await flush();
      // (b)
      expect(raceRows()).toEqual([]);
      expect(pageCalls("github")).toHaveLength(before + 1);
      expect(myWorkGeneration()).toBe(g + 1);
      // (d): A's read was never cancelled, though nothing observed its entry.
      expect(
        itemUrls(client.getQueryData(myWorkPageEntryKey("github", g, null))),
      ).toContain(race.onlyA.url);
      // (a)
      expect(crossed(log, g, race)).toEqual([]);
    },
  );

  it("a failed switch leaves the generation", async () => {
    reads.switchFails = true;
    const { arm, fire } = await mountRace("Settings → Switch");
    await settle(pageCalls("github")[0], page([]));
    await arm();
    const g = myWorkGeneration();
    await act(async () => fire());
    await flush();
    expect(myWorkGeneration()).toBe(g);
  });

  it("a switch, then a login change that sees it, reads the pages twice", async () => {
    const { client, log, arm, fire, changeLogin } = await mountRace(
      "Settings → Switch",
      newClient(),
      true,
    );
    const onlyA = pr("github", "pending");
    const shared = pr("github", "pending");
    const onlyB = pr("github", "pending");
    // Only the abandoned first read of B lists it.
    const abandoned = pr("github", "pending");
    await settle(pageCalls("github")[0], page([onlyA, shared]));
    await arm();
    const g = myWorkGeneration();
    await act(async () => fire());
    await flush();
    expect(pageCalls("github")).toHaveLength(2);
    expect(myWorkGeneration()).toBe(g + 1);
    act(() => {
      changeLogin();
    });
    await flush();
    expect(pageCalls("github")).toHaveLength(3);
    expect(myWorkGeneration()).toBe(g + 2);
    // Neither page of B has answered: no post-bump commit lists any row.
    expect(log.filter((c) => c.generation !== g && c.rows.length > 0)).toEqual(
      [],
    );
    await settle(pageCalls("github")[1], page([shared, abandoned]));
    expect(raceRows()).toEqual([]);
    expect(
      itemUrls(client.getQueryData(myWorkPageEntryKey("github", g + 1, null))),
    ).toEqual([shared.url, abandoned.url]);
    await settle(pageCalls("github")[2], page([shared, onlyB]));
    expect(raceRows()).toEqual([shared.url, onlyB.url]);
    expect(pageCalls("github")).toHaveLength(3);
    expect(
      log.filter((c) => c.rows.some(([url]) => url === abandoned.url)),
    ).toEqual([]);
    expect(
      log.filter((c) => c.generation === g + 1 && c.rows.length > 0),
    ).toEqual([]);
    expect(crossed(log, g, { onlyA, lateA: onlyA, shared })).toEqual([]);
  });
});

describe("a late review read of the previous account", () => {
  const points = [
    "with the route",
    "while B's page is out",
    "while B's review read is out",
  ] as const;

  it.each(
    RACE_ROUTES.flatMap((route) =>
      points.map((point) => [route, point] as const),
    ),
  )("%s, settled %s", async (route, point) => {
    const { log, arm, fire } = await mountRace(route);
    const shared = pr("github", "pending");
    const lateA = pr("github", "pending");
    const onlyB = pr("github", "pending");
    await settle(pageCalls("github")[0], page([shared]));
    expect(reviewCalls("github")).toHaveLength(1);
    await arm();
    const g = myWorkGeneration();
    const lateRead = () =>
      reviewCalls("github")[0]?.resolve(
        ghFacts([shared.url, lateA.url], [lateA]),
      );
    await act(async () => {
      fire();
      if (point === "with the route") lateRead();
    });
    await flush();
    if (point === "while B's page is out") {
      await act(async () => lateRead());
      await flush();
    }
    await settle(pageCalls("github")[1], page([shared, onlyB]));
    expect(log.at(-1)?.reviewsPhase).toBe("checking");
    if (point === "while B's review read is out") {
      await act(async () => lateRead());
      await flush();
      expect(log.at(-1)?.reviewsPhase).toBe("checking");
    }
    expect(reviewCalls("github")).toHaveLength(2);
    const beforeOwnRead = log.length;
    await settle(reviewCalls("github")[1], ghFacts([]));
    expect(log.at(-1)?.reviewsPhase).toBe("landed");
    expect(raceRows()).toEqual([shared.url, onlyB.url]);
    expect(
      crossed(log, g, { onlyA: lateA, lateA, shared }, (s) => s !== "reviewed"),
    ).toEqual([]);
    // Until B's own read settles, nothing has landed and `shared` stays pending.
    const early = log.slice(0, beforeOwnRead);
    expect(crossed(early, g, { onlyA: lateA, lateA, shared })).toEqual([]);
    expect(
      early.filter((c) => c.generation !== g && c.reviewsPhase === "landed"),
    ).toEqual([]);
    // Every commit showing B's page before B's own read settles is checking.
    expect(
      early.filter(
        (c) =>
          c.rows.some(([url]) => url === onlyB.url) &&
          c.reviewsPhase !== "checking",
      ),
    ).toEqual([]);
  });
});
