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
import { Spinner } from "@/components/ui/spinner";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { presentError } from "@/lib/error-summary";
import {
  type GithubLinksStatus,
  githubLinksOpenWindowsSettings,
  githubLinksStatus,
  githubLinksTurnOff,
  githubLinksTurnOn,
} from "@/lib/git/api";
import { isWindows, platform } from "@/lib/hotkeys/binding";
import { useUiStore } from "@/lib/stores/ui";
import { toastComposedError } from "@/lib/toast";
import { cn } from "@/lib/utils";

export const GITHUB_LINKS_STATUS_KEY = ["github-links-status"] as const;

/** Presses that change who has the links; each answers with a fresh status. */
type LinkChange = "turnOn" | "turnOff" | "reclaim";
type RowAction = LinkChange | "openWindowsSettings";

const ACTIONS = {
  turnOn: {
    label: "Turn on",
    busyLabel: "Turning on…",
    busyReason: "Turning on these links…",
    failure: "Couldn't turn on these links.",
    variant: "outline",
    run: githubLinksTurnOn,
  },
  turnOff: {
    label: "Turn off",
    busyLabel: "Turning off…",
    busyReason: "Turning off these links…",
    failure: "Couldn't turn off these links.",
    variant: "ghost",
    run: githubLinksTurnOff,
  },
  reclaim: {
    label: "Use GitDesktop again",
    busyLabel: "Switching…",
    busyReason: "Switching these links to GitDesktop…",
    failure: "Couldn't switch these links to GitDesktop.",
    variant: "outline",
    run: githubLinksTurnOn,
  },
  openWindowsSettings: {
    label: "Open Windows Settings",
    busyLabel: "Opening…",
    busyReason: "Opening Windows Settings…",
    failure: "Couldn't open Windows Settings.",
    variant: "outline",
    run: githubLinksOpenWindowsSettings,
  },
} satisfies Record<
  RowAction,
  {
    label: string;
    busyLabel: string;
    busyReason: string;
    failure: string;
    variant: "outline" | "ghost";
    run: () => Promise<unknown>;
  }
>;

const FIRST_ACTION: Record<
  GithubLinksStatus["state"],
  "turnOn" | "turnOff" | null
> = {
  off: "turnOn",
  on: "turnOff",
  asks: "turnOff",
  taken: "turnOff",
  unclaimed: "turnOff",
  unavailable: null,
};

const REMEDY_ACTION: Record<
  NonNullable<GithubLinksStatus["remedy"]>,
  RowAction
> = {
  claim: "reclaim",
  windowsSettings: "openWindowsSettings",
};

/** The backend's name for the one app known to take the links back by itself. */
const GITHUB_DESKTOP = "GitHub Desktop";

function takenLine({ handler, remedy }: GithubLinksStatus): string {
  const name = handler?.trim() || null;
  const line = `These links open in ${name ?? "another app"} now.`;
  if (remedy === "windowsSettings")
    return `${line} To change that, choose GitDesktop for X-GITHUB-CLIENT in Windows Settings, under Default apps by protocol (on Windows 11, by link type).`;
  // On Windows its start doesn't take them while ours are registered, as they are here.
  if (remedy === "claim" && name === GITHUB_DESKTOP && !isWindows)
    return `${line} It takes them back each time it starts.`;
  return line;
}

