import { focusManager } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Prompt } from "@/features/agent/contract";
import { CommentEditor } from "@/features/agent/panel/CommentEditor";
import { versionOf } from "@/features/agent/panel/comments";
import {
  openEditor,
  panelSession,
  patchEditor,
} from "@/features/agent/panel/store";
import { useAgentStore } from "@/features/agent/store";
import { send } from "@/features/agent/store/actions";
import type { DraftComment } from "@/features/agent/store/types";
import { useConfirm } from "@/lib/stores/confirm";
import { stubCanvas } from "./canvas-stub";
import { git, paneWidth } from "./fixtures/agent/panel-fakes";
import {
  answerFiles,
  diffOf,
  diffRows,
  drafted,
  draw,
  fileRow,
  LINES,
  loadDiff,
  openFile,
  PATH,
  pickScope,
  put,
  putComments,
  putTurns,
  resetPanel,
  settle,
  show,
  shownScope,
  TEXT,
} from "./fixtures/agent/panel-harness";
import {
  BASE,
  file,
  HEAD,
  lineComment,
  NO_CHANGES,
  oid,
  patch,
  runningTurn,
  saved,
  session,
  status,
  turn,
} from "./fixtures/agent/panel-sessions";

vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  ...(await import("./fixtures/agent/panel-fakes")).git,
}));
const sendToSession = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/features/agent/api", async (original) => ({
  ...(await original<typeof import("@/features/agent/api")>()),
  sendToSession,
}));
vi.mock(
  "@/lib/use-container-width",
  async () => (await import("./fixtures/agent/panel-fakes")).containerWidthMock,
);

const [A, C] = [oid("a"), oid("c")];
const T1 = turn("t1", { checkpoint: saved("commit", A, BASE) });
const T2 = turn("t2", { checkpoint: saved("commit", C, A) });
const LIVE = runningTurn("t2", { before: A });
const TAX = "src/tax.ts";
const TAX_TEXT = patch(TAX, ["-old", "+new line"]);

// The picking cases type through a whole diff, some seconds on a busy machine.
vi.setConfig({ testTimeout: 20_000 });
beforeAll(async () => {
  stubCanvas();
  await loadDiff();
}, 60_000);
beforeEach(() => {
  resetPanel();
  answerFiles([file(PATH), file(TAX)]);
});
afterEach(cleanup);

const box = () =>
  document.querySelector<HTMLElement>(`[data-panel-diff="${PATH}"]`);
/** The number cell of a line, in either layout. */
function gutter(side: "old" | "new", line: number): HTMLElement {
  const cell = box()
    ?.querySelector(
      `[data-line-${side}-num="${line}"], td[data-side="${side}"] [data-line-num="${line}"]`,
    )
    ?.closest("td");
  if (!cell) throw new Error(`no ${side} line ${line}`);
  return cell as HTMLElement;
}
function plus(side: "old" | "new", line: number) {
  const cell = gutter(side, line);
  fireEvent.mouseOver(cell);
  const button = cell.querySelector(".diff-add-widget");
  if (button) fireEvent.mouseDown(button);
  return button !== null;
}
function drag(from: number, to: number) {
  fireEvent.mouseDown(gutter("new", from));
  fireEvent.mouseOver(gutter("new", to));
  fireEvent.mouseUp(document);
}
const editors = () => screen.queryAllByRole("textbox", { name: /^Comment on/ });
const editor = async () => {
  await waitFor(() => expect(editors()).toHaveLength(1));
  await settle();
  return editors()[0] as HTMLTextAreaElement;
};
const cards = () => screen.queryAllByRole("article", { name: /^Your comment/ });
/** A comment that was written on a text of the open file. */
const on = (
  text: string,
  line: number,
  excerpt: string,
  { side = "new", ...change }: Partial<DraftComment> = {},
) =>
  lineComment(PATH, line, excerpt, {
    side,
    version: versionOf(text, side === "old" ? "old" : "new"),
    ...change,
  });
const inDiff = (el: Element) => box()?.contains(el) ?? false;
/** Above the file, as written on a text that isn't shown. */
async function expectListed(line: string, quote: string) {
  const group = await screen.findByRole(
    "region",
    { name: "Written on another version" },
    { timeout: 4000 },
  );
  expect(within(group).getByText(line)).toBeInTheDocument();
  expect(group).toHaveTextContent(quote);
  expect(cards().filter(inDiff)).toHaveLength(0);
}
const picker = () => screen.getByRole("spinbutton");
const linesButton = () =>
  screen.getByRole("button", { name: "Comment on a line" });

async function openAt(line: number, user: UserEvent, text: string) {
  plus("new", line);
  await user.type(await editor(), text);
}
const add = (user: UserEvent) =>
  user.click(screen.getByRole("button", { name: "Add comment" }));

/** The draft's comments without their words and their text's name. */
const picked = () =>
  drafted("s").map(({ text: _, version: __, ...rest }) => rest);

describe.each(["unified", "split"] as const)(
  "picking lines, %s",
  (diffViewMode) => {
    beforeEach(() => {
      resetPanel({ diffViewMode });
      answerFiles([file(PATH), file(TAX)]);
      paneWidth.set(null);
      put(session("s", [T1]));
    });
    const at = (line: number, excerpt: string, more = {}) => ({
      path: PATH,
      side: "new",
      line,
      excerpt,
      ...more,
    });

    it("gives the same comment by mouse and by keys", async () => {
      const { user } = draw("s");
      await diffRows();
      await openAt(2, user, "one");
      await add(user);
      await user.click(linesButton());
      // It starts at the first changed line.
      expect(picker()).toHaveFocus();
      expect(picker()).toHaveAttribute("aria-valuenow", "2");
      await user.keyboard("{Home}{ArrowDown}");
      if (diffViewMode === "unified") {
        expect(picker()).toHaveAttribute(
          "aria-valuetext",
          "Line 2, removed: return a - b;",
        );
        await user.keyboard("{ArrowDown}");
      }
      expect(picker()).toHaveAttribute(
        "aria-valuetext",
        "Line 2, added: const sum = a + b;",
      );
      await user.keyboard("{Enter}");
      await user.type(await editor(), "two");
      await add(user);
      const both = picked();
      expect(both[0]).toEqual(at(2, "  const sum = a + b;"));
      expect(both[1]).toEqual(both[0]);
      // Back on the picker, at the line it was left on.
      expect(picker()).toHaveFocus();
      expect(document.querySelector("[data-diff-line-widget]")).toBeNull();
    });

    it("gives the same range by dragging and with Shift", async () => {
      const { user } = draw("s");
      await diffRows();
      drag(2, 4);
      await openAt(4, user, "one");
      await add(user);
      await user.click(linesButton());
      await user.keyboard("{Home}{ArrowDown}");
      if (diffViewMode === "unified") await user.keyboard("{ArrowDown}");
      await user.keyboard("{Shift>}{ArrowDown}{ArrowDown}{/Shift}");
      expect(picker().getAttribute("aria-valuetext")).toBe("Lines 2 to 4: }");
      expect(
        box()?.querySelectorAll(".gd-line-selected").length,
      ).toBeGreaterThan(0);
      await user.keyboard("{Enter}");
      await user.type(await editor(), "two");
      await add(user);
      const both = picked();
      expect(both[0]).toEqual(
        at(2, "  const sum = a + b;\n  return sum;\n}", { endLine: 4 }),
      );
      expect(both[1]).toEqual(both[0]);
    });

    it("takes a removed line on the old side", async () => {
      const { user } = draw("s");
      await diffRows();
      plus("old", 2);
      await user.type(await editor(), "why?");
      await add(user);
      expect(picked()).toEqual([at(2, "  return a - b;", { side: "old" })]);
    });
  },
);

