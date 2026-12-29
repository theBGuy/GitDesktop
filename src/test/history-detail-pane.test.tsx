// History's detail pane as the user meets it: what is on screen at every step of
// the clock, where focus is, and which reads ran. The commit view and the range
// view are real; only the diff body is a stand-in.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFileFilterStore } from "@/components/use-file-list-filter";
import { CommitDetailView } from "@/features/history/CommitDetailView";
import { HistoryDetailPane } from "@/features/history/HistoryDetailPane";
import { TabPanel } from "@/features/repository/TabPanel";
import { isRendered } from "@/lib/focus-lost";
import {
  type CommitParent,
  commitOnRemote,
  forgeCommitComments,
  forgeCommitDiff,
  forgeStatus,
  ghCommitAuthorAvatars,
  gitCommitDetails,
  gitCommitFileDiff,
  gitCommitFiles,
  gitCommitParents,
  gitCommitRange,
  gitLog,
  gitMergeBase,
  gitOpState,
  gitRangeFileDiff,
  gitRangeFiles,
  gitStatus,
  readRepoBranchRules,
} from "@/lib/git/api";
import { commitRangeOptions } from "@/lib/git/queries";
import type {
  CommitRange,
  CommitSummary,
  FileDiff,
  ForgeStatus,
  RangeFile,
  RepoStatus,
} from "@/lib/git/types";
import { useAvailableActions, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { useNavHistoryActions } from "@/lib/hotkeys/nav-history-actions";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { __resetNavHistoryForTests } from "@/lib/stores/nav-history";
import { type CommitPicks, picksWithout, useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  commitOnRemote: vi.fn(),
  commitRemotes: vi.fn(async () => []),
  forgeCommitComments: vi.fn(),
  forgeCommitDiff: vi.fn(),
  forgeStatus: vi.fn(),
  forgeWebRemotes: vi.fn(async () => []),
  ghCommitAuthorAvatars: vi.fn(),
  gitCommitDetails: vi.fn(),
  gitCommitFileDiff: vi.fn(),
  gitCommitFiles: vi.fn(),
  gitCommitParents: vi.fn(),
  gitCommitRange: vi.fn(),
  gitLog: vi.fn(),
  gitMergeBase: vi.fn(),
  gitOpState: vi.fn(async () => ({})),
  gitRangeFileDiff: vi.fn(),
  gitRangeFiles: vi.fn(),
  gitStatus: vi.fn(),
  readRepoBranchRules: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));
// A wide row, so the rail is expanded.
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 900],
}));
vi.mock("@/features/diff/DiffSurfaceLazy", async () => {
  const { useReportPaneSettled } = await import(
    "@/features/diff/diff-pane-hold"
  );
  // It shows the diff text it was handed, a placeholder's included.
  function DiffSurface({
    filePath,
    diff,
  }: {
    filePath: string;
    diff: { data?: { text: string } };
  }) {
    useReportPaneSettled(true);
    return <pre data-open-file={filePath}>{diff.data?.text}</pre>;
  }
  return { DiffSurface, DiffContent: DiffSurface };
});

Element.prototype.scrollIntoView = vi.fn();

const REPO = "/repo";
const OTHER_REPO = "/other";
/** A full id that starts with `head`: non-zero hex, as the oid guard reads. */
const oid = (head: string) => head + "abcdef1234".repeat(4).slice(head.length);
/** History's rows, newest first. */
const [A, B, C, D, E, F] = ["a1", "b2", "c3", "d4", "e5", "f6"].map(oid);
const ROWS = [A, B, C, D, E, F];

const summary = (hash: string): CommitSummary => ({
  hash,
  subject: `subject ${hash.slice(0, 2)}`,
  author: "Ada",
  authorEmail: "ada@example.com",
  date: "2026-11-01T10:00:00Z",
  committerDate: "2026-11-01T10:00:00Z",
  tags: [],
  isMerge: false,
});
const group = (hashes: readonly string[]) => ({
  total: hashes.length,
  commits: hashes.map(summary),
});
type Range = Extract<CommitRange, { kind: "range" }>;
const rangeOf = (
  ids: readonly string[],
  over: Partial<Range> = {},
): CommitRange => {
  const [newest] = ids;
  const oldest = ids[ids.length - 1];
  return {
    kind: "range",
    from: `9${oldest.slice(1)}`,
    to: newest,
    newest: summary(newest),
    oldest: summary(oldest),
    selected: group(ids),
    notSelected: group([]),
    leftOut: group([]),
    authors: [{ name: "Ada", email: "ada@example.com" }],
    authorTotal: 1,
    ...over,
  };
};
const rangeFile = (path: string): RangeFile => ({
  path,
  added: 2,
  deleted: 1,
  isBinary: false,
  binaryKind: null,
  kind: "modified",
});
const pathOf = (from: string, to: string | null) =>
  `src/${from.slice(0, 2)}-${to?.slice(0, 2)}.ts`;

/** Rows picked with a Shift step: a run of neighbors. */
const run = (from: number, to: number): CommitPicks => ({
  hashes: ROWS.slice(from, to + 1),
  anchor: ROWS[from],
  unbroken: true,
});
const gapped = (...hashes: string[]): CommitPicks => ({
  hashes,
  anchor: hashes[0],
  unbroken: false,
});

/** Two picks, one of them past the loaded log. */
const notLoaded = (...hashes: string[]): CommitPicks => ({
  ...gapped(...hashes),
  unbroken: null,
});

const NOT_LOADED = (n: number) =>
  `No single diff for these ${n} commits: one of them isn't in the loaded list. Showing the last one you picked.`;
const GAPS = (n: number, last = " Showing the last one you picked.") =>
  `No single diff for these ${n} commits: there are others between them.${last}`;
const UNRELATED = (n: number) =>
  `No single diff for these ${n} commits: the newest doesn't build on the oldest. Showing the last one you picked.`;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const visible = (selector: string) =>
  Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(
    isRendered,
  );
const host = () => {
  const el = document.querySelector<HTMLElement>("[data-focus-rescue]");
  if (el === null) throw new Error("no pane");
  return el;
};
/** The box around whatever view is on screen, busy while that view is held. */
const frame = () => host().lastElementChild as HTMLElement;
const announced = () =>
  host().querySelector<HTMLElement>(':scope > [role="status"]')?.textContent;

/** What is on screen, in one line: held or not, the line above, the view by its
 *  heading, and its files. */
function painted(): string {
  const busy = frame().getAttribute("aria-busy") === "true";
  // The held frame itself: a file switching inside a view is inert too.
  const inert = Array.from(frame().children).some(
    (el) => el.hasAttribute("inert") && isRendered(el),
  );
  if (busy !== inert) throw new Error(`busy ${busy}, inert ${inert}`);
  const headings = visible("h2").map((el) => el.textContent);
  if (headings.length > 1) throw new Error(`two views: ${headings.join()}`);
  const arm = [
    ["Loading these commits…", "loading"],
    ["Could not load these commits", "failed"],
    ["Could not load this commit", "failed commit"],
    ["Select a commit to see its changes", "resting"],
  ].find(([text]) =>
    Array.from(frame().querySelectorAll("span, p")).some(
      (el) => el.textContent === text && isRendered(el),
    ),
  );
  const note = visible('[class*="bg-muted/40"]').map((el) => el.textContent);
  const files = visible("[data-path]").map((el) => el.dataset.path);
  return [
    busy ? "held" : null,
    ...note,
    headings[0] ??
      arm?.[1] ??
      (visible('[data-slot="skeleton"]').length > 0
        ? "loading a commit"
        : "blank"),
    ...files,
  ]
    .filter((part) => part !== null)
    .join(" | ");
}
const ONE = (hash: string) =>
  `subject ${hash.slice(0, 2)} | src/${hash.slice(0, 2)}-1.ts | src/${hash.slice(0, 2)}-2.ts`;
const MANY = (ids: readonly string[]) =>
  `${ids.length} commits | ${pathOf(`9${ids[ids.length - 1].slice(1)}`, ids[0])}`;

/** The diff on screen, by the commit or range its text came from. */
const diffOf = () =>
  visible("[data-open-file]")
    .filter((el) => el.closest('[class*="clip-path"]') === null)
    .map((el) => el.textContent)
    .join();

/** Every different thing that was on screen since the last `watch`. */
let frames: string[] = [];
/** The same, for the diff. */
let diffs: string[] = [];
const look = () => {
  const now = painted();
  if (frames[frames.length - 1] !== now) frames.push(now);
  const diff = diffOf();
  if (diffs[diffs.length - 1] !== diff) diffs.push(diff);
};
const watch = () => {
  frames = [];
  diffs = [];
  look();
};
/** Runs the clock in steps, small ones for a short wait, looking at the screen
 *  after each. */
async function tick(ms: number) {
  const step = ms > 600 ? 50 : 10;
  for (let left = ms; left > 0; left -= step) {
    await act(() => vi.advanceTimersByTimeAsync(Math.min(step, left)));
    look();
  }
}
/** Lets reads that already answered land: each takes a few timers of a
 *  millisecond, one after the other. */
async function flush() {
  for (let i = 0; i < 12; i++) {
    await act(() => vi.advanceTimersByTimeAsync(1));
    look();
  }
}
const REST = 150;

const reads = () => ({
  range: vi.mocked(gitCommitRange).mock.calls.length,
  rangeFiles: vi.mocked(gitRangeFiles).mock.calls.length,
  details: vi.mocked(gitCommitDetails).mock.calls.length,
  files: vi.mocked(gitCommitFiles).mock.calls.length,
});
const NO_READS = { range: 0, rangeFiles: 0, details: 0, files: 0 };
const clearReads = () => {
  for (const read of [
    gitCommitRange,
    gitRangeFiles,
    gitCommitDetails,
    gitCommitFiles,
  ])
    vi.mocked(read).mockClear();
};

const press = (code: string, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.body, { code, key: code, ...init });
const release = (code: string, init: KeyboardEventInit = {}) =>
  fireEvent.keyUp(document.body, { code, key: code, ...init });
