import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { PROVIDERS_REQUIRING_KEY } from "@/lib/ai/providers";
import type { AiProviderId } from "@/lib/ai/types";
import { getSecret } from "@/lib/git/api";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import { useMutation } from "@/lib/started-mutation";
import { commitTheme, type ThemeSetting } from "@/lib/theme";
import {
  type AppSettings,
  addRecentRepo,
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

/**
 * Apply a theme change from any entry point — the Appearance picker and the
 * `cycle-theme` command both go through this, so the two paths can't drift. It
 * optimistically patches the settings cache (so a bound `<Select>` reflects the
 * choice immediately, not a refetch later), persists it, applies the DOM class,
 * and rolls all three back if the store write throws. On success
 * `useSaveSettings` seeds the committed snapshot, unless a newer settings write
 * started since, and its invalidate reconciles the rest.
 */
export function useApplyTheme() {
  const queryClient = useQueryClient();
  const saveSettings = useSaveSettings();
  return useCallback(
    (current: AppSettings, next: ThemeSetting) => {
      if (next === current.theme) return;
      const updated = { ...current, theme: next };
      queryClient.setQueryData(settingsKeys.settings, updated);
      commitTheme(next);
      void saveSettings.mutateAsync(updated).catch(() => {
        // Only roll back if this call's change is still the latest: otherwise a
        // late-failing earlier write would stomp a newer successful one (two
        // fast cycles where the first write rejects after the second lands).
        const latest = queryClient.getQueryData<AppSettings>(
          settingsKeys.settings,
        );
        if (latest?.theme !== next) return;
        // Only this field: a concurrent settings change keeps its own value.
        queryClient.setQueryData(settingsKeys.settings, {
          ...latest,
          theme: current.theme,
        });
        commitTheme(current.theme);
      });
    },
    [queryClient, saveSettings],
  );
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
