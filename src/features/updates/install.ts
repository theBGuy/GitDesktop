import { toast } from "sonner";
import { shutdownSessions } from "@/features/agent/api";
import {
  isAtRest,
  reopenAgentSessions,
  useAgentStore,
} from "@/features/agent/store";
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

/** Whether a session of this window works; another window's ends with that window. */
const sessionsRun = () =>
  Object.values(useAgentStore.getState().summaries).some(
    (summary) => !summary.heldElsewhere && !isAtRest(summary),
  );

/** "" when nothing that ran was stopped. */
function stoppedSentence(terminals: boolean, sessions: boolean): string {
  if (terminals && sessions)
    return " Running tasks, terminals and agent sessions were stopped.";
  if (terminals) return " Running tasks and terminals were stopped.";
  return sessions ? " Running agent sessions were stopped." : "";
}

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
 * the hold, as any failed install does. The agent sessions end after them the same
 * way, whatever "Hide AI" says (they run on under it), and can start again unless
 * the app is restarting.
 */
export async function installUpdateWithToast(
  update: Update,
  onProceed?: () => void,
): Promise<void> {
  if (installing) return;
  installing = true;
  const id = toast.loading(`Downloading v${update.version}…`);
  // Set once something that ran was stopped: a later failure must say so.
  let terminalsClosed = false;
  let sessionsStopped = false;
  let sessionsShut = false;
  // Written inside the install hook, so typed by assertion: a plain null
  // initializer would narrow them to null for the reads after it.
  let closeFailure = null as { title: string; error: unknown } | null;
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
          closeFailure = {
            title: `Couldn't stop running tasks and terminals, so v${update.version} wasn't installed.`,
            error: closed.error,
          };
          return false;
        }
        terminalsClosed = closed.wasRunning;
        const wereRunning = sessionsRun();
        // From the call on: a refused one can have ended some of them.
        sessionsShut = true;
        try {
          await shutdownSessions();
        } catch (error) {
          closeFailure = {
            title: `Couldn't stop running agent sessions, so v${update.version} wasn't installed.${stoppedSentence(terminalsClosed, false)}`,
            error,
          };
          return false;
        }
        sessionsStopped = wereRunning;
        onProceed?.();
        return true;
      },
    );
    if (!installed) {
      toast.dismiss(id);
      if (closeFailure) {
        toastComposedError({
          title: closeFailure.title,
          errors: [closeFailure.error],
        });
      }
      return;
    }
    sessionsShut = false;
    // relaunch() restarts the app, so this rarely shows.
    toast.success("Update installed — restarting…", { id });
  } catch (e) {
    toast.dismiss(id);
    const stopped = stoppedSentence(terminalsClosed, sessionsStopped);
    if (stopped) {
      toastComposedError({
        title: `Couldn't install the update.${stopped}`,
        errors: [e],
      });
    } else {
      toastError(e);
    }
  } finally {
    releaseOpens?.();
    releaseAnnouncements?.();
    if (sessionsShut)
      void reopenAgentSessions().catch((error) =>
        toastComposedError({
          title: "Agent sessions can't start again until GitDesktop restarts.",
          errors: [error],
        }),
      );
    installing = false;
  }
}
