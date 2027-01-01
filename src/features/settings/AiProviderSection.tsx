import {
  CheckCircleIcon,
  PlusIcon,
  WarningCircleIcon,
  XCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import type { ReactNode } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { CopyIconButton } from "@/components/CopyIconButton";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { type AgentKind, detectAgentCli, providerKind } from "@/lib/ai/agent";
import {
  entryMatchesUrl,
  isHostAllowed,
  normalizeHost,
} from "@/lib/ai/allowed-hosts";
import { LOGIN_COMMAND } from "@/lib/ai/cli-client";
import { createAiClient } from "@/lib/ai/client";
import { reviewEffortTargets } from "@/lib/ai/effort-levels";
import { modelPickerEmptyText, useAvailableModels } from "@/lib/ai/models";
import {
  ALL_PROVIDER_IDS,
  defaultModelForProvider,
  GENERATION_PROVIDER_IDS,
  GOOGLE_AI_STUDIO_KEYS_URL,
  isCliProvider,
  OPENAI_COMPATIBLE_PRESETS,
  PROVIDER_LABELS,
  PROVIDERS_REQUIRING_KEY,
} from "@/lib/ai/providers";
import {
  REVIEW_CONTEXT_SIZES,
  type ReviewContextSize,
} from "@/lib/ai/review-context-size";
import { reviewEffortCapable } from "@/lib/ai/review-effort";
import { REVIEW_TIMEOUTS, type ReviewTimeout } from "@/lib/ai/review-timeout";
import type { AiProviderId, AiSettings } from "@/lib/ai/types";
import { refusesEscape } from "@/lib/combobox-escape";
import { presentError } from "@/lib/error-summary";
import { required, useAppForm, withForm } from "@/lib/form";
import { deleteSecret, setSecret } from "@/lib/git/api";
import { openExternalUrl } from "@/lib/open-external-url";
import {
  AGENT_TIDY_DAYS,
  type DEFAULT_AGENT_IDS,
  FLAGGED_CHOICES,
} from "@/lib/settings/api";
import { settingsKeys, useSecretPreview } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { AgentSandboxField } from "./AgentSandboxField";
import { HostAllowNote } from "./HostAllowNote";
import { ReviewEffortField } from "./ReviewEffortField";
import { settingsFormOpts } from "./settings-form";

/** Typical key shapes per provider; used for a soft warning, never to block. */
const KEY_HINTS: Partial<
  Record<AiProviderId, { prefix: string; minLength: number }>
> = {
  openai: { prefix: "sk-", minLength: 40 },
  anthropic: { prefix: "sk-ant-", minLength: 40 },
  openrouter: { prefix: "sk-or-", minLength: 40 },
  // No google entry: AI Studio issues both legacy `AIza…` keys and current `AQ.…`
  // auth keys, so any single-prefix hint false-warns on a working key.
};

function keyShapeWarning(provider: AiProviderId, value: string): string | null {
  const hint = KEY_HINTS[provider];
  if (!hint || !value.trim()) return null;
  const v = value.trim();
  if (v.startsWith(hint.prefix) && v.length >= hint.minLength) return null;
  return `Doesn't look like a ${PROVIDER_LABELS[provider]} key (expected "${hint.prefix}…"). You can still save it.`;
}

/**
 * Provider + model picker pair, shared by the generation and review model
 * blocks. Edits are draft-local; switching provider remembers the model you
 * had chosen for each provider and restores it when you switch back.
 */
function ModelPicker({
  idPrefix,
  value,
  onChange,
  providerIds,
  allowedHosts,
}: {
  idPrefix: string;
  value: AiSettings;
  onChange: (next: AiSettings) => void;
  providerIds: AiProviderId[];
  allowedHosts: string[];
}) {
  const keyPreview = useSecretPreview(value.provider);
  const isCli = isCliProvider(value.provider);
  // Listing a CLI's catalog spawns it, so a CLI provider's probe waits for the
  // user to reach the picker — sticky, matching the session and PR-review
  // pickers. HTTP providers keep fetching eagerly: reaching Settings → AI is
  // itself the intent, and the cost is a GET, not a subprocess.
  const [modelsWanted, setModelsWanted] = useState(false);
  const availableModels = useAvailableModels(
    value,
    Boolean(keyPreview.data),
    allowedHosts,
    { enabled: !isCli || modelsWanted },
  );
  const catalog = availableModels.data;
  const models = catalog?.models ?? [];
  const modelMemory = useRef<Partial<Record<AiProviderId, string>>>({});
  // A CLI path names one provider's binary, so each provider keeps its own.
  const pathMemory = useRef<Partial<Record<AiProviderId, string>>>({});
  // Only a failed fetch carries unbounded provider prose, so it alone is clamped and
  // given a tooltip; every other line is short enough to render whole.
  const failureReason =
    catalog?.cause === "failed" ? catalog.reason : undefined;
  // Each fallback route reads differently to a user, and the predicates are
  // heterogeneous (provider kind, then query state, then the catalog's own
  // cause) — a saved-but-rejected key must never be told to save a key.
  const hint = ((): string => {
    switch (true) {
      // Derived, not a provider literal: a CLI with a live catalog (opencode,
      // Codex, Copilot, Antigravity) falls through to the loading/live branches
      // like an HTTP provider — and a failed probe falls through so its reason
      // surfaces.
      case isCli &&
        catalog?.live !== true &&
        catalog?.cause !== "failed" &&
        !availableModels.isFetching:
        return "Model passed to the CLI — leave blank for its default";
      // A settled live list outranks an in-flight refetch: an HTTP provider's
      // background refetch (staleTime + focus refetch) keeps its `live` data, so
      // "Loading…" must not flash over the shown count. First load and a provider
      // switch both change the query key, so `live` is false on the placeholder
      // and the loading case still wins there.
      case catalog?.live === true:
        return `${models.length} models from ${PROVIDER_LABELS[value.provider]}`;
      case availableModels.isFetching:
        return "Loading models…";
      case failureReason !== undefined:
        return `Suggestions only — couldn't load the live list: ${failureReason}`;
      case catalog?.cause === "empty":
        return "Suggestions only — the provider returned no models";
      case catalog?.cause === "no-base":
        return "Suggestions only — set a base URL to load the live list";
      case catalog?.cause === "no-key":
        return "Suggestions only — save an API key to load the live list";
      default:
        return "Suggestions only — provider list unavailable";
    }
  })();

  function switchProvider(provider: AiProviderId) {
    modelMemory.current[value.provider] = value.model;
    pathMemory.current[value.provider] = value.cliPath;
    onChange({
      ...value,
      provider,
      model: modelMemory.current[provider] ?? defaultModelForProvider(provider),
      cliPath: pathMemory.current[provider],
    });
  }

  return (
    <div className="grid grid-cols-2 gap-4">
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-provider`}>Provider</Label>
        <Select
          items={PROVIDER_LABELS}
          value={value.provider}
          onValueChange={(v) => {
            if (v) switchProvider(v as AiProviderId);
          }}
        >
          <SelectTrigger id={`${idPrefix}-provider`} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {providerIds.map((id) => (
              <SelectItem key={id} value={id}>
                {PROVIDER_LABELS[id]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-model`}>Model</Label>
        <Combobox
          items={models}
          inputValue={value.model}
          onInputValueChange={(model, details) => {
            if (!refusesEscape(details)) onChange({ ...value, model });
          }}
          // UNCLAMPED on purpose: Base UI syncs the input to the selected item's
          // label as the popup finishes closing, and a null selection syncs it
          // to "" — clamping to the catalog would wipe a typed id on close.
          value={value.model || null}
          onValueChange={(model, details) => {
            if (!refusesEscape(details) && model) onChange({ ...value, model });
          }}
          openOnInputClick
          onOpenChange={(open) => {
            if (open) setModelsWanted(true);
          }}
        >
          <ComboboxInput
            id={`${idPrefix}-model`}
            className="w-full"
            placeholder={
              defaultModelForProvider(value.provider) || "Account default"
            }
            onFocus={() => setModelsWanted(true)}
          />
          <ComboboxContent>
            <ComboboxEmpty>
              {modelPickerEmptyText(availableModels.isFetching)}
            </ComboboxEmpty>
            <ComboboxList>
              {(item: string) => (
                <ComboboxItem key={item} value={item}>
                  <span className="truncate font-mono">{item}</span>
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
        <p
          className={cn(
            "text-xs text-muted-foreground",
            failureReason !== undefined && "line-clamp-2",
          )}
          title={failureReason !== undefined ? hint : undefined}
        >
          {hint}
        </p>
      </div>
    </div>
  );
}

/** A per-agent disclosure under every CLI config set to that agent. */
const CLI_QUOTA_NOTES: Partial<Record<AgentKind, string>> = {
  antigravity: "Each run draws on your weekly Antigravity quota.",
};

/**
 * Detection + optional binary-path override for a CLI provider (generation or
 * review). Shows whether the CLI is installed and signed in, since there's no
 * API key to save. `idPrefix` keeps the input id unique when both the generation
 * and review pickers have a CLI selected — load-bearing for ARIA correctness
 * (duplicate DOM ids), so never default or remove it; `description` carries the
 * surface-specific footer copy.
 */
export function CliProviderConfig({
  idPrefix,
  value,
  onChange,
  description,
}: {
  idPrefix: string;
  value: AiSettings;
  onChange: (next: AiSettings) => void;
  description: ReactNode;
}) {
  const kind = providerKind(value.provider);
  const detect = useQuery({
    queryKey: ["agent-detect", value.provider, value.cliPath ?? ""],
    queryFn: () => detectAgentCli(kind!, value.cliPath),
    enabled: Boolean(kind),
    staleTime: 60_000,
    // A local CLI probe: react-query's default "online" mode would park it offline.
    networkMode: "always",
  });
  const info = detect.data;
  const version = info?.version ? ` (${info.version})` : "";
  // The backend's sentence for a CLI it won't run, shown as sent (presence test
  // only), found or not. Without a binary it is the only status text: an install
  // steer would point at something that still won't run.
  const unsupported = info?.unsupported?.trim() ? info.unsupported : null;
  const quotaNote = kind ? CLI_QUOTA_NOTES[kind] : undefined;

  return (
    <div className="space-y-2">
      <Label htmlFor={`${idPrefix}-cli-path`}>
        CLI path{" "}
        <span className="font-normal text-muted-foreground">(optional)</span>
      </Label>
      <Input
        id={`${idPrefix}-cli-path`}
        autoComplete="off"
        placeholder="Auto-detect on PATH"
        value={value.cliPath ?? ""}
        onChange={(e) => onChange({ ...value, cliPath: e.target.value })}
      />
      {!(unsupported && !info?.found) && (
        <div className="text-xs">
          {detect.isPending ? (
            <span className="text-muted-foreground">
              Checking for {PROVIDER_LABELS[value.provider]}…
            </span>
          ) : unsupported ? (
            // A binary GitDesktop won't run gets no success mark or sign-in
            // steer: the row below says why.
            <span className="text-muted-foreground">Found{version}</span>
          ) : info?.found && info.authed === "notAuthed" ? (
            <span className="flex items-center gap-1 text-warning">
              <XCircleIcon className="size-4 shrink-0" />
              Found{version} but not signed in — run{" "}
              <code className="font-mono">
                {LOGIN_COMMAND[kind ?? "claude"]}
              </code>
              .
            </span>
          ) : info?.found ? (
            <span className="flex items-center gap-1 text-success">
              <CheckCircleIcon className="size-4 shrink-0" />
              Found{version}
              {info.authed === "authed" ? " — signed in" : ""}
            </span>
          ) : (
            <span className="flex items-center gap-1 text-destructive">
              <XCircleIcon className="size-4 shrink-0" />
              Not found — install it or set the path above.
            </span>
          )}
        </div>
      )}
      {unsupported ? (
        <p className="flex items-start gap-1 text-xs text-foreground">
          <WarningCircleIcon
            weight="fill"
            className="size-4 shrink-0 text-warning"
            aria-hidden
          />
          <span>{unsupported}</span>
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">{description}</p>
      {quotaNote ? (
        <p className="text-xs text-muted-foreground">{quotaNote}</p>
      ) : null}
    </div>
  );
}

/** Labels for the OpenAI-compatible preset select — the presets plus the manual
 *  "Custom…" escape. Trigger and popup both render from here, so the two can
 *  never drift. */
const PRESET_ITEMS: Record<string, string> = {
  ...Object.fromEntries(OPENAI_COMPATIBLE_PRESETS.map((p) => [p.id, p.label])),
  custom: "Custom…",
};

/** Review-context-size labels — passed to Select as `items` so the trigger
 *  renders the label, not the raw value (Base UI SelectValue needs the map). */
const REVIEW_CONTEXT_ITEMS: Record<ReviewContextSize, string> = {
  auto: "Auto — fit the model",
  small: "Compact (0.5×)",
  medium: "Standard (1×)",
  large: "Expanded (4×)",
};

/** Said where a reviewer is picked: its read-only sandbox keeps writes in, not reads. */
const READS_OUTSIDE: Partial<Record<AiProviderId, string>> = {
  "codex-cli": " Codex can read files outside this repository.",
  "antigravity-cli": " Antigravity can read files outside this repository.",
};

/** The option words for `agentFlaggedMessage`; same `items` contract as above. */
const FLAGGED_ITEMS: Record<(typeof FLAGGED_CHOICES)[number], string> = {
  claude: "Same as in Claude Code",
  ask: "Ask each time",
  switch: "Switch automatically",
};

/** The option words for `agentTidyAfterDays`; same `items` contract as above. */
const TIDY_ITEMS: Record<(typeof AGENT_TIDY_DAYS)[number], string> = {
  1: "After 1 day",
  3: "After 3 days",
  7: "After 7 days",
  14: "After 14 days",
  30: "After 30 days",
  0: "Never",
};

/** Review-timeout labels — same `items` contract as REVIEW_CONTEXT_ITEMS above
 *  (Base UI SelectValue renders the raw value without the map). */
const REVIEW_TIMEOUT_ITEMS: Record<ReviewTimeout, string> = {
  auto: "Auto — 5 min, 20 min agentic",
  "10": "10 minutes",
  "15": "15 minutes",
  "20": "20 minutes",
  "30": "30 minutes",
  "45": "45 minutes",
  "60": "60 minutes",
};

type DefaultAgentId = (typeof DEFAULT_AGENT_IDS)[number];
type DefaultAgentChoice = "auto" | DefaultAgentId;

/** Default-agent labels — same `items` contract as the maps above. "auto" is the
 *  UI stand-in for an absent `defaultAgent` (follow the AI provider), so it is a
 *  key here but not a member of DEFAULT_AGENT_IDS. Tied to BOTH lists: `AgentKind`
 *  is what the backend can actually run, DEFAULT_AGENT_IDS is what `loadSettings`
 *  heals against, and a new agent must reach this picker through both. */
const DEFAULT_AGENT_ITEMS: Record<"auto" | AgentKind, string> = {
  auto: "Auto — follow the AI provider",
  claude: "Claude",
  codex: "Codex",
  copilot: "GitHub Copilot",
  opencode: "opencode",
  antigravity: "Google Antigravity",
} satisfies Record<DefaultAgentChoice, string>;

/** Ollama base-URL field — the URL the local/LAN Ollama server is reached at. */
function OllamaConfig({
  idPrefix,
  value,
  onChange,
  allowedHosts,
  onAllowHost,
}: {
  idPrefix: string;
  value: AiSettings;
  onChange: (next: AiSettings) => void;
  allowedHosts: string[];
  onAllowHost: (url: string) => void;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={`${idPrefix}-ollama-url`}>Ollama URL</Label>
      <Input
        id={`${idPrefix}-ollama-url`}
        autoComplete="off"
        placeholder="http://localhost:11434"
        value={value.ollamaBaseUrl}
        onChange={(e) => onChange({ ...value, ollamaBaseUrl: e.target.value })}
      />
      <HostAllowNote
        url={value.ollamaBaseUrl}
        allowedHosts={allowedHosts}
        onAllowHost={onAllowHost}
        defaultNote="Point at a local or LAN Ollama server."
      />
    </div>
  );
}

/**
 * Base-URL + preset picker for the `openai-compatible` provider. Choosing a preset
 * fills the base URL (and a default model); the URL stays editable for any other
 * OpenAI-compatible endpoint. A host outside the built-in presets must be allowed.
 */
function OpenAiCompatibleConfig({
  idPrefix,
  value,
  onChange,
  allowedHosts,
  onAllowHost,
}: {
  idPrefix: string;
  value: AiSettings;
  onChange: (next: AiSettings) => void;
  allowedHosts: string[];
  onAllowHost: (url: string) => void;
}) {
  const base = value.openaiCompatibleBaseUrl.replace(/\/$/, "");
  const current = OPENAI_COMPATIBLE_PRESETS.find((p) => p.baseUrl === base);
  const presetId = current?.id ?? "custom";

  return (
    <div className="grid grid-cols-2 gap-4">
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-oai-compat-preset`}>Service</Label>
        <Select
          items={PRESET_ITEMS}
          value={presetId}
          onValueChange={(id) => {
            const p = OPENAI_COMPATIBLE_PRESETS.find((x) => x.id === id);
            if (p) {
              onChange({
                ...value,
                openaiCompatibleBaseUrl: p.baseUrl,
                model: p.models[0] ?? value.model,
              });
            }
          }}
        >
          <SelectTrigger
            id={`${idPrefix}-oai-compat-preset`}
            className="w-full"
          >
            <SelectValue placeholder="Custom" />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(PRESET_ITEMS).map(([id, label]) => (
              <SelectItem key={id} value={id}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-oai-compat-url`}>Base URL</Label>
        <Input
          id={`${idPrefix}-oai-compat-url`}
          autoComplete="off"
          placeholder="https://…/v1"
          value={value.openaiCompatibleBaseUrl}
          onChange={(e) =>
            onChange({ ...value, openaiCompatibleBaseUrl: e.target.value })
          }
        />
      </div>

      <div className="col-span-2">
        <HostAllowNote
          url={value.openaiCompatibleBaseUrl}
          allowedHosts={allowedHosts}
          onAllowHost={onAllowHost}
          defaultNote={
            <>
              Any OpenAI-compatible{" "}
              <code className="font-mono">/chat/completions</code> endpoint.{" "}
              {current?.keysUrl
                ? `Get an API key at ${current.keysUrl}.`
                : null}
            </>
          }
        />
      </div>
    </div>
  );
}

/** The provider-specific URL config (Ollama URL or OpenAI-compatible base URL),
 *  shared by the generation and review model blocks. Renders nothing for a
 *  provider with a fixed host. */
function ProviderUrlConfig({
  idPrefix,
  value,
  onChange,
  allowedHosts,
  onAllowHost,
}: {
  idPrefix: string;
  value: AiSettings;
  onChange: (next: AiSettings) => void;
  allowedHosts: string[];
  onAllowHost: (url: string) => void;
}) {
  if (value.provider === "ollama") {
    return (
      <OllamaConfig
        idPrefix={idPrefix}
        value={value}
        onChange={onChange}
        allowedHosts={allowedHosts}
        onAllowHost={onAllowHost}
      />
    );
  }
  if (value.provider === "openai-compatible") {
    return (
      <OpenAiCompatibleConfig
        idPrefix={idPrefix}
        value={value}
        onChange={onChange}
        allowedHosts={allowedHosts}
        onAllowHost={onAllowHost}
      />
    );
  }
  return null;
}

/**
 * Manage the AI host allowlist — add a `host[:port]`, remove one. Built-in
 * provider hosts and localhost are always allowed and aren't listed. The list
 * is the effective gate for which custom servers the app will talk to (the Tauri
 * HTTP capability is opened broadly as a backstop), so it's worth keeping tight.
 */
function AllowedHostsField({
  hosts,
  activeUrls,
  onChange,
}: {
  hosts: string[];
  /** URLs the currently-selected Ollama/OpenAI-compatible providers point at, so
   *  a host that's keeping one reachable can be flagged before it's removed. */
  activeUrls: string[];
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const [warn, setWarn] = useState<{ text: string; sig: string } | null>(null);
  /** A warning is valid on two axes. The hosts-draft axis rides this signature —
   *  a mismatch retires the warning outright, so restoring the hosts can't
   *  resurrect it — covering the footer's Discard, which form.reset()s while this
   *  field stays mounted, and allow-list writes from elsewhere; the input axis
   *  rides the typing and Escape clears below. */
  const hostsSig = JSON.stringify(hosts);
  // Set during render of the component that owns the state: React's derived-state
  // reset, re-rendered before commit with no cross-component warning. An effect
  // would commit a stale warning for a frame first.
  if (warn && warn.sig !== hostsSig) setWarn(null);
  const visibleWarn = warn && warn.sig === hostsSig ? warn.text : null;

  function add() {
    const host = normalizeHost(draft);
    if (!host) {
      setWarn({ text: "Enter a host like 192.168.1.50:11434", sig: hostsSig });
      return;
    }
    // isHostAllowed also covers built-in/local hosts and a port already covered
    // by a no-port entry, so this blocks adding a redundant or always-allowed one.
    if (isHostAllowed(`http://${host}`, hosts)) {
      setWarn({ text: `${host} is already allowed`, sig: hostsSig });
      return;
    }
    onChange([...hosts, host]);
    setDraft("");
  }

  return (
    <div className="space-y-3 border-t pt-4">
      <div>
        <h3 className="text-sm font-medium">Allowed hosts</h3>
        <p className="text-xs text-muted-foreground">
          Hosts GitDesktop may reach for AI inference, beyond the built-in
          providers and localhost — add a LAN or self-hosted Ollama /
          OpenAI-compatible server as <code className="font-mono">host</code> or{" "}
          <code className="font-mono">host:port</code>.
        </p>
      </div>
      <div className="flex items-start gap-2">
        <div className="flex-1 space-y-1">
          <Input
            aria-label="Host to allow"
            autoComplete="off"
            placeholder="192.168.1.50:11434"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setWarn(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              } else if (e.key === "Escape") {
                setDraft("");
                setWarn(null);
              }
            }}
          />
          {visibleWarn && <p className="text-xs text-warning">{visibleWarn}</p>}
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={add}
          disabled={!draft.trim()}
        >
          <PlusIcon data-icon="inline-start" />
          Add
        </Button>
      </div>
      {hosts.length > 0 ? (
        <ul className="space-y-1">
          {hosts.map((h) => {
            const inUse = activeUrls.some((u) => entryMatchesUrl(h, u));
            return (
              <li
                key={h}
                className="flex items-center justify-between gap-2 border px-3 py-1.5"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-mono text-xs">{h}</span>
                  {inUse && (
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      in use
                    </span>
                  )}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Remove ${h}`}
                  onClick={() => onChange(hosts.filter((x) => x !== h))}
                >
                  <XIcon />
                </Button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">
          No custom hosts yet — built-in providers and localhost are always
          allowed.
        </p>
      )}
    </div>
  );
}

export const AiProviderSection = withForm({
  ...settingsFormOpts,
  // Whether the form holds the saved settings yet (it opens on the defaults).
  props: { seeded: false },
  render: function AiProviderSectionRender({ form, seeded }) {
    const queryClient = useQueryClient();
    const ai = useSelector(form.store, (s) => s.values.ai);
    const reviewAi = useSelector(form.store, (s) => s.values.reviewAi);
    // Optional dedicated security-audit config. `undefined` = off (security
    // audits use `reviewAi`); an object = the toggle is on and its trio shows.
    const securityReviewAi = useSelector(
      form.store,
      (s) => s.values.securityReviewAi,
    );
    const reviewContextSize = useSelector(
      form.store,
      (s) => s.values.reviewContextSize ?? "auto",
    );
    const reviewTimeout = useSelector(
      form.store,
      (s) => s.values.reviewTimeout ?? "auto",
    );
    const reviewEffort = useSelector(
      form.store,
      (s) => s.values.reviewEffort ?? "auto",
    );
    // `undefined` = Auto (no explicit default; new runs follow `ai.provider`).
    const defaultAgent = useSelector(form.store, (s) => s.values.defaultAgent);
    const agentIsolation = useSelector(
      form.store,
      (s) => s.values.agentIsolation,
    );
    const agentContinueAfterRestart = useSelector(
      form.store,
      (s) => s.values.agentContinueAfterRestart,
    );
    const continueHelpId = useId();
    const letAgentsAskAgents = useSelector(
      form.store,
      (s) => s.values.letAgentsAskAgents,
    );
    const askHelpId = useId();
    const agentFlaggedMessage = useSelector(
      form.store,
      (s) => s.values.agentFlaggedMessage,
    );
    const flaggedHelpId = useId();
    const agentTidyAfterDays = useSelector(
      form.store,
      (s) => s.values.agentTidyAfterDays,
    );
    const tidyHelpId = useId();
    const agentImageNodeVersion = useSelector(
      form.store,
      (s) => s.values.agentImageNodeVersion,
    );
    const agentImageProviders = useSelector(
      form.store,
      (s) => s.values.agentImageProviders,
    );
    const repoPath = useUiStore((s) => s.repoPath);
    const settingsAnchor = useUiStore((s) => s.settingsAnchor);
    const clearSettingsAnchor = useUiStore((s) => s.clearSettingsAnchor);
    const isolationRef = useRef<HTMLDivElement>(null);
    const isolationHeadingId = useId();
    // A deep link to the sandbox field lands here once, in the commit that shows
    // the saved values (the defaults lay out the blocks above it differently):
    // the region scrolls to the top of the panel's scroller with no animation,
    // takes focus (a group, so a stray Enter starts nothing), and is consumed.
    useLayoutEffect(() => {
      if (!seeded || settingsAnchor !== "agent-sandbox") return;
      const el = isolationRef.current;
      if (!el) return;
      el.scrollIntoView({ block: "start", behavior: "instant" });
      // A script focus after a mouse click wouldn't match :focus-visible, so
      // the landing draws its own ring until focus moves off the region (a window
      // deactivation blurs it but leaves it the active element).
      el.setAttribute("data-anchor-landed", "");
      el.focus({ preventScroll: true });
      clearSettingsAnchor();
    }, [seeded, settingsAnchor, clearSettingsAnchor]);
    const allowedHosts = useSelector(
      form.store,
      (s) => s.values.aiAllowedHosts,
    );
    const provider = ai.provider;
    const needsKey = PROVIDERS_REQUIRING_KEY.includes(provider);
    const keyPreview = useSecretPreview(provider);
    // The Allowed-hosts manager is only relevant to the providers that take a
    // custom URL; keep it out of the way for the cloud-only majority.
    const showAllowedHosts = [
      ai.provider,
      reviewAi.provider,
      securityReviewAi?.provider,
    ].some((p) => p === "ollama" || p === "openai-compatible");
    // The URLs the selected custom-host providers point at — so a host that's
    // keeping one reachable shows an "in use" hint before it's removed.
    const activeProviderUrls = [
      ai.provider === "ollama" && ai.ollamaBaseUrl,
      ai.provider === "openai-compatible" && ai.openaiCompatibleBaseUrl,
      reviewAi.provider === "ollama" && reviewAi.ollamaBaseUrl,
      reviewAi.provider === "openai-compatible" &&
        reviewAi.openaiCompatibleBaseUrl,
      securityReviewAi?.provider === "ollama" && securityReviewAi.ollamaBaseUrl,
      securityReviewAi?.provider === "openai-compatible" &&
        securityReviewAi.openaiCompatibleBaseUrl,
    ].filter((u): u is string => Boolean(u));

    const [confirmClear, setConfirmClear] = useState(false);
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState<{
      ok: boolean;
      /** One-line summary for display; `fullText` is the raw text Copy takes. */
      message?: string;
      fullText?: string;
      /** The draft signature this verdict was produced under (see testConfig). */
      config: string;
    } | null>(null);
    /** Signature over every DRAFT input testConnection reads. The verdict renders
     *  only while the current signature still matches the one it was produced
     *  under, so any route that changes the draft — including the footer's Discard,
     *  which form.reset()s while this section stays mounted, and allow-list writes
     *  from other sections — retires it without needing to know to clear it. A
     *  key-order difference could only hide a verdict early, never keep a stale one. */
    const testConfig = JSON.stringify({ ai, allowedHosts });
    /** Generation for the in-flight connection test. Bumping it makes a running
     *  test discard its own outcome — used for saved-key changes, which the draft
     *  signature can't see (keys live in the keychain, not the form). */
    const testRun = useRef(0);

    function discardTestResult() {
      testRun.current += 1;
      setTestResult(null);
    }

    // Keys save immediately to the OS keychain (they're not part of the
    // settings draft), so they get their own little form.
    const keyForm = useAppForm({
      defaultValues: { key: "" },
      onSubmit: async ({ value }) => {
        try {
          await setSecret(provider, value.key.trim());
          keyForm.reset({ key: "" });
          // The old result described the old key, so leaving it up makes a fixed
          // setup look broken.
          discardTestResult();
          queryClient.invalidateQueries({
            queryKey: settingsKeys.secret(provider),
          });
          // The models query keys on a BOOLEAN "a key is saved", which doesn't move
          // when a bad key is replaced — without this the picker keeps serving the
          // failed fetch's suggestions for the rest of its 5-minute staleTime.
          queryClient.invalidateQueries({ queryKey: ["models"] });
          toast.success(
            `${PROVIDER_LABELS[provider]} key saved to OS keychain`,
          );
        } catch (e) {
          toastError(e);
        }
      },
    });

    function setAi(next: AiSettings) {
      form.setFieldValue("ai", next);
    }

    /** Add a URL's host to the draft allowlist (dedup'd) — the one-click fix
     *  behind the contextual "Allow host" affordance on the URL fields. */
    function allowHost(url: string) {
      const host = normalizeHost(url);
      if (host && !allowedHosts.includes(host)) {
        form.setFieldValue("aiAllowedHosts", [...allowedHosts, host]);
      }
    }

    async function clearKey() {
      try {
        await deleteSecret(provider);
        queryClient.invalidateQueries({
          queryKey: settingsKeys.secret(provider),
        });
        queryClient.invalidateQueries({ queryKey: ["models"] });
        setConfirmClear(false);
        discardTestResult();
        toast.success("Key removed");
      } catch (e) {
        toastError(e);
      }
    }

    async function testConnection() {
      const run = ++testRun.current;
      // Captured before the first await: the verdict must carry the signature it
      // was produced under, not whatever the draft holds when it resolves.
      const config = testConfig;
      setTesting(true);
      setTestResult(null);
      try {
        // Use a typed-but-unsaved key and the unsaved allow list, so you can
        // test a just-added host/key before saving the settings draft.
        const client = await createAiClient(
          ai,
          keyForm.getFieldValue("key"),
          allowedHosts,
        );
        const result = await client.testConnection();
        if (run !== testRun.current) return;
        if (result.ok) {
          setTestResult({ ok: true, config });
        } else {
          const p = presentError(result.message);
          setTestResult({
            ok: false,
            message: p.summary,
            fullText: p.fullText,
            config,
          });
        }
      } catch (e) {
        if (run !== testRun.current) return;
        const p = presentError(e);
        setTestResult({
          ok: false,
          message: p.summary,
          fullText: p.fullText,
          config,
        });
      } finally {
        // Always released: the button is disabled while testing, so no newer run
        // can own this flag — a superseded run still has to hand it back.
        setTesting(false);
      }
    }

    return (
      <section className="space-y-4">
        <div>
          <h2 className="text-sm font-medium">AI provider</h2>
          <p className="text-xs text-muted-foreground">
            Powers commit message and pull request generation. API keys are
            stored in the OS keychain, never in app files.
          </p>
        </div>

        <ModelPicker
          idPrefix="ai"
          value={ai}
          onChange={setAi}
          providerIds={GENERATION_PROVIDER_IDS}
          allowedHosts={allowedHosts}
        />

        <ProviderUrlConfig
          idPrefix="ai"
          value={ai}
          onChange={setAi}
          allowedHosts={allowedHosts}
          onAllowHost={allowHost}
        />

        {isCliProvider(ai.provider) && (
          <CliProviderConfig
            idPrefix="ai"
            value={ai}
            onChange={setAi}
            description={
              <>
                Uses the CLI's own subscription login — no API key needed.
                Generation runs the agent CLI per request, so it's noticeably
                slower than an HTTP provider and draws on your plan's quota.{" "}
                {ai.provider === "codex-cli"
                  ? "Codex has no prompt-only mode, so it may still read files in the repository (read-only sandbox)."
                  : "The agent only completes the prepared prompt; it doesn't explore the repository."}
              </>
            }
          />
        )}

        {needsKey && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              keyForm.handleSubmit();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="ai-api-key">
                API key{" "}
                <span className="font-normal text-muted-foreground">
                  {keyPreview.data
                    ? `(saved: ${keyPreview.data.masked}, ${keyPreview.data.length} chars)`
                    : "(no key saved)"}
                </span>
              </Label>
              <div className="flex items-start gap-2">
                <div className="flex-1">
                  <keyForm.AppField
                    name="key"
                    validators={{ onChange: ({ value }) => required(value) }}
                  >
                    {(field) => (
                      <field.TextField
                        id="ai-api-key"
                        type="password"
                        placeholder={
                          keyPreview.data
                            ? "Enter a new key to replace the saved one"
                            : "Paste your API key"
                        }
                        warning={(value) => keyShapeWarning(provider, value)}
                      />
                    )}
                  </keyForm.AppField>
                </div>
                <keyForm.AppForm>
                  <keyForm.SubmitButton>Save</keyForm.SubmitButton>
                </keyForm.AppForm>
                {keyPreview.data && (
                  <Button
                    type="button"
                    variant="destructive"
                    onClick={() => setConfirmClear(true)}
                  >
                    Clear
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                Keys apply immediately and are shared by every feature using
                this provider.{" "}
                {provider === "google" && (
                  <>
                    Get an API key at{" "}
                    <button
                      type="button"
                      className="cursor-pointer underline underline-offset-2"
                      onClick={() => openExternalUrl(GOOGLE_AI_STUDIO_KEYS_URL)}
                    >
                      aistudio.google.com
                    </button>
                    .
                  </>
                )}
              </p>
            </div>
          </form>
        )}

        <div className="flex items-center gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={testConnection}
            disabled={testing}
          >
            {testing && <Spinner data-icon="inline-start" />}
            Test connection
          </Button>
          {testResult?.ok && testResult.config === testConfig && (
            <span className="flex items-center gap-1 text-xs text-success">
              <CheckCircleIcon className="size-4" /> Connected
            </span>
          )}
          {testResult && !testResult.ok && testResult.config === testConfig && (
            <span className="flex min-w-0 items-center gap-1 text-xs text-destructive">
              <XCircleIcon className="size-4 shrink-0" />
              <span className="line-clamp-2">{testResult.message}</span>
              <CopyIconButton
                text={testResult.fullText ?? testResult.message ?? ""}
                label="Copy error message"
                toast="Error message copied"
              />
            </span>
          )}
        </div>

        <div className="space-y-4 border-t pt-4">
          <div>
            <h3 className="text-sm font-medium">Review model</h3>
            <p className="text-xs text-muted-foreground">
              Used by AI code review on pull requests. Can differ from the
              generation model above; shares the same per-provider API keys.
            </p>
          </div>
          <ModelPicker
            idPrefix="review"
            value={reviewAi}
            onChange={(next) => form.setFieldValue("reviewAi", next)}
            providerIds={ALL_PROVIDER_IDS}
            allowedHosts={allowedHosts}
          />
          {isCliProvider(reviewAi.provider) && (
            <CliProviderConfig
              idPrefix="review"
              value={reviewAi}
              onChange={(next) => form.setFieldValue("reviewAi", next)}
              description={
                <>
                  Uses the CLI's own subscription login — no API key needed.
                  Reviews run read-only.{READS_OUTSIDE[reviewAi.provider]}
                </>
              }
            />
          )}
          <ProviderUrlConfig
            idPrefix="review"
            value={reviewAi}
            onChange={(next) => form.setFieldValue("reviewAi", next)}
            allowedHosts={allowedHosts}
            onAllowHost={allowHost}
          />
          <div className="space-y-1.5">
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <Switch
                checked={Boolean(securityReviewAi)}
                onCheckedChange={(checked) =>
                  form.setFieldValue(
                    "securityReviewAi",
                    // Seed from the CURRENT DRAFT review config so the audit
                    // model starts where the review model is; clear to undefined
                    // (not a stale object) so the field is truly absent when off.
                    checked ? { ...reviewAi } : undefined,
                  )
                }
              />
              Use a different model for security audits
            </label>
            {!securityReviewAi && (
              <p className="text-xs text-muted-foreground">
                Security audits use the review model above.
              </p>
            )}
          </div>
          {securityReviewAi && (
            <div className="space-y-4">
              <ModelPicker
                idPrefix="security-review"
                value={securityReviewAi}
                onChange={(next) =>
                  form.setFieldValue("securityReviewAi", next)
                }
                providerIds={ALL_PROVIDER_IDS}
                allowedHosts={allowedHosts}
              />
              {isCliProvider(securityReviewAi.provider) && (
                <CliProviderConfig
                  idPrefix="security-review"
                  value={securityReviewAi}
                  onChange={(next) =>
                    form.setFieldValue("securityReviewAi", next)
                  }
                  description={
                    <>
                      Uses the CLI's own subscription login — no API key needed.
                      Security audits run read-only.
                      {READS_OUTSIDE[securityReviewAi.provider]}
                    </>
                  }
                />
              )}
              <ProviderUrlConfig
                idPrefix="security-review"
                value={securityReviewAi}
                onChange={(next) =>
                  form.setFieldValue("securityReviewAi", next)
                }
                allowedHosts={allowedHosts}
                onAllowHost={allowHost}
              />
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="review-context-size">Review context</Label>
            <Select
              items={REVIEW_CONTEXT_ITEMS}
              value={reviewContextSize}
              onValueChange={(v) => {
                if (v)
                  form.setFieldValue(
                    "reviewContextSize",
                    v as ReviewContextSize,
                  );
              }}
            >
              <SelectTrigger id="review-context-size" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {REVIEW_CONTEXT_SIZES.map((id) => (
                  <SelectItem key={id} value={id}>
                    {REVIEW_CONTEXT_ITEMS[id]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              How much diff and prior-discussion context AI reviews send. Auto
              probes the model's context window where possible.
            </p>
          </div>
          {/* Effort rides each CLI's own reasoning lever, so the row shows only
              when an effort-capable CLI (see reviewEffortCapable) drives
              reviews or security audits. */}
          {(reviewEffortCapable(reviewAi.provider) ||
            (securityReviewAi &&
              reviewEffortCapable(securityReviewAi.provider))) && (
            <ReviewEffortField
              value={reviewEffort}
              onChange={(v) => form.setFieldValue("reviewEffort", v)}
              targets={reviewEffortTargets(reviewAi, securityReviewAi)}
            />
          )}
          {/* Only the agent-CLI providers run under a kill timeout, so the row
              shows when a CLI drives reviews or security audits. */}
          {(isCliProvider(reviewAi.provider) ||
            (securityReviewAi && isCliProvider(securityReviewAi.provider))) && (
            <div className="space-y-2">
              <Label htmlFor="review-timeout">Review timeout</Label>
              <Select
                items={REVIEW_TIMEOUT_ITEMS}
                value={reviewTimeout}
                onValueChange={(v) => {
                  if (v)
                    form.setFieldValue("reviewTimeout", v as ReviewTimeout);
                }}
              >
                <SelectTrigger id="review-timeout" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {REVIEW_TIMEOUTS.map((id) => (
                    <SelectItem key={id} value={id}>
                      {REVIEW_TIMEOUT_ITEMS[id]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                How long an agent-CLI review may run before it's stopped. Auto
                allows 5 minutes — 20 when the review is agentic (always, for
                Codex); a fixed limit applies to every review.
              </p>
            </div>
          )}
        </div>

        {showAllowedHosts && (
          <AllowedHostsField
            hosts={allowedHosts}
            activeUrls={activeProviderUrls}
            onChange={(next) => form.setFieldValue("aiAllowedHosts", next)}
          />
        )}

        <div className="space-y-3 border-t pt-4">
          <div>
            <h3 className="text-sm font-medium">Agent sessions</h3>
            <p className="text-xs text-muted-foreground">
              The agent and isolation new sessions start with, whether sessions
              continue after a restart, whether agents may ask each other, what
              happens when Claude flags a message, and when finished sessions
              move to Earlier.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="default-agent">Default agent</Label>
            <Select
              items={DEFAULT_AGENT_ITEMS}
              value={defaultAgent ?? "auto"}
              onValueChange={(v) => {
                if (!v) return;
                // Clear to undefined (not an "auto" sentinel) so the field is
                // truly absent and the resolver falls through to the provider.
                form.setFieldValue(
                  "defaultAgent",
                  v === "auto" ? undefined : (v as DefaultAgentId),
                );
              }}
            >
              <SelectTrigger id="default-agent" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(DEFAULT_AGENT_ITEMS) as DefaultAgentChoice[]).map(
                  (id) => (
                    <SelectItem key={id} value={id}>
                      {DEFAULT_AGENT_ITEMS[id]}
                    </SelectItem>
                  ),
                )}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {defaultAgent
                ? `New sessions start on ${DEFAULT_AGENT_ITEMS[defaultAgent]}.`
                : `New sessions follow the AI provider above when it's an agent CLI — right now they start on ${DEFAULT_AGENT_ITEMS[providerKind(ai.provider) ?? "claude"]}.`}
            </p>
          </div>
          <div className="space-y-1.5">
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <Switch
                checked={agentContinueAfterRestart}
                aria-describedby={continueHelpId}
                onCheckedChange={(checked) =>
                  form.setFieldValue("agentContinueAfterRestart", checked)
                }
              />
              Continue sessions after a restart
            </label>
            <p id={continueHelpId} className="text-xs text-muted-foreground">
              {agentContinueAfterRestart
                ? "A session that was in the middle of a turn when GitDesktop closed can go on by itself at the next start, if that turn began in the last 24 hours and the agent had saved the conversation."
                : "A session that was in the middle of a turn when GitDesktop closed waits until you press Continue."}
            </p>
          </div>
          <div className="space-y-1.5">
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <Switch
                checked={letAgentsAskAgents}
                aria-describedby={askHelpId}
                onCheckedChange={(checked) =>
                  form.setFieldValue("letAgentsAskAgents", checked)
                }
              />
              Let agents ask other agents
            </label>
            <p id={askHelpId} className="text-xs text-muted-foreground">
              An agent can ask another one you have installed for a second
              opinion. The other one reads files, and its provider sees what it
              reads. You allow each start; at Edit with Auto or Never asks an
              agent can start one by itself.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="agent-flagged">When Claude flags a message</Label>
            <Select
              items={FLAGGED_ITEMS}
              value={agentFlaggedMessage}
              onValueChange={(choice) => {
                if (choice !== null)
                  form.setFieldValue("agentFlaggedMessage", choice);
              }}
            >
              <SelectTrigger
                id="agent-flagged"
                aria-describedby={flaggedHelpId}
                className="w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {FLAGGED_CHOICES.map((choice) => (
                  <SelectItem key={choice} value={choice}>
                    {FLAGGED_ITEMS[choice]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={flaggedHelpId} className="text-xs text-muted-foreground">
              Claude's safety check can stop a message. Claude then switches to
              another model, or asks you first. Your choice here counts in
              GitDesktop only and doesn't change Claude Code's own setting.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="agent-tidy">
              Move finished sessions to Earlier
            </Label>
            <Select
              items={TIDY_ITEMS}
              value={agentTidyAfterDays}
              onValueChange={(days) => {
                if (days !== null)
                  form.setFieldValue("agentTidyAfterDays", days);
              }}
            >
              <SelectTrigger
                id="agent-tidy"
                aria-describedby={tidyHelpId}
                className="w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AGENT_TIDY_DAYS.map((days) => (
                  <SelectItem key={days} value={days}>
                    {TIDY_ITEMS[days]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={tidyHelpId} className="text-xs text-muted-foreground">
              A session you have read moves to Earlier when nothing has happened
              in it for this long. Pinned and unread sessions stay. Nothing is
              kept, discarded or deleted, and it comes back when something
              happens in it.
            </p>
          </div>
          <div
            ref={isolationRef}
            role="group"
            aria-labelledby={isolationHeadingId}
            tabIndex={-1}
            onBlur={(e) => {
              if (
                e.target === e.currentTarget &&
                document.activeElement !== e.currentTarget
              )
                e.currentTarget.removeAttribute("data-anchor-landed");
            }}
            className="scroll-mt-6 space-y-2 rounded-md outline-none data-anchor-landed:ring-2 data-anchor-landed:ring-ring data-anchor-landed:ring-offset-4 data-anchor-landed:ring-offset-background"
          >
            {/* Sized below the section h3 so the sandbox controls read as its
                subordinate group, not a second section. */}
            <h4 id={isolationHeadingId} className="text-xs font-medium">
              Isolation
            </h4>
            <AgentSandboxField
              value={agentIsolation}
              onChange={(v) => form.setFieldValue("agentIsolation", v)}
              nodeVersion={agentImageNodeVersion}
              onNodeVersion={(v) =>
                form.setFieldValue("agentImageNodeVersion", v)
              }
              providers={agentImageProviders}
              onProviders={(v) => form.setFieldValue("agentImageProviders", v)}
              repoPath={repoPath}
            />
          </div>
        </div>

        <Dialog open={confirmClear} onOpenChange={setConfirmClear}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Remove the saved key?</DialogTitle>
              <DialogDescription>
                Deletes the {PROVIDER_LABELS[provider]} API key from the OS
                keychain. AI features using {PROVIDER_LABELS[provider]} will
                stop working until a new key is saved. This can't be undone.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmClear(false)}>
                Cancel
              </Button>
              <Button variant="destructive" onClick={clearKey}>
                Remove key
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </section>
    );
  },
});
