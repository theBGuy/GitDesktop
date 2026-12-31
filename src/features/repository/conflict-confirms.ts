/**
 * The prompts on the way out of a conflict. The banner's Continue asks before it
 * skips a cherry-pick with nothing staged. Mark resolved and every generic stage
 * route (row button, menus, Stage all, palette) ask before they stage a conflicted
 * file that may still carry conflict markers, so no route poses a different question.
 * Abort names the other edits that go with it.
 * Import-free: `scripts/conflict-confirms.test.mjs` loads it under Node's type
 * stripping. Prompts go through `useConfirm.getState().ask(...)`, but for Abort's,
 * whose words the banner shows in a dialog of its own.
 */

/** A conflicted file a stage would carry markers into; `unchecked` = its
 *  markers couldn't be checked, for any cause (binary, a failed scan of a file
 *  too large to read, a git error). `cause` names
 *  the read's refusal when the caller knows it; without one the prompt says
 *  only that the file couldn't be checked. */
export interface MarkerFlag {
  name: string;
  unchecked: boolean;
  cause?: MarkerCheckCause;
}

export type MarkerCheckCause = "binary" | "tooLarge";

/** Up to three base names, else a count. */
function flaggedNames(flags: MarkerFlag[]): string {
  return flags.length <= 3
    ? flags.map((f) => f.name).join(", ")
    : `${flags.length} files`;
}

/** Why a caused group went unchecked; the clauses differ only before ", so". */
const CAUSE_CLAUSE: Record<MarkerCheckCause, { one: string; many: string }> = {
  binary: {
    one: "looks like a binary file, so it wasn't checked for conflict markers.",
    many: "look like binary files, so they weren't checked for conflict markers.",
  },
  tooLarge: {
    one: "is too large to read here, so it wasn't checked for conflict markers.",
    many: "are too large to read here, so they weren't checked for conflict markers.",
  },
};

/** Caused groups in the order the prompt names them. */
const CAUSE_ORDER: readonly MarkerCheckCause[] = ["binary", "tooLarge"];

/** The binary-only prompt's title: a bulk action never titles itself after
 *  one file, and one file's title stays singular. */
function binaryStageTitle(flags: MarkerFlag[], bulk: boolean): string {
  if (flags.length > 1) return "Stage binary files as they are on disk?";
  return bulk
    ? "Stage a binary file as it is on disk?"
    : `Stage ${flags[0].name} as it is on disk?`;
}

/** The prompt when every flag is a binary file: it makes no claim about
 *  markers, since a binary file's content can't be checked at all. */
function binaryStagePrompt(flags: MarkerFlag[], bulk: boolean) {
  const one = flags.length === 1;
  return {
    title: binaryStageTitle(flags, bulk),
    body: one
      ? `${flags[0].name} looks like a binary file, so GitDesktop can't merge it or check what it holds. Staging it marks the conflict resolved with the file exactly as it is on disk now.`
      : `${flaggedNames(flags)} look like binary files, so GitDesktop can't merge them or check what they hold. Staging them marks those conflicts resolved with the files exactly as they are on disk now.`,
    confirmLabel: "Stage anyway",
    confirmVariant: "destructive" as const,
  };
}

/** The stage-over-markers prompt for a non-empty `flags`. A `bulk` action never
 *  titles itself after one file, since it stages more. */
export function markerStagePrompt(flags: MarkerFlag[], bulk: boolean) {
  if (flags.every((f) => f.cause === "binary"))
    return binaryStagePrompt(flags, bulk);
  const marked = flags.filter((f) => !f.unchecked);
  const unchecked = flags.filter((f) => f.unchecked);
  const markers =
    unchecked.length > 0 ? "possible conflict markers" : "conflict markers";
  const which = unchecked.length > 0 ? "any" : "the";
  const one = flags.length === 1;
  const clauses: string[] = [];
  if (marked.length > 0)
    clauses.push(
      `${flaggedNames(marked)} still ${marked.length === 1 ? "has" : "have"} conflict markers.`,
    );
  for (const cause of CAUSE_ORDER) {
    const group = unchecked.filter((f) => f.cause === cause);
    if (group.length === 0) continue;
    const clause = CAUSE_CLAUSE[cause];
    clauses.push(
      `${flaggedNames(group)} ${group.length === 1 ? clause.one : clause.many}`,
    );
  }
  const uncaused = unchecked.filter((f) => f.cause === undefined);
  if (uncaused.length > 0)
    clauses.push(
      `${flaggedNames(uncaused)} couldn't be checked for conflict markers.`,
    );
  clauses.push(
    one
      ? `Staging it marks the conflict resolved with ${which} markers in the file, and they'll be committed unless you remove them first.`
      : `Staging them marks those conflicts resolved with ${which} markers in the files, and they'll be committed unless you remove them first.`,
  );
  return {
    title:
      one && !bulk
        ? `Stage ${flags[0].name} with ${markers}?`
        : `Stage files with ${markers}?`,
    body: clauses.join(" "),
    confirmLabel: "Stage anyway",
    confirmVariant: "destructive" as const,
  };
}

