import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useRef } from "react";
import { toast } from "sonner";
import {
  type RepoOpenPlace,
  reserveRepoOpenOrder,
  useOpenRepoByPath,
} from "@/features/repository/useOpenRepoByPath";
import type { ClonePrefill } from "@/features/welcome/CloneRepoDialog";
import { announceApp } from "@/lib/app-announce";
import { type PendingLaunch, takeLaunchRequest } from "@/lib/git/api";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import {
  clickTakesAnswered,
  isOvertaken,
  noteOutsideRequest,
} from "@/lib/outside-order";

const DIALOG_OPEN_REFUSAL =
  "Close the open dialog, then run the command again.";

// Module state, not the hook's: a take clears the backend's one slot, so an
// answer that arrives after its effect was torn down must still find a landing.
let waiting: Waiting | null = null;
let takes: Promise<void> = Promise.resolve();
const landings = new Set<() => void>();

interface Waiting extends PendingLaunch {
  /** Its place among the user's opens, which its landing claims. */
  place: RepoOpenPlace;
}

/** Takes whatever is pending, one at a time so answers can't swap order, and gives
 *  it the place reserved by this call. An earlier take can bring a newer hand-off's
 *  request, so the hand-off's own `announced` take, which then finds the slot
 *  empty, gives it its own place. Only the last take queued lands, whatever it
 *  answered itself, and only once no click take is in flight: a newer click's note
 *  must be in before a landing claims the place that would retire that click. */
function take(announced: boolean) {
  const place = reserveRepoOpenOrder();
  const mine = takes
    .then(async () => {
      const pending = await takeLaunchRequest();
      if (pending !== null) {
        waiting = { ...pending, place };
        // An invalid command opens nothing, so it outranks no other request.
        if (pending.request.kind !== "invalid")
          noteOutsideRequest(pending.askedAt);
      } else if (announced && waiting !== null) waiting = { ...waiting, place };
    })
    .finally(async () => {
      await clickTakesAnswered();
      if (mine === takes) for (const land of landings) land();
    })
    .catch(() => undefined);
  takes = mine;
}

/** Resolves once no take is in flight, those queued during the wait included.
 *  Outside the hook for the reason `claimWaiting` is. */
export async function takesAnswered(): Promise<void> {
  let answered: Promise<void>;
  do {
    answered = takes;
    await answered;
  } while (answered !== takes);
}

/** Reads and clears the waiting request. Outside the hook on purpose: in there the
 *  React Compiler re-reads `waiting` where the local copy is used, after the
 *  clear. */
function claimWaiting(): Waiting | null {
  const next = waiting;
  waiting = null;
  return next;
}

/** Whether the user's own later choice outranks a request: a newer open, or a newer
 *  request from outside the app, always does. A navigation does only for an open that
 *  `waited` for the app, an older request's landing included: once the app is ready,
 *  an earlier hand-off's landing navigates while a later one is taken. */
function isRetired(
  { request, askedAt, place }: Waiting,
  waited: boolean,
): boolean {
  switch (request.kind) {
    case "open":
      return (
        !place.stands() || isOvertaken(askedAt) || (waited && !place.unmoved())
      );
    case "clone":
      return !place.stands() || isOvertaken(askedAt);
    case "invalid":
      return false;
    default:
      return request satisfies never;
  }
}

/** Opens the folder unless a newer open, a navigation or a newer request from outside
 *  the app retires it (silently, so those are asked first), or a dialog is open when
 *  it requests the switch: one can open while the folder validates and warms up, and
 *  the switch would close it or change the repository under it. */
async function openFromTerminal(
  openByPath: ReturnType<typeof useOpenRepoByPath>,
  path: string,
  { askedAt, place }: Waiting,
) {
  let refused = false;
  const stillCurrent = place.claim(() => {
    if (isOvertaken(askedAt)) return false;
    refused = anyOpenModal();
    return !refused;
  });
  if (stillCurrent === null) return;
  await openByPath(path, "terminal", stillCurrent, {
    onApplied: (opened) => announceApp(`Opened ${opened.name}.`),
  });
  if (refused) toast.info(DIALOG_OPEN_REFUSAL);
}

/**
 * Lands what a terminal asked for (`gitdesktop open`, `gitdesktop clone`), from
 * a first launch or handed over by a second one. A request waits until `ready`,
 * for the listener's registration and until no take is in flight; meanwhile a
 * newer one replaces it and a newer choice of the user's drops it. It lands on the
 * place it got when it was handed over, so a choice made while it was taken still
 * outranks it. One handed over between the first take and the listener's
 * registration gets its place at the registration: its order against a repository
 * picked in that gap is unknown, so the request wins. Mounted once, in App.
 */
export function useLaunchRequests({
  ready,
  onClone,
}: {
  ready: boolean;
  onClone: (prefill: ClonePrefill) => void;
}) {
  const openByPath = useOpenRepoByPath();
  const caughtUpRef = useRef(false);
  const subscribedRef = useRef<Promise<void>>(Promise.resolve());

  const land = useEffectEvent((waited: boolean) => {
    if (!ready || !caughtUpRef.current) return;
    const next = claimWaiting();
    if (next === null || isRetired(next, waited)) return;
    const { request, place } = next;
    if (request.kind === "invalid") {
      toast.error(request.message);
      return;
    }
    // The command comes from outside the webview's modal overlay, so an open
    // dialog refuses it here, as the native menu's Open Recent does.
    if (anyOpenModal()) {
      toast.info(DIALOG_OPEN_REFUSAL);
      return;
    }
    switch (request.kind) {
      case "open":
        void openFromTerminal(openByPath, request.path, next);
        return;
      case "clone":
        // Retires an older open still on its way, whose landing would change the
        // view and close the dialog.
        place.claim();
        onClone({ source: request.source, parentDir: request.parentDir });
        return;
      default:
        request satisfies never;
    }
  });

  useEffect(() => {
    const onDeposit = () => land(false);
    landings.add(onDeposit);
    return () => {
      landings.delete(onDeposit);
    };
  }, []);

  useEffect(() => {
    // `listen` subscribes asynchronously, so a StrictMode double-mount can tear
    // this effect down before the subscription exists: unlisten on arrival then.
    let cancelled = false;
    let unlisten: UnlistenFn | undefined;
    const subscribe = async () => {
      const stop = await listen("launch-request", () => take(true));
      if (cancelled) {
        stop();
        return;
      }
      unlisten = stop;
      // A hand-off between the mount take and this registration reached nobody.
      take(false);
    };
    take(false);
    subscribedRef.current = subscribe().catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Nothing lands until the listener's own take and every one queued meanwhile
  // have answered, or an older request's Clone dialog would refuse the newer one.
  // Runs after the effect above, whose promise it reads; neither one rejects.
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const catchUp = async () => {
      await subscribedRef.current;
      await clickTakesAnswered();
      await takesAnswered();
      if (cancelled) return;
      caughtUpRef.current = true;
      land(true);
    };
    void catchUp();
    return () => {
      cancelled = true;
      caughtUpRef.current = false;
    };
  }, [ready]);
}
