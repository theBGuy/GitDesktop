import hljs from "highlight.js/lib/common";
import { useMemo } from "react";
import { cn } from "@/lib/utils";
import { DIFF_MAX_LINE_CHARS, shortenLine } from "./cap-diff";
import "./code-highlight.css";
import { HIGHLIGHT_LINE_MAX_CHARS } from "./highlight-budget";

/**
 * One code line, syntax-highlighted when highlight.js recognizes `language`,
 * otherwise plain text. The single-line sibling of `HighlightedCode`. Coloring
 * and laying out a minified line can block the main thread for seconds, so a
 * line past `HIGHLIGHT_LINE_MAX_CHARS` is plain, and one past the higher
 * `DIFF_MAX_LINE_CHARS` is also cut, with a note that says how much is missing.
 */
export function HighlightedLine({
  content,
  language,
  className,
}: {
  content: string;
  language: string | null | undefined;
  className?: string;
}) {
  const { text, hidden } = shortenLine(content, DIFF_MAX_LINE_CHARS);
  // A stable wrapper object is the ≤19.2 backstop: those react-doms re-apply
  // dangerouslySetInnerHTML on wrapper identity (19.3+ compares the string).
  const markup = useMemo(() => {
    if (text.length > HIGHLIGHT_LINE_MAX_CHARS) return null;
    if (!language || !hljs.getLanguage(language)) return null;
    const html = hljs.highlight(text, {
      language,
      ignoreIllegals: true,
    }).value;
    return { __html: html || " " };
  }, [text, language]);
  const base = "px-2 whitespace-pre-wrap";
  if (hidden > 0) {
    // One outer span: the callers' rows are flex, so a sibling note would get a
    // column of its own. `select-none` keeps the note out of a copy, and
    // `wrap-anywhere` keeps it in view: a minified line has few spaces to wrap at.
    return (
      <span className={cn(base, "wrap-anywhere", className)}>
        {text}
        <span className="text-foreground/70 select-none">
          {`… ${hidden.toLocaleString()} more ${hidden === 1 ? "character" : "characters"} not shown`}
        </span>
      </span>
    );
  }
  if (markup === null) {
    return <span className={cn(base, className)}>{text || " "}</span>;
  }
  return (
    // highlight.js output of local file text, themed + scoped to .gd-code.
    <span
      className={cn("gd-code", base, className)}
      dangerouslySetInnerHTML={markup}
    />
  );
}
