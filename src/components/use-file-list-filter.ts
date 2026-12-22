import { useEffectEvent, useLayoutEffect, useState } from "react";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import type { FileListViewMode } from "@/lib/settings/file-list-view-mode";
import { useUiStore } from "@/lib/stores/ui";

/** One text per host pane. Each scope may be mounted by at most one rail at a time. */
export const FILE_FILTER_SURFACES = {
  history: { scope: "history", claimFocusFilter: false },
  compare: { scope: "compare", claimFocusFilter: true },
  "local-pr-commits": { scope: "local-pr-commits", claimFocusFilter: false },
  "local-pr-files": { scope: "local-pr-files", claimFocusFilter: false },
  session: { scope: "session", claimFocusFilter: false },
  "pr-commits": { scope: "pr-commits", claimFocusFilter: false },
  "pr-files": { scope: "pr-files", claimFocusFilter: false },
  stash: { scope: "stash", claimFocusFilter: false },
  "stash-recoverable": { scope: "stash-recoverable", claimFocusFilter: false },
} as const;
export type FileFilterSurface = keyof typeof FILE_FILTER_SURFACES;

interface FileFilterState {
  texts: Record<string, string>;
  setText: (scope: string, text: string) => void;
}

// By own key: `texts` is a plain object, so a scope named like one of its
// inherited members would otherwise read a function.
function storedText(texts: Record<string, string>, scope: string): string {
  return Object.hasOwn(texts, scope) ? texts[scope] : "";
}

/** In-memory text per scope. Cleared whenever the ui store's `repoPath` changes. */
export const useFileFilterStore: UseBoundStore<StoreApi<FileFilterState>> =
  create<FileFilterState>()((set) => ({
    texts: {},
    setText: (scope, text) =>
      set((s) =>
        storedText(s.texts, scope) === text
          ? s
          : { texts: { ...s.texts, [scope]: text } },
      ),
  }));

// Per-repo state in a separate store: ui.ts's CROSS_REPO_RESET cannot reach it,
// so it clears itself, synchronously inside the switch's set, before the new
// repo's views render. Never through a rail's `setText`, so it pins nothing.
useUiStore.subscribe((s, prev) => {
  if (s.repoPath === prev.repoPath) return;
  if (Object.keys(useFileFilterStore.getState().texts).length > 0) {
    useFileFilterStore.setState({ texts: {} });
  }
});

/** The trimmed, lower-cased query a text filters by; "" filters nothing. */
export function fileFilterQuery(text: string): string {
  return text.trim().toLowerCase();
}

/** THE match rule: `path.toLowerCase().includes(query)`, the Changes list's.
 *  The one place a later matcher replaces. `query` comes from `fileFilterQuery`. */
export function matchesFileFilter(path: string, query: string): boolean {
  return path.toLowerCase().includes(query);
}

/** A tree-capable rail's view state; see `useFileListTree`. */
export interface DetailRailTree {
  mode: FileListViewMode;
  /** Tree mode: `path` of the collapsed folder row hiding the open file. Null in
   *  list mode, with no open file, while the open file's own row is rendered,
   *  or while it is filtered out. */
  openRowDir: string | null;
  /** Pins the open file as the caller's pick, as `setText` does before a text
   *  edit; the rail calls it before it flips the view mode, so the re-ordered
   *  list keeps the same file open. Nothing on an unsettled list or with no
   *  open file. */
  pinOpen: () => void;
}

/** What the rail needs from a filter. Built by `useFileListFilter`;
 *  `useFileListTree` is its one other builder, wrapping that hook's result for
 *  a rail that offers the tree view. */
