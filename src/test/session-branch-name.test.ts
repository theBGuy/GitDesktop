import { describe, expect, it } from "vitest";
import { sanitizeRefName } from "@/lib/git/ref-name";
import {
  branchNameFromTitle,
  branchNameProblem,
  type NameFacts,
} from "@/lib/git/session-branch-name";

const facts = (over: Partial<NameFacts> = {}): NameFacts => ({
  locals: [],
  originNames: null,
  rules: () => null,
  ...over,
});

// Written as code points, so no invisible or combining character sits in the
// source.
const cp = (...points: number[]) => String.fromCodePoint(...points);
const HEART = cp(0x2764, 0xfe0f);
const ROCKET = cp(0x1f680);
/** The digit one as an emoji: two marks follow it. */
const KEYCAP_ONE = cp(0x31, 0xfe0f, 0x20e3);
/** A letter outside the BMP, without a lower case. */
const HAN = cp(0x20000);
/** "Hindi" in Devanagari: letters with vowel signs and a virama. */
const HINDI = cp(0x939, 0x93f, 0x928, 0x94d, 0x926, 0x940);

const NINETY =
  "Make the upload queue survive a restart of the app and tell the user what is still waiting";

const TITLES: {
  what: string;
  title: string;
  locals?: string[];
  name: string;
}[] = [
  {
    what: "a title cut at a word",
    title: "Retry failed uploads three times before giving up",
    name: "retry-failed-uploads-three-times-before",
  },
  {
    what: "a 90-character title",
    title: NINETY,
    name: "make-the-upload-queue-survive-a-restart",
  },
  {
    what: "a first word longer than the limit",
    title: `${"a".repeat(45)} and more`,
    name: "a".repeat(40),
  },
  {
    what: "a title of exactly the limit",
    title: `${"a".repeat(20)} ${"b".repeat(19)}`,
    name: `${"a".repeat(20)}-${"b".repeat(19)}`,
  },
  {
    what: "a word that ends exactly at the limit",
    title: `${"a".repeat(20)} ${"b".repeat(19)} c`,
    name: `${"a".repeat(20)}-${"b".repeat(19)}`,
  },
  {
    what: "a word that ends one past the limit",
    title: `${"a".repeat(20)} ${"b".repeat(20)}`,
    name: "a".repeat(20),
  },
  {
    what: "a letter outside the BMP at the cut",
    title: `${"a".repeat(39)}${HAN}${HAN}`,
    name: `${"a".repeat(39)}${HAN}`,
  },
  {
    what: "a script with vowel marks",
    title: `${HINDI} ${HINDI}`,
    name: `${HINDI}-${HINDI}`,
  },
  {
    what: "punctuation and emoji around and between words",
    title: `  ${ROCKET} Fix: the "Upload/Retry"${HEART}button (v2.1)!  `,
    name: "fix-the-upload-retry-button-v2-1",
  },
  {
    what: "a digit written as an emoji",
    title: `${KEYCAP_ONE} Fix upload`,
    name: "1-fix-upload",
  },
  {
    what: "a slug taken twice, once in another casing",
    title: "Fix upload",
    locals: ["Fix-Upload", "fix-upload-2"],
    name: "fix-upload-3",
  },
  {
    what: "a slug that is a folder of a branch",
    title: "Fix",
    locals: ["fix/x"],
    name: "fix-2",
  },
  {
    what: "a cut slug that is taken",
    title: NINETY,
    locals: ["make-the-upload-queue-survive-a-restart"],
    name: "make-the-upload-queue-survive-a-restart-2",
  },
];

describe("branchNameFromTitle", () => {
  it.each(TITLES)("names $what", ({ title, locals, name }) => {
    const known = facts({ locals: locals ?? [] });
    const made = branchNameFromTitle(
      title,
      (n) => branchNameProblem(n, known) !== null,
    );
    expect(made).toBe(name);
    expect(branchNameProblem(made, known)).toBeNull();
    expect(sanitizeRefName(made)).toBe(made);
  });

  it.each([
    ["an empty title", ""],
    ["spaces", "   "],
    ["punctuation", "?! ..."],
    ["emoji", `${ROCKET} ${HEART}${HEART}`],
  ])("makes no name from %s", (_what, title) => {
    expect(branchNameFromTitle(title, (name) => name === "")).toBe("");
  });
});

describe("branchNameProblem", () => {
  it.each(["", "   "])("requires a name (%j)", (typed) => {
    expect(branchNameProblem(typed, facts())).toEqual({ kind: "required" });
  });

  it.each(["GD/Session/x", "gd/session/x"])("refuses %s", (typed) => {
    expect(branchNameProblem(typed, facts())).toEqual({ kind: "reserved" });
  });

  it("answers with the text of the rule a name breaks", () => {
    const rules = (name: string) =>
      name.startsWith("feat/") ? null : 'Branch names must match "feat/*"';
    expect(branchNameProblem("upload", facts({ rules }))).toEqual({
      kind: "rules",
      text: 'Branch names must match "feat/*"',
    });
    expect(branchNameProblem("feat/upload", facts({ rules }))).toBeNull();
  });

  it("refuses Fix/Upload beside fix/upload", () => {
    expect(
      branchNameProblem(
        "Fix/Upload",
        facts({ locals: ["main", "fix/upload"] }),
      ),
    ).toEqual({ kind: "taken", existing: "fix/upload" });
  });

  it("refuses fix beside fix/x", () => {
    expect(branchNameProblem("Fix", facts({ locals: ["fIX/x"] }))).toEqual({
      kind: "folder",
      name: "Fix",
      existing: "fIX/x",
    });
  });

  it("refuses fix/x beside fix", () => {
    expect(branchNameProblem("fIX/x", facts({ locals: ["Fix"] }))).toEqual({
      kind: "folder",
      name: "fIX/x",
      existing: "Fix",
    });
  });

  it("takes a name that only starts like a branch", () => {
    expect(
      branchNameProblem("fix", facts({ locals: ["fix-x", "fi", "a/fix"] })),
    ).toBeNull();
  });

  it("checks origin only when its list was read", () => {
    expect(branchNameProblem("fix", facts({ originNames: null }))).toBeNull();
    expect(branchNameProblem("fix", facts({ originNames: [] }))).toBeNull();
    expect(
      branchNameProblem("fix", facts({ originNames: ["main", "fix"] })),
    ).toEqual({ kind: "onOrigin", name: "fix" });
  });

  it("checks a name with spaces as it would be created", () => {
    expect(
      branchNameProblem(" my  fix ", facts({ originNames: ["my-fix"] })),
    ).toEqual({ kind: "onOrigin", name: "my-fix" });
    expect(branchNameProblem(" my  fix ", facts())).toBeNull();
  });

  it("answers with the first problem when several hold", () => {
    const all = facts({
      locals: ["fix/x", "fix", "gd/session/x"],
      originNames: ["fix", "gd/session/x"],
      rules: () => "rule",
    });
    expect(branchNameProblem("", all)?.kind).toBe("required");
    expect(branchNameProblem("gd/session/x", all)?.kind).toBe("reserved");
    expect(branchNameProblem("fix", all)?.kind).toBe("rules");
    const unruled = { ...all, rules: () => null };
    expect(branchNameProblem("fix", unruled)?.kind).toBe("taken");
    expect(
      branchNameProblem("fix", { ...unruled, locals: ["fix/x"] })?.kind,
    ).toBe("folder");
  });
});
