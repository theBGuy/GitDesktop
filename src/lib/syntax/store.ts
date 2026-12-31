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

/** Whether every reader gets through the config, and a save keeps what it holds. A wrong
 *  type elsewhere, in a language's keywords say, costs only that language's colors. */
function isReadable({ syntaxMap, customLanguages }: SyntaxConfig): boolean {
  return (
    typeof syntaxMap === "object" &&
    !Array.isArray(syntaxMap) &&
    // The diff takes any falsy mapping for none.
    Object.values(syntaxMap).every((lang) => !lang || isText(lang)) &&
    Array.isArray(customLanguages) &&
    customLanguages.every(
      (lang: unknown) =>
        typeof lang === "object" &&
        lang !== null &&
        isText((lang as Partial<CustomLanguage>).id) &&
        isText((lang as Partial<CustomLanguage>).name),
    )
  );
}

const refusal = (why: string) =>
  new Error(
    `GitDesktop didn't change .gitdesktop/syntax.json: ${why}. Fix the file, then try again.`,
  );

/** The config in the file's text; no file and a blank one hold none. Any other text
 *  throws the sentence that a save it refuses shows. */
function parseSyntax(raw: string | null): SyntaxConfig {
  // Some Windows editors write a leading byte-order mark, which JSON.parse refuses.
  const text = raw?.replace(/^\uFEFF/, "");
  if (!text?.trim()) return EMPTY_SYNTAX;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw refusal("it isn't valid JSON");
  }
  if (typeof parsed === "object" && parsed && !Array.isArray(parsed)) {
    const { syntaxMap, customLanguages } = parsed as Partial<SyntaxConfig>;
    const config = {
      syntaxMap: syntaxMap ?? {},
      customLanguages: customLanguages ?? [],
    };
    if (isReadable(config)) return config;
  }
  throw refusal("it doesn't hold syntax settings");
}

/** Read the repo's shared config from `.gitdesktop/syntax.json`. One that holds
 *  something else shows as empty. */
export async function loadSharedSyntax(repo: string): Promise<SyntaxConfig> {
  const raw = await readRepoSyntax(repo);
  try {
    return parseSyntax(raw);
  } catch {
    return EMPTY_SYNTAX;
  }
}

/** One change to a syntax config. It is applied to the config as it is when the
 *  change is made, so it names only what it changes. */
export type SyntaxChange = (current: SyntaxConfig) => SyntaxConfig;

/** Make `change` to the repo's shared config as the file has it now, and write it
 *  back pretty-printed, so the commit is readable. The whole file is replaced, so of
 *  two at once one would be lost: run them in turn. A file that holds something
 *  else (conflict markers, say) is refused, since the write would erase it. */
export async function saveSharedSyntax(
  repo: string,
  change: SyntaxChange,
): Promise<void> {
  const current = parseSyntax(await readRepoSyntax(repo));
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
