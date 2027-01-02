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

/** Deepest level of a shared language, which is itself the first. JSON.parse reads
 *  any depth, but serializing what it read, as the diff does, overflows the stack.
 *  With the deepest grammar that Shiki ships, a language has 20. */
const MAX_LANGUAGE_DEPTH = 100;

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

/** Without recursion, since the language can be deeper than the stack. */
function isTooDeep(lang: object): boolean {
  let level = [lang];
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > MAX_LANGUAGE_DEPTH) return true;
    level = level.flatMap((node) => Object.values(node).filter(isObject));
  }
  return false;
}

/** Whether a mapping can name a language, and the diff can serialize it. A wrong type
 *  in its other fields, the keywords say, costs only that language's colors. */
const isLanguage = (lang: unknown): lang is CustomLanguage =>
  isObject(lang) &&
  !Array.isArray(lang) &&
  isText((lang as Partial<CustomLanguage>).id) &&
  !isTooDeep(lang);

/** The language without a name that isn't text: the diff needs none, and its picker
 *  falls back to the label for the id. */
function withTextName(lang: CustomLanguage): CustomLanguage {
  if (isText(lang.name)) return lang;
  const { name: _name, ...rest } = lang;
  return rest as CustomLanguage;
}

/** Gives a language an id of its own where it has none or a later one has it too: a
 *  change goes by the id, and would take both. The last one keeps it, as in
 *  {@link mergeSyntax}, since mappings name it so. A new id comes from the config alone,
 *  so that each read makes the same one. No built-in language starts with `prefix`, and
 *  each scope has its own, so that the ids made in one never hide those of the other. */
export function withOwnIds(
  config: SyntaxConfig,
  prefix: "custom" | "personal",
): SyntaxConfig {
  const { syntaxMap, customLanguages } = config;
  const last = new Map(customLanguages.map((lang) => [lang.id, lang]));
  const taken = new Set([...last.keys(), ...Object.values(syntaxMap)]);
  // The number to try next for each name, so that many of one name stay cheap.
  const next = new Map<string, number>();
  return {
    ...config,
    customLanguages: customLanguages.map((lang) => {
      if (lang.id && last.get(lang.id) === lang) return lang;
      const root = `${prefix} ${lang.id || lang.name || ""}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/-$/, "");
      const nth = (n: number) => (n > 1 ? `${root}-${n}` : root);
      let n = next.get(root) ?? 1;
      while (taken.has(nth(n))) n += 1;
      next.set(root, n + 1);
      const id = nth(n);
      taken.add(id);
      return { ...lang, id };
    }),
  };
}

const refusal = (why: string) =>
  new Error(
    `GitDesktop didn't change .gitdesktop/syntax.json: ${why}. Fix the file, then try again.`,
  );

/** The config in the file's text; no file and a blank one hold none. Any other text
 *  throws the sentence that a save it refuses shows. `config` leaves out a mapping, a
 *  language or a name of a wrong type, and a language nested too deeply; `whole` says
 *  that nothing was. `file` is all that the text holds. */
function parseSyntax(raw: string | null): {
  config: SyntaxConfig;
  whole: boolean;
  file: object;
} {
  // Some Windows editors write a leading byte-order mark, which JSON.parse refuses.
  const text = raw?.replace(/^\uFEFF/, "");
  if (!text?.trim()) return { config: EMPTY_SYNTAX, whole: true, file: {} };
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
    const config = withOwnIds(
      {
        syntaxMap: Object.fromEntries(kept),
        customLanguages: languages.filter(isLanguage).map(withTextName),
      },
      "custom",
    );
    return {
      file,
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
 *  written anew: run two at once in turn, or one is lost, and a file with anything that
 *  the write would erase (conflict markers, a wrong type) is refused. Fields that this
 *  version doesn't know stay, since a newer one may have written them. A change that
 *  finds nothing to change writes no file. */
export async function saveSharedSyntax(
  repo: string,
  change: SyntaxChange,
): Promise<void> {
  const { config, whole, file } = parseSyntax(await readRepoSyntax(repo));
  if (!whole) throw refusal("a mapping or a language in it isn't valid");
  const next = change(config);
  // Once written, the next read would leave it out and every later save be refused.
  if (next.customLanguages.some(isTooDeep))
    throw new Error(
      "GitDesktop didn't change .gitdesktop/syntax.json: this language's grammar is nested too deeply to use.",
    );
  if (JSON.stringify(next) === JSON.stringify(config)) return;
  const json = JSON.stringify({ ...file, ...next }, null, 2);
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
