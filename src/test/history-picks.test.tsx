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
import { HistoryPanel } from "@/features/history/HistoryPanel";
import type { SquashDialog } from "@/features/history/RewriteDialogs";
import { TabPanel } from "@/features/repository/TabPanel";
import { copyText } from "@/lib/clipboard";
import {
  gitCommitDetails,
  gitFindCommitsByPrefix,
  gitLog,
  gitOpState,
  gitStatus,
  gitUndoCommit,
  gitUnpushedMessages,
} from "@/lib/git/api";
import type { CommitPrefixMatch, CommitSummary } from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/clipboard")>()),
  copyText: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitLog: vi.fn(),
  gitStatus: vi.fn(),
  gitOpState: vi.fn(),
  gitFindCommitsByPrefix: vi.fn(),
  gitCommitDetails: vi.fn(),
  gitCommitFiles: vi.fn(async () => []),
  gitUndoCommit: vi.fn(),
  gitUnpushedMessages: vi.fn(),
}));
// The props the panel gives its squash dialog, in place of the dialog.
let squash: ComponentProps<typeof SquashDialog> | null = null;
vi.mock("@/features/history/RewriteDialogs", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/history/RewriteDialogs")
  >()),
  SquashDialog: (props: ComponentProps<typeof SquashDialog>) => {
    squash = props;
    return null;
  },
}));

const A = "C:/repo-a";
const B = "C:/repo-b";
const ROW = 52;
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
const hashOf = (i: number, repo = A) =>
  (
    (repo === A ? "a" : "b") +
    String(i).padStart(4, "0") +
    "9a8b7c6d5e".repeat(4)
  ).slice(0, 40);
const hashes = (...at: number[]) => at.map((i) => hashOf(i));
/** Three hundred commits, a page and a half, every second one saying "keep". */
const history = (repo: string) =>
  Array.from({ length: 300 }, (_, i) =>
    summary(hashOf(i, repo), `commit ${i} ${i % 2 === 0 ? "keep" : "drop"}`),
  );

let log: (repo: string) => CommitSummary[];
let sha: () => Promise<CommitPrefixMatch[]>;

/** jsdom lays nothing out: a 600px viewport draws the first rows of the list. */
function layoutShims() {
  const undo: (() => void)[] = [];
  const define = (proto: object, key: string, desc: PropertyDescriptor) => {
    const original = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    undo.push(() => {
      if (original) Object.defineProperty(proto, key, original);
      else Reflect.deleteProperty(proto, key);
    });
  };
  define(Element.prototype, "scrollTo", { value: () => undefined });
  define(Element.prototype, "scrollIntoView", { value: () => undefined });
  define(HTMLElement.prototype, "clientHeight", { get: () => 600 });
  define(HTMLElement.prototype, "clientWidth", { get: () => 300 });
  define(HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      return this.hasAttribute("data-index") ? ROW : 0;
    },
  });
  return () => {
    for (const u of undo.reverse()) u();
  };
}
let restoreLayout: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  restoreLayout = layoutShims();
  squash = null;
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
  sha = async () => [];
  vi.mocked(gitLog).mockImplementation(async (repo, limit, skip, q) =>
    (q ? history(repo).filter((c) => c.subject.includes(q)) : log(repo)).slice(
      skip,
      skip + limit,
    ),
  );
  vi.mocked(gitFindCommitsByPrefix).mockImplementation(() => sha());
});
afterEach(() => {
  // Unmounted first, so no mounted panel renders the store's reset.
  cleanup();
  __resetRepoPlacesForTests();
  __resetListScrollForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
  restoreLayout();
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
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <Live />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(row(0)).not.toBeNull());
  return { client, unmount };
}
const rowEl = (hash: string) =>
  document.querySelector<HTMLElement>(`[data-hash="${hash}"]`);
const row = (i: number) => rowEl(hashOf(i));
function drawn(i: number) {
  const el = row(i);
  if (!el) throw new Error(`commit ${i} is not drawn`);
  return el;
}
const click = (i: number) => fireEvent.click(drawn(i));
/** A click with Ctrl (or Cmd) held: adds the commit to the picks, or drops it. */
async function toggle(i: number, key: "Control" | "Meta" = "Control") {
  const user = userEvent.setup();
  await user.keyboard(`{${key}>}`);
  await user.click(drawn(i));
  await user.keyboard(`{/${key}}`);
}
const shift = (i: number) => fireEvent.click(drawn(i), { shiftKey: true });
/** An arrow press in the list, which moves from the store's commit. */
const arrow = (key: "ArrowUp" | "ArrowDown", shiftKey = false) => {
  const from = document.querySelector("[data-hash]");
  if (!from) throw new Error("no rows");
  fireEvent.keyDown(from, { key, shiftKey });
};
const marked = () =>
  [...document.querySelectorAll("[data-hash].bg-accent")].map((e) =>
    e.getAttribute("data-hash"),
  );
