import type { GuideSection } from "../content";

export const tasksPage: GuideSection = {
  id: "tasks",
  label: "Tasks",
  group: "app",
  body: `# Tasks

Save your own scripts — a release or build flow, say — and run them from inside
GitDesktop, without dropping to a terminal. Open the **Tasks** tab from the **More ▾**
tab menu (its place by default), or from the command palette ({{kbd:command-palette}}).

## Turn on tasks

- **Turn it on first.** Running scripts is off until you enable it — the Tasks tab has an
  **Enable task running** button. Your saved tasks live in GitDesktop's own data on this
  machine and are **never read from a repository**, so opening or cloning a repo can never
  add or run one.

## Create a task

- **Add a task.** Give it a name, an optional one-line description, and pick an
  interpreter — **PowerShell**, **cmd**, **Git Bash**, **bash / sh / zsh**, **Node**,
  **Deno**, **Bun**, **Python**, or **Ruby** (the editor shows which it detected on your
  machine, and where). Then
  either **point it at an existing script** in the repo (it runs the live file, so edits
  take effect on the next run) or write one **inline** — the script's contents, written
  in your chosen interpreter's language (shell for PowerShell or bash, JavaScript for
  Node, and so on).{{ai}} With an AI
  provider connected, **Generate** writes an inline script from a short description, and
  **Analyze with AI** reads the script and fills in the name, description, and the
  arguments it accepts.{{/ai}} Either way it runs in the open repository's folder.

## Choose where a task shows

- **Available in.** A new task belongs to the repository you have open. Switch
  **Available in** to **All repositories** for one you want everywhere (a general
  cleanup script, say), and switch it back at any time from the same editor. For an
  all-repositories task, choosing a script file saves its full path, so it runs the
  same file wherever you are. Switching a task from this repository to **All
  repositories** does the same for a relative script path, and **Keep relative**
  under the field undoes it. Tasks you saved before this choice existed stay
  available in every repository.
- **Tasks from your other repositories.** They stay listed in a collapsed **Other
  repositories** group, each with the repo it belongs to, so nothing you saved goes
  missing. A task's **⋮** menu there offers **Edit** and **Delete**; **Run** waits until
  you open the repository that task belongs to, which its row and the menu both name.

## Give a task arguments

- **Arguments.** A task carries default **arguments** (e.g. \`--preview\`; quote values with
  spaces), and you can **document the arguments** the script accepts — each with a short
  description, like a CLI's \`--help\` — shown as a reference wherever you set arguments.

## Run, stop and rerun

- **Run it.** Click a task, or use **Run a task…** from the command palette. A
  confirm-gated run shows the arguments prefilled and lets you **adjust them for that run**
  (the saved task is untouched) — press {{key:enter}} to run. Runs happen in an **interactive**
  terminal, so a script that prompts you — the next version to release, a yes/no — works,
  and output keeps its colour. **Stop** ends a run and the processes it started; **Rerun**
  starts a fresh one with the same arguments.

## Follow running tasks

- **One run per folder, and it keeps going.** Each repository folder runs one task at a
  time, and a linked worktree counts as a folder of its own, so a build in one worktree and
  a test in another run side by side. A run keeps going, with its output, while you switch
  to another tab or repository; that folder's **Tasks** tab shows it again when you return.
- **Runs in the Activity dock.** The header's **Activity & notifications** bell lists each
  running task under **In progress**, with how long it has run, a **Stop** button (it reads
  **Stopping…** while the task stops), and the repository's name when it runs outside the
  folder you have open; two folders with the same name show enough of their paths to tell
  them apart. Click the row, or press {{key:enter}} on it, to open its folder on the
  **Tasks** tab; its {{secondaryclick}} menu has **Open in new tab** (a middle-click does the
  same) and the row's **Stop** or **Dismiss**. A run that finishes while its Tasks tab isn't showing stays in the list,
  marked exited, failed or stopped, until you open that Tasks tab or dismiss the row.
  While finished runs are listed, the bell shows a check with how many there are; in a
  narrower window the header's bell moves the count to its hover text, and the runs stay
  in its list.

## What stops a task

- **Quitting and updating.** While a task is running, quitting from GitDesktop's tray, its
  macOS menu, or its window with the tray option off, or installing an update, asks first
  and names what is still running. Going ahead stops every running task and terminal. With
  the tray option on, closing the window only hides GitDesktop, and everything keeps
  running. Quitting from the macOS Dock or logging out stops running tasks without asking.
- **Deleting or moving a folder stops its task first.** Removing a worktree (also when
  promoting one or in **Clean up branches**), renaming a worktree, moving a repository
  folder to the trash, or removing a submodule first stops a task running inside that
  folder, and the dialog names the task. If the task can't be stopped, the folder
  stays as it is and the app says why. When git is certain to refuse a removal
  (such as uncommitted changes, a lock, a submodule inside, or, for a submodule, a merge
  or rebase in progress in the repository holding it), the task keeps running; when the
  app can't tell, it stops the task first. A forced remove, where the dialog offers one,
  stops it first too, unless it can't go ahead because another worktree is in the folder
  or, when you remove a worktree, has its Git data there.{{ai}}
  Keeping or discarding an agent session stops a task running in its worktree first. A
  **Keep** that is certain to be refused leaves the task running, for example when it
  would lose edits or when the worktree is on another branch, and so does a **Discard**
  while another worktree is in the session's folder or has its Git data there.{{/ai}}

## Before a task runs

- **Which file it runs.** A task pointed at a script in the repo names the **exact file**
  it resolved in this repository, in the confirmation and again in the running task's
  header, and says so when that file isn't there.
- **Confirm before running.** Each task can ask for confirmation first (on by default) —
  turn it off per task once you trust it (it then always runs its saved arguments). Even
  then, a task pointed at a script in the repo confirms its **first** run in each
  repository, so a path that resolves differently from repo to repo gets a look first.
  Starting a task while another is still running in the same folder asks before it replaces
  it (a run in another folder keeps going): the prompt starts on **Cancel**, and
  {{key:enter}} in its arguments field won't stop the running task, so choose
  **Stop & run** to replace it. The new run starts once the old one has stopped; if it
  can't be stopped, it keeps running and the new one doesn't start.`,
};
