import { Lexer } from "marked";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createLocalLinkCleaner,
  type UserFolders,
  withoutLocalFileLinks,
} from "@/lib/ai/local-file-links";
import {
  extractPlanDraft,
  extractResearchReport,
  splitCommitMessage,
} from "@/lib/ai/prompt";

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
    [
      "a home-path label",
      "[`/home/me/a.ts`](file:///home/me/a.ts)",
      "`.../a.ts`",
    ],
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
    [
      "a code-span URL label",
      "[`file:///x/a.ts`](file:///x/a.ts)",
      "`.../a.ts`",
    ],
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
      "a whole text in a fence with a code label and a nested one",
      "```mdx\n```sh\nls file:///C:/Users/me/a\n```\n[a](file:///x)\n```",
      "```mdx\n```sh\nls file:///C:/Users/me/a\n```\na\n```",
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
  /** In code a file outside every known folder starts with a sign. */
  const named = (open: string, name: string) =>
    open + (open.includes("`") ? `.../${name}` : name);

  it.each([
    ...wrappers.flatMap(([open, close]) => [
      [
        `an absolute label in ${open}`,
        `[${open}${path}${close}](file:///${path})`,
        `${named(open, "a_b.ts")}${close}`,
      ],
      [
        `an absolute label in ${open} with a line`,
        `[${open}${path}${close}](file:///${path}#L3)`,
        `${named(open, "a_b.ts")}${close}:3`,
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
          `${named(open, "a_b.ts")}${close}${tail}`,
        ];
      }),
    ),
    ["an unmatched wrapper", `[**${path}](file:///${path}#L3)`, "**a_b.ts:3"],
    [
      "two bold paths in one label",
      "[**/x/y/a** and **/x/y/b**](file:///x/y/b)",
      "**/x/y/a** and **b**",
    ],
    [
      "two underscore paths in one label",
      "[_/x/y/a_, _/x/y/b_](file:///x/y/b)",
      "_/x/y/a_, _b_",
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
      "the line already in code",
      "[`a.ts:5`](file:///x/a.ts#L5-L8)",
      "`.../a.ts:5`",
    ],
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
      "a and (this (too)) stays",
    ],
  ])("cleans %s, and once is enough", (_name, text, expected) => {
    const cleaned = withoutLocalFileLinks(text);
    expect(cleaned).toBe(expected);
    expect(withoutLocalFileLinks(cleaned)).toBe(cleaned);
  });

  it.each(["", " and "])("keeps a link after an unclosed one and %j", (gap) => {
    const unclosed = `[a](file:///x/(b/a.ts)${gap}`;
    expect(withoutLocalFileLinks(`${unclosed}[c](file:///x/(d)/c.ts)`)).toBe(
      `a${gap}c`,
    );
  });

  it("reads parentheses at any depth", () => {
    const nested = (depth: number) =>
      `[a](file:///x/${"(".repeat(depth)}${")".repeat(depth)}/a.ts) z`;
    expect(withoutLocalFileLinks(nested(32))).toBe("a z");
    expect(withoutLocalFileLinks(nested(33))).toBe("a z");
  });

  it.each([
    ["a macOS path", "[a](/Users/me/a.ts:5)", "a:5"],
    ["a drive path", "[a](C:/Users/me/a.ts)", "a"],
    ["an encoded drive path", "[a](vscode://file/c%3A/x/a.ts:5)", "a:5"],
    ["an editor link", "[a](vscode://file/C:/Users/me/a.ts:5)", "a:5"],
    [
      "an editor parameter",
      "[](idea://open?file=/Users/me/a.ts&line=5)",
      "a.ts:5",
    ],
    [
      "an editor's line parameter behind a label",
      "[Foo](idea://open?line=5&file=/Users/me/a.ts) [a.ts:5](idea://open?file=C:/x/a.ts&line=5&column=2)",
      "Foo:5 a.ts:5",
    ],
    [
      "a bare editor's parameters",
      "See idea://open?file=/Users/me/a.ts&line=5&project=x.y. Or `a`, idea://open?file=/Users/me/Makefile&line=5, b",
      "See a.ts:5. Or `a`, Makefile:5, b",
    ],
    ["a scheme that lost a letter", "[a](fil:///C:/x/a.ts)", "a"],
    ["a Linux path", "[app.py](/home/me/app/app.py:12)", "app.py:12"],
    ["a root path", "[a](/root/a.ts)", "a"],
    ["a Git Bash path", "[a](/c/Users/me/a.ts#L5)", "a:5"],
    ["a WSL path", "[](/mnt/c/Users/me/a.ts)", "a.ts"],
    ["a UNC path", "[a](\\\\host\\share\\(x)\\a.ts)", "a"],
    ["a line after a file URL", "[x](file:///C:/Users/me/a.ts:5)", "x:5"],
    ["a line and column", "[x](C:/x/a.ts:5:2)", "x:5"],
    ["a range after a path", "[x](C:/x/a.ts:5-8)", "x:5-8"],
    ["a backslash path", "[a](C:\\Users\\me\\(x)\\a.ts:5)", "a:5"],
    ["a home folder", "[](/Users/me/)", "~"],
    [
      "a home folder with doubled backslashes",
      "[C:\\\\Users\\\\me](C:\\\\Users\\\\me)",
      "~",
    ],
    [
      "a bare URL with a space",
      "see file:///C:/Users/John Doe/a.ts now",
      "see a.ts now",
    ],
    [
      "two bare URLs joined by a comma",
      "file:///C:/Users/me/a.ts,file:///C:/Users/me/b.ts",
      "a.ts,b.ts",
    ],
    [
      "a bare URL before a path in prose",
      "see file:///C:/x/a.ts, src/b.ts",
      "see a.ts, src/b.ts",
    ],
    ["a bare editor URL", "at vscode://file/C:/x/a.ts:5.", "at a.ts:5."],
    [
      "a folder's URL before words with a slash",
      "See file:///C:/Users/me/repo and/or the docs",
      "See repo and/or the docs",
    ],
    [
      "a folder's URL before a slash word that ends the text",
      "See file:///C:/Users/me/repo read/write.",
      "See repo read/write.",
    ],
    [
      "an unclosed link to a folder before a slash word",
      "[a](C:/repo read/write access is needed",
      "a read/write access is needed",
    ],
    [
      "a folder's URL before the words that end the text",
      "See file:///C:/x/repo read/write",
      "See repo read/write",
    ],
    [
      "a home folder before a last word",
      "See file:///C:/Users/me now",
      "See ~ now",
    ],
    [
      "a folder's URL before and/or and a path",
      "See file:///C:/x/repo and/or src/a.ts now",
      "See repo and/or src/a.ts now",
    ],
    [
      "a home folder before a bold and/or",
      "See file:///C:/Users/me **and/or** src/a.ts",
      "See ~ **and/or** src/a.ts",
    ],
    [
      "and/or after a folder that goes on",
      "See file:///C:/x/My Work/repo and/or src/a.ts now",
      "See My Work/repo and/or src/a.ts now",
    ],
    [
      "and/or in an unclosed destination",
      "[a](C:/x/repo and/or b.ts) z",
      "a and/or b.ts) z",
    ],
    [
      "a folder's URL before a slash word with a link on it",
      "See file:///C:/x/repo read/write[1](https://e.test/a) now",
      "See repo read/write[1](https://e.test/a) now",
    ],
    [
      "a folder's URL before a slash word and a cut-off image",
      "See file:///C:/x/repo read/write ![src/a.ts](file:///C:/x/a",
      "See repo read/write src/a.ts",
    ],
    [
      "a path label before a cut-off path with a space",
      "[/root/My Work/(b)/c.ts](/root/My Work/(b",
      "My Work/(b)/c.ts Work/(b",
    ],
    [
      "a folder with a space before the file's own",
      "See file:///C:/Users/me/My Projects/app/a.ts now",
      "See My Projects/app/a.ts now",
    ],
    [
      "two folders with a space in a row",
      "See file:///C:/Users/me/My Work/Old Files/a.ts now",
      "See My Work/Old Files/a.ts now",
    ],
    [
      "a folder with a space that no file name follows",
      "See file:///C:/Users/me/My Projects/app now",
      "See My Projects/app now",
    ],
    [
      "a URL that ends a sentence before a path",
      "See file:///C:/Users/me/a.ts. src/b.ts leaks",
      "See a.ts. src/b.ts leaks",
    ],
    [
      "a URL right after a bold word",
      "**Path**file:///C:/Users/me/a.ts",
      "**Path**a.ts",
    ],
    [
      "a folder's URL before a bold path",
      "See file:///C:/Users/me/repo **/x/b.ts** leaks",
      "See repo **/x/b.ts** leaks",
    ],
    [
      "an account name with a space before a folder",
      "See file:///C:/Users/John Doe/repo now",
      "See repo now",
    ],
    [
      "a bare URL in a tag",
      '<a href="file:///C:/x/a.ts#L4">[x]</a>',
      '<a href="a.ts:4">[x]</a>',
    ],
    [
      "a line and column in a label",
      "[/home/Jo/a.ts:4:2](file:///home/Jo/a.ts#L4C2)",
      "a.ts:4:2",
    ],
    [
      "a line and column in a bold label",
      "[**/home/Jo/a.ts:4:2**](file:///home/Jo/a.ts#L4C2)",
      "**a.ts:4:2**",
    ],
    [
      "a bold path before its line",
      "[**C:/Users/Jo/a.ts** (line **4**)](file:///C:/Users/Jo/a.ts#L4)",
      "**a.ts** (line **4**)",
    ],
    [
      "two emphasized paths joined by a comma",
      "[_C:/repo/a.ts_,_C:/repo/b.ts_](file:///C:/repo/b.ts)",
      "_a.ts_,_b.ts_",
    ],
    [
      "a label path with spaces",
      "[/home/Jo Li/my a.ts:5](</home/Jo Li/my a.ts:5>)",
      "my a.ts:5",
    ],
    [
      "a label folder with a space",
      "[/home/Jo Li/app](/home/Jo Li/app/a.ts)",
      "app",
    ],
    [
      "a route label that ends the link's path",
      "[/api/users](file:///C:/Users/me/repo/src/api/users.ts)",
      "/api/users",
    ],
    [
      "a link in the label of a web link",
      "[see [a](C:/x/a.ts)](https://e.test/?u=C:/x)",
      "[see a](https://e.test/?u=C:/x)",
    ],
    [
      "a web image in the label",
      "[![b](https://e.test/?u=C:/x/b.svg) C:/x/a](C:/x/a.ts)",
      "![b](https://e.test/?u=C:/x/b.svg) a",
    ],
    [
      "a link after one without its parenthesis",
      "See [a](file:///C:/x/a.ts and [b](file:///C:/x/b.ts#L5) for details.",
      "See a and b:5 for details.",
    ],
    [
      "brackets and parentheses in a folder",
      "[a](file:///C:/repo/[slug](foo(bar))/a.ts#L4)",
      "a:4",
    ],
    [
      "an angle bracket that never closes",
      '[l](<file:///C:/Users/me/a.ts "T"). Next [m](https://e.test) end',
      "l. Next [m](https://e.test) end",
    ],
    [
      "an angle destination without its parenthesis",
      "[l](<C:/Users/Jo Li/a.ts> and more",
      "l and more",
    ],
    [
      "prose in an unclosed destination",
      "[a](C:/x/a.ts and b.ts) z",
      "a and b.ts) z",
    ],
    [
      "code after an unclosed destination",
      "[a](C:/repo `x` b.ts) z",
      "a `x` b.ts) z",
    ],
    ["a home folder with a space", "[docs](C:/Users/Jo Li) z", "docs z"],
    [
      "only the folder after an escaped bracket",
      "\\[x](C:/Users/me/a.ts#L3) z",
      "\\[x](a.ts:3) z",
    ],
    [
      "a reference with emphasis marks in its name",
      "[a*b][x_y]\n\n[x_y]: C:/x/a.ts:3 'T'\n",
      "a*b:3\n\n",
    ],
    ["a link cut off in its path", "[/home/me/a.ts](file:///home/m", "a.ts"],
    ["a line cut off", "[a](C:/x/a.ts:1", "a"],
    ["an anchor cut off", "[a](C:/x/a.ts#L", "a"],
    [
      "a definition before its use in CRLF text",
      "[1]: C:/x/a.ts\r\n\r\n- [a][1]\r\n> [b][1]\r\n",
      "\r\n- a\r\n> b\r\n",
    ],
  ])("cleans %s, and once is enough", (_name, text, expected) => {
    const cleaned = withoutLocalFileLinks(text);
    expect(cleaned).toBe(expected);
    expect(withoutLocalFileLinks(cleaned)).toBe(cleaned);
  });

  it("shows no home folder at any cut of a link", () => {
    const link = "[**/home/zz/a.ts**](</home/zz/a.ts#L5> 'T')";
    const own = { projects: [], home: "/home/zz" };
    for (let end = 1; end <= link.length; end++)
      expect(withoutLocalFileLinks(link.slice(0, end), own)).not.toContain(
        "zz",
      );
    expect(withoutLocalFileLinks(link, own)).toBe("**~/a.ts**:5");
  });

  it.each([
    [
      "a line and what follows it",
      "file:///C:/x/a.ts:12/40 file:///C:/x/Makefile:12/40",
      "a.ts:12/40 Makefile:12/40",
    ],
    [
      "a folder in quotes or emphasis",
      "'file:///C:/x/repo' 'file:///C:/Users/me' _file:///C:/x/repo/_ **file:///C:/x/repo**",
      "'repo' '~' _repo/_ **repo**",
    ],
    [
      "an account before words that are no path",
      "file:///C:/Users/me: src/a.ts file:///C:/Users/me read[1](https://e.test/a)",
      "~: src/a.ts ~ read[1](https://e.test/a)",
    ],
    ["a line and column", "file:///C:/x/a.ts:12:5", "a.ts:12:5"],
    [
      "a file name before a mark",
      "file:///C:/x/a.ts,b/c.ts file:///C:/x/a.ts's/b file:///C:/x/a.ts(5)/b file:///C:/x/a.ts—it/b",
      "a.ts,b/c.ts a.ts's/b a.ts(5)/b a.ts—it/b",
    ],
    [
      "a line before a mark",
      "file:///C:/x/a.ts#L5—it leaks/x file:///C:/x/a.ts#L5。这里/有问题 “file:///C:/x/a.ts#L5”",
      "a.ts:5—it leaks/x a.ts:5。这里/有问题 “a.ts:5”",
    ],
    [
      "a folder before a mark",
      "file:///C:/x/repo，见/b file:///C:/x/my,repo/a.ts",
      "repo，见/b my,repo/a.ts",
    ],
    [
      "a name with dots and brackets",
      "file:///C:/x/[...slug].tsx file:///C:/x/(v1.x)/a.ts file:///C:/x/page.test.tsx file:///C:/x/größe.v1.ts",
      "[...slug].tsx a.ts page.test.tsx größe.v1.ts",
    ],
    [
      "a folder before words with a separator",
      "file:///C:/x/repo src/lib/x.ts",
      "repo src/lib/x.ts",
    ],
    [
      "an unclosed link to a folder with a space",
      "See [a](C:/Users/me/My Projects/app/a.ts now",
      "See a Projects/app/a.ts now",
    ],
    [
      "two URLs without a space between them",
      "vscode://file/C:/x/a.ts,file:///C:/Users/Evan/b.ts",
      "a.ts,b.ts",
    ],
    [
      "two quoted URLs without a space between them",
      "'vscode://file/C:/x/a.ts','vscode://file/C:/Users/Evan/b.ts:7'",
      "'a.ts','b.ts:7'",
    ],
    [
      "two editor parameters without a space between them",
      "idea://open.do:80/?file=/Users/me/a.ts,idea://open?file=/Users/me/b.ts",
      "a.ts,b.ts",
    ],
    [
      "a URL in the parameter of another",
      "zed://open?url=file:///C:/x/a.ts",
      "zed://open?url=a.ts",
    ],
    [
      "a line and what follows it in a label",
      "[a.ts:12/40](C:/x/a.ts#L12) [C:/x/a.ts:12/40](C:/x/a.ts#L12)",
      "a.ts:12/40 a.ts:12/40",
    ],
    [
      "a path before the next link",
      "file:///C:/x/repo[1](C:/x/b c.ts) [C:/x/repo[1](https://e.test)](C:/y/b.ts)",
      "repo1 repo[1](https://e.test)",
    ],
    [
      "a folder that ends in a separator",
      "file:///C:/x/repo/ [C:/x/repo/🚀/a.ts](C:/y/b.ts)",
      "repo/ repo/🚀/a.ts",
    ],
    [
      "an escaped mark in a path",
      "[](/home/me/a\\_b.ts) [a\\_b.ts](/home/me/a\\_b.ts)",
      "a_b.ts a\\_b.ts",
    ],
    ["marks in a path with backslashes", "[](C:\\x\\_a\\(b)\\_c.ts)", "_c.ts"],
    [
      "an account with something in it",
      "[a](/home/me/a.ts) [](/Users/me/) [a](vscode:///home/me/a.ts) [a](vscode://vscode-remote/wsl+Ubuntu/home/me/a.ts) [a](idea://open?file=/home/me/a.ts)",
      "a ~ a a a",
    ],
    [
      "a link after a fence that its quote closes",
      "> ```\n> C:/x\n[a](C:/x/a.ts)",
      "> ```\n> C:/x\na",
    ],
  ])("ends a path after %s, and once is enough", (_name, text, expected) => {
    const cleaned = withoutLocalFileLinks(text);
    expect(cleaned).toBe(expected);
    expect(withoutLocalFileLinks(cleaned)).toBe(cleaned);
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
    same(
      "a repository route",
      "[Issue](/owner/repo/issues/5) and [api](/api/users)",
    ),
    same(
      "relative links",
      "[a](src/home/x.ts), [b](~/x), [c](/home), [d](#L5)",
    ),
    same(
      "a plain path in prose",
      "Text about C:/Users/x/AppData and `/home/runner/work`",
    ),
    same(
      "a web address that holds a path",
      "https://e.test/?u=file:///C:/Users/me/a",
    ),
    same(
      "a remote with a home folder",
      "clone ssh://git@e.test/home/git/r.git",
    ),
    same(
      "a home path that is not the link's",
      "[/home/x/b.ts](https://e.test) z",
    ),
    same("a label cut off", "See [C:/Users/me/a.ts and"),
    same("a link cut off at its bracket", "[/home/me/a.ts]"),
    same("a link cut off in its scheme", "[/home/me/a.ts](fil"),
    same(
      "a path after an unmatched bracket",
      "Reads the range [0, n) from C:/Windows/System32/x.dll here",
    ),
    same(
      "links to a path on another host",
      "[a](s3://bucket/home/x.csv) [b](ssh://git@e.test/home/git/r.git) [c](ftp://h/home/x/y) [d](gs://b/home/x)",
    ),
    same(
      "a site's pages under /home",
      "[User guide](/home/guide) [Home](/home/index.html) [Users](/Users/list)",
    ),
    same(
      "a web address with a local URL in it, in a tag",
      '<a href="https://e.test/?u=file:///C:/Users/me/a">x</a>',
    ),
    same("text with no file URL", "[a](b) \\ `c` [[["),
  ])("leaves %s unchanged", (_name, text, expected) => {
    expect(withoutLocalFileLinks(text)).toBe(expected);
  });

  const PROJECT = "C:/ProjectRepos/app";
  const HOME = "C:/Users/Jo Li";
  const SHARE = "\\\\wsl.localhost\\Ubuntu\\home\\me\\app";
  const windows = { projects: [PROJECT], home: HOME };
  const project = (...projects: string[]) => ({ projects, home: null });
  const homeAt = (home: string) => ({ projects: ["/srv/app"], home });

  it.each<[string, string, string, UserFolders?]>([
    ["a file in the project", "C:/ProjectRepos/app/src/a.ts:5", "src/a.ts:5"],
    ["backslashes", "C:\\ProjectRepos\\app\\src\\a.ts", "src\\a.ts"],
    ["the project", "cd C:/ProjectRepos/app && x", "cd app && x"],
    ["the project with a separator", "C:/ProjectRepos/app/", "app/"],
    ["a glob in the project", "C:/ProjectRepos/app/**/*.ts", "app/**/*.ts"],
    ["the home folder", "C:/Users/Jo Li", "~"],
    ["a glob in the home folder", "C:/Users/Jo Li/**", "~/**"],
    [
      "a file in the home folder",
      "C:/Users/Jo Li/.claude/settings.json:3",
      "~/.claude/settings.json:3",
    ],
    [
      "a file in the home folder with backslashes",
      "C:\\Users\\Jo Li\\.claude\\x.json",
      "~\\.claude\\x.json",
    ],
    [
      "a program before a path",
      "`C:/Users/Jo Li/.venv/bin/python scripts/run.py --x`",
      "`~/.venv/bin/python scripts/run.py --x`",
    ],
    [
      "a home folder before other relative paths",
      "`cp -r /home/jo/dist src/assets/dist` /home/jo/bin:/usr/bin",
      "`cp -r ~/dist src/assets/dist` ~/bin:/usr/bin",
      homeAt("/home/jo"),
    ],
    [
      "a home folder's URL before a slash word",
      "See file:///C:/Users/Jo Li read/write",
      "See ~ read/write",
    ],
    [
      "a home folder before a line or a mark",
      "C:/Users/Jo Li/x/ui.ts:698/706 C:/Users/Jo Li/notes.md—see src/lib/x.ts",
      "~/x/ui.ts:698/706 ~/notes.md—see src/lib/x.ts",
    ],
    [
      "the project before a mark that is no name",
      "“C:\\ProjectRepos\\app\\” is. Look in C:/ProjectRepos/app/—it is。C:/ProjectRepos/app/。C:/ProjectRepos/app/) C:/ProjectRepos/app/_",
      "“app\\” is. Look in app/—it is。app/。app/) app/_",
    ],
    [
      "names in the project that start with a mark",
      "C:/ProjectRepos/app/@x/a C:/ProjectRepos/app/$id.ts C:/ProjectRepos/app/(auth)/a C:/ProjectRepos/app/{a,b}/c C:/ProjectRepos/app/[...slug].ts C:/ProjectRepos/app/\\_x C:/ProjectRepos/app/größe C:/ProjectRepos/app/文档",
      "@x/a $id.ts (auth)/a {a,b}/c [...slug].ts \\_x größe 文档",
    ],
    [
      "an escape after the project",
      '`"cwd": "C:/ProjectRepos/app\\nbranch: main"` `Bash(C:\\\\ProjectRepos\\\\app\\\\*)`',
      '`"cwd": "app\\nbranch: main"` `Bash(app\\\\*)`',
    ],
    [
      "an escape after a file's URL",
      '`"at": "file:///C:/ProjectRepos/app/a.ts\\nb"`',
      '`"at": "a.ts\\nb"`',
    ],
    [
      "a verbatim prefix",
      "\\\\?\\C:\\ProjectRepos\\app\\src\\main.rs:5:2 //?/C:/ProjectRepos/app/a \\\\.\\C:\\ProjectRepos\\app\\b \\\\\\\\?\\\\C:\\\\ProjectRepos\\\\app\\\\c \\\\?\\C:\\Users\\Jo Li\\d",
      "src\\main.rs:5:2 a b c ~\\d",
    ],
    [
      "escaped slashes",
      '`"C:\\/ProjectRepos\\/app\\/a.ts"` C:\\/Users\\/Jo Li\\/b',
      '`"a.ts"` ~\\/b',
    ],
    [
      "a path after an unmatched bracket",
      "In [0, n) see C:/ProjectRepos/app/a.ts and [C:/Users/Jo Li/b.ts and",
      "In [0, n) see a.ts and [~/b.ts and",
    ],
    [
      "encoded characters, and a % in the text",
      "file:///srv/caf%C3%A9/a.ts 5% x [b](file:///srv/caf%C3%A9/b%.ts)",
      "a.ts 5% x b",
      project("/srv/café"),
    ],
    [
      "an encoded separator",
      "file:///srv%2Fapp/a.ts",
      "a.ts",
      project("/srv/app"),
    ],
    [
      "a mark that ends a web address",
      "见 https://e.test/x，C:/ProjectRepos/app/a",
      "见 https://e.test/x，a",
    ],
    [
      "a path in a link after a web address",
      "https://e.test/a[b](C:/ProjectRepos/app/a.ts#L2)",
      "https://e.test/ab:2",
    ],
    [
      "a glob in a folder of the home folder",
      "C:/Users/Jo Li/.claude/**/*.json",
      "~/.claude/**/*.json",
    ],
    [
      "a list of folders",
      "PATH=/home/jo/bin:/usr/bin:/home/jo/x:/home/jo",
      "PATH=~/bin:/usr/bin:~/x:~",
      homeAt("/home/jo"),
    ],
    [
      "a path after a colon",
      "PATH=/usr/bin:/home/jo/bin",
      "PATH=/usr/bin:~/bin",
      homeAt("/home/jo"),
    ],
    [
      "doubled backslashes in another case",
      "c:\\\\projectrepos\\\\APP\\\\src\\\\a.ts",
      "src\\\\a.ts",
    ],
    [
      "mixed separators",
      "C:/ProjectRepos\\app/x C:/ProjectRepos/app\\x C:\\Users/jo li\\y",
      "app/x app\\x ~\\y",
    ],
    [
      "a drive folder as other shells spell it",
      "/c/ProjectRepos/app/a, /mnt/c/ProjectRepos/app/b, /cygdrive/c/projectrepos/app",
      "a, b, app",
    ],
    [
      "a share",
      "\\\\wsl.localhost\\Ubuntu\\home\\me\\app\\a //wsl.localhost/Ubuntu/home/me/app/b",
      "a b",
      project(SHARE),
    ],
    [
      "a doubled share",
      "\\\\\\\\wsl.localhost\\\\Ubuntu\\\\home\\\\me\\\\app\\\\a",
      "a",
      project(SHARE),
    ],
    [
      "a folder given with a trailing separator",
      "/srv/app/a.ts and C:/ProjectRepos/app/b.ts",
      "a.ts and b.ts",
      project("/srv/app/", "C:\\ProjectRepos\\app\\"),
    ],
    [
      "the project before a character no name goes on with",
      "C:/ProjectRepos/app. C:/ProjectRepos/app's C:/ProjectRepos/app:12 (C:/ProjectRepos/app)",
      "app. app's app:12 (app)",
    ],
    [
      "the project in emphasis",
      "_C:/ProjectRepos/app_ **C:/ProjectRepos/app** ~~C:/ProjectRepos/app/~~",
      "_app_ **app** ~~app/~~",
    ],
    [
      "names that start with a mark",
      "C:/ProjectRepos/app/.github/x C:/ProjectRepos/app/_x C:/ProjectRepos/app/[id]/p.ts C:/ProjectRepos/app/../y",
      ".github/x _x [id]/p.ts ../y",
    ],
    ["the project before punctuation", "C:/ProjectRepos/app/.", "app/."],
    [
      "two folders joined by a mark",
      "C:/ProjectRepos/app-C:/Users/Jo Li",
      "app-~",
    ],
    [
      "the longest folder",
      "C:/Users/Jo Li/w/app/src/a.ts C:/Users/Jo Li/w/app2/src/b.ts",
      "src/a.ts ~/w/app2/src/b.ts",
      { projects: ["C:/Users/Jo Li/w/app"], home: HOME },
    ],
    [
      "one folder behind another",
      "C:/ProjectRepos/app/C:/ProjectRepos/app/x C:/Users/Jo Li/x/C:/ProjectRepos/app/y",
      "x ~/x/y",
    ],
    ["a mount", "-v C:/Users/Jo Li/data:C:/ProjectRepos/app/z", "-v ~/data:z"],
    [
      "escaped marks and spaces",
      "/srv/my\\_app/a\\_b.ts /home/jo\\ li/x /home/jo%20li/y",
      "a\\_b.ts ~/x ~/y",
      { projects: ["/srv/my_app"], home: "/home/jo li" },
    ],
    [
      "a folder name made of regex syntax",
      "C:/x$&(1)+[a]/n and C:/x$&(1)+[a]",
      "n and x$&(1)+[a]",
      project("C:/x$&(1)+[a]"),
    ],
    [
      "words written without spaces around it",
      "项目在C:/ProjectRepos/app/x。C:/ProjectRepos/app中 C:/ProjectRepos/app에서",
      "项目在x。app中 app에서",
    ],
    [
      "code spans",
      "`rg x C:/ProjectRepos/app/src` and ``C:/Users/Jo Li/a`b``",
      "`rg x src` and ``~/a`b``",
    ],
    [
      "tags",
      '<img src="C:/ProjectRepos/app/x.png" alt="C:/Users/Jo Li">',
      '<img src="x.png" alt="~">',
    ],
    [
      "the label of a web link",
      "[C:/ProjectRepos/app/src/a.ts](https://e.test/C:/ProjectRepos/app)",
      "[src/a.ts](https://e.test/C:/ProjectRepos/app)",
    ],
    [
      "text after a web address",
      "(https://e.test/a_(b)),(C:/ProjectRepos/app/x)",
      "(https://e.test/a_(b)),(x)",
    ],
    [
      "links into a folder anywhere",
      "[a](/srv/app/src/a.ts:5) [](/srv/app/src/a.ts#L3) [b](file:///srv/app) [c][1]\n\n[1]: /srv/app/c.ts\n",
      "a:5 src/a.ts:3 b c\n\n",
      project("/srv/app"),
    ],
    [
      "a link into a folder by its scheme alone",
      "[a](vscode:///srv/app/a.ts) [b](\\\\?\\C:\\ProjectRepos\\app\\b.ts)",
      "a b",
      project("/srv/app", PROJECT),
    ],
    [
      "links into a folder with a space",
      "[a](/srv/my app/x y.ts) [b](</srv/my app/x.ts>) [c](/srv/my%20app/x.ts) [d](/srv/my app/x.ts and",
      "a b c d and",
      project("/srv/my app"),
    ],
    [
      "URLs into a folder anywhere",
      "file:///srv/app/src/a.ts#L5 `file:///srv/app/src/a.ts#L5` <file:///srv/app/a.ts> vscode://file/srv/app/a.ts:5",
      "src/a.ts:5 `src/a.ts:5` a.ts a.ts:5",
      project("/srv/app"),
    ],
    [
      "a remote window's URL",
      "vscode://vscode-remote/wsl+Ubuntu/srv/app/a.ts:3 file://wsl.localhost/Ubuntu/home/me/app/b.ts",
      "a.ts:3 b.ts",
      project("/srv/app", SHARE),
    ],
    [
      "an account name of three words",
      "file:///C:/Users/Jo Van Li/a.ts C:/Users/Jo Van Li/b.ts [C:/Users/Jo Van Li/c.ts",
      "~/a.ts ~/b.ts [~/c.ts",
      homeAt("C:/Users/Jo Van Li"),
    ],
    [
      "a project's URL before a path",
      "file:///C:/ProjectRepos/app src/b.ts and/or",
      "app src/b.ts and/or",
    ],
    [
      "a file of the home folder without decoding it",
      "/home/jo/a.html#top /home/jo/a%20b.ts?",
      "~/a.html#top ~/a%20b.ts?",
      homeAt("/home/jo"),
    ],
    [
      "the root account's home",
      "/root/x.ts and /root",
      "~/x.ts and ~",
      homeAt("/root"),
    ],
    [
      "a folder in strikethrough, and a drive after a mark",
      "~~/srv/app/w~~ ${x}C:/work/a.ts",
      "~~w~~ ${x}a.ts",
      project("/srv/app", "C:/work"),
    ],
    [
      "a home folder below another account's",
      "Home /home/corp/jo and /home/corp/jo/.ssh/config, [](/home/corp/jo) [](file:///home/corp/jo/) [/home/corp/jo:3](/home/corp/jo/x)",
      "Home ~ and ~/.ssh/config, ~ ~ ~:3",
      homeAt("/home/corp/jo"),
    ],
    [
      "a home folder on another drive",
      "`D:\\Profiles\\evan\\notes.txt` D:/Profiles/evan <file:///d%3A/Profiles/Evan#L2>",
      "`~\\notes.txt` ~ ~:2",
      homeAt("D:\\Profiles\\evan"),
    ],
    [
      "an editor's URLs of a home folder of any shape",
      "vscode://file/srv/homes/jo [](idea://open?file=/srv/homes/jo&line=5) vscode://file/srv/homes/jo/a.ts:3",
      "~ ~:5 ~/a.ts:3",
      homeAt("/srv/homes/jo"),
    ],
    [
      "a name of only marks at the end of the text",
      "C:/Users/Jo Li/work/__",
      "~/work/__",
    ],
    [
      "a project where a home folder would be",
      "C:/Users/me C:/Users/me/a.ts D:/h/jo",
      "~ ~/a.ts ~",
      { projects: ["C:/Users/me"], home: "D:/h/jo" },
    ],
    [
      "a home folder that is the project",
      "D:/h/jo D:/h/jo/src/a.ts",
      "~ ~/src/a.ts",
      { projects: ["d:\\h\\Jo"], home: "D:/h/jo" },
    ],
    [
      "the home folder before the words that end the text",
      "fix(paths): stop hard-coding C:/Users/Evan/repo read/write",
      "fix(paths): stop hard-coding ~/repo read/write",
      homeAt("C:\\Users\\Evan"),
    ],
    [
      "the home folder before a word",
      "Look in C:/Users/Evan now",
      "Look in ~ now",
      homeAt("C:\\Users\\Evan"),
    ],
    [
      "CRLF text",
      "C:/ProjectRepos/app\r\n- C:/ProjectRepos/app/x\r\n",
      "app\r\n- x\r\n",
    ],
    [
      "text after a fence that holds a quoted fence line",
      "~~~sh\n> ~~~\ncd C:/ProjectRepos/app/x\n~~~\nafter C:/ProjectRepos/app/y",
      "~~~sh\n> ~~~\ncd C:/ProjectRepos/app/x\n~~~\nafter y",
    ],
    [
      "text after a backtick fence that holds one",
      "```sh\n> ```\ncd C:/ProjectRepos/app/x\n```\nafter C:/ProjectRepos/app/y",
      "```sh\n> ```\ncd C:/ProjectRepos/app/x\n```\nafter y",
    ],
    [
      "text after a quoted fence and after one in a list",
      "> ~~~sh\n> cd C:/ProjectRepos/app/x\n> ~~~\n> C:/ProjectRepos/app/y\n\n- a\n  ~~~sh\n  cd C:/ProjectRepos/app/x\n  ~~~\n  C:/ProjectRepos/app/y",
      "> ~~~sh\n> cd C:/ProjectRepos/app/x\n> ~~~\n> y\n\n- a\n  ~~~sh\n  cd C:/ProjectRepos/app/x\n  ~~~\n  y",
    ],
    [
      "a wrapped answer that quotes a fence",
      "```md\n> ```\n> C:/ProjectRepos/app/x\n> ```\nC:/ProjectRepos/app/y\n```",
      "```md\n> ```\n> C:/ProjectRepos/app/x\n> ```\ny\n```",
    ],
    [
      "a macOS temp folder in git's spelling and in its own",
      "/private/var/folders/x/gd-review-1/src/a.ts `/private/var/folders/x/gd-review-1` [b](file:///private/var/folders/x/gd-review-1/b.ts#L3) /var/folders/x/gd-review-1/c.ts",
      "src/a.ts `gd-review-1` b:3 c.ts",
      project("/var/folders/x/gd-review-1"),
    ],
    [
      "a project in /tmp in git's spelling",
      "/private/tmp/shop/src/a.ts, /private/srv/app",
      "src/a.ts, /private/srv/app",
      project("/tmp/shop", "/srv/app"),
    ],
    [
      "a web definition's label and leaves its address",
      "[C:/ProjectRepos/app/a.ts]\n\n[C:/ProjectRepos/app/a.ts]: https://e.test/?u=C:/ProjectRepos/app/a.ts\n",
      "[a.ts]\n\n[a.ts]: https://e.test/?u=C:/ProjectRepos/app/a.ts\n",
    ],
  ])("shortens %s, and once is enough", (_name, text, expected, own) => {
    const folders = own ?? windows;
    const cleaned = withoutLocalFileLinks(text, folders);
    expect(cleaned).toBe(expected);
    expect(withoutLocalFileLinks(cleaned, folders)).toBe(cleaned);
  });

  const evan = { projects: [PROJECT], home: "C:/Users/Evan" };
  const srv = homeAt("/home/jo");

  it.each<[string, UserFolders | undefined, [string, string][]]>([
    [
      "a deeper folder called home or Users",
      undefined,
      [
        [
          "See file:///C:/x/src/home/page.tsx read/write",
          "See page.tsx read/write",
        ],
        ["[a](C:/x/src/home/a.ts src/b.ts leaks", "a src/b.ts leaks"],
        ["See file:///C:/x/Users/a.ts src/b.ts", "See a.ts src/b.ts"],
        ["[a](file:///root src/b.ts leaks", "a src/b.ts leaks"],
        ["See file:///C:/Users/John Doe/a.ts now", "See a.ts now"],
        ["[a](C:/Users/John Doe/a.ts leaks", "a leaks"],
        ["`C:/Users/John Doe/a.ts`", "`C:/Users/John Doe/a.ts`"],
      ],
    ],
    [
      "an editor's URL of a path without a drive",
      srv,
      [
        ["vscode://file/srv/app/src/home/page.tsx:5", "src/home/page.tsx:5"],
        ["[](vscode://file/srv/app/src/users/list.ts)", "src/users/list.ts"],
        [
          "[/srv/app/src/users/list.ts](vscode://file/srv/app/src/users/list.ts)",
          "src/users/list.ts",
        ],
        ["[](vscode://file/C:/x/a.ts) [](vscode://file/home/me)", "a.ts ~"],
      ],
    ],
    [
      "a complete link whose last name has a space",
      evan,
      [
        ["[x](C:/x/My Docs) ok", "x ok"],
        ["[x](C:/Program Files) ok", "x ok"],
        ["[x](C:/x/My App.xcodeproj) ok", "x ok"],
        ["[x](C:/ProjectRepos/app/My Docs#L5) ok", "x:5 ok"],
        ["(b) [](C:/x/My Old Big Docs) ok", "(b) My Old Big Docs ok"],
        ["(b\n[x](C:/x/My Docs) ok", "(b\nx ok"],
      ],
    ],
    [
      "words after a destination that its link doesn't close",
      evan,
      [
        ["(see [a](C:/x/src for details) ok", "(see a for details) ok"],
        ["[a](C:/x/src leaks: read it) ok", "a leaks: read it) ok"],
        ["[a](C:/x/src and/or this) ok", "a and/or this) ok"],
        ["[a](C:/x/src is one of them) ok", "a is one of them) ok"],
      ],
    ],
    [
      "a drive written as `//c/`",
      evan,
      [
        ["`Read(//c/Users/Evan/.claude/**)`", "`Read(~/.claude/**)`"],
        ["-v //c/ProjectRepos/app:/app", "-v app:/app"],
        ["ssh://c/Users/Evan/x", "ssh://c/Users/Evan/x"],
        ["[a](ssh://c/Users/Evan/x)", "[a](ssh://c/Users/Evan/x)"],
      ],
    ],
    [
      "a folder after a long vowel mark",
      evan,
      [["ユーザーC:/Users/Evan/x", "ユーザー~/x"]],
    ],
    [
      "a folder with a separator first after a long vowel mark",
      srv,
      [
        ["フォルダー/home/jo/x", "フォルダー~/x"],
        // An accent of its own still belongs to the letter in front.
        ["Vạ/home/jo/x".normalize("NFD"), "Vạ/home/jo/x".normalize("NFD")],
      ],
    ],
    [
      "schemes joined by a mark",
      evan,
      [
        ["(git://|git+ssh://)", "(git://|git+ssh://)"],
        ["git://,git+ssh://", "git://,git+ssh://"],
        ["git://+git+ssh://", "git://+git+ssh://"],
      ],
    ],
    [
      "a parameter behind other text",
      evan,
      [
        [
          "修复file:///C:/x/a.ts，设置cwd=C:/ProjectRepos/app后",
          "修复a.ts，设置cwd=app后",
        ],
        ["file:///C:/x/a.ts,cwd=C:/ProjectRepos/app", "a.ts,cwd=app"],
      ],
    ],
    [
      "an escaped mark after a folder",
      evan,
      [
        ["\\[C:/Users/Evan\\]", "\\[~\\]"],
        ["\\_C:/Users/Evan\\_", "\\_~\\_"],
        ["\\(C:/Users/Evan\\)", "\\(~\\)"],
        ["\\*C:/Users/Evan\\*", "\\*~\\*"],
        ["C:/ProjectRepos/app\\_C:/Users/Evan", "app\\_~"],
        ["\\[file:///C:/Users/Evan\\]", "\\[~\\]"],
        ["C:/Users/Evan\\_x", "C:/Users/Evan\\_x"],
        ["C:/Users/Evan\\_\\_x", "C:/Users/Evan\\_\\_x"],
        ["C:/ProjectRepos/app\\(1\\)", "C:/ProjectRepos/app\\(1\\)"],
      ],
    ],
    [
      "text joined to the URL of a folder",
      evan,
      [
        ["file:///C:/Users/Evan's", "~'s"],
        ["file:///C:/Users/Evanの設定", "~の設定"],
        ["file:///C:/Users/Evan(home)", "~(home)"],
        ["file:///C:/Users/Evan?a=b", "~"],
        ["file:///C:/Users/Evan:5 file:///C:/Users/Evan#L5", "~:5 ~:5"],
        ["file:///C:/ProjectRepos/app%2Fa.ts", "a.ts"],
      ],
    ],
    [
      "a line in any form in a destination",
      undefined,
      [
        ["[a.ts](C:/x/a.ts:L5)", "a.ts:5"],
        ["[a.ts](C:/x/a.ts:L5-L8)", "a.ts:5-8"],
        ["[a.ts](C:/x/a.ts:5–8)", "a.ts:5-8"],
        ["<file:///C:/x/a.ts:L5>", "a.ts:L5"],
        ["file:///C:/x/Makefile:L5 x", "Makefile:L5 x"],
      ],
    ],
    [
      "a label that lists lines",
      undefined,
      [["[a.ts:12 and :20](C:/x/a.ts#L12)", "a.ts:12 and :20"]],
    ],
  ])("reads %s, and once is enough", (_name, own, texts) => {
    for (const [text, expected] of texts) {
      const cleaned = withoutLocalFileLinks(text, own);
      expect(cleaned).toBe(expected);
      expect(withoutLocalFileLinks(cleaned, own)).toBe(cleaned);
    }
  });

  it.each<[string, string, UserFolders?]>([
    [
      "folders whose name goes on",
      "C:/ProjectRepos/app2/x C:/ProjectRepos/app-old C:/ProjectRepos/app_x C:/ProjectRepos/app.bak C:/ProjectRepos/app\\_x/y C:/ProjectRepos/app%20old C:/ProjectRepos/appé",
    ],
    [
      "a folder inside a longer path",
      "xC:/ProjectRepos/app /x/srv/app/a ./srv/app ../srv/app",
      project("C:/ProjectRepos/app", "/srv/app"),
    ],
    [
      "another case of a POSIX folder",
      "/SRV/app /srv/App",
      project("/srv/app"),
    ],
    [
      "web addresses",
      "https://e.test/?u=C:/ProjectRepos/app/x <https://e.test/C:/ProjectRepos/app/x> https://e.test/a_(C:/ProjectRepos/app/x)",
    ],
    [
      "a web address in code or a tag",
      '`https://e.test/a_(C:/ProjectRepos/app/x)` <a href="https://e.test/?u=C:/ProjectRepos/app">b</a>',
    ],
    [
      "a web address after an unmatched bracket",
      "Half-open [a, b) and https://e.test/a_(C:/ProjectRepos/app/x) stay.",
    ],
    ["fenced code", "Text\n\n```\nC:/ProjectRepos/app/x\n```\n"],
    [
      "a remote",
      "ssh://git@h/srv/app/r.git git@h/srv/app git://h/srv/app/r",
      project("/srv/app"),
    ],
    [
      "a folder after another one's name",
      "~/srv/app/x ${HOME}/srv/app/y %USERPROFILE%/srv/app/z",
      project("/srv/app"),
    ],
    ...[
      "C:",
      "c:\\",
      "/",
      "/srv",
      "C:/Users",
      "/home",
      "/Users",
      "/mnt/c",
      "",
      "app",
    ].map((general): [string, string, UserFolders] => [
      `paths when the given folder is "${general}"`,
      "C:/Users/x/a /srv/b /home/z /Users/q app C:/k /mnt/c/x c:\\ /",
      { projects: [general], home: general },
    ]),
  ])("leaves %s unchanged by own folders", (_name, text, own) => {
    expect(withoutLocalFileLinks(text, own ?? windows)).toBe(text);
  });

  it("never shows a folder again once it is written", () => {
    const text =
      "In `C:/ProjectRepos/app/a b.ts`, [C:/ProjectRepos/app/x](https://e.test) and C:\\Users\\Jo Li\\My Work\\b.ts:3 end";
    const clean = createLocalLinkCleaner(windows);
    for (let end = 0; end <= text.length; end++) {
      const cleaned = clean(text.slice(0, end));
      for (const folder of ["ProjectRepos/app", "Jo Li"])
        expect(cleaned).not.toContain(folder);
      expect(cleaned).toBe(withoutLocalFileLinks(text.slice(0, end), windows));
    }
    expect(clean(text)).toBe(
      "In `a b.ts`, [x](https://e.test) and ~\\My Work\\b.ts:3 end",
    );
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
    "**a[",
    "*_",
    "<!--",
    "](C:/a ",
    "[a](C:/x ",
    "[a](C:/x b c d) ",
    "(a [b](C:/x c",
    "[C:/x/",
    "  ",
    "`",
    "C:/ProjectRepos/app/",
    "C:/Users/Jo Li/",
    "C:/Users/Jo Li/a b/c ",
    "https://e.test/(",
    "[/a/b/",
    "a://b=",
  ])("stays linear on a 200 KB run of %j", { timeout: 30_000 }, (unit) => {
    const text = `file: ${unit.repeat(Math.ceil(200_000 / unit.length))}`;
    for (const folders of [undefined, windows]) {
      const started = performance.now();
      withoutLocalFileLinks(text, folders);
      expect(performance.now() - started).toBeLessThan(3000);
    }
  });

  it.each([
    ["a.ts", " ", "the rest"],
    ["a.ts", " ", '"t" x'],
    ["a.ts", ' "t"', " x"],
    ["src", " ", "x"],
    ["", "x/", " b"],
    ["", "#", "/a"],
    ["", "?a", "/a b"],
  ])(
    "stays linear on one link to %j, 200 KB of %j and %j",
    { timeout: 30_000 },
    (path, unit, end) => {
      const run = unit.repeat(Math.ceil(200_000 / unit.length));
      const started = performance.now();
      withoutLocalFileLinks(`[a](C:/ProjectRepos/app/${path}${run}${end})`);
      expect(performance.now() - started).toBeLessThan(3000);
    },
  );

  it.each([
    ["```", " "],
    ["```md", " "],
    ["```", "\t"],
    ["~~~", " "],
  ])(
    "stays linear on %j and 200 KB of %j on the text's first line",
    { timeout: 30_000 },
    (open, unit) => {
      const line = open + unit.repeat(200_000);
      for (const text of [`${line}C:/ProjectRepos/app/a.ts`, line]) {
        const started = performance.now();
        withoutLocalFileLinks(text, windows);
        expect(performance.now() - started).toBeLessThan(3000);
      }
    },
  );

  it.each(["", "**", "`"])(
    "stays fast on nested links in %j",
    {
      timeout: 30_000,
    },
    (mark) => {
      const text = `${`[${mark}`.repeat(4000)}a${`${mark}](file:///C:/a.ts#L1)`.repeat(4000)}`;
      const started = performance.now();
      withoutLocalFileLinks(text);
      expect(performance.now() - started).toBeLessThan(3000);
    },
  );
});

