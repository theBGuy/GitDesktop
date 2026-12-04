import { describe, expect, it } from "vitest";
import {
  filterMyWork,
  myWorkFacets,
  myWorkMatchesKind,
  myWorkMatchesReview,
  myWorkMatchesSource,
  myWorkMatchesText,
  myWorkSourceKey,
  myWorkSources,
  reviewStateOf,
  unreportedUnder,
} from "@/features/mywork/mywork-utils";
import type {
  ForgeProvider,
  MyWorkItem,
  MyWorkReviewState,
} from "@/lib/git/types";

let seq = 0;

const row = (
  provider: ForgeProvider,
  host: string,
  isPullRequest: boolean,
  reviewState: MyWorkReviewState = "none",
): MyWorkItem => {
  seq += 1;
  return {
    number: seq,
    title: `row ${seq}`,
    isPullRequest,
    isDraft: false,
    repoFullName: "acme/app",
    repoOwner: "acme",
    repoName: "app",
    host,
    url: `https://${host}/acme/app/${isPullRequest ? "pull" : "issues"}/${seq}`,
    updatedAt: "2026-11-01T00:00:00Z",
    provider,
    reviewState,
  };
};

const pr = (
  provider: ForgeProvider,
  host: string,
  reviewState: MyWorkReviewState,
) => row(provider, host, true, reviewState);
const issue = (provider: ForgeProvider, host: string) =>
  row(provider, host, false);

/** A pull request whose wire value is not one of the five states. */
const malformed = (reviewState: unknown): MyWorkItem => {
  const item = pr("github", "github.com", "none") as unknown as Record<
    string,
    unknown
  >;
  if (reviewState === undefined) Reflect.deleteProperty(item, "reviewState");
  else item.reviewState = reviewState;
  return item as unknown as MyWorkItem;
};

const GH = "github:github.com";
const GL = "gitlab:gitlab.com";

describe("myWorkSources", () => {
  it("lists one source per provider and host, github first, hosts ascending", () => {
    const items = [
      issue("bitbucket", "bitbucket.org"),
      pr("gitlab", "gitlab.example.com", "none"),
      pr("gitlab", "gitlab.com", "none"),
      pr("github", "github.com", "none"),
      issue("github", "github.com"),
    ];
    expect(myWorkSources(items)).toEqual([
      { key: GH, provider: "github", host: "github.com", multiHost: false },
      { key: GL, provider: "gitlab", host: "gitlab.com", multiHost: true },
      {
        key: "gitlab:gitlab.example.com",
        provider: "gitlab",
        host: "gitlab.example.com",
        multiHost: true,
      },
      {
        key: "bitbucket:bitbucket.org",
        provider: "bitbucket",
        host: "bitbucket.org",
        multiHost: false,
      },
    ]);
  });

  it("folds host case into one source", () => {
    const items = [
      pr("gitlab", "GitLab.Example.com", "none"),
      issue("gitlab", "gitlab.example.com"),
    ];
    expect(myWorkSourceKey(items[0])).toBe(myWorkSourceKey(items[1]));
    expect(myWorkSources(items)).toEqual([
      {
        key: "gitlab:gitlab.example.com",
        provider: "gitlab",
        host: "gitlab.example.com",
        multiHost: false,
      },
    ]);
  });

  it("keeps the same host apart across providers", () => {
    const items = [
      pr("github", "git.example.com", "none"),
      pr("gitlab", "git.example.com", "none"),
    ];
    expect(myWorkSources(items).map((s) => s.key)).toEqual([
      "github:git.example.com",
      "gitlab:git.example.com",
    ]);
  });

  it("is empty for no rows", () => {
    expect(myWorkSources([])).toEqual([]);
  });
});

describe("reviewStateOf", () => {
  it("reads an issue as none, whatever it carries", () => {
    const item = { ...issue("github", "github.com"), reviewState: "requested" };
    expect(reviewStateOf(item as MyWorkItem)).toBe("none");
  });

  it("passes each of the five states through on a pull request", () => {
    for (const state of [
      "none",
      "requested",
      "reviewed",
      "notRequested",
      "unknown",
    ] as const) {
      expect(reviewStateOf(pr("github", "github.com", state))).toBe(state);
    }
  });

  it("reads a missing or invented value on a pull request as unknown", () => {
    expect(reviewStateOf(malformed(undefined))).toBe("unknown");
    expect(reviewStateOf(malformed("approved"))).toBe("unknown");
    expect(reviewStateOf(malformed(null))).toBe("unknown");
    expect(reviewStateOf(malformed(1))).toBe("unknown");
    expect(reviewStateOf(malformed("toString"))).toBe("unknown");
  });
});

