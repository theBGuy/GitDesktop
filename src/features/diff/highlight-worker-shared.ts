// Shared between the worker entry (`highlight-worker.ts`) and the main thread
// (diffs and the file viewer), so the worker implementation never enters a
// main-thread chunk: it is referenced only via `new Worker(new URL(...))`.
// A diff's messages have no `kind`; every other request and reply carries one.
import type { DiffAST } from "@git-diff-view/core";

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

/** A diff's work, posted from the main thread. The worker is Shiki-only, so
 *  there's no engine flag — the call site only requests when the file routes to
 *  Shiki. */
export interface HighlightWorkRequest {
  id: number;
  filePath: string;
  /** Already resolved on the main thread via `diffLang`. */
  lang: string;
  hunkText: string;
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

/** Asks for a whole file's tokens; `text` is its drawn lines joined by "\n". */
export interface FileWorkRequest {
  kind: "file";
  id: number;
  lang: string;
  text: string;
  /** Where each line that was cut to be drawn starts in `text`, ascending. It is
   *  colored without a say in the lines after it. */
  cutLineStarts: readonly number[];
  tmGrammar: object | null;
}

/** Stops a file request at its next chunk; it gets no reply. */
export interface FileWorkCancel {
  kind: "cancelFile";
  id: number;
}

/** `result: null`: couldn't color it. */
export interface FileWorkResponse {
  kind: "file";
  id: number;
  result: FileTokens | null;
}
