import { type CSSProperties, Fragment, type ReactNode } from "react";
import { PathText } from "@/components/path-text";
import {
  PathTreeFolderContent,
  pathTreeFolderRowClass,
} from "@/components/path-tree-folder-row";
import type { FileListTree } from "@/components/use-file-list-tree";
import { folderRowLabel, pathBasename, TREE_INDENT_PX } from "@/lib/path-tree";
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
 * A rail's rows in either view mode. Folder rows are buttons (or, under a
 * listbox, options) keyed on their chain head, so a row keeps its DOM node and
 * focus as the chain grows or shrinks below its head. When a parent absorbs
 * the head, the key changes and the focused node leaves the DOM. Each file row
 * is the consumer's own, keyed on its path in both modes.
 */
export function FileTreeRows<T extends { path: string }>({
  tree,
  option = false,
  renderFile,
}: {
  tree: FileListTree<T>;
  /** The rows are `role="option"` children of a listbox. */
  option?: boolean;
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
    // An option has no expanded state (ARIA 1.2), so there the label carries
    // it; elsewhere `aria-expanded` does, and the label drops it.
    const state = option
      ? {
          role: "option",
          "aria-selected": false,
          "aria-label": folderRowLabel(row.path, row.fileCount, row.collapsed),
        }
      : {
          "aria-expanded": !row.collapsed,
          "aria-label": folderRowLabel(
            row.path,
            row.fileCount,
            row.collapsed,
            false,
          ),
        };
    return (
      <button
        key={`dir:${row.head}`}
        type="button"
        data-tree-dir={row.path}
        {...state}
        className={cn(
          pathTreeFolderRowClass("py-1.5", "pr-3"),
          "w-full text-left",
        )}
        style={{ paddingLeft: 8 + row.depth * TREE_INDENT_PX }}
        onClick={(e) => tree.onFolderPress(row, e)}
      >
        <PathTreeFolderContent
          label={row.label}
          path={row.path}
          fileCount={row.fileCount}
          collapsed={row.collapsed}
        />
      </button>
    );
  });
}
