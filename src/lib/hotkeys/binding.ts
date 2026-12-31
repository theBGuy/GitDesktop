/**
 * Canonical binding strings: lowercase, "+"-joined, modifiers in the fixed
 * order mod → alt → shift, then the key (e.g. "mod+shift+p", "f5", "mod+`").
 * "mod" is Ctrl on Windows/Linux and Cmd on macOS.
 */

const MODIFIER_KEYS = new Set(["control", "meta", "alt", "shift"]);

const KEY_NAMES: Record<string, string> = {
  " ": "space",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
};

export const isMac =
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform);

/** True on Windows. Used for native path-separator decisions (macOS + Linux use "/"). */
export const isWindows =
  typeof navigator !== "undefined" && /win/i.test(navigator.platform);

/** The host OS as a closed enum, so per-platform copy (labels, path examples)
 *  can be a total lookup the compiler checks instead of a boolean ternary. */
export type Platform = "windows" | "mac" | "linux";

/** Derived from the detectors above, never hardcoded (house platform rule).
 *  "linux" is the residual arm, so an unknown/absent navigator lands there. */
export const platform: Platform = isWindows
  ? "windows"
  : isMac
    ? "mac"
    : "linux";

/**
 * The word for the secondary (context-menu) click, derived from the platform.
 * "right-click" is wrong for swapped-button (left-handed) mice, Mac trackpads,
 * and touch, so — like the mod key — the phrase can't be hardcoded. Context
 * menus themselves key off the `contextmenu` event and work for everyone; only
 * the label needs to follow the platform. The macOS value is already
 * capitalized, so uppercasing this value's first letter is idempotent there.
 */
export const secondaryClickLabel = isMac ? "Control-click" : "right-click";

/**
 * True for a keydown the input method owns: one inside an IME composition, or
 * keyCode 229, which WebKit still reports after it already ended the
 * composition. Such a key confirms or moves a candidate and is no chord.
 */
export function isImeKeydown(e: KeyboardEvent | React.KeyboardEvent): boolean {
  const composing =
    "nativeEvent" in e ? e.nativeEvent.isComposing : e.isComposing;
  return composing || e.keyCode === 229;
}

/**
 * The canonical binding a keyboard event represents, or null when the event
 * is a bare modifier, an input-method key, or carries no usable key.
 */
export function eventToBinding(
  e: KeyboardEvent | React.KeyboardEvent,
): string | null {
  // AltGr (right-Alt on many layouts) is character input, not a chord: it
  // reports ctrlKey+altKey, which would otherwise masquerade as a `mod+alt+…`
  // binding and swallow the character being typed. Left-Ctrl+Alt still works —
  // only the AltGraph composition path is excluded.
  if (e.getModifierState?.("AltGraph")) return null;
  if (isImeKeydown(e)) return null;
  const raw = e.key.toLowerCase();
  if (MODIFIER_KEYS.has(raw)) return null;
  // Option/Alt composes a glyph on macOS (Option+P → "π"), so `e.key` is the
  // composed character, not the physical key — the chord would never match its
  // canonical `mod+alt+p`. When Alt is held and the key is a single character
  // that ISN'T a plain ascii letter/digit, recover the physical key from
  // `e.code` (KeyP → "p", Digit1 → "1"); anything else keeps `e.key`.
  let key = KEY_NAMES[raw] ?? raw;
  if (e.altKey && raw.length === 1 && !/^[a-z0-9]$/.test(raw)) {
    const letter = /^Key([A-Za-z])$/.exec(e.code);
    const digit = /^Digit([0-9])$/.exec(e.code);
    if (letter) key = letter[1].toLowerCase();
    else if (digit) key = digit[1];
  }
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("mod");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  parts.push(key);
  return parts.join("+");
}

const DISPLAY_NAMES: Record<string, string> = {
  mod: isMac ? "Cmd" : "Ctrl",
  alt: isMac ? "Option" : "Alt",
  shift: "Shift",
  enter: "Enter",
  space: "Space",
  escape: "Esc",
  backspace: "Backspace",
  delete: "Delete",
  tab: "Tab",
  home: "Home",
  end: "End",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
};

