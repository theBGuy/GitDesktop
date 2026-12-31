// Char budgets bounding the ONE-TIME synchronous tokenization on first paint.
// Measured warm cost on unique real content: highlight.js ≈0.37ms/KB (~150ms at
// the 400KB budget), Shiki ≈1ms/KB rust to ≈3.2ms/KB tsx (~150–480ms at the
// 150KB budget) — ~8× hljs, hence the tighter budget. Each importer picks its
// own over-budget path: the diff view tokenizes Shiki off-thread and keeps its
// hljs whole-buffer pass; the conflict views (the region view and the AI
// resolution's sides) render plain text.
export const HIGHLIGHT_MAX_CHARS_HLJS = 400_000;
export const HIGHLIGHT_MAX_CHARS_SHIKI = 150_000;

// highlight.js can take time that grows with the square of what it is handed
// (long words, runs of words or blank lines in some grammars), so each of these
// bounds what one caller colors at once.

/** `HighlightedLine`'s own limit for one line, since many of them color in one
 *  render. Markdown and `HighlightedCode` go by `DIFF_MAX_LINE_CHARS`. */
export const HIGHLIGHT_LINE_MAX_CHARS = 1_000;
/** One Markdown code block: a comment can come from anyone, and written code
 *  seldom comes near this. */
export const MARKDOWN_CODE_MAX_CHARS = 8_000;
/** All the colored blocks of one Markdown body, whose costs add up in the one
 *  synchronous parse. */
export const MARKDOWN_BODY_CODE_MAX_CHARS = 64_000;
