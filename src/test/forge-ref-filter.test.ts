import { describe, expect, it } from "vitest";
import {
  type RemoteLike,
  remoteMatchesQuery,
} from "@/features/conversations/useLocalRemoteFilter";
import { filterMyWork, myWorkRef } from "@/features/mywork/mywork-utils";
import type { ForgeProvider, MyWorkItem } from "@/lib/git/types";
import { prRef } from "@/lib/pulls/pr-state";

const remote = (number: number): RemoteLike => ({
  number,
  title: "Tidy the parser",
  author: { login: "ada" },
  labels: [{ name: "chore" }],
  state: "OPEN",
});

/** The PR list's visible numbers for `query`, its rows deriving their ref as
 *  PullRequestsPanel does. */
function prList(provider: ForgeProvider, query: string): number[] {
  return [remote(1), remote(12)]
    .filter((r) =>
      remoteMatchesQuery(r, query, (row) => prRef(provider, row.number)),
    )
    .map((r) => r.number);
}

describe("PR list filter matches the ref each row prints", () => {
  it("GitLab: !12 finds MR 12, as #12 and 12 still do", () => {
    expect(prList("gitlab", "!12")).toEqual([12]);
    expect(prList("gitlab", "#12")).toEqual([12]);
    expect(prList("gitlab", "12")).toEqual([12]);
  });

  it("GitLab: !1 is a substring match, as #1 is", () => {
    expect(prList("gitlab", "!1")).toEqual([1, 12]);
    expect(prList("gitlab", "#1")).toEqual([1, 12]);
  });

  it("GitHub: !12 matches no ref", () => {
    expect(prList("github", "!12")).toEqual([]);
    expect(prList("github", "#12")).toEqual([12]);
  });

  it("without a ref deriver only #N matches", () => {
    expect(remoteMatchesQuery(remote(12), "!12")).toBe(false);
    expect(remoteMatchesQuery(remote(12), "#12")).toBe(true);
    expect(remoteMatchesQuery(remote(12), "")).toBe(true);
  });
});

const item = (
  provider: ForgeProvider,
  isPullRequest: boolean,
  number = 12,
): MyWorkItem => ({
  number,
  title: "Tidy the parser",
  isPullRequest,
  isDraft: false,
  repoFullName: "o/r",
  repoOwner: "o",
  repoName: "r",
  host: `${provider}.com`,
  url: `https://${provider}.com/o/r/${isPullRequest ? "pr" : "issue"}/${number}`,
  updatedAt: "2026-11-01T00:00:00Z",
  provider,
  reviewState: "none",
});

describe("My work filter matches the ref each row prints", () => {
  const mr = item("gitlab", true);
  const glIssue = item("gitlab", false);
  const ghPr = item("github", true);
  const all = [mr, glIssue, ghPr];

  it("prints each item's own sigil", () => {
    expect(myWorkRef(mr)).toBe("!12");
    expect(myWorkRef(glIssue)).toBe("#12");
    expect(myWorkRef(ghPr)).toBe("#12");
  });

  it("!12 finds the GitLab MR alone", () => {
    expect(filterMyWork(all, "all", "!12")).toEqual([mr]);
    expect(filterMyWork([glIssue], "all", "!12")).toEqual([]);
  });

  it("#12 still finds every item, the GitLab issue and GitHub PR included", () => {
    expect(filterMyWork(all, "all", "#12")).toEqual(all);
  });
});
