import { useState } from "react";
import {
  launchSessionShell,
  restartSessionShell,
  setSessionShellOpen,
  stopSessionShell,
  toggleSessionShell,
  useSessionShellsStore,
} from "@/features/terminal/session-shells";
import type { AgentSession } from "./store";

/**
 * The integrated-terminal state + actions for a session, lifted out of
 * SessionView. `terminalOpen` is the dock's visibility; `launch` is what the dock
 * renders (null until launched). Both live in the session-shells store, so they
 * outlast this view. A host shell launches immediately; a container shell
 * launches from the Terminal button's port popover, so the ports are chosen
 * before the container spins up — `launchPopoverOpen` lets the hotkey open that
 * popover too (not just a click on the trigger).
 */
export function useSessionTerminal(session: AgentSession) {
  const isContainer = session.isolation === "container";
  const shell = useSessionShellsStore((s) => s.shells[session.id]);
  const terminalOpen = shell?.open ?? false;
  const launch = shell?.launch ?? null;
  const [launchPopoverOpen, setLaunchPopoverOpen] = useState(false);

  const setTerminalOpen = (open: boolean) =>
    setSessionShellOpen(session.id, open);
  // Launch (host shell, or a container shell with the popover-chosen ports) and
  // reveal the dock. `[]` ports = reconnect into an already-running container.
  const launchTerminal = (ports: string[]) => {
    launchSessionShell(session, ports);
    setLaunchPopoverOpen(false);
  };
  const restartTerminal = () => restartSessionShell(session);
  // Stops the container and ends the shell; relaunching goes back through the
  // port popover.
  const stopTerminal = () => stopSessionShell(session);
  // The button/hotkey: a container needs the port popover for its first launch;
  // once launched (or for a host shell) it just toggles the dock's visibility.
  const toggleTerminal = () => {
    if (isContainer && !useSessionShellsStore.getState().shells[session.id]) {
      setLaunchPopoverOpen((o) => !o);
    } else {
      toggleSessionShell(session);
    }
  };

  return {
    isContainer,
    terminalOpen,
    setTerminalOpen,
    launch,
    launchPopoverOpen,
    setLaunchPopoverOpen,
    launchTerminal,
    restartTerminal,
    stopTerminal,
    toggleTerminal,
  };
}
