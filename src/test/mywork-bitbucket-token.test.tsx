import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useSyncExternalStore } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { AccountsSection } from "@/features/settings/AccountsSection";
import {
  myWorkGeneration,
  subscribeMyWorkGeneration,
} from "@/lib/account-change";
import {
  MY_WORK_PAGES_KEY,
  myWorkPageEntryKey,
  useForgeMyWork,
} from "@/lib/git/queries";
import type { MyWorkItem, MyWorkPage } from "@/lib/git/types";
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

// The token writes and the page reads are deferreds the test settles one by
// one; every other read answers at once.
const reads = vi.hoisted(() => ({
  pages: [] as Deferred<unknown>[],
  setAccount: [] as Deferred<unknown>[],
  clearAccount: [] as Deferred<unknown>[],
  reviews: [] as string[],
  // Each expiry write: the value and the inbox generation when it ran.
  expiry: [] as { value: unknown; generation: number }[],
  expiryFails: false,
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeBbAccount: vi.fn(async () => ({
    email: "a@example.com",
    username: "a",
    displayName: null,
  })),
  ghAccounts: vi.fn(async () => ({ version: "", accounts: [] })),
  forgeAccountsHealth: vi.fn(async () => []),
  forgeGitlabReviewTokenStatus: vi.fn(async () => null),
  forgeBbSetAccount: vi.fn(() => {
    const d = deferred<unknown>();
    reads.setAccount.push(d);
    return d.promise;
  }),
  forgeBbClearAccount: vi.fn(() => {
    const d = deferred<unknown>();
    reads.clearAccount.push(d);
    return d.promise;
  }),
  forgeMyWork: vi.fn(() => {
    const d = deferred<unknown>();
    reads.pages.push(d);
    return d.promise;
  }),
  forgeMyWorkReviews: vi.fn(async (provider: string) => {
    reads.reviews.push(provider);
    return null;
  }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  // Sampled at entry, before any await: the generation when the write starts.
  setBitbucketTokenExpiresAt: vi.fn(async (value: unknown) => {
    reads.expiry.push({ value, generation: myWorkGeneration() });
    if (reads.expiryFails) throw new Error("settings write failed");
  }),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: { recentRepos: [] } }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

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

let seq = 0;
function row(): MyWorkItem {
  seq += 1;
  return {
    number: seq,
    title: `bitbucket item ${seq}`,
    isPullRequest: true,
    isDraft: false,
    repoFullName: `acme/r${seq}`,
    repoOwner: "acme",
    repoName: `r${seq}`,
    host: "bitbucket.org",
    url: `https://bitbucket.org/acme/r${seq}/pull-requests/${seq}`,
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 100 - seq)).toISOString(),
    provider: "bitbucket",
    reviewState: "none",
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

const ACCOUNT_B = { email: "b@example.com", username: "b", displayName: null };

beforeEach(() => {
  seq = 0;
  reads.pages = [];
  reads.setAccount = [];
  reads.clearAccount = [];
  reads.reviews = [];
  reads.expiry = [];
  reads.expiryFails = false;
});
afterEach(() => cleanup());
afterAll(() => expect(unmockedCommands).toEqual([]));

const PATHS = ["C:/one"];

/** One commit of the leg: its generation and the URLs it lists. */
type LegCommit = { generation: number; rows: string[] };

/** The Bitbucket leg, its rows listed by URL, logging every commit. */
function Leg({ log }: { log: LegCommit[] }) {
  const leg = useForgeMyWork("bitbucket", true, PATHS);
  const generation = useSyncExternalStore(
    subscribeMyWorkGeneration,
    myWorkGeneration,
  );
  const commit: LegCommit = {
    generation,
    rows: (leg.data?.items ?? []).map((i) => i.url),
  };
  useEffect(() => {
    log.push(commit);
  });
  return (
    <ul aria-label="leg">
      {leg.data?.items.map((i) => (
        <li key={i.url}>{i.url}</li>
      ))}
    </ul>
  );
}

const legRows = () =>
  within(screen.getByRole("list", { name: "leg" }))
    .queryAllByRole("listitem")
    .map((li) => li.textContent);

async function mountAccounts(client = new QueryClient()) {
  const user = userEvent.setup();
  const log: LegCommit[] = [];
  render(
    <QueryClientProvider client={client}>
      <AccountsSection />
      <Leg log={log} />
    </QueryClientProvider>,
  );
  await flush();
  return { client, user, log };
}

const itemUrls = (data: unknown) =>
  ((data as MyWorkPage | undefined)?.items ?? []).map((i) => i.url);

/** (a): commits under a generation other than `before` listing A's row. */
const crossed = (log: LegCommit[], before: number, onlyA: MyWorkItem) =>
  log.filter((c) => c.generation !== before && c.rows.includes(onlyA.url));

/** Commits under a generation other than `before` that list any row: before
 *  B's page lands, nothing may stand in for it, not even `shared`. */
const shownAfter = (log: LegCommit[], before: number) =>
  log.filter((c) => c.generation !== before && c.rows.length > 0);

/** (d): A's answer landed under the generation the change left behind. */
const landedBehind = (client: QueryClient, before: number) =>
  itemUrls(client.getQueryData(myWorkPageEntryKey("bitbucket", before, PATHS)));

type Mounted = Awaited<ReturnType<typeof mountAccounts>>;

/** Submits a replacement token; the submit waits on the token write. */
async function startSave({ user }: Mounted) {
  await user.click(screen.getByRole("button", { name: "Replace token…" }));
  await user.type(screen.getByLabelText("API token"), "token-of-b");
  await user.click(screen.getByRole("button", { name: "Save token" }));
  await flush();
  expect(reads.setAccount).toHaveLength(1);
  return () => reads.setAccount[0]?.resolve(ACCOUNT_B);
}

/** Confirms a disconnect; it waits on the token removal. */
async function startClear({ user }: Mounted) {
  await user.click(screen.getByRole("button", { name: "Disconnect" }));
  await user.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Disconnect",
    }),
  );
  await flush();
  expect(reads.clearAccount).toHaveLength(1);
  return () => reads.clearAccount[0]?.resolve(undefined);
}

