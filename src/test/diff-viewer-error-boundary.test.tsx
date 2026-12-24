// A renderer throw in the Changes viewer stays in its pane. The throw is armed
// by the test, since no diff is known to make the library throw on its own.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Component, createRef, type ReactNode } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DiffErrorBoundary } from "@/features/diff/DiffErrorBoundary";
import { GitDiffView } from "@/features/diff/DiffSurface";
import { DiffViewer } from "@/features/diff/DiffViewer";
import { TabPanel } from "@/features/repository/TabPanel";
import { trackCaughtError } from "@/lib/analytics";
import {
  type FileBytes,
  gitApplyPartial,
  gitApplyPatch,
  gitBlobSizes,
  gitDiffFile,
  gitFileBase64,
  gitStatus,
} from "@/lib/git/api";
import type { RepoStatus } from "@/lib/git/types";
import { dispatchShortcut } from "@/lib/hotkeys/dispatch-shortcut";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { bodies, renderBody } from "./anchor-bodies";
import { stubCanvas } from "./canvas-stub";
import { holdExitAnimations } from "./hold-exit-animations";

/** The error the armed rows throw, or null while disarmed, and the hunk whose
 *  header throws it. */
const crash = vi.hoisted(() => ({ error: null as Error | null, fn: "fnB" }));

// The staging rows draw a hunk's inline header through `hunkRange`, inside the
// library's own render. Only `crash.fn` hunks throw, so another file still draws.
vi.mock("@/features/diff/diff-rows", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/diff/diff-rows")>();
  return {
    ...actual,
    hunkRange: (hunk: Parameters<typeof actual.hunkRange>[0]) => {
      if (crash.error !== null && hunk.header.includes(crash.fn))
        throw crash.error;
      return actual.hunkRange(hunk);
    },
  };
});
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  trackCaughtError: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitApplyPartial: vi.fn(async () => undefined),
  gitApplyPatch: vi.fn(async () => undefined),
  gitBlobSizes: vi.fn(),
  gitDiffFile: vi.fn(),
  gitFileBase64: vi.fn(),
  gitStatus: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
// The bound that promotes a slot which never settles is out of reach, so a slot
// shown here settled.
vi.mock("@/features/diff/diff-pane-slots", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/diff/diff-pane-slots")>()),
  HOLD_BOUND_MS: 1_000_000_000,
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 2000],
}));

beforeAll(stubCanvas);
Element.prototype.scrollIntoView = vi.fn();
vi.setConfig({ testTimeout: 30_000 });

const REPO = "/repo";
const PATH = "src/crash.txt";
const OTHER = "src/fine.txt";
/** Two hunks with no gap, so the second's header is an inline row. */
const patch = (path: string, tag: string, fn: string) => {
  const up = tag.toUpperCase();
  return `${[
    `diff --git a/${path} b/${path}`,
    "index 1111aaa..2222bbb 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,3 +1,3 @@",
    ` ${tag}1`,
    `-${tag}2`,
    `+${up}2`,
    ` ${tag}3`,
    `@@ -4,3 +4,3 @@ ${fn}`,
    ` ${tag}4`,
    `-${tag}5`,
    `+${up}5`,
    ` ${tag}6`,
  ].join("\n")}\n`;
};

let client: QueryClient;
let stored: AppSettings;

beforeEach(() => {
  vi.clearAllMocks();
  // React logs every error a boundary catches.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  crash.error = null;
  crash.fn = "fnB";
  stored = DEFAULT_SETTINGS;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsKeys.settings, stored);
  vi.mocked(loadSettings).mockImplementation(async () => stored);
  // The other file and the other side draw rows that never throw.
  vi.mocked(gitDiffFile).mockImplementation(async (_repo, filePath, staged) => {
    const tag = filePath === OTHER ? "x" : staged ? "s" : "a";
    return {
      filePath,
      text: patch(filePath, tag, tag === "a" ? "fnB" : "fnC"),
      isBinary: false,
      isTruncated: false,
    };
  });
  // No whole-file contents: the rows come from the patch alone.
  vi.mocked(gitFileBase64).mockResolvedValue({
    base64: null,
    mime: null,
    tooLarge: true,
  } as FileBytes);
  vi.mocked(gitBlobSizes).mockResolvedValue({ oldSize: null, newSize: 7 });
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "main", detached: false, oid: null, upstream: null },
    entries: [
      { path: PATH, staged: "modified", unstaged: "modified" },
      { path: OTHER, staged: null, unstaged: "modified" },
    ],
  } as unknown as RepoStatus);
  select(PATH);
});

