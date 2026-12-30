import { describe, expect, it } from "vitest";
import { GUIDE_SECTIONS } from "@/features/help/content";
import { guideNav } from "@/features/help/guide-groups";
import { readGuidePage } from "@/features/help/guide-outline";
import {
  buildGuideIndex,
  GUIDE_QUERY_LIMIT,
  type GuideIndex,
  markParts,
  matchIn,
  phrasePattern,
  searchGuide,
} from "@/features/help/guide-search";
import { resolveBody } from "@/features/help/resolve-body";
import { formatBinding } from "@/lib/hotkeys/binding";
import { effectiveBindings } from "@/lib/hotkeys/default-binding";
import { queryTokens } from "@/lib/hotkeys/search";

const pages = (bodies: Record<string, string>) =>
  buildGuideIndex(
    Object.entries(bodies).map(([label, body]) => ({
      id: label.toLowerCase(),
      label,
      text: readGuidePage(body),
    })),
  );

/** The real guide, as the screen indexes it. */
function guide(ai: boolean, overrides: Record<string, string | null> = {}) {
  const bindings = effectiveBindings(overrides);
  return buildGuideIndex(
    guideNav(GUIDE_SECTIONS.filter((s) => ai || !s.ai)).flatMap((g) =>
      g.sections.map((s) => ({
        id: s.id,
        label: s.label,
        text: readGuidePage(resolveBody(s.body, ai, bindings)),
      })),
    ),
  );
}

const allMatches = (index: GuideIndex, query: string, openPageId: string) =>
  searchGuide(index, query, openPageId, Number.POSITIVE_INFINITY).results;

const marked = (text: string, query: string) =>
  markParts(text, queryTokens(query))
    .filter((p) => p.hit)
    .map((p) => p.text);

const small = pages({
  Branches: `# Branches & compare

Intro above any heading.

## Create a branch

- **Name it.** Type a name, then press Enter.
- Plain item about rebasing.

### From a tag

Pick the tag first.

## Re-run checks

Nothing else here.`,
  Stashes: `# Put work aside

## Stash

**Keep a name.** Every stash can carry one.`,
});

