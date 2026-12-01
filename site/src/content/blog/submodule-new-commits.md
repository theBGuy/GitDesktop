---
title: "After git pull, a submodule's 'new commits' can mean you're behind"
description: "After a pull, git status can say a submodule has new commits while its folder is behind. How to tell which way before git add or commit -a records the change."
pubDate: 2026-12-02
author: theBGuy
pillar: git-safety
tags: ["git", "submodules", "pull"]
ogImage: "/og/submodule-new-commits.png"
ogImageAlt: "GitDesktop blog card reading “A Submodule's New Commits Can Mean You're Behind”, above a terminal running git commit -am with the message Add a holiday banner. Its summary line, 2 files changed, 2 insertions(+), 1 deletion(-), has “2 files changed” lit. Captioned “one file edited, and the record of tokens went back too”."
---

Noor bumped the design tokens yesterday afternoon. You pull this morning,
and the one file that changed is a folder you've never edited:

```sh
$ git pull
From …/storefront
   fa6720b..234d5d5  main       -> origin/main
Fetching submodule tokens
From …/tokens
   f509f2f..b09ed44  main       -> origin/main
Updating fa6720b..234d5d5
Fast-forward
 tokens | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)
$ git status
On branch main
Your branch is up to date with 'origin/main'.

Changes not staged for commit:
  (use "git add <file>..." to update what will be committed)
  (use "git restore <file>..." to discard changes in working directory)
	modified:   tokens (new commits)

no changes added to commit (use "git add" and/or "git commit -a")
```

`git status` says `tokens` has new commits, and Git's hints around the line
suggest `git add`, `git commit -a` or `git restore`. Hold off on all three
until you know which way those commits point.

## One line for two directions

`tokens` is a submodule: a separate repository checked out inside this
one, the storefront. The storefront doesn't store the submodule's files.
It records the hash of one `tokens` commit, and the `tokens` folder holds
whichever commit the submodule has checked out. `git status` compares the
record with the folder and prints `(new commits)` whenever they differ,
without saying which one is ahead.

The pull did half the job. It moved the storefront's record to Noor's commit
and fetched that commit into the submodule (the `Fetching submodule tokens`
line), but it left the folder checked out where it was. The folder is
behind. A plain `git diff` doesn't say so; `--submodule=log` does:

```sh
$ git diff
diff --git a/tokens b/tokens
index b09ed44..f509f2f 160000
--- a/tokens
+++ b/tokens
@@ -1 +1 @@
-Subproject commit b09ed4424cf15530eeae79c8ef0f1b13ab7efdc0
+Subproject commit f509f2f7a0ffb86225490f3e4167439e5e3638f5
$ git diff --submodule=log
Submodule tokens b09ed44..f509f2f (rewind):
  < Darken the focus ring for contrast
```

`git diff` shows the change you'd stage, from the recorded `b09ed44` to
the checked-out `f509f2f`. The log form lists the commits between them.
`(rewind)` and the `<` line mean the record has a commit the folder lacks:
Noor's. When the folder is ahead, the same command lists the commits
only the folder has on `>` lines, with no `(rewind)`. When each side
has commits the other lacks, you get both kinds of line and three dots
between the hashes.

With `git config status.submoduleSummary true`, `git status` lists the
commits too, under a heading of their own and marked with the same `<` and
`>`, and `git config diff.submodule log` makes the log form the default
for `git diff`, so you can drop the flag. Both settings change only
what Git prints.

## Committing the rewind

Both staging hints would record that rewind. You finish a banner and commit
it the usual way:

```sh
$ git commit -am "Add a holiday banner"
[main 3062c70] Add a holiday banner
 2 files changed, 2 insertions(+), 1 deletion(-)
$ git diff --submodule=log HEAD~1 HEAD -- tokens
Submodule tokens b09ed44..f509f2f (rewind):
  < Darken the focus ring for contrast
```

