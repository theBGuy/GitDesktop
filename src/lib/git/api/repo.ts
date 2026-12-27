import { invoke } from "@/lib/tauri/invoke";
import type {
  ForgeProvider,
  GitInfo,
  RemoteLens,
  RepoInfo,
  RepoOrigin,
} from "../types";

export const checkGitInstalled = () => invoke<GitInfo>("check_git_installed");

export const validateRepo = (path: string) =>
  invoke<RepoInfo>("validate_repo", { path });

/** Whether a path is still a directory on disk — a bare fs check, no git. Lets a
 *  deleted checkout be named as such instead of surfacing as whatever the
 *  repo-scoped read failed with. */
export const pathIsDir = (path: string) =>
  invoke<boolean>("path_is_dir", { path });

/** The checkout's origin host, namespace path, web authority and detection
 *  verdict, each `""` when unknown. Proves a checkout really is a given
 *  repository where a recents match key cannot: that key keeps only the segment
 *  before the repo name, and its host is a stored value that goes stale the
 *  moment a remote is re-pointed. `remote: "upstream"` reads that remote's host,
 *  path and authority (the verdict stays origin's): every axis `""` means the
 *  remote is absent, and any other failure rejects, where the origin read
 *  answers `""` axes for every failure. `fresh` asks git itself, past the
 *  backend's few seconds of remembered remotes. */
export const repoOriginPath = (
  repoPath: string,
  remote?: RemoteLens,
  { fresh = false }: { fresh?: boolean } = {},
) =>
  invoke<RepoOrigin>("repo_origin_path", {
    repoPath,
    remote: remote ?? null,
    ...(fresh ? { fresh } : {}),
  });

/** `originRemote` names the new remote `origin`, whatever the user's Git setting
 *  (`clone.defaultRemoteName`) says. */
export const cloneRepo = (
  url: string,
  parentDir: string,
  dirName?: string,
  recurseSubmodules = false,
  originRemote = false,
) =>
  invoke<string>("clone_repo", {
    url,
    parentDir,
    dirName: dirName ?? null,
    recurseSubmodules,
    originRemote,
  });

export interface CreateRepoOptions {
  name: string;
  description: string;
  parentDir: string;
  initReadme: boolean;
  gitignore: string | null;
  license: string | null;
  defaultBranch: string;
}

export const createRepo = (options: CreateRepoOptions) =>
  invoke<string>("create_repo", { options });

/** Moves a repository folder to the OS recycle bin. */
export const deleteRepoFolder = (path: string) =>
  invoke<void>("delete_repo_folder", { path });

/** The repo's web URL on its provider (GitHub or GitLab). `lens` picks which
 *  remote answers on a GitHub fork — omitted (the default) is the fork itself,
 *  `"upstream"` the parent. GitLab and Bitbucket have one repo and ignore it. */
export const forgeRepoUrl = (repoPath: string, lens?: RemoteLens) =>
  invoke<string>("forge_repo_url", { repoPath, lens: lens ?? null });

export type WebLinkTarget =
  | { kind: "commit"; sha: string }
  | { kind: "branch"; name: string }
  | { kind: "compare"; base: string; head: string };

/** One configured remote. `provider` is null when its URL alone can't name an
 *  address; `lookup` then says the backend may ask `gh` for it on a click. */
export interface WebRemote {
  name: string;
  provider: ForgeProvider | null;
  lookup: boolean;
}

/** Every configured remote, in git's order. Local reads only. */
export const forgeWebRemotes = (repoPath: string) =>
  invoke<WebRemote[]>("forge_web_remotes", { repoPath });

/** The browser address of a commit, branch or comparison on `remote`. Names are
 *  the ones the remote uses, unencoded and without `refs/heads/`. */
export const forgeWebLink = (
  repoPath: string,
  remote: string,
  target: WebLinkTarget,
) => invoke<string>("forge_web_link", { repoPath, remote, target });

/** A repo's visibility probe: visibility (lowercase "public" | "private" | "internal")
 *  plus fork provenance, in one round-trip. `isFork` is set only on positive API
 *  evidence; `parent` is the upstream slug when supplied. Rejects when visibility is
 *  undeterminable (no remote / no auth / API failure) — callers treat a rejection as
 *  "leave the persisted values alone". */
export interface RepoVisibility {
  visibility: string;
  isFork: boolean;
  parent: string | null;
}

export const forgeRepoVisibility = (repoPath: string) =>
  invoke<RepoVisibility>("forge_repo_visibility", { repoPath });

/** Clone a repo for a provider, supplying provider auth that plain `git clone`
 *  lacks (a private GitLab repo authenticates via glab's token). Returns the
 *  cloned path. */
export const forgeClone = (
  provider: ForgeProvider,
  url: string,
  parentDir: string,
  dirName?: string,
  recurseSubmodules = false,
) =>
  invoke<string>("forge_clone", {
    provider,
    url,
    parentDir,
    dirName: dirName ?? null,
    recurseSubmodules,
  });