function select(path: string, staged = false) {
  useUiStore.setState({ selectedFile: { path, staged, untracked: false } });
}

/** Stands in for the app-level boundary, which replaces the whole window. */
class AppBoundary extends Component<
  { children: ReactNode },
  { caught: boolean }
> {
  override state = { caught: false };
  static getDerivedStateFromError() {
    return { caught: true };
  }
  override render() {
    return this.state.caught ? <p>The app went down</p> : this.props.children;
  }
}

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

/** Frames run in the order they were asked for, so a landing's frame asked for
 *  before this has run by its end, however late it is. The second frame takes
 *  what the first one's updates ask for. */
const settle = () =>
  act(async () => {
    await frame();
    await frame();
  });

const rowsShow = (text: string) =>
  document
    .querySelector(".diff-tailwindcss-wrapper")
    ?.textContent?.includes(text) ?? false;
const pane = () =>
  screen.queryByText("This file's diff couldn't be displayed.");
const tryAgain = () => screen.getByRole("button", { name: "Try again" });
const hint = () => screen.queryByText(/Drag across the line numbers to/);

function mount(content: ReactNode) {
  return render(
    <QueryClientProvider client={client}>
      <button type="button">Outside</button>
      <AppBoundary>{content}</AppBoundary>
    </QueryClientProvider>,
  );
}

async function mountViewer() {
  mount(<DiffViewer repoPath={REPO} />);
  await waitFor(() => expect(rowsShow("A5")).toBe(true));
  await settle();
}

/** Arms the throw and redraws the rows with a layout switch. */
async function crashRows() {
  const error = new Error("renderer failure");
  crash.error = error;
  stored = { ...stored, diffViewMode: "split" };
  await act(async () => {
    client.setQueryData(settingsKeys.settings, stored);
  });
  await waitFor(() => expect(pane()).toBeInTheDocument());
  await settle();
  return error;
}

function expectOnSink() {
  expect(document.body).not.toHaveFocus();
  expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  expect(document.activeElement).toHaveClass("sr-only");
}

