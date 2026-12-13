import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useSettings, useSettingsFieldFlip } from "@/lib/settings/queries";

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
  const flipCollapsed = useSettingsFieldFlip("commentComposerCollapsed");
  const collapsed = settings.data?.commentComposerCollapsed ?? false;

  /** @returns whether a transition to `next` is pending — false while settings
   *  are still loading, or when the rendered preference already holds `next`.
   *  Callers that arm follow-up work on the transition gate on it. */
  function setCollapsed(next: boolean): boolean {
    const current = settings.data;
    if (!current || current.commentComposerCollapsed === next) return false;
    // The cache is patched before persisting: an expand focuses the editor one
    // frame later, which the settings round-trip would not have landed in time
    // for. Past the guard a transition is pending even when the helper writes
    // nothing (an earlier flip's commit hasn't rendered). The latest flip's
    // failure restores the settled value while the cache still shows that flip,
    // `onRollback` armed just before it so the re-homing rides that commit.
    flipCollapsed(next, { onRollback });
    return true;
  }

  function toggle() {
    if (collapsed) onExpand();
    else onCollapse();
  }

  useHotkeyAction("toggle-comment-composer", toggle);

  return { collapsed, setCollapsed, toggle };
}
