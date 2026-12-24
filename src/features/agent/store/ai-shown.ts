import { queryClient } from "@/lib/query-client";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";

/** Whether the settings show the AI features; undefined until they were read. */
export function knownAiShown(): boolean | undefined {
  const settings = queryClient.getQueryData<AppSettings>(settingsKeys.settings);
  return settings && !settings.hideAi;
}

/** Waits for the app's own settings read, or starts one. */
export async function readAiShown(): Promise<boolean> {
  try {
    const { hideAi } = await queryClient.fetchQuery({
      queryKey: settingsKeys.settings,
      queryFn: loadSettings,
      staleTime: Number.POSITIVE_INFINITY,
      networkMode: "always",
    });
    return !hideAi;
  } catch (cause) {
    throw new Error("GitDesktop's settings couldn't be read.", { cause });
  }
}
