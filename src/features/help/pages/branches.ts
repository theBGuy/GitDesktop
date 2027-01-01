import type { GuideSection } from "../content";

export const branchesPage: GuideSection = {
  id: "branches",
  label: "Branches & compare",
  group: "git",
  body: `# Branches & compare

The branch name in the header opens the **branch switcher** ({{kbd:show-branches}}).
When pushing the branch would update an open pull request (merge request on GitLab) in
this repository, that request's number shows under the branch name, with a different icon
for a draft; hover it to read the title. One opened from a fork isn't counted. **Open this
branch's pull request** in the command palette goes to it. A **+1** after the number means
the branch has one more open request; the palette action opens the one shown.

## Read the branch list

- Branches are sorted by most recent commit, with the default branch pinned on top. Each
  row shows two distinct indicators: the branch's own **push/pull state** vs. its upstream
  (↑ commits to push, ↓ commits to pull, plus a marker for a never-published branch and one
  for a branch whose upstream was deleted on the remote — or whose tracked remote is no
  longer configured), and its **+/− divergence vs. the default branch**, written \`+N −M\`
  and labeled with the default branch's name. A branch that still tracks the remote's
  default branch it was started from shows the not-published marker instead of arrows (its
  hover text says when the remote already has a branch of its name, which its context menu
  can track), and a branch tracking a differently named branch names that branch after its
  arrows. A branch marked **Keep local** shows a **kept local** chip, and its markers
  never suggest publishing it.

## Create, rename, archive or delete

- **Create** a branch ({{kbd:new-branch}}), **rename** ({{kbd:rename-branch}}), **delete**
  ({{kbd:delete-branch}}), or **archive** it — archiving hides a branch without deleting
  it, collapsing it into an "Archived" section. The branch you're on, the default branch,
  and a branch checked out in another folder can't be archived (unless you're already
  deleting that worktree); **Unarchive** has no such limit — it works even on the branch
  you're checked out on. When creating, the **Base it on** picker is a searchable list
  grouped into **Local** and **Remote** branches, so you can start from *any* branch — not
  just the one you're on. Typing while the picker is closed opens it and searches.
  Basing on a remote branch (e.g. \`origin/epic/…\`) starts from the remote tip and
  leaves the new branch with **no upstream**, so its first push publishes it under its own
  name — pairs with pushing a branch without switching to it (below).
  Renaming changes only the local name unless you tick the dialog's **Also rename on
  _remote_** box. The box appears for a branch that tracks a branch of the same name on
  one of the repository's remotes and starts unticked when you open the dialog (reopened
  while a rename runs, it shows that rename, ticked and held). It's held, with the reason
  beside it, when that branch is the remote's default branch, when the branch is marked
  **Keep local**, when Git's push settings send the branch to another remote, and while
  another branch is being renamed on its remote. Offline the box can't be ticked; a box
  already ticked renames only here until you're back online, and the line under it says
  so. Ticked, the dialog checks the remote before anything is renamed, and **Rename** is
  held with the reason when, for example, the remote has commits the branch doesn't (pull
  first), already has the new name, or can't be reached. The check also lists the open
  pull or merge requests that use the old name, in the repository and, for a fork, in its
  parent, each with what the rename does to it (a GitHub pull request or GitLab merge
  request is closed; a Bitbucket pull request stays open and loses its source branch).
  When there are any, or one of those repositories couldn't be checked for them, the
  button reads **Rename anyway** and {{key:enter}} in the name field doesn't rename; a
  lookup that fails outright holds the button with the reason instead. Pressing **Rename**
  or **Rename anyway** looks for open requests once more. **Rename** goes ahead only when
  the answer is still clear, and **Rename anyway** only when nothing has turned up that
  the dialog hadn't listed. Otherwise, or when that look fails, nothing is renamed and the
  dialog shows the answer it got (if the dialog is closed or showing another branch by
  then, a notice says the branch wasn't renamed). The rename pushes the new name, then
  deletes the old one only if it hasn't moved since the check; a result that stops partway
  says what is where, and how to finish when the old name is left on the remote. You can
  close the dialog while it runs, and the notice still reports the result. Once the rename
  has started, the branch's row in the branch menu shows **Renaming on _remote_** and holds
  what a push of the branch would hold until it ends; **Rename branch…** stays available
  and reopens the dialog on the running rename.
  Names under \`gd/session/\` are reserved for agent sessions.
  Deleting asks first and removes the branch only at the commit it had when the
  confirmation opened; a branch that changed since is kept. The notice that follows names
  the commit the branch pointed at (**Deleted _name_ (was _abc1234_)**) with a **Restore**
  button for about 15 seconds (when the delete couldn't be added to **Recover lost work**,
  the notice stays open, so a failed Restore can be retried from it, until you close it or
  the branch is restored or can no longer be).
  Restore re-creates the branch at that commit without checking it out, marks it **Keep
  local** again if it was, and doesn't restore its upstream link; if a branch of that name
  exists again, nothing is overwritten. Once the notice is gone, restore it from **Recover
  lost work** (see *Stash*).

## Stop a branch being pushed

- **Keep a branch local.** Tick **Keep local** in a branch's context menu, or toggle the
  current branch with *Turn Keep local on or off for the current branch* in the command
  palette, and GitDesktop{{ai}} and its MCP server{{/ai}} won't push or publish it. Push,
  Publish branch, force push, creating a pull request, publishing a local pull request and
  publishing the repository are held with the reason, the branch's row shows a **kept
  local** chip, and its menu's push and publish items read **(kept local)**. Resolving a
  hosted pull request's conflicts won't push a kept-local branch either: when the pull
  request's head branch is marked here, GitDesktop won't start or finish the resolve. Any
  local branch can be marked, the current and default branch included; marking one that's
  already on a remote stops further pushes, and unticking the item lifts the mark. A
  kept-local branch's menu also offers **Block terminal pushes too…**, which opens a dialog
  that installs a pre-push hook so \`git push\` in a terminal stops as well; *Terminal push
  guard…* in the command palette opens the same dialog, whether or not a branch is kept
  local yet. The hook lives in this clone only, and \`git push --no-verify\` skips it. Once
  it's installed the menu item reads **Terminal push guard (on)…** and the dialog offers
  **Remove hook**.
  When the clone already has a pre-push hook file of its own, keeps its hooks in a custom
  folder, or uses a hook manager, GitDesktop doesn't add one and shows the check to paste
  into your own hook instead (put it above anything else in the hook that reads the
  pushed refs); if a hook from an earlier install is still in the clone, that dialog
  offers **Remove hook** too.
  When the clone's pre-push hook is a link to a file that carries the guard, the dialog
  says so, and installing or removing the guard leaves the link as it is. With lefthook,
  put the check in the one pre-push command or script that sets \`use_stdin: true\`:
  lefthook passes the pushed refs to a single such entry.

## Clean up stale branches

- **Clean up branches** opens from the switcher's menu or the command palette and gathers
  stale branches into one reviewed list. Three toggles choose what it lists, in any mix:
  **Merged** (into the default branch directly, or through a recent pull request where the
  repository's forge connection can supply one, so squash and rebase merges count),
  **Closed PR** (a pull request closed without merging), and **Idle** for 30, 60, or 90 days.
  The dialog opens on **Archive** with all three toggles on and a 60-day idle window.
  Each row names every reason that applies, such as **merged #123**, **closed #45**, or
  **worktree**, and the dialog names pull requests only where it read them. On Git 2.38 or
  later, unless your Git configuration sets a merge driver, \`merge.default\` or
  \`merge.renormalize\`, a branch your history doesn't already call merged is also checked
  against the newer of your local default branch and its remote copy: the row shows whether
  its changes went into the default branch, at its tip or in an earlier commit, or flags
  work the check can't trace there, and a check that can't decide shows nothing. When the
  check is off, the dialog says why. A squash-merged branch reads as merged even after later
  commits edit the same lines, and the badge's explanation names the commit its changes went
  into. To find that commit, the check reads a limited stretch of history and tries only a
  few commits in it, so a branch that split off long ago, or whose files other commits also
  changed, can still be flagged. A branch also reads as merged if the default branch later
  reverted its changes; the badge doesn't mention the revert. A branch that is an older
  version of a merged pull request reads as merged once the pull request's final version
  passes the check, even if a later commit on that pull request undid part of it. Branches
  your own history calls merged start **pre-checked**. While **Idle** is on, idle branches
  do too unless that check flags them; any other listed branch starts checked only once the
  check shows its work went into the default branch, directly or through its merged pull
  request's final version. Turn on **Include branches checked out in a worktree** to list
  branches held by another linked folder. Acting on one removes that worktree first, never
  by force; a worktree row never starts checked; and a worktree that is locked, has
  uncommitted changes, or couldn't be checked is listed but can't be selected. If, when its
  turn comes, the worktree has switched to another branch or is in the middle of a merge,
  rebase, cherry-pick, or revert, it's left in place. Review the list, then **archive** the
  checked branches (reversible) or **delete** them. Deleting asks first, and so does
  archiving when it removes a worktree; the confirmation names how many worktrees it removes
  and how many branches it archives or deletes. The current branch, the default branch,
  and branches checked out in the main workspace are never included (when the default
  branch can't be read, the list stays empty and says why), and deleting skips protected
  branches.{{ai}} An agent session's branch is left out while the session is
  open or the branch has no name of yours. The branch of a session you kept never starts
  checked, and deleting it says that the session can't be resumed without it.{{/ai}} A branch
  that couldn't be archived or deleted stays in the list
  with the reason under its name, ready to retry. Deleting removes each branch only at the
  commit the list showed: a branch that changed since the list loaded is kept, stays
  listed and is checked again. The result notice offers **Restore all** (**Restore** for a
  single branch), which re-creates the deleted branches at their commits, and **Recover
  lost work** lists each one it could record (the notice stays open for any it couldn't). A
  worktree removed along the way isn't restored, only its branch.

{{ai}}## Name a branch with AI

- **Generate a branch name with AI** from your working-tree changes when creating
  or renaming one. Whenever the working tree can't describe the branch being named —
  it's clean, or you're renaming a branch you aren't on — it names it from that
  branch's own committed work instead: its diff and commit subjects vs. the default
  branch. (Creating from a base other than the branch you're on uses your in-progress
  changes only, since the new branch won't carry that committed work.) The suggested
  name follows the prefix convention your own branches show, so it picks up whatever
  prefix you actually use — including no prefix, when bare names are your convention.

{{/ai}}## Switch with uncommitted changes

- Switching with **uncommitted changes** prompts you to bring them along or stash
  and switch. Tick **Reapply after switching** on that prompt to have the stashed changes
  put back for you once the switch lands, with what you had staged still staged; leave it
  unticked and they stay in the stash until you pop them. If bringing changes along
  doesn't work, the prompt returns suggesting **Stash and switch**, with **Bring changes**
  set aside and its reason on hover, and **Reapply after switching** already ticked for
  that switch (an untick you made yourself stands). Your saved choice changes only when
  you tick or untick it yourself. If reapplying them hits conflicts, the files appear in
  **Changes** to resolve and the stash is kept as a backup, which the banner usually
  offers to drop or keep once they're resolved (see *Stash and reapply*).

## Merge, rebase or update

- {{Secondaryclick}} a branch to **merge**, **squash and merge**, **rebase**, or **update it
  from the default branch** ({{kbd:update-from-default}}) — the last *without* checking it
  out. The update brings in the newest base: when your local default branch is behind its
  own upstream (**_origin/…_** in the common case), it merges that upstream tip instead,
  and the menu item and the toast name the tip that was merged. When there's nothing to
  bring in, the current branch included, the toast says it's already up to date. When the
  local default has commits its upstream lacks, the item says how many, and a second item
  offers the upstream. On a branch listed under **Promotion branches** in *Branch rules*,
  that update offer is withheld, since a promotion branch takes its changes through
  promotions; the reason rides the menu item's label, and its own **Update from
  _origin/…_** is unaffected.

## Open a branch's web page

- **View on GitHub** (or **GitLab**, or **Bitbucket**) in a branch's context menu opens
  the branch's page in your browser, on the remote it tracks and under the name it has
  there. A branch in the **Remote** section opens on its own remote. When there's no page
  to open, the item is held and its label says why: the branch is **not published**, was
  **deleted on the remote**, or has **no remote branch** because it tracks something else,
  such as another local branch. As on a commit's menu, it can also say **checking…**,
  **couldn't check the remotes** or **no web page for _remote_**. *View current branch
  on GitHub/GitLab/Bitbucket* in the command palette (palette-only by default; bind a key
  in Settings) opens the page of the branch you're on, or says why it can't.

## Change a branch's base

- **Change base…** — from the switcher's menu or the command palette — rebases the current
  branch onto a *different* branch, for the "I branched off the wrong one" case: pick the
  branch you meant to base on and the branch you actually did, and only your branch's own
  commits move — the wrong base's commits are left behind. A preview lists exactly which
  commits will move before you run it, and any conflicts drop into the resolve flow below.
  Run it with uncommitted changes and it offers to stash them, rebase, and put them back
  (see *Stash and reapply*).

## Update without switching branches

- **Update a branch from its own upstream** without switching to it: when a branch is
  behind the remote it tracks, its context menu offers **Update from _origin/…_**. If the
  remote was rewritten (a rebase or force-push) and every commit here already landed
  upstream under new ids, the item becomes a confirmed **Reset to _origin/…_** instead —
  and when you still have commits of your own on top of a proven rewrite, the update is
  disabled with the reason, since a merge would duplicate the rewritten history. On the
  branch you're on, that reset rewrites your files too, so it stops and names any
  untracked files or folders (ignored ones aside) sitting where the upstream version has
  files; move them aside and run it again. If the branch moved, or you switched onto or
  off it, after you confirmed but before the reset started, or it is checked out in
  another worktree or being rebased or bisected anywhere, the reset leaves it alone and
  says why. A branch you're not on that turns out to be in use at its old tip once the
  reset moves it is moved back, or left reset with what is using it named; a bisect
  started meanwhile doesn't stop the reset by itself, though a worktree still on the
  branch counts as using it. If the reset can't check what is using the branch, or
  can't move it back, it stops and says where things stand. On the
  branch you're on, the reset checks the branch once more just before it
  updates your files: if another Git process has committed on it since the
  reset moved it, the reset stops with your files as they were, and the toast
  says where the branch points now when it can tell. The reset of the branch
  you're on also measures it against its upstream again when you confirm: if
  the upstream moved after the menu opened, or that check can't tell whether it
  still has every commit on the branch, nothing is reset and the toast asks
  you to reopen the branch menu. This is the "just merged a PR — bring the
  default branch current before I switch back" flow; every branch's row shows its own
  push/pull state (↑/↓ vs. its upstream) after a fetch, so the branches with commits
  to pull are visible at a glance, and *Update default branch from its remote* is
  available from the command palette too.
- **While an update runs, its branch is held.** Switching to that branch, renaming or
  deleting it, or starting a second update is turned away with a short message until the
  update completes. Every worktree of the repository sees the same hold. An update a crash
  or a quit cut short doesn't stay in the way: the next update, delete, or reset of that
  branch clears it on the spot, and a background pass catches the rest.
- **A branch checked out in another worktree updates too** — the update runs inside that
  worktree when it's clean and between operations; otherwise the message names the
  checkout and, for your own worktrees, offers to open it.{{ai}} The branch of an open agent
  session isn't updated from here.{{/ai}} Each branch updates on its
  own, so several can run at once.

## Push without switching branches

- **Push a branch without switching to it** — the outbound counterpart: a branch ahead
  of the remote it tracks offers **Push to _its remote/…_** in its context menu — so a
  branch tracking a fork's _upstream_ is pushed there, not to origin. When Git's
  \`branch.<name>.pushRemote\` or \`remote.pushDefault\` names another remote, the item
  pushes there instead and names it (**Push to _fork/…_**); a setting that names no usable
  remote leaves a plain **Push**, which says why when pressed. A branch whose push goes
  to another remote this way has the item whether or not it's ahead of what it tracks,
  held as diverged when it's both ahead and behind. An unpushed or upstream-deleted
  branch offers **Publish**; on a repo with several remotes you pick the destination
  (one **Publish to _…_** item per remote). A branch tracking a differently
  named branch also offers **Publish as _origin/…_** (**Push to _origin/…_ and track it**
  when the remote already has its name), which pushes it under its own name and tracks
  that; one whose push settings send it to another remote doesn't offer it. When the
  tracked branch is the remote's default branch, as for a branch still tracking the
  branch it was started from, that item takes the place of a push into the default branch
  and isn't held while the branch is behind it. On a branch marked **Keep local**, these
  items stay in the menu, held with **(kept local)** on the label, and {{kbd:push-to-origin}}
  says why instead of pushing. None of them checks the branch out or touches your working
  tree, so they work even for a branch checked out in another worktree.
  A publish that would create the branch on the remote asks first, from these items and
  from {{kbd:push-to-origin}} alike: a prompt names the branch and its destination, with
  **Cancel** focused, and the list closes for it if it was open. A branch the remote
  already has (as of the last fetch) just pushes and starts tracking it; when the remote
  has a branch of that name this clone hasn't fetched, at another commit, the publish
  stops, says so, and leaves that branch alone. Otherwise the list stays open while the
  push runs, so you can keep switching and browsing, and the branch's row shows a spinner
  naming where the push is going: **Preparing to push to _…_** while GitDesktop checks
  whether the push creates the branch there, **Publishing to _…_** when it does, and
  **Pushing to _…_** otherwise; a push that your push settings route away from the
  branch's upstream reads **Pushing to _…_** either way. A push from the sync bar may not
  name one, since git's own
  push settings decide where it lands. The row also shows **Preparing to push** while the
  sync bar checks where to publish the branch, and **Pushing from another worktree** while
  another worktree of the repository pushes it; until that finishes, the row's push,
  update, reset, rename, archive, **Keep local** and delete items wait and name the
  reason.
  {{kbd:push-to-origin}} is the keyboard shortcut for pushing to **origin** specifically:
  with the **branches** list open it targets the **highlighted** branch, otherwise the
  **current** one, and pushes or publishes it to origin. A branch that tracks a different
  remote, has diverged, or has nothing to push says so in a short message, and so does one
  whose push settings send it to another remote, naming where it goes; for those, use
  the branch's context menu. The exception is a branch that tracks another remote while
  its push settings send it to origin: it is pushed to origin, unless it has diverged. One
  that tracks a branch with a different name says so too: push the current branch with
  **Push** in the sync bar, or a highlighted one from its context menu. If a branch or
  what it tracks just changed outside the app, the shortcut may ask you to press it again
  while the branch list catches up.

## While a push runs

- **While a push runs, its branch is held.** The pushing branch can't be renamed, deleted,
  archived, reset or updated until the push finishes, and **Clean up branches…**, which
  could remove it, waits too; while it's the current branch it can't be rebased or given a
  new base either. **Undo last commit**, **Reset to commit…**, amending the last commit,
  squashing, **Edit history**, **Edit dates…**, **Cherry-pick to branch…**, and a local
  pull request's merge, **Update branch**, **Finish merge** and **Finish update** are
  turned away with the reason too while the branch they would move is pushing. The
  hold also applies when another worktree of the same repository is the one pushing
  the branch, and the message then says so. While **Publish repository…** pushes the
  current branch, that branch can't be renamed, deleted or archived either, and a rename
  that would also rename on the remote waits for any publish of the repository. A plain
  commit isn't held, and pushes
  started from a terminal{{ai}} or the MCP server{{/ai}} aren't seen. One push runs
  at a time, and anything that would wait behind it holds with the reason: another push or
  publish, merging into the current branch, updating the current branch, deleting a branch
  on a remote, and the sync bar's **Fetch**, **Pull** and **Push**. The branch menu's
  shortcuts say why instead of starting, and so does a press in a menu that was already
  open when the push started. A dialog that was already open checks again when you
  confirm it, so renaming, deleting, archiving or cleaning up branches, resetting a branch
  to its upstream or to a commit, and retrying a pull, merge or rebase from its prompt
  leave the running push to finish.

## Remote branches

- The **Remote** section lists branches on your remotes you haven't checked out locally
  yet — click one to check it out (creating a local tracking branch), or {{secondaryclick}} to
  **Delete on _origin_…**, a server-side delete that removes the branch from the remote for
  everyone (protected names are blocked; it removes the branch only at the commit the app
  had read for it when the confirmation opened, so a branch that changed on the remote
  since is kept; and it can't be undone from the app). It's refused, with nothing deleted,
  when the remote has more than one push address, or a push address GitDesktop can't match
  to the repository it fetches from. It's also refused when GitDesktop can't confirm from
  your clone's fetch settings that the listed branch came from the remote's branch of the
  same name (a pull request fetched as \`origin/pr/5\`, for example).

## The Merge dialog

- The **Merge** dialog previews the result before you commit to it — *fast-forward*, *already
  up to date*, *clean merge*, or *which files will conflict* — worked out in memory without
  touching your files. Telling a clean merge from a conflicting one needs **Git 2.38 or
  later**: on an older Git, two branches that have each moved on get no preview line, and
  **Merge** stays available. **Settings → About** flags a Git older than that. When the
  picked branch shares no history with yours, the dialog says so and holds **Merge**,
  with the reason on the button. The hold lifts only when your branch's merge options
  (\`branch.<name>.mergeoptions\`) allow unrelated histories and the merge isn't limited
  to fast-forwards, and the dialog then says Git will join the two. When only a
  fast-forward-only setting keeps the hold, ticking **Always create a merge commit**
  lifts it. **Rebase** onto such a branch warns the same way and asks before it replays
  every commit, with **Cancel** focused. A **Rebase** whose history check can't answer
  runs nothing and asks you to try again. Two options sit alongside: **Always create a
  merge commit** (no fast-forward), and an **On conflict** strategy — *Stop and let me
  resolve* (default), or *Prefer current* / *Prefer incoming* to auto-resolve
  conflicting changes in one branch's favor (the other side's conflicting changes are
  dropped, so it's used deliberately).

## Stash

**Stash all changes** ({{kbd:stash-all}}) sets your working changes aside; **View
stashes** lists them to apply, pop, or drop (each asks first, and the apply and pop
prompts say whether the stash stays in the list afterwards), and **Pop latest stash**
restores the most recent. A drop only ever targets the stash you picked, even when another
tool adds or drops a stash while the list is open; if the list changes mid-drop, a message
reports the result. Setting changes aside is refused while conflicts are still
unresolved, or while a merge, rebase, cherry-pick or revert is in progress — finish or abort
it first, so a resolution you've already staged can't be swept out of the operation.

**Recover lost work** (in the branch ⋮ menu, or the command palette) opens the
**Recoverable** tab in the stashes dialog, whose title reads **Recover lost work** there
and **Stashes** on the other tab. Its **Deleted branches** list shows each branch you
deleted in GitDesktop with its short commit id, when it was deleted, and a **Keep local**
tag if it was kept local; arrow keys walk it, and **Restore branch** re-creates the
selected one at that commit without checking it out. A row whose commit Git has removed
says it can't be restored and offers **Remove from list**. A row whose name is in use
again is held until you rename or delete that branch; when that branch already sits at
the recorded commit the row says so, and **Restore branch** just clears the entry
(turning **Keep local** back on if it was). If that branch's commit couldn't be read,
the row says so and **Restore branch** stays available: it checks again and overwrites
nothing. The list keeps the newest 50
deletes per repository, and only branches deleted from the branch switcher or **Clean up
branches**: a branch deleted in a terminal{{ai}} or by an MCP client{{/ai}} isn't listed.

Under **Lost stashes**, it scans your repository (with \`git fsck\`) for *orphaned* stashes — uncommitted work a stash once saved that has since fallen out of
**View stashes** (dropped, or abandoned by an interrupted operation) — and lists each one
with a file-by-file diff preview. **Restore to working tree** re-applies the one you pick;
it's non-destructive (it applies the stash, never dropping or committing anything), so you
can safely preview and recover work you thought was gone.

In both tabs, a stash's file list stays up if a background refresh fails, with a line
saying it couldn't refresh and a **Retry**. One that fails to load says why and offers
**Retry**.

**Operation history** (in the branch ⋮ menu, or the command palette) opens a
journal of the *risky* operations GitDesktop runs: local PR merges and local PR branch
updates, cherry-picks, history edits, interactive rebases, and a rebase pull that drops
commits. Each is recorded with the exact branch and commit it started from, and whether
it finished, failed, is paused on conflicts, is still pending, or **ended outside the app**
(a cherry-pick or rebase pull you continued or aborted in a terminal, which the journal
only knows is over). If one of these operations is interrupted (a crash or a restart
mid-op), a calm recovery line appears above the **Changes** list naming what was
interrupted and the state it started from. That notice only informs — it never resets or
continues anything on its own (the git-native **Continue**/**Abort** for an in-progress
merge, rebase, cherry-pick, or revert live in the conflict bar right above it); from it
you can open this history, jump to **Recover lost work** to rescue any
orphaned changes, or dismiss the notice.

## Compare

The **Compare** tab (in the **More ▾** menu by default, or {{kbd:tab-compare}}) lets you
pick a base branch, local or on a remote, and see what the current branch adds: the
commits ahead and behind, and the full three-dot diff a PR would show. The base-branch
picker is searchable (type to filter; typing while it is closed opens it and searches)
and lists your **Local** branches, then a **Remote** group with every remote's
branches: \`upstream\` first, then \`origin\`, then any others.
It hides archived branches, and shows which local branches live in other worktrees plus,
when one has diverged, how far it is ahead of and behind your current branch. A local
branch named like a remote branch (such as \`origin/x\`) is listed as well as that remote
branch, each in its own group, and the closed picker tells the two apart with a **local**
or **remote** mark after the name (the **local** mark shows once that remote branch is
listed). A local branch whose name starts with \`refs/remotes/\` is listed but can't be
picked there. The picker re-reads your remotes and their branches each time it opens. From
here you can jump straight to opening a pull request.

Picking a remote branch fetches that remote once, with a status line across the panel
("Fetching origin…") while it runs. If the fetch fails, or you're offline, a branch
still among your remote branches is compared against that remote's last fetch; the line
says so, and offers **Retry** after a failed fetch. A picked branch that's no longer
among your remote branches says so and offers to fetch its remote (**Fetch origin**, for
a branch on \`origin\`) beside **Pick another branch**; once Compare's own fetch
confirms it, the line says the branch was deleted on that remote. A branch whose remote
was removed offers **Pick another branch**. Picking your own branch's copy on \`origin\`
offers no pull request buttons, and when that copy is your branch's upstream, a line
explains the counts: ahead is what you haven't pushed, behind is what you haven't
pulled.

On a GitHub fork with an \`upstream\` remote, while you're signed in to GitHub, the pull
request button names where the PR goes: an \`upstream\` branch offers
**Create pull request in parent…** and an \`origin\` branch
**Create pull request in your fork…**. Otherwise an \`origin\` branch offers the plain
create button (a merge request on GitLab), and an \`upstream\` branch outside that
setup, or a branch on any other remote, offers none. The create buttons wait for the
fetch and a successful comparison, and stay off while there's nothing ahead to propose
or while the picked branch, or its remote, is gone. **Create local PR…** is offered only
against a local branch. On a GitHub fork with no \`upstream\` remote, the **Remote** group
starts with an **Add upstream remote** row, which adds the remote and fetches it.

The icon button to the right of your branch's name, **Compare on GitHub** (or **GitLab**,
or **Bitbucket**), opens the same comparison in your browser: what the current branch adds
to the picked one, with both as they are on the remote, so commits you haven't pushed
aren't in it. The button is held, with the reason on hover, until you pick a branch and
the remotes have been checked; when either branch isn't on a remote (never published,
deleted there, or tracking something else, such as another local branch); when the two
are on different remotes, or are the same branch on one remote; and when GitDesktop can't
check the branches or remotes, or can't tell the remote's web address. *Compare on
GitHub/GitLab/Bitbucket* in the command palette (palette-only by default; bind a key in
Settings) does the same, and is listed while the button can be pressed.

The diff stays on screen if a background refresh fails, with a line saying it couldn't
refresh and a **Retry**. One that fails to load says why and offers **Retry**.

A commit that carries tags shows them as chips beside its subject in the ahead and behind
lists: the first two by name, then a **+N** whose hover text names them all.

{{Secondaryclick}} any commit in the ahead or behind list for **Checkout commit**,
**Cherry-pick commit**, **Create branch from commit…**, **Create tag…**, **Copy SHA**,
and **View on GitHub** (or **GitLab**, or **Bitbucket**), which opens the commit's page
in your browser (see *Commit actions* in *History & git operations*). Commits in the
ahead list (the ones on your branch) also offer **Revert changes in commit**. On a merge
commit, both Revert and Cherry-pick first ask which parent counts as the mainline.

## Branch rules

**Branch rules…** (in the ⋮ menu) sets local protections — naming patterns, blocked
deletion, allowed merge methods, require-PR, and force-push blocking. They're enforced
inside the app, can be shared with your team via a committed file, and can be imported
from a repo's GitHub branch-protection rules. The same dialog keeps a **Promotion
branches** list: a pull request from a branch you name there carries work onward rather
than catching up, so GitDesktop stops offering to update it from its base. That applies
to the repository's own pull requests — one from a fork keeps the update offer even if
its branch shares the name. The branch switcher reads the same list: on a branch named
there, **Update from _the default branch_** is withheld from the menus and the shortcut,
with the reason on the label, while updating that branch from its own upstream stays
available. In your **Personal** rules, **After merging** starts the merge dialog with
**Delete _branch_ on the remote after merging** ticked in this repository. You can still
untick it for any merge, and the setting doesn't tick it for a pull request from a fork,
the default branch, a promotion branch, an agent session's hidden branch, or a branch a rule
blocks from deletion. Shared rules don't carry it. (For server-side enforcement, use
**Rules** in *Repository settings*.)

## Worktrees

**Worktrees…** manages linked worktrees — extra folders that each check out a different
branch of the same repository, so you can build, test, or review several branches at once
without stashing or switching. Open it from the ⋮ menu, the command palette, or the
**Worktrees…** row in the branch switcher, which shows a count once you have some.
Each row shows when git last did work in that worktree (hover the time for the exact date),
so the ones you've finished with stand out. What the branch switcher can show doesn't limit
this list: one on a detached checkout has no branch row at all, one on an archived branch
sits in the collapsed "Archived" section, and filter text can hide the rest.

### Add or open a worktree

- **Add** a worktree on a new branch (from any base) or an existing one; it's checked out
  into its own folder, by default \`.gitdesktop/worktrees/<branch-name>\` inside the
  repository (slashes in the name become dashes), which is kept out of \`git status\`
  for you (when the main repository is bare, the suggestion is a folder beside it
  instead). The **Full path** line under the folder field shows exactly where it will
  land, and the folder button browses for a different parent. A pull request (a merge
  request on GitLab) can also be checked out into a worktree from its own view, on
  GitHub, GitLab and Bitbucket (see *GitHub PRs*, under *Pull requests*); that worktree
  is listed here too.
- **Open** a worktree to make it the active repository — git commands then run in that
  folder and the window title follows. The header keeps the repository's name, with the
  worktree named beneath it, so you always know which repo you're in. Open the main
  workspace to switch back.

### Rename, lock or delete

- **Rename** a worktree to move its folder to a new name in place; its branch is unchanged.
- **Lock** a worktree (with an optional reason) so it won't be pruned, renamed, or
  removed: renaming needs an unlock first, and deleting asks for a forced confirmation.
  Useful for one on a removable or network drive; **Unlock** to undo. While that drive
  is away, opening the repository keeps an unlocked worktree too, but opening the branch
  menu, **Clean up branches…** or **Worktrees…**, or an action on a branch or worktree,
  can make GitDesktop forget it for good.
- **Delete** a worktree to remove its folder; its branch is kept. The dialog offers to
  **archive that branch after the worktree is removed**, so a branch you're finished with
  drops into the "Archived" section on its own (offered whenever the worktree is on a
  branch other than the default one that isn't already archived — the dialog says so when
  it is). If you check the branch out again before the removal finishes, it stays
  unarchived. A worktree with uncommitted changes, or a locked one, asks before
  force-removing. A folder that Git no longer lists as a worktree asks as well if it still
  holds files, and it is left alone if another Git checkout is in its place. A worktree
  that has another worktree in its folder, or that holds another worktree's Git data,
  isn't removed, by force either: the message names that other one and says what to do
  with it first. Removing a worktree can take a few minutes, and you can close the dialog
  and carry on: the removal keeps a line at the top of the repository view until it
  finishes, its row here reads **Removing…**, and the actions held while it runs say
  *removal in progress*. It runs to completion once started, so there's nothing to
  cancel. The main workspace, and whichever worktree you're currently in, can't be
  renamed or deleted — switch away first. A locked worktree can't be renamed until you
  unlock it.

### Promote a worktree

- **Promote to main workspace** brings a worktree's branch into your main checkout: it
  removes the worktree (a branch can't be checked out in two at once) and checks that branch
  out in the main workspace. The worktree must be clean first; any uncommitted work in the
  main workspace is stashed so the checkout can't be blocked (restore it with *Pop latest
  stash*), and promoting is blocked while the main workspace has a merge, rebase,
  cherry-pick or revert in progress, or unresolved conflicts. Works even on the worktree
  you're currently in. The dialog closes right away and the promote finishes on its own;
  a status line at the top of the repository view names each step (removing the worktree,
  stashing your changes, checking out the branch) until the branch lands in your main
  workspace. For those few moments the main workspace turns away checkouts, pulls, merges,
  rebases, resets, reverts, cherry-picks, undo and history edits, along with branch
  renames and deletes, with a short message, so the promote lands on the branch you chose.

### Repair links after a move

- **Repair links** (footer) re-connects worktrees if you moved or renamed the repository
  folder in your file manager, which otherwise breaks the path each worktree records.

### Where a repository reopens

A repository you leave from one of its linked worktrees reopens in that worktree:
pick it from the welcome screen's **Repositories** list, the header's repository
switcher, or *File → Open Recent* on macOS and you land back where you were.
Leaving from the main workspace is remembered the same way, and GitDesktop keeps
track across restarts. A row that will reopen a worktree shows that worktree's
folder name with a tree icon under its path; hover it for the way back to main.
{{key:shift}}-click the row or press {{key:shift+enter}} to open the main
workspace instead, or {{secondaryclick}} it for **Open in main workspace**, which
heads the menu; {{key:shift+f10}} or the Menu key opens that menu on the
highlighted row. If the worktree has been removed or can't be opened, the main
workspace opens. The row of the repository you're already in still opens its
main workspace, and opening a repository any other way (such as the folder
picker, dropping a folder on the window, the terminal command, a folder's
{{secondaryclick}} menu, a submodule, cloning, My work, or picking a worktree)
goes where you chose.

### Worktrees in the branch switcher

A branch can only be checked out in one worktree at a time, so the list excludes branches
already in use. The **branch switcher** knows this too, and every branch appears there
exactly once: a branch that's checked out in another folder is badged with where it lives
(another worktree, or your main workspace when you're working in a linked one), and
choosing it opens that folder straight away. That badged row owns the checkout, so its
context menu carries the worktree actions as their own group: **Open worktree**
(**Open main workspace** on a main-workspace row), **Copy path**, **Rename worktree…**,
**Lock…**/**Unlock**, **Promote to main workspace…**, and
**Delete worktree…**. The ones a worktree doesn't support are hidden or disabled with the
reason in the label — a main-workspace row drops **Lock…**/**Unlock** and **Promote to main
workspace…** entirely and can't be renamed or removed, a locked worktree has to be unlocked
before it can be renamed or promoted, and one whose removal is already running turns its
actions away until it finishes. Renaming a worktree stops a task running inside it first,
and the rename dialog names that task; if the task can't be stopped, the worktree keeps its
name and the app says why.

The branch's own items read **Rename branch…** and **Delete branch…**, so the two pairs
can't be confused; a deleted worktree leaves its branch behind, and **Delete branch…**
un-disables once the worktree is gone. A branch with a recent non-fork pull request
shows a chip under its name marking the pull request's state, and its context menu adds
**View pull request #…** (**View merge request !…** on GitLab; **View local pull request**
for a local one) to jump straight to it; clicking the chip opens it too. The dropdown's
own action rows say why when one of them is unavailable. When you're in a linked
worktree the switcher reminds you that a branch checkout lands *there* (not the main
workspace) and offers a one-click **Open main workspace**. That action and **Promote
this worktree to main workspace** are in the command palette too.{{ai}}

An agent session's branch that you named carries an **agent session** chip, whose hover
text names the session. While that session is open, the branch is checked out in the
session's own folder, so choosing it here says to keep the session first or go on working
in it there. After you kept the session you can switch to the branch as usual, and
deleting it says that the session can't be resumed without it.{{/ai}}

### What worktrees share

A repository's local pull requests, issues, review history, and per-repo settings are shared
across all its worktrees, so you see the same ones whichever folder you're working in.{{ai}}
Worktrees that AI agent sessions use internally are hidden here.{{/ai}}`,
};