describe("the picker", () => {
  beforeEach(() => put(session("s", [T1])));

  it("stops at both ends, and leaves to its button", async () => {
    const { user } = draw("s");
    await diffRows();
    await user.click(linesButton());
    await user.keyboard("{Home}{ArrowUp}");
    expect(picker()).toHaveAttribute("aria-valuenow", "1");
    await user.keyboard("{End}{ArrowDown}{PageDown}");
    expect(picker()).toHaveAttribute("aria-valuenow", "5");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("spinbutton")).toBeNull();
    expect(linesButton()).toHaveFocus();
    expect(box()?.querySelector(".gd-line-selected")).toBeNull();
  });

  it("goes to the other side of a split row that has both", async () => {
    resetPanel({ diffViewMode: "split" });
    answerFiles([file(PATH)]);
    paneWidth.set(null);
    put(session("s", [T1]));
    const { user } = draw("s");
    await diffRows();
    await user.click(linesButton());
    await user.keyboard("{ArrowLeft}");
    expect(picker().getAttribute("aria-valuetext")).toBe(
      "Line 2, removed: return a - b;",
    );
    await user.keyboard("{ArrowRight}");
    expect(picker().getAttribute("aria-valuetext")).toBe(
      "Line 2, added: const sum = a + b;",
    );
  });

  it("walks the lines that are drawn, an expanded gap's included", async () => {
    const { user } = draw("s");
    await diffRows();
    // The patch has lines 1 to 5; the whole file has more, and the diff draws them.
    const last = gutter("new", 5).closest("tr");
    const extra = last?.cloneNode(true) as HTMLElement;
    for (const one of extra.querySelectorAll("[data-line-new-num]"))
      one.setAttribute("data-line-new-num", "6");
    for (const one of extra.querySelectorAll("[data-line-old-num]"))
      one.setAttribute("data-line-old-num", "5");
    last?.after(extra);
    await user.click(linesButton());
    await user.keyboard("{End}");
    expect(picker()).toHaveAttribute("aria-valuenow", "6");
    await user.keyboard("{Enter}");
    await user.type(await editor(), "And this?");
    await add(user);
    expect(picked()).toEqual([
      { path: PATH, side: "new", line: 6, excerpt: "export default total;" },
    ]);
    extra.remove();
  });
});

describe("a comment's file", () => {
  it.each([
    ["with a space", "with space/a b.ts", "\n"],
    ["with brackets", "app/[slug]/page.ts", "\n"],
    [
      "in right-to-left letters",
      `src/${String.fromCharCode(0x5e9, 0x5dc, 0x5d5, 0x5dd)}.ts`,
      "\n",
    ],
    ["with Windows line ends", "crlf.ts", "\r\n"],
    ["without a final newline", "open.ts", "none"],
  ])("%s", async (_, path, eol) => {
    const lines = [" one", "-two", "+second"];
    const cr = eol === "\r\n" ? "\r" : "";
    const text = patch(
      path,
      lines.map((line) => `${line}${cr}`),
    );
    const open = String.fromCharCode(92);
    git.gitRangeFileDiff.mockResolvedValue(
      diffOf(
        path,
        eol === "none" ? `${text}${open} No newline at end of file\n` : text,
      ),
    );
    answerFiles([file(path)]);
    put(session("s", [T1]));
    const { user } = draw("s");
    await diffRows(path);
    expect(openFile()).toBe(path);
    await user.click(linesButton());
    expect(picker()).toHaveAttribute(
      "aria-valuetext",
      expect.stringContaining("removed: two"),
    );
    await user.keyboard("{End}{Enter}");
    await user.type(await editor(), "Why?");
    await add(user);
    expect(picked()).toEqual([
      { path, side: "new", line: 2, excerpt: "second" },
    ]);
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(
      document.querySelector("[data-panel-diff]")?.contains(cards()[0]),
    ).toBe(true);
  });
});

