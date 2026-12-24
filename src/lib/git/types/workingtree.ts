export type ChangeKind =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "typechange"
  | "conflicted"
  | "untracked";

/** What porcelain v2's submodule token says changed inside a submodule. It carries
 *  no direction for the commit: a rewound pointer reads the same as new commits. */
export interface SubmoduleChange {
  commitChanged: boolean;
  trackedModified: boolean;
  untracked: boolean;
  /** The record's worktree mode is a gitlink: true on an ordinary submodule row
   *  and on a file that became a submodule; false when a file now sits where the
   *  gitlink was, and on a deletion (no file there either). */
  worktreeIsGitlink: boolean;
}

export interface FileEntry {
  path: string;
  origPath?: string;
  staged: ChangeKind | null;
  unstaged: ChangeKind | null;
  /** Present exactly on a submodule row; the backend omits it on every other. */
  submodule?: SubmoduleChange;
}

export interface FileDiff {
  filePath: string;
  isBinary: boolean;
  isTruncated: boolean;
  text: string;
  /** The raw diff bytes weren't valid UTF-8, so `text` is a lossy decode and the
   *  hunk/line write paths must refuse. Only the working-tree read measures it:
   *  other backend diffs send false and hand-built ones omit it, so neither means
   *  the bytes were checked. */
  undecodable?: boolean;
  /** Set only when the shown diff pairs this file with a DIFFERENT source path
   *  (that surface's own rename detection). Old-side whole-file reads use
   *  `oldPath ?? filePath`; backend diffs omit it for non-renames, and a
   *  hand-built diff (a pull request patch) sets it from its section's rename
   *  or copy source. */
  oldPath?: string;
  /** Set by the query layer, never by the backend: this text came from a `-w`
   *  read, so its hunks are display-only and no patch may be built from it. */
  whitespaceHidden?: boolean;
  /** Set by the query layer: the `-w` read showed no hunk while the plain read
   *  did. */
  whitespaceOnly?: boolean;
}

/** Byte sizes of a binary diff's sides; null = unknown. */
export interface BlobSizes {
  oldSize: number | null;
  newSize: number | null;
}

export type BinaryKind = "mode" | "renamed" | "renamedMode";

export interface DiffStatEntry {
  path: string;
  added: number;
  deleted: number;
  isBinary: boolean;
  /** Backend rows always send it; rows built from forge patches and stored
   *  review records lack it, which reads as unproven, the same as null. */
  binaryKind?: BinaryKind | null;
}

/** One file of a direct diff between two trees (`gitRangeFiles`). An untracked file
 *  whose lines weren't counted reads zero. */
export interface RangeFile extends DiffStatEntry {
  kind: ChangeKind;
  /** The source of a rename or copy; the backend omits it on every other row. */
  origPath?: string;
}

/** Per-file line counts for the working tree, one list per diff side. Untracked
 *  paths report on the unstaged side with every line counted as an addition —
 *  numstat reports tracked changes alone, so those counts are read from the
 *  worktree. */
export interface WorkingLineStats {
  /** Index vs HEAD — what the Staged section's rows show. */
  staged: DiffStatEntry[];
  /** Working tree vs index — what the Changes section's rows show. */
  unstaged: DiffStatEntry[];
}

export interface StagedDiff {
  text: string;
  truncated: boolean;
  files: DiffStatEntry[];
  /** Changed files hidden from the AI context: pattern matches plus names that
   *  aren't valid UTF-8, which hide with no patterns at all. */
  excludedFiles: number;
  /** The subset of `excludedFiles` hidden only for an undecodable name, so on this
   *  wire `unreadableFiles <= excludedFiles` and their difference is the
   *  pattern-hidden count. `filterDiffByAiIgnore`'s pair is NOT a subset. */
  unreadableFiles: number;
}

/** One row of `git_list_tracked` / `git_list_untracked`. `path` is a lossy decode
 *  for display; `undecodable` says the real name isn't valid UTF-8, so no verdict
 *  taken on that spelling can be vouched for. A real U+FFFD name is decodable. */
export interface PathListingEntry {
  path: string;
  undecodable: boolean;
}

/** Why a `DeltaDiff` could (or couldn't) be computed — drives how the caller
 *  frames or omits the "changes since last review" delta. */
export type DeltaReason = "ok" | "missing" | "rewritten" | "indeterminate";

/** The literal two-dot `from..to` diff ("what changed since"), with a `reason`
 *  for graceful fallback when the delta can't be produced. */
export interface DeltaDiff {
  resolvable: boolean;
  isAncestor: boolean;
  reason: DeltaReason;
  text: string;
  truncated: boolean;
  files: DiffStatEntry[];
}

/** Result of applying a review suggestion to the working tree (see
 *  `gitReplaceFileLines` for the verification/EOL contract). */
export interface ApplyLinesResult {
  /** File was staged (only when it had no other local changes before the apply). */
  staged: boolean;
  /** File already had local changes before the apply — we never auto-stage then. */
  hadLocalChanges: boolean;
}

/** An ignored file and the .gitignore rule responsible for ignoring it. A
 *  trailing "/" on `path` marks a collapsed fully-ignored directory. */
export interface IgnoredFile {
  path: string;
  source: string;
  line: number;
  pattern: string;
}

/** A gitignore rule to delete: the file it lives in + its exact pattern line. */
export interface UnignoreRule {
  source: string;
  pattern: string;
}

/** Which AI-ignore rule decided a path, from git's own matcher. Covers every
 *  path a rule decides, INCLUDING one whose decider is a `!` negation — that
 *  path stays visible to AI, so `negated` is the gate on "is this hidden". */
export interface AiIgnoreVerdict {
  /** Path exactly as sent. */
  path: string;
  /** 0-based index into the exclude array AS PASSED of the deciding line. */
  patternIndex: number;
  /** The deciding line as the matcher read it (trimmed). */
  pattern: string;
  /** True when the deciding line is a `!` negation — the path is NOT hidden. */
  negated: boolean;
}
