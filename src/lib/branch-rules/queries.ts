import {
  type QueryClient,
  type QueryState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { REPO_SHELL_GC_TIME } from "@/lib/query-cache-times";
import { useMutation } from "@/lib/started-mutation";
import { isFirstRead, isUnread, rereadWhileUnread } from "@/lib/unread-store";
import { mergeBranchRules } from "./match";
import {
  comparableRules,
  loadBranchRules,
  loadSharedBranchRules,
  type SharedBranchRules,
  saveBranchRules,
  saveSharedBranchRules,
} from "./store";
import { type BranchRulesConfig, EMPTY_BRANCH_RULES } from "./types";

const BRANCH_RULES_FAMILY = ["branch-rules"] as const;
const branchRulesKey = (repo: string) =>
  [...BRANCH_RULES_FAMILY, repo] as const;
const sharedBranchRulesKey = (repo: string) =>
  ["branch-rules-shared", repo] as const;

// ── Personal scope ──────────────────────────────────────────────────────────

export function branchRulesOptions(repo: string) {
  return {
    queryKey: branchRulesKey(repo),
    queryFn: () => loadBranchRules(repo),
    staleTime: Number.POSITIVE_INFINITY,
    // Local read: the default "online" mode parks it while the OS reports no
    // connection, which would hold every rules-settling gate closed forever.
    networkMode: "always" as const,
    gcTime: REPO_SHELL_GC_TIME,
  };
}

/** This repo's personal branch rules; the read is {@link branchRulesOptions}. */
export function useBranchRules(repo: string) {
  return useQuery({ ...branchRulesOptions(repo), ...rereadWhileUnread });
}

// Both saves patch their key at mutate time, so a dialog reopened mid-save seeds
// the save's target. The key is built in onMutate and read back from the context;
// `optimistic` is read BACK after the write, since structural sharing stores a
// merged copy, and the rollback runs only while that copy is still cached, so a
// newer save or a landed refetch keeps what replaced it.

interface RulesPatch {
  key: readonly unknown[];
  /** The rules a rollback restores. One object for all saves of a key that overlap:
   *  a waiting save's cached rules are another save's patch, which may be refused. */
  baseline: { rules: SharedBranchRules | undefined };
  optimistic: BranchRulesConfig | undefined;
  /** The save has answered, though it still counts as running while it settles. */
  settled?: boolean;
}

/** The baseline of the saves of `key` still in flight, else a new one. Rules that
 *  none of their patches put in the cache were read since, so they move it. */
function sharedBaseline(
  queryClient: QueryClient,
  key: readonly unknown[],
): RulesPatch["baseline"] {
  const rules = queryClient.getQueryData<BranchRulesConfig>(key);
  const patches = queryClient
    .getMutationCache()
    .findAll({ mutationKey: saveKey(key), status: "pending" })
    .map((save) => save.state.context as RulesPatch | undefined)
    .filter((patch) => patch !== undefined);
  const baseline = patches[0]?.baseline;
  if (!baseline) return { rules };
  if (!patches.some((patch) => patch.optimistic === rules))
    baseline.rules = rules;
  return baseline;
}

/** Patches `key` to `config`, returning what a failed save's rollback needs. What the
 *  last read said about the file stays: the draft's copy of it may be older. */
async function patchRules(
  queryClient: QueryClient,
  key: readonly unknown[],
  config: BranchRulesConfig,
): Promise<RulesPatch> {
  await queryClient.cancelQueries({ queryKey: key });
  const baseline = sharedBaseline(queryClient, key);
  const invalid = queryClient.getQueryData<SharedBranchRules>(key)?.invalid;
  queryClient.setQueryData<SharedBranchRules>(key, { ...config, invalid });
  return {
    key,
    baseline,
    optimistic: queryClient.getQueryData<BranchRulesConfig>(key),
  };
}

/** Restores the baseline unless something newer replaced the patch. */
function rollBackRules(queryClient: QueryClient, ctx: RulesPatch | undefined) {
  if (ctx && queryClient.getQueryData(ctx.key) === ctx.optimistic)
    queryClient.setQueryData(ctx.key, ctx.baseline.rules);
}

/** A landed save's rules are what a later one that is refused falls back to. Its file
 *  held nothing invalid, or it would have been refused itself. */
function landRules(ctx: RulesPatch, config: BranchRulesConfig) {
  ctx.baseline.rules = { ...config, invalid: undefined };
}

/** A save's mutation key: its cache key under "save", so a settle can count the
 *  saves of the same key still in flight. */
const saveKey = (key: readonly unknown[]) => ["save", ...key];

/** Whether another save of `key` is still in flight (a settling save still
 *  counts itself). Its settle skips the refetch, which would replace that save's
 *  patch with disk until it lands: the last save out refetches. */
function saveQueued(queryClient: QueryClient, key: readonly unknown[]) {
  return queryClient.isMutating({ mutationKey: saveKey(key) }) > 1;
}

/** Reads the shared file again, for a dialog that comes to show it: a pull or a
 *  checkout changes the file without a word to its query. */
export function rereadSharedBranchRules(
  queryClient: QueryClient,
  repo: string,
) {
  void queryClient.invalidateQueries({ queryKey: sharedBranchRulesKey(repo) });
}

export function useSaveBranchRules(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: saveKey(branchRulesKey(repo)),
    mutationFn: (config: BranchRulesConfig) => saveBranchRules(repo, config),
    // Local write — see branchRulesOptions: "online" mode would park it offline.
    networkMode: "always",
    onMutate: (config) => patchRules(queryClient, branchRulesKey(repo), config),
    onSuccess: (_d, config, ctx) => landRules(ctx, config),
    onError: (_e, _config, ctx) => rollBackRules(queryClient, ctx),
    // Every checkout's key, not just this one's: the rules are stored by repo
    // identity, so a save here changes what each worktree of the repo reads, and
    // a never-stale key would otherwise serve the old rules from the cache.
    onSettled: (_d, _e, _config, ctx) =>
      ctx && saveQueued(queryClient, ctx.key)
        ? undefined
        : queryClient.invalidateQueries({ queryKey: BRANCH_RULES_FAMILY }),
  });
}

