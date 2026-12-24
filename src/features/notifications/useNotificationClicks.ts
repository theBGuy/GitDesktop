import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import {
  markClickRead,
  openNotification,
  opensSomething,
  refusedByDialog,
  refusedByHiddenAi,
} from "@/features/activity/open-notification";
import { isWindows } from "@/lib/hotkeys/binding";
import { onNotificationClick } from "@/lib/notifications/clicks";
import {
  onOsClickWaiting,
  readOsClick,
  takeOsClicks,
} from "@/lib/notifications/os-clicks";
import { useSettings } from "@/lib/settings/queries";
import type { NotificationClick } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";

// Module state, not the hook's: a take clears the backend's store, so what it brings
// must outlive an effect torn down meanwhile.
const waiting: NotificationClick[] = [];
const landings = new Set<() => void>();
let takes: Promise<void> = Promise.resolve();

/** Takes what waits in the backend, one take at a time: two in flight could answer in
 *  either order, and the older click would then win. A failed one is skipped, but what
 *  an earlier take left waiting still lands. */
function take() {
  takes = takes
    .then(async () => {
      for (const raw of await takeOsClicks()) {
        const click = readOsClick(raw);
        if (click !== null) waiting.push(click);
      }
    })
    .catch(() => undefined)
    .then(() => {
      for (const land of landings) land();
    })
    .catch(() => undefined);
}

/** Reads and clears the waiting clicks, oldest first. */
const claimWaiting = () => waiting.splice(0);

/**
 * Opens what a clicked OS notification is about, as its row in the bell does.
 * Mounted once, in App; `ready` is false while App shows no screen to land on.
 * The backend raises the window on its own. A click the plugin reports before the app
 * can land it only raises the window; one from our own Windows sender waits in the
 * backend, a click that started the app included.
 */
export function useNotificationClicks({ ready }: { ready: boolean }) {
  const queryClient = useQueryClient();
  // Hidden AI reads as shown until settings load, so nothing lands before that.
  const { isPending: settingsPending } = useSettings();
  const canLand = ready && !settingsPending;

  const open = (click: NotificationClick, knownOnly: boolean) => {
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
      knownOnly,
    });
  };

  const onClick = useEffectEvent((click: NotificationClick) => {
    if (canLand) open(click, isWindows);
  });
  // On Windows a click opens only the user's own folders, whichever sender showed the
  // notification: these came back from outside the process, and the plugin's pop-up,
  // shown when our own sender can't, follows the same rule.
  const landWaiting = useEffectEvent(() => {
    if (!canLand) return;
    for (const click of claimWaiting()) open(click, true);
  });

  useEffect(() => {
    if (!isWindows || !canLand) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const land = () => landWaiting();
    landings.add(land);
    take();
    onOsClickWaiting(() => {
      if (!cancelled) take();
    })
      .then((off) => {
        if (cancelled) {
          off();
          return;
        }
        unlisten = off;
        // A click between the first take and this registration told nobody.
        take();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      landings.delete(land);
      unlisten?.();
    };
  }, [canLand]);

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