const blurWindow = () => fireEvent(window, new Event("blur"));

interface Shown {
  hash: string | null;
  picks?: CommitPicks | null;
  repo?: string;
  active?: boolean;
  /** Read at the mount alone. */
  strict?: boolean;
}

let client: QueryClient;
function mount(first: Shown) {
  const view = ({ hash, picks = null, repo = REPO, active = true }: Shown) => (
    <QueryClientProvider client={client}>
      <button type="button">a row in the list</button>
      <TabPanel active={active}>
        <HistoryDetailPane repoPath={repo} hash={hash} picks={picks} />
      </TabPanel>
      <Palette />
    </QueryClientProvider>
  );
  const utils = render(view(first), { reactStrictMode: first.strict });
  return {
    ...utils,
    show: (next: Shown) => {
      utils.rerender(view(next));
      if (next.active !== false) look();
    },
  };
}
function Palette() {
  const live = useAvailableActions();
  return (
    <>
      <output data-testid="palette">
        {String(live.has("view-commit-on-forge"))}
      </output>
      <output data-testid="list-action">
        {String(live.has("list-diff-commits"))}
      </output>
    </>
  );
}
const listAction = () => screen.getByTestId("list-action").textContent;
const palette = () => screen.getByTestId("palette").textContent;

/** Mounted on one commit, with its reads in and counted no more. */
async function mountOn(hash: string | null, over: Partial<Shown> = {}) {
  const pane = mount({ hash, ...over });
  await flush();
  clearReads();
  watch();
  return pane;
}
/** Mounted on a range that is already painted. */
async function mountOnRange(from = 0, to = 1) {
  const pane = await mountOn(ROWS[from]);
  pane.show({ hash: ROWS[to], picks: run(from, to) });
  await tick(REST);
  await flush();
  expect(painted()).toBe(MANY(ROWS.slice(from, to + 1)));
  clearReads();
  watch();
  return pane;
}

/** What `gitCommitRange` answers, by the ids it was asked for. */
let answer: (ids: readonly string[]) => CommitRange | Promise<CommitRange>;
/** The files of a range, by its newest commit. */
let rangeFiles: (
  from: string,
  to: string | null,
) => RangeFile[] | Promise<RangeFile[]>;
/** What each of a commit's reads waits for, by its hash. */
let detailsGate: Record<string, Promise<unknown>>;
let filesGate: Record<string, Promise<unknown>>;
let diffGate: Record<string, Promise<unknown>>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  unmockedCommands.length = 0;
  useFileFilterStore.setState({ texts: {} });
  useConfirm.setState({ request: null });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  answer = (ids) => rangeOf(ids);
  rangeFiles = (from, to) => [rangeFile(pathOf(from, to))];
  vi.mocked(gitCommitRange).mockImplementation(async (_repo, ids) =>
    answer(ids),
  );
  vi.mocked(gitRangeFiles).mockImplementation(async (_dir, from, to) =>
    rangeFiles(from, to),
  );
  detailsGate = {};
  filesGate = {};
  diffGate = {};
  vi.mocked(gitRangeFileDiff).mockImplementation(
    async (_dir, _from, _to, path) =>
      ({
        filePath: path,
        isBinary: false,
        isTruncated: false,
        text: "",
      }) as FileDiff,
  );
  vi.mocked(gitCommitDetails).mockImplementation(async (_repo, hash) => {
    await detailsGate[hash];
    return { ...summary(hash), body: "" };
  });
  vi.mocked(gitCommitFiles).mockImplementation(async (_repo, hash) => {
    await filesGate[hash];
    return [1, 2].map((n) => ({
      path: `src/${hash.slice(0, 2)}-${n}.ts`,
      added: 1,
      deleted: 1,
      isBinary: false,
      binaryKind: null,
    }));
  });
  vi.mocked(gitCommitFileDiff).mockImplementation(async (_repo, hash, path) => {
    await diffGate[hash];
    return {
      filePath: path,
      isBinary: false,
      isTruncated: false,
      text: `${hash.slice(0, 2)}:${path}`,
    } as FileDiff;
  });
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    installed: true,
    authenticated: true,
    repo: "octo/repo",
    host: "github.com",
    login: "octo",
    capabilities: {},
    implemented: {},
  } as unknown as ForgeStatus);
  vi.mocked(commitOnRemote).mockResolvedValue(false);
  vi.mocked(forgeCommitDiff).mockResolvedValue("");
  vi.mocked(forgeCommitComments).mockResolvedValue([]);
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(ghCommitAuthorAvatars).mockResolvedValue([]);
  vi.mocked(gitLog).mockResolvedValue([]);
  vi.mocked(gitMergeBase).mockResolvedValue({
    mergeBase: "",
    compareRev: "",
  });
  vi.mocked(gitStatus).mockResolvedValue({
    branch: null,
    entries: [],
  } as unknown as RepoStatus);
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(saveSettingsMerged).mockResolvedValue(DEFAULT_SETTINGS);
});

afterEach(() => {
  vi.useRealTimers();
  expect(unmockedCommands).toEqual([]);
});

describe("one commit, or none", () => {
  it("follows the commit at once and never holds or reads a range", async () => {
    const pane = await mountOn(A);
    expect(painted()).toBe(ONE(A));
    press("ArrowDown");
    pane.show({ hash: B, picks: { hashes: [B], anchor: B, unbroken: true } });
    await tick(600);
    release("ArrowDown");
    pane.show({ hash: B, picks: { hashes: [], anchor: B, unbroken: true } });
    await tick(600);
    expect(painted()).toBe(ONE(B));
    pane.show({ hash: null });
    expect(painted()).toBe("resting");
    expect(frames.filter((f) => f.startsWith("held"))).toEqual([]);
    expect(reads()).toMatchObject({ range: 0, rangeFiles: 0, details: 1 });
    expect(announced()).toBe("");
  });

  it("drops a wait at once when the picks come down to one commit", async () => {
    const pane = await mountOn(A);
    pane.show({ hash: C, picks: run(0, 2) });
    await tick(100);
    expect(painted()).toBe(`held | ${ONE(A)}`);
    pane.show({ hash: B, picks: { hashes: [B], anchor: B, unbroken: true } });
    expect(painted()).not.toContain("held");
    await tick(1000);
    expect(painted()).toBe(ONE(B));
    expect(reads()).toEqual({ ...NO_READS, details: 1, files: 1 });
    expect(announced()).toBe("");
  });
});

describe("several commits", () => {
  it("dims the commit it had, keeps its hash, then shows the range with no loading between", async () => {
    const pane = await mountOn(A);
    pane.show({ hash: C, picks: run(0, 2) });
    expect(painted()).toBe(`held | ${ONE(A)}`);
    await tick(REST - 10);
    expect(reads()).toEqual(NO_READS);
    await tick(10);
    await flush();
    expect(frames).toEqual([ONE(A), `held | ${ONE(A)}`, MANY([A, B, C])]);
    expect(vi.mocked(gitCommitRange).mock.calls).toEqual([[REPO, [A, B, C]]]);
    expect(reads()).toEqual({ ...NO_READS, range: 1, rangeFiles: 1 });
  });

  it("waits for the range's files too, never showing its header over nothing", async () => {
    const list = deferred<RangeFile[]>();
    rangeFiles = () => list.promise;
    const pane = await mountOn(A);
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST + 100);
    expect(reads()).toMatchObject({ range: 1, rangeFiles: 1 });
    expect(painted()).toBe(`held | ${ONE(A)}`);
    await act(async () => list.resolve([rangeFile("src/late.ts")]));
    await flush();
    expect(frames).toEqual([
      ONE(A),
      `held | ${ONE(A)}`,
      "2 commits | src/late.ts",
    ]);
  });

  it("reads nothing while a key is held, however long, then once", async () => {
    const pane = await mountOn(A);
    press("ShiftLeft", { key: "Shift" });
    press("ArrowDown", { shiftKey: true });
    pane.show({ hash: B, picks: run(0, 1) });
    // The system waits this long before a held key repeats.
    await tick(500);
    for (let step = 0; step < 30; step++) {
      press("ArrowDown", { shiftKey: true, repeat: true });
      const to = Math.min(2 + step, ROWS.length - 1);
      pane.show({ hash: ROWS[to], picks: run(0, to) });
      await tick(30);
    }
    expect(frames).toEqual([ONE(A), `held | ${ONE(A)}`]);
    expect(reads()).toEqual(NO_READS);
    expect(announced()).toBe("");
    // Shift first: the arrow is still down.
    release("ShiftLeft", { key: "Shift" });
    await tick(300);
    expect(reads()).toEqual(NO_READS);
    release("ArrowDown");
    await tick(REST - 10);
    expect(reads()).toEqual(NO_READS);
    await tick(10);
    await flush();
    expect(vi.mocked(gitCommitRange).mock.calls).toEqual([[REPO, ROWS]]);
    expect(frames).toEqual([ONE(A), `held | ${ONE(A)}`, MANY(ROWS)]);
  });

  it("ends the wait when the window loses focus with the key down", async () => {
    const pane = await mountOn(A);
    press("ArrowDown", { shiftKey: true });
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(1000);
    expect(reads().range).toBe(0);
    blurWindow();
    await tick(REST);
    expect(reads().range).toBe(1);
  });

  it("ends the wait when the document is hidden with the key down", async () => {
    const pane = await mountOn(A);
    press("ArrowDown", { shiftKey: true });
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(1000);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    hidden.mockRestore();
    await tick(REST);
    expect(reads().range).toBe(1);
  });

  it("ends the wait two seconds after the last keydown of a key that never came up", async () => {
    const pane = await mountOn(A);
    press("ArrowDown", { shiftKey: true });
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(1500);
    press("ArrowDown", { shiftKey: true, repeat: true });
    await tick(2000 + REST - 10);
    expect(reads().range).toBe(0);
    await tick(10);
    expect(reads().range).toBe(1);
  });

  it("reads 150 ms after a click with Shift down", async () => {
    const pane = await mountOn(A);
    press("ShiftLeft", { key: "Shift" });
    pane.show({ hash: C, picks: run(0, 2) });
    await tick(REST - 10);
    expect(reads().range).toBe(0);
    await tick(10);
    expect(reads().range).toBe(1);
  });

  it("reads and paints a range when no commit is selected beside the picks", async () => {
    const pane = await mountOn(A);
    pane.show({ hash: null, picks: run(1, 2) });
    await tick(REST);
    await flush();
    expect(frames).toEqual([ONE(A), `held | ${ONE(A)}`, MANY([B, C])]);
  });
});