describe("a renderer throw in the Changes viewer", () => {
  it("shows the pane under the file's path row, with no hint, and never reaches the app", async () => {
    await mountViewer();
    expect(hint()).toBeInTheDocument();
    await crashRows();
    expect(tryAgain()).toBeInTheDocument();
    expect(screen.getAllByText(PATH).length).toBeGreaterThan(0);
    expect(hint()).toBeNull();
    expect(screen.queryByText("The app went down")).toBeNull();
  });

  it("stays up through a layout switch, and Try again brings the rows back", async () => {
    const user = userEvent.setup();
    await mountViewer();
    await crashRows();
    crash.error = null;
    stored = { ...stored, diffViewMode: "unified" };
    await act(async () => {
      client.setQueryData(settingsKeys.settings, stored);
    });
    await settle();
    expect(pane()).toBeInTheDocument();
    await user.click(tryAgain());
    await waitFor(() => expect(rowsShow("A5")).toBe(true));
    expect(document.querySelector(".unified-diff-table")).toBeInTheDocument();
    expect(document.querySelector(".split-diff-view")).toBeNull();
    expect(pane()).toBeNull();
    expect(hint()).toBeInTheDocument();
  });

  it("lands focus on the pane's sink when Try again is pressed from the keyboard", async () => {
    const user = userEvent.setup();
    await mountViewer();
    await crashRows();
    crash.error = null;
    tryAgain().focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(rowsShow("A5")).toBe(true));
    expectOnSink();
  });

  it("reports the throw once, as non-fatal", async () => {
    await mountViewer();
    const error = await crashRows();
    expect(vi.mocked(trackCaughtError).mock.calls).toEqual([[error, false]]);
  });

  /** Presses new line 1's number and drags to line 3. */
  function drag() {
    const gutter = (line: number) =>
      document
        .querySelector(`span[data-line-new-num="${line}"]`)
        ?.closest(".diff-line-num") as HTMLElement;
    fireEvent.mouseDown(gutter(1), { button: 0, buttons: 1 });
    fireEvent.mouseOver(gutter(3), { buttons: 1 });
  }
  const count = () => screen.queryByTitle("2 lines selected");
  const painted = () => document.querySelectorAll(".gd-line-selected").length;
  async function selectLines() {
    drag();
    fireEvent.mouseUp(document);
    await settle();
    expect(count()).toBeInTheDocument();
    expect(painted()).toBeGreaterThan(0);
  }
  async function expectNoSelection() {
    expect(count()).toBeNull();
    await act(async () => {
      dispatchShortcut("stage-selected-lines");
    });
    await settle();
    expect(gitApplyPartial).not.toHaveBeenCalled();
  }
  async function expectRowsBackUnselected() {
    crash.error = null;
    fireEvent.click(tryAgain());
    await waitFor(() => expect(rowsShow("A5")).toBe(true));
    await settle();
    expect(count()).toBeNull();
    expect(painted()).toBe(0);
  }

  it("drops a line selection, so no control stages rows the pane doesn't draw", async () => {
    await mountViewer();
    await selectLines();
    await crashRows();
    await expectNoSelection();
    await expectRowsBackUnselected();
  });

  it("takes no selection from a drag still held when the rows go", async () => {
    await mountViewer();
    drag();
    expect(painted()).toBeGreaterThan(0);
    await crashRows();
    fireEvent.mouseUp(document);
    await settle();
    await expectNoSelection();
    await expectRowsBackUnselected();
  });

  /** Opens the Discard confirm, and answers the button that did: the
   *  selection bar's while lines are selected, else the first hunk's. */
  async function askDiscard(user: ReturnType<typeof userEvent.setup>) {
    const opener = screen.getAllByRole("button", {
      name: "Discard…",
    })[0] as HTMLElement;
    await user.click(opener);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    return opener;
  }
  const confirmGone = async () => {
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
  };
  const CONFIRMS = [
    { of: "the selected lines", selects: true },
    { of: "a hunk", selects: false },
  ];

  it.each(CONFIRMS)(
    "closes the open Discard confirm of $of without discarding, and lands focus on the pane's sink",
    async ({ selects }) => {
      const user = userEvent.setup();
      await mountViewer();
      if (selects) await selectLines();
      await askDiscard(user);
      await crashRows();
      await confirmGone();
      // Lines go through the one, a whole hunk through the other.
      expect(gitApplyPartial).not.toHaveBeenCalled();
      expect(gitApplyPatch).not.toHaveBeenCalled();
      expectOnSink();
    },
  );

  it.each(CONFIRMS)(
    "lands focus on the pane's sink when the file's new text closes the confirm of $of and crashes the rows",
    async ({ selects }) => {
      const user = userEvent.setup();
      await mountViewer();
      if (selects) await selectLines();
      await askDiscard(user);
      crash.error = new Error("renderer failure");
      await readAgain(patch(PATH, "b", "fnB"));
      await waitFor(() => expect(pane()).toBeInTheDocument());
      await confirmGone();
      expectOnSink();
    },
  );

  it.each(CONFIRMS)(
    "lands focus on the pane's sink when the rows crash as a cancelled confirm of $of still closes",
    async ({ selects }) => {
      const user = userEvent.setup();
      await mountViewer();
      if (selects) await selectLines();
      await askDiscard(user);
      const exit = holdExitAnimations();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await crashRows();
      await act(async () => exit.release());
      await confirmGone();
      expectOnSink();
    },
  );

  it.each(CONFIRMS)(
    "Cancel on the confirm of $of returns focus to its button, also after a crash closed one before",
    async ({ selects }) => {
      const user = userEvent.setup();
      await mountViewer();
      for (const crashes of [false, true]) {
        if (crashes) {
          if (selects) await selectLines();
          await askDiscard(user);
          await crashRows();
          await confirmGone();
          crash.error = null;
          // The drag presses unified rows.
          stored = { ...stored, diffViewMode: "unified" };
          await act(async () => {
            client.setQueryData(settingsKeys.settings, stored);
          });
          fireEvent.click(tryAgain());
          await waitFor(() => expect(rowsShow("A5")).toBe(true));
          await settle();
        }
        if (selects) await selectLines();
        const opener = await askDiscard(user);
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await confirmGone();
        expect(opener).toHaveFocus();
        if (selects)
          await user.click(screen.getByRole("button", { name: /^Clear/ }));
      }
    },
  );

  it("leaves focus that moved elsewhere while a crashed confirm closes", async () => {
    const user = userEvent.setup();
    await mountViewer();
    await askDiscard(user);
    const exit = holdExitAnimations();
    await crashRows();
    const outside = screen.getByText("Outside");
    outside.focus();
    expect(outside).toHaveFocus();
    await act(async () => exit.release());
    await confirmGone();
    expect(outside).toHaveFocus();
  });

  it("another file draws", async () => {
    await mountViewer();
    await crashRows();
    await act(async () => select(OTHER));
    await waitFor(() => expect(rowsShow("X5")).toBe(true));
    await waitFor(() => expect(pane()).toBeNull());
  });

  it("clears once the same file's diff is read again with longer text", async () => {
    await mountViewer();
    await crashRows();
    crash.error = null;
    vi.mocked(gitDiffFile).mockResolvedValue({
      filePath: PATH,
      text: patch(PATH, "a", "fnB, read again"),
      isBinary: false,
      isTruncated: false,
    });
    await act(async () => {
      await client.invalidateQueries({
        predicate: (q) => q.queryKey[0] !== settingsKeys.settings[0],
      });
    });
    await waitFor(() => expect(pane()).toBeNull());
    expect(rowsShow("A5")).toBe(true);
  });

  /** Reads the diff again, the same length: with other text, or the same. */
  async function readAgain(text: string) {
    expect(text).toHaveLength(patch(PATH, "a", "fnB").length);
    vi.mocked(gitDiffFile).mockResolvedValue({
      filePath: PATH,
      text,
      isBinary: false,
      isTruncated: false,
    });
    await act(async () => {
      await client.invalidateQueries({
        predicate: (q) => q.queryKey[0] !== settingsKeys.settings[0],
        refetchType: "all",
      });
    });
    await settle();
  }

  it.each([
    ["shown", false],
    ["hidden", true],
  ])(
    "while %s: another text of the same length clears it, the same text keeps it",
    async (_name, hides) => {
      const at = (active: boolean) => (
        <QueryClientProvider client={client}>
          <TabPanel active={active}>
            <DiffViewer repoPath={REPO} />
          </TabPanel>
        </QueryClientProvider>
      );
      const { rerender } = render(at(true));
      await waitFor(() => expect(rowsShow("A5")).toBe(true));
      await settle();
      await crashRows();
      crash.error = null;
      const read = async (text: string) => {
        if (hides) await act(async () => rerender(at(false)));
        await readAgain(text);
        if (hides) await act(async () => rerender(at(true)));
        await settle();
      };
      await read(patch(PATH, "a", "fnB"));
      expect(pane()).toBeVisible();
      await read(patch(PATH, "b", "fnB"));
      expect(pane()).toBeNull();
      expect(rowsShow("B5")).toBe(true);
    },
  );

  it("counts as settled: shown for a new file, then held by the next click", async () => {
    await mountViewer();
    crash.fn = "fnC";
    crash.error = new Error("renderer failure");
    await act(async () => select(OTHER));
    await waitFor(() => expect(pane()).toBeInTheDocument());
    await waitFor(() => expect(pane()?.closest("[inert]")).toBeNull());
    expect(rowsShow("A5")).toBe(false);
    // The next file's diff never answers, so its slot stays preparing.
    vi.mocked(gitDiffFile).mockReturnValue(new Promise(() => undefined));
    await act(async () => select("src/next.txt"));
    await settle();
    expect(pane()?.closest("[inert]")).toBeInstanceOf(HTMLElement);
  });

  it("moves focus to the pane's sink when the crash takes a hunk's Stage button", async () => {
    await mountViewer();
    screen.getAllByRole("button", { name: /^Stage hunk/ })[0]?.focus();
    expect(document.activeElement).toHaveAttribute("data-hunk-primary");
    await crashRows();
    expectOnSink();
  });

  it("moves focus to the pane's sink when the crash takes the selection bar", async () => {
    await mountViewer();
    await selectLines();
    const stage = screen.getByRole("button", { name: "Stage" });
    stage.focus();
    expect(stage).toHaveFocus();
    await crashRows();
    expect(stage.isConnected).toBe(false);
    expectOnSink();
  });

  it("leaves focus that sits outside the pane, and takes none that nothing held", async () => {
    await mountViewer();
    const outside = screen.getByRole("button", { name: "Outside" });
    outside.focus();
    await crashRows();
    expect(outside).toHaveFocus();
    crash.error = null;
    fireEvent.click(tryAgain());
    await waitFor(() => expect(rowsShow("A5")).toBe(true));
    // The retry's landing frame would find the focus dropped below.
    await settle();
    outside.blur();
    crash.error = new Error("renderer failure");
    stored = { ...stored, diffViewMode: "unified" };
    await act(async () => {
      client.setQueryData(settingsKeys.settings, stored);
    });
    await waitFor(() => expect(pane()).toBeInTheDocument());
    await settle();
    expect(document.body).toHaveFocus();
  });
});

