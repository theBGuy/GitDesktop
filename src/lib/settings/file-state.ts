import { create } from "zustand";
import { storeName } from "@/lib/test-mode";

/** Whether the user still has to say where agents run after a loss, also over a restart: "1" =
 *  yes, "0" = answered while the file still has its mark, none = nobody noted a loss, or it
 *  was answered and the mark is gone. Named like the file, so an instance with one of its own
 *  has its own record. */
const LOST = storeName("gd-settings-lost");

function record(): string | null {
  try {
    return localStorage.getItem(LOST);
  } catch {
    // A locked-down webview can throw on localStorage. No record asks again.
    return null;
  }
}

/** The mark in the file is one the user already answered for. */
export const isLossAnswered = () => record() === "0";

/** What is known of settings.json that `useSettings` can't tell: it answers with the
 *  defaults for a file that is gone, broken or locked too. */
export const useSettingsFile = create(() => ({
  /** Its values were lost: it was empty, damaged, or gone with only a kept copy left. So the
   *  defaults are nobody's choice of where agents run. */
  isLost: record() === "1",
  /** The last time a start asked, it couldn't be read. */
  isUnreadable: false,
  /** Its values were in memory at some point, or it never had any. */
  isKnown: false,
  /** The file holds the "unchecked" mark, as of the last look at it. For the notice, a
   *  Settings save that may answer it, and `loadSettings`, which looks at the file again while
   *  it is true: whether settings are in doubt is asked of the settings object. */
  isUnchecked: false,
  /** Where the damaged file was kept, when it was: the "keptAt" beside the mark. */
  keptAt: null as string | null,
}));

export function setLost(isLost: boolean) {
  const { isUnchecked, isKnown } = useSettingsFile.getState();
  try {
    // A file that nobody could read yet may have the mark. The next read drops a wrong "0".
    const isMarked = isUnchecked || (!isKnown && record() === "1");
    if (isLost || isMarked) localStorage.setItem(LOST, isLost ? "1" : "0");
    else localStorage.removeItem(LOST);
  } catch {
    // Then it lasts for this run only.
  }
  useSettingsFile.setState({ isLost });
}

/** Without the mark that it was given for, an answer would silence the next loss. */
export function forgetAnswer() {
  if (!isLossAnswered()) return;
  try {
    localStorage.removeItem(LOST);
  } catch {
    // The next look at the file tries again.
  }
}
