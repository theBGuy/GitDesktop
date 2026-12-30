import {
  type QueryClient,
  type QueryFilters,
  queryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMutation } from "@/lib/started-mutation";
import * as api from "../api";

export function useGlobalIdentity() {
  return useQuery({
    queryKey: ["global-identity"] as const,
    queryFn: api.gitGlobalIdentity,
    // Local reads must not park on react-query's default "online" mode offline;
    // the same holds for every `networkMode` in this file.
    networkMode: "always",
  });
}

/** Whether Git can put a name and email on a commit made in `repoPath`, a folder that need
 *  not exist yet; null asks without one. */
export const commitIdentityOptions = (repoPath: string | null) =>
  queryOptions({
    queryKey: ["commit-identity", repoPath] as const,
    queryFn: () => api.gitCommitIdentity(repoPath, null),
    networkMode: "always",
    // The config can change outside the app at any time, so an old answer proves nothing.
    staleTime: 0,
  });

/** Reads what `filters` matches again, reads under way included: an invalidation alone
 *  joins a first read, whose answer can be from before the change. Never rejects. */
async function readAgain(queryClient: QueryClient, filters: QueryFilters) {
  await queryClient.cancelQueries(filters);
  await queryClient.invalidateQueries(filters);
}

export function useSetGlobalIdentity() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { name: string; email: string }) =>
      api.gitSetGlobalIdentity(args.name, args.email),
    // Local git-config write — never park it offline.
    networkMode: "always",
    onSettled: () => {
      // Any repository without an identity of its own takes the global one. Not awaited:
      // a create waits for this save, and it doesn't rest on these reads.
      void readAgain(queryClient, {
        predicate: ({ queryKey }) =>
          queryKey[0] === "repo" && queryKey[2] === "user-identity",
      });
      return Promise.all([
        readAgain(queryClient, { queryKey: ["global-identity"] }),
        readAgain(queryClient, { queryKey: ["commit-identity"] }),
      ]);
    },
  });
}

/** The global `init.defaultBranch` — the branch `git init` gives new repos
 *  (empty string when unset). */
export function useGlobalDefaultBranch() {
  return useQuery({
    queryKey: ["global-default-branch"] as const,
    queryFn: api.gitGlobalDefaultBranch,
    networkMode: "always",
  });
}

export function useSetGlobalDefaultBranch() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (branch: string) => api.gitSetGlobalDefaultBranch(branch),
    // Local git-config write — never park it offline.
    networkMode: "always",
    onSettled: () =>
      readAgain(queryClient, { queryKey: ["global-default-branch"] }),
  });
}

/** The global line-ending policy (`core.autocrlf`): "true" | "input" | "false"
 *  | "" (unset). */
export function useGlobalAutocrlf() {
  return useQuery({
    queryKey: ["global-autocrlf"] as const,
    queryFn: api.gitGlobalAutocrlf,
    networkMode: "always",
  });
}

export function useSetGlobalAutocrlf() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (value: string) => api.gitSetGlobalAutocrlf(value),
    // Local git-config write — never park it offline.
    networkMode: "always",
    onSettled: () => readAgain(queryClient, { queryKey: ["global-autocrlf"] }),
  });
}

export function useUserIdentity(repo: string) {
  return useQuery({
    queryKey: ["repo", repo, "user-identity"] as const,
    queryFn: () => api.gitUserIdentity(repo),
    staleTime: 5 * 60_000,
    networkMode: "always",
  });
}

/** The repo-local identity override (empty name/email = no override). */
export function useLocalIdentity(repo: string) {
  return useQuery({
    queryKey: ["repo", repo, "local-identity"] as const,
    queryFn: () => api.gitLocalIdentity(repo),
    networkMode: "always",
  });
}

export function useSetLocalIdentity(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { name: string; email: string }) =>
      api.gitSetLocalIdentity(repo, args.name, args.email),
    // Local git-config write — never park it offline.
    networkMode: "always",
    onSettled: () => {
      void readAgain(queryClient, {
        queryKey: ["repo", repo, "local-identity"],
      });
      // The effective identity (used for co-author suggestions) changes too.
      void readAgain(queryClient, {
        queryKey: ["repo", repo, "user-identity"],
      });
    },
  });
}
