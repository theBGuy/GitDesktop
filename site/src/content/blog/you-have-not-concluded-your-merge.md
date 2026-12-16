---
title: "You have not concluded your merge (MERGE_HEAD exists)"
description: "Mid-merge, Git refuses to pull until you commit. With conflicts staged, git stash can end the merge. Commit first; if it did, your resolution is in the stash."
pubDate: 2026-12-16
author: theBGuy
pillar: git-safety
tags: ["git", "merge", "stash"]
ogImage: "/og/you-have-not-concluded-your-merge.png"
ogImageAlt: "GitDesktop blog card reading “You Have Not Concluded Your Merge”, above a terminal. git status says all conflicts are fixed but you are still merging, git stash saves the work in one line, and the next git status, lit, says nothing to commit, working tree clean. Captioned “one stash, and the merge was no longer in progress”."
---

You can't pull in the middle of a merge, and Git tells you why. It turns away
a second merge and `git switch` too. `git stash` goes through, prints the line
it always prints, and the merge you were about to finish is gone.

If `git status` says "All conflicts fixed but you are still merging", the merge
needs only its commit: run `git commit`, then pull. `git merge --abort` throws
the merge away instead. And if a stash already ended the merge, your resolution
is in the stash. If a pull started the merge, pull again if you haven't yet; if
a `git merge` did, rerun it. [The recovery below](#getting-the-resolution-back)
then takes the resolution back out.

## A pull that stopped on a conflict

You and Jonas share tidepool, a small command-line tool that prints a
day's tides. You changed `format_height` to round to one decimal and
committed it as 9a6bec6. Jonas, starting where you did, changed the same
line to add feet and pushed first. Your clone merges when you pull because
`pull.rebase` is `false`, one of the settings in the [post on divergent
branches](/blog/reconcile-divergent-branches/). With none of them set, Git stops
before merging and asks you to pick one. On Git 2.56 the pull goes like this:

```sh
$ git pull
From …/tidepool
   d648e40..9178c9b  main       -> origin/main
Auto-merging forecast.py
CONFLICT (content): Merge conflict in forecast.py
Automatic merge failed; fix conflicts and then commit the result.
```

Git brought in Jonas's commit, 9178c9b. It took his other change (a new station
in `stations.csv`) and stopped on `forecast.py`. You keep both changes, one
decimal and the feet, and stage the file:

```sh
$ git add forecast.py
$ git status
On branch main
Your branch and 'origin/main' have diverged,
and have 1 and 1 different commits each, respectively.
  (use "git pull" if you want to integrate the remote branch with yours)

All conflicts fixed but you are still merging.
  (use "git commit" to conclude merge)

Changes to be committed:
	modified:   forecast.py
	modified:   stations.csv
```

"All conflicts fixed but you are still merging" means the conflicts are
resolved and the merge commit doesn't exist yet. Until `git commit` makes
it, the merge lives in a few files inside `.git`: `MERGE_HEAD` holds Jonas's
commit, the one being merged in, and `MERGE_MSG` the message the merge commit
will get. `git status --short` lists the same two staged files with no sign
of a merge; only the long form says one is pending.

## Why the second pull refuses

Before you commit, Jonas pushes a usage example for the README and
asks you to pull it:

```sh
$ git pull
error: You have not concluded your merge (MERGE_HEAD exists).
hint: Please, commit your changes before merging.
fatal: Exiting because of unfinished merge.
```

The refusal comes ahead of the fetch, so nothing was downloaded and `origin/main`
still points at 9178c9b. `git merge` refuses with the same sentence as a
`fatal:` line, followed by "Please, commit your changes before you merge."
Both mean what the hint says: commit the merge you have, then pull again.

Which refusal you get depends on how far you are. While a file still has
a conflict, a pull says "Pulling is not possible because you have unmerged
files", a merge or a commit gets the same sentence with its own verb, and
even `git stash` refuses. Once every file is staged, Git names `MERGE_HEAD`
instead, and the stash goes through. The exception is a resolution that leaves
every tracked file matching your own commit, staged or not: then `git stash`
says "No local changes to save" and leaves the merge alone.

## Finish, abort or quit

