import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  allowedMergeMethods,
  isDeletionBlocked,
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
  ALL_MERGE_METHODS,
  type BranchRulesConfig,
  EMPTY_BRANCH_RULES,
} from "@/lib/branch-rules/types";
import { readRepoBranchRules, writeRepoBranchRules } from "@/lib/git/api";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  readRepoBranchRules: vi.fn(),
  writeRepoBranchRules: vi.fn(),
}));

/** What the one save wrote. */
function written() {
  expect(writeRepoBranchRules).toHaveBeenCalledTimes(1);
  return JSON.parse(vi.mocked(writeRepoBranchRules).mock.calls[0][1]);
}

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
  const FIX = "GitDesktop left the file as it is. Fix it, then save again.";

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
  it.each<[string, object, object, string]>([
    [
      "a number for the pattern that new names must match",
      { naming: { ...RULES.naming, pattern: 5 } },
      { naming: { ...RULES.naming, enabled: false, pattern: "" } },
      "naming.pattern isn't text",
    ],
    [
      "null for the pattern that new names must match",
      { naming: { ...RULES.naming, pattern: null } },
      { naming: { ...RULES.naming, enabled: false, pattern: "" } },
      "naming.pattern isn't text",
    ],
    [
      "numbers for the hint and the pattern with naming off",
      { naming: { enabled: false, pattern: 5, hint: 5 } },
      { naming: { enabled: false, pattern: "", hint: "" } },
      "naming.pattern isn't text",
    ],
    [
      "a list for the hint",
      { naming: { ...RULES.naming, hint: ["a/b"] } },
      { naming: { ...RULES.naming, hint: "" } },
      "naming.hint isn't text",
    ],
    ...["feature/*", 5, true, ["x"]].map(
      (naming): [string, object, object, string] => [
        `${JSON.stringify(naming)} for the naming rule`,
        { naming },
        { naming: EMPTY_BRANCH_RULES.naming },
        "naming isn't an object",
      ],
    ),
    [
      "a list for a protection's pattern",
      { protections: [rule, { ...rule, id: "b", pattern: ["dev"] }, release] },
      { protections: [rule, { ...rule, id: "b", pattern: "" }, release] },
      "protections[1].pattern isn't text",
    ],
    ...[null, "main", 5, true, []].map(
      (entry): [string, object, object, string] => [
        `${JSON.stringify(entry)} in place of a protection`,
        { protections: [entry, release] },
        { protections: [release] },
        "protections[0] isn't an object",
      ],
    ),
    ...["main", 5, true, {}, { pattern: "main" }].map(
      (protections): [string, object, object, string] => [
        `${JSON.stringify(protections)} for the protections`,
        { protections },
        { protections: [] },
        "protections isn't a list",
      ],
    ),
    [
      "text for the merge methods, which allows none",
      { protections: [{ ...rule, allowedMergeMethods: "squash" }] },
      { protections: [{ ...rule, allowedMergeMethods: [] }] },
      "protections[0].allowedMergeMethods isn't a list",
    ],
    [
      "a number among the merge methods",
      { protections: [{ ...rule, allowedMergeMethods: ["squash", 5] }] },
      { protections: [{ ...rule, allowedMergeMethods: ["squash"] }] },
      "protections[0].allowedMergeMethods[1] isn't text",
    ],
    [
      "text for the promotion branches",
      { promotionBranches: "staging" },
      { promotionBranches: [] },
      "promotionBranches isn't a list",
    ],
    [
      "null among the promotion branches",
      { promotionBranches: ["qa", null] },
      { promotionBranches: ["qa"] },
      "promotionBranches[1] isn't text",
    ],
    [
      "two of them, by the first",
      { protections: [release, null], promotionBranches: "staging" },
      { protections: [release], promotionBranches: [] },
      "protections[1] isn't an object",
    ],
  ])(
    "loads the rules beside %s, says where, and refuses a save",
    async (_label, change, healed, invalid) => {
      const raw = JSON.stringify({ ...RULES, ...change });
      for (const text of [raw, MARK + raw]) {
        vi.mocked(readRepoBranchRules).mockResolvedValue(text);
        const loaded = await loadSharedBranchRules("C:/repo");
        expect(loaded).toEqual({ ...shown, ...healed, invalid });
        // Shown as loaded, and as empty.
        for (const before of [loaded, EMPTY_BRANCH_RULES]) {
          const error = await saveSharedBranchRules(
            "C:/repo",
            NEXT,
            before,
          ).catch((e: unknown) => e);
          expect(error).toBeInstanceOf(SharedBranchRulesError);
          expect(error).toMatchObject({
            message: `in .gitdesktop/branch-rules.json, ${invalid}`,
            nextStep: FIX,
          });
        }
      }
      expect(writeRepoBranchRules).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "fields that are null, as missing ones",
      { naming: null, protections: null, promotionBranches: null },
      {
        naming: EMPTY_BRANCH_RULES.naming,
        protections: [],
        promotionBranches: [],
      },
    ],
    [
      "null merge methods, as all of them",
      { protections: [{ ...rule, allowedMergeMethods: null }] },
      { protections: [{ ...rule, allowedMergeMethods: ALL_MERGE_METHODS }] },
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
      "merge methods out of order and twice, as each once",
      {
        protections: [
          { ...rule, allowedMergeMethods: ["squash", "merge", "squash"] },
        ],
      },
      { protections: [{ ...rule, allowedMergeMethods: ["merge", "squash"] }] },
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

  it("keeps a flag that is only truthy through a save, and in force", async () => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({
        ...RULES,
        protections: [{ ...rule, blockDeletion: "yes" }],
      }),
    );
    const loaded = await loadSharedBranchRules("C:/repo");
    expect(isDeletionBlocked(loaded, "main")).toBe(true);
    const next = { ...loaded, promotionBranches: ["qa"] };
    await saveSharedBranchRules("C:/repo", next, loaded);
    expect(written().protections[0].blockDeletion).toBe("yes");
  });

  it("gives protections without an id the same ones at every read", async () => {
    const { id: _id, ...bare } = rule;
    const taken = { ...rule, id: "main-1", pattern: "x" };
    const read = async (...protections: unknown[]) => {
      vi.mocked(readRepoBranchRules).mockResolvedValue(
        JSON.stringify({ protections }),
      );
      const rules = await loadSharedBranchRules("C:/repo");
      return rules.protections.map((p) => p.id);
    };
    const ids = ["main-2", "main-3", "rule-1", "main-1"];
    const nameless = { ...bare, pattern: "" };
    expect(await read(bare, bare, nameless, taken)).toEqual(ids);
    expect(await read(bare, bare, nameless, taken)).toEqual(ids);
    // A broken neighbour, and its repair, leave them alone.
    expect(await read(bare, null)).toEqual(["main-1"]);
    expect(await read(bare, { ...bare, pattern: "dev" })).toEqual([
      "main-1",
      "dev-1",
    ]);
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
    // Every method is allowed as long as none is listed.
    expect(written()).toEqual({
      ...file,
      protections: [{ ...file.protections[0], allowedMergeMethods: undefined }],
    });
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

describe("what a newer GitDesktop wrote into the shared file", () => {
  const main = {
    owners: ["@core"],
    pattern: "main",
    blockDeletion: true,
    blockForcePush: true,
    note: { by: "ada", deleteHeadAfterMerge: true },
    requirePr: false,
    allowedMergeMethods: ["queue", "squash", "fast-forward", "merge"],
  };
  const FILE = {
    version: 2,
    protections: [
      { ...main, id: "a" },
      { pattern: "dev", label: "Dev" },
    ],
    naming: { enabled: true, pattern: "x/*", hint: "", locale: "en" },
    promotionBranches: ["staging"],
    reviewers: { main: 2 },
  };
  const DEV = {
    pattern: "dev",
    label: "Dev",
    id: expect.any(String),
    blockDeletion: false,
    blockForcePush: false,
    requirePr: false,
  };
  /** Saves what `edit` makes of the file's rules, and answers what was written. */
  async function saveEdited(
    edit: (rules: BranchRulesConfig) => BranchRulesConfig,
    file: object = FILE,
  ) {
    vi.mocked(readRepoBranchRules).mockResolvedValue(JSON.stringify(file));
    const shown = await loadSharedBranchRules("C:/repo");
    await saveSharedBranchRules("C:/repo", edit(shown), shown);
    return written();
  }
  const editMain =
    (patch: Partial<BranchRulesConfig["protections"][number]>) =>
    (rules: BranchRulesConfig): BranchRulesConfig => ({
      ...rules,
      protections: rules.protections.map((p) =>
        p.pattern === "main" ? { ...p, ...patch } : p,
      ),
    });

  const editEach =
    (patch: Partial<BranchRulesConfig["protections"][number]>) =>
    (rules: BranchRulesConfig): BranchRulesConfig => ({
      ...rules,
      protections: rules.protections.map((p) => ({ ...p, ...patch })),
    });

  it("stays through an edit elsewhere, in its place", async () => {
    const next = await saveEdited((rules) => ({
      ...rules,
      promotionBranches: ["staging", "qa"],
    }));
    expect(next).toEqual({
      ...FILE,
      protections: [FILE.protections[0], DEV],
      promotionBranches: ["staging", "qa"],
    });
    expect(Object.keys(next)).toEqual(Object.keys(FILE));
    expect(Object.keys(next.protections[0])).toEqual([
      ...Object.keys(main),
      "id",
    ]);
  });

  it("stays in a protection and in the naming rule that were edited", async () => {
    const next = await saveEdited((rules) => ({
      ...editMain({ pattern: "trunk", requirePr: true })(rules),
      naming: { ...rules.naming, pattern: "y/*" },
    }));
    expect(next).toEqual({
      ...FILE,
      naming: { ...FILE.naming, pattern: "y/*" },
      protections: [
        { ...main, id: "a", pattern: "trunk", requirePr: true },
        DEV,
      ],
    });
  });

  it("goes with a protection that was removed, and joins no new one", async () => {
    const added = {
      id: "new",
      pattern: "main",
      blockDeletion: true,
      blockForcePush: true,
      requirePr: false,
      allowedMergeMethods: [...ALL_MERGE_METHODS],
    };
    const next = await saveEdited((rules) => ({
      ...rules,
      protections: [rules.protections[1], added],
    }));
    expect(next.protections).toEqual([DEV, added]);
  });

  it("stays with each of two protections that share an id", async () => {
    const protections = [
      { ...main, id: "a", label: "one" },
      { ...main, id: "a", label: "two", pattern: "dev" },
    ];
    const next = await saveEdited(editMain({ blockDeletion: false }), {
      protections,
    });
    expect(next.protections).toEqual([
      { ...protections[0], blockDeletion: false },
      { ...protections[1], id: expect.any(String) },
    ]);
    expect(next.protections[1].id).not.toBe("a");
  });

  it("allows nothing as a merge method", async () => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(JSON.stringify(FILE));
    const rules = await loadSharedBranchRules("C:/repo");
    expect(rules.invalid).toBeUndefined();
    expect(allowedMergeMethods(rules, "main")).toEqual(["merge", "squash"]);
  });

  it.each([
    [
      "one was ticked",
      [...ALL_MERGE_METHODS],
      [...main.allowedMergeMethods, "rebase"],
    ],
    ["one was unticked", ["squash"], ["queue", "squash", "fast-forward"]],
    ["all were unticked", [], ["queue", "fast-forward"]],
  ] as const)(
    "stays as a merge method after %s",
    async (_label, ticked, all) => {
      const next = await saveEdited(
        editMain({ allowedMergeMethods: [...ticked] }),
      );
      expect(next.protections[0].allowedMergeMethods).toEqual(all);
    },
  );

  it("is the file's as it is now, not as the dialog read it", async () => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(JSON.stringify(FILE));
    const shown = await loadSharedBranchRules("C:/repo");
    const now = {
      ...FILE,
      version: 3,
      protections: [
        { ...FILE.protections[0], owners: ["@docs"] },
        FILE.protections[1],
      ],
    };
    vi.mocked(readRepoBranchRules).mockResolvedValue(JSON.stringify(now));
    await saveSharedBranchRules("C:/repo", shown, shown);
    expect(written()).toEqual({
      ...now,
      protections: [now.protections[0], DEV],
    });
  });

  it.each([
    ["with ids", { id: "a" }, { id: "b" }],
    ["the first without an id", {}, { id: "b" }],
    ["the second without an id", { id: "a" }, {}],
  ])(
    "stays with its own rule when a pull swaps two equal ones, %s",
    async (_label, one, two) => {
      const a = { ...main, ...one, label: "one" };
      const b = { ...main, ...two, label: "two" };
      vi.mocked(readRepoBranchRules).mockResolvedValue(
        JSON.stringify({ protections: [a, b] }),
      );
      const shown = await loadSharedBranchRules("C:/repo");
      vi.mocked(readRepoBranchRules).mockResolvedValue(
        JSON.stringify({ protections: [b, a] }),
      );
      await saveSharedBranchRules("C:/repo", shown, shown);
      expect(written().protections).toEqual([
        { id: expect.any(String), ...a },
        { id: expect.any(String), ...b },
      ]);
    },
  );

  const one = { ...main, label: "one" };
  const two = { ...main, pattern: "dev", label: "two" };
  const three = { ...main, id: "c", label: "three" };
  it.each([
    [
      "gives two different ones each other's id",
      [{ ...one, id: "a" }, { ...two, id: "b" }, three],
      [{ ...one, id: "b" }, { ...two, id: "a" }, three],
    ],
    [
      "swaps two equal ones around another without an id",
      [one, two, three],
      [three, two, one],
    ],
    [
      "gives one of two with the same id another",
      [{ ...one, id: "a" }, { ...two, id: "a" }, three],
      [{ ...one, id: "m" }, { ...two, id: "a" }, three],
    ],
    [
      "takes the id from one of two with the same",
      [{ ...one, id: "a" }, { ...two, id: "a" }, three],
      [one, { ...two, id: "a" }, three],
    ],
  ])("stays with its own rule when a pull %s", async (_, before, after) => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ protections: before }),
    );
    const shown = await loadSharedBranchRules("C:/repo");
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ protections: after }),
    );
    await saveSharedBranchRules("C:/repo", shown, shown);
    const saved: { id: string }[] = written().protections;
    expect(saved).toMatchObject([
      { pattern: "main", label: "one" },
      { pattern: "dev", label: "two" },
      { pattern: "main", label: "three" },
    ]);
    expect(new Set(saved.map((p) => p.id)).size).toBe(3);
  });

  it("never lifts a restriction with a list that a colleague took out", async () => {
    const twice = ["merge", "merge", "squash", "rebase"];
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({
        protections: [{ ...main, allowedMergeMethods: twice }],
      }),
    );
    const shown = await loadSharedBranchRules("C:/repo");
    const { allowedMergeMethods: _list, ...open } = main;
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ protections: [open] }),
    );
    // What the dialog makes of the list when Rebase is unticked.
    const [rule] = shown.protections;
    const chosen = rule.allowedMergeMethods.filter((m) => m !== "rebase");
    const next = {
      ...shown,
      protections: [{ ...rule, allowedMergeMethods: chosen }],
    };
    await saveSharedBranchRules("C:/repo", next, shown);
    expect(written().protections[0].allowedMergeMethods).toEqual([
      "merge",
      "squash",
    ]);
  });

  it("allows nothing when a list names only methods it doesn't know", async () => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({
        protections: [{ ...main, allowedMergeMethods: ["queue"] }],
      }),
    );
    const rules = await loadSharedBranchRules("C:/repo");
    expect(allowedMergeMethods(rules, "main")).toEqual([]);
  });

  it("is the file's id for a rule that had none when the draft was started", async () => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ protections: [main] }),
    );
    const shown = await loadSharedBranchRules("C:/repo");
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ protections: [{ ...main, id: "from-a-colleague" }] }),
    );
    const next = { ...shown, promotionBranches: ["qa"] };
    await saveSharedBranchRules("C:/repo", next, shown);
    expect(written().protections[0].id).toBe("from-a-colleague");
  });

  it("stays with its own rule in the save after one that a pull swapped the ids under", async () => {
    let disk = JSON.stringify({
      protections: [
        { ...one, id: "a" },
        { ...two, id: "b" },
      ],
    });
    vi.mocked(readRepoBranchRules).mockImplementation(async () => disk);
    vi.mocked(writeRepoBranchRules).mockImplementation(async (_repo, text) => {
      disk = text;
    });
    const shown = await loadSharedBranchRules("C:/repo");
    disk = JSON.stringify({
      protections: [
        { ...one, id: "b" },
        { ...two, id: "a" },
      ],
    });
    // The two rules do the same from here on, so only their ids tell them apart.
    const first = editEach({ pattern: "main" })(shown);
    await saveSharedBranchRules("C:/repo", first, shown);
    const [kept] = first.protections;
    await saveSharedBranchRules(
      "C:/repo",
      { ...first, protections: [kept] },
      first,
    );
    expect(JSON.parse(disk).protections).toEqual([
      { ...one, id: "a", allowedMergeMethods: main.allowedMergeMethods },
    ]);
  });

  it("can change in the naming rule under an open draft", async () => {
    vi.mocked(readRepoBranchRules).mockResolvedValue(JSON.stringify(FILE));
    const shown = await loadSharedBranchRules("C:/repo");
    const naming = { ...FILE.naming, locale: "fr" };
    vi.mocked(readRepoBranchRules).mockResolvedValue(
      JSON.stringify({ ...FILE, naming }),
    );
    await saveSharedBranchRules("C:/repo", shown, shown);
    expect(written().naming).toEqual(naming);
  });

  it("isn't shut out by a list of merge methods that nobody wrote", async () => {
    const protections = [{ pattern: "main" }, { pattern: "dev" }];
    const next = await saveEdited(
      (rules) => ({
        ...rules,
        protections: rules.protections.map((p) =>
          p.pattern === "dev"
            ? { ...p, allowedMergeMethods: ["squash" as const] }
            : { ...p, blockDeletion: true },
        ),
      }),
      { protections },
    );
    expect(next.protections[0]).toMatchObject({ blockDeletion: true });
    expect(next.protections[0]).not.toHaveProperty("allowedMergeMethods");
    expect(next.protections[1].allowedMergeMethods).toEqual(["squash"]);
  });

  it("doesn't stop the next save when the first one kept the file's order", async () => {
    let disk = JSON.stringify({
      protections: [{ ...main, allowedMergeMethods: ["squash", "queue"] }],
    });
    vi.mocked(readRepoBranchRules).mockImplementation(async () => disk);
    vi.mocked(writeRepoBranchRules).mockImplementation(async (_repo, text) => {
      disk = text;
    });
    const shown = await loadSharedBranchRules("C:/repo");
    // The order that the dialog ticks them in.
    const first = editMain({ allowedMergeMethods: ["merge", "squash"] })(shown);
    await saveSharedBranchRules("C:/repo", first, shown);
    expect(JSON.parse(disk).protections[0].allowedMergeMethods).toEqual([
      "squash",
      "queue",
      "merge",
    ]);
    const second = { ...first, promotionBranches: ["qa"] };
    await saveSharedBranchRules("C:/repo", second, first);
    expect(JSON.parse(disk).promotionBranches).toEqual(["qa"]);
  });

  it("stays under a name that every object inherits", async () => {
    const raw = '{"__proto__":{"a":1},"protections":[{"__proto__":2}]}';
    vi.mocked(readRepoBranchRules).mockResolvedValue(raw);
    const shown = await loadSharedBranchRules("C:/repo");
    await saveSharedBranchRules("C:/repo", shown, shown);
    const next = written();
    expect(Object.entries(next)[0]).toEqual(["__proto__", { a: 1 }]);
    expect(Object.entries(next.protections[0])[0]).toEqual(["__proto__", 2]);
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
