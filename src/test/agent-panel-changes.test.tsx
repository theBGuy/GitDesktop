import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { installFocusRescue } from "@/lib/focus-rescue";
import { hasEligibleHandler } from "@/lib/hotkeys/handler-registry";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import type { ActionId } from "@/lib/hotkeys/registry";
import { stubCanvas } from "./canvas-stub";
import { git, opened, paneWidth, reads } from "./fixtures/agent/panel-fakes";
import {
  answerFiles,
  diffOf,
  diffRows,
  draw,
  fileRow,
  fileRows,
  loadDiff,
  openFile,
  PATH,
  pickScope,
  put,
  putTurns,
  resetPanel,
  scopeButton,
  settle,
  show,
  shownScope,
  TEXT,
} from "./fixtures/agent/panel-harness";
import {
  BASE,
  CHECKOUT,
  file,
  HEAD,
  manyFiles,
  oid,
  REFUSED,
  runningTurn,
  saved,
  session,
  status,
  subagent,
  turn,
} from "./fixtures/agent/panel-sessions";
import { NO_WORKSPACE, REPO } from "./fixtures/agent/summaries";

const { resumed } = vi.hoisted(() => ({
  resumed: vi.fn(async (_: string) => undefined),
}));
vi.mock("@/features/terminal/session-shells", async (original) => ({
  ...(await original<typeof import("@/features/terminal/session-shells")>()),
  releaseFolder: async () => ({
    forget: async () => undefined,
    done: () => undefined,
  }),
}));
vi.mock("@/features/agent/api", async (original) => ({
  ...(await original<typeof import("@/features/agent/api")>()),
  resumeSession: resumed,
}));
vi.mock("@/lib/git/api", async (original) => {
  const fakes = await import("./fixtures/agent/panel-fakes");
  return {
    ...(await original<typeof import("@/lib/git/api")>()),
    ...fakes.git,
    ...fakes.opened,
  };
});
vi.mock("@/lib/git/queries", async (original) => {
  const real = await original<typeof import("@/lib/git/queries")>();
  const { reads: seen } = await import("./fixtures/agent/panel-fakes");
  return {
    ...real,
    useRangeFiles: (...args: Parameters<typeof real.useRangeFiles>) => {
      seen.files.push({ from: args[1], to: args[2], opts: args[3] });
      return real.useRangeFiles(...args);
    },
    useRangeFileDiff: (...args: Parameters<typeof real.useRangeFileDiff>) => {
      seen.diff.push({ path: args[3], opts: args[4] });
      return real.useRangeFileDiff(...args);
    },
  };
});
vi.mock(
  "@/lib/use-container-width",
  async () => (await import("./fixtures/agent/panel-fakes")).containerWidthMock,
);

const [A, C] = [oid("a"), oid("c")];
const T1 = turn("t1", { checkpoint: saved("commit", A, BASE) });
const T2 = turn("t2", { checkpoint: saved("commit", C, A) });
const LIVE = runningTurn("t2", { before: A });
const FILES = [file(PATH), file("src/tax.ts"), file("README.md")];

beforeAll(async () => {
  stubCanvas();
  await loadDiff();
}, 60_000);
beforeEach(() => resetPanel());
afterEach(cleanup);

const isLive = (id: ActionId) =>
  hasEligibleHandler(id, ({ enabled }) => enabled);
const lastFiles = () => reads.files.at(-1);
const says = (text: string) => screen.findByText(text);
vi.setConfig({ testTimeout: 15_000 });
// A save that failed would fold the list again.
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<typeof import("@/lib/settings/api")>()),
  saveSettingsPatch: () => new Promise(() => undefined),
}));
vi.mock("@/features/history/FileHistoryDialog", () => ({
  FileHistoryDialog: (props: LookupProps) => (
    <Lookup name="history" {...props} />
  ),
}));
vi.mock("@/features/history/BlameDialog", () => ({
  BlameDialog: (props: LookupProps) => <Lookup name="blame" {...props} />,
}));
interface LookupProps {
  repoPath: string;
  path: string;
  rev?: string;
  onOpenChange: (open: boolean) => void;
}
function Lookup({
  name,
  repoPath,
  path,
  rev,
  onOpenChange,
}: LookupProps & { name: string }) {
  return (
    <button type="button" onClick={() => onOpenChange(false)}>
      {[name, repoPath, path, rev].filter(Boolean).join(" ")}
    </button>
  );
}

