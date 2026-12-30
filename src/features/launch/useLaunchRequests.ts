import { useQueryClient } from "@tanstack/react-query";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useRef } from "react";
import { toast } from "sonner";
import {
  type RepoOpenPlace,
  reserveRepoOpenOrder,
  useOpenRecordedRepo,
  useOpenRepoByPath,
} from "@/features/repository/useOpenRepoByPath";
import type { ClonePrefill } from "@/features/welcome/CloneRepoDialog";
import { announceApp } from "@/lib/app-announce";
import {
  type LaunchOrigin,
  type LinkRequest,
  type PendingLaunch,
  takeLaunchRequest,
  validateRepo,
} from "@/lib/git/api";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import {
  clearSpentClick,
  clickTakesAnswered,
  noteOutsideRequest,
  outsideTakesAnswered,
  overtakenBy,
  type SpentClick,
  setAside,
  trackLaunchTakes,
} from "@/lib/outside-order";
import { captureDeparture } from "@/lib/repo-tabs/store";
import { useUiStore } from "@/lib/stores/ui";
import { type LinkLandingDeps, landLink } from "./link-landing";
import { showLinkBlock, showLinkRefused } from "./link-notices";
import { linkBlock } from "./link-question";

/** What differs by where a folder was named: the source its open is recorded under, and
 *  the line that refuses it while a dialog is open. */
const ORIGINS: Record<
  LaunchOrigin,
  { source: "terminal" | "folder_menu"; dialogOpen: string }
> = {
  terminal: {
    source: "terminal",
    dialogOpen: "Close the open dialog, then run the command again.",
  },
  folderMenu: {
    source: "folder_menu",
    dialogOpen: "Close the open dialog, then choose Open in GitDesktop again.",
  },
};

// Below, "command" stands for any valid request: a folder menu's and a link's as well.

/** How old a command may be when it lands on the turn a click that opened nothing handed
 *  it: such a click has no time limit of its own, and an open minutes late would surprise. */
const HAND_ON_LIMIT_MS = 15_000;

// Module state, not the hook's: a take clears the backend's one slot, so an
// answer that arrives after its effect was torn down must still find a landing.
let waiting: Waiting | null = null;
// The newest valid command taken, until it opened, was refused or was set aside. One the
// user's later choice retired can stay: `isStanding` never holds for it again.
let current: Waiting | null = null;
let takes: Promise<void> = Promise.resolve();
const landings = new Set<() => void>();

interface Waiting extends PendingLaunch {
  /** Its place among the user's opens, which its landing claims. */
  place: RepoOpenPlace;
  /** When it was typed, chosen or clicked. `askedAt` is the moment it counts as among
   *  requests from outside: now for one typed ahead of the clock, the click's once a click
   *  handed it on. */
  typedAt: number;
  /** A click that opened nothing gave it its turn, which has an age limit. */
  handedOn?: true;
  /** The store's `interactionEpoch` once its open started or a click handed it on: from
   *  then on any navigation retires it. */
  epoch?: number;
  /** Its open started, which says so itself when the folder can't be opened. */
  started?: boolean;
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
        const replaced = waiting;
        waiting = { ...pending, typedAt: pending.askedAt, place };
        // An invalid command and a refused link open nothing, so they outrank no click,
        // but they replace an older command still waiting.
        if (
          pending.request.kind !== "invalid" &&
          pending.request.kind !== "linkRefused"
        ) {
          current = waiting;
          waiting.askedAt = noteOutsideRequest(pending.askedAt);
        } else if (current === replaced) current = null;
      } else if (announced && waiting !== null && waiting.epoch === undefined)
        waiting.place = place;
    })
    .finally(async () => {
      await clickTakesAnswered();
      if (mine === takes) for (const land of landings) land();
    })
    .catch(() => undefined);
  takes = mine;
  trackLaunchTakes(mine);
}

/** Reads and clears the waiting request. Outside the hook on purpose: in there the
 *  React Compiler re-reads `waiting` where the local copy is used, after the
 *  clear. */
function claimWaiting(): Waiting | null {
  const next = waiting;
  waiting = null;
  return next;
}

const epochNow = () => useUiStore.getState().interactionEpoch;

/** Whether no later choice made inside the app outranks a valid request. A newer open
 *  always does. A navigation does since its `epoch`, and before it has one only for a
 *  request that can switch the repository (an open, a link) and `waited` for the app, an
 *  older request's landing included: once the app is ready, an earlier hand-off's landing
 *  navigates while a later one is taken. */
function isStanding(
  { request, place, epoch }: Waiting,
  waited: boolean,
): boolean {
  if (!place.stands()) return false;
  if (epoch !== undefined) return epoch === epochNow();
  return !waited || request.kind === "clone" || place.unmoved();
}

/** Ends a command for good, unless a newer one took its place. */
function forget(command: Waiting) {
  if (current === command) current = null;
}

/** Drops a command for the request from outside made at `by`. When that is a click that
 *  opens nothing, the command gets its turn after all. */
function yieldTo(command: Waiting, by: number) {
  if (current !== command) return;
  current = null;
  if (waiting === command) waiting = null;
  setAside(by, (click) => void handOn(command, click));
}

/** Told right before a click made at `at` claims its place: past that claim, nothing
 *  tells a command it retires from one that an open inside the app retired earlier. */
export function yieldToClick(at: number) {
  clearSpentClick();
  if (current !== null && isStanding(current, true)) yieldTo(current, at);
}

/** Whether a command is young enough to land on a turn handed to it. One typed ahead of
 *  the clock, which was set back since, counts as too old. */
function isInTime({ typedAt }: Waiting): boolean {
  const age = Date.now() - typedAt;
  return age >= 0 && age <= HAND_ON_LIMIT_MS;
}