describe("a crash in the update that changes the reset key", () => {
  function Child({ fails }: { fails: boolean }): ReactNode {
    if (fails) throw new Error("renderer failure");
    return <p>Drawn</p>;
  }
  const at = (resetKey: string, fails: boolean) => (
    <DiffErrorBoundary resetKey={resetKey}>
      <Child fails={fails} />
    </DiffErrorBoundary>
  );

  it("is reported once, and a later key clears it", () => {
    const { rerender } = render(at("a", false));
    rerender(at("b", true));
    expect(pane()).toBeInTheDocument();
    expect(trackCaughtError).toHaveBeenCalledTimes(1);
    rerender(at("c", false));
    expect(pane()).toBeNull();
    expect(screen.getByText("Drawn")).toBeInTheDocument();
  });
});

function Body(): ReactNode {
  if (crash.error !== null) throw crash.error;
  return <button type="button">A note</button>;
}

describe("a renderer throw in the rendered diff", () => {
  const diff = (
    revealLanding?: { current: HTMLElement | null },
    text = patch(PATH, "a", "fnB"),
  ) => (
    <GitDiffView
      filePath={PATH}
      text={text}
      lineAnchors={bodies([{ side: "new", line: 2, render: () => <Body /> }])}
      renderAnchor={renderBody}
      revealLanding={revealLanding}
    />
  );
  const noteButton = () => screen.findByRole("button", { name: "A note" });

  it("is reported once, as non-fatal", async () => {
    mount(diff());
    await noteButton();
    const error = await crashRows();
    expect(vi.mocked(trackCaughtError).mock.calls).toEqual([[error, false]]);
    expect(screen.queryByText("The app went down")).toBeNull();
  });

  it.each([
    ["shown", false],
    ["hidden", true],
  ])(
    "while %s: another text of the same length clears it, the same text keeps it",
    async (_name, hides) => {
      const at = (tag: string, active = true) => (
        <QueryClientProvider client={client}>
          <TabPanel active={active}>
            {diff(undefined, patch(PATH, tag, "fnB"))}
          </TabPanel>
        </QueryClientProvider>
      );
      const { rerender } = render(at("a"));
      await noteButton();
      await crashRows();
      crash.error = null;
      const next = async (tag: string) => {
        if (hides) await act(async () => rerender(at("a", false)));
        await act(async () => rerender(at(tag, !hides)));
        if (hides) await act(async () => rerender(at(tag)));
        await settle();
      };
      await next("a");
      expect(pane()).toBeVisible();
      await next("b");
      expect(pane()).toBeNull();
      await waitFor(() => expect(rowsShow("B5")).toBe(true));
    },
  );

  it("moves focus to its own sink, at the crash and at Try again", async () => {
    const user = userEvent.setup();
    mount(diff());
    (await noteButton()).focus();
    await crashRows();
    expectOnSink();
    crash.error = null;
    tryAgain().focus();
    await user.keyboard("{Enter}");
    await noteButton();
    expectOnSink();
  });

  it("moves focus to the host's landing when it names one", async () => {
    const landing = createRef<HTMLDivElement>();
    mount(
      <>
        <div ref={landing} tabIndex={-1} />
        {diff(landing)}
      </>,
    );
    (await noteButton()).focus();
    await crashRows();
    expect(landing.current).toHaveFocus();
  });
});

