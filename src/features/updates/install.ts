import { toast } from "sonner";
import {
  closeAllTerminals,
  holdTerminalOpens,
} from "@/features/terminal/sessions";
import { confirmAppExit } from "@/lib/parked-writes";
import { holdExitAnnouncements } from "@/lib/stores/taskRun";
import { toastComposedError, toastError } from "@/lib/toast";
import { installUpdate, type Update } from "@/lib/updater";

/** One install at a time: the offer toast and the Settings banner both start
 *  one, and a second press mid-download would download again alongside it. */
let installing = false;

/**
 * Installs an update behind a live progress toast, then relaunches. Shared by
 * the launch check and the Settings "Check for updates" button so the install
 * UX is identical wherever the user starts it. `onProceed` runs once the
 * download is done and the exit confirm (asked only when writes are parked or a
 * task is running) has passed, so a failed download or a declined confirm keeps
 * the caller's offer up. Every terminal process is then closed before the
 * install, since Windows exits inside it without the backend's exit hook: new
 * opens are held and the ones in flight awaited first, so none lands after the
 * close, and a failed close skips the install (the download is kept) and lifts
 * the hold, as any failed install does.
 */
export async function installUpdateWithToast(
  update: Update,
  onProceed?: () => void,
): Promise<void> {
  if (installing) return;
  installing = true;
  const id = toast.loading(`Downloading v${update.version}…`);
  // Set once a close-all stopped something: a later failure must say so.
  let terminalsClosed = false;
  // Written inside the install hook, so typed by assertion: a plain null
  // initializer would narrow them to null for the reads after it.
  let closeFailure = null as { error: unknown } | null;
  let releaseOpens = null as (() => void) | null;
  let releaseAnnouncements = null as (() => void) | null;
  try {
    const installed = await installUpdate(
      update,
      ({ downloaded, total }) => {
        const pct = total ? Math.round((downloaded / total) * 100) : null;
        toast.loading(
          pct !== null
            ? `Downloading v${update.version}… ${pct}%`
            : `Downloading v${update.version}…`,
          { id },
        );
      },
      async () => {
        // Settled while the prompt is open: the download is done, and a spinner
        // at 100% would read as still working.
        const proceed = await confirmAppExit("update", () =>
          toast(`Downloaded v${update.version} — waiting for you to confirm`, {
            id,
            duration: Number.POSITIVE_INFINITY,
          }),
        );
        if (!proceed) return false;
        toast.loading(`Installing v${update.version}…`, { id });
        // Held to the end of the install, since the close's Exit events can
        // land after it answers.
        releaseAnnouncements = holdExitAnnouncements();
        releaseOpens = await holdTerminalOpens();
        const closed = await closeAllTerminals();
        if (!closed.ok) {
          // Windows would exit inside the install with a process still alive.
          closeFailure = { error: closed.error };
          return false;
        }
        terminalsClosed = closed.wasRunning;
        onProceed?.();
        return true;
      },
    );
    if (!installed) {
      toast.dismiss(id);
      if (closeFailure) {
        toastComposedError({
          title: `Couldn't stop running tasks and terminals, so v${update.version} wasn't installed.`,
          errors: [closeFailure.error],
        });
      }
      return;
    }
    // relaunch() restarts the app, so this rarely shows.
    toast.success("Update installed — restarting…", { id });
  } catch (e) {
    toast.dismiss(id);
    if (terminalsClosed) {
      toastComposedError({
        title:
          "Couldn't install the update. Running tasks and terminals were stopped.",
        errors: [e],
      });
    } else {
      toastError(e);
    }
  } finally {
    releaseOpens?.();
    releaseAnnouncements?.();
    installing = false;
  }
}
