// A diff keeps its rows when its tab is hidden and shown again. Vitest is the
// layer for it: without its patch the diff library's effect cleanup spares a
// development build, so running the app in development can't show the failure.
import { multiSelectClassNames } from "@git-diff-view/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  Component,
  type ComponentProps,
  type ReactNode,
  useState,
} from "react";
import {
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  FILE_FILTER_SURFACES,
  useFileFilterStore,
  useFileListFilter,
} from "@/components/use-file-list-filter";
import { useFoldHidden } from "@/components/use-file-list-tree";
import { DiffContent, type LineWidget } from "@/features/diff/DiffSurface";
import { DiffViewer } from "@/features/diff/DiffViewer";
import { SPLIT_MIN_CONTAINER_PX } from "@/features/diff/split-threshold";
import { PrFilesPane, prFilesEntity } from "@/features/pulls/RemotePrViewParts";
import { ReviewComposer } from "@/features/pulls/ReviewComposer";
import { TabPanel } from "@/features/repository/TabPanel";
import { AgentTranscript } from "@/features/sessions/AgentTranscript";
import {
  type FileBytes,
  forgeStatus,
  gitApplyPartial,
  gitBlobSizes,
  gitDiffFile,
  gitFileBase64,
  gitObjectsPresent,
  gitSessionFileDiff,
  gitStatus,
} from "@/lib/git/api";
import type {
  FileDiff,
  ForgeStatus,
  RepoStatus,
  ReviewThreadOut,
} from "@/lib/git/types";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { bodies, renderBody } from "./anchor-bodies";
import { stubCanvas } from "./canvas-stub";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitApplyPartial: vi.fn(),
  gitBlobSizes: vi.fn(),
  gitDiffFile: vi.fn(),
  gitFileBase64: vi.fn(),
  gitObjectsPresent: vi.fn(),
  gitSessionFileDiff: vi.fn(),
  gitStatus: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

/** The width every measured pane reports, moved by a test as a resize does. */
const pane = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let width = 0;
  return {
    width: () => width,
    resize(next: number) {
      width = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});
vi.mock("@/lib/use-container-width", async () => {
  const { useSyncExternalStore } = await import("react");
  const ref = () => undefined;
  return {
    useContainerWidth: () => [
      ref,
      useSyncExternalStore(pane.subscribe, pane.width),
    ],
  };
});

beforeAll(stubCanvas);
// Each case mounts a real diff and re-lays it several times.
vi.setConfig({ testTimeout: 30_000 });
// jsdom has no layout: the editors scroll themselves into view on focus.
Element.prototype.scrollIntoView = vi.fn();

type Layout = "unified" | "split";
const LAYOUTS: Layout[] = ["unified", "split"];
const other = (layout: Layout): Layout =>
  layout === "split" ? "unified" : "split";

const WIDE = SPLIT_MIN_CONTAINER_PX + 500;
const NARROW = SPLIT_MIN_CONTAINER_PX - 100;

const REPO = "/repo";
const PATH = "src/reshow.txt";
// Lines are `c<n>;`, so no line's text holds another's.
const OLD = Array.from({ length: 40 }, (_, i) => `c${i + 1};\n`).join("");
const NEW = OLD.replace("c10;\n", "C10;\n").replace("c30;\n", "C30;\n");
const hunk = (at: number) => [
  `@@ -${at - 3},7 +${at - 3},7 @@`,
  ...[at - 3, at - 2, at - 1].map((n) => ` c${n};`),
  `-c${at};`,
  `+C${at};`,
  ...[at + 1, at + 2, at + 3].map((n) => ` c${n};`),
];
const TEXT = `${[
  `diff --git a/${PATH} b/${PATH}`,
  "index 1111aaa..2222bbb 100644",
  `--- a/${PATH}`,
  `+++ b/${PATH}`,
  ...hunk(10),
  ...hunk(30),
].join("\n")}\n`;
const DIFF: FileDiff = {
  filePath: PATH,
  text: TEXT,
  isBinary: false,
  isTruncated: false,
};
/** Every line of the file the two hunks leave out. */
const OUTSIDE = Array.from({ length: 40 }, (_, i) => i + 1).filter(
  (n) => Math.abs(n - 10) > 3 && Math.abs(n - 30) > 3,
);

