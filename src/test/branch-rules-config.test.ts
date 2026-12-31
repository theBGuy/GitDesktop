import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  mergeBranchRules,
  mergeDeleteStartsTicked,
} from "@/lib/branch-rules/match";
import {
  loadSharedBranchRules,
  normalizeBranchRules,
  SharedBranchRulesError,
  saveSharedBranchRules,
} from "@/lib/branch-rules/store";
import {
  type BranchRulesConfig,
  EMPTY_BRANCH_RULES,
} from "@/lib/branch-rules/types";
import { readRepoBranchRules, writeRepoBranchRules } from "@/lib/git/api";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  readRepoBranchRules: vi.fn(),
  writeRepoBranchRules: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(readRepoBranchRules).mockReset();
  vi.mocked(writeRepoBranchRules).mockReset().mockResolvedValue(undefined);
});

describe("deleteHeadAfterMerge in the branch-rules model", () => {
  it("normalizes a record saved before the field existed to false", () => {
    const old = { naming: { enabled: false }, protections: [] };
    expect(normalizeBranchRules(old).deleteHeadAfterMerge).toBe(false);
    // A pre-field record reads back equal to the empty config, so the dialog
    // isn't dirty on open.
    expect(JSON.stringify(normalizeBranchRules({}))).toBe(
      JSON.stringify(EMPTY_BRANCH_RULES),
    );
  });

  it.each([
    ["yes", "yes"],
    ["1", 1],
    ["null", null],
    ["false", false],
  ])("reads junk value %s as false", (_label, value) => {
    const cfg = normalizeBranchRules({ deleteHeadAfterMerge: value });
    expect(cfg.deleteHeadAfterMerge).toBe(false);
  });

  it("reads a literal true as true", () => {
    const cfg = normalizeBranchRules({ deleteHeadAfterMerge: true });
    expect(cfg.deleteHeadAfterMerge).toBe(true);
  });

  it("ignores a hand-edited shared value when loading the shared file", async () => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ deleteHeadAfterMerge: true }),
    );
    const shared = await loadSharedBranchRules("C:/repo");
    expect(shared.deleteHeadAfterMerge).toBe(false);
  });

  it("takes the personal value in the effective rules, never the shared one", () => {
    const on = { ...EMPTY_BRANCH_RULES, deleteHeadAfterMerge: true };
    expect(mergeBranchRules(on, EMPTY_BRANCH_RULES).deleteHeadAfterMerge).toBe(
      false,
    );
    expect(mergeBranchRules(EMPTY_BRANCH_RULES, on).deleteHeadAfterMerge).toBe(
      true,
    );
  });

  it("writes the shared file without the key, pretty-printed with a trailing newline", async () => {
    await saveSharedBranchRules(
      "C:/repo",
      {
        ...EMPTY_BRANCH_RULES,
        promotionBranches: ["staging"],
        deleteHeadAfterMerge: true,
      },
      EMPTY_BRANCH_RULES,
    );
    expect(writeRepoBranchRules).toHaveBeenCalledTimes(1);
    const written = vi.mocked(writeRepoBranchRules).mock.calls[0][1];
    expect(written).not.toContain("deleteHeadAfterMerge");
    expect(written.endsWith("}\n")).toBe(true);
    expect(JSON.parse(written)).toEqual({
      naming: EMPTY_BRANCH_RULES.naming,
      protections: [],
      promotionBranches: ["staging"],
    });
    expect(written).toContain('\n  "promotionBranches": [\n    "staging"\n  ]');
  });
});

