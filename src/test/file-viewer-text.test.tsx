// The file viewer's text pane through the real dialog: its rows, the selection over them, copying,
// find, and what a changed file moves. jsdom lays nothing out, so the boxes are worked out here from
// each row's place in the list.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { useVirtualizer } from "@tanstack/react-virtual";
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
import { useSyncExternalStore } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { FileViewerDialog } from "@/features/files/FileViewerDialog";
import { splitLines } from "@/features/files/file-text";
import type { FileVersion } from "@/features/files/view-offer";
import type { FileText, ViewedFile } from "@/features/files/viewed-file";
import { revealElement } from "@/features/find/find-dom";
import { resetFindStoreForTests } from "@/features/find/find-store";
import { writeClipboard } from "@/lib/clipboard";
import { gitBlame } from "@/lib/git/api";
import { useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

/** What the mocked read answers, and how the mocked colors cut a line. */
const world = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    view: null as unknown,
    runLength: 0,
    colors: new WeakMap<object, Map<number, unknown>>(),
    listeners,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    lists: [] as { getItemKey: unknown; list: unknown }[],
  };
});
vi.mock("@/features/files/use-viewed-file", () => ({
  useViewedFile: () => useSyncExternalStore(world.subscribe, () => world.view),
}));
vi.mock("@/features/files/use-file-colors", async () => {
  const { displayLine } = await import("@/features/files/line-runs");
  const make = (lines: readonly string[], runLength: number) => ({
    runsFor(index: number) {
      const { text } = displayLine(lines[index]);
      if (text === "") return [];
      const size = runLength || text.length;
      const runs: { text: string; className: string }[] = [];
      for (let at = 0; at < text.length; at += size)
        runs.push({ text: text.slice(at, at + size), className: "hljs-x" });
      return runs;
    },
  });
  return {
    useFileColors: ({ file }: { file: FileText }) => {
      const runLength = useSyncExternalStore(
        world.subscribe,
        () => world.runLength,
      );
      const known = world.colors.get(file.lines) ?? new Map();
      world.colors.set(file.lines, known);
      if (!known.has(runLength))
        known.set(runLength, make(file.lines, runLength));
      return known.get(runLength);
    },
  };
});
vi.mock("@tanstack/react-virtual", async (importOriginal) => {
  const real = await importOriginal<typeof import("@tanstack/react-virtual")>();
  return {
    ...real,
    useVirtualizer: (options: Parameters<typeof useVirtualizer>[0]) => {
      const list = real.useVirtualizer(options);
      world.lists.push({ getItemKey: options.getItemKey, list });
      return list;
    },
  };
});
vi.mock("@/features/find/find-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/find/find-dom")>()),
  revealElement: vi.fn(),
}));
vi.mock("@/lib/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/clipboard")>()),
  writeClipboard: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBlame: vi.fn(),
}));
// jsdom is not macOS: mod is Ctrl.
const system = vi.hoisted(() => ({ isMac: false }));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isMac() {
    return system.isMac;
  },
}));

vi.setConfig({ testTimeout: 20_000 });

const ROW = 18;
const VIEW = 540;
/** The scroller's top edge on the page. */
const EDGE = 100;
const undo: (() => void)[] = [];
/** Rows taller than one line, by index. */
const tall = new Map<number, number>();

function layOut() {
  const define = (proto: object, key: string, desc: PropertyDescriptor) => {
    const original = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    undo.push(() => {
      if (original) Object.defineProperty(proto, key, original);
      else Reflect.deleteProperty(proto, key);
    });
  };
  const heightOf = (el: Element) => {
    const index = el.getAttribute("data-index");
    return index === null ? VIEW : (tall.get(Number(index)) ?? ROW);
  };
  define(HTMLElement.prototype, "clientHeight", { get: () => VIEW });
  define(HTMLElement.prototype, "clientWidth", { get: () => 900 });
  define(HTMLElement.prototype, "offsetWidth", { get: () => 900 });
  define(HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      return heightOf(this);
    },
  });
  define(HTMLElement.prototype, "scrollHeight", {
    get(this: HTMLElement) {
      const rows = this.querySelector<HTMLElement>(".gd-code");
      return rows ? Number.parseFloat(rows.style.height) : VIEW;
    },
  });
  define(Element.prototype, "scrollTo", {
    value(this: HTMLElement, to: { top: number }) {
      this.scrollTop = to.top;
      // A task of its own, as in a browser: React can't flush inside the effect that scrolls.
      queueMicrotask(() => this.dispatchEvent(new Event("scroll")));
    },
  });
  define(Element.prototype, "getBoundingClientRect", {
    value(this: HTMLElement) {
      const row = this.closest<HTMLElement>("[data-index]");
      const box = this.closest<HTMLElement>("[role=list]");
      const top =
        row && box
          ? EDGE + Number.parseFloat(row.style.top || "0") - box.scrollTop
          : EDGE;
      const height = row ? heightOf(row) : VIEW;
      return {
        top,
        bottom: top + height,
        height,
        left: 0,
        right: 900,
        width: 900,
        x: 0,
        y: top,
      };
    },
  });
}

const REPO = "C:/repo";
const WORKING: FileVersion = {
  rev: null,
  olderRev: "HEAD",
  source: "local",
  deletedIn: "workingTree",
};
const fileText = (text: string): FileText => ({
  text,
  lines: splitLines(text),
  lossy: false,
  encoding: "utf-8",
  bom: false,
});
const textView = (text: string): ViewedFile => ({
  kind: "text",
  text: fileText(text),
  size: text.length,
  shown: { rev: null, older: false },
});
const answered = (data: ViewedFile) => ({
  data,
  error: null,
  isPending: false,
  isError: false,
  isPaused: false,
  isFetching: false,
  dataUpdatedAt: 1,
  errorUpdatedAt: 0,
  refetch: vi.fn(),
});
const publish = () => {
  for (const fn of [...world.listeners]) fn();
};
/** The next read's answer. */
const reads = async (text: string) => {
  await act(async () => {
    world.view = answered(textView(text));
    publish();
  });
};
/** Colors that cut each line into runs of `length` characters. */
const color = async (length: number) => {
  await act(async () => {
    world.runLength = length;
    publish();
  });
};

/** `line 1`, `line 2`, ... */
const numbered = (count: number, word = "line") =>
  Array.from({ length: count }, (_, i) => `${word} ${i + 1}\n`).join("");

function Keys() {
  useHotkeysListener();
  return null;
}

async function open(text: string) {
  world.view = answered(textView(text));
  const onOpenChange = vi.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Keys />
      <FileViewerDialog
        repoPath={REPO}
        path="src/a.txt"
        version={WORKING}
        open
        onOpenChange={onOpenChange}
      />
    </QueryClientProvider>,
  );
  const box = await screen.findByRole(
    "list",
    { name: "Text of a.txt @ working tree" },
    { timeout: 15_000 },
  );
  // The dialog places the focus a frame later, and user-event moves the selection with it.
  await waitFor(() => expect(document.activeElement).toBe(box));
  return { box, onOpenChange };
}

const box = () => screen.getByRole("list", { name: /^Text of a[.]txt/ });
const drawn = () => [...box().querySelectorAll<HTMLElement>("[data-index]")];
const drawnLines = () => drawn().map((row) => Number(row.dataset.index) + 1);
const row = (line: number) => {
  const found = drawn().find((el) => el.dataset.index === String(line - 1));
  if (!found) throw new Error(`line ${line} isn't drawn`);
  return found;
};
const cell = (line: number) =>
  row(line).querySelector<HTMLElement>("[data-line-text]") as HTMLElement;
const scrollTo = async (top: number) => {
  await act(async () => {
    box().scrollTo({ top });
  });
};

type Point = [Node, number];
/** A place in a line's drawn text. */
const at = (line: number, column: number): Point => {
  let left = column;
  const walker = document.createTreeWalker(cell(line), NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const { length } = node as Text;
    if (left <= length) return [node, left];
    left -= length;
  }
  return [cell(line), 0];
};
const title = (): Point => [
  within(screen.getByRole("heading", { name: /a[.]txt/ })).getByText("a.txt")
    .firstChild as Node,
  1,
];
const closeButton = (): Point => [
  screen.getByRole("button", { name: "Close" }),
  0,
];
const select = async (from: Point, to: Point) => {
  await act(async () => {
    document.getSelection()?.setBaseAndExtent(from[0], from[1], to[0], to[1]);
    document.dispatchEvent(new Event("selectionchange"));
  });
};
/** Where the browser's selection stands, as line and column. */
const ends = () => {
  const s = document.getSelection();
  const place = (node: Node | null, offset: number) => {
    const el = node instanceof Element ? node : node?.parentElement;
    const found = el?.closest<HTMLElement>("[data-index]");
    if (!found || !node) return null;
    const range = document.createRange();
    range.selectNodeContents(
      found.querySelector("[data-line-text]") as Element,
    );
    range.setEnd(node, offset);
    return [Number(found.dataset.index) + 1, range.toString().length];
  };
  return (
    s && [
      place(s.anchorNode, s.anchorOffset),
      place(s.focusNode, s.focusOffset),
    ]
  );
};
/** What a copy puts on the clipboard; null when the browser's own copy goes ahead. */
const copied = (from: Element = document.activeElement ?? document.body) => {
  vi.mocked(writeClipboard).mockClear();
  const native = fireEvent.copy(from);
  const { calls } = vi.mocked(writeClipboard).mock;
  expect(calls.length).toBe(native ? 0 : 1);
  return native ? null : calls[0][0];
};
/** What the dialog's status line says. */
const said = () =>
  screen.getByRole("dialog").querySelector("p.sr-only[role=status]")
    ?.textContent;
const pointer = async (
  type: "Down" | "Move" | "Up" | "Cancel",
  y = EDGE + 10,
  on: Element = document.body,
) => {
  await act(async () => {
    fireEvent(
      on,
      new MouseEvent(`pointer${type.toLowerCase()}`, {
        bubbles: true,
        button: 0,
        clientY: y,
      }),
    );
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  resetFindStoreForTests();
  layOut();
  tall.clear();
  world.runLength = 0;
  world.lists.length = 0;
  vi.mocked(writeClipboard).mockResolvedValue();
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
});
afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  for (const u of undo.splice(0).reverse()) u();
});

