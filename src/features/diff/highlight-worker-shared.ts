// Shared between the worker entry (`highlight-worker.ts`) and the main thread
// (`use-worker-highlight.ts`, `DiffSurface.tsx`), so the worker implementation
// never enters a main-thread chunk: the main thread imports from here, and
// references the worker only via `new Worker(new URL("./highlight-worker.ts",
// ...))`.
import type { DiffAST } from "@git-diff-view/core";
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

/** Work posted from the main thread. The worker is Shiki-only, so there's no
 *  engine flag — the call site only requests when the file routes to Shiki. */
export interface HighlightWorkRequest {
  id: number;
  filePath: string;
  /** Already resolved on the main thread via `diffLang`. */
  lang: string;
  hunkText: string;
  /** The lines cut short in `hunkText`, whose heads and rests are colored along. */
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