function Muted({ children }: { children: ReactNode }) {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

function WarningLine({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-1 text-xs text-warning">
      {/* mt-px centres it on the first line; the text may wrap. */}
      <WarningCircleIcon className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

/** On Linux, github.com shows the button on pull requests only, under another name. */
function About() {
  return (
    <Muted>
      {platform === "linux"
        ? 'Opens a pull request in GitDesktop when you press "Checkout with GitHub Desktop" on github.com.'
        : 'Opens the repository in GitDesktop when you press "Open with GitHub Desktop" on github.com.'}{" "}
      GitHub may offer a download instead if you're signed out there or have
      never used GitHub Desktop.
    </Muted>
  );
}

function Use() {
  return (
    <Muted>
      {platform === "linux"
        ? 'Press "Checkout with GitHub Desktop" on a pull request on github.com to open it here.'
        : 'Press "Open with GitHub Desktop" on github.com to open the repository here.'}{" "}
      GitDesktop asks before it clones or switches branches.
    </Muted>
  );
}

/** What each state says. `current` is false once a later read failed: who has the
 *  links may have changed since, so only what doesn't rest on that stays. */
const STATE_COPY: Record<
  GithubLinksStatus["state"],
  (status: GithubLinksStatus, current: boolean) => ReactNode
> = {
  off: () => <About />,
  on: (_, current) => (
    <>
      <Use />
      {current ? (
        <p className="flex items-center gap-1.5 text-xs text-success">
          <CheckIcon className="shrink-0" />
          <span>These links open in GitDesktop</span>
        </p>
      ) : null}
    </>
  ),
  asks: (_, current) => (
    <>
      <Use />
      {current ? (
        <WarningLine>
          Windows will ask which app to use the next time you open one of these
          links. Choose GitDesktop, and tell Windows to always use it.
        </WarningLine>
      ) : null}
    </>
  ),
  taken: (status, current) => (
    <>
      <Use />
      {current ? <WarningLine>{takenLine(status)}</WarningLine> : null}
    </>
  ),
  unclaimed: (_, current) => (
    <>
      <Use />
      {current ? (
        <WarningLine>No app opens these links now.</WarningLine>
      ) : null}
    </>
  ),
  unavailable: ({ warning }) => (
    <Muted>{warning ?? "This build can't open these links."}</Muted>
  ),
};

const failureText = (action: RowAction, e: unknown) =>
  `${ACTIONS[action].failure} ${presentError(e).summary}`;

// Module state: a change outlives the row it was pressed in, and only the one
// started last may write its result or report a success.
let changesStarted = 0;

/** Turns "Open with GitHub Desktop" links on and off. It applies at once and never
 *  touches the settings draft, so the Save bar doesn't cover it. Only a press turns
 *  them on: another app that took them keeps them until the user says otherwise. */
export function GitHubLinksRow() {
  const queryClient = useQueryClient();
  const {
    data: status,
    dataUpdatedAt,
    error,
    isError,
    isFetched,
    isPending,
    refetch,
  } = useQuery({
    queryKey: GITHUB_LINKS_STATUS_KEY,
    queryFn: githubLinksStatus,
    // A local probe: react-query's default "online" mode would park it offline.
    networkMode: "always",
  });
  // react-query drops the error when a read that never had an answer starts again,
  // which every window focus does. The row keeps it until that read ends, so its
  // line and buttons hold still.
  const [lastError, setLastError] = useState(error);
  if (error !== null && error !== lastError) setLastError(error);
  const isUnread = status === undefined && isFetched;
  const live = {
    status,
    hasFailed: isError || isUnread,
    readError: error ?? (isUnread ? lastError : null),
  };
  // `shown` is what the row said at the press. It stays until the action ends: a
  // read in the middle of a change can see a state that never settles.
  const [busy, setBusy] = useState<{
    action: RowAction;
    shown: typeof live;
  } | null>(null);
  const shown = busy?.shown ?? live;
  // `state` is the one the failure was shown over: an answer with another state
  // retires the line, and one that says the same again doesn't.
  const [failure, setFailure] = useState<{
    text: string;
    state: GithubLinksStatus["state"] | undefined;
  } | null>(null);
  if (failure !== null && failure.state !== status?.state) setFailure(null);
  // What turning off came to. It can name who has the links since, so it belongs to its
  // press: the next answer read after that retires it, even one that says the same.
  const [note, setNote] = useState<{
    text: string;
    answeredAt: number | undefined;
  } | null>(null);
  if (note !== null && note.answeredAt !== dataUpdatedAt) setNote(null);

  const labelId = useId();
  const groupRef = useRef<HTMLDivElement | null>(null);
  const landingFrame = useRef<number | null>(null);
  const settingsAnchor = useUiStore((s) => s.settingsAnchor);
  const clearSettingsAnchor = useUiStore((s) => s.clearSettingsAnchor);

  // A deep link lands here once: a frame after the scroll (a closing palette's
  // focus return would steal an earlier focus) the group takes focus, never a
  // button, so a held Enter presses nothing. No cleanup is returned here: clearing
  // the anchor re-runs this effect, which would cancel the frame.
  useLayoutEffect(() => {
    if (settingsAnchor !== "github-links") return;
    groupRef.current?.scrollIntoView({ block: "start", behavior: "instant" });
    clearSettingsAnchor();
    if (landingFrame.current !== null)
      cancelAnimationFrame(landingFrame.current);
    landingFrame.current = requestAnimationFrame(() => {
      landingFrame.current = null;
      const group = groupRef.current;
      if (!group) return;
      // The saved settings fill in after the first paint and resize what is above.
      group.scrollIntoView({ block: "start", behavior: "instant" });
      group.focus({ preventScroll: true });
      // Leaving a notice's button, sonner's toaster puts focus back on what had it before
      // the notice, inside the call above. It does that once, so a second call stands.
      if (document.activeElement !== group)
        group.focus({ preventScroll: true });
      // A script focus after a mouse click wouldn't match :focus-visible, so
      // the landing draws its own ring until focus moves off the group.
      if (document.activeElement === group)
        group.setAttribute("data-anchor-landed", "");
    });
  }, [settingsAnchor, clearSettingsAnchor]);
  useEffect(
    () => () => {
      if (landingFrame.current !== null)
        cancelAnimationFrame(landingFrame.current);
    },
    [],
  );
  // The panel ends with this row, so the lines the first answer adds would sit
  // below the edge. Once focus moved off, the view is the user's.
  useLayoutEffect(() => {
    const group = groupRef.current;
    if (isFetched && group?.hasAttribute("data-anchor-landed"))
      group.scrollIntoView({ block: "start", behavior: "instant" });
  }, [isFetched]);

  // A press can add a line, which in the panel's last row would sit below the edge. State,
  // so the scroll waits for the commit that draws what the press came to.
  const [pressesEnded, setPressesEnded] = useState(0);
  useLayoutEffect(() => {
    if (pressesEnded > 0)
      groupRef.current?.scrollIntoView({
        block: "nearest",
        behavior: "instant",
      });
  }, [pressesEnded]);
  const showWholeRow = () => setPressesEnded((n) => n + 1);

  // Links that can't be read may well be on, so Turn off stays within reach.
  const unread = shown.hasFailed ? "turnOff" : null;
  const first = shown.status ? FIRST_ACTION[shown.status.state] : unread;
  const remedy = shown.status?.remedy ?? null;
  const second = remedy !== null ? REMEDY_ACTION[remedy] : null;
  const retryRescue = useRetryFocusRescue(shown.hasFailed);
  const firstRescue = useRetryFocusRescue(first !== null);
  const secondRescue = useRetryFocusRescue(second !== null);

  async function change(next: LinkChange) {
    if (busy !== null) return;
    setBusy({ action: next, shown: live });
    setFailure(null);
    setNote(null);
    changesStarted += 1;
    const order = changesStarted;
    try {
      const { note: text, ...result } = await ACTIONS[next].run();
      if (order === changesStarted) {
        // A status read that began before the write must not land over its result.
        await queryClient.cancelQueries({ queryKey: GITHUB_LINKS_STATUS_KEY });
        queryClient.setQueryData<GithubLinksStatus>(GITHUB_LINKS_STATUS_KEY, {
          ...result,
          note: null,
        });
        if (text) showNote(text, result.state);
      }
    } catch (e) {
      // A failed change can leave the links either way, so the row asks again. The
      // cancel comes first because a read with no answer yet would be joined.
      await queryClient.cancelQueries({ queryKey: GITHUB_LINKS_STATUS_KEY });
      await queryClient.invalidateQueries({
        queryKey: GITHUB_LINKS_STATUS_KEY,
      });
      showFailure(next, e);
    } finally {
      setBusy(null);
      showWholeRow();
    }
  }

  // It changes nothing here, so it stays out of `changesStarted`: counting it would
  // drop the result of a change still running from before the row was reopened.
  async function openWindowsSettings() {
    if (busy !== null) return;
    setBusy({ action: "openWindowsSettings", shown: live });
    setFailure(null);
    setNote(null);
    try {
      await ACTIONS.openWindowsSettings.run();
    } catch (e) {
      showFailure("openWindowsSettings", e);
    } finally {
      setBusy(null);
      showWholeRow();
    }
  }

  /** In the row, where a toast would cover the button just pressed. */
  function showNote(text: string, state: GithubLinksStatus["state"]) {
    if (groupRef.current === null) toast.success(text);
    // The line with the check mark says it already.
    else if (state !== "on")
      setNote({
        text,
        answeredAt: queryClient.getQueryState(GITHUB_LINKS_STATUS_KEY)
          ?.dataUpdatedAt,
      });
  }

  function showFailure(action: RowAction, e: unknown) {
    const text = failureText(action, e);
    // React clears the ref on unmount, and a line in a gone row shows nowhere.
    if (groupRef.current === null)
      toastComposedError({ title: text, errors: [e] });
    else
      setFailure({
        text,
        state: queryClient.getQueryData<GithubLinksStatus>(
          GITHUB_LINKS_STATUS_KEY,
        )?.state,
      });
  }

  const press = (action: RowAction) =>
    action === "openWindowsSettings" ? openWindowsSettings() : change(action);

  const heldReason = busy !== null ? ACTIONS[busy.action].busyReason : null;
  const labelOf = (action: RowAction) =>
    busy?.action === action ? (
      <>
        <Spinner data-icon="inline-start" />
        {ACTIONS[action].busyLabel}
      </>
    ) : (
      ACTIONS[action].label
    );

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

  // Three buttons leave the label too little of a narrow panel, so they go under it there.
  const isCrowded = retry !== null && second !== null;

  return (
    <div className="border-t pt-4">
      <div
        ref={(node) => {
          groupRef.current = node;
          retryRescue.hostRef(node);
          firstRescue.hostRef(node);
          secondRescue.hostRef(node);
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
        className="scroll-my-6 space-y-1.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background data-anchor-landed:ring-2 data-anchor-landed:ring-ring data-anchor-landed:ring-offset-4 data-anchor-landed:ring-offset-background"
      >
        <div
          className={cn(
            "flex min-h-7 items-center justify-between gap-2",
            isCrowded && "flex-wrap",
          )}
        >
          <span
            id={labelId}
            className={cn(
              "text-xs font-medium",
              isCrowded ? "min-w-48 flex-1" : "min-w-0",
            )}
          >
            "Open with GitHub Desktop" links
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {isPending && busy === null ? (
              <span className="text-[11px] text-muted-foreground">
                Checking…
              </span>
            ) : null}
            {shown.status ? retry : null}
            {first !== null ? (
              <span ref={firstRescue.retryRef} className="inline-flex">
                <DisabledReasonButton
                  type="button"
                  variant={ACTIONS[first].variant}
                  size="sm"
                  disabled={busy !== null}
                  reason={heldReason}
                  // On becomes Off under the same focus and pointer, so neither an
                  // Enter still held nor a double click's second one may undo the
                  // press before it.
                  onKeyDown={ignoreHeldEnter}
                  onClick={(e) => {
                    if (e.detail < 2) press(first);
                  }}
                >
                  {labelOf(first)}
                </DisabledReasonButton>
              </span>
            ) : null}
            {second !== null ? (
              <span ref={secondRescue.retryRef} className="inline-flex">
                <DisabledReasonButton
                  type="button"
                  variant={ACTIONS[second].variant}
                  size="sm"
                  disabled={busy !== null}
                  reason={heldReason}
                  onKeyDown={ignoreHeldEnter}
                  onClick={() => press(second)}
                >
                  {labelOf(second)}
                </DisabledReasonButton>
              </span>
            ) : null}
            {shown.status ? null : retry}
          </div>
        </div>
        {/* An app's name or a failure can be long with nowhere to break. */}
        <div role="status" className="space-y-1.5 wrap-anywhere">
          {shown.readError !== null ? (
            <p className="text-xs text-destructive">
              Couldn't check these links.{" "}
              {presentError(shown.readError).summary}
            </p>
          ) : null}
          {failure !== null ? (
            <p className="text-xs text-destructive">{failure.text}</p>
          ) : null}
          {note !== null ? <p className="text-xs">{note.text}</p> : null}
          {shown.status ? (
            <>
              {STATE_COPY[shown.status.state](shown.status, !shown.hasFailed)}
              {!shown.hasFailed &&
              shown.status.warning !== null &&
              shown.status.state !== "unavailable" ? (
                <WarningLine>{shown.status.warning}</WarningLine>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
