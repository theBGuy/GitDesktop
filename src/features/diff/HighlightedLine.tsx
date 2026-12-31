import hljs from "highlight.js/lib/common";
import { useMemo } from "react";
import { cn } from "@/lib/utils";
import { DIFF_MAX_LINE_CHARS, shortenLine } from "./cap-diff";
import "./code-highlight.css";

/**
 * One code line, syntax-highlighted when highlight.js recognizes `language`,
 * otherwise plain text. The single-line sibling of `HighlightedCode`. A line
 * past `DIFF_MAX_LINE_CHARS` is cut before it is highlighted, since coloring
 * and laying out a minified line blocks the main thread for seconds.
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
        {markup === null ? (
          text
        ) : (
          <span className="gd-code" dangerouslySetInnerHTML={markup} />
        )}
        <span className="text-muted-foreground select-none">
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
