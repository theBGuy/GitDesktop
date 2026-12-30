import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditDatesDialog } from "@/features/history/EditDatesDialog";
import { HistoryPanel } from "@/features/history/HistoryPanel";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  gitFindCommitsByPrefix,
  gitLog,
  gitOpState,
  gitStatus,
} from "@/lib/git/api";
import { HISTORY_PAGE_SIZE } from "@/lib/git/queries";
import type { CommitPrefixMatch, CommitSummary } from "@/lib/git/types";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import { type ListFilters, useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitLog: vi.fn(),
  gitStatus: vi.fn(),
  gitOpState: vi.fn(),
  gitFindCommitsByPrefix: vi.fn(),
}));
// The props the panel gives its Edit dates dialog, in place of the dialog.
let dates: ComponentProps<typeof EditDatesDialog> | null = null;
vi.mock("@/features/history/EditDatesDialog", () => ({
  EditDatesDialog: (props: ComponentProps<typeof EditDatesDialog>) => {
    dates = props;
    return null;
  },
}));
// Both folders have a tab, so the store's own landings save and restore their places.
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/repo-tabs/store")>();
  return {
    ...real,
    tabForPath: (path: string | null) =>
      path === A || path === B
        ? ({ identity: path, path, name: path } as RepoTabEntry)
        : real.tabForPath(path),
  };
});

const A = "C:/repo-a";
const B = "C:/repo-b";
const VIEWPORT = 600;
const ROW = 52;
/** Past the 300 ms Search all waits after typing. */
const DEBOUNCE = 350;
const st = () => useUiStore.getState();

const summary = (hash: string, subject: string): CommitSummary => ({
  hash,
  subject,
  author: "Ada",
  authorEmail: "",
  date: "2026-11-01T10:00:00Z",
  committerDate: "2026-11-01T10:00:00Z",
  tags: [],
  isMerge: false,
});
/** 40 hex chars from non-zero filler. */
const fullHash = (lead: string) => (lead + "9a8b7c6d5e".repeat(4)).slice(0, 40);
const hashOf = (i: number, repo = A) =>
  fullHash((repo === A ? "a" : "b") + String(i).padStart(4, "0"));
/** Three hundred commits, every second one saying "keep". */
const history = (repo: string) =>
  Array.from({ length: 300 }, (_, i) =>
    summary(hashOf(i, repo), `commit ${i} ${i % 2 === 0 ? "keep" : "drop"}`),
  );
const CAFE = summary(fullHash("cafe"), "found by its id");

let log: (repo: string) => CommitSummary[];
let grep: (q: string, repo: string) => Promise<CommitSummary[]>;
let sha: () => Promise<CommitPrefixMatch[]>;

/** A promise and what answers it. */
function deferred<T>() {
  let land: (v: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    land = resolve;
  });
  return { promise, land: (v: T) => land(v) };
}

/** jsdom lays nothing out and has no `Element.scrollTo`: each scroller gets a 600px
 *  viewport over its sizer's height, rows measure what the list estimates, and
 *  `scrollTo` clamps at the end and records each write. `cap` stands for a shorter
 *  end, as while rows still arrive. */
function layoutShims() {
  const range = { cap: Number.POSITIVE_INFINITY };
  const calls: number[] = [];
  const undo: (() => void)[] = [];
  const define = (proto: object, key: string, desc: PropertyDescriptor) => {
    const original = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    undo.push(() => {
      if (original) Object.defineProperty(proto, key, original);
      else Reflect.deleteProperty(proto, key);
    });
  };
  define(Element.prototype, "scrollTo", {
    writable: true,
    value(this: Element, options?: ScrollToOptions) {
      if (typeof options?.top !== "number") return;
      calls.push(options.top);
      const end = this.scrollHeight - this.clientHeight;
      this.scrollTop = Math.max(0, Math.min(options.top, end));
    },
  });
  // What the arrow keys ask of a row that is drawn already.
  define(Element.prototype, "scrollIntoView", { value: () => undefined });
  define(HTMLElement.prototype, "clientHeight", { get: () => VIEWPORT });
  define(HTMLElement.prototype, "clientWidth", { get: () => 300 });
  define(HTMLElement.prototype, "scrollHeight", {
    get(this: HTMLElement) {
      const sizer = this.firstElementChild;
      const full =
        sizer instanceof HTMLElement
          ? Number.parseFloat(sizer.style.height)
          : 0;
      return Math.max(VIEWPORT, Math.min(full || 0, range.cap + VIEWPORT));
    },
  });
  define(HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      return this.hasAttribute("data-index") ? ROW : 0;
    },
  });
  return {
    calls,
    range,
    restore: () => {
      for (const u of undo.reverse()) u();
    },
  };
}
let shims: ReturnType<typeof layoutShims>;

