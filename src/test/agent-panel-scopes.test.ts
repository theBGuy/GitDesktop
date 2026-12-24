import { describe, expect, it } from "vitest";
import type { Checkpoint } from "@/features/agent/contract";
import {
  effectiveScope,
  firstAutomatic,
  heldTurn,
  NO_VIEW_TEXT,
  type NoView,
  nextAutomatic,
  offeredScopes,
  pathInFolder,
  type Scope,
  type ScopeInput,
  scopeLabel,
  scopeOfTurn,
  viewFor,
} from "@/features/agent/panel/scopes";
import {
  BASE,
  CHECKOUT,
  HEAD,
  NO_CHANGES,
  oid,
  REFUSED,
  runningTurn,
  saved,
  turn,
  WORKTREE,
} from "./fixtures/agent/panel-sessions";
import { NO_WORKSPACE, REPO } from "./fixtures/agent/summaries";

const [A, C, D, F] = [oid("a"), oid("c"), oid("d"), oid("f")];
const DIR = WORKTREE.path;
const BRANCH = `refs/heads/${WORKTREE.branch}`;

const T1 = turn("t1", { checkpoint: saved("commit", A, BASE) });
const T2 = turn("t2", { checkpoint: saved("commit", C, A), before: D });
const PAIR = [T1, T2];
const SNAPSHOTS = [
  turn("t1", { checkpoint: saved("snapshot", A, D), before: D }),
  turn("t2", { checkpoint: saved("snapshot", C), before: F }),
];
const IMPORTED = [
  turn("t1", { checkpoint: saved("commit", A) }),
  turn("t2", { checkpoint: saved("commit", C) }),
];
const PENDING = { ...runningTurn("t8"), startPending: true };
const EMPTY = turn("t9", { checkpoint: NO_CHANGES });

const input = (change: Partial<ScopeInput> = {}): ScopeInput => ({
  repoPath: REPO,
  workspace: WORKTREE,
  kept: false,
  folderGone: false,
  turns: PAIR,
  head: HEAD,
  ...change,
});
const inCheckout = (turns: ScopeInput["turns"]) => ({
  workspace: CHECKOUT,
  turns,
});
/** From, to; the working tree is `null`. */
const range = (dir: string, from: string | null, to: string | null) => ({
  kind: "range",
  dir,
  from,
  to,
});
const none = (why: NoView) => expect.objectContaining({ kind: "none", why });

