import { describe, expect, it } from "vitest";
import {
  type CompareSide,
  compareLinkState,
} from "@/features/compare/compare-web-link";
import type { LinkRead } from "@/features/repository/web-link-state";
import type { WebRemote } from "@/lib/git/api";
import type { Branch } from "@/lib/git/types";

const answered = <T>(data: T): LinkRead<T> => ({
  data,
  failed: false,
  fetching: false,
});
const PENDING = { data: undefined, failed: false, fetching: true };
const FAILED = { data: undefined, failed: true, fetching: false };

const REMOTES: WebRemote[] = [
  { name: "origin", provider: "github", lookup: false },
  { name: "mirror", provider: "gitlab", lookup: false },
  { name: "backup", provider: null, lookup: false },
];

/** A local branch tracking `remote/name`. */
const row = (
  name: string,
  remote: string,
  upstreamName: string,
  over: Partial<Branch> = {},
) =>
  ({
    name,
    upstream: `${remote}/${upstreamName}`,
    upstreamGone: false,
    upstreamRemote: remote,
    upstreamRemoteRef: `refs/heads/${upstreamName}`,
    ...over,
  }) as Branch;

const pick = (
  remote: string,
  name: string,
  over: Partial<Extract<CompareSide, { kind: "remote" }>> = {},
): CompareSide => ({
  kind: "remote",
  remote,
  name,
  gone: null,
  remoteNames: answered([]),
  remoteBranches: answered([]),
  ...over,
});
const local = (name: string): CompareSide => ({ kind: "local", name });

const input = {
  present: true,
  provider: "github",
  remotes: answered(REMOTES),
  forge: { provider: "github", lensGate: true },
  current: "feat",
  picked: local("main"),
  branches: answered([
    row("feat", "origin", "feat"),
    row("main", "origin", "main"),
  ]),
} satisfies Parameters<typeof compareLinkState>[0];
const state = (over: Partial<Parameters<typeof compareLinkState>[0]>) =>
  compareLinkState({ ...input, ...over });
const withHead = (over: Partial<Branch>) => ({
  branches: answered([
    row("feat", "origin", "feat", over),
    row("main", "origin", "main"),
  ]),
});
const withBase = (over: Partial<Branch>) => ({
  branches: answered([
    row("feat", "origin", "feat"),
    row("main", "origin", "main", over),
  ]),
});
const live = (
  remote: string,
  provider: string,
  base: string,
  head: string,
) => ({
  kind: "live",
  provider,
  remote,
  target: { kind: "compare", base, head },
});

describe("compareLinkState", () => {
  it.each([
    ["a local pick", {}, live("origin", "github", "main", "feat")],
    [
      "a remote pick",
      { picked: pick("origin", "release/1") },
      live("origin", "github", "release/1", "feat"),
    ],
    [
      "a current branch under another name on the remote",
      withHead({ upstreamRemoteRef: "refs/heads/feature/y" }),
      live("origin", "github", "main", "feature/y"),
    ],
    [
      "a pick under another name on the remote",
      withBase({ upstreamRemoteRef: "refs/heads/trunk" }),
      live("origin", "github", "trunk", "feat"),
    ],
    [
      "both sides on a second remote",
      {
        picked: pick("mirror", "main"),
        ...withHead({ upstreamRemote: "mirror" }),
      },
      live("mirror", "gitlab", "main", "feat"),
    ],
  ])("opens %s", (_name, over, want) => {
    expect(state(over)).toEqual(want);
  });

  it.each([
    ["no pick", { picked: null }, "Pick a branch to compare against"],
    [
      "an unpublished current branch",
      withHead({ upstream: null }),
      "feat isn't published yet.",
    ],
    [
      "a current branch deleted on the remote",
      withHead({ upstreamGone: true }),
      "feat was deleted on the remote.",
    ],
    [
      "a current branch tracking a local one",
      withHead({ upstreamRemote: "." }),
      "feat has no remote branch.",
    ],
    [
      "a current branch whose tracking read failed",
      withHead({ upstreamRemote: null }),
      "Couldn't check feat.",
    ],
    [
      "a current branch the list doesn't hold",
      { branches: answered([row("main", "origin", "main")]) },
      "Couldn't check feat.",
    ],
    [
      "a branch list being re-read",
      {
        branches: {
          ...withHead({ upstream: null }).branches,
          fetching: true,
        },
      },
      "Checking the remotes…",
    ],
    ["a branch list that failed", { branches: FAILED }, "Couldn't check feat."],
    [
      "an unpublished pick",
      withBase({ upstream: null }),
      "main isn't published yet.",
    ],
    [
      "a pick deleted on the remote",
      withBase({ upstreamGone: true }),
      "main was deleted on the remote.",
    ],
    [
      "a pick tracking a local branch",
      withBase({ upstreamRemote: "." }),
      "main has no remote branch.",
    ],
    [
      "a pick whose tracking read failed",
      withBase({ upstreamRemote: null }),
      "Couldn't check main.",
    ],
    [
      "sides on two remotes",
      { picked: pick("mirror", "main") },
      "feat and mirror/main are on different remotes.",
    ],
    [
      "the current branch's own remote copy",
      { picked: pick("origin", "feat") },
      "Both sides are the same branch on origin.",
    ],
    [
      "a local pick tracking the same remote branch",
      withBase({ upstreamRemoteRef: "refs/heads/feat" }),
      "Both sides are the same branch on origin.",
    ],
    [
      "a pick deleted by its own fetch",
      { picked: pick("origin", "old", { gone: "pruned" }) },
      "origin/old was deleted on origin.",
    ],
    [
      "a pick whose remote is gone",
      { picked: pick("away", "old", { gone: "remote-gone" }) },
      "away is no longer a remote.",
    ],
    [
      "a remote pick before the remotes list",
      {
        picked: pick("a", "b/main", { remoteNames: PENDING, gone: "missing" }),
      },
      "Checking the remotes…",
    ],
    [
      "a remote pick over a failed remotes list",
      { picked: pick("a", "b/main", { remoteNames: FAILED }) },
      "Couldn't check the remotes.",
    ],
    [
      "a remote pick before its list",
      { picked: pick("origin", "x", { remoteBranches: PENDING }) },
      "Checking the remotes…",
    ],
    [
      "a remote pick over a failed list",
      { picked: pick("origin", "x", { remoteBranches: FAILED }) },
      "Couldn't check origin/x.",
    ],
    ["pending web remotes", { remotes: PENDING }, "Checking the remotes…"],
    ["failed web remotes", { remotes: FAILED }, "Couldn't check the remotes."],
    [
      "a remote with no page",
      {
        picked: pick("backup", "main"),
        ...withHead({ upstreamRemote: "backup" }),
      },
      "backup has no web page GitDesktop can open.",
    ],
  ])("holds on %s", (_name, over, reason) => {
    expect(state(over)).toEqual({ kind: "held", provider: "github", reason });
  });

  it("is absent where the repository has no page", () => {
    expect(state({ present: false })).toEqual({ kind: "absent" });
  });
});
