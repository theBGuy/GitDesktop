// Import from core, never the react entry: both re-export the same singleton,
// but react would pull React into the highlight worker, which imports this.
import { _cacheMap, highlighter } from "@git-diff-view/core";
import type { Language } from "highlight.js";
import type { CustomLanguage } from "@/lib/settings/api";
import { builtinShikiLangs } from "./shiki-highlighter";

/**
 * Diff syntax-highlighting support. The diff renderer (@git-diff-view) uses a
 * shared lowlight/highlight.js engine registered with every bundled language;
 * we read its language list for pickers and register the custom keyword grammars
 * of one list at a time on the same engine so `fileLang` lookups resolve them.
 */

// The parts of a highlight.js grammar that a custom language can have.
type GrammarMode = {
  scope?: string;
  begin?: string;
  end?: string;
  relevance?: number;
  contains?: GrammarMode[];
};
type Grammar = {
  name?: string;
  case_insensitive?: boolean;
  keywords?: string;
  contains?: GrammarMode[];
};

let cachedLangs: string[] | null = null;

/**
 * Every language available for highlighting, sorted: the highlight.js languages
 * registered in the diff engine plus the built-in Shiki languages (astro &c.)
 * that highlight.js can't render.
 */
export function supportedLanguages(): string[] {
  if (cachedLangs) return cachedLangs;
  try {
    cachedLangs = [
      ...new Set([
        ...highlighter.getHighlighterEngine().listLanguages(),
        ...builtinShikiLangs(),
      ]),
    ].sort();
  } catch {
    cachedLangs = [...builtinShikiLangs()].sort();
  }
  return cachedLangs;
}

// Friendly names for the languages people reach for most; everything else
// falls back to its raw highlight.js id.
const LABELS: Record<string, string> = {
  javascript: "JavaScript",
  typescript: "TypeScript",
  jsx: "JSX",
  tsx: "TSX",
  json: "JSON",
  xml: "HTML / XML",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  python: "Python",
  rust: "Rust",
  go: "Go",
  ruby: "Ruby",
  java: "Java",
  kotlin: "Kotlin",
  swift: "Swift",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  php: "PHP",
  bash: "Shell / Bash",
  powershell: "PowerShell",
  dos: "Batch",
  yaml: "YAML",
  ini: "INI / TOML",
  markdown: "Markdown",
  mdx: "MDX",
  sql: "SQL",
  dockerfile: "Dockerfile",
  makefile: "Makefile",
  lua: "Lua",
  dart: "Dart",
  elixir: "Elixir",
  erlang: "Erlang",
  haskell: "Haskell",
  scala: "Scala",
  graphql: "GraphQL",
  protobuf: "Protocol Buffers",
  vue: "Vue",
  astro: "Astro",
  svelte: "Svelte",
  toml: "TOML",
  terraform: "Terraform",
  hcl: "HCL",
  prisma: "Prisma",
  solidity: "Solidity",
  zig: "Zig",
  wgsl: "WGSL",
  gdscript: "GDScript",
  jsonnet: "Jsonnet",
  plaintext: "Plain text",
};

export function languageLabel(name: string): string {
  // Own entries only: a repository's syntax file can map to any name,
  // "__proto__" included.
  return Object.hasOwn(LABELS, name) ? LABELS[name] : name;
}

// Surfaced first in pickers; the long tail follows alphabetically.
const COMMON = [
  "javascript",
  "typescript",
  "tsx",
  "jsx",
  "json",
  "xml",
  "css",
  "scss",
  "python",
  "rust",
  "go",
  "ruby",
  "java",
  "csharp",
  "cpp",
  "c",
  "php",
  "bash",
  "powershell",
  "yaml",
  "toml",
  "ini",
  "markdown",
  "sql",
  "astro",
  "svelte",
  "plaintext",
];

/** The common languages that are actually registered, in curated order. */
export function commonLanguages(): string[] {
  const supported = new Set(supportedLanguages());
  return COMMON.filter((l) => supported.has(l));
}