describe("an open editor", () => {
  beforeEach(() => put(session("s", [T1, LIVE], { phase: "running" })));

  it("keeps the rows it is in while the file changes, then lets go", async () => {
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "Name it");
    const next = patch(PATH, [LINES[0], "+  // new here", ...LINES.slice(1)]);
    git.gitRangeFileDiff.mockClear().mockResolvedValue(diffOf(PATH, next));
    await waitFor(() => expect(git.gitRangeFileDiff).toHaveBeenCalled(), {
      timeout: 3000,
    });
    await settle(100);
    expect(await editor()).toHaveValue("Name it");
    expect(await editor()).toHaveFocus();
    expect(box()).not.toHaveTextContent("new here");
    await add(user);
    await waitFor(() => expect(box()).toHaveTextContent("new here"));
    await expectListed("Line 3", "return sum;");
    expect(picked()).toMatchObject([{ line: 3, excerpt: "  return sum;" }]);
  });

  it.each([
    [
      "another file and back",
      async (user: UserEvent) => {
        await user.click(fileRow(TAX) as HTMLElement);
        await settle(50);
        await user.click(fileRow(PATH) as HTMLElement);
      },
    ],
    [
      "another tab and back",
      async () => {
        await show({ tab: "subagents" });
        await show({ tab: "changes" });
      },
    ],
    [
      "another session and back",
      async () => {
        put(session("other", [T1]));
        await show({ id: "other" });
        await settle();
        await show({ id: "s" });
      },
    ],
    [
      "a closed panel",
      async () => {
        await show({ closed: true });
        await show({ closed: false });
      },
    ],
  ])("comes back with its text after %s", async (_, away) => {
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "Half a thou");
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    const outside = screen.getByRole("button", { name: "outside" });
    await away(user);
    outside.focus();
    await diffRows();
    expect(await editor()).toHaveValue("Half a thou");
    expect(outside).toHaveFocus();
    expect(panelSession("s").editors[0].caret).toBe(9);
  });

  it("goes when another scope is picked, and its words come back", async () => {
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "Half a thou");
    await pickScope(user, "Whole session");
    await waitFor(() => expect(editors()).toHaveLength(0));
    await user.click(screen.getByRole("button", { name: "1 comment" }));
    await user.click(await screen.findByRole("button", { name: /Half a/ }));
    await waitFor(() => expect(inDiff(editors()[0])).toBe(true));
    await waitFor(() => expect(editors()[0]).toHaveFocus());
    await user.keyboard("ght");
    expect(await editor()).toHaveValue("Half a thought");
  });

  it("asks before it drops what was typed", async () => {
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "text");
    await user.keyboard("{Escape}");
    expect(useConfirm.getState().request?.title).toBe("Discard this comment?");
    await user.click(
      await screen.findByRole("button", { name: "Keep editing" }),
    );
    expect(await editor()).toHaveValue("text");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(
      await screen.findByRole("button", { name: "Discard comment" }),
    );
    await waitFor(() => expect(editors()).toHaveLength(0));
    expect(drafted("s")).toEqual([]);
  });

  it("closes without asking when nothing was typed", async () => {
    const { user } = draw("s");
    await diffRows();
    plus("new", 3);
    await editor();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(editors()).toHaveLength(0));
    expect(useConfirm.getState().request).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("adds a new comment when the one it edits was sent", async () => {
    const sent = on(TEXT, 3, "return sum;");
    putComments("s", [sent]);
    const { user } = draw("s");
    await diffRows();
    await waitFor(() => expect(cards()).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: /^Edit the comment/ }));
    await user.type(await editor(), ", please");
    putComments("s", []);
    await settle();
    expect(await editor()).toHaveValue("About return sum;, please");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(drafted("s")).toEqual([
      { ...sent, text: "About return sum;, please" },
    ]);
  });

  it("adds nothing when an edit changed nothing", async () => {
    const comment = on(TEXT, 3, "return sum;");
    putComments("s", [comment]);
    const { user } = draw("s");
    await diffRows();
    const edit = { name: /^Edit the comment/ };
    await user.click(await screen.findByRole("button", edit));
    await editor();
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(drafted("s")).toEqual([comment]);
    await waitFor(() => expect(screen.getByRole("button", edit)).toHaveFocus());
    // Its message goes while the editor is open.
    await user.click(screen.getByRole("button", edit));
    await editor();
    putComments("s", []);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(drafted("s")).toEqual([]);
    await waitFor(() => expect(editors()).toHaveLength(0));
  });

  it("saves with the keyboard and lands on its card", async () => {
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "Do this");
    await user.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^Edit the comment/ }),
      ).toHaveFocus(),
    );
  });
});

describe("where comments show", () => {
  beforeEach(() => put(session("s", [T1, LIVE], { phase: "running" })));

  it("each once: on its line, or above the diff", async () => {
    putComments("s", [
      on(TEXT, 3, "return sum;"),
      on(TEXT, 2, "return a - b;", { side: "old" }),
      on(TEXT, 40, "far away"),
      lineComment(TAX, 1, "new line"),
    ]);
    draw("s");
    await diffRows();
    await waitFor(() => expect(cards()).toHaveLength(3));
    await settle(250);
    expect(cards()).toHaveLength(3);
    expect(cards().filter(inDiff)).toHaveLength(2);
    expect(screen.getByText("Not on a line shown here")).toBeInTheDocument();
    expect(screen.getByText("Line 40")).toBeInTheDocument();
  });

  it("past the line cap: above the diff, with what draws it", async () => {
    const many = Array.from({ length: 5000 }, (_, i) => `+row ${i + 1}`);
    const text = patch(PATH, many);
    git.gitRangeFileDiff.mockResolvedValue(diffOf(PATH, text));
    putComments("s", [on(text, 2, "row 2"), on(text, 4900, "row 4900")]);
    draw("s");
    await diffRows();
    await waitFor(() => expect(cards()).toHaveLength(2));
    expect(
      screen.getByText("Line 4900. Show full diff draws it"),
    ).toBeInTheDocument();
  });

  it("removes at once, and Undo puts it back in its place", async () => {
    const all = [on(TEXT, 2, "const sum = a + b;"), on(TEXT, 3, "return sum;")];
    putComments("s", all);
    const { user } = draw("s");
    await diffRows();
    await waitFor(() => expect(cards()).toHaveLength(2));
    const { toast } = await import("sonner");
    await user.click(
      screen.getByRole("button", { name: "Remove the comment on line 2" }),
    );
    expect(drafted("s")).toEqual([all[1]]);
    // The next card takes the focus.
    expect(
      screen.getByRole("button", { name: "Edit the comment on line 3" }),
    ).toHaveFocus();
    const history = toast.getHistory();
    const last = history.at(-1) as { action?: { onClick: (e: never) => void } };
    act(() => last.action?.onClick({} as never));
    expect(drafted("s")).toEqual(all);
  });
});