Finishing is `git commit`, or `git merge --continue`, which runs it for you.
Both open your editor on the message Git prepared, and saving it unchanged
makes the merge.

`git merge --abort` resets to the commit you had before the pull, discarding
your resolution and everything the merge brought in. The reset takes anything
staged with it, so if you had edits of your own when you pulled, stage the
conflicted files by name, as in `git add forecast.py`. After a `git add .` that
also staged an unrelated edit, the abort deleted that edit and printed nothing.

`git merge --quit` forgets the merge and keeps every file as it is, so the
next commit has one parent and records no merge. If you run `git switch`
mid-merge, Git refuses with "cannot switch branch while merging" and
suggests `git merge --quit` or `git worktree add`. Only the second keeps the
merge, and the [worktree post](/blog/work-on-two-branches-at-once/) shows
how. `git checkout` is looser than `git switch`. With `-b`, or toward a
branch whose files don't clash with yours, it switches and drops the merge
without mentioning it.

## What `git stash` does to a merge in progress

You'd like Jonas's README change before you commit the merge, so you set the
merge aside the way `git stash` usually sets work aside:

```sh
$ git stash
Saved working directory and index state WIP on main: 9a6bec6 Round tide heights to one decimal
$ git status
On branch main
Your branch and 'origin/main' have diverged,
and have 1 and 1 different commits each, respectively.
  (use "git pull" if you want to integrate the remote branch with yours)

nothing to commit, working tree clean
```

Before the stash, `git status` said all conflicts were fixed and you were
still merging. After it, there is nothing to commit. The stash took both staged
files, reset the working tree to your own commit and deleted `MERGE_HEAD` along
the way, so no merge is in progress anymore. No form of `git stash` mentions
the merge. `git stash -q` prints nothing, and `git stash --keep-index` leaves
both files staged, so `git status --short` shows the same two lines it showed
during the merge, though no merge is left.

Now the pull you wanted goes through:

```sh
$ git pull
From …/tidepool
   9178c9b..6c7b424  main       -> origin/main
Auto-merging forecast.py
CONFLICT (content): Merge conflict in forecast.py
Automatic merge failed; fix conflicts and then commit the result.
```

The conflict you already resolved is back. Your resolution went into the stash:

```sh
$ git stash show --stat
 forecast.py  | 2 +-
 stations.csv | 1 +
 2 files changed, 2 insertions(+), 1 deletion(-)
```

The stash holds both files from the merge, your `forecast.py` and Jonas's
line in `stations.csv`, as ordinary edits on top of your commit. It doesn't
record that they came from a merge. Had you popped it and committed before
this pull, you'd have a commit with one parent, and the pull would raise the
same conflict, your resolved line against Jonas's.

## Getting the resolution back

You're in a merge again, started by the pull that just went through. It
brings in everything the first merge did plus Jonas's README commit, 6c7b424.
The stash holds your answer to the conflict; before you take it, check which
incoming commits touched `forecast.py`. `HEAD..MERGE_HEAD` means the commits
the merge brings in that your branch doesn't have, and the `-- forecast.py`
at the end keeps only those that changed that file:

```sh
$ git log --oneline HEAD..MERGE_HEAD -- forecast.py
9178c9b Show tide heights in feet too
```

The only one is 9178c9b, the commit you resolved before, so your stashed
copy covers everything. If the list also shows a commit you hadn't resolved
before, the stashed copy is missing that commit's change to the file.
Take the file anyway, and after the checkout, edit that change back in
(`git show <hash> -- forecast.py` prints it) and `git add` the file again
before you commit.

