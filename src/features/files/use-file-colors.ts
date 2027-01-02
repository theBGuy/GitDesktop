import { highlighter } from "@git-diff-view/core";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { DIFF_MAX_LINE_CHARS, shortenLine } from "@/features/diff/cap-diff";
import { diffLang } from "@/features/diff/diff-lang";
import {
  HIGHLIGHT_LINE_MAX_CHARS,
  HIGHLIGHT_MAX_CHARS_HLJS,
  SHIKI_LINE_MAX_CHARS,
  SHIKI_LONG_LINES_MAX_CHARS,
} from "@/features/diff/highlight-budget";
import type {
  FileTokens,
  FileWorkRequest,
} from "@/features/diff/highlight-worker-shared";
import { installHljsGapIsolation } from "@/features/diff/hljs-gap-isolation";
import { installPatchedJsGrammars } from "@/features/diff/hljs-ts-no-jsx";
import { isBuiltinShikiLang } from "@/features/diff/shiki-highlighter";
import { ensureCustomLanguages } from "@/features/diff/syntax";
import {
  FILE_WORKER_MAX_CHARS,
  requestFileTokens,
} from "@/features/diff/use-worker-highlight";
import { useEffectiveSyntax } from "@/lib/syntax/queries";
import { displayLine, hljsTokens, type LineRun, runsOf } from "./line-runs";
import type { FileText } from "./viewed-file";

// The engine is one shared object, and the viewer can open before any diff has
// loaded. The same calls in the same order as DiffSurface.tsx; both idempotent.
const engine = highlighter.getHighlighterEngine();
installHljsGapIsolation();
installPatchedJsGrammars(engine);

export interface FileColors {
  /** The runs of one drawn line; their texts joined equal
   *  `displayLine(line).text` exactly. */
  runsFor(index: number): readonly LineRun[];
}

/** Lines whose runs are kept, so that a drawn row gets the same array again. */
const RUNS_KEPT = 2_000;

const NO_RUNS: readonly LineRun[] = [];

/** What a finished pass says, with the text and route it was made for. */
interface Answer {
  path: string;
  text: string;
  lines: readonly string[];
  lang: string;
  engine: FileWorkRequest["engine"];
  /** The user's languages that were sent with it, as text. */
  sent: string;
  /** Null: no tokens for the whole file, so each line is colored alone. */
  tokens: FileTokens | null;
}

/** The text a pass reads, or null when it is longer than `ceiling`: the lines
 *  joined, with `cutText` of each one longer than `wholeMax`, and where those
 *  start in it. */
function passText(
  lines: readonly string[],
  ceiling: number,
  wholeMax: number,
  cutText: (line: string) => string,
): { text: string; cutLineStarts: number[] } | null {
  const parts: string[] = [];
  const cutLineStarts: number[] = [];
  let start = 0;
  for (const line of lines) {
    const isCut = line.length > wholeMax;
    if (isCut) cutLineStarts.push(start);
    const part = isCut ? cutText(line) : line;
    const end = start + part.length;
    if (end > ceiling) return null;
    parts.push(part);
    start = end + 1;
  }
  return { text: parts.join("\n"), cutLineStarts };
}

/** How many characters the lines too long to be drawn whole have together. */
const longLineChars = (lines: readonly string[]): number =>
  lines.reduce(
    (sum, { length }) => (length > DIFF_MAX_LINE_CHARS ? sum + length : sum),
    0,
  );

/** One line colored by highlight.js without the lines around it. About 90 rows
 *  are drawn at once, and minified text costs 0.7 ms per 1,000 characters. */
function loneRuns(text: string, lang: string): readonly LineRun[] {
  try {
    if (!engine.registered(lang)) return [{ text }];
    const head = shortenLine(text, HIGHLIGHT_LINE_MAX_CHARS).text;
    return runsOf(text, hljsTokens(engine.highlight(lang, head)), 0);
  } catch {
    return [{ text }];
  }
}

/** The line of `answer` whose tokens fit line `index` of `lines`: the one at
 *  the same place from the top, else from the end, if its text is the same. */
function sameLineIn(
  answer: Answer,
  lines: readonly string[],
  index: number,
): number | null {
  const line = lines[index];
  if (answer.lines[index] === line) return index;
  const fromEnd = answer.lines.length - lines.length + index;
  return answer.lines[fromEnd] === line ? fromEnd : null;
}

