import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, type ReactNode, useRef } from "react";
import { toast } from "sonner";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import { renderMermaidSvg } from "@/components/markdown/markdown-mermaid-engine";
import { DiffContent } from "@/features/diff/DiffSurface";
import { DiffViewer } from "@/features/diff/DiffViewer";
import { DiffPaneHold, useDiffPaneHold } from "@/features/diff/diff-pane-hold";
import {
  FileSlots,
  keyedPaneView,
  useFileSlots,
} from "@/features/diff/file-slot";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { useFindFromFilter } from "@/features/find/use-find-scope";
import { ChangesPanel } from "@/features/repository/ChangesPanel";
import {
  type FileBytes,
  forgeStatus,
  getSecret,
  gitBlobSizes,
  gitDefaultBranch,
  gitDiffFile,
  gitFileBase64,
  gitOpState,
  gitStashCount,
  gitStatus,
  gitWorkingLineStats,
  readRepoSyntax,
} from "@/lib/git/api";
import type { FileDiff, FileEntry, RepoStatus } from "@/lib/git/types";
import { dispatchShortcut } from "@/lib/hotkeys/dispatch-shortcut";
import { getAvailableSnapshot } from "@/lib/hotkeys/handler-registry";
import { useHotkeyAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { bodies, renderBody } from "./anchor-bodies";
import { stubCanvas } from "./canvas-stub";
import { installPalette, MERMAID_SVG } from "./markdown-mermaid-fixtures";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  getSecret: vi.fn(),
  gitBlobSizes: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitDiffFile: vi.fn(),
  gitFileBase64: vi.fn(),
  gitOpState: vi.fn(),
  gitStashCount: vi.fn(),
  gitStatus: vi.fn(),
  gitWorkingLineStats: vi.fn(),
  readRepoSyntax: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, null],
}));
vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));
vi.mock("@/components/markdown/markdown-mermaid-engine", async (orig) => ({
  ...(await orig<
    typeof import("@/components/markdown/markdown-mermaid-engine")
  >()),
  renderMermaidSvg: vi.fn(),
}));
// Windows stays off, so the native find-key guard never prevents a chord.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return false;
  },
  get isMac() {
    return false;
  },
}));

Element.prototype.scrollIntoView = vi.fn();

const header = (path: string) =>
  `diff --git a/${path} b/${path}\nindex 1111aaa..2222bbb 100644\n--- a/${path}\n+++ b/${path}\n`;
const mdDiff = (path: string) =>
  `${header(path)}@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n`;
const MD = mdDiff("n.md");
const DELETED = `diff --git a/n.md b/n.md\ndeleted file mode 100644\nindex 1111aaa..0000000\n--- a/n.md\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-a\n-b\n-c\n`;
const diff = (filePath: string, text: string): FileDiff => ({
  filePath,
  text,
  isBinary: false,
  isTruncated: false,
});
const bytes = (s: string): FileBytes => ({
  base64: btoa(s),
  mime: null,
  tooLarge: false,
  size: s.length,
});
const BODY = "# Title\n\nhello preview words\n";

function AnchorProse() {
  return (
    <div>
      <Markdown>{"anchor prose words"}</Markdown>
      <button type="button">in anchor</button>
    </div>
  );
}
const MOD_F = "{Control>}f{/Control}";

/** A list filter with a live `focus-filter` handler, as a file rail has. */
function FilterList() {
  const ref = useRef<HTMLInputElement>(null);
  const findFromFilter = useFindFromFilter();
  useHotkeyAction("focus-filter", () => ref.current?.focus(), true);
  return <input ref={ref} aria-label="filter" onKeyDown={findFromFilter} />;
}

type Hold = false | "held" | "preparing";

/** The slot's own hold, turned held or preparing in place, as a slot that
 *  loses the selection is (an `inert` ancestor plus `interactive: false`). */
function HoldOverride({ hold, children }: { hold: Hold; children: ReactNode }) {
  const outer = useDiffPaneHold();
  return (
    <div inert={hold === false ? undefined : true}>
      <DiffPaneHold
        value={
          hold === false ? outer : { ...outer, interactive: false, phase: hold }
        }
      >
        {children}
      </DiffPaneHold>
    </div>
  );
}

