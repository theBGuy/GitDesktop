import type { Platform } from "@/lib/hotkeys/binding";

/** Where on the page files are held, from the position Tauri tells. It calls that physical
 *  on every platform, but only Windows sends physical pixels: macOS sends AppKit points and
 *  Linux GTK's widget coordinates, which the display's scale has left already. WebView2
 *  counts the app's zoom into the pixel ratio, WebKit doesn't. */
export function dropPlace(
  { x, y }: { x: number; y: number },
  {
    platform,
    pixelRatio,
    zoom,
  }: { platform: Platform; pixelRatio: number; zoom: number },
): { x: number; y: number } {
  const scale = platform === "windows" ? pixelRatio : zoom;
  return { x: x / scale, y: y / scale };
}