/** Lands a command where the click that beat it stood, so whatever the user did since
 *  that click still outranks it. A newer command ends it, and so does its age, asked again
 *  as it lands: the waits here can outlast it. */
async function handOn(command: Waiting, { at, place, epoch }: SpentClick) {
  if (current !== null || waiting !== null || !isInTime(command)) return;
  const next: Waiting = {
    ...command,
    askedAt: at,
    place,
    epoch,
    handedOn: true,
  };
  current = next;
  // The open the click cut off may have named a folder it couldn't open already, so a
  // failure here stays silent.
  const canOpen =
    !next.started ||
    next.request.kind !== "open" ||
    (await validateRepo(next.request.path).then(
      () => true,
      () => false,
    ));
  if (!canOpen || waiting !== null) forget(next);
  if (current !== next) return;
  waiting = next;
  // A newer request still being taken would be beaten by a landing now.
  await outsideTakesAnswered();
  for (const land of landings) land();
}

/** Claims a command's place as its open starts. `stillCurrent` fails once a newer open, a
 *  navigation or a newer request from outside the app retires it (silently, so those are
 *  asked first), or while `blockedBy` answers, which `refused` then says: a dialog can open
 *  during the open's own waits, and the switch would close it or change the repository
 *  under it. */
function claimLanding<Block>(command: Waiting, blockedBy: () => Block | null) {
  let refused: Block | null = null;
  command.epoch = epochNow();
  command.started = true;
  const stillCurrent = command.place.claim(() => {
    const by = overtakenBy(command.askedAt);
    if (by !== null) {
      yieldTo(command, by);
      return false;
    }
    refused = blockedBy();
    return refused === null;
  });
  return { stillCurrent, refused: () => refused };
}

async function openNamedFolder(
  openByPath: ReturnType<typeof useOpenRepoByPath>,
  { path, origin }: { path: string; origin: LaunchOrigin },
  command: Waiting,
) {
  const { source, dialogOpen } = ORIGINS[origin];
  const { stillCurrent, refused } = claimLanding(command, () =>
    anyOpenModal() ? dialogOpen : null,
  );
  if (stillCurrent !== null)
    await openByPath(path, source, stillCurrent, {
      onApplied: (opened) => announceApp(`Opened ${opened.name}.`),
      beforeSwitch: outsideTakesAnswered,
    });
  forget(command);
  const refusal = refused();
  if (refusal !== null) toast.info(refusal);
}

async function openFromLink(
  link: LinkRequest,
  command: Waiting,
  deps: Pick<LinkLandingDeps, "queryClient" | "openRecorded" | "onClone">,
) {
  const { stillCurrent, refused } = claimLanding(command, linkBlock);
  const departure = captureDeparture(useUiStore.getState().repoPath);
  try {
    if (stillCurrent !== null)
      await landLink(link, {
        ...deps,
        place: command.place,
        departure,
        stillCurrent,
        refused,
      });
  } finally {
    forget(command);
  }
}

/**
 * Lands what a terminal asked for (`gitdesktop open`, `gitdesktop clone`), the folder
 * chosen in a menu of the system, or what a link names, from a first launch or handed
 * over by a second one. A request waits until `ready`, for the listener's registration
 * and until no take is in flight; meanwhile a newer one replaces it and a newer choice of
 * the user's drops it. It lands on the place it got when it was handed over, so a choice
 * made while it was taken still outranks it. One that a newer notification click beat
 * while it was still waiting to open does so after all when that click opens nothing. One
 * handed over between the first take and the listener's registration gets its place at the
 * registration: its order against a repository picked in that gap is unknown, so the
 * request wins. Mounted once, in App.
 */
export function useLaunchRequests({
  ready,
  onClone,
}: {
  ready: boolean;
  onClone: (prefill: ClonePrefill) => void;
}) {
  const queryClient = useQueryClient();
  const openByPath = useOpenRepoByPath();
  const openRecorded = useOpenRecordedRepo();
  const caughtUpRef = useRef(false);
  const subscribedRef = useRef<Promise<void>>(Promise.resolve());

  const land = useEffectEvent((waited: boolean) => {
    if (!ready || !caughtUpRef.current) return;
    const next = claimWaiting();
    if (next === null) return;
    const { request, place } = next;
    if (request.kind === "invalid") {
      toast.error(request.message);
      return;
    }
    if (request.kind === "linkRefused") {
      showLinkRefused(request.reason);
      return;
    }
    if (!isStanding(next, waited)) return;
    if (next.handedOn && !isInTime(next)) {
      forget(next);
      return;
    }
    const by = overtakenBy(next.askedAt);
    if (by !== null) {
      yieldTo(next, by);
      return;
    }
    // The request comes from outside the webview's modal overlay, so an open
    // dialog refuses it here, as the native menu's Open Recent does.
    if (request.kind === "link") {
      const block = linkBlock();
      if (block !== null) {
        forget(next);
        showLinkBlock(block);
        return;
      }
    } else if (anyOpenModal()) {
      forget(next);
      const origin = request.kind === "open" ? request.origin : "terminal";
      toast.info(ORIGINS[origin].dialogOpen);
      return;
    }
    switch (request.kind) {
      case "open":
        void openNamedFolder(openByPath, request, next);
        return;
      case "clone":
        // Retires an older open still on its way, whose landing would change the
        // view and close the dialog.
        place.claim();
        forget(next);
        onClone({ source: request.source, parentDir: request.parentDir });
        return;
      case "link":
        void openFromLink(request, next, {
          queryClient,
          openRecorded,
          onClone,
        });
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
      await outsideTakesAnswered();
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
