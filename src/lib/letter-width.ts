/** One segment per character the reader sees: a joined or tinted emoji is one. */
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Drawn as an emoji, by default or through a variation selector. */
const EMOJI = /\p{Emoji_Presentation}|\ufe0f/u;
/** From here up (CJK radicals onwards) most glyphs are wider than a letter.
 *  Halfwidth kana isn't, but is rare enough to count as wide. */
const FIRST_WIDE = 0x2e80;

/** `text`'s width in letters of the app's mono font, for width rules that
 *  can't measure. The ratios were measured in that font: an emoji is about 7/3
 *  of a letter; a CJK, kana, Hangul or fullwidth character is 5/3. */
export function letterWidth(text: string): number {
  // Whole thirds keep a sum that lands on a threshold exact. NFC, because
  // macOS hands over decomposed names, whose Hangul would count as letters.
  let thirds = 0;
  for (const { segment } of GRAPHEMES.segment(text.normalize("NFC"))) {
    if (EMOJI.test(segment)) thirds += 7;
    else if ((segment.codePointAt(0) ?? 0) >= FIRST_WIDE) thirds += 5;
    else thirds += 3;
  }
  return thirds / 3;
}
