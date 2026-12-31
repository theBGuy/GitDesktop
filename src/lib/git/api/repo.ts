import { type AppError, invoke } from "@/lib/tauri/invoke";
import type {
  CommitAuthor,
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
  /** Saved in the new repository's own config, before its first commit; null saves
   *  nothing. */
  identity: CommitAuthor | null;
}

/** `setupError`: what stopped a step after `git init`. The repository exists all the
 *  same, with whatever was done before that step. */
export interface CreatedRepo {
  root: string;
  setupError: AppError | null;
}

export const createRepo = (options: CreateRepoOptions) =>
  invoke<CreatedRepo>("create_repo", { options });

/** Rejects what `createRepo` would refuse before it makes anything, with the same
 *  errors. Writes nothing. */
export const checkNewRepository = (options: CreateRepoOptions) =>
  invoke<void>("check_new_repository", { options });

/** What a folder that isn't a repository is, and what stands in the way of making it one.
 *  `folder`: where the path leads, with links resolved.
 *  `hasFiles`: Git would list something there; empty folders and ignored files don't count.
 *  `above` in `home`: it holds the home folder. In `broken`: the refused `.git` is in a
 *  folder above, and `at` is a resolved path, so never compare it with the path asked about;
 *  `ownerThere`: the repository `worktreeOf` names still exists.
 *  `damagedBare`: laid out like a bare repository, but Git can't read it.
 *  `openable`: every repository inside is a plain, whole one; false once one is bare,
 *  damaged, a linked worktree or a submodule. */
export type FolderCheck =
  | {
      kind: "ready";
      name: string;
      folder: string;
      hasFiles: boolean;
      hasReadme: boolean;
      hasGitignore: boolean;
    }
  | { kind: "repository"; root: string }
  | { kind: "missing" }
  | { kind: "notAFolder" }
  | { kind: "home"; above: boolean }
  | { kind: "drive" }
  | {
      kind: "broken";
      at: string;
      above: boolean;
      isFile: boolean;
      missingTarget: string | null;
      worktreeOf: string | null;
      ownerThere: boolean;
    }
  | { kind: "damagedBare" }
  | {
      kind: "holdsRepositories";
      names: string[];
      total: number;
      openable: boolean;
    };

export interface InitFolderOptions {
  path: string;
  /** The `folder` of the check the user was shown. */
  folder: string;
  defaultBranch: string;
  readme: boolean;
  gitignore: string | null;
}

/** `unwritten`: the one-line reason when the repository exists but a chosen file couldn't
 *  be written. */
export type InitFolderOutcome =
  | { kind: "created"; root: string; unwritten: string | null }
  | { kind: "refused"; check: FolderCheck };

export const gitCheckFolder = (path: string) =>
  invoke<FolderCheck>("git_check_folder", { path });

/** Makes the folder a repository, unless a fresh check answers anything but `ready`, or
 *  `path` leads elsewhere than `folder` by then: that refusal's check is `ready`. The
 *  files in it stay uncommitted. */
export const gitInitFolder = (options: InitFolderOptions) =>
  invoke<InitFolderOutcome>("git_init_folder", { options });

/** `perFolder`: the Git config names an author for certain folders only, and a global name
 *  could win over it there.
 *  `outranked`: Git can't use a name that comes before any the user could type here. */
export type CommitIdentity =
  | { kind: "known" }
  | { kind: "unknown"; perFolder: boolean }
  | { kind: "outranked" };

/** Without an `author`: whether Git has a name and email of its own for a commit there.
 *  With one: whether Git can use that name and email, whatever the folder or the config
 *  says, so it takes no `repoPath`. */
export const gitCommitIdentity = (
  repoPath: string | null,
  author: CommitAuthor | null,
) => invoke<CommitIdentity>("git_commit_identity", { repoPath, author });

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
