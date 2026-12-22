import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import { toast } from "sonner";
import {
  markClickRead,
  openNotification,
  opensSomething,
} from "@/features/activity/open-notification";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import { onNotificationClick } from "@/lib/notifications/clicks";
import { useAiEnabled, useSettings } from "@/lib/settings/queries";
import {
  AI_NOTIFICATION_KINDS,
  hasNotification,
  type NotificationClick,
} from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";

/** Whether an open dialog refuses `click`, saying so when it does: an OS click
 *  arrives from outside the webview's modal overlay, which can't stop it. */
function refusedByDialog(click: NotificationClick): boolean {
  if (!anyOpenModal()) return false;
  toast.info(
    hasNotification(click.id)
      ? "A dialog is open, so the notification wasn't opened. Close the dialog, then open it from the bell."
      : "A dialog is open, so the notification wasn't opened.",
  );
  return true;
}

/**
 * Opens what a clicked OS notification is about, as its row in the bell does.
 * Mounted once, in App; `ready` is false while App shows no screen to land on.
 * The backend raises the window on its own (`raise_on_notification_click`).
 */
export function useNotificationClicks({ ready }: { ready: boolean }) {
  const queryClient = useQueryClient();
  // `useAiEnabled` answers true until settings load, so a click before that is
  // held to raising the window.
  const { isPending: settingsPending } = useSettings();
  const aiEnabled = useAiEnabled();

  const onClick = useEffectEvent((click: NotificationClick) => {
    if (!ready || settingsPending) return;
    // The bell never shows such a row, so only an OS click reaches this, and it
    // goes ahead of the dialog refusal, whose message can point at the bell.
    if (!aiEnabled && AI_NOTIFICATION_KINDS.has(click.kind)) {
      toast.info("AI features are hidden, so nothing was opened.");
      return;
    }
    // Never through `openNotification`, which would retire an earlier click's jump
    // still waiting (on the unsaved-changes prompt, say) with nothing to replace it.
    if (!opensSomething(click.target)) {
      markClickRead(click);
      return;
    }
    if (refusedByDialog(click)) return;
    openNotification(click, {
      queryClient,
      onClose: () => useUiStore.getState().setActivityOpen(false),
      refused: () => refusedByDialog(click),
    });
  });

  useEffect(() => {
    // Subscribing is async, so a StrictMode double mount can tear this effect
    // down before the subscription exists: unsubscribe on arrival then.
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    onNotificationClick((click) => {
      if (!cancelled) onClick(click);
    })
      .then((off) => {
        if (cancelled) off();
        else unsubscribe = off;
      })
      // A missed click must never break startup.
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);
}
