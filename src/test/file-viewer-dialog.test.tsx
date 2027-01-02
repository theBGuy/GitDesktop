// The file viewer's dialog: which version its title names, what each kind of file shows, which of its
// controls work, and where the focus is. The read is mocked; its text pane has a suite of its own.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  type ComponentProps,
  type ComponentType,
  lazy,
  useSyncExternalStore,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileViewerDialog } from "@/features/files/FileViewerDialog";
import { splitLines } from "@/features/files/file-text";
import type { FileVersion } from "@/features/files/view-offer";
import type { FileText, Shown, ViewedFile } from "@/features/files/viewed-file";
import { resetFindStoreForTests } from "@/features/find/find-store";
import { TabPanel } from "@/features/repository/TabPanel";
import { copyText } from "@/lib/clipboard";
import {
  committedPathKind,
  gitBlame,
  gitCommitParents,
  openWithDefault,
  openWithProgram,
  revealInExplorer,
} from "@/lib/git/api";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

/** The mocked read's answer, and what else a case sets. */
const world = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    view: null as unknown,
    /** Drawn in place of the contents: the same, in a chunk that a case lets in. */
    late: null as ComponentType<ContentsProps> | null,
    /** The tallest an element gets here, in px; 0 as in jsdom, which lays nothing out. */
    tallest: 0,
    listeners,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
});
vi.mock("@/features/files/use-viewed-file", () => ({
  useViewedFile: () => useSyncExternalStore(world.subscribe, () => world.view),
}));
type Contents = typeof import("@/features/files/FileContents");
type ContentsProps = ComponentProps<Contents["FileContents"]>;
vi.mock("@/features/files/FileContents", async (importOriginal) => {
  const { FileContents } = await importOriginal<Contents>();
  return {
    FileContents: (props: ContentsProps) => {
      const Shown = world.late ?? FileContents;
      return <Shown {...props} />;
    },
  };
});
vi.mock("@/features/files/use-file-colors", () => ({
  useFileColors: ({ file }: { file: FileText }) => ({
    runsFor: (index: number) =>
      file.lines[index] ? [{ text: file.lines[index].slice(0, 4_000) }] : [],
  }),
}));
vi.mock("@/lib/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/clipboard")>()),
  copyText: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  committedPathKind: vi.fn(),
  gitBlame: vi.fn(),
  gitCommitParents: vi.fn(),
  gitFileLog: vi.fn(async () => []),
  openWithDefault: vi.fn(async () => undefined),
  openWithProgram: vi.fn(async () => undefined),
  revealInExplorer: vi.fn(async () => undefined),
}));

vi.setConfig({ testTimeout: 20_000 });

const undo: (() => void)[] = [];
/** A box tall enough for the list to draw its rows. */
function layOut() {
  const define = (proto: object, key: string, desc: PropertyDescriptor) => {
    const original = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    undo.push(() => {
      if (original) Object.defineProperty(proto, key, original);
      else Reflect.deleteProperty(proto, key);
    });
  };
  define(Element.prototype, "scrollTo", { value: () => undefined });
  define(HTMLElement.prototype, "clientHeight", { get: () => 600 });
  define(HTMLElement.prototype, "offsetWidth", { get: () => 900 });
  define(HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      // Taller than anything drawn: the element that asks how much fits.
      if (Number.parseFloat(this.style.height) > 30_000_000)
        return world.tallest;
      return this.hasAttribute("data-index") ? 18 : 600;
    },
  });
}

const REPO = "C:/repo";
const ID = "c3923d40c435babc76e203caa2a2fdc53257f12a";
const PARENT = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
const WORKING: FileVersion = {
  rev: null,
  olderRev: "HEAD",
  source: "local",
  deletedIn: "workingTree",
};
const COMMIT: FileVersion = {
  rev: ID,
  olderRev: `${ID}~1`,
  source: "local",
  deletedIn: "commit",
};
const CHANGES: FileVersion = {
  ...COMMIT,
  olderRev: PARENT,
  deletedIn: "changes",
};
const FORGE: FileVersion = {
  ...COMMIT,
  olderRev: null,
  source: { lens: "origin" },
};

const HERE: Shown = { rev: null, older: false };
const THERE: Shown = { rev: ID, older: false };
const LAST: Shown = { rev: "HEAD", older: true };
const BEFORE: Shown = { rev: `${ID}~1`, older: true };

const file = (text: string, more: Partial<FileText> = {}): FileText => ({
  text,
  lines: splitLines(text),
  lossy: false,
  encoding: "utf-8",
  bom: false,
  ...more,
});
const text = (
  body: string | FileText = "one\ntwo\n",
  shown: Shown = HERE,
): ViewedFile => ({
  kind: "text",
  text: typeof body === "string" ? file(body) : body,
  size: 8,
  shown,
});
const base64 = (body: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(body)));
const SVG = '<svg xmlns="http://www.w3.org/2000/svg">\n<rect/>\n</svg>\n';
const svg = (body = SVG, shown: Shown = HERE): ViewedFile => ({
  kind: "image",
  base64: base64(body),
  mime: "image/svg+xml",
  size: body.length,
  shown,
});
const png = (shown: Shown = HERE): ViewedFile => ({
  kind: "image",
  base64: "iVBORw0KGgo=",
  mime: "image/png",
  size: 21_504,
  shown,
});
/** A text of so many lines, none of them built. */
const lines = (count: number): FileText => ({
  ...file("x"),
  lines: new Array<string>(count),
});
/** The same with lines that can be drawn. */
const drawable = (count: number): FileText => ({
  ...file(`${count} lines`),
  lines: new Array<string>(count).fill("x"),
});

const read = (over: object = {}) => ({
  data: undefined,
  error: null,
  isPending: false,
  isError: false,
  isPaused: false,
  isFetching: false,
  isFetchedAfterMount: true,
  dataUpdatedAt: 0,
  errorUpdatedAt: 0,
  refetch: vi.fn(async () => undefined),
  ...over,
});
const answered = (data: ViewedFile, over: object = {}) =>
  read({ data, dataUpdatedAt: 1, ...over });
const PENDING = read({ isPending: true, isFetching: true });
const failure = (kind = "io", message = "It is in use.") =>
  read({
    isError: true,
    error: { kind, message },
    errorUpdatedAt: 5,
  });

/** The next answer of a read that is already on screen. */
const now = async (view: object) => {
  await act(async () => {
    world.view = view;
    for (const fn of [...world.listeners]) fn();
  });
};
const answer = (data: ViewedFile) => now(answered(data));