describe("what matches", () => {
  it.each(["", "   ", "-", " -- - "])("%j finds nothing", (query) => {
    expect(allMatches(small, query, "branches")).toEqual([]);
  });

  it.each(["zebra", ".*", "[", "branch zebra"])("%j has no match", (query) => {
    expect(allMatches(small, query, "branches")).toEqual([]);
  });

  it("body text alone, in any case", () => {
    expect(allMatches(small, "REBASING", "stashes")).toEqual([
      {
        title: "Create a branch",
        context: "Branches",
        excerpt: "Plain item about rebasing.",
        target: {
          page: "branches",
          kind: "block",
          position: 2,
          heading: 0,
          words: ["rebasing"],
        },
      },
    ]);
  });

  it("tokens split between the heading and the body", () => {
    expect(
      allMatches(small, "create rebasing", "branches").map((r) => r.target),
    ).toEqual([
      {
        page: "branches",
        kind: "block",
        position: 2,
        heading: 0,
        words: ["create", "rebasing"],
      },
    ]);
  });

  it("tokens split between the page label and the body", () => {
    expect(
      allMatches(small, "stashes carry", "branches").map((r) => r.target),
    ).toEqual([
      {
        page: "stashes",
        kind: "block",
        position: 0,
        heading: 0,
        words: ["stashes", "carry"],
      },
    ]);
  });

  it("nothing for a block whose heading alone holds the token", () => {
    expect(allMatches(small, "create", "branches")).toEqual([
      {
        title: "Create a branch",
        context: "Branches",
        excerpt: null,
        target: { page: "branches", kind: "heading", heading: 0 },
      },
    ]);
  });

  // "Pick the tag first." comes along: it sits under both headings as well.
  it("a level 3 heading by its level 2 heading too, and so its block", () => {
    expect(allMatches(small, "tag create", "branches")).toEqual([
      {
        title: "From a tag",
        context: "Branches · Create a branch",
        excerpt: null,
        target: { page: "branches", kind: "heading", heading: 1 },
      },
      {
        title: "From a tag",
        context: "Branches · Create a branch",
        excerpt: "Pick the tag first.",
        target: {
          page: "branches",
          kind: "block",
          position: 3,
          heading: 1,
          words: ["tag", "create"],
        },
      },
    ]);
  });

  it("a block above the first heading, naming the page once", () => {
    expect(allMatches(small, "intro", "branches")).toEqual([
      {
        title: "Branches",
        context: "",
        excerpt: "Intro above any heading.",
        target: {
          page: "branches",
          kind: "block",
          position: 0,
          heading: -1,
          words: ["intro"],
        },
      },
    ]);
  });

  it.each([
    ["servers warns", "Escalation.", "MCP · Servers · Destructive tools"],
    ["servers quoll", "Destructive tools", "MCP · Servers"],
    ["servers bilby", "Servers", "MCP"],
    ["mcp numbat", "Alone", "MCP"],
  ])("a block by every heading above it: %j", (query, title, context) => {
    const index = pages({
      MCP: `# M

### Alone

A numbat.

## Servers

A bilby.

### Destructive tools

**Escalation.** It warns.

A quoll.`,
    });
    expect(
      allMatches(index, query, "mcp").map((r) => [r.title, r.context]),
    ).toEqual([[title, context]]);
  });

  it("a page by its level 1 title, which the row shows as context", () => {
    const [page] = allMatches(small, "aside", "branches");
    expect(page).toEqual({
      title: "Stashes",
      context: "Put work aside",
      excerpt: null,
      target: { page: "stashes", kind: "title" },
    });
    expect(marked(page.context, "aside")).toEqual(["aside"]);
  });

  it("no phrase across a page's label and its title", () => {
    const index = pages({
      "Repo and repositories": "# X",
      Repositories: "# Repositories",
    });
    expect(
      allMatches(index, "repositories repo", "x").map((r) => r.title),
    ).toEqual(["Repo and repositories", "Repositories"]);
  });

  it("a page by words spread over its label and its title", () => {
    expect(allMatches(small, "stashes aside", "x").map((r) => r.title)).toEqual(
      ["Stashes"],
    );
  });

  it("nothing by the mark that joins a row's path", () => {
    expect(allMatches(small, "·", "branches")).toEqual([]);
    const index = pages({ Lens: "# The lens\n\n## Fork · Upstream" });
    expect(allMatches(index, "·", "lens").map((r) => r.title)).toEqual([
      "Fork · Upstream",
    ]);
  });

  it("a page whose title is its label, with no context", () => {
    const index = pages({ Tasks: "# Tasks\n\nRun a script." });
    expect(allMatches(index, "tasks", "tasks")[0].context).toBe("");
  });

  it('"Re-run" for "rerun", marked with its hyphen', () => {
    const [heading] = allMatches(small, "rerun", "branches");
    expect(heading.title).toBe("Re-run checks");
    expect(markParts(heading.title, queryTokens("rerun"))).toEqual([
      { text: "Re-run", hit: true },
      { text: " checks", hit: false },
    ]);
  });
});

describe("a very long query", () => {
  it("is searched by its start alone, and throws nothing", () => {
    const [found] = allMatches(
      pages({ Git: `# G\n\n${"git ".repeat(80)}` }),
      "git ".repeat(2000),
      "git",
    );
    expect(found.title).toBe("Git");
    // What the cut leaves out needs no match, and no row carries it.
    const [row, ...more] = allMatches(
      small,
      `${"rebasing ".repeat(30)}zebra`,
      "branches",
    );
    expect(more).toEqual([]);
    expect(row.target).toHaveProperty(
      "words",
      queryTokens("rebasing ".repeat(30).slice(0, GUIDE_QUERY_LIMIT)),
    );
  });

  it("may be cut inside a character", () => {
    const emoji = String.fromCodePoint(0x1f600);
    const text = "a".repeat(GUIDE_QUERY_LIMIT - 1) + emoji;
    const [{ target }] = allMatches(
      pages({ P: `# P\n\n${text} b` }),
      text,
      "p",
    );
    const words = "words" in target ? target.words : [];
    expect(words.join("")).toHaveLength(GUIDE_QUERY_LIMIT);
    expect(markParts(text, words)).toEqual([{ text, hit: true }]);
  });
});

describe("the order", () => {
  const body = (n: number) =>
    `# P${n}\n\n## Fetch ${n}\n\nplain fetch ${n}\n\n**Fetch lead ${n}.** text\n\n## Other ${n}\n\nlast fetch ${n}`;
  const index = pages({
    "Fetch A": body(1),
    "Fetch B": body(2),
    "Fetch C": body(3),
  });

  it("is pages, headings, leads, then the rest, the open page first in each", () => {
    expect(
      allMatches(index, "fetch", "fetch b").map((r) =>
        r.excerpt?.startsWith("plain") || r.excerpt?.startsWith("last")
          ? r.excerpt
          : `${r.title} (${r.context})`,
      ),
    ).toEqual([
      "Fetch B (P2)",
      "Fetch A (P1)",
      "Fetch C (P3)",
      "Fetch 2 (Fetch B)",
      "Fetch 1 (Fetch A)",
      "Fetch 3 (Fetch C)",
      "Fetch lead 2. (Fetch B · Fetch 2)",
      "Fetch lead 1. (Fetch A · Fetch 1)",
      "Fetch lead 3. (Fetch C · Fetch 3)",
      "plain fetch 2",
      "last fetch 2",
      "plain fetch 1",
      "last fetch 1",
      "plain fetch 3",
      "last fetch 3",
    ]);
  });
});