type PaneProps = Partial<ComponentProps<typeof DiffContent>>;

function Screen({ p, hold }: { p: PaneProps; hold: Hold }) {
  useHotkeysListener();
  const target = keyedPaneView("/repo", "commit-1", "n", "n");
  const slots = useFileSlots(target);
  return (
    <>
      <FilterList />
      <FileSlots slots={slots} target={target}>
        {() => (
          <HoldOverride hold={hold}>
            <DiffContent
              filePath="n.md"
              data={diff("n.md", MD)}
              isPending={false}
              isError={false}
              repoPath="/repo"
              previewRev="B"
              {...p}
            />
          </HoldOverride>
        )}
      </FileSlots>
    </>
  );
}

function renderScreen(p: PaneProps = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(DEFAULT_SETTINGS));
  const ui = (next: PaneProps, hold: Hold) => (
    <QueryClientProvider client={client}>
      <Screen p={next} hold={hold} />
    </QueryClientProvider>
  );
  const view = render(ui(p, false));
  return {
    rerender: (next: PaneProps, hold: Hold = false) =>
      view.rerender(ui(next, hold)),
  };
}

const mdToggle = (name: "Raw" | "Preview") =>
  within(screen.getByRole("group", { name: "Markdown view" })).getByRole(
    "button",
    { name },
  );
const bar = () => screen.queryByRole("search", { name: "Find in page" });
const field = () => screen.getByRole("textbox", { name: "Find" });
const filterInput = () => screen.getByRole("textbox", { name: "filter" });
const barStatus = () =>
  within(screen.getByRole("search", { name: "Find in page" })).getByRole(
    "status",
  );
const available = () => getAvailableSnapshot().has("find-in-page");
/** The preview's own focusable host, inside the pane. */
const previewHost = (text: string) =>
  screen.getByText(text).closest<HTMLElement>("[tabindex='-1']");

async function press(on: HTMLElement | null, text: string) {
  if (on === null) throw new Error("no element to press on");
  act(() => on.focus());
  await userEvent.setup().keyboard(text);
}

async function search(text: string) {
  const user = userEvent.setup();
  await user.clear(field());
  await user.type(field(), text);
}

function findInPage() {
  act(() => {
    dispatchShortcut("find-in-page");
  });
}

async function openPreview() {
  await screen.findByRole("group", { name: "Markdown view" });
  await userEvent.setup().click(mdToggle("Preview"));
}

/** Preview up over `text`, the bar opened from inside it. */
async function openBarOver(text: string) {
  await openPreview();
  await screen.findByText(text);
  await waitFor(() => expect(available()).toBe(true));
  await press(previewHost(text), MOD_F);
  expect(bar()).not.toBeNull();
}

beforeAll(stubCanvas);
beforeEach(() => {
  unmockedCommands.length = 0;
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(highlightsSupported).mockReturnValue(true);
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
});
afterEach(() => {
  cleanup();
  resetFindStoreForTests();
  setPainterForTests(null);
  vi.clearAllMocks();
  expect(unmockedCommands).toEqual([]);
});

