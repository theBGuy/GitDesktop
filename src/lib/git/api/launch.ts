import { isMoment } from "@/lib/outside-order";
import { invoke } from "@/lib/tauri/invoke";

/** An "Open with GitHub Desktop" link, checked and rebuilt by the backend. */
export type LinkRequest = {
  kind: "link";
  host: string;
  owner: string;
  name: string;
  /** Built from the three above: `https://<host>/<owner>/<name>`. */
  url: string;
  pr: number | null;
  /** Null whenever `pr` is set. */
  branch: string | null;
  /** Relative to the repository. */
  filepath: string | null;
};

/** A link the backend turned away: the setting is off, or it isn't one the app opens. */
export type LinkRefused = {
  kind: "linkRefused";
  reason: "off" | "unsupported";
};

/** Where a folder to open was named: typed as a command, or picked in the system's own
 *  menu for a folder. */
export type LaunchOrigin = "terminal" | "folderMenu";

/** What a terminal, a folder menu of the system or a link asks the app to do. `path` and
 *  `parentDir` are absolute; `source` is as typed, or an absolute path when it names
 *  something in the terminal's folder. */
export type LaunchRequest =
  | { kind: "open"; path: string; origin: LaunchOrigin }
  | { kind: "clone"; source: string; parentDir: string }
  | { kind: "invalid"; message: string }
  | LinkRequest
  | LinkRefused;

/** A request and the moment its command was typed, or its link or its folder menu's choice
 *  arrived, in milliseconds since the epoch. */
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

const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
const isTextOrNull = (v: unknown): v is string | null =>
  v === null || isText(v);
const isPrOrNull = (v: unknown): v is number | null =>
  v === null || (Number.isSafeInteger(v) && (v as number) > 0);

function asLinkRequest(raw: Record<string, unknown>): LinkRequest | null {
  const { host, owner, name, url, pr, branch, filepath } = raw;
  return isText(host) &&
    isText(owner) &&
    isText(name) &&
    isText(url) &&
    isPrOrNull(pr) &&
    isTextOrNull(branch) &&
    isTextOrNull(filepath)
    ? { kind: "link", host, owner, name, url, pr, branch, filepath }
    : null;
}

/** An unknown kind or shape reads as "nothing pending", so a kind a later
 *  backend adds never throws in the landing. */
function asLaunchRequest(raw: unknown): LaunchRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const fields = raw as Record<string, unknown>;
  const { kind, path, origin, source, parentDir, message, reason } = fields;
  switch (kind) {
    case "open":
      return typeof path === "string" &&
        (origin === "terminal" || origin === "folderMenu")
        ? { kind, path, origin }
        : null;
    case "clone":
      return typeof source === "string" && typeof parentDir === "string"
        ? { kind, source, parentDir }
        : null;
    case "invalid":
      return typeof message === "string" ? { kind, message } : null;
    case "link":
      return asLinkRequest(fields);
    case "linkRefused":
      return reason === "off" || reason === "unsupported"
        ? { kind, reason }
        : null;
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

/** What a link's path names in the checkout. `refused`: GitDesktop won't show it, and
 *  the backend gives no reason. */
export type LinkedPath = "file" | "folder" | "missing" | "refused";

/** Looks up the path a link names; `reveal` also shows it in its folder. Never opens
 *  it. */
export const linkFile = (repoPath: string, filepath: string, reveal: boolean) =>
  invoke<LinkedPath>("link_file", { repoPath, filepath, reveal });

export const terminalCommandStatus = () =>
  invoke<TerminalCommandStatus>("terminal_command_status");

/** Install the `gitdesktop` command, returning fresh status. */
export const terminalCommandInstall = () =>
  invoke<TerminalCommandStatus>("terminal_command_install");

/** Remove the `gitdesktop` command we installed, returning fresh status. */
export const terminalCommandRemove = () =>
  invoke<TerminalCommandStatus>("terminal_command_remove");

/** Whether "Open with GitHub Desktop" links open here (Settings → General). */
export interface GithubLinksStatus {
  /** `asks` (Windows only): on, and Windows asks which app to use at the next link.
   *  `taken`: on, but another app has them. `unclaimed`: on, but no app does.
   *  `unavailable`: this build can't. */
  state: "off" | "on" | "asks" | "taken" | "unclaimed" | "unavailable";
  /** `taken` only: the app that has the links now; null when it can't be named. */
  handler: string | null;
  /** `taken` and `unclaimed` only: what gets the links back. `windowsSettings` when
   *  only the user can, in Windows. */
  remedy: "claim" | "windowsSettings" | null;
  /** Persistent caveat, a finished sentence. */
  warning: string | null;
  /** One-shot success note from turning on or off; null from a status read. */
  note: string | null;
}

export const githubLinksStatus = () =>
  invoke<GithubLinksStatus>("github_links_status");

/** Turn the links on, or take them back, returning fresh status. */
export const githubLinksTurnOn = () =>
  invoke<GithubLinksStatus>("github_links_turn_on");

/** Turn the links off, returning fresh status. */
export const githubLinksTurnOff = () =>
  invoke<GithubLinksStatus>("github_links_turn_off");

/** Opens Windows' Default apps page; changes nothing by itself. */
export const githubLinksOpenWindowsSettings = () =>
  invoke<void>("github_links_open_windows_settings");
