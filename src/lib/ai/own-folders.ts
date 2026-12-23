import { isTauri } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import { peekRepoIdentity, repoIdentityStrict } from "@/lib/git/repo-identity";
import { createLocalLinkCleaner, type UserFolders } from "./local-file-links";

let home: string | null = null;
/** The read that `loadHomeFolder` started last. */
let homeRead: Promise<void> | undefined;
const listeners = new Set<() => void>();

/** Reads the user's home folder once, at app start, and tells the subscribers when
 *  it is known. Best effort: until it settles, when it fails and outside Tauri,
 *  `ownFolders` has no home folder. */
export async function loadHomeFolder(): Promise<void> {
  if (!isTauri()) return;
  homeRead = readHomeFolder();
  await homeRead;
}

async function readHomeFolder(): Promise<void> {
  try {
    home = await homeDir();
  } catch {
    // Without it, a run still shortens its own project folders.
    return;
  }
  for (const listener of listeners) listener();
}

/** Calls `listener` when the home folder becomes known. A main checkout learned
 *  later is not announced. */
export function subscribeOwnFolders(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The checkout that a project's common git folder belongs to: the main checkout of
 *  a linked worktree, or the project that holds a submodule. For a submodule in a
 *  linked worktree that is the main checkout, not the worktree. Only peeked: a view
 *  asks during render, and a resolve could remember a folder that is gone by its
 *  path. A run resolves it first, in `foldersKnown`. */
function gitFolderOwner(project: string): string | undefined {
  const identity = peekRepoIdentity(project);
  // The project's own path is the answer for "no repository".
  if (!identity || identity === project) return undefined;
  // A submodule's folder is under the git folder of the checkout that holds it,
  // which for a linked worktree is its own.
  return /^(.+?)[\\/]\.git(?:(?:[\\/]worktrees[\\/][^\\/]+)?[\\/]modules[\\/].+)?$/.exec(
    identity,
  )?.[1];
}

/** Resolves once the lookups that `ownFolders` reads have settled. Every run whose
 *  prose is cleaned awaits it before it starts, so no text is published before its
 *  folders are known. The identity is always asked for: its memo answers a fresh one
 *  at once, and an expired one can be of a repository that stood at this path before.
 *  A failed lookup leaves what `ownFolders` knew: this never rejects. */
export async function foldersKnown(repoPath: string): Promise<void> {
  // The async call turns a synchronous throw into a rejection too.
  const identity = (async () => repoIdentityStrict(repoPath))();
  await Promise.allSettled([homeRead, identity]);
}

/** The folders an AI run's text must not spell out: the ones it works in, the
 *  checkouts their git folders belong to, and the home folder when it is known. */
export function ownFolders(...projects: string[]): UserFolders {
  const owners = projects.map(gitFolderOwner).filter((o) => o !== undefined);
  // Git writes a folder with "/" where the app can hold it with "\".
  const seen = new Set<string>();
  const isNew = (folder: string) => {
    const path = folder.replaceAll("\\", "/").replace(/\/$/, "");
    return !seen.has(path) && !!seen.add(path);
  };
  return {
    projects: projects.filter(isNew),
    checkouts: owners.filter(isNew),
    home,
  };
}

/** Cleans the prose of one AI run, which works in `projects` and awaited
 *  `foldersKnown`. Each call takes a whole text and asks for the folders again, since
 *  a main checkout whose lookup failed then can become known later. */
export function createRunCleaner(
  ...projects: string[]
): (text: string) => string {
  let known = "";
  let clean = (text: string) => text;
  return (text) => {
    const folders = ownFolders(...projects);
    const key = JSON.stringify(folders);
    if (key !== known) {
      known = key;
      clean = createLocalLinkCleaner(folders);
    }
    return clean(text);
  };
}
