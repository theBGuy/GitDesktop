import type { AiProviderId } from "./types";

export const PROVIDER_LABELS: Record<AiProviderId, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google AI Studio",
  "openai-compatible": "OpenAI-compatible",
  openrouter: "OpenRouter",
  ollama: "Ollama (local)",
  "ollama-cloud": "Ollama Cloud",
  "claude-cli": "Claude Code (CLI)",
  "codex-cli": "Codex (CLI)",
  "copilot-cli": "GitHub Copilot (CLI)",
  "opencode-cli": "opencode (CLI)",
  "antigravity-cli": "Google Antigravity (CLI)",
};

/** Sent on every Anthropic API call: the Tauri HTTP plugin attaches the
 *  webview's `Origin` by default, and Anthropic refuses a keyed request carrying
 *  one without this opt-in. The key is the user's own, never one shipped with
 *  the app. */
export const ANTHROPIC_DIRECT_ACCESS_HEADERS = {
  "anthropic-dangerous-direct-browser-access": "true",
} as const;

/** Host for Ollama's hosted models, reached with an API key (vs the local
 *  server). Native API at `/api`, OpenAI-compatible model list at `/v1/models`. */
export const OLLAMA_CLOUD_HOST = "https://ollama.com";

/** Google AI Studio's fixed OpenAI-compatible endpoint — the `google` provider's
 *  base URL and catalog host — and the key page linked from the Settings key hint. */
export const GOOGLE_AI_STUDIO_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta/openai";
export const GOOGLE_AI_STUDIO_KEYS_URL = "https://aistudio.google.com/apikey";

/** Suggested Gemini ids. The head is what `defaultModelForProvider("google")`
 *  stamps on a provider switch, so it must be currently served — Google retires
 *  ids fast (the 1.5 line and 2.0 Flash are shut down). Flash tiers only: Pro
 *  answers a FREE AI Studio key with 429 `limit: 0`. The live catalog still
 *  offers Pro — it lists what a key can SEE, not what its tier can CALL. */
const GEMINI_MODELS = [
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
];

/** Presets for the `openai-compatible` provider — each is an OpenAI-compatible
 *  `/chat/completions` endpoint. The Vercel AI Gateway is an aggregator (one host,
 *  many models). Each preset's host is a built-in (always allowed by `allowed-hosts.ts`);
 *  a base URL outside these presets needs its host added to the user's
 *  Settings → AI → Allowed hosts list, else the guarded fetch blocks it. */
export interface OpenAiCompatiblePreset {
  id: string;
  label: string;
  baseUrl: string;
  /** Fallback model ids when the live `/models` list is unavailable. Picking the
   *  preset selects the first, so it must be an id the service still serves. */
  models: string[];
  /** Where to get an API key, shown as a Settings hint. */
  keysUrl?: string;
}

export const OPENAI_COMPATIBLE_PRESETS: OpenAiCompatiblePreset[] = [
  {
    id: "vercel-gateway",
    label: "Vercel AI Gateway",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    models: [
      "anthropic/claude-sonnet-4.6",
      "openai/gpt-6.2-sol",
      "google/gemini-3.6-flash",
      "deepseek/deepseek-v3.1",
    ],
    keysUrl: "https://vercel.com/dashboard/ai-gateway",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    models: ["deepseek-flash", "deepseek-v4-pro"],
    keysUrl: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "mistral",
    label: "Mistral",
    baseUrl: "https://api.mistral.ai/v1",
    models: [
      "mistral-large-latest",
      "mistral-small-latest",
      "codestral-latest",
    ],
    keysUrl: "https://console.mistral.ai/api-keys",
  },
  {
    id: "zai",
    label: "Z.ai (GLM)",
    baseUrl: "https://api.z.ai/api/paas/v4",
    models: ["glm-4.6", "glm-4.5-air"],
    keysUrl: "https://z.ai/manage-apikey/apikey-list",
  },
];

export const PROVIDERS_REQUIRING_KEY: AiProviderId[] = [
  "anthropic",
  "openai",
  "google",
  "openai-compatible",
  "openrouter",
  "ollama-cloud",
];

/** Providers backed by a locally-installed coding-agent CLI rather than an
 *  HTTP API — they authenticate via the CLI's own login, not an API key. They
 *  drive both the review path and text generation (commit/PR/branch/…), always
 *  Tier-1 (no tools, no MCP) on the generation path. */
export const CLI_PROVIDERS: AiProviderId[] = [
  "claude-cli",
  "codex-cli",
  "copilot-cli",
  "opencode-cli",
  "antigravity-cli",
];

export const isCliProvider = (id: AiProviderId): boolean =>
  CLI_PROVIDERS.includes(id);

/** Providers whose work runs on the user's own machine — a CLI agent subprocess
 *  or local Ollama inference — rather than a cloud HTTP API. Concurrency for
 *  these is bound by the machine, not a provider rate limit. */
export const isLocalProvider = (id: AiProviderId): boolean =>
  isCliProvider(id) || id === "ollama";

