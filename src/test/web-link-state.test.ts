import { describe, expect, it } from "vitest";
import {
  branchLinkState,
  commitLinkState,
  type ForgeFacts,
  LINK_HOLD_WORDS,
  type LinkRead,
  linkProvider,
} from "@/features/repository/web-link-state";
import type { WebRemote } from "@/lib/git/api";

const SHA = "abcdef0123".repeat(4);

const answered = <T>(data: T): LinkRead<T> => ({
  data,
  failed: false,
  fetching: false,
});
const PENDING = { data: undefined, failed: false, fetching: true };
const FAILED = { data: undefined, failed: true, fetching: false };

const remote = (
  name: string,
  provider: WebRemote["provider"],
  lookup = false,
): WebRemote => ({ name, provider, lookup });
const ORIGIN = remote("origin", "github");
const MIRROR = remote("mirror", "gitlab");
const BARE = remote("backup", null);
/** GitHub Enterprise or an SSH alias: only `gh` can name the address. */
const ORIGIN_GH = remote("origin", null, true);
const UPSTREAM_GH = remote("upstream", null, true);
/** An `upstream` on another host than origin: the backend refuses the lookup. */
const UPSTREAM_CROSS_HOST = remote("upstream", null);

const GITHUB: ForgeFacts = { provider: "github", lensGate: true };
const GITHUB_NO_GATE: ForgeFacts = { provider: "github", lensGate: false };
const NO_HOST: ForgeFacts = { provider: null, lensGate: false };

describe("linkProvider", () => {
  it.each([
    ["a provider its URL names", ORIGIN, null, false, "github"],
    ["origin through gh", ORIGIN_GH, "github", false, "github"],
    ["origin under no provider", ORIGIN_GH, null, false, null],
    ["origin before the forge answers", ORIGIN_GH, undefined, false, null],
    ["origin on another provider", ORIGIN_GH, "gitlab", false, null],
    ["upstream behind the lens gate", UPSTREAM_GH, "github", true, "github"],
    ["upstream without the gate", UPSTREAM_GH, "github", false, null],
    ["upstream on another host", UPSTREAM_CROSS_HOST, "github", true, null],
    ["a remote nothing can address", BARE, "github", true, null],
  ] as const)("%s", (_name, r, forge, gate, want) => {
    expect(linkProvider(r, forge, gate)).toBe(want);
  });
});

describe("commitLinkState", () => {
  const base = {
    present: true,
    provider: "github",
    sha: SHA,
    holders: answered(["origin"]),
    remotes: answered([ORIGIN, MIRROR, BARE]),
    forge: GITHUB,
    upstreamRemote: null,
  } satisfies Parameters<typeof commitLinkState>[0];
  const state = (over: Partial<Parameters<typeof commitLinkState>[0]>) =>
    commitLinkState({ ...base, ...over });
  const live = (name: string, provider: string) => ({
    kind: "live",
    provider,
    remote: name,
    target: { kind: "commit", sha: SHA },
  });
  const held = (hold: string, name?: string) => ({
    kind: "held",
    provider: "github",
    hold,
    remote: name,
  });

  it("is absent where the repository menu shows no View on item", () => {
    expect(state({ present: false })).toEqual({ kind: "absent" });
  });

  it.each([
    ["the commit's read is pending", { holders: PENDING }, "checking"],
    ["the remotes read is pending", { remotes: PENDING }, "checking"],
    ["the commit's read failed", { holders: FAILED }, "check-failed"],
    ["the remotes read failed", { remotes: FAILED }, "check-failed"],
    ["no remote holds it", { holders: answered([]) }, "not-on-remotes"],
    [
      "an old empty answer is being re-read",
      { holders: { ...answered([]), fetching: true } },
      "checking",
    ],
    [
      "an old empty answer's re-read failed",
      { holders: { ...answered([]), failed: true } },
      "check-failed",
    ],
    [
      "no remote holds it and the remotes read is pending",
      { holders: answered([]), remotes: PENDING },
      "checking",
    ],
  ] as const)("%s", (_name, over, hold) => {
    expect(state(over)).toEqual(held(hold));
  });

  it("stays live through a re-read of a loaded answer", () => {
    expect(
      state({ holders: { ...answered(["origin"]), fetching: true } }),
    ).toEqual(live("origin", "github"));
  });

  it.each([
    ["head's upstream remote first", "mirror", live("mirror", "gitlab")],
    ["then origin", null, live("origin", "github")],
    ["origin when head's holds no copy", "gone", live("origin", "github")],
    [
      "origin past a head remote with no page",
      "backup",
      live("origin", "github"),
    ],
  ])("picks %s", (_name, upstreamRemote, want) => {
    expect(
      state({
        holders: answered(["backup", "mirror", "origin"]),
        upstreamRemote,
      }),
    ).toEqual(want);
  });

  it("falls to the first other holder with a page", () => {
    expect(state({ holders: answered(["backup", "mirror"]) })).toEqual(
      live("mirror", "gitlab"),
    );
  });

  it("names the first holder when none has a page", () => {
    expect(state({ holders: answered(["backup"]) })).toEqual(
      held("no-web-page", "backup"),
    );
  });

  it("claims no page only from a finished remotes read", () => {
    const holders = answered(["backup"]);
    expect(
      state({ holders, remotes: { ...base.remotes, fetching: true } }),
    ).toMatchObject({ hold: "checking" });
    expect(
      state({ holders, remotes: { ...base.remotes, failed: true } }),
    ).toMatchObject({ hold: "check-failed" });
  });

  it.each([
    ["forge pending", "pending", held("checking")],
    ["forge failed", "failed", held("check-failed")],
    ["forge names no host", NO_HOST, held("no-web-page", "origin")],
    ["forge says GitHub", GITHUB_NO_GATE, live("origin", "github")],
  ] as const)("an origin only gh can address: %s", (_name, forge, want) => {
    expect(state({ remotes: answered([ORIGIN_GH]), forge })).toEqual(want);
  });

  it.each([
    ["with the lens gate", UPSTREAM_GH, GITHUB, live("upstream", "github")],
    [
      "without the lens gate",
      UPSTREAM_GH,
      GITHUB_NO_GATE,
      held("no-web-page", "upstream"),
    ],
    [
      "on another host",
      UPSTREAM_CROSS_HOST,
      GITHUB,
      held("no-web-page", "upstream"),
    ],
  ] as const)("a commit only upstream holds, %s", (_name, r, forge, want) => {
    expect(
      state({
        holders: answered(["upstream"]),
        remotes: answered([ORIGIN, r]),
        forge,
      }),
    ).toEqual(want);
  });
});