/** `text` cleaned as it grows, one character at a time, each time as the one-shot
 *  function cleans it. */
function grown(text: string, own?: UserFolders): string[] {
  const clean = createLocalLinkCleaner(own);
  return Array.from(text, (_, i) => {
    const so = text.slice(0, i + 1);
    const cleaned = clean(so);
    expect(cleaned).toBe(withoutLocalFileLinks(so, own));
    return cleaned;
  });
}

describe("an answer wrapped in a fence that isn't closed yet", () => {
  const own = { projects: ["C:/Work/shop"], home: "C:/Users/jo" };
  const RAW = /C:.(?:Work.shop|Users.jo)/;
  const PROSE = [
    "",
    "md",
    "markdown",
    "text",
    "plaintext",
    "txt",
    "commit",
    "gitcommit",
    "Markdown",
  ];

  describe.each(PROSE)("labelled %j", (label) => {
    const open = `\`\`\`${label}\n`;
    it.each([
      [
        "in a line",
        "Edit C:/Work/shop/a.ts and C:/Users/jo/b.ts\nthen more",
        "Edit a.ts and ~/b.ts\nthen more",
      ],
      ["after a line", "Edit C:\\Work\\shop\\a.ts\n", "Edit a.ts\n"],
      ["in a link", "See [a](C:/Work/shop/src/a.t", "See a"],
      ["in a link's line", "- x\n- [a](C:/Work/shop/src/a.ts#L5", "- x\n- a"],
      [
        "after code of its own",
        "Run\n\n```ts\n// C:/Work/shop\n```\nin C:/Work/shop.",
        "Run\n\n```ts\n// C:/Work/shop\n```\nin shop.",
      ],
    ])("stopped %s is clean", (_where, content, expected) => {
      const cleaned = withoutLocalFileLinks(open + content, own);
      expect(cleaned).toBe(open + expected);
      expect(withoutLocalFileLinks(cleaned, own)).toBe(cleaned);
      expect(grown(open + content, own).at(-1)).toBe(cleaned);
    });

    it("shows no own folder at any point until it is closed", () => {
      const text = `${open}Edit C:/Work/shop/a.ts, [b](C:/Users/jo/b.ts:5)\nand C:/Work/shop.\n\`\`\`\n`;
      const shown = grown(text, own);
      expect(shown.filter((cleaned) => RAW.test(cleaned))).toEqual([]);
      expect(shown.at(-1)).toBe(`${open}Edit a.ts, b:5\nand shop.\n\`\`\`\n`);
    });
  });

  it.each([
    ["code", "```ts\n// C:/Work/shop\n[a](C:/x/a.ts)"],
    ["a shell script", "```sh\ncd C:/Work/shop"],
    ["a tilde fence", "~~~\ncd C:/Work/shop"],
  ])("leaves %s raw", (_name, text) => {
    for (const [i, cleaned] of grown(text, own).entries())
      expect(cleaned).toBe(text.slice(0, i + 1));
  });

  it.each([
    [
      "an unlabelled fence",
      "```\ncd C:/Work/shop\n```\nThen C:/Work/shop/a.ts",
      "```\ncd C:/Work/shop\n```\nThen a.ts",
    ],
    [
      "a code fence",
      "```js\na\n```\nThen C:/Work/shop/a.ts",
      "```js\na\n```\nThen a.ts",
    ],
  ])(
    "cleans the text after %s and leaves its code",
    (_name, text, expected) => {
      expect(grown(text, own).at(-1)).toBe(expected);
    },
  );
});

