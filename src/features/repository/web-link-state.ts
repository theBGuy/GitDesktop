import type { WebLinkTarget, WebRemote } from "@/lib/git/api";
import type { Branch, ForgeProvider, RemoteBranch } from "@/lib/git/types";
import { isLocalUpstream } from "./branch-sync-state";

/** What a query says about a link: its data, and whether its latest run failed
 *  or is still going. */
export interface LinkRead<T> {
  data: T | undefined;
  failed: boolean;
  fetching: boolean;
}

/** What the app knows of origin's forge, for the remotes only `gh` can address.
 *  `lensGate` is the forge half of the upstream lens gate. */
export type ForgeFacts =
  "pending" | "failed" | { provider: ForgeProvider | null; lensGate: boolean };

export type RemoteHold = "checking" | "check-failed" | "no-web-page";
export type CommitLinkHold = RemoteHold | "not-on-remotes";
/** Why a branch has no known place on a remote. */
export type BranchPlaceHold =
  | "checking"
  | "check-failed"
  | "not-published"
  | "deleted-on-remote"
  | "no-remote-branch";
export type BranchLinkHold = RemoteHold | BranchPlaceHold;
export type LinkHold = CommitLinkHold | BranchLinkHold;

export type LinkState<H extends LinkHold = LinkHold> =
  | { kind: "absent" }
  | {
      kind: "held";
      provider: ForgeProvider | null;
      hold: H;
      /** The remote `no-web-page` names. */
      remote?: string;
    }
  | {
      kind: "live";
      provider: ForgeProvider;
      remote: string;
      target: WebLinkTarget;
    };

/** The words a held menu item carries in parentheses. */
export const LINK_HOLD_WORDS: Record<LinkHold, (remote: string) => string> = {
  checking: () => "checking…",
  "check-failed": () => "couldn't check the remotes",
  "not-on-remotes": () => "not on your remotes",
  "not-published": () => "not published",
  "deleted-on-remote": () => "deleted on the remote",
  "no-remote-branch": () => "no remote branch",
  "no-web-page": (remote) => `no web page for ${remote}`,
};

/** Why a branch can't be opened or compared, as a sentence naming it. */
export const BRANCH_PLACE_SENTENCE: Record<
  BranchPlaceHold,
  (branch: string) => string
> = {
  checking: () => REMOTE_HOLD_SENTENCE.checking(""),
  "check-failed": (branch) => `Couldn't check ${branch}.`,
  "not-published": (branch) => `${branch} isn't published yet.`,
  "deleted-on-remote": (branch) => `${branch} was deleted on the remote.`,
  "no-remote-branch": (branch) => `${branch} has no remote branch.`,
};

/** Why a remote's page can't be opened, as a sentence. */
export const REMOTE_HOLD_SENTENCE: Record<
  RemoteHold,
  (remote: string) => string
> = {
  checking: () => "Checking the remotes…",
  "check-failed": () => "Couldn't check the remotes.",
  "no-web-page": (remote) => `${remote} has no web page GitDesktop can open.`,
};

/** A remote's provider for links, or null when the app cannot address it. */
export function linkProvider(
  remote: WebRemote,
  forgeProvider: ForgeProvider | null | undefined,
  lensGate: boolean,
): ForgeProvider | null {
  if (remote.provider !== null) return remote.provider;
  if (!remote.lookup || forgeProvider !== "github") return null;
  return remote.name === "origin" || lensGate ? "github" : null;
}

/** Whether `name` has a page. A remote only `gh` can address waits for the forge
 *  status, and a "no" waits for a remotes list that is neither being re-read nor
 *  left over from before a failure. */
function pageOn(
  name: string,
  remotes: LinkRead<readonly WebRemote[]>,
  forge: ForgeFacts,
): { provider: ForgeProvider } | { hold: RemoteHold } {
  if (remotes.data === undefined)
    return { hold: remotes.failed ? "check-failed" : "checking" };
  const remote = remotes.data.find((r) => r.name === name);
  if (remote?.lookup && forge === "pending") return { hold: "checking" };
  if (remote?.lookup && forge === "failed") return { hold: "check-failed" };
  const known = typeof forge === "string" ? null : forge;
  const provider =
    remote === undefined
      ? null
      : linkProvider(remote, known?.provider, known?.lensGate ?? false);
  if (provider !== null) return { provider };
  return { hold: unsettled(remotes) ?? "no-web-page" };
}

