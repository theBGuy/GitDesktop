import { readRepoSyntax, writeRepoSyntax } from "@/lib/git/api";
import type { CustomLanguage } from "@/lib/settings/api";

/** Syntax config — extension→language map plus the custom grammars it can
 *  reference. The shape of the committed `.gitdesktop/syntax.json` file. */
export interface SyntaxConfig {
  syntaxMap: Record<string, string>;
  customLanguages: CustomLanguage[];
}

export const EMPTY_SYNTAX: SyntaxConfig = {
  syntaxMap: {},
  customLanguages: [],
};

const isText = (value: unknown) => value == null || typeof value === "string";

/** Whether the diff gets through a mapping: it takes any falsy one for none. */
const isMapping = (lang: unknown) => !lang || isText(lang);

/** Whether a mapping can name a language. A wrong type in its other fields, the
 *  keywords say, costs only that language's colors. */
const isLanguage = (lang: unknown): lang is CustomLanguage =>
  typeof lang === "object" &&
  lang !== null &&
  isText((lang as Partial<CustomLanguage>).id);

/** The language without a name that isn't text: the diff needs none, and its picker
 *  falls back to the label for the id. */
function withTextName(lang: CustomLanguage): CustomLanguage {
  if (isText(lang.name)) return lang;
  const { name: _name, ...rest } = lang;
  return rest as CustomLanguage;
}

const refusal = (why: string) =>
  new Error(
    `GitDesktop didn't change .gitdesktop/syntax.json: ${why}. Fix the file, then try again.`,
  );

/** The config in the file's text; no file and a blank one hold none. Any other text
 *  throws the sentence that a save it refuses shows. `config` leaves out a mapping, a
 *  language or a name of a wrong type, and `whole` says that nothing was. */
function parseSyntax(raw: string | null): {
  config: SyntaxConfig;
  whole: boolean;
} {
  // Some Windows editors write a leading byte-order mark, which JSON.parse refuses.
  const text = raw?.replace(/^\uFEFF/, "");
  if (!text?.trim()) return { config: EMPTY_SYNTAX, whole: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw refusal("it isn't valid JSON");
  }
  if (typeof parsed === "object" && parsed && !Array.isArray(parsed)) {
    const file = parsed as Partial<SyntaxConfig>;
    const syntaxMap = file.syntaxMap ?? {};
    const customLanguages = file.customLanguages ?? [];
    const isMap = typeof syntaxMap === "object" && !Array.isArray(syntaxMap);
    const isList = Array.isArray(customLanguages);
    const mappings = isMap ? Object.entries(syntaxMap) : [];
    const languages = isList ? customLanguages : [];
    const kept = mappings.filter(([, lang]) => isMapping(lang));
    const config = {
      syntaxMap: Object.fromEntries(kept),
      customLanguages: languages.filter(isLanguage).map(withTextName),
    };
    return {
      config,
      whole:
        isMap &&
        isList &&
        kept.length === mappings.length &&
        languages.every((lang) => isLanguage(lang) && isText(lang.name)),
    };
  }
  throw refusal("it doesn't hold syntax settings");
}

/** Read the repo's shared config from `.gitdesktop/syntax.json`. One that holds
 *  something else shows as empty, and a wrong type in it costs only that part. */
export async function loadSharedSyntax(repo: string): Promise<SyntaxConfig> {
  const raw = await readRepoSyntax(repo);
  try {
    return parseSyntax(raw).config;
  } catch {
    return EMPTY_SYNTAX;
  }
}

/** One change to a syntax config. It is applied to the config as it is when the
 *  change is made, so it names only what it changes. */
export type SyntaxChange = (current: SyntaxConfig) => SyntaxConfig;

/** Make `change` to the repo's shared config as the file has it now. The whole file is
 *  replaced: run two at once in turn, or one is lost, and a file with anything that the
 *  write would erase (conflict markers, a wrong type) is refused. */
export async function saveSharedSyntax(
  repo: string,
  change: SyntaxChange,
): Promise<void> {
  const { config: current, whole } = parseSyntax(await readRepoSyntax(repo));
  if (!whole) throw refusal("a mapping or a language in it isn't valid");
  const config = change(current);
  const json = JSON.stringify(
    { syntaxMap: config.syntaxMap, customLanguages: config.customLanguages },
    null,
    2,
  );
  await writeRepoSyntax(repo, `${json}\n`);
}

/**
 * Personal (global) config layered over shared (repo) config: a repo's
 * committed file provides team defaults; a user's own settings win on conflict.
 */
export function mergeSyntax(
  shared: SyntaxConfig,
  personal: SyntaxConfig,
): SyntaxConfig {
  const byId = new Map<string, CustomLanguage>();
  for (const lang of shared.customLanguages) byId.set(lang.id, lang);
  for (const lang of personal.customLanguages) byId.set(lang.id, lang);
  return {
    syntaxMap: { ...shared.syntaxMap, ...personal.syntaxMap },
    customLanguages: [...byId.values()],
  };
}