describe("find in a diff pane's Markdown preview", () => {
  it("opens on the filter chord pressed in the preview, above the scroller, and counts the rendered body", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    renderScreen();
    expect(available()).toBe(false);
    await openPreview();
    await screen.findByText("hello preview words");
    await waitFor(() => expect(available()).toBe(true));
    await press(previewHost("hello preview words"), MOD_F);
    const found = bar();
    expect(found).not.toBeNull();
    const scroller = screen
      .getByText("hello preview words")
      .closest(".overflow-auto");
    expect(scroller).not.toBeNull();
    expect(scroller?.contains(found)).toBe(false);
    expect(
      (found?.compareDocumentPosition(scroller as Node) ?? 0) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      mdToggle("Raw").compareDocumentPosition(found as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await userEvent
      .setup()
      .type(screen.getByRole("textbox", { name: "Find" }), "preview");
    await waitFor(() => expect(barStatus()).toHaveTextContent("1 of 1"));
  });

  it("closes on a flip back to Raw", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    renderScreen();
    await openBarOver("hello preview words");
    await userEvent.setup().click(mdToggle("Raw"));
    await waitFor(() => expect(bar()).toBeNull());
    expect(available()).toBe(false);
  });

  it("closes on a file change", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    const screenView = renderScreen();
    await openBarOver("hello preview words");
    screenView.rerender({
      filePath: "m.md",
      data: diff("m.md", mdDiff("m.md")),
    });
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("closes on a commit change of the same path, landing focus on the path row's controls", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    const view = renderScreen();
    await openBarOver("hello preview words");
    act(() => field().focus());
    view.rerender({ previewRev: "C" });
    await waitFor(() => expect(bar()).toBeNull());
    const landed = document.activeElement as HTMLElement;
    expect(landed).not.toBe(document.body);
    expect(landed.tabIndex).toBe(-1);
    expect(landed.contains(mdToggle("Raw"))).toBe(true);
  });

  it("closes on a repository visit change", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    renderScreen();
    await openBarOver("hello preview words");
    act(() => {
      useUiStore.setState({ repoVisit: useUiStore.getState().repoVisit + 1 });
    });
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("returns focus to the opener on Escape in the bar", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    renderScreen();
    await openBarOver("hello preview words");
    const opener = previewHost("hello preview words");
    await press(field(), "{Escape}");
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it.each(["held", "preparing"] as const)(
    "offers no find while the slot is %s",
    async (hold) => {
      vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
      const view = renderScreen();
      await openPreview();
      await screen.findByText("hello preview words");
      await waitFor(() => expect(available()).toBe(true));
      view.rerender({}, hold);
      await waitFor(() => expect(available()).toBe(false));
      expect(screen.getByText("hello preview words")).not.toBeNull();
      findInPage();
      expect(bar()).toBeNull();
      // From a target that is no text entry, where F3 consults the resolver.
      await press(document.body, "{F3}");
      expect(bar()).toBeNull();
    },
  );

  it("offers no find over a preview that draws no text", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes("***"));
    renderScreen();
    await openPreview();
    await waitFor(() =>
      expect(document.querySelector(".markdown-body hr")).not.toBeNull(),
    );
    expect(available()).toBe(false);
    findInPage();
    expect(bar()).toBeNull();
  });

  it("searches a deleted file's old side under its note", async () => {
    vi.mocked(gitFileBase64).mockImplementation(async (_r, rev) =>
      rev === "B" ? null : bytes(BODY),
    );
    renderScreen({
      data: diff("n.md", DELETED),
      previewRev: undefined,
      contentRevs: { oldRev: "A", newRev: "B" },
    });
    await openBarOver("hello preview words");
    expect(screen.getByText(/File deleted/)).not.toBeNull();
    await search("preview");
    await waitFor(() => expect(barStatus()).toHaveTextContent("1 of 1"));
  });

  it("searches an .mdx file's approximate preview", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    renderScreen({ filePath: "n.mdx", data: diff("n.mdx", mdDiff("n.mdx")) });
    await openBarOver("hello preview words");
    expect(screen.getByText(/Approximate preview/)).not.toBeNull();
    await search("preview words");
    await waitFor(() => expect(barStatus()).toHaveTextContent("1 of 1"));
  });

  it("searches a Mermaid block's source only while the source shows", async () => {
    const removePalette = installPalette();
    try {
      vi.mocked(renderMermaidSvg).mockResolvedValue(MERMAID_SVG);
      vi.mocked(gitFileBase64).mockResolvedValue(
        bytes("intro words\n\n```mermaid\ngraph TD\n  Kzzq --> B\n```\n"),
      );
      renderScreen();
      await openPreview();
      await screen.findByText("intro words");
      const showSource = await screen.findByRole(
        "button",
        { name: "Show source" },
        { timeout: 3000 },
      );
      await waitFor(() => expect(available()).toBe(true));
      await press(previewHost("intro words"), MOD_F);
      await search("Kzzq");
      await waitFor(() => expect(barStatus()).toHaveTextContent("No matches"));
      await userEvent.setup().click(showSource);
      await waitFor(() => expect(barStatus()).toHaveTextContent("1 of 1"));
    } finally {
      removePalette();
    }
  });

  it("shows the unsupported-webview notice and opens nothing", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    const info = vi.spyOn(toast, "info").mockImplementation(() => 0);
    renderScreen();
    await openPreview();
    await screen.findByText("hello preview words");
    await waitFor(() => expect(available()).toBe(true));
    vi.mocked(highlightsSupported).mockReturnValue(false);
    await press(previewHost("hello preview words"), MOD_F);
    expect(bar()).toBeNull();
    expect(info).toHaveBeenCalledWith(
      "Find in page needs a newer system web view",
      expect.anything(),
    );
    info.mockRestore();
  });

  it.each([
    ["Nothing to preview", () => Promise.resolve(bytes("   \n"))],
    [
      "File too large to preview",
      () =>
        Promise.resolve({
          base64: null,
          mime: null,
          tooLarge: true,
          size: 30_000_000,
        } as unknown as FileBytes),
    ],
    [
      "Could not load this file to preview",
      () => Promise.reject(new Error("read failed")),
    ],
  ])("offers no find over the %s placeholder", async (message, read) => {
    vi.mocked(gitFileBase64).mockImplementation(read);
    renderScreen();
    await openPreview();
    // A failed read retries before its placeholder shows.
    await screen.findByText(message, undefined, { timeout: 5000 });
    // The body report stays false: the palette lists nothing and no route
    // opens; the chord goes on to the file filter.
    expect(available()).toBe(false);
    await press(previewHost(message), MOD_F);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(filterInput());
    await press(previewHost(message), "{F3}");
    expect(bar()).toBeNull();
  });

  it("offers no find by any route while the preview read is still pending", async () => {
    // A read that never answers keeps the preview on its blank pending arm.
    vi.mocked(gitFileBase64).mockImplementation(
      () => new Promise<FileBytes>(() => undefined),
    );
    renderScreen();
    await openPreview();
    await waitFor(() => expect(gitFileBase64).toHaveBeenCalled());
    expect(available()).toBe(false);
    findInPage();
    expect(bar()).toBeNull();
    await press(mdToggle("Raw"), "{F3}");
    expect(bar()).toBeNull();
    await press(mdToggle("Raw"), MOD_F);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(filterInput());
    await press(filterInput(), MOD_F);
    expect(bar()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(filterInput()));
  });

  it("closes a bar open over the rows when the preview's revs arrive and its body shows", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    const rows = {
      lineAnchors: bodies([
        { side: "new", line: 2, render: () => <AnchorProse /> },
      ]),
      renderAnchor: renderBody,
    };
    const view = renderScreen(rows);
    // Preview is chosen, then the revs drop out: the pane draws its rows.
    await openPreview();
    await screen.findByText("hello preview words");
    view.rerender({ ...rows, previewRev: undefined });
    await screen.findByText("anchor prose words");
    await waitFor(() => expect(available()).toBe(true));
    await press(screen.getByRole("button", { name: "in anchor" }), "{F3}");
    expect(bar()).not.toBeNull();
    view.rerender({ ...rows, previewRev: "B" });
    await screen.findByText("hello preview words");
    await waitFor(() => expect(bar()).toBeNull());
    expect(document.activeElement).not.toBe(document.body);
  });
});

