import { useLayoutEffect, useRef } from "react";

/** How long picks stay as they are before they count as final: longer than one
 *  keyboard repeat and the gap in a double tap, short enough for a click. */
const REST_MS = 150;

/** A held key keeps sending keydowns, so one silent this long was released
 *  without a keyup we saw. Above the longest repeat delay Windows offers (~1 s). */
const KEY_SILENCE_MS = 2000;

/** Held through Shift and Ctrl clicks, so they never mark a selection moving. */
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta"]);

/**
 * Calls `onRest(waiting)` once the user has stopped picking: no key but a modifier
 * is down, and `REST_MS` have passed since `waiting` changed or the last key came
 * up. A key alone can't be timed out sooner: its first repeat comes long after
 * `REST_MS`. `onRest` must be stable. The keys are watched all along, since the
 * press that picks lands before `waiting` is set.
 */
export function useSelectionRest<T extends object>(
  waiting: T | null,
  onRest: (rested: T) => void,
): void {
  // The `code` of the last key pressed and not yet released: only that one
  // repeats, and its `key` changes when Shift comes up first.
  const keyDown = useRef<string | null>(null);
  const restart = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    let silence: number | undefined;
    const mark = (code: string | null) => {
      window.clearTimeout(silence);
      if (code !== null)
        silence = window.setTimeout(() => mark(null), KEY_SILENCE_MS);
      if (code === keyDown.current) return;
      keyDown.current = code;
      restart.current?.();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!MODIFIER_KEYS.has(e.key)) mark(e.code);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === keyDown.current) mark(null);
    };
    const onBlur = () => mark(null);
    const onVisibility = () => {
      if (document.hidden) mark(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearTimeout(silence);
      keyDown.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (waiting === null) return;
    let rest: number | undefined;
    const start = () => {
      window.clearTimeout(rest);
      if (keyDown.current === null)
        rest = window.setTimeout(() => onRest(waiting), REST_MS);
    };
    restart.current = start;
    start();
    return () => {
      restart.current = null;
      window.clearTimeout(rest);
    };
  }, [waiting, onRest]);
}
