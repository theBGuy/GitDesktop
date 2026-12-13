import {
  healSidebarTabs,
  type SidebarTabs,
  sameSidebarTabs,
} from "@/lib/sidebar-tabs";
import { toastError } from "@/lib/toast";
import { useSettings, useSettingsFieldWriter } from "./queries";

/** The persisted, app-wide sidebar row tabs; the default until settings load
 *  or when the stored value is unreadable. */
export function useSidebarTabs(): SidebarTabs {
  return healSidebarTabs(useSettings().data?.sidebarTabs);
}

/** Applies a new triple: the SAVED slots, so a saved Agent keeps its slot while
 *  AI features are off. The settings cache is patched first, so every row and
 *  picker re-renders in the same commit, and it holds the triple until the
 *  write settles (see {@link useSettingsFieldWriter}). */
export function useApplySidebarTabs(): (next: SidebarTabs) => void {
  const write = useSettingsFieldWriter("sidebarTabs", {
    read: (s) => healSidebarTabs(s.sidebarTabs),
    same: sameSidebarTabs,
    onError: toastError,
  });
  return (next: SidebarTabs) => {
    write(next);
  };
}
