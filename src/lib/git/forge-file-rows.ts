import {
  binaryRowPaths,
  diffSectionStats,
  splitUnifiedDiff,
} from "@/lib/git/diff-split";
import type { DiffStatEntry, PrFileOut } from "@/lib/git/types";

/** A forge diff's file rows, from the pull request read beside it: the forge's
 *  counts, with the Files tab's binary verdict read from `text`. A `partial`
 *  list also gains a row, counted off the text, for each section whose name
 *  the text gives and the list lacks; a complete list is taken as it is. Every
 *  row's verdict follows the Files tab's rule over its joined typechange
 *  halves: binary only with no counted lines and a binary marker. */
export function forgeFileRows(
  text: string,
  files: readonly PrFileOut[],
  partial: boolean,
): DiffStatEntry[] {
  const sections = splitUnifiedDiff(text, { joinTypechanges: true });
  const bins = binaryRowPaths(files, sections);
  const rows: DiffStatEntry[] = files.map((f) => ({
    path: f.path,
    added: f.additions,
    deleted: f.deletions,
    isBinary: bins.has(f.path),
  }));
  if (!partial) return rows;
  const listed = new Set(rows.map((r) => r.path));
  // A path can carry two sections (a typechange's halves): one row for both.
  const counts = new Map<string, { added: number; deleted: number }>();
  for (const s of diffSectionStats(text)) {
    if (listed.has(s.path)) continue;
    const prev = counts.get(s.path);
    counts.set(s.path, {
      added: (prev?.added ?? 0) + s.added,
      deleted: (prev?.deleted ?? 0) + s.deleted,
    });
  }
  const unlisted = [...counts].map(([path, c]) => ({
    path,
    additions: c.added,
    deletions: c.deleted,
  }));
  const unlistedBins = binaryRowPaths(unlisted, sections);
  return [
    ...rows,
    ...unlisted.map((u) => ({
      path: u.path,
      added: u.additions,
      deleted: u.deletions,
      isBinary: unlistedBins.has(u.path),
    })),
  ];
}
