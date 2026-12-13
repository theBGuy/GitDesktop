import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo } from "react";
import { PROVIDERS_REQUIRING_KEY } from "@/lib/ai/providers";
import type { AiProviderId } from "@/lib/ai/types";
import { getSecret } from "@/lib/git/api";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import { useMutation } from "@/lib/started-mutation";
import { appliedTheme, commitTheme, type ThemeSetting } from "@/lib/theme";
import { toastError } from "@/lib/toast";
import {
  type AppSettings,
  addRecentRepo,
  type FlipOwnedField,
  loadSettings,
  persistRepoOwners,
  relocateRecentRepo,
  removeRecentRepo,
  type SettingsPatch,
  saveSettingsMerged,
  saveSettingsPatch,
  setRepoAlias,
} from "./api";
import { settingsSeedCallbacks } from "./heal";
import type { RepoKeys } from "./mcp";

export const settingsKeys = {
  settings: ["settings"] as const,
  secret: (provider: AiProviderId) => ["secret-present", provider] as const,
};

export function useSettings() {
  return useQuery({
    queryKey: settingsKeys.settings,
    queryFn: loadSettings,
    staleTime: Number.POSITIVE_INFINITY,
    // Local reads (the settings store, the OS keychain) must not park on
    // react-query's default "online" mode offline; the same holds for every
    // `networkMode` in this file.
    networkMode: "always",
  });
}

/**
 * The scope/override lookup keys for a repo, most-preferred LAST: `[repoPath]`
 * while the identity is still resolving, or once it has FAILED for good (until a
 * remount refetches it); `[]` when null — no repo open; and `[repoPath, identity]`
 * (deduped) once the identity resolves. Feeds the MCP scope helpers
 * ({@link isServerAvailable} et al.) so a repo-scoped server or per-repo
 * override set from one checkout matches from a sibling worktree, while a value
 * still under a raw checkout path (pre-identity-keying) keeps matching.
 *
 * A plain query (the shared identity options), safe to read inside an
 * `<Activity>`-managed tab — no effects.
 */
export function useRepoKeys(repoPath: string | null): RepoKeys {
  const { data: identity } = useQuery(repoIdentityQueryOptions(repoPath));
  // Stable reference across renders (same repoPath/identity) so it can sit in
  // downstream `useMemo` dependency arrays without churning them.
  return useMemo(() => {
    if (!repoPath) return [];
    return identity && identity !== repoPath
      ? [repoPath, identity]
      : [repoPath];
  }, [repoPath, identity]);
}

/** Whether AI features are shown. False once the user hides them in Settings;
 *  defaults to true while settings load (AI shown unless explicitly hidden). */
export function useAiEnabled(): boolean {
  const settings = useSettings();
  return !settings.data?.hideAi;
}

/** Whether a link preview may contact the linked site. Reads false until the
 *  store answers — the opposite of {@link useAiEnabled}'s optimism, because
 *  guessing wrong here would reach a third-party host the user opted out of;
 *  the query resolves once per session and the card re-renders with the real
 *  value. */
export function useFetchLinkPreviews(): boolean {
  const settings = useSettings();
  return settings.data?.fetchLinkPreviews ?? false;
}

/**
 * Whether the commit/PR generation provider is actually usable: a saved API
 * key for key-based providers (Anthropic/OpenAI/OpenRouter), always true for
 * local ones (Ollama). Optimistic while the keychain read is in flight, so the
 * "Set up AI" prompt only appears once we've confirmed there's no key — it
 * never flashes for an already-configured user.
 */
export function useAiConfigured(): boolean {
  const settings = useSettings();
  const provider = settings.data?.ai.provider ?? "anthropic";
  const needsKey = PROVIDERS_REQUIRING_KEY.includes(provider);
  const secret = useSecretPreview(provider);
  if (!needsKey) return true;
  return secret.isSuccess ? secret.data !== null : true;
}

/**
 * Whether the **review** model (Settings → AI → Review model) is usable: a saved
 * key for key-based providers, always true for local/CLI ones. Mirrors
 * {@link useAiConfigured} but for `reviewAi` — used to gate AI conflict resolution
 * and the Debug-with-AI affordances.
 */
export function useReviewConfigured(): boolean {
  const settings = useSettings();
  const provider = settings.data?.reviewAi.provider ?? "anthropic";
  const needsKey = PROVIDERS_REQUIRING_KEY.includes(provider);
  const secret = useSecretPreview(provider);
  if (!needsKey) return true;
  return secret.isSuccess ? secret.data !== null : true;
}

/**
 * After `mutateAsync(next)` resolves successfully, the settings cache holds that
 * write's committed (healed) snapshot, or the re-read that followed it (which can
 * include a later direct write), unless a newer settings mutation started after
 * it, in which case that newer write's optimistic patch or committed seed wins.
 * Settings' Discard and its next Save build from that cache, so a failed post-save
 * re-read can't leave the pre-save values there.
 */