You edited one file, and two changed. The second is the storefront's
record of `tokens`, set back to the commit in your folder. Once you push,
everyone who pulls gets that record and loses Noor's update. `git add .`,
`git add -A` and `git add tokens` stage it the same way. The remaining
hint, `git restore tokens`, exits cleanly and leaves the folder as it was,
unless you add `--recurse-submodules` or turn on the `submodule.recurse`
setting covered below: then it checks out the recorded commit and discards
uncommitted edits inside `tokens`.

To undo it, restore the record from the commit before the banner. You
haven't pushed, so amend:

```sh
$ git restore --source=HEAD~1 --staged tokens
$ git commit --amend --no-edit
[main 5d8e629] Add a holiday banner
 Date: Tue Dec 1 09:30:00 2026 -0500
 1 file changed, 1 insertion(+)
```

`HEAD~1` is that commit while the banner is your latest commit.
If you've committed since or already pushed, skip the amend.
`git log --oneline -- tokens` lists the commits that changed `tokens`,
newest first. While the banner is at the top, its hash followed by `~1`
names the source to pass to `--source=`; then record the fix in a new commit
with `git commit -m`, because `-a` would stage the folder's old commit again
and undo the restore. If a later commit sits above the banner, the record
moved again after it: `git show --submodule=log` with that commit's hash
shows which way, so check it before you pick a source. `git revert` would
take the banner out along with the rewind.

## Bring the folder up to the record

Neither repair touches the folder, so `tokens` still shows
`(new commits)`. `git submodule update tokens` checks out the commit the
storefront records for it:

```sh
$ git submodule update tokens
Submodule path 'tokens': checked out 'b09ed4424cf15530eeae79c8ef0f1b13ab7efdc0'
$ git status
On branch main
Your branch is ahead of 'origin/main' by 1 commit.
  (use "git push" to publish your local commits)

nothing to commit, working tree clean
```

Run it when the log form shows only `<` lines, and name the submodule:
without a path, it runs the same update in every other submodule, which
by default moves any whose folder differs from its record. If the log form
also shows `>` lines, the folder has commits the record lacks (yours, or
ones you checked out from the tokens repository), and the update moves the
folder off them to a detached HEAD at the recorded commit. Yours stay on
their branch if you made one; if you committed straight onto a [detached
HEAD](/blog/detached-head/), run `git reflog` inside `tokens` to find them.

When both kinds show up and the `>` commits are yours, first put
them on a new branch if they're on a detached HEAD or a shared branch
such as `main`: inside `tokens`, run `git switch -c <branch>`. Then
`git submodule update --merge tokens` merges the recorded commit into
your branch, and the log form shows only `>` lines. If it stops on a
conflict, resolve it inside `tokens` and commit there. Push that branch
with `git push -u origin <branch>` inside `tokens` before you record the
result. If the `>` commits came from a branch you checked out to try,
`git submodule update --checkout tokens` moves the folder off it and leaves
the branch as it was.

Uncommitted edits inside `tokens` stay put when the update doesn't touch
their files. If it would overwrite one, the update refuses and changes
nothing, and when it runs as a checkout, its `--force` option discards
them. Add `--init` when a pull brings a submodule your clone has never
checked out, and `--recursive` when submodules have submodules of their
own. If the repository's `.gitmodules` or your config sets an `update` mode
for the submodule (your config wins when both do), the command follows it,
with or without `--remote`: `none` prints `Skipping submodule 'tokens'`
and leaves the folder alone, and `rebase` or `merge` run in place of
the checkout. An option on the command line overrides the mode, so
`git submodule update --checkout tokens` does the checkout shown here, and
`--merge` merges even under `none`.

## When the new commits are yours

The same line means the opposite once you move the submodule yourself. Noor
added a color to the tokens repository without bumping the storefront, so
after lunch you bump it:

