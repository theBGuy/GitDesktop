import { openUrl } from "@tauri-apps/plugin-opener";
import { trackOpenLinkFailure } from "@/lib/analytics";
import { toastOpenLinkFailed } from "@/lib/toast";

/**
 * Open a link in the system browser. Never rejects: a failed open raises the
 * shared failure toast, is reported with the link redacted, and resolves
 * `false`. Read the result only when more work follows a successful open.
 */
export async function openExternalUrl(url: string | URL): Promise<boolean> {
  try {
    await openUrl(url);
    return true;
  } catch (e) {
    toastOpenLinkFailed(e, url);
    try {
      trackOpenLinkFailure(e, url);
    } catch {
      // Analytics must never block the failure toast or make this reject.
    }
    return false;
  }
}