describe("one range after another", () => {
  it("keeps the old header and the old files together until the new range is ready", async () => {
    const pane = await mountOnRange(0, 1);
    const list = deferred<RangeFile[]>();
    rangeFiles = () => list.promise;
    pane.show({ hash: D, picks: run(0, 3) });
    await tick(REST + 200);
    expect(reads()).toMatchObject({ range: 1, rangeFiles: 1 });
    await act(async () => list.resolve([rangeFile("src/new.ts")]));
    await flush();
    expect(frames).toEqual([
      MANY([A, B]),
      `held | ${MANY([A, B])}`,
      "4 commits | src/new.ts",
    ]);
  });

  it("paints no answer for picks the user has left", async () => {
    const slow = deferred<CommitRange>();
    answer = (ids) => (ids.length === 2 ? slow.promise : rangeOf(ids));
    const pane = await mountOn(A);
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST + 50);
    pane.show({ hash: C, picks: run(0, 2) });
    await act(async () => slow.resolve(rangeOf([A, B])));
    await tick(REST);
    await flush();
    expect(frames).toEqual([ONE(A), `held | ${ONE(A)}`, MANY([A, B, C])]);
  });

  it("reads once for rewritten ids, and keeps the old view meanwhile", async () => {
    const pane = await mountOnRange(0, 2);
    const NEW = [oid("1a"), oid("2b"), oid("3c")];
    pane.show({
      hash: NEW[2],
      picks: { hashes: NEW, anchor: NEW[0], unbroken: true },
    });
    await tick(REST);
    await flush();
    expect(vi.mocked(gitCommitRange).mock.calls).toEqual([[REPO, NEW]]);
    expect(frames).toEqual([
      MANY([A, B, C]),
      `held | ${MANY([A, B, C])}`,
      MANY(NEW),
    ]);
  });

  it("goes to the commit view, with no range read, when a prune leaves one pick", async () => {
    const pane = await mountOnRange(0, 1);
    const left = picksWithout(run(0, 1), (h) => h === A);
    pane.show({ hash: B, picks: left });
    await flush();
    expect(frames).toEqual([MANY([A, B]), `held | ${MANY([A, B])}`, ONE(B)]);
    await tick(1000);
    expect(reads()).toMatchObject({ range: 0, rangeFiles: 0 });
  });

  it("leaves a painted range alone when its picks arrive again as another object", async () => {
    const pane = await mountOnRange(0, 1);
    pane.show({ hash: A, picks: { ...run(0, 1), anchor: B } });
    await tick(1000);
    expect(frames).toEqual([MANY([A, B])]);
    expect(reads()).toEqual(NO_READS);
  });
});

describe("a painted range read again", () => {
  const refresh = () =>
    act(() => void client.invalidateQueries({ queryKey: ["repo", REPO] }));
  const PARENT = oid("77");
  /** What the pane shows for the first two rows from `from`. */
  const from = (id: string) => `2 commits | ${pathOf(id, A)}`;

  it("takes the new answer's place once its files are in, with no loading between", async () => {
    answer = (ids) => rangeOf(ids, { from: "" });
    const pane = await mountOn(A);
    const picks = run(0, 1);
    pane.show({ hash: B, picks });
    await tick(REST);
    await flush();
    expect(painted()).toBe(from(""));
    watch();
    const list = deferred<RangeFile[]>();
    rangeFiles = (start, to) =>
      start === "" ? [rangeFile(pathOf(start, to))] : list.promise;
    answer = (ids) => rangeOf(ids, { from: PARENT });
    refresh();
    await tick(1000);
    expect(gitRangeFiles).toHaveBeenLastCalledWith(REPO, PARENT, A);
    expect(frames).toEqual([from("")]);
    await act(async () => list.resolve([rangeFile(pathOf(PARENT, A))]));
    await flush();
    await tick(1000);
    expect(frames).toEqual([from(""), from(PARENT)]);
  });

  it("goes from unrelated to a range, and back over the commit", async () => {
    answer = () => ({ kind: "unrelated" });
    const pane = await mountOn(B);
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST);
    await flush();
    const unrelated = `${UNRELATED(2)} | ${ONE(B)}`;
    expect(painted()).toBe(unrelated);
    watch();
    answer = (ids) => rangeOf(ids);
    refresh();
    await tick(1000);
    expect(frames).toEqual([unrelated, MANY([A, B])]);
    answer = () => ({ kind: "unrelated" });
    refresh();
    await tick(1000);
    expect(painted()).toBe(unrelated);
    expect(announced()).toBe(UNRELATED(2));
  });

  const retries = () =>
    visible("button").filter((el) => el.textContent === "Retry");
  /** The failed-refresh lines on screen. */
  const notices = () =>
    visible('[role="status"]')
      .map((el) => el.textContent ?? "")
      .filter((text) => text.includes("Couldn't refresh"));
  const stale = (noun: string) =>
    `Couldn't refresh this ${noun} — showing the last loaded version.`;
  /** Mounted on two commits, shown as what `answer` says, whose next reads fail. */
  const PAINTS = [
    ["a range", "diff", (): CommitRange => rangeOf([A, B]), MANY([A, B])],
    [
      "unrelated commits",
      "selection",
      (): CommitRange => ({ kind: "unrelated" }),
      `${UNRELATED(2)} | ${ONE(B)}`,
    ],
  ] as const;
  async function mountPainted(first: () => CommitRange, on: string) {
    answer = first;
    const pane = await mountOn(B);
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST);
    await flush();
    expect(painted()).toBe(on);
    expect(notices()).toEqual([]);
    clearReads();
    watch();
    answer = () => Promise.reject(new Error("no"));
    return pane;
  }

  describe.each(PAINTS)("failing over %s", (_, noun, first, on) => {
    it("keeps them with one notice, whose Retry takes a changed answer", async () => {
      await mountPainted(first, on);
      const region = visible('[role="status"]');
      refresh();
      await tick(1000);
      expect(reads().range).toBe(1);
      expect(frames).toEqual([on]);
      expect(notices()).toEqual([stale(noun)]);
      // Announced: the text arrived in a region that was already there.
      expect(
        region.filter((el) => el.isConnected).map((el) => el.textContent),
      ).toContain(stale(noun));

      const next = deferred<CommitRange>();
      answer = () => next.promise;
      const [retry, ...more] = retries();
      expect(more).toEqual([]);
      act(() => retry.focus());
      fireEvent.click(retry);
      await flush();
      expect(reads().range).toBe(2);
      expect(notices()).toEqual([]);
      expect(retries()).toEqual([]);
      expect(host().contains(document.activeElement)).toBe(true);
      expect(painted()).toBe(on);
      await act(async () => next.resolve(rangeOf([A, B], { from: PARENT })));
      await flush();
      expect(painted()).toBe(from(PARENT));
      expect(notices()).toEqual([]);
      expect(host().contains(document.activeElement)).toBe(true);
    });

    it("says it again when the retry fails, and nothing once a read succeeds", async () => {
      await mountPainted(first, on);
      refresh();
      await tick(1000);
      fireEvent.click(retries()[0]);
      await tick(1000);
      expect(notices()).toEqual([stale(noun)]);
      answer = first;
      refresh();
      await tick(1000);
      expect(notices()).toEqual([]);
      expect(frames).toEqual([on]);
    });

    it("says nothing once newer picks hold the view, whatever their read does", async () => {
      const pane = await mountPainted(first, on);
      refresh();
      await tick(1000);
      expect(notices()).toHaveLength(1);
      // Read before, so there is an answer; its files alone are still out.
      client.setQueryData(
        commitRangeOptions(REPO, [A, B, C]).queryKey,
        rangeOf([A, B, C]),
      );
      rangeFiles = (start, to) =>
        start.slice(1) === C.slice(1)
          ? new Promise<never>(() => undefined)
          : [rangeFile(pathOf(start, to))];
      pane.show({ hash: C, picks: run(0, 2) });
      expect(painted()).toBe(`held | ${on}`);
      expect(notices()).toEqual([]);
      await tick(REST);
      refresh();
      await tick(100);
      expect(painted()).toBe(`held | ${on}`);
      expect(notices()).toEqual([]);
    });
  });

  /** Painted, hidden, its read dropped from the cache, and shown to a failing one. */
  async function mountEvicted(first: () => CommitRange, on: string) {
    const pane = await mountPainted(first, on);
    const picks = run(0, 1);
    pane.show({ hash: B, picks, active: false });
    client.removeQueries({
      queryKey: commitRangeOptions(REPO, picks.hashes).queryKey,
    });
    pane.show({ hash: B, picks });
    expect(notices()).toEqual([]);
    await tick(1000);
    expect(reads().range).toBe(1);
    return pane;
  }

  it.each(PAINTS)(
    "keeps %s with one notice when the read left the cache while hidden",
    async (_, noun, first, on) => {
      await mountEvicted(first, on);
      expect(frames).toEqual([on]);
      expect(notices()).toEqual([stale(noun)]);
      expect(retries()).toHaveLength(1);
    },
  );

  const [, , unrelated, overB] = PAINTS[1];

  it.each([
    ["the line again", unrelated, overB],
    ["a range", () => rangeOf([A, B]), MANY([A, B])],
  ])(
    "reads again on Retry for a read that left the cache: %s",
    async (_, next, on) => {
      await mountEvicted(unrelated, overB);
      const region = visible('[role="status"]').find(
        (el) => el.textContent === stale("selection"),
      );
      const late = deferred<CommitRange>();
      answer = () => late.promise;
      const [retry] = retries();
      act(() => retry.focus());
      fireEvent.click(retry);
      await tick(1000);
      expect(reads().range).toBe(2);
      expect(notices()).toEqual([]);
      expect(retries()).toEqual([]);
      expect(painted()).toBe(overB);
      expect(region?.isConnected).toBe(true);
      await act(async () => late.reject(new Error("no")));
      await flush();
      // Announced: the text arrived in a region that was already there.
      expect(region?.textContent).toBe(stale("selection"));

      answer = next;
      fireEvent.click(retries()[0]);
      await tick(1000);
      expect(reads().range).toBe(3);
      expect(painted()).toBe(on);
      expect(notices()).toEqual([]);
      expect(retries()).toEqual([]);
      expect(host().contains(document.activeElement)).toBe(true);
    },
  );

  it.each([
    ["one commit", { hash: B, picks: null }, ONE(B)],
    ["a gaps line", { hash: B, picks: gapped(B, D) }, `${GAPS(2)} | ${ONE(B)}`],
  ])(
    "takes the notice off for %s, whatever the picks' read does",
    async (_, next, on) => {
      const pane = await mountEvicted(unrelated, overB);
      expect(notices()).toHaveLength(1);
      pane.show(next);
      expect(painted()).toBe(on);
      expect(notices()).toEqual([]);
      refresh();
      await tick(1000);
      expect(painted()).toBe(on);
      expect(notices()).toEqual([]);
      expect(retries()).toEqual([]);
    },
  );

  it("gives one notice when the range and its files both fail, and Retry reads both", async () => {
    await mountPainted(...(PAINTS[0].slice(2) as [() => CommitRange, string]));
    rangeFiles = () => Promise.reject(new Error("no"));
    refresh();
    await tick(1000);
    expect(reads()).toMatchObject({ range: 1, rangeFiles: 1 });
    expect(frames).toEqual([MANY([A, B])]);
    expect(notices()).toEqual([stale("diff")]);
    expect(retries()).toHaveLength(1);
    const list = deferred<RangeFile[]>();
    rangeFiles = () => list.promise;
    answer = (ids) => rangeOf(ids);
    fireEvent.click(retries()[0]);
    await flush();
    expect(reads()).toMatchObject({ range: 2, rangeFiles: 2 });
    // One read is back, the other still out: nothing is settled yet.
    expect(notices()).toEqual([]);
    await act(async () => list.resolve([rangeFile("src/new.ts")]));
    await flush();
    expect(notices()).toEqual([]);
    expect(painted()).toBe("2 commits | src/new.ts");
  });

  it("reads only what failed", async () => {
    await mountPainted(...(PAINTS[0].slice(2) as [() => CommitRange, string]));
    refresh();
    await tick(1000);
    expect(reads()).toMatchObject({ range: 1, rangeFiles: 1 });
    fireEvent.click(retries()[0]);
    await flush();
    expect(reads()).toMatchObject({ range: 2, rangeFiles: 1 });
  });

  it("keeps the failure screen of a file list that never loaded, whatever the range's read does", async () => {
    rangeFiles = () => Promise.reject({ kind: "git", message: "no tree" });
    const pane = await mountOn(A);
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST);
    await flush();
    expect(painted()).toBe("failed");
    watch();
    const again = deferred<CommitRange>();
    answer = () => again.promise;
    act(
      () =>
        void client.refetchQueries({
          queryKey: commitRangeOptions(REPO, [A, B]).queryKey,
        }),
    );
    await tick(300);
    await act(async () => again.reject(new Error("no")));
    await tick(300);
    expect(frames).toEqual(["failed"]);
    expect(notices()).toEqual([]);
    clearReads();
    fireEvent.click(retries()[0]);
    await flush();
    expect(reads()).toMatchObject({ range: 1, rangeFiles: 1 });
  });

  it("never lands on newer picks that wait for theirs", async () => {
    const pane = await mountOnRange(0, 1);
    const late = deferred<CommitRange>();
    answer = (ids) => (ids.length === 2 ? late.promise : rangeOf(ids));
    refresh();
    await tick(50);
    pane.show({ hash: C, picks: run(0, 2) });
    await act(async () => late.resolve(rangeOf([A, B], { from: PARENT })));
    await tick(REST);
    await flush();
    expect(frames).toEqual([
      MANY([A, B]),
      `held | ${MANY([A, B])}`,
      MANY([A, B, C]),
    ]);
  });
});

