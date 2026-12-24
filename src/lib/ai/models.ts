import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { getSecret } from "@/lib/git/api";
import { type AgentKind, kindProvider, listAgentModels } from "./agent";
import { guardedFetch } from "./guarded-fetch";
import { providerErrorMessage } from "./provider-error";
import {
  ANTHROPIC_DIRECT_ACCESS_HEADERS,
  GOOGLE_AI_STUDIO_BASE_URL,
  isCliProvider,
  isLocalProvider,
  MODEL_SUGGESTIONS,
  OLLAMA_CLOUD_HOST,
  OPENAI_COMPATIBLE_PRESETS,
} from "./providers";
import type { AiSettings } from "./types";

/** Static fallback model list when the live catalog is unavailable. For the
 *  openai-compatible provider it's the matching preset's own models (not the
 *  generic default), so e.g. picking DeepSeek without a key still suggests
 *  DeepSeek models. A base URL left over from the retired Gemini preset matches
 *  no preset, so it takes the `google` suggestions rather than falling through to
 *  the generic default's aggregator ids, which Google's endpoint rejects. */
function fallbackModels(settings: AiSettings): string[] {
  if (settings.provider === "openai-compatible") {
    const base = settings.openaiCompatibleBaseUrl.replace(/\/$/, "");
    if (base === GOOGLE_AI_STUDIO_BASE_URL) return MODEL_SUGGESTIONS.google;
    const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.baseUrl === base);
    if (preset) return preset.models;
  }
  return MODEL_SUGGESTIONS[settings.provider];
}

export interface AvailableModels {
  models: string[];
  /** false when these are static fallback suggestions, not a provider list. */
  live: boolean;
  /** The provider's own explanation, set only for `cause: "failed"` — the other
   *  fallback routes have nothing provider-specific to say. Unbounded provider
   *  prose: clamp it wherever it renders. */
  reason?: string;
  /** Which fallback route produced these suggestions. The four are not
   *  interchangeable to a user: no key saved yet, no base URL configured, the
   *  request failed, or the provider listed nothing. Among the CLI providers only
   *  claude-cli has no catalog to list — it reaches `empty` without a request
   *  having been made, so a consumer branching on `cause` must tell it apart
   *  from a provider that genuinely listed nothing. */
  cause?: "no-key" | "no-base" | "failed" | "empty";
}

/** OpenAI's /v1/models mixes in embeddings, audio, images… keep chat models. */
const OPENAI_NON_CHAT =
  /embed|whisper|tts|dall-e|audio|realtime|moderation|image|transcribe|babbage|davinci|codex|search/i;

/** Google's catalog mixes its text families in with media generators and other
 *  non-chat entries (veo, lyria, nano-banana, aqa, antigravity) that share no
 *  vocabulary with {@link OPENAI_NON_CHAT}. Allowlisting the two text families
 *  excludes future media families by default instead of chasing each new name. */
const GOOGLE_CHAT_FAMILY = /^(gemini|gemma)-/;

/** Google's catalog ids, normalized for the model picker. The prefix strip must run
 *  BEFORE the family test — a `models/`-prefixed id fails `^gemini-` and would
 *  filter the whole catalog away. Also used for a custom base URL aimed at the
 *  same endpoint. */
