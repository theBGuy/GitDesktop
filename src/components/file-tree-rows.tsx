import { type CSSProperties, Fragment, type ReactNode } from "react";
import { PathText } from "@/components/path-text";
import {
  PathTreeFolderContent,
  pathTreeFolderRowClass,
} from "@/components/path-tree-folder-row";
import type {
  FileListTree,
  FileTreeFolderRow,
  FoldHold,
} from "@/components/use-file-list-tree";
import { folderRowLabel, pathBasename, TREE_INDENT_PX } from "@/lib/path-tree";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { cn } from "@/lib/utils";

export interface FileRowSlot {
  /** Tree mode: the row element's indent. List mode: undefined. */
  style: CSSProperties | undefined;
  /** True in tree mode; the consumer hands it to `FileRowPath`. */
  tree: boolean;
}

/**
 * A file row's path cell. List mode: the bare `PathText`. Tree mode: the
 * Changes tree's spelling, a visually hidden full path (its trailing space
 * keeps it from fusing with the row's next text) ahead of an `aria-hidden`
 * basename, so the row's accessible name carries the full path and still
 * holds its right cell's text. The wrapper's `title` is unconditional: the
 * basename hides the directory, so the full path is the hover's one source
 * while nothing is clipped; while the basename is clipped, PathText's own
 * only-when-clipped title (also the full path) takes over.
 */
export function FileRowPath({
  path,
  tree,
  className,
}: {
  path: string;
  tree: boolean;
  className?: string;
}) {
  if (!tree) return <PathText path={path} className={className} />;
  return (
    <>
      <span className="sr-only">{`${path} `}</span>
      <span aria-hidden className={cn("flex min-w-0", className)} title={path}>
        <PathText
          path={pathBasename(path)}
          title={path}
          className="min-w-0 flex-1"
        />
      </span>
    </>
  );
}

const LIST_SLOT: FileRowSlot = { style: undefined, tree: false };

/**
 * A rail's rows in either view mode. Folder rows are disclosure buttons, never
 * listbox options (they fold, so they can't be selected), keyed on their chain
 * head, so a row keeps its DOM node and focus as the chain grows or shrinks
 * below its head. When a parent absorbs the head, the key changes and the
 * focused node leaves the DOM. Each file row is the consumer's own, keyed on
 * its path in both modes.
 */
export function FileTreeRows<T extends { path: string }>({
  tree,
  renderFile,
}: {
  tree: FileListTree<T>;
  renderFile: (file: T, slot: FileRowSlot) => ReactNode;
}) {
  const treeMode = tree.mode === "tree";
  return tree.rows.map((row) => {
    if (row.kind === "file") {
      const slot: FileRowSlot = treeMode
        ? {
            style: { paddingLeft: 12 + row.depth * TREE_INDENT_PX },
            tree: true,
          }
        : LIST_SLOT;
      return (
        <Fragment key={`file:${row.file.path}`}>
          {renderFile(row.file, slot)}
        </Fragment>
      );
    }
    return (
      <FolderRow
        key={`dir:${row.head}`}
        row={row}
        hold={tree.foldHold}
        onPress={tree.onFolderPress}
      />
    );
  });
}

/** Each `FoldHold`'s reason, shown and announced on a held folder row. */
export const FOLD_HOLD_REASON: Record<FoldHold, string> = {
  filter: "Clear the filter to fold folders",
  loading: "Loading files…",
};

/**
 * A folder row: a disclosure button, held (`aria-disabled`, focusable, its
 * reason announced) while folds can't change. The wrapper span renders in both
 * states, so the button keeps its node and focus when the hold lifts. The press
 * runs held too: it keeps focus on the row, and the hook's gate refuses the
 * fold, so pointer events stay on while held. Only the filter hold dims: the
 * host already dims a placeholder list and marks it busy, so a second dim on
 * the loading hold would flash on every switch.
 */
function FolderRow({
  row,
  hold,
  onPress,
}: {
  row: FileTreeFolderRow;
  hold: FoldHold | null;
  onPress: FileListTree<unknown>["onFolderPress"];
}) {
  const { blockedReason, reasonId, wrapperTitle, describedBy, nativeProps } =
    useDisabledReason({
      disabled: hold !== null,
      reason: hold === null ? null : FOLD_HOLD_REASON[hold],
    });
  // `aria-expanded` carries the fold state, so the label leaves it out.
  return (
    <span
      className={cn(
        "relative block w-full",
        blockedReason && "cursor-not-allowed",
      )}
      title={wrapperTitle}
    >
      <button
        type="button"
        disabled={nativeProps.disabled}
        aria-disabled={nativeProps["aria-disabled"]}
        aria-describedby={describedBy}
        data-tree-dir={row.path}
        aria-expanded={!row.collapsed}
        aria-label={folderRowLabel(
          row.path,
          row.fileCount,
          row.collapsed,
          false,
        )}
        className={cn(
          pathTreeFolderRowClass("py-1.5", "pr-3"),
          "w-full text-left aria-disabled:cursor-not-allowed",
          hold === "filter" && [
            ARIA_DISABLED_CLASS,
            "aria-disabled:pointer-events-auto",
          ],
        )}
        style={{ paddingLeft: 8 + row.depth * TREE_INDENT_PX }}
        onClick={(e) => onPress(row, e)}
      >
        <PathTreeFolderContent
          label={row.label}
          path={row.path}
          fileCount={row.fileCount}
          collapsed={row.collapsed}
          heldReason={blockedReason}
        />
      </button>
      {blockedReason ? (
        <span id={reasonId} className="sr-only">
          {blockedReason}
        </span>
      ) : null}
    </span>
  );
}