describe("picks with no single diff", () => {
  it("shows gaps at once, over the commit picked last", async () => {
    const pane = await mountOn(B);
    pane.show({ hash: D, picks: gapped(A, B, D) });
    expect(painted()).toContain(GAPS(3));
    expect(painted()).not.toContain("held");
    await tick(1000);
    expect(painted()).toBe(`${GAPS(3)} | ${ONE(D)}`);
    expect(reads()).toMatchObject({ range: 0, rangeFiles: 0 });
  });

  it("says a pick isn't loaded, on screen and aloud, and reads no range", async () => {
    const pane = await mountOn(B);
    pane.show({ hash: D, picks: notLoaded(D, F) });
    expect(painted()).toContain(NOT_LOADED(2));
    await tick(1000);
    expect(painted()).toBe(`${NOT_LOADED(2)} | ${ONE(D)}`);
    expect(announced()).toBe(NOT_LOADED(2));
    expect(reads()).toMatchObject({ range: 0, rangeFiles: 0 });
  });

  it("says the gap once the pick is loaded behind one, and shows the range once it is beside the other", async () => {
    const pane = await mountOn(D);
    pane.show({ hash: D, picks: notLoaded(D, F) });
    await tick(1000);
    pane.show({ hash: D, picks: gapped(D, F) });
    expect(painted()).toBe(`${GAPS(2)} | ${ONE(D)}`);
    await tick(REST);
    expect(announced()).toBe(GAPS(2));
    pane.show({ hash: D, picks: notLoaded(D, E) });
    await tick(1000);
    expect(announced()).toBe(NOT_LOADED(2));
    pane.show({ hash: D, picks: run(3, 4) });
    await tick(REST);
    await flush();
    expect(painted()).toBe(MANY([D, E]));
    expect(announced()).toBe("2 commits");
  });

  it("says clicked, not picked, for a commit toggled off", async () => {
    const pane = await mountOn(B);
    pane.show({ hash: B, picks: gapped(A, C) });
    expect(painted()).toBe(
      `${GAPS(2, " Showing the last one you clicked.")} | ${ONE(B)}`,
    );
    pane.show({ hash: A, picks: gapped(A, C) });
    expect(painted()).toContain(GAPS(2));
  });

  it("stands above the resting state, without its last sentence, when no commit is shown", async () => {
    const pane = await mountOn(A);
    pane.show({ hash: null, picks: gapped(B, D) });
    expect(painted()).toBe(`${GAPS(2, "")} | resting`);
  });

  it("dims the gaps line and its commit when a prune closes the gap, then shows the range", async () => {
    const pane = await mountOn(A);
    pane.show({ hash: D, picks: gapped(A, B, D) });
    await tick(300);
    clearReads();
    watch();
    pane.show({ hash: D, picks: run(0, 1) });
    await tick(REST);
    await flush();
    expect(frames).toEqual([
      `${GAPS(3)} | ${ONE(D)}`,
      `held | ${GAPS(3)} | ${ONE(D)}`,
      MANY([A, B]),
    ]);
    expect(reads()).toEqual({ ...NO_READS, range: 1, rangeFiles: 1 });
  });

  it("holds until the answer says the commits aren't related, then says so", async () => {
    const pane = await mountOnRange(0, 1);
    const late = deferred<CommitRange>();
    answer = () => late.promise;
    pane.show({ hash: C, picks: run(1, 2) });
    await tick(REST + 200);
    expect(frames).toEqual([MANY([A, B]), `held | ${MANY([A, B])}`]);
    await act(async () => late.resolve({ kind: "unrelated" }));
    await flush();
    expect(painted()).toBe(`${UNRELATED(2)} | ${ONE(C)}`);
    expect(reads().rangeFiles).toBe(0);
  });
});

