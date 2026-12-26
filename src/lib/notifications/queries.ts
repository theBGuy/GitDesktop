import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRepoIdentity } from "@/lib/git/queries";
import { useMutation } from "@/lib/started-mutation";
import { rereadWhileUnread } from "@/lib/unread-store";
import {
  clearNotificationOverride,
  loadNotificationOverrides,
  overrideEntry,
  type RepoNotificationOverride,
  saveRepoNotificationOverride,
} from "./overrides";

export const notificationOverridesKey = ["notification-overrides"] as const;

export function useNotificationOverrides() {
  return useQuery({
    queryKey: notificationOverridesKey,
    queryFn: loadNotificationOverrides,
    // Local plugin-store read: the default online mode PARKS it while the OS
    // reports no connection, and every override-gated surface wedges.
    networkMode: "always",
    ...rereadWhileUnread,
  });
}

/** The open repo's override (undefined while loading or when none). Keyed by the
 *  repo's worktree-stable identity, falling back to the raw path while that
 *  resolves, once it has failed for good, and for entries still stored under it. */
export function useRepoNotificationOverride(
  repoPath: string,
): RepoNotificationOverride | undefined {
  const overrides = useNotificationOverrides();
  const identity = useRepoIdentity(repoPath).data;
  if (!overrides.data) return undefined;
  return overrideEntry(overrides.data, identity ?? repoPath, repoPath);
}

export function useSaveRepoNotificationOverride(repoPath: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (override: RepoNotificationOverride) =>
      saveRepoNotificationOverride(repoPath, override),
    // Local plugin-store write — never park it offline (see the query above).
    networkMode: "always",
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: notificationOverridesKey }),
  });
}

export function useClearNotificationOverride() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (repoKey: string) => clearNotificationOverride(repoKey),
    // Local plugin-store write — never park it offline (see the query above).
    networkMode: "always",
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: notificationOverridesKey }),
  });
}