export interface DetailRailFilter {
  /** The scope whose text this rail edits; the rail uses it only to recognise
   *  a same-scope successor. */
  scope: string;
  /** What the list holds files of (`defaultHidden`'s entity), stable across a
   *  refresh of the same thing. While `settled` is false the rows can still be
   *  the previous entity's. Null when the caller passes no `defaultHidden`. */
  entity: string | null;
  text: string;
  /** The ONLY way the rail changes the text (typing, Escape, x, `Clear filter`).
   *  Pins the open path as the caller's pick first; see `useFileListFilter`. */
  setText: (text: string) => void;
  /** The trimmed query is non-empty: rows are being filtered. */
  active: boolean;
  matchCount: number;
  totalCount: number;
  /** Files hidden by this entity's kept folds in tree view (`defaultHidden`).
   *  Zero in list mode, while a query is set, and with no `defaultHidden`.
   *  On a settled list with no query, this counts the files that folding
   *  alone leaves unrendered. */
  foldedCount: number;
  /** Path of the first matching file before folds in `useFileListFilter`, or
   *  the first rendered file row in `useFileListTree`. Null if none qualifies.
   *  In tree view folder rows can still show (every folder folded). */
  firstPath: string | null;
  /** The open file's path if it matches the filter before folds in
   *  `useFileListFilter`, or if its row is rendered in `useFileListTree`.
   *  Otherwise null. */
  openRowPath: string | null;
  /** The open file's path, whether or not its row is rendered. */
  openPath: string | null;
  /** A user pick made from the field (Enter, or Arrow Down onto a row that is not open). */
  onPick: (path: string) => void;
  /** The mount registers the tab-wide `focus-filter` answer (Compare only). */
  claimFocusFilter: boolean;
  /** The caller's `settled`, passed through. While it is false the status holds
   *  its text, and the field's Enter and Arrow Down pick nothing. */
  settled: boolean;
  /** The rail calls it with true on mount and false on unmount, an <Activity>
   *  hide and show included. A state setter: its identity never changes. */
  reportShown: (shown: boolean) => void;
  /** Present only on a rail whose rows render through `useFileListTree`: the
   *  rail then shows its tree view toggle. */
  tree?: DetailRailTree;
}

/** A tree rail's kept folds as `useFoldHidden` read them: the fold key and
 *  entity they were read under, the layout setting (undefined before the
 *  settings load), and whether a kept fold hides a path (undefined in list mode
 *  and while this entity keeps no fold). */
export interface FoldDefault {
  key: string;
  entity: string;
  layout: FileListViewMode | undefined;
  hidden: ((path: string) => boolean) | undefined;
}

/** What a tree rail last rendered open. A render-time latch: React keeps the
 *  state set in a render only when that render commits. */
interface ShownOpen {
  layout: FileListViewMode | undefined;
  entity: string | undefined;
  /** The last unpicked open path recorded for this entity, or null. A valid
   *  pick clears it on the next settled render with the rail reported shown. */
  path: string | null;
  /** The path held open across a layout change until the caller's pick lands. */
  carry: string | null;
}

export interface FileListFilterOptions<T extends { path: string }> {
  /** Any string; the scopes this package uses are FILE_FILTER_SURFACES' values. */
  scope: string;
  claimFocusFilter?: boolean;
  /** The FULL list in render order; `[]` while nothing is loaded. */
  files: T[];
  /** False while `files` is a placeholder for another identity, or not loaded. */
  settled: boolean;
  /** The caller's explicit pick, or null. The caller owns it and its reset. */
  picked: string | null;
  /** The caller's own pick setter: called for a pick made from the field, and to
   *  pin the open path before a user edit of the text. */
  onPick: (path: string) => void;
  /** A tree rail's kept folds (`useFoldHidden`). Without a pick, layout carry
   *  or query, a settled list opens the first file they leave showing. */
  defaultHidden?: FoldDefault;
}

export interface FileListFilter<T> {
  /** The rows to render AND `listKeyboardNav`'s `items`: `files` itself (same
   *  array) while the query is empty, else the matching rows in order. */
  visible: T[];
  /** The path whose diff is open: replaces each caller's first-file fallback. */
  openPath: string | null;
  /** `visible.findIndex((f) => f.path === openPath)`: `listKeyboardNav`'s `activeIndex`. */
  activeIndex: number;
  /** Pass to `<DetailRailFilterStatus filter>`, and to `<DetailRail filter>`
   *  on a list with no tree: a tree's `useFileListTree` `rail` goes there. */
  rail: DetailRailFilter;
  /** `defaultHidden`, passed through: `useFileListTree` checks its identity. */
  foldIdentity?: FoldDefault;
}