describe("the commit view under a range", () => {
  const openFile = () =>
    visible("[data-open-file]").find((el) => el.closest("[inert]") === null)
      ?.dataset.openFile;

  it("is the same instance when its commit is shown again: the open file is still open", async () => {
    const pane = await mountOn(A);
    fireEvent.click(visible('[data-path="src/a1-2.ts"]')[0]);
    await tick(500);
    expect(openFile()).toBe("src/a1-2.ts");
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST);
    await flush();
    expect(painted()).toBe(MANY([A, B]));
    pane.show({ hash: A, picks: { hashes: [A], anchor: A, unbroken: true } });
    expect(painted()).toBe(ONE(A));
    await tick(500);
    expect(openFile()).toBe("src/a1-2.ts");
  });

  it("offers the list of commits only while a range is on screen and not held", async () => {
    const pane = await mountOn(A);
    expect(listAction()).toBe("false");
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST);
    await flush();
    expect(painted()).toBe(MANY([A, B]));
    expect(listAction()).toBe("true");
    pane.show({ hash: C, picks: run(0, 2) });
    expect(painted()).toContain("held");
    expect(listAction()).toBe("false");
    await tick(REST);
    await flush();
    expect(listAction()).toBe("true");
    pane.show({ hash: A });
    await flush();
    expect(painted()).toBe(ONE(A));
    expect(listAction()).toBe("false");
  });

  it("keeps a file menu that was open usable while its commit is held", async () => {
    const pane = await mountOn(A);
    fireEvent.contextMenu(visible("[data-path]")[0]);
    await tick(200);
    const menu = screen.getByRole("menu");
    pane.show({ hash: B, picks: run(0, 1) });
    expect(painted()).toContain("held");
    expect(menu).toBeVisible();
    expect(menu.closest("[inert]")).toBeNull();
  });

  it.each([
    ["Cherry-pick commit", "a commit", 1],
    ["Cherry-pick commit", "a merge", 2],
    ["Revert changes in commit", "a commit", 1],
    ["Revert changes in commit", "a merge", 2],
  ])(
    "drops %s on %s when a range takes its place before its parents are read",
    async (name, _, count) => {
      const parents = deferred<CommitParent[]>();
      vi.mocked(gitCommitParents).mockReturnValue(parents.promise);
      const asked = () =>
        useConfirm.getState().request !== null ||
        screen.queryByRole("dialog") !== null;
      const pane = await mountOn(A);
      fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
      await tick(200);
      fireEvent.click(screen.getByRole("menuitem", { name }));
      await flush();
      expect(gitCommitParents).toHaveBeenCalledTimes(1);
      pane.show({ hash: B, picks: run(0, 1) });
      await tick(REST);
      await flush();
      expect(painted()).toBe(MANY([A, B]));
      await act(async () =>
        parents.resolve(
          [B, C].slice(0, count).map((hash) => ({ hash, subject: "parent" })),
        ),
      );
      await flush();
      expect(asked()).toBe(false);
      pane.show({ hash: A });
      await flush();
      expect(painted()).toBe(ONE(A));
      expect(asked()).toBe(false);
      // Asked again there, it answers.
      fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
      await tick(200);
      fireEvent.click(screen.getByRole("menuitem", { name }));
      await act(() => vi.advanceTimersByTimeAsync(50));
      expect(asked()).toBe(true);
      act(() => useConfirm.getState().answer(false));
    },
  );

  it.each([
    ["its tab is hidden", "a commit", 1],
    ["its tab is hidden", "a merge", 2],
    ["it is unmounted", "a commit", 1],
    ["newer picks only hold it", "a commit", 1],
    ["newer picks only hold it", "a merge", 2],
  ])(
    "drops a revert when %s before the parents of %s are read",
    async (gone, _, count) => {
      const parents = deferred<CommitParent[]>();
      vi.mocked(gitCommitParents).mockReturnValue(parents.promise);
      const pane = await mountOn(A);
      fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
      await tick(200);
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Revert changes in commit" }),
      );
      await flush();
      expect(gitCommitParents).toHaveBeenCalledTimes(1);
      const held = gone === "newer picks only hold it";
      const mounted = gone !== "it is unmounted";
      if (held) pane.show({ hash: B, picks: run(0, 1) });
      else if (mounted) pane.show({ hash: A, active: false });
      else pane.unmount();
      await act(async () =>
        parents.resolve(
          [B, C].slice(0, count).map((hash) => ({ hash, subject: "parent" })),
        ),
      );
      await act(() => vi.advanceTimersByTimeAsync(50));
      if (held) expect(painted()).toBe(`held | ${ONE(A)}`);
      expect(useConfirm.getState().request).toBeNull();
      if (mounted) pane.show({ hash: A });
      await act(() => vi.advanceTimersByTimeAsync(50));
      expect(useConfirm.getState().request).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  const AWAY: [string, Shown][] = [
    ["a range", { hash: B, picks: run(0, 1) }],
    ["another tab", { hash: A, active: false }],
    ["another commit", { hash: B }],
  ];
  it.each(
    AWAY.flatMap(([place, away]) =>
      ["Revert changes in commit", "Cherry-pick commit"].flatMap((name) =>
        [1, 2].map((parents) => ({ place, away, name, parents })),
      ),
    ),
  )(
    "drops $name after a stay in $place that ends before its $parents parent(s) are read",
    async ({ away, name, parents: count }) => {
      const parents = deferred<CommitParent[]>();
      vi.mocked(gitCommitParents).mockReturnValue(parents.promise);
      const pane = await mountOn(A);
      fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
      await tick(200);
      fireEvent.click(screen.getByRole("menuitem", { name }));
      await flush();
      expect(gitCommitParents).toHaveBeenCalledTimes(1);
      pane.show(away);
      await act(() => vi.advanceTimersByTimeAsync(REST + 50));
      pane.show({ hash: A });
      await flush();
      expect(painted()).toBe(ONE(A));
      await act(async () =>
        parents.resolve(
          [B, C].slice(0, count).map((hash) => ({ hash, subject: "parent" })),
        ),
      );
      await act(() => vi.advanceTimersByTimeAsync(50));
      expect(useConfirm.getState().request).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("asks when only a refresh drew the commit again before its parents were read", async () => {
    const parents = deferred<CommitParent[]>();
    vi.mocked(gitCommitParents).mockReturnValue(parents.promise);
    const pane = await mountOn(A, { strict: true });
    fireEvent.click(screen.getByRole("button", { name: "Commit actions" }));
    await tick(200);
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Revert changes in commit" }),
    );
    await flush();
    pane.show({ hash: A, picks: { hashes: [A], anchor: A, unbroken: true } });
    act(() => void client.invalidateQueries({ queryKey: ["repo", REPO] }));
    await flush();
    await act(async () => parents.resolve([{ hash: B, subject: "parent" }]));
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(useConfirm.getState().request).not.toBeNull();
    act(() => useConfirm.getState().answer(false));
  });

  it("offers no View commit action while it is held, or hidden under a range", async () => {
    const pane = await mountOn(A);
    expect(palette()).toBe("true");
    pane.show({ hash: B, picks: run(0, 1) });
    await flush();
    expect(painted()).toContain("held");
    expect(palette()).toBe("false");
    await tick(REST);
    await flush();
    expect(palette()).toBe("false");
    pane.show({ hash: B });
    await flush();
    expect(palette()).toBe("true");
  });
});

