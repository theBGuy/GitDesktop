import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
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
  MY_WORK_PAGES_KEY,
  useInvalidateAfterReconnect,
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

async function mountWithReconnect() {
  let run: (() => void) | undefined;
  const capture = (next: () => void) => {
    run = next;
  };
  render(
    <QueryClientProvider client={newClient()}>
      <MyWorkScreen />
      <Reconnect capture={capture} />
    </QueryClientProvider>,
  );
  await flush();
  return {
    reconnect: async () => {
      if (run === undefined)
        throw new Error("the sign-in refresh never mounted");
      const reconnected = run;
      act(() => reconnected());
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

  it("holds nothing after a reset of the pages", async () => {
    const a = pr("github", "pending");
    const { client } = await mount();
    await settle(pageCalls("github")[0], page([a]));
    await settle(reviewCalls("github")[0], ghFacts([a.url]));
    expect(badge(a, "Reviewed")).not.toBeNull();
    act(() => {
      void client.resetQueries({ queryKey: MY_WORK_PAGES_KEY });
    });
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

  it("a reset waits for the page re-read", async () => {
    const { client } = await mount();
    await settle(pageCalls("github")[0], page([pr("github", "pending")]));
    await settle(reviewCalls("github")[0], ghFacts([]));
    act(() => {
      void client.resetQueries({ queryKey: MY_WORK_PAGES_KEY });
    });
    await flush();
    expect(pageCalls("github")).toHaveLength(2);
    expect(reviewCalls("github")).toHaveLength(1);
    await settle(pageCalls("github")[1], page([pr("github", "pending")]));
    expect(reviewCalls("github")).toHaveLength(2);
  });

  it("keeps the checking line beside the error screen", async () => {
    const client = newClient();
    client.setQueryData(
      [...MY_WORK_PAGES_KEY, "github", null],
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
      [...MY_WORK_PAGES_KEY, "github", null],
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
