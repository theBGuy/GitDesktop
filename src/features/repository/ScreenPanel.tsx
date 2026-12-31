import { Activity, type ReactNode } from "react";
import { PanelActivityBoundary } from "@/components/panel-portal";

/** A whole screen kept mounted under another one, with TabPanels of its own inside. It
 *  publishes no portal target: what the screen opens outside its tabs stays at <body>,
 *  where a raw `Popover.Portal` lands too, or a list would cover the menu opened on its
 *  own row. React conceals a portal in the commit that hides its owner. */
export function ScreenPanel({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  return (
    <Activity mode={active ? "visible" : "hidden"}>
      <PanelActivityBoundary active={active}>{children}</PanelActivityBoundary>
    </Activity>
  );
}
