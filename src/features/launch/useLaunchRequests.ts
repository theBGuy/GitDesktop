import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent } from "react";
import { toast } from "sonner";
import {
  claimRepoOpen,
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
let waiting: LaunchRequest | null = null;
let takes: Promise<void> = Promise.resolve();
const landings = new Set<() => void>();

/** Takes whatever is pending. One at a time: two in flight could answer out of
 *  order and let the older request replace the newer one. */
function take() {
  takes = takes
    .then(takeLaunchRequest)
    .then((request) => {
      if (request === null) return;
      waiting = request;
      for (const land of landings) land();
    })
    .catch(() => undefined);
}

/** Reads and clears the waiting request. Outside the hook on purpose: in there the
 *  React Compiler re-reads `waiting` where the local copy is used, after the
 *  clear. */
function claimWaiting(): LaunchRequest | null {
  const request = waiting;
  waiting = null;
  return request;
}

/**
 * Lands what a terminal asked for (`gitdesktop open`, `gitdesktop clone`), from
 * a first launch or handed over by a second one. A request waits until `ready`
 * and a newer one replaces it. Mounted once, in App.
 */
export function useLaunchRequests({
  ready,
  onClone,
}: {
  ready: boolean;
  onClone: (prefill: ClonePrefill) => void;
}) {
  const openByPath = useOpenRepoByPath();

  const land = useEffectEvent(() => {
    if (!ready) return;
    const request = claimWaiting();
    if (request === null) return;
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
        void openByPath(request.path, "terminal", undefined, {
          onApplied: (opened) => announceApp(`Opened ${opened.name}.`),
        });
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
    const onDeposit = () => land();
    landings.add(onDeposit);
    return () => {
      landings.delete(onDeposit);
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `ready` turning true lands a waiting request; the event reads it live
  useEffect(() => {
    land();
  }, [ready]);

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
    subscribe().catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}
