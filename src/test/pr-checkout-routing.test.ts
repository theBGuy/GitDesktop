import { describe, expect, it } from "vitest";
import { checkoutTargetName } from "@/features/pulls/PrWorktreeCheckout";
import { usePrCapabilities } from "@/features/pulls/usePrCapabilities";
import {
  CHECKING_BRANCH_REASON,
  type CheckoutPlanRead,
  checkoutPlanRead,
  checkoutRoute,
  suggestionBranchHold,
} from "@/lib/git/checkout-route";
import type {
  ForgeProvider,
  ForgeStatus,
  PrCheckoutPlan,
} from "@/lib/git/types";

type Provider = ForgeProvider | undefined;

describe("checkoutRoute", () => {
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
    expect(checkoutRoute("github", version)).toBe(route);
  });

  it.each<[Provider, string | undefined]>([
    ["gitlab", "2.98.0"],
    ["gitlab", undefined],
    ["bitbucket", "3.0.0"],
    ["bitbucket", undefined],
    [undefined, "2.98.0"],
    [undefined, undefined],
  ])("worktree on %s with gh %j → native", (provider, version) => {
    expect(checkoutRoute(provider, version)).toBe("native");
  });
});

const plan = (over: Partial<PrCheckoutPlan> = {}): PrCheckoutPlan => ({
  current: "dev",
  landsOn: "alice/feat",
  checkedOut: false,
  currentIsNamedLikeIt: false,
  worktreeBranch: "alice/feat",
  ...over,
});
const answered = (over: Partial<PrCheckoutPlan> = {}): CheckoutPlanRead => ({
  state: "answered",
  plan: plan(over),
});
const on = (name: string | null, tracked: string | null = null) => {
  const [remote, ...rest] = tracked?.split("/") ?? [];
  return {
    name,
    upstream: tracked,
    upstreamRemote: remote ?? null,
    upstreamBranch: tracked === null ? null : rest.join("/"),
  };
};

describe("checkoutPlanRead", () => {
  it("answers only for the branch the status names", () => {
    const feat = plan({ current: "feat" });
    expect(checkoutPlanRead(feat, false, { name: "feat" })).toEqual({
      state: "answered",
      plan: feat,
    });
    expect(checkoutPlanRead(feat, false, { name: "dev" }).state).toBe(
      "pending",
    );
    expect(checkoutPlanRead(feat, false, undefined).state).toBe("pending");
    const detached = plan({ current: null });
    expect(checkoutPlanRead(detached, false, { name: null }).state).toBe(
      "answered",
    );
  });

  it("keeps an answer through a failed refresh, and fails without one", () => {
    const feat = plan({ current: "feat" });
    expect(checkoutPlanRead(feat, true, { name: "feat" }).state).toBe(
      "answered",
    );
    expect(checkoutPlanRead(feat, true, { name: "dev" }).state).toBe("failed");
    expect(checkoutPlanRead(undefined, true, { name: "feat" }).state).toBe(
      "failed",
    );
    expect(checkoutPlanRead(undefined, false, { name: "feat" }).state).toBe(
      "pending",
    );
  });
});

