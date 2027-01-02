// Shared between the worker entry (`highlight-worker.ts`) and the main thread
// (diffs and the file viewer), so the worker implementation never enters a
// main-thread chunk: it is referenced only via `new Worker(new URL(...))`.
// A diff's request has no `kind`; a whole file's carries one.
import type { DiffAST } from "@git-diff-view/core";
import type { CustomLanguage } from "@/lib/settings/api";
import type { CutLine } from "./cap-diff";

/** djb2 over a full string: a short tag for a text, never its identity. Two
 *  texts of one length can share its 32 bits, by chance or on purpose. */
export function djb2(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h * 33) ^ s.charCodeAt(i);
  return h >>> 0;
}

/** One tokenized side: its text, which the main thread finds it by, and its HAST. */
export interface HighlightAst {
  raw: string;
  ast: DiffAST;
}

/** The worker's payload: the per-side tokenized ASTs (old + new). */
export interface WorkerAsts {
  sides: HighlightAst[];
}

/** A diff's work, posted from the main thread. It is Shiki-only, so there's no
 *  engine flag — the call site only requests when the file routes to Shiki. */
export interface HighlightWorkRequest {
  id: number;
  filePath: string;
  /** Already resolved on the main thread via `diffLang`. */
  lang: string;
  hunkText: string;
  /** The lines cut short in `hunkText`, whose heads and rests are colored along,
   *  and the uncut ones that read like a cut one (`shortenLongLines` tells why). */
  cutLines: readonly CutLine[];
  content: { old: string | null; new: string | null } | null;
  /** A custom language's raw tmLanguage JSON, when that's what routed to Shiki. */
  tmGrammar: object | null;
}

/** The worker's reply. `result: null` means "couldn't highlight — keep the
 *  interim paint". */
export interface HighlightWorkResponse {
  id: number;
  result: WorkerAsts | null;
}

export interface TokenStyle {
  className?: string;
  color?: string;
  italic?: boolean;
  bold?: boolean;
}

/** A whole file's tokens by offset; the text stays on the main thread. */
export interface FileTokens {
  /** Where each line's tokens start in `ends` and `styles`; one more entry
   *  closes the last line. */
  lineStarts: Uint32Array<ArrayBuffer>;
  /** Each token's end column in its line (a drawn line fits 16 bits). */
  ends: Uint16Array<ArrayBuffer>;
  /** Each token's index in `palette`. */
  styles: Uint16Array<ArrayBuffer>;
  palette: TokenStyle[];
}

/** Asks a worker of its own for a whole file's tokens; `text` is its lines
 *  joined by "\n". */
export interface FileWorkRequest {
  kind: "file";
  engine: "shiki" | "hljs";
  lang: string;
  /** The user's languages the file needs: for Shiki the one behind `lang`, for
   *  highlight.js every keyword one, since a file can embed them (CSS in HTML). */
  customLanguages: readonly CustomLanguage[];
  text: string;
  /** Where each line that isn't whole in `text` starts there, ascending. It is
   *  colored without a say in the lines after it. */
  cutLineStarts: readonly number[];
}

/** `result: null`: couldn't color it. */
export interface FileWorkResponse {
  result: FileTokens | null;
}