The steps below read the newest stash. If `git stash list` shows more than
one entry, first find the one that holds the merge, as [When your setup
differs](#when-your-setup-differs) shows. With several conflicted files,
`git diff --name-only --diff-filter=U` lists them, and the check runs once per
file. Take from the stash only the conflicted files `git stash show --stat`
lists. One it doesn't list has no change in the stash, and checking it out
from the stash would write your own commit's copy over the incoming change,
so resolve that one in place, from its conflict markers, and `git add` it. A
file your resolution deleted, listed or not, can't be checked out: Git says
its pathspec "did not match any file(s) known to git", and `git rm` records
the deletion instead.

Whenever you edit a file by hand before the merge commit, `git add` it again, or
the commit keeps the stash's copy. Before you commit, `git diff --cached` shows
exactly what the commit will record, including anything else the stash had in
a file you took from it, such as a line you added after staging. If you changed
a file after staging it, `"stash^2"` holds the copy you staged (`"stash@{1}^2"`
for the entry below the newest): `git diff "stash^2" stash -- forecast.py`
shows the later change, and `git checkout "stash^2" -- forecast.py`, run in
place of the checkout below, takes the staged copy and leaves the later change
for the last step's pop.

Then take the file from the stash and commit:

```sh
$ git checkout stash -- forecast.py
$ git status
On branch main
Your branch and 'origin/main' have diverged,
and have 1 and 2 different commits each, respectively.
  (use "git pull" if you want to integrate the remote branch with yours)

All conflicts fixed but you are still merging.
  (use "git commit" to conclude merge)

Changes to be committed:
	modified:   README.md
	modified:   forecast.py
	modified:   stations.csv

$ git commit
[main 08e354c] Merge branch 'main' of …/tidepool
```

`git checkout stash -- forecast.py` copies the file from your newest stash
into the working tree and the index, which marks the conflict resolved. `stash`
names the same commit as `stash@{0}` and works unquoted in every shell, while
PowerShell reads the braces in `stash@{0}` as its own syntax unless you quote
them. `git commit` makes the merge once you save the message it opens in your
editor. Take only the conflicted files this way: `git checkout stash -- .`
also writes the stash's copy of every file the stash left unchanged, which
undoes the newer commits' edits to them, like the usage line in the README.

If you changed a file after staging it, run `git diff "stash^2" stash` before
this last step and keep what it prints. Pop can't see a change that put anything
back the way your own commit had it, in that file or another, so after the
pop, redo by hand any change from that output the working tree doesn't have.

Last, pop the stash, then read `git diff HEAD`:

```sh
$ git stash pop
On branch main
Your branch is ahead of 'origin/main' by 2 commits.
  (use "git push" to publish your local commits)

nothing to commit, working tree clean
Dropped refs/stash@{0} (27120fa2d971505c50aa653dd6254bc9ed39aee0)
```

Everything in this stash was already in the merge commit, so pop found
nothing to restore, dropped the entry and left `git diff HEAD` empty. In
general, pop restores whatever the stash holds that the merge commit lacks:
edits of your own, and possibly a line or a whole file the newer commits
removed, staged or not. It can't see a change that put anything back the way
your own commit had it, such as a line of Jonas's you deleted after staging;
the `git diff "stash^2" stash` before this step is there to catch it. After
a pop that goes through, keep your edits, delete the rest again, then run
`git restore --staged :/` (`:/` is the whole repository, from any folder),
which unstages everything and leaves your files as they are. Something pop
staged and you deleted only by hand would otherwise stay in your next commit,
out of sight of `git diff HEAD`.

The graph shows the merge, committed this time with both parents:

```sh
$ git log --oneline --graph -6
*   08e354c Merge branch 'main' of …/tidepool
|\
| * 6c7b424 Add a usage example
| * 9178c9b Show tide heights in feet too
* | 9a6bec6 Round tide heights to one decimal
|/
* d648e40 Add tide formatting
```

## When your setup differs

Each case below covers one way your situation differs from the steps above.
When more than one applies, take them one at a time, reading `git status` and
`git stash list` before each command.

If you popped the stash before pulling again and committed what it restored,
your next pull raises the same conflict. Run the same check, take your
resolution from `HEAD` with `git checkout HEAD -- forecast.py`, edit back
in any change the check found missing, `git add` the file, and commit. The
one-parent commit stays in your history next to the merge.

When the pull instead refuses with "Your local changes to the following files
would be overwritten by merge", part of what pop restored isn't committed.
Run `git stash` (no merge is in progress now, so this one sets edits aside
and nothing else) and pull. Run the same check and take each conflicted file
from `stash` if your resolution isn't committed and from `HEAD` if it is; edit
back in any change the check found missing, and `git add` the file. Commit
the merge, then pop this stash and read `git diff HEAD`, as in the recovery's
last step. With `pull.autostash` on, that pull doesn't refuse: it stashes
the edits itself, prints "Created autostash", and stops on the conflict. Run
`git merge --abort`, which puts the edits back, then follow the same steps.

More than one entry in `git stash list` means the newest may not be the
merge's. A stash you made afterward can sit on top, and so can an autostash.
If the pull that started the merge set your edits aside with `pull.autostash`
or `--autostash`, the `git stash` that ended the merge moves those edits into
the list as an entry of their own. `git stash show --stat "stash@{1}"`, and
so on down the list, shows which entry holds the merge's files. Use that entry
in every step: `git checkout "stash@{1}" -- forecast.py` (quoted so PowerShell
passes the braces through), then after the commit `git stash pop 1` and
`git diff HEAD`. Every drop, and every pop that goes through, renumbers the
entries below it, so run `git stash list` again before each numbered command
and use the number it shows then (`git stash show -p` tells apart two entries
that read the same). An autostash entry holds edits you had before the pull:
once the merge's entry is gone, pop it by its number in a fresh `git stash list`.

If a `git stash pop` stops on a conflict, the merge changed a file the stash
also holds, and the entry stays in the list. A conflicted file with no edits
of your own held only the merge's changes, which the merge commit already
has, so `git checkout HEAD -- stations.csv` puts it back. Resolve any other
file from its markers and run `git restore --staged` on it, which keeps your
edit and clears the conflict. A file the newer commits deleted has no markers:
`git rm` it, or run `git rm --cached` on it to keep your copy as an untracked
file. A file your stash deleted has none either and keeps the merge's copy:
`git add` it to keep that copy, or `git rm` it to delete it. Once `git status`
shows no unmerged paths, and pop didn't print "could not restore untracked
files from stash", drop the entry (`git stash drop`, or `git stash drop 1`
after `git stash pop 1`) and read `git diff HEAD`: a pop that stopped on a
conflict stages the changes it could merge, which plain `git diff` doesn't
show. Then clean up as in the recovery's last step.