function googleChatModels(ids: string[]): string[] {
  return ids
    .map((id) => id.replace(/^models\//, ""))
    .filter((id) => GOOGLE_CHAT_FAMILY.test(id) && !OPENAI_NON_CHAT.test(id))
    .sort();
}

/** Returned instead of a list when a key-requiring provider has no saved key: no
 *  request was made, so the UI must not blame a failed one. A local sentinel rather
 *  than client.ts's MissingApiKeyError — importing that module would pull its eager
 *  `ai` SDK core into every graph this hook renders in. */
const MISSING_KEY = Symbol("missing-key");

/** The twin of {@link MISSING_KEY} for an openai-compatible provider with a key but
 *  no base URL: also a no-request state, but the user has a different thing to fix. */
const MISSING_BASE_URL = Symbol("missing-base-url");

/** A catalog response our own shape casts couldn't read. Distinct from every other
 *  failure here because the message is OURS: routing it through
 *  `providerErrorMessage` would quote a TypeError to the user as the provider's
 *  explanation of what went wrong. */
class CatalogShapeError extends Error {
  constructor() {
    super("The provider's response didn't match the expected format.");
    this.name = "CatalogShapeError";
  }
}

/** Runs a fetched catalog body through its provider's shape mapping, converting a
 *  shape failure into {@link CatalogShapeError}. Only the mapping is wrapped — the
 *  fetch stays outside, so HTTP/network failures keep the provider's own words.
 *  {@link catalogIds} does the element-level work; this stays the net that keeps a
 *  future unguarded access in some arm from reaching `providerErrorMessage`. */
function shaped(map: () => string[]): string[] {
  try {
    return map();
  } catch {
    throw new CatalogShapeError();
  }
}

/** Reads a catalog payload's entries into the ids under `idKey`. Drift is a
 *  {@link CatalogShapeError}: a payload that isn't an array at all, or a non-empty one
 *  whose entries yield no usable id — a 200 response can carry a drifted body, so
 *  emptiness there means "we couldn't read this", not "there are no models". An EMPTY
 *  payload is NOT drift: a provider may genuinely list nothing, which the caller
 *  reports as `cause: "empty"`. Individual malformed entries beside usable ones are
 *  dropped, so one bad row can't cost the user the catalog. Domain filters (chat-only,
 *  family allowlists) run on the RESULT for the same reason — filtering every id away
 *  is an empty catalog, not a failure to read one. */
function catalogIds(payload: unknown, idKey: "id" | "name"): string[] {
  if (!Array.isArray(payload)) throw new CatalogShapeError();
  const ids: string[] = [];
  for (const entry of payload) {
    if (!entry || typeof entry !== "object") continue;
    const id = (entry as Record<string, unknown>)[idKey];
    if (typeof id === "string" && id.trim()) ids.push(id);
  }
  if (payload.length > 0 && ids.length === 0) throw new CatalogShapeError();
  return ids;
}

async function fetchProviderModels(
  settings: AiSettings,
  allowedHosts?: readonly string[],
): Promise<string[] | typeof MISSING_KEY | typeof MISSING_BASE_URL> {
  // The live model list hits the same hosts as inference (incl. a custom Ollama /
  // OpenAI-compatible base URL), so it goes through the same host allowlist — the
  // unsaved draft list (`allowedHosts`) when called from Settings, else the saved
  // list. A blocked or unreachable host just falls back to the static suggestions.
  const aiFetch = guardedFetch(allowedHosts);
  const fetchJson = async (url: string, headers?: Record<string, string>) => {
    const res = await aiFetch(url, { headers });
    if (!res.ok) {
      // The body carries the provider's own explanation (Google's rejected-key 400
      // is array-wrapped under `error.message`). `responseBody` is the field the AI
      // SDK sets, so providerErrorMessage reads this throw and a failed inference
      // call alike.
      const body = await res.text().catch(() => "");
      throw Object.assign(new Error(`${url} returned ${res.status}`), {
        responseBody: body,
        status: res.status,
      });
    }
    return res.json();
  };
  switch (settings.provider) {
    case "openai": {
      const key = await getSecret("openai");
      if (!key) return MISSING_KEY;
      const json = await fetchJson("https://api.openai.com/v1/models", {
        Authorization: `Bearer ${key}`,
      });
      return shaped(() =>
        catalogIds(json.data, "id")
          .filter((id) => !OPENAI_NON_CHAT.test(id))
          .sort(),
      );
    }
    case "anthropic": {
      const key = await getSecret("anthropic");
      if (!key) return MISSING_KEY;
      const json = await fetchJson(
        "https://api.anthropic.com/v1/models?limit=100",
        {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          ...ANTHROPIC_DIRECT_ACCESS_HEADERS,
        },
      );
      return shaped(() => catalogIds(json.data, "id"));
    }
    case "google": {
      const key = await getSecret("google");
      if (!key) return MISSING_KEY;
      const json = await fetchJson(`${GOOGLE_AI_STUDIO_BASE_URL}/models`, {
        Authorization: `Bearer ${key}`,
      });
      return shaped(() => googleChatModels(catalogIds(json.data, "id")));
    }
    case "openai-compatible": {
      const key = await getSecret("openai-compatible");
      const base = settings.openaiCompatibleBaseUrl.replace(/\/$/, "");
      // Key first: with neither saved, saving a key is the step that comes first.
      if (!key) return MISSING_KEY;
      if (!base) return MISSING_BASE_URL;
      // OpenAI-compatible catalog endpoint on the configured base URL.
      const json = await fetchJson(`${base}/models`, {
        Authorization: `Bearer ${key}`,
      });
      return shaped(() => {
        const ids = catalogIds(json.data, "id");
        // A custom base URL can still point at Google's catalog (and saved settings
        // from the retired Gemini preset do), which needs the `google` normalization;
        // other endpoints list only their own models.
        if (base === GOOGLE_AI_STUDIO_BASE_URL) return googleChatModels(ids);
        return ids.sort();
      });
    }
    case "openrouter": {
      // public endpoint, no key required
      const json = await fetchJson("https://openrouter.ai/api/v1/models");
      return shaped(() => catalogIds(json.data, "id").sort());
    }
    case "ollama": {
      const base = settings.ollamaBaseUrl.replace(/\/$/, "");
      const json = await fetchJson(`${base}/api/tags`);
      // `?? []` kept: an absent `models` key stays an empty catalog, as before. A
      // PRESENT but non-array one is drift, which `catalogIds` refuses.
      return shaped(() => catalogIds(json.models ?? [], "name").sort());
    }
    case "ollama-cloud": {
      const key = await getSecret("ollama-cloud");
      if (!key) return MISSING_KEY;
      // OpenAI-compatible catalog endpoint on the cloud host.
      const json = await fetchJson(`${OLLAMA_CLOUD_HOST}/v1/models`, {
        Authorization: `Bearer ${key}`,
      });
      return shaped(() => catalogIds(json.data, "id").sort());
    }
    case "claude-cli":
      // Claude Code has no catalog command; its static aliases are used.
      return [];
    case "codex-cli":
      return await listAgentModels("codex", settings.cliPath);
    case "copilot-cli":
      return await listAgentModels("copilot", settings.cliPath);
    case "opencode-cli":
      return await listAgentModels("opencode", settings.cliPath);
    case "antigravity-cli":
      return await listAgentModels("antigravity", settings.cliPath);
  }
}

/**
 * Live model list for the current provider, falling back to the static
 * suggestions when there's no key or base URL configured, the request fails, or
 * the provider lists nothing. `opts.enabled` lets a caller defer the provider
 * request until the user shows intent to pick a model. `data` is always defined
 * — static suggestions stand in until the request settles, and whenever the query
 * is gate-disabled — so query status is always `success`: detect an in-flight
 * request with `isFetching`, never `isPending`, and read `data.live` / `data.cause`
 * to tell a settled fallback from a stand-in.
 */
export function useAvailableModels(
  settings: AiSettings,
  keySaved: boolean,
  allowedHosts?: readonly string[],
  opts?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: [
      "models",
      settings.provider,
      keySaved,
      settings.ollamaBaseUrl,
      settings.openaiCompatibleBaseUrl,
      allowedHosts ?? [],
      settings.cliPath ?? null,
    ] as const,
    queryFn: async (): Promise<AvailableModels> => {
      try {
        const result = await fetchProviderModels(settings, allowedHosts);
        if (result === MISSING_KEY) {
          return {
            models: fallbackModels(settings),
            live: false,
            cause: "no-key",
          };
        }
        if (result === MISSING_BASE_URL) {
          return {
            models: fallbackModels(settings),
            live: false,
            cause: "no-base",
          };
        }
        if (result.length > 0) {
          return { models: result, live: true };
        }
        return {
          models: fallbackModels(settings),
          live: false,
          cause: "empty",
        };
      } catch (e) {
        return {
          models: fallbackModels(settings),
          live: false,
          // A shape failure is ours to explain; everything else here is the
          // provider's request that failed, so it keeps the provider's words.
          reason:
            e instanceof CatalogShapeError
              ? e.message
              : providerErrorMessage(e),
          cause: "failed",
        };
      }
    },
    enabled: opts?.enabled ?? true,
    staleTime: 5 * 60 * 1000,
    // Static suggestions stand in while the (possibly CLI-spawning) probe runs
    // and whenever the query is gate-disabled, so the picker never shows an empty
    // list — parity with the session pickers' useAgentModels. placeholderData
    // forces query status to `success`, so a consumer detects loading via
    // `isFetching`, not `isPending`.
    placeholderData: () => ({ models: fallbackModels(settings), live: false }),
    // The CLI arm spawns a process, not an HTTP GET — a focus or reconnect
    // refetch must not re-run the CLI. HTTP providers keep both defaults.
    refetchOnWindowFocus: !isCliProvider(settings.provider),
    refetchOnReconnect: !isCliProvider(settings.provider),
    // Keyed on LOCALITY, not process-spawning: a local Ollama server answers
    // offline too, so it must not park on the default "online" mode either.
    networkMode: isLocalProvider(settings.provider) ? "always" : "online",
  });
}

