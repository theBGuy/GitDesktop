import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import {
  markClickRead,
  openNotification,
  opensRepository,
  opensSomething,
  refusedByDialog,
  refusedByHiddenAi,
} from "@/features/activity/open-notification";
import { yieldToClick } from "@/features/launch/useLaunchRequests";
import {
  type RepoOpenPlace,
  reserveRepoOpenOrder,
} from "@/features/repository/useOpenRepoByPath";
import { isWindows } from "@/lib/hotkeys/binding";
import { onNotificationClick } from "@/lib/notifications/clicks";
import {
  onOsClickWaiting,
  readOsClick,
  takeOsClicks,
} from "@/lib/notifications/os-clicks";
import {
  isOvertaken,
  launchTakesAnswered,
  noteOutsideRequest,
  noteSpentClick,
  trackClickTakes,
} from "@/lib/outside-order";
import { useSettings } from "@/lib/settings/queries";
import type { NotificationClick } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";

interface Waiting {
  click: NotificationClick;
  /** When the user made it, in milliseconds since the epoch; once noted, the moment it
   *  counts as. */
  at: number;
  noted?: boolean;
  /** Its place among the user's opens, which its landing claims. */
  place: RepoOpenPlace;
  /** Taken from the backend, where our own Windows sender leaves its clicks. */
  ours: boolean;
}

// Module state, not the hook's: a take clears the backend's store, so what it brings
// must outlive an effect torn down meanwhile. Oldest first.
const waiting: Waiting[] = [];
const landings = new Set<() => void>();
let takes: Promise<void> = Promise.resolve();

/** Starts a landing of the waiting clicks, which sorts them before it returns. */
function landAll() {
  for (const land of landings) land();
}

/** Takes what waits in the backend, one take at a time: two in flight could answer in
 *  either order, and the older click would then win. What it brings gets the place
 *  reserved by this call. An earlier take can bring a newer event's click, so that
 *  event's own `announced` take, which then finds nothing, gives it its own place. Only
 *  the last take queued lands; a failed one is skipped, but what an earlier take left
 *  waiting still lands. */
function take(announced: boolean) {
  const place = reserveRepoOpenOrder();
  const mine = takes
    .then(async () => {
      const taken = await takeOsClicks();
      for (const { at, click: raw } of taken) {
        const click = readOsClick(raw);
        if (click !== null) waiting.push({ click, at, place, ours: true });
      }
      if (!announced || taken.length > 0) return;
      const last = waiting.findLastIndex(({ ours }) => ours);
      if (last !== -1) waiting[last] = { ...waiting[last], place };
    })
    .catch(() => undefined)
    .then(() => {
      if (mine === takes) landAll();
    })
    .catch(() => undefined);
  takes = mine;
  trackClickTakes(mine);
}

/** Reads and clears the waiting clicks, oldest first. */
const claimWaiting = () => waiting.splice(0);

/** Lets a terminal command or a link that this click beat open after all, unless the user
 *  has navigated since the click (`unmoved` false). */
function spend({ at, place }: Waiting, unmoved: boolean) {
  const epoch = useUiStore.getState().interactionEpoch;
  if (unmoved) noteSpentClick({ at, place, epoch });
}

/** Settles every waiting click that opens nothing, and notes those that open a
 *  repository, so that a terminal command or a link knows which of the two is newer. */
function sortWaiting(queryClient: QueryClient) {
  for (const entry of claimWaiting()) {
    const { click, at, place } = entry;
    const opens = opensSomething(click.target);
    // A newer open of the user's outranks it, silently. Never noted: that would end a
    // terminal command or a link too, and neither would open.
    if (opens && !place.stands()) continue;
    // The bell never shows such a row, so only an OS click reaches this, and it
    // goes ahead of the dialog refusal, whose message can point at the bell.
    if (refusedByHiddenAi(queryClient, click)) {
      if (entry.noted) spend(entry, place.unmoved());
      continue;
    }
    // Ahead of the dialog refusal, which would name an opening that was never due,
    // and not through `openNotification`, which also closes the bell.
    if (!opens) {
      markClickRead(click);
      continue;
    }
    // A stored result shows a dialog, which retires no open.
    waiting.push(
      opensRepository(click.target)
        ? { ...entry, at: noteOutsideRequest(at), noted: true }
        : entry,
    );
  }
}

function openWaiting(queryClient: QueryClient) {
  for (const entry of claimWaiting()) {
    const { click, at, place, ours } = entry;
    // A newer request from outside the app wins, whichever landed first.
    if (isOvertaken(at)) continue;
    // Asked at the click too: an OS click arrives from outside the webview's modal
    // overlay, which can't stop it.
    if (refusedByDialog(click)) continue;
    // The click's own jump counts as a navigation too, so this is read ahead of it.
    const unmoved = place.unmoved();
    if (entry.noted) yieldToClick(at);
    openNotification(click, {
      queryClient,
      onClose: () => useUiStore.getState().setActivityOpen(false),
      // On Windows a click opens only the user's own folders, whichever sender showed
      // the notification: ours came back from outside the process, and the plugin's
      // pop-up, shown when our own sender can't, follows the same rule.
      knownOnly: ours || isWindows,
      outside: {
        at,
        place,
        answered: launchTakesAnswered,
        openedNothing: () => spend(entry, unmoved),
      },
    });
  }
}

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

  // The plugin's own callback is the only moment its click has.
  const onClick = useEffectEvent((click: NotificationClick) => {
    if (!canLand) return;
    const place = reserveRepoOpenOrder();
    waiting.push({ click, at: Date.now(), place, ours: false });
    landAll();
  });
  const sort = useEffectEvent(() => {
    if (canLand) sortWaiting(queryClient);
  });
  const open = useEffectEvent(() => {
    if (!canLand) return;
    // AI features can be hidden during the wait, which is said ahead of a dialog.
    sortWaiting(queryClient);
    openWaiting(queryClient);
  });

  useEffect(() => {
    if (!canLand) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    // The wait stays out of the take chain, which a launch take waits for in turn.
    const landOnceAnswered = async () => {
      await launchTakesAnswered();
      if (!cancelled) open();
    };
    const land = () => {
      sort();
      void landOnceAnswered();
    };
    landings.add(land);
    if (isWindows) {
      take(false);
      onOsClickWaiting(() => {
        if (!cancelled) take(true);
      })
        .then((off) => {
          if (cancelled) {
            off();
            return;
          }
          unlisten = off;
          // A click between the first take and this registration told nobody.
          take(false);
        })
        .catch(() => undefined);
    } else {
      // No take will: what an earlier mount left waiting lands now.
      land();
    }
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