describe("after a comment was written", () => {
  const NEW = "src/basket.ts";
  const answer = (text: string, path = PATH) =>
    git.gitRangeFileDiff.mockResolvedValue(diffOf(path, text));
  const [head, ...rest] = LINES;
  const shown = () =>
    document.querySelector("main :not([inert]) > [data-panel-diff]");

  it("holds what was on screen, and stands only over that text", async () => {
    put(session("s", [T1, LIVE], { phase: "running" }));
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "Say why");
    await add(user);
    const [comment] = drafted("s");
    expect(comment).toMatchObject({
      path: PATH,
      side: "new",
      line: 3,
      excerpt: "  return sum;",
      text: "Say why",
    });

    /** `mark` is in the new text, or no longer in it. */
    const check = async (stands: boolean, mark: string, isIn = true) => {
      await waitFor(
        () => expect(shown()?.textContent?.includes(mark)).toBe(isIn),
        { timeout: 6000 },
      );
      if (stands)
        await waitFor(
          () => {
            const diff = cards()[0]?.closest("[data-panel-diff]");
            expect(diff).toHaveAttribute("data-panel-diff", openFile());
          },
          { timeout: 6000 },
        );
      else await expectListed("Line 3", "return sum;");
      await waitFor(() => expect(cards()).toHaveLength(1));
      expect(drafted("s")).toEqual([comment]);
    };
    await check(true, "return sum;");

    answer(patch(PATH, [head, "+  // above", "+  // more", ...rest]));
    await check(false, "// above");
    answer(TEXT);
    await check(true, "// above", false);
    answer(patch(PATH, [...LINES, "+// below"]));
    await check(false, "// below");
    answer(TEXT.replace("return sum;", "return total;"));
    await check(false, "return total;");
    answer(patch(PATH, [" // line gone", LINES[1], ...LINES.slice(4)]));
    await check(false, "// line gone");
    // Its text on its own number, but another statement.
    answer(patch(PATH, [head, "+  // twin", "+  return sum;", ...rest]));
    await check(false, "// twin");
    answer(TEXT);
    await check(true, "// twin", false);

    answerFiles([file(NEW, { kind: "renamed", origPath: PATH })]);
    answer(TEXT.replaceAll(PATH, NEW), NEW);
    await waitFor(() => expect(openFile()).toBe(NEW), { timeout: 6000 });
    await check(true, "return sum;");
    answerFiles([file(PATH), file(TAX)]);
    answer(TEXT);
    await waitFor(() => expect(openFile()).toBe(PATH), { timeout: 6000 });
    await check(true, "return sum;");

    // The turn ends, with the same text in its commit.
    put(session("s", [T1, T2]));
    await check(true, "return sum;");
    answer(patch(PATH, ["+// the session's", ...LINES]));
    await pickScope(user, "Whole session");
    await check(false, "// the session's");
    // This turn is read again, and its text is still the one before.
    answer(TEXT);
    await pickScope(user, "This turn");
    await check(true, "// the session's", false);
  }, 90_000);

  it("stands in another scope that ends at the same file", async () => {
    const ids = (text: string, from: string) =>
      text.replace("\n---", `\nindex ${from}..f6e3bf4 100644\n---`);
    const twoHunks = `${TEXT}${patch(PATH, [" x", "+y"], { oldStart: 40, newStart: 41 }).slice(TEXT.indexOf("@@"))}`;
    git.gitRangeFileDiff.mockImplementation(
      async (_dir: string, from: string) =>
        diffOf(
          PATH,
          from === BASE ? ids(twoHunks, "1111111") : ids(TEXT, "2222222"),
        ),
    );
    put(session("s", [T1, LIVE], { phase: "running" }));
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "Say why");
    await add(user);
    await pickScope(user, "Whole session");
    await waitFor(() => gutter("new", 42));
    await waitFor(() => expect(cards().filter(inDiff)).toHaveLength(1));
    expect(drafted("s")[0].line).toBe(3);
    // A line only the other scope draws is still its line.
    await openAt(42, user, "And this");
    await add(user);
    await pickScope(user, "This turn");
    const group = await screen.findByRole("region", {
      name: "Not on a line shown here",
    });
    expect(within(group).getByText("Line 42")).toBeInTheDocument();
  });

  it("is on another version in an older turn", async () => {
    putComments("s", [on(patch(PATH, ["+later"]), 1, "later")]);
    put(session("s", [T1, T2]));
    draw("s", { target: { turnId: "t1" } });
    await diffRows();
    expect(
      await screen.findByRole("region", { name: "Written on another version" }),
    ).toHaveTextContent("later");
  });

  it("says that shown whitespace may draw it", async () => {
    resetPanel({ diffHideWhitespace: true });
    answerFiles([file(PATH)]);
    put(session("s", [T1]));
    putComments("s", [on(TEXT, 40, "  indented")]);
    draw("s");
    await diffRows();
    expect(
      await screen.findByText("Line 40. Show whitespace may draw it"),
    ).toBeInTheDocument();
  });
});

