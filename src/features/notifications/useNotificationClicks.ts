import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import {
  markClickRead,
  openNotification,
  opensSomething,
  refusedByDialog,
  refusedByHiddenAi,
} from "@/features/activity/open-notification";
import { onNotificationClick } from "@/lib/notifications/clicks";
import { useSettings } from "@/lib/settings/queries";
import type { NotificationClick } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";

/**
 * Opens what a clicked OS notification is about, as its row in the bell does.
 * Mounted once, in App; `ready` is false while App shows no screen to land on.
 * The backend raises the window on its own (`raise_on_notification_click`).
 */
export function useNotificationClicks({ ready }: { ready: boolean }) {
  const queryClient = useQueryClient();
  // Hidden AI reads as shown until settings load, so a click before that is held
  // to raising the window.
  const { isPending: settingsPending } = useSettings();

  const onClick = useEffectEvent((click: NotificationClick) => {
    if (!ready || settingsPending) return;
    // The bell never shows such a row, so only an OS click reaches this, and it
    // goes ahead of the dialog refusal, whose message can point at the bell.
    if (refusedByHiddenAi(queryClient, click)) return;
    // Ahead of the dialog refusal, which would name an opening that was never due,
    // and not through `openNotification`, which also closes the bell.
    if (!opensSomething(click.target)) {
      markClickRead(click);
      return;
    }
    // Asked at the click too: an OS click arrives from outside the webview's modal
    // overlay, which can't stop it.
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