/** Delivers a resize to every observer watching the resized element. */
function stubResizeObserver() {
  const observers: { cb: (e: unknown[]) => void; targets: Set<Element> }[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly o: (typeof observers)[number];
      constructor(cb: (e: unknown[]) => void) {
        this.o = { cb, targets: new Set() };
        observers.push(this.o);
      }
      observe(target: Element) {
        this.o.targets.add(target);
      }
      unobserve(target: Element) {
        this.o.targets.delete(target);
      }
      disconnect() {
        this.o.targets.clear();
      }
    },
  );
  return (target: Element) =>
    act(() => {
      for (const o of observers) if (o.targets.has(target)) o.cb([]);
    });
}

beforeEach(() => {
  shims = layoutShims();
  __resetListScrollForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo", repoPath: A, repoTab: "history" });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitStatus).mockResolvedValue({
    branch: null,
    entries: [],
  } as never);
  vi.mocked(gitOpState).mockResolvedValue({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  });
  log = history;
  grep = async (q, repo) => history(repo).filter((c) => c.subject.includes(q));
  sha = async () => [];
  vi.mocked(gitLog).mockImplementation(async (repo, limit, skip, q) =>
    (q ? await grep(q, repo) : log(repo)).slice(skip, skip + limit),
  );
  vi.mocked(gitFindCommitsByPrefix).mockImplementation(() => sha());
});
afterEach(() => {
  // Unmounted first, so no mounted panel renders the store's reset.
  cleanup();
  vi.unstubAllGlobals();
  __resetRepoPlacesForTests();
  __resetListScrollForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
  shims.restore();
});

/** The panel as RepositoryView mounts it: under the live path, in its tab. */
function Live() {
  const repo = useUiStore((s) => s.repoPath) ?? "";
  const shown = useUiStore((s) => s.repoTab === "history");
  return (
    <TabPanel active={shown}>
      <HistoryPanel repoPath={repo} />
    </TabPanel>
  );
}
async function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(DEFAULT_SETTINGS));
  render(
    <QueryClientProvider client={client}>
      <Live />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(box().disabled).toBe(false));
  return client;
}

const box = () =>
  screen.getByPlaceholderText<HTMLInputElement>(
    "Filter loaded commits, or search all history",
  );
function port(): HTMLElement {
  const el = document.querySelector<HTMLElement>(
    '[data-slot="context-menu-trigger"]',
  );
  if (!el) throw new Error("no commit scroller");
  return el;
}
const row = (hash: string) =>
  port().querySelector<HTMLElement>(`[data-hash="${hash}"]`);
const rowsDrawn = (repo = A) =>
  waitFor(() =>
    expect(
      port().querySelector(`[data-hash^="${repo === A ? "a" : "b"}"]`),
    ).not.toBeNull(),
  );
const noRows = () => expect(port().querySelector("[data-hash]")).toBeNull();
const rowCount = (n: number) =>
  expect(port().firstElementChild).toHaveStyle({ height: `${n * ROW}px` });
const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
/** Lets every scroll command in flight settle, sending the event a browser would. */
async function rest() {
  for (let i = 0; i < 4; i++) {
    act(() => {
      fireEvent.scroll(port());
    });
    await wait(20);
  }
}
function userScroll(top: number) {
  port().scrollTop = top;
  act(() => {
    fireEvent.scroll(port());
  });
  expect(st().listScroll.history).toBe(top);
}
/** What a browser does to a scroller whose rows went: clamps it, and says so. */
function clampEmptied() {
  noRows();
  port().scrollTop = 0;
  act(() => {
    fireEvent.scroll(port());
  });
}
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const press = (name: RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));
const searchAll = () => press(/^Search all history/);
/** Sets the store's commit as a restored place does: no pick, and no reveal armed. */
const select = (hash: string) =>
  act(() =>
    useUiStore.setState({ selectedCommitHash: hash, commitPicks: null }),
  );
