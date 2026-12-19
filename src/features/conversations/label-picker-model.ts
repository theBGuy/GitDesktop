// Pure logic and copy for the shared label picker. Import-free at runtime, so
// the picker component's module stays Fast-Refresh-clean and tests reach this
// file without the component graph.
import type { ForgeStatus, RepoLabel } from "@/lib/git/types";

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

/** Why GitHub would refuse `description`, or null. Measured untrimmed, the
 *  value the counter and the field's `maxLength` read; GitLab and an unknown
 *  rule take any length. */
export function labelDescriptionProblem(
  description: string,
  rule: LabelForgeRule,
): string | null {
  return rule === "github" && description.length > LABEL_DESCRIPTION_MAX_GITHUB
    ? `A GitHub label description can be at most ${LABEL_DESCRIPTION_MAX_GITHUB} characters.`
    : null;
}

/** A listed row whose name the labels read no longer holds. The read can't
 *  tell a deleted label from one past its size limit, so the words claim
 *  only the loaded list. */
export const LABEL_NOT_LOADED_REASON = "No longer in the loaded labels.";

/** The detail popover's note when an in-app remote write (set URL, add,
 *  remove, fork) started or settled while its picker was open, or was still
 *  running at its close: its draft, ids and number may belong to another
 *  remote. A refused write counts too, as it may still have changed one, so
 *  the words claim the attempt, not a change. */
export const LABELS_REMOTE_CHANGED_NOTE =
  "Labels weren't changed: a change to this repository's remotes ran while the picker was open.";

const quoteNames = (names: readonly string[]) =>
  new Intl.ListFormat("en", { type: "conjunction" }).format(
    names.map((n) => `"${n}"`),
  );

/** The GitHub label walk's bound: a list this long may have been cut there.
 *  A list below it was never cut there, since the walk refuses a cut list
 *  short of it; an uncut walk still skips labels GitHub answers as null.
 *  Equals `USER_LIST_PAGE_SIZE` × `USER_LIST_MAX_PAGES` in forge/mod.rs.
 *  Pinned by scripts/label-list-bound.test.mjs. */
export const LABEL_LIST_BOUND = 1000;

/** The removes of labels a loaded list below the walk's bound (never cut there)
 *  no longer holds, deleted or answered as null: by held id when there is one,
 *  another label of the name aside; by name under the rule otherwise. */
export function removesOfGoneLabels(
  names: readonly string[],
  list: readonly { name: string; id: string }[] | undefined,
  fallbackIdOf: (name: string) => string,
  rule: LabelForgeRule,
): string[] {
  if (list === undefined || list.length >= LABEL_LIST_BOUND) return [];
  const listedIds = new Set(list.map((l) => l.id).filter((id) => id !== ""));
  return names.filter((n) => {
    const id = fallbackIdOf(n);
    return id !== ""
      ? !listedIds.has(id)
      : !list.some((l) => sameLabelName(l.name, n, rule));
  });
}

/** A create dialog's line for picks the loaded labels lack; never sent. */
export function unlistedLabelsLine(names: readonly string[]): string {
  return names.length === 1
    ? `${quoteNames(names)} isn't in this repository's loaded labels and won't be added.`
    : `${quoteNames(names)} aren't in this repository's loaded labels and won't be added.`;
}

/** The PR create dialog's line for picks it holds while no labels read has
 *  answered (still loading, failed, or reset by a remote change): with no
 *  list it sends none. */
export function unloadedLabelsLine(names: readonly string[]): string {
  return `${quoteNames(names)} won't be added while this repository's labels aren't loaded.`;
}

/** The detail popover's toast for adds it withheld at close. */
export function labelsNotAddedLine(names: readonly string[]): string {
  return names.length === 1
    ? `${quoteNames(names)} wasn't added: it isn't in this repository's loaded labels.`
    : `${quoteNames(names)} weren't added: they aren't in this repository's loaded labels.`;
}

/** The detail popover's toast for removes it withheld at close because the
 *  loaded labels hold their id under another name. */
export function labelsNotRemovedLine(names: readonly string[]): string {
  return names.length === 1
    ? `${quoteNames(names)} wasn't removed: this repository's labels now list it under another name.`
    : `${quoteNames(names)} weren't removed: this repository's labels now list them under other names.`;
}

