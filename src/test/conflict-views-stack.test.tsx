// jsdom evaluates no container query, so these tests pin the class tokens and
// DOM order of both conflict views; the layouts themselves are verified in the
// running app.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, type ReactNode } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  onTestFinished,
  vi,
} from "vitest";
import { revealElement } from "@/features/find/find-dom";
import {
  CONFLICT_ACTIONS_CLASS,
  CONFLICT_BODY_CLASS,
  CONFLICT_EDITOR_CLASS,
  CONFLICT_HOSTED_BODY_CLASS,
  CONFLICT_LIST_CLASS,
  CONFLICT_LIST_STATE_CLASS,
  CONFLICT_SCROLL_CLASS,
  CONFLICT_VIEW_CLASS,
} from "@/features/pulls/conflict-layout";
import { ResolveConflictsView } from "@/features/pulls/ResolveConflictsView";
import { ResolveRemotePrView } from "@/features/pulls/ResolveRemotePrView";
import { aiExcludePatterns } from "@/lib/ai/ignore";
import {
  getSecret,
  gitAbortRemotePrResolve,
  readRepoInstructions,
} from "@/lib/git/api";
import {
  type ConflictSides,
  conflictSides,
  diffContents,
} from "@/lib/git/conflict";
import type { RepoStatus } from "@/lib/git/types";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import type { LocalPr } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useConflictResolve } from "@/lib/stores/conflict-resolve";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/features/find/find-dom", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/features/find/find-dom")>();
  return { ...real, revealElement: vi.fn(real.revealElement) };
});

type StatusRead = {
  data: RepoStatus | undefined;
  isSuccess: boolean;
  isError: boolean;
  isPlaceholderData: boolean;
};

let statusRead: StatusRead;

// Finish & push is a stub, since the real one pushes; the other hooks stay real, and
// only the remote view's Discard is pressed here, over a mocked command.
const finishResolve = vi.hoisted(() => vi.fn());
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useRepoStatus: () => statusRead,
  useFinishRemotePrResolve: () => ({
    mutateAsync: finishResolve,
    isPending: false,
  }),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => true,
  useReviewConfigured: () => true,
}));
// The per-file editors are their own surfaces; this file pins the shell around them.
vi.mock("@/features/repository/ConflictFileView", () => ({
  ConflictFileView: ({ incomingBranch }: { incomingBranch?: string }) => (
    <p data-incoming-branch={incomingBranch}>file editor</p>
  ),
}));
vi.mock("@/features/repository/ConflictResolveView", () => ({
  ConflictResolveView: () => <p>ai editor</p>,
}));

// The AI proposal view itself renders through vi.importActual below, reaching
// phase "ready" on the harness of conflict-diff-scroller.test.tsx.
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  getSecret: vi.fn(),
  gitAbortRemotePrResolve: vi.fn(),
  readRepoInstructions: vi.fn(),
}));
vi.mock("@/lib/git/conflict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/conflict")>()),
  conflictSides: vi.fn(),
  resolveConflict: vi.fn(),
  diffContents: vi.fn(),
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(),
}));
const stream = vi.hoisted(() => ({
  text: "",
  run: vi.fn(),
  cancel: vi.fn(),
  reset: vi.fn(),
}));
vi.mock("@/lib/ai/stream", () => ({
  useAiTextStream: () => ({
    run: stream.run,
    cancel: stream.cancel,
    reset: stream.reset,
    generating: false,
    text: stream.text,
    status: "",
  }),
}));
vi.mock("sonner", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
  },
}));
vi.mock("@/features/diff/DiffSurfaceLazy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/diff/DiffSurfaceLazy")>()),
  GitDiffView: (props: { text: string }) => (
    <div data-testid="diff-view">{props.text}</div>
  ),
}));

const SIDES: ConflictSides = {
  working:
    "first\n<<<<<<< HEAD\nours line\n=======\ntheirs line\n>>>>>>> topic\nlast\n",
  base: "first\nbase line\nlast\n",
  ours: "first\nours line\nlast\n",
  theirs: "first\ntheirs line\nlast\n",
  aiIgnored: { ignored: false, unreadable: false },
  workingExists: true,
  workingUndecodable: false,
  undecodable: false,
  workingHash: "h1",
  workingMatchesSurvivor: null,
};
const CLEAN = "first\nours line\ntheirs line\nlast\n";
const PREVIEW =
  "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n" +
  "@@ -1,3 +1,4 @@\n first\n ours line\n+theirs line\n last\n";

// jsdom lays nothing out, so it has no scrollIntoView for the list nav to call.
Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repo";
const WT = "C:/data/gd-resolve-0123456789ab";
const LONG_BRANCH = "featurebranchwithaverylongnamethatneverbreaks";

const statusOf = (conflicts: string[]): StatusRead => ({
  data: {
    branch: null,
    entries: conflicts.map((path) => ({
      path,
      staged: null,
      unstaged: "conflicted",
    })),
  } as unknown as RepoStatus,
  isSuccess: true,
  isError: false,
  isPlaceholderData: false,
});

const UNREADABLE_READ: StatusRead = {
  data: undefined,
  isSuccess: false,
  isError: true,
  isPlaceholderData: false,
};