function clickRow(hash: string) {
  const el = row(hash);
  if (!el) throw new Error(`${hash} is not drawn`);
  fireEvent.click(el);
}
/** Adds a commit to the picked ones, or drops it: a click with Ctrl held. */
async function addPick(hash: string) {
  const el = row(hash);
  if (!el) throw new Error(`${hash} is not drawn`);
  const user = userEvent.setup();
  await user.keyboard("{Control>}");
  await user.click(el);
  await user.keyboard("{/Control}");
}
const seed = (listFilters: Partial<ListFilters>, offset: number) =>
  useUiStore.setState((s) => ({
    listFilters: { ...s.listFilters, ...listFilters },
    listScroll: { history: offset },
  }));

/** The rows drawn, the list scrolled to `top` by the user, nothing in flight. */
async function scrolledTo(top: number, selected?: string) {
  const client = await renderPanel();
  await rowsDrawn();
  if (selected !== undefined) select(selected);
  await rest();
  userScroll(top);
  await rest();
  expect(port().scrollTop).toBe(top);
  shims.calls.length = 0;
  return client;
}

function expectAt(top: number) {
  expect(port().scrollTop).toBe(top);
  expect(st().listScroll.history).toBe(top);
}
/** The row is drawn wholly inside the viewport, off the top, and stored. */
async function expectInView(hash: string) {
  const top = port().scrollTop;
  expect(top).toBeGreaterThan(0);
  await rest();
  expectAt(top);
  const el = row(hash);
  if (!el) throw new Error(`${hash} is not drawn`);
  const start = Number(/translateY\((\d+)px\)/.exec(el.style.transform)?.[1]);
  expect(start).toBeGreaterThanOrEqual(top);
  expect(start + ROW).toBeLessThanOrEqual(top + VIEWPORT);
}
/** Nothing moved the list: every write recorded repeats the offset it was at. */
async function expectUnmoved(top: number) {
  await rest();
  expect(shims.calls.filter((c) => c !== top)).toEqual([]);
  expectAt(top);
}
/** The offset that puts the row at `index` at the foot of the viewport. */
const footOf = (index: number) => (index + 1) * ROW - VIEWPORT;

describe("filtering the loaded commits", () => {
  it("shows the top with no commit selected", async () => {
    await scrolledTo(6000);
    type("keep");
    expectAt(0);
    await rest();
    expectAt(0);
  });

  it("keeps a selected commit that still matches in view", async () => {
    await scrolledTo(300, hashOf(150));
    type("keep");
    await expectInView(hashOf(150));
    expect(port().scrollTop).toBe(footOf(75));
  });

  it("keeps the first highlighted commit in view after another was picked and dropped", async () => {
    await scrolledTo(300);
    clickRow(hashOf(10));
    await addPick(hashOf(14));
    await addPick(hashOf(12));
    await addPick(hashOf(12));
    // The diff still shows the dropped commit.
    expect(st().selectedCommitHash).toBe(hashOf(12));
    expect(row(hashOf(10))).toHaveClass("bg-accent");
    expect(row(hashOf(12))).not.toHaveClass("bg-accent");
    await rest();
    userScroll(6000);
    await rest();
    type("keep");
    await rest();
    // Of the filtered rows, commit 10 is the 6th and commit 12 the 7th.
    expectAt(5 * ROW);
    expect(row(hashOf(10))).toHaveClass("bg-accent");
  });

  it("shows a picked commit the filter keeps when it hides the last one picked", async () => {
    await scrolledTo(300);
    clickRow(hashOf(10));
    await addPick(hashOf(13));
    await rest();
    userScroll(6000);
    await rest();
    type("keep");
    await rest();
    expectAt(5 * ROW);
    expect(row(hashOf(10))).toHaveClass("bg-accent");
  });

  it("shows the top when it hides the selected commit", async () => {
    await scrolledTo(6000, hashOf(151));
    type("keep");
    expectAt(0);
    await rest();
    expectAt(0);
  });

  it("keeps the selected commit in view when the box is cleared", async () => {
    await scrolledTo(300, hashOf(150));
    type("keep");
    await rest();
    userScroll(40);
    await rest();
    type("");
    await expectInView(hashOf(150));
    expect(port().scrollTop).toBe(footOf(150));
  });

  it("moves nothing for a space or a change of letter case", async () => {
    await scrolledTo(300, hashOf(150));
    type("keep");
    await rest();
    userScroll(1000);
    await rest();
    shims.calls.length = 0;
    type("keep ");
    await expectUnmoved(1000);
    type("KEEP ");
    await expectUnmoved(1000);
  });
});

