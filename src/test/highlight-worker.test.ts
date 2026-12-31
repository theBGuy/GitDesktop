import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FileTokens,
  FileWorkRequest,
  HighlightWorkRequest,
} from "@/features/diff/highlight-worker-shared";
import { djb2 } from "@/features/diff/highlight-worker-shared";
import { displayLine, type LineRun, runsOf } from "@/features/files/line-runs";

// Each case gets modules of its own: a worker starts with no grammar loaded,
// and which grammars are loaded is what some of these cases are about.
async function freshWorker() {
  vi.resetModules();
  const worker = await import("@/features/diff/highlight-worker");
  const shiki = await import("@/features/diff/shiki-highlighter");
  return { ...worker, ...shiki };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const request = (
  lang: string,
  text: string,
  tmGrammar: object | null = null,
): FileWorkRequest => ({ kind: "file", id: 1, lang, text, tmGrammar });

const always = () => true;

const runsByLine = (text: string, tokens: FileTokens | null) => {
  if (!tokens) throw new Error("no tokens");
  return text.split("\n").map((line, i) => runsOf(line, tokens, i));
};

const joined = (runs: readonly LineRun[]) => runs.map((r) => r.text).join("");

/** A TextMate grammar that colours the word `magic` as a keyword. */
const magicGrammar = {
  scopeName: "source.magic",
  patterns: [{ match: "\\bmagic\\b", name: "keyword.control.magic" }],
};

describe("a whole file's tokens", () => {
  it.each([
    ["src/features/repository/BranchSwitcher.tsx", "tsx"],
    ["src-tauri/src/github/pr.rs", "rust"],
  ])(
    "of %s join to its lines and equal one unbroken pass",
    async (file, lang) => {
      const { fileTokens, shikiLineTokens } = await freshWorker();
      const text = readFileSync(file, "utf8")
        .split(/\r?\n/)
        .map((line) => displayLine(line).text)
        .join("\n");
      const runs = runsByLine(
        text,
        await fileTokens(request(lang, text), always),
      );
      const wrong = text
        .split("\n")
        .filter((line, i) => joined(runs[i]) !== line);
      expect(wrong).toEqual([]);

      const colours = (parts: { length: number; color?: string }[]) =>
        parts.map((p) => `${p.color} `.repeat(p.length)).join("");
      const whole = shikiLineTokens(text, lang).lines;
      expect(whole.length).toBe(runs.length);
      const different = whole.filter(
        (line, i) =>
          colours(
            line.map((t) => ({ length: t.content.length, color: t.color })),
          ) !== colours(runs[i].map((r) => ({ length: r.text.length, ...r }))),
      );
      expect(different).toEqual([]);
    },
    120_000,
  );

  it("keeps a construct open from one chunk to the next", async () => {
    const { fileTokens } = await freshWorker();
    const text = `/*\n${"inside the comment\n".repeat(8_000)}*/ fn main() {}`;
    const runs = runsByLine(
      text,
      await fileTokens(request("rust", text), always),
    );
    const styles = new Set(
      runs.slice(1, -1).map((line) => JSON.stringify(line)),
    );
    expect([...styles]).toEqual([
      JSON.stringify([
        {
          text: "inside the comment",
          color: "var(--gd-syn-comment)",
          italic: true,
        },
      ]),
    ]);
    expect(runs.at(-1)?.at(-1)?.color).not.toBe("var(--gd-syn-comment)");
  });

  it.each([
    ["", [[]]],
    ["\n", [[], []]],
    ["\n\n", [[], [], []]],
  ])("counts the lines of %j", async (text, expected) => {
    const { fileTokens } = await freshWorker();
    const tokens = await fileTokens(request("rust", text), always);
    expect(runsByLine(text, tokens)).toEqual(expected);
    expect(tokens?.lineStarts.length).toBe(expected.length + 1);
  });

  it("colours with a custom TextMate grammar", async () => {
    const { fileTokens } = await freshWorker();
    const text = "some magic here";
    const [runs] = runsByLine(
      text,
      await fileTokens(request("spells", text, magicGrammar), always),
    );
    expect(runs.find((r) => r.text === "magic")?.color).toMatch(/^var\(--gd/);
    expect(joined(runs)).toBe(text);
  });

  it("answers null for a language it has no grammar for", async () => {
    const { fileTokens } = await freshWorker();
    expect(await fileTokens(request("nonsense", "a"), always)).toBeNull();
    expect(await fileTokens(request("constructor", "a"), always)).toBeNull();
    // A grammar Shiki refuses.
    expect(
      await fileTokens(request("broken", "a", { patterns: 3 }), always),
    ).toBeNull();
  });

  it("stops at the next chunk once it isn't wanted", async () => {
    const { fileTokens } = await freshWorker();
    const wanted = vi.fn(() => wanted.mock.calls.length < 3);
    const text = "let a = 1;\n".repeat(40_000);
    expect(await fileTokens(request("rust", text), wanted)).toBeNull();
    expect(wanted).toHaveBeenCalledTimes(3);
  });

  it("starts again when a diff's language replaces its grammar midway", async () => {
    const block = [
      '<script lang="ts">',
      "  let count: number = $state(0);",
      "</script>",
      "{#if count > 2}",
      "  <p class={count} on:click={() => count++}>{count + 1}</p>",
      "{/if}",
      "<style>",
      "  p { color: red; }",
      "</style>",
      "",
    ].join("\n");
    const text = block.repeat(500);
    expect(text.length).toBeGreaterThan(64_000);

    const undisturbed = await freshWorker();
    const expected = runsByLine(
      text,
      await undisturbed.fileTokens(request("svelte", text), always),
    );

    const { fileTokens, ensureBuiltinShikiLang, shikiGrammar } =
      await freshWorker();
    await ensureBuiltinShikiLang("svelte");
    const before = shikiGrammar("svelte");
    // The pause between the first two chunks lasts until MDX has loaded.
    const realTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementationOnce(((
      done: () => void,
    ) => {
      void ensureBuiltinShikiLang("mdx").then(() => realTimeout(done, 0));
      return 0;
    }) as unknown as typeof setTimeout);
    const disturbed = runsByLine(
      text,
      await fileTokens(request("svelte", text), always),
    );
    expect(shikiGrammar("svelte")).not.toBe(before);
    const different = disturbed.filter(
      (line, i) => JSON.stringify(line) !== JSON.stringify(expected[i]),
    );
    expect(different.length).toBe(0);
  }, 60_000);
});

describe("a diff's request", () => {
  const diffRequest: HighlightWorkRequest = {
    id: 7,
    filePath: "a.rs",
    lang: "rust",
    hunkText: "@@ -1,2 +1,2 @@\n fn main() {\n-    1\n+    2\n",
    content: { old: "fn main() {\n    1\n}\n", new: "fn main() {\n    2\n}\n" },
    tmGrammar: null,
  };

  it("answers each side's hash and tree", async () => {
    const { handle, shikiDiffHighlighter } = await freshWorker();
    const answer = await handle(diffRequest);
    const highlighter = shikiDiffHighlighter();
    const expected = ["old", "new"].map((side) => {
      const raw = diffRequest.content?.[side as "old" | "new"] ?? "";
      const ast = highlighter.getAST(raw, "a.rs", "rust");
      // The diff library numbers the tree it was handed in place.
      highlighter.processAST(ast);
      return { rawHash: djb2(raw), ast };
    });
    expect(answer).toEqual({ sides: expected });
    expect(answer?.sides[0].ast.children.length).toBeGreaterThan(3);
  });

  describe("beside file requests", () => {
    interface Posted {
      message: { id: number; kind?: string; result: unknown };
      transfer?: ArrayBuffer[];
    }

    /** The worker's own message handler, with its replies collected. */
    async function workerScope() {
      const posted: Posted[] = [];
      const scope = {
        onmessage: null as ((e: { data: unknown }) => void) | null,
        postMessage: (
          message: Posted["message"],
          options?: { transfer: ArrayBuffer[] },
        ) => {
          posted.push({ message, transfer: options?.transfer });
        },
      };
      vi.stubGlobal("self", scope);
      vi.stubGlobal("document", undefined);
      await freshWorker();
      vi.stubGlobal("document", window.document);
      return { posted, send: (data: unknown) => scope.onmessage?.({ data }) };
    }

    const long = "let a = 1;\n".repeat(60_000);

    it("replies without a kind, ahead of a long file", async () => {
      const { posted, send } = await workerScope();
      send({ ...request("rust", long), id: 1 });
      send(diffRequest);
      await vi.waitFor(() => expect(posted).toHaveLength(2), 30_000);
      expect(Object.keys(posted[0].message)).toEqual(["id", "result"]);
      expect(posted[0].message.id).toBe(7);
      expect(posted[0].message.result).not.toBeNull();
      expect(posted[1].message).toMatchObject({ kind: "file", id: 1 });
    }, 40_000);

    it("hands over a file's three buffers", async () => {
      const { posted, send } = await workerScope();
      send({ ...request("rust", "fn main() {}"), id: 3 });
      await vi.waitFor(() => expect(posted).toHaveLength(1), 30_000);
      const { message, transfer } = posted[0];
      const tokens = message.result as FileTokens;
      expect(transfer).toEqual([
        tokens.lineStarts.buffer,
        tokens.ends.buffer,
        tokens.styles.buffer,
      ]);
    }, 40_000);

    it("replies null when it can't colour a file", async () => {
      const { posted, send } = await workerScope();
      send({ ...request("nonsense", "a"), id: 4 });
      await vi.waitFor(() => expect(posted).toHaveLength(1), 30_000);
      expect(posted[0].message).toEqual({ kind: "file", id: 4, result: null });
    }, 40_000);

    it("sends nothing for a cancelled file, and still answers the next", async () => {
      const { posted, send } = await workerScope();
      send({ ...request("rust", long), id: 1 });
      send({ kind: "cancelFile", id: 1 });
      send(diffRequest);
      // As long as the cancelled one and behind it, so an answer to that would be in by then.
      send({ ...request("rust", long), id: 2 });
      await vi.waitFor(
        () => expect(posted.map((p) => p.message.id)).toContain(2),
        30_000,
      );
      expect(posted.map((p) => p.message.id).sort()).toEqual([2, 7]);
    }, 40_000);
  });
});