const localPr = (): LocalPr => ({
  id: "a",
  title: "PR A",
  body: "",
  base: "main",
  head: LONG_BRANCH,
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: "2026-01-01T00:00:00Z",
  pendingUpdate: {
    base: "main",
    head: LONG_BRANCH,
    worktreePath: WT,
    worktreeId: "0123456789ab",
    opId: "op-1",
    journalRepo: "C:/repo-checkout",
    startedAt: "2026-01-01T00:00:00Z",
  },
});

const mergePr = (): LocalPr => {
  const { pendingUpdate: _update, ...pr } = localPr();
  return {
    ...pr,
    pendingMerge: {
      base: "main",
      head: LONG_BRANCH,
      strategy: "merge",
      message: "PR A",
      worktreePath: WT,
      worktreeId: "0123456789ab",
      opId: "op-1",
      startedAt: "2026-01-01T00:00:00Z",
    },
  };
};

const VIEWS: Record<
  "local" | "localApproved" | "localMerge" | "localMergeRenamed" | "remote",
  () => ReactNode
> = {
  local: () => (
    <ResolveConflictsView
      repoPath={REPO}
      pr={localPr()}
      mode="update"
      approvalAtStake={false}
    />
  ),
  localApproved: () => (
    <ResolveConflictsView
      repoPath={REPO}
      pr={localPr()}
      mode="update"
      approvalAtStake
    />
  ),
  localMerge: () => (
    <ResolveConflictsView
      repoPath={REPO}
      pr={mergePr()}
      mode="merge"
      approvalAtStake={false}
    />
  ),
  localMergeRenamed: () => (
    <ResolveConflictsView
      repoPath={REPO}
      pr={{ ...mergePr(), head: "renamed-head" }}
      mode="merge"
      approvalAtStake={false}
    />
  ),
  // Listed as a harness in scripts/publish-hold-routes.test.mjs's RESOLVE_HOST.
  remote: () => (
    <ResolveRemotePrView
      repoPath={REPO}
      number={7}
      head={LONG_BRANCH}
      base="main"
      worktreePath={WT}
      worktreeId="0123456789ab"
      lens="origin"
      onDone={() => undefined}
    />
  ),
};

function renderView(kind: keyof typeof VIEWS) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = () => (
    <QueryClientProvider client={client}>{VIEWS[kind]()}</QueryClientProvider>
  );
  const result = render(tree());
  const root = result.container.firstElementChild as HTMLElement;
  const scroll = root.children[0] as HTMLElement;
  const header = scroll.children[0] as HTMLElement;
  const body = scroll.children[1] as HTMLElement;
  return {
    ...result,
    root,
    scroll,
    header,
    group: header.children[1] as HTMLElement,
    body,
    listbox: () => screen.getByRole("listbox", { name: "Conflicted files" }),
    editor: () => body.children[1] as HTMLElement,
    rerenderView: () => result.rerender(tree()),
  };
}

const rowOf = (listbox: HTMLElement, path: string) =>
  listbox.querySelector(`[data-row="${CSS.escape(path)}"]`);

const MANY = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"];

type Observed = {
  callback: ResizeObserverCallback;
  targets: Element[];
  disconnect: Mock<() => void>;
};
let observers: Observed[] = [];

function installCapturingObserver() {
  observers = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private entry: Observed;
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [], disconnect: vi.fn() };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.push(target);
      }
      unobserve = () => undefined;
      disconnect() {
        this.entry.disconnect();
      }
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  statusRead = statusOf(["a.ts", "b.ts", "c.ts"]);
  useUiStore.setState({ repoPath: REPO });
  useConflictResolve.setState({
    activePath: null,
    queue: [],
    scopePath: null,
    prefiltering: null,
  });
  stream.text = CLEAN;
  stream.run.mockImplementation(async () => stream.text);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(getSecret).mockImplementation(async () => "sk-test-000000");
  vi.mocked(readRepoInstructions).mockImplementation(async () => null);
  vi.mocked(aiExcludePatterns).mockImplementation(async () => []);
  vi.mocked(conflictSides).mockImplementation(async () => SIDES);
  vi.mocked(diffContents).mockResolvedValue(PREVIEW);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const tokens = (classes: string) => classes.split(" ");

