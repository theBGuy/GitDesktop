import {
  type KeyboardEvent,
  type MouseEvent,
  useLayoutEffect,
  useMemo,
} from "react";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import type {
  DetailRailFilter,
  FileListFilter,
  FoldDefault,
} from "@/components/use-file-list-filter";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import {
  flattenPathTree,
  folderChainHead,
  hidingFolder,
  type PathTreeRow,
  type TreeRowInfo,
  treeArrowStep,
  treeFileOrder,
} from "@/lib/path-tree";
import {
  type FileListViewMode,
  useFileListViewMode,
} from "@/lib/settings/file-list-view-mode";
import { useSettings } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";

export interface FileTreeFolderRow {
  kind: "folder";
  /** The collapse identity: the compacted chain's deepest directory. */
  path: string;
  /** The chain's shallowest directory: the row's React key, stable while
   *  compaction re-keys `path`. */
  head: string;
  label: string;
  depth: number;
  fileCount: number;
  collapsed: boolean;
}
export interface FileTreeFileRow<T> {
  kind: "file";
  file: T;
  depth: number;
}
export type FileTreeRow<T> = FileTreeFolderRow | FileTreeFileRow<T>;

/** Which consumer a fold entry belongs to; with the filter scope it is the
 *  store key. */
export type FileTreeKind =
  | "pr-files"
  | "pr-commit"
  | "commit-detail"
  | "commit-range"
  | "branch-diff"
  | "stash"
  | "worktree";

/** `${kind}:${scope}`. No kind holds ":", so a key's first ":" splits it. */
export function fileTreeKey(kind: FileTreeKind, scope: string): string {
  return `${kind}:${scope}`;
}

interface FoldEntry {
  /** What the rail listed files of when these folds were made. */
  entity: string;
  dirs: ReadonlySet<string>;
}

interface FileTreeState {
  folds: Record<string, FoldEntry>;
}

// By own key: `folds` is a plain object, so a key named like one of its
// inherited members would otherwise read a function.
function storedFolds(
  folds: Record<string, FoldEntry>,
  key: string,
): FoldEntry | undefined {
  return Object.hasOwn(folds, key) ? folds[key] : undefined;
}

/** Collapsed directories per `fileTreeKey(kind, scope)`, stamped with the
 *  entity they were made on. In-memory; emptied when the ui store's `repoPath`
 *  changes. */
export const useFileTreeStore: UseBoundStore<StoreApi<FileTreeState>> =
  create<FileTreeState>()(() => ({ folds: {} }));

// Per-repo state in a separate store: ui.ts's CROSS_REPO_RESET cannot reach
// it, so it clears itself inside the switch's set.
useUiStore.subscribe((s, prev) => {
  if (s.repoPath === prev.repoPath) return;
  if (Object.keys(useFileTreeStore.getState().folds).length > 0) {
    useFileTreeStore.setState({ folds: {} });
  }
});

function dropKeys(drop: (key: string) => boolean): void {
  const folds = useFileTreeStore.getState().folds;
  const kept = Object.fromEntries(
    Object.entries(folds).filter(([key]) => !drop(key)),
  );
  if (Object.keys(kept).length !== Object.keys(folds).length) {
    useFileTreeStore.setState({ folds: kept });
  }
}

/** Drops every entry whose scope is one of these, whatever its kind. */
export function clearFileTreeScopes(scopes: readonly string[]): void {
  dropKeys((key) => scopes.includes(key.slice(key.indexOf(":") + 1)));
}

/** The one "no folds" set: a fresh set per render would defeat the compiler's
 *  memo of the row build. */
const NO_FOLDS: ReadonlySet<string> = new Set();

const pathOf = (file: { path: string }) => file.path;

function treeRow<T>(
  row: PathTreeRow<T>,
  folds: ReadonlySet<string>,
): FileTreeRow<T> {
  if (row.kind === "folder")
    return {
      kind: "folder",
      path: row.path,
      head: folderChainHead(row),
      label: row.label,
      depth: row.depth,
      fileCount: row.fileCount,
      collapsed: folds.has(row.path),
    };
  return { kind: "file", file: row.item, depth: row.depth };
}

/**
 * The order a caller hands `useFileListFilter` as `files`: `files` itself in
 * list mode (and before the settings load, and when empty), else tree order.
 * An explicit memo: its identity is the filter's `visible` while no query is
 * set, so it feeds the tree hook's row build whatever the host's compilation.
 */
export function useFileListOrder<T extends { path: string }>(files: T[]): T[] {
  const mode = useFileListViewMode();
  return useMemo(
    () =>
      mode === "tree" && files.length > 0
        ? treeFileOrder(files, pathOf)
        : files,
    [mode, files],
  );
}

