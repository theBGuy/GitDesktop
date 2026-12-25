// Tells the user that a damaged app-data file was kept, and where.
import { toast } from "sonner";
import { revealInExplorer } from "@/lib/git/api";
import { toastError } from "@/lib/toast";

const WHAT_NOW = {
  saved: "saved your current data again",
  startedNew: "started a new one",
};

export function noticeStoreSetAside(e: {
  name: string;
  keptAt: string;
  saved: boolean;
}): void {
  const keptFile = e.keptAt.split(/[\\/]/).at(-1);
  const whatNow = WHAT_NOW[e.saved ? "saved" : "startedNew"];
  toast.warning("Some saved data couldn't be read", {
    id: e.keptAt,
    duration: Number.POSITIVE_INFINITY,
    description: `${e.name} was damaged. GitDesktop kept it as ${keptFile} and ${whatNow}.`,
    action: {
      label: "Show file",
      onClick: (event) => {
        // Keeps sonner from closing the toast on this click.
        event.preventDefault();
        event.currentTarget.blur();
        void revealInExplorer(e.keptAt).catch(toastError);
      },
    },
  });
}
