import { describe, expect, it } from "vitest";
import { plainCheckoutTarget } from "@/features/pulls/PrWorktreeCheckout";
import { usePrCapabilities } from "@/features/pulls/usePrCapabilities";
import {
  checkedOutNames,
  checkoutRoute,
  type PrBranchFacts,
  type PrCheckoutFacts,
  prIsCheckedOut,
  prLocalBranch,
  suggestionBranchHold,
} from "@/lib/git/checkout-route";
import type { ForgeProvider, ForgeStatus } from "@/lib/git/types";

type Provider = ForgeProvider | undefined;

describe("checkoutRoute", () => {
  it.each<[Provider, string | undefined, "gh" | "native"]>([
    ["github", "2.98.0", "gh"],
    ["github", "2.94.0", "gh"],
    ["github", "", "gh"],
    ["github", undefined, "gh"],
    ["gitlab", "2.98.0", "native"],
    ["bitbucket", "2.98.0", "native"],
    [undefined, "2.94.0", "gh"],
    [undefined, undefined, "gh"],
  ])("plain on %s with gh %j → %s", (provider, version, route) => {
    expect(checkoutRoute("plain", provider, version)).toBe(route);
  });

  it.each<[string | undefined, "gh" | "native"]>([
    ["2.98", "gh"],
    ["2.98.0", "gh"],
    ["2.98.1-rc1", "gh"],
    ["3.0.0", "gh"],
    // Parts parse as the backend's u64: past u64::MAX is unparseable, the
    // maximum itself reads, and leading zeros don't count against the width.
    ["2.98.18446744073709551616", "native"],
    ["18446744073709551616.0.0", "native"],
    ["2.98.18446744073709551615", "gh"],
    ["2.99.000000000000000000000001", "gh"],
    ["2.97.9", "native"],
    ["2.94.0", "native"],
    ["", "native"],
    ["x.y", "native"],
    ["garbage", "native"],
    [undefined, "native"],
  ])("worktree on github with gh %j → %s", (version, route) => {
    expect(checkoutRoute("worktree", "github", version)).toBe(route);
  });

  it.each<[Provider, string | undefined]>([
    ["gitlab", "2.98.0"],
    ["gitlab", undefined],
    ["bitbucket", "3.0.0"],
    ["bitbucket", undefined],
    [undefined, "2.98.0"],
    [undefined, undefined],
  ])("worktree on %s with gh %j → native", (provider, version) => {
    expect(checkoutRoute("worktree", provider, version)).toBe("native");
  });
});

const facts = (
  provider: Provider,
  crossRepository: boolean | null | undefined,
  headRepositoryOwner: string | null | undefined,
  headRefName = "feat/x",
  defaultBranchName: string | null = "main",
): PrBranchFacts => ({
  provider,
  headRefName,
  defaultBranchName,
  crossRepository,
  headRepositoryOwner,
});

describe("prLocalBranch", () => {
  it.each<
    [
      Provider,
      boolean | null | undefined,
      string | null | undefined,
      string | null,
    ]
  >([
    ["github", true, "alice", "alice/feat/x"],
    ["bitbucket", true, "ws", "ws/feat/x"],
    [undefined, true, "alice", "alice/feat/x"],
    ["github", true, null, null],
    ["github", true, "  ", null],
    ["gitlab", true, null, null],
    ["github", false, "base", "feat/x"],
    ["bitbucket", false, "base", "feat/x"],
    ["github", undefined, "base", "feat/x"],
    ["github", null, "base", "feat/x"],
    ["gitlab", false, null, "feat/x"],
    ["gitlab", undefined, null, "feat/x"],
    ["github", false, null, null],
    ["github", false, "  ", null],
    ["bitbucket", false, null, null],
    [undefined, false, null, null],
    [undefined, undefined, undefined, null],
  ])("%s cross=%j owner=%j → %j", (provider, cross, owner, want) => {
    expect(prLocalBranch(facts(provider, cross, owner))).toBe(want);
  });
});