describe("suggestionBranchHold", () => {
  type Noun = "pull request" | "merge request";
  const pr = (
    over: Partial<Parameters<typeof suggestionBranchHold>[0]> = {},
  ) => ({
    headRefName: "feat",
    crossRepository: true,
    headRepositoryOwner: "alice",
    lens: "origin" as const,
    ...over,
  });
  const hold = (
    branch: Parameters<typeof suggestionBranchHold>[1],
    read: CheckoutPlanRead,
    { noun = "pull request" as Noun, checkoutOffered = true } = {},
    of: Parameters<typeof suggestionBranchHold>[0] = pr(),
  ) => suggestionBranchHold(of, branch, read, { noun, checkoutOffered });

  it("goes by the plan's word that the pull request is checked out", () => {
    for (const name of ["feat", "alice/feat"])
      expect(
        hold(
          on(name, `origin/${name}`),
          answered({
            current: name,
            landsOn: name,
            checkedOut: true,
            currentIsNamedLikeIt: true,
          }),
        ),
      ).toBeNull();
  });

  it.each<[string, Partial<PrCheckoutPlan>, boolean, string]>([
    [
      "names where Checkout lands",
      {},
      true,
      "Your branch feat isn't this pull request's. Check out alice/feat to apply.",
    ],
    [
      "names nothing where no checkout is offered",
      {},
      false,
      "Your branch feat isn't this pull request's.",
    ],
    [
      "names nothing where Checkout would refuse",
      { landsOn: null },
      true,
      "Your branch feat isn't this pull request's.",
    ],
    [
      "never sends the user to the branch they are on",
      { landsOn: "feat" },
      true,
      "Your branch feat isn't this pull request's.",
    ],
  ])("on a branch named like it, %s", (_name, over, checkoutOffered, want) => {
    const read = answered({
      current: "feat",
      currentIsNamedLikeIt: true,
      ...over,
    });
    expect(hold(on("feat"), read, { checkoutOffered })).toBe(want);
  });

  it.each([true, false])(
    "can't tell on `<owner>/<head>` where Checkout would refuse (offered: %s)",
    (checkoutOffered) => {
      const read = answered({
        current: "alice/feat",
        landsOn: null,
        currentIsNamedLikeIt: true,
      });
      for (const noun of ["pull request", "merge request"] as const)
        expect(
          hold(on("alice/feat", "origin/alice/feat"), read, {
            noun,
            checkoutOffered,
          }),
        ).toBe(
          `Couldn't check whether your branch alice/feat is this ${noun}'s.`,
        );
    },
  );

  it("on any other branch, or none, asks for the branch Checkout lands on", () => {
    for (const name of ["dev", null]) {
      expect(hold(on(name), answered({ current: name }))).toBe(
        "Check out alice/feat to apply.",
      );
      for (const noun of ["pull request", "merge request"] as const)
        expect(
          hold(on(name), answered({ current: name, landsOn: null }), { noun }),
        ).toBe(`Check out the ${noun} to apply.`);
    }
  });

  it("holds without a plan, and names a branch only when there is one", () => {
    expect(hold(on("feat"), { state: "pending" })).toBe(CHECKING_BRANCH_REASON);
    expect(hold(undefined, { state: "pending" })).toBe(CHECKING_BRANCH_REASON);
    expect(
      hold(on("feat"), { state: "failed" }, { noun: "merge request" }),
    ).toBe("Couldn't check whether your branch feat is this merge request's.");
    for (const branch of [undefined, on(null)])
      expect(hold(branch, { state: "failed" })).toBe(
        "Couldn't check which branch is checked out.",
      );
  });

  describe("a fork whose owner isn't known", () => {
    const fork = pr({ headRepositoryOwner: null });
    // The plan never names a branch for one, whatever its state.
    const reads: CheckoutPlanRead[] = [
      answered({ landsOn: null, current: "feat", currentIsNamedLikeIt: true }),
      { state: "pending" },
      { state: "failed" },
    ];
    const mr = { noun: "merge request" as const };

    it("takes the bare head name unless it tracks its own name on origin", () => {
      for (const read of reads) {
        for (const tracked of [null, "origin/main", "fork/feat"])
          expect(hold(on("feat", tracked), read, mr, fork)).toBeNull();
        expect(hold(on("feat", "origin/feat"), read, mr, fork)).toBe(
          "Your branch feat isn't this merge request's.",
        );
        expect(hold(on("dev"), read, mr, fork)).toBe(
          "Check out the merge request to apply.",
        );
      }
    });

    it("through upstream takes one on origin too, which can be the fork itself", () => {
      const upstream = { ...fork, lens: "upstream" as const };
      expect(
        hold(on("feat", "origin/feat"), { state: "pending" }, mr, upstream),
      ).toBeNull();
    });

    it("can't tell while git names no remote for the upstream", () => {
      const branch = { ...on("feat"), upstream: "feat-base" };
      expect(hold(branch, { state: "pending" }, mr, fork)).toBe(
        "Couldn't check whether your branch feat is this merge request's.",
      );
    });

    it("is no rule for a pull request of the same repository, or a known owner", () => {
      for (const over of [
        { crossRepository: false, headRepositoryOwner: null },
        { headRepositoryOwner: "alice" },
      ])
        expect(hold(on("feat"), { state: "pending" }, {}, pr(over))).toBe(
          CHECKING_BRANCH_REASON,
        );
    });
  });
});

describe("checkoutTargetName", () => {
  it("names the branch the plan gives, else the request by number", () => {
    expect(checkoutTargetName("alice/feat", 7, "pull request")).toBe(
      "alice/feat",
    );
    expect(checkoutTargetName(null, 7, "pull request")).toBe("PR #7");
    expect(checkoutTargetName(null, 7, "merge request")).toBe("MR !7");
  });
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