## Which operation are you in the middle of?

Cherry-pick, revert and rebase can also stop halfway. `git status` names the
operation, and each has its own way out:

| `git status` says | In progress | Finish | Abort |
| --- | --- | --- | --- |
| You have unmerged paths. / All conflicts fixed but you are still merging. | merge | `git commit` | `git merge --abort` |
| You are currently cherry-picking commit … | cherry-pick | `git cherry-pick --continue` | `git cherry-pick --abort` |
| You are currently reverting commit … | revert | `git revert --continue` | `git revert --abort` |
| You are currently rebasing branch 'main' on … | rebase | `git rebase --continue` | `git rebase --abort` |

A `git pull` with `pull.rebase` set to `true` stops partway through a rebase,
so `git merge --abort` answers "There is no merge to abort (MERGE_HEAD
missing)." and the rebase row applies. After you stage the rebase's
conflicts, a second pull says "cannot pull with rebase: Your index contains
uncommitted changes." and asks you to commit or stash them. Do neither: run
`git rebase --continue`, then pull.

The stash damages the other three too. A cherry-pick or revert that hit a
conflict on its only or last commit is dropped the way the merge was. One that
hit it on an earlier commit keeps going: `git status` still says "Cherry-pick
currently in progress." (or "Revert currently in progress."), and `--continue`
applies the rest without the commit that conflicted. A rebase hides it best.
The stash leaves the rebase running, and `git rebase --continue` prints
"Successfully rebased and updated refs/heads/main." while the commit it was
replaying sits in the stash, gone from the branch.

## Or don't do any of this

Commit the merge first. Once the last conflict is staged, `git commit` is the
only step left, and a pull, a switch or a plain `git stash` before it refuses,
saves nothing, or ends the merge for you.

[GitDesktop](/features/) won't stash in the middle of a merge, rebase,
cherry-pick or revert. When your conflicts are staged, **Stash all changes**,
a stash of selected files and **Stash and switch** stop with "Can't stash
while a merge, rebase, cherry-pick or revert is in progress — finish or abort
it first." While conflicts remain unresolved, they ask you to resolve them first.

The merge you haven't committed is one hash in `MERGE_HEAD`, and more than
one command will erase it without asking.
