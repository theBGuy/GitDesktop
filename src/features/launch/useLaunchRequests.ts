import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useRef } from "react";
import { toast } from "sonner";
import {
  claimRepoOpen,
  repoOpenOrderWatermark,
  repoOpenWatermark,
  useOpenRepoByPath,
} from "@/features/repository/useOpenRepoByPath";
import type { ClonePrefill } from "@/features/welcome/CloneRepoDialog";
import { announceApp } from "@/lib/app-announce";
import { type LaunchRequest, takeLaunchRequest } from "@/lib/git/api";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";

const DIALOG_OPEN_REFUSAL =
  "Close the open dialog, then run the command again.";

// Module state, not the hook's: a take clears the backend's one slot, so an
// answer that arrives after its effect was torn down must still find a landing.
let waiting: Waiting | null = null;
let takes: Promise<void> = Promise.resolve();
const landings = new Set<() => void>();

/** What the user did since a request was asked for. Each check fails once a newer
 *  open was claimed; `nothingSince` fails on a navigation too. */
interface Since {
  noNewerOpen: () => boolean;
  nothingSince: () => boolean;
}
interface Waiting extends Since {
  request: LaunchRequest;
}
let asked: Since = { noNewerOpen: () => true, nothingSince: () => true };

/** Takes whatever is pending. One at a time: two in flight could answer out of
 *  order and let the older request replace the newer one. The slot holds only the
 *  newest request, so a take that had to queue is dated by the newest call. */
function take() {
  asked = {
    noNewerOpen: repoOpenOrderWatermark(),
    nothingSince: repoOpenWatermark(),
  };
  takes = takes
    .then(async () => {
      const since = asked;
      const request = await takeLaunchRequest();
      if (request === null) return;
      waiting = { request, ...since };
      for (const land of landings) land();
    })
    .catch(() => undefined);
}

/** Resolves once no take is in flight, those queued during the wait included.
 *  Outside the hook for the reason `claimWaiting` is. */
async function takesAnswered() {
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

/** Whether the user's own later choice outranks a request that had to wait: the
 *  welcome screen and the tabs answer before the app is ready to land one. */
function isRetired({ request, noNewerOpen, nothingSince }: Waiting): boolean {
  switch (request.kind) {
    case "open":
      return !nothingSince();
    case "clone":
      return !noNewerOpen();
    case "invalid":
      return false;
    default:
      return request satisfies never;
  }
}

/** Opens the folder unless a newer open or a navigation retires it (silently), or
 *  a dialog is open when it requests the switch: one can open while the folder
 *  validates and warms up, and the switch would close it or change the repository
 *  under it. */
async function openFromTerminal(
  openByPath: ReturnType<typeof useOpenRepoByPath>,
  path: string,
) {
  let refused = false;
  const stillCurrent = claimRepoOpen(() => {
    refused = anyOpenModal();
    return !refused;
  });
  await openByPath(path, "terminal", stillCurrent, {
    onApplied: (opened) => announceApp(`Opened ${opened.name}.`),
  });
  if (refused) toast.info(DIALOG_OPEN_REFUSAL);
}

/**
 * Lands what a terminal asked for (`gitdesktop open`, `gitdesktop clone`), from
 * a first launch or handed over by a second one. A request waits until `ready`,
 * for the listener's registration and until no take is in flight; meanwhile a
 * newer one replaces it and a newer choice of the user's drops it. Mounted once,
 * in App.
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

  // Only a request that `waited` is judged against what came since: an earlier
  // hand-off's own landing can navigate while a later one is being taken.
  const land = useEffectEvent((waited: boolean) => {
    if (!ready || !caughtUpRef.current) return;
    const next = claimWaiting();
    if (next === null || (waited && isRetired(next))) return;
    const { request } = next;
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
        void openFromTerminal(openByPath, request.path);
        return;
      case "clone":
        // Retires an open still on its way, whose landing would change the view
        // and close the dialog.
        claimRepoOpen();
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
      const stop = await listen("launch-request", take);
      if (cancelled) {
        stop();
        return;
      }
      unlisten = stop;
      // A hand-off between the mount take and this registration reached nobody.
      take();
    };
    take();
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
