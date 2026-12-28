import { isRendered } from "@/lib/focus-lost";
import { isEditableTarget } from "@/lib/hotkeys/binding";

const SELECTED_SIDEBAR_TAB =
  '[data-repo-sidebar-tabs] [role="tab"][aria-selected="true"]';

/** The open tab in the sidebar's row, where a stray key does nothing. Undefined while that
 *  row isn't drawn or holds the tab in its More menu. */
export function selectedSidebarTab(): HTMLElement | undefined {
  const tabs = document.querySelectorAll<HTMLElement>(SELECTED_SIDEBAR_TAB);
  return [...tabs].find(isRendered);
}

/** Takes focus off a text field once a link brought another checkout or another pull
 *  request on screen: the commit box hands its focus to the next repository's, and the
 *  comment boxes stay mounted, so the rest of what is being typed would go into that one's
 *  text. Called as the switch applies, or once the link's own dialog has handed focus back;
 *  it runs after the switch is drawn, and before the next key. */
export function leaveTextField(): void {
  queueMicrotask(() => {
    const field = document.activeElement;
    if (!(field instanceof HTMLElement) || !isEditableTarget(field)) return;
    const tab = selectedSidebarTab();
    if (tab === undefined) field.blur();
    else tab.focus({ preventScroll: true });
  });
}
