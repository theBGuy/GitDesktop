// Pure logic and copy for the shared label picker. Import-free at runtime, so
// the picker component's module stays Fast-Refresh-clean and tests reach this
// file without the component graph.
import type { ForgeStatus } from "@/lib/git/types";

/** The repo-labels picker's empty-list words. */
export const LABELS_PICKER_COPY = {
  noun: "labels",
  loadFailed: "Couldn't load labels.",
  empty: "This repository has no labels.",
  loading: "Loading labels…",
};

export const LABELS_NO_MATCH = "No matching labels";
export const LABELS_CREATE_HINT = "Type a name to create one.";
export const LABEL_SEARCH_PLACEHOLDER = "Search labels…";
export const LABEL_KEYS_LIST =
  "↑↓ moves, Enter checks or unchecks, Esc closes.";
export const LABEL_KEYS_FORM = "Esc returns to the list.";
/** The held Create row's reason where the viewer may label but not create. */
export const LABEL_CREATE_NEEDS_WRITE =
  "Creating a label needs write access to this repository.";

/** The Create row's text, straight quotes as the filter popover's free entry. */
export const createRowLabel = (query: string) => `Create label "${query}"`;

export interface LabelColorPreset {
  name: string;
  hex: string;
}

export const LABEL_COLOR_PRESETS: readonly LabelColorPreset[] = [
  { name: "Red", hex: "b60205" },
  { name: "Orange", hex: "d93f0b" },
  { name: "Yellow", hex: "fbca04" },
  { name: "Green", hex: "0e8a16" },
  { name: "Teal", hex: "006b75" },
  { name: "Blue", hex: "1d76db" },
  { name: "Purple", hex: "5319e7" },
  { name: "Gray", hex: "6e7781" },
];

/** Gray: a wrong color can't be fixed in-app, so the default is the quietest. */
export const DEFAULT_LABEL_COLOR = "6e7781";

/** GitHub refuses a longer description and the backend passes that through. */
export const LABEL_DESCRIPTION_MAX_GITHUB = 100;

/** The backend refuses the same names. */
export const LABEL_NAME_INVALID =
  "A label name can't contain a comma, a line break or other control characters.";

/** Why the backend would refuse `name` on that ground, or null: the trimmed
 *  name holds a comma, a control character (Rust's `char::is_control`, the
 *  Unicode Cc category, line breaks and tabs included) or a Unicode line or
 *  paragraph separator (Zl, Zp), which would also break the prompt's
 *  one-line `Labels:` directive. */
export function labelNameProblem(name: string): string | null {
  return /[,\p{Cc}\p{Zl}\p{Zp}]/u.test(name.trim()) ? LABEL_NAME_INVALID : null;
}

/** Six hex digits, lowercased, from text with at most one leading `#`; no
 *  three-digit shorthand. Anything else is null. */
export function normalizeHex(text: string): string | null {
  const t = text.trim();
  const digits = t.startsWith("#") ? t.slice(1) : t;
  return /^[0-9a-fA-F]{6}$/.test(digits) ? digits.toLowerCase() : null;
}

export function presetForHex(
  hex: string | null | undefined,
): LabelColorPreset | undefined {
  if (!hex) return undefined;
  const lower = hex.toLowerCase();
  return LABEL_COLOR_PRESETS.find((p) => p.hex === lower);
}

function channel(byte: number): number {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** The ink (black or white) with the higher WCAG contrast ratio against the
 *  swatch, from its relative luminance. */
export function swatchInk(hex: string): "#000000" | "#ffffff" {
  const n = Number.parseInt(hex, 16);
  const lum =
    0.2126 * channel((n >> 16) & 0xff) +
    0.7152 * channel((n >> 8) & 0xff) +
    0.0722 * channel(n & 0xff);
  const onBlack = (lum + 0.05) / 0.05;
  const onWhite = 1.05 / (lum + 0.05);
  return onBlack >= onWhite ? "#000000" : "#ffffff";
}

export type LabelForgeRule = "github" | "gitlab" | "unknown";

/** Which duplicate-name rule the forge applies. A settled status with no
 *  recognized host takes GitHub's, as the backend routes it there; no status
 *  data at all takes the exact-match fallback, so a creatable name is never
 *  hidden. Bitbucket never mounts the picker. */
export function labelForgeRule(
  status: Pick<ForgeStatus, "provider"> | undefined,
): LabelForgeRule {
  if (status === undefined) return "unknown";
  switch (status.provider) {
    case "github":
    case null:
      return "github";
    case "gitlab":
      return "gitlab";
    default:
      return "unknown";
  }
}

/** Whether the forge would refuse `query` as a duplicate of a loaded name:
 *  GitHub's names are unique ignoring case, GitLab's only exactly. */
export function labelNameTaken(
  names: readonly string[],
  query: string,
  rule: LabelForgeRule,
): boolean {
  if (rule === "github") {
    const lower = query.toLowerCase();
    return names.some((n) => n.toLowerCase() === lower);
  }
  return names.includes(query);
}

/** Snapshot members first, then the rest, each in list order. */
export function orderLabels<T extends { name: string }>(
  labels: readonly T[],
  snapshot: ReadonlySet<string>,
): T[] {
  const chosen: T[] = [];
  const rest: T[] = [];
  for (const label of labels)
    (snapshot.has(label.name) ? chosen : rest).push(label);
  return [...chosen, ...rest];
}

/** Marks the picker's popup so a host dialog's key handlers can skip its keys. */
export const LABEL_PICKER_ATTR = "data-label-picker";

/** Whether a key event came from inside a label picker's popup. */
export function fromLabelPicker(e: { target: unknown }): boolean {
  const { target } = e;
  if (
    typeof target !== "object" ||
    target === null ||
    typeof (target as { closest?: unknown }).closest !== "function"
  )
    return false;
  return (
    (target as { closest(sel: string): unknown }).closest(
      `[${LABEL_PICKER_ATTR}]`,
    ) != null
  );
}

/** A label row and the Create row, carried as objects so the filter reads
 *  `name` only and the sentinel can never equal a selected value. */
export type LabelPickerItem = { name: string; create?: undefined };
export type LabelCreateItem = { name: string; create: true };
export type PickerItem = LabelPickerItem | LabelCreateItem;
