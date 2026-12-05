import { toast } from "sonner";
import { confirmAppExit } from "@/lib/parked-writes";
import { invoke } from "@/lib/tauri/invoke";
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
 * install, since Windows exits inside it without the backend's exit hook.
 */
export async function installUpdateWithToast(
  update: Update,
  onProceed?: () => void,
): Promise<void> {
  if (installing) return;
  installing = true;
  const id = toast.loading(`Downloading v${update.version}…`);
  // Set once the close-all succeeded: a later failure must say what it stopped.
  let terminalsClosed = false;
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
        onProceed?.();
        // The user already chose to install, so a failed close-all is reported
        // and the install goes on.
        try {
          await invoke<void>("pty_close_all");
          terminalsClosed = true;
        } catch (e) {
          toastError(e);
        }
        return true;
      },
    );
    if (!installed) {
      toast.dismiss(id);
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
    installing = false;
  }
}
