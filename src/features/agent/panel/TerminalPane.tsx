import { Popover } from "@base-ui/react/popover";
import {
  ArrowClockwiseIcon,
  CaretDownIcon,
  StopIcon,
  TerminalWindowIcon,
} from "@phosphor-icons/react";
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { InfoNote } from "@/components/info-note";
import { usePanelPortalContainer } from "@/components/panel-portal";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import { type AgentState, useAgentStore } from "@/features/agent/store";
import { checkFolder } from "@/features/agent/store/folders";
import { cutOffOf } from "@/features/agent/store/groups";
import { isSideChat } from "@/features/agent/store/side";
import { cutOffText } from "@/features/agent/words/status";
import { LazyTerminal } from "@/features/terminal/LazyTerminal";
import {
  consumeShellFocusRequest,
  launchSessionShell,
  restartSessionShell,
  shellPtyId,
  stopSessionShell,
  useSessionShellsStore,
} from "@/features/terminal/session-shells";
import {
  cancelTerminalFocus,
  requestTerminalFocus,
} from "@/features/terminal/sessions";
import { openContainerShell } from "@/lib/ai/sandbox";
import { toastError } from "@/lib/toast";
import { ContainerLaunchPanel } from "./ContainerLaunchPanel";
import { useFolderGone } from "./use-changes";

const FOLDER_GONE =
  "This session's folder is gone, so no terminal can start in it.";
/** In a side chat, which has none of the choices that end this. */
const PARENT_PARTLY =
  "The folder of the session this chat belongs to is only partly there.";
const FOLDER_KEPT =
  "Keeping this session removed its folder. Resume it to use a terminal here.";

interface ShellHome {
  /** The record as `session-shells.ts` keys it. */
  shell: {
    id: string;
    worktreePath: string;
    isolation: "container" | "worktree";
  };
  kept: boolean;
  /** Why nothing may start in what is left of its folder; null = it is whole. */
  cutOff: string | null;
  /** Its folder is a worktree, which can go missing. */
  ownFolder: boolean;
  where: string;
}

/** The session whose shell this one uses: a side chat shares its parent's folder, so both
 *  show one shell. */
function homeOf(
  { summaries, busy }: Pick<AgentState, "summaries" | "busy">,
  sessionId: string,
): ShellHome | null {
  const own = summaries[sessionId];
  if (!own) return null;
  const side = isSideChat(own)
    ? own.links.find((link) => link.type === "sideOf")
    : undefined;
  const parent =
    side?.type === "sideOf" ? summaries[side.sessionId] : undefined;
  const home = parent ?? own;
  const { id, workspace, repoPath, isolation, kept } = home;
  const cutOff = cutOffOf(home, busy[id]);
  const container = isolation === "container";
  const ownFolder = workspace.mode === "worktree";
  let where = ownFolder ? "worktree" : "your checkout";
  if (container) where = "container";
  return {
    shell: {
      id,
      worktreePath: workspace.path || repoPath,
      isolation: container ? "container" : "worktree",
    },
    kept,
    cutOff: cutOff && (parent ? PARENT_PARTLY : cutOffText(cutOff, home)),
    ownFolder,
    where,
  };
}

/** Starts something in the session's folder, unless a worktree's is missing or only partly
 *  there: a shell in a folder that isn't there only fails later, with less to say, and one
 *  in a folder that is taken away holds it. The pane then says so. */
function startInFolder(sessionId: string, start: (home: ShellHome) => void) {
  const homeNow = () => homeOf(useAgentStore.getState(), sessionId);
  const home = homeNow();
  if (!home || home.kept) return;
  if (!home.ownFolder) {
    start(home);
    return;
  }
  const { worktreePath } = home.shell;
  // A check that can't answer stops nothing: the shell says what is wrong itself.
  void checkFolder(worktreePath)
    .catch(() => true)
    .then((there) => {
      const now = homeNow();
      if (!there || now?.shell.worktreePath !== worktreePath) return;
      if (!now.kept && now.cutOff === null) start(now);
    });
}

/** The gesture that shows a session's terminal: starts its shell when there is none, and
 *  asks for its focus. Showing the pane alone starts nothing. */
export function openTerminal(sessionId: string): void {
  const home = homeOf(useAgentStore.getState(), sessionId);
  if (!home) return;
  const { shell } = home;
  const running = useSessionShellsStore.getState().shells[shell.id];
  if (running) {
    requestTerminalFocus(shellPtyId(shell.id, running.launch.token));
    return;
  }
  // A container's ports are chosen before it starts.
  if (shell.isolation !== "container") launch(sessionId, []);
}

const launch = (sessionId: string, ports: string[]) =>
  startInFolder(sessionId, ({ shell }) => launchSessionShell(shell, ports));

function Said({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 text-center text-xs text-muted-foreground">
      <div className="m-auto flex w-full max-w-sm flex-col items-center gap-3">
        <TerminalWindowIcon aria-hidden className="size-8" />
        {children}
      </div>
    </div>
  );
}