describe("a crash whose view leaves before the landing's frame", () => {
  it("moves no focus", async () => {
    const landing = createRef<HTMLDivElement>();
    const ui = (shown: boolean) => (
      <>
        <div ref={landing} tabIndex={-1} />
        {shown ? (
          <DiffErrorBoundary resetKey="a" landing={landing}>
            <Body />
          </DiffErrorBoundary>
        ) : null}
      </>
    );
    const { rerender } = render(ui(true));
    screen.getByRole("button", { name: "A note" }).focus();
    crash.error = new Error("renderer failure");
    rerender(ui(true));
    expect(pane()).toBeInTheDocument();
    rerender(ui(false));
    await settle();
    expect(document.body).toHaveFocus();
  });
});

describe("two diffs that change in one commit", () => {
  const steps = [0, 1] as const;
  // Each step as a diff host draws it: a landing beside its boundary.
  const landings = steps.map(() => createRef<HTMLSpanElement>());
  const ui = (resetKey: string) =>
    steps.map((n) => (
      <div key={n} data-testid={`step ${n}`}>
        <span ref={landings[n]} tabIndex={-1} />
        <DiffErrorBoundary resetKey={resetKey} landing={landings[n]}>
          <Body />
        </DiffErrorBoundary>
      </div>
    ));
  const buttonIn = (n: number, name: string) =>
    within(screen.getByTestId(`step ${n}`)).getByRole("button", { name });
  const fail = () => {
    crash.error = new Error("renderer failure");
  };

  it.each(steps)(
    "lands focus from Try again in diff %i beside that diff once both draw",
    async (n) => {
      fail();
      const { rerender } = render(ui("a"));
      buttonIn(n, "Try again").focus();
      crash.error = null;
      rerender(ui("b"));
      await settle();
      expect(pane()).toBeNull();
      expect(landings[n]?.current).toHaveFocus();
    },
  );

  it.each(steps)(
    "lands focus from the rows of diff %i beside that diff once both crash",
    async (n) => {
      const { rerender } = render(ui("a"));
      buttonIn(n, "A note").focus();
      fail();
      rerender(ui("a"));
      await settle();
      expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(
        2,
      );
      expect(landings[n]?.current).toHaveFocus();
    },
  );

  it("lands focus the crash took from outside both", async () => {
    const at = (bar: boolean) => (
      <>
        {bar ? <button type="button">Selection bar</button> : null}
        {ui("a")}
      </>
    );
    const { rerender } = render(at(true));
    screen.getByRole("button", { name: "Selection bar" }).focus();
    fail();
    rerender(at(false));
    await settle();
    expect(landings[1]?.current).toHaveFocus();
  });
});

