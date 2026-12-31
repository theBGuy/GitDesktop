import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { useSettings } from "@/lib/settings/queries";
import { useMutation } from "@/lib/started-mutation";
import {
  EMPTY_SYNTAX,
  loadSharedSyntax,
  mergeSyntax,
  type SyntaxChange,
  type SyntaxConfig,
  saveSharedSyntax,
} from "./store";

const sharedSyntaxKey = (repo: string) => ["syntax-shared", repo] as const;

/** The repo's committed `.gitdesktop/syntax.json` (shared scope). */
export function useSharedSyntax(repo: string | null) {
  return useQuery({
    queryKey: sharedSyntaxKey(repo ?? ""),
    queryFn: () => loadSharedSyntax(repo as string),
    enabled: Boolean(repo),
    // The file can change under us (pull, branch switch); refetch on focus.
    staleTime: 30_000,
    // A local file read: react-query's default "online" mode would park it offline.
    networkMode: "always",
  });
}

/** Makes one change to the repo's shared config. The scope runs these writes one
 *  after another, whichever instance of the hook started them. */
export function useSaveSharedSyntax(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    // Detaches a running write when the repository changes. Without it that write
    // would take the new repository's scope, and another instance's write that
    // waits for it would never run.
    mutationKey: ["syntax-shared-save", repo],
    scope: { id: `syntax-shared-save:${repo}` },
    mutationFn: (change: SyntaxChange) => saveSharedSyntax(repo, change),
    // Local file write — never park it offline.
    networkMode: "always",
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: sharedSyntaxKey(repo) }),
  });
}

/**
 * Effective syntax used by every diff: the repo's shared config providing
 * team defaults, with the user's personal (global settings) config winning on
 * conflict. Memoized so its identity is stable between renders (the diff build
 * depends on it).
 */
export function useEffectiveSyntax(repo: string | null): SyntaxConfig {
  const settings = useSettings();
  const shared = useSharedSyntax(repo);
  const personalMap = settings.data?.syntaxMap;
  const personalLangs = settings.data?.customLanguages;
  const sharedData = shared.data;
  return useMemo(
    () =>
      mergeSyntax(sharedData ?? EMPTY_SYNTAX, {
        syntaxMap: personalMap ?? {},
        customLanguages: personalLangs ?? [],
      }),
    [sharedData, personalMap, personalLangs],
  );
}
