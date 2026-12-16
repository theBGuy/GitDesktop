import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { loadSettings } from "@/lib/settings/api";
import {
  hostLabel,
  isBuiltinOrLocalHost,
  isHostAllowed,
} from "./allowed-hosts";

/**
 * The Tauri fetch (proxied through Rust, so it's exempt from the webview CORS
 * most AI APIs reject) behind the AI host allowlist (`allowed-hosts.ts`). The
 * Rust side still sends the webview's `Origin`, which a server can refuse on
 * its own (`ANTHROPIC_DIRECT_ACCESS_HEADERS` in `providers.ts`).
 *
 * Inference (`model-factory.ts`) and the live model-list fetch (`models.ts`)
 * both go through this, so a custom host is gated on both paths. Built-in
 * provider hosts and localhost pass without a settings read; any other host must
 * be on the user's allow list: `allowedOverride` (the unsaved Settings draft)
 * when given, else the SAVED list, so a caller that omits it still fails closed.
 * The Tauri HTTP capability is open to `http(s)://*`; this check is the control.
 */
export function guardedFetch(
  allowedOverride?: readonly string[],
): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : String(input);
    if (!isBuiltinOrLocalHost(url)) {
      const allowed = allowedOverride ?? (await loadSettings()).aiAllowedHosts;
      if (!isHostAllowed(url, allowed)) {
        throw new Error(
          `GitDesktop blocked a network request to "${hostLabel(url)}". Add it ` +
            "under Settings → AI → Allowed hosts to use a custom AI server.",
        );
      }
    }
    return tauriFetch(input, init);
  }) as typeof globalThis.fetch;
}