// ── Shared scope (committed `.gitdesktop/branch-rules.json`) ─────────────────

/** The rules in the cache while a save of them runs, whoever asks: the old file would
 *  replace the save's patch, and with it a protection that is about to be written. The
 *  last save's settle reads the file. */
function rulesBeingSaved(queryClient: QueryClient, repo: string) {
  const queryKey = sharedBranchRulesKey(repo);
  const runs = queryClient
    .getMutationCache()
    .findAll({ mutationKey: saveKey(queryKey), status: "pending" })
    .some((save) => !(save.state.context as RulesPatch | undefined)?.settled);
  return runs ? queryClient.getQueryData<SharedBranchRules>(queryKey) : null;
}

const SECOND_LOOK_MS = 500;

/** Whether the file held rules or a broken value at the last try, or couldn't be read
 *  then. That can be a try of the same read, which starts again by itself. */
function heldSomething(state: QueryState<SharedBranchRules>) {
  const { data, status, fetchFailureCount } = state;
  if (status === "error" || fetchFailureCount > 0 || isUnread(state))
    return true;
  return (
    data !== undefined &&
    (data.invalid !== undefined ||
      comparableRules(data) !== comparableRules(EMPTY_BRANCH_RULES))
  );
}

/** The file's rules. One that held something, and is missing or blank now, is looked at
 *  twice: editors and Git empty or remove a file before they write it, and "no rules"
 *  would end the re-reads that wait for a repair. */
async function readSharedBranchRules(client: QueryClient, repo: string) {
  const rules = await loadSharedBranchRules(repo);
  const last = client.getQueryState<SharedBranchRules>(
    sharedBranchRulesKey(repo),
  );
  if (rules !== EMPTY_BRANCH_RULES || !last || !heldSomething(last))
    return rules;
  await new Promise((resolve) => setTimeout(resolve, SECOND_LOOK_MS));
  return loadSharedBranchRules(repo);
}

export function sharedBranchRulesOptions(repo: string) {
  return {
    queryKey: sharedBranchRulesKey(repo),
    queryFn: ({ client }: { client: QueryClient }) =>
      rulesBeingSaved(client, repo) ?? readSharedBranchRules(client, repo),
    // The file can change out from under us (pull, branch switch), so the next reader
    // that mounts reads it again rather than caching it forever.
    staleTime: 30_000,
    // Local read — see branchRulesOptions: "online" mode would park it offline.
    networkMode: "always" as const,
    gcTime: REPO_SHELL_GC_TIME,
  };
}