describe("unreportedUnder", () => {
  it("counts nothing under Any", () => {
    expect(unreportedUnder("any")).toEqual([]);
  });

  it("counts only unknown under To review", () => {
    expect(unreportedUnder("requested")).toEqual(["unknown"]);
  });

  it("counts unknown and notRequested under Reviewed", () => {
    expect([...unreportedUnder("reviewed")].sort()).toEqual([
      "notRequested",
      "unknown",
    ]);
  });
});

describe("axis predicates", () => {
  const p = pr("github", "github.com", "requested");
  const i = issue("github", "github.com");

  it("kind", () => {
    expect(myWorkMatchesKind(p, "all")).toBe(true);
    expect(myWorkMatchesKind(i, "all")).toBe(true);
    expect(myWorkMatchesKind(p, "prs")).toBe(true);
    expect(myWorkMatchesKind(i, "prs")).toBe(false);
    expect(myWorkMatchesKind(p, "issues")).toBe(false);
    expect(myWorkMatchesKind(i, "issues")).toBe(true);
  });

  it("source: an empty pick matches every source", () => {
    expect(myWorkMatchesSource(p, [])).toBe(true);
    expect(myWorkMatchesSource(p, [GH])).toBe(true);
    expect(myWorkMatchesSource(p, [GL])).toBe(false);
    expect(myWorkMatchesSource(p, [GL, GH])).toBe(true);
  });

  it("review: Any matches everything, issues included", () => {
    expect(myWorkMatchesReview(i, "any")).toBe(true);
    expect(myWorkMatchesReview(malformed("approved"), "any")).toBe(true);
  });

  it("review: a pick matches only a pull request in exactly that state", () => {
    const states: MyWorkReviewState[] = [
      "none",
      "requested",
      "reviewed",
      "notRequested",
      "unknown",
    ];
    for (const pick of ["requested", "reviewed"] as const) {
      expect(myWorkMatchesReview(i, pick)).toBe(false);
      for (const state of states) {
        expect(
          myWorkMatchesReview(pr("github", "github.com", state), pick),
        ).toBe(state === pick);
      }
      expect(myWorkMatchesReview(malformed("approved"), pick)).toBe(false);
      expect(myWorkMatchesReview(malformed(undefined), pick)).toBe(false);
    }
  });

  it("text: trims, ignores case, and matches title, repo and ref", () => {
    expect(myWorkMatchesText(p, "")).toBe(true);
    expect(myWorkMatchesText(p, "   ")).toBe(true);
    expect(myWorkMatchesText(p, `  ${p.title.toUpperCase()}  `)).toBe(true);
    expect(myWorkMatchesText(p, "ACME/APP")).toBe(true);
    expect(myWorkMatchesText(p, `#${p.number}`)).toBe(true);
    expect(myWorkMatchesText(p, 'say "hi"')).toBe(false);
  });
});

describe("filterMyWork", () => {
  const ghReq = pr("github", "github.com", "requested");
  const ghRev = pr("github", "github.com", "reviewed");
  const ghNone = pr("github", "github.com", "none");
  const ghNot = pr("github", "github.com", "notRequested");
  const ghUnk = pr("github", "github.com", "unknown");
  const ghIssue = issue("github", "github.com");
  const glReq = pr("gitlab", "gitlab.com", "requested");
  const glIssue = issue("gitlab", "gitlab.com");
  const all = [ghReq, ghRev, ghNone, ghNot, ghUnk, ghIssue, glReq, glIssue];

  it("keeps its three-argument meaning", () => {
    expect(filterMyWork(all, "all", "")).toEqual(all);
    expect(filterMyWork(all, "issues", "")).toEqual([ghIssue, glIssue]);
  });

  it("shows every source while none is pressed", () => {
    expect(filterMyWork(all, "all", "", { sources: [] })).toEqual(all);
  });

  it("narrows to the pressed sources", () => {
    expect(filterMyWork(all, "all", "", { sources: [GL] })).toEqual([
      glReq,
      glIssue,
    ]);
    expect(filterMyWork(all, "all", "", { sources: [GL, GH] })).toEqual(all);
  });

  it("a review pick on All lists pull requests in that state only", () => {
    expect(filterMyWork(all, "all", "", { review: "requested" })).toEqual([
      ghReq,
      glReq,
    ]);
    expect(filterMyWork(all, "all", "", { review: "reviewed" })).toEqual([
      ghRev,
    ]);
  });

  it("a review pick on Pull requests does the same", () => {
    expect(filterMyWork(all, "prs", "", { review: "requested" })).toEqual([
      ghReq,
      glReq,
    ]);
    expect(filterMyWork(all, "prs", "", { review: "reviewed" })).toEqual([
      ghRev,
    ]);
  });

  it("excludes none, notRequested and unknown under either pick", () => {
    for (const review of ["requested", "reviewed"] as const) {
      const shown = filterMyWork(all, "all", "", { review });
      expect(shown).not.toContain(ghNone);
      expect(shown).not.toContain(ghNot);
      expect(shown).not.toContain(ghUnk);
      expect(shown).not.toContain(ghIssue);
    }
  });

  it("the Issues tab ignores the review pick", () => {
    expect(filterMyWork(all, "issues", "", { review: "requested" })).toEqual([
      ghIssue,
      glIssue,
    ]);
    expect(filterMyWork(all, "issues", "", { review: "reviewed" })).toEqual([
      ghIssue,
      glIssue,
    ]);
  });

  it("combines every axis", () => {
    expect(
      filterMyWork(all, "all", ` ${glReq.title} `, {
        sources: [GL],
        review: "requested",
      }),
    ).toEqual([glReq]);
    expect(
      filterMyWork(all, "all", ghReq.title, {
        sources: [GL],
        review: "requested",
      }),
    ).toEqual([]);
  });
});