const RX_SPECIAL = /[.*+?^${}()|[\]\\]/g;
function escapeRegex(s: string): string {
  return s.replace(RX_SPECIAL, "\\$&");
}

/** How many different string marks of a language count. The engine tries the rule of
 *  each at every place in the text, and a shared language can be somebody else's. */
const MAX_STRING_MARKS = 16;

function buildGrammar(lang: CustomLanguage): () => Grammar {
  const keywords = lang.keywords
    .split(/[\s,]+/)
    .filter(Boolean)
    .join(" ");
  return () => {
    const contains: GrammarMode[] = [];
    if (lang.lineComment) {
      contains.push({
        scope: "comment",
        begin: escapeRegex(lang.lineComment),
        end: "$",
      });
    }
    if (lang.blockCommentStart && lang.blockCommentEnd) {
      contains.push({
        scope: "comment",
        begin: escapeRegex(lang.blockCommentStart),
        end: escapeRegex(lang.blockCommentEnd),
      });
    }
    const quotes = [...new Set(lang.stringDelimiters.split(""))]
      .filter((quote) => quote.trim())
      .slice(0, MAX_STRING_MARKS);
    for (const quote of quotes) {
      contains.push({
        scope: "string",
        begin: escapeRegex(quote),
        end: escapeRegex(quote),
        contains: [{ begin: "\\\\." }], // allow escaped chars inside strings
      });
    }
    contains.push({
      scope: "number",
      begin: "\\b\\d+(?:\\.\\d+)?\\b",
      relevance: 0,
    });
    return {
      name: lang.name || lang.id,
      case_insensitive: lang.caseInsensitive,
      keywords: keywords || undefined,
      contains,
    };
  };
}

let registeredSig = "[]";
/** Gives an id that a custom language took back to its owner. One of a built-in's stays
 *  for good; one without an owner goes once the id is off the engine. */
const restores = new Map<string, () => void>();

/**
 * Makes the keyword grammars of `langs`, and no others, the custom ones on the
 * shared diff highlighter: an id that only an earlier list took goes back to its
 * owner. A no-op while the list is unchanged. A bad grammar is isolated so it
 * can't break the others (that diff falls back to plain).
 */
export function ensureCustomLanguages(langs: readonly CustomLanguage[]): void {
  const sig = JSON.stringify(langs);
  if (sig === registeredSig) return;
  registeredSig = sig;
  // Its first answer is kept for good, and a custom id must not be in that one.
  supportedLanguages();
  let engine: ReturnType<typeof highlighter.getHighlighterEngine>;
  try {
    engine = highlighter.getHighlighterEngine();
  } catch {
    return;
  }
  for (const restore of restores.values()) restore();
  // Ids alone, since getLanguage answers for an alias too.
  const ownIds = new Set(engine.listLanguages());
  for (const lang of langs) {
    const { id } = lang;
    // Languages with a full TextMate grammar are rendered by Shiki, not here.
    if (!id || lang.tmGrammar) continue;
    try {
      const grammar = buildGrammar(lang);
      engine.register(id, (hljs) => {
        if (!restores.has(id)) {
          const own = ownIds.has(id)
            ? hljs.getLanguage(id)?.rawDefinition
            : undefined;
          // Without its aliases, which it never lost: two languages can list the same
          // one, and registering it again would take it from the other.
          restores.set(id, () => {
            if (own) {
              engine.register(id, () => Object.assign(own(), { aliases: [] }));
            } else {
              hljs.unregisterLanguage(id);
              restores.delete(id);
            }
          });
        }
        return grammar() as Language;
      });
    } catch {
      // skip a malformed grammar; keep registering the rest
    }
  }
  // The diff library keeps a text's colors by text, theme and language id alone, so
  // without this it would show those of another list.
  const { maxLength } = _cacheMap;
  _cacheMap.setMaxLength(0);
  _cacheMap.setMaxLength(maxLength);
}

/** Slugify a name into a safe custom-language id (lowercase, hyphenated). */
export function toLangId(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