const CASES: [string, Partial<ScopeInput>, Scope, unknown][] = [
  ["worktree: a settled turn", {}, "turn", range(DIR, A, C)],
  ["worktree: a picked turn", {}, { turnId: "t1" }, range(DIR, BASE, A)],
  [
    "worktree: running",
    { turns: [...PAIR, runningTurn("t3", { before: C })] },
    "turn",
    range(DIR, C, null),
  ],
  [
    "worktree: refused",
    { turns: [T1, turn("t3", { before: A, checkpoint: REFUSED })] },
    "turn",
    range(DIR, A, null),
  ],
  [
    "worktree: interrupted",
    { turns: [turn("t1", { outcome: "interrupted", before: BASE })] },
    "turn",
    range(DIR, BASE, null),
  ],
  [
    "worktree: a reason of a newer build isn't settled",
    {
      turns: [
        turn("t1", {
          before: BASE,
          checkpoint: { type: "none", reason: "unknown" },
        }),
      ],
    },
    "turn",
    range(DIR, BASE, null),
  ],
  [
    "worktree: running, its start not recorded",
    { turns: [T1, runningTurn("t2")] },
    "turn",
    range(DIR, A, null),
  ],
  [
    "worktree: the first turn, its start not recorded",
    { turns: [runningTurn("t1")] },
    "turn",
    range(DIR, BASE, null),
  ],
  [
    "worktree: running after a rewind",
    { turns: [T1, { ...T2, hidden: true }, runningTurn("t3")] },
    "turn",
    range(DIR, HEAD, null),
  ],
  [
    "worktree: running after a rewind, HEAD not read yet",
    { head: undefined, turns: [{ ...T1, hidden: true }, runningTurn("t3")] },
    "turn",
    range(DIR, null, null),
  ],
  ["worktree: the session", {}, "session", range(DIR, BASE, null)],
  ["worktree: uncommitted", {}, "uncommitted", range(DIR, HEAD, null)],
  [
    "worktree: uncommitted, HEAD not read yet",
    { head: undefined },
    "uncommitted",
    range(DIR, null, null),
  ],
  [
    "worktree: uncommitted on an unborn branch",
    { head: null },
    "uncommitted",
    range(DIR, "", null),
  ],
  [
    "checkout: a turn with a parent",
    inCheckout(SNAPSHOTS),
    { turnId: "t1" },
    range(REPO, D, A),
  ],
  [
    "checkout: a turn with a before",
    inCheckout(SNAPSHOTS),
    "turn",
    range(REPO, F, C),
  ],
  [
    "checkout: running",
    inCheckout([runningTurn("t1", { before: D })]),
    "turn",
    range(REPO, D, null),
  ],
  [
    "checkout: the session at rest",
    inCheckout(SNAPSHOTS),
    "session",
    range(REPO, BASE, C),
  ],
  [
    "checkout: the session after a turn without changes",
    inCheckout([...SNAPSHOTS, EMPTY]),
    "session",
    range(REPO, BASE, C),
  ],
  [
    "checkout: the session while it runs",
    inCheckout([...SNAPSHOTS, runningTurn("t3", { before: C })]),
    "session",
    range(REPO, BASE, null),
  ],
  [
    "checkout: uncommitted",
    inCheckout(SNAPSHOTS),
    "uncommitted",
    range(REPO, HEAD, null),
  ],
  ["kept: a settled turn", { kept: true }, "turn", range(REPO, A, C)],
  ["kept: the session", { kept: true }, "session", range(REPO, BASE, BRANCH)],
  ["folder gone: a turn", { folderGone: true }, "turn", range(REPO, A, C)],
  [
    "folder gone: the session",
    { folderGone: true },
    "session",
    range(REPO, BASE, BRANCH),
  ],
  ["imported: a later turn", { turns: IMPORTED }, "turn", range(DIR, A, C)],
  [
    "imported: the first turn",
    { turns: IMPORTED },
    { turnId: "t1" },
    range(DIR, BASE, A),
  ],
  [
    "imported and kept",
    { kept: true, turns: IMPORTED },
    "turn",
    range(REPO, A, C),
  ],
  ["read only", { workspace: NO_WORKSPACE }, "session", none("readOnly")],
  [
    "a workspace of a newer build",
    { workspace: { ...WORKTREE, mode: "unknown" } },
    "turn",
    none("readOnly"),
  ],
  [
    "no visible turn",
    { turns: [{ ...T1, hidden: true }] },
    "turn",
    none("noTurns"),
  ],
  ["checkout: no turn", inCheckout([]), "session", none("noTurns")],
  ["a turn without changes", { turns: [EMPTY] }, "turn", none("noChanges")],
  [
    "an earlier turn that never settled",
    { turns: [turn("t1", { checkpoint: REFUSED }), T2] },
    { turnId: "t1" },
    none("joinedNext"),
  ],
  [
    "kept: a last turn that never settled",
    { kept: true, turns: [turn("t1", { checkpoint: REFUSED })] },
    "turn",
    none("neverSaved"),
  ],
  [
    "checkout: a turn whose start wasn't saved",
    inCheckout([turn("t1", { checkpoint: saved("snapshot", A) })]),
    "turn",
    none("mixedWithYours"),
  ],
  [
    "checkout: a session whose start wasn't saved",
    { workspace: { ...CHECKOUT, base: "" }, turns: SNAPSHOTS },
    "session",
    none("sessionMixed"),
  ],
  [
    "checkout: a turn whose start is still being saved",
    inCheckout([PENDING]),
    "turn",
    { kind: "waiting" },
  ],
  [
    "checkout: a turn that ended without a start",
    inCheckout([turn("t1")]),
    "turn",
    none("mixedWithYours"),
  ],
  [
    "checkout: the first turn's session, still being saved",
    { workspace: { ...CHECKOUT, base: "" }, turns: [PENDING] },
    "session",
    { kind: "waiting" },
  ],
  [
    "checkout: the first turn's session, its base a moment behind",
    {
      workspace: { ...CHECKOUT, base: "" },
      turns: [runningTurn("t1", { before: D })],
    },
    "session",
    { kind: "waiting" },
  ],
  [
    "checkout: the first turn's session, its start not saved",
    { workspace: { ...CHECKOUT, base: "" }, turns: [runningTurn("t1")] },
    "session",
    none("sessionMixed"),
  ],
  [
    "worktree: running, its start still being recorded",
    { turns: [T1, PENDING] },
    "turn",
    range(DIR, A, null),
  ],
  [
    "checkout: no turn changed anything",
    inCheckout([EMPTY]),
    "session",
    none("noSessionChanges"),
  ],
];

