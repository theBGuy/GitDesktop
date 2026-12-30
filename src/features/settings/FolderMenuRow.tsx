import { CheckIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Spinner } from "@/components/ui/spinner";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { presentError } from "@/lib/error-summary";
import {
  type FolderMenuStatus,
  folderMenuStatus,
  folderMenuTurnOff,
  folderMenuTurnOn,
} from "@/lib/git/api";
import { type Platform, platform } from "@/lib/hotkeys/binding";
import { toastComposedError } from "@/lib/toast";
import { useAnchorLanding } from "./use-anchor-landing";

export const FOLDER_MENU_STATUS_KEY = ["folder-menu-status"] as const;

type Change = "turnOn" | "turnOff";

const CHANGES: Record<
  Change,
  {
    label: string;
    busyLabel: string;
    busyReason: string;
    failure: string;
    /** The same with its subject named: a toast has no label above it. */
    toastFailure: string;
    variant: "outline" | "ghost";
    run: () => Promise<FolderMenuStatus>;
  }
> = {
  turnOn: {
    label: "Turn on",
    busyLabel: "Turning on…",
    busyReason: "Turning this on…",
    failure: "Couldn't turn this on.",
    toastFailure: `Couldn't turn on "Open in GitDesktop" in folder menus.`,
    variant: "outline",
    run: folderMenuTurnOn,
  },
  turnOff: {
    label: "Turn off",
    busyLabel: "Turning off…",
    busyReason: "Turning this off…",
    failure: "Couldn't turn this off.",
    toastFailure: `Couldn't turn off "Open in GitDesktop" in folder menus.`,
    variant: "ghost",
    run: folderMenuTurnOff,
  },
};

const CHANGE_FROM: Record<FolderMenuStatus["state"], Change | null> = {
  off: "turnOn",
  on: "turnOff",
  unavailable: null,
};

/** A Mac's own entry comes with the app, and macOS's settings hide it. */
type MenuPlatform = Exclude<Platform, "mac">;

const COPY: Record<MenuPlatform, Record<"off" | "on" | "check", string>> = {
  windows: {
    off: "Adds Open in GitDesktop to the menu you get when you right-click a folder or drive in File Explorer, or the empty space inside one. On Windows 11, it's under Show more options.",
    on: "Right-click a folder or drive in File Explorer, or the empty space inside one, and choose Open in GitDesktop. On Windows 11, it's under Show more options.",
    check: "Open in GitDesktop is in your folder menus",
  },
  // Thunar has no entry for the empty space inside a folder. The entry is written for
  // both file managers whichever is installed, so the check line claims no menu.
  linux: {
    off: "Adds Open in GitDesktop to the menu you get when you right-click a folder in Dolphin, or the empty space inside one. In Thunar, it's under Send To when you right-click a folder.",
    on: "Right-click a folder in Dolphin, or the empty space inside one, and choose Open in GitDesktop. In Thunar, it's under Send To when you right-click a folder.",
    check: "Open in GitDesktop is set up for Dolphin and Thunar",
  },
};

/** `isCurrent` is false once a later read failed: what the last one found may have
 *  changed since, so only the words that don't rest on it stay. */
function StateLines({
  status: { state, warning },
  isCurrent,
  system,
}: {
  status: FolderMenuStatus;
  isCurrent: boolean;
  system: MenuPlatform;
}) {
  const text = state === "unavailable" ? warning : COPY[system][state];
  return (
    <>
      <p className="text-xs text-muted-foreground">{text}</p>
      {isCurrent && state === "on" && warning === null ? (
        <p className="flex items-center gap-1.5 text-xs text-success">
          <CheckIcon className="shrink-0" />
          <span>{COPY[system].check}</span>
        </p>
      ) : null}
      {isCurrent && state !== "unavailable" && warning !== null ? (
        <p className="flex items-start gap-1 text-xs text-warning">
          {/* mt-px centres it on the first line; the text may wrap. */}
          <WarningCircleIcon className="mt-px size-3.5 shrink-0" />
          <span className="min-w-0">{warning}</span>
        </p>
      ) : null}
    </>
  );
}