describe("the shared layout classes", () => {
  const WIDE = "@min-[640px]/conflict-view:";
  const STACKED = "@max-[640px]/conflict-view:";

  it("stack the list above the editor below 640 px of the named container", () => {
    expect(tokens(CONFLICT_VIEW_CLASS)).toEqual(
      expect.arrayContaining([
        "@container/conflict-view",
        "flex",
        "min-h-0",
        "flex-1",
        "flex-col",
      ]),
    );
    expect(tokens(CONFLICT_BODY_CLASS)).toEqual(
      expect.arrayContaining([
        "flex",
        "min-h-0",
        "flex-1",
        "flex-col",
        `${WIDE}flex-row`,
      ]),
    );
    expect(tokens(CONFLICT_BODY_CLASS)).not.toContain("flex-row");
    // Only the wide layout pins the list's width; stacked, the list may shrink.
    expect(tokens(CONFLICT_LIST_CLASS)).not.toContain("shrink-0");
    expect(tokens(CONFLICT_LIST_CLASS)).toEqual(
      expect.arrayContaining([
        "max-h-40",
        "min-h-7",
        "overflow-y-auto",
        "border-b",
      ]),
    );
    expect(tokens(CONFLICT_EDITOR_CLASS)).toEqual(
      expect.arrayContaining(["min-h-64", "flex-1"]),
    );
    expect(tokens(CONFLICT_LIST_STATE_CLASS)).toContain("hidden");
  });

  it("scroll the stacked view as one column inside the query container", () => {
    expect(tokens(CONFLICT_SCROLL_CLASS)).toEqual(
      expect.arrayContaining([
        "relative",
        "flex",
        "min-h-0",
        "flex-1",
        "flex-col",
        "overflow-y-auto",
      ]),
    );
    expect(tokens(CONFLICT_SCROLL_CLASS)).not.toContain(
      "@container/conflict-view",
    );
    expect(tokens(CONFLICT_VIEW_CLASS)).not.toContain("overflow-y-auto");
  });

  it("keep a hosted editor's body minimum in both layouts and let the wide editor scroll on its own", () => {
    expect(tokens(CONFLICT_EDITOR_CLASS)).toEqual(
      expect.arrayContaining([
        "min-h-64",
        "flex-1",
        `${STACKED}basis-auto`,
        `${STACKED}shrink-0`,
        `${WIDE}relative`,
        `${WIDE}min-h-0`,
        `${WIDE}min-w-0`,
        `${WIDE}overflow-y-auto`,
      ]),
    );
    expect(tokens(CONFLICT_HOSTED_BODY_CLASS)).toEqual([
      `${STACKED}min-h-32`,
      `${STACKED}basis-0`,
      `${WIDE}min-h-28`,
      `${WIDE}basis-0`,
    ]);
    // Unprefixed, a token would also apply to the standalone editor's body.
    for (const token of tokens(CONFLICT_HOSTED_BODY_CLASS))
      expect(token.startsWith(STACKED) || token.startsWith(WIDE)).toBe(true);
  });

  it("wrap the header buttons right-aligned in their own group", () => {
    expect(tokens(CONFLICT_ACTIONS_CLASS)).toEqual(
      expect.arrayContaining(["ml-auto", "flex", "flex-wrap", "justify-end"]),
    );
  });

  it("restore the side-by-side layout from 640 px, cancelling every stacked token", () => {
    expect(tokens(CONFLICT_LIST_CLASS)).toEqual(
      expect.arrayContaining([
        `${WIDE}max-h-none`,
        `${WIDE}min-h-0`,
        `${WIDE}w-64`,
        `${WIDE}shrink-0`,
        `${WIDE}border-r`,
        `${WIDE}border-b-0`,
      ]),
    );
    expect(tokens(CONFLICT_SCROLL_CLASS)).toEqual(
      expect.arrayContaining([`${WIDE}static`, `${WIDE}overflow-visible`]),
    );
    expect(tokens(CONFLICT_BODY_CLASS)).toContain(`${WIDE}flex-row`);
    expect(tokens(CONFLICT_EDITOR_CLASS)).toContain(`${WIDE}min-h-0`);
    expect(tokens(CONFLICT_LIST_STATE_CLASS)).toContain(`${WIDE}block`);
  });
});

/** A state line shows in the editor column with nothing up to and including
 *  that column hidden, the column wearing exactly its constant, the list
 *  carrying both list constants whole (cn drops no token) and holding nothing
 *  focusable, and the pane sink staying the editor column's first child. */
function expectStateLine(view: ReturnType<typeof renderView>, text: RegExp) {
  const listbox = view.listbox();
  const editor = view.editor();
  expect(editor.className).toBe(CONFLICT_EDITOR_CLASS);
  expect(new Set(tokens(listbox.className))).toEqual(
    new Set([
      ...tokens(CONFLICT_LIST_CLASS),
      ...tokens(CONFLICT_LIST_STATE_CLASS),
    ]),
  );
  expect(
    listbox.querySelectorAll("button, a, input, textarea, [tabindex]"),
  ).toHaveLength(0);
  const sink = editor.children[0] as HTMLElement;
  expect(sink.tagName).toBe("SPAN");
  expect(sink.tabIndex).toBe(-1);
  const line = editor.children[1] as HTMLElement;
  expect(line).toHaveTextContent(text);
  for (let el: HTMLElement | null = line; el && el !== view.body; ) {
    expect(el.classList.contains("hidden")).toBe(false);
    el = el.parentElement;
  }
}