describe("the closest first, inside a tier", () => {
  const titles = (index: GuideIndex, query: string, open: string) =>
    allMatches(index, query, open).map((r) => r.title);

  it("puts the sign-in headings above one that borrows a word from its section", () => {
    const index = pages({
      Changes: "# C\n\n## Committing\n\n### Hooks, sign-off and push",
      Discussions: "# D\n\n## Sign-in and loading problems",
      Bitbucket: "# B\n\n## If sign-in fails",
      Settings: "# S\n\n## Sign-ins and tokens",
    });
    expect(titles(index, "sign in", "changes")).toEqual([
      "Sign-in and loading problems",
      "If sign-in fails",
      "Sign-ins and tokens",
      "Hooks, sign-off and push",
    ]);
  });

  it("is the phrase, then every word, then some of them", () => {
    const steps = [
      "## Committing",
      "### Sign off",
      "### In front of a sign",
      "### SIGN IN",
      "### Re-sign-in",
      "text",
      "- sign off here",
      "- in front of a sign",
      "- you Sign-in",
    ];
    const index = pages({ Page: ["# P", ...steps].join("\n\n") });
    expect(
      allMatches(index, "sign in", "page").map((r) => r.excerpt ?? r.title),
    ).toEqual([
      "SIGN IN",
      "Re-sign-in",
      "In front of a sign",
      "Sign off",
      "you Sign-in",
      "in front of a sign",
      "sign off here",
    ]);
  });

  it("goes by the open page, then guide order, between equally close ones", () => {
    const body = (n: number) => `# P\n\n## Sign-in ${n}\n\n## In a sign ${n}`;
    const index = pages({ A: body(1), B: body(2), C: body(3) });
    expect(titles(index, "sign in", "b")).toEqual([
      "Sign-in 2",
      "Sign-in 1",
      "Sign-in 3",
      "In a sign 2",
      "In a sign 1",
      "In a sign 3",
    ]);
  });

  it("puts a block's distance before a word in its lead", () => {
    const index = pages({
      Page: `# P

**Other binary files.** Sign here.

**In a sign.** Text.

Then sign in.`,
    });
    expect(
      allMatches(index, "sign in", "page").map((r) => r.excerpt ?? r.title),
    ).toEqual(["Then sign in.", "…Sign here.", "…Text."]);
  });

  it.each([
    ["sign in", "Sign-in problems", true],
    ["sign in", "to SIGN  in", true],
    ["sign in", "signing", false],
    ["sub-issues", "Sub-issues", true],
    ["re-run all", "Rerun all jobs", true],
    ["pull requests", "a pull request stack", false],
    ["pull requests", "your Pull\nRequests", true],
    ["c++ (a|b)", "in C++ (a|b).", true],
    ["a.c d", "abc d", false],
  ])("the phrase %j in %j: %s", (query, text, held) => {
    expect(phrasePattern(queryTokens(query)).test(text)).toBe(held);
  });

  it("takes no phrase across the end of a word", () => {
    const index = pages({
      Page: "# P\n\n**Create a pull request stack.** It requests.\n\nThe pull requests.",
    });
    expect(
      allMatches(index, "pull requests", "page").map(
        (r) => r.excerpt ?? r.title,
      ),
    ).toEqual(["The pull requests.", "…It requests."]);
  });

  it("counts a lead together with the headings over it", () => {
    const index = pages({
      Changes: `# C

A commit has a message, and AI can generate one.

## Committing

### Write the message

**Generate with AI.** Fills it in.

## Other

To generate commit message text, wait.`,
    });
    expect(
      allMatches(index, "generate commit message", "changes").map(
        (r) => r.excerpt ?? r.title,
      ),
    ).toEqual([
      "To generate commit message text, wait.",
      "…Fills it in.",
      "A commit has a message, and AI can generate one.",
    ]);
  });

  it("changes nothing for one word", () => {
    const index = pages({
      A: "# P\n\n## Assigned\n\n## Sign",
      B: "# P\n\n## Sign-in\n\n## Designs",
    });
    expect(titles(index, "sign", "b")).toEqual([
      "Sign-in",
      "Designs",
      "Assigned",
      "Sign",
    ]);
  });
});

