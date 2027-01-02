// What a list of file rows hands the file viewer. Types only.
import type { DiffContentSource } from "@/features/diff/content-source";

/** Where the file was deleted; it picks the words of the note over its older version. */
export type DeletedIn = "commit" | "changes" | "workingTree";

/** The version a file row opens. `olderRev` is read when the file isn't at `rev`; null: nothing
 *  older is known. */
export interface FileVersion {
  rev: string | null;
  olderRev: string | null;
  source: DiffContentSource;
  deletedIn: DeletedIn;
}

/** What a list of file rows offers for View file: a version, or why there is none yet. */
export type ViewOffer =
  | { kind: "ready"; version: FileVersion }
  | { kind: "held"; why: "loading" | "offline" | "unknown" };