describe("myWorkFacets", () => {
  const ghReq1 = pr("github", "github.com", "requested");
  const ghReq2 = pr("github", "github.com", "requested");
  const ghRev = pr("github", "github.com", "reviewed");
  const ghNot1 = pr("github", "github.com", "notRequested");
  const ghNot2 = pr("github", "github.com", "notRequested");
  const ghUnk = pr("github", "github.com", "unknown");
  const ghIssue = issue("github", "github.com");
  const glReq = pr("gitlab", "gitlab.com", "requested");
  const glUnk = pr("gitlab", "gitlab.com", "unknown");
  const glIssue = issue("gitlab", "gitlab.com");
  const bbIssue = issue("bitbucket", "bitbucket.org");
  const BB = "bitbucket:bitbucket.org";
  const all = [
    ghReq1,
    ghReq2,
    ghRev,
    ghNot1,
    ghNot2,
    ghUnk,
    ghIssue,
    glReq,
    glUnk,
    glIssue,
    bbIssue,
  ];

  it("with no picks counts everything", () => {
    expect(
      myWorkFacets(all, { tab: "all", sources: [], review: "any" }),
    ).toEqual({
      tabs: { all: 11, prs: 8, issues: 3 },
      sources: { [GH]: 7, [GL]: 3, [BB]: 1 },
      review: { requested: 3, reviewed: 1 },
      unreported: {},
    });
  });

  it("C1: tab counts follow the source pick", () => {
    const f = myWorkFacets(all, { tab: "all", sources: [GL], review: "any" });
    expect(f.tabs).toEqual({ all: 3, prs: 2, issues: 1 });
  });

  it("C1: All and Pull requests apply the review pick, Issues never does", () => {
    const f = myWorkFacets(all, {
      tab: "all",
      sources: [],
      review: "requested",
    });
    expect(f.tabs).toEqual({ all: 3, prs: 3, issues: 3 });
    const g = myWorkFacets(all, {
      tab: "prs",
      sources: [GH],
      review: "reviewed",
    });
    expect(g.tabs).toEqual({ all: 1, prs: 1, issues: 1 });
  });

  it("C1: every tab count equals the length of that tab's filtered list", () => {
    for (const sources of [[], [GH], [GL, BB]] as const) {
      for (const review of ["any", "requested", "reviewed"] as const) {
        const f = myWorkFacets(all, { tab: "all", sources, review });
        for (const t of ["all", "prs", "issues"] as const) {
          expect(f.tabs[t]).toBe(
            filterMyWork(all, t, "", { sources, review }).length,
          );
        }
      }
    }
  });

  it("C2: a chip counts its rows under the current tab and review pick, not the source pick", () => {
    const f = myWorkFacets(all, {
      tab: "prs",
      sources: [GH],
      review: "requested",
    });
    expect(f.sources).toEqual({ [GH]: 2, [GL]: 1, [BB]: 0 });
    const g = myWorkFacets(all, {
      tab: "issues",
      sources: [GH],
      review: "requested",
    });
    expect(g.sources).toEqual({ [GH]: 1, [GL]: 1, [BB]: 1 });
  });

  it("C2: an issues-only source counts 0 under a review pick", () => {
    const f = myWorkFacets(all, {
      tab: "all",
      sources: [],
      review: "reviewed",
    });
    expect(f.sources[BB]).toBe(0);
    expect(f.sources[GH]).toBe(1);
  });

  it("C3: review counts follow the tab and the source pick, not the review pick", () => {
    const any = myWorkFacets(all, { tab: "all", sources: [GH], review: "any" });
    const picked = myWorkFacets(all, {
      tab: "all",
      sources: [GH],
      review: "reviewed",
    });
    expect(any.review).toEqual({ requested: 2, reviewed: 1 });
    expect(picked.review).toEqual({ requested: 2, reviewed: 1 });
    expect(
      myWorkFacets(all, { tab: "all", sources: [GL], review: "any" }).review,
    ).toEqual({ requested: 1, reviewed: 0 });
  });

  it("C3: both review counts read 0 on the Issues tab", () => {
    expect(
      myWorkFacets(all, { tab: "issues", sources: [], review: "requested" })
        .review,
    ).toEqual({ requested: 0, reviewed: 0 });
  });

  it("tallies nothing unreported under Any", () => {
    expect(
      myWorkFacets(all, { tab: "all", sources: [], review: "any" }).unreported,
    ).toEqual({});
  });

  it("under To review tallies unknown only, per source", () => {
    expect(
      myWorkFacets(all, { tab: "all", sources: [], review: "requested" })
        .unreported,
    ).toEqual({ [GH]: 1, [GL]: 1 });
  });

  it("under Reviewed tallies unknown and notRequested, per source", () => {
    expect(
      myWorkFacets(all, { tab: "prs", sources: [], review: "reviewed" })
        .unreported,
    ).toEqual({ [GH]: 3, [GL]: 1 });
  });

  it("a source with only notRequested rows has no tally under To review", () => {
    const rows = [
      pr("github", "github.com", "notRequested"),
      pr("github", "github.com", "notRequested"),
      pr("gitlab", "gitlab.com", "requested"),
    ];
    expect(
      myWorkFacets(rows, { tab: "all", sources: [], review: "requested" })
        .unreported,
    ).toEqual({});
    expect(
      myWorkFacets(rows, { tab: "all", sources: [], review: "reviewed" })
        .unreported,
    ).toEqual({ [GH]: 2 });
  });

  it("an invalid wire value tallies as unknown under To review", () => {
    const rows = [malformed("approved"), malformed(undefined)];
    expect(
      myWorkFacets(rows, { tab: "all", sources: [], review: "requested" })
        .unreported,
    ).toEqual({ [GH]: 2 });
  });

  it("the tally follows the source pick and tallies nothing on Issues", () => {
    expect(
      myWorkFacets(all, { tab: "all", sources: [GL], review: "reviewed" })
        .unreported,
    ).toEqual({ [GL]: 1 });
    expect(
      myWorkFacets(all, { tab: "issues", sources: [], review: "reviewed" })
        .unreported,
    ).toEqual({});
  });

  it("counts nothing for no rows", () => {
    expect(
      myWorkFacets([], { tab: "all", sources: [GH], review: "requested" }),
    ).toEqual({
      tabs: { all: 0, prs: 0, issues: 0 },
      sources: {},
      review: { requested: 0, reviewed: 0 },
      unreported: {},
    });
  });
});

describe("a pending review state", () => {
  const waiting = pr("github", "github.com", "pending");
  const requested = pr("github", "github.com", "requested");
  const GH = myWorkSourceKey(waiting);

  it("is kept as pending, never read as unknown", () => {
    expect(reviewStateOf(waiting)).toBe("pending");
  });

  it("matches neither review pick", () => {
    expect(myWorkMatchesReview(waiting, "requested")).toBe(false);
    expect(myWorkMatchesReview(waiting, "reviewed")).toBe(false);
    expect(
      filterMyWork([waiting, requested], "all", "", { review: "reviewed" }),
    ).toEqual([]);
    expect(
      filterMyWork([waiting, requested], "all", "", { review: "requested" }),
    ).toEqual([requested]);
  });

  it("counts under neither pick and never in the unreported tally", () => {
    for (const review of ["requested", "reviewed"] as const) {
      const facets = myWorkFacets([waiting, requested], {
        tab: "all",
        sources: [],
        review,
      });
      expect(facets.review).toEqual({ requested: 1, reviewed: 0 });
      expect(facets.unreported).toEqual({});
      expect(facets.sources[GH]).toBe(review === "requested" ? 1 : 0);
    }
  });
});
