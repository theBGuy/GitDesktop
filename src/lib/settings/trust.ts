import type { AppSettings } from "./api";
import { isStandIn, isUncheckedSettings } from "./stand-in";

/** Why settings may not be the user's: "unreadable" stands in for a file that couldn't be
 *  read and heals by itself, "unchecked" are the defaults after a loss, until the user has
 *  answered. */
export type SettingsDoubt = "unreadable" | "unchecked";

/** What an AI run that was refused in doubt says. */
export const SETTINGS_DOUBT_COPY: Record<SettingsDoubt, string> = {
  unreadable:
    "GitDesktop couldn't read settings.json, so it doesn't know which AI provider to use or which files to keep from it. Nothing was sent. Try again.",
  unchecked:
    "Your settings were reset, so GitDesktop doesn't know which AI provider to use or which files to keep from it. Nothing was sent. Check your settings first.",
};

/** From the object alone, never from the page's `isUnchecked`: the mark can be gone while
 *  the object in hand still holds the defaults. Settings not loaded yet give null, so a
 *  caller handles those itself. */
export function settingsDoubt(
  settings: AppSettings | null | undefined,
): SettingsDoubt | null {
  if (isStandIn(settings)) return "unreadable";
  return isUncheckedSettings(settings) ? "unchecked" : null;
}

/** `message` is the sentence. */
export class SettingsDoubtError extends Error {
  readonly doubt: SettingsDoubt;

  constructor(doubt: SettingsDoubt) {
    super(SETTINGS_DOUBT_COPY[doubt]);
    this.name = "SettingsDoubtError";
    this.doubt = doubt;
  }
}

/** Throws a SettingsDoubtError while `settings` is in doubt. An AI request asks it of the
 *  object its provider came from, before a key is read. */
export function refuseInDoubt(settings: AppSettings): void {
  const doubt = settingsDoubt(settings);
  if (doubt) throw new SettingsDoubtError(doubt);
}
