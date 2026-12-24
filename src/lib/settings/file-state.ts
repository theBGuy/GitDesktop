import { create } from "zustand";
import { storeName } from "@/lib/test-mode";

/** Set from the file's loss until the user answered it, also over a restart: by then the
 *  defaults were written over the empty file, and nothing else tells. Named like the file,
 *  so an instance with one of its own has its own mark. */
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
  /** It was there and empty, so the defaults are nobody's choice of where agents run. */
  isLost: wasLost(),
  /** The last time a start asked, it couldn't be read. */
  isUnreadable: false,
  /** Its values were in memory at some point, or it never had any. */
  isKnown: false,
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
