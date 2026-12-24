import { useAgentStore } from "@/features/agent/store";
import type { DraftComment } from "@/features/agent/store/types";
import { djb2 } from "@/features/diff/highlight-worker-shared";

export type Side = "old" | "new";
/** A side a newer build wrote reads as the new one, where most comments are. */
export const sideOf = (comment: Pick<DraftComment, "side">): Side =>
  comment.side === "old" ? "old" : "new";

export const EXCERPT_LINES = 40;

// ---------------------------------------------------------------- the draft's

const ids = new WeakMap<DraftComment, string>();
let minted = 0;

/** A comment has no id of its own; this one lasts as long as the object. */
export function commentId(comment: DraftComment): string {
  const known = ids.get(comment);
  if (known) return known;
  const id = `comment-${++minted}`;
  ids.set(comment, id);
  return id;
}

export const NO_COMMENTS: readonly DraftComment[] = [];

export const draftComments = (sessionId: string): readonly DraftComment[] =>
  useAgentStore.getState().drafts[sessionId]?.comments ?? NO_COMMENTS;

export function addComment(
  sessionId: string,
  comment: DraftComment,
  at?: number,
) {
  useAgentStore.getState().setDraft(sessionId, ({ comments }) => ({
    comments: comments.toSpliced(at ?? comments.length, 0, comment),
  }));
}

/** Answers where it was, or -1 when the draft no longer holds it. */
export function removeComment(
  sessionId: string,
  comment: DraftComment,
): number {
  const at = draftComments(sessionId).indexOf(comment);
  if (at !== -1)
    useAgentStore.getState().setDraft(sessionId, ({ comments }) => ({
      comments: comments.filter((one) => one !== comment),
    }));
  return at;
}

/** By identity; `next` keeps the id, so its card stays. False when the draft no longer
 *  holds `old`: it was sent or removed. */
export function replaceComment(
  sessionId: string,
  old: DraftComment,
  next: DraftComment,
): boolean {
  if (!draftComments(sessionId).includes(old)) return false;
  ids.set(next, commentId(old));
  useAgentStore.getState().setDraft(sessionId, ({ comments }) => ({
    comments: comments.map((one) => (one === old ? next : one)),
  }));
  return true;
}

// ---------------------------------------------------------------- the file's text

// Seven digits: how many git prints grows with the repository.
const BLOB_IDS =
  /^index ([0-9a-f]{4,7})[0-9a-f]*\.\.([0-9a-f]{4,7})[0-9a-f]*(?: \d+)?$/gm;

/** Which text one side of a file has in a diff. Git's own id of it, so it is the same
 *  before and after a commit, in any scope, under a new name and with whitespace hidden;
 *  a diff without ids is told apart by its hunks. */
export function versionOf(patch: string, side: Side): string {
  const pairs = [...patch.matchAll(BLOB_IDS)];
  if (pairs.length > 0)
    return pairs.map((pair) => pair[side === "old" ? 1 : 2]).join();
  const hunks = patch.slice(Math.max(0, patch.search(/^@@ /m)));
  return `${hunks.length}-${djb2(hunks).toString(36)}`;
}

/** A comment stands on its line only over the text it was written on. It never moves: over
 *  any other text it is listed with its number and its quote. */
export const standsOn = (
  { version }: Pick<DraftComment, "version">,
  side: Side,
  patch: string,
) => version === versionOf(patch, side);

// ---------------------------------------------------------------- words

/** "line 31" or "lines 28 to 31". */
export const lineWords = ({
  line,
  endLine,
}: Pick<DraftComment, "line" | "endLine">) =>
  endLine === undefined || endLine === line
    ? `line ${line}`
    : `lines ${line} to ${endLine}`;