describe("the scope", () => {
  it("opens on this turn while one runs, and on the session at rest", async () => {
    put(session("live", [T1, LIVE], { phase: "running" }));
    put(session("rest", [T1, T2]));
    draw("live");
    await diffRows();
    expect(shownScope()).toBe("This turn");
    expect(lastFiles()).toMatchObject({ from: A, to: null });
    await show({ id: "rest" });
    await diffRows();
    expect(shownScope()).toBe("Whole session");
    expect(lastFiles()).toMatchObject({ from: BASE, to: null });
  });

  it("moves when a turn starts, not when it ends", async () => {
    put(session("s", [T1]));
    draw("s");
    expect(shownScope()).toBe("Whole session");
    putTurns("s", [T1, LIVE]);
    expect(shownScope()).toBe("This turn");
    putTurns("s", [T1, T2]);
    expect(shownScope()).toBe("This turn");
    expect(lastFiles()).toMatchObject({ from: A, to: C });
  });

  it("keeps a pick through a new turn, a tab change and a closed panel", async () => {
    put(session("s", [T1]));
    const { user } = draw("s");
    await pickScope(user, "Uncommitted");
    putTurns("s", [T1, LIVE]);
    expect(shownScope()).toBe("Uncommitted");
    await show({ tab: "subagents" });
    await show({ tab: "changes" });
    await show({ closed: true });
    await show({ closed: false });
    expect(shownScope()).toBe("Uncommitted");
  });

  it("moves by shortcuts, and back from the uncommitted edits", async () => {
    put(session("s", [T1, T2]));
    draw("s");
    await diffRows();
    const press = async (id: ActionId) => {
      act(() => void dispatchAction(id));
      await settle();
    };
    await press("agent-scope-turn");
    expect(shownScope()).toBe("This turn");
    await press("agent-toggle-uncommitted");
    expect(shownScope()).toBe("Uncommitted");
    await press("agent-toggle-uncommitted");
    expect(shownScope()).toBe("This turn");
    await press("agent-scope-session");
    expect(shownScope()).toBe("Whole session");
  });

  it("has shortcuts for the open file while its controls are there", async () => {
    put(session("s", [T1]));
    draw("s");
    await diffRows();
    expect(isLive("agent-comment-lines")).toBe(true);
    act(() => void dispatchAction("agent-open-changed-file"));
    expect(opened.openWithDefault).toHaveBeenCalledWith(
      expect.stringContaining("cart.ts"),
    );
    act(() => void dispatchAction("agent-comment-lines"));
    expect(
      screen.getByRole("button", { name: "Comment on a line" }),
    ).toHaveAttribute("aria-pressed", "true");
    cleanup();
    put(session("k", [T1], { kept: true }));
    draw("k");
    await diffRows();
    expect(isLive("agent-open-changed-file")).toBe(false);
    expect(isLive("agent-toggle-uncommitted")).toBe(false);
    expect(isLive("agent-scope-turn")).toBe(true);
  });

  it("offers no comment on a line while its button is held or not there", async () => {
    put(session("s", [T1]));
    const asked: ((diff: unknown) => void)[] = [];
    git.gitRangeFileDiff.mockImplementation(
      () =>
        new Promise((resolve) => {
          asked.push(resolve);
        }),
    );
    draw("s");
    const button = await screen.findByRole("button", {
      name: "Comment on a line",
    });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(isLive("agent-comment-lines")).toBe(false);
    await waitFor(() => expect(asked).not.toEqual([]));
    await act(async () => {
      for (const answer of asked) answer(diffOf(PATH, TEXT));
    });
    await diffRows();
    expect(isLive("agent-comment-lines")).toBe(true);
    cleanup();
    answerFiles([]);
    put(session("empty", [T1]));
    draw("empty");
    await settle();
    expect(
      screen.queryByRole("button", { name: "Comment on a line" }),
    ).toBeNull();
    expect(isLive("agent-comment-lines")).toBe(false);
  });

  it("offers a picked turn in the menu, and leaves it when a rewind hides it", async () => {
    put(session("s", [T1, T2]));
    draw("s", { target: { turnId: "t1" } });
    expect(shownScope()).toBe("Turn 1");
    putTurns("s", [{ ...T1, hidden: true }, T2]);
    expect(shownScope()).toBe("Whole session");
  });

  it("reads uncommitted edits from HEAD's own id", async () => {
    put(session("s", [T1]));
    const { user } = draw("s");
    await pickScope(user, "Uncommitted");
    await waitFor(() => expect(lastFiles()).toMatchObject({ from: HEAD }));
    expect(git.gitRangeFiles).not.toHaveBeenCalledWith(
      expect.anything(),
      "HEAD",
      expect.anything(),
    );
  });
});

