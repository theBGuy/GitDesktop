// Two marks on a settings object. One is for the defaults that stand in for settings that
// couldn't be read, the other for settings read from a file whose values were lost. Whoever
// builds a snapshot on either would save defaults over the user's own settings, so they are
// told apart: a spread copies a mark, and it never reaches the file.
import { hashKey } from "@tanstack/react-query";
import type { AiProviderId } from "@/lib/ai/types";
import type { AppSettings } from "./api";
import { healLoadedSettings } from "./heal";

const STAND_IN = Symbol("settings that couldn't be read");
/** Its value is what "changed" is measured against: the settings object it was put on, or
 *  what was saved from it since ({@link measureFrom}). */
const UNCHECKED = Symbol("settings nobody has checked since a loss");
type Stamped = { [UNCHECKED]?: object };

export const isStandIn = (settings: object | null | undefined): boolean =>
  !!settings && STAND_IN in settings;

const mark = <T extends object>(settings: T): T =>
  Object.assign(settings, { [STAND_IN]: true });

export const standIn = (): AppSettings => mark(healLoadedSettings(undefined));

/** Whether these settings were read from a file marked "unchecked": defaults nobody chose. */
export const isUncheckedSettings = (
  settings: object | null | undefined,
): boolean => !!settings && UNCHECKED in settings;

/** `settings` stamped with itself when `marked`, with no stamp otherwise: put on, or taken
 *  off. Only for an object its caller just built. */
export const stampUnchecked = <T extends object>(
  settings: T,
  marked: boolean,
): T => {
  if (marked) return Object.assign(settings, { [UNCHECKED]: settings });
  Reflect.deleteProperty(settings, UNCHECKED);
  return settings;
};

/** For a copy made field by field, which loses both marks. The stamp keeps pointing at the
 *  settings it was put on. */
export const carryStandIn = <T extends object>(from: object, to: T): T => {
  if (isStandIn(from)) mark(to);
  return isUncheckedSettings(from)
    ? Object.assign(to, { [UNCHECKED]: (from as Stamped)[UNCHECKED] })
    : to;
};

/** From here on, what is changed in `draft` is what differs from `saved`, the values that a
 *  write just stored: a draft in doubt that stays open is otherwise still measured against
 *  the defaults, where a change back to one of them is none. Marks the object itself. */
export function measureFrom(draft: object, saved: object) {
  if (isStandIn(draft) || isUncheckedSettings(draft))
    Object.assign(draft, { [UNCHECKED]: saved });
}

/** The hash alone writes undefined as null, and a shortcut stored as null is one the user
 *  cleared, not one that is absent. */
const isSame = (a: unknown, b: unknown) =>
  (a === undefined) === (b === undefined) && hashKey([a]) === hashKey([b]);
const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type Fields = Record<string, unknown>;

/** The address that an AI provider's models are on. */
const ADDRESS: Partial<Record<AiProviderId, string>> = {
  ollama: "ollamaBaseUrl",
  "openai-compatible": "openaiCompatibleBaseUrl",
};
const aiPair = ({ provider }: Fields) => [
  ["provider", "model", "cliPath", ADDRESS[provider as AiProviderId]].filter(
    (name) => name !== undefined,
  ),
];

/** Values that mean something only beside each other, by the setting that holds them: with
 *  one changed, all of them are the user's. */
const TOGETHER: Record<string, (changed: Fields) => string[][]> = {
  "": () => [
    ["externalEditor", "externalEditorName"],
    ["terminal", "terminalPath"],
  ],
  ai: aiPair,
  reviewAi: aiPair,
};

/** What a change is measured against. */
interface Baseline {
  /** What `changed` was built on. */
  before: unknown;
  /** The built-in default. The same, for a stand-in. */
  standard: unknown;
}
const at = ({ before, standard }: Baseline, name: string): Baseline => ({
  before: (before as Fields)[name],
  standard: (standard as Fields)[name],
});

/** The stored fields with what `value` changed, field by field. One that `value` doesn't
 *  have wasn't changed. */
function changedFields(
  value: Fields,
  base: Baseline,
  stored: Fields,
  together: string[][] = [],
): Fields {
  const isChanged = (name: string) =>
    name in value && !isSame(value[name], at(base, name).before);
  const now = { ...stored };
  for (const name of Object.keys(value))
    if (isChanged(name))
      now[name] = changedField(value[name], at(base, name), stored[name], name);
  for (const names of together)
    if (names.some(isChanged))
      for (const name of names) now[name] = value[name];
  return now;
}

const idOf = (one: unknown) =>
  isMap(one) && typeof one.id === "string" ? one.id : undefined;
/** Entries with an id are the same one by that, however much was edited in them. */
const isSameEntry = (a: unknown, b: unknown) =>
  idOf(a) === undefined ? isSame(a, b) : idOf(a) === idOf(b);

/** `before` became `value` here and `stored` elsewhere. What was changed here wins, a removal
 *  included; the rest is as stored. */
function mergedList(
  value: unknown[],
  before: unknown[],
  stored: unknown[],
): unknown[] {
  const find = (list: unknown[], one: unknown) =>
    list.find((other) => isSameEntry(other, one));
  const isUntouched = (one: unknown) => before.some((old) => isSame(old, one));
  return [
    ...stored.flatMap((one) => {
      const mine = find(value, one);
      if (mine === undefined)
        return find(before, one) === undefined ? [one] : [];
      return [isUntouched(mine) ? one : mine];
    }),
    ...value.filter(
      (one) => !isUntouched(one) && find(stored, one) === undefined,
    ),
  ];
}

/** A changed value over what is stored. Lists that are empty by default and maps are merged
 *  three ways, so what another window stored stays; any other list is one value. */
function changedField(
  value: unknown,
  base: Baseline,
  stored: unknown,
  name: string,
): unknown {
  const { before, standard } = base;
  if (isMap(value) && isMap(before) && isMap(standard) && isMap(stored)) {
    const now = changedFields(value, base, stored, TOGETHER[name]?.(value));
    // Below the top level a field that is gone was removed, not left out.
    for (const key of Object.keys(before)) if (!(key in value)) delete now[key];
    return now;
  }
  if (Array.isArray(value) && Array.isArray(stored) && isSame(standard, []))
    return mergedList(value, Array.isArray(before) ? before : [], stored);
  return value;
}

/** The stored settings with what was changed on a stand-in for them, or on settings that were
 *  stamped unchecked. Of the marks it has only a stamp that `stored` carries. */
export function overStored(
  changed: Partial<AppSettings>,
  stored: AppSettings,
): AppSettings {
  const standard = healLoadedSettings(undefined);
  return changedFields(
    changed,
    { before: (changed as Stamped)[UNCHECKED] ?? standard, standard },
    { ...stored },
    TOGETHER[""](changed),
  ) as unknown as AppSettings;
}
