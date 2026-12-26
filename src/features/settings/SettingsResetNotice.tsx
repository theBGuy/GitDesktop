import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { Button } from "@/components/ui/button";
import { presentError } from "@/lib/error-summary";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { keepSettings } from "@/lib/settings/api";
import { useSettingsFile } from "@/lib/settings/file-state";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { toastComposedError } from "@/lib/toast";

/** Reads the settings again. `keepSettings` publishes no snapshot and every gate asks the
 *  cached object, so whoever called it awaits this. */
export const rereadSettings = (client: QueryClient) =>
  client.refetchQueries({ queryKey: settingsKeys.settings, exact: true });

/** The errors that were told while an answer was still owed. */
let owedErrorIds: (string | number)[] = [];
// Not the component's, which the error screen takes away while its toasts stay.
useSettingsFile.subscribe(({ isUnchecked }) => {
  if (isUnchecked) return;
  for (const id of owedErrorIds) toast.dismiss(id);
  owedErrorIds = [];
});

/** Up until it is over, or until the answer came: the button it names is gone then. */
function toastKeepFailed(error: unknown, isSaved: boolean) {
  // As of now: another window can have answered meanwhile, and then there is no button.
  const isOwed = useSettingsFile.getState().isUnchecked;
  const saved = isOwed
    ? "Your settings were saved. Choose Keep defaults to try again."
    : "Your settings were saved.";
  const id = toastComposedError({
    title: `Couldn't mark your settings as checked: ${presentError(error).summary}`,
    description: isSaved ? saved : undefined,
    errors: [error],
  });
  if (isOwed) owedErrorIds.push(id);
}

type Failure = { error: unknown };
const useFailedAnswer = create(() => ({ failure: null as Failure | null }));
/** For a saved form whose answer failed. The notice tells it, since sonner shows the newest
 *  toast in front: the error has to come after the notice whose button it names. */
export const tellAnswerFailed = (error: unknown) =>
  useFailedAnswer.setState({ failure: { error } });

/** The id of the notice that is up. Not the component's: the toast outlives it when the
 *  error screen replaces the app. */
let upId: string | number | null = null;
/** The failure that was told last. Not the component's either: one that comes while the error
 *  screen is up is told by the next notice, and none is told twice. */
let toldFailure: Failure | null = null;

const fileName = (path: string) => path.split(/[\\/]/).pop();

/**
 * Tells the user that the settings were lost and that the app runs on its defaults, and
 * holds the way out. Up until they answered, by its button or a saved Settings form.
 * Entering Settings brings a dismissed one back, since whoever finds the defaults right has
 * nothing to save there, and so does {@link tellAnswerFailed}.
 */
export function SettingsResetNotice() {
  const isUnchecked = useSettingsFile((s) => s.isUnchecked);
  const keptAt = useSettingsFile((s) => s.keptAt);
  const inSettings = useUiStore((s) => s.view === "settings");
  const failure = useFailedAnswer((s) => s.failure);
  const client = useQueryClient();
  const isKeeping = useRef(false);

  async function keepDefaults() {
    if (isKeeping.current) return;
    isKeeping.current = true;
    try {
      await keepSettings();
      // One that still waits for a notice names a problem that is over.
      useFailedAnswer.setState({ failure: null });
      await rereadSettings(client);
    } catch (e) {
      toastKeepFailed(e, false);
    }
    isKeeping.current = false;
  }
  useHotkeyAction("keep-default-settings", keepDefaults, isUnchecked);

  const raise = useEffectEvent(() => {
    const kept = keptAt
      ? ` The damaged file was kept as ${fileName(keptAt)}.`
      : "";
    upId = toast("Your settings were reset", {
      // A new one gets its id from sonner, never a fixed one: frames after a toast was closed,
      // sonner still deletes whatever has its id then.
      id: upId ?? undefined,
      duration: Number.POSITIVE_INFINITY,
      description: `The settings file was empty or damaged, so GitDesktop is using its defaults. Automations, agent schedules, usage data, link previews and AI features are paused until you've checked them. Agent sessions you start and the AI setup in Settings still work.${kept}`,
      // The text over the buttons: sonner's own rules are unlayered.
      classNames: { toast: "flex-wrap", content: "basis-full!" },
      // One element: sonner's own buttons would close the toast before the write landed.
      action: (
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" onClick={keepDefaults}>
            Keep defaults
          </Button>
          <Button
            size="sm"
            onClick={() => useUiStore.getState().openSettings()}
          >
            Check settings
          </Button>
        </div>
      ),
      // An old notice can report late, or be closed again while it slides out.
      onDismiss: ({ id }) => {
        if (upId === id) upId = null;
      },
    });
  });

  const show = useEffectEvent((failed: Failure | null) => {
    if (isUnchecked) raise();
    if (!failed) return;
    toldFailure = failed;
    toastKeepFailed(failed.error, true);
  });

  const last = useRef({ isUnchecked: false, inSettings: false });
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new kept path updates the text
  useEffect(() => {
    const before = last.current;
    last.current = { isUnchecked, inSettings };
    const newFailure = failure !== toldFailure ? failure : null;
    if (isUnchecked !== before.isUnchecked) void rereadSettings(client);
    if (!isUnchecked) {
      // Without an id sonner would close every toast.
      if (upId !== null) toast.dismiss(upId);
      upId = null;
      show(newFailure);
      return;
    }
    if (
      upId !== null ||
      !before.isUnchecked ||
      (inSettings && !before.inSettings) ||
      newFailure
    )
      show(newFailure);
  }, [isUnchecked, inSettings, failure, keptAt, client]);

  return null;
}