const box = () =>
  screen.getByPlaceholderText("Filter loaded commits, or search all history");
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const press = (name: RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));

/** The stored picks are commits `at`, the pane shows `shown`, the anchor is `anchor`. */
function expectPicks(
  at: number[],
  anchor: number | null,
  shown: number,
  unbroken = true,
) {
  expect(st().commitPicks).toEqual({
    hashes: hashes(...at),
    anchor: anchor === null ? null : hashOf(anchor),
    unbroken,
  });
  expect(st().selectedCommitHash).toBe(hashOf(shown));
}

describe("what a gesture stores", () => {
  it("a click and an arrow pick one commit", async () => {
    await renderPanel();
    click(5);
    expectPicks([5], 5, 5);
    arrow("ArrowDown");
    expectPicks([6], 6, 6);
    expect(marked()).toEqual(hashes(6));
  });

  it("Shift+click ranges down and up from the anchor", async () => {
    await renderPanel();
    click(5);
    shift(8);
    expectPicks([5, 6, 7, 8], 5, 8);
    shift(3);
    expectPicks([3, 4, 5], 5, 3);
    expect(marked()).toEqual(hashes(3, 4, 5));
  });

  it("Shift+arrow ranges both ways, and stops at the list's ends", async () => {
    log = (repo) => history(repo).slice(0, 4);
    await renderPanel();
    click(2);
    arrow("ArrowDown", true);
    expectPicks([2, 3], 2, 3);
    arrow("ArrowDown", true);
    expectPicks([2, 3], 2, 3);
    arrow("ArrowUp", true);
    expectPicks([2], 2, 2);
    arrow("ArrowUp", true);
    arrow("ArrowUp", true);
    expectPicks([0, 1, 2], 2, 0);
    arrow("ArrowUp", true);
    expectPicks([0, 1, 2], 2, 0);
  });

  it.each([
    ["Ctrl", "Control"],
    ["Cmd", "Meta"],
  ] as const)(
    "%s+click toggles, and the last one off leaves the anchor",
    async (_, key) => {
      await renderPanel();
      click(5);
      await toggle(6, key);
      expectPicks([5, 6], 6, 6);
      await toggle(5, key);
      expectPicks([6], 5, 5);
      expect(marked()).toEqual(hashes(6));
      await toggle(6, key);
      expectPicks([], 6, 6);
      // With no pick the list falls back to the store's commit.
      expect(marked()).toEqual(hashes(6));
    },
  );

  it("a right-click keeps the picks it lands in, and takes the place of the others", async () => {
    await renderPanel();
    click(5);
    shift(7);
    const picks = st().commitPicks;
    fireEvent.contextMenu(drawn(6));
    expect(st().commitPicks).toBe(picks);
    fireEvent.contextMenu(drawn(9));
    expectPicks([9], 9, 9);
  });

  it("keeps the log's order whatever order the clicks came in", async () => {
    await renderPanel();
    click(12);
    await toggle(4);
    await toggle(8);
    expectPicks([4, 8, 12], 8, 8, false);
  });

  it("grows one range from a commit opened from outside", async () => {
    await renderPanel();
    act(() => st().openCommit(hashOf(6)));
    shift(8);
    expectPicks([6, 7, 8], 6, 8);
    shift(10);
    expectPicks([6, 7, 8, 9, 10], 6, 10);
  });

  it("a Ctrl+click after an outside open picks the clicked commit alone", async () => {
    await renderPanel();
    act(() => st().openCommit(hashOf(6)));
    await toggle(8);
    expectPicks([8], 8, 8);
  });
});

describe("whether the picks are unbroken", () => {
  it("is true for neighbors and false over a row left out", async () => {
    await renderPanel();
    click(2);
    await toggle(3);
    expectPicks([2, 3], 3, 3, true);
    await toggle(5);
    expectPicks([2, 3, 5], 5, 5, false);
    await toggle(4);
    expectPicks([2, 3, 4, 5], 4, 4, true);
  });

  it("is true when a filter hides the rows between, and stays so once it is cleared", async () => {
    await renderPanel();
    type("keep");
    click(2);
    await toggle(4);
    expectPicks([2, 4], 4, 4, true);
    const picks = st().commitPicks;
    type("");
    expect(row(3)).not.toBeNull();
    expect(st().commitPicks).toBe(picks);
  });

  it("is true when the filter hides a pick, with no shown row left out", async () => {
    await renderPanel();
    click(2);
    shift(3);
    type("keep");
    expect(row(3)).toBeNull();
    await toggle(4);
    expectPicks([2, 3, 4], 4, 4, true);
  });
});