/** Each path's base name, or for paths that share one, as many of the folders above
 *  it as tell them apart. */
function distinctNames(paths: string[]): string[] {
  // A trailing slash stays with its name: git lists an untracked folder as `dir/`.
  const split = paths.map((path) => path.split(/\/(?=.)/));
  const tail = (parts: string[], depth: number) =>
    parts.slice(-depth).join("/");
  return split.map((parts, i) => {
    let depth = 1;
    while (
      depth < parts.length &&
      split.some(
        (other, j) => j !== i && tail(other, depth) === tail(parts, depth),
      )
    )
      depth += 1;
    return tail(parts, depth);
  });
}

/** "a", "a and b", "a, b and c". */
function listed(names: string[]): string {
  return names.length > 1
    ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
    : names[0];
}

/** Asked before Continue skips a pick with nothing staged. Git can't tell a side kept
 *  on purpose from a resolution that was never staged, so the prompt names the files
 *  that could hold one; empty `paths` = they couldn't be read. */
export function skipPickPrompt(paths: string[]) {
  // Git lists an untracked folder as one entry, `dir/`, whatever it holds.
  const noun = paths.some((path) => path.endsWith("/"))
    ? "files or folders"
    : "files";
  const which =
    paths.length <= 3
      ? listed(distinctNames(paths))
      : `${paths.length} ${noun}`;
  const stageFirst =
    paths.length === 0
      ? "If you have unstaged changes that belong to this cherry-pick, go back and stage them first."
      : `If the changes in ${which} belong to this cherry-pick, go back and stage them first.`;
  return {
    title: "Skip the cherry-pick?",
    body: `Nothing is staged, so there's nothing to commit. ${stageFirst} If you skip it, your files stay as they are, but the original commit's message and author aren't used.`,
    confirmLabel: "Skip cherry-pick",
    confirmVariant: "default" as const,
    cancelLabel: "Go back",
  };
}

type AbortKeep = "unstage" | "copy" | "nothing";

/** How to keep the edits in one named file, and in several. */
const ABORT_KEEP: Record<AbortKeep, { one: string; many: string } | null> = {
  unstage: {
    one: "To keep them, go back and unstage the file first.",
    many: "To keep them, go back and unstage these files first.",
  },
  copy: {
    one: "To keep them, go back and copy the file somewhere else first.",
    many: "To keep them, go back and copy these files somewhere else first.",
  },
  nothing: null,
};

/** The files whose other edits an Abort of `op` would lose, as the question says it:
 *  the sentence ahead of their names, and how to keep them. `paths` null = Git couldn't
 *  say; null = there is nothing to add. */
export function abortLossesCopy(
  op: "merge" | "rebase" | "cherry-pick" | "revert",
  losses: { paths: string[] | null; keep: AbortKeep },
): { lead: string; keep: string | null } | null {
  const { paths, keep } = losses;
  if (paths === null)
    return {
      // A rebase's abort resets every file. The others take what is staged, and the
      // ignored files that stand where they put one back. Neither sentence says "since the
      // stop": a popped stash brings back older edits, and Git stages its new files by itself.
      lead:
        op === "rebase"
          ? "Couldn't check for other changes. Any you have in other files will be lost too."
          : "Couldn't check for other changes. Any that are staged will be lost too.",
      keep: null,
    };
  if (paths.length === 0) return null;
  const advice = ABORT_KEEP[keep];
  return paths.length === 1
    ? {
        lead: "Your other changes in this file will be lost too:",
        keep: advice?.one ?? null,
      }
    : {
        lead: `Your other changes in these ${paths.length} files will be lost too:`,
        keep: advice?.many ?? null,
      };
}
