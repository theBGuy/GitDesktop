import { invoke } from "@/lib/tauri/invoke";

/** Whether "Open in GitDesktop" is in the system's folder menus (Settings → General). */
export interface FolderMenuStatus {
  /** `unavailable`: this build can't change them. */
  state: "off" | "on" | "unavailable";
  /** `on`: a caveat, or null. `unavailable`: why. A finished sentence. */
  warning: string | null;
}

export const folderMenuStatus = () =>
  invoke<FolderMenuStatus>("folder_menu_status");

/** Put the entry into the folder menus, returning fresh status. */
export const folderMenuTurnOn = () =>
  invoke<FolderMenuStatus>("folder_menu_turn_on");

/** Take the entry out of the folder menus, returning fresh status. */
export const folderMenuTurnOff = () =>
  invoke<FolderMenuStatus>("folder_menu_turn_off");