describe("a commit set from outside the panel", () => {
  const highlighted = (i: number) =>
    row(hashOf(i))?.classList.contains("bg-accent");
  const open = (i: number) => act(() => st().openCommit(hashOf(i)));

  it("is highlighted in place of a commit clicked before, and a filter goes to it", async () => {
    await scrolledTo(300);
    clickRow(hashOf(10));
    open(150);
    await rest();
    expect(highlighted(150)).toBe(true);
    userScroll(300);
    await rest();
    expect(highlighted(10)).toBe(false);
    type("keep");
    await expectInView(hashOf(150));
    expect(port().scrollTop).toBe(footOf(75));
  });

  it("is highlighted when it was picked and dropped before", async () => {
    await scrolledTo(300);
    clickRow(hashOf(10));
    await addPick(hashOf(14));
    await addPick(hashOf(12));
    await addPick(hashOf(12));
    expect(st().selectedCommitHash).toBe(hashOf(12));
    expect(highlighted(12)).toBe(false);
    open(12);
    await rest();
    expect(highlighted(12)).toBe(true);
    expect(highlighted(10)).toBe(false);
  });

  it("takes the highlight alone when it is one of several picks", async () => {
    await scrolledTo(300);
    clickRow(hashOf(10));
    await addPick(hashOf(12));
    open(10);
    await rest();
    expect([highlighted(10), highlighted(12)]).toEqual([true, false]);
  });

  it("isn't what a commit dropped from the picks is: the others stay", async () => {
    await scrolledTo(300);
    clickRow(hashOf(10));
    await addPick(hashOf(12));
    await addPick(hashOf(14));
    await addPick(hashOf(12));
    expect(st().selectedCommitHash).toBe(hashOf(12));
    expect([10, 12, 14].map(highlighted)).toEqual([true, false, true]);
  });

  it("is the one Back and Forward land on", async () => {
    await scrolledTo(300);
    clickRow(hashOf(10));
    open(14);
    await rest();
    clickRow(hashOf(16));
    act(() => st().goBack());
    await rest();
    expect(st().selectedCommitHash).toBe(hashOf(10));
    expect([10, 14, 16].map(highlighted)).toEqual([true, false, false]);
    act(() => st().goForward());
    await rest();
    expect(st().selectedCommitHash).toBe(hashOf(16));
    expect([10, 14, 16].map(highlighted)).toEqual([false, false, true]);
  });
});

describe("a rewrite that moves the selected commit to a new id", () => {
  const NEW = fullHash("d00d");
  /** Rewrites commit `i` as Edit dates in the panel does, then reads the log again. */
  async function rewrite(client: QueryClient, i: number) {
    log = (repo) =>
      history(repo).map((c, at) => (at === i ? { ...c, hash: NEW } : c));
    act(() => {
      st().landSelectedCommit(NEW);
      dates?.onDatesChanged?.(hashOf(i), NEW, true);
    });
    await act(() => client.refetchQueries());
    await rest();
  }

  it("keeps the row highlighted", async () => {
    const client = await scrolledTo(300);
    clickRow(hashOf(10));
    await rewrite(client, 10);
    expect(row(NEW)).toHaveClass("bg-accent");
  });

  it("leaves another commit's highlight where it is", async () => {
    const client = await scrolledTo(300);
    clickRow(hashOf(10));
    await addPick(hashOf(14));
    await addPick(hashOf(12));
    await addPick(hashOf(12));
    await rewrite(client, 12);
    expect(row(hashOf(10))).toHaveClass("bg-accent");
    expect(row(NEW)).not.toHaveClass("bg-accent");
  });
});