describe("checkedOutNames", () => {
  const names = (f: PrBranchFacts) => [...checkedOutNames(f)].sort();

  it.each<[Provider, boolean | null, string | null, string[]]>([
    // gh names a GitHub fork's plain checkout bare, the native engine owner/head.
    ["github", true, "alice", ["alice/feat/x", "feat/x"]],
    [undefined, true, "alice", ["alice/feat/x", "feat/x"]],
    ["bitbucket", true, "ws", ["ws/feat/x"]],
    ["github", false, "base", ["feat/x"]],
    ["github", false, null, []],
    ["bitbucket", false, null, []],
    ["gitlab", false, null, ["feat/x"]],
    ["gitlab", true, null, []],
    ["github", true, "  ", []],
  ])("%s cross=%j owner=%j → %j", (provider, cross, owner, want) => {
    expect(names(facts(provider, cross, owner))).toEqual(want);
  });

  it("a GitHub fork's gh-named bare branch and its native name both chip", () => {
    const set = checkedOutNames(facts("github", true, "alice"));
    expect(set.has("feat/x")).toBe(true);
    expect(set.has("alice/feat/x")).toBe(true);
  });

  it("a Bitbucket fork never chips on the user's own same-named branch", () => {
    expect(checkedOutNames(facts("bitbucket", true, "ws")).has("feat/x")).toBe(
      false,
    );
  });

  // gh owner-prefixes a fork head named like the default branch, so the bare
  // name there is the user's own branch.
  it.each<[Provider]>([["github"], [undefined]])(
    "a %s fork whose head is the default branch chips only on owner/head",
    (provider) => {
      expect(names(facts(provider, true, "alice", "main"))).toEqual([
        "alice/main",
      ]);
    },
  );

  it("a fork head other than the default branch still chips bare on gh", () => {
    // A head equal to the PR's base but not the default stays bare.
    expect(names(facts("github", true, "alice", "release"))).toEqual([
      "alice/release",
      "release",
    ]);
  });

  it("an unknown default branch never chips on the bare head", () => {
    expect(names(facts("github", true, "alice", "feat", null))).toEqual([
      "alice/feat",
    ]);
    // The user's own `main` with the default still unresolved: bare absent, so
    // the header can't claim "Checked out" and the checkout action stays.
    expect(names(facts("github", true, "alice", "main", null))).toEqual([
      "alice/main",
    ]);
  });

  it.each<[Provider, boolean, string | null, string[]]>([
    ["bitbucket", true, "ws", ["ws/main"]],
    ["gitlab", false, null, ["main"]],
  ])(
    "the native route is unchanged by a head named like the default (%s)",
    (provider, cross, owner, want) => {
      expect(names(facts(provider, cross, owner, "main"))).toEqual(want);
    },
  );
});

/** The current branch as the status reads it, by what it tracks. */
const TRACKING = {
  "another branch on origin": {
    upstream: "origin/dev",
    upstreamRemote: "origin",
    upstreamBranch: "dev",
  },
  "another remote": {
    upstream: "alice/feat/x",
    upstreamRemote: "alice",
    upstreamBranch: "feat/x",
  },
  "an upstream git named no remote for": {
    upstream: "dev",
    upstreamRemote: null,
    upstreamBranch: null,
  },
  "a ref on origin that is no branch": {
    upstream: null,
    upstreamRemote: "origin",
    upstreamBranch: null,
  },
  // Also how gh's checkout of a fork's URL or refs/pull/N/head reads.
  nothing: { upstream: null, upstreamRemote: null, upstreamBranch: null },
} as const;
const SAME_NAME = "the branch of its own name on origin";
type Tracked = keyof typeof TRACKING | typeof SAME_NAME;
const TRACKED = [SAME_NAME, ...Object.keys(TRACKING)] as Tracked[];
const on = (name: string | null, tracked: Tracked = "nothing") => ({
  name,
  ...(tracked === SAME_NAME
    ? {
        upstream: `origin/${name}`,
        upstreamRemote: "origin",
        upstreamBranch: name,
      }
    : TRACKING[tracked]),
});
const through = (
  lens: PrCheckoutFacts["lens"],
  pr: PrBranchFacts,
  originOwner: string | null = null,
): PrCheckoutFacts => ({ ...pr, lens, originOwner });

