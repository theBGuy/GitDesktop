import { MermaidBusyError, renderMermaidSvg } from "./markdown-mermaid-engine";
import type { MermaidPalette } from "./markdown-mermaid-palette";
import { type DiagramImage, diagramImageFromSvg } from "./markdown-mermaid-svg";

export type DiagramVerdict =
  | { state: "drawn"; image: DiagramImage }
  | { state: "failed" };

/** How long a body's fence text must stay unchanged before it is drawn. */
export const MERMAID_SETTLE_MS = 300;
/** Settled verdicts kept for later mounts. Mounted bodies hold their own, so
 *  dropping one here changes nothing on screen. */
export const MERMAID_CACHE_MAX = 64;
/** mermaid's own `maxTextSize`: past it, it draws an error diagram instead of
 *  failing, so such a source is never sent. */
export const MERMAID_MAX_SOURCE_CHARS = 50_000;

const FAILED: DiagramVerdict = { state: "failed" };

// Both keyed by palette key and source: the key holds no newline.
const warm = new Map<string, DiagramVerdict>();
const inFlight = new Map<string, Promise<DiagramVerdict>>();

const keyOf = (source: string, paletteKey: string) =>
  `${paletteKey}\n${source}`;

function remember(key: string, verdict: DiagramVerdict) {
  warm.delete(key);
  warm.set(key, verdict);
  for (const oldest of warm.keys()) {
    if (warm.size <= MERMAID_CACHE_MAX) break;
    warm.delete(oldest);
  }
}

/** The settled verdict for a source in a palette, if one is still cached; a hit
 *  counts as a use. */
export function cachedDiagram(
  source: string,
  paletteKey: string,
): DiagramVerdict | null {
  const key = keyOf(source, paletteKey);
  const verdict = warm.get(key);
  if (verdict === undefined) return null;
  remember(key, verdict);
  return verdict;
}

/** Draws a source once however many bodies ask, and caches what it settles
 *  to. Never rejects: a failed load, parse or draw is a `failed` verdict. */
export function requestDiagram(
  source: string,
  palette: MermaidPalette,
): Promise<DiagramVerdict> {
  const cached = cachedDiagram(source, palette.key);
  if (cached) return Promise.resolve(cached);
  const key = keyOf(source, palette.key);
  const running = inFlight.get(key);
  if (running) return running;
  let rendered: Promise<string>;
  try {
    rendered = renderMermaidSvg(source, palette);
  } catch (e) {
    rendered = Promise.reject(e);
  }
  // A refusal while another render is stuck says nothing about this source, so
  // it stays out of the warm cache and a later mount asks again.
  let refused = false;
  const settled = rendered
    .then(
      (svg): DiagramVerdict => {
        try {
          const image = diagramImageFromSvg(svg, palette.background);
          return image ? { state: "drawn", image } : FAILED;
        } catch {
          return FAILED;
        }
      },
      (e: unknown) => {
        refused = e instanceof MermaidBusyError;
        return FAILED;
      },
    )
    .then((verdict) => {
      if (!refused) remember(key, verdict);
      inFlight.delete(key);
      return verdict;
    });
  inFlight.set(key, settled);
  return settled;
}

/** Records that `image`, drawn for a source, doesn't decode: only while the
 *  cached verdict is still that drawing, so a late error from an evicted
 *  render never fails a newer one. */
export function cacheFailedDiagram(
  source: string,
  paletteKey: string,
  image: DiagramImage,
): void {
  const key = keyOf(source, paletteKey);
  const cached = warm.get(key);
  if (cached?.state === "drawn" && cached.image === image)
    remember(key, FAILED);
}