interface Shape {
  path?: string;
  version?: FileVersion;
  hasHistory?: boolean;
}
function mount(view: object, shape: Shape = {}) {
  world.view = view;
  const onOpenChange = vi.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = ({ path = "src/a.ts", version = WORKING, hasHistory }: Shape) => (
    <QueryClientProvider client={client}>
      <FileViewerDialog
        repoPath={REPO}
        path={path}
        version={version}
        hasHistory={hasHistory}
        open
        onOpenChange={onOpenChange}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(ui(shape));
  return {
    onOpenChange,
    show: (next: Shape) => rerender(ui({ ...shape, ...next })),
  };
}
/** Opens the dialog on an answer and waits for its toolbar, and for the settings. */
async function open(data: ViewedFile, shape: Shape = {}) {
  const mounted = mount(answered(data), shape);
  await screen.findByRole(
    "button",
    { name: "More actions" },
    { timeout: 15_000 },
  );
  await waitFor(() => expect(loadSettings).toHaveBeenCalled());
  await act(async () => undefined);
  return mounted;
}

const dialog = () => screen.getByRole("dialog");
const heading = () => within(dialog()).getByRole("heading").textContent;
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const maybeButton = (name: string | RegExp) =>
  screen.queryByRole("button", { name });
const field = () =>
  screen.getByRole<HTMLInputElement>("textbox", { name: "Go to line" });
const rows = () => screen.queryByRole("list", { name: /^Text of / });
/** The host of the dialog's body, where focus goes while there are no rows. */
const host = () => dialog().querySelector('div[tabindex="-1"].flex-1');
/** The dialog's one status line, there from the first frame on. */
const statusLine = () =>
  host()?.querySelector(":scope > p[role=status]") as HTMLElement;
/** Words on screen, leaving out what the status line says. */
const visible = (words: string | RegExp) =>
  screen.queryAllByText(words).filter((el) => !el.closest("[role=status]"));
/** The sentence that says why a control is held; null while it works. */
const held = (el: HTMLElement) =>
  el.getAttribute("aria-disabled") === "true"
    ? el.getAttribute("aria-describedby")
      ? document.getElementById(el.getAttribute("aria-describedby") ?? "")
          ?.textContent
      : "no reason"
    : null;
/** The open menu's items, a held one with a star. */
async function menuItems() {
  const user = userEvent.setup();
  await user.click(button("More actions"));
  const items = (await screen.findAllByRole("menuitem")).map(
    (item) =>
      `${item.textContent}${item.hasAttribute("data-disabled") ? " *" : ""}`,
  );
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  return items;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetFindStoreForTests();
  world.late = null;
  world.tallest = 0;
  layOut();
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo", repoPath: REPO });
  vi.mocked(loadSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    externalEditor: "C:/Code.exe",
    externalEditorName: "VS Code",
  });
  vi.mocked(copyText).mockResolvedValue(true);
  vi.mocked(committedPathKind).mockResolvedValue("file");
  vi.mocked(gitCommitParents).mockResolvedValue([
    { hash: PARENT, subject: "" },
  ]);
  vi.mocked(gitBlame).mockResolvedValue([
    {
      lineNo: 1,
      hash: ID,
      author: "Ada",
      time: 1,
      summary: "add it",
      content: "one",
    },
  ] as never);
});
afterEach(() => {
  cleanup();
  for (const u of undo.splice(0).reverse()) u();
});

describe("focus", () => {
  it("reaches the text once a late chunk is in", async () => {
    // A chunk of this case's own, since the real one is in once any case has run.
    const { FileContents } = await vi.importActual<Contents>(
      "@/features/files/FileContents",
    );
    let arrive = () => undefined as void;
    const chunk = new Promise<void>((done) => {
      arrive = done;
    });
    world.late = lazy(() => chunk.then(() => ({ default: FileContents })));
    mount(answered(text()));
    await waitFor(() => expect(document.activeElement).toBe(host()));
    await act(async () => undefined);
    expect(screen.getByText("Loading a.ts…")).toBeInTheDocument();
    expect(rows()).toBeNull();
    await act(async () => arrive());
    const list = await screen.findByRole("list", {
      name: "Text of a.ts @ working tree",
    });
    await waitFor(() => expect(document.activeElement).toBe(list));
    expect(screen.queryByText("Loading a.ts…")).toBeNull();
  });

  it("reaches the text of a late read, of a second open and of a retry", async () => {
    mount(PENDING);
    expect(screen.getByText("Loading a.ts…")).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(host()));
    await answer(text());
    expect(document.activeElement).toBe(rows());
    cleanup();

    mount(answered(text()));
    await waitFor(() => expect(document.activeElement).toBe(rows()));
    cleanup();

    const failed = failure();
    mount(failed);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    fireEvent.click(retry);
    expect(failed.refetch).toHaveBeenCalledOnce();
    // A read that never loaded is pending again, under the same error.
    await now(read({ isPending: true, isFetching: true, errorUpdatedAt: 5 }));
    expect(document.activeElement).toBe(retry);
    expect(screen.getByText("It is in use.")).toBeInTheDocument();
    await answer(text());
    expect(document.activeElement).toBe(rows());
  });

  it("stays on a control the reader has reached", async () => {
    mount(PENDING);
    await waitFor(() => expect(document.activeElement).toBe(host()));
    act(() => button("Close").focus());
    await answer(text());
    expect(rows()).toBeInTheDocument();
    expect(document.activeElement).toBe(button("Close"));
  });

  it("falls on the body's host, never the page, when a refresh takes the text", async () => {
    await open(text());
    await waitFor(() => expect(document.activeElement).toBe(rows()));
    await answer({ kind: "folder", shown: HERE });
    expect(rows()).toBeNull();
    expect(document.activeElement).toBe(host());
    await answer(text());
    expect(document.activeElement).toBe(rows());
  });
});

describe("the title", () => {
  it.each<[string, FileVersion, ViewedFile, string]>([
    ["the working tree", WORKING, text(), "a.ts @ working tree"],
    ["a commit", COMMIT, text("x", THERE), "a.ts @ c3923d4"],
    [
      "a branch",
      { ...COMMIT, rev: "refs/heads/feat/x" },
      text("x", { rev: "refs/heads/feat/x", older: false }),
      "a.ts @ feat/x",
    ],
    ["the last committed version", WORKING, text("x", LAST), "a.ts @ HEAD"],
    ["a missing file's version", COMMIT, { kind: "absent" }, "a.ts @ c3923d4"],
  ])("names %s", async (_, version, view, want) => {
    await open(view, { version });
    expect(heading()).toBe(want);
  });

  it("names the version before a commit by its own id once that is known", async () => {
    let land!: (parents: { hash: string; subject: string }[]) => void;
    vi.mocked(gitCommitParents).mockReturnValue(
      new Promise((resolve) => {
        land = resolve;
      }),
    );
    await open(text("x", BEFORE), { version: COMMIT });
    expect(heading()).toBe("a.ts @ c3923d4~1");
    expect(gitCommitParents).toHaveBeenCalledExactlyOnceWith(REPO, ID);
    await act(async () => land([{ hash: PARENT, subject: "" }]));
    await waitFor(() => expect(heading()).toBe("a.ts @ 9f8e7d6"));
    expect(
      screen.getByText(
        "Deleted in c3923d4. This is the version before it, 9f8e7d6.",
      ),
    ).toBeInTheDocument();
    expect(rows()).toHaveAccessibleName("Text of a.ts @ 9f8e7d6");
  });

  it("asks for no parent while the version itself is shown", async () => {
    await open(text("x", THERE), { version: COMMIT });
    expect(gitCommitParents).not.toHaveBeenCalled();
  });

  it("keeps the version beside a name of any length", async () => {
    const name = `${"n".repeat(300)}.ts`;
    await open(text(), { path: `src/${name}` });
    expect(heading()).toBe(`${name} @ working tree`);
    const version = within(dialog()).getByText("@ working tree");
    expect(version).toHaveClass("shrink-0", "max-w-1/2");
    expect(
      screen.getByText(name, { selector: "bdi" }).parentElement,
    ).toHaveClass("min-w-0", "truncate");
  });

  it.each([
    "constructor",
    "__proto__.ts",
    `evil${String.fromCharCode(0x202e)}gpj.ts`,
  ])("opens %j like any other file", async (name) => {
    await open(text(), { path: name });
    expect(heading()).toBe(`${name} @ working tree`);
    expect(rows()).toHaveTextContent("one");
  });
});