type Whose = "pr" | "user" | "unknown";
const PRS: Record<Tracked, Whose> = {
  [SAME_NAME]: "pr",
  "another branch on origin": "pr",
  "another remote": "pr",
  "an upstream git named no remote for": "pr",
  "a ref on origin that is no branch": "pr",
  nothing: "pr",
};
/** Whose a branch is that reads as alice's pull request, by what it tracks and
 *  whether the head is known not to live on origin. */
const OFF_ORIGIN: Record<"yes" | "no" | "unknown", Record<Tracked, Whose>> = {
  yes: {
    ...PRS,
    [SAME_NAME]: "user",
    "an upstream git named no remote for": "unknown",
  },
  no: PRS,
  unknown: {
    ...PRS,
    [SAME_NAME]: "unknown",
    "an upstream git named no remote for": "unknown",
  },
};
// Each way to read alice's head, with whether it is known not to live on origin.
const HEADS = [
  ["origin", true, null, "yes"],
  ["origin", false, null, "no"],
  ["origin", null, null, "no"],
  ["upstream", false, null, "yes"],
  ["upstream", false, "Alice", "yes"],
  ["upstream", null, "me", "no"],
  ["upstream", null, null, "no"],
  ["upstream", true, "me", "yes"],
  ["upstream", true, "Alice", "no"],
  ["upstream", true, null, "unknown"],
] as const;
const BRANCHES = HEADS.flatMap(([lens, cross, originOwner, off]) =>
  // The owner/head name is a fork's alone.
  (cross === true ? ["feat/x", "alice/feat/x"] : ["feat/x"]).flatMap((name) =>
    TRACKED.map(
      (tracked) =>
        [
          lens,
          cross,
          originOwner,
          name,
          tracked,
          OFF_ORIGIN[off][tracked],
        ] as const,
    ),
  ),
);

describe("prIsCheckedOut", () => {
  it.each(BRANCHES)(
    "through %s, crossRepository %j, origin owned by %j, on %s tracking %s: the branch is the %s's",
    (lens, cross, originOwner, name, tracked, whose) => {
      const pr = through(lens, facts("github", cross, "alice"), originOwner);
      expect(prIsCheckedOut(pr, on(name, tracked))).toBe(whose === "pr");
    },
  );

  it("another branch, a detached HEAD and an unread status claim nothing", () => {
    const fork = through("origin", facts("github", true, "alice"));
    for (const branch of [on("main"), on(null), null, undefined])
      expect(prIsCheckedOut(fork, branch)).toBe(false);
  });
});

