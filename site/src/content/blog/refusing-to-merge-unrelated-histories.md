---
title: "Refusing to merge unrelated histories: look before you join them"
description: "Git won't merge two histories that share no commit. Usually that's a new GitHub repo with a README; after a history rewrite, forcing the merge does harm."
pubDate: 2026-12-30
author: theBGuy
pillar: git-safety
tags: ["git", "merge", "pull"]
ogImage: "/og/refusing-to-merge-unrelated-histories.png"
ogImageAlt: "GitDesktop blog card reading “Refusing to Merge Unrelated Histories”, above a terminal running git log --stat origin/main. Under Initial commit it lists three files, .gitignore, LICENSE and README.md, each name lit. Captioned “everything a merge would bring in: GitHub's own first commit”."
---

Three days into a project, you decide it belongs on GitHub. You create the
repository there with a README, a license and a `.gitignore`, add it as `origin`,
and push. Git rejects the push and suggests a pull, and the pull is refused too:

```sh
$ git push -u origin main
To …/timesheet.git
 ! [rejected]        main -> main (fetch first)
error: failed to push some refs to '…/timesheet.git'
hint: Updates were rejected because the remote contains work that you do not
hint: have locally. This is usually caused by another repository pushing to
hint: the same ref. If you want to integrate the remote changes, use
hint: 'git pull' before pushing again.
hint: See the 'Note about fast-forwards' in 'git push --help' for details.
$ git pull origin main
From …/timesheet
 * branch            main       -> FETCH_HEAD
 * [new branch]      main       -> origin/main
fatal: refusing to merge unrelated histories
```