export function useSaveSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (settings: AppSettings) => saveSettingsMerged(settings),
    // Local settings write — never park it offline.
    networkMode: "always",
    ...settingsSeedCallbacks(queryClient, settingsKeys.settings),
  });
}

/** {@link useSaveSettings} for a patch of fields (see `saveSettingsPatch`): a
 *  toggle sends only what it changed, so a cached snapshot older than the disk
 *  can't write its other fields back. Same seed contract. */
export function useSaveSettingsPatch() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: SettingsPatch) => saveSettingsPatch(patch),
    // Local settings write — never park it offline.
    networkMode: "always",
    ...settingsSeedCallbacks(queryClient, settingsKeys.settings),
  });
}

interface FieldFlipCounters {
  /** Bumped by every flip, so only the field's latest flip acts on a failure. */
  seq: number;
  /** Flips whose write hasn't settled yet. */
  inFlight: number;
}

interface FieldFlips {
  counters: Partial<Record<FlipOwnedField, FieldFlipCounters>>;
  /** What a failure restores, per field. With no flip of a field in flight in
   *  this window, the cached value is the last one this window read or wrote;
   *  another window's write is not seen until a settings re-read. Writes ride
   *  the serialized chain and land in flip order, so every own success
   *  advances it. */
  settled: Partial<Pick<AppSettings, FlipOwnedField>>;
}

/** Per QueryClient, so a client's flips never share a sequence with
 *  another's. */
const fieldFlips = new WeakMap<QueryClient, FieldFlips>();

function fieldFlipsOf(client: QueryClient): FieldFlips {
  let flips = fieldFlips.get(client);
  if (flips === undefined) {
    flips = { counters: {}, settled: {} };
    fieldFlips.set(client, flips);
  }
  return flips;
}

/** The client's flips whose write hasn't settled, every field. */
function flipsInFlight(flips: FieldFlips): number {
  let n = 0;
  for (const c of Object.values(flips.counters)) n += c?.inFlight ?? 0;
  return n;
}

/**
 * Flips one apply-on-change settings field: cancels a settings read in flight,
 * patches only the field in the cache, then writes only the field. Returns
 * false, writing nothing, while the cache is empty or already holds `next`.
 *
 * Only the field's latest flip acts on a failure, so a superseded one neither
 * toasts nor restores. The latest restores the field alone to its settled value,
 * synchronously, only while the cache still shows that flip's value and it
 * differs from the settled one: a re-read that landed another value keeps it,
 * while one that confirmed `next` is restored away until the re-read below
 * lands. It then re-reads settings once, so disk wins (the screen can change
 * once more when that read lands); while another flip is in flight, that flip's
 * settle reconciles instead. `onFailed` gets the value the cache shows once the
 * failure is handled (the settled value when the cache is empty), and
 * `onRollback` runs with the restored value just before a restore (a focus arm
 * rides that commit).
 *
 * Contract: after a failed write the window settles on what's on disk at its
 * next successful settings read. Until then a restore can show an older value,
 * and a caller's follow-up arm can fire on a later transition. While a write is
 * in flight, a settings read another surface starts (an invalidate after the
 * cancel above ran) can land the older value until the write settles.
 */
export function useSettingsFieldFlip<K extends FlipOwnedField>(
  field: K,
  config?: { toastFailure?: boolean },
): (
  next: AppSettings[K],
  options?: {
    onRollback?: (restored: AppSettings[K]) => void;
    onFailed?: (shown: AppSettings[K]) => void;
  },
) => boolean {
  const queryClient = useQueryClient();
  const save = useSaveSettingsPatch();
  const toastFailure = config?.toastFailure ?? false;
  return (next, options) => {
    const cache = queryClient.getQueryData<AppSettings>(settingsKeys.settings);
    if (cache === undefined) return false;
    const previous = cache[field];
    if (Object.is(previous, next)) return false;
    const flips = fieldFlipsOf(queryClient);
    const { settled: settledValues } = flips;
    const flip: FieldFlipCounters = flips.counters[field] ?? {
      seq: 0,
      inFlight: 0,
    };
    flips.counters[field] = flip;
    if (flip.inFlight === 0) settledValues[field] = previous;
    const seq = ++flip.seq;
    flip.inFlight++;
    // A settings read already running would land the old value over the patch.
    void queryClient.cancelQueries({
      queryKey: settingsKeys.settings,
      exact: true,
    });
    const patched: AppSettings = { ...cache };
    patched[field] = next;
    queryClient.setQueryData(settingsKeys.settings, patched);
    // Only the field: the cached snapshot's other fields can be older than disk.
    void save
      .mutateAsync({ [field]: next } as SettingsPatch)
      .then(() => {
        settledValues[field] = next;
      })
      .catch((e: unknown) => {
        if (seq !== flip.seq) return;
        if (toastFailure) toastError(e);
        const settled = settledValues[field] ?? previous;
        const latest = queryClient.getQueryData<AppSettings>(
          settingsKeys.settings,
        );
        const restore =
          latest !== undefined &&
          Object.is(latest[field], next) &&
          !Object.is(next, settled);
        options?.onFailed?.(
          restore || latest === undefined ? settled : latest[field],
        );
        if (restore) {
          options?.onRollback?.(settled);
          const restored: AppSettings = { ...latest };
          restored[field] = settled;
          queryClient.setQueryData(settingsKeys.settings, restored);
        }
        // Disk wins over the settled value, which can predate another window's
        // write. A read landing now would revert another flip's pending patch,
        // so while one is in flight its own settle reconciles instead.
        if (flipsInFlight(flips) > 1) return;
        void queryClient.invalidateQueries(
          { queryKey: settingsKeys.settings, exact: true },
          { cancelRefetch: false },
        );
      })
      .finally(() => {
        flip.inFlight--;
      });
    return true;
  };
}