describe("suggestionBranchHold", () => {
  const hold = (
    pr: PrCheckoutFacts,
    branch: Parameters<typeof suggestionBranchHold>[1],
    noun: "pull request" | "merge request" = "pull request",
    worktreeOffered = true,
  ) => suggestionBranchHold(pr, branch, { noun, worktreeOffered });
  const CHECK_OUT = "Check out feat/x to apply.";

  it.each(BRANCHES)(
    "through %s, crossRepository %j, origin owned by %j, on %s tracking %s: the branch is the %s's",
    (lens, cross, originOwner, name, tracked, whose) => {
      const pr = through(lens, facts("github", cross, "alice"), originOwner);
      // No worktree is offered, so the reason is the branch's alone.
      expect(hold(pr, on(name, tracked), "pull request", false)).toBe(
        {
          pr: null,
          user: `Your branch ${name} isn't this pull request's.`,
          unknown: `Couldn't check whether your branch ${name} is this pull request's.`,
        }[whose],
      );
    },
  );

  it("holds the user's own main under another contributor's main, by both owners", () => {
    const main = on("main", SAME_NAME);
    const pr = (owner: string | null, originOwner: string | null) =>
      through("upstream", facts("github", true, owner, "main"), originOwner);
    expect(hold(pr("alice", "me"), main)).toBe(
      "Your branch main isn't this pull request's. Check out the pull request in a worktree to apply.",
    );
    for (const [owner, originOwner] of [
      ["me", "me"],
      ["Me", "mE"],
      [null, "me"],
      ["  ", "me"],
      [null, null],
    ] as const)
      expect(hold(pr(owner, originOwner), main)).toBeNull();
    for (const owner of ["alice", "me"])
      expect(hold(pr(owner, null), main)).toBe(
        "Couldn't check whether your branch main is this pull request's. Check out the pull request in a worktree to apply.",
      );
  });

  it.each([
    ["GitHub's fork, checked out as owner/head", "github", "alice", "main"],
    ["a fork named like the default", "github", "alice", "feat/x"],
    ["one whose default branch is unknown", "github", "alice", null],
    ["Bitbucket's fork", "bitbucket", "ws", "main"],
  ] as const)("goes into %s", (_name, provider, owner, defaultBranch) => {
    const pr = facts(provider, true, owner, "feat/x", defaultBranch);
    for (const lens of ["origin", "upstream"] as const)
      expect(hold(through(lens, pr), on(`${owner}/feat/x`))).toBeNull();
  });

  it("goes into a fork's bare head where no local name is known for it", () => {
    const gitlab = through("origin", facts("gitlab", true, null));
    expect(checkedOutNames(gitlab).size).toBe(0);
    expect(hold(gitlab, on("feat/x"))).toBeNull();
    const upstream = facts("github", true, "me", "feat/x", null);
    expect(checkedOutNames(upstream).has("feat/x")).toBe(false);
    expect(
      hold(through("upstream", upstream, "me"), on("feat/x", SAME_NAME)),
    ).toBeNull();
  });

  it("asks for the head on another branch, a detached HEAD or an unread status", () => {
    const pr = through("origin", facts("github", true, "alice"));
    for (const branch of [
      on("main", SAME_NAME),
      on("bob/feat/x"),
      on(null),
      null,
      undefined,
    ])
      expect(hold(pr, branch)).toBe(CHECK_OUT);
  });

  it.each([
    ["GitHub's fork", "github", "alice", "feat/x", "main", "feat/x"],
    ["GitHub's fork's main", "github", "alice", "main", "main", null],
    ["one of unknown default", "github", "alice", "feat/x", null, null],
    ["Bitbucket's fork", "bitbucket", "ws", "feat/x", "main", "ws/feat/x"],
    ["Bitbucket's fork's main", "bitbucket", "ws", "main", "main", "ws/main"],
    ["GitLab's fork", "gitlab", null, "main", "main", "main"],
    ["a deleted fork", "github", null, "main", "main", "main"],
  ] as const)(
    "on another branch names what the checkout makes of %s",
    (_name, provider, owner, head, defaultBranch, makes) => {
      const pr = through(
        "origin",
        facts(provider, true, owner, head, defaultBranch),
      );
      for (const noun of ["pull request", "merge request"] as const)
        expect(hold(pr, on("dev"), noun)).toBe(
          `Check out ${makes ?? `the ${noun}`} to apply.`,
        );
    },
  );

  it("names the worktree only where one is offered under another branch name", () => {
    const own = on("feat/x", SAME_NAME);
    const fork = through("origin", facts("github", true, "alice"));
    const bare = "Your branch feat/x isn't this pull request's.";
    expect(hold(fork, own)).toBe(
      `${bare} Check out the pull request in a worktree to apply.`,
    );
    expect(hold(fork, own, "pull request", false)).toBe(bare);
    // Both would check out the bare head, which the user's own branch holds.
    const deletedFork = through("origin", facts("github", true, null));
    expect(hold(deletedFork, own)).toBe(bare);
    const parents = through("upstream", facts("github", false, "base"));
    expect(hold(parents, own)).toBe(bare);
    // The branch checked out already has the worktree's name for it.
    expect(hold(fork, on("alice/feat/x", SAME_NAME))).toBe(
      "Your branch alice/feat/x isn't this pull request's.",
    );
    const gitlab = through("origin", facts("gitlab", true, null));
    expect(hold(gitlab, own, "merge request")).toBe(
      "Your branch feat/x isn't this merge request's.",
    );
  });
});