describe("what a file shows", () => {
  const EDITOR = "Open in VS Code";
  const DEFAULT = "Open with default program";
  const REVEAL = "Show in Explorer";
  const TOO_BIG = "GitDesktop shows files up to 19 MB.";
  const TOO_MANY = "GitDesktop shows files up to 1,500,000 lines.";
  const LINK = "GitDesktop shows where a link points and doesn't follow it.";

  /** Per state: its answer, its words, and the ways out it offers for the file on disk. */
  const STATES: [string, (shown: Shown) => ViewedFile, string[], string[]][] = [
    ["an empty file", (shown) => text("", shown), ["This file is empty."], []],
    [
      "too many lines",
      (shown) => text(lines(1_500_001), shown),
      ["This file has 1,500,001 lines", TOO_MANY],
      [EDITOR, REVEAL],
    ],
    ["a picture", png, ["21.0 KB"], []],
    [
      "a binary file",
      (shown) => ({ kind: "binary", size: 2_202_010, shown }),
      ["Binary file, 2.1 MB"],
      [DEFAULT, REVEAL],
    ],
    [
      "a file past the cap",
      (shown) => ({ kind: "tooLarge", size: 35_651_584, shown }),
      ["This file is 34.0 MB", TOO_BIG],
      [EDITOR, REVEAL],
    ],
    [
      "a file a byte past the cap",
      (shown) => ({ kind: "tooLarge", size: 20_000_001, shown }),
      ["This file is 19.1 MB", TOO_BIG],
      [EDITOR, REVEAL],
    ],
    [
      "a file past a cap that isn't bytes",
      (shown) => ({ kind: "tooLarge", size: null, shown }),
      ["This file is too large to show"],
      [EDITOR, REVEAL],
    ],
    [
      "a damaged picture",
      (shown) => ({ kind: "unreadable", shown }),
      [
        "This file can't be shown",
        "It starts like a picture, but GitDesktop can't read it.",
      ],
      [DEFAULT, REVEAL],
    ],
    [
      "a link",
      (shown) => ({ kind: "link", target: "../x/a.js", shown }),
      ["Link to ../x/a.js", LINK],
      [],
    ],
    [
      "a link without a readable target",
      (shown) => ({ kind: "link", target: null, shown }),
      [
        "This is a link",
        "GitDesktop can't show where it points, and doesn't follow it.",
      ],
      [],
    ],
    [
      "a path behind a link",
      (shown) => ({ kind: "behindLink", shown }),
      [
        "This path is inside a linked folder",
        "GitDesktop doesn't follow links, so it doesn't open the file.",
      ],
      [],
    ],
    [
      "a submodule",
      (shown) => ({ kind: "submodule", shown }),
      [
        "This is a submodule",
        "It is a repository of its own, so there is no text to show here.",
      ],
      [],
    ],
    [
      "a folder",
      (shown) => ({ kind: "folder", shown }),
      ["This is a folder", "There is no text to show."],
      [],
    ],
  ];
  /** The buttons in the middle of the body, in the order drawn. */
  const outs = () =>
    [...dialog().querySelectorAll(".text-center button")]
      .map((el) => el.textContent)
      .filter((name) => name !== "Copy target");

  it.each(STATES)("%s, in the working tree", async (_, view, words, ways) => {
    await open(view(HERE));
    for (const line of words)
      expect(screen.getAllByText(line).length).toBeGreaterThan(0);
    expect(outs()).toEqual(ways);
    expect(screen.queryByText(TOO_BIG) !== null).toBe(words.includes(TOO_BIG));
  });

  it.each(STATES)("%s, in a commit", async (_, view, words) => {
    await open(view(THERE), { version: COMMIT });
    for (const line of words)
      expect(screen.getAllByText(line).length).toBeGreaterThan(0);
    expect(outs()).toEqual([]);
  });

  it.each([
    // The heights measured in Chromium at a screen scale of 1, 1.5 and 2.
    [33_554_428, 1_500_000, null],
    [22_369_618, 1_000_000, "1,000,000"],
    [16_777_214, 750_000, "750,000"],
  ])(
    "where an element is at most %i px tall, draws up to %i lines",
    async (tallest, limit, said) => {
      world.tallest = tallest;
      await open(text(drawable(limit)));
      expect(rows()).toBeInTheDocument();
      expect(document.querySelector('[style*="40000000px"]')).toBeNull();
      cleanup();
      await open(text(lines(limit + 1)));
      expect(rows()).toBeNull();
      expect(
        screen.getAllByText(
          said === null
            ? TOO_MANY
            : `At this zoom and screen resolution, GitDesktop shows files up to ${said} lines.`,
        ).length,
      ).toBeGreaterThan(0);
    },
  );

  it("asks again how many lines fit when the window changes, and never for a smaller file", async () => {
    world.tallest = 16_777_214;
    await open(text(drawable(800_000)));
    expect(rows()).toBeNull();
    world.tallest = 33_554_428;
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(rows()).toBeInTheDocument();
    world.tallest = 16_777_214;
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(rows()).toBeNull();
    // Far less than it needs, so an answer would show.
    world.tallest = 1_000_000;
    await answer(text(drawable(300_000)));
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(rows()).toBeInTheDocument();
  });

  it("asks again how many lines fit when it shows after a change it didn't hear", async () => {
    world.tallest = 33_554_428;
    world.view = answered(text(drawable(800_000)));
    const client = new QueryClient();
    const ui = (active: boolean) => (
      <QueryClientProvider client={client}>
        <TabPanel active={active}>
          <FileViewerDialog
            repoPath={REPO}
            path="src/a.ts"
            version={WORKING}
            open
            onOpenChange={() => undefined}
          />
        </TabPanel>
      </QueryClientProvider>
    );
    const { rerender } = render(ui(true));
    await waitFor(() => expect(rows()).toBeInTheDocument(), {
      timeout: 15_000,
    });
    rerender(ui(false));
    // Drawn while hidden, it measures, and listens to nothing.
    world.view = answered(text(drawable(800_001)));
    rerender(ui(false));
    await act(async () => undefined);
    world.tallest = 16_777_214;
    act(() => void window.dispatchEvent(new Event("resize")));
    rerender(ui(true));
    await waitFor(() => expect(rows()).toBeNull());
    expect(
      screen.getAllByText(
        "At this zoom and screen resolution, GitDesktop shows files up to 750,000 lines.",
      ).length,
    ).toBeGreaterThan(0);
  });

  it("gives a link a tooltip only where its target is cut", async () => {
    const target = "../x/a.js";
    await open({ kind: "link", target, shown: HERE });
    const [shown] = visible(`Link to ${target}`);
    fireEvent.mouseEnter(shown);
    expect(shown).not.toHaveAttribute("title");
    vi.spyOn(shown, "scrollHeight", "get").mockReturnValue(900);
    fireEvent.mouseEnter(shown);
    expect(shown).toHaveAttribute("title", `Link to ${target}`);
  });

  it("copies a link's target", async () => {
    await open({ kind: "link", target: "../x", shown: HERE });
    fireEvent.click(button("Copy target"));
    expect(copyText).toHaveBeenCalledExactlyOnceWith("../x", "Target copied");
  });

  it.each<[string, FileVersion, string, string]>([
    [
      "the working tree",
      WORKING,
      "Nothing at this path in your working tree",
      "It may have been renamed or deleted.",
    ],
    [
      "a commit",
      COMMIT,
      "Nothing at this path in c3923d4",
      "It may have been renamed or deleted.",
    ],
    [
      "a commit on the forge",
      FORGE,
      "Nothing at this path in c3923d4",
      "It may have been renamed or deleted, or be a submodule.",
    ],
  ])("nothing there, in %s", async (_, version, title, detail) => {
    await open({ kind: "absent" }, { version });
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.getByText(detail)).toBeInTheDocument();
  });

  it.each<[string, FileVersion, ViewedFile, string]>([
    [
      "deleted in a commit",
      { ...COMMIT, olderRev: PARENT },
      text("x", { rev: PARENT, older: true }),
      "Deleted in c3923d4. This is the version before it, 9f8e7d6.",
    ],
    [
      "deleted in a range",
      CHANGES,
      text("x", { rev: PARENT, older: true }),
      "Deleted in these changes. This is the version before them, 9f8e7d6.",
    ],
    [
      "deleted on disk before the open",
      WORKING,
      text("x", LAST),
      "Deleted from your working tree. This is the last committed version.",
    ],
    [
      "a pointer",
      WORKING,
      { kind: "lfsPointer", text: file("version x\n"), size: 9, shown: HERE },
      "This is a Git LFS pointer. Git keeps the file itself outside the repository.",
    ],
    [
      "bytes that aren't UTF-8",
      WORKING,
      text(file("x\n", { lossy: true })),
      "This file isn't UTF-8, so some characters may be wrong.",
    ],
    [
      "bytes that aren't UTF-16",
      WORKING,
      text(file("x\n", { lossy: true, encoding: "utf-16be" })),
      "Some of this file isn't valid UTF-16, so some characters may be wrong.",
    ],
  ])("a note over the text: %s", async (_, version, view, note) => {
    await open(view, { version });
    expect(rows()).toBeInTheDocument();
    expect(visible(note)).toHaveLength(1);
    expect(statusLine().textContent).toBe(note);
  });

  describe("a Git LFS pointer", () => {
    const POINTER =
      "This is a Git LFS pointer. Git keeps the file itself outside the repository.";
    const pointer = (shown: Shown): ViewedFile => ({
      kind: "lfsPointer",
      text: file("version x\n"),
      size: 9,
      shown,
    });

    it("says so under the note of an older version", async () => {
      await open(pointer({ rev: PARENT, older: true }), { version: CHANGES });
      const older =
        "Deleted in these changes. This is the version before them, 9f8e7d6.";
      expect(visible(older)).toHaveLength(1);
      expect(visible(POINTER)).toHaveLength(1);
      expect(
        visible(older)[0].compareDocumentPosition(visible(POINTER)[0]),
      ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(statusLine().textContent).toBe(`${older} ${POINTER}`);
    });

    it("still says so once it is deleted, and then tells of that alone", async () => {
      await open(pointer(HERE));
      await answer({ kind: "absent" });
      const gone =
        "This file was deleted. This is the last text GitDesktop read.";
      expect(visible(gone)).toHaveLength(1);
      expect(visible(POINTER)).toHaveLength(1);
      expect(statusLine().textContent).toBe(gone);
    });
  });

  it("tells of wrong characters that a later read finds in the same text", async () => {
    await open(text(file("x\n")));
    await answer(text(file("x\n", { lossy: true })));
    const note = "This file isn't UTF-8, so some characters may be wrong.";
    expect(visible(note)).toHaveLength(1);
    expect(statusLine().textContent).toBe(note);
  });

  it("shows an older version's own state under its note", async () => {
    await open(
      { kind: "binary", size: 1_024, shown: { rev: PARENT, older: true } },
      { version: CHANGES },
    );
    expect(visible(/^Deleted in these changes[.]/)).toHaveLength(1);
    expect(screen.getByText("Binary file, 1.0 KB")).toBeInTheDocument();
  });

  it("says a picture's size in pixels once the picture knows it", async () => {
    await open(png());
    const picture = screen.getByRole("img", { name: "a.ts" });
    const load = (width: number, height: number) => {
      Object.defineProperty(picture, "naturalWidth", {
        configurable: true,
        value: width,
      });
      Object.defineProperty(picture, "naturalHeight", {
        configurable: true,
        value: height,
      });
      fireEvent.load(picture);
    };
    load(0, 0);
    expect(screen.getByText("21.0 KB")).toBeInTheDocument();
    load(512, 256);
    expect(screen.getByText("512 × 256, 21.0 KB")).toBeInTheDocument();
    fireEvent.error(picture);
    expect(screen.getByText("This picture can't be drawn")).toBeInTheDocument();
    expect(outs()).toEqual([DEFAULT, REVEAL]);
    expect(statusLine().textContent).toBe(
      "This picture can't be drawn. 21.0 KB.",
    );
    // Other bytes are another picture.
    await answer({ ...png(), base64: "R0lGODlh" } as ViewedFile);
    expect(screen.getByRole("img", { name: "a.ts" })).toHaveAttribute(
      "src",
      "data:image/png;base64,R0lGODlh",
    );
    expect(statusLine().textContent).toBe("Picture, 21.0 KB.");
  });
});

