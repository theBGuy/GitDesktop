// Char budgets bounding the ONE-TIME synchronous tokenization on first paint.
// Measured warm cost on unique real content: highlight.js ≈0.37ms/KB (~150ms at
// the 400KB budget), Shiki ≈1ms/KB rust to ≈3.2ms/KB tsx (~150–480ms at the
// 150KB budget) — ~8× hljs, hence the tighter budget. Each importer picks its
// own over-budget path: the diff view tokenizes Shiki off-thread and keeps its
// hljs whole-buffer pass; the conflict views (the region view and the AI
// resolution's sides) render plain text; the file viewer, which colors whole
// files in a worker, colors each drawn line alone past the hljs one (its Shiki
// files go by FILE_WORKER_MAX_CHARS).
export const HIGHLIGHT_MAX_CHARS_HLJS = 400_000;
export const HIGHLIGHT_MAX_CHARS_SHIKI = 150_000;

// highlight.js can take time that grows with the square of what it is handed
// (long words, runs of words or blank lines in some grammars), so each of these
// bounds what one caller colors at once.

/** One line colored alone, since many of them color in one render:
 *  `HighlightedLine` shows a longer one plain, the file viewer colors its start.
 *  Markdown and `HighlightedCode` go by `DIFF_MAX_LINE_CHARS`. */
export const HIGHLIGHT_LINE_MAX_CHARS = 1_000;
/** One line that Shiki colors whole in the file viewer. The time for one string
 *  grows with the square of its length in TSX and TOML; a TSX line of base64 took
 *  41 ms at 4,000 characters, 306 ms at 10,000, 2 s at 25,000 and 31.5 s at
 *  100,000 (Node). Rust, Vue and highlight.js took under 1 s at 300,000. */
export const SHIKI_LINE_MAX_CHARS = 10_000;
/** All the lines of one file past `DIFF_MAX_LINE_CHARS` together, for Shiki to
 *  color them whole: at the limit above they take about 3 s (Node). */
export const SHIKI_LONG_LINES_MAX_CHARS = 100_000;
/** One Markdown code block: a comment can come from anyone, and written code
 *  seldom comes near this. */
export const MARKDOWN_CODE_MAX_CHARS = 8_000;
/** All the colored blocks of one Markdown body, whose costs add up in the one
 *  synchronous parse. */
export const MARKDOWN_BODY_CODE_MAX_CHARS = 64_000;