describe("an answer that starts with a Markdown fence", () => {
  const own = { projects: ["C:/Work/shop"], home: "C:/Users/jo" };
  const fence = "```";
  it.each([
    [
      "an unlabelled block between two sentences",
      "```markdown\nSee C:/Work/shop/a.ts.\n\n```  \ngit -C C:/Work/shop status\n```\n\nThen C:/Users/jo/b.ts.\n```",
      "```markdown\nSee a.ts.\n\n```  \ngit -C shop status\n```\n\nThen ~/b.ts.\n```",
    ],
    [
      "one in CRLF text, under a label in upper case",
      "```MD\r\nSee C:/Work/shop/a.ts.\r\n```\r\ncd C:/Work/shop\r\n```\r\nThen C:/Users/jo/b.ts.\r\n```\r\n",
      "```MD\r\nSee a.ts.\r\n```\r\ncd shop\r\n```\r\nThen ~/b.ts.\r\n```\r\n",
    ],
    [
      "one as its last part",
      "```md\nRun:\n\n```\ncd C:/Work/shop/x\n```\n```",
      "```md\nRun:\n\n```\ncd x\n```\n```",
    ],
    [
      "one as its last part, without the wrapper's end",
      "```md\nRun:\n\n```\ncd C:/Work/shop/x\n```",
      "```md\nRun:\n\n```\ncd x\n```",
    ],
    [
      "one it stops in",
      "```md\nRun:\n\n```\ncd C:/Work/shop/x",
      "```md\nRun:\n\n```\ncd x",
    ],
    [
      "an indented and a longer unlabelled block",
      "```md\n1. Run\n\n   ```\n   cd C:/Work/shop/x\n   ```\n\n````\ncd C:/Work/shop/y\n````\n```",
      "```md\n1. Run\n\n   ```\n   cd x\n   ```\n\n````\ncd y\n````\n```",
    ],
    [
      "an example, then prose and a labelled block",
      "```markdown\n# T\n```\nSee C:/Work/shop/a.ts.\n\n```sh\ncd C:/Work/shop\n```\nThen C:/Users/jo/b.ts.",
      "```markdown\n# T\n```\nSee a.ts.\n\n```sh\ncd C:/Work/shop\n```\nThen ~/b.ts.",
    ],
    [
      "a labelled block after an unlabelled one",
      "```md\n```\ncd C:/Work/shop/x\n```\n```ts title=a\n// C:/Work/shop\n```\nThen C:/Work/shop/a.ts.\n```",
      "```md\n```\ncd x\n```\n```ts title=a\n// C:/Work/shop\n```\nThen a.ts.\n```",
    ],
    [
      "a block of fewer backticks",
      "````md\nSee C:/Work/shop/a.ts.\n```\ncd C:/Work/shop\n```\nThen C:/Work/shop/b.ts.\n````",
      "````md\nSee a.ts.\n```\ncd C:/Work/shop\n```\nThen b.ts.\n````",
    ],
    [
      "a tilde block",
      "```md\n~~~\ncd C:/Work/shop\n```\n~~~\nThen C:/Work/shop/b.ts.\n```",
      "```md\n~~~\ncd C:/Work/shop\n```\n~~~\nThen b.ts.\n```",
    ],
    [
      "a quoted block",
      "```md\n> ```\n> cd C:/Work/shop\n> ```\nThen C:/Work/shop/b.ts.\n```",
      "```md\n> ```\n> cd C:/Work/shop\n> ```\nThen b.ts.\n```",
    ],
    [
      "a block behind a list marker",
      "```md\n- ```\n  cd C:/Work/shop\n  ```\n- Then C:/Work/shop/b.ts.\n```",
      "```md\n- ```\n  cd C:/Work/shop\n  ```\n- Then b.ts.\n```",
    ],
  ])("with %s", (_name, text, expected) => {
    const cleaned = withoutLocalFileLinks(text, own);
    expect(cleaned).toBe(expected);
    expect(withoutLocalFileLinks(cleaned, own)).toBe(cleaned);
    expect(grown(text, own).at(-1)).toBe(expected);
  });

  it.each(["", "text", "plaintext", "txt", "commit", "gitcommit", "sh"])(
    "is not what a first fence labelled %j is, whose code stays",
    (label) => {
      const code = `${fence}${label}\ncd C:/Work/shop\n${fence}\n`;
      expect(grown(`${code}Then C:/Work/shop/a.ts.`, own).at(-1)).toBe(
        `${code}Then a.ts.`,
      );
    },
  );

  it("is cleaned line by line, whatever blocks it holds", () => {
    let seed = 843;
    const below = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const pick = <T>(items: T[]) => items[below(items.length)];
    const SENTENCES = [
      ["See C:/Work/shop/src/a.ts and more.", "See src/a.ts and more."],
      ["- `C:/Users/jo/b.ts` is read.", "- `~/b.ts` is read."],
      ["Open [the cart](C:/Work/shop/c.ts#L5) now.", "Open the cart:5 now."],
      ["Plain words only.", "Plain words only."],
    ];
    const COMMANDS = [
      ["git -C C:/Work/shop status", "git -C shop status"],
      ["cat C:/Users/jo/x.json", "cat ~/x.json"],
      ["make", "make"],
    ];
    const plain = (line: string) => [line, line];
    const several = <T>(make: () => T) =>
      Array.from({ length: 1 + below(3) }, make);
    const block = (): string[][] => {
      const label = pick(["", "", "sh", "ts"]);
      const code = several(() => pick(COMMANDS));
      return [
        plain(fence + label),
        ...(label ? code.map(([line]) => plain(line)) : code),
        plain(fence),
      ];
    };
    for (let n = 0; n < 60; n++) {
      const lines = [
        plain(fence + pick(["md", "markdown"])),
        ...several(() => [
          ...several(() => pick(SENTENCES)),
          plain(""),
          ...(below(3) ? block() : []),
        ]).flat(),
        ...(below(3) ? [plain(fence)] : []),
      ];
      const text = lines.map(([line]) => line).join("\n");
      const shown = grown(text, own);
      let raw = "";
      let cleaned = "";
      for (const [line, wanted] of lines) {
        raw += line;
        cleaned += wanted;
        expect(shown[raw.length - 1]).toBe(cleaned);
        raw += "\n";
        cleaned += "\n";
        if (raw.length <= text.length)
          expect(shown[raw.length - 1]).toBe(cleaned);
      }
    }
  });
});

