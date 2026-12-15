import { darkQuery } from "@/lib/use-is-dark";

/** Order the "Cycle theme" command steps through, and the picker's render order.
 *  `loadSettings` heals a stored theme against settings/heal.ts's THEME_MEMBERS,
 *  compile-pinned to this list both ways, so adding or removing a theme means
 *  editing both. */
export const THEME_ORDER = ["system", "light", "dark", "slate"] as const;

/**
 * The user's theme preference (Settings → Appearance). `"system"` follows the OS
 * color scheme; `"light"` / `"dark"` force it; `"slate"` is a softer dark variant
 * (a lifted, cool blue-gray canvas with off-white ink instead of near-black on
 * near-white) that reduces the halation / eye-strain of the maximum-contrast
 * default. Persisted in {@link AppSettings}; mirrored to `localStorage` so the
 * very first paint on a cold boot reflects a saved override with no flash before
 * the async settings store resolves.
 */
export type ThemeSetting = (typeof THEME_ORDER)[number];

/** Human labels for the picker (also the source for the palette `items` map). */
export const THEME_LABELS: Record<ThemeSetting, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
  slate: "Slate",
};

/** The theme one step after `current` in {@link THEME_ORDER} (wraps around). */
export function nextTheme(current: ThemeSetting): ThemeSetting {
  const i = THEME_ORDER.indexOf(current);
  return THEME_ORDER[(i + 1) % THEME_ORDER.length];
}

const LS_KEY = "gd-theme";

/** Membership derived from {@link THEME_ORDER}, not re-enumerated: this gates the
 *  pre-paint boot read, the one theme path no type-check covers, so a hand-listed
 *  copy would reject a newly added theme and flash "system" until the store loads. */
function isTheme(value: unknown): value is ThemeSetting {
  return (
    typeof value === "string" &&
    (THEME_ORDER as readonly string[]).includes(value)
  );
}

// The last applied preference. The OS-change listener re-reads it so a `"system"`
// user keeps tracking the OS while an explicit override stays pinned.
let active: ThemeSetting = "system";

/** The preference last applied to the document. */
export function appliedTheme(): ThemeSetting {
  return active;
}

function apply(): void {
  const dark =
    active === "dark" ||
    active === "slate" ||
    (active === "system" && darkQuery.matches);
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  // `slate` only ever rides alongside `dark` (it forces dark above), so the
  // cool-ramp override in App.css (`.dark.slate`) always has its base surface.
  root.classList.toggle("slate", active === "slate");
}

/**
 * Apply a theme preference to the document, remember it as the source of truth
 * for boot + OS-change reconciliation, and mirror it to `localStorage` for a
 * flash-free next boot. Called once at boot (`main.tsx`, when its settings read
 * lands) to reconcile the mirror, by a theme flip (`useApplyTheme`) in the same
 * task as the flip, and by the root follower (`useThemeFollowsSettings`), which
 * applies every later change the settings cache shows.
 */
export function commitTheme(theme: ThemeSetting): void {
  active = theme;
  try {
    localStorage.setItem(LS_KEY, theme);
  } catch {
    // A locked-down webview can throw on localStorage; the class is still applied
    // and the settings store stays the source of truth, so the only cost is a
    // possible flash on the next cold boot.
  }
  apply();
}

/**
 * Read the mirrored preference synchronously and apply it before first paint,
 * then keep `"system"` tracking the OS. Called once from `main.tsx`; the
 * authoritative value from the settings store reconciles via {@link commitTheme}
 * once it loads.
 */
export function initTheme(): void {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(LS_KEY);
  } catch {
    // Some locked-down webviews throw on any localStorage access. initTheme runs
    // before first paint, so an unguarded throw here would crash startup; fall
    // back to "system" — the store still reconciles the real value via commitTheme.
  }
  active = isTheme(stored) ? stored : "system";
  apply();
  darkQuery.addEventListener("change", apply);
}
