import { CheckIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { presentError } from "@/lib/error-summary";
import {
  type TerminalCommandStatus,
  terminalCommandInstall,
  terminalCommandRemove,
  terminalCommandStatus,
} from "@/lib/git/api";
import { useUiStore } from "@/lib/stores/ui";
import { toastComposedError } from "@/lib/toast";

const STATUS_KEY = ["terminal-command-status"];

type RowAction = "add" | "remove";

const ACTIONS: Record<
  RowAction,
  {
    label: string;
    busyLabel: string;
    busyReason: string;
    failure: string;
    variant: "outline" | "ghost";
    run: () => Promise<TerminalCommandStatus>;
  }
> = {
  add: {
    label: "Add to PATH",
    busyLabel: "Adding…",
    busyReason: "Adding gitdesktop to your PATH…",
    failure: "Couldn't add gitdesktop to your PATH.",
    variant: "outline",
    run: terminalCommandInstall,
  },
  remove: {
    label: "Remove",
    busyLabel: "Removing…",
    busyReason: "Removing gitdesktop from your PATH…",
    failure: "Couldn't remove gitdesktop from your PATH.",
    variant: "ghost",
    run: terminalCommandRemove,
  },
};

const STATE_ACTION: Record<TerminalCommandStatus["state"], RowAction | null> = {
  absent: "add",
  managed: "remove",
  packaged: null,
  unavailable: null,
};

function Muted({ children }: { children: ReactNode }) {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

/** Words to type: the whole app is monospaced, so only the text colour sets
 *  them apart from the muted sentence. */
function Typed({ children }: { children: ReactNode }) {
  return <code className="font-mono text-foreground">{children}</code>;
}

const USAGE = (
  <Muted>
    Run <Typed>gitdesktop open</Typed> in a repository's folder to open it here,
    or <Typed>gitdesktop clone</Typed> with an address to open the Clone dialog
    filled in.
  </Muted>
);

function InstalledLine({ onPath, shadowedBy, warning }: TerminalCommandStatus) {
  if (onPath !== true || shadowedBy !== null || warning !== null)
    return <Muted>The gitdesktop command is installed</Muted>;
  return (
    <p className="flex items-center gap-1.5 text-xs text-success">
      <CheckIcon className="shrink-0" />
      <span>gitdesktop is on your PATH</span>
    </p>
  );
}

/** What each state says. `current` is false once a later check failed: what this
 *  status found may no longer hold then, so only what doesn't rest on it stays. */
const STATE_COPY: Record<
  TerminalCommandStatus["state"],
  (status: TerminalCommandStatus, current: boolean) => ReactNode
> = {
  absent: () => (
    <Muted>
      Adds a command for your terminal: <Typed>gitdesktop open</Typed> opens the
      repository in the current folder, and <Typed>gitdesktop clone</Typed> with
      an address opens the Clone dialog filled in.
    </Muted>
  ),
  managed: (status, current) => (
    <>
      {USAGE}
      {current ? <InstalledLine {...status} /> : null}
    </>
  ),
  packaged: () => (
    <>
      {USAGE}
      <Muted>Comes with your Linux package</Muted>
    </>
  ),
  unavailable: ({ warning }) => (
    <Muted>{warning ?? "This build can't add the terminal command."}</Muted>
  ),
};

// Module state: an action outlives the row it was pressed in, and only the one
// started last may write its result or report a success.
let actionsStarted = 0;

/** Installs or removes the `gitdesktop` terminal command. It applies at once and
 *  never touches the settings draft, so the Save bar doesn't cover it. */
export function TerminalCommandRow() {
  const queryClient = useQueryClient();
  const {
    data: status,
    dataUpdatedAt,
    error,
    isError,
    isFetching,
    isPending,
    refetch,
  } = useQuery({
    queryKey: STATUS_KEY,
    queryFn: terminalCommandStatus,
    // A local probe: react-query's default "online" mode would park it offline.
    networkMode: "always",
  });
  // A re-read shows only over the answers the user may have just fixed (their
  // PATH, or another gitdesktop on it): asking the shell again takes a moment.
  const checking =
    isPending ||
    (isFetching &&
      (status?.state === "managed" || status?.state === "packaged") &&
      (status.onPath === false || status.shadowedBy !== null));
  const [busy, setBusy] = useState<RowAction | null>(null);
  // `at` is the age of the status the failure was shown over: a newer status
  // retires the line.
  const [failure, setFailure] = useState<{ text: string; at: number } | null>(
    null,
  );
  if (failure !== null && dataUpdatedAt > failure.at) setFailure(null);

  const labelId = useId();
  const groupRef = useRef<HTMLDivElement | null>(null);
  const landingFrame = useRef<number | null>(null);
  const settingsAnchor = useUiStore((s) => s.settingsAnchor);
  const clearSettingsAnchor = useUiStore((s) => s.clearSettingsAnchor);

  // A deep link lands here once: a frame after the scroll (a closing palette's
  // focus return would steal an earlier focus) the group takes focus, never the
  // button, so a held Enter presses nothing. No cleanup is returned here: clearing
  // the anchor re-runs this effect, which would cancel the frame.
  useLayoutEffect(() => {
    if (settingsAnchor !== "terminal-command") return;
    groupRef.current?.scrollIntoView({ block: "start", behavior: "instant" });
    clearSettingsAnchor();
    if (landingFrame.current !== null)
      cancelAnimationFrame(landingFrame.current);
    landingFrame.current = requestAnimationFrame(() => {
      landingFrame.current = null;
      const group = groupRef.current;
      if (!group) return;
      // A script focus after a mouse click wouldn't match :focus-visible, so
      // the landing draws its own ring until focus moves off the group.
      group.setAttribute("data-anchor-landed", "");
      group.focus({ preventScroll: true });
    });
  }, [settingsAnchor, clearSettingsAnchor]);
  useEffect(
    () => () => {
      if (landingFrame.current !== null)
        cancelAnimationFrame(landingFrame.current);
    },
    [],
  );

  // A running action keeps its own label, whatever a re-read says meanwhile.
  const action = busy ?? (status ? STATE_ACTION[status.state] : null);
  const retryRescue = useRetryFocusRescue(isError);
  const actionRescue = useRetryFocusRescue(action !== null);

  async function run(next: RowAction) {
    if (busy !== null) return;
    setBusy(next);
    setFailure(null);
    actionsStarted += 1;
    const order = actionsStarted;
    try {
      const { note, ...result } = await ACTIONS[next].run();
      if (order === actionsStarted) {
        // A status read that began before the write must not land over its result.
        await queryClient.cancelQueries({ queryKey: STATUS_KEY });
        queryClient.setQueryData<TerminalCommandStatus>(STATUS_KEY, {
          ...result,
          note: null,
        });
        if (note) toast.success(note);
      }
    } catch (e) {
      const text = `${ACTIONS[next].failure} ${presentError(e).summary}`;
      // React clears the ref on unmount, and a line in a gone row shows nowhere.
      if (groupRef.current === null)
        toastComposedError({ title: text, errors: [e] });
      else {
        // A status read that began before the action would retire the line.
        await queryClient.cancelQueries({ queryKey: STATUS_KEY });
        setFailure({
          text,
          at: queryClient.getQueryState(STATUS_KEY)?.dataUpdatedAt ?? 0,
        });
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="border-t pt-4">
      <div
        ref={(node) => {
          groupRef.current = node;
          retryRescue.hostRef(node);
          actionRescue.hostRef(node);
        }}
        role="group"
        aria-labelledby={labelId}
        tabIndex={-1}
        onBlur={(e) => {
          // A window deactivation blurs the group but leaves it the active element.
          if (
            e.target === e.currentTarget &&
            document.activeElement !== e.currentTarget
          )
            e.currentTarget.removeAttribute("data-anchor-landed");
        }}
        className="scroll-mt-6 space-y-1.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background data-anchor-landed:ring-2 data-anchor-landed:ring-ring data-anchor-landed:ring-offset-4 data-anchor-landed:ring-offset-background"
      >
        <div className="flex items-center justify-between gap-2">
          <span id={labelId} className="text-xs font-medium">
            Terminal command
          </span>
          <div className="flex items-center gap-2">
            {checking ? (
              <span className="text-[11px] text-muted-foreground">
                Checking…
              </span>
            ) : null}
            {isError ? (
              <Button
                ref={retryRescue.retryRef}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => refetch()}
              >
                Retry
              </Button>
            ) : null}
            {action !== null ? (
              <span ref={actionRescue.retryRef} className="inline-flex">
                <DisabledReasonButton
                  type="button"
                  variant={ACTIONS[action].variant}
                  size="sm"
                  disabled={busy !== null}
                  reason={busy !== null ? ACTIONS[busy].busyReason : null}
                  // Add becomes Remove under the same focus, so an Enter still
                  // held from the first press must not start the second.
                  onKeyDown={ignoreHeldEnter}
                  onClick={() => run(action)}
                >
                  {busy !== null ? (
                    <>
                      <Spinner data-icon="inline-start" />
                      {ACTIONS[busy].busyLabel}
                    </>
                  ) : (
                    ACTIONS[action].label
                  )}
                </DisabledReasonButton>
              </span>
            ) : null}
          </div>
        </div>
        {/* A warning or a failure can hold a path with nowhere to break. */}
        <div role="status" className="space-y-1.5 wrap-anywhere">
          {isError ? (
            <p className="text-xs text-destructive">
              Couldn't check the terminal command. {presentError(error).summary}
            </p>
          ) : null}
          {failure !== null ? (
            <p className="text-xs text-destructive">{failure.text}</p>
          ) : null}
          {status ? (
            <>
              {STATE_COPY[status.state](status, !isError)}
              {!isError && status.shadowedBy !== null ? (
                <div className="space-y-1 text-xs text-warning">
                  <p className="flex items-center gap-1">
                    <WarningCircleIcon className="size-3.5 shrink-0" />
                    <span>A new terminal runs a different gitdesktop:</span>
                  </p>
                  <PathText path={status.shadowedBy} className="font-mono" />
                </div>
              ) : null}
              {!isError &&
              status.warning !== null &&
              status.state !== "unavailable" ? (
                <p className="flex items-start gap-1 text-xs text-warning">
                  {/* mt-px centres it on the first line; the text may wrap. */}
                  <WarningCircleIcon className="mt-px size-3.5 shrink-0" />
                  <span className="min-w-0">{status.warning}</span>
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
