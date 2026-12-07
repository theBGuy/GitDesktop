import { openUrl } from "@tauri-apps/plugin-opener";
import { trackOpenLinkFailure } from "@/lib/analytics";
import { toastOpenLinkFailed } from "@/lib/toast";

/**
 * Open a link in the system browser. Never rejects: a failed open raises the
 * shared failure toast, is reported with the link redacted, and resolves
 * `false`. Read the result only when more work follows a successful open.
 */
export async function openExternalUrl(url: string | URL): Promise<boolean> {
  // Read once: a URL object can change while the open is pending.
  const href = String(url);
  try {
    await openUrl(href);
    return true;
  } catch (e) {
    try {
      toastOpenLinkFailed(e, href);
    } catch {
      // A failing toast must not skip the report or make this reject.
    }
    try {
      trackOpenLinkFailure(e, href);
    } catch {
      // Analytics must never block the failure toast or make this reject.
    }
    return false;
  }
}