describe("a fence whose next fence line is a labelled one", () => {
  const own = { projects: ["C:/Work/shop"], home: "C:/Users/jo" };
  const SH = "```sh\ncd C:/Work/shop\n```";
  it.each([
    ...["", "ts", "text", "git"].map((label) => [
      `labelled "${label}", with paths before, in and after it`,
      `At C:/Work/shop/a.ts.\n\n\`\`\`${label}\nIn C:/Work/shop/b.ts.\n${SH}\nAnd C:/Users/jo/c.\n\`\`\`\n\nThen C:/Work/shop/d.ts.`,
      `At a.ts.\n\n\`\`\`${label}\nIn b.ts.\n${SH}\nAnd ~/c.\n\`\`\`\n\nThen d.ts.`,
    ]),
    [
      "around the whole text, under a code label",
      `\`\`\`git\nFix C:/Work/shop/a.ts\n\n${SH}\n\`\`\`\n`,
      `\`\`\`git\nFix a.ts\n\n${SH}\n\`\`\`\n`,
    ],
    [
      "with unlabelled blocks after it",
      `\`\`\`\n${SH}\n\n\`\`\`\ncat C:/Work/shop/x\n\`\`\`\nSee C:/Work/shop/y.\n\`\`\``,
      `\`\`\`\n${SH}\n\n\`\`\`\ncat x\n\`\`\`\nSee y.\n\`\`\``,
    ],
    [
      "with other blocks that stay code",
      `\`\`\`\n${SH}\n~~~\nC:/Work/shop/1\n~~~\n> \`\`\`\n> C:/Work/shop/2\n> \`\`\`\n- \`\`\`\n  C:/Work/shop/3\n  \`\`\`\n\`\`\``,
      `\`\`\`\n${SH}\n~~~\nC:/Work/shop/1\n~~~\n> \`\`\`\n> C:/Work/shop/2\n> \`\`\`\n- \`\`\`\n  C:/Work/shop/3\n  \`\`\`\n\`\`\``,
    ],
    [
      "with shorter blocks that stay code",
      "````\nIn C:/Work/shop/a.ts.\n```\nC:/Work/shop/1\n```\n````sh\nC:/Work/shop/2\n````\nAnd C:/Work/shop/b.ts.\n````",
      "````\nIn a.ts.\n```\nC:/Work/shop/1\n```\n````sh\nC:/Work/shop/2\n````\nAnd b.ts.\n````",
    ],
    [
      "a longer one",
      "```\nIn C:/Work/shop/a.ts.\n````sh\nC:/Work/shop/2\n````\nAnd C:/Work/shop/b.ts.\n```",
      "```\nIn a.ts.\n````sh\nC:/Work/shop/2\n````\nAnd b.ts.\n```",
    ],
    [
      "in a list",
      "Do:\n\n```\n- ```sh\n  cd C:/Work/shop\n  ```\n- see C:/Work/shop/a.ts\n```\nThen C:/Work/shop/b.ts.",
      "Do:\n\n```\n- ```sh\n  cd C:/Work/shop\n  ```\n- see a.ts\n```\nThen b.ts.",
    ],
    [
      "in CRLF text",
      "Do:\r\n```\r\nIn C:/Work/shop/a.ts.\r\n```sh\r\ncd C:/Work/shop\r\n```\r\n```\r\nThen C:/Work/shop/b.ts.\r\n",
      "Do:\r\n```\r\nIn a.ts.\r\n```sh\r\ncd C:/Work/shop\r\n```\r\n```\r\nThen b.ts.\r\n",
    ],
  ])("is a wrapper: %s", (_name, text, expected) => {
    const cleaned = withoutLocalFileLinks(text, own);
    expect(cleaned).toBe(expected);
    expect(withoutLocalFileLinks(cleaned, own)).toBe(cleaned);
    expect(grown(text, own).at(-1)).toBe(expected);
  });

  it.each([
    ["two labelled blocks in a row", `Run:\n\n${SH}\n\n${SH}\n`],
    [
      "an unlabelled block before one",
      `Run:\n\n\`\`\`\ncd C:/Work/shop\n\`\`\`\n${SH}`,
    ],
    [
      "a longer fence around labelled ones",
      `Run:\n\n\`\`\`\`md\nC:/Work/shop/a.ts\n${SH}\nC:/Work/shop/b.ts\n\`\`\`\`\n`,
    ],
    [
      "a fence that holds a quoted labelled line",
      "Run:\n\n```\nC:/Work/shop/a.ts\n> ```sh\nC:/Work/shop/b.ts\n```\n",
    ],
    [
      "a tilde fence that holds a labelled line",
      `Run:\n\n~~~\nC:/Work/shop/a.ts\n${SH}\nC:/Work/shop/b.ts\n~~~\n`,
    ],
    [
      "a backtick fence that holds a labelled tilde line",
      "Run:\n\n```\nC:/Work/shop/a.ts\n~~~sh\nC:/Work/shop/b.ts\n```\n",
    ],
    [
      "a quoted fence that holds a labelled line",
      "Run:\n\n> ```\n> C:/Work/shop/a.ts\n> ```sh\n> C:/Work/shop/b.ts\n> ```\n",
    ],
    [
      "a fence behind a list marker that holds a labelled line",
      "Run:\n\n- ```\n  C:/Work/shop/a.ts\n  ```sh\n  C:/Work/shop/b.ts\n  ```\n",
    ],
  ])("leaves %s as code", (_name, text) => {
    expect(grown(text, own).at(-1)).toBe(text);
  });

  it("stays fast on 80,000 characters of fence lines", () => {
    for (const unit of ["```\n", "```sh\n", "````sh\n```\n", "- ```\n"]) {
      const text = `\`\`\`\n${unit.repeat(80_000 / unit.length)}C:/Work/shop/a`;
      const started = performance.now();
      withoutLocalFileLinks(text, own);
      expect(performance.now() - started).toBeLessThan(1500);
    }
  });
});

