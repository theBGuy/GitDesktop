import { isMoment } from "@/lib/outside-order";
import { invoke } from "@/lib/tauri/invoke";

/** What a launch from a terminal asks the app to do. Paths are absolute;
 *  `source` is as typed, or an absolute path when it names something in the
 *  terminal's folder. */
export type LaunchRequest =
  | { kind: "open"; path: string }
  | { kind: "clone"; source: string; parentDir: string }
  | { kind: "invalid"; message: string };

/** A request and the moment its command was typed, in milliseconds since the epoch. */
export interface PendingLaunch {
  askedAt: number;
  request: LaunchRequest;
}

/** State of the `gitdesktop` terminal command (Settings → Terminal). */
export interface TerminalCommandStatus {
  /** `packaged`: a Linux package installed it. `unavailable`: this build can't. */
  state: "absent" | "managed" | "packaged" | "unavailable";
  /** The PATH folder on Windows, the link path elsewhere; "" when unknown. */
  target: string;
  /** A new terminal looks in our command's folder; null when it couldn't tell. */
  onPath: boolean | null;
  /** A different `gitdesktop` that a new terminal finds first. */
  shadowedBy: string | null;
  /** Persistent caveat, a finished sentence. */
  warning: string | null;
  /** One-shot success note from install/remove; null from a status read. */
  note: string | null;
}

/** An unknown kind or shape reads as "nothing pending", so a kind a later
 *  backend adds never throws in the landing. */
function asLaunchRequest(raw: unknown): LaunchRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { kind, path, source, parentDir, message } = raw as Record<
    string,
    unknown
  >;
  switch (kind) {
    case "open":
      return typeof path === "string" ? { kind, path } : null;
    case "clone":
      return typeof source === "string" && typeof parentDir === "string"
        ? { kind, source, parentDir }
        : null;
    case "invalid":
      return typeof message === "string" ? { kind, message } : null;
    default:
      return null;
  }
}

function asPendingLaunch(raw: unknown): PendingLaunch | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { askedAt, request: rawRequest } = raw as Record<string, unknown>;
  const request = asLaunchRequest(rawRequest);
  return request !== null && isMoment(askedAt) ? { askedAt, request } : null;
}

/** Reads AND clears the one pending request: whoever receives it must land it,
 *  since no later call returns it again. */
export const takeLaunchRequest = () =>
  invoke<unknown>("take_launch_request").then(asPendingLaunch);

export const terminalCommandStatus = () =>
  invoke<TerminalCommandStatus>("terminal_command_status");

/** Install the `gitdesktop` command, returning fresh status. */
export const terminalCommandInstall = () =>
  invoke<TerminalCommandStatus>("terminal_command_install");

/** Remove the `gitdesktop` command we installed, returning fresh status. */
export const terminalCommandRemove = () =>
  invoke<TerminalCommandStatus>("terminal_command_remove");
