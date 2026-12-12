import { useQueryClient } from "@tanstack/react-query";
import {
  healSidebarTabs,
  type SidebarTabs,
  sameSidebarTabs,
} from "@/lib/sidebar-tabs";
import { toastError } from "@/lib/toast";
import type { AppSettings } from "./api";
import { settingsKeys, useSaveSettingsPatch, useSettings } from "./queries";

/** Bumped by every apply, so a late rejection of an older write never rolls
 *  back a newer one. */
let applySeq = 0;
/** Applies whose write hasn't settled yet. */
let inFlight = 0;
/** The value nothing pending has written over: disk's, since writes ride the
 *  serialized settings chain and land in apply order. A rollback restores this,
 *  never the previous optimistic value, which two failing applies would strand. */
let settled: SidebarTabs | null = null;

/** The persisted, app-wide sidebar row tabs; the default until settings load
 *  or when the stored value is unreadable. */
export function useSidebarTabs(): SidebarTabs {
  return healSidebarTabs(useSettings().data?.sidebarTabs);
}

/** Applies a new triple. The settings cache is patched first, so every row and
 *  picker re-renders in the same commit, then only the field is written. */
export function useApplySidebarTabs(): (next: SidebarTabs) => void {
  const queryClient = useQueryClient();
  const save = useSaveSettingsPatch();
  return (next: SidebarTabs) => {
    const current = queryClient.getQueryData<AppSettings>(
      settingsKeys.settings,
    );
    if (current === undefined) return;
    const previous = healSidebarTabs(current.sidebarTabs);
    if (sameSidebarTabs(previous, next)) return;
    // With nothing pending, the cache holds disk's value.
    if (inFlight === 0) settled = previous;
    const seq = ++applySeq;
    inFlight++;
    // A settings read already running would land the old value over the patch.
    void queryClient.cancelQueries({
      queryKey: settingsKeys.settings,
      exact: true,
    });
    queryClient.setQueryData(settingsKeys.settings, {
      ...current,
      sidebarTabs: next,
    });
    // Only the field: the cached snapshot's other fields can be older than disk.
    void save
      .mutateAsync({ sidebarTabs: next })
      .then(
        () => {
          settled = next;
        },
        (e: unknown) => {
          toastError(e);
          if (seq !== applySeq) return;
          const latest = queryClient.getQueryData<AppSettings>(
            settingsKeys.settings,
          );
          if (latest === undefined) return;
          // Only this field: a concurrent settings change keeps its own value.
          queryClient.setQueryData(settingsKeys.settings, {
            ...latest,
            sidebarTabs: settled ?? previous,
          });
        },
      )
      .finally(() => {
        inFlight--;
      });
  };
}