function colorsOf(
  lines: readonly string[],
  lang: string | null,
  answer: Answer | null,
): FileColors {
  const kept = new Map<number, readonly LineRun[]>();
  const compute = (index: number): readonly LineRun[] => {
    const { text, hidden } = displayLine(lines[index]);
    if (text === "") return NO_RUNS;
    if (!answer || lang === null) return [{ text }];
    if (!answer.tokens) return loneRuns(text, lang);
    const at = sameLineIn(answer, lines, index);
    if (at === null) return [{ text }];
    // The highlight.js pass can have an empty line in place of a long one.
    const { lineStarts } = answer.tokens;
    if (hidden > 0 && lineStarts[at] === lineStarts[at + 1])
      return loneRuns(text, lang);
    return runsOf(text, answer.tokens, at);
  };
  return {
    runsFor(index) {
      if (lines[index] === undefined) return NO_RUNS;
      const known = kept.get(index);
      if (known) return known;
      const runs = compute(index);
      if (kept.size >= RUNS_KEPT) kept.clear();
      kept.set(index, runs);
      return runs;
    },
  };
}

/**
 * A file's colors, as the app's diffs give them. The first render is plain and
 * colors follow after the paint; a new object means the rows need a redraw.
 */
export function useFileColors({
  repoPath,
  path,
  file,
}: {
  repoPath: string;
  path: string;
  file: FileText;
}): FileColors {
  const { text, lines } = file;
  const { syntaxMap, customLanguages } = useEffectiveSyntax(repoPath);
  const lang = diffLang(path, syntaxMap) ?? null;
  const custom =
    lang === null ? undefined : customLanguages.find((c) => c.id === lang);

  const isShiki =
    lang !== null &&
    ((custom?.tmGrammar ?? null) !== null || isBuiltinShikiLang(lang));
  const engineName = isShiki ? "shiki" : "hljs";
  // What the pass reads of the user's languages: its own grammar, or every keyword
  // language, which highlight.js can find inside another one.
  const sentLanguages = customLanguages.filter((c) =>
    isShiki ? c === custom : !c.tmGrammar,
  );
  // As text: another entry or a new order in the settings makes new objects.
  const sent = JSON.stringify(sentLanguages);

  const [stored, setStored] = useState<Answer | null>(null);
  const sameLang = stored !== null && stored.lang === lang;
  const current =
    sameLang &&
    stored.engine === engineName &&
    stored.sent === sent &&
    stored.text === text;
  // Until the next answer, one for an older text or other languages of the user's still
  // colors the lines of the same file that didn't change.
  const answer = current || (sameLang && stored.path === path) ? stored : null;

  const colors = useMemo(
    () => colorsOf(lines, lang, answer),
    [lines, lang, answer],
  );

  /** Starts the pass the route asks for; returns what cancels it. */
  const startPass = useEffectEvent((): (() => void) | undefined => {
    if (lang === null) return;
    const settle = (tokens: FileTokens | null) =>
      setStored({ path, text, lines, lang, engine: engineName, sent, tokens });
    ensureCustomLanguages(customLanguages);

    if (!isShiki && !engine.registered(lang)) {
      // An earlier answer is from a language that has been removed since.
      if (stored !== null) setStored(null);
      return;
    }
    // The long lines whole where they fit, so that what they open or close counts
    // for the lines after them. Else highlight.js gets an empty line for each: a
    // string that a cut one leaves open would color the lines after it.
    const passOf = (wholeMax: number) =>
      isShiki
        ? passText(
            lines,
            FILE_WORKER_MAX_CHARS,
            Math.min(wholeMax, SHIKI_LINE_MAX_CHARS),
            (line) => displayLine(line).text,
          )
        : passText(lines, HIGHLIGHT_MAX_CHARS_HLJS, wholeMax, () => "");
    const keepWhole =
      !isShiki || longLineChars(lines) <= SHIKI_LONG_LINES_MAX_CHARS;
    const pass =
      (keepWhole ? passOf(Infinity) : null) ?? passOf(DIFF_MAX_LINE_CHARS);
    if (pass === null) {
      settle(null);
      return;
    }
    return requestFileTokens(
      {
        engine: engineName,
        lang,
        customLanguages: sentLanguages,
        ...pass,
      },
      settle,
    );
  });

  const isAnswered = useEffectEvent(() => current);

  // biome-ignore lint/correctness/useExhaustiveDependencies: these five are what a pass is made for; startPass reads the rest when it runs.
  useEffect(() => {
    if (lang === null || text === "" || isAnswered()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    // A frame, then a task: an effect from a click can run before the paint.
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        cancel = startPass();
      }, 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      cancel?.();
    };
  }, [text, path, lang, engineName, sent]);

  return colors;
}
