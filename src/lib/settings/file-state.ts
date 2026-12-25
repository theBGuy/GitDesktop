import { create } from "zustand";
import { storeName } from "@/lib/test-mode";

/** Set from the file's loss until the user said where agents run, also over a restart. The
 *  mark in the file ends with another answer, the one for all the settings. Named like the
 *  file, so an instance with one of its own has its own mark. */
const LOST = storeName("gd-settings-lost");

function wasLost(): boolean {
  try {
    return localStorage.getItem(LOST) !== null;
  } catch {
    // A locked-down webview can throw on localStorage.
    return false;
  }
}

/** What is known of settings.json that `useSettings` can't tell: it answers with the
 *  defaults for a file that is gone, broken or locked too. */
export const useSettingsFile = create(() => ({
  /** Its values were lost: it was empty, damaged, or gone with only a kept copy left. So the
   *  defaults are nobody's choice of where agents run. */
  isLost: wasLost(),
  /** The last time a start asked, it couldn't be read. */
  isUnreadable: false,
  /** Its values were in memory at some point, or it never had any. */
  isKnown: false,
  /** The file holds the "unchecked" mark, as of the last look at it. Drives the notice only:
   *  whether settings are in doubt is asked of the settings object. */
  isUnchecked: false,
  /** Where the damaged file was kept, when it was: the "keptAt" beside the mark. */
  keptAt: null as string | null,
}));

export function setLost(isLost: boolean) {
  try {
    if (isLost) localStorage.setItem(LOST, "1");
    else localStorage.removeItem(LOST);
  } catch {
    // Then it lasts for this run only.
  }
  useSettingsFile.setState({ isLost });
}
