// The defaults that stand in for settings that couldn't be read. Whoever builds a snapshot on
// them would save them over the user's own settings, so they are told apart by a mark: a
// spread copies it, and it never reaches the file.
import { hashKey } from "@tanstack/react-query";
import type { AppSettings } from "./api";
import { healLoadedSettings } from "./heal";

const STAND_IN = Symbol("settings that couldn't be read");

export const isStandIn = (settings: object | null | undefined): boolean =>
  !!settings && STAND_IN in settings;

const mark = <T extends object>(settings: T): T =>
  Object.assign(settings, { [STAND_IN]: true });

export const standIn = (): AppSettings => mark(healLoadedSettings(undefined));

/** For a copy made field by field, which loses the mark. */
export const carryStandIn = <T extends object>(from: object, to: T): T =>
  isStandIn(from) ? mark(to) : to;

const isSame = (a: unknown, b: unknown) => hashKey([a]) === hashKey([b]);
const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A changed field over what is stored. A list or a map that is empty by default holds only
 *  what was added on top of the stand-in, so that joins the stored one. */
function changedField(value: unknown, standard: unknown, stored: unknown) {
  if (!isSame(standard, Array.isArray(standard) ? [] : {})) return value;
  if (Array.isArray(value) && Array.isArray(stored))
    return [
      ...stored,
      ...value.filter((one) => !stored.some((old) => isSame(old, one))),
    ];
  return isMap(value) && isMap(stored) ? { ...stored, ...value } : value;
}

/** The stored settings with what was changed on a stand-in for them. Without the mark. */
export function overStored(
  changed: Partial<AppSettings>,
  stored: AppSettings,
): AppSettings {
  const standard: Record<string, unknown> = {
    ...healLoadedSettings(undefined),
  };
  const now: Record<string, unknown> = { ...stored };
  for (const [name, value] of Object.entries(changed))
    if (!isSame(value, standard[name]))
      now[name] = changedField(value, standard[name], now[name]);
  return now as unknown as AppSettings;
}