/**
 * Apply a theme change from any entry point — the Appearance picker and the
 * `cycle-theme` command both go through this, so the two paths can't drift. It
 * flips the field through {@link useSettingsFieldFlip} and applies the theme in
 * the same task, so no frame paints the old one; everything else the cache
 * shows reaches the document through {@link useThemeFollowsSettings}.
 */
export function useApplyTheme() {
  const flipTheme = useSettingsFieldFlip("theme");
  return useCallback(
    (current: AppSettings, next: ThemeSetting) => {
      if (next === current.theme) return;
      if (flipTheme(next)) commitTheme(next);
    },
    [flipTheme],
  );
}

/**
 * Applies every change of the theme the settings cache holds, in a layout
 * effect: a failed flip's restore and every re-read (another window's change
 * included); boot's own settings read reconciles the mirror once in `main.tsx`.
 * A flip applies itself first, so the follower skips a theme already applied.
 * Mounted once per window, at the app root, above every early return.
 */
export function useThemeFollowsSettings() {
  const theme = useSettings().data?.theme;
  useLayoutEffect(() => {
    if (theme !== undefined && theme !== appliedTheme()) commitTheme(theme);
  }, [theme]);
}

export function useAddRecentRepo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (repo: { path: string; name: string }) => addRecentRepo(repo),
    // Local settings write — never park it offline.
    networkMode: "always",
    ...settingsSeedCallbacks(queryClient, settingsKeys.settings),
  });
}

/** Backfills resolved owners + hosts onto the recent-repo records (see
 *  `persistRepoOwners`) so the repo list groups synchronously next open. */
export function usePersistRepoOwners() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      owners: {
        path: string;
        owner: string | null;
        host: string | null;
        provider: string | null;
        repoName: string | null;
      }[],
    ) => persistRepoOwners(owners),
    // Local settings write — never park it offline.
    networkMode: "always",
    ...settingsSeedCallbacks(queryClient, settingsKeys.settings),
  });
}

export function useSetRepoAlias() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { path: string; alias: string }) =>
      setRepoAlias(args.path, args.alias),
    // Local settings write — never park it offline.
    networkMode: "always",
    ...settingsSeedCallbacks(queryClient, settingsKeys.settings),
  });
}

export function useRemoveRecentRepo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (path: string) => removeRecentRepo(path),
    // Local settings write — never park it offline.
    networkMode: "always",
    ...settingsSeedCallbacks(queryClient, settingsKeys.settings),
  });
}

/** Repoints a recent-repo row to a moved folder's new path (see
 *  `relocateRecentRepo`). */
export function useRelocateRecentRepo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { oldPath: string; newPath: string }) =>
      relocateRecentRepo(args.oldPath, args.newPath),
    // Local settings write — never park it offline.
    networkMode: "always",
    ...settingsSeedCallbacks(queryClient, settingsKeys.settings),
  });
}

/** The display alias for a repo path, when one is set. */
export function useRepoAlias(path: string | null): string | undefined {
  const settings = useSettings();
  return settings.data?.recentRepos.find((r) => r.path === path)?.alias;
}

export interface SecretPreview {
  length: number;
  /** e.g. "sk-pro…f3Kd" — enough to recognize a key without exposing it. */
  masked: string;
}

export function useSecretPreview(provider: AiProviderId) {
  return useQuery({
    queryKey: settingsKeys.secret(provider),
    queryFn: async (): Promise<SecretPreview | null> => {
      const value = await getSecret(provider);
      if (!value) return null;
      const prefix = value.slice(0, Math.min(6, value.length));
      const suffix = value.length > 12 ? value.slice(-4) : "";
      return { length: value.length, masked: `${prefix}…${suffix}` };
    },
    networkMode: "always",
  });
}