/** "mod+shift+p" → "Ctrl+Shift+P" (Cmd on macOS). */
export function formatBinding(binding: string): string {
  return binding
    .split("+")
    .map((part) => {
      const named = DISPLAY_NAMES[part];
      if (named) return named;
      if (/^f\d{1,2}$/.test(part)) return part.toUpperCase();
      return part.length === 1 ? part.toUpperCase() : part;
    })
    .join("+");
}

/** Platform-correct submit hint (Cmd+Enter on macOS, Ctrl+Enter else) — never a
 *  literal modifier (house platform-mod-key rule). */
export const SUBMIT_HINT = formatBinding("mod+enter");

/** Canonical binding tokens whose ARIA (UI Events) key value isn't just a
 *  capitalization — see `KEY_NAMES`, which shortens these on the way in. */
const ARIA_KEY_NAMES: Record<string, string> = {
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
};

/**
 * A canonical binding as an ARIA `aria-keyshortcuts` token string, e.g.
 * "mod+p" → "Control+P" (Windows/Linux) or "Meta+P" (macOS), "f5" → "F5".
 * The vocabulary is intentionally minimal — it only needs to cover the keys
 * that appear in real bindings (see KEY_NAMES/DISPLAY_NAMES above).
 */
export function bindingToAriaKeyshortcuts(binding: string): string {
  return binding
    .split("+")
    .map((part) => {
      if (part === "mod") return isMac ? "Meta" : "Control";
      if (part === "alt") return "Alt";
      if (part === "shift") return "Shift";
      // ARIA wants UI Events key values: our canonical arrow tokens ("up",
      // from KEY_NAMES) must map back to "ArrowUp" etc., or AT ignores them
      // (reachable via user-recorded arrow chords).
      const arrow = ARIA_KEY_NAMES[part];
      if (arrow) return arrow;
      if (/^f\d{1,2}$/.test(part)) return part.toUpperCase();
      // Single letters uppercase; named keys (enter, space, …) capitalize.
      return part.length === 1
        ? part.toUpperCase()
        : part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join("+");
}

/** Whether plain keys pressed on the target are its own: a field that takes
 *  typed text, a select, or any other input but a slider, which uses only the
 *  arrows, Home, End and the page keys, and moves on them only while no
 *  shortcut consumes the press. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLInputElement) return target.type !== "range";
  const tag = target.tagName;
  return tag === "TEXTAREA" || tag === "SELECT";
}

/** Surfaces that consume plain keystrokes without being editable targets, where
 *  a bare-key binding would double-act — the target half of the pair, with
 *  {@link isTypeaheadKey} as the key half. `combobox` is the measured case: a
 *  CLOSED Base UI select trigger runs value-mutating typeahead with no
 *  preventDefault. `listbox` is excluded: the app's lists navigate by arrows
 *  alone and are its primary keyboard surfaces. */
export function isTypeaheadTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest('[role="menu"],[role="menubar"],[role="combobox"]') !== null
  );
}

/** Whether a `key` value is typed text, not a key's name. Length alone can't
 *  tell: macOS gives a letter outside the Basic Multilingual Plane, or two
 *  letters made by one key, whole. Every key name is ASCII, so two ASCII
 *  characters made by one key read as a name. */
export function isTypedText(key: string): boolean {
  return key.length === 1 || /[^ -~]/.test(key);
}

/** Whether a binding is the kind of keystroke a typeahead surface consumes:
 *  typed text or Space. Named keys (f1, f5, …) are not typeahead input, so a
 *  registered one still has to reach the listener's preventDefault. */
export function isTypeaheadKey(binding: string): boolean {
  const key = bindingKey(binding);
  return isTypedText(key) || key === "space";
}

/** Native text-editing combos a hotkey must never shadow while typing. */
const EDITING_COMBOS = new Set([
  "mod+a",
  "mod+c",
  "mod+v",
  "mod+x",
  "mod+z",
  "mod+y",
  "mod+shift+z",
  "mod+shift+v",
]);

/** F1 to F24, the most keys the platforms name. */
const FUNCTION_KEY = /^f(?:[1-9]|1\d|2[0-4])$/;