describe("a filter nothing matches", () => {
  it.each([
    ["the same filter as before", "keep"],
    ["no filter", ""],
    ["another filter that matches", "drop"],
  ])("then %s stores where the list is", async (_, next) => {
    await scrolledTo(6000);
    type("keep");
    await rest();
    userScroll(2000);
    await rest();
    type("zzz");
    clampEmptied();
    // The top is stored ahead of the rows, so leaving here never brings 2000 back.
    expect(st().listScroll.history).toBe(0);
    type(next);
    await rowsDrawn();
    expectAt(0);
    await rest();
    expectAt(0);
  });

  it("then the same filter stores the selected commit's offset", async () => {
    await scrolledTo(300, hashOf(150));
    type("zzz");
    clampEmptied();
    type("");
    await rowsDrawn();
    expectAt(footOf(150));
    await expectInView(hashOf(150));
  });

  it("then no filter shows the highlighted commit, not one picked and dropped", async () => {
    await scrolledTo(footOf(150));
    clickRow(hashOf(150));
    await addPick(hashOf(151));
    await rest();
    userScroll(0);
    await rest();
    await addPick(hashOf(5));
    await addPick(hashOf(5));
    expect(st().selectedCommitHash).toBe(hashOf(5));
    expect(row(hashOf(5))).not.toHaveClass("bg-accent");
    type("zzz");
    clampEmptied();
    type("");
    await rowsDrawn();
    await expectInView(hashOf(150));
    expect(row(hashOf(150))).toHaveClass("bg-accent");
  });

  it("ends a restore that was still pending when the rows went", async () => {
    const resize = stubResizeObserver();
    shims.range.cap = 400;
    seed({ historySearch: "keep" }, 3000);
    await renderPanel();
    await rowsDrawn();
    expect(port().scrollTop).toBe(400);
    expect(st().listScroll.history).toBe(3000);
    type("zzz");
    clampEmptied();
    shims.range.cap = Number.POSITIVE_INFINITY;
    shims.calls.length = 0;
    type("keep");
    await rowsDrawn();
    resize(port());
    await rest();
    expect(shims.calls).not.toContain(3000);
    expectAt(0);
  });
});

