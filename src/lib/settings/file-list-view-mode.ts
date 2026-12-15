import { useQueryClient } from "@tanstack/react-query";
import { toastError } from "@/lib/toast";
import type { AppSettings, FILE_LIST_VIEW_MODES } from "./api";
import { settingsKeys, useSettings, useSettingsFieldWriter } from "./queries";

export type FileListViewMode = (typeof FILE_LIST_VIEW_MODES)[number];

/** The persisted layout every file rail beside a diff shares; "list" until the
 *  settings have loaded. */
export function useFileListViewMode(): FileListViewMode {
  return useSettings().data?.fileListViewMode ?? "list";
}

/** Flips the layout, read from the settings CACHE at call time, so two presses
 *  before a re-render flip twice. The cache is patched before the write, so
 *  mounted rails re-render from the new value without waiting for it, and a
 *  hidden rail reads it when shown. Returns the mode written, or null when the
 *  settings cache is empty. */
export function useToggleFileListViewMode(): () => FileListViewMode | null {
  const queryClient = useQueryClient();
  const write = useSettingsFieldWriter("fileListViewMode", {
    onError: toastError,
  });
  return () => {
    const current = queryClient.getQueryData<AppSettings>(
      settingsKeys.settings,
    );
    if (current === undefined) return null;
    const next: FileListViewMode =
      current.fileListViewMode === "tree" ? "list" : "tree";
    write(next);
    return next;
  };
}