/** Why a label create was refused before it was sent. */
export const LABEL_CREATE_REMOTE_CHANGED =
  "The label wasn't created: a change to this repository's remotes ran while the form was open.";

/** Why a label edit was refused before it was sent. */
export const LABELS_EDIT_REMOTE_CHANGED =
  "Labels weren't changed: a change to this repository's remotes ran before the change was sent.";

/** The node ids a detail edit sends for `names`, and the names it withholds.
 *  A name's non-empty id in the loaded list always goes out. A fallback id (a
 *  row handed over, an applied label's) is withheld when the loaded list holds
 *  that id under another name by the forge's rule, as sending it would change
 *  that label; one the list lacks still goes out. A name with no id at all
 *  yields none. */
export function labelIdsToSend(
  names: readonly string[],
  list: readonly { name: string; id: string }[] | undefined,
  fallbackIdOf: (name: string) => string,
  rule: LabelForgeRule,
): { ids: string[]; withheld: string[] } {
  const lookup = labelLookup(list, rule);
  const ids: string[] = [];
  const withheld: string[] = [];
  for (const name of names) {
    const r = lookup.resolve(name, fallbackIdOf(name));
    if (r.withheld) withheld.push(name);
    else if (r.id !== null) ids.push(r.id);
  }
  return { ids, withheld };
}

/** One loaded list's lookups, built once per edit; `resolve` is
 *  {@link labelIdsToSend}'s rule for one name. */
function labelLookup(
  list: readonly { name: string; id: string }[] | undefined,
  rule: LabelForgeRule,
) {
  const idByName = new Map((list ?? []).map((l) => [l.name, l.id]));
  const nameById = new Map(
    (list ?? []).filter((l) => l.id !== "").map((l) => [l.id, l.name]),
  );
  return {
    listsName: (name: string) => idByName.has(name),
    listedAs: (id: string) => (id === "" ? undefined : nameById.get(id)),
    resolve(
      name: string,
      fallback: string,
    ): { id: string | null; withheld: boolean } {
      const own = idByName.get(name);
      if (own) return { id: own, withheld: false };
      if (fallback === "") return { id: null, withheld: false };
      const listedAs = nameById.get(fallback);
      return listedAs !== undefined && !sameLabelName(listedAs, name, rule)
        ? { id: null, withheld: true }
        : { id: fallback, withheld: false };
    },
  };
}

/** What a detail edit sends at close, and the names it reports. */
export interface LabelEditPlan {
  addIds: string[];
  removeIds: string[];
  /** The names sent, which GitLab addresses by. */
  addNames: string[];
  removeNames: string[];
  /** Unlisted adds and adds withheld as renamed, in request order. */
  notAdded: string[];
  /** Removes withheld as renamed, in request order. */
  notRemoved: string[];
}

type PlanStep = {
  name: string;
  id: string | null;
  out: "sent" | "held" | "dropped";
};

/** The popover's close-time edit. Adds resolve by name, then by handed id.
 *  A remove with an identity sends only it: withheld when the list names it
 *  otherwise, dropped when gone; one without resolves by name. */
