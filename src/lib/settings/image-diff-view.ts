import { useQueryClient } from "@tanstack/react-query";
import { toastError } from "@/lib/toast";
import { type AppSettings, IMAGE_DIFF_VIEWS } from "./api";
import { settingsKeys, useSettings, useSettingsFieldWriter } from "./queries";

export type ImageDiffView = (typeof IMAGE_DIFF_VIEWS)[number];

/** The persisted comparison view every image diff shares; null until the
 *  settings have loaded, when a write would be dropped. */
export function useImageDiffView(): ImageDiffView | null {
  return useSettings().data?.imageDiffView ?? null;
}

/** Writes the view. Answers false when nothing was written: no settings are
 *  cached, or the field already reads `next`. */
export function useSetImageDiffView(): (next: ImageDiffView) => boolean {
  return useSettingsFieldWriter("imageDiffView", { onError: toastError });
}

/** Steps one view on (or back, with -1), wrapping, from the settings CACHE at
 *  call time, so two presses before a re-render step twice. Returns the view
 *  written, or null when the settings cache is empty. */
export function useStepImageDiffView(): (
  step?: 1 | -1,
) => ImageDiffView | null {
  const queryClient = useQueryClient();
  const write = useSetImageDiffView();
  return (step = 1) => {
    const current = queryClient.getQueryData<AppSettings>(
      settingsKeys.settings,
    );
    if (current === undefined) return null;
    const at = IMAGE_DIFF_VIEWS.indexOf(current.imageDiffView);
    const count = IMAGE_DIFF_VIEWS.length;
    const next = IMAGE_DIFF_VIEWS[(at + step + count) % count];
    write(next);
    return next;
  };
}
