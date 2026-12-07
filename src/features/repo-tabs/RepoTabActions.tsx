import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import type { ActionId } from "@/lib/hotkeys/registry";
import {
  useCurrentTab,
  useCurrentTabSettled,
  useRepoTabs,
} from "@/lib/repo-tabs/hooks";
import { getRepoTabs, tabForPath } from "@/lib/repo-tabs/store";
import { useUiStore } from "@/lib/stores/ui";
import { stepTab } from "./tab-model";
import { openingIdentity, useTabOpenState } from "./tab-open-state";
import { useOpenTab, useTabCommands } from "./use-tab-open";

const GO_TO_TAB_ACTIONS = [
  "go-to-repo-tab-1",
  "go-to-repo-tab-2",
  "go-to-repo-tab-3",
  "go-to-repo-tab-4",
  "go-to-repo-tab-5",
  "go-to-repo-tab-6",
  "go-to-repo-tab-7",
  "go-to-repo-tab-8",
  "go-to-repo-tab-9",
] as const satisfies readonly ActionId[];

/** The tab a step moves from, read live: the tab being opened while a pick is in
 *  flight, else the open repository's tab, else -1 (none). */
function stepBase(tabs: readonly { identity: string }[]): number {
  const base =
    openingIdentity() ??
    tabForPath(useUiStore.getState().repoPath)?.identity ??
    null;
  return base === null ? -1 : tabs.findIndex((t) => t.identity === base);
}

/**
 * The repository tab actions that work with no strip on screen, registered once
 * at page scope. Each run reads the tabs and the open repository live (the
 * palette closes before it dispatches) and goes through the shared tab routes.
 * The + picker and the two moves register in the strip's row instead: the
 * picker is the row's popover, and the moves land focus through the row's
 * landings. Close other tabs registers beside them.
 */
export function RepoTabActions(): null {
  const tabs = useRepoTabs();
  const current = useCurrentTab();
  const settled = useCurrentTabSettled();
  const { opening } = useTabOpenState();
  const repoOpen = useUiStore((s) => s.repoPath !== null);
  const onRepoView = useUiStore((s) => s.view === "repo");
  const openTab = useOpenTab();
  const { keepOpenRepo, closeTab } = useTabCommands();

  const baseIdentity = opening?.identity ?? current?.identity ?? null;
  // One tab that is already the base, shown: a step would land where it starts.
  const stepEnabled =
    tabs.length > 1 ||
    (tabs.length === 1 && (tabs[0].identity !== baseIdentity || !onRepoView));

  const step = (delta: 1 | -1) => {
    const live = getRepoTabs();
    const target = live[stepTab(live.length, stepBase(live), delta)];
    if (target) void openTab(target, { via: "action" });
  };
  useHotkeyAction("next-repo-tab", () => step(1), stepEnabled);
  useHotkeyAction("previous-repo-tab", () => step(-1), stepEnabled);

  useHotkeyAction(
    "add-repo-tab",
    () => void keepOpenRepo(),
    repoOpen && settled && current === null,
  );
  useHotkeyAction(
    "close-repo-tab",
    () => {
      const live = tabForPath(useUiStore.getState().repoPath);
      if (live) closeTab(live.identity);
    },
    current !== null,
  );

  // Tab N counts full strip order, folded tabs included; a press on the base tab
  // does something only off the repository view (it returns there). Against the
  // step base, so a press on the current tab retires another tab's pick.
  const goTo = (index: number) => ({
    run: () => {
      const target = getRepoTabs()[index];
      if (target) void openTab(target, { via: "action" });
    },
    enabled:
      index < tabs.length &&
      (tabs[index].identity !== baseIdentity || !onRepoView),
  });
  const go = GO_TO_TAB_ACTIONS.map((_, index) => goTo(index));
  useHotkeyAction(GO_TO_TAB_ACTIONS[0], go[0].run, go[0].enabled);
  useHotkeyAction(GO_TO_TAB_ACTIONS[1], go[1].run, go[1].enabled);
  useHotkeyAction(GO_TO_TAB_ACTIONS[2], go[2].run, go[2].enabled);
  useHotkeyAction(GO_TO_TAB_ACTIONS[3], go[3].run, go[3].enabled);
  useHotkeyAction(GO_TO_TAB_ACTIONS[4], go[4].run, go[4].enabled);
  useHotkeyAction(GO_TO_TAB_ACTIONS[5], go[5].run, go[5].enabled);
  useHotkeyAction(GO_TO_TAB_ACTIONS[6], go[6].run, go[6].enabled);
  useHotkeyAction(GO_TO_TAB_ACTIONS[7], go[7].run, go[7].enabled);
  useHotkeyAction(GO_TO_TAB_ACTIONS[8], go[8].run, go[8].enabled);
  return null;
}
