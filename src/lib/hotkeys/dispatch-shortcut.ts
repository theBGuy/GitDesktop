import {
  dispatchAction,
  type HandlerEntry,
  hasEligibleHandler,
  hasLiveHandler,
} from "./handler-registry";
import { topModalScope } from "./modal-scope";
import { anyOpenDrawer, anyOpenModal } from "./open-modal";
import type { ActionId } from "./registry";

// App zoom acts on nothing behind a dialog and is an accessibility control, so
// it answers under any modal. The roadmap's zoom acts on the board: not exempt.
const MODAL_EXEMPT: ReadonlySet<ActionId> = new Set<ActionId>([
  "app-zoom-in",
  "app-zoom-out",
  "app-zoom-reset",
]);

/**
 * The one dispatch for every route that is not a pointer click, or the
 * control's unmodified activation key, on a visible control (the key listener,
 * a palette pick, the macOS menu, the mouse side buttons): a key held with
 * Ctrl/Meta/Alt is never a control press.
 * While a modal is open and on screen only registrations made inside the
 * topmost one answer. A drawer opens no scope, so while one is up every action
 * but app zoom is inert, even over a scoped dialog beneath it. A control press
 * inside a dialog keeps raw dispatchAction.
 */
export function dispatchShortcut(id: ActionId): boolean {
  const eligible = shortcutEligible(id);
  return eligible !== null && dispatchAction(id, eligible);
}

/** Whether a shortcut for `id` pressed now could reach a registration, enabled
 *  or not: `hasLiveHandler` under the modal rule `dispatchShortcut` applies. */
export function hasShortcutHandler(id: ActionId): boolean {
  const eligible = shortcutEligible(id);
  if (eligible === null) return false;
  return eligible === undefined
    ? hasLiveHandler(id)
    : hasEligibleHandler(id, eligible);
}

/** The registrations a shortcut for `id` may reach right now: every one
 *  (undefined), those of the topmost modal, or none (null). */
function shortcutEligible(
  id: ActionId,
): ((entry: HandlerEntry) => boolean) | undefined | null {
  if (MODAL_EXEMPT.has(id) || !anyOpenModal()) return undefined;
  if (anyOpenDrawer()) return null;
  const top = topModalScope();
  if (top === null) return null;
  return (entry) => entry.scope === top;
}
