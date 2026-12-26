import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  type CommitOptionsRead,
  commitOptionNow,
  useCommitOptions,
  useSaveCommitOption,
} from "@/lib/commit-options/queries";
import type { CommitOptionName } from "@/lib/commit-options/store";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import {
  type PushPlan,
  pushAfterCommitPlan,
  pushSkipReason,
} from "./push-after-commit";
import { type PushSubject, readPushFacts, usePushPlan } from "./push-facts";

/** What the menu, the line, the palette and the commit itself read. */
export interface CommitOptionsControl {
  /** The draft's one-commit flag. */
  skipHooks: boolean;
  /** Remembered per repository; false unless `read` is `"ready"`. */
  signoff: boolean;
  /** As `signoff`. */
  pushAfterCommit: boolean;
  /** What the option will do for the next commit; null while it is off. */
  pushPlan: PushPlan | null;
  /** What the menu plans from, the option on or off. */
  pushSubject: PushSubject;
  read: CommitOptionsRead["status"];
  /** A commit runs in this repository: every option holds. */
  running: boolean;
  setSkipHooks: (on: boolean) => void;
  /** Resolves whether it was saved; a failed save has already been reported. */
  setSignoff: (on: boolean) => Promise<boolean>;
  setPushAfterCommit: (on: boolean) => Promise<boolean>;
  /** Reads the remembered options again after a failed read, else nothing. */
  retryRead: () => void;
  /** The palette's toggles, which answer with a toast since no menu is open. */
  toggleSkipHooks: () => void;
  toggleSignoff: () => Promise<void>;
  togglePushAfterCommit: () => Promise<void>;
}

export function useCommitOptionsControl(
  pushSubject: PushSubject,
  running: boolean,
): CommitOptionsControl {
  const repoPath = pushSubject.repo;
  const queryClient = useQueryClient();
  const skipHooks = useUiStore((s) => s.commitSkipHooks);
  const setSkipHooks = useUiStore((s) => s.setCommitSkipHooks);
  const { read, retry } = useCommitOptions(repoPath);
  const save = useSaveCommitOption(repoPath);
  const signoff = read.options?.signoff ?? false;
  const pushAfterCommit = read.options?.pushAfterCommit ?? false;
  const plan = usePushPlan(pushSubject, pushAfterCommit);

  async function saveOption(name: CommitOptionName, value: boolean) {
    try {
      await save.mutateAsync({ repo: repoPath, name, value });
      return true;
    } catch {
      return false;
    }
  }

  return {
    skipHooks,
    signoff,
    pushAfterCommit,
    pushPlan: pushAfterCommit ? plan : null,
    pushSubject,
    read: read.status,
    running,
    setSkipHooks,
    setSignoff: (on) => saveOption("signoff", on),
    setPushAfterCommit: (on) => saveOption("pushAfterCommit", on),
    retryRead: retry,
    toggleSkipHooks: () => {
      const on = !useUiStore.getState().commitSkipHooks;
      setSkipHooks(on);
      toast.success(
        on
          ? "Hooks will be skipped for the next commit"
          : "Hooks will run for the next commit",
      );
    },
    toggleSignoff: async () => {
      const on = !signoff;
      if (!(await saveOption("signoff", on))) return;
      const repo = repoNameFromPath(repoPath);
      toast.success(
        on
          ? `Commits in ${repo} will be signed off`
          : `Commits in ${repo} won't be signed off`,
      );
    },
    togglePushAfterCommit: async () => {
      const on = !pushAfterCommit;
      if (!(await saveOption("pushAfterCommit", on))) return;
      const repo = repoNameFromPath(repoPath);
      if (!on) {
        toast.success(`Push after commit is off for ${repo}`);
        return;
      }
      // Read here: with the option off, no render had the plan's reads. A hold that
      // will pass doesn't keep the option from working, so none is named.
      const facts = await readPushFacts(queryClient, repoPath);
      // Turned off during that read, "on" would be untrue by now.
      if (commitOptionNow(queryClient, repoPath, "pushAfterCommit") !== true)
        return;
      const live = useUiStore.getState();
      const why = pushSkipReason(
        pushAfterCommitPlan({
          ...facts,
          // The live amend is the open repository's, which can have changed since.
          amending: live.repoPath === repoPath && live.amendingHash !== null,
          offline: false,
          publishing: false,
        }),
      );
      toast.success(
        `Push after commit is on for ${repo}${why === null ? "" : ` (${why})`}`,
      );
    },
  };
}
