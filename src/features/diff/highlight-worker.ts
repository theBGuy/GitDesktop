/**
 * The syntax-highlighting Web Worker. It answers two requests, never both in one
 * worker: a diff's (no `kind`), Shiki (TextMate) only and described first, and
 * the file viewer's whole file (`kind: "file"`), see {@link fileTokens}.
 *
 * Some languages the repo routes to Shiki for correctness (Rust, TSX, Astro,
 * Svelte, custom-grammar languages &c.) are too big to tokenize synchronously on
 * first paint: a 1MB tsx file would block the UI for ~3s (measured ≈3.2ms/KB).
 * Over the per-engine char budget (see DiffSurface.tsx) the sync path skips
 * Shiki, so those files fall back to the view's own highlight.js pass (or plain
 * past the renderer's line cap) — the WRONG engine for languages routed off
 * highlight.js on purpose. This worker fixes exactly that: it tokenizes the diff
 * off-thread and ships back the per-side HAST ASTs, which the main thread feeds
 * into a REAL local `initSyntax` so the resulting instance is indistinguishable
 * from a locally-highlighted one (its `syntaxFile` is populated, so the view's
 * clone restores rather than wipes the highlighting on mount).
 *
 * Why ASTs, not a `getBundle()` transfer: a merged (`createInstance(data,
 * bundle)`) Shiki instance has no `oldFileResult`/`newFileResult.syntaxFile`, so
 * the view clone's no-arg `initSyntax()` re-reads empty syntax lines and wipes
 * the highlighting to plain (verified against @git-diff-view/core 0.1.7
 * `DiffFile.initSyntax` + @git-diff-view/react 0.1.7 `DiffViewWithRef`'s
 * highlight effect). The bundle is also far heavier (a 12K-line file: ~45MB vs
 * ~17MB of ASTs) and its weight killed the WebView2 renderer live.
 *
 * Everything here is FAIL-OPEN: any failure (grammar load, tokenize throw)
 * responds `result: null`, and the main thread falls back by itself.
 *
 * This module and what it imports take the diff library from
 * `@git-diff-view/core` alone, highlight.js included, never from
 * `@git-diff-view/react`: that would put React in the worker chunk.
 */
import { DiffFile, disableCache, highlighter } from "@git-diff-view/core";
import { createTokenWriter, hljsTokens } from "@/features/files/line-runs";
import type { CustomLanguage } from "@/lib/settings/api";
import { limitNesting } from "./gap-isolation";
import type {
  FileTokens,
  FileWorkRequest,
  FileWorkResponse,
  HighlightAst,
  HighlightWorkRequest,
  HighlightWorkResponse,
  WorkerAsts,
} from "./highlight-worker-shared";
import { installPatchedJsGrammars } from "./hljs-ts-no-jsx";
import { withLineRests } from "./line-rests";
import {
  ensureBuiltinShikiLang,
  ensureShikiGrammars,
  isShikiLang,
  type LineTokenState,
  shikiDiffHighlighter,
  shikiLineTokens,
} from "./shiki-highlighter";
import { ensureCustomLanguages } from "./syntax";

// The library skips getAST for a text it has cached, and `handle` collects the
// trees there: with the cache on, a repeated diff would answer with none.
disableCache();

/**
 * Load the Shiki grammar behind `lang` into the worker's own engine: `custom`'s
 * when it has one, else the built-in. The worker starts with no grammars loaded,
 * so it always loads on demand. Resolves true when highlighting can proceed,
 * false to fall back (interim paint).
 */
async function ensureGrammar(
  lang: string,
  custom: CustomLanguage | null,
): Promise<boolean> {
  if (custom?.tmGrammar) {
    ensureShikiGrammars([custom]);
    // A grammar Shiki refused would send the core to its uncapped lowlight
    // fallback over the whole padded buffer; keep the interim paint instead.
    return isShikiLang(lang);
  }
  // A built-in Shiki language (astro/tsx/rust &c.): the dynamic `@shikijs/langs/*`
  // imports work in a Vite module worker.
  return ensureBuiltinShikiLang(lang);
}

/** A custom language that carries just its grammar. */
const languageOf = (lang: string, tmGrammar: object): CustomLanguage => ({
  id: lang,
  name: lang,
  keywords: "",
  lineComment: "",
  blockCommentStart: "",
  blockCommentEnd: "",
  stringDelimiters: "",
  caseInsensitive: false,
  tmGrammar: tmGrammar as Record<string, unknown>,
});

