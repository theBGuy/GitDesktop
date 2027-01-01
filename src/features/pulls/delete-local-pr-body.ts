import { type LocalPr, openPendingUpdate } from "@/lib/pulls/local";

/**
 * What the delete question of a local pull request says. The update clause goes by what
 * `deleteLocalPr` marks for the discard that follows it, so a closed record's update gets
 * none. Nothing discards the checkout of a paused merge, whatever the record's status.
 */
export function deleteLocalPrBody(pr: LocalPr): string {
  const count = pr.comments.length;
  const comments =
    count > 0 ? `its ${count} comment${count === 1 ? "" : "s"}` : null;
  const update = openPendingUpdate(pr)
    ? "its unfinished conflict resolution, with the changes in it"
    : null;
  const both = comments && update ? `, ${comments} and ${update}` : null;
  const one = comments ?? update;
  // The stored record is untrusted JSON.
  const path: unknown = pr.pendingMerge?.worktreePath;
  const isPaused = typeof path === "string" && path !== "";
  return [
    `Permanently deletes "${pr.title}"${both ?? (one ? ` and ${one}` : "")}.`,
    isPaused &&
      "Its merge is paused on conflicts. That work is kept: you find it under “Show” at the top of this list.",
    "The branches are not affected.",
    "This cannot be undone.",
  ]
    .filter(Boolean)
    .join(" ");
}