/** Why a read cannot back a negative yet, or null when its latest run answered. */
function unsettled(
  read: LinkRead<unknown>,
): "checking" | "check-failed" | null {
  if (read.fetching) return "checking";
  return read.failed ? "check-failed" : null;
}

export interface LinkInput {
  /** The repository menu's own presence and label provider. */
  present: boolean;
  provider: ForgeProvider | null | undefined;
  remotes: LinkRead<readonly WebRemote[]>;
  forge: ForgeFacts;
}

/** Whether `sha` can be opened, and on which remote: the current branch's
 *  upstream remote, then `origin`, then the first other holder with a page. An
 *  earlier remote that hasn't answered holds the item, so the pick never moves. */
export function commitLinkState(
  input: LinkInput & {
    sha: string;
    /** The read keyed on `sha`, never another commit's. */
    holders: LinkRead<readonly string[]>;
    upstreamRemote: string | null;
  },
): LinkState<CommitLinkHold> {
  const { present, sha, holders, remotes, forge, upstreamRemote } = input;
  if (!present) return { kind: "absent" };
  const held = (hold: CommitLinkHold, remote?: string) =>
    ({
      kind: "held",
      provider: input.provider ?? null,
      hold,
      remote,
    }) as const;
  const unread = [holders, remotes].filter((read) => read.data === undefined);
  if (unread.some((read) => !read.failed)) return held("checking");
  if (holders.data === undefined || unread.length > 0)
    return held("check-failed");
  if (holders.data.length === 0)
    return held(unsettled(holders) ?? "not-on-remotes");
  const names = holders.data;
  const preferred = [upstreamRemote, "origin"].filter(
    (name): name is string => name !== null && names.includes(name),
  );
  for (const remote of new Set([...preferred, ...names])) {
    const page = pageOn(remote, remotes, forge);
    if ("provider" in page)
      return {
        kind: "live",
        provider: page.provider,
        remote,
        target: { kind: "commit", sha },
      };
    if (page.hold !== "no-web-page") return held(page.hold);
  }
  return held("no-web-page", names[0]);
}

const BRANCH_REF = "refs/heads/";

/** A branch to link: a local one through its upstream, a remote-only one by its
 *  own remote. `list` is the read the local row came from, and an undefined
 *  `branch` is one that read doesn't hold. */
export type LinkBranch =
  | {
      kind: "local";
      branch:
        | Pick<
            Branch,
            "upstream" | "upstreamGone" | "upstreamRemote" | "upstreamRemoteRef"
          >
        | undefined;
      list: LinkRead<unknown>;
    }
  | { kind: "remote"; branch: Pick<RemoteBranch, "remote" | "name"> };

/** Where a branch lives as pushed, or why it has no such place; a "no" waits
 *  for a branch list that is neither being re-read nor left over from before a
 *  failure. A null remote beside a set upstream is a tracking read that failed,
 *  never a local upstream (git spells that `.`). */
export function pushedPlace(
  row: LinkBranch,
): { remote: string; name: string } | { hold: BranchPlaceHold } {
  if (row.kind === "remote") return row.branch;
  const no = (hold: BranchPlaceHold) => ({ hold: unsettled(row.list) ?? hold });
  if (row.branch === undefined) return no("check-failed");
  const { upstream, upstreamGone, upstreamRemote, upstreamRemoteRef } =
    row.branch;
  if (!upstream) return no("not-published");
  if (upstreamGone) return no("deleted-on-remote");
  if (upstreamRemote === null) return no("check-failed");
  if (
    isLocalUpstream(upstreamRemote) ||
    !upstreamRemoteRef?.startsWith(BRANCH_REF)
  )
    return no("no-remote-branch");
  return {
    remote: upstreamRemote,
    name: upstreamRemoteRef.slice(BRANCH_REF.length),
  };
}

/** Whether a branch row can be opened: on its own upstream remote, under the
 *  name the remote uses. */
export function branchLinkState(
  input: LinkInput & { row: LinkBranch },
): LinkState<BranchLinkHold> {
  if (!input.present) return { kind: "absent" };
  const provider = input.provider ?? null;
  const place = pushedPlace(input.row);
  if ("hold" in place) return { kind: "held", provider, hold: place.hold };
  const { remote, name } = place;
  const page = pageOn(remote, input.remotes, input.forge);
  if ("hold" in page)
    return { kind: "held", provider, hold: page.hold, remote };
  return {
    kind: "live",
    provider: page.provider,
    remote,
    target: { kind: "branch", name },
  };
}
