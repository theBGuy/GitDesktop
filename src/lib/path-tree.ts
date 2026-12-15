/** A directory row of a compacted path tree. */
export interface PathTreeFolderRow {
  kind: "folder";
  /** Full directory path of the node's DEEPEST segment (e.g.
   *  "src/features/repository") — the collapse identity. Stable when compaction
   *  changes as siblings appear and disappear. */
  path: string;
  /** Compacted label relative to the parent (e.g. "features/repository"). */
  label: string;
  depth: number;
  /** Total descendant leaves, including those hidden under nested collapse. */
  fileCount: number;
}

/** A file row of a compacted path tree, carrying the caller's own item. */
export interface PathTreeLeafRow<T> {
  kind: "leaf";
  item: T;
  depth: number;
}

export type PathTreeRow<T> = PathTreeFolderRow | PathTreeLeafRow<T>;

/**
 * Last path segment ("src/lib/x.ts" → "x.ts"). Splits on "/" ALONE: these are
 * git repo paths, where "\" is a legal POSIX filename character, and this helper
 * DISCARDS the prefix — splitting on "\" too would drop half of `foo\bar.ts` and
 * collide it with a real `bar.ts`. Truncating displays like `PathText` may treat
 * both as separators because they keep both sides. `checkout-copy.ts`'s
 * `baseName` splits the same way for its own domain (git-reported worktree
 * paths) — a shared spelling, not a shared contract, so keep them separate.
 * A path ending in "/" (git status's untracked directory, such as a nested
 * repository) is one leaf whose name keeps the slash: "a/sub/" → "sub/".
 */
export function pathBasename(path: string): string {
  const cut = path.lastIndexOf("/", path.length - 2);
  return cut === -1 ? path : path.slice(cut + 1);
}

/** The directories a leaf sits under, outermost first; a trailing "/" belongs
 *  to the leaf's own name, never to a directory of its own. */
function leafDirs(path: string): string[] {
  const body = path.endsWith("/") ? path.slice(0, -1) : path;
  return body.split("/").slice(0, -1);
}

/** Hoisted: a per-comparison collator is the expensive half of a sort this size. */
const NAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

/** Numeric-aware, case-insensitive name order — "file2" before "file10". */
function compareNames(a: string, b: string): number {
  return NAME_COLLATOR.compare(a, b);
}

interface DirNode<T> {
  /** Full path of this directory ("" at the root). */
  path: string;
  dirs: Map<string, DirNode<T>>;
  leaves: T[];
  /** Descendant leaves, counted as the tree is built. */
  count: number;
}

/**
 * Builds a compacted directory tree over `items`' slash-separated paths and
 * flattens it to render-order rows, omitting descendants of folders whose
 * `path` is in `collapsed` (a collapsed folder row itself still appears, with
 * its full `fileCount`). Folders sort before leaves, both by name.
 *
 * Compaction is the VS Code SCM shape: a directory holding one subdirectory and
 * no files of its own merges into it, so one ROW can span several path segments
 * and `depth` counts rows, not segments.
 */
export function flattenPathTree<T>(
  items: T[],
  getPath: (item: T) => string,
  collapsed: ReadonlySet<string>,
): PathTreeRow<T>[] {
  const root: DirNode<T> = {
    path: "",
    dirs: new Map(),
    leaves: [],
    count: 0,
  };
  for (const item of items) {
    let node = root;
    node.count++;
    for (const name of leafDirs(getPath(item))) {
      let child = node.dirs.get(name);
      if (!child) {
        child = {
          path: node.path ? `${node.path}/${name}` : name,
          dirs: new Map(),
          leaves: [],
          count: 0,
        };
        node.dirs.set(name, child);
      }
      child.count++;
      node = child;
    }
    node.leaves.push(item);
  }

  const rows: PathTreeRow<T>[] = [];
  const emit = (node: DirNode<T>, depth: number) => {
    const dirs = [...node.dirs.entries()].toSorted((a, b) =>
      compareNames(a[0], b[0]),
    );
    for (const [name, child] of dirs) {
      let folder = child;
      let label = name;
      // A collapsed node ends its chain: compacting THROUGH it would re-key the
      // row to a deeper path, and the row would render expanded again.
      while (
        folder.leaves.length === 0 &&
        folder.dirs.size === 1 &&
        !collapsed.has(folder.path)
      ) {
        const [onlyName, only] = [...folder.dirs.entries()][0];
        label = `${label}/${onlyName}`;
        folder = only;
      }
      rows.push({
        kind: "folder",
        path: folder.path,
        label,
        depth,
        fileCount: folder.count,
      });
      if (!collapsed.has(folder.path)) emit(folder, depth + 1);
    }
    const leaves = node.leaves.toSorted((a, b) =>
      compareNames(pathBasename(getPath(a)), pathBasename(getPath(b))),
    );
    for (const item of leaves) rows.push({ kind: "leaf", item, depth });
  };
  emit(root, 0);
  return rows;
}

