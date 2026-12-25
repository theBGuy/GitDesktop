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

const NOTICE = "settings-reset";
/** sonner removes a toast 200 ms after it was closed, with whatever took its id by then. */
const EXIT_MS = 300;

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
  const isUp = useRef(false);
  const closedAt = useRef(Number.NEGATIVE_INFINITY);
  const isKeeping = useRef(false);
  /** The failed answer still to be told. */
  const owed = useRef<Failure | null>(null);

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
    toast("Your settings were reset", {
      id: NOTICE,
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
      onDismiss: () => {
        isUp.current = false;
        closedAt.current = performance.now();
      },
    });
  });

  const show = useEffectEvent(() => {
    if (isUnchecked) raise();
    if (!owed.current) return;
    const { error } = owed.current;
    owed.current = null;
    // Another window can have answered it meanwhile: then there is no button.
    toastKeepFailed(
      error,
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
    const isNewFailure = failure !== before.failure;
    if (isNewFailure) owed.current = failure;
    if (isUnchecked !== before.isUnchecked) void rereadSettings(client);
    if (!isUnchecked) {
      if (before.isUnchecked) toast.dismiss(NOTICE);
      show();
      return;
    }
    if (
      !before.isUnchecked ||
      (inSettings && !before.inSettings) ||
      isNewFailure
    )
      isUp.current = true;
    if (!isUp.current) return;
    const wait = closedAt.current + EXIT_MS - performance.now();
    if (wait <= 0) {
      show();
      return;
    }
    const timer = setTimeout(() => show(), wait);
    return () => clearTimeout(timer);
  }, [isUnchecked, inSettings, failure, keptAt, client]);

  return null;
}