describe("Search all history", () => {
  it("shows the top when its results were read before", async () => {
    await scrolledTo(0);
    type("keep");
    searchAll();
    await waitFor(() => rowCount(150));
    press(/^Back to recent history/);
    rowCount(100);
    await rest();
    userScroll(4000);
    await rest();
    searchAll();
    // The cached results are drawn in the press's own commit.
    rowCount(150);
    expectAt(0);
    await rest();
    expectAt(0);
  });

  it("waits for both arms, then brings the selected commit into view", async () => {
    await scrolledTo(0, hashOf(150));
    type("keep");
    searchAll();
    await waitFor(() => rowCount(150));
    await rest();
    userScroll(300);
    const ids = deferred<CommitPrefixMatch[]>();
    const messages = deferred<CommitSummary[]>();
    sha = () => ids.promise;
    grep = () => messages.promise;
    type("cafe");
    await wait(DEBOUNCE);
    clampEmptied();
    await act(async () => ids.land([{ commit: CAFE, onBranch: true }]));
    await waitFor(() => rowCount(1));
    expect(port().scrollTop).toBe(0);
    // The move is still owed: the new query stored the top, and not where it was left.
    expect(st().listScroll.history).toBe(0);
    await act(async () => messages.land(history(A)));
    await waitFor(() => rowCount(HISTORY_PAGE_SIZE + 1));
    // The hit found by its id leads, so every other row sits one lower.
    await expectInView(hashOf(150));
    expect(port().scrollTop).toBe(footOf(151));
  });

  it("moves nothing for letters typed and deleted before it asks, then once for a new query", async () => {
    await scrolledTo(0);
    type("drop");
    searchAll();
    await waitFor(() => rowCount(150));
    type("keep");
    await wait(DEBOUNCE);
    await waitFor(() => expect(row(hashOf(0))).not.toBeNull());
    await rest();
    userScroll(4000);
    await rest();
    shims.calls.length = 0;
    type("keepx");
    type("keep");
    await wait(DEBOUNCE);
    await expectUnmoved(4000);

    // Its results are cached, so the rows swap when the query settles. Checked with no
    // wait, since any would race the debounce.
    shims.calls.length = 0;
    type("drop");
    expect(shims.calls).toEqual([]);
    expect(port().scrollTop).toBe(4000);
    // Left now, a return opens at the top of what was typed.
    expect(st().listScroll.history).toBe(0);
    await wait(DEBOUNCE);
    expectAt(0);
    expect(shims.calls).toEqual([0]);
    await rest();
    expect(row(hashOf(1))).not.toBeNull();
    expectAt(0);
  });

  /** Search all's results for `q` drawn, as git finds them: whatever the case of A to
   *  Z, and here not of É, as in some builds. */
  async function searched(q: string, selected?: string) {
    grep = async (asked, repo) => {
      const word = asked === "École" ? "drop" : "keep";
      return history(repo).filter((c) => c.subject.includes(word));
    };
    await scrolledTo(0, selected);
    type(q);
    searchAll();
    await waitFor(() => rowCount(150));
    await rest();
  }
  const searches = () =>
    vi.mocked(gitLog).mock.calls.filter((call) => call[3]).length;

  it("moves nothing between two letter cases it was typed in before", async () => {
    await searched("keep");
    type("KEEP");
    await wait(DEBOUNCE);
    await waitFor(() => rowCount(150));
    await rest();
    userScroll(4000);
    await rest();
    shims.calls.length = 0;
    type("keep");
    await wait(DEBOUNCE);
    await expectUnmoved(4000);
  });

  it("reads nothing again for another letter case, and keeps the list where it is", async () => {
    await searched("keep", hashOf(150));
    // Commit 150 is the 76th result, in view a little above the foot.
    userScroll(footOf(75) + 100);
    await rest();
    shims.calls.length = 0;
    const before = searches();
    type("KEEP");
    await wait(DEBOUNCE);
    expect(searches()).toBe(before);
    await expectUnmoved(footOf(75) + 100);
    await expectInView(hashOf(150));
  });

  it("goes by the filter rule for an accented letter's other case, which may find others", async () => {
    await searched("école", hashOf(150));
    type("École");
    await wait(DEBOUNCE);
    await waitFor(() => expect(row(hashOf(1))).not.toBeNull());
    await rest();
    userScroll(4000);
    await rest();
    type("école");
    await wait(DEBOUNCE);
    await expectInView(hashOf(150));
    // The 76th result, which was above the box.
    expect(port().scrollTop).toBe(75 * ROW);
  });

  const leaveAndReturn = async () => {
    act(() => {
      st().openRepo({ root: B, name: B });
      st().setRepoTab("history");
    });
    await rowsDrawn(B);
    act(() => {
      st().openRepo({ root: A, name: A });
      st().setRepoTab("history");
    });
    await rowsDrawn(A);
    await rest();
  };

  it.each([
    ["with no scroll in between", false],
    ["with a scroll in between", true],
  ])(
    "left before it asks for new text, %s, opens at the top",
    async (_, scrolls) => {
      await searched("keep");
      userScroll(4000);
      await rest();
      type("École");
      if (scrolls) {
        port().scrollTop = 4100;
        fireEvent.scroll(port());
      }
      await leaveAndReturn();
      expect(st().listFilters.historySearch).toBe("École");
      expectAt(0);
    },
  );

  it("left before it asks, with the text as it was again, opens where it was", async () => {
    await searched("keep");
    userScroll(4000);
    await rest();
    type("keepx");
    expect(st().listScroll.history).toBe(0);
    type("keep ");
    expect(st().listScroll.history).toBe(4000);
    await leaveAndReturn();
    expectAt(4000);
  });

  it("holds nothing for another letter case", async () => {
    await searched("keep");
    userScroll(4000);
    await rest();
    type("KEEP");
    expect(st().listScroll.history).toBe(4000);
  });

  it("opens by the filter rule when edited while a return's query is still reading", async () => {
    seed({ historySearch: "slow", historySearchAll: true }, 3000);
    const answer = grep;
    grep = (q, repo) =>
      q === "slow" ? new Promise(() => undefined) : answer(q, repo);
    await renderPanel();
    noRows();
    type("keep");
    await wait(DEBOUNCE);
    await rowsDrawn();
    expect(shims.calls).not.toContain(3000);
    expectAt(0);
    await rest();
    expectAt(0);
  });
});

