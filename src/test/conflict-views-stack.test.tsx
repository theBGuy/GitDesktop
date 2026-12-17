// jsdom evaluates no container query, so these tests pin the class tokens and
// DOM order of both conflict views; the layouts themselves are verified in the
// running app.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, type ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import { revealElement } from "@/features/find/find-dom";
import {
  CONFLICT_ACTIONS_CLASS,
  CONFLICT_BODY_CLASS,
  CONFLICT_EDITOR_CLASS,
  CONFLICT_LIST_CLASS,
  CONFLICT_LIST_STATE_CLASS,
  CONFLICT_SCROLL_CLASS,
  CONFLICT_VIEW_CLASS,
} from "@/features/pulls/conflict-layout";
import { ResolveConflictsView } from "@/features/pulls/ResolveConflictsView";
import { ResolveRemotePrView } from "@/features/pulls/ResolveRemotePrView";
import { aiExcludePatterns } from "@/lib/ai/ignore";
import { getSecret, readRepoInstructions } from "@/lib/git/api";
import {
  type ConflictSides,
  conflictSides,
  diffContents,
} from "@/lib/git/conflict";
import type { RepoStatus } from "@/lib/git/types";
import type { LocalPr } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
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

// The finish and discard hooks stay real: no test here presses them, so none
// reaches the backend.
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useRepoStatus: () => statusRead,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => true,
  useReviewConfigured: () => true,
}));
// The per-file editors are their own surfaces; this file pins the shell around them.
vi.mock("@/features/repository/ConflictFileView", () => ({
  ConflictFileView: () => <p>file editor</p>,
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
  "local" | "localApproved" | "localMerge" | "remote",
  () => ReactNode
> = {
  local: () => (
    <ResolveConflictsView repoPath={REPO} pr={localPr()} mode="update" />
  ),
  localApproved: () => (
    <ResolveConflictsView
      repoPath={REPO}
      pr={{ ...localPr(), approved: true }}
      mode="update"
    />
  ),
  localMerge: () => (
    <ResolveConflictsView repoPath={REPO} pr={mergePr()} mode="merge" />
  ),
  // Listed as a harness in scripts/publish-hold-routes.test.mjs's RESOLVE_HOST.
  remote: () => (
    <ResolveRemotePrView
      repoPath={REPO}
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
  stream.run.mockImplementation(async () => true);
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
    renderView(kind);
    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    options[0].focus();
    await user.keyboard("{ArrowDown}");
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(options[1]);
    await user.keyboard("{ArrowUp}");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(options[0]);
  });

  it("reveals the row an AI walk moves the selection to, without moving focus", () => {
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
    expect(revealElement).toHaveBeenCalledWith(
      rowOf(listbox, "g.ts"),
      listbox,
      0,
    );
    expect(document.activeElement).toBe(first);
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

  it("reveals the selected row when the list resizes, never on a scroll", () => {
    installCapturingObserver();
    statusRead = statusOf(MANY);
    const view = renderView(kind);
    const listbox = view.listbox();
    const watcher = observers.find((o) => o.targets.includes(listbox));
    expect(watcher).toBeDefined();
    act(() => {
      useConflictResolve.setState({ scopePath: WT, activePath: "f.ts" });
    });
    const first = rowOf(listbox, "a.ts") as HTMLElement;
    first.focus();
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
    expect(document.activeElement).toBe(first);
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
    expect(box).toHaveClass("items-start");
    expect(box).not.toHaveClass("items-center");
    expect(box.querySelector("svg")).toHaveClass("mt-px");
  });
});

describe("the AI proposal view", () => {
  it("wraps its view switcher and its action bar in a narrow pane", async () => {
    const { ConflictResolveView } = await vi.importActual<
      typeof import("@/features/repository/ConflictResolveView")
    >("@/features/repository/ConflictResolveView");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(
      settingsKeys.settings,
      structuredClone(DEFAULT_SETTINGS),
    );
    client.setQueryData(settingsKeys.secret("anthropic"), {
      length: 14,
      masked: "sk-tes...0000",
    });
    const sink = createRef<HTMLDivElement>();
    render(
      <QueryClientProvider client={client}>
        <div ref={sink} tabIndex={-1} />
        <ConflictResolveView
          repoPath={REPO}
          path="dir/a.txt"
          focusSink={sink}
        />
      </QueryClientProvider>,
    );
    const switcher = await screen.findByRole("group", {
      name: "Resolution view",
    });
    const accept = screen.getByRole("button", { name: "Accept & stage" });
    for (const row of [switcher.parentElement, accept.parentElement])
      expect(row).toHaveClass("flex", "flex-wrap");
  });
});
