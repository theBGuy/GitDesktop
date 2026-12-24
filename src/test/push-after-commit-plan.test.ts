import { describe, expect, it } from "vitest";
import {
  attemptsPush,
  headMovedClause,
  type PushPlanInput,
  type PushSkip,
  pushAfterCommitPlan,
  pushMayHaveLanded,
  pushSkipClause,
  pushSkipReason,
} from "@/features/commit/push-after-commit";
import {
  barePushTarget,
  deriveSyncControls,
  type SyncHead,
} from "@/features/repository/sync-controls-state";

const head = (over: Partial<SyncHead> = {}): SyncHead => ({
  name: "feat",
  detached: false,
  oid: "a".repeat(40),
  upstream: "origin/feat",
  ahead: 0,
  behind: 0,
  upstreamGone: false,
  upstreamRemote: "origin",
  upstreamBranch: "feat",
  pushNameMismatch: false,
  upstreamIsRemoteDefault: false,
  pushRemote: "origin",
  pushBranch: "feat",
  ...over,
});

const NO_UPSTREAM: Partial<SyncHead> = {
  upstream: null,
  upstreamRemote: null,
  upstreamBranch: null,
  pushRemote: null,
  pushBranch: null,
};

const input = (over: Partial<PushPlanInput> = {}): PushPlanInput => ({
  head: head(),
  statusFailed: false,
  remotes: ["origin"],
  remotesFailed: false,
  keptLocal: false,
  localUpstream: false,
  amending: false,
  offline: false,
  pushing: null,
  publishing: false,
  ...over,
});

const PUSH = {
  kind: "push",
  remote: "origin",
  branch: "feat",
  target: "origin/feat",
};

describe("the plan pushes", () => {
  it.each<[string, Partial<PushPlanInput>, object]>([
    ["a level branch", {}, PUSH],
    ["a branch that is ahead", { head: head({ ahead: 3 }) }, PUSH],
    [
      "to an upstream of another name that a bare push follows",
      { head: head({ upstreamBranch: "topic", pushBranch: "topic" }) },
      { ...PUSH, branch: "topic", target: "origin/topic" },
    ],
    [
      "to another remote, as long as origin exists",
      {
        head: head({ upstreamRemote: "fork", pushRemote: "fork" }),
        remotes: ["origin", "fork"],
      },
      { ...PUSH, remote: "fork", target: "fork/feat" },
    ],
  ])("%s", (_name, over, plan) => {
    expect(pushAfterCommitPlan(input(over))).toEqual(plan);
  });
});

/** One row per shape: what it is, the menu's words, the report's, and whether
 *  the push is still attempted once the commit lands. */
