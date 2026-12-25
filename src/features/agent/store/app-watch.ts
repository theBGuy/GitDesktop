import { useEffect } from "react";
import { useSettings } from "@/lib/settings/queries";
import { ensureWatching } from "./index";
import { startNotifying } from "./news";

/** Whether the settings are read and show the AI features. */
export function useAgentsShown(): boolean {
  const { data } = useSettings();
  return data !== undefined && !data.hideAi;
}

/** Starts the watch and its notifications with the app, or once "Hide AI" is turned off.
 *  A watch goes on once it runs; with AI hidden nothing tells of it. */
export function useAgentWatch(): void {
  const isShown = useAgentsShown();
  useEffect(() => {
    // It looks at the settings itself. Asked again when they change.
    void ensureWatching();
    return isShown ? startNotifying() : undefined;
  }, [isShown]);
}
