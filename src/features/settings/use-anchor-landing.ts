import {
  type FocusEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { type SettingsAnchor, useUiStore } from "@/lib/stores/ui";

const LANDED = "data-anchor-landed";

/** What the row's group needs to be landed on, and to show it. */
const GROUP_PROPS = {
  tabIndex: -1,
  onBlur: (e: FocusEvent<HTMLElement>) => {
    // A window deactivation blurs the group but leaves it the active element.
    if (
      e.target === e.currentTarget &&
      document.activeElement !== e.currentTarget
    )
      e.currentTarget.removeAttribute(LANDED);
  },
  className:
    "scroll-my-6 space-y-1.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background data-anchor-landed:ring-2 data-anchor-landed:ring-ring data-anchor-landed:ring-offset-4 data-anchor-landed:ring-offset-background",
};

/** Lands a deep link to `anchor` on the settings row whose group `groupRef` holds.
 *  `isRead` turns true once the row's first read ended, well or not. Spread the
 *  returned props on the group. */
export function useAnchorLanding(
  anchor: SettingsAnchor,
  groupRef: RefObject<HTMLElement | null>,
  isRead: boolean,
) {
  const landingFrame = useRef<number | null>(null);
  const settingsAnchor = useUiStore((s) => s.settingsAnchor);
  const clearSettingsAnchor = useUiStore((s) => s.clearSettingsAnchor);

  // A deep link lands here once: a frame after the scroll (a closing palette's
  // focus return would steal an earlier focus) the group takes focus, never a
  // button, so a held Enter presses nothing. No cleanup is returned here: clearing
  // the anchor re-runs this effect, which would cancel the frame.
  useLayoutEffect(() => {
    if (settingsAnchor !== anchor) return;
    groupRef.current?.scrollIntoView({ block: "start", behavior: "instant" });
    clearSettingsAnchor();
    if (landingFrame.current !== null)
      cancelAnimationFrame(landingFrame.current);
    landingFrame.current = requestAnimationFrame(() => {
      landingFrame.current = null;
      const group = groupRef.current;
      if (!group) return;
      // The saved settings fill in after the first paint and resize what is above.
      group.scrollIntoView({ block: "start", behavior: "instant" });
      group.focus({ preventScroll: true });
      // Leaving a notice's button, sonner's toaster puts focus back on what had it before
      // the notice, inside the call above. It does that once, so a second call stands.
      if (document.activeElement !== group)
        group.focus({ preventScroll: true });
      // A script focus after a mouse click wouldn't match :focus-visible, so
      // the landing draws its own ring until focus moves off the group.
      if (document.activeElement === group) group.setAttribute(LANDED, "");
    });
  }, [anchor, groupRef, settingsAnchor, clearSettingsAnchor]);
  useEffect(
    () => () => {
      if (landingFrame.current !== null)
        cancelAnimationFrame(landingFrame.current);
    },
    [],
  );
  // The lines a first answer adds can push the landed row below the edge, whether they
  // are its own or those of a row above it, so any row's answer brings the landed one
  // back. Once focus moved off, the view is the user's.
  useLayoutEffect(() => {
    if (isRead)
      document
        .querySelector(`[${LANDED}]`)
        ?.scrollIntoView({ block: "start", behavior: "instant" });
  }, [isRead]);

  return GROUP_PROPS;
}