const SKIPS: {
  name: string;
  over: Partial<PushPlanInput>;
  why: PushSkip;
  menu: string;
  clause?: string;
  attempted?: true;
  target?: string;
}[] = [
  {
    name: "amending",
    over: { amending: true },
    why: "amend",
    menu: "not for an amend",
  },
  {
    name: "an agent session's branch",
    over: { head: head({ name: "GD/Session/x" }) },
    why: "session",
    menu: "an agent session's branch is never pushed",
  },
  {
    name: "kept local",
    over: { keptLocal: true },
    why: "keptLocal",
    menu: "this branch is kept local",
  },
  {
    name: "status unread",
    over: { head: undefined },
    why: "reading",
    menu: "still reading the branch",
    attempted: true,
  },
  {
    name: "status failed",
    over: { head: undefined, statusFailed: true },
    why: "unread",
    menu: "couldn't read the branch",
    attempted: true,
  },
  {
    name: "remotes unread",
    over: { remotes: undefined },
    why: "reading",
    menu: "still reading the branch",
    attempted: true,
  },
  {
    name: "remotes failed",
    over: { remotes: undefined, remotesFailed: true },
    why: "unread",
    menu: "couldn't read the branch",
    attempted: true,
  },
  {
    name: "no origin",
    over: { remotes: ["fork"] },
    why: "noOrigin",
    menu: "this repository has no origin remote",
  },
  {
    name: "detached",
    over: { head: head({ ...NO_UPSTREAM, name: null, detached: true }) },
    why: "detached",
    menu: "HEAD is detached",
    clause: "HEAD is detached now",
  },
  {
    name: "no upstream",
    over: { head: head(NO_UPSTREAM) },
    why: "unpublished",
    menu: "this branch isn't published",
  },
  {
    name: "an upstream deleted on the remote",
    over: { head: head({ upstreamGone: true }) },
    why: "unpublished",
    menu: "this branch isn't published",
  },
  {
    name: "no commits yet",
    over: { head: head({ oid: null }) },
    why: "unpublished",
    menu: "this branch isn't published",
  },
  {
    name: "an upstream git won't push to by name",
    over: { head: head({ upstreamBranch: "topic", pushNameMismatch: true }) },
    why: "otherName",
    menu: "the upstream has another name",
  },
  {
    name: "behind",
    over: { head: head({ behind: 1 }) },
    why: "behind",
    menu: "pull first",
  },
  {
    name: "diverged",
    over: { head: head({ ahead: 1, behind: 1 }) },
    why: "behind",
    menu: "pull first",
  },
  {
    name: "a local upstream, by the branch list",
    over: {
      head: head({ ...NO_UPSTREAM, upstream: "main" }),
      localUpstream: true,
    },
    why: "localUpstream",
    menu: "the upstream is a local branch",
  },
  {
    name: "a local upstream, by the status",
    over: {
      head: head({ ...NO_UPSTREAM, upstream: "main", upstreamRemote: "." }),
    },
    why: "localUpstream",
    menu: "the upstream is a local branch",
  },
  {
    name: "an upstream whose remote couldn't be read",
    over: { head: head({ ...NO_UPSTREAM, upstream: "origin/feat" }) },
    why: "unread",
    menu: "couldn't read the branch",
    attempted: true,
  },
  {
    name: "a push routed to another remote",
    over: { head: head({ pushRemote: "fork" }) },
    why: "elsewhere",
    menu: "Push sends it to fork/feat",
  },
  {
    name: "an unresolved destination",
    over: { head: head({ pushRemote: null, pushBranch: null }) },
    why: "unresolved",
    menu: "couldn't tell where Push would send it",
  },
  {
    name: "offline",
    over: { offline: true },
    why: "offline",
    menu: "you're offline",
    attempted: true,
    target: "origin/feat",
  },
  {
    name: "a push running",
    over: { pushing: { paused: false } },
    why: "pushing",
    menu: "a push is running",
    clause: "another push is running",
    attempted: true,
    target: "origin/feat",
  },
  {
    name: "a push waiting for the connection",
    over: { pushing: { paused: true } },
    why: "pushing",
    menu: "a push is waiting for the connection",
    clause: "another push is running",
    attempted: true,
    target: "origin/feat",
  },
  {
    name: "a publish running",
    over: { publishing: true },
    why: "publishing",
    menu: "a publish is running",
    attempted: true,
    target: "origin/feat",
  },
];

describe("the plan skips", () => {
  it.each(SKIPS)("$name", (row) => {
    const plan = pushAfterCommitPlan(input(row.over));
    expect(plan).toMatchObject({
      kind: "skip",
      why: row.why,
      target: row.target ?? null,
    });
    expect(pushSkipReason(plan)).toBe(row.menu);
    expect(pushSkipClause(plan)).toBe(row.clause ?? row.menu);
    expect(attemptsPush(plan)).toBe(row.attempted ?? false);
  });

  it("names a branch's own shape before a hold that will pass", () => {
    const passing = {
      offline: true,
      pushing: { paused: false },
      publishing: true,
    };
    for (const row of SKIPS.filter((r) => r.attempted === undefined))
      expect(
        pushAfterCommitPlan(input({ ...row.over, ...passing })),
        row.name,
      ).toMatchObject({ why: row.why });
  });
});

