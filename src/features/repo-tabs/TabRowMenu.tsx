import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import {
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu";
import {
  CLOSE_OTHER_TABS,
  CLOSE_OTHER_TABS_NONE,
  CLOSE_TAB,
  MOVE_LEFT,
  MOVE_LEFT_FIRST,
  MOVE_RIGHT,
  MOVE_RIGHT_LAST,
} from "./strings";
import { dropHeldActivation } from "./strip-focus";

/** The row menu of the tab at `index` (full strip order) of `count`. The three
 *  rows that disable can flip while the menu is open (another window changes the
 *  list), so they hold their hit target and carry their reason on the label. */
export function TabRowMenuItems({
  index,
  count,
  onClose,
  onCloseOthers,
  onMove,
}: {
  index: number;
  count: number;
  onClose: () => void;
  onCloseOthers: () => void;
  onMove: (toIndex: number) => void;
}) {
  const alone = count < 2;
  const first = index <= 0;
  const last = index >= count - 1;
  return (
    <>
      <ContextMenuItem onClick={onClose} onKeyDown={dropHeldActivation}>
        {CLOSE_TAB}
      </ContextMenuItem>
      <ContextMenuItem
        disabled={alone}
        className={MENU_HELD_ROW_CLASS}
        onClick={onCloseOthers}
        onKeyDown={dropHeldActivation}
      >
        {alone ? CLOSE_OTHER_TABS_NONE : CLOSE_OTHER_TABS}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem
        disabled={first}
        className={MENU_HELD_ROW_CLASS}
        onClick={() => onMove(index - 1)}
        onKeyDown={dropHeldActivation}
      >
        {first ? MOVE_LEFT_FIRST : MOVE_LEFT}
      </ContextMenuItem>
      <ContextMenuItem
        disabled={last}
        className={MENU_HELD_ROW_CLASS}
        onClick={() => onMove(index + 1)}
        onKeyDown={dropHeldActivation}
      >
        {last ? MOVE_RIGHT_LAST : MOVE_RIGHT}
      </ContextMenuItem>
    </>
  );
}