describe("a turn that starts while the user works here", () => {
  const start = () => putTurns("s", [T1, { ...LIVE, id: "t2" }]);
  beforeEach(() => put(session("s", [T1])));

  it("waits for the comment being typed, then shows itself", async () => {
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half a sent");
    start();
    await settle(50);
    expect(shownScope()).toBe("Whole session");
    await user.keyboard("ence");
    expect(await editor()).toHaveValue("half a sentence");
    await add(user);
    expect(shownScope()).toBe("This turn");
  });

  const WAITING = /^Newer changes are waiting/;
  const showNewer = (user: UserEvent) =>
    user.click(screen.getByRole("button", { name: "Show newer changes" }));
  const running = () => put(session("s", [T1, LIVE], { phase: "running" }));
  const answer = (lines: string[]) =>
    git.gitRangeFileDiff.mockImplementation(
      async (_dir: string, _from: string, _to: string | null, path: string) =>
        diffOf(path, path === PATH ? patch(PATH, lines) : TAX_TEXT),
    );
  const above = [LINES[0], "+  // one", "+  // two", ...LINES.slice(1)];

  it("waits for an editor nothing was typed in yet", async () => {
    const { user } = draw("s");
    await diffRows();
    plus("new", 3);
    const field = await editor();
    answerFiles([]);
    start();
    await settle(80);
    // A turn that has changed nothing yet is no news.
    expect(screen.queryAllByText(WAITING)).toHaveLength(0);
    await user.keyboard("First words");
    expect(await editor()).toBe(field);
    expect(field).toHaveValue("First words");
    expect(shownScope()).toBe("Whole session");
  });

  it("keeps the file and the words when the list empties", async () => {
    running();
    const { user } = draw("s");
    await pickScope(user, "Uncommitted");
    await diffRows();
    await openAt(3, user, "half a sent");
    answerFiles([]);
    expect(
      (await screen.findAllByText(WAITING, {}, { timeout: 4000 })).length,
    ).toBeGreaterThan(0);
    await user.keyboard("ence");
    expect(await editor()).toHaveValue("half a sentence");
    expect(openFile()).toBe(PATH);

    await showNewer(user);
    expect(await screen.findByText("Everything is committed.")).toBeVisible();
    expect(editors()).toHaveLength(0);
    expect(screen.queryAllByText(WAITING)).toHaveLength(0);
    // Its words can still be finished, though no file shows them.
    await user.click(screen.getByRole("button", { name: "1 comment" }));
    await user.click(
      await screen.findByRole("button", { name: /half a sentence/ }),
    );
    expect(await editor()).toHaveFocus();
    expect(screen.getByText(`${PATH}, line 3`)).toBeInTheDocument();
    await user.keyboard("!");
    await add(user);
    expect(picked()).toEqual([
      { path: PATH, side: "new", line: 3, excerpt: "  return sum;" },
    ]);
  });

  it("lets go when asked, and brings the words back on the newer text", async () => {
    running();
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half");
    answer(above);
    await screen.findAllByText(WAITING, {}, { timeout: 4000 });
    expect(box()).not.toHaveTextContent("// two");
    await showNewer(user);
    await waitFor(() => expect(box()).toHaveTextContent("// two"));
    expect(editors()).toHaveLength(0);
    expect(openFile()).toBe(PATH);
    await user.click(screen.getByRole("button", { name: "1 comment" }));
    await user.click(await screen.findByRole("button", { name: /half/ }));
    const field = await editor();
    expect(inDiff(field)).toBe(false);
    expect(
      screen.getByRole("region", { name: "Written on another version" }),
    ).toHaveTextContent("return sum;");
    // The same number on the newer text is another line, so another comment.
    plus("new", 3);
    await waitFor(() => expect(editors()).toHaveLength(2));
    await waitFor(() => expect(document.activeElement).not.toBe(field));
    await user.keyboard("And two");
    const [first, second] = screen.getAllByRole("button", {
      name: "Add comment",
    });
    await user.click(second);
    await user.click(first);
    expect(drafted("s").map(({ text, excerpt }) => [text, excerpt])).toEqual([
      ["And two", "  // two"],
      ["half", "  return sum;"],
    ]);
  });

  it("a comment that is edited or brought back stands still", async () => {
    running();
    putComments("s", [on(TEXT, 3, "return sum;")]);
    const { user } = draw("s");
    await diffRows();
    await user.click(
      await screen.findByRole("button", { name: /^Edit the comment/ }),
    );
    await user.type(await editor(), "!");
    answer(above);
    await screen.findAllByText(WAITING, {}, { timeout: 4000 });
    expect(box()).not.toHaveTextContent("// two");
    await user.keyboard("!");
    expect(await editor()).toHaveValue("About return sum;!!");
    await showNewer(user);
    await waitFor(() => expect(box()).toHaveTextContent("// two"));
    await user.click(screen.getByRole("button", { name: "1 comment" }));
    const row = await screen.findByRole("button", { name: /^.*About return/ });
    expect(row).toHaveTextContent("Edit not saved");
    await user.click(row);
    expect(await editor()).toHaveValue("About return sum;!!");
    answer(LINES);
    await screen.findAllByText(WAITING, {}, { timeout: 4000 });
    expect(box()).toHaveTextContent("// two");
  });

  it("gives a second editor the same text", async () => {
    running();
    const { user } = draw("s");
    await diffRows();
    await openAt(2, user, "one");
    answer(above);
    await screen.findAllByText(WAITING, {}, { timeout: 4000 });
    plus("new", 3);
    await waitFor(() => expect(editors()).toHaveLength(2));
    expect(editors().every(inDiff)).toBe(true);
    await user.keyboard("two");
    await user.click(screen.getAllByRole("button", { name: "Add comment" })[0]);
    // Still held for the other one, and the saved card is on its line.
    await waitFor(() => expect(cards().filter(inDiff)).toHaveLength(1));
    expect(box()).not.toHaveTextContent("// two");
    await add(user);
    await waitFor(() => expect(box()).toHaveTextContent("// two"));
    expect(picked()).toMatchObject([
      { line: 2, excerpt: "  const sum = a + b;" },
      { line: 3, excerpt: "  return sum;" },
    ]);
    await waitFor(() => expect(cards().filter(inDiff)).toHaveLength(0));
  });

  it("keeps the line an editor is on through another file", async () => {
    running();
    const { user } = draw("s");
    await diffRows();
    plus("new", 3);
    await user.type(await editor(), "half ");
    await user.click(fileRow(TAX) as HTMLElement);
    await diffRows(TAX);
    answer(above);
    put(session("s", [T1, T2]));
    await settle(100);
    await user.click(fileRow(PATH) as HTMLElement);
    await diffRows();
    expect(box()).not.toHaveTextContent("// two");
    plus("new", 3);
    await waitFor(() => expect(editors()[0]).toHaveFocus());
    await user.keyboard("Name it");
    await add(user);
    expect(drafted("s")).toMatchObject([
      { line: 3, excerpt: "  return sum;", text: "half Name it" },
    ]);
  });

  it("goes on when another file is picked before a word was typed", async () => {
    running();
    const { user } = draw("s");
    await diffRows();
    plus("new", 3);
    await editor();
    answerFiles([file("a-first.ts"), file(PATH), file(TAX)]);
    await screen.findAllByText(WAITING, {}, { timeout: 4000 });
    await user.click(fileRow(TAX) as HTMLElement);
    await waitFor(() => expect(fileRow("a-first.ts")).not.toBeNull());
    expect(openFile()).toBe(TAX);
    expect(screen.queryAllByText(WAITING)).toHaveLength(0);
    await user.click(fileRow(PATH) as HTMLElement);
    await diffRows();
    expect(editors()).toHaveLength(0);
  });

  it("opens the picked file in the scope the view goes on to", async () => {
    const { user } = draw("s");
    await diffRows();
    plus("new", 3);
    await editor();
    answerFiles([file("a-first.ts"), file(PATH), file(TAX)]);
    start();
    await settle(50);
    expect(shownScope()).toBe("Whole session");
    await user.click(fileRow(TAX) as HTMLElement);
    await waitFor(() => expect(shownScope()).toBe("This turn"));
    await waitFor(() => expect(fileRow("a-first.ts")).not.toBeNull());
    expect(openFile()).toBe(TAX);
  });

  it("says nothing is newer when a commit only names the changes otherwise", async () => {
    const [OLD, NEW, MADE] = ["src/zold.ts", "src/znew.ts", "src/made.ts"];
    const committed = (added: number) => [
      file(MADE, { kind: "added", added, deleted: 0 }),
      file(PATH),
      file(NEW, { kind: "renamed", origPath: OLD, added: 0, deleted: 0 }),
    ];
    const only = [
      `diff --git a/${OLD} b/${NEW}`,
      "similarity index 100%",
      `rename from ${OLD}`,
      `rename to ${NEW}`,
      "",
    ].join("\n");
    answerFiles([
      file(PATH),
      file(OLD, { kind: "deleted", added: 0, deleted: 7 }),
      file(MADE, { kind: "untracked", added: 3, deleted: 0 }),
      file(NEW, { kind: "untracked", added: 7, deleted: 0 }),
    ]);
    git.gitRangeFileDiff.mockImplementation(
      async (_dir: string, _from: string, to: string | null, path: string) =>
        diffOf(path, path === NEW && to !== null ? only : TEXT),
    );
    running();
    const { user } = draw("s");
    await waitFor(() => expect(fileRow(NEW)).not.toBeNull());
    await user.click(fileRow(NEW) as HTMLElement);
    await diffRows(NEW);
    await user.click(linesButton());
    await user.keyboard("{Enter}");
    await user.type(await editor(), "half");
    answerFiles(committed(3));
    put(session("s", [T1, T2]));
    await waitFor(() =>
      expect(
        git.gitRangeFileDiff.mock.calls.some(
          ([, , to, path]) => to === C && path === NEW,
        ),
      ).toBe(true),
    );
    await settle(200);
    expect(screen.queryAllByText(WAITING)).toHaveLength(0);
    answerFiles(committed(4));
    putTurns("s", [T1, { ...T2, checkpoint: saved("commit", oid("d"), A) }]);
    expect((await screen.findAllByText(WAITING)).length).toBeGreaterThan(0);
  });

  it("says so when the turn ends with everything undone", async () => {
    running();
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half");
    put(session("s", [T1, turn("t2", { before: A, checkpoint: NO_CHANGES })]));
    expect((await screen.findAllByText(WAITING)).length).toBeGreaterThan(0);
  });

  it("draws every other file as it was then, too", async () => {
    running();
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half");
    put(session("s", [T1, T2]));
    await settle(100);
    git.gitRangeFileDiff.mockClear();
    await user.click(fileRow(TAX) as HTMLElement);
    await diffRows(TAX);
    const ofTax = git.gitRangeFileDiff.mock.calls.filter(
      ([, , , path]) => path === TAX,
    );
    expect(ofTax.map(([, from, to]) => [from, to])).toEqual([[A, null]]);
  });

  it("opens a file named like an object's own member, and calls nothing newer", async () => {
    const NAME = "constructor";
    git.gitRangeFileDiff.mockImplementation(
      async (_dir: string, _from: string, _to: string | null, path: string) =>
        diffOf(path, path === PATH ? TEXT : patch(path, ["-old", "+new line"])),
    );
    answerFiles([file(PATH), file(NAME)]);
    running();
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half");
    expect(panelSession("s").frozen).toBeDefined();
    await user.click(fileRow(NAME) as HTMLElement);
    await diffRows(NAME);
    expect(openFile()).toBe(NAME);
    expect(
      document.querySelector(`[data-panel-diff="${NAME}"]`),
    ).toHaveTextContent("new line");
    expect(screen.queryAllByText(WAITING)).toHaveLength(0);
  });

  it("reads nothing more once its folder is about to go", async () => {
    running();
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half");
    const look = async () => {
      git.gitRangeFileDiff.mockClear();
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await settle(50);
      return git.gitRangeFileDiff.mock.calls.length;
    };
    expect(await look()).toBeGreaterThan(0);
    act(() => useAgentStore.setState({ busy: { s: "discard" } }));
    await settle();
    expect(await look()).toBe(0);
    focusManager.setFocused(undefined);
  });

  it("names each of two waiting changes on its button", async () => {
    git.gitStatus.mockResolvedValue(status(HEAD, ["left.ts"]));
    put(session("s", [T1, T2]));
    const { user } = draw("s", { target: { turnId: "t2" } });
    await diffRows();
    await openAt(3, user, "half");
    const more = turn("t3", { checkpoint: saved("commit", oid("d"), C) });
    answerFiles([file(PATH), file("a.ts")]);
    putTurns("s", [T1, T2, more]);
    await screen.findByRole("button", { name: "Show newer changes" });
    await user.click(
      await screen.findByRole("button", { name: "Show uncommitted edits" }),
    );
    expect(shownScope()).toBe("Uncommitted");
  });

  it("says nothing is newer when the turn ends on the same text", async () => {
    running();
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half");
    put(session("s", [T1, T2]));
    await settle(150);
    expect(screen.queryAllByText(WAITING)).toHaveLength(0);
    await add(user);
    await waitFor(() => expect(cards().filter(inDiff)).toHaveLength(1));
  });

  it("keeps This turn on the turn the comment is about", async () => {
    put(session("s", [T1, LIVE], { phase: "running" }));
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half a sent");
    putTurns("s", [T1, T2]);
    await settle(50);
    putTurns("s", [T1, T2, runningTurn("t3", { before: C })]);
    await settle(50);
    expect(shownScope()).toBe("Turn 2");
    await user.keyboard("ence");
    expect(await editor()).toHaveValue("half a sentence");
    // The user can still go there.
    await pickScope(user, "This turn");
    expect(shownScope()).toBe("This turn");
  });

  it("keeps the file open that another one now stands before", async () => {
    put(session("s", [T1, LIVE], { phase: "running" }));
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half a sent");
    answerFiles([file("a-first.ts"), file(PATH)]);
    await screen.findAllByText(WAITING, {}, { timeout: 4000 });
    expect(fileRow("a-first.ts")).toBeNull();
    expect(await editor()).toHaveFocus();
    await add(user);
    await waitFor(() => expect(fileRow("a-first.ts")).not.toBeNull());
    expect(openFile()).toBe(PATH);
  });

  it("leaves an open picker and its line alone", async () => {
    const { user } = draw("s");
    await diffRows();
    await user.click(linesButton());
    await user.keyboard("{Home}");
    start();
    await settle(50);
    expect(shownScope()).toBe("Whole session");
    expect(picker()).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(shownScope()).toBe("This turn");
  });
});

