/** From a drive or a share. Read from the path itself: on Windows a container's agent names
 *  Linux paths. */
const isWindowsPath = (path: string) => /^([a-z]:|[\\/])[\\/]/i.test(path);

/** An absolute path for comparing: only Windows takes two spellings for one name. */
export const comparable = (path: string): string =>
  isWindowsPath(path) ? path.replaceAll("\\", "/").toLowerCase() : path;

/** A path as the reader knows it: relative to the session's folder, whichever way the CLI
 *  spelled it. A path outside the folder stays as it came. */
export function shownPath(path: string, folders: readonly string[]): string {
  for (const folder of folders) {
    const base = `${comparable(folder).replace(/\/+$/, "")}/`;
    if (base !== "/" && comparable(path).startsWith(base)) {
      // In lower case a name can have another length.
      const own = path.slice(folder.replace(/[\\/]+$/, "").length + 1);
      return isWindowsPath(path) ? own.replaceAll("\\", "/") : own;
    }
  }
  return path;
}

/** Between the two names of a file that an edit request moves; the drivers write it. */
const MOVED_TO = " (moved to ";

/** A file as an edit request lists it: `old (moved to new)`, `old (deleted)` or its path. */
export const shownFile = (line: string, folders: readonly string[]): string =>
  line
    .split(MOVED_TO)
    .map((name) => shownPath(name, folders))
    .join(MOVED_TO);

const lastSlash = (path: string) =>
  Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));

export const baseName = (path: string) => path.slice(lastSlash(path) + 1);

/** "" for a file at the root. */
export const dirName = (path: string) =>
  path.slice(0, Math.max(lastSlash(path), 0));
