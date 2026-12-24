import { describe, expect, it } from "vitest";
import type { Item } from "@/features/agent/contract";
import {
  countSteps,
  editsSentence,
  lineTotals,
  mergedFiles,
  quietSentence,
  type Row,
  rowsOf,
  type ToolItem,
} from "@/features/agent/conversation/group";
import {
  outputTail,
  plainOutput,
  TAIL_CHARS,
} from "@/features/agent/conversation/output";
import { shownPath } from "@/features/agent/conversation/paths";
import {
  edit,
  linesOf,
  read,
  run,
  search,
  text,
  thought,
  tool,
} from "./fixtures/agent/session-turns";

const FOLDER = ["C:/worktrees/s"];

/** "quiet 3", "edits 3", or the id of a row of its own. */
const drawn = (items: Item[], showReasoning?: boolean) =>
  rowsOf(items, showReasoning).map((row) =>
    row.kind === "item" ? row.item.id : `${row.kind} ${row.items.length}`,
  );

const sentence = (items: Item[]) => {
  const row = rowsOf(items).find(
    (one): one is Extract<Row, { kind: "quiet" }> => one.kind === "quiet",
  );
  const members = row?.items ?? (items as ToolItem[]);
  const { verb, text: words } = quietSentence(members, FOLDER);
  return `${verb} ${words}`;
};

it("draws no step for a call that another row shows, and counts none", () => {
  const asks = tool("ask", "mcp", "other-agents/ask_agent", {
    shownElsewhere: true,
  });
  expect(drawn([read("a"), asks, read("b")])).toEqual(["quiet 2"]);
  // Refused by itself, it is one like any other.
  expect(drawn([{ ...asks, shownElsewhere: undefined } as Item])).toEqual([
    "ask",
  ]);
  expect(countSteps([{ ...asks, parentId: "x" } as Item], "x")).toBe(0);
});

describe("the quiet sentence", () => {
  it("reads as the design has it", () => {
    const files = (count: number, dir = "src") =>
      Array.from({ length: count }, (_, i) => read(`${dir}/f${i}.ts`));
    const searches = (count: number) =>
      Array.from({ length: count }, (_, i) => search(`s${i}`));
    expect(sentence([...files(4), ...searches(2)])).toBe(
      "Read 4 files and searched twice",
    );
    expect(
      sentence([read("src/reports/weekly.ts"), read("a.ts"), read("b.ts")]),
    ).toBe("Read src/reports/weekly.ts and 2 more");
    expect(sentence(files(6, "src/invoices"))).toBe(
      "Read 6 files in src/invoices",
    );
    expect(sentence([...files(9), ...searches(3)])).toBe(
      "Read 9 files and searched 3 times",
    );
    const alone = tool("one", "search", undefined, {
      title: "for “new Date(” in src/reports",
    });
    expect(sentence([alone])).toBe("Searched for “new Date(” in src/reports");
    const edits = [edit("a.ts"), edit("b.ts"), edit("c.ts")];
    expect(editsSentence(edits)).toBe("3 files");
  });

  it("names a file as the reader knows it, and counts it once", () => {
    const inside = "C:\\worktrees\\S\\src\\a.ts";
    expect(sentence([read(inside), read(inside, { id: "again" })])).toBe(
      "Read src/a.ts",
    );
    const mounted = "/workspace/src/a.ts";
    expect(shownPath(mounted, [...FOLDER, "/workspace"])).toBe("src/a.ts");
    // Outside a container it is a folder like any other.
    expect(shownPath(mounted, FOLDER)).toBe(mounted);
    expect(shownPath("D:\\else\\a.ts", FOLDER)).toBe("D:\\else\\a.ts");
  });

  it("names no folder for files of several, or of the root", () => {
    const names = ["a", "b", "c", "d"];
    expect(sentence(names.map((one) => read(`${one}/x.ts`)))).toBe(
      "Read 4 files",
    );
    expect(sentence(names.map((one) => read(`${one}.ts`)))).toBe(
      "Read 4 files",
    );
  });

  it("starts with what there is when nothing was read", () => {
    const parts = [
      search("a"),
      tool("l", "list", "src"),
      tool("w", "webFetch", "https://a.dev"),
      tool("q", "webSearch", "a"),
    ];
    expect(sentence(parts)).toBe(
      "Searched once, listed 1 folder, opened 1 page and searched the web once",
    );
  });
});

