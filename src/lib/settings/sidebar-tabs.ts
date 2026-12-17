import { useQueryClient } from "@tanstack/react-query";
import {
  healSidebarTabNames,
  healSidebarTabPosition,
  healSidebarTabs,
  type SidebarTabPosition,
  type SidebarTabs,
  sameSidebarTabs,
} from "@/lib/sidebar-tabs";
import { toastError } from "@/lib/toast";
import type { AppSettings } from "./api";
import { settingsKeys, useSettings, useSettingsFieldWriter } from "./queries";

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

/** The persisted position of the sidebar's tabs; "top" until settings load or
 *  when the stored value is unreadable. */
export function useSidebarTabPosition(): SidebarTabPosition {
  return healSidebarTabPosition(useSettings().data?.sidebarTabPosition);
}

/** Whether the side bar shows tab names; on until settings load or when the
 *  stored value is not a boolean. */
export function useSidebarTabNames(): boolean {
  return healSidebarTabNames(useSettings().data?.sidebarTabNames);
}

const OTHER_POSITION: Record<SidebarTabPosition, SidebarTabPosition> = {
  top: "side",
  side: "top",
};

function useSidebarTabPositionWriter() {
  return useSettingsFieldWriter("sidebarTabPosition", {
    read: (s) => healSidebarTabPosition(s.sidebarTabPosition),
    onError: toastError,
  });
}

/** Applies a position; an equal one writes nothing. The cache is patched
 *  first and holds what the field is owed until the last write settles: the
 *  newest pending write's value, or a later write's once that one succeeded. */
export function useApplySidebarTabPosition(): (
  next: SidebarTabPosition,
) => void {
  const write = useSidebarTabPositionWriter();
  return (next: SidebarTabPosition) => {
    write(next);
  };
}

/** Flips the position through the same writer as {@link
 *  useApplySidebarTabPosition}, read from the settings CACHE at call time, so
 *  two presses before a re-render flip twice. Returns the position written, or
 *  null while no settings are cached. */
export function useToggleSidebarTabPosition(): () => SidebarTabPosition | null {
  const queryClient = useQueryClient();
  const write = useSidebarTabPositionWriter();
  return () => {
    const current = queryClient.getQueryData<AppSettings>(
      settingsKeys.settings,
    );
    if (current === undefined) return null;
    const next =
      OTHER_POSITION[healSidebarTabPosition(current.sidebarTabPosition)];
    write(next);
    return next;
  };
}

/** Applies the names option; an equal value writes nothing. */
export function useApplySidebarTabNames(): (next: boolean) => void {
  const write = useSettingsFieldWriter("sidebarTabNames", {
    read: (s) => healSidebarTabNames(s.sidebarTabNames),
    onError: toastError,
  });
  return (next: boolean) => {
    write(next);
  };
}