describe("saveSharedBranchRules over the file as it is now", () => {
  const RULES = {
    naming: { enabled: true, pattern: "feature/*", hint: "" },
    protections: [
      {
        id: "a",
        pattern: "main",
        blockDeletion: true,
        blockForcePush: false,
        requirePr: true,
        allowedMergeMethods: ["squash"],
      },
    ],
    promotionBranches: ["staging"],
  };
  const FILE = `${JSON.stringify(RULES, null, 2)}\n`;
  const shown = normalizeBranchRules(RULES);
  const NEXT: BranchRulesConfig = { ...shown, promotionBranches: ["qa"] };
  const WRITTEN = `${JSON.stringify({ ...RULES, promotionBranches: ["qa"] }, null, 2)}\n`;
  const [rule] = RULES.protections;
  // Built at runtime: an editor shows no byte-order mark.
  const MARK = String.fromCharCode(0xfeff);
  const INVALID = ".gitdesktop/branch-rules.json isn't valid JSON";
  const NO_RULES = ".gitdesktop/branch-rules.json doesn't hold branch rules";
  const NOT_VALID =
    "a pattern or a protection in .gitdesktop/branch-rules.json isn't valid";
  const FIX =
    "GitDesktop left the file as it is. Fix it, then open Branch rules again.";

  it.each([
    [
      "conflict markers",
      `<<<<<<< HEAD\n${FILE}=======\n${FILE}>>>>>>> topic\n`,
      INVALID,
    ],
    ["cut-off JSON", FILE.slice(0, 40), INVALID],
    ["an array", "[]", NO_RULES],
    ["null", "null", NO_RULES],
    ["a string", '"text"', NO_RULES],
    ["protections of another shape", '{"protections":{}}', NO_RULES],
    ["a null protection", '{"protections":[null]}', NO_RULES],
  ])("refuses %s, on a load and on a save", async (_label, raw, message) => {
    for (const text of [raw, MARK + raw]) {
      vi.mocked(readRepoBranchRules).mockResolvedValue(text);
      // Shown as empty, which is what such a file must never be taken for.
      for (const run of [
        () => loadSharedBranchRules("C:/repo"),
        () => saveSharedBranchRules("C:/repo", NEXT, EMPTY_BRANCH_RULES),
      ]) {
        const error = await run().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SharedBranchRulesError);
        expect(error).toMatchObject({ message, nextStep: FIX });
      }
    }
    expect(writeRepoBranchRules).not.toHaveBeenCalled();
  });

  const release = { ...rule, id: "r", pattern: "release" };
  const EMPTY_ROW = {
    pattern: "",
    blockDeletion: false,
    blockForcePush: false,
    requirePr: false,
    allowedMergeMethods: ["merge", "squash", "rebase"],
  };
  it.each([
    [
      "a number for the pattern that new names must match",
      { naming: { ...RULES.naming, pattern: 5 } },
      { naming: { ...RULES.naming, enabled: false, pattern: "" } },
    ],
    [
      "null for the pattern that new names must match",
      { naming: { ...RULES.naming, pattern: null } },
      { naming: { ...RULES.naming, enabled: false, pattern: "" } },
    ],
    [
      "a list for a protection's pattern",
      { protections: [rule, { ...rule, id: "b", pattern: ["dev"] }, release] },
      { protections: [rule, { ...rule, id: "b", pattern: "" }, release] },
    ],
    ...["main", 5, true, []].map((entry): [string, object, object] => [
      `${JSON.stringify(entry)} in place of a protection`,
      { protections: [entry, release] },
      { protections: [{ ...EMPTY_ROW, id: expect.any(String) }, release] },
    ]),
  ])(
    "loads the rules beside %s, but refuses a save",
    async (_label, change, healed) => {
      const raw = JSON.stringify({ ...RULES, ...change });
      for (const text of [raw, MARK + raw]) {
        vi.mocked(readRepoBranchRules).mockResolvedValue(text);
        const loaded = await loadSharedBranchRules("C:/repo");
        expect(loaded).toEqual({ ...shown, ...healed });
        // Shown as loaded, and as empty.
        for (const before of [loaded, EMPTY_BRANCH_RULES]) {
          const error = await saveSharedBranchRules(
            "C:/repo",
            NEXT,
            before,
          ).catch((e: unknown) => e);
          expect(error).toBeInstanceOf(SharedBranchRulesError);
          expect(error).toMatchObject({ message: NOT_VALID, nextStep: FIX });
        }
      }
      expect(writeRepoBranchRules).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "merge methods of another type, as none",
      { protections: [{ ...rule, allowedMergeMethods: "squash" }] },
      { protections: [{ ...rule, allowedMergeMethods: [] }] },
    ],
    [
      "promotion branches of another type, as none",
      { promotionBranches: "staging" },
      { promotionBranches: [] },
    ],
    [
      "a flag that is only truthy",
      { protections: [{ ...rule, blockDeletion: "yes" }] },
      { protections: [{ ...rule, blockDeletion: "yes" }] },
    ],
    [
      "a null pattern, as an empty one",
      { protections: [rule, { ...rule, id: "b", pattern: null }] },
      { protections: [rule, { ...rule, id: "b", pattern: "" }] },
    ],
    [
      "a null hint with naming on, as an empty one",
      { naming: { ...RULES.naming, hint: null } },
      { naming: { ...RULES.naming, hint: "" } },
    ],
    [
      "a null hint with naming off, as an empty one",
      { naming: { enabled: false, pattern: "", hint: null } },
      { naming: { enabled: false, pattern: "", hint: "" } },
    ],
    [
      "a list for the hint with naming on, as an empty one",
      { naming: { ...RULES.naming, hint: ["a/b"] } },
      { naming: { ...RULES.naming, hint: "" } },
    ],
    [
      "numbers for the hint and the pattern with naming off, as empty ones",
      { naming: { enabled: false, pattern: 5, hint: 5 } },
      { naming: { enabled: false, pattern: "", hint: "" } },
    ],
  ])("still loads and saves over %s", async (_label, change, healed) => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ ...RULES, ...change }),
    );
    const loaded = await loadSharedBranchRules("C:/repo");
    expect(loaded).toEqual({ ...shown, ...healed });
    await saveSharedBranchRules("C:/repo", NEXT, loaded);
    expect(writeRepoBranchRules).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the same id", "a", "a"],
    ["an id that isn't text", "a", { a: 1 }],
  ])("gives a protection with %s a new one", async (_label, first, second) => {
    const protections = [
      { ...rule, id: first },
      { ...rule, id: second, pattern: "dev" },
      { ...rule, id: "c", pattern: "qa" },
    ];
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ ...RULES, protections }),
    );
    const loaded = (await loadSharedBranchRules("C:/repo")).protections;
    expect(loaded.map((p) => p.pattern)).toEqual(["main", "dev", "qa"]);
    expect(loaded.map((p) => p.id)).toEqual(["a", expect.any(String), "c"]);
    expect(new Set(loaded.map((p) => p.id)).size).toBe(3);
  });

  it("reads such a personal record as before", () => {
    const saved = { ...RULES, naming: { ...RULES.naming, pattern: 5 } };
    expect(normalizeBranchRules(saved).protections).toEqual(shown.protections);
  });

  it.each([
    ["the rules after a byte-order mark", MARK + FILE, shown],
    ["no rules in a file of only the mark", MARK, EMPTY_BRANCH_RULES],
    ["no rules after the mark, a blank line", `${MARK}\n`, EMPTY_BRANCH_RULES],
  ])("loads %s", async (_label, raw, rules) => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(raw);
    expect(await loadSharedBranchRules("C:/repo")).toEqual(rules);
  });

  it.each([
    ["an absent file", null, EMPTY_BRANCH_RULES],
    ["an empty file", "", EMPTY_BRANCH_RULES],
    ["an unchanged file", FILE, shown],
    ["a file with a byte-order mark, without it", MARK + FILE, shown],
    ["a file of only the mark, without it", MARK, EMPTY_BRANCH_RULES],
    ["a file of the mark and a blank line", `${MARK}\n`, EMPTY_BRANCH_RULES],
    [
      "a file that only sets the personal delete choice",
      JSON.stringify({ ...RULES, deleteHeadAfterMerge: true }),
      shown,
    ],
  ])("writes over %s", async (_label, raw, before) => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(raw);
    await saveSharedBranchRules("C:/repo", NEXT, before);
    expect(vi.mocked(writeRepoBranchRules).mock.calls).toEqual([
      ["C:/repo", WRITTEN],
    ]);
  });

  it("writes over a hand-written file whose protections carry no id", async () => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ protections: [{ pattern: "main" }] }),
    );
    const before = await loadSharedBranchRules("C:/repo");
    const next = { ...before, promotionBranches: ["qa"] };
    await saveSharedBranchRules("C:/repo", next, before);
    const { deleteHeadAfterMerge: _personal, ...file } = next;
    expect(vi.mocked(writeRepoBranchRules).mock.calls).toEqual([
      ["C:/repo", `${JSON.stringify(file, null, 2)}\n`],
    ]);
  });

  it.each([
    ["naming.enabled", { naming: { ...RULES.naming, enabled: false } }],
    ["naming.pattern", { naming: { ...RULES.naming, pattern: "fix/*" } }],
    ["naming.hint", { naming: { ...RULES.naming, hint: "feature/login" } }],
    ["pattern", { protections: [{ ...rule, pattern: "dev" }] }],
    ["blockDeletion", { protections: [{ ...rule, blockDeletion: false }] }],
    ["blockForcePush", { protections: [{ ...rule, blockForcePush: true }] }],
    ["requirePr", { protections: [{ ...rule, requirePr: false }] }],
    [
      "allowedMergeMethods",
      { protections: [{ ...rule, allowedMergeMethods: ["merge", "squash"] }] },
    ],
    [
      "an added protection",
      { protections: [rule, { ...rule, id: "b", pattern: "release/*" }] },
    ],
    ["a promotion branch", { promotionBranches: ["staging", "qa"] }],
  ])("refuses a file that differs in %s", async (_label, change) => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ ...RULES, ...change }),
    );
    await expect(
      saveSharedBranchRules("C:/repo", NEXT, shown),
    ).rejects.toMatchObject({
      message:
        ".gitdesktop/branch-rules.json doesn't match the rules you started from",
      nextStep:
        "GitDesktop left the file as it is. Open Branch rules again to make your changes to its current rules.",
    });
    expect(writeRepoBranchRules).not.toHaveBeenCalled();
  });
});