describe("the commit's actions menu", () => {
  const menu = () => screen.queryByRole("menu");
  const trigger = () => screen.getByRole("button", { name: "Commit actions" });
  /** Opened with the keyboard, the first item lit. */
  async function openMenu() {
    act(() => trigger().focus());
    fireEvent.keyDown(trigger(), { key: "ArrowDown", code: "ArrowDown" });
    release("ArrowDown");
    await tick(200);
    expect(menu()).toBeVisible();
    expect(menu()?.contains(document.activeElement)).toBe(true);
  }
  /** Two picks with one not loaded, over the commit; loading it closes the gap. */
  async function openOverNote() {
    const pane = await mountOn(B);
    pane.show({ hash: B, picks: notLoaded(A, B) });
    await tick(1000);
    await openMenu();
    return pane;
  }

  it("closes at the start of a hold, with focus on the pane, and stays closed after it", async () => {
    const pane = await openOverNote();
    const items = screen.getAllByRole("menuitem");
    pane.show({ hash: B, picks: run(0, 1) });
    expect(painted()).toContain("held");
    await tick(50);
    expect(menu()).toBeNull();
    expect(items.some((el) => el.isConnected)).toBe(false);
    expect(document.activeElement).toBe(host());
    // The picks go back to one commit, which ends the hold at once.
    pane.show({ hash: B, picks: { hashes: [B], anchor: B, unbroken: true } });
    await tick(1000);
    expect(painted()).toBe(ONE(B));
    expect(menu()).toBeNull();
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(useConfirm.getState().request).toBeNull();
  });

  it("stays closed through a range and back, and reads no operation for it", async () => {
    const pane = await openOverNote();
    expect(gitOpState).toHaveBeenCalled();
    vi.mocked(gitOpState).mockClear();
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST);
    await flush();
    expect(painted()).toBe(MANY([A, B]));
    expect(document.activeElement).toBe(host());
    pane.show({ hash: B });
    act(() => void client.invalidateQueries({ queryKey: ["repo", REPO] }));
    await tick(1000);
    expect(painted()).toBe(ONE(B));
    expect(menu()).toBeNull();
    expect(gitOpState).not.toHaveBeenCalled();
  });

  it("closes when a range takes the commit's place with no hold between", async () => {
    answer = () => ({ kind: "unrelated" });
    const pane = await mountOn(B);
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST);
    await flush();
    expect(painted()).toContain(UNRELATED(2));
    await openMenu();
    watch();
    answer = (ids) => rangeOf(ids);
    act(() => void client.invalidateQueries({ queryKey: ["repo", REPO] }));
    await tick(300);
    expect(frames).toEqual([`${UNRELATED(2)} | ${ONE(B)}`, MANY([A, B])]);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(host());
  });

  it("leaves focus where the user put it meanwhile", async () => {
    const pane = await openOverNote();
    const row = screen.getByText("a row in the list");
    act(() => row.focus());
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(50);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(row);
  });

  it("stays open through a refresh that changes nothing", async () => {
    const pane = await openOverNote();
    const lit = document.activeElement;
    act(() => void client.invalidateQueries({ queryKey: ["repo", REPO] }));
    pane.show({ hash: B, picks: notLoaded(A, B) });
    await tick(1000);
    expect(menu()).toBeVisible();
    expect(document.activeElement).toBe(lit);
  });

  it("gives focus back to its button when the user closes it", async () => {
    await openOverNote();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await tick(200);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  /** The host of the commit view, which its content's arms share. */
  const viewHost = () =>
    Array.from(
      document.querySelectorAll<HTMLElement>("[data-focus-rescue]"),
    ).at(-1);
  /** The commit view as Compare hosts it: `interactive` left out. */
  async function mountView() {
    const view = (repo: string, hash: string) => (
      <QueryClientProvider client={client}>
        <CommitDetailView repoPath={repo} hash={hash} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(REPO, A));
    await act(() => vi.advanceTimersByTimeAsync(50));
    await openMenu();
    return (repo: string, hash: string) => rerender(view(repo, hash));
  }

  it("stays closed when another repository's commit loads in the view's place", async () => {
    const show = await mountView();
    const slow = deferred<void>();
    detailsGate[C] = slow.promise;
    act(() => useUiStore.setState((s) => ({ repoVisit: s.repoVisit + 1 })));
    show(OTHER_REPO, C);
    await tick(200);
    expect(screen.queryByRole("button", { name: "Commit actions" })).toBeNull();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(viewHost());
    await act(async () => slow.resolve());
    await tick(300);
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(viewHost());
  });

  it("stays closed when Retry brings back a commit that failed to load", async () => {
    const show = await mountView();
    detailsGate[C] = Promise.reject(new Error("no"));
    show(REPO, C);
    await tick(200);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(viewHost());
    delete detailsGate[C];
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await tick(300);
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(viewHost());
  });

  it("stays closed when the pane moves to another repository's commit", async () => {
    const pane = await mountOn(A);
    await openMenu();
    act(() => useUiStore.setState((s) => ({ repoVisit: s.repoVisit + 1 })));
    pane.show({ hash: C, repo: OTHER_REPO });
    expect(painted()).toBe("loading a commit");
    await tick(500);
    expect(painted()).toBe(ONE(C));
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(viewHost());
  });

  const lone = (hash: string): CommitPicks => ({
    hashes: [hash],
    anchor: hash,
    unbroken: true,
  });
  /** The pane on the real store's selection, with the app's keys and Back. */
  function LivePane() {
    useHotkeysListener();
    useNavHistoryActions();
    const hash = useUiStore((s) => s.selectedCommitHash);
    const picks = useUiStore((s) => s.commitPicks);
    return <HistoryDetailPane repoPath={REPO} hash={hash} picks={picks} />;
  }
  async function mountLive(hash: string) {
    __resetNavHistoryForTests();
    useUiStore.setState(useUiStore.getInitialState(), true);
    const { openRepo, openCommit } = useUiStore.getState();
    openRepo({ root: REPO, name: "repo" });
    openCommit(hash);
    render(
      <QueryClientProvider client={client}>
        <button type="button">a row in the list</button>
        <LivePane />
      </QueryClientProvider>,
    );
    await flush();
  }
  /** Closed in the commit that changed the view: the popup itself only fades. */
  const expectClosed = () =>
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
  /** Opened again, the menu asks about `hash`. */
  async function expectActsOn(hash: string) {
    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Checkout commit" }));
    await tick(300);
    expect(useConfirm.getState().request?.title).toBe(
      `Check out commit ${hash.slice(0, 7)}?`,
    );
    act(() => useConfirm.getState().answer(false));
  }

  it.each([
    ["is cached", true],
    ["is slow to load", false],
  ])(
    "closes when an outside change takes its commit and the pick left %s",
    async (_, cached) => {
      await mountLive(cached ? C : A);
      const { openCommit, pickCommits, updateCommitPicks } =
        useUiStore.getState();
      act(() => openCommit(A));
      const slow = deferred<void>();
      if (!cached) detailsGate[C] = slow.promise;
      act(() => pickCommits(A, gapped(A, C)));
      await tick(300);
      await openMenu();
      act(() =>
        updateCommitPicks(REPO, (picks) =>
          picksWithout(picks, (hash) => hash === A),
        ),
      );
      expect(useUiStore.getState().selectedCommitHash).toBe(C);
      expectClosed();
      await tick(300);
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(trigger());
      await act(async () => slow.resolve());
      await tick(300);
      expect(painted()).toBe(ONE(C));
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(trigger());
      expect(useConfirm.getState().request).toBeNull();
      await expectActsOn(C);
    },
  );

  it("closes on Go back and Go forward by key, and never reopens on the commit it was opened on", async () => {
    await mountLive(A);
    act(() => useUiStore.getState().openCommit(B));
    await tick(300);
    const chord = async (key: string, to: string) => {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key,
        code: key,
        altKey: true,
      });
      expect(useUiStore.getState().selectedCommitHash).toBe(to);
      expectClosed();
      await tick(300);
      expect(painted()).toBe(ONE(to));
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(trigger());
    };
    await openMenu();
    await chord("ArrowLeft", A);
    await chord("ArrowRight", B);
    await openMenu();
    await chord("ArrowLeft", A);
    await openMenu();
    await chord("ArrowRight", B);
    await expectActsOn(B);
  });

  it.each(["Enter", " "])(
    "runs no item for %j pressed as it closes over another commit",
    async (key) => {
      const pane = await mountOn(A);
      await openMenu();
      const item = screen.getByRole("menuitem", { name: "Checkout commit" });
      act(() => item.focus());
      pane.show({ hash: C, picks: lone(C) });
      expectClosed();
      expect(item.isConnected).toBe(true);
      fireEvent.keyDown(item, { key });
      fireEvent.keyUp(item, { key });
      await tick(300);
      expect(menu()).toBeNull();
      expect(useConfirm.getState().request).toBeNull();
    },
  );

  it("closes over another commit without taking focus the user moved", async () => {
    const pane = await mountOn(A);
    await openMenu();
    const row = screen.getByText("a row in the list");
    act(() => row.focus());
    pane.show({ hash: C, picks: lone(C) });
    expectClosed();
    await tick(300);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(row);
    pane.show({ hash: A, picks: lone(A) });
    await tick(300);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(row);
  });

  it.each([
    ["the same folder", REPO],
    ["another folder that holds it too", OTHER_REPO],
  ])("closes over the same commit in a new visit to %s", async (_, repo) => {
    const pane = await mountOn(A, { repo });
    pane.show({ hash: A });
    await tick(300);
    await openMenu();
    act(() => {
      useUiStore.setState((s) => ({ repoVisit: s.repoVisit + 1 }));
      pane.show({ hash: A, repo });
    });
    expect(painted()).toBe(ONE(A));
    expectClosed();
    await tick(300);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    await expectActsOn(A);
  });
});

describe("a slow or failed read", () => {
  it("drops the held view 400 ms after the picks rest, for good", async () => {
    answer = () => new Promise<never>(() => undefined);
    const pane = await mountOn(A);
    press("ArrowDown", { shiftKey: true });
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(1000);
    release("ArrowDown");
    await tick(REST + 390);
    expect(frames).toEqual([ONE(A), `held | ${ONE(A)}`]);
    await tick(10);
    expect(painted()).toBe("loading");
    // The frame's own status, not one inside a busy box.
    expect(frame()).not.toHaveAttribute("aria-busy");
    pane.show({ hash: C, picks: run(0, 2) });
    await tick(1000);
    expect(frames).toEqual([ONE(A), `held | ${ONE(A)}`, "loading"]);
    pane.show({ hash: C });
    await flush();
    expect(painted()).toBe(ONE(C));
  });

  it("says why it failed, and Retry reads again with focus kept in the pane", async () => {
    const first = deferred<CommitRange>();
    const second = deferred<CommitRange>();
    answer = () => first.promise;
    const pane = await mountOn(A);
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST + 500);
    await act(async () =>
      first.reject({ kind: "git", message: "bad object b2" }),
    );
    await flush();
    expect(frames).toEqual([ONE(A), `held | ${ONE(A)}`, "loading", "failed"]);
    expect(frame()).toHaveTextContent("bad object b2");
    expect(announced()).toBe("Could not load these commits");

    answer = () => second.promise;
    const retry = screen.getByRole("button", { name: "Retry" });
    act(() => retry.focus());
    fireEvent.click(retry);
    await flush();
    expect(painted()).toBe("loading");
    expect(document.activeElement).toBe(host());
    await act(async () => second.resolve(rangeOf([A, B])));
    await flush();
    expect(painted()).toBe(MANY([A, B]));
    expect(document.activeElement).toBe(host());
    expect(reads()).toMatchObject({ range: 2, rangeFiles: 1 });
    expect(announced()).toBe("2 commits");
  });

  it("goes from a held view straight to the failed arm when the failure is quick", async () => {
    answer = () => Promise.reject({ kind: "git", message: "bad object b2" });
    const pane = await mountOn(A);
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST);
    await flush();
    expect(frames).toEqual([ONE(A), `held | ${ONE(A)}`, "failed"]);
    // Never kept: the next picks wait over the loading frame.
    answer = (ids) => rangeOf(ids);
    pane.show({ hash: C, picks: run(0, 2) });
    expect(painted()).toBe("loading");
    await tick(REST);
    await flush();
    expect(painted()).toBe(MANY([A, B, C]));
  });

  it("leaves a failed file list to the range view, whose Retry is no new wait", async () => {
    rangeFiles = () => Promise.reject({ kind: "git", message: "no tree" });
    const pane = await mountOn(A);
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST);
    await flush();
    expect(painted()).toBe("failed");
    expect(announced()).toBe("Could not load these commits");
    const again = deferred<RangeFile[]>();
    rangeFiles = () => again.promise;
    const retry = screen.getByRole("button", { name: "Retry" });
    act(() => retry.focus());
    fireEvent.click(retry);
    watch();
    await tick(600);
    expect(frames).toEqual(["failed", "loading"]);
    expect(host().contains(document.activeElement)).toBe(true);
    await act(async () => again.resolve([rangeFile("src/back.ts")]));
    await flush();
    expect(painted()).toBe("2 commits | src/back.ts");
    expect(announced()).toBe("2 commits");
  });
});