The pull got as far as fetching: `origin/main` now exists in your clone,
and only the merge was refused. If your Git stopped one step earlier, at
"Need to specify how to reconcile divergent branches", the [post on that
message](/blog/reconcile-divergent-branches/) explains the choice Git wants
from you. Choose merge (the Git for Windows installer's default), and the next
pull ends at this refusal.

## Two histories with no shared commit

A merge starts from a commit that both branches contain. Your history begins
with your first commit. GitHub's begins with the commit it made because you
asked for a README. Neither contains a single commit of the other, so there
is nowhere to start, and `git merge-base` finds nothing:

```sh
$ git merge-base HEAD origin/main
$ git log --stat origin/main
commit fba4e612133d22523a58dc0d469da3f94e904158 (origin/main)
Author: Mara Ruiz <mara@example.com>
Date:   Thu Dec 10 11:30:00 2026 -0500

    Initial commit

 .gitignore | 10 ++++++++++
 LICENSE    | 21 +++++++++++++++++++++
 README.md  |  2 ++
 3 files changed, 33 insertions(+)
```

`merge-base` prints nothing at all. The log of `origin/main` shows everything
a merge would bring in: one commit with three files, all from the options you
picked. Since Git 2.9 (2016), `git merge` and `git pull` refuse to join two
such histories unless you say so; before that they merged whatever you named.

## Check what you'd be joining

If `origin` points at the wrong repository (a typo in the URL, a template,
another project of yours), that log lists commits and files you don't recognize,
and a merge would fold that whole project into yours. The log can't tell two
new repositories with the same files apart, though, so read the address too:
`git remote -v` prints it. If it's the wrong one, fix it and fetch again:

```sh
git remote set-url origin https://github.com/you/timesheet.git
git fetch --prune origin
```

`--prune` removes the remote-tracking branches the wrong repository left
behind. If you also ran a plain `git fetch` or `git pull` against it, that
brought its tags too; delete those with `git tag -d`.

When the remote is the wrong repository, don't switch to a rebase to get
past the refusal. `git pull --rebase` doesn't refuse when there is no shared
commit. It replays your commits onto whatever it fetched, and when the two
sides have no file in common it can finish without stopping. Undoing that
rebase can drop edits you haven't committed, so if you have any, copy the
whole folder first. If the rebase stopped on a conflict, `git rebase --abort`
puts your branch and tracked files back as they were. If it finished, run
`git reset --keep ORIG_HEAD` right afterward to do the same.

## Joining two histories on purpose

For the README case, merge the `origin/main` the refused pull already fetched,
and add `--allow-unrelated-histories`. Both sides created `README.md` and
`.gitignore`, so both files conflict, and `LICENSE` arrives as it is:

```sh
$ git merge --allow-unrelated-histories origin/main
Auto-merging .gitignore
CONFLICT (add/add): Merge conflict in .gitignore
Auto-merging README.md
CONFLICT (add/add): Merge conflict in README.md
Automatic merge failed; fix conflicts and then commit the result.
$ git status --short
AA .gitignore
A  LICENSE
AA README.md
```

With no shared version to compare against, Git can't tell which side added
what, so it marks every line the two files disagree on. Edit both files down
to what you want to keep (here, your README and both sets of ignore rules)
and take the conflict markers out. Then finish the merge and push:

```sh
$ git add README.md .gitignore
$ git commit --no-edit
[main e899c71] Merge remote-tracking branch 'origin/main'
$ git push -u origin main
To …/timesheet.git
   fba4e61..e899c71  main -> main
branch 'main' set up to track 'origin/main'.
$ git log --oneline --graph
*   e899c71 (HEAD -> main, origin/main) Merge remote-tracking branch 'origin/main'
|\
| * fba4e61 Initial commit
* ef9d4f9 Add weekly totals
* 3d8ba09 Parse entries
* 5bb1432 Start timesheet CLI
```

The graph shows two first commits joined by one merge. Your branch now
contains GitHub's commit, so the push needs no force, and later pulls
don't need `--allow-unrelated-histories`.

If your branch is called `master`, rename it with `git branch -m main`
before that push. Pushing `master` as it is would leave GitHub with
a second branch beside its `main`. An earlier post covers [why the
two names differ](/blog/src-refspec-does-not-match-any/#main-or-master).

Two other routes work for a repository this new. `git pull --rebase origin main`
replays your three commits on top of GitHub's and gives each a new hash,
which is harmless while nobody else has those commits. It stops on the
same two files at your first commit. Resolve them, `git add` them, run
`git rebase --continue`, and save the commit message it opens. A [force
push](/blog/force-push-without-overwriting-work/) replaces GitHub's commit
with your history, so you lose the license file it held.

## When the other side rewrote history

The refusal also turns up on a team repository after someone rewrites history
from the very first commit. Your teammate Kofi found a database password in
`config/dev.env`, which had been in the billing API since its first commit. Kofi
removed the file from every commit, added a rule to ignore it, and force-pushed.
Your clone still has the old history and one commit you haven't pushed:

```sh
$ git pull
From …/billing-api
 + bd1c969...6fb1fa0 main       -> origin/main  (forced update)
fatal: refusing to merge unrelated histories
```

`(forced update)` is the clue that `origin/main` was replaced, not extended.
The rewrite gave every commit a new hash, the first one included, so the old
history and the new one share nothing. Here `--allow-unrelated-histories`
does real damage. It merges the old commits back in next to their rewritten
copies, and `config/dev.env` comes back with its password. Because the result
contains Kofi's rewritten commits, your next push is an ordinary fast-forward,
so a rule against force pushes doesn't stop it.

Before you run anything else, copy the whole project folder, `.git` included.
The commands below delete `config/dev.env`, because the new history doesn't
track it, and they can drop uncommitted edits and edits made only while
resolving a merge. If you miss anything afterward, it's in the copy.

If you already merged with `--allow-unrelated-histories` and haven't pushed,
undo that now. With uncommitted edits of your own in the folder, or newer
commits on top of the merge, use the [fresh clone][fresh] below. Otherwise,
run `git merge --abort` if the merge stopped on conflicts. If it made a commit,
`git reset --keep HEAD~1` puts your branch back on your own last commit.
Once the bad merge is pushed, the old history is back on the remote, and only
another rewrite takes it out again.

What you want is your one commit on top of the new history, which
`git pull --rebase` gives you. If you have uncommitted edits, other branches
to keep, or a pushed commit that Kofi may not have fetched, start with the
[fresh clone][fresh] instead.

```sh
$ git pull --rebase
Successfully rebased and updated refs/heads/main.
$ git log --oneline
6493c41 (HEAD -> main) Export invoices as CSV
6fb1fa0 (origin/main, origin/HEAD) Ignore local env files
cce904c Validate amounts
f388ac9 Add invoices table
27aa4c3 Add customers endpoint
e9a498e Start billing API
```

Your commit sits on Kofi's rewritten history, and nothing from the old
one came back. Before the fetch, your branch was built on the old tip
of `origin/main`. The reflog of `origin/main` still remembers that tip,
and `pull --rebase` replays only the commits after it. It's the same
fork-point lookup that drops a commit in the [post on a rebase pull deleting
one](/blog/pull-rebase-deleted-your-commit/), and here it keeps yours.

Check two things before you push:

```sh
$ git log --oneline origin/main..
6493c41 (HEAD -> main) Export invoices as CSV
$ git log --full-history --oneline origin/main.. -- ":(top)config/dev.env"
$ git push
To …/billing-api.git
   6fb1fa0..6493c41  main -> main
```

The first command lists what you're about to push, which should be only
your own commits. The second should print nothing. If it lists a commit, the
password file is back in the history you'd push. (`--full-history` includes
commits that a merge can hide, and `:(top)` makes it look from the top of the
repository, whichever folder you're in.) If either looks wrong, don't push,
and take a [fresh clone][fresh] instead.

Then bring `config/dev.env` back from your copy. The new rule keeps
it ignored. If the `config` folder held nothing else, the pull removed
it too, so create it again first. If you pulled without making a copy,
`git restore --source=ORIG_HEAD config/dev.env` right afterward brings back
the last version you had committed.

In a full clone, a rewrite that starts later in history gives no refusal at
all. Had the password been committed last week, the old and new histories
would still share their early commits, and a plain `git pull` would merge the
replaced ones back without stopping. The first check catches this case too,
since those commits show up in `origin/main..`.

None of this makes the old password safe again. It reached the remote with
the first push, and [rewriting history doesn't take it back][secret], so it
has to be changed on the database.

## When your clone has more to save

The rebase suits one branch with a few unpushed commits and no uncommitted
edits. Take a fresh clone instead if the rebase stopped on a conflict, if
you've committed on top of a bad merge, if you have other branches to keep,
or if you had pushed a commit that Kofi never fetched, which the rebase would
drop. Leave the old folder as it is, even with a merge or a rebase stopped
halfway in it, and clone next to it:

```sh
git clone https://github.com/you/billing-api.git billing-api-new
cd billing-api-new
git fetch ../billing-api main
git cherry-pick c7b1f2e
```

`c7b1f2e` is the old hash of the invoice export. Run `git log main` in the old
folder to find yours. If a rebase has just finished there, `main` no longer
holds the old commits, so run `git branch before-rebase ORIG_HEAD` in that
folder first. Then use `git log before-rebase`, and fetch `before-rebase`
in place of `main`. You can list several hashes, oldest first, but pick
only your own commits. The rewritten ones are in the new clone already, and
the old first commit would bring the password back. Leave out merge commits
too, because a pick stops at one. If a pick stops on `config/dev.env`, run
`git rm --cached config/dev.env`, then `git cherry-pick --continue`, or
`--skip` if nothing else was in that commit.

For another branch, run `git switch -c feature --no-track origin/main` and
fetch `feature` in place of `main`. If that branch was on the remote too, talk
to Kofi before you push it, because its copy there needs replacing as well.

A pick brings over only what its commit holds. Edits you never committed,
or made while resolving a merge, stay in the old folder, so redo those by
hand. Then run the same two checks before you push from the new clone. Put
`config/dev.env` in last, from the copy you made (or the old folder, if you
didn't make one), and keep the old folder until you're sure nothing else
in it is needed.

## When a shallow clone hides the shared commit

Branches that do share history can hit the same refusal in a shallow clone.
`git clone --depth 1` and `git fetch --depth 1` keep the newest commits and
cut off their parents, so when the commit two branches share lies below that
cut, Git can't see it. In such a clone `git rev-parse --is-shallow-repository`
prints `true`. You're most likely to meet one in CI, since `actions/checkout`
fetches a single commit by default (`fetch-depth: 0` fetches everything).

Fetching the full history fixes it. In this command and in the check after
it, put the branch you're merging in place of every `main`:

```sh
git fetch --unshallow origin +main:refs/remotes/origin/main
```

Before you merge again, `git log --oneline origin/main..` should list only
your branch's own commits. If older commits from `main` are in the list,
`main` was rewritten, and merging would bring them back. In that case, take
a [fresh clone][fresh] without `--depth`.

`--allow-unrelated-histories` is the wrong fix here too. It merges against
an empty starting point, so files the real merge combines cleanly come up as
conflicts, and a file one branch deleted can come back without a conflict.

## Or don't do any of this

Create the GitHub repository empty, with no README, license or `.gitignore`.
GitHub then shows the commands for pushing an existing repository, and your
first push needs no pull. Or, for your next project, clone the new repository
first and copy your files into it, so your first commit is built on GitHub's.

When a pull or **Update from** another branch meets two unrelated histories,
[GitDesktop](/features/) names them ("main and origin/main share no history") and
gives the next step: **Change remote URL…** for a wrong repository, a terminal
and `--allow-unrelated-histories` for a join you mean, `git fetch --unshallow`
in a shallow clone. The Merge dialog says there's no shared history before you
click, and keeps **Merge** disabled unless your current branch's `mergeoptions`
setting in Git allows the join.

Git doesn't refuse a rebase between unrelated histories, so **Pull with rebase**
and **Rebase current branch…** stop to ask first. The question says how many
commits could be replayed, and a pull's question also gives the upstream's URL.

After a rewrite like Kofi's, with no uncommitted edits and the old tip still
in the reflog, copy the whole folder first, then use **Pull with rebase**.
It replays the commits you hadn't pushed and doesn't ask, so run the same two
checks before you push. If you press plain **Pull** first, its message doesn't
mention a rewrite, so skip the `--allow-unrelated-histories` step it offers.

Git will join any two histories if you insist. Read the other one's log first.

[fresh]: #when-your-clone-has-more-to-save

[secret]: /blog/github-declined-your-push/#gh013-push-protection-found-a-secret