const SHAPES = ["a first load", "a refresh"] as const;
type Shape = (typeof SHAPES)[number];
const OFFSETS = [-3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8];

/** A's rows, the read of A that races the token change, and what it answers. */
async function raceShape(shape: Shape, client: QueryClient) {
  const onlyA = row();
  const shared = row();
  const onlyB = row();
  if (shape === "a refresh") {
    await settle(reads.pages[0], page([shared]));
    act(() => {
      void client.invalidateQueries({ queryKey: MY_WORK_PAGES_KEY });
    });
    await flush();
  }
  const racing = reads.pages[reads.pages.length - 1];
  if (racing === undefined) throw new Error("A's read was never asked for");
  return { onlyA, shared, onlyB, racing, aPage: page([onlyA, shared]) };
}

async function race(
  offset: number,
  fire: () => void,
  racing: Deferred<unknown>,
  aPage: MyWorkPage,
) {
  await act(async () => {
    if (offset >= 0) {
      racing.resolve(aPage);
      for (let i = 0; i < offset; i++) await Promise.resolve();
      fire();
    } else {
      fire();
      for (let i = 0; i < -offset; i++) await Promise.resolve();
      racing.resolve(aPage);
    }
  });
  await flush();
}

describe("a Bitbucket token change racing a read of the previous account", () => {
  const saves = SHAPES.flatMap((shape) =>
    OFFSETS.map((offset) => [shape, offset] as const),
  );

  it.each(saves)("a saved token, %s, offset %i", async (shape, offset) => {
    const mounted = await mountAccounts();
    const r = await raceShape(shape, mounted.client);
    const fire = await startSave(mounted);
    const before = reads.pages.length;
    const g = myWorkGeneration();
    await race(offset, fire, r.racing, r.aPage);
    // (b)
    expect(legRows()).toEqual([]);
    expect(reads.pages).toHaveLength(before + 1);
    expect(myWorkGeneration()).toBe(g + 1);
    // (d)
    expect(landedBehind(mounted.client, g)).toContain(r.onlyA.url);
    // (c): B's page lands, and Bitbucket has no review read.
    const beforeB = mounted.log.length;
    await settle(reads.pages[before], page([r.onlyB]));
    expect(shownAfter(mounted.log.slice(0, beforeB), g)).toEqual([]);
    expect(legRows()).toEqual([r.onlyB.url]);
    expect(reads.reviews).not.toContain("bitbucket");
    // (a)
    expect(crossed(mounted.log, g, r.onlyA)).toEqual([]);
  });

  it.each(SHAPES)(
    "a saved token, %s, saved before A's read lands",
    async (shape) => {
      const mounted = await mountAccounts();
      const r = await raceShape(shape, mounted.client);
      const fire = await startSave(mounted);
      const before = reads.pages.length;
      const g = myWorkGeneration();
      await act(async () => fire());
      await flush();
      await act(async () => r.racing.resolve(r.aPage));
      await flush();
      // (b)
      expect(legRows()).toEqual([]);
      expect(reads.pages).toHaveLength(before + 1);
      expect(myWorkGeneration()).toBe(g + 1);
      // (d)
      expect(landedBehind(mounted.client, g)).toContain(r.onlyA.url);
      // (a)
      expect(crossed(mounted.log, g, r.onlyA)).toEqual([]);
      expect(shownAfter(mounted.log, g)).toEqual([]);
    },
  );

  it.each(SHAPES)("a disconnect, %s, offset 0", async (shape) => {
    const mounted = await mountAccounts();
    const r = await raceShape(shape, mounted.client);
    const fire = await startClear(mounted);
    const before = reads.pages.length;
    const g = myWorkGeneration();
    await race(0, fire, r.racing, r.aPage);
    expect(shownAfter(mounted.log, g)).toEqual([]);
    // (b)
    expect(legRows()).toEqual([]);
    expect(reads.pages).toHaveLength(before + 1);
    expect(myWorkGeneration()).toBe(g + 1);
    // (d)
    expect(landedBehind(mounted.client, g)).toContain(r.onlyA.url);
    // (a)
    expect(crossed(mounted.log, g, r.onlyA)).toEqual([]);
  });
});