describe("branchLinkState", () => {
  const input = {
    present: true,
    provider: "github",
    remotes: answered([ORIGIN, MIRROR, BARE]),
    forge: GITHUB,
  } as const;
  const local = (over: object = {}) =>
    ({
      kind: "local",
      branch: {
        upstream: "origin/feature/x",
        upstreamGone: false,
        upstreamRemote: "origin",
        upstreamRemoteRef: "refs/heads/feature/x",
        ...over,
      },
      list: answered([]),
    }) as const;
  const live = (name: string, provider: string, branch: string) => ({
    kind: "live",
    provider,
    remote: name,
    target: { kind: "branch", name: branch },
  });

  it.each([
    ["its upstream", {}, live("origin", "github", "feature/x")],
    [
      "an upstream under another name",
      { upstreamRemoteRef: "refs/heads/other" },
      live("origin", "github", "other"),
    ],
    [
      "an upstream on a second remote",
      { upstreamRemote: "mirror" },
      live("mirror", "gitlab", "feature/x"),
    ],
  ])("a local row opens %s", (_name, over, want) => {
    expect(branchLinkState({ ...input, row: local(over) })).toEqual(want);
  });

  it.each([
    ["never published", { upstream: null }, "not-published"],
    ["gone upstream", { upstreamGone: true }, "deleted-on-remote"],
    ["a local upstream", { upstreamRemote: "." }, "no-remote-branch"],
    [
      "an upstream that is no branch",
      { upstreamRemoteRef: "refs/pull/7/head" },
      "no-remote-branch",
    ],
    [
      "a tracking read that failed",
      { upstreamRemote: null, upstreamRemoteRef: null },
      "check-failed",
    ],
    ["a remote with no page", { upstreamRemote: "backup" }, "no-web-page"],
  ])("a local row holds on %s", (_name, over, hold) => {
    expect(branchLinkState({ ...input, row: local(over) })).toMatchObject({
      kind: "held",
      provider: "github",
      hold,
    });
  });

  it.each([
    ["never published", { upstream: null }],
    ["gone upstream", { upstreamGone: true }],
    ["a local upstream", { upstreamRemote: "." }],
    ["a tracking read that failed", { upstreamRemote: null }],
  ])("%s waits for the branch list's own answer", (_name, over) => {
    const state = (list: LinkRead<unknown>) =>
      branchLinkState({ ...input, row: { ...local(over), list } });
    expect(state({ data: [], failed: false, fetching: true })).toMatchObject({
      hold: "checking",
    });
    expect(state({ data: [], failed: true, fetching: false })).toMatchObject({
      hold: "check-failed",
    });
  });

  it("a branch the list doesn't hold says it couldn't check", () => {
    const row = { ...local(), branch: undefined };
    expect(branchLinkState({ ...input, row })).toMatchObject({
      hold: "check-failed",
    });
    expect(
      branchLinkState({ ...input, row: { ...row, list: PENDING } }),
    ).toMatchObject({ hold: "checking" });
  });

  it("a remote-only row opens its own remote", () => {
    const row = {
      kind: "remote",
      branch: { remote: "mirror", name: "feature/y" },
    } as const;
    expect(branchLinkState({ ...input, row })).toEqual(
      live("mirror", "gitlab", "feature/y"),
    );
    expect(branchLinkState({ ...input, row, remotes: PENDING })).toMatchObject({
      hold: "checking",
    });
    expect(branchLinkState({ ...input, row, remotes: FAILED })).toMatchObject({
      hold: "check-failed",
    });
    expect(branchLinkState({ ...input, row, present: false })).toEqual({
      kind: "absent",
    });
  });
});

it("words each hold", () => {
  expect(
    Object.fromEntries(
      Object.entries(LINK_HOLD_WORDS).map(([hold, words]) => [
        hold,
        words("backup"),
      ]),
    ),
  ).toEqual({
    checking: "checking…",
    "check-failed": "couldn't check the remotes",
    "not-on-remotes": "not on your remotes",
    "not-published": "not published",
    "deleted-on-remote": "deleted on the remote",
    "no-remote-branch": "no remote branch",
    "no-web-page": "no web page for backup",
  });
});