describe("with the filter unchanged", () => {
  it("an arrow key past the foot brings the commit it selects into view", async () => {
    await scrolledTo(footOf(20));
    clickRow(hashOf(20));
    row(hashOf(20))?.focus();
    await rest();
    expectAt(footOf(20));
    fireEvent.keyDown(document.activeElement ?? port(), { key: "ArrowDown" });
    await rest();
    expect(st().selectedCommitHash).toBe(hashOf(21));
    expectAt(footOf(21));
    expect(row(hashOf(21))).toHaveFocus();
  });

  /** "keep" typed, commit 140 selected off screen, the list at 1000. */
  async function filteredAt1000() {
    const client = await scrolledTo(300, hashOf(140));
    type("keep");
    await rest();
    userScroll(1000);
    await rest();
    shims.calls.length = 0;
    return client;
  }

  describe("a far commit taken out of the picks, with one left", () => {
    beforeEach(async () => {
      await scrolledTo(0);
      clickRow(hashOf(1));
      await rest();
      userScroll(5200);
      await rest();
      await addPick(hashOf(102));
      await rest();
      shims.calls.length = 0;
      await addPick(hashOf(102));
      expect(st().selectedCommitHash).toBe(hashOf(1));
      expect(st().commitPicks?.hashes).toEqual([hashOf(1)]);
    });
    const arrow = (key: "ArrowDown" | "ArrowUp", shiftKey = false) =>
      fireEvent.keyDown(document.activeElement ?? port(), { key, shiftKey });

    it("moves neither the list nor focus to the one left", async () => {
      await expectUnmoved(5200);
      expect(row(hashOf(102))).toHaveFocus();
    });

    it.each([
      ["ArrowDown", 103],
      ["ArrowUp", 101],
    ] as const)("%s goes on from the clicked row", async (key, to) => {
      arrow(key);
      expect(st().selectedCommitHash).toBe(hashOf(to));
      expect(st().commitPicks?.hashes).toEqual([hashOf(to)]);
      await rest();
      expect(row(hashOf(to))).toHaveFocus();
      // Row 101 is just above the viewport.
      expectAt(Math.min(5200, to * ROW));
    });

    it("a Shift+arrow picks the clicked row and its neighbor", () => {
      arrow("ArrowDown", true);
      expect(st().commitPicks?.hashes).toEqual([hashOf(102), hashOf(103)]);
      expect(st().selectedCommitHash).toBe(hashOf(103));
    });

    it("an arrow starts from the one left once a filter hides the clicked row", async () => {
      type("drop");
      await rest();
      expect(row(hashOf(102))).toBeNull();
      const top = row(hashOf(1));
      if (!top) throw new Error("commit 1 is not drawn");
      fireEvent.keyDown(top, { key: "ArrowDown" });
      expect(st().selectedCommitHash).toBe(hashOf(3));
    });

    it("an arrow over search results starts from the one left", async () => {
      grep = async (_, repo) => [1, 102, 103].map((i) => history(repo)[i]);
      type("commit");
      searchAll();
      await waitFor(() => rowCount(3));
      fireEvent.keyDown(row(hashOf(1)) ?? port(), { key: "ArrowDown" });
      expect(st().selectedCommitHash).toBe(hashOf(102));
    });
  });

  it("a refresh that adds a commit on top moves nothing", async () => {
    // Short of a full page, so the refresh also loads one commit more.
    log = (repo) => history(repo).slice(0, 150);
    const client = await filteredAt1000();
    log = (repo) => [
      summary(hashOf(999), "new keep"),
      ...history(repo).slice(0, 150),
    ];
    await act(() => client.refetchQueries());
    await waitFor(() => rowCount(76));
    await expectUnmoved(1000);
  });

  it("Load more moves nothing", async () => {
    await filteredAt1000();
    press(/^Load more \(200 loaded\)/);
    await waitFor(() => rowCount(150));
    await expectUnmoved(1000);
  });

  it("hiding and showing the tab moves nothing", async () => {
    await filteredAt1000();
    act(() => st().setRepoTab("changes"));
    await wait(20);
    act(() => st().setRepoTab("history"));
    await expectUnmoved(1000);
  });
});