describe("focus, when the view changes by itself", () => {
  let stop: () => void = () => undefined;
  beforeEach(() => {
    stop = installFocusRescue();
    answerFiles(FILES);
    put(session("s", [T1, LIVE], { phase: "running" }));
  });
  afterEach(() => stop());
  /** The turn ends with another range and no files. */
  const end = async () => {
    answerFiles([]);
    put(session("s", [T1, T2]));
    await says("This turn changed no files.");
    await settle(60);
  };

  it("stays on the page", async () => {
    const { user } = draw("s");
    await diffRows();
    await user.click(fileRow("src/tax.ts") as HTMLElement);
    await user.click(document.body);
    expect(document.body).toHaveFocus();
    await end();
    expect(document.body).toHaveFocus();
  });

  it("stays in the panel when it was there", async () => {
    draw("s");
    await diffRows();
    fileRow("src/tax.ts")?.focus();
    await end();
    expect(screen.getByRole("group", { name: "Changes" })).toHaveFocus();
  });

  it.each([1, 0])("lands beside it when a subagent leaves %i", async (n) => {
    const agents = [subagent("a"), subagent("b")];
    putTurns("s", [{ ...T1, items: agents }]);
    draw("s", { tab: "subagents" });
    screen.getByRole("button", { name: /Agent b/ }).focus();
    putTurns("s", [{ ...T1, items: agents.slice(0, n) }]);
    await settle(60);
    const left = screen.queryByRole("button", { name: /Agent a/ });
    expect(
      left ?? screen.getByRole("tabpanel", { name: "Subagents" }),
    ).toHaveFocus();
  });
});

describe("the filter's shortcut", () => {
  beforeEach(() => {
    answerFiles(FILES);
    put(session("s", [T1]));
  });
  const field = () => screen.queryByRole("textbox", { name: "Filter files" });
  const chord = "{Control>}f{/Control}";

  it("shows the stacked list's field and goes to it", async () => {
    const { user } = draw("s");
    await diffRows();
    fileRow(PATH)?.focus();
    expect(field()).toBeNull();
    await user.keyboard(chord);
    expect(field()).toHaveFocus();
    fileRow(PATH)?.focus();
    await user.keyboard(chord);
    expect(field()).toHaveFocus();
  });

  it.each([false, true])(
    "reaches the list beside the diff from the scope's row, folded: %s",
    async (diffFileListCollapsed) => {
      resetPanel({ diffFileListCollapsed });
      answerFiles(FILES);
      put(session("s", [T1]));
      paneWidth.set(900);
      const { user } = draw("s");
      await diffRows();
      scopeButton().focus();
      const seen = vi.fn((e: KeyboardEvent) => e.defaultPrevented);
      window.addEventListener("keydown", seen);
      await user.keyboard(chord);
      window.removeEventListener("keydown", seen);
      const name = "Filter changed files";
      await waitFor(() =>
        expect(screen.queryByRole("textbox", { name })).toHaveFocus(),
      );
      // The screen's own search never hears it.
      const answers = seen.mock.results.slice(-2).map(({ value }) => value);
      expect(answers).toEqual([true, true]);
    },
  );

  it("stays the screen's where the panel has no list", async () => {
    answerFiles([]);
    const { user } = draw("s");
    await says("No changes yet.");
    screen.getByRole("group", { name: "Changes" }).focus();
    const seen = vi.fn((e: KeyboardEvent) => e.defaultPrevented);
    window.addEventListener("keydown", seen);
    await user.keyboard(chord);
    window.removeEventListener("keydown", seen);
    expect(seen).toHaveLastReturnedWith(false);
  });
});

describe("a file's history and blame", () => {
  const open = async (item: string) => {
    answerFiles(FILES);
    put(session("s", [T1, T2]));
    const { user } = draw("s", { target: { turnId: "t2" } });
    await diffRows();
    await user.pointer({
      keys: "[MouseRight]",
      target: fileRow(PATH) as HTMLElement,
    });
    await user.click(await screen.findByRole("menuitem", { name: item }));
    return user;
  };
  it("asks who wrote a deleted file before it was deleted", async () => {
    answerFiles([file(PATH, { kind: "deleted" })]);
    put(session("s", [T1, T2]));
    const { user } = draw("s", { target: { turnId: "t2" } });
    await waitFor(() => expect(fileRow(PATH)).toBeTruthy());
    await user.pointer({
      keys: "[MouseRight]",
      target: fileRow(PATH) as HTMLElement,
    });
    await user.click(await screen.findByRole("menuitem", { name: "Blame…" }));
    screen.getByRole("button", { name: `blame C:/worktrees/s ${PATH} ${A}` });
  });
  it.each([
    ["View file history…", `history C:/worktrees/s ${PATH}`],
    ["Blame…", `blame C:/worktrees/s ${PATH} ${C}`],
  ])("%s stays while a turn starts", async (item, name) => {
    const user = await open(item);
    answerFiles([]);
    const t3 = runningTurn("t3", { before: C });
    put(session("s", [T1, T2, t3], { phase: "running" }));
    await says("No changes yet this turn.");
    const dialog = screen.getByRole("button", { name });
    await user.click(dialog);
    expect(screen.queryByRole("button", { name })).toBeNull();
    // Its row is gone, so the pane takes the focus.
    await waitFor(() =>
      expect(screen.getByRole("group", { name: "Changes" })).toHaveFocus(),
    );
  });
});