describe("what a Bitbucket token change does to the inbox's generation", () => {
  it("a saved token moves it once, also when the expiry write fails", async () => {
    reads.expiryFails = true;
    const mounted = await mountAccounts();
    await settle(reads.pages[0], page([row()]));
    const fire = await startSave(mounted);
    const g = myWorkGeneration();
    await act(async () => fire());
    await flush();
    expect(myWorkGeneration()).toBe(g + 1);
    expect(screen.getByText("settings write failed")).toBeVisible();
  });

  it("a disconnect moves it once, also when the expiry write fails", async () => {
    reads.expiryFails = true;
    const mounted = await mountAccounts();
    await settle(reads.pages[0], page([row()]));
    const fire = await startClear(mounted);
    const g = myWorkGeneration();
    await act(async () => fire());
    await flush();
    expect(myWorkGeneration()).toBe(g + 1);
    expect(reads.expiry).toEqual([{ value: null, generation: g + 1 }]);
  });

  it("a refused token leaves it", async () => {
    const mounted = await mountAccounts();
    await settle(reads.pages[0], page([row()]));
    await startSave(mounted);
    const g = myWorkGeneration();
    await act(async () => reads.setAccount[0]?.reject(new Error("bad token")));
    await flush();
    expect(myWorkGeneration()).toBe(g);
    expect(reads.pages).toHaveLength(1);
  });

  it("a failed disconnect leaves it", async () => {
    const mounted = await mountAccounts();
    await settle(reads.pages[0], page([row()]));
    await startClear(mounted);
    const g = myWorkGeneration();
    await act(async () =>
      reads.clearAccount[0]?.reject(new Error("keychain locked")),
    );
    await flush();
    expect(myWorkGeneration()).toBe(g);
  });
});
