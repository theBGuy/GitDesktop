import {
  hashKey,
  type QueryClient,
  queryOptions,
  replaceEqualDeep,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useLayoutEffect, useMemo } from "react";
import { PROVIDERS_REQUIRING_KEY } from "@/lib/ai/providers";
import type { AiProviderId } from "@/lib/ai/types";
import { getSecret } from "@/lib/git/api";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import { useMutation } from "@/lib/started-mutation";
import { appliedTheme, commitTheme, type ThemeSetting } from "@/lib/theme";
import {
  type AppSettings,
  addRecentRepo,
  loadSettings,
  type PATCH_OWNED_SETTINGS,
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
import { isStandIn, isUncheckedSettings } from "./stand-in";
import { settingsDoubt } from "./trust";

export const settingsKeys = {
  settings: ["settings"] as const,
  secret: (provider: AiProviderId) => ["secret-present", provider] as const,
};

/** How often settings in doubt are read again. Each read looks at the file, so one that was
 *  put back, or answered in another window, ends the doubt here too. */
export const STAND_IN_REREAD_MS = 3000;

const MARKS = [isStandIn, isUncheckedSettings];

/** react-query's own sharing copies string keys only, so it would drop a stand-in's mark or
 *  the "unchecked" stamp, or keep either on settings that equal the marked ones. */
function shareSettings(before: unknown, next: unknown) {
  const shared = replaceEqualDeep(before, next);
  const [was, is] = [before, next].map((one) =>
    MARKS.map((has) => has(one as AppSettings)),
  );
  if (shared === before)
    return was.every((has, i) => has === is[i]) ? before : next;
  return is.includes(true) ? next : shared;
}

/** Every read of the settings: the options of the last one count for all. */
export const settingsOptions = queryOptions({
  queryKey: settingsKeys.settings,
  queryFn: loadSettings,
  staleTime: Number.POSITIVE_INFINITY,
  // Local reads (the settings store, the OS keychain) must not park on
  // react-query's default "online" mode offline; the same holds for every
  // `networkMode` in this file.
  networkMode: "always",
  structuralSharing: shareSettings,
});

export function useSettings() {
  return useQuery({
    ...settingsOptions,
    refetchInterval: ({ state }) =>
      settingsDoubt(state.data) ? STAND_IN_REREAD_MS : false,
    refetchIntervalInBackground: true,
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
 *  the card re-renders with the real value. Settings in doubt read false too. */
export function useFetchLinkPreviews(): boolean {
  const { data: settings } = useSettings();
  if (!settings || settingsDoubt(settings)) return false;
  return settings.fetchLinkPreviews;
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

/** A field outside the list fails here, so no whole-snapshot save can write it. */
type WriterField = (typeof PATCH_OWNED_SETTINGS)[number];

interface FieldWrites {
  /** Bumped by every write of the field. */
  seq: number;
  /** Writes not yet settled, oldest first. */
  pending: { seq: number; value: unknown }[];
  /** Disk's value as far as this window knows: re-based from the cache when
   *  the field is not held, then advanced by each success no newer success has
   *  advanced it past. Writes land on disk in start order (the serialized
   *  settings chain), but their promises can resolve out of it. */
  settled: unknown;
  settledSeq: number;
  /** The settings read in flight when the field's last write settled (its
   *  retryer promise), or null. It may carry a value from before that settle,
   *  a staged write's included, so the field stays held until it lands. */
  awaitedRead: Promise<unknown> | null;
  read: (settings: AppSettings) => unknown;
  same: (a: unknown, b: unknown) => boolean;
}

interface ClientWrites {
  fields: Map<WriterField, FieldWrites>;
  stop: (() => void) | null;
}

function isHeld(field: FieldWrites): boolean {
  return field.pending.length > 0 || field.awaitedRead !== null;
}

/** Per QueryClient, so a test's fresh client starts clean. */
const fieldWrites = new WeakMap<QueryClient, ClientWrites>();

function clientWrites(queryClient: QueryClient): ClientWrites {
  let writes = fieldWrites.get(queryClient);
  if (writes === undefined) {
    writes = { fields: new Map(), stop: null };
    fieldWrites.set(queryClient, writes);
  }
  return writes;
}

/** The value the cache owes a field: its newest pending write's, unless a
 *  newer write already succeeded, else the settled one. */
function owedValue(field: FieldWrites): unknown {
  const newest = field.pending.at(-1);
  return newest !== undefined && newest.seq > field.settledSeq
    ? newest.value
    : field.settled;
}

const SETTINGS_HASH = hashKey(settingsKeys.settings);

/** The settings read in flight right now, or null. */
function readInFlight(queryClient: QueryClient): Promise<unknown> | null {
  const query = queryClient.getQueryCache().get<AppSettings>(SETTINGS_HASH);
  if (query === undefined || query.state.fetchStatus === "idle") return null;
  return query.promise ?? null;
}

/** While any field is held, every settings cache update (a read, another
 *  writer's seed or patch) gets each held field's owed value put back inside
 *  the same notify batch, so no observer renders the value it carried. A
 *  field's awaited read retires once the query is idle or fetching another
 *  read (a cancel-and-refetch drops the awaited one's data unread). */
function holdFields(queryClient: QueryClient, writes: ClientWrites) {
  if (writes.stop !== null) return;
  // The put-backs below notify this listener again; the outer pass re-reads
  // the cache per field, so a nested pass would only release fields early.
  let applying = false;
  writes.stop = queryClient.getQueryCache().subscribe((event) => {
    if (applying || event.query.queryHash !== SETTINGS_HASH) return;
    if (event.type === "removed") {
      for (const field of writes.fields.values()) field.awaitedRead = null;
      releaseIfIdle(writes);
      return;
    }
    if (event.type !== "updated") return;
    applying = true;
    try {
      putBack(queryClient, writes);
    } finally {
      applying = false;
    }
    const inFlight = readInFlight(queryClient);
    for (const field of writes.fields.values())
      if (field.awaitedRead !== null && field.awaitedRead !== inFlight)
        field.awaitedRead = null;
    releaseIfIdle(writes);
  });
}

function putBack(queryClient: QueryClient, writes: ClientWrites) {
  for (const [name, field] of writes.fields) {
    if (!isHeld(field)) continue;
    const data = queryClient.getQueryData<AppSettings>(settingsKeys.settings);
    if (data === undefined) return;
    const value = owedValue(field);
    if (field.same(field.read(data), value)) continue;
    queryClient.setQueryData(settingsKeys.settings, {
      ...data,
      [name]: value,
    });
  }
}

function releaseIfIdle(writes: ClientWrites) {
  for (const field of writes.fields.values()) if (isHeld(field)) return;
  writes.stop?.();
  writes.stop = null;
}

export interface SettingsFieldWriterOptions<K extends WriterField> {
  /** The field as its readers see it (healed). Defaults to the raw value. */
  read?: (settings: AppSettings) => AppSettings[K];
  /** Defaults to `Object.is`. */
  same?: (a: AppSettings[K], b: AppSettings[K]) => boolean;
  /** Runs once the write goes ahead, before the cache patch. */
  onApply?: (next: AppSettings[K]) => void;
  /** Runs with the value a failed write restores, before the restore's cache
   *  write, so work armed for that commit rides it. */
  onRestore?: (restored: AppSettings[K]) => void;
  onError?: (e: unknown) => void;
}

/**
 * An optimistic writer for one app-wide settings field: it patches the cache,
 * then writes only the field ({@link useSaveSettingsPatch}). Until the field's
 * last write settles and the settings read running at that settle lands, the
 * cache keeps the field's owed value whatever lands there (the newest pending
 * write's unless a newer write succeeded, else the settled one), so every
 * reader and the next write derive from it. A failure restores that value,
 * synchronously and onto the cache's latest snapshot, never by a refetch: an
 * older write still pending when a newer one fails is that value, unless a
 * write newer than it succeeded. The field must be in
 * `PATCH_OWNED_SETTINGS` (api.ts), so no whole-snapshot save writes it.
 *
 * @returns a setter answering whether it wrote: false while no settings are
 *   cached or when the field already reads `next`.
 */
export function useSettingsFieldWriter<K extends WriterField>(
  name: K,
  options: SettingsFieldWriterOptions<K> = {},
): (next: AppSettings[K]) => boolean {
  const queryClient = useQueryClient();
  const save = useSaveSettingsPatch();
  const read = (options.read ?? ((s: AppSettings) => s[name])) as (
    settings: AppSettings,
  ) => unknown;
  const same = (options.same ?? Object.is) as (
    a: unknown,
    b: unknown,
  ) => boolean;
  const { onApply, onRestore, onError } = options;
  return (next) => {
    const current = queryClient.getQueryData<AppSettings>(
      settingsKeys.settings,
    );
    if (current === undefined) return false;
    const previous = read(current);
    if (same(previous, next)) return false;
    const writes = clientWrites(queryClient);
    const field: FieldWrites = writes.fields.get(name) ?? {
      seq: 0,
      pending: [],
      settled: previous,
      settledSeq: 0,
      awaitedRead: null,
      read,
      same,
    };
    writes.fields.set(name, field);
    field.read = read;
    field.same = same;
    // Unheld, the cache holds disk's value unless another window wrote the
    // field.
    if (!isHeld(field)) {
      field.settled = previous;
      field.settledSeq = field.seq;
    }
    const seq = ++field.seq;
    field.pending.push({ seq, value: next });
    // This writer cancels no running settings read: it may be another view's
    // refresh, whose other fields must land; the hold puts this one back. The
    // newest write's success re-read (the seed's invalidate) does replace it.
    holdFields(queryClient, writes);
    onApply?.(next);
    queryClient.setQueryData(settingsKeys.settings, {
      ...current,
      [name]: next,
    });
    const settle = () => {
      field.pending = field.pending.filter((p) => p.seq !== seq);
      // A read started after this settle reads committed disk; one already
      // running may not have, so the field stays held until it lands.
      if (field.pending.length === 0)
        field.awaitedRead = readInFlight(queryClient);
    };
    // Only the field: the cached snapshot's other fields can be older than disk.
    void save.mutateAsync({ [name]: next } as SettingsPatch).then(
      () => {
        if (seq > field.settledSeq) {
          field.settled = next;
          field.settledSeq = seq;
        }
        settle();
        releaseIfIdle(writes);
      },
      (e: unknown) => {
        const owedBefore = owedValue(field);
        settle();
        onError?.(e);
        const restored = owedValue(field);
        const latest = queryClient.getQueryData<AppSettings>(
          settingsKeys.settings,
        );
        // With no cached settings (removed or reset), the side effects still
        // follow what the field owed, and the next read brings disk's value; a
        // cache write here would recreate the query.
        const shown = latest === undefined ? owedBefore : read(latest);
        if (same(shown, restored)) {
          releaseIfIdle(writes);
          return;
        }
        onRestore?.(restored as AppSettings[K]);
        // Only this field: a concurrent settings change keeps its own value.
        if (latest !== undefined)
          queryClient.setQueryData(settingsKeys.settings, {
            ...latest,
            [name]: restored,
          });
        releaseIfIdle(writes);
      },
    );
    return true;
  };
}

/**
 * Apply a theme change from any entry point — the Appearance picker and the
 * `cycle-theme` command both go through this, so the two paths can't drift. It
 * optimistically patches the settings cache (so a bound `<Select>` reflects the
 * choice immediately, not a refetch later), writes only the theme, and applies
 * the DOM class; a failed write restores the field and the class to the value
 * {@link useSettingsFieldWriter} restores. Answers whether it wrote: false
 * while no settings are cached or when the theme already reads `next`.
 */
export function useApplyTheme() {
  const write = useSettingsFieldWriter("theme", {
    onApply: commitTheme,
    onRestore: commitTheme,
  });
  return (next: ThemeSetting): boolean => write(next);
}

/**
 * Applies every change of the theme the settings cache holds, in a layout
 * effect: every re-read (another window's change included); boot's own
 * settings read reconciles the mirror once in `main.tsx`. {@link useApplyTheme}
 * applies its own write and restore first, so the follower skips a theme
 * already applied. Mounted once per window, at the app root, above every early
 * return.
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