/** Search all history for `text`, its rows drawn. */
async function searchFor(text: string, first: number) {
  type(text);
  press(/^Search all history/);
  await waitFor(() => {
    const top = document.querySelector("[data-hash]");
    expect(top?.getAttribute("data-hash")).toBe(hashOf(first));
  });
}

describe("Search all history", () => {
  it("a click and a Shift+arrow each pick one commit", async () => {
    await renderPanel();
    await searchFor("keep", 0);
    click(4);
    expectPicks([4], null, 4);
    arrow("ArrowDown");
    expectPicks([6], 6, 6);
    arrow("ArrowDown", true);
    expectPicks([8], 8, 8);
  });

  it("a pick beyond the loaded pages sorts after a loaded one, and breaks the run", async () => {
    sha = async () => [{ commit: history(A)[250], onBranch: true }];
    await renderPanel();
    await searchFor(hashOf(250).slice(0, 8), 250);
    click(250);
    expectPicks([250], null, 250);
    type("");
    await waitFor(() => expect(row(3)).not.toBeNull());
    await toggle(3);
    expectPicks([3, 250], 3, 3, false);
    await toggle(1);
    expectPicks([1, 3, 250], 1, 1, false);
  });
});

/** A new log answer that no longer lists the commits `gone`. */
async function relog(client: QueryClient, ...gone: number[]) {
  const left = new Set(hashes(...gone));
  log = (repo) => history(repo).filter((c) => !left.has(c.hash));
  await act(() => client.refetchQueries());
  await waitFor(() => expect(row(gone[0])).toBeNull());
}

describe("a new log answer", () => {
  it("drops the picks it stopped listing, and the anchor with its own", async () => {
    const { client } = await renderPanel();
    click(4);
    await toggle(8);
    await toggle(12);
    await toggle(16);
    const epoch = st().interactionEpoch;
    await relog(client, 4, 8);
    expectPicks([12, 16], 16, 16, false);
    await relog(client, 4, 8, 16);
    expect(st().commitPicks).toEqual({
      hashes: hashes(12),
      anchor: null,
      unbroken: true,
    });
    expect(st().interactionEpoch).toBe(epoch);
  });

  it("prunes nothing for another repository's picks", async () => {
    await renderPanel();
    click(4);
    // Commits only the first repository lists, picked in the switch's own update.
    const picks = {
      hashes: hashes(4, 5),
      anchor: hashOf(4),
      unbroken: true,
    };
    act(() => {
      st().openRepo({ root: B, name: "b" });
      st().setRepoTab("history");
      st().pickCommits(hashOf(4), picks);
    });
    await waitFor(() => expect(rowEl(hashOf(0, B))).not.toBeNull());
    expect(st().commitPicks).toBe(picks);
  });

  it("prunes nothing for Load more", async () => {
    await renderPanel();
    click(4);
    await toggle(8);
    const picks = st().commitPicks;
    press(/^Load more \(200 loaded\)/);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^Load more/ })).toBeNull(),
    );
    expect(st().commitPicks).toBe(picks);
  });
});

describe("mounting and showing", () => {
  it("a new mount drops the picks an earlier one left, and shows the store's commit", async () => {
    const { unmount } = await renderPanel();
    click(4);
    shift(6);
    unmount();
    expect(st().commitPicks?.hashes).toEqual(hashes(4, 5, 6));
    await renderPanel();
    expect(st().commitPicks).toBeNull();
    expect(marked()).toEqual(hashes(6));
  });

  it("hiding and showing the tab keeps them", async () => {
    await renderPanel();
    click(4);
    shift(6);
    const picks = st().commitPicks;
    act(() => st().setRepoTab("changes"));
    act(() => st().setRepoTab("history"));
    expect(st().commitPicks).toBe(picks);
    expect(marked()).toEqual(hashes(4, 5, 6));
  });
});

/** Serves `main` four commits ahead of its upstream, commit 0 at HEAD. */
function fourUnpushed() {
  vi.mocked(gitStatus).mockResolvedValue({
    branch: {
      name: "main",
      detached: false,
      oid: hashOf(0),
      upstream: "origin/main",
      ahead: 4,
      behind: 0,
      upstreamGone: false,
      upstreamRemote: "origin",
      upstreamBranch: "main",
      pushNameMismatch: false,
      upstreamIsRemoteDefault: true,
      pushRemote: null,
      pushBranch: null,
    },
    entries: [],
  });
  vi.mocked(gitUnpushedMessages).mockResolvedValue([]);
  vi.mocked(gitUndoCommit).mockResolvedValue(undefined);
  vi.mocked(gitCommitDetails).mockImplementation(async (_repo, hash) => ({
    hash,
    subject: "commit 0 keep",
    body: "",
    author: "Ada",
    authorEmail: "",
    date: "2026-11-01T10:00:00Z",
    committerDate: "2026-11-01T10:00:00Z",
  }));
}
/** Undoes HEAD. The log goes on listing it, so only the undo itself can drop it. */
async function undoHead() {
  await act(async () => {
    dispatchAction("undo-commit");
  });
  await waitFor(() => expect(gitUndoCommit).toHaveBeenCalled());
  await waitFor(() => expect(st().repoTab).toBe("changes"));
}

