import { act, renderHook } from "@testing-library/react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type CutLine, shortenLongLines } from "@/features/diff/cap-diff";
import {
  djb2,
  type HighlightWorkRequest,
  type WorkerAsts,
} from "@/features/diff/highlight-worker-shared";
import { useWorkerHighlight } from "@/features/diff/use-worker-highlight";

// The hook's module keeps ONE worker for the process, so every test reads the
// requests this stand-in collected.
const posted: HighlightWorkRequest[] = [];
let worker: FakeWorker;
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  constructor() {
    worker = this;
  }
  postMessage(req: HighlightWorkRequest) {
    posted.push(req);
  }
}
vi.stubGlobal("Worker", FakeWorker);
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  posted.length = 0;
});

type Content = { old: string | null; new: string | null } | null;
const args = (
  text: string,
  content: Content = null,
  cutLines: readonly CutLine[] = [],
) => ({
  enabled: true,
  filePath: "big.tsx",
  text,
  cutLines,
  lang: "tsx",
  content,
  tmGrammar: null,
});

const mount = (text: string, content: Content = null) =>
  renderHook((props: ReturnType<typeof args>) => useWorkerHighlight(props), {
    initialProps: args(text, content),
  });

/** Answers the nth request with an object of its own. */
const answer = (n: number): WorkerAsts => {
  const result: WorkerAsts = { sides: [] };
  act(() =>
    worker.onmessage?.({
      data: { id: posted[n].id, result },
    } as MessageEvent),
  );
  return result;
};

const line = (name: string) => `export const ${name} = 1;\n`;
const patch = (name: string) =>
  `--- /dev/null\n+++ b/row.tsx\n@@ -0,0 +1,151 @@\n+${line(name)}`;

describe("the highlight worker's request", () => {
  it("carries the patch with each blank context row's space restored", () => {
    // A CRLF patch whose blank context row lost its space arrives as "\r" alone,
    // which the worker's diff parser refuses.
    const text = "@@ -1,3 +1,3 @@\r\n a\r\n\r\n-b\r\n+c\r\n";
    const { rerender } = mount(text);
    expect(posted.map((r) => r.hunkText)).toEqual([
      "@@ -1,3 +1,3 @@\r\n a\r\n \r\n-b\r\n+c\r\n",
    ]);
    // The same text on a later render posts nothing more.
    rerender(args(text));
    expect(posted).toHaveLength(1);
  });

  it("sends a patch with nothing to restore as it came", () => {
    const text = "@@ -1,2 +1,2 @@\n a\n-b\n+c\n";
    mount(text);
    expect(posted).toHaveLength(1);
    expect(posted[0].hunkText).toBe(text);
  });
});

describe("the highlight worker's request with cut lines", () => {
  const cut = (rest: string) =>
    shortenLongLines(`@@ -0,0 +1 @@\n+/* ${"a b ".repeat(1200)}${rest}`, 4000);

  it("carries them, and asks again when only what was cut changes", () => {
    const first = cut("*/");
    const second = cut("x");
    expect(second.text).toBe(first.text);
    const { result, rerender } = mount(first.text);
    rerender(args(first.text, null, first.cutLines));
    const own = answer(1);
    expect(result.current).toBe(own);
    // An equal list in another array asks for nothing.
    rerender(args(first.text, null, cut("*/").cutLines));
    expect(result.current).toBe(own);
    rerender(args(second.text, null, second.cutLines));
    expect(result.current).toBeNull();
    expect(posted.map((r) => r.cutLines)).toEqual([
      [],
      first.cutLines,
      second.cutLines,
    ]);
  });

  it("leaves them out where they would pass the longest text it takes", () => {
    const text = "x".repeat(1_499_990);
    // Two cut lines, the first drawn from near its change, around one that is as
    // long as they are drawn.
    const lines = (length: number) =>
      [
        [2, 1],
        [0, 0],
        [0, length - 3],
      ].map(([head, rest]) => ({
        marker: "+",
        head: "h".repeat(head),
        kept: "k",
        rest: "r".repeat(rest),
      }));
    const { rerender } = mount("");
    posted.length = 0;
    rerender(args(text, null, lines(11)));
    rerender(args(text, null, lines(10)));
    expect(posted.map((r) => r.cutLines)).toEqual([[], lines(10)]);
  });
});

describe("the highlight worker's answer", () => {
  it("counts for its own patch, not for another with the same hash", () => {
    expect(patch("aB")).toHaveLength(patch("ba").length);
    expect(djb2(patch("aB"))).toBe(djb2(patch("ba")));
    const { result, rerender } = mount(patch("aB"));
    const first = answer(0);
    expect(result.current).toBe(first);
    rerender(args(patch("ba")));
    expect(result.current).toBeNull();
    expect(posted.map((r) => r.hunkText)).toEqual([patch("aB"), patch("ba")]);
    const second = answer(1);
    expect(result.current).toBe(second);
  });

  it.each([
    ["old", { old: line("aB"), new: "x" }, { old: line("ba"), new: "x" }],
    ["new", { old: "x", new: line("aB") }, { old: "x", new: line("ba") }],
  ])(
    "counts for its own %s file, not for another with the same hash",
    (_side, before, after) => {
      expect(djb2(line("aB"))).toBe(djb2(line("ba")));
      const { result, rerender } = mount(patch("a"), before);
      const first = answer(0);
      expect(result.current).toBe(first);
      rerender(args(patch("a"), after));
      expect(result.current).toBeNull();
      expect(posted.map((r) => r.content)).toEqual([before, after]);
    },
  );

  it("stays for an equal text in another string and asks for nothing", () => {
    const { result, rerender } = mount(patch("a"));
    const first = answer(0);
    rerender(args(patch("a").split("").join("")));
    expect(result.current).toBe(first);
    expect(posted).toHaveLength(1);
  });

  it("is dropped when it comes after the patch has changed", () => {
    const { result, rerender } = mount(patch("a"));
    rerender(args(patch("b")));
    const second = answer(1);
    expect(result.current).toBe(second);
    answer(0);
    expect(result.current).toBe(second);
  });
});