export const ALL_PROVIDER_IDS = Object.keys(PROVIDER_LABELS) as AiProviderId[];

/** Providers offered for commit/PR message generation — every provider,
 *  including the agent CLIs (they generate too now, always Tier-1/no-tools via
 *  `createCliClient`). The Settings generation picker offers this list as-is. */
export const GENERATION_PROVIDER_IDS = ALL_PROVIDER_IDS;

/** A list's head is what `defaultModelForProvider` picks on a switch to a provider
 *  with no remembered model (codex/opencode exempt), so it must be an id the
 *  provider still serves. */
export const MODEL_SUGGESTIONS: Record<AiProviderId, string[]> = {
  anthropic: ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-8"],
  openai: ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"],
  // Generic fallback only; the picked preset's own models drive the live list.
  "openai-compatible": OPENAI_COMPATIBLE_PRESETS[0].models,
  google: GEMINI_MODELS,
  openrouter: [
    "anthropic/claude-haiku-4.5",
    "openai/gpt-6-luna",
    "google/gemini-3.6-flash",
  ],
  ollama: ["llama3.1", "qwen2.5-coder", "mistral"],
  "ollama-cloud": ["gpt-oss:120b", "kimi-k2.7-code", "deepseek-v4.1-flash"],
  // CLI model aliases passed straight to `claude --model`.
  "claude-cli": ["sonnet", "opus", "haiku", "fable"],
  // Codex ids are plan-specific (they depend on the ChatGPT plan), so none is a
  // safe forced default — blank stays the default-on-switch (account default,
  // which always works) via `defaultModelForProvider`; these are pick-from hints
  // for when the live `codex debug models` listing is unavailable. The
  // visibility:"list" + supported_in_api set from `~/.codex/models_cache.json`,
  // in priority order (codex-cli 0.153.3, 2026-10-05).
  "codex-cli": ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"],
  // Copilot: `auto` (a valid `--model` the CLI never lists) then the full
  // `copilot help config` model block in its order (Copilot CLI 1.0.75,
  // 2026-10-05); the fallback when the live listing is unavailable. The picker
  // still free-types any id; blank = Copilot's own default.
  "copilot-cli": [
    "auto",
    "claude-sonnet-5",
    "claude-sonnet-4.6",
    "claude-sonnet-4.5",
    "claude-haiku-4.5",
    "claude-fable-5",
    "claude-opus-5",
    "claude-opus-4.8",
    "claude-opus-4.8-fast",
    "claude-opus-4.7",
    "claude-opus-4.6",
    "claude-opus-4.5",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
    "gpt-5.4",
    "gpt-5.3-codex",
    "gpt-5.4-mini",
    "gpt-5-mini",
    "gemini-3.1-pro-preview",
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "kimi-k2.7-code",
  ],
  // opencode takes `provider/model`. The `opencode/…` namespace is its own hosted
  // catalog — what the CLI lists before any provider key is configured — and it
  // rotates ids in and out within days, so these are pick-from hints rather than
  // stable ids (blank = opencode's own default). Captured from `opencode models`
  // (v1.18.18) on 2026-08-23. With a provider configured, type e.g.
  // `anthropic/claude-sonnet-4-6`.
  "opencode-cli": [
    "opencode/big-pickle",
    "opencode/hy3-free",
    "opencode/mimo-v2.5-free",
    "opencode/muse-spark-1.2-contributor-free",
    "opencode/nemotron-3-ultra-free",
    "opencode/nemotron-3.5-lightning-free",
    "opencode/x-preview-f-free",
  ],
  // `agy models` output from agy 1.5.32 on 2026-12-16. The suffix is the effort
  // level (agy has no effort flag); blank is agy's own default.
  "antigravity-cli": [
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-xhigh",
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-low",
  ],
};

/** CLI providers whose suggested model ids aren't universally valid, so no single
 *  suggestion is a safe forced default: codex ids depend on the account's ChatGPT
 *  plan, opencode's hosted catalog rotates ids in and out within days, and an
 *  Antigravity slug carries its effort level, so a forced first pick would pin one.
 *  Switching to one leaves the model blank — the CLI's own account default, which
 *  always works — while the suggestions stay pick-from hints. (Contrast claude-cli
 *  `sonnet` / copilot `auto`, whose first suggestion is a universally-valid
 *  alias.) */
const PROVIDERS_WITHOUT_DEFAULT_MODEL: readonly AiProviderId[] = [
  "codex-cli",
  "opencode-cli",
  "antigravity-cli",
];

/** The model id to pre-select when switching TO a provider with no remembered
 *  choice: its first suggestion, except providers whose suggestions are
 *  plan-specific (→ "" = account default). Falsy result also drives the blank
 *  model-input placeholder ("Account default"). */
export function defaultModelForProvider(provider: AiProviderId): string {
  if (PROVIDERS_WITHOUT_DEFAULT_MODEL.includes(provider)) return "";
  return MODEL_SUGGESTIONS[provider][0] ?? "";
}
