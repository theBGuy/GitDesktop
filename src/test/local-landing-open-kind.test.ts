import { describe, expect, it } from "vitest";
import type { RepoOrigin } from "@/lib/git/types";
import { type LocalMatch, openableMatches } from "@/lib/local-landing/match";
import {
  CANNOT_LAND_REASON,
  isCannotLand,
  type OpenKind,
  openKind,
} from "@/lib/local-landing/open-kind";
import type { RecentRepo } from "@/lib/settings/api";

const row = (path: string, extra: Partial<RecentRepo> = {}): RecentRepo => ({
  path,
  name: path.split("/").at(-1) ?? path,
  lastOpenedAt: "2026-01-01T00:00:00Z",
  host: "github.com",
  ...extra,
});

const ORIGIN: LocalMatch = { recent: row("C:/parent"), side: "origin" };
const FORK: LocalMatch = {
  recent: row("C:/fork", { isFork: true, forkParent: "git/git-scm.com" }),
  side: "upstream",
};
const FORK2: LocalMatch = {
  recent: row("C:/fork2", { isFork: true, forkParent: "git/git-scm.com" }),
  side: "upstream",
};

const MATCH: RepoOrigin = {
  host: "GitHub.com",
  authority: "github.com",
  path: "Git/Git-SCM.com",
  provider: "github",
};
const EVIDENCE = {
  "answered-match": MATCH,
  "answered-empty": { host: "", authority: "", path: "", provider: "github" },
  "answered-elsewhere": { ...MATCH, path: "someone/else" },
  "answered-other-host": {
    ...MATCH,
    host: "ghe.example.com",
    authority: "ghe.example.com",
  },
  "answered-other-port": { ...MATCH, authority: "github.com:8443" },
  none: undefined,
} satisfies Record<string, RepoOrigin | undefined>;
type Evidence = keyof typeof EVIDENCE;

const target = (provider: "github" | "gitlab", isPullRequest: boolean) => ({
  provider,
  host: provider === "github" ? "github.com" : "gitlab.com",
  authority: provider === "github" ? "github.com" : "gitlab.com",
  repoFullName: "git/git-scm.com",
  isPullRequest,
});

/** Every fork clone answers the same evidence. */
const kindOf = (
  provider: "github" | "gitlab",
  isPullRequest: boolean,
  matches: LocalMatch[],
  evidence: Evidence,
) =>
  openKind(target(provider, isPullRequest), matches, () => EVIDENCE[evidence]);

/** What a fork-only match answers on GitHub, per evidence. */
const FORK_ONLY_GITHUB: Record<Evidence, OpenKind> = {
  "answered-match": "local",
  "answered-empty": "missing-upstream",
  "answered-elsewhere": "upstream-elsewhere",
  "answered-other-host": "upstream-elsewhere",
  "answered-other-port": "upstream-elsewhere",
  none: "local",
};

const EVIDENCES = Object.keys(EVIDENCE) as Evidence[];
const CASES = (["github", "gitlab"] as const).flatMap((provider) =>
  [true, false].flatMap((isPr) =>
    EVIDENCES.map((evidence) => [provider, isPr, evidence] as const),
  ),
);

describe("openKind: the truth table", () => {
  it.each(CASES)("%s, PR %s, evidence %s", (provider, isPr, evidence) => {
    expect(kindOf(provider, isPr, [], evidence)).toBe(
      isPr ? "clone" : "browser",
    );
    expect(kindOf(provider, isPr, [ORIGIN], evidence)).toBe("local");
    expect(kindOf(provider, isPr, [ORIGIN, FORK], evidence)).toBe("local");
    expect(kindOf(provider, isPr, [FORK], evidence)).toBe(
      provider === "github" ? FORK_ONLY_GITHUB[evidence] : "fork-unsupported",
    );
  });

  it("two fork clones: any that may land makes it local, all missing is missing", () => {
    const by =
      (answers: Record<string, RepoOrigin | undefined>) => (path: string) =>
        answers[path];
    const gh = target("github", true);
    const empty = EVIDENCE["answered-empty"];
    const elsewhere = EVIDENCE["answered-elsewhere"];
    const cases: [Record<string, RepoOrigin | undefined>, OpenKind][] = [
      [{ "C:/fork": empty, "C:/fork2": MATCH }, "local"],
      [{ "C:/fork": empty, "C:/fork2": undefined }, "local"],
      [{ "C:/fork": empty, "C:/fork2": empty }, "missing-upstream"],
      [{ "C:/fork": empty, "C:/fork2": elsewhere }, "upstream-elsewhere"],
    ];
    for (const [answers, kind] of cases) {
      expect(openKind(gh, [FORK, FORK2], by(answers))).toBe(kind);
    }
  });

  it("an unknown target authority claims no other instance", () => {
    const gh = { ...target("github", true), authority: null };
    const other = EVIDENCE["answered-other-port"];
    expect(openKind(gh, [FORK], () => other)).toBe("local");
  });

  it("names each cannot-land reason once, and only those kinds", () => {
    expect(CANNOT_LAND_REASON).toEqual({
      "missing-upstream": "add an upstream remote to open it here",
      "upstream-elsewhere":
        "your fork clone's upstream remote points at another repository",
      "fork-unsupported":
        "a fork clone can open its parent's items only on GitHub",
    });
    const kinds: OpenKind[] = [
      "local",
      "clone",
      "browser",
      "missing-upstream",
      "upstream-elsewhere",
      "fork-unsupported",
    ];
    expect(kinds.filter(isCannotLand)).toEqual([
      "missing-upstream",
      "upstream-elsewhere",
      "fork-unsupported",
    ]);
  });
});

describe("a GitLab subgroup's fork clone", () => {
  const sub = {
    provider: "gitlab" as const,
    host: "gitlab.com",
    authority: "gitlab.com",
    repoOwner: "sub",
    repoName: "app",
    repoFullName: "group/sub/app",
    isPullRequest: true,
  };
  const forkOf = (forkParent: string) =>
    row("C:/fork", {
      provider: "gitlab",
      host: "gitlab.com",
      isFork: true,
      forkParent,
    });

  it("matches the subgroup project and says GitLab can't land it", () => {
    const matches = openableMatches(sub, [forkOf("group/sub/app")]);
    expect(matches.map((m) => m.side)).toEqual(["upstream"]);
    expect(openKind(sub, matches, () => undefined)).toBe("fork-unsupported");
  });

  it("never matches a top-level project of the same owner and name", () => {
    const top = { ...sub, repoFullName: "sub/app" };
    expect(openableMatches(sub, [forkOf("sub/app")])).toEqual([]);
    expect(openableMatches(top, [forkOf("group/sub/app")])).toEqual([]);
  });
});