/**
 * `useFileListFilter`'s `defaultHidden` for a tree rail: whether one of the
 * rail's kept folds hides a path, so a settled list without a pick, layout
 * carry or query opens the first file the folds leave showing (`hidden` is
 * undefined in list mode and while this entity keeps no fold), and `layout`
 * lets the filter keep the open file across a layout change. Takes the kind,
 * scope and entity the rail's `useFileListTree` reads, which checks them in
 * development builds.
 */
export function useFoldHidden(
  kind: FileTreeKind,
  scope: string,
  entity: string,
): FoldDefault {
  const layout = useSettings().data?.fileListViewMode;
  const key = fileTreeKey(kind, scope);
  const stored = useFileTreeStore((s) => storedFolds(s.folds, key));
  if (layout !== "tree" || stored?.entity !== entity || stored.dirs.size === 0)
    return { key, entity, layout, hidden: undefined };
  const { dirs } = stored;
  return {
    key,
    entity,
    layout,
    hidden: (path) => hidingFolder(path, dirs) !== null,
  };
}

export interface FileListTreeOptions<T extends { path: string }> {
  /** The consumer's (or its host's) `useFileListFilter` result, built over
   *  `useFileListOrder`'s output. */
  filter: FileListFilter<T>;
  /** This consumer's kind: one string literal per consumer. */
  kind: FileTreeKind;
  /** What the rail lists files of: the entity string the same component
   *  passes to `keyedPaneView`. */
  entity: string;
  /** The consumer's existing row pick. */
  onPick: (path: string) => void;
}

/** Why a folder press is inert: the list is not settled, or a filter query
 *  holds every folder open. */
export type FoldHold = "loading" | "filter";

export interface FileListTree<T> {
  mode: FileListViewMode;
  /** Why folds can't change right now, else null; the one gate `toggleFolder`
   *  reads, so a folder row's held state never disagrees with its press. */
  foldHold: FoldHold | null;
  /** Render order. List mode: one depth-0 file row per `filter.visible`. */
  rows: FileTreeRow<T>[];
  /** The rows container's key handler in both modes: the ONLY thing that goes
   *  where the consumer's `listKeyboardNav(...)` call was. */
  onKeyDown: (e: KeyboardEvent) => void;
  /** A folder row's press; Enter and Space arrive as the button's click. */
  onFolderPress: (row: FileTreeFolderRow, e: MouseEvent<HTMLElement>) => void;
  /** Pass to `<DetailRail filter>` in place of `filter.rail`. */
  rail: DetailRailFilter;
}

// Unsettled outranks the filter: clearing the query would not make a
// placeholder list foldable.
function foldHoldOf(settled: boolean, active: boolean): FoldHold | null {
  if (!settled) return "loading";
  if (active) return "filter";
  return null;
}

function rowSelector<T extends { path: string }>(row: FileTreeRow<T>): string {
  return row.kind === "folder"
    ? `[data-tree-dir="${CSS.escape(row.path)}"]`
    : `[data-path="${CSS.escape(row.file.path)}"]`;
}

/**
 * The tree view over a rail's filtered files. A hook: the consumer calls it
 * unconditionally, above every early return. Folds are kept per kind + scope
 * and stamped with the entity; while a filter query is set every folder is
 * forced open and nothing folds. Keys act on the FOCUSED row (rail rows are
 * each their own tab stop, with no roving cursor).
 */