describe("every answer of a few parts, cleaned around its parse", () => {
  const own = { projects: ["C:/Work/shop"], home: "C:/Users/jo" };
  const clean = (text: string) => withoutLocalFileLinks(text, own);
  /** `text` with the own folders shortened everywhere, in code too. */
  const short = (text: string) =>
    text
      .replaceAll("C:/Users/jo", "~")
      .replaceAll("C:/Work/shop/", "")
      .replaceAll("C:/Work/shop", "shop");
  type Part = "prose" | "labelled" | "unlabelled";
  const PARTS: Part[] = ["prose", "labelled", "unlabelled"];
  const upToTwo: Part[][] = [
    [],
    ...PARTS.map((a) => [a]),
    ...PARTS.flatMap((a) => PARTS.map((b) => [a, b])),
  ];
  const SITES: [string, string, (text: string) => string[]][] = [
    [
      "plan",
      "Title: Fix it\n\n## Goal\n\n",
      (text) => Object.values(extractPlanDraft(text)),
    ],
    [
      "report",
      "# Findings\n\n",
      (text) => Object.values(extractResearchReport(text)),
    ],
    [
      "commit message",
      "Fix it\n\n",
      (text) => Object.values(splitCommitMessage(text)),
    ],
  ];

  const TITLE =
    "shortens folders in the prose of a %s and changes no other word";
  it.each(SITES)(TITLE, (site, head, parse) => {
    const wrong: string[] = [];
    let count = 0;
    const check = (
      label: string | null,
      narration: boolean,
      body: Part[],
      closed: boolean,
      remark: Part[],
    ) => {
      const code: [Part, string][] = [];
      let n = 0;
      const part = (kind: Part) => {
        n++;
        if (kind === "prose")
          return `Note ${n}: C:/Users/jo/n${n}.json and C:/Work/shop/n${n}.ts.`;
        const line = `git -C C:/Work/shop log n${n}`;
        code.push([kind, line]);
        return `\`\`\`${kind === "labelled" ? "sh" : ""}\n${line}\n\`\`\``;
      };
      const text = [
        narration ? `${part("prose")}\n\n` : "",
        label === null ? "" : `\`\`\`${label}\n`,
        head,
        body.map(part).join("\n\n"),
        closed ? "\n```" : "",
        remark.map((kind) => `\n\n${part(kind)}`).join(""),
      ].join("");
      const result = parse(clean(text)).map(clean).join("\n");
      count++;
      if (short(result) !== short(parse(text).join("\n")))
        wrong.push(`words: ${text}`);
      const commit = site === "commit message";
      // The commit parser doesn't unwrap a fence that comes after narration.
      const stillWrapped = commit && narration && label !== null;
      // It cuts a closing line at the end, so a body that is one unlabelled block
      // reads as a wrapper that isn't closed yet.
      const cutOpen = commit && !narration && body.join() === "unlabelled";
      if (!stillWrapped && /C:.(?:Users.jo|Work.shop).n\d/.test(result))
        wrong.push(`prose: ${text}`);
      for (const [kind, line] of code)
        if (
          (kind === "labelled" || (label === null && !cutOpen)) &&
          !result.includes(line)
        )
          wrong.push(`${kind} code: ${text}`);
    };
    for (const narration of [false, true])
      for (const body of upToTwo.slice(1)) {
        check(null, narration, body, false, []);
        for (const label of ["", "markdown", "text", "git"]) {
          check(label, narration, body, false, []);
          for (const remark of upToTwo)
            check(label, narration, body, true, remark);
        }
      }
    expect(count).toBe(1368);
    expect(wrong).toEqual([]);
  });
});

describe("a compiler option right in front of a folder", () => {
  const posix = { projects: ["/home/jo/code/shop"], home: "/home/jo" };
  const drive = { projects: ["C:/Work/shop"], home: "C:/Users/jo" };
  it.each<[string, string, string, UserFolders]>([
    [
      "one letter",
      "gcc -I/home/jo/code/shop/include -L/home/jo/lib -F/home/jo/code/shop",
      "gcc -Iinclude -L~/lib -Fshop",
      posix,
    ],
    [
      "one letter in code, in quotes and in a list",
      '`-I/home/jo/code/shop/include` "-L/home/jo/lib" (-I/home/jo/x,-I/home/jo/y)',
      '`-Iinclude` "-L~/lib" (-I~/x,-I~/y)',
      posix,
    ],
    [
      "a drive",
      "-IC:/Work/shop/include -LC:/Users/jo/lib `-IC:\\Work\\shop\\include`",
      "-Iinclude -L~/lib `-Iinclude`",
      drive,
    ],
    [
      "a drive as Git Bash spells it",
      "-I/c/Work/shop/include",
      "-Iinclude",
      drive,
    ],
    [
      "MSVC's form",
      "cl /IC:/Work/shop/include `/IC:\\Users\\jo\\inc`",
      "cl /Iinclude `/I~\\inc`",
      drive,
    ],
    [
      "a word",
      "-isystem/home/jo/x -iquote/home/jo/code/shop/a -idirafter/home/jo/y",
      "-isystem~/x -iquotea -idirafter~/y",
      posix,
    ],
    [
      "a mark that is no option",
      "well-/home/jo/x --prefix=/home/jo/x",
      "well-~/x --prefix=~/x",
      posix,
    ],
    ...[
      "x-I/home/jo2",
      "x-I/home/jo/x",
      "-I/home/jo2/x",
      "--I/home/jo/x",
      "-xI/home/jo/x",
      "-isys/home/jo/x",
      "/srv/-I/home/jo/x",
      "I/home/jo/x",
    ].map((text): [string, string, string, UserFolders] => [
      `nothing in ${text}`,
      text,
      text,
      posix,
    ]),
    ...[
      "/srv/IC:/Work/shop/x",
      "x/IC:/Work/shop/x",
      "-IC:/Work/shop2/x",
      "/ISC:/Work/shop/x",
      "/I/c/Work/shop/x",
    ].map((text): [string, string, string, UserFolders] => [
      `nothing in ${text}`,
      text,
      text,
      drive,
    ]),
  ])("%s", (_name, text, expected, own) => {
    const cleaned = withoutLocalFileLinks(text, own);
    expect(cleaned).toBe(expected);
    expect(withoutLocalFileLinks(cleaned, own)).toBe(cleaned);
    expect(grown(text, own).at(-1)).toBe(expected);
  });
});