describe("undo of a picked HEAD", () => {
  it("drops it while the pane shows another commit", async () => {
    fourUnpushed();
    await renderPanel();
    click(0);
    await toggle(1);
    await undoHead();
    expectPicks([1], 1, 1);
  });

  it("drops it when it is the commit shown, and the anchor", async () => {
    fourUnpushed();
    await renderPanel();
    click(1);
    await toggle(0);
    await undoHead();
    expect(st().selectedCommitHash).toBeNull();
    expect(st().commitPicks).toEqual({
      hashes: hashes(1),
      anchor: null,
      unbroken: true,
    });
  });

  it("leaves two neighbors unbroken", async () => {
    fourUnpushed();
    await renderPanel();
    click(0);
    await toggle(2);
    await toggle(3);
    expectPicks([0, 2, 3], 3, 3, false);
    await undoHead();
    expectPicks([2, 3], 3, 3, true);
  });
});

describe("the actions over several picks", () => {
  it("name the count, and copy the ids newest first", async () => {
    await renderPanel();
    click(8);
    await toggle(2);
    await toggle(5);
    fireEvent.contextMenu(drawn(5));
    expect(
      await screen.findByRole("menuitem", {
        name: /^Cherry-pick 3 commits to branch/,
      }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy 3 SHAs" }));
    expect(copyText).toHaveBeenCalledWith(
      hashes(2, 5, 8).join("\n"),
      "3 SHAs copied",
    );
  });

  it("a squash leaves nothing picked and the anchor to range from", async () => {
    fourUnpushed();
    await renderPanel();
    click(1);
    shift(2);
    fireEvent.contextMenu(drawn(2));
    const item = await screen.findByRole("menuitem", {
      name: /^Squash 2 commits/,
    });
    await waitFor(() =>
      expect(item).not.toHaveAttribute("aria-disabled", "true"),
    );
    fireEvent.click(item);
    expect(squash?.count).toBe(2);
    act(() => squash?.onDone?.());
    expectPicks([], 1, 2);
    shift(3);
    expectPicks([1, 2, 3], 1, 3);
  });
});

describe("hovering a row", () => {
  const enter = (i: number) => fireEvent.mouseEnter(drawn(i));
  const wait = () => act(() => new Promise((r) => setTimeout(r, 200)));
  const read = () =>
    vi.mocked(gitCommitDetails).mock.calls.map(([, hash]) => hash);

  it("reads the commit ahead with one picked, or none", async () => {
    await renderPanel();
    enter(4);
    await wait();
    click(2);
    enter(6);
    await wait();
    expect(read()).toEqual(hashes(4, 6));
  });

  it("reads nothing with several picked", async () => {
    await renderPanel();
    click(2);
    shift(4);
    enter(6);
    await wait();
    expect(read()).toEqual([]);
  });

  it("reads nothing when the second pick follows the pointer", async () => {
    await renderPanel();
    click(2);
    enter(6);
    arrow("ArrowDown", true);
    expectPicks([2, 3], 2, 3);
    await wait();
    expect(read()).toEqual([]);
  });
});

describe("a held Shift+Down", () => {
  it("costs one pick a step, never out of step, and reads nothing", async () => {
    await renderPanel();
    click(2);
    const reads = [
      gitLog,
      gitStatus,
      gitOpState,
      gitFindCommitsByPrefix,
      gitCommitDetails,
      gitUnpushedMessages,
    ].map((f) => vi.mocked(f));
    const asked = () => reads.reduce((n, f) => n + f.mock.calls.length, 0);
    const before = asked();
    const epoch = st().interactionEpoch;
    let steps = 0;
    const outOfStep: unknown[] = [];
    const stop = useUiStore.subscribe((s, prev) => {
      if (s.commitPicks !== prev.commitPicks) steps += 1;
      if (s.commitPicks?.hashes.at(-1) !== s.selectedCommitHash)
        outOfStep.push([s.selectedCommitHash, s.commitPicks]);
    });
    for (let i = 0; i < 5; i++) arrow("ArrowDown", true);
    stop();
    expectPicks([2, 3, 4, 5, 6, 7], 2, 7);
    expect(outOfStep).toEqual([]);
    expect(steps).toBe(5);
    expect(st().interactionEpoch).toBe(epoch + 5);
    expect(asked()).toBe(before);
  });
});
