import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { Button } from "@/components/ui/button";
import { presentError } from "@/lib/error-summary";
import { keepSettings } from "@/lib/settings/api";
import { useSettingsFile } from "@/lib/settings/file-state";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { toastComposedError } from "@/lib/toast";

/** Reads the settings again. `keepSettings` publishes no snapshot and every gate asks the
 *  cached object, so whoever called it awaits this. */
export const rereadSettings = (client: QueryClient) =>
  client.refetchQueries({ queryKey: settingsKeys.settings, exact: true });

function toastKeepFailed(error: unknown, description?: string) {
  toastComposedError({
    title: `Couldn't mark your settings as checked: ${presentError(error).summary}`,
    description,
    errors: [error],
  });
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
      await rereadSettings(client);
    } catch (e) {
      toastKeepFailed(e);
    }
    isKeeping.current = false;
  }

  const raise = useEffectEvent(() => {
    const kept = keptAt
      ? ` The damaged file was kept as ${fileName(keptAt)}.`
      : "";
    upId = toast("Your settings were reset", {
      // A new one gets its id from sonner, never a fixed one: frames after a toast was closed,
      // sonner still deletes whatever has its id then.
      id: upId ?? undefined,
      duration: Number.POSITIVE_INFINITY,
      description: `The settings file was empty or damaged, so GitDesktop is using its defaults. Automations, agent schedules, usage data, link previews and all AI features except agent sessions are paused until you've checked them.${kept}`,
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
    // Another window can have answered it meanwhile: then there is no button.
    toastKeepFailed(
      failed.error,
      isUnchecked
        ? "Your settings were saved. Choose Keep defaults to try again."
        : "Your settings were saved.",
    );
  });

  const last = useRef({ isUnchecked: false, inSettings: false, failure });
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new kept path updates the text
  useEffect(() => {
    const before = last.current;
    last.current = { isUnchecked, inSettings, failure };
    const newFailure = failure !== before.failure ? failure : null;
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
