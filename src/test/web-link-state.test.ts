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

const forgeOf = (provider: "github" | null, lensGate: boolean) =>
  ({ provider, lensGate, waits: null }) satisfies ForgeFacts;
const GITHUB = forgeOf("github", true);
const GITHUB_NO_GATE = forgeOf("github", false);
const NO_HOST = forgeOf(null, false);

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
    upstreamRemote: answered(null),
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
      "no remote holds it, whatever the remotes read does",
      { holders: answered([]), remotes: PENDING },
      "not-on-remotes",
    ],
    [
      "no remote holds it, over a failed remotes read",
      { holders: answered([]), remotes: FAILED },
      "not-on-remotes",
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
        upstreamRemote: answered(upstreamRemote),
      }),
    ).toEqual(want);
  });

  it.each([
    ["one holder never waits for the status", ["origin"], PENDING, "origin"],
    ["one holder opens over a failed status", ["origin"], FAILED, "origin"],
    [
      "several wait for one that is unread",
      ["mirror", "origin"],
      PENDING,
      null,
    ],
    [
      "several rank none over a failed one",
      ["mirror", "origin"],
      FAILED,
      "origin",
    ],
    [
      "an answer from before a failure still ranks",
      ["origin", "mirror"],
      { ...answered("mirror"), failed: true },
      "mirror",
    ],
    [
      "an answered status decides through its re-read",
      ["mirror", "origin"],
      { ...answered("mirror"), fetching: true },
      "mirror",
    ],
  ])("the head's upstream: %s", (_name, holders, upstreamRemote, opens) => {
    expect(state({ holders: answered(holders), upstreamRemote })).toMatchObject(
      opens === null ? { hold: "checking" } : { kind: "live", remote: opens },
    );
  });

  it("falls to the first other holder with a page", () => {
    expect(state({ holders: answered(["backup", "mirror"]) })).toEqual(
      live("mirror", "gitlab"),
    );
  });

  it("names the first holder when none has a page", () => {
    const remotes = answered([BARE, remote("attic", null)]);
    for (const names of [
      ["backup", "attic"],
      ["attic", "backup"],
    ])
      expect(state({ holders: answered(names), remotes })).toEqual(
        held("no-web-page", names[0]),
      );
  });

  it("stays on origin past a remote with no page through the list's re-reads", () => {
    const over = {
      holders: answered(["backup", "origin"]),
      upstreamRemote: answered("backup"),
    };
    const list = base.remotes;
    for (const remotes of [
      list,
      { ...list, fetching: true },
      { ...list, failed: true },
      { ...list, failed: true, fetching: true },
      list,
    ])
      expect(state({ ...over, remotes })).toEqual(live("origin", "github"));
  });

  it("stays on origin past an upstream gh can't open while the forge is re-read", () => {
    const over = {
      holders: answered(["origin", "upstream"]),
      upstreamRemote: answered("upstream"),
      remotes: answered([ORIGIN, UPSTREAM_GH]),
    };
    for (const waits of [null, "checking", "check-failed"] as const)
      expect(state({ ...over, forge: { ...GITHUB_NO_GATE, waits } })).toEqual(
        live("origin", "github"),
      );
  });

  it("an earlier holder the cached answers can't speak for holds the item", () => {
    const over = {
      holders: answered(["mirror", "origin"]),
      upstreamRemote: answered("mirror"),
    };
    const unlisted = answered([ORIGIN]);
    expect(state({ ...over, remotes: unlisted })).toEqual(
      live("origin", "github"),
    );
    expect(
      state({ ...over, remotes: { ...unlisted, fetching: true } }),
    ).toEqual(held("checking"));
    expect(state({ ...over, remotes: { ...unlisted, failed: true } })).toEqual(
      held("check-failed"),
    );
    const lookup = {
      holders: answered(["origin", "upstream"]),
      upstreamRemote: answered("upstream"),
      remotes: answered([ORIGIN, UPSTREAM_GH]),
    };
    expect(state({ ...lookup, forge: "pending" })).toEqual(held("checking"));
    expect(state({ ...lookup, forge: "failed" })).toEqual(held("check-failed"));
  });

  it("a no that needed the forge status waits for it, and no other answer does", () => {
    const busy = { ...GITHUB_NO_GATE, waits: "checking" } as const;
    const stale = { ...GITHUB_NO_GATE, waits: "check-failed" } as const;
    const upstream = {
      holders: answered(["upstream"]),
      remotes: answered([ORIGIN_GH, UPSTREAM_GH]),
    };
    expect(state({ ...upstream, forge: busy })).toEqual(held("checking"));
    expect(state({ ...upstream, forge: stale })).toEqual(held("check-failed"));
    for (const forge of [busy, stale]) {
      // A cached yes, a provider the URL names, and a remote gh is never asked for.
      expect(state({ remotes: upstream.remotes, forge })).toEqual(
        live("origin", "github"),
      );
      expect(state({ holders: answered(["mirror"]), forge })).toEqual(
        live("mirror", "gitlab"),
      );
      expect(state({ holders: answered(["backup"]), forge })).toEqual(
        held("no-web-page", "backup"),
      );
    }
  });

  it("one read still going outranks one that failed", () => {
    expect(
      state({
        holders: { ...answered(["backup"]), failed: true },
        remotes: { ...base.remotes, fetching: true },
      }),
    ).toEqual(held("checking"));
  });

  it("a running read outranks an earlier holder's failed check", () => {
    const over = {
      holders: answered(["upstream", "mirror"]),
      remotes: answered([UPSTREAM_GH, MIRROR]),
      upstreamRemote: answered("upstream"),
      forge: "failed",
    } as const;
    expect(state(over)).toEqual(held("check-failed"));
    for (const running of [
      { holders: { ...over.holders, fetching: true } },
      { remotes: { ...over.remotes, fetching: true } },
    ])
      expect(state({ ...over, ...running })).toEqual(held("checking"));
    // The same with no remotes list at all.
    expect(state({ remotes: FAILED })).toEqual(held("check-failed"));
    expect(
      state({ remotes: FAILED, holders: { ...base.holders, fetching: true } }),
    ).toEqual(held("checking"));
  });

  it("claims no page only from a finished holders read", () => {
    const holders = answered(["backup"]);
    expect(state({ holders: { ...holders, fetching: true } })).toEqual(
      held("checking"),
    );
    expect(state({ holders: { ...holders, failed: true } })).toEqual(
      held("check-failed"),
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
      unborn: false,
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
    ["a remote with no page", { upstreamRemote: "backup" }],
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

  it("a no that needed the forge status waits for it", () => {
    const row = local({ upstreamRemote: "upstream" });
    const remotes = answered([ORIGIN, UPSTREAM_GH]);
    const hold = (waits: "checking" | "check-failed" | null) =>
      branchLinkState({
        ...input,
        remotes,
        row,
        forge: { ...GITHUB_NO_GATE, waits },
      });
    expect(hold(null)).toMatchObject({ hold: "no-web-page" });
    expect(hold("checking")).toMatchObject({ hold: "checking" });
    expect(hold("check-failed")).toMatchObject({ hold: "check-failed" });
  });

  it("a running read outranks a failed forge status", () => {
    const on = (remotes: LinkRead<WebRemote[]>) =>
      branchLinkState({ ...input, remotes, forge: "failed", row: local() });
    const remotes = answered([ORIGIN_GH]);
    expect(on(remotes)).toMatchObject({ hold: "check-failed" });
    expect(on({ ...remotes, fetching: true })).toMatchObject({
      hold: "checking",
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

  it("an unborn branch, which no list holds, isn't published", () => {
    const row = { ...local(), branch: undefined, unborn: true };
    const hold = (list: LinkRead<unknown>) =>
      branchLinkState({ ...input, row: { ...row, list } });
    expect(hold(answered([]))).toMatchObject({ hold: "not-published" });
    expect(hold({ ...answered([]), fetching: true })).toMatchObject({
      hold: "checking",
    });
    expect(hold(FAILED)).toMatchObject({ hold: "check-failed" });
  });

  it("a live row stays live through a re-read of either list", () => {
    const again = { ...input.remotes, fetching: true };
    const row = { ...local(), list: { ...answered([]), fetching: true } };
    expect(branchLinkState({ ...input, remotes: again, row })).toEqual(
      live("origin", "github", "feature/x"),
    );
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
