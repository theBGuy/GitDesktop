import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useSettings, useSettingsFieldWriter } from "@/lib/settings/queries";

/**
 * Global, persisted collapse state for the docked comment composer, shared by
 * every conversation surface (one preference, not one per entity — collapsing on
 * a PR reclaims the same reading space on issues and discussions). Registers the
 * palette action while a composer is mounted, so it is offered exactly where
 * there is a box to collapse.
 *
 * @param onExpand run when the box is expanded
 * @param onCollapse run when it collapses. Both directions re-home focus, but to
 *   different controls, so the hook delegates rather than picking one.
 * @param onRollback run with the collapsed value a refused write is restoring —
 *   the same re-homing decision for a transition the user never asked for, whose
 *   commit would otherwise unmount the focused control and strand focus.
 */
export function useComposerCollapsed(
  onExpand: () => void,
  onCollapse: () => void,
  onRollback: (restoredCollapsed: boolean) => void,
) {
  const settings = useSettings();
  const collapsed = settings.data?.commentComposerCollapsed ?? false;
  const write = useSettingsFieldWriter("commentComposerCollapsed", {
    onRestore: onRollback,
  });
  /** Patches the cache before the write: an expand focuses the editor one frame
   *  later, which the settings round-trip would not have landed in time for. A
   *  refused write restores synchronously, with `onRollback` armed first, so the
   *  caller's re-homing rides that very commit.
   *  @returns whether a transition to `next` is pending: the writer wrote, or
   *  the cache already holds `next` (an earlier request's commit hasn't
   *  rendered) and the rendered preference doesn't yet. Callers that arm
   *  follow-up work on the transition gate on it. */
  function setCollapsed(next: boolean): boolean {
    if (write(next)) return true;
    const shown = settings.data?.commentComposerCollapsed;
    return shown !== undefined && shown !== next;
  }

  function toggle() {
    if (collapsed) onExpand();
    else onCollapse();
  }

  useHotkeyAction("toggle-comment-composer", toggle);

  return { collapsed, setCollapsed, toggle };
}