describe("a read that waits or fails", () => {
  it("says so offline with nothing loaded", async () => {
    mount(read({ isPending: true, isPaused: true }), { version: FORGE });
    expect(await screen.findByText("You're offline")).toBeInTheDocument();
    expect(
      screen.getByText(
        "This version is read online. It loads once you're back online.",
      ),
    ).toBeInTheDocument();
  });

  it("gives the reason, and a Retry only for what can change", async () => {
    mount(failure());
    expect(
      await screen.findByText("Couldn't read this file"),
    ).toBeInTheDocument();
    expect(screen.getByText("It is in use.")).toBeInTheDocument();
    expect(button("Retry")).toBeInTheDocument();
    await now(failure("invalidArgument", "That path isn't allowed."));
    expect(screen.getByText("That path isn't allowed.")).toBeInTheDocument();
    expect(maybeButton("Retry")).toBeNull();
  });

  it("keeps the text under one notice through a failed poll and the next", async () => {
    await open(text());
    const data = (world.view as { data: ViewedFile }).data;
    const failed = answered(data, {
      isError: true,
      error: { kind: "io", message: "no" },
      errorUpdatedAt: 5,
    });
    await now(failed);
    const notice =
      "Couldn't refresh this file — showing the last loaded version.";
    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(rows()).toHaveTextContent("one");
    await now({ ...failed, isFetching: true });
    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(screen.queryByText(/^Loading/)).toBeNull();
    fireEvent.click(button("Retry loading this file"));
    expect(failed.refetch).toHaveBeenCalledOnce();
    await answer(data);
    expect(screen.queryByText(notice)).toBeNull();
  });
});

