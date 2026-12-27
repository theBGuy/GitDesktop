import type { SettingsAnchor, SettingsTarget } from "@/lib/stores/ui";

type OpenSettings = (target?: SettingsTarget, anchor?: SettingsAnchor) => void;

let opener: OpenSettings | null = null;

/** The ui store hands its navigator over here, since a module it imports itself
 *  (`toast.ts`) can't import it back. */
export function registerSettingsOpener(open: OpenSettings) {
  opener = open;
}

/** Opens Settings through the ui store; does nothing while no store is loaded. */
export const openSettingsAt: OpenSettings = (target, anchor) =>
  opener?.(target, anchor);