describe("find in the Changes pane's Markdown preview", () => {
  const REPO = "/repo";
  const entries: FileEntry[] = [
    { path: "n.md", staged: "modified", unstaged: "modified" },
    { path: "m.md", staged: null, unstaged: "modified" },
  ] as unknown as FileEntry[];
  const select = (path: string, staged = false) =>
    act(() => {
      useUiStore.setState({
        selectedFile: { path, staged, untracked: false },
      });
    });
  const changesFilter = () => screen.getByPlaceholderText("Filter");

  function Changes() {
    useHotkeysListener();
    return (
      <>
        <ChangesPanel repoPath={REPO} active />
        <DiffViewer repoPath={REPO} />
      </>
    );
  }

  function renderChanges() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(
      settingsKeys.settings,
      structuredClone(DEFAULT_SETTINGS),
    );
    render(
      <QueryClientProvider client={client}>
        <Changes />
      </QueryClientProvider>,
    );
  }

  beforeEach(() => {
    vi.mocked(gitStatus).mockImplementation(
      async (): Promise<RepoStatus> =>
        ({
          branch: { name: "main", detached: false, oid: null, upstream: null },
          entries,
        }) as unknown as RepoStatus,
    );
    vi.mocked(gitDiffFile).mockImplementation(async (_r, path) =>
      diff(path, mdDiff(path)),
    );
    vi.mocked(gitBlobSizes).mockResolvedValue({ oldSize: 6, newSize: 6 });
    vi.mocked(forgeStatus).mockRejectedValue({
      kind: "io",
      message: "offline",
    });
    vi.mocked(getSecret).mockResolvedValue(null);
    vi.mocked(gitDefaultBranch).mockResolvedValue(null);
    vi.mocked(gitOpState).mockResolvedValue({
      merging: false,
      rebasing: false,
      cherryPicking: false,
      reverting: false,
      editPaused: false,
      rebaseStop: null,
    });
    vi.mocked(gitStashCount).mockResolvedValue(0);
    vi.mocked(readRepoSyntax).mockResolvedValue(null);
    vi.mocked(gitWorkingLineStats).mockResolvedValue({
      staged: [],
      unstaged: [],
    });
    useUiStore.setState(useUiStore.getInitialState(), true);
    useUiStore.setState({ repoPath: REPO });
    select("n.md");
  });

  it("opens on the chord in the preview and on a second press in the Changes filter", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    renderChanges();
    await openBarOver("hello preview words");
    await press(field(), "{Escape}");
    expect(bar()).toBeNull();
    await press(changesFilter(), MOD_F);
    expect(bar()).not.toBeNull();
    await search("preview");
    await waitFor(() => expect(barStatus()).toHaveTextContent("1 of 1"));
  });

  it("leaves the chord to the Changes filter in Raw view", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    renderChanges();
    const raw = await screen.findByRole("button", { name: "Raw" });
    expect(available()).toBe(false);
    await press(raw, MOD_F);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(changesFilter());
  });

  it("offers no find over a placeholder", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes("   \n"));
    renderChanges();
    await screen.findByRole("button", { name: "Preview" });
    await openPreview();
    await screen.findByText("Nothing to preview");
    expect(available()).toBe(false);
    await press(previewHost("Nothing to preview"), MOD_F);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(changesFilter());
  });

  it("offers no find over a preview that draws only an image", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(
      bytes("![](https://example.invalid/a.png)\n"),
    );
    renderChanges();
    await openPreview();
    await waitFor(() =>
      expect(document.querySelector(".markdown-body img")).not.toBeNull(),
    );
    const body = document.querySelector<HTMLElement>(".markdown-body");
    expect(body?.textContent?.trim()).toBe("");
    expect(available()).toBe(false);
    findInPage();
    expect(bar()).toBeNull();
    const host = body?.closest<HTMLElement>("[tabindex='-1']") ?? null;
    act(() => host?.focus());
    expect(host).not.toBeNull();
    expect(document.activeElement).toBe(host);
    await press(host, MOD_F);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(changesFilter());
  });

  it("closes on a file switch", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    renderChanges();
    await openBarOver("hello preview words");
    select("m.md");
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("closes on a Raw flip", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    renderChanges();
    await openBarOver("hello preview words");
    await userEvent.setup().click(mdToggle("Raw"));
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("closes on a staged/unstaged switch of the same path", async () => {
    vi.mocked(gitFileBase64).mockResolvedValue(bytes(BODY));
    renderChanges();
    await openBarOver("hello preview words");
    select("n.md", true);
    await waitFor(() => expect(bar()).toBeNull());
  });
});