describe("two diffs that lose focus in separate commits of one frame", () => {
  const landings = [0, 1].map(() => createRef<HTMLSpanElement>());
  const ui = (keys: readonly [string, string]) =>
    keys.map((key, n) => (
      <div key={n} data-testid={`step ${n}`}>
        <span ref={landings[n]} tabIndex={-1} />
        <DiffErrorBoundary resetKey={key} landing={landings[n]}>
          <Body />
        </DiffErrorBoundary>
      </div>
    ));
  const tryAgainIn = (n: number) =>
    within(screen.getByTestId(`step ${n}`)).getByRole("button", {
      name: "Try again",
    });

  it.each([
    [0, 1],
    [1, 0],
  ] as const)(
    "lands beside diff %i's successor, diff %i",
    async (first, second) => {
      crash.error = new Error("renderer failure");
      const { rerender } = render(ui(["a", "a"]));
      crash.error = null;
      const keys: [string, string] = ["a", "a"];
      const frames = vi.spyOn(window, "requestAnimationFrame");
      for (const n of [first, second]) {
        tryAgainIn(n).focus();
        keys[n] = "b";
        rerender(ui([...keys]));
        expect(document.body).toHaveFocus();
      }
      // Both asked for a landing before any frame ran.
      expect(frames).toHaveBeenCalledTimes(2);
      frames.mockRestore();
      await settle();
      expect(landings[second]?.current).toHaveFocus();
    },
  );
});