describe("rows", () => {
  it("draws the lines in view and both ends of a selection, in line order", async () => {
    await open(numbered(1_000));
    await select(at(5, 0), at(8, 3));
    await scrollTo(500 * ROW);
    const lines = drawnLines();
    expect(lines.slice(0, 2)).toEqual([5, 8]);
    expect(lines).toEqual([...lines].sort((a, b) => a - b));
    expect(lines).toContain(501);
    expect(lines.length).toBeLessThan(120);
    // Gone from there, its rows go too.
    await act(async () => {
      document.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(drawnLines()[0]).toBeGreaterThan(400);
  });

  it("opens long files and long lines with few rows and short texts", async () => {
    await open(numbered(50_000));
    expect(drawn().length).toBeLessThan(200);
    cleanup();
    await open(`first\n${"x ".repeat(1_000_000)}\nlast\n`);
    expect(drawnLines()).toEqual([1, 2, 3]);
    expect(cell(2).textContent).toHaveLength(4_000);
    expect(row(2)).toHaveTextContent("… 1,996,000 more characters not shown");
    for (const el of box().querySelectorAll("span"))
      expect((el.textContent ?? "").length).toBeLessThanOrEqual(4_100);
  });

  it("says how much of a line is left out, one character too", async () => {
    await open(`${"x".repeat(4_001)}\n${"x".repeat(4_000)}\n`);
    expect(within(row(1)).getByText(/not shown$/).textContent).toBe(
      "… 1 more character not shown",
    );
    expect(within(row(2)).queryByText(/not shown/)).toBeNull();
  });

  it("draws half a character and a whole one as the file has them", async () => {
    const half = `a${String.fromCharCode(0xd83d)}b`;
    const whole = `a${String.fromCodePoint(0x1f600)}b`;
    await open([half, whole, ""].join(String.fromCharCode(10)));
    // In one piece, then cut between the two halves.
    for (const length of [0, 1]) {
      await color(length);
      expect(cell(1).textContent).toBe(half);
      expect(cell(2).textContent).toBe(whole);
    }
  });

  it("draws fewer rows past the view where they are tall", async () => {
    for (let i = 0; i < 1_000; i++) tall.set(i, 432);
    await open(numbered(1_000));
    const showFirst = async (line: number) => {
      const { list } = world.lists[world.lists.length - 1] as {
        list: ReturnType<typeof useVirtualizer>;
      };
      list.scrollToIndex(line - 1, { align: "start" });
      await act(() => new Promise((done) => setTimeout(done, 200)));
    };
    await showFirst(101);
    // Two in view and one past either edge, which is as high as 24 of one line.
    expect(drawnLines()).toEqual([100, 101, 102, 103]);
    // The ends of a selection stay, wherever they are.
    await select(at(101, 0), at(102, 2));
    await showFirst(501);
    expect(drawnLines()).toEqual([101, 102, 500, 501, 502, 503]);
  });

  it("draws 24 rows of one line past either edge", async () => {
    await open(numbered(1_000));
    await scrollTo(100 * ROW);
    expect(drawnLines()[0]).toBe(77);
    expect(drawnLines().at(-1)).toBeGreaterThanOrEqual(130 + 24);
    expect(drawnLines().length).toBeLessThanOrEqual(30 + 2 + 48);
  });

  it("gives an empty line a place and no text", async () => {
    await open("a\n\nb\n");
    expect(cell(2).innerHTML).toBe("<br>");
    await select(at(2, 0), at(3, 1));
    expect(copied()).toBe("\nb");
  });

  it("hands the list one key function per text", async () => {
    await open(numbered(1_000));
    const keys = () => new Set(world.lists.map((l) => l.getItemKey));
    await scrollTo(4_000);
    await select(at(230, 0), at(232, 0));
    expect(keys().size).toBe(1);
    await reads(`new\n${numbered(1_000)}`);
    await scrollTo(6_000);
    expect(keys().size).toBe(2);
  });
});

describe("copy", () => {
  it("takes the file's own text between the ends, whatever is drawn of it", async () => {
    const text = numbered(1_000).replaceAll("\n", "\r\n");
    await open(text);
    await select(at(3, 5), at(9, 2));
    await scrollTo(800 * ROW);
    await select(at(3, 5), at(800, 4));
    const want = text.slice(
      text.indexOf("3\r\n"),
      text.indexOf("line 800") + 4,
    );
    expect(copied()).toBe(want);
    // From the bottom up reads the same.
    await select(at(800, 4), at(3, 5));
    expect(copied()).toBe(want);
  });

  it("takes a cut line whole, from either side of the cut", async () => {
    const long = "x".repeat(9_000);
    await open(`a\n${long}\nb\n`);
    await select(at(1, 0), at(2, 4_000));
    expect(copied()).toBe(`a\n${long}`);
    await select(at(2, 4_000), at(3, 1));
    expect(copied()).toBe(`${"x".repeat(5_000)}\nb`);
    // An end on the note after the text stands for the line's end as well.
    const note = within(row(2)).getByText(/more characters not shown/);
    // Browsers put a drag that ends on what can't be selected on another line.
    expect(note.closest(".select-none")).toBeNull();
    await select(at(1, 0), [note, 0]);
    expect(copied()).toBe(`a\n${long}`);
  });

  it("leaves a caret at a cut line's end alone", async () => {
    await open(`a\n${"xy ".repeat(4_000)}\nb\n`);
    await select(at(2, 4_000), at(2, 4_000));
    expect(copied()).toBeNull();
    await select(at(2, 3_999), at(2, 4_000));
    expect(copied()).toHaveLength(8_001);
  });

  it("starts on a line's number at the line's start", async () => {
    await open("ab\ncd\nef\n");
    const number = screen.getByRole("button", { name: "Line 2" });
    await select([number, 0], at(3, 1));
    expect(copied()).toBe("cd\ne");
    // Browsers put a drag that ends on what can't be selected on another line.
    expect(number).not.toHaveClass("select-none");
    expect(number.textContent).toBe("");
    // Drawn from the attribute.
    expect(number).toHaveAttribute("data-number", "2");
    expect(number).toHaveClass("before:content-[attr(data-number)]");
  });

  it("clamps an end past the text it stands on", async () => {
    await open("ab\ncd\n");
    await select(at(1, 0), at(2, 2));
    const s = document.getSelection() as Selection;
    const { focusNode } = s;
    vi.spyOn(document, "getSelection").mockReturnValue({
      rangeCount: 1,
      isCollapsed: false,
      anchorNode: s.anchorNode,
      anchorOffset: 0,
      focusNode,
      focusOffset: 99,
      getRangeAt: () => s.getRangeAt(0),
      removeAllRanges: () => undefined,
      setBaseAndExtent: () => undefined,
    } as unknown as Selection);
    onTestFinished(() => void vi.restoreAllMocks());
    expect(copied()).toBe("ab\ncd");
  });

  it("leaves a field's copy and a press without a selection alone", async () => {
    await open(numbered(20));
    expect(copied()).toBeNull();
    await select(at(3, 2), at(3, 2));
    expect(copied()).toBeNull();
    await select(at(3, 0), at(5, 0));
    const field = screen.getByRole("textbox", { name: "Go to line" });
    act(() => field.focus());
    expect(copied(field)).toBeNull();
  });

  it("says when the clipboard refuses", async () => {
    const { toast } = await import("sonner");
    const error = vi.spyOn(toast, "error").mockImplementation(() => "");
    await open(numbered(20));
    await select(at(3, 0), at(5, 0));
    vi.mocked(writeClipboard).mockRejectedValueOnce(new Error("no"));
    fireEvent.copy(document.body);
    await act(async () => undefined);
    expect(error).toHaveBeenCalledWith("Could not copy to clipboard");
    error.mockRestore();
  });

  it("says that a NUL in what was copied can end a paste", async () => {
    const { toast } = await import("sonner");
    const success = vi.spyOn(toast, "success").mockImplementation(() => "");
    onTestFinished(() => success.mockRestore());
    const NUL = String.fromCharCode(0);
    await open(`one\ntwo\nth${NUL}ree\nfour\n`);
    await select(at(1, 0), at(2, 3));
    expect(copied()).toBe("one\ntwo");
    await act(async () => undefined);
    expect(success).not.toHaveBeenCalled();

    await select(at(3, 0), at(4, 4));
    expect(copied()).toBe(`th${NUL}ree\nfour`);
    await act(async () => undefined);
    expect(success).toHaveBeenCalledExactlyOnceWith(
      "Copied. Some programs stop pasting at the first NUL character.",
    );
  });

  it("says nothing of a copy from a file with characters that may be wrong", async () => {
    const { toast } = await import("sonner");
    const success = vi.spyOn(toast, "success").mockImplementation(() => "");
    onTestFinished(() => success.mockRestore());
    await open("one\ntwo\nthree\n");
    await act(async () => {
      const text = fileText("one\nt\ufffdo\nthree\n");
      world.view = answered({
        ...textView(text.text),
        text: { ...text, lossy: true },
      } as ViewedFile);
      publish();
    });
    expect(
      screen.getAllByText(/^This file isn't UTF-8/).length,
    ).toBeGreaterThan(0);
    await select(at(1, 0), at(2, 3));
    expect(copied()).toBe("one\nt\ufffdo");
    await act(async () => undefined);
    expect(success).not.toHaveBeenCalled();
  });

  it("leaves a selection in Blame, on top of the text, to the browser", async () => {
    vi.mocked(gitBlame).mockResolvedValue(
      ["line 1", "line 2", "line 3"].map((content, i) => ({
        lineNo: i + 1,
        hash: "a".repeat(40),
        author: "Ada",
        time: 1,
        summary: "s",
        content,
      })) as never,
    );
    await open(numbered(20));
    await userEvent.click(screen.getByRole("button", { name: "Blame…" }));
    const blame = await screen.findByRole("list", { name: "Blame for a.txt" });
    const rows = await within(blame).findAllByRole("listitem");
    await select([rows[0], 0], [rows[2], 2]);
    expect(copied()).toBeNull();
  });
});

describe("an end outside the rows", () => {
  it("stands on a row in view once the pointer is released", async () => {
    await open(numbered(1_000));
    await scrollTo(100 * ROW);
    await pointer("Down");
    await select(at(105, 2), closeButton());
    await pointer("Up");
    expect(ends()).toEqual([
      [105, 2],
      [130, 8],
    ]);
    const first = copied();
    await scrollTo(600 * ROW);
    expect(copied()).toBe(first);
    expect(first?.split("\n")).toHaveLength(26);
  });

  it("stands for the first row in view when it is above them", async () => {
    await open(numbered(1_000));
    await scrollTo(100 * ROW);
    await pointer("Down");
    await select(at(105, 2), title());
    await pointer("Up");
    expect(ends()).toEqual([
      [105, 2],
      [101, 0],
    ]);
  });

  it("keeps its first place while nothing is pressed and it hasn't moved", async () => {
    await open(numbered(1_000));
    await select(at(5, 0), closeButton());
    const first = copied();
    expect(first?.split("\n")).toHaveLength(26);
    await scrollTo(600 * ROW);
    expect(copied()).toBe(first);
  });

  it("is the last row in view for a repaint under a held pointer", async () => {
    await open(numbered(1_000));
    await pointer("Down");
    await select(at(5, 0), closeButton());
    await scrollTo(600 * ROW);
    await color(2);
    expect(ends()).toEqual([
      [5, 0],
      [630, 8],
    ]);
  });

  it("follows the view while a drag is held past the bottom edge", async () => {
    await open(numbered(1_000));
    await pointer("Down");
    await pointer("Move", EDGE + VIEW + 40);
    // The browser picks a row far from the pointer.
    await select(at(20, 1), at(2, 0));
    expect(ends()).toEqual([
      [20, 1],
      [30, 7],
    ]);
    await scrollTo(300 * ROW);
    expect(ends()).toEqual([
      [20, 1],
      [330, 8],
    ]);
    await pointer("Up", EDGE + VIEW + 40);
    await scrollTo(0);
    expect(copied()?.split("\n")).toHaveLength(311);
  });

  it("leaves the selection alone under a press that selects nothing", async () => {
    await open(numbered(1_000));
    await select(at(5, 0), at(8, 1));
    await pointer("Down");
    await pointer("Move", EDGE + VIEW + 40);
    await scrollTo(600 * ROW);
    await pointer("Up", EDGE + VIEW + 40);
    expect(ends()).toEqual([
      [5, 0],
      [8, 1],
    ]);
  });
});

describe("a drag of the selected text itself", () => {
  it("ends the press, whose release never comes", async () => {
    await open(numbered(1_000));
    await scrollTo(60 * ROW);
    await select(at(65, 0), at(70, 3));
    const was = copied();
    await pointer("Down", EDGE + 100);
    await act(async () => {
      fireEvent.dragStart(row(66));
      fireEvent.dragEnd(row(66));
      document.dispatchEvent(new Event("selectionchange"));
    });
    await pointer("Move", EDGE - 50);
    await scrollTo(100 * ROW);
    expect(copied()).toBe(was);
  });
});

describe("a press in the text after a Select all", () => {
  const all = async (text: string) => {
    await open(text);
    await userEvent.keyboard("{Control>}a{/Control}");
    expect(copied()).toBe(text);
  };
  const send = (...events: Event[]) =>
    act(async () => {
      for (const event of events) fireEvent(cell(1), event);
    });

  it.each([
    [
      "a cancelled drag of it",
      async () => {
        await pointer("Down", EDGE + 9, cell(1));
        await send(
          new Event("dragstart", { bubbles: true }),
          new Event("dragend", { bubbles: true }),
        );
      },
    ],
    [
      "a scroll by touch",
      async () => {
        await pointer("Down", EDGE + 9, cell(1));
        await pointer("Cancel", EDGE + 9, cell(1));
      },
    ],
    [
      "a press for the context menu",
      () => {
        // The main button: on a Mac, Ctrl with it opens the menu.
        const press = { bubbles: true, button: 0 };
        return send(
          new MouseEvent("pointerdown", press),
          new MouseEvent("contextmenu", press),
        );
      },
    ],
  ])("leaves the whole file selected: %s", async (_, pressed) => {
    await all("aa\nbb\n");
    await pressed();
    const first = copied();
    await reads("aa\nbb\ncc\n");
    expect([first, copied()]).toEqual(["aa\nbb\n", "aa\nbb\ncc\n"]);
  });

  it("ends it with a caret, and with a drag over the same text", async () => {
    await all("aa\nbb\n");
    await pointer("Down", EDGE + 9, cell(1));
    await select(at(1, 0), at(1, 0));
    expect(copied()).toBeNull();
    await select(at(1, 0), at(2, 2));
    await pointer("Up", EDGE + 27, cell(2));
    expect(copied()).toBe("aa\nbb");
  });

  it("ends it with a drag past the edge that takes the same text at once", async () => {
    await all("aa\nbb\n");
    await pointer("Down", EDGE + 9, cell(1));
    await pointer("Move", EDGE + VIEW + 40);
    await select(at(1, 0), at(1, 1));
    await pointer("Up", EDGE + VIEW + 40);
    expect(ends()).toEqual([
      [1, 0],
      [2, 2],
    ]);
    expect(copied()).toBe("aa\nbb");
  });

  it("is over once the context menu opens, also for the next Select all", async () => {
    const text = numbered(1_000);
    await open(text);
    await pointer("Down", EDGE + 9, cell(1));
    await select(at(1, 2), at(1, 2));
    await send(new MouseEvent("contextmenu", { bubbles: true }));
    // No release came, and this is the browser's own.
    await select(title(), at(drawnLines().at(-1) ?? 0, 7));
    expect(copied()).toBe(text);
  });
});

describe("select all", () => {
  it("takes the whole file from the keyboard", async () => {
    const text = numbered(1_000);
    await open(text);
    act(() => box().focus());
    await userEvent.setup().keyboard("{Control>}a{/Control}");
    expect(ends()).toEqual([
      [1, 0],
      [1_000, 9],
    ]);
    expect(copied()).toBe(text);
  });

  it.each([
    ["a line put into it", "aa\nnew\nbb\ncc\n"],
    ["a line changed and two added", "aa\nBB\ncc\ndd\nee\n"],
    ["every line replaced", "one\ntwo\n"],
  ])("takes the whole new file after %s", async (_, next) => {
    await open("aa\nbb\ncc\n");
    await userEvent.keyboard("{Control>}a{/Control}");
    expect(copied()).toBe("aa\nbb\ncc\n");
    await reads(next);
    expect(copied()).toBe(next);
  });

  it("is over for a selection made since, before the browser tells of it", async () => {
    await open("aa\nbb\ncc\n");
    await userEvent.keyboard("{Control>}a{/Control}");
    await act(async () => {
      const [[from, start], [to, end]] = [at(2, 0), at(2, 2)];
      document.getSelection()?.setBaseAndExtent(from, start, to, end);
      world.view = answered(textView("new\naa\nbb\ncc\n"));
      publish();
    });
    expect(copied()).toBe("bb");
  });

  it.each([
    ["ends in the last mounted row", () => at(drawnLines().at(-1) ?? 0, 7)],
    ["ends after the list", closeButton],
  ])("takes the browser's own, when it %s", async (_, end) => {
    const text = numbered(1_000);
    await open(text);
    act(() =>
      screen.getByRole("button", { name: "Find in this file" }).focus(),
    );
    await select(title(), end());
    expect(copied()).toBe(text);
    // It is on the rows by now, so a scroll changes nothing.
    await scrollTo(500 * ROW);
    expect(copied()).toBe(text);
  });

  it("takes a cut last line whole, and the final line break", async () => {
    const text = `a\n${"x".repeat(9_000)}\n`;
    await open(text);
    await userEvent.keyboard("{Control>}a{/Control}");
    expect(copied()).toBe(text);
  });

  it("isn't a drag from the title to the last mounted row", async () => {
    await open(numbered(1_000));
    await scrollTo(100 * ROW);
    await pointer("Down");
    await select(title(), at(drawnLines().at(-1) ?? 0, 8));
    await pointer("Up");
    expect(ends()?.[0]).toEqual([101, 0]);
    expect(copied()?.startsWith("line 101\n")).toBe(true);
  });

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("takes a file that is one %s", async (_, text) => {
    await open(text);
    // Its two ends are one place, as a caret's are.
    await select(at(1, 0), at(1, 0));
    expect(copied()).toBeNull();
    act(() => box().focus());
    await userEvent.setup().keyboard("{Control>}a{/Control}");
    await act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(copied()).toBe(text);
    // One on the line's number marks it, and leaves the selection.
    const number = screen.getByRole("button", { name: "Line 1" });
    await pointer("Down", EDGE + 9, number);
    await pointer("Up", EDGE + 9, number);
    fireEvent.click(number);
    expect(copied()).toBe(text);
    // One in the text puts a caret where the selection stands.
    await pointer("Down", EDGE + 9, cell(1));
    await pointer("Up", EDGE + 9, cell(1));
    expect(copied()).toBeNull();
    // The browser's own, before and after it is put on the rows.
    act(() =>
      screen.getByRole("button", { name: "Find in this file" }).focus(),
    );
    document.getSelection()?.setBaseAndExtent(...title(), ...closeButton());
    expect(copied()).toBe(text);
    await select(title(), closeButton());
    expect(copied()).toBe(text);
  });

  const report = () =>
    act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
    });

  it.each([
    ["nothing", () => document.getSelection()?.removeAllRanges()],
    ["the title", () => document.getSelection()?.collapse(...title())],
  ])("is over once %s is selected instead", async (_, other) => {
    await open("\n");
    await userEvent.keyboard("{Control>}a{/Control}");
    await report();
    expect(copied()).toBe("\n");
    other();
    await report();
    // A caret where it stood, which no press put there.
    await select(at(1, 0), at(1, 0));
    expect(copied()).toBeNull();
  });

  it.each(["{ArrowDown}", "{Control>}{Home}{/Control}"])(
    "is over once the keys extend it, with %s",
    async (key) => {
      await open("\n");
      await userEvent.keyboard("{Control>}a{/Control}");
      expect(copied()).toBe("\n");
      await userEvent.keyboard(`{Shift>}${key}{/Shift}`);
      expect(copied()).toBeNull();
    },
  );

  it("leaves a field's Select all alone", async () => {
    await open(numbered(1_000));
    act(() => screen.getByRole("textbox", { name: "Go to line" }).focus());
    await select(title(), closeButton());
    expect(copied()).toBeNull();
  });
});

describe("whole lines from the keyboard", () => {
  const press = async (key: string, times = 1) => {
    for (let i = 0; i < times; i++) {
      fireEvent.keyDown(box(), { key, shiftKey: true });
      await act(async () => undefined);
    }
  };

  it("starts at the marked line and grows by one line a press", async () => {
    await open(numbered(1_000));
    act(() =>
      screen.getByRole("button", { name: "Find in this file" }).focus(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Line 4" }));
    expect(document.activeElement).toBe(box());
    await press("ArrowDown");
    expect(copied()).toBe("line 4");
    await press("ArrowDown", 2);
    expect(copied()).toBe("line 4\nline 5\nline 6");
    await press("ArrowUp", 3);
    expect(copied()).toBe("line 3\nline 4");
  });

  it("starts at the top row in view without a mark, and stops at the ends", async () => {
    await open(numbered(40));
    await scrollTo(5 * ROW);
    await press("ArrowDown");
    expect(copied()).toBe("line 6");
    await press("ArrowUp", 9);
    expect(copied()).toBe("line 1\nline 2\nline 3\nline 4\nline 5\nline 6");
    await press("ArrowDown", 60);
    expect(copied()?.startsWith("line 6\n")).toBe(true);
    expect(copied()?.endsWith("line 39\nline 40")).toBe(true);
  });

  it("goes on past an empty line, whose selection is a caret", async () => {
    await open("a\n\nb\n");
    fireEvent.click(screen.getByRole("button", { name: "Line 2" }));
    await press("ArrowDown", 2);
    expect(copied()).toBe("\nb");
  });

  it("goes on from its own lines after new ones came in above", async () => {
    await open("aa\nbb\ncc\n");
    fireEvent.click(screen.getByRole("button", { name: "Line 2" }));
    await press("ArrowUp");
    expect(copied()).toBe("bb");
    await reads("added\naa\nbb\ncc\n");
    await press("ArrowUp");
    expect(copied()).toBe("aa\nbb");
  });

  it("goes on from lines that got new ones above both", async () => {
    await open("aa\nbb\ncc\n");
    fireEvent.click(screen.getByRole("button", { name: "Line 1" }));
    await press("ArrowDown", 2);
    expect(copied()).toBe("aa\nbb");
    await reads("new\nnewer\naa\nbb\ncc\n");
    expect(copied()).toBe("aa\nbb");
    await press("ArrowDown");
    expect(copied()).toBe("aa\nbb\ncc");
  });

  it.each([
    ["with", true],
    ["without", false],
  ])(
    "starts at the mark again after a click on an empty line, %s a repaint",
    async (_, repaints) => {
      await open("a1\n\na3\n");
      fireEvent.click(screen.getByRole("button", { name: "Line 1" }));
      await press("ArrowDown");
      expect(copied()).toBe("a1");
      // It looks like that line selected whole.
      await select(at(2, 0), at(2, 0));
      if (repaints) await color(1);
      await press("ArrowDown");
      expect(copied()).toBe("a1");
    },
  );

  it.each([
    ["with", true],
    ["without", false],
  ])(
    "leaves whole lines selected by the mouse to it, %s a repaint",
    async (_, repaints) => {
      await open("a1\na2\na3\na4\n");
      fireEvent.click(screen.getByRole("button", { name: "Line 4" }));
      await press("ArrowDown");
      expect(copied()).toBe("a4");
      await select(at(2, 0), at(3, 2));
      if (repaints) await color(1);
      await press("ArrowUp");
      expect(copied()).toBe("a2");
      await press("ArrowUp");
      expect(copied()).toBe("a1\n");
    },
  );

  it.each([
    ["the scrollbar", () => box()],
    ["a button", () => screen.getByRole("button", { name: "Match case" })],
  ])("goes on from the keys' own lines after a press on %s", async (_, on) => {
    await open("a1\na2\na3\na4\na5\n");
    await userEvent.keyboard("{Control>}f{/Control}");
    const beside = async () => {
      await pointer("Down", EDGE + 9, on());
      await pointer("Up", EDGE + 9, on());
    };
    const from = async (line: number) => {
      fireEvent.click(screen.getByRole("button", { name: `Line ${line}` }));
      document.getSelection()?.removeAllRanges();
      await press("ArrowDown");
    };
    await from(4);
    await beside();
    await press("ArrowUp");
    expect(copied()).toBe("a3\na4");
    await beside();
    await press("ArrowDown", 2);
    expect(copied()).toBe("a4\na5");
    await from(3);
    await beside();
    await toEdge("Home");
    expect(copied()).toBe("a1\na2\na3");
  });

  it("goes on from an empty line after a press beside the text", async () => {
    await open("a\n\nb\n");
    fireEvent.click(screen.getByRole("button", { name: "Line 2" }));
    await press("ArrowDown");
    fireEvent.click(screen.getByRole("button", { name: "Line 3" }));
    // The pane's own write reports while the button is down, as after a repaint.
    await pointer("Down", EDGE + 9, box());
    await act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    await press("ArrowDown");
    expect(copied()).toBe("\nb");
  });

  it("starts at the mark again after a press on the empty line it stands on", async () => {
    await open("a\n\nb\n");
    fireEvent.click(screen.getByRole("button", { name: "Line 2" }));
    await press("ArrowDown");
    fireEvent.click(screen.getByRole("button", { name: "Line 3" }));
    // The caret is there already, so the browser has nothing to tell.
    await pointer("Down", EDGE + 9, cell(2));
    await pointer("Up", EDGE + 9, cell(2));
    await press("ArrowDown");
    expect(copied()).toBe("b");
  });

  it.each([
    ["in the text", () => cell(2)],
    ["beside it", () => box()],
  ])(
    "leaves the same lines dragged over to the mouse, from %s",
    async (_, on) => {
      await open("a1\na2\na3\na4\n");
      fireEvent.click(screen.getByRole("button", { name: "Line 2" }));
      await press("ArrowDown", 2);
      expect(copied()).toBe("a2\na3");
      await pointer("Down", EDGE + 9, on());
      await select(at(2, 0), at(2, 1));
      await select(at(2, 0), at(3, 2));
      await pointer("Up", EDGE + 9, on());
      await press("ArrowUp", 2);
      // The keys' own would be lines 1 and 2, whole.
      expect(copied()).toBe("a1\n");
    },
  );

  it.each([
    ["of the keys'", true],
    ["of the mouse's", false],
  ])(
    "keeps lines %s through repaints while the scrollbar is dragged",
    async (_, byKeys) => {
      await open(numbered(1_000));
      if (byKeys) {
        fireEvent.click(screen.getByRole("button", { name: "Line 2" }));
        await press("ArrowDown", 2);
      } else await select(at(2, 0), at(3, 6));
      await pointer("Down", EDGE + 9, box());
      const report = () =>
        act(async () => {
          document.dispatchEvent(new Event("selectionchange"));
        });
      await color(2);
      await report();
      await reads(`new\n${numbered(1_000)}`);
      await report();
      await pointer("Move", EDGE + VIEW + 40);
      await scrollTo(500 * ROW);
      await report();
      await pointer("Up", EDGE + VIEW + 40);
      expect(ends()).toEqual([
        [3, 0],
        [4, 6],
      ]);
      await press("ArrowUp", 2);
      // The keys' go on in whole lines, the mouse's from where the drag began.
      expect(copied()).toBe(byKeys ? "line 1\nline 2" : "line 1\n");
    },
  );

  it("moves only the far end of a selection made with the mouse", async () => {
    await open(numbered(40));
    await select(at(3, 2), at(5, 1));
    await press("ArrowDown");
    expect(ends()).toEqual([
      [3, 2],
      [6, 6],
    ]);
  });

  it("goes up from the first line to its start", async () => {
    await open("one two three\nsecond\n");
    await select(at(1, 4), at(1, 7));
    await press("ArrowUp");
    expect(copied()).toBe("one ");
    await press("ArrowDown");
    expect(copied()).toBe("two three\nsecond");
  });

  it.each([
    ["from a line's end, up", [2, 3], [3, 0], "ArrowUp", "one\ntwo"],
    ["from an empty line, up", [3, 0], [4, 2], "ArrowUp", "two\n"],
    ["from a line's end, down", [4, 4], [3, 0], "ArrowDown", "\nfive"],
    ["from the first line's end, up", [1, 3], [2, 2], "ArrowUp", "one"],
  ] as const)("goes past its own start %s", async (_, from, to, key, want) => {
    await open("one\ntwo\n\nfour\nfive\nsix\n");
    fireEvent.click(screen.getByRole("button", { name: "Line 6" }));
    await select(at(from[0], from[1]), at(to[0], to[1]));
    await press(key);
    expect(copied()).toBe(want);
  });

  it("stays where there is no line left to take", async () => {
    await open("one\ntwo\n\nfour\nfive\nsix\n");
    fireEvent.click(screen.getByRole("button", { name: "Line 6" }));
    // What a triple click selects: the line, up to the start of the next one.
    await select(at(1, 0), at(2, 0));
    for (let i = 0; i < 3; i++) {
      await press("ArrowUp");
      expect(copied()).toMatch(/^one/);
    }
    await select(at(6, 3), at(6, 1));
    await press("ArrowDown", 3);
    expect(copied()).toBe("ix");
  });

  it("starts at the top row in view when the marked one is out of it", async () => {
    await open(numbered(1_000));
    fireEvent.click(screen.getByRole("button", { name: "Line 4" }));
    await scrollTo(500 * ROW);
    await press("ArrowDown");
    expect(copied()).toBe("line 501");
    expect(box().scrollTop).toBe(500 * ROW);
    await press("ArrowUp");
    expect(copied()).toBe("line 500\nline 501");
  });

  /** Ctrl+Shift (or Cmd+Shift) with a key, and the list's scroll there. Whether the key was taken
   *  from the browser. */
  const toEdge = async (key: string, mod = "Control") => {
    let taken = false;
    const read = (e: KeyboardEvent) => {
      if (e.key === key) taken = e.defaultPrevented;
    };
    window.addEventListener("keydown", read);
    await userEvent.keyboard(`{${mod}>}{Shift>}{${key}}{/Shift}{/${mod}}`);
    window.removeEventListener("keydown", read);
    await act(() => new Promise((done) => setTimeout(done, 120)));
    return taken;
  };
  const BOTTOM = 1_000 * ROW - VIEW;

  it("takes a selection to either end of the file, and the view with it", async () => {
    const text = numbered(1_000);
    await open(text);
    await scrollTo(500 * ROW);
    await select(at(505, 2), at(507, 3));
    expect(await toEdge("End")).toBe(true);
    expect(copied()).toBe(text.slice(text.indexOf("line 505") + 2, -1));
    expect(ends()).toEqual([
      [505, 2],
      [1_000, 9],
    ]);
    expect(box().scrollTop).toBe(BOTTOM);
    // The other way from the same start.
    expect(await toEdge("Home")).toBe(true);
    expect(copied()).toBe(text.slice(0, text.indexOf("line 505") + 2));
    expect(box().scrollTop).toBe(0);
    await press("ArrowDown");
    expect(copied()?.startsWith("ine 1\n")).toBe(false);
    expect(copied()?.endsWith("line 504\nli")).toBe(true);
  });

  it("takes whole lines to an end, and goes on in lines from there", async () => {
    await open(numbered(1_000));
    await scrollTo(500 * ROW);
    // None selected: from the line the arrows would start at.
    await toEdge("End");
    expect(copied()?.startsWith("line 501\nline 502\n")).toBe(true);
    expect(copied()?.endsWith("line 999\nline 1000")).toBe(true);
    expect(box().scrollTop).toBe(BOTTOM);
    await press("ArrowUp");
    expect(copied()?.endsWith("line 998\nline 999")).toBe(true);
    await toEdge("Home");
    expect(copied()?.startsWith("line 1\nline 2\n")).toBe(true);
    expect(copied()?.endsWith("line 500\nline 501")).toBe(true);
    expect(box().scrollTop).toBe(0);
    await press("ArrowDown");
    expect(copied()?.startsWith("line 2\nline 3\n")).toBe(true);
    // From the mark, when that is in view.
    fireEvent.click(screen.getByRole("button", { name: "Line 4" }));
    await select(at(9, 1), at(9, 1));
    await toEdge("Home");
    expect(copied()).toBe("line 1\nline 2\nline 3\nline 4");
  });

  it.each([
    ["before anything else", async () => undefined],
    ["after a drag", () => select(at(505, 2), at(507, 3))],
    [
      "after lines of the keys'",
      async () => {
        fireEvent.click(screen.getByRole("button", { name: "Line 510" }));
        await press("ArrowDown", 2);
      },
    ],
  ])("goes to either edge from a Select all, %s", async (_, first) => {
    const text = numbered(1_000);
    await open(text);
    await scrollTo(500 * ROW);
    await first();
    await userEvent.keyboard("{Control>}a{/Control}");
    await toEdge("End");
    expect(copied()).toBe(text.slice(0, -1));
    expect(box().scrollTop).toBe(BOTTOM);
    await toEdge("Home");
    expect(copied()).toBe("line 1");
    expect(box().scrollTop).toBe(0);
    await press("ArrowDown");
    expect(copied()).toBe("line 1\nline 2");
    await userEvent.keyboard("{Control>}a{/Control}");
    await press("ArrowUp");
    expect(copied()?.endsWith("\nline 999")).toBe(true);
  });

  it("goes back from a Select all to an empty first line", async () => {
    await open("\nb\nc\n");
    await userEvent.keyboard("{Control>}a{/Control}");
    await press("ArrowUp", 2);
    expect(ends()).toEqual([
      [1, 0],
      [1, 0],
    ]);
    await press("ArrowDown");
    expect(copied()).toBe("\nb");
  });

  it("takes an edge's line whole when a drag began there", async () => {
    await open(numbered(1_000));
    await select(at(1, 0), at(3, 2));
    await scrollTo(500 * ROW);
    await toEdge("Home");
    expect(copied()).toBe("line 1");
    expect(box().scrollTop).toBe(0);
    await press("ArrowDown");
    expect(copied()).toBe("line 1\nline 2");

    await scrollTo(BOTTOM);
    await select(at(1_000, 9), at(995, 2));
    await scrollTo(500 * ROW);
    await toEdge("End");
    expect(copied()).toBe("line 1000");
    expect(box().scrollTop).toBe(BOTTOM);
    await press("ArrowUp");
    expect(copied()).toBe("line 999\nline 1000");
  });

  it("takes the arrows for the ends on a Mac alone", async () => {
    await open(numbered(1_000));
    await select(at(5, 0), at(5, 3));
    expect(await toEdge("ArrowDown", "Meta")).toBe(false);
    expect(copied()).toBe("lin");
    system.isMac = true;
    onTestFinished(() => {
      system.isMac = false;
    });
    expect(await toEdge("ArrowDown", "Meta")).toBe(true);
    expect(copied()?.endsWith("\nline 1000")).toBe(true);
    expect(await toEdge("ArrowUp", "Meta")).toBe(true);
    expect(copied()).toBe("line 1\nline 2\nline 3\nline 4\n");
  });

  it("keeps the browser from its own answer to the keys it takes", async () => {
    await open(numbered(40));
    const taken = (key: string) =>
      !fireEvent.keyDown(box(), { key, shiftKey: true });
    expect(taken("ArrowDown")).toBe(true);
    expect(taken("ArrowUp")).toBe(true);
    expect(taken("PageDown")).toBe(false);
    await act(async () => undefined);
  });
});

describe("a repaint", () => {
  it("leaves the selection where it was when colors land", async () => {
    await open(numbered(100));
    await select(at(3, 2), at(6, 5));
    await color(2);
    expect(cell(3).childNodes).toHaveLength(3);
    expect(ends()).toEqual([
      [3, 2],
      [6, 5],
    ]);
    await color(3);
    expect(copied()).toBe("ne 3\nline 4\nline 5\nline ");
  });

  it("leaves it where it was when marks are drawn over it", async () => {
    const user = userEvent.setup();
    await open(numbered(100));
    act(() => box().focus());
    await user.keyboard("{Control>}f{/Control}");
    await user.keyboard("ine");
    act(() => box().focus());
    await select(at(3, 2), at(6, 5));
    fireEvent.keyDown(box(), { key: "F3" });
    await act(async () => undefined);
    expect(box().querySelector("[data-find-current]")).toHaveTextContent("ine");
    expect(ends()).toEqual([
      [3, 2],
      [6, 5],
    ]);
  });
});

describe("find", () => {
  const status = () =>
    within(screen.getByRole("search")).getByRole("status").textContent;
  const current = () => box().querySelector("[data-find-current]");
  const lastRevealed = () =>
    vi.mocked(revealElement).mock.lastCall?.[0].textContent;
  /** Lets the list finish a scroll of its own: it settles over some frames. */
  const settle = async () => {
    await act(() => new Promise((r) => setTimeout(r, 120)));
  };

  it("leaves the browser's selection alone once its field has the focus", async () => {
    await open(numbered(50));
    await select(at(5, 0), at(5, 4));
    const real = Selection.prototype.setBaseAndExtent;
    let inField = 0;
    const spy = vi
      .spyOn(Selection.prototype, "setBaseAndExtent")
      .mockImplementation(function (this: Selection, ...places) {
        if (document.activeElement instanceof HTMLInputElement) inField++;
        return real.apply(this, places);
      });
    onTestFinished(() => spy.mockRestore());
    await userEvent.keyboard("{Control>}f{/Control}");
    await waitFor(() =>
      expect(document.activeElement).toBeInstanceOf(HTMLInputElement),
    );
    expect(inField).toBe(0);
  });

  it("counts what isn't drawn, and Escape closes the bar before the dialog", async () => {
    const user = userEvent.setup();
    const { onOpenChange } = await open(numbered(1_000));
    await user.keyboard("{Control>}f{/Control}");
    await user.keyboard("line 9");
    expect(status()).toBe("1 of 111");
    expect(current()?.closest("[data-index]")).toBe(row(9));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
    expect(current()).toBeNull();
    expect(document.activeElement).toBe(box());
    expect(onOpenChange).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onOpenChange.mock.calls[0][0]).toBe(false);
  });

  it("closes from the toolbar with Escape too, bar first", async () => {
    const user = userEvent.setup();
    const { onOpenChange } = await open(numbered(50));
    await user.click(screen.getByRole("button", { name: "Find in this file" }));
    await user.keyboard("line");
    act(() => screen.getByRole("button", { name: "Blame…" }).focus());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("shows the new query's match, never the mark still drawn for the old one", async () => {
    const user = userEvent.setup();
    await open(numbered(1_000).replace("line 4\n", "xy\n"));
    await user.keyboard("{Control>}f{/Control}");
    await user.keyboard("x");
    expect(lastRevealed()).toBe("x");
    const scroll = vi.spyOn(
      world.lists.at(-1)?.list as { scrollToIndex: () => void },
      "scrollToIndex",
    );
    vi.mocked(revealElement).mockClear();
    const field = screen.getByRole("textbox", { name: "Find" });
    fireEvent.change(field, { target: { value: "line 700" } });
    // Out of the drawn rows, so the list goes there first.
    expect(revealElement).not.toHaveBeenCalled();
    expect(scroll).toHaveBeenCalledExactlyOnceWith(
      699,
      expect.objectContaining({ align: "center" }),
    );
    await settle();
    expect(lastRevealed()).toBe("line 700");
  });

  it("moves nothing when the scroll there was taken over", async () => {
    const user = userEvent.setup();
    await open(numbered(1_000));
    await user.keyboard("{Control>}f{/Control}");
    const scroll = vi
      .spyOn(
        world.lists.at(-1)?.list as {
          scrollToIndex: (
            index: number,
            options: { onSettled: (reached: boolean) => void },
          ) => void;
        },
        "scrollToIndex",
      )
      .mockImplementation(() => undefined);
    const field = screen.getByRole("textbox", { name: "Find" });
    fireEvent.change(field, { target: { value: "line 700" } });
    const { onSettled } = scroll.mock.calls[0][1];
    await scrollTo(690 * ROW);
    vi.mocked(revealElement).mockClear();
    onSettled(false);
    expect(revealElement).not.toHaveBeenCalled();
    onSettled(true);
    expect(lastRevealed()).toBe("line 700");
    // Settled for a match that isn't the current one any more.
    fireEvent.change(field, { target: { value: "line 70" } });
    vi.mocked(revealElement).mockClear();
    onSettled(true);
    expect(revealElement).not.toHaveBeenCalled();
  });

  it("marks a cut line's note for a match in what isn't drawn", async () => {
    const user = userEvent.setup();
    await open(`needle\n${"x ".repeat(3_000)}needle\nlast\n`);
    await user.keyboard("{Control>}f{/Control}");
    await user.keyboard("needle");
    expect(status()).toBe("1 of 2");
    const note = () => within(row(2)).getByText(/more characters not shown/);
    expect(note()).toHaveTextContent(
      "… 2,006 more characters not shown, with a match there",
    );
    await user.keyboard("{Enter}");
    expect(status()).toBe("2 of 2");
    expect(note()).toHaveTextContent(
      "… 2,006 more characters not shown, the current match is there",
    );
    expect(current()).toBe(note());
    expect(lastRevealed()).toBe(note().textContent);
  });

  it("clears marks an earlier text's search drew", async () => {
    const user = userEvent.setup();
    // Frames held, so that the bar closes before the new text is searched.
    const frames: FrameRequestCallback[] = [];
    await open(numbered(50));
    const first = world.view;
    await user.keyboard("{Control>}f{/Control}");
    await user.keyboard("line 4");
    expect(current()).not.toBeNull();
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) =>
      frames.push(fn),
    );
    onTestFinished(() => void vi.unstubAllGlobals());
    await reads(`new\n${numbered(50)}`);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
    // The very text they were found in, drawn again.
    await act(async () => {
      world.view = first;
      publish();
    });
    expect(current()).toBeNull();
    expect(box().querySelector(".underline")).toBeNull();
  });

  it("counts again when the text changes, and scrolls nowhere", async () => {
    const user = userEvent.setup();
    await open(numbered(50));
    await user.keyboard("{Control>}f{/Control}");
    await user.keyboard("line");
    expect(status()).toBe("1 of 50");
    vi.mocked(revealElement).mockClear();
    await reads(numbered(60));
    await settle();
    expect(status()).toBe("1 of 60");
    expect(revealElement).not.toHaveBeenCalled();
  });
});

describe("where a search starts", () => {
  /** `f` on every hundredth line, of those `fo` on every second one, `foo` on 400 and 800, and
   *  `foo foo` on 600; `more` puts others on lines of their own. */
  const textWith = (more: Record<number, string> = {}) => {
    const word = (line: number) => {
      if (more[line]) return more[line];
      if (line % 100 !== 0) return `x ${line}`;
      if (line === 600) return "foo foo";
      if (line % 400 === 0) return "foo";
      return line % 200 === 0 ? "fo" : "f";
    };
    return Array.from({ length: 1_000 }, (_, i) => `${word(i + 1)}\n`).join("");
  };
  const field = () => screen.getByRole("textbox", { name: "Find" });
  const settle = async () => {
    await act(() => new Promise((r) => setTimeout(r, 120)));
  };
  /** The current match's line, once the view is there. */
  const now = async () => {
    await settle();
    const mark = box().querySelector("[data-find-current]");
    const found = mark?.closest<HTMLElement>("[data-index]");
    return found ? Number(found.dataset.index) + 1 : null;
  };
  const type = async (value: string) => {
    fireEvent.change(field(), { target: { value } });
    return now();
  };
  const press = async (
    key: string,
    init: KeyboardEventInit = {},
    on: Element = document.activeElement ?? document.body,
  ) => {
    fireEvent.keyDown(on, { key, ...init });
    return now();
  };
  /** Searches again for the same text. */
  const matchCase = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Match case" }));
    return now();
  };
  const clickLine = (line: number) =>
    fireEvent.click(within(row(line)).getByRole("button"));
  /** Puts the current match, one line high, at a height of its own. */
  const boxOfMatch = (top: number) => {
    const mark = box().querySelector("[data-find-current]");
    if (!mark) throw new Error("no current match is drawn");
    mark.getBoundingClientRect = () => new DOMRect(50, top, 30, ROW);
  };
  const openFind = async () => {
    await userEvent.keyboard("{Control>}f{/Control}");
    return now();
  };
  const counted = () =>
    within(screen.getByRole("search")).getByRole("status").textContent;
  const goTo = async (line: string) => {
    const number = screen.getByRole("textbox", { name: "Go to line" });
    fireEvent.change(number, { target: { value: line } });
    fireEvent.keyDown(number, { key: "Enter" });
    await settle();
  };

  beforeEach(async () => {
    const real = await vi.importActual<
      typeof import("@/features/find/find-dom")
    >("@/features/find/find-dom");
    vi.mocked(revealElement).mockImplementation((mark, stop) => {
      // jsdom has no class's overflow, and says nothing about a scrollTop it was given.
      (stop as HTMLElement).style.overflowY = "auto";
      const was = stop.scrollTop;
      real.revealElement(mark, stop);
      if (stop.scrollTop !== was)
        queueMicrotask(() => stop.dispatchEvent(new Event("scroll")));
    });
  });
  afterEach(() => {
    vi.mocked(revealElement).mockReset();
  });

  it("is the top of a file that wasn't scrolled", async () => {
    await open(textWith({ 1: "f" }));
    await openFind();
    expect(await type("f")).toBe(1);
    expect(counted()).toBe("1 of 12");
  });

  it("is the line at the top of the view, partly scrolled out or not", async () => {
    await open(textWith());
    await scrollTo(499 * ROW + 9);
    await openFind();
    expect(await type("f")).toBe(500);
    expect(counted()).toBe("5 of 11");
  });

  it("goes around when nothing is left from there on", async () => {
    await open(textWith());
    await scrollTo(850 * ROW);
    await openFind();
    expect(await type("foo")).toBe(400);
    expect(counted()).toBe("1 of 4");
    // From line 851 still, not from the match it went around to.
    expect(await type("f")).toBe(900);
  });

  it("stays the same line while letters come and go", async () => {
    await open(textWith());
    await scrollTo(450 * ROW);
    await openFind();
    expect(await type("f")).toBe(500);
    expect(await type("fo")).toBe(600);
    expect(await type("foo")).toBe(600);
    // No match moves nothing, and the line isn't forgotten.
    expect(await type("foox")).toBeNull();
    expect(await type("foo")).toBe(600);
    expect(await type("f")).toBe(500);
    expect(await type("fo")).toBe(600);
    expect(await type("")).toBeNull();
    expect(await type("f")).toBe(500);
  });

  it("stays the same line for a letter typed ahead of the scroll", async () => {
    await open(textWith());
    await scrollTo(450 * ROW);
    await openFind();
    // Nothing passes between the two, so the row of the first match isn't drawn yet.
    fireEvent.change(field(), { target: { value: "fo" } });
    expect(await type("f")).toBe(500);
  });

  it("is the match a step went to", async () => {
    await open(textWith());
    await openFind();
    expect(await type("fo")).toBe(200);
    expect(await press("Enter")).toBe(400);
    expect(await type("f")).toBe(400);
    expect(await press("Enter", { shiftKey: true })).toBe(300);
    expect(await type("fo")).toBe(400);
    expect(await type("f")).toBe(300);
  });

  it("is the very match a step went to, on a line with more of them", async () => {
    await open(textWith());
    await scrollTo(590 * ROW);
    await openFind();
    await type("fo");
    expect(counted()).toBe("3 of 6");
    await press("Enter");
    expect(counted()).toBe("4 of 6");
    await type("foo");
    expect(counted()).toBe("3 of 4");
  });

  it("is a step's match also when it is the only one", async () => {
    await open(textWith({ 750: "fz" }));
    await openFind();
    expect(await type("fz")).toBe(750);
    expect(await press("Enter")).toBe(750);
    expect(await type("f")).toBe(750);
  });

  it("is what is in view once the match was scrolled away", async () => {
    await open(textWith());
    await openFind();
    expect(await type("fo")).toBe(200);
    // Still in view, so it is still the top of the file.
    await scrollTo(195 * ROW);
    expect(await type("f")).toBe(100);
    await scrollTo(650 * ROW);
    expect(await type("fo")).toBe(800);
    expect(await type("f")).toBe(700);
  });

  it("is the line the reader went to", async () => {
    await open(textWith({ 740: "f", 760: "f", 765: "f" }));
    await openFind();
    expect(await type("f")).toBe(100);
    await goTo("750");
    // Not line 740, in view above it.
    expect(await type("f ")).toBeNull();
    expect(await type("f")).toBe(760);
    // One in view already: nothing scrolls, and the match stays in view too.
    await goTo("762");
    expect(await matchCase()).toBe(765);
    // The same line twice, with a step in between.
    await goTo("750");
    expect(await matchCase()).toBe(760);
    expect(await press("Enter", {}, field())).toBe(765);
    await goTo("750");
    expect(await matchCase()).toBe(760);
  });

  it("is a line marked in the text, until the reader steps on", async () => {
    await open(textWith({ 740: "f", 760: "f", 765: "f" }));
    await scrollTo(735 * ROW);
    clickLine(750);
    await openFind();
    expect(await type("f")).toBe(760);
    expect(await press("Enter")).toBe(765);
    // The mark is in view still, and the reader is past it.
    expect(await matchCase()).toBe(765);
    clickLine(755);
    expect(await matchCase()).toBe(760);
    expect(await press("Enter", {}, field())).toBe(765);
    // Taking a mark away goes nowhere.
    clickLine(755);
    expect(await matchCase()).toBe(765);
  });

  it("stays the marked line while the match it led to is in view", async () => {
    await open(textWith({ 740: "f", 760: "f" }));
    await scrollTo(735 * ROW);
    clickLine(750);
    await openFind();
    expect(await type("fo")).toBe(800);
    expect(await type("f")).toBe(760);
  });

  it("is the top of the view once the marked line is out of it", async () => {
    await open(textWith({ 740: "f", 760: "f" }));
    await scrollTo(735 * ROW);
    clickLine(750);
    await scrollTo(850 * ROW);
    await openFind();
    expect(await type("f")).toBe(900);
  });

  it("is the marked line backward too", async () => {
    await open(textWith({ 740: "f", 760: "f" }));
    await openFind();
    await type("f");
    await press("Escape");
    await goTo("750");
    expect(await press("F3", { shiftKey: true })).toBe(740);
  });

  it("is what is in view once the match itself is out of it, in a row that isn't", async () => {
    tall.set(199, 1_000);
    await open(textWith());
    await openFind();
    expect(await type("fo")).toBe(200);
    await scrollTo(199 * ROW + 300);
    // Its row fills the view either way.
    boxOfMatch(EDGE + 200);
    expect(await type("f")).toBe(100);
    await type("fo");
    await scrollTo(199 * ROW + 300);
    boxOfMatch(EDGE - 60);
    expect(await type("f")).toBe(200);
  });

  it("is what is in view when a search without a match came after that", async () => {
    tall.set(199, 1_000);
    await open(textWith());
    await openFind();
    expect(await type("fo")).toBe(200);
    await scrollTo(199 * ROW + 300);
    boxOfMatch(EDGE - 60);
    expect(await type("fox")).toBeNull();
    expect(await type("f")).toBe(200);
  });

  it("is what is in view after the file changed, whose re-count is no step", async () => {
    await open(textWith({ 590: "f" }));
    await scrollTo(450 * ROW);
    await openFind();
    expect(await type("fo")).toBe(600);
    await scrollTo(580 * ROW);
    await reads(numbered(300, "new") + textWith({ 590: "f" }));
    await settle();
    // The same match, 300 lines further down.
    expect(counted()).toBe("3 of 6");
    expect(await type("f")).toBe(890);
  });

  const changed: [
    string,
    steps: number,
    (lines: string[]) => string[],
    line: number | null,
    count: string,
  ][] = [
    ["another one above", 2, (all) => ["fo", ...all], 601, "4 of 7"],
    ["the second on its line", 3, (all) => ["fo", ...all], 601, "5 of 7"],
    ["other lines above", 2, (all) => ["y", "y", ...all], 602, "3 of 6"],
    ["one fewer above", 2, (all) => all.with(199, "y"), 600, "2 of 5"],
    ["its line edited", 2, (all) => all.with(599, "y foo foo"), 600, "3 of 6"],
    ["one more below", 2, (all) => all.with(899, "fo"), 600, "3 of 7"],
    // The one before it, out of view: nothing scrolls, and Next is the nearest below.
    ["its line without it", 3, (all) => all.with(599, "y"), null, "2 of 4"],
    ["none from there on", 2, (all) => all.slice(0, 599), null, "2 of 2"],
  ];
  it.each(changed)(
    "stays on its match when the file changes: %s",
    async (_, steps, change, line, count) => {
      const lines = textWith().split("\n");
      await open(lines.join("\n"));
      await openFind();
      await type("fo");
      for (let i = 0; i < steps; i++) await press("Enter");
      expect(counted()).toBe(`${steps + 1} of 6`);
      const top = box().scrollTop;
      await reads(change(lines).join("\n"));
      expect(await now()).toBe(line);
      expect(counted()).toBe(count);
      if (line === 600) expect(box().scrollTop).toBe(top);
      await press("Enter");
      const [was, of, all] = count.split(" ");
      const next = (Number(was) % Number(all)) + 1;
      expect(counted()).toBe(`${next} ${of} ${all}`);
    },
  );

  const five = ["a", "hit 1", "hit 2", "b", "hit 3", "hit 4"];
  const six = ["hit 1", "x", "hit 2", "y", "hit 3", "hit 4"];
  const three = ["a", "hit 1", "b"];
  it.each([
    ["alone", five, 3, five.toSpliced(4, 1), "2 of 3", "3 of 3"],
    [
      "with a line added below the next",
      ["hit A", "hit B", "hit C", "hit D"],
      2,
      ["hit A", "hit C", "x", "hit D"],
      "1 of 3",
      "2 of 3",
    ],
    [
      "with the next one",
      ["hit A", "hit B", "hit C", "hit D", "hit E"],
      3,
      ["hit A", "hit B", "hit E"],
      "2 of 3",
      "3 of 3",
    ],
    ["with the one above", five, 3, five.toSpliced(3, 2), "2 of 3", "3 of 3"],
    // None is left below, so Next goes around.
    ["with the one below", five, 3, five.toSpliced(4, 2), "2 of 2", "1 of 2"],
    ["the last one", six, 4, six.slice(0, 5), "3 of 3", "1 of 3"],
    [
      "the last one, under a line with two",
      ["hit 1", "hit hit", "hit 2"],
      4,
      ["hit 1", "hit hit"],
      "3 of 3",
      "1 of 3",
    ],
    ["the last two", six, 4, six.slice(0, 4), "2 of 2", "1 of 2"],
    // None is above, so the first one left has to do.
    ["the first one", six, 1, six.slice(1), "1 of 3", "2 of 3"],
    [
      "one in the middle",
      [...three, ...six],
      3,
      [...three, ...six].toSpliced(5, 1),
      "2 of 4",
      "3 of 4",
    ],
    [
      "one replaced by two",
      [...three, ...six],
      3,
      [...three, ...six].toSpliced(5, 1, "new", "hit new"),
      "2 of 5",
      "3 of 5",
    ],
  ])(
    "goes on to the nearest match below once its line went: %s",
    async (_, before, nth, after, count, next) => {
      await open(`${before.join("\n")}\n`);
      await openFind();
      await type("hit");
      for (let i = 1; i < nth; i++) await press("Enter");
      expect(counted()?.startsWith(`${nth} of `)).toBe(true);
      await reads(`${after.join("\n")}\n`);
      await settle();
      expect(counted()).toBe(count);
      await press("Enter");
      expect(counted()).toBe(next);
    },
  );

  const moving = ["hit A", "hit B", "hit C", "hit D", "hit E", "hit F"];
  it.each([
    [
      "moved with the next one",
      moving,
      [...moving.toSpliced(1, 2), "hit B", "hit C"],
      "5 of 6",
    ],
    ["moved alone", moving, [...moving.toSpliced(1, 1), "hit B"], "6 of 6"],
    [
      "indented, as another is already",
      ["hit 1", "hit();", "b", "  hit();", "hit 2"],
      ["hit 1", "  hit();", "b", "  hit();", "hit 2"],
      "2 of 4",
    ],
  ])("stays on its line, %s", async (_, before, after, count) => {
    await open(`${before.join("\n")}\n`);
    await openFind();
    await type("hit");
    await press("Enter");
    expect(counted()?.startsWith("2 of ")).toBe(true);
    await reads(`${after.join("\n")}\n`);
    await settle();
    expect(counted()).toBe(count);
  });

  it("is what is in view when find opens again", async () => {
    await open(textWith());
    await scrollTo(590 * ROW);
    await openFind();
    await type("fo");
    await press("Enter");
    expect(counted()).toBe("4 of 6");
    await press("Escape");
    // Not the match it closed on, though that one is in view.
    expect(await openFind()).toBe(600);
    expect(counted()).toBe("3 of 6");
    await press("Escape");
    await scrollTo(650 * ROW);
    expect(await openFind()).toBe(800);
  });

  it("goes backward from there when find opens on Shift+F3", async () => {
    await open(textWith());
    await openFind();
    await type("f");
    await press("Escape");
    await scrollTo(650 * ROW);
    expect(await press("F3", { shiftKey: true })).toBe(600);
    await press("Escape");
    await scrollTo(0);
    expect(await press("F3", { shiftKey: true })).toBe(1_000);
  });

  it("is the match a backward opening went to", async () => {
    await open(textWith());
    await openFind();
    await type("f");
    await press("Escape");
    await scrollTo(650 * ROW);
    expect(await press("F3", { shiftKey: true })).toBe(600);
    expect(counted()).toBe("7 of 11");
    expect(await matchCase()).toBe(600);
    expect(counted()).toBe("7 of 11");
    expect(await type("fo")).toBe(600);
    expect(counted()).toBe("4 of 6");
    // Not on that line: the next one down from it, though the view began at 651.
    expect(await type("x 6")).toBe(601);
  });
});

describe("a file that changed", () => {
  const settle = async () => {
    await act(() => new Promise((r) => setTimeout(r, 120)));
  };
  const top = () => {
    const first = drawn().find(
      (el) => el.getBoundingClientRect().bottom > EDGE + 1,
    );
    return [
      first?.querySelector("[data-line-text]")?.textContent,
      EDGE - (first?.getBoundingClientRect().top ?? 0),
    ];
  };

  it("keeps the line the reader is on, however far it moved", async () => {
    await open(numbered(1_000));
    await scrollTo(300 * ROW + 7);
    expect(top()).toEqual(["line 301", 7]);
    await reads(numbered(200, "new") + numbered(1_000));
    await settle();
    expect(top()).toEqual(["line 301", 7]);
    expect(box().scrollTop).toBe(500 * ROW + 7);
    // More text below, and less above.
    await reads(numbered(200, "new") + numbered(1_200));
    await settle();
    expect(box().scrollTop).toBe(500 * ROW + 7);
    await reads(numbered(1_200));
    await settle();
    expect(top()).toEqual(["line 301", 7]);
  });

  it("keeps it over lines that wrap", async () => {
    for (let i = 0; i < 1_300; i++) if (i % 7 === 2) tall.set(i, 54);
    await open(numbered(1_000));
    await scrollTo(6_007);
    await settle();
    // Onto the line above one that wraps, where a row just below the edge is measured first.
    while (Number(String(top()[0]).slice(5)) % 7 !== 2)
      await scrollTo(box().scrollTop + ROW);
    await settle();
    const was = top();
    await reads(numbered(210, "new") + numbered(1_000));
    await settle();
    expect(top()).toEqual(was);
  });

  it.each([
    [204, "a blank line"],
    [206, "a line that changed too"],
  ])("keeps line %i, %s, between two edits", async (index) => {
    const lines = Array.from({ length: 400 }, (_, i) =>
      i % 10 === 4 ? "" : `line ${i + 1}`,
    );
    await open(`${lines.join("\n")}\n`);
    await scrollTo(index * ROW);
    const next = [...lines];
    if (index === 206) next[index] += " x";
    next[395] = "edited";
    next.splice(3, 0, "added");
    await reads(`${next.join("\n")}\n`);
    await settle();
    expect(box().scrollTop).toBe((index + 1) * ROW);
  });

  it("keeps the place while a field has the focus", async () => {
    await open(numbered(1_000));
    await scrollTo(300 * ROW);
    act(() => screen.getByRole("textbox", { name: "Go to line" }).focus());
    await reads(`added\n${numbered(1_000)}`);
    await settle();
    expect(box().scrollTop).toBe(301 * ROW);
  });

  it("leaves a number that is being typed", async () => {
    await open(numbered(1_000));
    const field = screen.getByRole("textbox", { name: "Go to line" });
    fireEvent.change(field, { target: { value: "45" } });
    await reads(numbered(1_001));
    expect(field).toHaveValue("45");
    expect(screen.queryByText(/^The file changed/)).toBeNull();
  });

  it("stays at the top when the reader is there", async () => {
    await open(numbered(1_000));
    await reads(numbered(200, "new") + numbered(1_000));
    await settle();
    expect(box().scrollTop).toBe(0);
  });

  it("drops the mark with a word about it, and does nothing for the same text", async () => {
    await open(numbered(1_000));
    fireEvent.click(screen.getByRole("button", { name: "Line 12" }));
    const field = screen.getByRole("textbox", { name: "Go to line" });
    expect(field).toHaveValue("12");
    const lists = world.lists.at(-1)?.getItemKey;
    await reads(numbered(1_000));
    expect(
      screen.getByRole("button", { name: "Line 12, marked" }),
    ).toBeInTheDocument();
    expect(world.lists.at(-1)?.getItemKey).toBe(lists);
    const edited = numbered(1_000).replace("line 12\n", "line twelve\n");
    await reads(edited);
    expect(screen.queryByRole("button", { name: /marked/ })).toBeNull();
    expect(field).toHaveValue("");
    const note = "The file changed, so the mark on line 12 is gone.";
    expect(screen.getAllByText(note)).toHaveLength(2);
    // A new mark ends it, by the mouse and by the field.
    fireEvent.click(screen.getByRole("button", { name: "Line 3" }));
    expect(screen.queryByText(note)).toBeNull();
    // A number typed since stays.
    fireEvent.change(field, { target: { value: "4" } });
    await reads(edited.replace("line 3\n", "line three\n"));
    expect(field).toHaveValue("4");
    const again = "The file changed, so the mark on line 3 is gone.";
    expect(screen.getAllByText(again)).toHaveLength(2);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.queryByText(again)).toBeNull();
  });

  it("keeps the mark on its line without a word", async () => {
    await open(numbered(100));
    fireEvent.click(screen.getByRole("button", { name: "Line 12" }));
    const field = screen.getByRole("textbox", { name: "Go to line" });
    await reads(numbered(101));
    screen.getByRole("button", { name: "Line 12, marked" });
    expect(field).toHaveValue("12");
    await reads(`added\n${numbered(101)}`);
    screen.getByRole("button", { name: "Line 13, marked" });
    expect(screen.getAllByRole("button", { name: /marked/ })).toHaveLength(1);
    expect(field).toHaveValue("13");
    expect(said()).toBe("Line 12");
    expect(screen.queryByText(/^The file changed/)).toBeNull();
  });

  it("leaves the field to what was typed, whatever the mark's number becomes", async () => {
    await open("aa\nbb\ncc\n");
    fireEvent.click(screen.getByRole("button", { name: "Line 2" }));
    const field = screen.getByRole("textbox", { name: "Go to line" });
    fireEvent.change(field, { target: { value: "3" } });
    await reads("new\naa\nbb\ncc\n");
    screen.getByRole("button", { name: "Line 3, marked" });
    await reads("newer\nnew\naa\nbb\ncc\n");
    screen.getByRole("button", { name: "Line 4, marked" });
    expect(field).toHaveValue("3");
    fireEvent.change(field, { target: { value: "" } });
    await reads("newest\nnewer\nnew\naa\nbb\ncc\n");
    screen.getByRole("button", { name: "Line 5, marked" });
    expect(field).toHaveValue("");
    // The mark's own number is back once the mark is set.
    fireEvent.click(screen.getByRole("button", { name: "Line 6" }));
    expect(field).toHaveValue("6");
  });

  it("takes a selection out of view along with its lines", async () => {
    await open(numbered(1_000));
    await select(at(5, 2), at(9, 3));
    await scrollTo(600 * ROW);
    const was = copied();
    await reads(numbered(200, "new") + numbered(1_000));
    expect(ends()).toEqual([
      [205, 2],
      [209, 3],
    ]);
    expect(copied()).toBe(was);
  });

  it("removes a selection whose lines aren't there any more", async () => {
    await open(numbered(1_000));
    await scrollTo(890 * ROW);
    await select(at(900, 0), at(901, 2));
    await reads(numbered(10));
    expect(document.getSelection()?.rangeCount).toBe(0);
    expect(copied()).toBeNull();
    expect(drawnLines()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  describe("whose ends", () => {
    const extend = async (key: string) => {
      fireEvent.keyDown(box(), { key, shiftKey: true });
      await act(async () => undefined);
    };
    const expectGone = () => {
      expect(document.getSelection()?.rangeCount).toBe(0);
      expect(copied()).toBeNull();
    };

    it.each([
      ["down", "Line 1", "ArrowDown"],
      ["up", "Line 3", "ArrowUp"],
    ])("traded places goes, selected by keys %s", async (_, from, key) => {
      await open("aa\nbb\ncc\nzz\n");
      fireEvent.click(screen.getByRole("button", { name: from }));
      for (let i = 0; i < 3; i++) await extend(key);
      expect(copied()).toBe("aa\nbb\ncc");
      await reads("bb\ncc\naa\nzz\n");
      expect(document.getSelection()?.rangeCount).toBe(0);
      expect(copied()).toBeNull();
      // The next press starts anew, at the mark, which went along with its line.
      await extend("ArrowDown");
      expect(copied()).toBe(from === "Line 1" ? "aa" : "cc");
    });

    it.each([
      ["down", [1, 6], [2, 5]],
      ["up", [2, 5], [1, 6]],
    ] as const)(
      "traded places goes, dragged %s",
      async (_, [fromLine, fromColumn], [toLine, toColumn]) => {
        await open("hello one\nworld two\n");
        await select(at(fromLine, fromColumn), at(toLine, toColumn));
        expect(copied()).toBe("one\nworld");
        await reads("world two\nhello one\n");
        expect(document.getSelection()?.rangeCount).toBe(0);
        expect(copied()).toBeNull();
      },
    );

    it("moved as one stays, and a caret stays a caret", async () => {
      await open("hello one\nworld two\nzz\n");
      await select(at(1, 6), at(2, 5));
      await reads("new\nnewer\nhello one\nworld two\nzz\n");
      expect(copied()).toBe("one\nworld");
      expect(ends()).toEqual([
        [3, 6],
        [4, 5],
      ]);
      await select(at(4, 5), at(3, 6));
      await reads("hello one\nworld two\nzz\n");
      expect(copied()).toBe("one\nworld");
      expect(ends()).toEqual([
        [2, 5],
        [1, 6],
      ]);
      await select(at(1, 6), at(1, 6));
      await reads("world two\nhello one\nzz\n");
      expect(ends()).toEqual([
        [2, 6],
        [2, 6],
      ]);
      expect(copied()).toBeNull();
    });

    // The columns keep the two places in order on that one line, and it is the file's only line:
    // with another after it, the last end isn't found at all.
    it.each([
      ["down", [1, 1], [3, 3]],
      ["up", [3, 3], [1, 1]],
    ] as const)("came to one line goes, dragged %s", async (_, from, to) => {
      await open("same\nmiddle\nsame\n");
      await select(at(from[0], from[1]), at(to[0], to[1]));
      expect(copied()).toBe("ame\nmiddle\nsam");
      await reads("same\n");
      expectGone();
    });

    it.each([
      ["down", "Line 1", "ArrowDown"],
      ["up", "Line 3", "ArrowUp"],
    ])("came to one line goes, selected by keys %s", async (_, from, key) => {
      await open("same\nmiddle\nsame\n");
      fireEvent.click(screen.getByRole("button", { name: from }));
      for (let i = 0; i < 3; i++) await extend(key);
      expect(copied()).toBe("same\nmiddle\nsame");
      await reads("same\n");
      expectGone();
    });

    it("got a line between them goes, dragged", async () => {
      await open("hello one\nworld two\nzz\n");
      await select(at(1, 6), at(2, 5));
      expect(copied()).toBe("one\nworld");
      await reads("hello one\nnew\nworld two\nzz\n");
      expectGone();
    });

    it("got a line between them goes, selected by keys", async () => {
      await open("aa\nbb\ncc\n");
      fireEvent.click(screen.getByRole("button", { name: "Line 1" }));
      for (let i = 0; i < 2; i++) await extend("ArrowDown");
      expect(copied()).toBe("aa\nbb");
      await reads("aa\nnew\nbb\ncc\n");
      expectGone();
      await extend("ArrowDown");
      expect(copied()).toBe("aa");
    });

    it("are in a log that grows stays", async () => {
      await open(numbered(20));
      await select(at(18, 1), at(20, 2));
      expect(copied()).toBe("ine 18\nline 19\nli");
      await reads(`${numbered(20)}more\nand more\n`);
      expect(copied()).toBe("ine 18\nline 19\nli");
      expect(ends()).toEqual([
        [18, 1],
        [20, 2],
      ]);
    });

    describe.each([
      ["LF", "\n"],
      ["CRLF", "\r\n"],
    ])("are at the file's own, with %s", (_, br) => {
      const textOf = (...lines: string[]) =>
        lines.map((line) => line + br).join("");
      const two = textOf("aa", "bb");
      const three = textOf("aa", "bb", "cc");

      it.each([
        ["by pointer, once the last line went", false, three, two],
        ["by keys, once the last line went", true, three, two],
        ["by pointer, once a line was added", false, two, three],
        ["by keys, once a line was added", true, two, three],
      ])("copies the same lines %s", async (_, byKeys, before, after) => {
        await open(before);
        if (byKeys) {
          fireEvent.click(screen.getByRole("button", { name: "Line 1" }));
          for (let i = 0; i < 2; i++) await extend("ArrowDown");
        } else await select(at(1, 0), at(2, 2));
        const first = copied();
        await reads(after);
        expect([first, copied()]).toEqual([`aa${br}bb`, `aa${br}bb`]);
      });

      it.each([
        ["the last line went", three, two],
        ["a line was added", two, three],
      ])("copies the new file after Ctrl+A, once %s", async (_, was, now) => {
        await open(was);
        await userEvent.keyboard("{Control>}a{/Control}");
        expect(copied()).toBe(was);
        await reads(now);
        expect(copied()).toBe(now);
      });
    });

    it("have a nearer twin stays with its own lines", async () => {
      await open("}\n\n#[test]\nfn b() {\n  b\n}\n");
      await select(at(3, 0), at(4, 8));
      expect(copied()).toBe("#[test]\nfn b() {");
      await reads(
        "}\n\n#[test]\nfn a() {\n  a\n}\n\n#[test]\nfn b() {\n  b\n}\n",
      );
      expect(copied()).toBe("#[test]\nfn b() {");
      expect(ends()).toEqual([
        [8, 0],
        [9, 8],
      ]);
    });

    describe("still wait for their rows", () => {
      /** Line 1 selected and out of view, then a press that wants line 2 as well: one commit draws
       *  line 2 and what `change` brings. */
      const pressWith = async (change: () => void) => {
        await open(numbered(1_000));
        fireEvent.click(screen.getByRole("button", { name: "Line 1" }));
        await extend("ArrowDown");
        expect(copied()).toBe("line 1");
        await scrollTo(600 * ROW);
        expect(drawnLines()).not.toContain(2);
        await act(async () => {
          change();
          publish();
          fireEvent.keyDown(box(), { key: "ArrowDown", shiftKey: true });
        });
      };
      const text = (next: string) => () => {
        world.view = answered(textView(next));
      };

      it("stays with its lines where the new text has them", async () => {
        await pressWith(text(`added\n${numbered(1_000)}`));
        expect(copied()).toBe("line 1\nline 2");
        expect(ends()).toEqual([
          [2, 0],
          [3, 6],
        ]);
      });

      it("goes where the new text has other lines", async () => {
        await pressWith(text(numbered(1_000, "new")));
        expect(drawn().at(-1)).toHaveTextContent(/^new /);
        expectGone();
      });

      it("stays when it is new colors that come", async () => {
        await pressWith(() => {
          world.runLength = 2;
        });
        expect(cell(1).querySelectorAll("span")).toHaveLength(3);
        expect(copied()).toBe("line 1\nline 2");
      });
    });

    it.each([
      ["a line put right after it", "one\ntwo\nput\nthree\n"],
      ["the line after it changed", "one\ntwo\nTHREE\n"],
    ])("are a triple click's stays, %s", async (_, next) => {
      await open("one\ntwo\nthree\n");
      await select(at(2, 0), at(3, 0));
      expect(copied()).toBe("two\n");
      await reads(next);
      expect(copied()).toBe("two\n");
      expect(ends()).toEqual([
        [2, 0],
        [3, 0],
      ]);
    });

    it("have nearer twins both stays with its own lines", async () => {
      await open("head\n{\nreturn value;\n}\ntail\n");
      await select(at(2, 0), at(4, 1));
      expect(copied()).toBe("{\nreturn value;\n}");
      await reads("head\n{\nbefore\n{\nreturn value;\n}\nafter\n}\ntail\n");
      expect(copied()).toBe("{\nreturn value;\n}");
      expect(ends()).toEqual([
        [4, 0],
        [6, 1],
      ]);
    });

    it("are in the second of two blocks alike stays there", async () => {
      await open("head\n}\n}\nmid\n}\n}\ntail\n");
      await select(at(5, 0), at(6, 1));
      expect(copied()).toBe("}\n}");
      await reads("head\nmid\n}\n}\ntail\n");
      expect(copied()).toBe("}\n}");
      expect(ends()).toEqual([
        [3, 0],
        [4, 1],
      ]);
    });
  });
});

describe("go to line", () => {
  const field = () =>
    screen.getByRole<HTMLInputElement>("textbox", { name: "Go to line" });
  const go = async (typed: string, init: KeyboardEventInit = {}) => {
    act(() => field().focus());
    fireEvent.change(field(), { target: { value: typed } });
    fireEvent.keyDown(field(), { key: "Enter", ...init });
    await act(() => new Promise((r) => setTimeout(r, 120)));
  };

  it("marks the line, brings it into view and hands over the focus", async () => {
    await open(numbered(1_000));
    await go("700");
    const number = screen.getByRole("button", { name: "Line 700, marked" });
    expect(number).toHaveAttribute("data-number", "→ 700");
    // The tint is under the number alone: code on it has too little contrast.
    expect(number).toHaveClass("bg-accent");
    expect(row(700).className).not.toMatch(/bg-accent/);
    expect(row(700).className).toMatch(/shadow-.inset_0_1px/);
    expect(row(701).className).not.toMatch(/shadow-/);
    expect(document.activeElement).toBe(box());
    expect(box().scrollTop).toBeGreaterThan(670 * ROW);
    expect(said()).toBe("Line 700");
    // One in view stays where it is.
    const was = box().scrollTop;
    await go("701");
    expect(box().scrollTop).toBe(was);
  });

  it("holds the number to the file, and does nothing without one", async () => {
    await open(numbered(1_000));
    await go("5000");
    expect(field()).toHaveValue("1000");
    await go("0");
    expect(field()).toHaveValue("1");
    await go("");
    expect(document.activeElement).toBe(field());
    await go("a1b2");
    expect(field()).toHaveValue("12");
    await go("30", { repeat: true });
    expect(
      screen.getByRole("button", { name: "Line 12, marked" }),
    ).toBeInTheDocument();
  });

  it("takes the mark away from an emptied field", async () => {
    await open(numbered(100));
    await go("8");
    await go("");
    expect(screen.queryByRole("button", { name: /marked/ })).toBeNull();
    expect(document.activeElement).toBe(field());
    expect(said()).toBe("Mark removed.");
    // Nothing to take away: nothing to say.
    const words = screen.getByText("Mark removed.");
    await go("");
    expect(words).toBeInTheDocument();
  });

  it("says what a press on a number did", async () => {
    await open(numbered(100));
    fireEvent.click(screen.getByRole("button", { name: "Line 9" }));
    expect(said()).toBe("Line 9");
    fireEvent.click(screen.getByRole("button", { name: "Line 9, marked" }));
    expect(said()).toBe("Mark removed.");
  });

  it("shows the number of a line marked in the text", async () => {
    await open(numbered(100));
    fireEvent.click(screen.getByRole("button", { name: "Line 8" }));
    expect(field()).toHaveValue("8");
    fireEvent.click(screen.getByRole("button", { name: "Line 8, marked" }));
    expect(field()).toHaveValue("");
  });
});
