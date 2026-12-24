import {
  type QueryClient,
  type UseQueryResult,
  useQuery,
} from "@tanstack/react-query";
import type { ComponentType, ReactNode } from "react";
import { toast } from "sonner";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { forgeWebLink, type WebLinkTarget } from "@/lib/git/api";
import {
  branchesOptions,
  commitRemotesOptions,
  forgeStatusOptions,
  repoStatusOptions,
  useCommitRemotes,
  useWebRemotes,
  webRemotesOptions,
} from "@/lib/git/queries";
import {
  type ForgeProvider,
  type ForgeStatus,
  type ProviderName,
  providerLabel,
  type RepoStatus,
  savedProvider,
} from "@/lib/git/types";
import { openExternalUrl } from "@/lib/open-external-url";
import { lensFromReads } from "@/lib/repo-lens/queries";
import { useSettings } from "@/lib/settings/queries";
import { toastError } from "@/lib/toast";
import {
  BRANCH_PLACE_SENTENCE,
  branchLinkState,
  type CommitLinkHold,
  commitLinkState,
  type ForgeFacts,
  LINK_HOLD_WORDS,
  type LinkRead,
  type LinkState,
  pushedPlace,
  REMOTE_HOLD_SENTENCE,
} from "./web-link-state";

/** Whether this repository has a page on a host, and what the link surfaces need
 *  to know of that host. */
export interface ViewOnHost {
  present: boolean;
  provider: ForgeProvider | undefined;
  label: ProviderName;
  forge: ForgeFacts;
}

/** The gate's remotes half is the asker's: only a listed `upstream` reads it. */
function forgeFacts(
  data: ForgeStatus | undefined,
  failed: boolean,
): ForgeFacts {
  if (data !== undefined)
    return {
      provider: data.provider,
      lensGate: lensFromReads(data, ["upstream"], undefined).gate,
    };
  return failed ? "failed" : "pending";
}

/**
 * The repository menu's presence and label rule, shared by every View on item.
 * The forge status is read from the cache and never fetched here: the
 * repository's own observers run it, and a menu must not start a network probe.
 *
 * Until it answers, the recents entry's provider stands in, which a local parse
 * of origin's host saves on every open. A host only `gh` can name (GitHub
 * Enterprise, an SSH alias) saves none, so its items wait for a signed-in answer
 * rather than offer a click that would fail.
 */
export function useViewOnHost(repoPath: string): ViewOnHost {
  const forge = useQuery({ ...forgeStatusOptions(repoPath), enabled: false });
  const settings = useSettings();
  const provider =
    forge.data?.provider ?? savedProvider(settings.data?.recentRepos, repoPath);
  return {
    present: provider !== undefined,
    provider,
    label: providerLabel(provider),
    forge: forgeFacts(forge.data, forge.isError),
  };
}

/** A query as {@link LinkRead}. */
export function linkRead<T>(query: UseQueryResult<T>): LinkRead<T> {
  return {
    data: query.data,
    failed: query.isError,
    fetching: query.isFetching,
  };
}

/** `View on GitHub`, or `View on GitHub (not on your remotes)`. */
function viewOnLabel(state: Exclude<LinkState, { kind: "absent" }>): string {
  const label = `View on ${providerLabel(state.provider)}`;
  return state.kind === "live"
    ? label
    : `${label} (${LINK_HOLD_WORDS[state.hold](state.remote ?? "")})`;
}

/** The name of Compare's link button. */
export function compareOnLabel(
  provider: ForgeProvider | null | undefined,
): string {
  return `Compare on ${providerLabel(provider)}`;
}

/** Presses in flight, keyed on what they open: a repeat is dropped. */
const opening = new Set<string>();

async function once(key: string, run: () => Promise<void>): Promise<void> {
  if (opening.has(key)) return;
  opening.add(key);
  try {
    await run();
  } finally {
    opening.delete(key);
  }
}

/** Looks the address up, then opens it. Pinned to its arguments, so it opens the
 *  pressed page even after a repository switch. Never rejects. */
export function openWebLink(
  repoPath: string,
  remote: string,
  target: WebLinkTarget,
): Promise<void> {
  return once(JSON.stringify([repoPath, remote, target]), async () => {
    let url: string;
    try {
      url = await forgeWebLink(repoPath, remote, target);
    } catch (e) {
      toastError(e);
      return;
    }
    await openExternalUrl(url);
  });
}

type MenuItem = ComponentType<{
  className?: string;
  disabled?: boolean;
  onClick?: () => void;
  children?: ReactNode;
}>;

/** One View on item, for either menu family. */
export function ViewOnHostItem({
  item: Item,
  repoPath,
  state,
  onPress,
}: {
  item: MenuItem;
  repoPath: string;
  state: LinkState;
  /** Runs first on a live press, for what the menu's host does on a pick. */
  onPress?: () => void;
}) {
  if (state.kind === "absent") return null;
  return (
    <Item
      className={MENU_HELD_ROW_CLASS}
      disabled={state.kind !== "live"}
      onClick={() => {
        if (state.kind !== "live") return;
        onPress?.();
        void openWebLink(repoPath, state.remote, state.target);
      }}
    >
      {viewOnLabel(state)}
    </Item>
  );
}