describe("what each scope compares", () => {
  it.each(CASES)("%s", (_, change, scope, expected) => {
    expect(viewFor(input(change), scope)).toEqual(expected);
  });

  it("never hands git the word HEAD", () => {
    for (const [, change, scope] of CASES) {
      const view = viewFor(input(change), scope);
      if (view.kind === "range")
        expect([view.from, view.to]).not.toContain("HEAD");
    }
  });

  it("starts a checkout turn where it began, whatever came of it", () => {
    const checkpoints: (Checkpoint | undefined)[] = [
      undefined,
      REFUSED,
      saved("snapshot", A),
      saved("snapshot", A, C),
    ];
    for (const checkpoint of checkpoints) {
      const parent =
        checkpoint?.type === "snapshot" ? checkpoint.parent : undefined;
      const turns = [SNAPSHOTS[0], turn("t2", { before: F, checkpoint })];
      expect(viewFor(input(inCheckout(turns)), "turn")).toMatchObject({
        kind: "range",
        from: parent ?? F,
      });
    }
  });

  it("says why there is nothing, and offers what helps", () => {
    expect(NO_VIEW_TEXT).toMatchObject({
      readOnly: "This session only reads, so it has no changes of its own.",
      noTurns: "Nothing has run yet.",
      noChanges: "This turn changed no files.",
      joinedNext:
        "This turn's changes weren't saved on their own. They're part of the next turn.",
      mixedWithYours: "This turn's changes can't be told from your own edits.",
    });
    const unsettled = [turn("t1"), turn("t2"), turn("t3")];
    expect(
      viewFor(input({ turns: unsettled }), { turnId: "t1" }),
    ).toMatchObject({
      offer: { label: "Show the next turn", scope: { turnId: "t2" } },
    });
    expect(
      viewFor(input({ turns: unsettled }), { turnId: "t2" }),
    ).toMatchObject({ offer: { scope: "turn" } });
    expect(
      viewFor(input(inCheckout([runningTurn("t1")])), "turn"),
    ).toMatchObject({
      offer: { label: "Show uncommitted", scope: "uncommitted" },
    });
  });
});