describe("the picker, while the diff changes", () => {
  beforeEach(() => put(session("s", [T1, LIVE], { phase: "running" })));
  const answer = (lines: string[]) =>
    git.gitRangeFileDiff.mockResolvedValue(diffOf(PATH, patch(PATH, lines)));

  it("stays where it is and takes no focus when the turn ends", async () => {
    const { user } = draw("s");
    await diffRows();
    await user.click(linesButton());
    await user.keyboard("{End}");
    const outside = screen.getByRole("button", { name: "outside" });
    outside.focus();
    let done: () => void = () => undefined;
    git.gitRangeFileDiff.mockReturnValue(
      new Promise((resolve) => {
        done = () => resolve(diffOf(PATH, patch(PATH, [...LINES, "+// more"])));
      }),
    );
    put(session("s", [T1, T2]));
    await settle(60);
    await act(async () => done());
    await settle(60);
    expect(outside).toHaveFocus();
    expect(picker()).toHaveAttribute("aria-valuenow", "5");
  });

  it("says the line it is on now, and quotes that one", async () => {
    const { user } = draw("s");
    await diffRows();
    await user.click(linesButton());
    await user.keyboard("{Home}{ArrowDown}{ArrowDown}");
    expect(picker().getAttribute("aria-valuetext")).toContain("const sum");
    answer([LINES[0], "+// one", ...LINES.slice(1)]);
    await waitFor(
      () =>
        expect(picker()).toHaveAttribute(
          "aria-valuetext",
          "Line 2, added: // one",
        ),
      { timeout: 4000 },
    );
    await user.keyboard("{Enter}");
    await user.type(await editor(), "Why?");
    await add(user);
    expect(picked()[0]).toMatchObject({ line: 2, excerpt: "// one" });
  });

  it("opens nothing on a line that is gone", async () => {
    const { user } = draw("s");
    await diffRows();
    await user.click(linesButton());
    await user.keyboard("{End}");
    answer([" one", "+two"]);
    await waitFor(
      () =>
        expect(picker()).toHaveAttribute(
          "aria-valuetext",
          "Line 5, not shown now",
        ),
      { timeout: 4000 },
    );
    await user.keyboard("{Enter}");
    await settle();
    expect(editors()).toHaveLength(0);
  });

  it("closes with its file, and with its scope", async () => {
    const { user } = draw("s");
    await diffRows();
    await user.click(linesButton());
    await user.click(fileRow(TAX) as HTMLElement);
    await settle(50);
    expect(screen.queryByRole("spinbutton")).toBeNull();
    await user.click(fileRow(PATH) as HTMLElement);
    await diffRows();
    expect(screen.queryByRole("spinbutton")).toBeNull();
    await user.click(linesButton());
    await pickScope(user, "Whole session");
    await settle(50);
    expect(screen.queryByRole("spinbutton")).toBeNull();
    await pickScope(user, "This turn");
    await settle(50);
    expect(screen.queryByRole("spinbutton")).toBeNull();
  });
});

