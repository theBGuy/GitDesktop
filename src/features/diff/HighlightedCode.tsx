import hljs from "highlight.js/lib/common";
import { useMemo } from "react";
import { cn } from "@/lib/utils";
import { DIFF_MAX_LINE_CHARS, longestLineLength } from "./cap-diff";
import "./code-highlight.css";
import { diffLang } from "./diff-lang";

/**
 * A read-only, syntax-highlighted view of a whole file's text. Highlights the
 * full content in one pass (so multi-line strings/comments keep their context,
 * unlike per-line highlighting) via highlight.js. The whole text shows plain,
 * never cut, for a language highlight.js doesn't recognize, for a caller's
 * `plain`, and when a line is longer than `DIFF_MAX_LINE_CHARS`:
 * highlight.js's time grows with the square of a word's length.
 */
export function HighlightedCode({
  path,
  content,
  className,
  plain = false,
}: {
  path: string;
  content: string;
  className?: string;
  /** Skips highlight.js and renders the plain text: a caller past its own
   *  highlight budget passes it. */
  plain?: boolean;
}) {
  const lang = diffLang(path);
  // Memoized so re-renders don't re-run hljs.highlight over the whole file;
  // keeping the wrapper object stable is also the ≤19.2 backstop (those
  // react-doms re-apply dangerouslySetInnerHTML on wrapper identity; 19.3+
  // compares the __html string first).
  const markup = useMemo(() => {
    if (plain || !lang || !hljs.getLanguage(lang)) return null;
    if (longestLineLength(content) > DIFF_MAX_LINE_CHARS) return null;
    const html = hljs.highlight(content, {
      language: lang,
      ignoreIllegals: true,
    }).value;
    return { __html: html };
  }, [plain, lang, content]);
  const base =
    "p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-break-word";
  if (markup === null) {
    return <pre className={cn(base, className)}>{content || " "}</pre>;
  }
  return (
    // highlight.js output of a local file's text, themed + scoped to .gd-code.
    <pre
      className={cn("gd-code", base, className)}
      dangerouslySetInnerHTML={markup}
    />
  );
}
