import type { MouseEvent } from "react";

/** Suppress a shared ContextMenu for a non-target right-click. stopPropagation,
 *  not just preventDefault: Base UI's own trigger handler (a same-element
 *  bubble listener) would still open the menu as an empty popup. */
export function suppressContextMenu(e: MouseEvent) {
  e.stopPropagation();
  e.preventDefault();
}

/** How far into a row a keyboard-opened menu anchors, so its popup hangs beside
 *  the row rather than off the surface's edge. */
export const MENU_KEY_ANCHOR_INSET_PX = 12;

/** Opens `target`'s context menu from the keyboard (the Menu key, Shift+F10)
 *  through a synthetic `contextmenu`: Base UI anchors a context menu only from
 *  such an event's coordinates, and each surface reads its row off the event's
 *  target. Callers arm `useMenuKeyFollowUpCanceller` themselves after it. */
export function openContextMenuFromKey(target: Element): void {
  const rect = target.getBoundingClientRect();
  target.dispatchEvent(
    new window.MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: Math.round(rect.left + MENU_KEY_ANCHOR_INSET_PX),
      clientY: Math.round(rect.top + rect.height / 2),
    }),
  );
}
