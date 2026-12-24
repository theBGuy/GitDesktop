import {
  GONE_PICK_COPY,
  NO_PICK_COPY,
} from "@/features/compare/compare-remote-ref";
import {
  BRANCH_PLACE_SENTENCE,
  branchLinkState,
  firstWait,
  type LinkInput,
  type LinkRead,
  pushedPlace,
  REMOTE_HOLD_SENTENCE,
  type ReadWait,
  unsettled,
} from "@/features/repository/web-link-state";
import type { WebLinkTarget } from "@/lib/git/api";
import type { Branch, ForgeProvider } from "@/lib/git/types";

export type CompareLinkState =
  | { kind: "absent" }
  | { kind: "held"; provider: ForgeProvider | null; reason: string }
  | {
      kind: "live";
      provider: ForgeProvider;
      remote: string;
      target: WebLinkTarget;
    };

/** What the current branch is compared with: a local branch, or a remote pick as
 *  the panel resolved it with the lists it resolved it from. */
export type CompareSide =
  | { kind: "local"; name: string }
  | {
      kind: "remote";
      remote: string;
      name: string;
      /** Why the pick can't be compared any more, as Create's hold has it. */
      gone: keyof typeof GONE_PICK_COPY | null;
      /** The repository's remotes: until they load, the pick's split is a guess. */
      remoteNames: LinkRead<unknown>;
      /** The remote branch list, which says whether the pick still exists. */
      remoteBranches: LinkRead<unknown>;
    };

/** Whether the comparison has a page: what `current` adds to `picked`, each side
 *  the branch as pushed, on the one remote both live on. A re-read holds only a "no"
 *  that rests on it, never a live link. A local branch with no place on a remote rests
 *  on the local branches, and so do different remotes, the same branch and no web
 *  page, the last on the web remotes too and, where only `gh` can name the remote, on
 *  the forge status. Every "no" about a remote pick also rests on the remote names,
 *  which split it into remote and branch, and a deleted or missing one on the remote
 *  branch list. */
export function compareLinkState(
  input: LinkInput & {
    current: string;
    /** Null with nothing picked. */
    picked: CompareSide | null;
    branches: LinkRead<readonly Branch[]>;
    /** The status names `current` as a branch without a commit. */
    unborn: boolean;
  },
): CompareLinkState {
  if (!input.present) return { kind: "absent" };
  const { current, picked, branches } = input;
  const held = (reason: string) =>
    ({ kind: "held", provider: input.provider ?? null, reason }) as const;
  if (picked === null) return held(NO_PICK_COPY);
  const no = (
    reason: string,
    ...reads: readonly {
      read: LinkRead<unknown>;
      waiting: (hold: ReadWait) => string;
    }[]
  ) => {
    const holds = reads.map(({ read }) => unsettled(read));
    const hold = firstWait(holds);
    return held(
      hold === null ? reason : reads[holds.indexOf(hold)].waiting(hold),
    );
  };
  const split =
    picked.kind === "remote"
      ? [
          {
            read: picked.remoteNames,
            waiting: (hold: ReadWait) =>
              REMOTE_HOLD_SENTENCE[hold](picked.remote),
          },
        ]
      : [];
  // The current branch's place always comes from the local branch list.
  const noByBranches = (reason: string) =>
    no(reason, ...split, {
      read: branches,
      waiting: (hold) => BRANCH_PLACE_SENTENCE[hold](current),
    });

  const localPlace = (name: string) =>
    pushedPlace({
      kind: "local",
      branch: branches.data?.find((b) => b.name === name),
      list: branches,
      unborn: input.unborn && name === current,
    });
  const head = localPlace(current);
  if ("hold" in head) return held(BRANCH_PLACE_SENTENCE[head.hold](current));

  const shown =
    picked.kind === "local" ? picked.name : `${picked.remote}/${picked.name}`;
  if (picked.kind === "remote") {
    const { remoteNames, remoteBranches, gone } = picked;
    if (remoteNames.data === undefined)
      return held(
        REMOTE_HOLD_SENTENCE[remoteNames.failed ? "check-failed" : "checking"](
          picked.remote,
        ),
      );
    const listed = {
      read: remoteBranches,
      waiting: (hold: ReadWait) => BRANCH_PLACE_SENTENCE[hold](shown),
    };
    if (gone !== null) {
      const reason = GONE_PICK_COPY[gone](picked.remote, picked.name);
      return gone === "remote-gone"
        ? no(reason, ...split)
        : no(reason, ...split, listed);
    }
    if (remoteBranches.data === undefined)
      return no(BRANCH_PLACE_SENTENCE.checking(shown), ...split, listed);
  }
  const base = picked.kind === "local" ? localPlace(picked.name) : picked;
  if ("hold" in base) return held(BRANCH_PLACE_SENTENCE[base.hold](shown));

  if (head.remote !== base.remote)
    return noByBranches(`${current} and ${shown} are on different remotes.`);
  if (head.name === base.name)
    return noByBranches(`Both sides are the same branch on ${base.remote}.`);

  const page = branchLinkState({
    ...input,
    row: { kind: "remote", branch: base },
  });
  switch (page.kind) {
    case "absent":
      return page;
    case "held": {
      // A remote-only row's place is known, so what holds it is its remote.
      const hold =
        page.hold === "checking" || page.hold === "no-web-page"
          ? page.hold
          : "check-failed";
      const reason = REMOTE_HOLD_SENTENCE[hold](base.remote);
      return hold === "checking" ? held(reason) : noByBranches(reason);
    }
    case "live":
      return {
        kind: "live",
        provider: page.provider,
        remote: base.remote,
        target: { kind: "compare", base: base.name, head: head.name },
      };
  }
}
