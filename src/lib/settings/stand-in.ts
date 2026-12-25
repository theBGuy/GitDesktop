// The defaults that stand in for settings that couldn't be read. Whoever builds a snapshot on
// them would save them over the user's own settings, so they are told apart by a mark: a
// spread copies it, and it never reaches the file.
import { hashKey } from "@tanstack/react-query";
import type { AiProviderId } from "@/lib/ai/types";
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

/** The stored fields with what differs from its default in `value`, field by field. One that
 *  `value` doesn't have wasn't changed. */
function changedFields(
  value: Fields,
  standard: Fields,
  stored: Fields,
  together: string[][] = [],
): Fields {
  const isChanged = (name: string) =>
    name in value && !isSame(value[name], standard[name]);
  const now = { ...stored };
  for (const name of Object.keys(value))
    if (isChanged(name))
      now[name] = changedField(value[name], standard[name], stored[name], name);
  for (const names of together)
    if (names.some(isChanged))
      for (const name of names) now[name] = value[name];
  return now;
}

/** A changed value over what is stored. A list that is empty by default holds only what was
 *  added on top of the stand-in, so that joins the stored one; any other list is one value. */
function changedField(
  value: unknown,
  standard: unknown,
  stored: unknown,
  name: string,
): unknown {
  if (isMap(value) && isMap(standard) && isMap(stored))
    return changedFields(value, standard, stored, TOGETHER[name]?.(value));
  if (Array.isArray(value) && Array.isArray(stored) && isSame(standard, []))
    return [
      ...stored,
      ...value.filter((one) => !stored.some((old) => isSame(old, one))),
    ];
  return value;
}

/** The stored settings with what was changed on a stand-in for them. Without the mark. */
export const overStored = (
  changed: Partial<AppSettings>,
  stored: AppSettings,
): AppSettings =>
  changedFields(
    changed,
    { ...healLoadedSettings(undefined) },
    { ...stored },
    TOGETHER[""](changed),
  ) as unknown as AppSettings;