describe("which scope shows", () => {
  it("follows a turn that starts, and nothing else", () => {
    let at = firstAutomatic(true);
    at = nextAutomatic(at, undefined);
    at = nextAutomatic(at, [T1]);
    expect(at.scope).toBe("session");
    at = nextAutomatic(at, [T1, runningTurn("t2")]);
    expect(at.scope).toBe("turn");
    // Its end and its checkpoint change nothing.
    expect(nextAutomatic(at, [T1, turn("t2")])).toBe(at);
    expect(nextAutomatic(at, PAIR)).toBe(at);
  });

  it("opens on this turn while one runs", () => {
    const at = nextAutomatic(firstAutomatic(false), [runningTurn("t1")]);
    expect(at.scope).toBe("turn");
  });

  it("stays on the session when a turn without an end loads at rest", () => {
    const at = nextAutomatic(firstAutomatic(true), [runningTurn("t1")]);
    expect(at.scope).toBe("session");
  });

  it("doesn't move for a rewind", () => {
    const at = nextAutomatic(firstAutomatic(true), PAIR);
    expect(nextAutomatic(at, [T1, { ...T2, hidden: true }]).scope).toBe(
      "session",
    );
  });

  it("waits while the view is held, and moves once it is let go", () => {
    const at = nextAutomatic(firstAutomatic(true), [T1]);
    const running = [T1, runningTurn("t2")];
    expect(nextAutomatic(at, running, true)).toBe(at);
    expect(nextAutomatic(at, running).scope).toBe("turn");
    // Nothing to hold before the turns are known.
    expect(nextAutomatic(firstAutomatic(true), [T1], true).latest).toBe("t1");
  });

  it("keeps This turn on the turn it named while held", () => {
    const at = { scope: "turn", latest: "t2" } as const;
    const refused = turn("t2", { before: A, checkpoint: REFUSED });
    const turns = [T1, refused, runningTurn("t3")];
    const held = heldTurn("turn", turns, at);
    expect(held.scope).toEqual({ turnId: "t2" });
    // Not "part of the next turn": its edits are still in the folder.
    expect(viewFor(input({ turns: held.turns }), held.scope)).toEqual(
      range(DIR, A, null),
    );
    expect(heldTurn("session", turns, at).scope).toBe("session");
    const rewound = [T1, { ...refused, hidden: true }, runningTurn("t3")];
    expect(heldTurn("turn", rewound, at)).toEqual({
      scope: "turn",
      turns: rewound,
    });
  });

  it("holds a pick until it names nothing", () => {
    const at = input();
    expect(effectiveScope(at, undefined, "turn")).toBe("turn");
    expect(effectiveScope(at, "session", "turn")).toBe("session");
    const picked = { turnId: "t1" };
    expect(effectiveScope(at, picked, "turn")).toBe(picked);
    const rewound = { ...at, turns: [{ ...T1, hidden: true }, T2] };
    expect(effectiveScope(rewound, picked, "turn")).toBe("turn");
    const kept = { ...at, kept: true };
    expect(effectiveScope(kept, "uncommitted", "session")).toBe("session");
  });

  it("offers uncommitted only where there is a folder", () => {
    expect(offeredScopes(input())).toContain("uncommitted");
    for (const change of [{ kept: true }, { folderGone: true }])
      expect(offeredScopes(input(change))).toEqual(["turn", "session"]);
  });

  it("numbers the turns that are left", () => {
    const turns = [turn("t0", { hidden: true }), ...PAIR];
    expect(scopeLabel(turns, { turnId: "t1" })).toBe("Turn 1");
    expect(scopeOfTurn(turns, "t2")).toBe("turn");
    expect(scopeOfTurn(turns, "t1")).toEqual({ turnId: "t1" });
  });
});

it.each([
  ["src/a b/[slug].ts", "src/a b/[slug].ts"],
  [`${DIR}/src/a.ts`, "src/a.ts"],
  [`${DIR.toLowerCase()}/src/a.ts`.replaceAll("/", "\\"), "src/a.ts"],
  ["/workspace/src/a.ts", "src/a.ts"],
  ["./src/a.ts", "src/a.ts"],
])("reads %s as a path in the folder", (path, expected) => {
  expect(pathInFolder(path, [DIR, REPO])).toBe(expected);
});
