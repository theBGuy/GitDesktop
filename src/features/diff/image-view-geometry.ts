/** An image's natural size in CSS pixels. */
export interface ImageSize {
  w: number;
  h: number;
}

/** The larger extent of the two in each axis: the frame both share. */
export function frameSize(a: ImageSize, b: ImageSize): ImageSize {
  return { w: Math.max(a.w, b.w), h: Math.max(a.h, b.h) };
}

/** The frame's content width: never past the pane (less the 1px border on each
 *  side), never upscaled, never taller than 60vh. */
export function frameWidth(frame: ImageSize): string {
  return `min(100% - 2px, ${frame.w}px, ${(60 * frame.w) / frame.h}vh)`;
}

/** The widest an image may draw by its own size: never upscaled, never taller
 *  than 60vh. */
export function fittedWidth(image: ImageSize): string {
  return `min(${image.w}px, ${(60 * image.w) / image.h}vh)`;
}

/** The width of the lines above and under the frame: the frame's, border
 *  included, but wide enough to read and never past the pane. */
export function chromeWidth(frame: ImageSize): string {
  return `min(100%, max(24rem, ${fittedWidth(frame)} + 2px))`;
}

/** An image's box as a share of the frame, so both keep one scale. */
export function boxInFrame(
  image: ImageSize,
  frame: ImageSize,
): { width: string; height: string } {
  return {
    width: `${(100 * image.w) / frame.w}%`,
    height: `${(100 * image.h) / frame.h}%`,
  };
}

/** Where a pointer sits across the frame, 0 to 100, clamped so a drag past an
 *  edge stays at that edge. */
export function swipePositionFromPointer(
  clientX: number,
  rect: { left: number; width: number },
): number {
  if (rect.width <= 0) return 0;
  const at = (100 * (clientX - rect.left)) / rect.width;
  return Math.min(100, Math.max(0, at));
}