describe.each(["local", "remote"] as const)("%s conflict view", (kind) => {
  it("lays out through the shared classes, list before editor", () => {
    const view = renderView(kind);
    const listbox = view.listbox();
    expect(view.root.className).toBe(CONFLICT_VIEW_CLASS);
    expect([...view.root.children]).toEqual([view.scroll]);
    expect(view.scroll.className).toBe(CONFLICT_SCROLL_CLASS);
    expect(view.scroll).toHaveAttribute("data-conflict-scroll");
    expect([...view.scroll.children]).toEqual([view.header, view.body]);
    expect(view.header).toHaveClass("border-b");
    expect(view.group.className).toBe(CONFLICT_ACTIONS_CLASS);
    expect(view.body.className).toBe(CONFLICT_BODY_CLASS);
    expect(listbox.className).toBe(CONFLICT_LIST_CLASS);
    expect(listbox.parentElement).toBe(view.body);
    expect(view.editor().className).toBe(CONFLICT_EDITOR_CLASS);
    expect(
      listbox.compareDocumentPosition(view.editor()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("hides the list band, not the editor's line, once everything is resolved", () => {
    statusRead = statusOf([]);
    expectStateLine(renderView(kind), /All conflicts resolved/);
  });

  it("keeps the list band shown while files remain", () => {
    const listbox = renderView(kind).listbox();
    for (const token of tokens(CONFLICT_LIST_STATE_CLASS))
      expect(tokens(listbox.className)).not.toContain(token);
  });

  it("keeps arrow-key navigation in the listbox", async () => {
    const user = userEvent.setup();
    const listbox = renderView(kind).listbox();
    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    options[0].focus();
    await user.keyboard("{ArrowDown}");
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(options[1]);
    expect(vi.mocked(revealElement).mock.lastCall).toEqual([
      options[1],
      listbox,
      0,
    ]);
    await user.keyboard("{ArrowUp}");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(options[0]);
  });

  it("keeps the focused option in view when an AI walk moves the selection", () => {
    statusRead = statusOf(MANY);
    const view = renderView(kind);
    const listbox = view.listbox();
    const first = rowOf(listbox, "a.ts") as HTMLElement;
    first.focus();
    vi.mocked(revealElement).mockClear();
    act(() => {
      useConflictResolve.setState({ scopePath: WT, activePath: "g.ts" });
    });
    expect(rowOf(listbox, "g.ts")).toHaveAttribute("aria-selected", "true");
    expect(revealElement).toHaveBeenCalledWith(first, listbox, 0);
    expect(revealElement).not.toHaveBeenCalledWith(
      rowOf(listbox, "g.ts"),
      expect.anything(),
      expect.anything(),
    );
    expect(document.activeElement).toBe(first);
  });

  it("reveals the row an AI walk selects while focus is outside the list", () => {
    statusRead = statusOf(MANY);
    const view = renderView(kind);
    const listbox = view.listbox();
    expect(listbox.contains(document.activeElement)).toBe(false);
    vi.mocked(revealElement).mockClear();
    act(() => {
      useConflictResolve.setState({ scopePath: WT, activePath: "g.ts" });
    });
    expect(rowOf(listbox, "g.ts")).toHaveAttribute("aria-selected", "true");
    expect(revealElement).toHaveBeenCalledWith(
      rowOf(listbox, "g.ts"),
      listbox,
      0,
    );
  });

  it("reveals the row the self-heal selects once the selected file resolves", () => {
    const view = renderView(kind);
    const listbox = view.listbox();
    vi.mocked(revealElement).mockClear();
    statusRead = statusOf(["b.ts", "c.ts"]);
    view.rerenderView();
    expect(rowOf(listbox, "b.ts")).toHaveAttribute("aria-selected", "true");
    expect(revealElement).toHaveBeenCalledWith(
      rowOf(listbox, "b.ts"),
      listbox,
      0,
    );
  });

  /** A list over MANY with `f.ts` selected, its resize watcher found. */
  function renderResizable() {
    installCapturingObserver();
    statusRead = statusOf(MANY);
    const view = renderView(kind);
    const listbox = view.listbox();
    const watcher = observers.find((o) => o.targets.includes(listbox));
    expect(watcher).toBeDefined();
    act(() => {
      useConflictResolve.setState({ scopePath: WT, activePath: "f.ts" });
    });
    return { view, listbox, watcher };
  }

  it("keeps the focused option in view when the list resizes, never on a scroll", () => {
    const { view, listbox, watcher } = renderResizable();
    const first = rowOf(listbox, "a.ts") as HTMLElement;
    first.focus();
    vi.mocked(revealElement).mockClear();
    fireEvent.scroll(listbox);
    expect(revealElement).not.toHaveBeenCalled();
    act(() => {
      watcher?.callback([], {} as ResizeObserver);
    });
    expect(revealElement).toHaveBeenCalledWith(first, listbox, 0);
    expect(revealElement).not.toHaveBeenCalledWith(
      rowOf(listbox, "f.ts"),
      expect.anything(),
      expect.anything(),
    );
    expect(document.activeElement).toBe(first);
    view.unmount();
    expect(watcher?.disconnect).toHaveBeenCalled();
  });

  it("reveals the selected row when the list resizes with focus outside it", () => {
    const { view, listbox, watcher } = renderResizable();
    expect(listbox.contains(document.activeElement)).toBe(false);
    vi.mocked(revealElement).mockClear();
    fireEvent.scroll(listbox);
    expect(revealElement).not.toHaveBeenCalled();
    act(() => {
      watcher?.callback([], {} as ResizeObserver);
    });
    expect(revealElement).toHaveBeenCalledWith(
      rowOf(listbox, "f.ts"),
      listbox,
      0,
    );
    view.unmount();
    expect(watcher?.disconnect).toHaveBeenCalled();
  });

  it("lets every branch name in the update heading wrap anywhere", () => {
    const view = renderView(kind);
    const branches = [...view.header.querySelectorAll(".font-mono")];
    expect(branches).toHaveLength({ local: 3, remote: 2 }[kind]);
    for (const span of branches) expect(span).toHaveClass("wrap-anywhere");
  });
});

describe("local conflict view only", () => {
  it("hides the list band, not the editor's line, while the worktree is unreadable", () => {
    statusRead = UNREADABLE_READ;
    expectStateLine(renderView("local"), /worktree can't be read/);
  });

  it("lets the branch name in the update done line wrap anywhere", () => {
    statusRead = statusOf([]);
    const view = renderView("local");
    // The editor arm's copy: the list's copy is hidden while stacked.
    const spans = view.editor().querySelectorAll(".font-mono");
    expect(spans).toHaveLength(1);
    expect(spans[0]).toHaveTextContent(LONG_BRANCH);
    expect(spans[0]).toHaveClass("wrap-anywhere");
  });

  it.each([
    ["local", "."],
    ["localApproved", "; this clears the PR's approval."],
  ] as const)("flows the done line as one block (%s)", (kind, tail) => {
    statusRead = statusOf([]);
    const view = renderView(kind);
    const row = view.editor().children[1] as HTMLElement;
    expect(row).toHaveClass("flex");
    expect(row.children).toHaveLength(1);
    const block = row.children[0] as HTMLElement;
    const branch = row.querySelector(".font-mono");
    expect(branch).toHaveTextContent(LONG_BRANCH);
    expect(block).toContainElement(branch as HTMLElement);
    expect(block.textContent).toBe(
      `All conflicts resolved. Finish update to apply the merge to ${LONG_BRANCH}${tail}`,
    );
  });

  it.each([
    ["the merged branch in merge mode", "localMerge", LONG_BRANCH],
    [
      "the paused merge's own head over the record's",
      "localMergeRenamed",
      LONG_BRANCH,
    ],
    ["nothing in update mode", "local", null],
  ] as const)("names the incoming side: %s", (_case, kind, branch) => {
    renderView(kind);
    expect(
      screen.getByText("file editor").getAttribute("data-incoming-branch"),
    ).toBe(branch);
  });

  it("keeps the merge heading's branch names on its one truncated line", () => {
    const view = renderView("localMerge");
    const branches = [...view.header.querySelectorAll(".font-mono")];
    expect(branches).toHaveLength(2);
    for (const span of branches) {
      expect(span).not.toHaveClass("wrap-anywhere");
      expect(span.parentElement).toHaveClass("min-w-0", "truncate");
    }
  });
});

describe("remote conflict view only", () => {
  it("keeps the heading's icon on the sentence's first line", () => {
    const view = renderView("remote");
    const box = view.header.children[0] as HTMLElement;
    expect(box).toHaveClass("flex", "items-start");
    expect(box).not.toHaveClass("items-center");
    expect(box.querySelector("svg")).toHaveClass("mt-px");
  });
});

describe("the AI proposal view", () => {
  it("wraps its view switcher and its action bar in a narrow pane", async () => {
    const { switcher } = await renderAiView();
    expect(switcher).toHaveClass("flex", "flex-wrap");
    const accept = screen.getByRole("button", { name: "Accept & stage" });
    for (const row of [switcher.parentElement, accept.parentElement])
      expect(row).toHaveClass("flex", "flex-wrap");
  });

  it("keeps the notices, body and controls of a queued proposal that still holds markers", async () => {
    stream.text = SIDES.working;
    useConflictResolve.setState({
      scopePath: REPO,
      activePath: "dir/a.txt",
      queue: ["dir/b.txt"],
      prefiltering: null,
    });
    const { switcher } = await renderAiView();
    expect(
      screen.getByText("Resolving conflicts with AI — 1 more after this."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "The proposal still has conflict markers — regenerate, or accept and fix the rest by hand.",
      ),
    ).toBeInTheDocument();
    for (const name of ["Skip", "Regenerate", "Accept"])
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    const body = screen.getByTestId("diff-view").parentElement;
    expect(body).toHaveClass(
      "relative",
      "min-h-0",
      "flex-1",
      "overflow-auto",
      ...tokens(CONFLICT_HOSTED_BODY_CLASS),
    );
    expect(switcher).toHaveClass("flex", "flex-wrap");
    const accept = screen.getByRole("button", { name: "Accept" });
    for (const row of [switcher.parentElement, accept.parentElement])
      expect(row).toHaveClass("flex", "flex-wrap");
  });

  it("caps the provider label, and hovering sets its whole text as the title when clipped and clears it when not", async () => {
    const user = userEvent.setup();
    await renderAiView();
    const label = screen.getByText(/ · /);
    const whole = label.textContent ?? "";
    expect(whole).not.toBe("");
    expect(label).toHaveClass(
      "max-w-[calc(100%-6rem)]",
      "shrink-0",
      "truncate",
    );
    const scrollWidth = vi
      .spyOn(label, "scrollWidth", "get")
      .mockReturnValue(300);
    vi.spyOn(label, "clientWidth", "get").mockReturnValue(120);
    await user.hover(label);
    expect(label).toHaveAttribute("title", whole);
    await user.unhover(label);

    scrollWidth.mockReturnValue(120);
    await user.hover(label);
    expect(label).not.toHaveAttribute("title");
  });

  it("drops the clipped label's title when the review model changes", async () => {
    const user = userEvent.setup();
    const { client } = await renderAiView();
    const label = screen.getByText(/ · /);
    vi.spyOn(label, "scrollWidth", "get").mockReturnValue(300);
    vi.spyOn(label, "clientWidth", "get").mockReturnValue(120);
    await user.hover(label);
    expect(label).toHaveAttribute("title", label.textContent ?? "");

    const model = "claude-sonnet-4-6-with-a-long-context-preview-suffix";
    const settings = structuredClone(DEFAULT_SETTINGS);
    act(() =>
      client.setQueryData(settingsKeys.settings, {
        ...settings,
        reviewAi: { ...settings.reviewAi, model },
      }),
    );
    // react-query delivers the change on a later tick.
    const relabelled = await screen.findByText(new RegExp(` · ${model}$`));
    expect(relabelled).not.toHaveAttribute("title");
  });
});

/** The real AI proposal view over `dir/a.txt`, resolved to its view switcher,
 *  with the client holding its settings. */
async function renderAiView() {
  const { ConflictResolveView } = await vi.importActual<
    typeof import("@/features/repository/ConflictResolveView")
  >("@/features/repository/ConflictResolveView");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(DEFAULT_SETTINGS));
  client.setQueryData(settingsKeys.secret("anthropic"), {
    length: 14,
    masked: "sk-tes...0000",
  });
  const sink = createRef<HTMLDivElement>();
  render(
    <QueryClientProvider client={client}>
      <div ref={sink} tabIndex={-1} />
      <ConflictResolveView repoPath={REPO} path="dir/a.txt" focusSink={sink} />
    </QueryClientProvider>,
  );
  const switcher = await screen.findByRole("group", {
    name: "Resolution view",
  });
  return { switcher, client };
}

const region = (n: number) =>
  `<<<<<<< HEAD\nours ${n}\n=======\ntheirs ${n}\n>>>>>>> topic\nbetween ${n}\n`;
const THREE_REGIONS: ConflictSides = {
  ...SIDES,
  working: `first\n${region(1)}${region(2)}${region(3)}`,
  workingHash: "h3",
};

/** The real conflict editor over three regions, inside a marked conflict-view
 *  scroller or standalone, once its jump buttons render. */
async function renderFileEditor(marked: boolean) {
  const { ConflictFileView } = await vi.importActual<
    typeof import("@/features/repository/ConflictFileView")
  >("@/features/repository/ConflictFileView");
  vi.mocked(conflictSides).mockImplementation(async () => THREE_REGIONS);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const sink = createRef<HTMLDivElement>();
  const editor = (
    <ConflictFileView repoPath={REPO} path="dir/a.txt" focusSink={sink} />
  );
  const outer = createRef<HTMLDivElement>();
  render(
    <QueryClientProvider client={client}>
      <div ref={sink} tabIndex={-1} />
      {marked ? (
        <div ref={outer} data-conflict-scroll>
          {editor}
        </div>
      ) : (
        editor
      )}
    </QueryClientProvider>,
  );
  const next = await screen.findByRole("button", { name: "Next conflict" });
  const previous = screen.getByRole("button", { name: "Previous conflict" });
  const headers = [
    ...document.querySelectorAll<HTMLElement>("[data-conflict-ordinal]"),
  ];
  expect(headers).toHaveLength(3);
  const body = headers[0].closest(".overflow-auto") as HTMLElement;
  expect(body).not.toBeNull();
  return { next, previous, headers, body, outer: outer.current };
}

describe("the manual conflict editor", () => {
  it("keeps its body's minimum in both layouts through the shared class", async () => {
    const { body } = await renderFileEditor(false);
    expect(body).toHaveClass(
      "min-h-0",
      "flex-1",
      "overflow-auto",
      ...tokens(CONFLICT_HOSTED_BODY_CLASS),
    );
  });

  for (const [host, marked] of [
    ["hosted", true],
    ["standalone", false],
  ] as const)
    it(`positions its body for the hidden text it scrolls, ${host}`, async () => {
      const { body } = await renderFileEditor(marked);
      expect(body).toHaveClass("relative");
    });
});

/** A client rect `height` px tall whose top edge sits `top` px down. */
const rectAt = (top: number, height: number) =>
  ({
    top,
    bottom: top + height,
    left: 0,
    right: 600,
    width: 600,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

describe("a jump in the conflict editor", () => {
  it("reveals the landed region's body, then its header, through the view's scroller on every press", async () => {
    const user = userEvent.setup();
    const { next, previous, headers, body, outer } =
      await renderFileEditor(true);
    for (const [button, ordinal] of [
      [next, 0],
      [next, 1],
      [previous, 0],
    ] as const) {
      vi.mocked(revealElement).mockClear();
      await user.click(button);
      const landed = document.activeElement;
      expect(landed).toBe(headers[ordinal]);
      expect(landed).toHaveAttribute("data-conflict-ordinal");
      expect(vi.mocked(revealElement).mock.calls).toEqual([
        [body, outer, 0],
        [landed, outer, 0],
      ]);
    }
  });

  for (const [host, marked] of [
    ["a hosted", true],
    ["the standalone", false],
  ] as const)
    it(`returns the body to its left edge on a jump in ${host} editor`, async () => {
      const user = userEvent.setup();
      const { next, headers, body } = await renderFileEditor(marked);
      const scrollBy = vi.fn();
      body.scrollBy = scrollBy;
      vi.spyOn(body, "scrollLeft", "get").mockReturnValue(37);
      await user.click(next);
      expect(document.activeElement).toBe(headers[0]);
      expect(scrollBy.mock.calls).toEqual([
        [{ left: -37, behavior: "instant" }],
      ]);
    });

  it("resets the sideways scroll, scrolls to a header below the body, then reveals, in that order", async () => {
    const user = userEvent.setup();
    const { next, headers, body, outer } = await renderFileEditor(true);
    const scrollBy = vi.fn();
    body.scrollBy = scrollBy;
    vi.spyOn(body, "scrollLeft", "get").mockReturnValue(37);
    vi.spyOn(body, "clientHeight", "get").mockReturnValue(200);
    // The body's viewport starts 120 px down; each header sits 500 px or more
    // below that top edge.
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue(rectAt(120, 200));
    headers.forEach((header, i) => {
      vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
        rectAt(620 + 200 * i, 32),
      );
    });
    const focus = vi.spyOn(headers[0], "focus");
    vi.mocked(revealElement).mockClear();
    await user.click(next);
    const landed = document.activeElement;
    expect(landed).toBe(headers[0]);
    const reveal = vi.mocked(revealElement).mock;
    const steps = [
      ...focus.mock.calls.map((args, i) => ({
        at: focus.mock.invocationCallOrder[i],
        args: args as unknown[],
      })),
      ...scrollBy.mock.calls.map((args, i) => ({
        at: scrollBy.mock.invocationCallOrder[i],
        args: args as unknown[],
      })),
      ...reveal.calls.map((args, i) => ({
        at: reveal.invocationCallOrder[i],
        args: args as unknown[],
      })),
    ].sort((a, b) => a.at - b.at);
    expect(steps.map((step) => step.args)).toEqual([
      [{ preventScroll: true }],
      [{ left: -37, behavior: "instant" }],
      [{ top: 500, behavior: "instant" }],
      [body, outer, 0],
      [landed, outer, 0],
    ]);
  });

  it("scrolls the body up to a header above its viewport, with no sideways reset at the left edge", async () => {
    const user = userEvent.setup();
    const { next, headers, body } = await renderFileEditor(true);
    const scrollBy = vi.fn();
    body.scrollBy = scrollBy;
    vi.spyOn(body, "clientHeight", "get").mockReturnValue(200);
    // The body's viewport starts 120 px down; the first header sits 100 px
    // above that top edge.
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue(rectAt(120, 200));
    vi.spyOn(headers[0], "getBoundingClientRect").mockReturnValue(
      rectAt(20, 32),
    );
    await user.click(next);
    expect(document.activeElement).toBe(headers[0]);
    expect(scrollBy.mock.calls).toEqual([[{ top: -100, behavior: "instant" }]]);
  });

  // The body's viewport spans 120 to 320 px and the header is 32 px tall, so
  // the flush cases sit exactly on its top and bottom edges.
  it.each([
    ["flush with its top edge", 120],
    ["inside it", 150],
    ["flush with its bottom edge", 288],
  ])("leaves the body still for a header %s", async (_where, headerTop) => {
    const user = userEvent.setup();
    const { next, headers, body } = await renderFileEditor(true);
    const scrollBy = vi.fn();
    body.scrollBy = scrollBy;
    vi.spyOn(body, "clientHeight", "get").mockReturnValue(200);
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue(rectAt(120, 200));
    vi.spyOn(headers[0], "getBoundingClientRect").mockReturnValue(
      rectAt(headerTop, 32),
    );
    await user.click(next);
    expect(document.activeElement).toBe(headers[0]);
    expect(scrollBy.mock.calls).toEqual([]);
  });

  it("scrolls the body to a header cut off by its bottom edge", async () => {
    const user = userEvent.setup();
    const { next, headers, body } = await renderFileEditor(true);
    const scrollBy = vi.fn();
    body.scrollBy = scrollBy;
    vi.spyOn(body, "clientHeight", "get").mockReturnValue(200);
    // The body's viewport spans 120 to 320 px; the first header starts inside
    // it and ends 12 px below it.
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue(rectAt(120, 200));
    vi.spyOn(headers[0], "getBoundingClientRect").mockReturnValue(
      rectAt(300, 32),
    );
    await user.click(next);
    expect(document.activeElement).toBe(headers[0]);
    expect(scrollBy.mock.calls).toEqual([[{ top: 180, behavior: "instant" }]]);
  });

  it("lands a file's first region on open without focus, a sideways reset or a reveal through the conflict view's scroller", async () => {
    // The body is created by the render, so every stand-in sits on the
    // prototype, each undone however far the installs got; jsdom defines no
    // Element.scrollBy.
    const undo: (() => void)[] = [];
    try {
      const own = Object.getOwnPropertyDescriptor(
        Element.prototype,
        "scrollBy",
      );
      const scrollBy = vi.fn();
      Object.defineProperty(Element.prototype, "scrollBy", {
        configurable: true,
        writable: true,
        value: scrollBy,
      });
      undo.push(() => {
        if (own) Object.defineProperty(Element.prototype, "scrollBy", own);
        else Reflect.deleteProperty(Element.prototype, "scrollBy");
      });
      const scrollLeft = vi
        .spyOn(Element.prototype, "scrollLeft", "get")
        .mockReturnValue(37);
      undo.push(() => scrollLeft.mockRestore());
      const clientHeight = vi
        .spyOn(Element.prototype, "clientHeight", "get")
        .mockReturnValue(200);
      undo.push(() => clientHeight.mockRestore());
      // The body's 200 px viewport starts 120 px down; the first region
      // header sits 500 px below that top edge.
      const rect = vi
        .spyOn(Element.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: Element) {
          return this.getAttribute("data-conflict-ordinal") === "0"
            ? rectAt(620, 32)
            : rectAt(120, 200);
        });
      undo.push(() => rect.mockRestore());
      // Focus sits outside the editor before it mounts and must stay there.
      const sentinel = document.createElement("button");
      document.body.append(sentinel);
      undo.push(() => sentinel.remove());
      sentinel.focus();
      expect(document.activeElement).toBe(sentinel);

      const { body, outer } = await renderFileEditor(true);
      expect(outer).not.toBeNull();
      expect(scrollBy.mock.calls).toEqual([
        [{ top: 500, behavior: "instant" }],
      ]);
      expect(scrollBy.mock.contexts).toEqual([body]);
      expect(document.activeElement).toBe(sentinel);
      for (const call of vi.mocked(revealElement).mock.calls)
        expect(call[1]).not.toBe(outer);
    } finally {
      for (const restore of undo.reverse()) restore();
    }
  });

  it("makes no outer reveal in a standalone editor", async () => {
    const user = userEvent.setup();
    const { next, headers } = await renderFileEditor(false);
    vi.mocked(revealElement).mockClear();
    await user.click(next);
    expect(document.activeElement).toBe(headers[0]);
    expect(revealElement).not.toHaveBeenCalled();
  });
});

describe("a remote resolution that settles", () => {
  /** Presses `button`, leaves when `away`, then lets the command settle. */
  async function run(
    button: "Finish & push" | "Discard",
    away: boolean,
    error?: unknown,
  ) {
    statusRead = statusOf([]);
    let settle!: () => void;
    const answer = new Promise<never>((resolve, reject) => {
      const pushed = { status: "pushed" } as unknown as never;
      settle = () => (error === undefined ? resolve(pushed) : reject(error));
    });
    const command =
      button === "Discard" ? vi.mocked(gitAbortRemotePrResolve) : finishResolve;
    command.mockReturnValue(answer);
    const realAsk = useConfirm.getState().ask;
    useConfirm.setState({ ask: vi.fn(async () => true) });
    renderView("remote");
    await userEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
    if (away) act(() => useUiStore.setState({ repoPath: "C:/other" }));
    await act(async () => settle());
    useConfirm.setState({ ask: realAsk });
  }

  it.each([
    ["Finish & push", false, `Conflicts resolved — pushed ${LONG_BRANCH}`],
    [
      "Finish & push",
      true,
      `Conflicts resolved in repo — pushed ${LONG_BRANCH}`,
    ],
    ["Discard", false, "Resolution discarded"],
    ["Discard", true, "Resolution discarded in repo"],
  ] as const)(
    "%s with the user away: %s says %s",
    async (button, away, line) => {
      await run(button, away);
      await waitFor(() =>
        expect(vi.mocked(toast.success).mock.calls).toEqual([[line]]),
      );
    },
  );

  // Controls: drop a button's reason; red. Rank Finish's conflicts first; red.
  it("a running discard holds every action with its reason", async () => {
    vi.mocked(gitAbortRemotePrResolve).mockReturnValue(
      new Promise(() => undefined),
    );
    const realAsk = useConfirm.getState().ask;
    onTestFinished(() => useConfirm.setState({ ask: realAsk }));
    useConfirm.setState({ ask: vi.fn(async () => true) });
    renderView("remote");
    const discard = screen.getByRole("button", { name: "Discard" });
    await userEvent.click(discard);
    await waitFor(() =>
      expect(discard).toHaveAttribute("aria-disabled", "true"),
    );
    for (const name of ["Resolve all with AI", "Discard", "Finish & push"]) {
      const held = screen.getByRole("button", { name });
      expect(held).toHaveAttribute("aria-disabled", "true");
      expect(held).not.toHaveAttribute("disabled");
      expect(held).toHaveAccessibleDescription(ACT_PENDING_REASON);
    }
  });

  it.each(["Finish & push", "Discard"] as const)(
    "a failed %s notes the repository left",
    async (button) => {
      await run(button, true, { kind: "git", message: "boom" });
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          expect.objectContaining({ description: "In repo" }),
        ),
      );
    },
  );
});
