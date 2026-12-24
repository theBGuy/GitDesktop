import { type QueryClient, useQuery } from "@tanstack/react-query";
import {
  branchesOptions,
  remotesOptions,
  repoStatusOptions,
  usePendingPublishes,
  usePushHolding,
} from "@/lib/git/queries";
import type { Branch } from "@/lib/git/types";
import { useOnline } from "@/lib/use-online";
import {
  type PushPlan,
  type PushPlanInput,
  pushAfterCommitPlan,
} from "./push-after-commit";

/** What a commit surface already knows of the push that may follow. */
export interface PushSubject
  extends Pick<PushPlanInput, "head" | "statusFailed" | "amending"> {
  repo: string;
}

type PushHolds = Pick<PushPlanInput, "offline" | "pushing" | "publishing">;

const headMarks = (rows: readonly Branch[] | undefined, name?: string | null) =>
  ({
    keptLocal: !!name && !!rows?.some((b) => b.name === name && b.keepLocal),
    localUpstream:
      !!name &&
      !!rows?.some((b) => b.name === name && b.upstreamRemote === "."),
  }) satisfies Partial<PushPlanInput>;

/** The plan as a surface shows it, and the holds it rests on. `enabled` gates the
 *  remotes and branch-list reads, which a surface with the option off never
 *  starts. */
export function usePushPlan(
  { repo, head, statusFailed, amending }: PushSubject,
  enabled: boolean,
): { plan: PushPlan; holds: PushHolds } {
  const name = head?.name ?? null;
  const remotes = useQuery({ ...remotesOptions(repo), enabled });
  const marks = useQuery({
    ...branchesOptions(repo),
    enabled,
    select: (rows: Branch[]) => headMarks(rows, name),
  }).data;
  const holds: PushHolds = {
    offline: !useOnline(),
    pushing: usePushHolding(repo, name),
    publishing: usePendingPublishes(repo).length > 0,
  };
  const plan = pushAfterCommitPlan({
    head,
    statusFailed,
    remotes: remotes.data,
    remotesFailed: remotes.data === undefined && remotes.errorUpdateCount > 0,
    ...(marks ?? headMarks(undefined)),
    amending,
    ...holds,
  });
  return { plan, holds };
}

/** The plan's reads at event time. The status is read afresh, never joined to a
 *  poll that may have started before the commit; the other two answer from the
 *  cache when it has them. Never rejects. */
export async function readPushFacts(queryClient: QueryClient, repo: string) {
  const [head, remotes, rows] = await Promise.all([
    repoStatusOptions(repo)
      .queryFn()
      .then(
        (s) => s.branch,
        () => undefined,
      ),
    queryClient.ensureQueryData(remotesOptions(repo)).catch(() => undefined),
    queryClient.ensureQueryData(branchesOptions(repo)).catch(() => undefined),
  ]);
  return {
    head,
    statusFailed: head === undefined,
    remotes,
    remotesFailed: remotes === undefined,
    ...headMarks(rows, head?.name),
  };
}