/** This checkout's shared rules; the read is {@link sharedBranchRulesOptions}. A file
 *  with a value that isn't valid is read again like one that can't be read, so that a
 *  repair counts without a visit to the dialog. */
export function useSharedBranchRules(repo: string) {
  return useQuery({
    ...sharedBranchRulesOptions(repo),
    ...rereadWhileUnread,
    refetchInterval: ({ state }) =>
      rereadWhileUnread.refetchInterval({
        state: state.data?.invalid ? { status: "error" } : state,
      }),
  });
}

/** A shared save: the new rules, and the rules on screen they were edited from. */
interface SharedRulesSave {
  config: BranchRulesConfig;
  shown: BranchRulesConfig;
}

export function useSaveSharedBranchRules(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: saveKey(sharedBranchRulesKey(repo)),
    // One after another, whichever instance of the hook started them: a dialog
    // reopened mid-save shows that save's rules, so its own save needs them in the
    // file first.
    scope: { id: `branch-rules-shared-save:${repo}` },
    mutationFn: ({ config, shown }: SharedRulesSave) =>
      saveSharedBranchRules(repo, config, shown),
    // Local write — see branchRulesOptions: "online" mode would park it offline.
    networkMode: "always",
    // Built at mutate time and read back from the context, so the settle names
    // the repo the write fired on whatever render it settles through.
    onMutate: ({ config }) =>
      patchRules(queryClient, sharedBranchRulesKey(repo), config),
    onSuccess: (_d, { config }, ctx) => landRules(ctx, config),
    onError: (_e, _save, ctx) => rollBackRules(queryClient, ctx),
    // This checkout's key only, unlike the personal save: the file lives in each
    // working tree, so no other checkout's read changed.
    onSettled: (_d, _e, _save, ctx) => {
      if (!ctx) return;
      ctx.settled = true;
      if (!saveQueued(queryClient, ctx.key))
        return queryClient.invalidateQueries({ queryKey: ctx.key });
    },
  });
}

// ── Effective (merged) rules used by every enforcement point ─────────────────

/** Shared (repo) rules merged with personal rules — what actually enforces. */
export function useEffectiveBranchRules(repo: string): BranchRulesConfig {
  const personal = useBranchRules(repo);
  const shared = useSharedBranchRules(repo);
  return mergeBranchRules(
    shared.data ?? EMPTY_BRANCH_RULES,
    personal.data ?? EMPTY_BRANCH_RULES,
  );
}

/**
 * Whether either scope is still on its FIRST read, so the effective rules stand
 * in as empty. An action a rule would have refused must hold on this rather than
 * act on the stand-in. A read that FAILED falls open, and stays so while it is
 * read again: nothing says when that ends, and the hold would come and go.
 */
export function useEffectiveBranchRulesSettling(repo: string): boolean {
  const personal = useBranchRules(repo);
  const shared = useSharedBranchRules(repo);
  return isFirstRead(personal) || isFirstRead(shared);
}

/** Fire-time twin of {@link useEffectiveBranchRules} and
 *  {@link useEffectiveBranchRulesSettling}, for a handler past an await: a render
 *  follows the cache a notify batch later, and a rule counts from the cache on. */
export function effectiveBranchRulesNow(
  queryClient: QueryClient,
  repo: string,
): { config: BranchRulesConfig; isSettling: boolean } {
  const read = (queryKey: readonly unknown[]) => {
    const state = queryClient.getQueryState<BranchRulesConfig>(queryKey);
    return {
      data: state?.data,
      errorUpdateCount: state?.errorUpdateCount ?? 0,
      isPending: state === undefined || state.status === "pending",
    };
  };
  const personal = read(branchRulesKey(repo));
  const shared = read(sharedBranchRulesKey(repo));
  return {
    config: mergeBranchRules(
      shared.data ?? EMPTY_BRANCH_RULES,
      personal.data ?? EMPTY_BRANCH_RULES,
    ),
    isSettling: isFirstRead(personal) || isFirstRead(shared),
  };
}