describe("the limit", () => {
  const lines = Array.from({ length: 51 }, (_, i) => `needle ${i}`);
  const index = pages({ Many: ["# Many", ...lines].join("\n\n") });

  it.each([
    [0, 0],
    [1, 1],
    [50, 50],
    [51, 51],
    [52, 51],
  ])("%i gives %i rows and the count of all", (limit, rows) => {
    const { total, results } = searchGuide(index, "needle", "many", limit);
    expect(total).toBe(51);
    expect(results).toHaveLength(rows);
    expect(results).toEqual(allMatches(index, "needle", "many").slice(0, rows));
  });

  it("cuts after the order: a late heading beats early paragraphs", () => {
    const both = pages({
      Many: ["# Many", ...lines].join("\n\n"),
      Late: "# Late\n\n## The needle",
    });
    const { total, results } = searchGuide(both, "needle", "many", 1);
    expect(total).toBe(52);
    expect(results.map((r) => r.title)).toEqual(["The needle"]);
  });

  it("no token counts nothing", () => {
    expect(searchGuide(index, " - ", "many", 50)).toEqual({
      total: 0,
      results: [],
    });
  });
});

describe("the excerpt", () => {
  const words = (n: number, word: string) => Array(n).fill(word).join(" ");
  const excerpt = (body: string, query: string) =>
    allMatches(pages({ Page: `# Page\n\n${body}` }), query, "page")[0].excerpt;

  it("is about 120 characters around the match, cut at spaces", () => {
    const text = excerpt(
      `${words(40, "before")} needle ${words(40, "after")}`,
      "needle",
    );
    expect(text).toMatch(/^…(before )+needle( after)+…$/);
    expect(text?.length).toBeGreaterThan(100);
    expect(text?.length).toBeLessThanOrEqual(122);
  });

  it("has no ellipsis at an end it reaches", () => {
    const start = excerpt(`needle ${words(40, "after")}`, "needle");
    expect(start).toMatch(/^needle( after)+…$/);
    const end = excerpt(`${words(40, "before")} needle`, "needle");
    expect(end).toMatch(/^…(before )+needle$/);
    expect(end?.length).toBeGreaterThan(100);
  });

  it("keeps a match longer than the window whole", () => {
    const long = "x".repeat(200);
    expect(
      excerpt(`${words(40, "a")} ${long} ${words(40, "b")}`, long),
    ).toMatch(/^…(a )*x{200}…$/);
  });

  const long = words(40, "filler");

  it.each([
    ["**Stash it.** Then go on.", "stash", "…Then go on."],
    ["**Stash** — then go on.", "stash", "…then go on."],
    [
      `**Edit it.** Go on. ${long} Edit again.`,
      "edit",
      /^…Go on[.]( filler)+…$/,
    ],
    ["**Re**base is one word.", "re", "…base is one word."],
    ["**Stash it.**", "stash", null],
    ["**Stash it**.", "stash", null],
  ])("is what follows a lead that holds the match: %j", (body, query, text) => {
    if (text instanceof RegExp) expect(excerpt(body, query)).toMatch(text);
    else expect(excerpt(body, query)).toBe(text);
  });

  it("is around the phrase, not the words that come before it", () => {
    expect(
      excerpt(
        `**Find.** A match, whose word is whole. ${long} The Match whole word box.`,
        "match whole word",
      ),
    ).toMatch(/^…(filler )+The Match whole word box[.]$/);
  });

  it("is around the furthest word where there is no phrase", () => {
    expect(excerpt(`A quoll. ${long} A bilby.`, "quoll bilby")).toMatch(
      /^…(filler )+A bilby[.]$/,
    );
  });

  it.each([
    ["**Name it.** Type a name first.", "type", "…Type a name first."],
    ["**Name** it now, please.", "please", "…it now, please."],
    ["**Rebase**: moves commits.", "commits", "…moves commits."],
    ["**Re**base is one word.", "base", "…base is one word."],
    ["**Re**base is one word.", "word", "…base is one word."],
    ["**Push** — the outbound one.", "outbound", "…the outbound one."],
    ["**Push** - : · , . – now.", "now", "…now."],
    ["**Push**, then pull.", "pull", "…then pull."],
    ["**Files** — .gitignore and more.", "more", "….gitignore and more."],
    ["**Force**: --force does it.", "does", "…--force does it."],
    ["**Any** one .* or two.", ".*", "…one .* or two."],
    ["**Dash** — here.", "—", "…— here."],
  ])("leaves the lead out for a match after it: %j", (body, query, text) => {
    expect(excerpt(body, query)).toBe(text);
  });

  it("keeps the lead for a match that starts in it and runs past", () => {
    expect(excerpt("**Re**base is one word.", "rebase")).toBe(
      "Rebase is one word.",
    );
  });
});