/** Whether a binding carries a real modifier. Without one, a character key types
 *  and a named key may be the focused control's own. Every dispatcher gates its
 *  typeahead guard on this one test, so the predicate can't drift between them. */
export function hasModifier(binding: string): boolean {
  return binding.includes("mod+") || binding.includes("alt+");
}

/** Marks a control that yields one chord (its value, in binding notation) to
 *  the dialog around it: it keeps the key from its own handling but can't
 *  stop its editor library preventing it, so the prevention means nothing. */
export const YIELDS_CHORD_ATTR = "data-yields-chord";

/** Whether a dialog-local chord matcher leaves an already-prevented keydown
 *  alone: something below it acted on the key, so it declines every prevented
 *  event but the chord the target's {@link YIELDS_CHORD_ATTR} ancestor yields.
 *  A held button never prevents a chord (`heldButtonRender` passes every key
 *  but a bare Enter or Space through). Controls that do keep one, so the chord
 *  stays declined there as the window listener declines it too: a Base UI
 *  checkbox (read-only included) keeps Space held with any modifier, and a
 *  disabled tab, menu or option item swallows every key but Tab. */
export function preventedByControl(
  e: { defaultPrevented: boolean; target: EventTarget | null },
  binding: string,
): boolean {
  if (!e.defaultPrevented) return false;
  const target = e.target instanceof Element ? e.target : null;
  const yielder = target?.closest(`[${YIELDS_CHORD_ATTR}]`);
  return yielder?.getAttribute(YIELDS_CHORD_ATTR) !== binding;
}

/** Whether a LIVE keyboard event carries a chord modifier an app binding may
 *  own — Ctrl/Meta/Alt, NOT Shift (Shift+Space must stay swallowed on rows or
 *  it scrolls). AltGraph composes characters while reporting ctrl+alt, so it is
 *  NOT a chord — mirrors eventToBinding. Split of duties: this reads a live
 *  EVENT; hasModifier reads a canonical binding STRING. */
export function hasChordModifier(e: {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  // The literal, not `string`: React types its parameter as a ModifierKey union.
  getModifierState?: (key: "AltGraph") => boolean;
}): boolean {
  if (e.getModifierState?.("AltGraph")) return false;
  return e.ctrlKey || e.metaKey || e.altKey;
}

/** Whether a wheel event holds the platform "mod": the wheel twin of
 *  eventToBinding's mod mapping (Ctrl or Meta, on every platform). */
export function isModWheel(e: WheelEvent): boolean {
  return e.ctrlKey || e.metaKey;
}

/** Bindings that only preventDefault when a dispatch actually RAN. Space is the
 *  one bindable key whose native job is pressing the focused control, so
 *  consuming it for a registered-but-disabled handler would eat button presses,
 *  checkbox toggles and scroll; every other binding keeps consume-on-registered,
 *  the browser-accelerator guard (Ctrl+P print). */
export function consumeRequiresDispatch(binding: string): boolean {
  return binding === "space";
}

/** Which action owns each chord: the first holder in the map's order, null
 *  bindings skipped. The one place first-holder is computed, shared by the
 *  listener and the local chord matchers so they can't disagree. */
export function chordOwners<Id extends string>(
  bindings: ReadonlyMap<Id, string | null>,
): Map<string, Id> {
  const owners = new Map<string, Id>();
  for (const [id, binding] of bindings) {
    if (binding !== null && !owners.has(binding)) owners.set(binding, id);
  }
  return owners;
}

/** The key token of a canonical binding — whatever follows the fixed
 *  mod → alt → shift prefix, so the `+` key survives (`shift++` → `+`). */
export function bindingKey(binding: string): string {
  return binding.replace(/^(?:mod\+)?(?:alt\+)?(?:shift\+)?/, "");
}

/**
 * Whether a binding is allowed to fire while focus sits in a text field: a real
 * modifier outside the native editing combos, or a function key, which types
 * nothing. Shift+F10 stays the field's own: it opens the menu that pastes and
 * corrects spelling.
 */
export function firesInEditable(binding: string): boolean {
  if (hasModifier(binding)) return !EDITING_COMBOS.has(binding);
  return binding !== "shift+f10" && FUNCTION_KEY.test(bindingKey(binding));
}