describe("a checkout turn whose start is still being saved", () => {
  const MIXED = "This turn's changes can't be told from your own edits.";
  const note = {
    type: "note",
    id: "n",
    code: "snapshotFailed",
    text: "no",
  } as const;
  const first = (change = {}) =>
    put(
      session("s", [runningTurn("t1", change)], {
        workspace: CHECKOUT,
        phase: "running",
      }),
    );
  it("loads, then shows its files", async () => {
    first();
    draw("s");
    await settle();
    expect(screen.getByText("Loading changed files…")).toBeInTheDocument();
    expect(screen.queryByText(MIXED)).toBeNull();
    first({ before: A });
    await waitFor(() => expect(fileRows()).toEqual([PATH]));
  });
  it.each([
    ["it couldn't be saved", { items: [note] }],
    ["the turn is over without one", { outcome: "failed" }],
  ])("says why there is nothing once %s", async (_, change) => {
    first(change);
    draw("s");
    await says(MIXED);
  });
});

describe("edits outside commits", () => {
  const refused = turn("t2", { before: A, checkpoint: REFUSED });
  it("are offered from a turn that doesn't show them", async () => {
    git.gitStatus.mockResolvedValue(status(HEAD, [PATH, "src/tax.ts"]));
    put(session("s", [T1, refused]));
    const { user } = draw("s", { target: { turnId: "t1" } });
    expect(
      await screen.findAllByText("2 files have uncommitted edits."),
    ).toHaveLength(2);
    await user.click(
      screen.getByRole("button", { name: "Show uncommitted edits" }),
    );
    expect(shownScope()).toBe("Uncommitted");
    expect(screen.queryByText(/uncommitted edits\./)).toBeNull();
    // The whole session runs to the working tree, so they are in it.
    await pickScope(user, "Whole session");
    expect(lastFiles()).toMatchObject({ from: BASE, to: null });
  });

  it("aren't counted from a read older than the turn's end", async () => {
    git.gitStatus.mockResolvedValue(status(HEAD, [PATH]));
    put(session("s", [T1, LIVE], { phase: "running" }));
    const { user } = draw("s");
    await pickScope(user, "Uncommitted");
    await diffRows();
    let answer: (paths: string[]) => void = () => undefined;
    git.gitStatus.mockReturnValue(
      new Promise((resolve) => {
        answer = (paths) => resolve(status(C, paths));
      }),
    );
    put(session("s", [T1, T2]));
    await pickScope(user, "This turn");
    await settle();
    expect(screen.queryAllByText(/uncommitted edits\./)).toHaveLength(0);
    await act(async () => answer(["left.ts"]));
    expect(
      await screen.findAllByText("1 file has uncommitted edits."),
    ).toHaveLength(2);
  });

  it("are said to include the user's own in a checkout", async () => {
    put(session("s", [turn("t1")], { workspace: CHECKOUT }));
    const { user } = draw("s");
    await pickScope(user, "Uncommitted");
    await says(
      "Everything uncommitted in this folder, your own edits included.",
    );
  });
});

describe("polling", () => {
  it.each([
    ["running", session("s", [T1, LIVE], { phase: "running" }), 1500],
    ["at rest", session("s", [T1, T2]), 5000],
    ["kept", session("s", [T1, T2], { kept: true }), false],
  ] as const)("a session %s", async (_, one, poll) => {
    put(one);
    draw("s");
    await diffRows();
    expect(lastFiles()?.opts).toEqual({ enabled: true, poll });
    expect(reads.diff.at(-1)?.opts).toEqual({ enabled: true, poll });
  });

  it("goes on in a window without focus", async () => {
    put(session("s", [T1, LIVE], { phase: "running" }));
    draw("s");
    await diffRows();
    window.dispatchEvent(new Event("blur"));
    const before = git.gitRangeFiles.mock.calls.length;
    await waitFor(
      () => expect(git.gitRangeFiles.mock.calls.length).toBeGreaterThan(before),
      { timeout: 3000 },
    );
  });

  it("asks nothing about a folder that is about to go", async () => {
    put(session("s", [T1, LIVE], { phase: "running" }));
    const { user } = draw("s");
    await pickScope(user, "Uncommitted");
    await diffRows();
    await waitFor(
      () => expect(git.gitStatus.mock.calls.length).toBeGreaterThan(1),
      { timeout: 4000 },
    );
    act(() => useAgentStore.setState({ busy: { s: "discard" } }));
    await settle(50);
    git.gitStatus.mockClear();
    await settle(1800);
    expect(git.gitStatus).not.toHaveBeenCalled();
  });

  it("doesn't look for a gone turn's commits there either", async () => {
    git.gitRangeFiles.mockRejectedValue({ kind: "git", message: "bad" });
    put(session("s", [T1, T2]));
    draw("s", { target: { turnId: "t2" } });
    await waitFor(() => expect(git.gitObjectsPresent).toHaveBeenCalled());
    act(() => useAgentStore.setState({ busy: { s: "discard" } }));
    git.gitObjectsPresent.mockClear();
    await show({ tab: "subagents" });
    await show({ tab: "changes" });
    await settle(60);
    expect(git.gitObjectsPresent).not.toHaveBeenCalled();
  });

  it("stops in the render that sees the folder about to go", async () => {
    put(session("s", [T1, T2]));
    draw("s");
    await diffRows();
    Object.assign(reads, { files: [], diff: [] });
    act(() => useAgentStore.setState({ busy: { s: "discard" } }));
    expect(reads.files.length).toBeGreaterThan(0);
    expect(reads.files.every(({ opts }) => !opts.enabled)).toBe(true);
    expect(reads.diff.every(({ opts }) => !opts.enabled)).toBe(true);
    expect(fileRows()).toEqual([PATH]);
  });

  it("waits longer than a slow read took", async () => {
    let answer: (files: typeof FILES) => void = () => undefined;
    git.gitRangeFiles.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    put(session("s", [T1, LIVE], { phase: "running" }));
    draw("s");
    await settle();
    clock.mockReturnValue(5000);
    answer(FILES);
    await waitFor(() => expect(lastFiles()?.opts.poll).toBe(8000));
    clock.mockRestore();
  });
});