describe("a repository's own offset", () => {
  // A repository opened for the first time lands on Changes.
  const openRepo = (root: string) =>
    act(() => {
      st().openRepo({ root, name: root });
      st().setRepoTab("history");
    });
  /** A left at 2000 under "keep" and B at 1500 under "drop", B on screen. */
  async function bothFiltered() {
    await scrolledTo(6000);
    type("keep");
    await rest();
    userScroll(2000);
    openRepo(B);
    await rowsDrawn(B);
    type("drop");
    await rest();
    userScroll(1500);
  }

  it("is restored on each landing, whatever the other's filter", async () => {
    await bothFiltered();
    openRepo(A);
    await rowsDrawn(A);
    await rest();
    expectAt(2000);
    openRepo(B);
    await rowsDrawn(B);
    await rest();
    expectAt(1500);
  });

  it("is restored on a landing from a filter that matches nothing", async () => {
    await bothFiltered();
    openRepo(A);
    await rowsDrawn(A);
    await rest();
    type("zzz");
    clampEmptied();
    openRepo(B);
    await rowsDrawn(B);
    await rest();
    expectAt(1500);
  });

  it("is the top after leaving while a Search all was still reading", async () => {
    const cafe = (repo: string) =>
      history(repo).map((c) => ({
        ...c,
        subject: c.subject.replace("keep", "cafe"),
      }));
    log = cafe;
    await scrolledTo(6000);
    type("cafe");
    await rest();
    userScroll(2000);
    const ids = deferred<CommitPrefixMatch[]>();
    const messages = deferred<CommitSummary[]>();
    sha = () => ids.promise;
    grep = () => messages.promise;
    searchAll();
    await waitFor(() => expect(gitFindCommitsByPrefix).toHaveBeenCalled());
    openRepo(B);
    await rowsDrawn(B);
    await act(async () => {
      ids.land([{ commit: CAFE, onBranch: true }]);
      messages.land(cafe(A));
    });
    openRepo(A);
    await rowsDrawn(A);
    rowCount(HISTORY_PAGE_SIZE + 1);
    await rest();
    expectAt(0);
  });

  it.each([undefined, 30])(
    "gives way for good to a filter typed while its restore is pending, selected %s",
    async (selected) => {
      const resize = stubResizeObserver();
      shims.range.cap = 400;
      seed({}, 3000);
      if (selected !== undefined) select(hashOf(selected));
      await renderPanel();
      await rowsDrawn();
      expect(port().scrollTop).toBe(400);
      expect(st().listScroll.history).toBe(3000);
      type("keep");
      const landed = selected === undefined ? 0 : footOf(15);
      expectAt(landed);
      await rest();
      shims.range.cap = Number.POSITIVE_INFINITY;
      shims.calls.length = 0;
      resize(port());
      resize(port().firstElementChild as Element);
      await rest();
      expect(shims.calls).not.toContain(3000);
      expectAt(landed);
    },
  );
});

describe("an explicit commit open in the same update as a filter change", () => {
  const openUnder = (filter: string, hash: string) =>
    act(() => {
      st().setListFilter(A, "historySearch", filter);
      st().openCommit(hash);
    });

  it("brings the opened commit into view and leaves it there", async () => {
    const client = await scrolledTo(300);
    openUnder("keep", hashOf(150));
    await expectInView(hashOf(150));
    expect(st().pendingCommitReveal).toBeNull();
    const top = port().scrollTop;
    shims.calls.length = 0;
    await act(() => client.refetchQueries());
    await expectUnmoved(top);
  });

  it("shows the top when the new filter hides the opened commit", async () => {
    await scrolledTo(6000);
    openUnder("keep", hashOf(151));
    expectAt(0);
    await rest();
    expectAt(0);
    expect(st().pendingCommitReveal).toBeNull();
  });
});