describe("an error pane whose reset key changes", () => {
  const landing = createRef<HTMLDivElement>();
  const ui = (resetKey: string, active = true) => (
    <>
      <button type="button">Outside</button>
      <TabPanel active={active}>
        <div ref={landing} tabIndex={-1} />
        <DiffErrorBoundary resetKey={resetKey} landing={landing}>
          <Body />
        </DiffErrorBoundary>
      </TabPanel>
    </>
  );
  const note = () => screen.queryByRole("button", { name: "A note" });
  /** Throws from the next render on, and answers what it throws. */
  const arm = () => {
    crash.error = new Error("renderer failure");
    return crash.error;
  };
  /** Mounts under key "a", its body thrown while nothing held focus. */
  async function crashed() {
    const view = render(ui("a"));
    arm();
    view.rerender(ui("a"));
    await settle();
    expect(pane()).toBeVisible();
    expect(trackCaughtError).toHaveBeenCalledTimes(1);
    vi.mocked(trackCaughtError).mockClear();
    return view;
  }

  it("lands focus from Try again when the new diff draws", async () => {
    const { rerender } = await crashed();
    tryAgain().focus();
    crash.error = null;
    rerender(ui("b"));
    expect(pane()).toBeNull();
    expect(note()).toBeVisible();
    await settle();
    expect(landing.current).toHaveFocus();
  });

  it("lands focus from Try again when the new diff throws too, reported once", async () => {
    const { rerender } = await crashed();
    tryAgain().focus();
    const second = arm();
    rerender(ui("b"));
    await settle();
    expect(pane()).toBeVisible();
    expect(landing.current).toHaveFocus();
    expect(vi.mocked(trackCaughtError).mock.calls).toEqual([[second, false]]);
    // The second error belongs to the key it came with.
    rerender(ui("b"));
    expect(pane()).toBeVisible();
    crash.error = null;
    rerender(ui("c"));
    expect(note()).toBeVisible();
  });

  it("lands focus from Try again when the new diff throws the same error object", async () => {
    const { rerender } = await crashed();
    tryAgain().focus();
    rerender(ui("b"));
    await settle();
    expect(pane()).toBeVisible();
    expect(landing.current).toHaveFocus();
  });

  it("leaves focus that sits outside the pane", async () => {
    const { rerender } = await crashed();
    const outside = screen.getByRole("button", { name: "Outside" });
    outside.focus();
    crash.error = null;
    rerender(ui("b"));
    await settle();
    expect(note()).toBeVisible();
    expect(outside).toHaveFocus();
  });

  it("takes no focus that nothing held", async () => {
    const { rerender } = await crashed();
    crash.error = null;
    rerender(ui("b"));
    await settle();
    expect(note()).toBeVisible();
    expect(document.body).toHaveFocus();
  });

  it("while its tab is hidden, draws the new diff once shown", async () => {
    const { rerender } = await crashed();
    rerender(ui("a", false));
    expect(pane()).not.toBeVisible();
    crash.error = null;
    rerender(ui("b", false));
    // Dropped by the hidden update itself, not by the show.
    expect(pane()).toBeNull();
    rerender(ui("b"));
    await settle();
    expect(pane()).toBeNull();
    expect(note()).toBeVisible();
  });

  it("in the update that shows its tab, draws the new diff", async () => {
    const { rerender } = await crashed();
    rerender(ui("a", false));
    expect(pane()).not.toBeVisible();
    crash.error = null;
    rerender(ui("b"));
    await settle();
    expect(pane()).toBeNull();
    expect(note()).toBeVisible();
  });

  it("stays through a hide and show under one key, reported no more", async () => {
    const { rerender } = await crashed();
    // The view would draw now, so only a kept error keeps the pane.
    crash.error = null;
    rerender(ui("a", false));
    expect(pane()).not.toBeVisible();
    rerender(ui("a"));
    await settle();
    expect(pane()).toBeVisible();
    expect(trackCaughtError).not.toHaveBeenCalled();
  });

  it("shows a crash its hidden tab had, reported once, until the key changes", async () => {
    const { rerender } = render(ui("a"));
    rerender(ui("a", false));
    expect(note()).toBeNull();
    const error = arm();
    rerender(ui("a", false));
    expect(pane()).toBeInTheDocument();
    expect(pane()).not.toBeVisible();
    // The view would draw now, so the show itself throws nothing.
    crash.error = null;
    rerender(ui("a"));
    await settle();
    expect(pane()).toBeVisible();
    expect(vi.mocked(trackCaughtError).mock.calls).toEqual([[error, false]]);
    rerender(ui("b"));
    expect(note()).toBeVisible();
  });

  it("keeps one landing frame, so a pane that leaves after two crashes moves no focus", async () => {
    const { rerender } = render(ui("a"));
    note()?.focus();
    arm();
    rerender(ui("a"));
    tryAgain().focus();
    arm();
    rerender(ui("b"));
    expect(pane()).toBeVisible();
    // The hide runs the boundary's unmount path and keeps the landing mounted.
    rerender(ui("b", false));
    rerender(ui("b"));
    await settle();
    expect(document.body).toHaveFocus();
  });
});