let client: QueryClient;
let stored: AppSettings;

beforeEach(() => {
  vi.clearAllMocks();
  pane.resize(WIDE);
  stored = DEFAULT_SETTINGS;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useFileFilterStore.setState({ texts: {} });
  useUiStore.setState({
    selectedFile: { path: PATH, staged: false, untracked: false },
  });
  vi.mocked(loadSettings).mockImplementation(async () => stored);
  vi.mocked(gitDiffFile).mockResolvedValue(DIFF);
  vi.mocked(gitSessionFileDiff).mockResolvedValue(DIFF);
  vi.mocked(gitBlobSizes).mockResolvedValue({ oldSize: null, newSize: 7 });
  vi.mocked(gitObjectsPresent).mockResolvedValue(false);
  vi.mocked(gitApplyPartial).mockResolvedValue(undefined);
  vi.mocked(gitFileBase64).mockImplementation(
    // The working tree reads as a null rev, the rendered diff's new side as B.
    async (_repo, rev) =>
      ({
        base64: btoa(rev === null || rev === "B" ? NEW : OLD),
        mime: null,
        tooLarge: false,
      }) as FileBytes,
  );
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "main", detached: false, oid: null, upstream: null },
    entries: [{ path: PATH, staged: null, unstaged: "modified" }],
  } as unknown as RepoStatus);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    ghAvailable: true,
    authenticated: true,
    remote: { host: "github.com", owner: "o", name: "r", url: "" },
  } as unknown as ForgeStatus);
});

/** What a view threw past its own handling, which would take the app down. */
class Escaped extends Component<
  { children: ReactNode },
  { error: string | null }
> {
  override state: { error: string | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error: error.message };
  }
  override render() {
    const { error } = this.state;
    return error === null ? (
      this.props.children
    ) : (
      <p data-testid="escaped">{error}</p>
    );
  }
}

/** Waits out the reads under way, then runs what React has queued. */
async function settle() {
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await act(async () => undefined);
}

const wrapper = () =>
  document.querySelector<HTMLElement>(".diff-tailwindcss-wrapper");
/** Whether the rows show `text` (their cells split a line into spans). */
const rowsShow = (text: string) => wrapper()?.textContent?.includes(text);

function drawnLayout() {
  if (document.querySelector(".unified-diff-table")) return "unified";
  return document.querySelector(".split-diff-view") ? "split" : "none";
}

/** What the diff shows now. */
const drawn = () => ({
  layout: drawnLayout(),
  rows: document.querySelectorAll("tr[data-line]").length,
  changes: ["C10;", "C30;"].filter(rowsShow),
  failed: document.body.textContent?.includes("couldn't be displayed"),
  threw: screen.queryByTestId("escaped")?.textContent ?? null,
});

async function expectDrawn(layout: Layout) {
  await waitFor(() =>
    expect(drawn()).toEqual({
      layout,
      rows: expect.any(Number),
      changes: ["C10;", "C30;"],
      failed: false,
      threw: null,
    }),
  );
  expect(drawn().rows).toBeGreaterThan(0);
}

/** Writes the app-wide layout setting, as any tab's toggle does. */
async function setLayout(layout: Layout) {
  stored = { ...stored, diffViewMode: layout };
  await act(async () => {
    client.setQueryData(settingsKeys.settings, stored);
  });
  await settle();
}

async function resize(width: number) {
  await act(async () => pane.resize(width));
  await settle();
}

/** Mounts `content` in a shown tab, its diff drawn in `layout`. */
async function open(
  content: ReactNode,
  layout: Layout,
  reach?: () => Promise<unknown>,
) {
  await setLayout(layout);
  const ui = (active: boolean) => (
    <QueryClientProvider client={client}>
      <TabPanel active={active}>
        <Escaped>{content}</Escaped>
      </TabPanel>
    </QueryClientProvider>
  );
  const view = render(ui(true));
  await reach?.();
  await expectDrawn(layout);
  await settle();
  const set = async (active: boolean) => {
    view.rerender(ui(active));
    await settle();
  };
  return {
    async hide() {
      await set(false);
      expect(wrapper()).not.toBeVisible();
    },
    async show() {
      await set(true);
      expect(wrapper()).toBeVisible();
    },
  };
}