export function planLabelEdit({
  addNames,
  removeNames,
  list,
  handedIdOf,
  removeIdOf,
  rule,
}: {
  addNames: readonly string[];
  removeNames: readonly string[];
  list: readonly { name: string; id: string }[] | undefined;
  handedIdOf: (name: string) => string;
  /** A remove's identity: the id it had at open, else its handed row's. */
  removeIdOf: (name: string) => string;
  rule: LabelForgeRule;
}): LabelEditPlan {
  const lookup = labelLookup(list, rule);
  const step = (name: string, fallback: string): PlanStep => {
    const r = lookup.resolve(name, fallback);
    return r.withheld
      ? { name, id: null, out: "held" }
      : { name, id: r.id, out: "sent" };
  };
  // An id-less add the list lacks by name stays unsent: it could create one.
  const adds = addNames.map(
    (name): PlanStep =>
      !lookup.listsName(name) && handedIdOf(name) === ""
        ? { name, id: null, out: "held" }
        : step(name, handedIdOf(name)),
  );
  const gone = new Set(
    rule === "github"
      ? removesOfGoneLabels(removeNames, list, removeIdOf, rule)
      : [],
  );
  const removes = removeNames.map((name): PlanStep => {
    const identity = removeIdOf(name);
    if (gone.has(name)) return { name, id: null, out: "dropped" };
    if (identity === "") return step(name, "");
    const listedAs = lookup.listedAs(identity);
    return listedAs === undefined || sameLabelName(listedAs, name, rule)
      ? { name, id: identity, out: "sent" }
      : { name, id: null, out: "held" };
  });
  const sentIds = (steps: PlanStep[]) =>
    new Set(steps.flatMap((s) => (s.out === "sent" && s.id ? [s.id] : [])));
  const addSent = sentIds(adds);
  const both = new Set([...sentIds(removes)].filter((id) => addSent.has(id)));
  for (const s of [...adds, ...removes])
    if (s.out === "sent" && s.id !== null && both.has(s.id)) s.out = "dropped";
  const sent = (steps: PlanStep[]) => steps.filter((s) => s.out === "sent");
  const idsOf = (steps: PlanStep[]) =>
    sent(steps).flatMap((s) => (s.id ? [s.id] : []));
  const namesOf = (steps: PlanStep[], out: PlanStep["out"]) =>
    steps.filter((s) => s.out === out).map((s) => s.name);
  return {
    addIds: idsOf(adds),
    removeIds: idsOf(removes),
    addNames: namesOf(adds, "sent"),
    removeNames: namesOf(removes, "sent"),
    notAdded: namesOf(adds, "held"),
    notRemoved: namesOf(removes, "held"),
  };
}

/** What the user toggled since the open that the item's live labels don't
 *  already show done. A remove keeps its seed spelling and stands while the
 *  live labels hold its open-time id, or a name equal to it by the rule. */
export function labelEditDelta({
  seed,
  draft,
  live,
  rule,
}: {
  /** The applied names at open, each with its id then ("" for none). */
  seed: ReadonlyMap<string, string>;
  draft: ReadonlySet<string>;
  live: readonly { name: string; id: string }[];
  rule: LabelForgeRule;
}): { addNames: string[]; removeNames: string[] } {
  const removed = new Set<{ name: string; id: string }>();
  const removeNames: string[] = [];
  for (const [name, id] of seed) {
    if (draft.has(name)) continue;
    const held = live.filter(
      (l) => (id !== "" && l.id === id) || sameLabelName(l.name, name, rule),
    );
    if (held.length === 0) continue;
    removeNames.push(name);
    for (const l of held) removed.add(l);
  }
  // A live label this close removes doesn't make an add of it done: the pair
  // resolves to one id, which the plan cancels.
  const addNames = [...draft].filter(
    (n) =>
      !seed.has(n) &&
      !live.some((l) => !removed.has(l) && sameLabelName(l.name, n, rule)),
  );
  return { addNames, removeNames };
}

/** The selection against the labels read: `listed` in the read's order,
 *  `unlisted` in the selection's. With no answer, `loaded` is false and both
 *  lists are empty, so "not in the list" is claimed only from a read. */
export function splitSelectedLabels(
  live: readonly RepoLabel[] | undefined,
  selected: ReadonlySet<string>,
): { loaded: boolean; listed: RepoLabel[]; unlisted: string[] } {
  if (live === undefined) return { loaded: false, listed: [], unlisted: [] };
  const names = new Set(live.map((l) => l.name));
  return {
    loaded: true,
    listed: live.filter((l) => selected.has(l.name)),
    unlisted: [...selected].filter((n) => !names.has(n)),
  };
}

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

/** Whether two names name one label: GitHub's names ignore case, GitLab's
 *  (and an unknown rule's) match only exactly. */
export function sameLabelName(
  a: string,
  b: string,
  rule: LabelForgeRule,
): boolean {
  return rule === "github" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Whether the forge would refuse `query` as a duplicate of a loaded name. */
export function labelNameTaken(
  names: readonly string[],
  query: string,
  rule: LabelForgeRule,
): boolean {
  return names.some((n) => sameLabelName(n, query, rule));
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
