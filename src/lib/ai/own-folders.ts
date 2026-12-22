import { isTauri } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import type { UserFolders } from "./local-file-links";

let home: string | null = null;

/** Reads the user's home folder once, at app start. Best effort: until it settles,
 *  when it fails and outside Tauri, `ownFolders` has no home folder. */
export async function loadHomeFolder(): Promise<void> {
  if (!isTauri()) return;
  try {
    home = await homeDir();
  } catch {
    // Without it, a run still shortens its own project folders.
  }
}

/** The folders an AI run's text must not spell out: the ones it works in, and the
 *  home folder when it is known. */
export const ownFolders = (...projects: string[]): UserFolders => ({
  projects,
  home,
});