type Tab = Awaited<ReturnType<typeof open>>;

/** Hides and shows the tab, and expects the diff it left. */
async function expectSurvives(tab: Tab) {
  const before = drawn();
  await tab.hide();
  await tab.show();
  await waitFor(() => expect(drawn()).toEqual(before));
}

async function expectFlips(from: Layout) {
  await setLayout(other(from));
  await expectDrawn(other(from));
}

const NOTE = bodies([
  { side: "new", line: 10, render: () => <p>A note on the line</p> },
]);
const note = () => screen.queryByText("A note on the line");

const rendered = (props: Partial<ComponentProps<typeof DiffContent>> = {}) => (
  <DiffContent
    filePath={PATH}
    data={DIFF}
    isPending={false}
    isError={false}
    renderAnchor={renderBody}
    {...props}
  />
);
const staging = () => <DiffViewer repoPath={REPO} />;

describe("a rendered diff in a tab hidden and shown again", () => {
  it.each(LAYOUTS)(
    "with a comment on a line, %s: keeps its rows and the comment, then switches layout",
    async (layout) => {
      const tab = await open(rendered({ lineAnchors: NOTE }), layout);
      expect(note()).toBeInTheDocument();
      await expectSurvives(tab);
      expect(note()).toBeInTheDocument();
      await expectFlips(layout);
      expect(note()).toBeInTheDocument();
    },
  );

  it.each(LAYOUTS)(
    "without a comment, %s: keeps its rows, then switches layout",
    async (layout) => {
      const tab = await open(rendered(), layout);
      await expectSurvives(tab);
      await expectFlips(layout);
    },
  );

  it("keeps a commented diff through two rounds, then switches layout", async () => {
    const tab = await open(rendered({ lineAnchors: NOTE }), "unified");
    await expectSurvives(tab);
    await expectSurvives(tab);
    expect(note()).toBeInTheDocument();
    await expectFlips("unified");
    expect(note()).toBeInTheDocument();
  });
});

const expands = () =>
  document.querySelectorAll<HTMLElement>('[title^="Expand"]');
/** The whole-file build is up once a gap can be expanded. */
const expandable = () =>
  waitFor(() => expect(expands().length).toBeGreaterThan(0), {
    timeout: 10_000,
  });

describe("the Changes staging viewer in a tab hidden and shown again", () => {
  it.each(LAYOUTS)(
    "the whole file read, %s: keeps both hunks' rows, then switches layout",
    async (layout) => {
      const tab = await open(staging(), layout, expandable);
      await expectSurvives(tab);
      await expectFlips(layout);
    },
  );

  it.each(LAYOUTS)(
    "the file's contents unavailable, %s: keeps both hunks' rows, then switches layout",
    async (layout) => {
      vi.mocked(gitFileBase64).mockResolvedValue({
        base64: null,
        mime: null,
        tooLarge: true,
      } as FileBytes);
      const tab = await open(staging(), layout);
      expect(expands()).toHaveLength(0);
      await expectSurvives(tab);
      await expectFlips(layout);
    },
  );
});

describe("a layout switched while the tab is hidden", () => {
  it.each(LAYOUTS)(
    "the rendered diff, left in %s, comes back in the other layout with its rows",
    async (layout) => {
      const tab = await open(rendered(), layout);
      await tab.hide();
      await setLayout(other(layout));
      await tab.show();
      await expectDrawn(other(layout));
    },
  );

  it.each(LAYOUTS)(
    "the staging viewer, left in %s, comes back in the other layout with its rows",
    async (layout) => {
      const tab = await open(staging(), layout, expandable);
      await tab.hide();
      await setLayout(other(layout));
      await tab.show();
      await expectDrawn(other(layout));
    },
  );
});

describe("a resize across the split threshold after the tab is shown again", () => {
  it.each([
    ["the rendered diff", rendered, undefined],
    ["the staging viewer", staging, expandable],
  ] as const)("%s keeps its rows both ways", async (_name, host, reach) => {
    const tab = await open(host(), "split", reach);
    await expectSurvives(tab);
    await resize(NARROW);
    await expectDrawn("unified");
    await resize(WIDE);
    await expectDrawn("split");
  });
});

