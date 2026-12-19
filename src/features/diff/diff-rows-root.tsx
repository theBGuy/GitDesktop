import type { DiffFile } from "@git-diff-view/react";
import type { CSSProperties, ReactNode } from "react";
import {
  DIFF_ROWS_ROOT_CLASS,
  GUTTER_DIGITS_VAR,
  gutterDigits,
  titleClippedHunkRow,
} from "./narrow-rows";

/** The box every library diff view renders inside: the `diff-rows` container
 *  App.css's narrow rules query, the file's gutter digit count, and the hover
 *  title of a clipped `@@` row. */
export function DiffRowsRoot({
  diffFile,
  children,
}: {
  diffFile: DiffFile;
  children: ReactNode;
}) {
  return (
    <div
      data-diff-rows
      className={DIFF_ROWS_ROOT_CLASS}
      style={{ [GUTTER_DIGITS_VAR]: gutterDigits(diffFile) } as CSSProperties}
      onMouseOver={titleClippedHunkRow}
    >
      {children}
    </div>
  );
}