describe("from a range to another commit", () => {
  /** On a range whose hidden commit view last showed A, with every different
   *  diff and frame recorded from here. */
  const onRange = () => mountOnRange(0, 2);
  const OLD = MANY([A, B, C]);
  const one = (hash: string): Shown => ({
    hash,
    picks: { hashes: [hash], anchor: hash, unbroken: true },
  });
  const ofA = () =>
    [...frames, ...diffs].filter((f) => /subject a1|src.a1-|^a1:/.test(f));

  it("dims the range until the commit's title and files are in, and reads each once, at once", async () => {
    const pane = await onRange();
    const late = deferred<void>();
    diffGate[D] = late.promise;
    pane.show(one(D));
    await flush();
    expect(frames).toEqual([OLD, `held | ${OLD}`, ONE(D)]);
    await tick(300);
    // Its own diff still loads: blank, never the last commit's.
    expect(diffOf()).toBe("");
    await act(async () => late.resolve());
    await flush();
    expect(diffOf()).toBe("d4:src/d4-1.ts");
    expect(ofA()).toEqual([]);
    expect(reads()).toEqual({ ...NO_READS, details: 1, files: 1 });
    expect(
      vi.mocked(gitCommitFileDiff).mock.calls.filter(([, h]) => h === D),
    ).toHaveLength(1);
  });

  it("waits for the slower of the two reads", async () => {
    const pane = await onRange();
    const late = deferred<void>();
    filesGate[D] = late.promise;
    pane.show(one(D));
    await tick(200);
    expect(painted()).toBe(`held | ${OLD}`);
    await act(async () => late.resolve());
    await flush();
    expect(frames).toEqual([OLD, `held | ${OLD}`, ONE(D)]);
  });

  it("goes to the commit's own loading state after 400 ms, with focus kept in the pane", async () => {
    const pane = await onRange();
    act(() => visible("[data-path]")[0].focus());
    const late = deferred<void>();
    detailsGate[D] = late.promise;
    pane.show(one(D));
    expect(host().contains(document.activeElement)).toBe(true);
    await tick(390);
    expect(painted()).toBe(`held | ${OLD}`);
    await tick(10);
    expect(painted()).toBe("loading a commit");
    expect(host().contains(document.activeElement)).toBe(true);
    await tick(500);
    await act(async () => late.resolve());
    await flush();
    expect(frames).toEqual([OLD, `held | ${OLD}`, "loading a commit", ONE(D)]);
    expect(ofA()).toEqual([]);
    // The commit view's own landing, or the pane's.
    expect(
      document.activeElement?.matches("[data-commit-detail-focus-host]"),
    ).toBe(true);
    expect(isRendered(document.activeElement as Element)).toBe(true);
    expect(reads()).toEqual({ ...NO_READS, details: 1, files: 1 });
  });

  it("shows a commit already read with no dimmed frame", async () => {
    const pane = mount({ hash: D });
    await flush();
    pane.show(one(A));
    await flush();
    pane.show({ hash: C, picks: run(0, 2) });
    await tick(REST);
    await flush();
    expect(painted()).toBe(OLD);
    clearReads();
    watch();
    pane.show(one(D));
    await flush();
    expect(frames).toEqual([OLD, ONE(D)]);
    expect(ofA()).toEqual([]);
    expect(reads()).toEqual(NO_READS);
  });

  describe.each(["details", "files"] as const)(
    "back on a commit left before its %s were in",
    (slow) => {
      /** A on screen, B clicked with a read still out, then a range over it. */
      const leftEarly = async () => {
        const gate = slow === "details" ? detailsGate : filesGate;
        const pane = await mountOn(A);
        const late = deferred<void>();
        gate[B] = late.promise;
        pane.show(one(B));
        await flush();
        pane.show({ hash: C, picks: run(1, 2) });
        await tick(REST);
        await flush();
        expect(painted()).toBe(MANY([B, C]));
        watch();
        return { pane, gate, late };
      };

      it("keeps the range until they are, and never shows the commit before", async () => {
        const { pane, late } = await leftEarly();
        pane.show(one(B));
        await tick(300);
        expect(painted()).toBe(`held | ${MANY([B, C])}`);
        await act(async () => late.resolve());
        await flush();
        expect(frames).toEqual([
          MANY([B, C]),
          `held | ${MANY([B, C])}`,
          ONE(B),
        ]);
        expect(frames.filter((f) => /a1/.test(f))).toEqual([]);
        expect(reads()).toMatchObject({ details: 1, files: 1 });
      });

      it("shows its loading state past the bound, then its error if they fail", async () => {
        const { pane, gate, late } = await leftEarly();
        pane.show(one(B));
        await tick(500);
        expect(painted()).toBe("loading a commit");
        // The view reads it once more, over its own loading state too.
        const again = deferred<void>();
        gate[B] = again.promise;
        await act(async () => late.reject({ kind: "git", message: "bad" }));
        await tick(300);
        expect(painted()).toBe("loading a commit");
        await act(async () => again.reject({ kind: "git", message: "bad" }));
        await tick(500);
        expect(painted()).toBe("failed commit");
        expect([...frames, ...diffs].filter((f) => /a1/.test(f))).toEqual([]);
      });
    },
  );

  it("waits for a commit it had once its reads were dropped, and keeps the open file", async () => {
    const pane = await mountOn(A);
    fireEvent.click(visible('[data-path="src/a1-2.ts"]')[0]);
    await tick(500);
    pane.show({ hash: C, picks: run(0, 2) });
    await tick(REST);
    await flush();
    // As the cache does once nothing has shown them for a while.
    client.removeQueries({ queryKey: ["repo", REPO, "commit", A] });
    clearReads();
    const late = deferred<void>();
    detailsGate[A] = late.promise;
    watch();
    pane.show(one(A));
    await tick(300);
    await act(async () => late.resolve());
    await flush();
    expect(frames).toEqual([OLD, `held | ${OLD}`, ONE(A)]);
    expect(diffOf()).toBe("a1:src/a1-2.ts");
    expect(reads()).toEqual({ ...NO_READS, details: 1, files: 1 });
  });

  it("reads a failed commit again when it is returned to, and ends in the error or the commit", async () => {
    const pane = await onRange();
    detailsGate[D] = Promise.reject({ kind: "git", message: "bad object" });
    pane.show(one(D));
    await tick(300);
    expect(painted()).toBe("failed commit");
    const back = async () => {
      pane.show({ hash: C, picks: run(0, 2) });
      await tick(REST);
      await flush();
      expect(painted()).toBe(OLD);
      pane.show(one(D));
      await tick(1000);
    };
    await back();
    expect(painted()).toBe("failed commit");
    delete detailsGate[D];
    await back();
    expect(painted()).toBe(ONE(D));
    expect(ofA()).toEqual([]);
  });

  it("shows the commit it had before the range at once, with no read", async () => {
    const pane = await onRange();
    pane.show(one(A));
    expect(painted()).toBe(ONE(A));
    await tick(500);
    expect(frames).toEqual([OLD, ONE(A)]);
    expect(reads()).toEqual(NO_READS);
  });

  it("counts the 400 ms from the first commit while Down is held", async () => {
    const pane = await onRange();
    const gates = [D, E, F].map((hash) => {
      const late = deferred<void>();
      detailsGate[hash] = late.promise;
      return late;
    });
    press("ArrowDown");
    pane.show(one(D));
    await tick(150);
    press("ArrowDown", { repeat: true });
    pane.show(one(E));
    await tick(150);
    press("ArrowDown", { repeat: true });
    pane.show(one(F));
    await tick(90);
    expect(painted()).toBe(`held | ${OLD}`);
    await tick(10);
    expect(painted()).toBe("loading a commit");
    // An answer for a commit the user has left shows nothing.
    await act(async () => gates[0].resolve());
    await flush();
    expect(painted()).toBe("loading a commit");
    await act(async () => gates[2].resolve());
    await flush();
    expect(frames).toEqual([OLD, `held | ${OLD}`, "loading a commit", ONE(F)]);
    expect(ofA()).toEqual([]);
    expect(reads()).toEqual({ ...NO_READS, details: 3, files: 3 });
  });

  it("keeps the range under a gaps line's commit too, then the line over its loading state", async () => {
    const pane = await onRange();
    const late = deferred<void>();
    detailsGate[D] = late.promise;
    pane.show({ hash: D, picks: gapped(A, B, D) });
    await tick(390);
    expect(painted()).toBe(`held | ${OLD}`);
    // Not said over a view it isn't about.
    expect(announced()).toBe("");
    await tick(10);
    expect(announced()).toBe(GAPS(3));
    await act(async () => late.resolve());
    await flush();
    expect(frames).toEqual([
      OLD,
      `held | ${OLD}`,
      `${GAPS(3)} | loading a commit`,
      `${GAPS(3)} | ${ONE(D)}`,
    ]);
    expect(ofA()).toEqual([]);
  });

  it.each([
    ["the loading frame", () => new Promise<never>(() => undefined), "loading"],
    [
      "the failed arm",
      () => Promise.reject({ kind: "git", message: "no" }),
      "failed",
    ],
  ])(
    "goes from %s to the commit's own loading state at once",
    async (_name, answers, arm) => {
      answer = answers;
      const pane = await mountOn(A);
      pane.show({ hash: B, picks: run(0, 1) });
      await tick(REST + 500);
      expect(painted()).toBe(arm);
      clearReads();
      watch();
      const late = deferred<void>();
      detailsGate[D] = late.promise;
      pane.show(one(D));
      expect(painted()).toBe("loading a commit");
      await tick(300);
      await act(async () => late.resolve());
      await flush();
      expect(frames).toEqual([arm, "loading a commit", ONE(D)]);
      expect(ofA()).toEqual([]);
      expect(reads()).toEqual({ ...NO_READS, details: 1, files: 1 });
    },
  );

  describe.each(["details", "files"] as const)(
    "when the commit's %s can't be read",
    (failing) => {
      it.each<[string, (pane: ReturnType<typeof mount>) => void]>([
        [
          "Retry",
          () => fireEvent.click(screen.getByRole("button", { name: "Retry" })),
        ],
        [
          "a refresh of the repository",
          () =>
            act(
              () => void client.invalidateQueries({ queryKey: ["repo", REPO] }),
            ),
        ],
        [
          "the tab shown again",
          (pane) => {
            pane.show({ ...one(D), active: false });
            pane.show(one(D));
          },
        ],
      ])(
        "says so, then loads it after %s, with nothing of the commit before",
        async (_name, again) => {
          const gate = failing === "details" ? detailsGate : filesGate;
          const pane = await onRange();
          gate[D] = Promise.reject({ kind: "git", message: "bad object" });
          pane.show(one(D));
          await tick(300);
          expect(painted()).toBe("failed commit");
          expect(frames.slice(0, 2)).toEqual([OLD, `held | ${OLD}`]);
          const before = reads();
          const late = deferred<void>();
          gate[D] = late.promise;
          again(pane);
          await tick(300);
          expect(painted()).toBe("loading a commit");
          await act(async () => late.resolve());
          await flush();
          expect(painted()).toBe(ONE(D));
          expect(diffOf()).toBe("d4:src/d4-1.ts");
          expect(ofA()).toEqual([]);
          // Read for the wait, and once more by the view.
          expect(before).toEqual({
            ...NO_READS,
            details: 1,
            files: 1,
            [failing]: 2,
          });
        },
      );
    },
  );

  it("shows the commit's loading state first when the 400 ms passed while hidden", async () => {
    const pane = await onRange();
    detailsGate[D] = new Promise(() => undefined);
    pane.show(one(D));
    await tick(100);
    pane.show({ ...one(D), active: false });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    frames = [];
    pane.show(one(D));
    await tick(500);
    expect(frames).toEqual(["loading a commit"]);
  });

  it("keeps the last commit on screen between two single commits, before a range and after", async () => {
    const pane = await mountOn(A);
    const step = async (from: string, to: string) => {
      const late = deferred<void>();
      detailsGate[to] = late.promise;
      filesGate[to] = late.promise;
      watch();
      pane.show(one(to));
      await tick(700);
      expect(frames).toEqual([ONE(from)]);
      expect(diffs).toEqual([
        `${from.slice(0, 2)}:src/${from.slice(0, 2)}-1.ts`,
      ]);
      await act(async () => late.resolve());
      await flush();
      expect(painted()).toBe(ONE(to));
    };
    await step(A, B);
    pane.show({ hash: C, picks: run(0, 2) });
    await tick(REST);
    await flush();
    pane.show(one(D));
    await flush();
    expect(painted()).toBe(ONE(D));
    await step(D, E);
    await step(E, F);
  });
});