describe("plainCheckoutTarget", () => {
  it.each<
    [
      Provider,
      boolean | null,
      string | null,
      "pull request" | "merge request",
      string,
    ]
  >([
    // gh names a GitHub fork's plain checkout by its bare head.
    ["github", true, "alice", "pull request", "feat/x"],
    ["github", false, "base", "pull request", "feat/x"],
    [undefined, true, "alice", "pull request", "feat/x"],
    // The native engine names a fork `owner/head`.
    ["bitbucket", true, "ws", "pull request", "ws/feat/x"],
    ["gitlab", false, null, "merge request", "feat/x"],
    // No name the engine is sure to use: the PR by number instead.
    ["gitlab", true, null, "merge request", "MR !7"],
    ["bitbucket", false, null, "pull request", "PR #7"],
  ])("%s cross=%j owner=%j (%s) → %j", (provider, cross, owner, noun, want) => {
    expect(plainCheckoutTarget(facts(provider, cross, owner), 7, noun)).toBe(
      want,
    );
  });

  it.each<[Provider, boolean, string | null, string, string | null, string]>([
    // gh may prefix a fork head named like the default branch, or one whose
    // default is unknown: the PR by number.
    ["github", true, "alice", "main", "main", "PR #7"],
    [undefined, true, "alice", "main", "main", "PR #7"],
    ["github", true, "alice", "feat", null, "PR #7"],
    // A same-repo head is never prefixed, default branch or not.
    ["github", false, "base", "main", "main", "main"],
    ["github", false, "base", "feat", null, "feat"],
    // The native engine's name doesn't depend on the default branch.
    ["bitbucket", true, "ws", "main", "main", "ws/main"],
  ])(
    "%s cross=%j owner=%j head=%j default=%j → %j",
    (provider, cross, owner, head, def, want) => {
      expect(
        plainCheckoutTarget(
          facts(provider, cross, owner, head, def),
          7,
          "pull request",
        ),
      ).toBe(want);
    },
  );
});

function forgeData(
  ready: boolean,
  pullRequests: boolean,
): ForgeStatus | undefined {
  return {
    installed: ready,
    authenticated: ready,
    repo: ready ? { owner: "o", name: "r" } : null,
    implemented: { pullRequests },
  } as unknown as ForgeStatus;
}

describe("usePrCapabilities.canCheckout", () => {
  const can = (forge: ForgeStatus | undefined, provider: Provider) =>
    usePrCapabilities(forge, provider).canCheckout;

  it.each<[ForgeStatus | undefined]>([
    [undefined],
    [forgeData(false, false)],
    [forgeData(true, false)],
    [forgeData(true, true)],
  ])("github and an unknown provider render whatever forge says (%#)", (f) => {
    expect(can(f, "github")).toBe(true);
    expect(can(f, undefined)).toBe(true);
  });

  it.each<["gitlab" | "bitbucket"]>([["gitlab"], ["bitbucket"]])(
    "%s renders only when its pull requests are ready",
    (provider) => {
      expect(can(undefined, provider)).toBe(false);
      expect(can(forgeData(false, true), provider)).toBe(false);
      expect(can(forgeData(true, false), provider)).toBe(false);
      expect(can(forgeData(true, true), provider)).toBe(true);
    },
  );
});
