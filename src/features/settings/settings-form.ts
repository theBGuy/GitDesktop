import { formOptions } from "@tanstack/react-form";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  type FlipOwnedField,
} from "@/lib/settings/api";

/**
 * The slice of AppSettings edited on the settings screen. Drafted in a
 * TanStack form and written once via the Save bar. Other surfaces own the
 * omitted fields: recents, `defaultBranch` and the apply-on-change fields
 * (every `FLIP_OWNED_FIELDS` member, theme among them, plus `zoom` and
 * `editHistoryOrder`).
 */
export type SettingsDraft = Omit<
  AppSettings,
  | "recentRepos"
  | "diffViewMode"
  | "diffHideWhitespace"
  | "changesViewMode"
  | "fileListViewMode"
  | "editHistoryOrder"
  | "defaultBranch"
  | "theme"
  | "zoom"
  | "diffFileListCollapsed"
  | "sidebarCollapsed"
  | "commentComposerCollapsed"
>;

/** `saveSettingsMerged` re-pins every flip-owned field from disk, so one left in
 *  the draft would have Save drop the user's edit of it: this fails `tsc -b`. */
type NoDraftKey<K extends never> = K;
export type DraftOmitsFlipOwnedFields = NoDraftKey<
  Extract<keyof SettingsDraft, FlipOwnedField>
>;

export function toDraft(settings: AppSettings): SettingsDraft {
  // defaultBranch is dropped: it now lives in global git config, edited by its
  // own form in GitSection, not the bulk Save bar. theme, zoom, diffViewMode,
  // diffHideWhitespace, changesViewMode, fileListViewMode, editHistoryOrder, and
  // the three collapse prefs are apply-on-change, owned by their own controls.
  const {
    recentRepos,
    diffViewMode,
    diffHideWhitespace,
    changesViewMode,
    fileListViewMode,
    editHistoryOrder,
    defaultBranch,
    theme,
    zoom,
    diffFileListCollapsed,
    sidebarCollapsed,
    commentComposerCollapsed,
    ...draft
  } = settings;
  return draft;
}

/**
 * Shared options so the section components (built with `withForm`) and the
 * screen's `useAppForm` agree on the form's shape. The real values are
 * seeded from the settings store once it loads.
 */
export const settingsFormOpts = formOptions({
  defaultValues: toDraft(DEFAULT_SETTINGS),
});
