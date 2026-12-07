import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useTabCommands } from "@/features/repo-tabs/use-tab-open";
import {
  releaseFolder,
  runningTasksUnder,
} from "@/features/terminal/session-shells";
import { useAppForm } from "@/lib/form";
import { deleteRepoFolder } from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import { isWindows } from "@/lib/hotkeys/binding";
import { tabWithIdentity } from "@/lib/repo-tabs/list";
import { getRepoTabs, repoTabsRead } from "@/lib/repo-tabs/store";
import { type RecentRepo, repoDisplayName } from "@/lib/settings/api";
import { useRemoveRecentRepo, useSetRepoAlias } from "@/lib/settings/queries";
import { runningTaskRuns, useTaskRunStore } from "@/lib/stores/taskRun";
import { claimWarmRepoShell, useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { useRetained } from "@/lib/use-retained";
import { repoOpenWatermark } from "./useOpenRepoByPath";

/** OS-accurate name for the system trash: "Recycle Bin" on Windows, else "Trash". */
const trashName = isWindows ? "Recycle Bin" : "Trash";

/**
 * Create/change a repo's display alias. Mount with a `key` derived from the
 * target repo so the form reseeds per repo.
 */
export function RepoAliasDialog({
  repo,
  onClose,
}: {
  repo: RecentRepo | null;
  onClose: () => void;
}) {
  const setAlias = useSetRepoAlias();

  const form = useAppForm({
    defaultValues: { alias: repo?.alias ?? "" },
    onSubmit: async ({ value }) => {
      if (!repo) return;
      try {
        await setAlias.mutateAsync({ path: repo.path, alias: value.alias });
        toast.success(
          value.alias.trim()
            ? `${repo.name} is now shown as ${value.alias.trim()}`
            : "Alias removed",
        );
        onClose();
      } catch (e) {
        toastError(e);
      }
    },
  });

  return (
    <Dialog
      open={repo !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="pr-8">
              {repo?.alias ? "Change alias" : "Create alias"}
            </DialogTitle>
            <DialogDescription>
              A display name for <span className="font-mono">{repo?.name}</span>{" "}
              inside GitDesktop. It doesn't rename the folder or the repository.
              Leave empty to remove the alias.
            </DialogDescription>
          </DialogHeader>
          <form.AppField name="alias">
            {(field) => (
              <field.TextField label="Alias" placeholder={repo?.name ?? ""} />
            )}
          </form.AppField>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <form.AppForm>
              <form.SubmitButton>Save</form.SubmitButton>
            </form.AppForm>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Remove a repo from GitDesktop, optionally moving the folder to the OS
 * recycle bin. Closes the repo first when it's the one currently open.
 */
export function RemoveRepoDialog({
  repo,
  onClose,
}: {
  repo: RecentRepo | null;
  onClose: () => void;
}) {
  const removeRecent = useRemoveRecentRepo();
  const { closeTab, closeTabAt } = useTabCommands();
  const repoPath = useUiStore((s) => s.repoPath);
  const closeRepoUnguarded = useUiStore((s) => s.closeRepoUnguarded);
  const openRepo = useUiStore((s) => s.openRepo);
  const [moveToTrash, setMoveToTrash] = useState(false);
  const [busy, setBusy] = useState(false);
  const shownRepo = useRetained(repo);
  const display = shownRepo ? repoDisplayName(shownRepo) : "";
  // Only a move to the trash stops what runs in the folder; removing it from
  // GitDesktop alone leaves its tasks running.
  const running = useTaskRunStore(runningTaskRuns);
  const stoppedTasks =
    moveToTrash && shownRepo ? runningTasksUnder(running, shownRepo.path) : [];

  async function confirm() {
    if (!repo) return;
    setBusy(true);
    const wasOpen = repo.path === repoPath;
    // Pinned at the request, and closed only if that tab still shows this
    // folder once the removal landed.
    const pinnedTab = getRepoTabs().find(
      (t) => normPath(t.path) === normPath(repo.path),
    );
    // With no tab list read yet the view may lack this folder's tab: a removal
    // that pinned none then queues a close of it by folder, on the disk list.
    const unread = !repoTabsRead();
    let trashed = false;
    // Taken at the close, so an open or navigation made during the awaits below
    // retires the failure reopen.
    let noNewerOpen: (() => boolean) | null = null;
    try {
      // Closing the open repo stops its git-status polling, which otherwise
      // keeps spawning subprocesses into the folder and makes the OS abort the
      // move. Removing the open repo should close it either way.
      if (wasOpen) {
        closeRepoUnguarded();
        noNewerOpen = repoOpenWatermark();
      }
      if (moveToTrash) {
        const release = await releaseFolder(repo.path);
        try {
          await deleteRepoFolder(repo.path);
          trashed = true;
          await release.forget();
        } finally {
          release.done();
        }
      }
      await removeRecent.mutateAsync(repo.path);
      const liveTab =
        pinnedTab && tabWithIdentity(getRepoTabs(), pinnedTab.identity);
      if (liveTab && normPath(liveTab.path) === normPath(repo.path)) {
        closeTab(liveTab.identity);
      }
      if (pinnedTab === undefined && unread) closeTabAt(repo.path);
      toast.success(
        moveToTrash
          ? `${display} moved to the ${trashName}`
          : `${display} removed from GitDesktop`,
      );
      setMoveToTrash(false);
      onClose();
    } catch (e) {
      toastError(e);
      // Removal didn't complete and the folder still exists — reopen so the
      // user isn't stranded on the welcome screen, unless they moved on since
      // the close. The `!trashed` guard is deliberate and must stay: once the
      // trash succeeds the folder is gone, so reopening it would fail. (In the
      // rare case the trash succeeds but the subsequent removeRecent write
      // throws, we intentionally leave the stale recents entry rather than
      // reopen a deleted folder — the entry is harmless and self-heals next
      // time the recents list is opened.)
      if (wasOpen && !trashed && noNewerOpen?.()) {
        // Watermark first: claimWarmRepoShell claims, which increments the
        // claims counter, so a watermark read after it always fails.
        const warm = claimWarmRepoShell(repo.path);
        if (warm) {
          await warm.settled;
          if (warm.stillCurrent())
            openRepo({ root: repo.path, name: repo.name });
        } else {
          openRepo({ root: repo.path, name: repo.name });
        }
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={repo !== null}
      onOpenChange={(o) => {
        if (!o) {
          setMoveToTrash(false);
          onClose();
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="pr-8">Remove {display}?</DialogTitle>
          <DialogDescription>
            Removes the repository from GitDesktop. The folder at{" "}
            <span className="font-mono">{shownRepo?.path}</span> is kept unless
            you also move it to the {trashName}.
          </DialogDescription>
        </DialogHeader>
        <label className="flex cursor-pointer items-center gap-2 text-xs">
          <Checkbox
            checked={moveToTrash}
            onCheckedChange={(v) => setMoveToTrash(v === true)}
          />
          Also move this repository to the {trashName}
        </label>
        {stoppedTasks.map((run) => (
          <p key={run.token} className="text-xs text-warning break-words">
            “{run.task.name}” is still running in this folder. Moving the folder
            to the {trashName} stops it.
          </p>
        ))}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={confirm}>
            {busy && <Spinner data-icon="inline-start" />}
            Remove
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