type Seed = Parameters<typeof mergeDeleteStartsTicked>[0];

// Rules settled, default branch known, head neither default nor blocked.
const BASE: Seed = {
  pref: false,
  rulesSettled: true,
  defaultBranchKnown: true,
  headIsDefault: false,
  deletionBlocked: false,
  promotion: false,
  crossRepository: false,
  forgeDeleteFlag: undefined,
};

const FLAGS: { label: string; flag: Seed["forgeDeleteFlag"] }[] = [
  { label: "true", flag: true },
  { label: "false", flag: false },
  { label: "null", flag: null },
  { label: "absent", flag: undefined },
];

const ON = { pref: true };
const RULES_PENDING = { rulesSettled: false };
const DEFAULT_PENDING = { defaultBranchKnown: false };
const FORK = { crossRepository: true };
const KIND_UNKNOWN = { crossRepository: undefined };

describe("mergeDeleteStartsTicked", () => {
  // [row, overrides, expected]
  const rows: [string, Partial<Seed>, boolean][] = [
    // A1: rules pending turns the setting arm off; the forge arm still decides.
    [
      "A1 on, rules pending, flag null",
      { ...ON, ...RULES_PENDING, forgeDeleteFlag: null },
      false,
    ],
    ["A1 on, rules pending, flag absent", { ...ON, ...RULES_PENDING }, false],
    [
      "A1 on, rules pending, flag true",
      { ...ON, ...RULES_PENDING, forgeDeleteFlag: true },
      true,
    ],
    [
      "A1 off, rules pending, flag true",
      { ...RULES_PENDING, forgeDeleteFlag: true },
      true,
    ],
    [
      "A1 off, rules pending, flag false",
      { ...RULES_PENDING, forgeDeleteFlag: false },
      false,
    ],
    // A2: an unknown default branch (pending, failed or null) does the same.
    [
      "A2 on, default pending, flag null",
      { ...ON, ...DEFAULT_PENDING, forgeDeleteFlag: null },
      false,
    ],
    [
      "A2 on, default pending, flag true",
      { ...ON, ...DEFAULT_PENDING, forgeDeleteFlag: true },
      true,
    ],
    [
      "A2 off, default pending, flag true",
      { ...DEFAULT_PENDING, forgeDeleteFlag: true },
      true,
    ],
    [
      "A2 off, default pending, flag null",
      { ...DEFAULT_PENDING, forgeDeleteFlag: null },
      false,
    ],
    // A3/A4: a KNOWN default or KNOWN block refuses on both arms.
    [
      "A3 on, head is default, flag true",
      { ...ON, headIsDefault: true, forgeDeleteFlag: true },
      false,
    ],
    [
      "A3 off, head is default, flag true",
      { headIsDefault: true, forgeDeleteFlag: true },
      false,
    ],
    [
      "A3 on, head is default, rules pending, flag true",
      { ...ON, ...RULES_PENDING, headIsDefault: true, forgeDeleteFlag: true },
      false,
    ],
    [
      "A4 on, blocked, flag true",
      { ...ON, deletionBlocked: true, forgeDeleteFlag: true },
      false,
    ],
    [
      "A4 off, blocked, flag true",
      { deletionBlocked: true, forgeDeleteFlag: true },
      false,
    ],
    [
      "A4 on, blocked, default pending, flag true",
      {
        ...ON,
        ...DEFAULT_PENDING,
        deletionBlocked: true,
        forgeDeleteFlag: true,
      },
      false,
    ],
    // A promotion branch refuses the setting only; its own flag still applies.
    ["promotion, on, flag absent", { ...ON, promotion: true }, false],
    [
      "promotion, on, flag null",
      { ...ON, promotion: true, forgeDeleteFlag: null },
      false,
    ],
    [
      "promotion, on, flag true",
      { ...ON, promotion: true, forgeDeleteFlag: true },
      true,
    ],
    // A6: a fork takes the forge flag only.
    ["A6 on, fork, flag true", { ...ON, ...FORK, forgeDeleteFlag: true }, true],
    [
      "A6 on, fork, flag false",
      { ...ON, ...FORK, forgeDeleteFlag: false },
      false,
    ],
    [
      "A6 on, fork, flag null",
      { ...ON, ...FORK, forgeDeleteFlag: null },
      false,
    ],
    ["A6 on, fork, flag absent", { ...ON, ...FORK }, false],
    // A7: an unknown head kind is never same-repo.
    [
      "A7 on, kind unknown, flag true",
      { ...ON, ...KIND_UNKNOWN, forgeDeleteFlag: true },
      true,
    ],
    [
      "A7 on, kind unknown, flag false",
      { ...ON, ...KIND_UNKNOWN, forgeDeleteFlag: false },
      false,
    ],
    [
      "A7 on, kind unknown, flag null",
      { ...ON, ...KIND_UNKNOWN, forgeDeleteFlag: null },
      false,
    ],
    ["A7 on, kind unknown, flag absent", { ...ON, ...KIND_UNKNOWN }, false],
  ];

  it.each(rows)("%s", (_label, over, expected) => {
    expect(mergeDeleteStartsTicked({ ...BASE, ...over })).toBe(expected);
  });

  // A5: pref on + same-repo ticks whatever the flag says.
  it.each(FLAGS)("A5 on, same-repo, flag $label: ticked", ({ flag }) => {
    expect(
      mergeDeleteStartsTicked({ ...BASE, ...ON, forgeDeleteFlag: flag }),
    ).toBe(true);
  });

  // A8/A9 (and A9b: a failed personal read stands in as pref false): pref off
  // follows the forge flag on every head kind.
  for (const crossRepository of [false, true, undefined]) {
    it.each(FLAGS)(
      `A8/A9 off, crossRepository ${String(crossRepository)}, flag $label`,
      ({ flag }) => {
        expect(
          mergeDeleteStartsTicked({
            ...BASE,
            crossRepository,
            forgeDeleteFlag: flag,
          }),
        ).toBe(flag === true);
      },
    );
  }
});
