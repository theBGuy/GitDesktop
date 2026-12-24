import { formOptions } from "@tanstack/react-form";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  PATCH_OWNED_SETTINGS,
} from "@/lib/settings/api";
import { carryStandIn } from "@/lib/settings/stand-in";

/** Fields the Save bar never drafts: app state owned by other surfaces, and
 *  every patch-owned field (apply-on-change, owned by its own control).
 *  defaultBranch lives in global git config, edited by its own form in
 *  GitSection. */
const NOT_DRAFTED = [
  "recentRepos",
  "defaultBranch",
  ...PATCH_OWNED_SETTINGS,
] as const;

/**
 * The slice of AppSettings edited on the settings screen. Drafted in a
 * TanStack form and written once via the Save bar.
 */
export type SettingsDraft = Omit<AppSettings, (typeof NOT_DRAFTED)[number]>;

const notDrafted = new Set<string>(NOT_DRAFTED);

export function toDraft(settings: AppSettings): SettingsDraft {
  const draft = Object.fromEntries(
    Object.entries(settings).filter(([key]) => !notDrafted.has(key)),
  ) as SettingsDraft;
  return carryStandIn(settings, draft);
}

/**
 * Shared options so the section components (built with `withForm`) and the
 * screen's `useAppForm` agree on the form's shape. The real values are
 * seeded from the settings store once it loads.
 */
export const settingsFormOpts = formOptions({
  defaultValues: toDraft(DEFAULT_SETTINGS),
});