it("goes to the editor the same lines have already", async () => {
  put(session("s", [T1]));
  const { user } = draw("s");
  await diffRows();
  await user.click(linesButton());
  await user.keyboard("{Enter}");
  await user.type(await editor(), "one");
  picker().focus();
  await user.keyboard("{Enter}");
  expect(editors()).toHaveLength(1);
  expect(editors()[0]).toHaveFocus();
  // Nothing is left to take the focus when the tab comes back.
  const outside = screen.getByRole("button", { name: "outside" });
  outside.focus();
  await show({ tab: "subagents" });
  await show({ tab: "changes" });
  await diffRows();
  await editor();
  expect(outside).toHaveFocus();
});

it("leaves focus on the page where a press put it since", async () => {
  put(session("s", [T1]));
  const { user } = draw("s");
  await diffRows();
  await openAt(3, user, "half");
  await show({ tab: "subagents" });
  await user.click(document.body);
  await show({ tab: "changes" });
  await diffRows();
  await editor();
  expect(document.body).toHaveFocus();
});

it("shows a comment under the file's new name", async () => {
  const OLD = "src/old-cart.ts";
  answerFiles([file(TAX), file(PATH, { kind: "renamed", origPath: OLD })]);
  put(session("s", [T1]));
  const comment = on(TEXT, 3, "return sum;", { path: OLD });
  putComments("s", [comment]);
  const { user } = draw("s");
  await waitFor(() => expect(fileRow(PATH)).not.toBeNull());
  await user.click(screen.getByRole("button", { name: "1 comment" }));
  await user.click(await screen.findByRole("button", { name: /About/ }));
  await waitFor(() => expect(openFile()).toBe(PATH));
  await waitFor(() => expect(cards().filter(inDiff)).toHaveLength(1));
  expect(drafted("s")).toEqual([comment]);
});

it("sends a comment as it was written, whatever its file is called now", async () => {
  const NEW = "src/basket.ts";
  const comment = on(TEXT, 3, "return sum;");
  const { version: _, ...plain } = comment;
  answerFiles([file(NEW, { kind: "renamed", origPath: PATH })]);
  put(session("s", [T1, T2]));
  putComments("s", [comment]);
  draw("s");
  await waitFor(() => expect(openFile()).toBe(NEW));
  await settle();
  await act(() => send("s"));
  const [, prompt] = sendToSession.mock.lastCall as unknown as [string, Prompt];
  expect(prompt).toMatchObject({ comments: [plain], context: [] });
});

describe("the whole file around the rows", () => {
  const CHANGE = [" line 19", "-line 20", "+changed", " line 21"];
  const TEXT_20 = patch(PATH, CHANGE, { oldStart: 19, newStart: 19 });
  const was = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const now = was.with(19, "changed");
  let onDisk = now;
  const expands = () => box()?.querySelectorAll('[title^="Expand"]').length;
  const reads = () =>
    git.gitFileBase64.mock.calls.filter(
      ([, rev, path]) => rev === null && path === PATH,
    ).length;
  beforeEach(() => {
    onDisk = now;
    git.gitFileBase64.mockImplementation(
      async (_dir: string, rev: string | null) => ({
        base64: btoa(`${(rev === null ? onDisk : was).join("\n")}\n`),
      }),
    );
    git.gitRangeFileDiff.mockImplementation(
      async (_dir: string, _from: string, _to: string | null, path: string) =>
        diffOf(path, path === PATH ? TEXT_20 : TAX_TEXT),
    );
    put(session("s", [T1, LIVE], { phase: "running" }));
  });

  it("is read again when the file changes", async () => {
    draw("s");
    await diffRows();
    await waitFor(() => expect(expands()).toBeGreaterThan(0));
    const before = reads();
    await settle(1700);
    expect(reads()).toBe(before);
    git.gitRangeFileDiff.mockResolvedValue(
      diffOf(PATH, TEXT_20.replace("changed", "again")),
    );
    await waitFor(() => expect(reads()).toBe(before + 1), { timeout: 4000 });
  });

  it("stays the one frozen rows are from", async () => {
    // Its editor is above the file, so nothing else keeps the rows.
    putComments("s", [on(TEXT, 3, "return sum;")]);
    const { user } = draw("s");
    await diffRows();
    await waitFor(() => expect(expands()).toBeGreaterThan(0));
    await user.click(
      await screen.findByRole("button", { name: /^Edit the comment/ }),
    );
    await user.type(await editor(), "!");
    await user.click(fileRow(TAX) as HTMLElement);
    await diffRows(TAX);
    onDisk = ["new first line", ...now];
    const before = reads();
    await user.click(fileRow(PATH) as HTMLElement);
    await diffRows();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await settle(200);
    const [expand] = box()?.querySelectorAll('[title^="Expand"]') ?? [];
    await user.click(expand);
    await waitFor(() =>
      expect(gutter("new", 10).closest("tr")).toHaveTextContent(/line 10$/),
    );
    expect(await editor()).toHaveValue("About return sum;!");
  });
});

it("stays in an editor that is drawn a second time before the first goes", () => {
  const at = { path: PATH, side: "new", line: 3, excerpt: "a" } as const;
  const id = openEditor("s", at, "mouse");
  patchEditor("s", id, { text: "half a sent" });
  const [one] = panelSession("s").editors;
  const copies = (...keys: string[]) =>
    keys.map((key) => (
      <CommentEditor
        key={key}
        sessionId="s"
        editor={one}
        off={null}
        onSave={() => undefined}
        onDrop={() => undefined}
      />
    ));
  const { rerender } = render(copies("block"));
  const [first] = editors() as HTMLTextAreaElement[];
  expect(first).toHaveFocus();
  first.setSelectionRange(4, 4);
  rerender(copies("block", "row"));
  rerender(copies("row"));
  return waitFor(() => {
    const [left] = editors() as HTMLTextAreaElement[];
    expect(left).not.toBe(first);
    expect(left).toHaveFocus();
    expect(left.selectionStart).toBe(4);
  });
});

