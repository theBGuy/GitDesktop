import { useSettings, useSettingsFieldFlip } from "./queries";

/** The persisted, app-wide "Hide whitespace changes" choice; off until the
 *  settings have loaded. */
export function useHideWhitespace(): boolean {
  return useSettings().data?.diffHideWhitespace === true;
}

/** Flips the choice. The settings cache is patched first, so the gear and
 *  every diff read re-key in the same commit, then only the field is written.
 *  The latest flip's failure restores the field's settled value synchronously,
 *  only while the cache still shows that flip, so a diff pane's focus hand-off
 *  on the whitespace state rides the same commit. A re-read after it can bring
 *  in disk's value, but one that fails or is cancelled lands nothing; the field
 *  then shows the restored value until a later settings read lands it. */
export function useSetHideWhitespace(): (next: boolean) => void {
  const flip = useSettingsFieldFlip("diffHideWhitespace", {
    toastFailure: true,
  });
  return (next: boolean) => {
    flip(next);
  };
}