describe("the status line", () => {
  const LINK = "GitDesktop shows where a link points and doesn't follow it.";
  const BINARY: ViewedFile = { kind: "binary", size: 1_024, shown: HERE };
  const drawn = () =>
    screen.findByRole("button", { name: "More actions" }, { timeout: 15_000 });

  it.each<[string, ViewedFile]>([
    ["This file is empty.", text("")],
    [
      "This file has 1,500,001 lines. GitDesktop shows files up to 1,500,000 lines.",
      text(lines(1_500_001)),
    ],
    ["Picture, 21.0 KB.", png()],
    ["Binary file, 1.0 KB.", BINARY],
    [
      "This file is 34.0 MB. GitDesktop shows files up to 19 MB.",
      { kind: "tooLarge", size: 35_651_584, shown: HERE },
    ],
    [
      "This file is too large to show.",
      { kind: "tooLarge", size: null, shown: HERE },
    ],
    [`Link to ../x. ${LINK}`, { kind: "link", target: "../x", shown: HERE }],
    [
      "This path is inside a linked folder. GitDesktop doesn't follow links, so it doesn't open the file.",
      { kind: "behindLink", shown: HERE },
    ],
    [
      "This is a submodule. It is a repository of its own, so there is no text to show here.",
      { kind: "submodule", shown: HERE },
    ],
    [
      "This is a folder. There is no text to show.",
      { kind: "folder", shown: HERE },
    ],
    [
      "Nothing at this path in your working tree. It may have been renamed or deleted.",
      { kind: "absent" },
    ],
    [
      "Deleted from your working tree. This is the last committed version.",
      text("x", LAST),
    ],
    [
      "Deleted from your working tree. This is the last committed version. Binary file, 1.0 KB.",
      { kind: "binary", size: 1_024, shown: LAST },
    ],
  ])("says after the wait: %s", async (words, view) => {
    mount(PENDING);
    await waitFor(() => expect(document.activeElement).toBe(host()));
    const line = statusLine();
    expect(line.textContent).toBe("");
    await answer(view);
    await drawn();
    expect(line).toBeInTheDocument();
    expect(line.textContent).toBe(words);
  });

  it("says a failure, being offline, and nothing over a text", async () => {
    mount(PENDING);
    await waitFor(() => expect(document.activeElement).toBe(host()));
    const line = statusLine();
    await now(failure());
    expect(line.textContent).toBe("Couldn't read this file. It is in use.");
    await now(read({ isPending: true, isPaused: true }));
    expect(line.textContent).toBe(
      "You're offline. This version is read online. It loads once you're back online.",
    );
    await answer(text());
    await drawn();
    expect(rows()).toBeInTheDocument();
    expect(line.textContent).toBe("");
  });

  it("speaks when a text turns into another kind, and falls silent on the way back", async () => {
    await open(text());
    expect(statusLine().textContent).toBe("");
    await answer(BINARY);
    expect(statusLine().textContent).toBe("Binary file, 1.0 KB.");
    await answer(text("two\n"));
    expect(statusLine().textContent).toBe("");
  });

  it("says once that a link points elsewhere", async () => {
    const link = (target: string): ViewedFile => ({
      kind: "link",
      target,
      shown: HERE,
    });
    await open(link("one"));
    expect(statusLine().textContent).toBe(`Link to one. ${LINK}`);
    const heard: (string | null)[] = [];
    const watch = new MutationObserver(() =>
      heard.push(statusLine().textContent),
    );
    watch.observe(statusLine(), {
      characterData: true,
      childList: true,
      subtree: true,
    });
    await answer(link("two"));
    await answer(link("two"));
    watch.disconnect();
    expect(heard).toEqual([`Link to two. ${LINK}`]);
    expect(statusLine().textContent).toBe(`Link to two. ${LINK}`);
  });

  it("tells a link named null from one without a readable target", async () => {
    const link = (target: string | null): ViewedFile => ({
      kind: "link",
      target,
      shown: HERE,
    });
    const named = `Link to null. ${LINK}`;
    const unreadable =
      "This is a link. GitDesktop can't show where it points, and doesn't follow it.";
    await open(link("null"));
    expect(statusLine().textContent).toBe(named);
    await answer(link(null));
    expect(statusLine().textContent).toBe(unreadable);
    await answer(link("null"));
    expect(statusLine().textContent).toBe(named);
  });

  it.each<[string, ViewedFile, ViewedFile, string]>([
    [
      "a binary file",
      BINARY,
      { kind: "binary", size: 2_048, shown: HERE },
      "Binary file, 2.0 KB",
    ],
    [
      "a file over the limit",
      { kind: "tooLarge", size: 30_000_000, shown: HERE },
      { kind: "tooLarge", size: 35_651_584, shown: HERE },
      "This file is 34.0 MB",
    ],
    [
      "a file of too many lines",
      text(lines(1_500_001)),
      text({ ...lines(1_500_002), text: "y" }),
      "This file has 1,500,002 lines",
    ],
  ])(
    "drops the old words of %s that grew, and says nothing",
    async (_, was, is, seen) => {
      await open(was);
      expect(statusLine().textContent).not.toBe("");
      await answer(is);
      expect(visible(seen)).toHaveLength(1);
      expect(statusLine().textContent).toBe("");
      // Another kind is said again.
      await answer({ kind: "folder", shown: HERE });
      expect(statusLine().textContent).toBe(
        "This is a folder. There is no text to show.",
      );
    },
  );

  it("says that a mark is gone ahead of what took it", async () => {
    await open(text());
    fireEvent.click(button("Line 2"));
    await answer(BINARY);
    expect(statusLine().textContent).toBe(
      "The file changed, so the mark on line 2 is gone. Binary file, 1.0 KB.",
    );
  });

  it.each<[string, () => object, string]>([
    ["a state", () => answered(BINARY), "Binary file, 1.0 KB."],
    ["a failure", () => failure(), "Couldn't read this file. It is in use."],
    [
      "being offline",
      () => read({ isPending: true, isPaused: true }),
      "You're offline. This version is read online. It loads once you're back online.",
    ],
  ])("doesn't repeat %s when its tab is shown again", async (_, view, want) => {
    world.view = view();
    const client = new QueryClient();
    const ui = (active: boolean) => (
      <QueryClientProvider client={client}>
        <TabPanel active={active}>
          <FileViewerDialog
            repoPath={REPO}
            path="src/a.ts"
            version={WORKING}
            open
            onOpenChange={() => undefined}
          />
        </TabPanel>
      </QueryClientProvider>
    );
    const { rerender } = render(ui(true));
    await waitFor(() => expect(statusLine().textContent).toBe(want), {
      timeout: 15_000,
    });
    const words = statusLine().firstElementChild;
    await act(async () => rerender(ui(false)));
    await act(async () => rerender(ui(true)));
    await waitFor(() => expect(statusLine().textContent).toBe(want));
    expect(statusLine().firstElementChild).toBe(words);
  });

  it("says a failure again once something else was there in between", async () => {
    mount(failure());
    await screen.findByRole("button", { name: "Retry" });
    const words = statusLine().firstElementChild;
    await answer(text());
    await drawn();
    await now(failure());
    expect(statusLine().textContent).toBe(
      "Couldn't read this file. It is in use.",
    );
    expect(statusLine().firstElementChild).not.toBe(words);
  });
});

describe("Retry after a failed refresh", () => {
  const RETRY = "Retry loading this file";
  /** The same file, its last refresh failed for the `at`-th time. */
  const stale = (at: number, over: object = {}) =>
    answered((world.view as { data: ViewedFile }).data, {
      isError: true,
      error: { kind: "io", message: "no" },
      errorUpdatedAt: at,
      ...over,
    });
  const recover = () =>
    now(
      answered((world.view as { data: ViewedFile }).data, {
        dataUpdatedAt: 99,
      }),
    );

  it("hands its focus to the text, which keeps its place", async () => {
    await open(text());
    await now(stale(5));
    const list = rows() as HTMLElement;
    list.scrollTop = 7;
    act(() => button(RETRY).focus());
    fireEvent.click(button(RETRY));
    await now(stale(5, { isFetching: true }));
    expect(document.activeElement).toBe(button(RETRY));
    await recover();
    expect(maybeButton(RETRY)).toBeNull();
    expect(document.activeElement).toBe(rows());
    expect(rows()).toBe(list);
    expect(list.scrollTop).toBe(7);
  });

  it("hands on focus that a press left on the notice itself", async () => {
    await open(text());
    await now(stale(5));
    act(() => button(RETRY).closest<HTMLElement>('[tabindex="-1"]')?.focus());
    expect(document.activeElement).not.toBe(host());
    await recover();
    expect(document.activeElement).toBe(rows());
  });

  it("leaves focus that is elsewhere by then", async () => {
    await open(text());
    await now(stale(5));
    act(() => button(RETRY).focus());
    fireEvent.click(button(RETRY));
    act(() => field().focus());
    await recover();
    expect(document.activeElement).toBe(field());
  });

  it("goes to the body where there is no text to scroll", async () => {
    await open(png());
    await now(stale(5));
    act(() => button(RETRY).focus());
    await recover();
    expect(document.activeElement).toBe(host());
  });

  it("keeps its focus when the read fails again", async () => {
    await open(text());
    await now(stale(5));
    const retry = button(RETRY);
    act(() => retry.focus());
    fireEvent.click(retry);
    await now(stale(5, { isFetching: true }));
    await now(stale(6));
    expect(button(RETRY)).toBe(retry);
    expect(document.activeElement).toBe(retry);
  });

  it("hands its focus to the text while the read waits offline", async () => {
    await open(text());
    await now(stale(5));
    act(() => button(RETRY).focus());
    fireEvent.click(button(RETRY));
    await now(stale(5, { isPaused: true }));
    expect(maybeButton(RETRY)).toBeNull();
    expect(document.activeElement).toBe(rows());
    await now(stale(6));
    expect(button(RETRY)).toBeInTheDocument();
    expect(document.activeElement).toBe(rows());
  });
});

describe("Retry", () => {
  const AGAIN = "Reading the file again…";
  const REASON = "It is in use.";

  it("says that it is reading again, and the failure once more", async () => {
    const reads: (() => void)[] = [];
    const failed = {
      ...failure(),
      refetch: vi.fn(() => new Promise<void>((done) => reads.push(done))),
    };
    mount(failed);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const line = statusLine();
    expect(line.textContent).toBe(`Couldn't read this file. ${REASON}`);
    const first = line.firstElementChild;
    fireEvent.click(retry);
    await now({ ...failed, isPending: true, isError: false, error: null });
    expect(visible(AGAIN)).toHaveLength(1);
    expect(visible(REASON)).toHaveLength(0);
    expect(line.textContent).toBe(AGAIN);
    expect(button("Retry")).toBe(retry);
    expect(retry).toBeEnabled();
    expect(document.activeElement).toBe(retry);
    await now(failed);
    await act(async () => reads[0]());
    expect(visible(REASON)).toHaveLength(1);
    expect(line.textContent).toBe(`Couldn't read this file. ${REASON}`);
    // New words in the same line, so that they are said.
    expect(line.firstElementChild).not.toBe(first);
    expect(document.activeElement).toBe(retry);
  });

  it("leaves the reason on screen for a read nobody asked for", async () => {
    mount(failure());
    await screen.findByText(REASON);
    await now(read({ isPending: true, isFetching: true, errorUpdatedAt: 5 }));
    expect(visible(REASON)).toHaveLength(1);
    expect(screen.queryByText(AGAIN)).toBeNull();
  });

  it("hands its focus on when the answer is a refusal", async () => {
    mount(failure());
    const retry = await screen.findByRole("button", { name: "Retry" });
    await waitFor(() => expect(document.activeElement).toBe(host()));
    act(() => retry.focus());
    fireEvent.click(retry);
    await now(read({ isPending: true, isFetching: true, errorUpdatedAt: 5 }));
    await now(failure("invalidArgument", "That path isn't allowed."));
    expect(maybeButton("Retry")).toBeNull();
    expect(document.activeElement).toBe(host());
  });
});