/**
 * The file list's text filter, for a consumer that owns its pick or a host that
 * owns it for a presentational child. `openPath` is the caller's valid pick,
 * else a layout carry (below), else (on a settled list under a query) the first
 * match, else the first file `defaultHidden` leaves showing (on a settled list
 * with no query), else the first file. While nothing is folded and the layout
 * holds still, an untouched filter takes its default from the order the caller
 * passes (tree order in tree mode).
 * Typing never moves the open file because every user edit of the text first
 * pins the open path as the pick; a new list identity opens its first match
 * because the caller's own reset clears the pick.
 * A layout change, whatever changed the setting (another rail's toggle,
 * another window, a change made while the tab was hidden), keeps an unpicked
 * tree rail's open file when the new order would open another one. The carry
 * is the path last recorded for the same entity on a settled list while a rail
 * reported itself shown. It stays open while the list still holds it. The
 * filter pins it as the pick before paint. For a hidden <Activity> tab, that
 * happens when the tab is shown. A filter that has never had a rail report
 * itself shown carries nothing.
 * Nothing pins or first-matches on an unsettled list: its rows are another
 * identity's, and a pin taken on them would outlive the switch.
 */
export function useFileListFilter<T extends { path: string }>({
  scope,
  claimFocusFilter = false,
  files,
  settled,
  picked,
  onPick,
  defaultHidden,
}: FileListFilterOptions<T>): FileListFilter<T> {
  const text = useFileFilterStore((s) => storedText(s.texts, scope));
  const query = fileFilterQuery(text);
  const active = query !== "";
  const visible = active
    ? files.filter((f) => matchesFileFilter(f.path, query))
    : files;
  const pickedValid =
    picked !== null && files.some((f) => f.path === picked) ? picked : null;
  const hidden = defaultHidden?.hidden;
  const showing =
    settled && !active && hidden !== undefined
      ? files.find((f) => !hidden(f.path))
      : undefined;
  const derived =
    (settled && active ? visible[0]?.path : undefined) ??
    showing?.path ??
    files[0]?.path ??
    null;

  // The carry is held in the latch until the caller's pick lands, and dropped
  // for another entity, an unsettled list or a path the list no longer holds.
  // A settings load (from undefined) is no layout change.
  const layout = defaultHidden?.layout;
  const entity = defaultHidden?.entity;
  const [shown, setShown] = useState<ShownOpen>({
    layout,
    entity,
    path: null,
    carry: null,
  });
  // Whether a DetailRail displays this filter's list; its mount and unmount
  // (an <Activity> hide and show included) set it.
  const [railShown, setRailShown] = useState(false);
  const listed = (path: string | null) =>
    path !== null && files.some((f) => f.path === path);
  const canCarry =
    defaultHidden !== undefined &&
    settled &&
    pickedValid === null &&
    shown.entity === entity;
  let carry = canCarry && listed(shown.carry) ? shown.carry : null;
  if (
    canCarry &&
    layout !== undefined &&
    shown.layout !== undefined &&
    layout !== shown.layout &&
    shown.path !== derived &&
    listed(shown.path)
  )
    carry = shown.path;
  const openPath = pickedValid ?? carry ?? derived;
  // Only a settled list with the rail reported shown updates the recording.
  // Placeholder rows belong to another entity. While unsettled or without a
  // rail reported shown, the list keeps its last recording for this entity.
  let recorded = shown.entity === entity ? shown.path : null;
  if (settled && railShown) recorded = pickedValid === null ? openPath : null;
  if (
    shown.layout !== layout ||
    shown.entity !== entity ||
    shown.path !== recorded ||
    shown.carry !== carry
  )
    setShown({ layout, entity, path: recorded, carry });
  // Pin before paint in the visible commit that renders the carry or reveals
  // it when an <Activity> tab is shown.
  const pinCarry = useEffectEvent((path: string) => onPick(path));
  useLayoutEffect(() => {
    if (carry !== null) pinCarry(carry);
  }, [carry]);

  const activeIndex =
    openPath === null ? -1 : visible.findIndex((f) => f.path === openPath);

  // The one text writer the rail gets: the pin and the write land in one
  // handler, so one render batch, and a repeat before the re-render re-pins the
  // same path.
  const setText = (next: string) => {
    if (settled && pickedValid === null && openPath !== null) onPick(openPath);
    useFileFilterStore.getState().setText(scope, next);
  };

  return {
    visible,
    openPath,
    activeIndex,
    rail: {
      scope,
      entity: entity ?? null,
      text,
      setText,
      active,
      matchCount: visible.length,
      totalCount: files.length,
      foldedCount:
        active || hidden === undefined
          ? 0
          : files.reduce((n, f) => (hidden(f.path) ? n + 1 : n), 0),
      firstPath: visible[0]?.path ?? null,
      openRowPath: activeIndex === -1 ? null : openPath,
      openPath,
      onPick,
      claimFocusFilter,
      settled,
      reportShown: setRailShown,
    },
    foldIdentity: defaultHidden,
  };
}