describe("the list", () => {
  beforeEach(() => answerFiles(FILES));

  it("stands above the diff, or beside it from 760 pixels, over one diff", async () => {
    put(session("s", [T1]));
    paneWidth.set(759);
    draw("s");
    await diffRows();
    const diff = screen.getByRole("main");
    expect(screen.queryByRole("complementary")).toBeNull();
    act(() => paneWidth.set(760));
    expect(
      screen.getByRole("complementary", { name: "Changed files" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("main")).toBe(diff);
  });

  it("says what kind of change each file is", async () => {
    answerFiles([
      file("a.ts", { kind: "untracked" }),
      file("b.ts", { kind: "deleted" }),
      file("c.ts", { kind: "renamed", origPath: "old.ts" }),
      file("d.ts", { kind: "conflicted" }),
      file("e.ts"),
      file("shot.png", { isBinary: true, kind: "added" }),
    ]);
    put(session("s", [T1]));
    draw("s");
    await waitFor(() => expect(fileRows()).toHaveLength(6));
    const words = ["new", "deleted", "renamed", "conflict"];
    for (const [i, path] of ["a.ts", "b.ts", "c.ts", "d.ts"].entries())
      expect(fileRow(path)).toHaveTextContent(words[i]);
    expect(fileRow("e.ts")).not.toHaveTextContent(/new|deleted\b.*deleted/);
    expect(fileRow("shot.png")).toHaveTextContent("Binary file");
  });

  it.each(["list", "tree"] as const)(
    "walks with arrow keys as a %s",
    async (mode) => {
      resetPanel({ fileListViewMode: mode });
      answerFiles(FILES);
      put(session("s", [T1]));
      const { user } = draw("s");
      await waitFor(() => expect(fileRows()).toHaveLength(3));
      const [first, second] = fileRows() as string[];
      fileRow(first)?.focus();
      await user.keyboard("{ArrowDown}");
      expect(openFile()).toBe(second);
      expect(document.activeElement).toBe(fileRow(second));
      await user.keyboard("{ArrowUp}");
      expect(openFile()).toBe(first);
    },
  );

  it("filters, and shows the field for as long as it holds text", async () => {
    put(session("s", [T1]));
    const { user } = draw("s");
    await waitFor(() => expect(fileRows()).toHaveLength(3));
    await user.click(screen.getByRole("button", { name: "Filter files" }));
    const field = screen.getByRole("textbox", { name: "Filter files" });
    expect(field).toHaveFocus();
    await user.keyboard("tax");
    expect(fileRows()).toEqual(["src/tax.ts"]);
    await show({ tab: "subagents" });
    await show({ tab: "changes" });
    await waitFor(() => expect(fileRows()).toEqual(["src/tax.ts"]));
    await user.click(screen.getByRole("textbox", { name: "Filter files" }));
    await user.keyboard("{Enter}");
    expect(openFile()).toBe("src/tax.ts");
    await user.click(screen.getByRole("textbox", { name: "Filter files" }));
    await user.keyboard("{Escape}");
    expect(fileRows()).toHaveLength(3);
  });

  it("lands on the neighbour of a focused row that leaves", async () => {
    put(session("s", [T1, LIVE], { phase: "running" }));
    draw("s");
    await waitFor(() => expect(fileRows()).toHaveLength(3));
    fileRow("src/tax.ts")?.focus();
    answerFiles([FILES[0], FILES[2]]);
    await waitFor(() => expect(fileRows()).toHaveLength(2), { timeout: 3000 });
    expect(fileRow("README.md")).toHaveFocus();
  });

  it("keeps the open file while the range moves", async () => {
    put(session("s", [T1, LIVE], { phase: "running" }));
    const { user } = draw("s");
    await waitFor(() => expect(fileRows()).toHaveLength(3));
    await user.click(fileRow("src/tax.ts") as HTMLElement);
    put(session("s", [T1, T2]));
    await waitFor(() => expect(lastFiles()).toMatchObject({ to: C }));
    await settle();
    expect(openFile()).toBe("src/tax.ts");
  });

  it("reads the open file again once a failed list answers", async () => {
    put(session("s", [T1, LIVE], { phase: "running" }));
    draw("s");
    await diffRows();
    // The file's own poll stops at its first failure; the list's goes on.
    const answered = git.gitRangeFileDiff.getMockImplementation();
    const locked = { kind: "git", message: "locked" };
    git.gitRangeFileDiff.mockClear().mockRejectedValue(locked);
    await waitFor(() => expect(git.gitRangeFileDiff).toHaveBeenCalled(), {
      timeout: 4000,
    });
    git.gitRangeFiles.mockRejectedValue(locked);
    await waitFor(
      () =>
        expect(
          screen.getByText(/^Couldn't refresh this file list/),
        ).toBeInTheDocument(),
      { timeout: 4000 },
    );
    // The rows stay, and so does the notice while the list reads again.
    expect(fileRows()).toHaveLength(3);
    git.gitRangeFileDiff.mockClear();
    if (answered) git.gitRangeFileDiff.mockImplementation(answered);
    answerFiles(FILES);
    await waitFor(() => expect(git.gitRangeFileDiff).toHaveBeenCalled(), {
      timeout: 4000,
    });
  }, 15_000);

  it("draws 300 files in nested folders", async () => {
    answerFiles(manyFiles(300));
    put(session("s", [T1]));
    draw("s");
    await waitFor(() => expect(fileRows()).toHaveLength(300));
    expect(screen.getByText("300 files")).toBeInTheDocument();
  });

  it("opens, copies and looks up a file from its menu", async () => {
    put(session("s", [T1]));
    const { user } = draw("s");
    await waitFor(() => expect(fileRows()).toHaveLength(3));
    await user.pointer({
      keys: "[MouseRight]",
      target: fileRow(PATH) as HTMLElement,
    });
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Open file",
      "View file history…",
      "Copy path",
    ]);
    await user.click(items[0]);
    expect(opened.openWithDefault).toHaveBeenCalledWith(
      expect.stringContaining("cart.ts"),
    );
  });
});

describe("a press from the conversation", () => {
  const DIR = "C:/worktrees/s";
  beforeEach(() => answerFiles([file(PATH), file("src/tax.ts")]));

  it.each([
    "src/tax.ts",
    `${DIR}/src/tax.ts`,
    `${DIR}/src/tax.ts`.replaceAll("/", String.fromCharCode(92)),
    "/workspace/src/tax.ts",
  ])("opens %s", async (path) => {
    put(session("s", [T1, T2]));
    draw("s", { target: { path, turnId: "t2" } });
    await waitFor(() => expect(openFile()).toBe("src/tax.ts"));
    expect(shownScope()).toBe("This turn");
  });

  it("says so when the view doesn't hold the file, until the next pick", async () => {
    put(session("s", [T1, T2]));
    const { user } = draw("s", { target: { path: "gone.ts" } });
    expect(
      await screen.findAllByText("gone.ts isn't changed in this view."),
    ).not.toHaveLength(0);
    expect(openFile()).toBe(PATH);
    await user.click(fileRow("src/tax.ts") as HTMLElement);
    expect(screen.queryAllByText(/isn't changed in this view/)).toHaveLength(0);
  });

  it("no longer says so once the file comes into the view", async () => {
    put(session("s", [T1, LIVE], { phase: "running" }));
    draw("s", { target: { path: "late.ts" } });
    expect(
      await screen.findAllByText("late.ts isn't changed in this view."),
    ).not.toHaveLength(0);
    answerFiles([file(PATH), file("late.ts")]);
    await waitFor(() => expect(fileRow("late.ts")).toBeTruthy(), {
      timeout: 4000,
    });
    expect(screen.queryAllByText(/isn't changed in this view/)).toHaveLength(0);
    // Nor again when it leaves.
    answerFiles([file(PATH)]);
    await waitFor(() => expect(fileRow("late.ts")).toBeFalsy(), {
      timeout: 4000,
    });
    expect(screen.queryAllByText(/isn't changed in this view/)).toHaveLength(0);
  }, 15_000);

  it("acts once per press", async () => {
    put(session("s", [T1, T2]));
    const target = { path: "src/tax.ts" };
    const { user } = draw("s", { target, strict: true });
    await waitFor(() => expect(openFile()).toBe("src/tax.ts"));
    await user.click(fileRow(PATH) as HTMLElement);
    await show({ closed: true });
    await show({ closed: false });
    await settle();
    expect(openFile()).toBe(PATH);
  });
});

describe("each state", () => {
  it("a session that isn't open yet, and one that couldn't be", async () => {
    const one = session("s", []);
    useAgentStore.setState({ summaries: { s: one.summary } });
    draw("s");
    expect(screen.getByText("Loading changed files…")).toBeInTheDocument();
    act(() => useAgentStore.setState({ openErrors: { s: new Error("x") } }));
    expect(
      screen.getByText("This session couldn't be opened."),
    ).toBeInTheDocument();
  });

  it.each<[Partial<SessionSummary>, string]>([
    [
      { removingBy: "keep" },
      "Keep stopped half way. Choose Keep again to finish.",
    ],
    [
      { removingBy: "discard" },
      "Discard stopped half way. Keep saves the committed work on the branch and deletes the rest.",
    ],
    [
      {},
      "This session's folder is only partly there. Choose Keep, Resume or Discard.",
    ],
    [
      { removingBy: "keep", heldElsewhere: true },
      "This session's folder is only partly there.",
    ],
    [
      { removingBy: "resume", phase: "committing" },
      "This session's folder is being built again.",
    ],
    [
      { removingBy: "halfGone", phase: "committing" },
      "This session's folder is being worked on.",
    ],
  ])("a folder that is only partly there: %o", async (change, why) => {
    put(session("s", [T1], { removingSince: 1, ...change }));
    draw("s");
    await settle();
    expect(screen.getByText(why)).toBeInTheDocument();
    expect(fileRows()).toEqual([]);
    expect(git.gitRangeFiles).not.toHaveBeenCalled();
  });

  it("reads nothing in a folder that is about to be built again", async () => {
    put(session("s", [T1]));
    draw("s");
    await settle();
    expect(lastFiles()?.opts).toMatchObject({ enabled: true });
    act(() => useAgentStore.setState({ busy: { s: "resume" } }));
    expect(lastFiles()?.opts).toMatchObject({ enabled: false });
  });

  it("the first load", async () => {
    git.gitRangeFiles.mockReturnValue(new Promise(() => undefined));
    put(session("s", [T1]));
    draw("s");
    await settle();
    expect(screen.getByText("Loading changed files…")).toBeInTheDocument();
    expect(screen.queryByText("No changes yet.")).toBeNull();
  });

  it("a failed list, whose Retry keeps focus in the panel", async () => {
    git.gitRangeFiles.mockRejectedValue({
      kind: "git",
      message: "fatal: bad object",
      stderr: "fatal: bad object",
    });
    put(session("s", [T1]));
    const { user } = draw("s");
    await says("Couldn't read the changes.");
    let answer: (files: typeof FILES) => void = () => undefined;
    git.gitRangeFiles.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await user.click(screen.getByRole("button", { name: "Retry" }));
    // It holds until the read answers, and hands its focus on then.
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
    expect(screen.getByText(/bad object/)).toBeInTheDocument();
    answer(FILES);
    await waitFor(() => expect(fileRows()).toHaveLength(3));
    expect(document.activeElement).toBe(
      screen.getByRole("group", { name: "Changes" }),
    );
  });

  it("a turn whose own commit is gone", async () => {
    git.gitRangeFiles.mockRejectedValue({ kind: "git", message: "bad" });
    git.gitObjectsPresent.mockResolvedValue(false);
    put(session("s", [T1, T2]));
    const { user } = draw("s", { target: { turnId: "t2" } });
    await says("This turn's own commit is gone.");
    answerFiles(FILES);
    await user.click(
      screen.getByRole("button", { name: "Show the whole session" }),
    );
    expect(shownScope()).toBe("Whole session");
  });

  it("a worktree whose folder is missing", async () => {
    git.pathIsDir.mockResolvedValue(false);
    git.gitRangeFiles.mockImplementation(async (dir: string) => {
      if (dir !== REPO) throw { kind: "io", message: "no such folder" };
      return FILES;
    });
    put(session("s", [T1]));
    draw("s");
    await says(
      "This session's folder is gone. Resume rebuilds it from its branch.",
    );
    await waitFor(() => expect(fileRows()).toHaveLength(3));
    expect(git.gitRangeFiles).toHaveBeenLastCalledWith(
      REPO,
      BASE,
      "refs/heads/gd/session/s",
    );
  });

  it("a worktree whose folder is missing, with the button that builds it again", async () => {
    git.pathIsDir.mockResolvedValue(false);
    git.gitRangeFiles.mockImplementation(async (dir: string) => {
      if (dir !== REPO) throw { kind: "io", message: "no such folder" };
      return FILES;
    });
    put(session("s", [T1]));
    const { user } = draw("s");
    await says(
      "This session's folder is gone. Resume rebuilds it from its branch.",
    );
    const button = () => screen.getByRole("button", { name: "Resume" });
    act(() => useAgentStore.setState({ busy: { s: "keep" } }));
    expect(button()).toHaveAccessibleDescription("Keeping…");
    act(() => useAgentStore.setState({ busy: {} }));
    await user.click(button());
    await waitFor(() => expect(resumed).toHaveBeenCalledWith("s"));
    await waitFor(() =>
      expect(screen.queryByText(/This session's folder is gone/)).toBeNull(),
    );
    expect(document.activeElement).not.toBe(document.body);
  });

  it.each([
    ["a running turn", [T1, LIVE], "running", "No changes yet this turn."],
    ["a session", [T1], "idle", "No changes yet."],
  ] as const)("no files in %s", async (_, turns, phase, text) => {
    answerFiles([]);
    put(session("s", [...turns], { phase }));
    draw("s");
    await says(text);
    expect(shownScope()).toBeTruthy();
  });

  it("no files in a finished turn, and nothing uncommitted", async () => {
    answerFiles([]);
    put(session("s", [T1, T2]));
    const { user } = draw("s", { target: { turnId: "t2" } });
    await says("This turn changed no files.");
    await pickScope(user, "Uncommitted");
    await says("Everything is committed.");
  });

  it("a session that only reads has no scopes", () => {
    put(session("s", [T1], { workspace: NO_WORKSPACE }));
    draw("s");
    expect(
      screen.getByText(
        "This session only reads, so it has no changes of its own.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Changes shown/ })).toBeNull();
  });

  it("another range's empty list says nothing about this one", async () => {
    const live = runningTurn("t2", { before: A });
    put(session("s", [T1, live], { phase: "running" }));
    git.gitRangeFiles.mockImplementation((_dir: string, from: string) =>
      from === BASE ? new Promise(() => undefined) : Promise.resolve([]),
    );
    const { user } = draw("s");
    await screen.findByText("No changes yet this turn.");
    await pickScope(user, "Whole session");
    await settle(60);
    expect(screen.getByText("Loading changed files…")).toBeInTheDocument();
    expect(screen.queryByText("No changes yet.")).toBeNull();
  });

  it("the selected tab and the open file are marked without color", async () => {
    put(session("s", [T1]));
    draw("s");
    await diffRows();
    // The row's own `outline-none` would win over a width alone.
    expect(fileRow(PATH)).toHaveClass("forced-colors:outline-solid");
    expect(screen.getByRole("tab", { name: "Changes" })).toHaveClass(
      "forced-colors:data-active:outline-2",
    );
  });

  it("another range's rows read none of this one's files", async () => {
    put(session("s", [T1, T2]));
    const { user } = draw("s");
    await diffRows();
    git.gitRangeFiles.mockReturnValue(new Promise(() => undefined));
    git.gitRangeFileDiff.mockClear();
    await pickScope(user, "This turn");
    await settle(60);
    expect(fileRows()).toEqual([PATH]);
    expect(git.gitRangeFileDiff).not.toHaveBeenCalled();
  });

  it("nothing of one session shows in the next, in the same folder", async () => {
    const at = { workspace: CHECKOUT };
    const snap = turn("t1", { checkpoint: saved("snapshot", A), before: BASE });
    put(session("one", [snap], at));
    put(session("two", [{ ...snap, checkpoint: saved("snapshot", C) }], at));
    draw("one");
    await diffRows();
    git.gitRangeFiles.mockReturnValue(new Promise(() => undefined));
    await show({ id: "two" });
    await settle(60);
    expect(fileRows()).toEqual([]);
    expect(document.querySelector("tr[data-line]")).toBeNull();
    expect(screen.getByText("Loading changed files…")).toBeInTheDocument();
  });

  it("another range's rows fade until this one's are in", async () => {
    put(session("s", [T1, T2]));
    const { user } = draw("s");
    await diffRows();
    let answer: (files: typeof FILES) => void = () => undefined;
    git.gitRangeFiles.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    git.gitRangeFileDiff.mockResolvedValue(diffOf(PATH, TEXT));
    await pickScope(user, "This turn");
    expect(fileRows()).toEqual([PATH]);
    expect(screen.queryByText("This turn changed no files.")).toBeNull();
    answer([]);
    await says("This turn changed no files.");
  });
});

it("names the region by its tab where the screen draws the tabs", () => {
  put(session("s", [T1]));
  draw("s", { hideTabs: true });
  expect(screen.queryByRole("tab")).toBeNull();
  expect(screen.queryByRole("tabpanel")).toBeNull();
  expect(screen.getByRole("region", { name: "Changes" })).toBeInTheDocument();
});

it("ties its tabs to what they show", async () => {
  put(session("s", [T1]));
  draw("s");
  const tab = screen.getByRole("tab", { name: "Changes" });
  const body = screen.getByRole("tabpanel", { name: "Changes" });
  expect(tab).toHaveAttribute("aria-controls", body.id);
  await show({ tab: "subagents" });
  expect(screen.getByRole("tabpanel", { name: "Subagents" })).toBe(body);
});