```sh
$ git submodule update --remote tokens
From …/tokens
   b09ed44..5369f01  main       -> origin/main
Submodule path 'tokens': checked out '5369f01f23c7318abf0f532b25e89c6f80f87cd7'
$ git status
On branch main
Your branch is ahead of 'origin/main' by 1 commit.
  (use "git push" to publish your local commits)

Changes not staged for commit:
  (use "git add <file>..." to update what will be committed)
  (use "git restore <file>..." to discard changes in working directory)
	modified:   tokens (new commits)

no changes added to commit (use "git add" and/or "git commit -a")
$ git diff --submodule=log
Submodule tokens b09ed44..5369f01:
  > Add a disabled-state color
$ git commit -am "Bump tokens for the disabled-state color"
[main 16982cf] Bump tokens for the disabled-state color
 1 file changed, 1 insertion(+), 1 deletion(-)
$ git push
To …/storefront.git
   234d5d5..16982cf  main -> main
```

`--remote` checks out the newest commit on the branch the submodule tracks,
ignoring the record. `git status` prints this morning's line again. The log
form is what changed: a `>` line and no `(rewind)`. The folder is ahead, and
recording it is the point, so `git commit -a` does the right thing here. The
push carries the banner along with it.

If the commit in the folder is one you made inside `tokens`, push it to
the tokens repository first. A storefront record that names a commit only
your laptop has stops your teammates' next `git pull` with an error about
that commit, and their storefront stays where it was until that commit is
published. `git config push.recurseSubmodules check` makes your own push
refuse in that case.

## Let the pull move the folder

`git pull --recurse-submodules` runs the update for every submodule after
the merge. Noor raised the contrast on muted text later in the day:

```sh
$ git pull --recurse-submodules
From …/storefront
   16982cf..9e22544  main       -> origin/main
Fetching submodule tokens
From …/tokens
   5369f01..3caefc3  main       -> origin/main
Updating 16982cf..9e22544
Fast-forward
 tokens | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)
Submodule path 'tokens': checked out '3caefc37e9cdc7974576e847a40e7e2fade5f8ba'
$ git status
On branch main
Your branch is up to date with 'origin/main'.

nothing to commit, working tree clean
```

The `Submodule path` line is that update. It ignores any `update` mode, and
it moves every submodule whose folder differs from its record, including
one where you've committed on a branch. When an edit inside `tokens` blocks
it, the pull has already merged the storefront: Git prints the refusal,
and `git status` shows `(new commits, modified content)`. Read to the end
of the output before you commit. If your pulls rebase (`pull.rebase` or
`--rebase`), the `Submodule path` line reads `rebased into` instead: your
own `tokens` commits stay on top of the record, and a conflict there stops
partway with the storefront already moved.

`git config submodule.recurse true` makes a plain `git pull` do the same. It
also carries `git switch`, `git checkout`, `git restore`, `git reset --hard`
and `git push` into submodules. In tests on Git 2.34, 2.39, 2.43, 2.51,
2.53 and 2.56, switching to a branch that records a different `tokens`
commit threw away an uncommitted edit inside the submodule with no
error, even though the edited file was the same in both commits. If
you turn it on, stash inside the submodule, or commit there on a branch
(`git switch -c <name>` first), before you change branches or restore
`tokens` in the storefront.

## Or don't do any of this

[GitDesktop](/features/) tags the `tokens` row in Changes as **Submodule**,
and the row's own words, *commit changed*, have no direction either. Select
it and the app does the `--submodule=log` reading: Noor's commit appears
under *Commits no longer included · b09ed44 → f509f2f*, and a line under the
list says what staging the row would do:

> Stage this row to move this repository's record back to f509f2f.

On your own bump the same line reads *forward to*. **Stage all**
includes that row like any other, so read the line before you use it. In
**Submodules…** (the ⋮ menu or the command palette), **Update** on a row
checks the folder out at the recorded commit, and the row's **Update to
latest** makes the `--remote` move, which arrives in Changes for you to
review and stage. Both follow the submodule's `update` mode, as above; with
`none`, the row stays as it is.

`(new commits)` has no arrow; `--submodule=log` draws one.