describe("marking", () => {
  it.each([
    ["Branches", "BRA", ["Bra"]],
    ["pull-request pull", "pull", ["pull", "pull"]],
    ["pull request", "ull pul", ["pull"]],
    ["a.*b [c", ".* [", [".*", "["]],
    ["no match", "zebra", []],
    ["", "a", []],
  ])("%j for %j", (text, query, hits) => {
    expect(marked(text, query)).toEqual(hits);
    expect(
      markParts(text, queryTokens(query))
        .map((p) => p.text)
        .join(""),
    ).toBe(text);
  });

  // The fold is a second copy of the matcher's, so every row found has to show why.
  it.each([
    "rerun",
    "Branch",
    "pull request",
    "co-author",
    "stash changes",
    "&",
  ])("every row found for %j has a marked part", (query) => {
    const found = allMatches(guide(true), query, "branches");
    expect(found.length).toBeGreaterThan(0);
    expect(
      found.filter((r) =>
        [r.title, r.context, r.excerpt ?? ""].every(
          (text) => marked(text, query).length === 0,
        ),
      ),
    ).toEqual([]);
  });
});

describe("over the real guide", () => {
  it("Hide AI takes its pages and passages out", () => {
    const passage = "with AI built in";
    expect(
      allMatches(guide(true), passage, "branches").map((r) => r.target.page),
    ).toContain("getting-started");
    const hidden = guide(false);
    expect(allMatches(hidden, passage, "branches")).toEqual([]);
    const pagesLeft = new Set(
      allMatches(hidden, "a", "branches").map((r) => r.target.page),
    );
    expect(pagesLeft).toEqual(
      new Set(GUIDE_SECTIONS.filter((s) => !s.ai).map((s) => s.id)),
    );
  });

  it.each([
    "match whole word",
    "history",
    "stash",
    "sign in",
    "generate commit message",
    "generated draft",
  ])("a row for %j shows the passage it opens at", (query) => {
    const bindings = effectiveBindings({});
    const blocks = new Map(
      GUIDE_SECTIONS.map((s) => [
        s.id,
        readGuidePage(resolveBody(s.body, true, bindings)).blocks,
      ]),
    );
    let compared = 0;
    for (const { target, excerpt } of allMatches(guide(true), query, "tasks")) {
      if (target.kind !== "block") continue;
      const block = blocks
        .get(target.page)
        ?.find((b) => b.position === target.position);
      const text = block?.text ?? "";
      const [start, end] = matchIn(text, target.words) ?? [-1, -1];
      expect(start).toBeGreaterThanOrEqual(0);
      const lead = block?.lead?.length ?? 0;
      expect(excerpt).toMatch(/[a-z]/i);
      const shown = (excerpt as string).replace(/^…|…$/g, "");
      if (end <= lead) {
        // It opens at its top: only marks stand between the lead and the preview.
        const after = text.slice(lead);
        expect(after.slice(0, after.indexOf(shown))).not.toMatch(/[a-z]/i);
      } else {
        const from = text.lastIndexOf(shown, start);
        expect(from).toBeGreaterThanOrEqual(0);
        expect(from + shown.length).toBeGreaterThanOrEqual(end);
      }
      compared++;
    }
    expect(compared).toBeGreaterThan(0);
  });

  it("a rebound shortcut is found by its new keys only", () => {
    const token = "{{kbd:command-palette}}";
    const bindings = effectiveBindings({ "command-palette": "mod+shift+k" });
    const index = pages({
      Keys: resolveBody(`# Keys\n\nPress ${token}.`, true, bindings),
    });
    const fresh = formatBinding("mod+shift+k");
    const old = formatBinding(
      effectiveBindings({}).get("command-palette") ?? "",
    );
    const [found, ...others] = allMatches(index, fresh, "keys");
    expect(others).toEqual([]);
    expect(marked(found.excerpt ?? "", fresh)).toEqual([fresh]);
    expect(allMatches(index, old, "keys")).toEqual([]);
  });
});
