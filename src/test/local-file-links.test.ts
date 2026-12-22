import { describe, expect, it } from "vitest";
import { withoutLocalFileLinks } from "@/lib/ai/local-file-links";

const same = (name: string, text: string) => [name, text, text] as const;

describe("withoutLocalFileLinks", () => {
  it.each([
    ["a link", "See [src/a.ts](file:///x/src/a.ts).", "See src/a.ts."],
    ["a start line", "[src/a.ts](file:///x/a.ts#L5)", "src/a.ts:5"],
    ["a range", "[src/a.ts](file:///x/a.ts#L5-L8)", "src/a.ts:5-8"],
    ["a short range", "[src/a.ts](file:///x/a.ts#L5-8)", "src/a.ts:5-8"],
    ["a line the label has", "[a.ts:5](file:///x/a.ts#L5-L8)", "a.ts:5"],
    ["a longer number", "[a.ts:55](file:///x/a.ts#L5)", "a.ts:55:5"],
    ["a code-span label", "[`src/a.ts`](file:///x/a.ts#L5)", "`src/a.ts`:5"],
    [
      "a drive-path label",
      "[C:\\Users\\me\\a.ts](file:///C:/Users/me/a.ts#L5)",
      "a.ts:5",
    ],
    ["a home-path label", "[`/home/me/a.ts`](file:///home/me/a.ts)", "`a.ts`"],
    [
      "a file-URL label",
      "[file:///C:/Users/me/a.ts#L5](file:///C:/Users/me/a.ts#L5)",
      "a.ts:5",
    ],
    [
      "a home-path label with its line",
      "[/Users/me/a.ts:5](file:///Users/me/a.ts#L5)",
      "a.ts:5",
    ],
    [
      "a home-path label of an encoded URL",
      "[/home/me/a b.ts](file:///home/me/a%20b.ts)",
      "a b.ts",
    ],
    [
      "a route label",
      "[/api/users](file:///C:/Users/me/repo/src/a.ts#L5) returns",
      "/api/users:5 returns",
    ],
    [
      "a finding that opens like a definition",
      "[1]: file:///C:/Users/me/repo/src/a.ts - the handler leaks a socket",
      "[1]: a.ts - the handler leaks a socket",
    ],
    [
      "titled definitions",
      '[a][1] [b][2]\n\n[1]: file:///x/a "T"\n[2]: <file:///x/b c> (T)\n',
      "a b\n\n",
    ],
    ["a code-span URL label", "[`file:///x/a.ts`](file:///x/a.ts)", "`a.ts`"],
    ["an empty label", "[](file:///x/a%20b.ts)", "a b.ts"],
    ["an angle destination", "[l](<file:///x/a b.ts>)", "l"],
    ["a titled destination", '[l](file:///x/a.ts "A (b) c") z', "l z"],
    ["a titled angle destination", "[l](<file:///x/a.ts> 'T') z", "l z"],
    ["a percent-encoded path", "[l](file:///C%3A/a%20b.ts#L2)", "l:2"],
    ["raw spaces", "[l](file:///C:/Users/Jo Li/a.ts) z", "l z"],
    ["balanced parentheses", "[l](file:///x/(app)/a.ts) z", "l z"],
    ["an upper-case scheme", "[l](FILE:///x/a.ts#L5)", "l:5"],
    ["an image", "![alt](file:///x/a.png) z", "alt z"],
    [
      "an image inside a web link",
      "[![alt](file:///x/a.png)](https://e.test)",
      "[alt](https://e.test)",
    ],
    ["a cut-off link", "See [a.ts](file:///C:/Users/me/re", "See a.ts"],
    [
      "two links on a line",
      "[a](file:///x/a#L1) and [b](file:///x/b)",
      "a:1 and b",
    ],
    ["a list item", "- [a](file:///x/a)\n  - [b](file:///x/b)", "- a\n  - b"],
    [
      "a table cell",
      "| File | Why |\n| --- | --- |\n| [a](file:///x/a#L5) | y |",
      "| File | Why |\n| --- | --- |\n| a:5 | y |",
    ],
    ["a quote", "> [a](file:///x/a)", "> a"],
    ["CRLF text", "[a](file:///x/a)\r\n\r\nb\r\n", "a\r\n\r\nb\r\n"],
    [
      "a bare drive URL",
      "at file:///C:/Users/me/a.ts#L5-L8, then",
      "at a.ts:5-8, then",
    ],
    ["a bare macOS URL", "(file:///Users/me/a.ts)", "(a.ts)"],
    ["a bare Linux URL with a host", "file://localhost/home/me/a.ts", "a.ts"],
    ["a bare root URL", "file:///root/a%20b.ts.", "a b.ts."],
    ["an autolink", "<file:///C:/Users/me/a b.ts#L5>", "a b.ts:5"],
    ["an unclosed autolink", "<file:///C:/Users/me/a.ts b", "<a.ts b"],
    ["a home folder alone", "file:///C:/Users/evan", "~"],
    [
      "reference links",
      "[a.ts][1], [b][], [b]\n\n[1]: file:///C:/Users/me/a.ts#L5\n[B]: <file:///x/b>\n",
      "a.ts:5, b, b\n\n",
    ],
    [
      "a link after a code fence",
      "```\n[a](file:///x)\n```\n[a](file:///x)",
      "```\n[a](file:///x)\n```\na",
    ],
    ...["", "md", "Markdown", "text"].map((info) => [
      `a whole text in a fence labelled "${info}"`,
      `\`\`\`${info}\n# T\n\n[a](file:///x#L5)\n\`\`\`\n`,
      `\`\`\`${info}\n# T\n\na:5\n\`\`\`\n`,
    ]),
    [
      "a CRLF whole fence",
      "```\r\n[a](file:///x)\r\n```\r\n",
      "```\r\na\r\n```\r\n",
    ],
    [
      "a Markdown file with its own fence in one fence",
      "```md\n[a](file:///x)\n```sh\nls file:///C:/Users/me/a\n```\n[b](file:///x)\n```",
      "```md\na\n```sh\nls file:///C:/Users/me/a\n```\nb\n```",
    ],
    [
      "only the prose between two fences",
      "```\n[a](file:///x)\n```\n[b](file:///x)\n```\n[c](file:///x)\n```",
      "```\n[a](file:///x)\n```\nb\n```\n[c](file:///x)\n```",
    ],
    [
      "a link after a stray backtick in another item",
      "- a ` b\n- [a](file:///x) `",
      "- a ` b\n- a `",
    ],
    [
      "an escaped bracket",
      "\\[x](file:///etc/a) [b](file:///etc/a)",
      "\\[x](file:///etc/a) b",
    ],
  ])("cleans %s", (_name, text, expected) => {
    expect(withoutLocalFileLinks(text)).toBe(expected);
  });

  const path = "C:/Users/Jo/my_repo/a_b.ts";
  const wrappers = ["*", "**", "***", "_", "__", "~~", "`", "``"]
    .concat("**`", "_**", "~~*`")
    .map((open) => [open, [...open].reverse().join("")]);

  it.each([
    ...wrappers.flatMap(([open, close]) => [
      [
        `an absolute label in ${open}`,
        `[${open}${path}${close}](file:///${path})`,
        `${open}a_b.ts${close}`,
      ],
      [
        `an absolute label in ${open} with a line`,
        `[${open}${path}${close}](file:///${path}#L3)`,
        `${open}a_b.ts${close}:3`,
      ],
    ]),
    [
      "a bold absolute label that holds its line",
      `[**${path}:3**](file:///${path}#L3)`,
      "**a_b.ts:3**",
    ],
    ...["**", "`", "**`", "_"].flatMap((open) =>
      [":3", " (line 3)", "#L3-L9"].map((tail) => {
        const close = [...open].reverse().join("");
        return [
          `an absolute label in ${open} followed by ${tail}`,
          `[${open}${path}${close}${tail}](file:///${path}#L3)`,
          `${open}a_b.ts${close}${tail}`,
        ];
      }),
    ),
    ["an unmatched wrapper", `[**${path}](file:///${path}#L3)`, `**${path}:3`],
    [
      "two bold paths in one label",
      "[**/x/y/a** and **/x/y/b**](file:///x/y/b)",
      "**/x/y/a** and **/x/y/b**",
    ],
    [
      "two underscore paths in one label",
      "[_/x/y/a_, _/x/y/b_](file:///x/y/b)",
      "_/x/y/a_, _/x/y/b_",
    ],
    [
      "a bold relative label",
      "[**src/a.ts**](file:///x/src/a.ts)",
      "**src/a.ts**",
    ],
    [
      "a bold route label",
      "[**/api/users**](file:///C:/Users/me/repo/src/a.ts)",
      "**/api/users**",
    ],
    ...["v2.ts", "2024/notes-2.md", "step-2/run.sh", "html2", "src/L2"].flatMap(
      (name) => [
        [
          `the number in ${name}`,
          `[${name}](file:///x/${name}#L2)`,
          `${name}:2`,
        ],
        [
          `the number in ${name} with a range`,
          `[${name}](file:///x/${name}#L2-L6)`,
          `${name}:2-6`,
        ],
      ],
    ),
    [
      "a column that equals the line",
      "[a.ts:12:5](file:///x/a.ts#L5)",
      "a.ts:12:5:5",
    ],
    ...[
      "a.ts:5",
      "`a.ts:5`",
      "**a.ts**:5",
      "a.ts:5-8",
      "a.ts:5:3",
      "a.ts#L5",
      "a.ts#L5-L8",
      "a.ts L5",
      "L5",
      "line 5",
      "a.ts (line 5)",
      "a.ts, lines 5–8",
      "**lines 5 to 8**",
      "5",
    ].map((label) => [
      `the line already in ${label}`,
      `[${label}](file:///x/a.ts#L5-L8)`,
      label,
    ]),
    [
      "two levels of parentheses",
      "[a](file:///C:/Users/Jo/repo/(one(two))/a.ts) z",
      "a z",
    ],
    [
      "two levels of parentheses with a line",
      "[a](file:///C:/Users/Jo/repo/(one(two))/a.ts#L4) z",
      "a:4 z",
    ],
    ["three levels of parentheses", "[a](file:///x/(b(c(d)))/a.ts) z", "a z"],
    [
      "three levels of parentheses with a line",
      "[a](file:///x/(b(c(d)))/a.ts#L4) z",
      "a:4 z",
    ],
    [
      "a nested destination cut off by the end",
      "See [a](file:///C:/Users/Jo/repo/(one(two",
      "See a",
    ],
    [
      "nested prose after an unclosed parenthesis",
      "[a](file:///x/(b/a.ts) and (this (too)) stays",
      "[a](file:///x/(b/a.ts) and (this (too)) stays",
    ],
  ])("cleans %s, and once is enough", (_name, text, expected) => {
    const cleaned = withoutLocalFileLinks(text);
    expect(cleaned).toBe(expected);
    expect(withoutLocalFileLinks(cleaned)).toBe(cleaned);
  });

  it.each(["", " and "])("keeps a link after an unclosed one and %j", (gap) => {
    const unclosed = `[a](file:///x/(b/a.ts)${gap}`;
    expect(withoutLocalFileLinks(`${unclosed}[c](file:///x/(d)/c.ts)`)).toBe(
      `${unclosed}c`,
    );
  });

  it("reads parentheses up to the nesting limit", () => {
    const nested = (depth: number) =>
      `[a](file:///x/${"(".repeat(depth)}${")".repeat(depth)}/a.ts) z`;
    expect(withoutLocalFileLinks(nested(32))).toBe("a z");
    expect(withoutLocalFileLinks(nested(33))).toBe(nested(33));
  });

  it.each([
    same("a code fence", "Text\n\n```ts\n[a](file:///x)\n```\n"),
    same("a tilde fence", "~~~\nfile:///C:/Users/me/a.ts\n```\n~~~"),
    same("a fence in a list item", "- ```\n  [a](file:///x)\n  ```\n"),
    same("an unclosed fence", "Text\n```\n[a](file:///x)"),
    same("an inline code span", "Use `[a](file:///x)` here"),
    same("a double-backtick span", "``a ` [a](file:///C:/x)``"),
    same("a whole text fenced as code", "```ts\n[a](file:///x)\n```"),
    same(
      "a code-labelled whole fence with a nested one",
      "```mdx\n```sh\nls\n```\n[a](file:///x)\n```",
    ),
    same(
      "a File: line shaped like a definition",
      "[P1]: File: src/a.ts leaks the handle.\nNext line.",
    ),
    same(
      "a File: note in parentheses",
      "[P1](File: src/a.ts, line 5) Missing await",
    ),
    same("a system path in prose", "reads file:///etc/passwd, <file:///etc/x>"),
    same("a web link", "[a](https://e.test?u=file:///C:/Users/me/a) file:"),
    same("a relative link", "[a](src/a.ts) and file: b"),
    same("another scheme's reference", "[a][1] file:\n\n[1]: https://e.test\n"),
    same("a longer word", "profile:///C:/x"),
    same("text with no file URL", "[a](b) \\ `c` [[["),
  ])("leaves %s unchanged", (_name, text, expected) => {
    expect(withoutLocalFileLinks(text)).toBe(expected);
  });

  it.each([
    "[",
    "![",
    "[a](file:///",
    "[a](file:///x ",
    '[a](file:///x "',
    "[a](<file:///",
    "[a](file:///x (",
    "[a](file:///C:/(",
    "[a](file:///C:/((((",
    "<file:///C:/",
    "file:///C:/(",
    "` `` ``` ",
    "]( ",
    "> ",
    "- ",
  ])("stays linear on a 200 KB run of %j", (unit) => {
    const text = `file: ${unit.repeat(Math.ceil(200_000 / unit.length))}`;
    const started = performance.now();
    withoutLocalFileLinks(text);
    expect(performance.now() - started).toBeLessThan(900);
  });

  it.each(["", "**", "`"])("stays fast on nested links in %j", (mark) => {
    const text = `${`[${mark}`.repeat(4000)}a${`${mark}](file:///C:/a.ts#L1)`.repeat(4000)}`;
    const started = performance.now();
    withoutLocalFileLinks(text);
    expect(performance.now() - started).toBeLessThan(900);
  });
});