/**
 * Live model list for an agent CLI, for the session-side pickers, falling back
 * to that CLI's static suggestions when it lists nothing or the probe fails.
 * `opts.enabled` defers the probe until the user shows intent to pick a model.
 * `data` is always defined (static suggestions stand in until the probe settles,
 * and whenever the query is gate-disabled), so status is always `success`: detect
 * an in-flight probe with `isFetching`, never `isPending`.
 *
 * Deliberately carries no binary-path axis: sessions have no per-agent path
 * override (every session start passes `binPath: null`), and the probe must
 * target the binary the run will actually use.
 */
export function useAgentModels(
  kind: AgentKind,
  opts?: { enabled?: boolean },
): UseQueryResult<AvailableModels> {
  const fallback = MODEL_SUGGESTIONS[kindProvider(kind)];
  return useQuery({
    queryKey: ["agent-models", kind] as const,
    queryFn: async (): Promise<AvailableModels> => {
      try {
        const models = await listAgentModels(kind);
        if (models.length > 0) return { models, live: true };
        return { models: fallback, live: false, cause: "empty" };
      } catch (e) {
        return {
          models: fallback,
          live: false,
          reason: providerErrorMessage(e),
          cause: "failed",
        };
      }
    },
    enabled: opts?.enabled ?? true,
    staleTime: 5 * 60 * 1000,
    // Until the probe resolves (and whenever the query is gate-disabled), the
    // SESSION pickers show the CLI's static suggestions — the pre-live
    // behavior. No `cause`: this is not a settled fallback.
    placeholderData: () => ({ models: fallback, live: false }),
    // A refetch here spawns a process, not an HTTP GET — a focus or reconnect
    // refetch must not re-run the CLI.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Same reason: a local process must not park on the default "online" mode.
    networkMode: "always",
  });
}

/** Whether a model box was about to be emptied by Escape, which it refuses. Base UI clears a
 *  combobox on that key while its list is closed, and keeps the key from the popover around
 *  it: here Escape only closes, and the user empties the box by deleting. */
export function refusesEscape(details: {
  reason: string;
  cancel: () => void;
  allowPropagation: () => void;
}): boolean {
  if (details.reason !== "escape-key") return false;
  details.cancel();
  details.allowPropagation();
  return true;
}

/** Empty-state copy for the model-picker comboboxes. Both hooks above keep
 *  placeholder suggestions present, so a picker's empty state renders only under
 *  a typed filter that matches nothing — which may just be the catalog still
 *  resolving, so an in-flight probe is named rather than replacing the typed-id
 *  reassurance. */
export function modelPickerEmptyText(isFetching: boolean): string {
  return isFetching
    ? "No matching models yet (catalog loading) — the typed id is used as-is"
    : "No matching models — the typed id is used as-is";
}