describe("focus", () => {
  it("leaves the list's row alone through a hold and the range's arrival", async () => {
    const pane = await mountOn(A);
    const row = screen.getByRole("button", { name: "a row in the list" });
    act(() => row.focus());
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(REST);
    await flush();
    expect(painted()).toBe(MANY([A, B]));
    expect(document.activeElement).toBe(row);
  });

  it("never drops focus that was in the commit the range replaced", async () => {
    const pane = await mountOn(A);
    act(() => visible("[data-path]")[0].focus());
    pane.show({ hash: B, picks: run(0, 1) });
    expect(host().contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.closest("[inert]")).toBeNull();
    await tick(REST);
    await flush();
    expect(painted()).toBe(MANY([A, B]));
    expect(document.activeElement).toBe(host());
  });
});

describe("picks an earlier visit to History left", () => {
  it.each([
    ["neighbors", run(0, 1)],
    ["with gaps", gapped(A, C)],
  ])("counts none that were there at mount, %s", async (_name, left) => {
    const pane = mount({ hash: B, picks: left });
    look();
    await tick(1000);
    pane.show({ hash: B, picks: null });
    await tick(1000);
    expect(frames.filter((f) => /held|No single|commits/.test(f))).toEqual([]);
    expect(painted()).toBe(ONE(B));
    expect(reads()).toMatchObject({ range: 0, rangeFiles: 0 });
    expect(announced()).toBe("");
    watch();
    pane.show({ hash: C, picks: run(1, 2) });
    await tick(REST);
    await flush();
    expect(frames).toEqual([ONE(B), `held | ${ONE(B)}`, MANY([B, C])]);
  });

  beforeEach(() => {
    frames = [];
  });
});

describe("another repository", () => {
  const visit = (n: number) =>
    act(() => useUiStore.setState({ repoVisit: 100 + n }));

  it("keeps nothing of the old one, and starts no read its wait was for", async () => {
    visit(0);
    const pane = await mountOnRange(0, 1);
    pane.show({ hash: D, picks: run(0, 3) });
    await tick(100);
    // The two change in one store write.
    act(() => useUiStore.setState({ repoVisit: 101 }));
    frames = [];
    pane.show({ hash: E, repo: OTHER_REPO });
    await tick(1000);
    expect(frames.filter((f) => /held|commits/.test(f))).toEqual([]);
    expect(painted()).toBe(ONE(E));
    expect(announced()).toBe("");
    expect(reads()).toMatchObject({ range: 0, rangeFiles: 0 });
    expect(vi.mocked(gitCommitDetails).mock.calls).toEqual([[OTHER_REPO, E]]);
  });

  it("waits afresh for the same ids in another folder, over the loading frame", async () => {
    visit(0);
    const pane = await mountOnRange(0, 1);
    const late = deferred<CommitRange>();
    answer = () => late.promise;
    frames = [];
    act(() => useUiStore.setState({ repoVisit: 101 }));
    frames = [];
    pane.show({ hash: B, picks: run(0, 1), repo: OTHER_REPO });
    expect(announced()).toBe("");
    await tick(REST - 10);
    expect(reads()).toEqual(NO_READS);
    await tick(110);
    expect(frames).toEqual(["loading"]);
    expect(vi.mocked(gitCommitRange).mock.calls).toEqual([
      [OTHER_REPO, [A, B]],
    ]);
    await act(async () => late.resolve(rangeOf([A, B])));
    await flush();
    expect(frames).toEqual(["loading", MANY([A, B])]);
  });
});

describe("the tab hidden and shown again", () => {
  it("brings a painted range back as it was", async () => {
    const pane = await mountOnRange(0, 1);
    const picks = run(0, 1);
    pane.show({ hash: B, picks, active: false });
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    frames = [];
    pane.show({ hash: B, picks });
    await tick(1000);
    expect(frames).toEqual([MANY([A, B])]);
    expect(reads()).toEqual(NO_READS);
  });

  it.each([
    ["after a click", false],
    ["with a key down", true],
  ])(
    "starts no read while hidden, and waits again once shown, %s",
    async (_name, held) => {
      const pane = await mountOn(A);
      const picks = run(0, 1);
      if (held) press("ArrowDown", { shiftKey: true });
      pane.show({ hash: B, picks });
      await tick(100);
      pane.show({ hash: B, picks, active: false });
      // Released elsewhere: the pane hears nothing while hidden.
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(reads()).toEqual(NO_READS);
      pane.show({ hash: B, picks });
      expect(painted()).toBe(`held | ${ONE(A)}`);
      await tick(REST - 10);
      expect(reads()).toEqual(NO_READS);
      await tick(10);
      await flush();
      expect(painted()).toBe(MANY([A, B]));
    },
  );

  it("shows the loading frame first when the bound passed while hidden", async () => {
    answer = () => new Promise<never>(() => undefined);
    const pane = await mountOn(A);
    const picks = run(0, 1);
    pane.show({ hash: B, picks });
    await tick(REST + 100);
    expect(painted()).toBe(`held | ${ONE(A)}`);
    pane.show({ hash: B, picks, active: false });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    frames = [];
    pane.show({ hash: B, picks });
    await tick(500);
    expect(frames).toEqual(["loading"]);
  });
});

describe("what a screen reader hears", () => {
  it("says nothing through a held key, then the range and its lines once", async () => {
    answer = (ids) =>
      rangeOf(ids, { notSelected: group([E]), leftOut: group([F]) });
    const pane = await mountOn(A);
    const changes: (string | undefined)[] = [];
    const observer = new MutationObserver(() =>
      changes.push(announced() ?? ""),
    );
    observer.observe(
      host().querySelector(':scope > [role="status"]') as HTMLElement,
      { childList: true, characterData: true, subtree: true },
    );
    press("ArrowDown", { shiftKey: true });
    pane.show({ hash: B, picks: run(0, 1) });
    await tick(600);
    pane.show({ hash: D, picks: gapped(A, B, D) });
    await tick(300);
    expect(painted()).toContain(GAPS(3));
    expect(announced()).toBe("");
    pane.show({ hash: C, picks: run(0, 2) });
    release("ArrowDown");
    await tick(REST);
    await flush();
    const said = `4 commits. Also in this diff, not selected: ${E.slice(0, 7)} subject e5. Selected, not in this diff: ${F.slice(0, 7)} subject f6`;
    pane.show({ hash: C, picks: run(0, 2) });
    await tick(500);
    expect(changes).toEqual([said]);
    // Outside the inert frame and its busy parent.
    expect(frame().querySelector("[role=status]")).not.toHaveTextContent(said);
    pane.show({ hash: C });
    expect(announced()).toBe("");
    observer.disconnect();
  });

  it("reads another range of the same size as new", async () => {
    const pane = await mountOn(C);
    const changes: (string | undefined)[] = [];
    const observer = new MutationObserver(() => changes.push(announced()));
    observer.observe(
      host().querySelector(':scope > [role="status"]') as HTMLElement,
      { childList: true, characterData: true, subtree: true },
    );
    for (const from of [0, 1]) {
      pane.show({ hash: ROWS[from + 2], picks: run(from, from + 2) });
      await tick(REST - 10);
      expect(announced()).toBe("");
      await tick(1000);
      expect(painted()).toBe(MANY(ROWS.slice(from, from + 3)));
    }
    // A log answer that keeps them, a refresh and a tab switch say nothing more.
    pane.show({ hash: D, picks: run(1, 3) });
    act(() => void client.invalidateQueries({ queryKey: ["repo", REPO] }));
    await tick(1000);
    pane.show({ hash: D, picks: run(1, 3), active: false });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    pane.show({ hash: D, picks: run(1, 3) });
    await tick(1000);
    expect(changes).toEqual(["3 commits", "", "3 commits"]);
    observer.disconnect();
  });

  it("says a range that changed under the same picks once, and nothing between", async () => {
    await mountOnRange(0, 1);
    const changes: (string | undefined)[] = [];
    const observer = new MutationObserver(() => changes.push(announced()));
    observer.observe(
      host().querySelector(':scope > [role="status"]') as HTMLElement,
      { childList: true, characterData: true, subtree: true },
    );
    answer = (ids) =>
      rangeOf(ids, { from: oid("77"), notSelected: group([E]) });
    for (let i = 0; i < 2; i++) {
      act(() => void client.invalidateQueries({ queryKey: ["repo", REPO] }));
      await tick(1000);
    }
    expect(changes).toEqual([
      `3 commits. Also in this diff, not selected: ${E.slice(0, 7)} subject e5`,
    ]);
    observer.disconnect();
  });

  it("reads the no-single-diff line once the picks rest", async () => {
    const pane = await mountOn(D);
    pane.show({ hash: D, picks: gapped(A, D) });
    expect(announced()).toBe("");
    await tick(REST);
    expect(announced()).toBe(GAPS(2));
  });
});