describe("a folder right behind an escaped line break or tab", () => {
  const own = {
    projects: ["C:/Work/shop", "/srv/shop"],
    home: "C:/Users/jo",
  };
  it.each<[string, string]>([
    [
      String.raw`"C:/Work/shop/a.ts\nC:/Work/shop/b.ts\tC:/Users/jo/x"`,
      String.raw`"a.ts\nb.ts\t~/x"`,
    ],
    [
      "`\"C:\\\\Work\\\\shop\\\\a.ts\\r\\nC:\\\\Users\\\\jo\"` `'\\n/srv/shop/a.ts'`",
      "`\"a.ts\\r\\n~\"` `'\\na.ts'`",
    ],
    ["`x\\turn/srv/shop/a` n/srv/shop/a", "`x\\turn/srv/shop/a` n/srv/shop/a"],
  ])("%s", (text, expected) => expectCleaned(text, expected, own));
});

describe("another checkout of the run's repository", () => {
  const worktree = {
    projects: ["C:/wt/shop/feat"],
    checkouts: ["C:\\Work\\shop"],
    home: "C:/Users/jo",
  };
  const submodule = {
    projects: ["C:/Work/shop/vendor/lib"],
    checkouts: ["C:/Work/shop"],
    home: null,
  };
  it.each<[string, string, string, UserFolders]>([
    [
      "a path in each",
      "Main has C:/Work/shop/src/a.ts, the worktree C:/wt/shop/feat/src/a.ts",
      "Main has .../shop/src/a.ts, the worktree src/a.ts",
      worktree,
    ],
    [
      "code spans",
      "`C:/Work/shop/README.md` `cd C:/Work/shop && ls`",
      "`.../shop/README.md` `cd .../shop && ls`",
      worktree,
    ],
    [
      "backslashes",
      "C:\\Work\\shop\\src\\a.ts and `C:\\\\Work\\\\shop\\\\b.ts`",
      ".../shop\\src\\a.ts and `.../shop\\\\b.ts`",
      worktree,
    ],
    [
      "the folder alone",
      "In C:/Work/shop, C:/Work/shop/ and C:/Work/shop/**.",
      "In .../shop, .../shop/ and .../shop/**.",
      worktree,
    ],
    [
      "a project in it",
      "`C:/Work/shop/README.md` `C:/Work/shop/vendor/lib/README.md` C:/Work/shop/vendor/lib C:/Work/shop/vendor/lib2/a",
      "`.../shop/README.md` `README.md` lib .../shop/vendor/lib2/a",
      submodule,
    ],
    [
      "one in a project",
      "D:/all/a.ts D:/all/x/shop/a.ts D:/all/x/b.ts",
      "a.ts .../shop/a.ts x/b.ts",
      { projects: ["D:/all"], checkouts: ["D:/all/x/shop"], home: null },
    ],
    [
      "one in the home folder",
      "/home/jo/x/shop/a.ts /home/jo/x/b.ts /home/jo/x/shop",
      ".../shop/a.ts ~/x/b.ts .../shop",
      {
        projects: ["/srv/wt"],
        checkouts: ["/home/jo/x/shop"],
        home: "/home/jo",
      },
    ],
    [
      "one that is the home folder",
      "/home/jo/a.ts /home/jo",
      "~/a.ts ~",
      { projects: ["/srv/wt"], checkouts: ["/home/jo"], home: "/home/jo" },
    ],
    [
      "one that is a project too",
      "C:/Work/shop/src/a.ts C:/Work/shop",
      "src/a.ts shop",
      {
        projects: ["C:/Work/shop"],
        checkouts: ["c:\\work\\Shop\\"],
        home: null,
      },
    ],
    [
      "links and URLs into it",
      "[cart](C:/Work/shop/src/a.ts#L5-L8) [](C:/Work/shop) file:///C:/Work/shop/src/a.ts:5",
      "cart:5-8 .../shop .../shop/src/a.ts:5",
      worktree,
    ],
    [
      "a label with the link's own path, and one with another",
      "[C:/Work/shop/src/a.ts](C:/Work/shop/src/a.ts#L5) [C:/Work/shop/src/a.ts](https://e.test)",
      ".../shop/src/a.ts:5 [.../shop/src/a.ts](https://e.test)",
      worktree,
    ],
    [
      "other spellings of the drive",
      "`Read(//c/Work/shop/**)` /c/Work/shop/a.ts /mnt/c/Work/shop/a.ts",
      "`Read(.../shop/**)` .../shop/a.ts .../shop/a.ts",
      worktree,
    ],
    [
      "names that only start like it",
      "C:/Work/shop2/a.ts C:/Work/shop-old C:/Work/shop.bak/x",
      "C:/Work/shop2/a.ts C:/Work/shop-old C:/Work/shop.bak/x",
      worktree,
    ],
  ])("%s", (_name, text, expected, own) => {
    const cleaned = withoutLocalFileLinks(text, own);
    expect(cleaned).toBe(expected);
    expect(withoutLocalFileLinks(cleaned, own)).toBe(cleaned);
    expect(grown(text, own).at(-1)).toBe(expected);
  });

  it("never shows the folders above it once it is written", () => {
    const text =
      "In `C:/Work/shop/a.ts`, C:\\Work\\shop\\b.ts and [c](C:/Work/shop/c.ts";
    for (const cleaned of grown(text, worktree))
      expect(cleaned).not.toMatch(/Work.shop/);
  });
});

/** Cleans once, twice and as it grows. */
function expectCleaned(text: string, expected: string, own?: UserFolders) {
  const cleaned = withoutLocalFileLinks(text, own);
  expect(cleaned).toBe(expected);
  expect(withoutLocalFileLinks(cleaned, own)).toBe(cleaned);
  expect(grown(text, own).at(-1)).toBe(expected);
}

describe("the one form of a path in an own folder", () => {
  const own = {
    projects: ["D:/wt/feat"],
    checkouts: ["D:/main/Shop"],
    home: "C:/Users/jo",
  };
  it.each([
    ["`file:///D:/main/Shop/src/a.ts`", "`.../Shop/src/a.ts`"],
    ["`D:/main/Shop/src/a.ts:5`", "`.../Shop/src/a.ts:5`"],
    ["see D:/main/Shop.", "see .../Shop."],
    ["`file:///C:/Users/jo/notes.txt`", "`~/notes.txt`"],
    ["`file:///D:/wt/feat/src/a.ts#L5`", "`src/a.ts:5`"],
    ["[`D:/wt/feat/src/a.ts`](file:///D:/wt/feat/src/a.ts#L5)", "`src/a.ts`:5"],
    ["[a.ts](file:///D:/main/Shop/src/a.ts)", "a.ts"],
    ["<file:///D:/other/x/b.ts>", "b.ts"],
    [
      "`D:/wt/feat/Shop/src/a.ts` `Shop/src/a.ts`",
      "`Shop/src/a.ts` `Shop/src/a.ts`",
    ],
    [
      "[](D:/main/Shop/src/a.ts#L5-L8) [](C:/Users/jo/x/) [](D:/wt/feat) [](/D:/wt/feat/a/b.ts)",
      ".../Shop/src/a.ts:5-8 ~/x feat a/b.ts",
    ],
    [
      "<file:///D:/main/Shop> <file:///D:/wt/feat/> file:///C:/Users/jo/x/y.ts:5-8",
      ".../Shop feat/ ~/x/y.ts:5-8",
    ],
    [
      '<a href="file:///D:/main/Shop/a.ts#L4">x</a>',
      '<a href=".../Shop/a.ts:4">x</a>',
    ],
    [
      "[D:\\wt\\feat\\src\\a.ts:5](D:\\wt\\feat\\src\\a.ts:5) [D:/main/Shop and D:/x/b.ts](D:/x/b.ts)",
      "src\\a.ts:5 .../Shop and b.ts",
    ],
    [
      "file:///D:/wt/feat/My%20Docs/C%23/a%23b.ts#L5 vscode://file/D:/wt/feat/x/a.ts:5:2",
      "My Docs/C#/a#b.ts:5 x/a.ts:5:2",
    ],
    [
      "`D:/wt/feat/**` `file:///D:/wt/feat/**` `file:///D:/wt/feat/[id]/a.ts`",
      "`feat/**` `feat/**` `[id]/a.ts`",
    ],
    [
      "idea://open?file=D:/main/Shop/src/a.ts&line=5, `idea://open?file=/c/Users/jo/a.ts&line=5&column=1` [Foo](idea://open?file=C:/Users/jo/a.ts&line=5)",
      ".../Shop/src/a.ts:5, `~/a.ts:5` Foo:5",
    ],
    [
      "idea://open?file=C:/Users/jo/a.ts&project=D:/wt/feat idea://open?file=C%3A%2FUsers%2Fjo%2Fa.ts&line=7.",
      "~/a.ts ~/a.ts:7.",
    ],
  ])("%s", (text, expected) => expectCleaned(text, expected, own));

  it("is the file's name while the home folder isn't known", () => {
    expectCleaned(
      "`C:/Users/jo/x/a.ts` file:///C:/Users/jo/x/a.ts [](C:/Users/jo/x/a.ts) [b](C:/Users/jo) `file:///C:/Users/jo/x/a.ts`",
      "`C:/Users/jo/x/a.ts` a.ts a.ts b `file:///C:/Users/jo/x/a.ts`",
      { ...own, home: null },
    );
  });
});

describe("a removed link's code label that is only the end of its path", () => {
  const own = {
    projects: ["D:/wt/feat", "/srv/feat"],
    checkouts: ["C:/Work/main", "/srv/main"],
    home: "/home/jo",
  };
  const windows = { ...own, home: "C:\\Users\\jo" };
  it.each<[string, string, UserFolders?]>([
    ["[`main/src/a.ts`](C:/Work/main/src/a.ts#L5)", "`.../main/src/a.ts`:5"],
    ["[`a.ts`](file:///C:/Work/main/src/a.ts)", "`.../main/src/a.ts`"],
    ["[`src/a.ts:5`](C:/Work/main/src/a.ts#L5)", "`.../main/src/a.ts:5`"],
    [
      "[see `a.ts` there](C:/Work/main/src/a.ts)",
      "see `.../main/src/a.ts` there",
    ],
    ["[`notes.md`](/home/jo/notes.md)", "`~/notes.md`"],
    ["[`notes.md`](C:/Users/jo/notes.md)", "`~/notes.md`", windows],
    ["[`C:/Work/main/src/a.ts`](C:/Work/main/src/a.ts)", "`.../main/src/a.ts`"],
    ["[`b.ts`](C:/Work/main/src/a.ts)", "`b.ts`"],
    ["[`run()`](C:/Work/main/src/a.ts)", "`run()`"],
    ["[a.ts](C:/Work/main/src/a.ts)", "a.ts"],
    ["[`src/a.ts`](D:/wt/feat/src/a.ts#L5)", "`src/a.ts`:5"],
    ["[`src/a.ts`](/srv/feat/src/a.ts)", "`src/a.ts`"],
    [
      "[`a.ts`](D:/wt/feat/src/a.ts) [`feat/src/a.ts`](D:/wt/feat/src/a.ts)",
      "`src/a.ts` `src/a.ts`",
    ],
    ["[`src/a.ts`](C:/x/main/src/a.ts)", "`.../src/a.ts`"],
    ["[`ain/src/a.ts`](C:/Work/main/src/a.ts)", "`ain/src/a.ts`"],
    [
      "[`./src/a.ts`](C:/Work/main/src/a.ts#L5) [`./notes.md`](/home/jo/notes.md)",
      "`.../main/src/a.ts`:5 `~/notes.md`",
    ],
    [
      "[`.\\src\\a.ts:5`](C:\\Work\\main\\src\\a.ts#L5)",
      "`.../main/src\\a.ts:5`",
    ],
    [
      "[`./b.ts`](C:/Work/main/src/a.ts) [`../a.ts`](C:/Work/main/src/a.ts) [`./`](C:/Work/main)",
      "`./b.ts` `../a.ts` `./`",
    ],
    ["[`./src/a.ts`](D:/wt/feat/src/a.ts#L5)", "`./src/a.ts`:5"],
    ["[`x/src/a.ts`](C:/Work/main/src/a.ts)", "`x/src/a.ts`"],
    [
      "[`MAIN\\Src\\a.ts#L5`](C:\\Work\\main\\src\\a.ts)",
      "`.../MAIN\\Src\\a.ts#L5`",
    ],
    [
      "[`src/A.ts`](/srv/main/src/a.ts) [`src/a.ts`](/srv/main/src/a.ts)",
      "`src/A.ts` `.../main/src/a.ts`",
    ],
    [
      "[`Work/main/src/a.ts`](C:/Work/main/src/a.ts) [`jo/notes.md`](/home/jo/notes.md)",
      "`.../main/src/a.ts` `~/notes.md`",
    ],
    [
      "[`main`](C:/Work/main) [`src/`](/srv/main/src/) [`jo`](/home/jo)",
      "`.../main` `.../main/src/` `~`",
    ],
    [
      "[`a b.ts`](C:/Work/main/my dir/a b.ts) and [`a.ts`](C:/Work/main/a.ts and more",
      "`.../main/my dir/a b.ts` and `.../main/a.ts` and more",
    ],
    [
      "[`a.ts`][1] [`a.ts`]\n\n[1]: C:/Work/main/src/a.ts#L3\n[`a.ts`]: /srv/main/a.ts\n",
      "`.../main/src/a.ts`:3 `.../main/a.ts`\n\n",
    ],
    [
      "[`` a.ts ``](vscode://file/C:/Work/main/src/a.ts:7) [**`a.ts`**](idea://open?file=C:/Work/main/a.ts&line=7)",
      "`` .../main/src/a.ts ``:7 **`.../main/a.ts`**:7",
    ],
    [
      "[`home/jo/x.md`](/home/jo/home/jo/x.md) [`my_x/a.ts`](C:/Work/main/my\\_x/a.ts)",
      "`~/home/jo/x.md` `.../main/my_x/a.ts`",
    ],
  ])("%s", (text, expected, folders = own) =>
    expectCleaned(text, expected, folders),
  );

  it.each<[string, string, UserFolders?]>([
    [
      "[`package.json`](D:/wt/feat/packages/x/package.json) [`./a.ts:5`](D:/wt/feat/src/a.ts#L5)",
      "`packages/x/package.json` `src/a.ts:5`",
    ],
    [
      "[`wt/feat/src/a.ts`](D:/wt/feat/src/a.ts) [`FEAT\\Src\\a.ts`](D:/wt/feat/src/a.ts) [`src/A.ts`](/srv/feat/src/a.ts)",
      "`src/a.ts` `Src\\a.ts` `src/A.ts`",
    ],
    [
      "[`feat`](D:/wt/feat) [`wt/feat`](D:/wt/feat/) [`src/`](/srv/feat/x/src)",
      "`feat` `feat` `x/src/`",
    ],
    [
      "[`b.ts`](D:/wt/feat/src/a.ts) [`run()`](D:/wt/feat/src/a.ts) [`c/a.ts`](D:/wt/feat/src/a.ts) [`/a.ts`](D:/wt/feat/src/a.ts)",
      "`b.ts` `run()` `c/a.ts` `/a.ts`",
    ],
    [
      "[`a.ts` or `b.ts`](D:/wt/feat/src/a.ts#L5) [![`a.ts`](D:/wt/feat/src/a.ts)](D:/wt/feat/x/a.ts)",
      "`src/a.ts` or `b.ts`:5 `src/a.ts`",
    ],
    [
      "[`b.ts`](D:/other/x/b.ts#L5) [`src/a.ts`](D:/wt/other/src/a.ts) [`x/`](D:/other/x/)",
      "`.../b.ts`:5 `.../src/a.ts` `.../x/`",
    ],
    [
      "[`D:/other/x/b.ts`](D:/other/x/b.ts) [`D:\\other\\x\\b.ts:5`](d:/other/x/b.ts#L5) [`file:///D:/other/x/b.ts`](D:/other/x/b.ts)",
      "`.../b.ts` `.../b.ts:5` `.../b.ts`",
    ],
    [
      "[`Makefile:5`](D:/other/x/Makefile#L5) [`c.ts`](D:/other/x/b.ts) [`D:/other/y/b.ts`](D:/other/x/b.ts)",
      "`.../Makefile:5` `c.ts` `b.ts`",
    ],
    ["[`C:/Users/bob`](C:/Users/bob)", "`~`"],
    [
      "[`D:/other/b`](/D:/other/b) [`C:/Users/bob/b:5`](/c/Users/bob/b:5) [`/mnt/d/other/b`](D:/other/b)",
      "`.../b` `.../b:5` `.../b`",
    ],
    [
      "[`a.ts`](/srv/feat/x%60y/a.ts) [``a`b``](/srv/feat/x/a`b)",
      "`x%60y/a.ts` ``x/a`b``",
    ],
    ["[b.ts](D:/other/x/b.ts) [](D:/other/x/b.ts)", "b.ts b.ts"],
  ])("%s", (text, expected, folders = own) =>
    expectCleaned(text, expected, folders),
  );

  it.each<[string, string]>([
    ["[`app.ts`](file:///C:/Work/main/src/app.ts#L5", "`.../main/src/app.ts`"],
    ["[`app.ts`](D:/wt/feat/src/app.ts#L", "`src/app.ts`"],
    ["[`app.ts`](D:/other/src/app.ts:5", "`.../app.ts`"],
    ["[`notes.md`](/home/jo/x/notes.md", "`~/x/notes.md`"],
    ["[`D:/other/b.ts`](D:/other/b.ts", "`.../b.ts`"],
    ["[`app.ts`](D:/wt/feat/src/ap", "`app.ts`"],
    ["[`app.ts`](D:/other/src/", "`app.ts`"],
    ["[app.ts](D:/wt/feat/src/app.ts#L5", "app.ts"],
    [
      "[`app.ts`](D:/wt/feat/src/app.ts:5 for details",
      "`src/app.ts`:5 for details",
    ],
    ["[`app.ts`](D:/other/src/app.ts and more", "`.../app.ts` and more"],
  ])("whose link doesn't end: %s", (text, expected) =>
    expectCleaned(text, expected, own),
  );

  it("needs no known folder for a path outside the project", () => {
    for (const folders of [undefined, { projects: [], home: null }])
      expectCleaned(
        "[`a.ts`](C:/Users/jo/x/a.ts#L5) [`x/a.ts`](/home/jo/x/a.ts) [`/home/jo/a.ts`](/home/jo/a.ts) [`b`](/home/jo/a.ts)",
        "`.../a.ts`:5 `.../x/a.ts` `.../a.ts` `b`",
        folders,
      );
  });

  it("equals a single pass at every prefix", () => {
    const text =
      "See [`src/a.ts`](C:/Work/main/src/a.ts#L5) and [`b`][1].\n\n[1]: /home/jo/b\n";
    const clean = createLocalLinkCleaner(own);
    for (let end = 0; end <= text.length; end++) {
      const so = text.slice(0, end);
      expect(clean(so)).toBe(withoutLocalFileLinks(so, own));
    }
  });
});