export function useFileListTree<T extends { path: string }>({
  filter,
  kind,
  entity,
  onPick,
}: FileListTreeOptions<T>): FileListTree<T> {
  const mode = useFileListViewMode();
  const { rail } = filter;
  const key = fileTreeKey(kind, rail.scope);
  // The host's default open file skips the folds `useFoldHidden` read: under
  // another kind, scope or entity it would skip another list's, and a host that
  // passed no `useFoldHidden` result has none to skip. The literal
  // `import.meta.env.DEV` leads the `&&` so Vite drops the check.
  if (
    import.meta.env.DEV &&
    (filter.foldIdentity?.key !== key || filter.foldIdentity.entity !== entity)
  )
    throw new Error(
      `useFileListTree: folds read for ${filter.foldIdentity?.key ?? "none"} ${filter.foldIdentity?.entity ?? ""}, tree is ${key} ${entity}`,
    );
  const settled = rail.settled;
  const active = rail.active;
  const stored = useFileTreeStore((s) => storedFolds(s.folds, key));
  const own = stored?.entity === entity;
  const kept = own || !settled ? (stored?.dirs ?? NO_FOLDS) : NO_FOLDS;
  const effective = active ? NO_FOLDS : kept;

  // Another entity of this kind settled its list in this scope: its folds are
  // not this one's. Idempotent, so an <Activity> show replaying it is harmless.
  useLayoutEffect(() => {
    if (!settled) return;
    const entry = storedFolds(useFileTreeStore.getState().folds, key);
    if (entry !== undefined && entry.entity !== entity) {
      dropKeys((k) => k === key);
    }
  }, [key, entity, settled]);

  const tree = mode === "tree";
  const rows: FileTreeRow<T>[] = tree
    ? flattenPathTree(filter.visible, pathOf, effective).map((row) =>
        treeRow(row, effective),
      )
    : filter.visible.map((file) => ({ kind: "file", file, depth: 0 }));

  const pinOpen = () => {
    if (rail.settled && filter.openPath !== null) rail.onPick(filter.openPath);
  };

  const foldHold = foldHoldOf(settled, active);

  const toggleFolder = (path: string) => {
    if (foldHold !== null) return;
    // A fold never moves the open file: an unpicked default would otherwise
    // re-derive past (or back into) the folder.
    pinOpen();
    const entry = storedFolds(useFileTreeStore.getState().folds, key);
    const dirs = new Set(entry?.entity === entity ? entry.dirs : NO_FOLDS);
    if (!dirs.delete(path)) dirs.add(path);
    useFileTreeStore.setState((s) => ({
      folds: { ...s.folds, [key]: { entity, dirs } },
    }));
  };

  const onFolderPress = (
    row: FileTreeFolderRow,
    e: MouseEvent<HTMLElement>,
  ) => {
    // WebKit does not focus a clicked button; the row keeps focus either way.
    e.currentTarget.focus();
    toggleFolder(row.path);
  };

  const listKeyDown = listKeyboardNav({
    items: filter.visible,
    activeIndex: filter.activeIndex,
    onActivate: (f) => onPick(f.path),
    rowKey: (f) => f.path,
    rowAttr: "data-path",
  });

  const treeKeyDown = (e: KeyboardEvent) => {
    const vertical = e.key === "ArrowDown" || e.key === "ArrowUp";
    const horizontal = e.key === "ArrowLeft" || e.key === "ArrowRight";
    if (!vertical && !horizontal) return;
    // Go back and Go forward are Alt+Left/Right: never swallow a chord.
    if (horizontal && hasChordModifier(e)) return;
    const container = e.currentTarget;
    const focused = document.activeElement?.closest(
      "[data-tree-dir],[data-path]",
    );
    if (!focused || !container.contains(focused)) return;
    const dir = focused.getAttribute("data-tree-dir");
    const path = focused.getAttribute("data-path");
    const index = rows.findIndex((row) =>
      row.kind === "folder" ? row.path === dir : row.file.path === path,
    );
    if (index === -1) return;
    e.preventDefault();
    const land = (to: number) => {
      const row = rows[to];
      const el = container.querySelector<HTMLElement>(rowSelector(row));
      el?.focus();
      el?.scrollIntoView({ block: "nearest" });
      if (row.kind === "file") onPick(row.file.path);
    };
    if (vertical) {
      const to =
        e.key === "ArrowDown"
          ? Math.min(index + 1, rows.length - 1)
          : Math.max(index - 1, 0);
      if (to !== index) land(to);
      return;
    }
    // Under a query every folder is forced open and nothing folds: Left walks
    // to the parent folder row, Right into the first child.
    const info = (i: number): TreeRowInfo => {
      const row = rows[i];
      return {
        folder: row.kind === "folder",
        depth: row.depth,
        collapsed:
          row.kind === "folder" &&
          (active ? e.key === "ArrowLeft" : row.collapsed),
      };
    };
    const step = treeArrowStep(
      rows.length,
      info,
      index,
      e.key as "ArrowLeft" | "ArrowRight",
    );
    if (step === null) return;
    const row = rows[index];
    if (step.type === "toggle") {
      if (row.kind === "folder") toggleFolder(row.path);
      return;
    }
    land(step.index);
  };

  const fileRendered = (path: string) =>
    rows.some((row) => row.kind === "file" && row.file.path === path);

  if (!tree) {
    return {
      mode,
      foldHold,
      rows,
      onKeyDown: listKeyDown,
      onFolderPress,
      rail: { ...rail, tree: { mode, openRowDir: null, pinOpen } },
    };
  }

  const firstFile = rows.find((row) => row.kind === "file");
  const openPath = filter.openPath;
  const openRendered = openPath !== null && fileRendered(openPath);
  return {
    mode,
    foldHold,
    rows,
    onKeyDown: treeKeyDown,
    onFolderPress,
    rail: {
      ...rail,
      firstPath: firstFile?.kind === "file" ? firstFile.file.path : null,
      openRowPath: openRendered ? openPath : null,
      tree: {
        mode,
        openRowDir:
          openPath === null || openRendered || active
            ? null
            : hidingFolder(openPath, effective),
        pinOpen,
      },
    },
  };
}