const selectUpstreamRemote = (s: RepoStatus) =>
  s.branch?.upstreamRemote ?? null;

/** A commit's View on item. Render it inside the menu's content, which mounts
 *  only while the menu is open: mounting is what starts the commit's reads. */
export function ViewCommitItem({
  item,
  repoPath,
  sha,
  viewOnHost,
}: {
  item: MenuItem;
  repoPath: string;
  sha: string;
  viewOnHost: ViewOnHost;
}) {
  const { present, provider, forge } = viewOnHost;
  const holders = useCommitRemotes(repoPath, sha, present);
  const remotes = useWebRemotes(repoPath, present);
  const upstreamRemote = useQuery({
    ...repoStatusOptions(repoPath),
    select: selectUpstreamRemote,
    enabled: false,
  }).data;
  const state = commitLinkState({
    present,
    provider,
    forge,
    sha,
    holders: linkRead(holders),
    remotes: linkRead(remotes),
    upstreamRemote: upstreamRemote ?? null,
  });
  return <ViewOnHostItem item={item} repoPath={repoPath} state={state} />;
}

/** Why the palette entry opened nothing. Its reads have finished by then, so
 *  "checking" is a forge status that hasn't answered. */
const COMMIT_HOLD_TOAST: Record<
  CommitLinkHold,
  (sha: string, remote: string) => string
> = {
  checking: () => "Couldn't check the remotes.",
  "check-failed": () => "Couldn't check the remotes.",
  "not-on-remotes": (sha) => `Commit ${sha.slice(0, 7)} isn't on your remotes.`,
  "no-web-page": (_sha, remote) =>
    `${remote} has no web page GitDesktop can open.`,
};

/** One finished run of a read that a press waits for. */
async function settledRead<T>(run: Promise<T>): Promise<LinkRead<T>> {
  try {
    return { data: await run, failed: false, fetching: false };
  } catch {
    return { data: undefined, failed: true, fetching: false };
  }
}

/** The palette's route to a commit's page: reads both answers now, then opens
 *  the page or says why not. Pinned to the pressed repository and commit. */
export function openCommitPage(
  queryClient: QueryClient,
  repoPath: string,
  sha: string,
  { present, provider, forge }: ViewOnHost,
): Promise<void> {
  return once(JSON.stringify([repoPath, "commit-page", sha]), async () => {
    const [holders, remotes] = await Promise.all([
      settledRead(queryClient.fetchQuery(commitRemotesOptions(repoPath, sha))),
      settledRead(
        queryClient.fetchQuery({
          ...webRemotesOptions(repoPath),
          staleTime: 0,
        }),
      ),
    ]);
    const status = queryClient.getQueryData<RepoStatus>(
      repoStatusOptions(repoPath).queryKey,
    );
    const state = commitLinkState({
      present,
      provider,
      forge,
      sha,
      holders,
      remotes,
      upstreamRemote: status ? selectUpstreamRemote(status) : null,
    });
    if (state.kind === "live")
      await openWebLink(repoPath, state.remote, state.target);
    else if (state.kind === "held")
      toast.info(COMMIT_HOLD_TOAST[state.hold](sha, state.remote ?? ""));
  });
}

/** The palette's route to a branch's page: reads the branch's own row and the
 *  remotes now, then opens the page or says why not. Pinned to the pressed
 *  repository and branch. The row, never the status head, which spells a local
 *  upstream and a failed tracking read the same way. */
export function openBranchPage(
  queryClient: QueryClient,
  repoPath: string,
  branch: string,
  { present, provider, forge }: ViewOnHost,
): Promise<void> {
  return once(JSON.stringify([repoPath, "branch-page", branch]), async () => {
    const [list, remotes] = await Promise.all([
      settledRead(
        queryClient.fetchQuery({ ...branchesOptions(repoPath), staleTime: 0 }),
      ),
      settledRead(
        queryClient.fetchQuery({
          ...webRemotesOptions(repoPath),
          staleTime: 0,
        }),
      ),
    ]);
    const row = {
      kind: "local",
      branch: list.data?.find((b) => b.name === branch),
      list,
    } as const;
    const state = branchLinkState({ present, provider, forge, remotes, row });
    if (state.kind === "absent") return;
    if (state.kind === "live") {
      await openWebLink(repoPath, state.remote, state.target);
      return;
    }
    const place = pushedPlace(row);
    if ("hold" in place) {
      toast.info(BRANCH_PLACE_SENTENCE[place.hold](branch));
      return;
    }
    // The reads have finished, so a page still being checked waits on a forge
    // status that hasn't answered.
    const hold = state.hold === "no-web-page" ? state.hold : "check-failed";
    toast.info(REMOTE_HOLD_SENTENCE[hold](place.remote));
  });
}