describe("a backslash behind a folder that is written with `/`", () => {
  const own = {
    projects: ["D:/wt/feat", "//srv/share/repo"],
    checkouts: ["D:/main/Shop"],
    home: "C:/Users/Jo",
  };
  // `^` stands for a backslash.
  const written = (text: string) => text.replaceAll("^", "\\");
  it.each<[string, string]>([
    // Another one follows, in front of a name.
    ["`D:/wt/feat^src^a.ts:5`", "`src^a.ts:5`"],
    [
      "D:/wt/feat^src^a.ts:5, D:/wt/feat^.github^ci.yml",
      "src^a.ts:5, .github^ci.yml",
    ],
    [
      "C:/Users/Jo^_work^src^a.ts `C:/Users/Jo^_work^src^a.ts`",
      "~^_work^src^a.ts `~^_work^src^a.ts`",
    ],
    [
      "D:/wt/feat^__tests__^a.ts D:/wt/feat^[id]^a.ts D:/wt/feat^(auth)^a.ts",
      "__tests__^a.ts [id]^a.ts (auth)^a.ts",
    ],
    [
      "`D:/main/Shop^__tests__^a.ts` D:/main/Shop^src^a.ts",
      "`.../Shop^__tests__^a.ts` .../Shop^src^a.ts",
    ],
    [
      "/d/wt/feat^__tests__^a.ts `/d/wt/feat^src^a.ts` //?/D:/wt/feat^_x^y",
      "__tests__^a.ts `src^a.ts` _x^y",
    ],
    ["//srv/share/repo^_x^a.ts `//srv/share/repo^_x`", "_x^a.ts `_x`"],
    ["D:/wt/feat^^src^^a.ts C:/Users/Jo^^_w^^a.ts", "src^^a.ts ~^^_w^^a.ts"],
    ["C:/Users/Jo^_my docs^a.ts", "~^_my docs^a.ts"],
    ["D:/wt/feat^node_modules^x", "node_modules^x"],
    // The name ends in an extension.
    [
      "D:/wt/feat^README.md. `D:/wt/feat^README.md:5`",
      "README.md. `README.md:5`",
    ],
    ["cwd D:/wt/feat^nREADME.md", "cwd feat^nREADME.md"],
    [
      "`D:/wt/feat^next.config.js` D:/wt/feat^tsconfig.json",
      "`feat^next.config.js` feat^tsconfig.json",
    ],
    ["C:/Users/Jo^_x.md", "C:/Users/Jo^_x.md"],
    // Code has no escaped marks.
    [
      "`C:/Users/Jo^_work` `C:/Users/Jo^_x.md` `D:/wt/feat^[id]`",
      "`~^_work` `~^_x.md` `[id]`",
    ],
    [
      "`file:///C:/Users/Jo^_work` `x https://e.test/a C:/Users/Jo^_work`",
      "`~/_work` `x https://e.test/a ~^_work`",
    ],
    ['`{"cwd":"D:/wt/feat^"}` `D:/wt/feat^**`', '`{"cwd":"feat^"}` `feat^**`'],
    // Any other one is an escape.
    [
      "C:/Users/Jo^_x C:/Users/Jo^_^_x D:/wt/feat^(1^) D:/wt/feat^_x/y^z",
      "C:/Users/Jo^_x C:/Users/Jo^_^_x D:/wt/feat^(1^) D:/wt/feat^_x/y^z",
    ],
    [
      "`D:/wt/feat^nnpm test` D:/wt/feat^n^nRun D:/wt/feat^r^nRun D:/wt/feat^nsee src^a.ts",
      "`feat^nnpm test` feat^n^nRun feat^r^nRun feat^nsee src^a.ts",
    ],
    ["`D:/wt/feat^src` `D:/wt/feat^`", "`feat^src` `feat^`"],
    // Labels, destinations and URLs.
    [
      "[D:/wt/feat^__tests__^a.ts](D:/wt/feat^__tests__^a.ts#L5) [`D:/wt/feat^_x`](D:/wt/feat^_x^a.ts)",
      "__tests__^a.ts:5 `_x`",
    ],
    [
      "[](D:/wt/feat^__tests__^a.ts) [](D:/wt/feat^(auth)^a.ts) [](C:/Users/Jo^_w^a.ts) [](D:/main/Shop^[x]^a.ts#L5)",
      "__tests__/a.ts (auth)/a.ts ~/_w/a.ts .../Shop/[x]/a.ts:5",
    ],
    [
      "[`a.ts`](D:/wt/feat^__tests__^a.ts) [x](https://e.test 'C:/Users/Jo^_w^a.ts')",
      "`__tests__/a.ts` [x](https://e.test '~^_w^a.ts')",
    ],
    [
      "file:///D:/wt/feat^__tests__^a.ts#L5 <file:///D:/wt/feat^_t^a.ts> `file:///D:/wt/feat^(auth)^a.ts:5`",
      "__tests__/a.ts:5 _t/a.ts `(auth)/a.ts:5`",
    ],
  ])("%s", (text, expected) =>
    expectCleaned(written(text), written(expected), own),
  );

  it("keeps today's rule for a folder without a drive or share", () => {
    const posix = { projects: ["/srv/shop"], home: "/home/jo" };
    const text = "`/srv/shop^_x^a.ts` /home/jo^_x^a.ts";
    expectCleaned(written(text), written(text), posix);
    expectCleaned(written("`/srv/shop^src^a.ts`"), written("`shop^src^a.ts`"), {
      ...posix,
      projects: ["/srv/shop"],
    });
  });

  it("stays linear on 200 KB of them", { timeout: 30_000 }, () => {
    for (const unit of ["C:/Users/Jo^_", "^_", "^_a ", "^", "^_a/", ".a-"])
      for (const head of ["D:/wt/feat^_", "`D:/wt/feat^", "[a](D:/wt/feat^_"]) {
        const text = written(head + unit.repeat(200_000 / unit.length));
        const started = performance.now();
        withoutLocalFileLinks(text, own);
        expect(performance.now() - started).toBeLessThan(3000);
      }
  });
});

describe("a URL is split before it is decoded", () => {
  const own = {
    projects: ["D:/wt/feat", "/srv/shop"],
    home: "/home/jo",
  };
  it.each<[string, string]>([
    [
      "[](idea://open?file=D%3A%2Fwt%2Ffeat%2Fa%26b.ts&line=5) idea://open?file=D%3A%2Fwt%2Ffeat%2Fa%26b.ts&line=5",
      "a&b.ts:5 a&b.ts:5",
    ],
    [
      "[](vscode://file/D:/wt/feat/a%23b.ts:5) vscode://file/D:/wt/feat/a%3Fb.ts `vscode://file/D:/wt/feat/C%23/a.ts`",
      "a#b.ts:5 a?b.ts `C#/a.ts`",
    ],
    [
      "[](vscode://file/srv/shop/a.ts%3Fline=5) [](vscode://file/srv/shop/a.ts%23L5) [](idea://open?file=%2Fsrv%2Fshop%2Fa.ts%3A5)",
      "a.ts:5 a.ts:5 a.ts:5",
    ],
    [
      "[](vscode://file/srv/shop/a.ts:5?windowId=_blank) [](vscode://file/srv/shop/a.ts?root=/srv/shop)",
      "a.ts:5 a.ts",
    ],
    [
      "[](file:///srv/shop/a%23L5) [](file:///srv/shop/a%3Fb.ts#L5)",
      "a#L5 a?b.ts:5",
    ],
    [
      "[Foo](idea://open?project=/srv/shop&file=/srv/shop/src/a.ts&line=5) idea://open?project=/srv/shop&file=/srv/shop/src/a.ts&line=5. `idea://open?project=/srv/shop&file=/srv/shop/src/a.ts&line=5`",
      "Foo:5 src/a.ts:5. `src/a.ts:5`",
    ],
    [
      "atom://core/open/file?line=5&filename=/srv/shop/a.ts, idea://open?PATH=/srv/shop/Makefile:7&project=/srv/shop end",
      "a.ts:5, Makefile:7 end",
    ],
    [
      "idea://open?project=/srv/shop&file=/srv/shop/(auth)/[id]/a.ts&line=5 (idea://open?cwd=/srv/shop&x=1)",
      "(auth)/[id]/a.ts:5 (shop)",
    ],
    [
      "[](x://open?url=https://e.test&root=/srv/shop) [](x://open?project=/srv/shop&path=src/a.ts:5)",
      "shop a.ts:5",
    ],
    [
      "[a](txmt://open?url=file:///srv/shop/a.ts&line=5) [](txmt://open?url=file%3A%2F%2F%2Fsrv%2Fshop%2Fa%2520b.ts)",
      "a:5 a b.ts",
    ],
    [
      "[`a.ts`](idea://open?project=/srv/shop&file=/srv/shop/src/a.ts&line=5)",
      "`src/a.ts`:5",
    ],
  ])("%s", (text, expected) => expectCleaned(text, expected, own));

  it("keeps an `&` in the name of an own folder", () => {
    expectCleaned(
      "idea://open?file=C:/R&D/app/x.ts&line=5 [](idea://open?file=C%3A%2FR%26D%2Fapp%2Fx.ts&line=5)",
      "x.ts:5 x.ts:5",
      { projects: ["C:/R&D/app"], home: null },
    );
  });

  it.each<[string, string]>([
    ["`file:///srv/shop/docs/a%60b.md`", "`docs/a%60b.md`"],
    [
      "[g](https://e.test 'Read file:///home/jo/O%27B/n.md')",
      "[g](https://e.test 'Read ~/O%27B/n.md')",
    ],
    [
      '[g](https://e.test "file:///srv/shop/a%22b.md") [g](https://e.test (file:///srv/shop/a%29b.md))',
      '[g](https://e.test "a%22b.md") [g](https://e.test (a%29b.md))',
    ],
    ['<a href="file:///srv/shop/a%22b.md">x</a>', '<a href="a%22b.md">x</a>'],
    ["`file:///srv/shop/%28auth%29/a%20b.ts`", "`(auth)/a b.ts`"],
    ["file:///srv/shop/it%27s.md", "it's.md"],
  ])("and adds no mark that ends %s", (text, expected) =>
    expectCleaned(text, expected, own),
  );

  it("stays linear on 200 KB of parameters", { timeout: 30_000 }, () => {
    for (const unit of ["file=/srv/a.ts&", "a=/b&", "&a", "&a="])
      for (const head of ["idea://open?x=/a&", "[a](idea://open?x=/a&"]) {
        const text = head + unit.repeat(200_000 / unit.length);
        const started = performance.now();
        withoutLocalFileLinks(text, own);
        expect(performance.now() - started).toBeLessThan(3000);
      }
  });
});