describe("rows", () => {
  it("keep a thought inside the reads around it, and end at a text", () => {
    expect(drawn([read("a"), thought("t"), read("b")])).toEqual(["quiet 3"]);
    expect(drawn([thought("t"), read("a"), read("b")])).toEqual(["quiet 3"]);
    expect(drawn([thought("t"), text("x", "Hi"), thought("u")])).toEqual([
      "t",
      "x",
      "u",
    ]);
    expect(
      drawn([read("a"), read("b"), text("x", "Hi"), read("c"), read("d")]),
    ).toEqual(["quiet 2", "x", "quiet 2"]);
  });

  it("leave thoughts out where the agent shows none", () => {
    expect(drawn([thought("t"), read("a"), thought("u")], false)).toEqual([
      "read-a",
    ]);
  });

  it("show a running read after its group until it settles", () => {
    const going = read("c", { status: "running" });
    const items = [read("a"), going, read("b")];
    expect(drawn(items)).toEqual(["quiet 2", "read-c"]);
    expect(drawn(items.with(1, read("c")))).toEqual(["quiet 3"]);
  });

  it("keep a group's key when the step it started with settles last", () => {
    const first = read("a", { status: "running" });
    const items = [first, read("b"), read("c")];
    const keyOf = (all: Item[]) =>
      rowsOf(all).find(({ kind }) => kind === "quiet")?.key;
    expect(keyOf(items)).toBeDefined();
    expect(keyOf(items)).toBe(keyOf(items.with(0, read("a"))));
  });

  it("never fold a step that didn't go as asked", () => {
    for (const status of ["failed", "declined", "stopped", "unknown"] as const)
      expect(
        drawn([read("a"), read("b"), read("c", { status }), read("d")]),
      ).toEqual(["quiet 2", "read-c", "read-d"]);
  });

  it("fold edits of three files, not of two", () => {
    const [a, b, c] = [edit("a"), edit("b"), edit("c")];
    expect(drawn([a, b])).toEqual(["edit-a", "edit-b"]);
    expect(drawn([a, b, edit("a", 1, 1, { id: "a2" })])).toEqual([
      "edit-a",
      "edit-b",
      "a2",
    ]);
    expect(drawn([a, b, c])).toEqual(["edits 3"]);
    expect(drawn([a, run("x"), b, c])).toEqual([
      "edit-a",
      "run-x",
      "edit-b",
      "edit-c",
    ]);
  });

  it("leave a subagent's steps to its own row", () => {
    const items: Item[] = [
      { type: "subagent", id: "s", name: "Explorer", status: "running" },
      read("a", { parentId: "s" }),
      read("b", { parentId: "s" }),
      read("c", { parentId: "other" }),
      read("d"),
    ];
    expect(drawn(items)).toEqual(["s", "read-d"]);
    expect(countSteps(items, "s")).toBe(2);
  });
});

describe("line counts", () => {
  it("add up over files, one edited twice included", () => {
    const files = mergedFiles([
      edit("a", 3, 1),
      edit("b", 4, 0),
      edit("a", 1, 1, { id: "a2" }),
    ]);
    expect(files.map(({ path }) => path)).toEqual(["a", "b"]);
    expect(lineTotals(files)).toEqual({ added: 8, deleted: 2 });
  });

  it("give no total when a file wasn't counted", () => {
    const uncounted = tool("w", "write", "b");
    expect(lineTotals(mergedFiles([edit("a"), uncounted]))).toBeUndefined();
    expect(lineTotals([])).toBeUndefined();
  });
});

describe("output", () => {
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);

  it("loses its codes, a half-arrived one included", () => {
    expect(plainOutput(`${ESC}[1;32mok${ESC}[0m done${ESC}[3`)).toBe("ok done");
    expect(plainOutput(`${ESC}]0;title${BEL}a${ESC}]8;;x${ESC}\\b`)).toBe("ab");
    expect(plainOutput(`a${BEL}b\tc`)).toBe("ab\tc");
  });

  it("shows a progress bar's last state", () => {
    expect(plainOutput("10%\r50%\r100%\r\nnext\r\n")).toBe("100%\nnext");
  });

  it("keeps the last 200 lines", () => {
    const tail = outputTail(linesOf(500));
    expect(tail.cut).toBe("lines");
    expect(tail.text.split("\n")).toHaveLength(200);
    expect(tail.text.endsWith("line 500")).toBe(true);
    expect(outputTail(linesOf(200))).toEqual({ text: linesOf(200), cut: null });
  });

  it("keeps the end of lines too long to count", () => {
    for (const long of ["x".repeat(20_000), "y".repeat(100_000)]) {
      for (const after of ["", "\n", "\r\n"]) {
        const tail = outputTail(`${long}end${after}`);
        expect(tail.cut).toBe("size");
        expect(tail.text).toHaveLength(TAIL_CHARS);
        expect(tail.text.endsWith("end")).toBe(true);
      }
    }
  });
});