describe("a file deleted while it is open", () => {
  const GONE = "This file was deleted. This is the last text GitDesktop read.";

  it.each<[string, ViewedFile]>([
    ["nothing is left", { kind: "absent" }],
    ["there is an older version", text("old\n", LAST)],
  ])("keeps its text and says so once when %s", async (_, next) => {
    await open(text());
    await answer(next);
    expect(heading()).toBe("a.ts @ working tree");
    expect(rows()).toHaveTextContent("one");
    // The note, and the status line that said it.
    expect(screen.getAllByText(GONE)).toHaveLength(2);
    expect(
      screen.getAllByText(GONE).filter((el) => el.closest("[role=status]")),
    ).toHaveLength(1);
    // Back again.
    await answer(text("three\n"));
    expect(rows()).toHaveTextContent("three");
    expect(rows()).not.toHaveTextContent("one");
    expect(screen.queryByText(GONE)).toBeNull();
  });

  it("keeps what a good reading gave through a later one that failed", async () => {
    await open(text());
    const { data } = world.view as { data: ViewedFile };
    await now(
      answered(data, {
        isError: true,
        error: { kind: "io", message: "no" },
        errorUpdatedAt: 5,
      }),
    );
    expect(button("Retry loading this file")).toBeInTheDocument();
    await answer({ kind: "absent" });
    expect(heading()).toBe("a.ts @ working tree");
    expect(rows()).toHaveTextContent("one");
    expect(visible(GONE)).toHaveLength(1);
  });

  it.each<[string, ViewedFile]>([
    ["a binary file", { kind: "binary", size: 3, shown: HERE }],
    ["a link", { kind: "link", target: "b", shown: HERE }],
    ["a folder", { kind: "folder", shown: HERE }],
  ])("keeps no text from before it became %s", async (_, next) => {
    await open(text());
    await answer(next);
    await answer(text("old\n", LAST));
    expect(heading()).toBe("a.ts @ HEAD");
    expect(rows()).toHaveTextContent("old");
    expect(screen.queryByText(GONE)).toBeNull();
  });

  it("keeps its text while it is gone and an older version comes and goes", async () => {
    await open(text());
    await answer({ kind: "absent" });
    await answer(text("old\n", LAST));
    await answer({ kind: "binary", size: 3, shown: LAST });
    await answer({ kind: "absent" });
    expect(rows()).toHaveTextContent("one");
  });

  it("keeps a picture under words of its own", async () => {
    await open(png());
    await answer({ kind: "absent" });
    expect(screen.getByRole("img")).toBeInTheDocument();
    expect(
      screen.getAllByText(
        "This file was deleted. This is the last picture GitDesktop read.",
      ).length,
    ).toBeGreaterThan(0);
  });

  it("shows what was there at the open when it was gone by then", async () => {
    await open({ kind: "absent" });
    expect(
      screen.getByText("Nothing at this path in your working tree"),
    ).toBeInTheDocument();
  });

  it("never lends one file's text to another", async () => {
    const { show } = await open(text());
    await act(async () => {
      world.view = answered({ kind: "absent" });
    });
    show({ path: "src/b.ts" });
    expect(heading()).toBe("b.ts @ working tree");
    expect(rows()).toBeNull();
    expect(
      screen.getByText("Nothing at this path in your working tree"),
    ).toBeInTheDocument();
  });
});

describe("the ways out to the file on disk", () => {
  const HELD = "This file isn't in your working tree.";
  const OPENS = ["Show in Explorer", "Open with default program"];
  const IN_LABEL = " (not in your working tree) *";

  it("work while the file on screen is the one on disk", async () => {
    await open(text());
    expect(held(button(/^Open in/))).toBeNull();
    expect((await menuItems()).slice(-2)).toEqual(OPENS);

    fireEvent.click(button(/^Open in/));
    await waitFor(() => expect(openWithProgram).toHaveBeenCalledOnce());
    // Checked on disk at the press, by the read that follows no link.
    expect(committedPathKind).toHaveBeenCalledWith(REPO, "src/a.ts");
    const user = userEvent.setup();
    await user.click(button("More actions"));
    await user.click(await screen.findByRole("menuitem", { name: OPENS[1] }));
    await waitFor(() => expect(openWithDefault).toHaveBeenCalledOnce());
    await user.click(button("More actions"));
    await user.click(await screen.findByRole("menuitem", { name: OPENS[0] }));
    await waitFor(() => expect(revealInExplorer).toHaveBeenCalledOnce());
  });

  it("are held once the file is gone, over any version of it", async () => {
    await open(text());
    for (const next of [{ kind: "absent" }, text("old\n", LAST)] as const) {
      await answer(next as ViewedFile);
      expect(held(button(/^Open in/))).toBe(HELD);
      expect((await menuItems()).slice(-2)).toEqual(
        OPENS.map((label) => label + IN_LABEL),
      );
    }
  });

  it.each<[string, ViewedFile]>([
    ["an older version", text("old\n", LAST)],
    ["nothing", { kind: "absent" }],
  ])("are held when the open found %s", async (_, view) => {
    await open(view);
    expect(held(button(/^Open in/))).toBe(HELD);
    expect((await menuItems()).slice(-2)).toEqual(
      OPENS.map((label) => label + IN_LABEL),
    );
  });

  it("aren't there for a commit's version", async () => {
    await open(text("x", THERE), { version: COMMIT });
    expect(maybeButton(/^Open in/)).toBeNull();
    expect(await menuItems()).toEqual([
      "Copy file",
      "Copy file path",
      "Copy relative file path",
    ]);
  });

  it("offer no program for a link or a folder", async () => {
    await open({ kind: "folder", shown: HERE });
    expect(maybeButton(/^Open in/)).toBeNull();
    expect((await menuItems()).at(-1)).toBe("Show in Explorer");
  });

  it("name no editor while none is set", async () => {
    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
    await open(text());
    expect(maybeButton(/^Open in/)).toBeNull();
  });
});