describe("expanding a hunk around a hide", () => {
  /** The lines outside both hunks the rows show. */
  const revealed = () => OUTSIDE.filter((n) => rowsShow(`c${n};`));
  const expand = async () => {
    await act(async () => expands()[0]?.click());
    await waitFor(() => expect(revealed().length).toBeGreaterThan(0));
  };
  const hosts = [
    [
      "the rendered diff",
      () =>
        rendered({
          repoPath: REPO,
          contentRevs: { oldRev: "A", newRev: "B" },
        }),
    ],
    ["the staging viewer", staging],
  ] as const;

  it.each(hosts)(
    "%s: an expand after the tab is shown again reveals the lines around the hunk",
    async (_name, host) => {
      const tab = await open(host(), "unified", expandable);
      expect(revealed()).toEqual([]);
      await expectSurvives(tab);
      await expand();
      await expectDrawn("unified");
    },
  );

  it.each(hosts)(
    "%s: lines revealed before the hide stay revealed, and through a layout switch and back",
    async (_name, host) => {
      const tab = await open(host(), "unified", expandable);
      await expand();
      const shown = revealed();
      await expectSurvives(tab);
      expect(revealed()).toEqual(shown);
      // The library keeps what an expand revealed per layout.
      await expectFlips("unified");
      await expectFlips("split");
      expect(revealed()).toEqual(shown);
    },
  );

  const collapse = () =>
    screen.queryByRole("button", { name: "Collapse expanded context" });

  it("the staging viewer: the Collapse button stays with the lines it hides", async () => {
    const tab = await open(staging(), "unified", expandable);
    expect(collapse()).toBeNull();
    await expand();
    expect(collapse()).toBeInTheDocument();
    await expectSurvives(tab);
    expect(revealed().length).toBeGreaterThan(0);
    expect(collapse()).toBeInTheDocument();
    await userEvent.setup().click(collapse() as HTMLElement);
    await waitFor(() => expect(revealed()).toEqual([]));
    expect(collapse()).toBeNull();
    await expectDrawn("unified");
  });

  it("the staging viewer: another diff in it starts without the Collapse button", async () => {
    await open(staging(), "unified", expandable);
    await expand();
    expect(collapse()).toBeInTheDocument();
    const viewer = document.querySelector("[data-staging-diff]");
    vi.mocked(gitDiffFile).mockResolvedValue({
      ...DIFF,
      text: TEXT.replace("+C30;", "+D30;"),
    });
    vi.mocked(gitFileBase64).mockImplementation(
      async (_repo, rev) =>
        ({
          base64: btoa(rev === null ? NEW.replace("C30;", "D30;") : OLD),
          mime: null,
          tooLarge: false,
        }) as FileBytes,
    );
    await act(async () => {
      await client.invalidateQueries({
        predicate: (q) => q.queryKey[0] !== settingsKeys.settings[0],
      });
    });
    await waitFor(() => expect(rowsShow("D30;")).toBe(true));
    // The same viewer, so nothing but its own reset takes the button away.
    expect(document.querySelector("[data-staging-diff]")).toBe(viewer);
    expect(collapse()).toBeNull();
  });
});

/** The gutter cell of a drawn new-side line. */
function gutter(line: number) {
  const cell =
    document
      .querySelector(`span[data-line-new-num="${line}"]`)
      ?.closest<HTMLElement>(".diff-line-num") ??
    document
      .querySelector(`td[data-side="new"] span[data-line-num="${line}"]`)
      ?.closest<HTMLElement>("td");
  if (!cell) throw new Error(`no gutter cell for new line ${line}`);
  return cell;
}

const composerWidget: LineWidget = {
  enabled: true,
  render: ({ side, line, fromLine, onClose, rowsBehind }) => (
    <ReviewComposer
      repoPath={REPO}
      number={7}
      path={PATH}
      side={side}
      line={line}
      fromLine={fromLine}
      provider="github"
      fileSection={TEXT}
      draftCount={0}
      canCreateThread
      lens="origin"
      onClose={onClose}
      rowsBehind={rowsBehind}
    />
  ),
};
const COMPOSER = { name: `Comment on Line 10 · ${PATH}` };
const composer = () =>
  screen.queryByRole<HTMLTextAreaElement>("textbox", COMPOSER);