/** Indent per tree depth, shared by the Changes list and the file rails. */
export const TREE_INDENT_PX = 12;

/** What the tree walk reads of one nav row. */
export interface TreeRowInfo {
  folder: boolean;
  depth: number;
  collapsed: boolean;
}

export type TreeArrowStep =
  | { type: "toggle" }
  | { type: "move"; index: number }
  | null;

/**
 * Left/Right over a flattened tree's nav rows. Right: a collapsed folder
 * toggles, an open folder moves to the next row when that row is deeper,
 * anything else is null. Left: an open folder toggles; any other row moves to
 * the nearest EARLIER folder row with a smaller depth, or null when there is
 * none.
 */
export function treeArrowStep(
  length: number,
  rowAt: (index: number) => TreeRowInfo,
  index: number,
  key: "ArrowLeft" | "ArrowRight",
): TreeArrowStep {
  const row = rowAt(index);
  if (key === "ArrowRight") {
    if (!row.folder) return null;
    if (row.collapsed) return { type: "toggle" };
    if (index + 1 < length && rowAt(index + 1).depth > row.depth)
      return { type: "move", index: index + 1 };
    return null;
  }
  if (row.folder && !row.collapsed) return { type: "toggle" };
  for (let i = index - 1; i >= 0; i--) {
    const candidate = rowAt(i);
    if (candidate.folder && candidate.depth < row.depth)
      return { type: "move", index: i };
  }
  return null;
}

/**
 * The shallowest directory of a folder row's compacted chain: `path` with
 * `label`'s extra segments removed. The head is the row's React key because
 * it stays stable as the chain grows or shrinks below it. It changes when
 * compaction absorbs the head into its parent.
 */
export function folderChainHead(row: { path: string; label: string }): string {
  const extra = row.label.split("/").length - 1;
  if (extra === 0) return row.path;
  const segments = row.path.split("/");
  return segments.slice(0, segments.length - extra).join("/");
}

/** The collapsed folder ROW hiding `path`: its outermost collapsed ancestor
 *  directory, else null. A leaf "a/sub/" sits under "a" alone. */
export function hidingFolder(
  path: string,
  collapsed: ReadonlySet<string>,
): string | null {
  let dir = "";
  for (const name of leafDirs(path)) {
    dir = dir ? `${dir}/${name}` : name;
    if (collapsed.has(dir)) return dir;
  }
  return null;
}

/** Whether `path` sits strictly inside directory `dir`. A path ending in "/" is
 *  a leaf of its parent, so "sub/" is not inside "sub" while "sub/x.ts" is. */
export function isInsideFolder(path: string, dir: string): boolean {
  return path.length > dir.length + 1 && path.startsWith(`${dir}/`);
}

/**
 * A folder row's accessible name: the full directory path (two compacted rows
 * can share a display label), its file count and, unless `withState` is false,
 * its state. A row whose `aria-expanded` carries the state passes false.
 */
export function folderRowLabel(
  path: string,
  fileCount: number,
  collapsed: boolean,
  withState = true,
): string {
  const name = `${path} — ${fileCount} ${fileCount === 1 ? "file" : "files"}`;
  return withState ? `${name}, ${collapsed ? "collapsed" : "expanded"}` : name;
}

const NO_FOLDS: ReadonlySet<string> = new Set();

/**
 * `items` in tree render order: the leaf items of an unfolded
 * `flattenPathTree`, in row order. Idempotent, and any subsequence of its
 * result is already in tree order (the sorts are stable and a directory's
 * files are contiguous), so a filtered list of an ordered list needs no
 * second pass.
 */
export function treeFileOrder<T>(
  items: T[],
  getPath: (item: T) => string,
): T[] {
  const ordered: T[] = [];
  for (const row of flattenPathTree(items, getPath, NO_FOLDS)) {
    if (row.kind === "leaf") ordered.push(row.item);
  }
  return ordered;
}
