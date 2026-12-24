import {
  GONE_PICK_COPY,
  NO_PICK_COPY,
} from "@/features/compare/compare-remote-ref";
import {
  BRANCH_PLACE_SENTENCE,
  branchLinkState,
  type LinkInput,
  type LinkRead,
  pushedPlace,
  REMOTE_HOLD_SENTENCE,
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
 *  the branch as pushed, on the one remote both live on. */
export function compareLinkState(
  input: LinkInput & {
    current: string;
    /** Null with nothing picked. */
    picked: CompareSide | null;
    branches: LinkRead<readonly Branch[]>;
  },
): CompareLinkState {
  if (!input.present) return { kind: "absent" };
  const { current, picked, branches } = input;
  const held = (reason: string) =>
    ({ kind: "held", provider: input.provider ?? null, reason }) as const;
  if (picked === null) return held(NO_PICK_COPY);

  const localPlace = (name: string) =>
    pushedPlace({
      kind: "local",
      branch: branches.data?.find((b) => b.name === name),
      list: branches,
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
    if (gone !== null)
      return held(GONE_PICK_COPY[gone](picked.remote, picked.name));
    if (remoteBranches.data === undefined)
      return held(
        BRANCH_PLACE_SENTENCE[
          remoteBranches.failed ? "check-failed" : "checking"
        ](shown),
      );
  }
  const base = picked.kind === "local" ? localPlace(picked.name) : picked;
  if ("hold" in base) return held(BRANCH_PLACE_SENTENCE[base.hold](shown));

  if (head.remote !== base.remote)
    return held(`${current} and ${shown} are on different remotes.`);
  if (head.name === base.name)
    return held(`Both sides are the same branch on ${base.remote}.`);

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
      return held(REMOTE_HOLD_SENTENCE[hold](base.remote));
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