describe("a kept link's title", () => {
  const own = { projects: ["/home/jo/code/shop"], home: "/home/jo" };
  it.each([
    [
      '[docs](https://example.org "Open /home/jo/project")',
      '[docs](https://example.org "Open ~/project")',
    ],
    [
      "[docs](https://example.org/home/jo/x 'See /home/jo/code/shop/a.ts') z",
      "[docs](https://example.org/home/jo/x 'See a.ts') z",
    ],
    [
      '![x](https://example.org/a.png "at /home/jo/project")',
      '![x](https://example.org/a.png "at ~/project")',
    ],
    [
      '[docs](docs/a.md "at /home/jo/code/shop/docs/a.md")',
      '[docs](docs/a.md "at docs/a.md")',
    ],
    [
      '[a](<docs/a b.md>  (file:///home/jo/x.ts#L5, https://e.test/home/jo "/home/jo/y))/home/jo/z',
      '[a](<docs/a b.md>  (~/x.ts:5, https://e.test/home/jo "~/y))~/z',
    ],
    [
      '[![b](https://e.test/b.svg "/home/jo/b.svg")](https://e.test "T")',
      '[![b](https://e.test/b.svg "~/b.svg")](https://e.test "T")',
    ],
    [
      '[r]: https://e.test/home/jo "Open /home/jo/x"\n',
      '[r]: https://e.test/home/jo "Open ~/x"\n',
    ],
  ])("%s", (text, expected) => expectCleaned(text, expected, own));

  it("changes nothing but a local URL without own folders", () => {
    expectCleaned(
      '[a](https://e.test "/home/jo/x and file:///home/jo/y.ts")',
      '[a](https://e.test "/home/jo/x and y.ts")',
    );
  });
});

describe("a URL into a long folder", () => {
  // Written without its escape, a character is as long as three of them.
  const folders = [10, 34, 120].map((n) => `/srv/${"工".repeat(n)}`);
  it.each([...folders, `C:/Work/${"d".repeat(320)}`])("%s", (folder) => {
    const own = { projects: [folder], home: null };
    const url = `file://${folder[0] === "/" ? "" : "/"}${encodeURI(folder)}`;
    const text = `See ${url}/src/a.ts here, \`${url}/src/文档.ts\`, <${url}/b.ts#L5>, ${url.replaceAll("/", "%2F").replace("file:%2F%2F", "file://")}%2F${"%E6%96%87".repeat(900)}`;
    const cleaned = withoutLocalFileLinks(text, own);
    expect(cleaned).toBe(
      `See src/a.ts here, \`src/文档.ts\`, b.ts:5, ${"文".repeat(900)}`,
    );
    expect(withoutLocalFileLinks(cleaned, own)).toBe(cleaned);
  });
});

describe("words and paths beside a link that is removed", () => {
  const own = {
    projects: ["C:/Work/shop"],
    checkouts: ["C:/Work/old shop"],
    home: "C:/Users/jo",
  };
  it.each([
    ["[project](C:/Work/shop for details) z", "project for details) z"],
    ["[project](C:/Work/shop/ for details)", "project for details)"],
    ["[p](file:///C:/Work/shop for it)", "p for it)"],
    ["[p](C:/Work/shop see src/a.ts)", "p see src/a.ts)"],
    ["[p](C:/Work/shop src/a.ts leaks)", "p src/a.ts leaks)"],
    ["[p](C:/Users/jo has it)", "p has it)"],
    ["[p](C:/Work/old shop has it)", "p has it)"],
    ["[p](C:/Work/shop/My Docs) z", "p z"],
    ["[p](C:/Work/shop app/x.ts) z", "p z"],
    ['[p](C:/Work/shop "T") z', "p z"],
    ["[a](C:/x/a.ts)C:/Work/shop/src/b.ts", "asrc/b.ts"],
    ["x[C:/Work/shop/a.ts](https://e.test)", "x[a.ts](https://e.test)"],
    ["[a](C:/x/a.ts#L5)C:/Users/jo/b.ts C:/Users/jo/c", "a:5~/b.ts ~/c"],
    [
      "[a](C:/x/a.ts)[b](C:/x/b.ts)C:/Work/old shop/c.ts",
      "ab.../old shop/c.ts",
    ],
    ["<file:///C:/x/a.ts>C:/Work/shop/src/b.ts", "a.tssrc/b.ts"],
    ["[a][r]C:/Users/jo/b\n\n[r]: C:/x/a.ts\n", "a~/b\n\n"],
    [
      "[![a](C:/x/a.png)C:/Work/shop/b.ts C:/x/c.ts](C:/x/c.ts)C:/Users/jo/d",
      "ab.ts c.ts~/d",
    ],
    ["C:/Work/[shop](file:///C:/Work/shop)/src", "src"],
    ["C:/Work/[sh](C:/x/sh)op/src and C:/Work/shop", "src and shop"],
    ["[a](C:/x/a.ts)C:/Work/shop2/b.ts", "aC:/Work/shop2/b.ts"],
  ])("%s", (text, expected) => expectCleaned(text, expected, own));

  it("reads a POSIX folder there too", () => {
    const posix = { projects: ["/srv/shop"], home: "/home/jo" };
    expectCleaned("[a](/home/me/a.ts)/srv/shop/src/b.ts", "asrc/b.ts", posix);
    expectCleaned("[a](/home/me/a.ts)//srv/shop/src/b.ts", "a/src/b.ts", posix);
    expectCleaned("a[/srv/shop/b](/home/me/a.ts)", "ab", posix);
    expectCleaned("/srv/[shop](/srv/shop)/src", "src", posix);
  });

  it("stays linear on 200 KB of them", { timeout: 30_000 }, () => {
    for (const unit of [
      "[a](C:/x)C:/Users/jo ",
      "[a](C:/x)b",
      '[a](b "C:/Users/jo")',
    ]) {
      const started = performance.now();
      withoutLocalFileLinks(unit.repeat(Math.ceil(200_000 / unit.length)), own);
      expect(performance.now() - started).toBeLessThan(3000);
    }
  });
});

const WEB_FIRST = [
  "[guide][r]\n\n[r]: https://example.test/guide\n[r]: C:/repo/private.md",
  "[guide][r]\n\n[r]: https://example.test/guide\n",
];
const LOCAL_FIRST = [
  "[guide][r]\n\n[r]: C:/repo/private.md\n[r]: https://example.test/guide",
  "guide\n\n[r]: https://example.test/guide",
];

describe("two reference definitions with one key", () => {
  it.each([
    ["the web one first", ...WEB_FIRST],
    ["the local one first", ...LOCAL_FIRST],
    [
      "the web one first, with more text",
      `${WEB_FIRST[0]}\n\nEnd [r].`,
      `${WEB_FIRST[1]}\nEnd [r].`,
    ],
    [
      "the local one first, with more text",
      `${LOCAL_FIRST[0]}\n\nEnd [r].`,
      `${LOCAL_FIRST[1]}\n\nEnd r.`,
    ],
    [
      "the local one far below, in another case",
      "[A B]: <https://e.test> 'T'\nSee [x][a b].\n\n> [a  b]: C:/x/a.ts\n",
      "[A B]: <https://e.test> 'T'\nSee [x][a b].\n\n",
    ],
    [
      "a relative one after the local one",
      "[a][r]\n\n[r]: C:/x/a.ts\n\n[r]: src/a.ts\n",
      "a\n\n\n[r]: src/a.ts\n",
    ],
  ])(
    "%s: the first counts and only the local one goes",
    (_, text, expected) => {
      const cleaned = withoutLocalFileLinks(text);
      expect(cleaned).toBe(expected);
      expect(withoutLocalFileLinks(cleaned)).toBe(cleaned);
    },
  );
});

describe("reference ids that differ in an emphasis mark", () => {
  it.each([
    [
      "two local ones",
      "[a][x_y] and [b][x~y]\n\n[x_y]: C:/x/a.ts#L10\n[x~y]: C:/x/b.ts#L20\n",
      "a:10 and b:20\n\n",
    ],
    [
      "a local and a web one",
      "[a][x_y], [b][x~y], [x~y][] and [x~y]\n\n[x_y]: C:/x/a.ts#L10\n[x~y]: https://e.test/b\n",
      "a:10, [b][x~y], [x~y][] and [x~y]\n\n[x~y]: https://e.test/b\n",
    ],
    [
      "a local one and none",
      "[a][x_y] ![b][ X_Y ] [x*y] [c][x\ny_z]\n\n[x_y]: C:/x/a.ts\n[X Y_z]: C:/x/c.ts\n",
      "a b [x*y] c\n\n",
    ],
    [
      "an escaped mark",
      "[a][x\\_y] [b][x_y]\n\n[x\\_y]: C:/x/a.ts#L1\n",
      "a:1 [b][x_y]\n\n",
    ],
  ])("%s", (_name, text, expected) => expectCleaned(text, expected));

  it("cleans a block again when a definition it names arrives", () => {
    const clean = createLocalLinkCleaner();
    const text = "[a][1]\n\n[b][2]\n\n[1]: C:/x/a.ts\n";
    expect(clean(text)).toBe("a\n\n[b][2]\n\n");
    expect(clean(`${text}[2]: C:/x/b.ts:4\n`)).toBe("a\n\nb:4\n\n");
    expect(clean(`${text}[2]: C:/x/b.ts:40\n`)).toBe("a\n\nb:40\n\n");
    expect(clean(text)).toBe("a\n\n[b][2]\n\n");
  });

  it("reads no other block again then", () => {
    const read = vi.spyOn(Lexer.prototype, "inlineTokens");
    onTestFinished(() => read.mockRestore());
    /** The blocks that `clean` reads for `text`. */
    const readFor = (text: string) => {
      read.mockClear();
      clean(text);
      return read.mock.calls.map(([block]) => String(block).trim());
    };
    const clean = createLocalLinkCleaner();
    const uses = Array.from({ length: 50 }, (_, i) => `see x [r${i}]\n\n`);
    let text = `${uses.join("")}[r7]: C:/x/f7.ts:7\n`;
    const first = readFor(text).filter((block) => block.includes("see"));
    expect(first).toHaveLength(50);
    for (const id of [3, 40]) {
      text += `[r${id}]: C:/x/f${id}.ts:${id}\n`;
      const blocks = readFor(text).filter((block) => block.includes("see"));
      expect(blocks.every((b) => b.includes(`[r${id}]`))).toBe(true);
      expect(blocks).toHaveLength(1);
    }
  });

  it("stays linear in the number of definitions", { timeout: 30_000 }, () => {
    const all = Array.from({ length: 6000 }, (_, i) => i);
    const uses = all.map((i) => `- see [file ${i}][r${i}]\n`).join("");
    const definitions = all.map((i) => `[r${i}]: C:/x/f${i}.ts#L${i}\n`);
    const started = performance.now();
    const cleaned = withoutLocalFileLinks(`${uses}\n${definitions.join("")}`);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(cleaned).toContain("- see file 5999:5999\n");
  });
});

describe("createLocalLinkCleaner", () => {
  it.each([
    WEB_FIRST[0],
    LOCAL_FIRST[0],
    `${LOCAL_FIRST[0]}\n\nEnd [r].`,
    "~~~sh\n> ~~~\n[a](C:/x)\n~~~\n[a](C:/x)",
    "- [a](C:/x)\n- [a](C:/x)\n",
    "[a][1] and [b][2]\n\n[1]: C:/x/a.ts\n\n[2]: C:/x/b.ts:4\n",
    "```md\n- [a](C:/x)\n- [a](C:/x)\n```",
    "a\n\n```\n[a](C:/x)\n```\n[a](C:/x",
    "a [b C:/x/a.ts\n\nc",
    "",
    "no link at all",
  ])("equals a single pass at every prefix of %j", (text) => {
    const clean = createLocalLinkCleaner();
    for (let end = 0; end <= text.length; end++) {
      const so = text.slice(0, end);
      expect(clean(so)).toBe(withoutLocalFileLinks(so));
    }
  });

  it.each([
    ["no own folders", undefined],
    [
      "two own folders",
      { projects: ["C:/ProjectRepos/app"], home: "C:/Users/me" },
    ],
  ])(
    "streams a 60 KB answer in small chunks with %s",
    { timeout: 30_000 },
    (_name, folders) => {
      const block =
        "See [src/a.ts](file:///C:/Users/me/repo/src/a.ts#L10-L20), *not* `b`.\n\n";
      const text = block.repeat(Math.ceil(60_000 / block.length));
      const clean = createLocalLinkCleaner(folders);
      const started = performance.now();
      let shown = "";
      for (let end = 12; end < text.length + 12; end += 12)
        shown = clean(text.slice(0, end));
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(shown).toBe(withoutLocalFileLinks(text, folders));
    },
  );
});