describe("the toolbar", () => {
  it("holds what needs lines on a file without any", async () => {
    await open(text(""));
    expect(field()).toHaveAttribute("readonly");
    expect(held(field())).toBe("There are no lines to go to.");
    expect(held(button("Find in this file"))).toBe("This file is empty.");
    expect(held(button("Blame…"))).toBeNull();
    expect((await menuItems())[0]).toBe("Copy file");
  });

  it("holds what needs rows on a file with too many lines", async () => {
    await open(text(lines(1_500_001)));
    expect(held(field())).toBe("This file has too many lines to show here.");
    expect(screen.getByText("of 1,500,001")).toBeInTheDocument();
    expect(held(button("Find in this file"))).toBe(
      "This file has too many lines to search here.",
    );
    expect(held(button("Blame…"))).toBe(
      "This file has too many lines to blame here.",
    );
    expect((await menuItems())[0]).toBe("Copy file");
    const fold = button("Blame…").closest<HTMLElement>(".size-0");
    if (!fold) throw new Error("the three buttons have no wrapper to fold");
    fold.style.visibility = "hidden";
    expect((await menuItems()).slice(0, 4)).toEqual([
      "Blame… (This file has too many lines to blame here) *",
      "File history…",
      "Open in VS Code",
      "Copy file",
    ]);
  });

  const NO_FILE = "There is no file at this path.";
  const TOO_LARGE = "This file is too large to show here.";
  const UNREADABLE = "This file can't be shown here.";
  it.each<[string, ViewedFile, [string, string, string], string]>([
    [
      "a binary file",
      { kind: "binary", size: 5, shown: HERE },
      [
        "There are no lines to go to.",
        "Only text can be searched.",
        "Only a text file has lines to blame.",
      ],
      "not a text file",
    ],
    [
      "a file past the cap",
      { kind: "tooLarge", size: 35_651_584, shown: HERE },
      [TOO_LARGE, TOO_LARGE, TOO_LARGE],
      "too large",
    ],
    [
      "a damaged picture",
      { kind: "unreadable", shown: HERE },
      [UNREADABLE, UNREADABLE, UNREADABLE],
      "can't be read",
    ],
    [
      "nothing at the path",
      { kind: "absent" },
      [NO_FILE, NO_FILE, NO_FILE],
      "no file",
    ],
  ])("holds what needs text on %s", async (_, view, reasons, inMenu) => {
    await open(view);
    expect(
      [field(), button("Find in this file"), button("Blame…")].map(held),
    ).toEqual(reasons);
    expect((await menuItems())[0]).toBe(`Copy file (${inMenu}) *`);
  });

  it("copies the path on this computer, and the one in the repository", async () => {
    await open(text());
    const user = userEvent.setup();
    for (const name of ["Copy file path", "Copy relative file path"]) {
      await user.click(button("More actions"));
      await user.click(await screen.findByRole("menuitem", { name }));
    }
    expect(vi.mocked(copyText).mock.calls).toEqual([
      ["C:/repo/src/a.ts", "Path copied"],
      ["src/a.ts", "Relative path copied"],
    ]);
  });

  it("leaves out Blame and history for a file git doesn't know", async () => {
    await open(text(), { hasHistory: false });
    expect(maybeButton("Blame…")).toBeNull();
    expect(maybeButton("File history…")).toBeNull();
  });

  it("copies the file with the mark it came with", async () => {
    await open(text(file("a\r\nb\r\n", { bom: true })));
    const user = userEvent.setup();
    await user.click(button("More actions"));
    await user.click(
      await screen.findByRole("menuitem", { name: "Copy file" }),
    );
    expect(copyText).toHaveBeenCalledExactlyOnceWith(
      `${String.fromCharCode(0xfeff)}a\r\nb\r\n`,
      "File copied",
    );
  });

  const NUL = String.fromCharCode(0);
  const WRONG = "File copied. Some characters may be wrong.";
  const STOPS =
    "File copied. Some programs stop pasting at its first NUL character.";
  it.each<[string, FileText, string]>([
    ["characters that may be wrong", file("a", { lossy: true }), WRONG],
    ["a NUL", file(`a${NUL}b`), STOPS],
    ["both", file(`a${NUL}b`, { lossy: true }), STOPS],
  ])("says so when it copies a file with %s", async (_, copied, said) => {
    await open(text(copied));
    const user = userEvent.setup();
    await user.click(button("More actions"));
    await user.click(
      await screen.findByRole("menuitem", { name: "Copy file" }),
    );
    expect(copyText).toHaveBeenCalledExactlyOnceWith(copied.text, said);
  });

  it("lists the buttons a narrow window folds away in the menu", async () => {
    await open(text(lines(1_500_001), HERE));
    await answer({ kind: "absent" });
    const fold = button("Blame…").closest<HTMLElement>(".size-0");
    if (!fold) throw new Error("the three buttons have no wrapper to fold");
    expect(
      [...fold.classList].filter((c) => /(^|:)(absolute|hidden)$/.test(c)),
    ).toEqual([]);
    fold.style.visibility = "hidden";
    expect((await menuItems()).slice(0, 4)).toEqual([
      "Blame… (This file was deleted) *",
      "File history…",
      "Open in VS Code (not in your working tree) *",
      "Copy file",
    ]);
  });
});

describe("Blame", () => {
  const FORGE_REASON =
    "This version was read online, so Blame isn't available here.";
  const blamed = async () => {
    fireEvent.click(button("Blame…"));
    await waitFor(() => expect(gitBlame).toHaveBeenCalled());
    return vi.mocked(gitBlame).mock.lastCall;
  };

  it.each<[string, FileVersion, ViewedFile, string | undefined]>([
    ["the working tree", WORKING, text(), undefined],
    ["a commit", COMMIT, text("x", THERE), ID],
    ["the last committed version", WORKING, text("x", LAST), "HEAD"],
    ["the version before a commit", COMMIT, text("x", BEFORE), PARENT],
  ])("opens at %s", async (_, version, view, rev) => {
    await open(view, { version });
    expect(await blamed()).toEqual([REPO, "src/a.ts", rev]);
  });

  it("goes by git's own version once the file is deleted", async () => {
    await open(text());
    await answer({ kind: "absent" });
    expect(held(button("Blame…"))).toBe("This file was deleted.");
    await answer(text("old\n", LAST));
    expect(held(button("Blame…"))).toBeNull();
    expect(await blamed()).toEqual([REPO, "src/a.ts", "HEAD"]);
    expect(
      screen.getByRole("heading", { name: "Blame: a.ts @ HEAD" }),
    ).toBeInTheDocument();
  });

  const TIP: Shown = { rev: "refs/heads/topic", older: false };
  const BASE: Shown = { rev: PARENT, older: true };
  const BRANCH: FileVersion = { ...CHANGES, rev: "refs/heads/topic" };

  // The last of each: what only the viewer under it shows once it has moved.
  it.each<[string, FileVersion, ViewedFile, ViewedFile, string, string]>([
    [
      "the branch's file goes",
      BRANCH,
      text("x", TIP),
      { kind: "absent" },
      "Blame: a.ts @ topic",
      "Nothing at this path in topic.",
    ],
    [
      "it goes and the base still has it",
      BRANCH,
      text("x", TIP),
      text("old", BASE),
      "Blame: a.ts @ topic",
      "a.ts @ 9f8e7d6",
    ],
    [
      "the working file is deleted",
      WORKING,
      text(),
      text("old", LAST),
      "Blame: a.ts",
      "This file was deleted.",
    ],
    [
      "the working file comes back",
      WORKING,
      text("old", LAST),
      text("here again"),
      "Blame: a.ts @ HEAD",
      "here again",
    ],
  ])(
    "stays at the version it was opened on when %s under it",
    async (_, version, first, next, title, moved) => {
      await open(first, { version });
      const viewer = dialog();
      await blamed();
      await screen.findByRole("heading", { name: title });
      const asked = vi.mocked(gitBlame).mock.calls.length;
      expect(viewer.textContent).not.toContain(moved);
      await answer(next);
      // Another version's lines would be asked for in an effect.
      await act(async () => undefined);
      expect(viewer.textContent).toContain(moved);
      expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
      expect(gitBlame).toHaveBeenCalledTimes(asked);
    },
  );

  it("takes the version then on screen when it is opened again", async () => {
    await open(text("x", TIP), { version: BRANCH });
    await blamed();
    await screen.findByRole("heading", { name: "Blame: a.ts @ topic" });
    await answer(text("old", BASE));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    fireEvent.click(button("Blame…"));
    await screen.findByRole("heading", { name: "Blame: a.ts @ 9f8e7d6" });
    expect(vi.mocked(gitBlame).mock.lastCall).toEqual([
      REPO,
      "src/a.ts",
      PARENT,
    ]);
  });

  it("is held for a commit that is only on the forge", async () => {
    await open(text("x", THERE), { version: FORGE });
    expect(held(button("Blame…"))).toBe(FORGE_REASON);
  });

  it("closes the viewer with it when a commit is opened from it", async () => {
    // The reveal is already armed for this very commit.
    useUiStore.setState({ pendingCommitReveal: ID });
    const { onOpenChange } = await open(text());
    await blamed();
    fireEvent.click(
      await screen.findByRole("button", { name: /^View commit/ }),
    );
    expect(useUiStore.getState().selectedCommitHash).toBe(ID);
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("leaves the viewer open for a move made elsewhere, and on Escape", async () => {
    useUiStore.setState({ pendingCommitReveal: ID });
    const { onOpenChange } = await open(text());
    await blamed();
    await screen.findByRole("list", { name: "Blame for a.ts" });
    act(() =>
      useUiStore.setState((s) => ({
        interactionEpoch: s.interactionEpoch + 1,
      })),
    );
    expect(onOpenChange).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "Blame for a.ts" })).toBeNull(),
    );
    act(() =>
      useUiStore.setState((s) => ({
        interactionEpoch: s.interactionEpoch + 1,
      })),
    );
    expect(onOpenChange).not.toHaveBeenCalled();
    // Open again, it hasn't closed for a commit yet.
    fireEvent.click(button("Blame…"));
    await screen.findByRole("list", { name: "Blame for a.ts" });
    act(() =>
      useUiStore.setState((s) => ({
        interactionEpoch: s.interactionEpoch + 1,
      })),
    );
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("keeps a drag that leaves it from selecting the text behind it", async () => {
    await open(text());
    const list = rows();
    const unselectable = () => list?.closest(".select-none") ?? null;
    for (const name of ["Blame…", "File history…"]) {
      expect(unselectable()).toBeNull();
      fireEvent.click(button(name));
      await waitFor(() =>
        expect(document.querySelectorAll("[role=dialog]")).toHaveLength(2),
      );
      const top = [...document.querySelectorAll("[role=dialog]")].find(
        (el) => !el.contains(list),
      );
      expect(unselectable()).not.toBeNull();
      expect(unselectable()?.contains(top as Element)).toBe(false);
      await userEvent.keyboard("{Escape}");
      await waitFor(() =>
        expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1),
      );
    }
    expect(unselectable()).toBeNull();
  });
});

