import type { AppSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { stampUnchecked, standIn } from "@/lib/settings/stand-in";
import {
  SETTINGS_DOUBT_COPY,
  type SettingsDoubt,
  settingsDoubt,
} from "@/lib/settings/trust";

/** Settings in `doubt` (none for null) that hold `over`. */
export function settingsIn(
  doubt: SettingsDoubt | null,
  over: Partial<AppSettings> = {},
): AppSettings {
  const settings =
    doubt === "unreadable"
      ? Object.assign(standIn(), over)
      : stampUnchecked(
          { ...structuredClone(DEFAULT_SETTINGS), ...over },
          doubt === "unchecked",
        );
  if (settingsDoubt(settings) !== doubt) throw new Error(`not ${doubt}`);
  return settings;
}

export const DOUBTS: SettingsDoubt[] = ["unreadable", "unchecked"];

/** What a refusal's toast says. */
export const sentence = (doubt: SettingsDoubt) => SETTINGS_DOUBT_COPY[doubt];
