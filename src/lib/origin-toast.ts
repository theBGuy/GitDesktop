import { originNoteFor } from "@/lib/stores/notifications";
import { toastError, toastErrorWithNote } from "@/lib/toast";

/** {@link toastError} for work started in `repoPath`, naming that repository once
 *  the user has left it. Call it after the await that failed. */
export function toastErrorFrom(repoPath: string, e: unknown): void {
  const note = originNoteFor(repoPath);
  if (note) toastErrorWithNote(e, note);
  else toastError(e);
}

/** `note` led by the repository it is about once the user has left that one. Call
 *  it after the await. */
export function noteWithOrigin(repoPath: string, note: string): string {
  const origin = originNoteFor(repoPath);
  return origin ? `${origin} · ${note}` : note;
}
