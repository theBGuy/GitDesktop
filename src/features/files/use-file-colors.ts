import { highlighter } from "@git-diff-view/core";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { DIFF_MAX_LINE_CHARS, shortenLine } from "@/features/diff/cap-diff";
import { diffLang } from "@/features/diff/diff-lang";
import {
  HIGHLIGHT_LINE_MAX_CHARS,
  HIGHLIGHT_MAX_CHARS_HLJS,
} from "@/features/diff/highlight-budget";
import type { FileTokens } from "@/features/diff/highlight-worker-shared";
import { installHljsGapIsolation } from "@/features/diff/hljs-gap-isolation";
import { installPatchedJsGrammars } from "@/features/diff/hljs-ts-no-jsx";
import { isBuiltinShikiLang } from "@/features/diff/shiki-highlighter";
import { ensureCustomLanguages } from "@/features/diff/syntax";
import {
  FILE_WORKER_MAX_CHARS,
  requestFileTokens,
} from "@/features/diff/use-worker-highlight";
import type { CustomLanguage } from "@/lib/settings/api";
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
  custom: CustomLanguage | undefined;
  /** Null: no tokens for the whole file, so each line is colored alone. */
  tokens: FileTokens | null;
}

/** The text a pass reads, or null when it is longer than `ceiling`: the lines
 *  joined, with `cutText` of each one too long to be drawn whole, and where
 *  those start in it. */
function passText(
  lines: readonly string[],
  ceiling: number,
  cutText: (line: string) => string,
): { text: string; cutLineStarts: number[] } | null {
  const parts: string[] = [];
  const cutLineStarts: number[] = [];
  let length = 0;
  for (const line of lines) {
    const isCut = line.length > DIFF_MAX_LINE_CHARS;
    if (isCut) cutLineStarts.push(length);
    const part = isCut ? cutText(line) : line;
    length += part.length + 1;
    if (length > ceiling) return null;
    parts.push(part);
  }
  return { text: parts.join("\n"), cutLineStarts };
}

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
    // The highlight.js pass had an empty line in place of a cut one.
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

  const [stored, setStored] = useState<Answer | null>(null);
  const sameRoute =
    stored !== null && stored.lang === lang && stored.custom === custom;
  const current = sameRoute && stored.text === text;
  // An older text of the same file still colors the lines that didn't change.
  const answer = current || (sameRoute && stored.path === path) ? stored : null;

  const colors = useMemo(
    () => colorsOf(lines, lang, answer),
    [lines, lang, answer],
  );

  /** Starts the pass the route asks for; returns what cancels it. */
  const startPass = useEffectEvent((): (() => void) | undefined => {
    if (lang === null) return;
    const settle = (tokens: FileTokens | null) =>
      setStored({ path, text, lines, lang, custom, tokens });
    if (customLanguages.length > 0) ensureCustomLanguages(customLanguages);

    const tmGrammar = custom?.tmGrammar ?? null;
    if (tmGrammar !== null || isBuiltinShikiLang(lang)) {
      const drawn = passText(
        lines,
        FILE_WORKER_MAX_CHARS,
        (line) => displayLine(line).text,
      );
      if (drawn !== null)
        return requestFileTokens({ lang, ...drawn, tmGrammar }, settle);
      settle(null);
      return;
    }
    if (!engine.registered(lang)) return;
    // Without the cut lines: a string that one leaves open would color the lines
    // after it. An empty line keeps the others' places and context.
    const uncut = passText(lines, HIGHLIGHT_MAX_CHARS_HLJS, () => "");
    let tokens: FileTokens | null = null;
    try {
      if (uncut !== null)
        tokens = hljsTokens(engine.highlight(lang, uncut.text));
    } catch {
      // A grammar that throws on the whole file can still do single lines.
    }
    settle(tokens);
  });

  const isAnswered = useEffectEvent(() => current);

  // biome-ignore lint/correctness/useExhaustiveDependencies: these four are what a pass is made for; startPass reads the rest when it runs.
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
  }, [text, path, lang, custom]);

  return colors;
}
