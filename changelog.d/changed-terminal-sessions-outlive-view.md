- **Tasks and agent terminals keep running.** A task on the **Tasks** tab keeps
  going, with its output, while you switch tabs or repositories, one run per
  folder (a linked worktree is a folder of its own). Running tasks show in the
  **Activity** bell's **In progress** list with **Stop**, and a click opens the
  run's folder on its Tasks tab; a run that finishes while you're elsewhere
  stays listed until you see it or dismiss it. Quitting (including `Cmd+Q` on
  macOS) or installing an update asks first while a task runs, and removing or
  renaming a worktree, moving a repository folder to the trash, or removing a
  submodule stops a task running inside it first and names it in the dialog.
  When git is certain to refuse a removal (uncommitted changes, a lock, a
  submodule inside), the task keeps running; otherwise, and for a forced
  remove, the task stops first. If a task can't be stopped, the folder stays
  as it is and the app says why. An agent session's terminal keeps running,
  with its output, across session and tab switches until you keep, discard
  or delete the session.