describe("the dialog", () => {
  it("is left out of a session capture", async () => {
    await open(text());
    expect(dialog()).toHaveClass("ph-no-capture");
  });

  it("keeps a gap at the window's edges", async () => {
    await open(text());
    expect(dialog()).toHaveClass("sm:max-w-[min(72rem,calc(100%-2rem))]");
  });
});

describe("an SVG", () => {
  const RAW = "Raw";
  const PREVIEW = "Preview";
  const pressed = () =>
    [RAW, PREVIEW].filter(
      (name) => button(name).getAttribute("aria-pressed") === "true",
    );
  const openSvg = (view: ViewedFile = svg(), version = WORKING) =>
    open(view, { path: "src/logo.svg", version });

  it("opens on its picture, and shows its source on Raw", async () => {
    await openSvg();
    expect(pressed()).toEqual([PREVIEW]);
    expect(screen.getByRole("img", { name: "logo.svg" })).toHaveAttribute(
      "src",
      `data:image/svg+xml;base64,${base64(SVG)}`,
    );
    fireEvent.click(button(RAW));
    expect(pressed()).toEqual([RAW]);
    expect(rows()).toHaveTextContent("<rect/>");
    expect(screen.getByText("of 3")).toBeInTheDocument();
    expect(screen.queryByRole("img")).toBeNull();
    expect(statusLine().textContent).toBe("Showing the source.");
    fireEvent.click(button(PREVIEW));
    expect(statusLine().textContent).toBe("Showing the picture.");
  });

  it("holds what needs lines on Preview, and gives it back on Raw", async () => {
    await openSvg(svg(`${String.fromCharCode(0xfeff)}${SVG}`));
    expect(held(field())).toBe("Switch to Raw to go to a line.");
    expect(held(button("Find in this file"))).toBe("Switch to Raw to search.");
    expect(held(button("Blame…"))).toBe("Switch to Raw to blame its lines.");
    expect((await menuItems())[0]).toBe("Copy file (switch to Raw first) *");
    fireEvent.click(button(RAW));
    for (const el of [field(), button("Find in this file"), button("Blame…")])
      expect(held(el)).toBeNull();
    const user = userEvent.setup();
    await user.click(button("More actions"));
    await user.click(
      await screen.findByRole("menuitem", { name: "Copy file" }),
    );
    expect(copyText).toHaveBeenCalledExactlyOnceWith(
      `${String.fromCharCode(0xfeff)}${SVG}`,
      "File copied",
    );
  });

  it("shows a source with bytes that aren't UTF-8, and says both", async () => {
    await openSvg({
      ...svg(),
      base64: btoa(`${SVG}<!-- ${String.fromCharCode(0xff)} -->`),
    } as ViewedFile);
    fireEvent.click(button(RAW));
    expect(rows()).toBeInTheDocument();
    expect(statusLine().textContent).toBe(
      "Showing the source. This file isn't UTF-8, so some characters may be wrong.",
    );
  });

  it("gives Blame the forge's reason first", async () => {
    await openSvg(svg(SVG, THERE), FORGE);
    expect(held(button("Blame…"))).toBe(
      "This version was read online, so Blame isn't available here.",
    );
  });

  it("shows a source that isn't text as the binary file it is", async () => {
    const odd = `${SVG}${String.fromCharCode(0)}x`;
    await openSvg(svg(odd));
    fireEvent.click(button(RAW));
    expect(
      screen.getByText(`Binary file, ${odd.length} B`),
    ).toBeInTheDocument();
    expect(pressed()).toEqual([RAW]);
    expect(held(button("Find in this file"))).toBe(
      "Only text can be searched.",
    );
  });

  it.each<[string, ViewedFile]>([
    ["text", text()],
    ["a binary file", { kind: "binary", size: 5, shown: HERE }],
    [
      "a pointer",
      { kind: "lfsPointer", text: file("version x\n"), size: 9, shown: HERE },
    ],
    ["another picture", png()],
  ])("isn't %s by the same name", async (_, view) => {
    await openSvg(view);
    expect(maybeButton(RAW)).toBeNull();
  });

  it("keeps the side it is on through a refresh and a deletion", async () => {
    await openSvg();
    await answer(svg("<svg><g/></svg>"));
    expect(pressed()).toEqual([PREVIEW]);
    fireEvent.click(button(RAW));
    expect(rows()).toHaveTextContent("<svg><g/></svg>");
    await answer(svg("<svg><p/></svg>"));
    expect(pressed()).toEqual([RAW]);
    expect(rows()).toHaveTextContent("<svg><p/></svg>");
    // Caught half written, then whole again.
    await answer(text("<svg><p"));
    await answer(svg("<svg><q/></svg>"));
    expect(pressed()).toEqual([RAW]);
    await answer({ kind: "absent" });
    expect(pressed()).toEqual([RAW]);
    expect(rows()).toHaveTextContent("<svg><q/></svg>");
    fireEvent.click(button(PREVIEW));
    expect(
      screen.getByText(
        "This file was deleted. This is the last picture GitDesktop read.",
      ),
    ).toBeInTheDocument();
  });

  it("leaves the focus on the pressed button, or the body when it takes none", async () => {
    await openSvg();
    act(() => button(RAW).focus());
    fireEvent.click(button(RAW));
    expect(document.activeElement).toBe(button(RAW));
    // WebKit gives a pressed button no focus, and the text takes its own along.
    act(() => rows()?.focus());
    fireEvent.click(button(PREVIEW));
    expect(document.activeElement).toBe(host());
  });

  it("empties the mark, the field and the find bar on a switch", async () => {
    await openSvg();
    fireEvent.click(button(RAW));
    fireEvent.click(button("Line 2"));
    expect(field()).toHaveValue("2");
    fireEvent.click(button("Find in this file"));
    expect(screen.getByRole("search")).toBeInTheDocument();
    fireEvent.click(button(PREVIEW));
    expect(screen.queryByRole("search")).toBeNull();
    expect(screen.queryByText(/^The file changed/)).toBeNull();
    fireEvent.click(button(RAW));
    expect(field()).toHaveValue("");
    expect(maybeButton(/marked/)).toBeNull();
    expect(screen.queryByText(/^The file changed/)).toBeNull();
  });
});
