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

/** The config in the file's text, or null for text that isn't a JSON object. */
function parseSyntax(raw: string | null): SyntaxConfig | null {
  // Some Windows editors write a leading byte-order mark, which JSON.parse refuses.
  const text = raw?.replace(/^\uFEFF/, "");
  if (!text) return EMPTY_SYNTAX;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || !parsed || Array.isArray(parsed))
      return null;
    const { syntaxMap, customLanguages } = parsed as Partial<SyntaxConfig>;
    return {
      syntaxMap: syntaxMap ?? {},
      customLanguages: customLanguages ?? [],
    };
  } catch {
    return null;
  }
}

/** Read the repo's shared config from `.gitdesktop/syntax.json`. One that can't be
 *  parsed shows as empty. */
export async function loadSharedSyntax(repo: string): Promise<SyntaxConfig> {
  return parseSyntax(await readRepoSyntax(repo)) ?? EMPTY_SYNTAX;
}

/** One change to a syntax config. It is applied to the config as it is when the
 *  change is made, so it names only what it changes. */
export type SyntaxChange = (current: SyntaxConfig) => SyntaxConfig;

/** Make `change` to the repo's shared config as the file has it now, and write it
 *  back pretty-printed, so the commit is readable. The whole file is replaced, so of
 *  two at once one would be lost: run them in turn. A file that can't be parsed (one
 *  with conflict markers, say) is refused, since the write would erase it. */
export async function saveSharedSyntax(
  repo: string,
  change: SyntaxChange,
): Promise<void> {
  const current = parseSyntax(await readRepoSyntax(repo));
  if (!current)
    throw new Error(
      "GitDesktop didn't change .gitdesktop/syntax.json: it isn't valid JSON. Fix the file, then try again.",
    );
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
