export interface CommitSummary {
  hash: string;
  subject: string;
  author: string;
  /** Author email (%ae) — drives the History-tab commit avatar. May be "". */
  authorEmail: string;
  /** Author date (strict ISO 8601, %aI). */
  date: string;
  /** Committer date (strict ISO 8601, %cI): when this commit object was made,
   *  which a rewrite restamps. */
  committerDate: string;
  /** Tags pointing at this commit. */
  tags: string[];
  /** More than one parent — history rewriting must not cross it. */
  isMerge: boolean;
}

/** Commits of one kind in a selection's diff: how many, and the newest ones. */
export interface CommitGroup {
  total: number;
  /** Newest first; shorter than `total` for a very long run. */
  commits: CommitSummary[];
}

/** What selected commits come to as one diff (`gitCommitRange`). */
export type CommitRange =
  /** The newest commit doesn't contain the oldest, so no two trees stand for them. */
  | { kind: "unrelated" }
  | {
      kind: "range";
      /** The oldest commit's first parent, or "" when it has none: `gitRangeFiles`' `from`. */
      from: string;
      /** The newest commit: `gitRangeFiles`' `to`. */
      to: string;
      newest: CommitSummary;
      oldest: CommitSummary;
      /** Selected, and in the diff. */
      selected: CommitGroup;
      /** In the diff without being selected: a merge brought them in, or a filter hid them. */
      notSelected: CommitGroup;
      /** Selected, but not in the diff: the newest doesn't contain it, or `from`
       *  already does. */
      leftOut: CommitGroup;
      /** The first few authors of the commits in the diff, newest commit's first. */
      authors: { name: string; email: string }[];
      /** Every distinct author in the diff. */
      authorTotal: number;
    };

/** A commit whose id starts with a searched prefix. */
export interface CommitPrefixMatch {
  commit: CommitSummary;
  /** An ancestor of HEAD. */
  onBranch: boolean;
}

/** One file-history entry: the commit plus the file's path as of that commit. */
export interface FileLogEntry extends CommitSummary {
  path: string;
}

export interface CommitDetails {
  hash: string;
  subject: string;
  body: string;
  author: string;
  authorEmail: string;
  /** Author date, strict ISO 8601 (%aI). */
  date: string;
  /**
   * Committer date, strict ISO 8601 (%cI); always present. May differ from
   * `date` after a rewrite, a cherry-pick or an applied patch.
   */
  committerDate: string;
}

/** One line of `git blame`: its content plus the commit that last changed it. */
export interface BlameLine {
  lineNo: number;
  hash: string;
  author: string;
  /** Author time, epoch seconds. */
  time: number;
  summary: string;
  content: string;
}

/** What a raced amend rewrote instead of the commit the user saw. */
export interface AmendRace {
  rewrote: string | null;
  branch: string | null;
  detached: boolean;
}

export interface CommitResult {
  hash: string;
  /** The commit git made couldn't be found at `hash` or under it, as after a hook
   *  that amended it, so nothing is pushed. */
  unconfirmed: boolean;
  raced: AmendRace | null;
}

/** One TODO/FIXME/HACK/… comment found in the working tree by `git_todo_scan`. */
export interface TodoScanItem {
  /** Repo-relative path, forward slashes. */
  path: string;
  /** 1-based line number of the match. */
  line: number;
  /** The marker word that matched, e.g. `"TODO"`. */
  marker: string;
  /** The comment text after the marker (may be `""`); capped at 300 chars
   *  server-side. */
  text: string;
}

/** Result of a working-tree TODO scan (`git_todo_scan`). */
export interface TodoScan {
  /** Matches in git grep output order (grouped by path). */
  items: TodoScanItem[];
  /** The global cap (default 2000) was hit — more matches may exist. */
  truncated: boolean;
}

export interface CommitAuthor {
  name: string;
  email: string;
}

/** A commit timestamp as git records it: seconds since the Unix epoch plus the
 *  UTC offset in minutes (east positive). Mirrors the Rust `CommitDate`. */
export interface CommitDate {
  epochSeconds: number;
  offsetMinutes: number;
}

/** One resulting commit in a history rewrite (multi-hash = squash). */
export interface RewriteStep {
  hashes: string[];
  message?: string;
  /** Pause at this commit (interactive-rebase path only; the replay engine
   *  ignores it). */
  edit?: boolean;
  /** The commit's new dates; omitted = no change (git keeps the author date and
   *  stamps the committer date with the time of the rewrite). A fold group's
   *  dates apply to the one commit the group makes. */
  authorDate?: CommitDate;
  committerDate?: CommitDate;
}
