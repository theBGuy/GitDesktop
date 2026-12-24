import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { isWindows } from "@/lib/hotkeys/binding";
import { showOsNotification } from "@/lib/notifications/os-clicks";
import type { NotificationClick } from "@/lib/stores/notifications";

async function ensurePermission(): Promise<boolean> {
  let granted = await isPermissionGranted();
  if (!granted) granted = (await requestPermission()) === "granted";
  return granted;
}

/**
 * Send an OS notification (requesting permission if needed). The caller decides
 * *when* it's warranted; use this when "unfocused" isn't the right gate — e.g.
 * an agent session finishing while you're focused on a *different* session.
 * Failures are swallowed: a missed notification must never break the work that
 * triggered it. `click` rides along and comes back through `takeOsClicks`
 * (`@/lib/notifications/os-clicks`) from our own Windows sender, else through
 * `onNotificationClick` (`@/lib/notifications/clicks`).
 */
export async function notify(
  title: string,
  body?: string,
  click?: NotificationClick,
): Promise<void> {
  try {
    if (!(await ensurePermission())) return;
    // The plugin sends whatever our own sender can't, so nothing goes missing.
    if (
      isWindows &&
      (await showOsNotification(title, body, click).catch(() => false))
    )
      return;
    sendNotification({ title, body, ...(click ? { extra: { click } } : {}) });
  } catch {
    // ignore
  }
}

/**
 * OS notification for long-running background work, sent only when the
 * window isn't focused — in-app toasts already cover the focused case.
 */
export async function notifyIfUnfocused(
  title: string,
  body?: string,
  click?: NotificationClick,
): Promise<void> {
  if (document.hasFocus()) return;
  await notify(title, body, click);
}
