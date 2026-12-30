// Tells the user that a damaged app-data file was kept, and where.
import { toast } from "sonner";
import { revealInExplorer } from "@/lib/git/api";
import { storeName } from "@/lib/test-mode";
import { toastError } from "@/lib/toast";

export function noticeStoreSetAside(e: {
  name: string;
  keptAt: string;
  saved: boolean;
}): void {
  const keptFile = e.keptAt.split(/[\\/]/).at(-1);
  const andSaved = e.saved ? " and saved your current data again" : "";
  const withoutApprovals =
    e.saved && e.name === storeName("local-prs.json")
      ? " Local pull requests you approved need your approval again."
      : "";
  toast.warning("Some saved data couldn't be read", {
    id: e.keptAt,
    duration: Number.POSITIVE_INFINITY,
    description: `GitDesktop couldn't read ${e.name}. It kept that file as ${keptFile}${andSaved}.${withoutApprovals}`,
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
