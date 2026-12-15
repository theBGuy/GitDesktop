import { toastError } from "@/lib/toast";
import { useSettings, useSettingsFieldWriter } from "./queries";

/** The persisted, app-wide "Hide whitespace changes" choice; off until the
 *  settings have loaded. */
export function useHideWhitespace(): boolean {
  return useSettings().data?.diffHideWhitespace === true;
}

/** Flips the choice. The settings cache is patched first, so the gear and
 *  every diff read re-key in the same commit, then only the field is written.
 *  On failure, the field is restored only if the value shown differs from
 *  the value still owed. Any restore is synchronous, so a diff pane's focus
 *  hand-off on the whitespace state rides the same commit. */
export function useSetHideWhitespace(): (next: boolean) => void {
  const write = useSettingsFieldWriter("diffHideWhitespace", {
    read: (s) => s.diffHideWhitespace === true,
    onError: toastError,
  });
  return (next: boolean) => {
    write(next);
  };
}
