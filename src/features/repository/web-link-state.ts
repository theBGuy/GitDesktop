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

/** Why a read can't back a "no" yet. */
export type ReadWait = "checking" | "check-failed";

/** What the app knows of origin's forge, for the remotes only `gh` can address.
 *  `lensGate` is the forge half of the upstream lens gate. `waits` is set while
 *  the facts are older than a run still going or one that failed. */
export type ForgeFacts =
  | "pending"
  | "failed"
  | {
      provider: ForgeProvider | null;
      lensGate: boolean;
      waits: ReadWait | null;
    };

export type RemoteHold = ReadWait | "no-web-page";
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
  // One read or several can be running, so this row names no branch.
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

/** Whether `name` has a page, as the cached answers have it: its provider, why they
 *  can't say yet, or a "no" with what the forge status behind it still waits for.
 *  The caller asks whether the lists back a "no" before it shows one. */
function pageOn(
  name: string,
  remotes: LinkRead<readonly WebRemote[]>,
  forge: ForgeFacts,
):
  | { provider: ForgeProvider }
  | { unknown: ReadWait }
  | { provider: null; forge: ReadWait | null } {
  const remote = remotes.data?.find((r) => r.name === name);
  if (remote === undefined) {
    const unknown =
      remotes.data === undefined ? unread(remotes) : unsettled(remotes);
    return unknown === null ? { provider: null, forge: null } : { unknown };
  }
  if (remote.lookup && forge === "pending") return { unknown: "checking" };
  if (remote.lookup && forge === "failed") return { unknown: "check-failed" };
  const known = typeof forge === "string" ? null : forge;
  const provider = linkProvider(
    remote,
    known?.provider,
    known?.lensGate ?? false,
  );
  if (provider !== null) return { provider };
  return { provider, forge: remote.lookup ? (known?.waits ?? null) : null };
}

/** What a read without data waits for. */
function unread(read: LinkRead<unknown>): ReadWait {
  return read.failed ? "check-failed" : "checking";
}

/** Why a read cannot back a negative yet, or null when its latest run answered. */
export function unsettled(read: LinkRead<unknown>): ReadWait | null {
  if (read.fetching) return "checking";
  return read.failed ? "check-failed" : null;
}

/** One wait for a "no" that rests on several reads: a running one comes first,
 *  since its answer may still change what the item says. */
export function firstWait(
  waits: readonly (ReadWait | null)[],
): ReadWait | null {
  if (waits.includes("checking")) return "checking";
  return waits.includes("check-failed") ? "check-failed" : null;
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
 *  earlier holder the cached answers can't speak for holds the item, so a later one
 *  is never opened in its place; one they know has no page is passed over, whatever
 *  is being re-read. "Not on your remotes" rests on the holders alone, "no web page"
 *  on the holders, the remotes and, where one needed it, the forge status. */
export function commitLinkState(
  input: LinkInput & {
    sha: string;
    /** The read keyed on `sha`, never another commit's. */
    holders: LinkRead<readonly string[]>;
    /** The current branch's upstream remote, null for none. It only ranks several
     *  holders, so one holder never waits for it. A failed read ranks none, unless it
     *  has an answer from before: every holder has the commit, so that one still ranks
     *  rather than let a failed status poll move the link to another remote. */
    upstreamRemote: LinkRead<string | null>;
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
  const names = holders.data;
  if (names === undefined) return held(unread(holders));
  if (names.length === 0) return held(unsettled(holders) ?? "not-on-remotes");
  const waits = [unsettled(holders), unsettled(remotes)];
  const waiting = (own: ReadWait) => held(firstWait([...waits, own]) ?? own);
  if (remotes.data === undefined) return waiting(unread(remotes));
  if (
    names.length > 1 &&
    upstreamRemote.data === undefined &&
    !upstreamRemote.failed
  )
    return held("checking");
  const preferred = [upstreamRemote.data, "origin"].filter(
    (name): name is string => typeof name === "string" && names.includes(name),
  );
  for (const remote of new Set([...preferred, ...names])) {
    const page = pageOn(remote, remotes, forge);
    if ("unknown" in page) return waiting(page.unknown);
    if (page.provider !== null)
      return {
        kind: "live",
        provider: page.provider,
        remote,
        target: { kind: "commit", sha },
      };
    waits.push(page.forge);
  }
  const wait = firstWait(waits);
  return wait === null ? held("no-web-page", names[0]) : held(wait);
}

const BRANCH_REF = "refs/heads/";

/** A branch to link: a local one through its upstream, a remote-only one by its
 *  own remote. `list` is the read the local row came from, and an undefined
 *  `branch` is one that read doesn't hold: a branch the status names without a
 *  commit (`unborn`) never has a row there. */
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
      unborn: boolean;
    }
  | { kind: "remote"; branch: Pick<RemoteBranch, "remote" | "name"> };

/** Where a branch lives as pushed, or why it has no such place; a "no" waits
 *  for a branch list that is neither being re-read nor left over from before a
 *  failure. A null remote beside a set upstream is one git didn't name, never a
 *  local upstream, which reads `.`. */
export function pushedPlace(
  row: LinkBranch,
): { remote: string; name: string } | { hold: BranchPlaceHold } {
  if (row.kind === "remote") return row.branch;
  const no = (hold: BranchPlaceHold) => ({ hold: unsettled(row.list) ?? hold });
  if (row.branch === undefined)
    return no(row.unborn ? "not-published" : "check-failed");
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
  if ("unknown" in page || page.provider === null) {
    const wait = firstWait([
      unsettled(input.remotes),
      "unknown" in page ? page.unknown : page.forge,
      // A local row's remote is the branch list's word, so that list backs the "no".
      input.row.kind === "local" ? unsettled(input.row.list) : null,
    ]);
    return { kind: "held", provider, hold: wait ?? "no-web-page", remote };
  }
  return {
    kind: "live",
    provider: page.provider,
    remote,
    target: { kind: "branch", name },
  };
}