// Module state: a change outlives the row it was pressed in, and neither the backend's order
// nor that of the answers has to follow the presses. So changes that overlap write no
// result: each reads again as it ends, and the last of those reads comes after every call.
// Only the one started last may report that it failed.
let changesStarted = 0;
let callsRunning = 0;

async function answerOf<T>(run: () => Promise<T>): Promise<T> {
  callsRunning += 1;
  try {
    return await run();
  } finally {
    callsRunning -= 1;
  }
}

/** Turns "Open in GitDesktop" in the system's folder menus on and off. It applies at
 *  once and never touches the settings draft, so the Save bar doesn't cover it. */
export function FolderMenuRow() {
  return platform === "mac" ? null : <Row system={platform} />;
}

function Row({ system }: { system: MenuPlatform }) {
  const queryClient = useQueryClient();
  const {
    data: status,
    error,
    isError,
    isFetched,
    isPending,
    refetch,
  } = useQuery({
    queryKey: FOLDER_MENU_STATUS_KEY,
    queryFn: folderMenuStatus,
    // A local probe: react-query's default "online" mode would park it offline.
    networkMode: "always",
  });
  // react-query drops the error when a read that never had an answer starts again.
  // The row keeps it until that read ends, so its line and buttons hold still.
  const [lastError, setLastError] = useState(error);
  if (error !== null && error !== lastError) setLastError(error);
  const isUnread = status === undefined && isFetched;
  const live = {
    status,
    hasFailed: isError || isUnread,
    readError: error ?? (isUnread ? lastError : null),
  };
  // `shown` is what the row said at the press. It stays until the change ends: a
  // read in the middle of one can see a state that never settles.
  const [busy, setBusy] = useState<{
    change: Change;
    shown: typeof live;
  } | null>(null);
  const shown = busy?.shown ?? live;
  // `state` is the one the failure was shown over: an answer with another state
  // retires the line, and one that says the same again doesn't.
  const [failure, setFailure] = useState<{
    text: string;
    state: FolderMenuStatus["state"] | undefined;
  } | null>(null);
  if (failure !== null && failure.state !== status?.state) setFailure(null);

  const labelId = useId();
  const groupRef = useRef<HTMLDivElement | null>(null);
  const landingProps = useAnchorLanding("folder-menus", groupRef, isFetched);

  // A press can add a line below the edge. State, so the scroll waits for the commit
  // that draws what the press came to.
  const [pressesEnded, setPressesEnded] = useState(0);
  useLayoutEffect(() => {
    if (pressesEnded > 0)
      groupRef.current?.scrollIntoView({
        block: "nearest",
        behavior: "instant",
      });
  }, [pressesEnded]);
  const showWholeRow = () => setPressesEnded((n) => n + 1);

  // An entry that can't be read may well be there, so Turn off stays within reach.
  const unread = shown.hasFailed ? "turnOff" : null;
  const next = shown.status ? CHANGE_FROM[shown.status.state] : unread;
  const retryRescue = useRetryFocusRescue(shown.hasFailed);
  const changeRescue = useRetryFocusRescue(next !== null);

  /** The cancel comes first because a read with no answer yet would be joined, and it can
   *  have seen the state from before the change. */
  async function readAgain() {
    await queryClient.cancelQueries({ queryKey: FOLDER_MENU_STATUS_KEY });
    await queryClient.invalidateQueries({ queryKey: FOLDER_MENU_STATUS_KEY });
  }

  async function press(change: Change) {
    if (busy !== null) return;
    setBusy({ change, shown: live });
    setFailure(null);
    const startedAlone = callsRunning === 0;
    changesStarted += 1;
    const order = changesStarted;
    const isLast = () => order === changesStarted;
    try {
      const result = await answerOf(CHANGES[change].run);
      if (startedAlone && isLast()) {
        // A status read that began before the write must not land over its result.
        await queryClient.cancelQueries({ queryKey: FOLDER_MENU_STATUS_KEY });
        queryClient.setQueryData<FolderMenuStatus>(
          FOLDER_MENU_STATUS_KEY,
          result,
        );
      } else await readAgain();
    } catch (e) {
      // A failed change can leave the menus either way, one that overlapped nothing too.
      await readAgain();
      // Only now, since another change can start while the read runs.
      if (isLast()) showFailure(change, e);
    } finally {
      setBusy(null);
      showWholeRow();
    }
  }

  function showFailure(change: Change, e: unknown) {
    const { failure: inRow, toastFailure } = CHANGES[change];
    const { summary } = presentError(e);
    // React clears the ref on unmount, and a line in a gone row shows nowhere.
    if (groupRef.current === null)
      toastComposedError({ title: `${toastFailure} ${summary}`, errors: [e] });
    else
      setFailure({
        text: `${inRow} ${summary}`,
        state: queryClient.getQueryData<FolderMenuStatus>(
          FOLDER_MENU_STATUS_KEY,
        )?.state,
      });
  }

  const heldReason = busy !== null ? CHANGES[busy.change].busyReason : null;

  const retry = shown.hasFailed ? (
    <span ref={retryRescue.retryRef} className="inline-flex">
      <DisabledReasonButton
        type="button"
        variant="outline"
        size="sm"
        disabled={busy !== null}
        reason={heldReason}
        onKeyDown={ignoreHeldEnter}
        onClick={() => void refetch().then(showWholeRow)}
      >
        Retry
      </DisabledReasonButton>
    </span>
  ) : null;

  return (
    <div className="border-t pt-4">
      <div
        ref={(node) => {
          groupRef.current = node;
          retryRescue.hostRef(node);
          changeRescue.hostRef(node);
        }}
        role="group"
        aria-labelledby={labelId}
        {...landingProps}
      >
        <div className="flex min-h-7 items-center justify-between gap-2">
          <span id={labelId} className="min-w-0 text-xs font-medium">
            "Open in GitDesktop" in folder menus
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {isPending && busy === null ? (
              <span className="text-[11px] text-muted-foreground">
                Checking…
              </span>
            ) : null}
            {/* Before the state's button, which keeps its place at the edge. */}
            {shown.status ? retry : null}
            {next !== null ? (
              <span ref={changeRescue.retryRef} className="inline-flex">
                <DisabledReasonButton
                  type="button"
                  variant={CHANGES[next].variant}
                  size="sm"
                  disabled={busy !== null}
                  reason={heldReason}
                  // On becomes Off under the same focus and pointer, so neither an
                  // Enter still held nor a double click's second one may undo the
                  // press before it.
                  onKeyDown={ignoreHeldEnter}
                  onClick={(e) => {
                    if (e.detail < 2) press(next);
                  }}
                >
                  {busy !== null ? (
                    <>
                      <Spinner data-icon="inline-start" />
                      {CHANGES[next].busyLabel}
                    </>
                  ) : (
                    CHANGES[next].label
                  )}
                </DisabledReasonButton>
              </span>
            ) : null}
            {shown.status ? null : retry}
          </div>
        </div>
        {/* A path in a warning or a failure can be long with nowhere to break. */}
        <div role="status" className="space-y-1.5 wrap-anywhere">
          {shown.readError !== null ? (
            <p className="text-xs text-destructive">
              Couldn't check the folder menus.{" "}
              {presentError(shown.readError).summary}
            </p>
          ) : null}
          {failure !== null ? (
            <p className="text-xs text-destructive">{failure.text}</p>
          ) : null}
          {shown.status ? (
            <StateLines
              status={shown.status}
              isCurrent={!shown.hasFailed}
              system={system}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