describe("focus the user moved meanwhile", () => {
  const outside = () => screen.getByRole("button", { name: "outside" });
  beforeEach(() => put(session("s", [T1])));

  it("isn't taken by a card that comes up after its save", async () => {
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "Do this");
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
    outside().focus();
    expect(cards()).toHaveLength(0);
    await waitFor(() => expect(cards()).toHaveLength(1));
    await settle(50);
    expect(outside()).toHaveFocus();
  });

  it("isn't taken by an editor that had it when the tab was left", async () => {
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half");
    await show({ tab: "subagents" });
    outside().focus();
    await show({ tab: "changes" });
    await diffRows();
    await editor();
    expect(outside()).toHaveFocus();
  });
});

describe("the comments menu", () => {
  const all = [
    on(TEXT, 3, "return sum;"),
    on(TAX_TEXT, 1, "new line", { path: TAX }),
    lineComment("docs/gone.md", 9, "elsewhere"),
  ];
  beforeEach(() => {
    put(session("s", [T1, T2]));
    putComments("s", all);
  });
  const openMenu = async (user: UserEvent) => {
    await user.click(screen.getByRole("button", { name: "3 comments" }));
    return screen.findAllByRole("button", { name: /About/ });
  };

  it("lists every comment, walks with arrows, and jumps to a card", async () => {
    const { user } = draw("s");
    await diffRows();
    const rows = await openMenu(user);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toHaveTextContent("Not in this view");
    rows[0].focus();
    await user.keyboard("{ArrowDown}");
    expect(rows[1]).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(openFile()).toBe(TAX));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Edit the comment on line 1" }),
      ).toHaveFocus(),
    );
  });

  it("shows the whole session for a file this view doesn't hold", async () => {
    const { user } = draw("s", { target: { turnId: "t2" } });
    await diffRows();
    await user.click((await openMenu(user))[2]);
    expect(shownScope()).toBe("Whole session");
    await waitFor(() =>
      expect(
        screen.queryAllByText("docs/gone.md isn't changed in this view."),
      ).not.toHaveLength(0),
    );
  });

  it("takes a chip's press the same way", async () => {
    draw("s", { target: { comment: all[1] } });
    await waitFor(() => expect(openFile()).toBe(TAX));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Edit the comment on line 1" }),
      ).toHaveFocus(),
    );
  });

  it("lists what is still being written, and goes to it", async () => {
    putComments("s", []);
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half a sent");
    await user.click(fileRow(TAX) as HTMLElement);
    await waitFor(() => expect(editors()).toHaveLength(0));
    await user.click(screen.getByRole("button", { name: "1 comment" }));
    const row = await screen.findByRole("button", { name: /half a sent/ });
    expect(
      within(screen.getByRole("list", { name: "Not added yet" })).getByRole(
        "button",
        { name: /half a sent/ },
      ),
    ).toBe(row);
    expect(
      screen.queryByRole("list", { name: "For the next message" }),
    ).toBeNull();
    await user.click(row);
    await waitFor(() => expect(openFile()).toBe(PATH));
    await waitFor(() => expect(editors()[0]).toHaveFocus());
    expect(editors()[0]).toHaveValue("half a sent");
  });

  it("goes to the editor of a comment that is being changed", async () => {
    const { user } = draw("s");
    await diffRows();
    await waitFor(() => expect(cards()).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: /^Edit the comment/ }));
    await user.type(await editor(), "!");
    await user.click(fileRow(TAX) as HTMLElement);
    await settle(50);
    const rows = await openMenu(user);
    expect(rows[0]).toHaveTextContent("Edit not saved");
    await user.click(rows[0]);
    await waitFor(() => expect(editors()[0]).toHaveFocus());
  });

  it("removes words that weren't added, and Undo brings them back", async () => {
    putComments("s", []);
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "half a sent");
    await user.click(screen.getByRole("button", { name: "1 comment" }));
    await user.click(
      await screen.findByRole("button", { name: /^Remove the comment on/ }),
    );
    expect(panelSession("s").editors).toEqual([]);
    const { toast } = await import("sonner");
    const last = toast.getHistory().at(-1) as {
      action?: { onClick: (e: never) => void };
    };
    act(() => last.action?.onClick({} as never));
    expect(panelSession("s").editors).toMatchObject([
      { text: "half a sent", open: false },
    ]);
  });

  it("removes from the list and goes on to the next", async () => {
    const { user } = draw("s");
    await diffRows();
    await openMenu(user);
    await user.click(
      screen.getByRole("button", {
        name: `Remove the comment on line 3 of ${PATH}`,
      }),
    );
    expect(drafted("s")).toEqual(all.slice(1));
    const rows = screen.getAllByRole("button", { name: /About/ });
    expect(rows[0]).toHaveFocus();
  });
});

describe("where no comment can be added", () => {
  it.each([
    ["kept", { kept: true }, "Resume the session to comment on its changes."],
    [
      "open elsewhere",
      { heldElsewhere: true },
      "This session is open in another window.",
    ],
  ])("%s", async (_, change, reason) => {
    put(session("s", [T1, T2], change));
    putComments("s", [on(TEXT, 3, "return sum;")]);
    draw("s");
    await diffRows();
    expect(linesButton()).toHaveAttribute("aria-disabled", "true");
    expect(linesButton()).toHaveAccessibleDescription(reason);
    expect(plus("new", 2)).toBe(false);
    // What was written stays readable and removable.
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(screen.queryByRole("button", { name: /^Edit the/ })).toBeNull();
    expect(
      screen.getByRole("button", { name: /^Remove the/ }),
    ).toBeInTheDocument();
  });

  it("not even by an editor that was open before", async () => {
    const one = session("s", [T1]);
    put(one);
    const { user } = draw("s");
    await diffRows();
    await openAt(3, user, "too late");
    act(() =>
      useAgentStore.setState({
        summaries: { s: { ...one.summary, heldElsewhere: true } },
      }),
    );
    await user.keyboard("{Control>}{Enter}{/Control}");
    await user.click(screen.getByRole("button", { name: "Add comment" }));
    expect(drafted("s")).toEqual([]);
    expect(await editor()).toHaveValue("too late");
    expect(
      screen.getByRole("button", { name: "Add comment" }),
    ).toHaveAccessibleDescription("This session is open in another window.");
  });

  it("a file without lines", async () => {
    answerFiles([file("shot.zip", { isBinary: true })]);
    git.gitRangeFileDiff.mockResolvedValue(
      diffOf("shot.zip", "Binary files differ\n", { isBinary: true }),
    );
    put(session("s", [T1]));
    draw("s");
    await waitFor(() =>
      expect(linesButton()).toHaveAccessibleDescription(
        "This file has no lines to comment on.",
      ),
    );
  });

  it("a diff behind Show diff anyway", async () => {
    const mega = patch(PATH, [`+${"x".repeat(200_000)}`]);
    git.gitRangeFileDiff.mockResolvedValue(diffOf(PATH, mega));
    put(session("s", [T1]));
    draw("s");
    await waitFor(() =>
      expect(linesButton()).toHaveAccessibleDescription("Show the diff first."),
    );
  });
});
