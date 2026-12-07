import { PlusSquareIcon, TabsIcon, XSquareIcon } from "@phosphor-icons/react";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useCurrentTab, useCurrentTabSettled } from "@/lib/repo-tabs/hooks";
import { ADD_TO_TABS, ADD_TO_TABS_CHECKING, CLOSE_TAB } from "./strings";
import { dropHeldActivation } from "./strip-focus";
import { useTabCommands } from "./use-tab-open";

type MenuState = "checking" | "add" | "close";

const ROW: Record<MenuState, { Icon: typeof TabsIcon; label: string }> = {
  checking: { Icon: TabsIcon, label: ADD_TO_TABS_CHECKING },
  add: { Icon: PlusSquareIcon, label: ADD_TO_TABS },
  close: { Icon: XSquareIcon, label: CLOSE_TAB },
};

function menuState(settled: boolean, hasTab: boolean): MenuState {
  if (!settled) return "checking";
  return hasTab ? "close" : "add";
}

/**
 * The repository menu's tab row: adds the open repository as a tab, or closes its
 * tab. Held while the open repository's tab is undecided, so a linked worktree of
 * a tabbed repository never offers an add in the moment after it lands; the row
 * can flip while the menu is open, hence the held-row class.
 */
export function RepoTabMenuItem() {
  const settled = useCurrentTabSettled();
  const current = useCurrentTab();
  const { keepOpenRepo, closeTab } = useTabCommands();
  const state = menuState(settled, current !== null);
  const { Icon, label } = ROW[state];
  return (
    <DropdownMenuItem
      className={MENU_HELD_ROW_CLASS}
      disabled={state === "checking"}
      onClick={() => {
        if (state === "add") void keepOpenRepo();
        else if (state === "close" && current) closeTab(current.identity);
      }}
      onKeyDown={dropHeldActivation}
    >
      <Icon />
      {label}
    </DropdownMenuItem>
  );
}