it("plans a push exactly where the Push button is a plain push to the upstream", () => {
  const heads: (SyncHead | undefined)[] = [undefined];
  for (const upstream of [
    {},
    NO_UPSTREAM,
    { upstreamGone: true },
    { pushRemote: null, pushBranch: null },
    { pushRemote: "fork" },
    { upstreamBranch: "topic", pushNameMismatch: true },
    { upstreamBranch: "topic", pushBranch: "topic" },
    { ...NO_UPSTREAM, upstream: "main" },
    { upstreamBranch: null },
  ])
    for (const [ahead, behind] of [
      [0, 0],
      [2, 0],
      [0, 2],
      [2, 2],
    ])
      for (const at of [
        {},
        { detached: true, name: null },
        { oid: null },
        { name: "gd/session/x" },
      ])
        heads.push(head({ ...upstream, ahead, behind, ...at }));
  const flags = [false, true];
  let pushes = 0;
  let skips = 0;
  for (const h of heads)
    for (const remotes of [undefined, ["fork"], ["origin"]])
      for (const keptLocal of flags)
        for (const amending of flags)
          for (const offline of flags)
            for (const pushing of flags)
              for (const publishing of flags) {
                const sync = deriveSyncControls({
                  head: h,
                  statusError: false,
                  remotes,
                  remotesError: false,
                  busy: pushing || publishing,
                  offlineHold: offline ? "offline" : undefined,
                  remoteRebased: false,
                  mixedRewrite: false,
                  localAtRisk: 0,
                  remoteNewExists: false,
                  keptLocal,
                  sessionHead: h?.name === "gd/session/x",
                });
                const plain =
                  !amending &&
                  sync.hasOrigin &&
                  sync.pushLabel === "Push" &&
                  !sync.mismatch &&
                  !sync.push.disabled &&
                  sync.behindCount === 0 &&
                  h !== undefined &&
                  barePushTarget(h).kind === "upstream";
                const plan = pushAfterCommitPlan(
                  input({
                    head: h,
                    remotes,
                    keptLocal,
                    amending,
                    offline,
                    pushing: pushing ? { paused: false } : null,
                    publishing,
                  }),
                );
                expect(plan.kind, JSON.stringify([h, remotes])).toBe(
                  plain ? "push" : "skip",
                );
                if (plain) pushes++;
                else skips++;
              }
  expect(pushes).toBeGreaterThan(0);
  expect(skips).toBeGreaterThan(0);
});

it("says how HEAD left the commit", () => {
  const tip = "a".repeat(40);
  expect(headMovedClause(head(), "feat", tip)).toBeNull();
  expect(headMovedClause(head({ oid: "b".repeat(40) }), "feat", tip)).toBe(
    "feat has moved on since",
  );
  expect(headMovedClause(head({ name: "main" }), "feat", tip)).toBe(
    "main is checked out now",
  );
  expect(
    headMovedClause(head({ name: null, detached: true }), "feat", tip),
  ).toBe("HEAD is detached now");
  expect(headMovedClause(head({ name: null }), "feat", tip)).toBe(
    "couldn't read the branch",
  );
});

describe("a push that may have landed", () => {
  const git = (stderr: string) => ({ kind: "git", message: stderr, stderr });
  it.each([
    [
      "the push's own timeout",
      { kind: "timeout", message: "git operation timed out after 600s" },
    ],
    [
      "a connection dropped after sending",
      git(
        "error: RPC failed; curl 52 Empty reply from server\nsend-pack: unexpected disconnect while reading sideband packet\nfatal: the remote end hung up unexpectedly\nEverything up-to-date\n",
      ),
    ],
    [
      "a ref the remote never answered for",
      git(
        "To o.git\n ! [remote failure]   main -> main (remote failed to report status)\n",
      ),
    ],
  ])("%s", (_name, error) => {
    expect(pushMayHaveLanded(error)).toBe(true);
  });

  it.each([
    [
      "never connected",
      git(
        "fatal: unable to access 'http://h/o.git/': Empty reply from server\n",
      ),
    ],
    [
      "refused by a hook",
      git(
        " ! [remote rejected] main -> main (pre-receive hook declined)\nerror: failed to push some refs to 'o.git'\n",
      ),
    ],
    [
      "a server message that quotes git",
      git("remote: fatal: the remote end hung up unexpectedly\n"),
    ],
    [
      "a local read before the push timed out",
      { kind: "timeout", message: "git operation timed out after 30s" },
    ],
    ["another kind", { kind: "branchKeptLocal", message: "kept" }],
    ["no app error", new Error("fatal: the remote end hung up unexpectedly")],
  ])("not when %s", (_name, error) => {
    expect(pushMayHaveLanded(error)).toBe(false);
  });
});