export function TerminalPane({ sessionId }: { sessionId: string }) {
  const summaries = useAgentStore((s) => s.summaries);
  const busy = useAgentStore((s) => s.busy);
  const home = homeOf({ summaries, busy }, sessionId);
  const record = useSessionShellsStore((s) =>
    home ? s.shells[home.shell.id] : undefined,
  );
  const gone = useFolderGone(
    home?.shell.worktreePath ?? "",
    home !== null && home.ownFolder && !home.kept,
  );
  const pane = useRef<HTMLDivElement>(null);
  const id = home?.shell.id ?? "";
  const token = record?.launch.token;
  const ptyId = token === undefined ? null : shellPtyId(id, token);

  // Only a gesture marks a shell for focus, so a mount finds nothing to take.
  useLayoutEffect(() => {
    if (ptyId !== null && consumeShellFocusRequest(id))
      requestTerminalFocus(ptyId);
  }, [id, ptyId]);
  useEffect(
    () => () => {
      if (ptyId !== null) cancelTerminalFocus(ptyId);
    },
    [ptyId],
  );
  // Stop takes the header it was pressed in along.
  const stopped = useRef(false);
  useLayoutEffect(() => {
    if (record || !stopped.current) return;
    stopped.current = false;
    landFocus(pane.current?.querySelector("button, input") ?? pane.current);
  });
  if (!home) return null;
  const { shell } = home;
  const off = home.cutOff ?? (gone ? FOLDER_GONE : null);

  let empty: ReactNode;
  if (home.kept) empty = <p>{FOLDER_KEPT}</p>;
  else if (off !== null) empty = <p>{off}</p>;
  else if (shell.isolation === "container")
    empty = (
      <div className="w-full text-left text-foreground">
        <ContainerLaunchPanel
          worktreePath={shell.worktreePath}
          onStart={(ports) => launch(sessionId, ports)}
          onReconnect={() => launch(sessionId, [])}
          // The terminal in the app needs a release build on Windows.
          onOpenExternal={
            import.meta.env.DEV
              ? (ports) => {
                  openContainerShell(shell.worktreePath, ports).catch(
                    toastError,
                  );
                }
              : undefined
          }
        />
      </div>
    );
  else
    empty = (
      <>
        <p>Start a terminal in this session's folder.</p>
        <PathText
          path={shell.worktreePath}
          className="max-w-full font-mono text-[11px]"
        />
        <Button type="button" size="sm" onClick={() => launch(sessionId, [])}>
          Start
        </Button>
      </>
    );
  return (
    <div
      ref={pane}
      role="group"
      aria-label="Terminal"
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      {record && ptyId !== null ? (
        <>
          <div className="flex h-7 shrink-0 items-center gap-1.5 border-b px-2 text-[11px]">
            <span className="shrink-0 font-medium">Terminal</span>
            <span className="shrink-0 text-muted-foreground">
              · {home.where}
            </span>
            <Ports key={ptyId} ports={record.launch.ports} />
            <span className="flex-1" />
            <DisabledReasonButton
              type="button"
              size="xs"
              variant="ghost"
              title="Restart the shell"
              disabled={off !== null}
              reason={off}
              onClick={() =>
                startInFolder(sessionId, (now) =>
                  restartSessionShell(now.shell),
                )
              }
            >
              <ArrowClockwiseIcon aria-hidden />
              Restart
            </DisabledReasonButton>
            {shell.isolation === "container" ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                title="Stop the container"
                onClick={() => {
                  stopped.current = true;
                  stopSessionShell(shell);
                }}
              >
                <StopIcon aria-hidden />
                Stop
              </Button>
            ) : null}
          </div>
          {off !== null ? (
            <InfoNote className="shrink-0">{off}</InfoNote>
          ) : null}
          <LazyTerminal
            key={ptyId}
            sessionId={ptyId}
            loadingName="the terminal"
            className="min-h-0 flex-1 px-1 pt-1 pb-1"
          />
        </>
      ) : (
        <Said>{empty}</Said>
      )}
    </div>
  );
}

/** The ports a container's shell asked for: in the row while it has room, else behind a
 *  button. */
function Ports({ ports }: { ports: string[] }) {
  const container = usePanelPortalContainer();
  if (ports.length === 0) return null;
  const list = [...new Set(ports)];
  return (
    <>
      <span className="hidden min-w-0 truncate font-mono text-muted-foreground @min-[28rem]/panel:inline">
        {list.join(" ")}
      </span>
      <Popover.Root>
        <Popover.Trigger
          render={<Button type="button" size="xs" variant="ghost" />}
          className="text-muted-foreground @min-[28rem]/panel:hidden"
        >
          Ports
          <CaretDownIcon aria-hidden />
        </Popover.Trigger>
        <Popover.Portal container={container}>
          <Popover.Positioner
            align="start"
            sideOffset={4}
            className="isolate z-50"
          >
            <Popover.Popup className="relative max-h-(--available-height) overflow-y-auto bg-popover p-2 text-xs text-popover-foreground shadow-md ring-1 ring-foreground/10">
              <Popover.Title className="mb-1 text-[11px] font-medium">
                Requested ports
              </Popover.Title>
              <ul className="font-mono">
                {list.map((port) => (
                  <li key={port}>{port}</li>
                ))}
              </ul>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </>
  );
}
