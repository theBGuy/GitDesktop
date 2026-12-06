import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
import { MyWorkScreen } from "@/features/mywork/MyWorkScreen";
import type {
  ForgeProvider,
  MyWorkItem,
  MyWorkPage,
  MyWorkReviewState,
  MyWorkReviews,
} from "@/lib/git/types";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// The page and review reads are deferreds the test controls one by one,
// recorded per provider; the sources probe answers at once.
const reads = vi.hoisted(() => ({
  pages: {} as Record<string, Deferred<unknown>[]>,
  reviews: {} as Record<string, Deferred<unknown>[]>,
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeMyWorkSources: vi.fn(async () => ({
    github: true,
    gitlab: true,
    bitbucket: false,
  })),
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

let seq = 0;
function item(
  provider: ForgeProvider,
  reviewState: MyWorkReviewState,
  isPullRequest = true,
): MyWorkItem {
  seq += 1;
  const host = `${provider}.com`;
  const kind = isPullRequest ? "pull" : "issues";
  return {
    number: seq,
    title: `${provider} item ${seq}`,
    isPullRequest,
    isDraft: false,
    repoFullName: `acme/r${seq}`,
    repoOwner: "acme",
    repoName: `r${seq}`,
    host,
    url: `https://${host}/acme/r${seq}/${kind}/${seq}`,
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 100 - seq)).toISOString(),
    provider,
    reviewState,
  };
}

const page = (items: MyWorkItem[]): MyWorkPage => ({
  items,
  truncated: false,
  reviewSeed: {
    requestedIncomplete: false,
    requestedHiddenUrls: [],
    requestedHiddenOnlyCause: false,
    cutUrls: [],
    reviewerClearUrls: [],
    pendingHosts: [],
  },
});

const ghFacts = (urls: string[]): MyWorkReviews => ({
  provider: "github",
  urls,
  incomplete: false,
  rows: [],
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

beforeEach(() => {
  seq = 0;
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

// jsdom applies no Tailwind CSS, so a utility that hides text is read off the
// class list; inline styles are left to toBeVisible.
const HIDING_CLASS = /^(hidden|invisible|collapse|sr-only|opacity-0)$/;

/** Asserts `el` is visible from itself up to `root`, its trigger. */
function expectShown(el: HTMLElement, root: HTMLElement, name: string) {
  expect(el).toBeVisible();
  for (let n: HTMLElement | null = el; n !== null; n = n.parentElement) {
    const hiding = [...n.classList].filter((c) => HIDING_CLASS.test(c));
    expect(hiding, `hiding classes over the count of "${name}"`).toEqual([]);
    if (n === root) break;
  }
}

/** Finds every count-bearing trigger by its FULL accessible name (a lookup
 *  throws when a name differs) and checks its displayed text is that same
 *  string, so a number either one shows and the other drops fails. */
function expectTriggers(names: {
  kinds: [string, string, string];
  chips: [string, string];
  picks: [string, string, string];
}) {
  const shows = (el: HTMLElement, name: string) => {
    expect(el.textContent, `displayed text of "${name}"`).toBe(name);
    const digits = name.match(/\d+$/)?.[0];
    if (digits === undefined) return;
    const count = [...el.querySelectorAll<HTMLElement>("span")].find(
      (s) => s.textContent === digits,
    );
    expect(count, `count span of "${name}"`).toBeDefined();
    if (count !== undefined) expectShown(count, el, name);
  };
  for (const name of names.kinds) {
    shows(screen.getByRole("tab", { name }), name);
  }
  const forges = screen.getByRole("group", { name: "Forges" });
  for (const name of names.chips) {
    shows(within(forges).getByRole("button", { name }), name);
  }
  const review = screen.getByRole("tablist", { name: "Review" });
  for (const name of names.picks) {
    shows(within(review).getByRole("tab", { name }), name);
  }
}
const reviewTab = (name: string) =>
  within(screen.getByRole("tablist", { name: "Review" })).getByRole("tab", {
    name,
  });
/** The header's total as shown: its numeric span, checked visible. */
const headerTotal = () => {
  const header = document.querySelector("header");
  if (header === null) throw new Error("no header");
  const total = [...header.querySelectorAll("span")].find((s) =>
    /^\d+$/.test(s.textContent ?? ""),
  );
  if (total === undefined) return undefined;
  expectShown(total, header, "header total");
  return total.textContent;
};

/** Mounts with a pending GitHub pull request and a GitLab issue on screen,
 *  the GitHub review read still out. */
async function mountWaiting() {
  const user = userEvent.setup();
  const waiting = item("github", "pending");
  const issue = item("gitlab", "none", false);
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MyWorkScreen />
    </QueryClientProvider>,
  );
  await flush();
  await settle(reads.pages.github?.[0], page([waiting]));
  await settle(reads.pages.gitlab?.[0], page([issue]));
  return { user, waiting };
}

describe("counts while a review pick holds the skeleton", () => {
  it("shows no review-dependent number until the check lands", async () => {
    const { user } = await mountWaiting();
    await user.click(reviewTab("Reviewed0"));
    expect(screen.getByText("Loading your work…")).toBeTruthy();
    expectTriggers({
      kinds: ["All", "Pull requests", "Issues1"],
      chips: ["GitHub", "GitLab"],
      picks: ["Any", "To review", "Reviewed"],
    });
    expect(headerTotal()).toBe("2");
  });

  it("gives every number back when the read lands with a match", async () => {
    const { user, waiting } = await mountWaiting();
    await user.click(reviewTab("Reviewed0"));
    await settle(reads.reviews.github?.[0], ghFacts([waiting.url]));
    expect(
      screen.getAllByRole("option").map((o) => o.dataset.myWorkUrl),
    ).toEqual([waiting.url]);
    expectTriggers({
      kinds: ["All1", "Pull requests1", "Issues1"],
      chips: ["GitHub1", "GitLab0"],
      picks: ["Any", "To review0", "Reviewed1"],
    });
    expect(headerTotal()).toBe("2");
  });

  it("gives every number back when the read lands with no match", async () => {
    const { user } = await mountWaiting();
    await user.click(reviewTab("Reviewed0"));
    await settle(reads.reviews.github?.[0], ghFacts([]));
    expect(screen.getByText(/match these filters/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
    expectTriggers({
      kinds: ["All0", "Pull requests0", "Issues1"],
      chips: ["GitHub0", "GitLab0"],
      picks: ["Any", "To review0", "Reviewed0"],
    });
    expect(headerTotal()).toBe("2");
  });

  it("keeps every count without a pick while the read runs", async () => {
    await mountWaiting();
    expect(screen.queryByText("Loading your work…")).toBeNull();
    expectTriggers({
      kinds: ["All2", "Pull requests1", "Issues1"],
      chips: ["GitHub1", "GitLab1"],
      picks: ["Any", "To review0", "Reviewed0"],
    });
    expect(headerTotal()).toBe("2");
  });
});

describe("a pending row alone holds the pick", () => {
  it("holds nothing under To review on a pending GitHub pull request", async () => {
    const { user } = await mountWaiting();
    await user.click(reviewTab("To review0"));
    expect(screen.queryByText("Loading your work…")).toBeNull();
    expect(screen.getByText(/match these filters/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
    // The pending pull request counts under neither pick; the GitLab issue
    // still counts under Issues.
    expectTriggers({
      kinds: ["All0", "Pull requests0", "Issues1"],
      chips: ["GitHub0", "GitLab0"],
      picks: ["Any", "To review0", "Reviewed0"],
    });
    expect(headerTotal()).toBe("2");
  });

  it("holds Reviewed on a new pending GitHub pull request after a refresh", async () => {
    const { user, waiting } = await mountWaiting();
    await settle(reads.reviews.github?.[0], ghFacts([]));
    // The refresh holds that answered display, so a row its read adds can't
    // hold the pick, and its page lists a pull request the held display never
    // decided.
    const fresh = item("github", "pending");
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await settle(reads.pages.github?.[1], page([fresh, waiting]));
    const gitlab = reads.pages.gitlab?.[1];
    if (gitlab !== undefined) {
      await settle(gitlab, page([item("gitlab", "none", false)]));
    }
    expect(reads.reviews.github).toHaveLength(2);
    await user.click(reviewTabNamed("Reviewed"));
    expect(screen.getByText("Loading your work…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it.each([
    ["Reviewed", "Reviewed0"],
    ["To review", "To review0"],
  ])("holds %s on a pending GitLab merge request", async (_, tab) => {
    const mr = item("gitlab", "pending");
    const { user } = await mountGithub(
      [item("github", "unknown")],
      { requestedIncomplete: true },
      {
        truncated: true,
        gitlab: [mr],
        gitlabSeed: { pendingHosts: [{ host: mr.host, urls: [mr.url] }] },
      },
    );
    await user.click(reviewTab(tab));
    expect(screen.getByText("Loading your work…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    expectTriggers({
      kinds: ["All", "Pull requests", "Issues0"],
      chips: ["GitHub", "GitLab"],
      picks: ["Any", "To review", "Reviewed"],
    });
    expect(headerTotal()).toBe("2");
  });
});

/** Mounts with the given GitHub rows under `seed` and the GitLab rows (a
 *  GitLab issue by default), with both review reads still out. */
async function mountGithub(
  rows: MyWorkItem[],
  seed: Partial<MyWorkPage["reviewSeed"]> = {},
  more: {
    truncated?: boolean;
    gitlab?: MyWorkItem[];
    gitlabSeed?: Partial<MyWorkPage["reviewSeed"]>;
  } = {},
) {
  const user = userEvent.setup();
  const issue = item("gitlab", "none", false);
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MyWorkScreen />
    </QueryClientProvider>,
  );
  await flush();
  const github = page(rows);
  await settle(reads.pages.github?.[0], {
    ...github,
    truncated: more.truncated ?? false,
    reviewSeed: { ...github.reviewSeed, ...seed },
  });
  const gitlab = page(more.gitlab ?? [issue]);
  await settle(reads.pages.gitlab?.[0], {
    ...gitlab,
    reviewSeed: { ...gitlab.reviewSeed, ...more.gitlabSeed },
  });
  return { user, issue };
}

/** Mounts with a GitHub pull request already requested of you and a GitLab
 *  issue, so no row waits on the GitHub review read, which is still out. */
async function mountRequested(
  seed: Partial<MyWorkPage["reviewSeed"]> = {},
  more: { truncated?: boolean } = {},
) {
  const requested = item("github", "requested");
  return { ...(await mountGithub([requested], seed, more)), requested };
}

const reviewTabNamed = (prefix: string) =>
  within(screen.getByRole("tablist", { name: "Review" })).getByRole("tab", {
    name: new RegExp(`^${prefix}[0-9]*$`),
  });

/** The review-pick skeleton over one GitHub pull request and the GitLab issue:
 *  no Clear filters and no review-dependent numbers. */
function expectHeld() {
  expect(screen.getByText("Loading your work…")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  expectTriggers({
    kinds: ["All", "Pull requests", "Issues1"],
    chips: ["GitHub", "GitLab"],
    picks: ["Any", "To review", "Reviewed"],
  });
  expect(headerTotal()).toBe("2");
}

describe("Reviewed while the review read can still add rows", () => {
  it("holds the skeleton with no Clear filters and no review numbers", async () => {
    const { user } = await mountRequested();
    await user.click(reviewTab("Reviewed0"));
    expect(screen.getByText("Loading your work…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    expectTriggers({
      kinds: ["All", "Pull requests", "Issues1"],
      chips: ["GitHub", "GitLab"],
      picks: ["Any", "To review", "Reviewed"],
    });
    expect(headerTotal()).toBe("2");
  });

  it("holds with the GitHub chip picked", async () => {
    const { user } = await mountRequested();
    await user.click(
      within(screen.getByRole("group", { name: "Forges" })).getByRole(
        "button",
        { name: /^GitHub/ },
      ),
    );
    await user.click(reviewTabNamed("Reviewed"));
    expect(screen.getByText("Loading your work…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("shows a late reviewed row with every number once the read lands", async () => {
    const { user } = await mountRequested();
    await user.click(reviewTab("Reviewed0"));
    expectHeld();
    const late = item("github", "pending");
    await settle(reads.reviews.github?.[0], {
      ...ghFacts([late.url]),
      rows: [late],
    });
    expect(
      screen.getAllByRole("option").map((o) => o.dataset.myWorkUrl),
    ).toEqual([late.url]);
    expectTriggers({
      kinds: ["All1", "Pull requests1", "Issues1"],
      chips: ["GitHub1", "GitLab0"],
      picks: ["Any", "To review1", "Reviewed1"],
    });
    expect(headerTotal()).toBe("3");
  });

  it("says nothing matches once the read lands with no late row", async () => {
    const { user } = await mountRequested();
    await user.click(reviewTab("Reviewed0"));
    expectHeld();
    await settle(reads.reviews.github?.[0], ghFacts([]));
    expect(screen.getByText(/match these filters/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
    expectTriggers({
      kinds: ["All0", "Pull requests0", "Issues1"],
      chips: ["GitHub0", "GitLab0"],
      picks: ["Any", "To review1", "Reviewed0"],
    });
    expect(headerTotal()).toBe("2");
  });

  it("holds nothing under To review when no joining row can be requested", async () => {
    const { user, issue } = await mountRequested();
    await user.type(
      screen.getByRole("combobox", { name: "Filter your work" }),
      issue.title,
    );
    await user.click(reviewTabNamed("To review"));
    expect(screen.queryByText("Loading your work…")).toBeNull();
    expect(screen.getByText(/match these filters/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
  });

  it("holds nothing under Reviewed while the requested search was incomplete", async () => {
    const { user } = await mountRequested(
      { requestedIncomplete: true },
      { truncated: true },
    );
    await user.click(reviewTabNamed("Reviewed"));
    expect(screen.queryByText("Loading your work…")).toBeNull();
    expect(screen.getByText(/match these filters/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
  });

  it("holds nothing under Reviewed once GitHub is filtered out", async () => {
    const { user } = await mountRequested();
    await user.click(
      within(screen.getByRole("group", { name: "Forges" })).getByRole(
        "button",
        { name: /^GitLab/ },
      ),
    );
    await user.click(reviewTabNamed("Reviewed"));
    expect(screen.queryByText("Loading your work…")).toBeNull();
    expect(screen.getByText(/match these filters/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
  });
});

describe("To review while the review read can still add a requested row", () => {
  it("holds, then shows the requested row with its numbers", async () => {
    const late = item("github", "pending");
    const { user } = await mountGithub(
      [item("github", "unknown")],
      { requestedIncomplete: true, requestedHiddenUrls: [late.url] },
      { truncated: true },
    );
    await user.click(reviewTab("To review0"));
    expectHeld();
    await settle(reads.reviews.github?.[0], {
      ...ghFacts([late.url]),
      rows: [late],
    });
    expect(
      screen.getAllByRole("option").map((o) => o.dataset.myWorkUrl),
    ).toEqual([late.url]);
    expectTriggers({
      kinds: ["All1", "Pull requests1", "Issues1"],
      chips: ["GitHub1", "GitLab0"],
      picks: ["Any", "To review1", "Reviewed0"],
    });
    expect(headerTotal()).toBe("3");
  });
});