/** Opens the line composer from the gutter's "+" on new line 10. */
async function openComposer(named = COMPOSER) {
  const num = gutter(10);
  fireEvent.mouseOver(num);
  // Split draws another in the line's text cell.
  fireEvent.mouseDown(num.querySelector(".diff-add-widget") as HTMLElement);
  return screen.findByRole<HTMLTextAreaElement>("textbox", named);
}

describe("picking lines after the tab is shown again", () => {
  it.each(LAYOUTS)(
    "the staging viewer, %s: a drag over the line numbers stages those lines",
    async (layout) => {
      const user = userEvent.setup();
      const tab = await open(staging(), layout, expandable);
      await expectSurvives(tab);
      fireEvent.mouseDown(gutter(9), { button: 0, buttons: 1 });
      fireEvent.mouseOver(gutter(10), { buttons: 1 });
      fireEvent.mouseOver(gutter(11), { buttons: 1 });
      fireEvent.mouseUp(document);
      expect(await screen.findByTitle("2 lines selected")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Stage" }));
      expect(gitApplyPartial).toHaveBeenCalledWith(
        REPO,
        TEXT,
        [
          { side: "old", line: 10 },
          { side: "new", line: 10 },
        ],
        true,
        false,
      );
    },
  );

  it.each(LAYOUTS)(
    "the comment view, %s: the gutter's + opens the line composer",
    async (layout) => {
      const tab = await open(
        rendered({ lineAnchors: NOTE, lineWidget: composerWidget }),
        layout,
      );
      await expectSurvives(tab);
      expect(await openComposer()).toBeInTheDocument();
    },
  );
});

describe("the lines drawn as selected across tab switches", () => {
  const { selected } = multiSelectClassNames;
  const row = (line: number) => gutter(line).closest("tr");
  const marked = () =>
    [8, 9, 10, 11, 12].filter((n) => row(n)?.querySelector(`.${selected}`));
  const drag = () => {
    fireEvent.mouseDown(gutter(9));
    fireEvent.mouseOver(gutter(11));
    fireEvent.mouseUp(document);
    expect(marked()).toEqual([9, 10, 11]);
  };

  it.each(LAYOUTS)(
    "%s: a dragged range stays through three",
    async (layout) => {
      const tab = await open(rendered({ lineWidget: composerWidget }), layout);
      drag();
      for (const _round of [1, 2, 3]) {
        await tab.hide();
        expect(marked()).toEqual([9, 10, 11]);
        await tab.show();
        expect(marked()).toEqual([9, 10, 11]);
      }
    },
  );

  it.each(LAYOUTS)(
    "%s: none under a composer whose + came with no drag",
    async (layout) => {
      const tab = await open(rendered({ lineWidget: composerWidget }), layout);
      await openComposer();
      for (const _round of [1, 2]) {
        await tab.hide();
        await tab.show();
        expect(composer()).toBeInTheDocument();
        expect(document.querySelectorAll(`.${selected}`)).toHaveLength(0);
      }
    },
  );

  /** Reveals lines, and waits until the library has redrawn its selection
   *  over the new rows: a stray mark set by hand goes with that redraw. */
  async function revealAndRedraw() {
    const stray = gutter(12);
    stray.classList.add(selected);
    await act(async () => expands()[0]?.click());
    await waitFor(() => expect(rowsShow("c1;")).toBe(true));
    await waitFor(() => expect(stray).not.toHaveClass(selected));
    await act(async () => undefined);
  }

  it.each([
    ["alone", false],
    ["under its open composer", true],
  ])(
    "a dragged range stays when lines are revealed after one, %s",
    async (_name, composed) => {
      const tab = await open(
        rendered({
          repoPath: REPO,
          contentRevs: { oldRev: "A", newRev: "B" },
          lineWidget: composerWidget,
        }),
        "unified",
        expandable,
      );
      drag();
      const range = { name: `Comment on Lines 9–11 · ${PATH}` };
      if (composed) await openComposer(range);
      await tab.hide();
      await tab.show();
      await revealAndRedraw();
      expect(marked()).toEqual([9, 10, 11]);
      if (!composed) await openComposer(range);
      expect(screen.getByRole("textbox", range)).toBeInTheDocument();
    },
  );

  it("a range dragged in split stays through a switch to unified made before split's own redraw is due", async () => {
    await open(
      rendered({
        repoPath: REPO,
        contentRevs: { oldRev: "A", newRev: "B" },
        lineWidget: composerWidget,
      }),
      "split",
      expandable,
    );
    drag();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    // Revealed lines have the library redraw its selection a moment later.
    await act(async () => expands()[0]?.click());
    expect(rowsShow("c1;")).toBe(true);
    await act(async () => pane.resize(NARROW));
    expect(drawnLayout()).toBe("unified");
    expect(marked()).toEqual([9, 10, 11]);
    await act(async () => vi.runAllTimers());
    expect(marked()).toEqual([9, 10, 11]);
  });
});

describe("a line comment being written when the tab is hidden", () => {
  it("keeps its text through the hide, and through a layout switch", async () => {
    const user = userEvent.setup();
    const tab = await open(rendered({ lineWidget: composerWidget }), "split");
    // An open composer holds the layout toggle, so a resize switches it.
    await resize(NARROW);
    await expectDrawn("unified");
    await user.type(await openComposer(), "half a thought");
    await expectSurvives(tab);
    expect(composer()).toHaveValue("half a thought");
    await resize(WIDE);
    await expectDrawn("split");
    expect(composer()).toHaveValue("half a thought");
  });
});

const THREAD: ReviewThreadOut = {
  id: "t1",
  reviewId: "",
  path: PATH,
  line: 10,
  startLine: 0,
  side: "new",
  isResolved: false,
  isOutdated: false,
  diffHunk: "",
  comments: [
    {
      id: "c1",
      author: "ada",
      authorAvatarUrl: "",
      state: "",
      body: "Reviewer words",
      date: "2026-11-01T10:00:00Z",
      url: "",
      viewerDidAuthor: false,
      isMinimized: false,
      minimizedReason: "",
      reviewId: "",
    },
  ],
};

function PrFiles() {
  const [picked, setPicked] = useState<string | null>(null);
  const surface = FILE_FILTER_SURFACES["pr-files"];
  const filter = useFileListFilter({
    ...surface,
    files: [{ path: PATH, additions: 2, deletions: 2 }],
    settled: true,
    picked,
    onPick: setPicked,
    defaultHidden: useFoldHidden(
      "pr-files",
      surface.scope,
      prFilesEntity("origin", 7),
    ),
  });
  return (
    <PrFilesPane
      filter={filter}
      onSelectPath={() => undefined}
      fileDiff={filter.openPath ? DIFF : undefined}
      isPending={false}
      isError={false}
      isFetching={false}
      repoPath={REPO}
      lens="origin"
      number={7}
      threads={[THREAD]}
    />
  );
}

describe("a pull request's Files pane in a tab hidden and shown again", () => {
  it.each(LAYOUTS)(
    "%s: keeps its rows and the thread, then switches layout",
    async (layout) => {
      const words = () => screen.findByText("Reviewer words");
      const tab = await open(<PrFiles />, layout, words);
      await expectSurvives(tab);
      expect(await words()).toBeInTheDocument();
      await expectFlips(layout);
      expect(await words()).toBeInTheDocument();
    },
  );
});

describe("an agent session's step diff in a tab hidden and shown again", () => {
  it.each(LAYOUTS)(
    "%s: keeps its rows, then switches layout",
    async (layout) => {
      const user = userEvent.setup();
      const tab = await open(
        <AgentTranscript
          segments={[{ type: "tool", tool: "edit", target: `${REPO}/${PATH}` }]}
          baseDir={REPO}
          editDiffBase="b"
        />,
        layout,
        () => user.click(screen.getByRole("button", { expanded: false })),
      );
      await expectSurvives(tab);
      await expectFlips(layout);
    },
  );
});
