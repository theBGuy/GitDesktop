import { onAction } from "@tauri-apps/plugin-notification";
import type { NotificationClick } from "@/lib/stores/notifications";

/** The plugin types `extra` as unknown values, so the payload is narrowed like a
 *  hydrated row; the optional fields are narrowed at use. */
function isNotificationClick(x: unknown): x is NotificationClick {
  if (typeof x !== "object" || x === null) return false;
  const c = x as Record<string, unknown>;
  return (
    typeof c.kind === "string" &&
    typeof c.repoPath === "string" &&
    typeof c.repoName === "string"
  );
}

/**
 * Calls `cb` for each click on an OS notification sent with a `click`. Resolves to
 * an unsubscribe. On Windows a click is reported only while the pop-up is on
 * screen, never from Action Center.
 */
export async function onNotificationClick(
  cb: (click: NotificationClick) => void,
): Promise<() => void> {
  const listener = await onAction(({ actionId, notification }) => {
    const click: unknown = notification?.extra?.click;
    if (actionId === "tap" && isNotificationClick(click)) cb(click);
  });
  return () => {
    listener.unregister().catch(() => undefined);
  };
}
