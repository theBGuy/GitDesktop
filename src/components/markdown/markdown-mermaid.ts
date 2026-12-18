import {
  MermaidBusyError,
  MermaidTimeoutError,
  renderMermaidSvg,
} from "./markdown-mermaid-engine";
import type { MermaidPalette } from "./markdown-mermaid-palette";
import { type DiagramImage, diagramImageFromSvg } from "./markdown-mermaid-svg";

export type DiagramVerdict =
  | { state: "drawn"; image: DiagramImage }
  | { state: "failed" };

/** The answer for a request refused or timed out because a render is stuck:
 *  shown as failed, told apart by identity. Never cached; the engine's
 *  recovery signal is when to ask again. */
export const PROVISIONAL_FAILURE: DiagramVerdict = Object.freeze({
  state: "failed",
});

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

function verdictOfSvg(svg: string, palette: MermaidPalette): DiagramVerdict {
  try {
    const image = diagramImageFromSvg(svg, palette.background);
    return image ? { state: "drawn", image } : FAILED;
  } catch {
    return FAILED;
  }
}

/** Draws a source once however many bodies ask, and caches what it settles
 *  to. Never rejects: a failed load, parse or draw is a `failed` verdict, and
 *  a request refused or timed out behind a stuck render is
 *  `PROVISIONAL_FAILURE`. */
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
  const settled = rendered
    .then(
      (svg) => verdictOfSvg(svg, palette),
      (e: unknown) => {
        // A refusal says nothing about this source. A timed-out render's own
        // answer arrives later and is the one cached; until then the key
        // answers provisionally at once, so no request for it queues behind
        // the stuck render and runs, or is refused, after that answer lands.
        if (e instanceof MermaidTimeoutError) {
          const held = Promise.resolve(PROVISIONAL_FAILURE);
          inFlight.set(key, held);
          const land = (verdict: DiagramVerdict) => {
            remember(key, verdict);
            if (inFlight.get(key) === held) inFlight.delete(key);
          };
          e.late.then(
            (svg) => land(verdictOfSvg(svg, palette)),
            () => land(FAILED),
          );
        }
        return e instanceof MermaidBusyError || e instanceof MermaidTimeoutError
          ? PROVISIONAL_FAILURE
          : FAILED;
      },
    )
    .then((verdict) => {
      if (verdict !== PROVISIONAL_FAILURE) remember(key, verdict);
      if (inFlight.get(key) === settled) inFlight.delete(key);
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