export async function handle(
  req: HighlightWorkRequest,
): Promise<WorkerAsts | null> {
  const { lang, tmGrammar } = req;
  const ready = await ensureGrammar(
    lang,
    tmGrammar && languageOf(lang, tmGrammar),
  );
  if (!ready) return null;

  const file = DiffFile.createInstance({
    oldFile: {
      fileName: req.filePath,
      fileLang: req.lang,
      content: req.content?.old ?? null,
    },
    newFile: {
      fileName: req.filePath,
      fileLang: req.lang,
      content: req.content?.new ?? null,
    },
    hunks: [req.hunkText],
  });
  file.initRaw();

  // Wrap the real Shiki highlighter so we CAPTURE each side's AST as initSyntax
  // drives getAST (once per side — old then new), instead of shipping the whole
  // built DiffFile. initSyntax alone calls getAST for both sides via each
  // File.doSyntax (core composeSyntax) — no build*/getBundle needed.
  // The same hunk-scoped highlighter the sync path uses (no line cap, gap
  // isolation), so a deep hunk gets the same tokens on either path; the
  // request's own char ceiling (WORKER_MAX_CHARS) bounds the patch, not the
  // padded texts the library builds from it.
  const inner = shikiDiffHighlighter();
  const colored = withLineRests(inner, file, req.cutLines);
  const sides: HighlightAst[] = [];
  const capturing = {
    ...inner,
    getAST: (raw: string, fileName?: string, lang?: string) => {
      const ast = colored.getAST(raw, fileName, lang);
      // An unchanged side (identical old/new content) tokenizes to the same AST,
      // so store it once.
      if (!sides.some((s) => s.raw === raw)) sides.push({ raw, ast });
      return ast;
    },
  };
  file.initSyntax({ registerHighlighter: capturing });

  return { sides };
}

/** About how much text one Shiki call gets: all its tokens are objects until
 *  they are written, so this bounds what a long file takes in memory. */
const CHUNK_CHARS = 64_000;

/**
 * A whole file's Shiki tokens, in chunks of whole lines that carry the grammar
 * state. A line that isn't whole is a chunk of its own whose state goes nowhere,
 * since a string it leaves open would color the lines after it.
 */
function shikiTokens({
  lang,
  text,
  cutLineStarts,
}: FileWorkRequest): FileTokens {
  const writer = createTokenWriter();
  let state: LineTokenState | undefined;
  let start = 0;
  let nextCut = 0;
  for (;;) {
    const isCut = start === cutLineStarts[nextCut];
    if (isCut) nextCut++;
    let newline = text.indexOf("\n", isCut ? start : start + CHUNK_CHARS);
    // Any other chunk ends before the next cut line.
    const cutStart = cutLineStarts[nextCut];
    if (!isCut && cutStart !== undefined)
      if (newline === -1 || newline >= cutStart) newline = cutStart - 1;
    const end = newline === -1 ? text.length : newline + 1;
    const chunk = shikiLineTokens(text.slice(start, end), lang, state);
    // The chunk keeps its last "\n" so that a "\r" before it reads as in one
    // pass; the empty line after it belongs to the next chunk.
    const lines = newline === -1 ? chunk.lines : chunk.lines.slice(0, -1);
    for (const line of lines) {
      for (const { content, color, fontStyle = 0 } of line) {
        // Shiki's FontStyle bits: Italic = 1, Bold = 2.
        writer.token(content.length, {
          color,
          italic: (fontStyle & 1) !== 0,
          bold: (fontStyle & 2) !== 0,
        });
      }
      writer.endLine();
    }
    if (newline === -1) return writer.finish();
    if (!isCut) state = chunk.state;
    start = end;
  }
}

/** A whole file's tokens; null when its engine has no grammar for it. */
export async function fileTokens(
  req: FileWorkRequest,
): Promise<FileTokens | null> {
  const { engine, lang, customLanguages } = req;
  if (engine === "shiki") {
    const custom = customLanguages.find((c) => c.id === lang) ?? null;
    return (await ensureGrammar(lang, custom)) ? shikiTokens(req) : null;
  }
  // The window's engine without its gap isolation: that is for a diff's padded
  // buffer, and a file that is half empty lines would pass for one. The nesting
  // limit that comes with it is applied here, since `hljsTokens` calls itself
  // once per level.
  const hljs = highlighter.getHighlighterEngine();
  installPatchedJsGrammars(hljs);
  ensureCustomLanguages(customLanguages);
  if (!hljs.registered(lang)) return null;
  return hljsTokens(limitNesting(hljs.highlight(lang, req.text)));
}

async function answerFile(req: FileWorkRequest): Promise<void> {
  const result = await fileTokens(req).catch(() => null);
  const res: FileWorkResponse = { result };
  self.postMessage(res, {
    transfer: result
      ? [result.lineStarts.buffer, result.ends.buffer, result.styles.buffer]
      : [],
  });
}

// Only wire the message handler inside a real Worker context (no `document`).
// Nothing on the main thread imports this entry anymore (shared helpers live in
// highlight-worker-shared.ts) — the guard is defence-in-depth so an accidental
// future re-import can't install an onmessage handler on the app window.
if (typeof document === "undefined") {
  self.onmessage = (
    e: MessageEvent<HighlightWorkRequest | FileWorkRequest>,
  ) => {
    const req = e.data;
    if ("kind" in req) {
      void answerFile(req);
      return;
    }
    handle(req)
      .then((result) => {
        const res: HighlightWorkResponse = { id: req.id, result };
        self.postMessage(res);
      })
      .catch(() => {
        // Fail-open: any throw (grammar load, tokenize, clone) → keep interim paint.
        const res: HighlightWorkResponse = { id: req.id, result: null };
        self.postMessage(res);
      });
  };
}
