// What the file viewer shows of one path at one version. Types only.
import type { DiffContentSource } from "@/features/diff/content-source";

export interface ViewTarget {
  repoPath: string;
  path: string;
  /** Null: the working tree. */
  rev: string | null;
  source: DiffContentSource;
  /** Read instead when the file is absent at `rev` (the diff's old side); absent: no second read. */
  olderRev?: string | null;
}

export interface FileText {
  /** The decoded text, without a byte-order mark. */
  text: string;
  /** `text` split at LF or CRLF, no terminators; a final terminator adds no empty line. */
  lines: readonly string[];
  /** Some bytes had no meaning in the encoding and show as replacement characters. */
  lossy: boolean;
  encoding: "utf-8" | "utf-16le" | "utf-16be";
  /** Whether the bytes start with a byte-order mark; "Copy file" puts it back. */
  bom: boolean;
}

export interface Shown {
  rev: string | null;
  older: boolean;
}

export type ViewedFile =
  | { kind: "text"; text: FileText; size: number; shown: Shown }
  | { kind: "lfsPointer"; text: FileText; size: number; shown: Shown }
  | { kind: "image"; base64: string; mime: string; size: number; shown: Shown }
  | { kind: "binary"; size: number; shown: Shown }
  | { kind: "tooLarge"; size: number | null; shown: Shown }
  /** It starts like a picture, and its header can't be read. */
  | { kind: "unreadable"; shown: Shown }
  | { kind: "link"; target: string | null; shown: Shown }
  | { kind: "behindLink"; shown: Shown }
  | { kind: "submodule"; shown: Shown }
  | { kind: "folder"; shown: Shown }
  | { kind: "absent" };
