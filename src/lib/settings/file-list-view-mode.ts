import { useQueryClient } from "@tanstack/react-query";
import { toastError } from "@/lib/toast";
import type { AppSettings, FILE_LIST_VIEW_MODES } from "./api";
import { settingsKeys, useSaveSettingsPatch, useSettings } from "./queries";

export type FileListViewMode = (typeof FILE_LIST_VIEW_MODES)[number];

/** Bumped by every flip, so a late rejection of an older write never rolls
 *  back a newer one. */
let flipSeq = 0;
/** Flips whose write hasn't settled yet. */
let inFlight = 0;
/** The value nothing pending has written over: disk's, since writes ride the
 *  serialized settings chain and land in flip order. A rollback restores this,
 *  never the previous optimistic value, which two failing flips would strand. */
let settled: FileListViewMode | null = null;

/** The persisted layout every file rail beside a diff shares; "list" until the
 *  settings have loaded. */
export function useFileListViewMode(): FileListViewMode {
  return useSettings().data?.fileListViewMode ?? "list";
}

/** Flips the layout, read from the settings CACHE at call time, so two presses
 *  before a re-render flip twice. The cache is patched first, so every mounted
 *  rail re-lays its rows in one commit, then only the field is written. Returns
 *  the mode written, or null when the settings cache is empty. */
export function useToggleFileListViewMode(): () => FileListViewMode | null {
  const queryClient = useQueryClient();
  const save = useSaveSettingsPatch();
  return () => {
    const current = queryClient.getQueryData<AppSettings>(
      settingsKeys.settings,
    );
    if (current === undefined) return null;
    const previous = current.fileListViewMode;
    const next: FileListViewMode = previous === "tree" ? "list" : "tree";
    // With nothing pending, the cache holds disk's value.
    if (inFlight === 0) settled = previous;
    const seq = ++flipSeq;
    inFlight++;
    // A settings read already running would land the old value over the patch.
    void queryClient.cancelQueries({
      queryKey: settingsKeys.settings,
      exact: true,
    });
    queryClient.setQueryData(settingsKeys.settings, {
      ...current,
      fileListViewMode: next,
    });
    // Only the field: the cached snapshot's other fields can be older than disk.
    void save
      .mutateAsync({ fileListViewMode: next })
      .then(
        () => {
          settled = next;
        },
        (e: unknown) => {
          toastError(e);
          if (seq !== flipSeq) return;
          const latest = queryClient.getQueryData<AppSettings>(
            settingsKeys.settings,
          );
          if (latest === undefined) return;
          // Only this field: a concurrent settings change keeps its own value.
          queryClient.setQueryData(settingsKeys.settings, {
            ...latest,
            fileListViewMode: settled ?? previous,
          });
        },
      )
      .finally(() => {
        inFlight--;
      });
    return next;
  };
}
