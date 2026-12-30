---
title: "src refspec main (or master) does not match any: how to fix it"
description: "Git found nothing in your repository by the name you pushed: no commit yet, main where you have master, a CI checkout or a typo. git status shows which."
pubDate: 2026-12-23
author: theBGuy
pillar: git-safety
tags: ["git", "push", "branches"]
ogImage: "/og/src-refspec-does-not-match-any.png"
ogImageAlt: "GitDesktop blog card reading “src refspec main Does Not Match Any”, above two boxes joined by a line that stops at an X. The left box, your repository, lists * master and a lit “main?” in a dashed outline. The right box, origin, reads “not contacted”. Captioned “Git looks for main on your side before it connects”."
---

You've made a repository for a new project, and you're on the last command of
the setup instructions:

```sh
$ git push -u origin main
error: src refspec main does not match any
error: failed to push some refs to '…/frostdates.git'
```

A refspec tells `git push` what to send and where, and `src` is the sending
side: your own repository. Git looked there for something named `main`, found
nothing and stopped. It checks this before it contacts the server, so a new
URL, token or SSH key won't help.

If the push ran in a CI job, skip to [that section](#in-a-ci-job). Otherwise
`git status` shows what your repository has in place of `main`. Take the
first row that fits:

| `git status` says | Why the push failed | What to do |
| --- | --- | --- |
| No commits yet | The first commit failed or was never made | [Make the commit](#no-commit-yet) |
| On branch master, and you pushed `main` | Your branch has the older default name | [Rename it, or push `master`](#main-or-master) |
| On branch main, and you pushed `master` | The instructions use the older default name | [Push `main`, or rename it](#main-or-master) |
| HEAD detached, and you pushed a branch | You're on a commit with no branch | [Give it a branch](/blog/detached-head/), then push that |
| Anything else | The name you typed isn't one of yours | [Compare the names](#a-name-you-dont-have) |

Whatever you asked Git to push is the word after `src refspec`, so the same
table works for a feature branch or a tag. Two rows can be true at once: fix
the first, and the same error comes back for the second. Everything below ran
on Git 2.98, and the error has read the same since at least 2.25.

## No commit yet

In a new repository, a branch doesn't exist until its first commit. On a new
computer that commit often fails, because Git doesn't know who you are:

```sh
$ git add .
$ git commit -m "First commit"
Author identity unknown

*** Please tell me who you are.

Run

  git config --global user.email "you@example.com"
  git config --global user.name "Your Name"

to set your account's default identity.
Omit --global to set the identity only in this repository.

fatal: unable to auto-detect email address (got 'you@laptop.(none)')
```

Nothing was committed, but the rest of the instructions still run, and the
first command to need the commit is the push:

```sh
$ git remote add origin …/frostdates.git
$ git push -u origin main
error: src refspec main does not match any
error: failed to push some refs to '…/frostdates.git'
```

If your instructions include `git branch -M main`, that goes through quietly
as well. Git renames the branch that has no commits, and the push fails all
the same. (Git older than 2.30 refuses, with "refname refs/heads/master not
found". There, run it again after your first commit.)

`git status` still has your files waiting:

```sh
$ git status
On branch master

No commits yet

Changes to be committed:
  (use "git rm --cached <file>..." to unstage)
	new file:   README.md
	new file:   crops.csv
	new file:   frostdates.py
```

That list is what your first commit will hold, and the push sends it to the
server. `git diff --cached` shows what's inside the files (press `q` to leave
it). If one of them holds a password or a key, as a `.env` often does, take it
out before you commit: run `git rm --cached -f .env`, with that file's name,
add the name to a `.gitignore`, and run `git add .gitignore`. The `--cached`
keeps the file on your disk. If the password is inside a file that has to go
to the server, such as your code, delete it from that file instead, and run
`git add` on the file again.

If your commit stopped for a different reason, its own message says which:

- "nothing added to commit but untracked files present": run `git add .`
  first, then check the list in `git status` for passwords and keys, as above.
  `git commit -am` skips files Git hasn't seen before.
- "nothing to commit": the project has no files Git can record. It's empty,
  has only empty folders, or a `.gitignore` excludes everything in it. Add
  a file, or take out the rule that excludes yours, then run `git add .` and
  check the list the same way.
- "Aborting commit due to empty commit message": give it one,
  as in `git commit -m "First commit"`.
- Text that isn't Git's own usually comes from a pre-commit hook.

Some answers suggest `git commit --allow-empty`. That lets Git commit with
nothing staged, and then the push goes through without any of your files.

Once the cause is fixed, commit and push again. If the server already has
branches, check [which name it uses](#main-or-master) before that push. For
the missing identity, it looks like this, with your own name and email address
in place of these:

```sh
$ git config --global user.name "Your Name"
$ git config --global user.email "you@example.com"
$ git commit -m "First commit"
[master (root-commit) 3d53d2c] First commit
 3 files changed, 12 insertions(+)
 create mode 100644 README.md
 create mode 100644 crops.csv
 create mode 100644 frostdates.py
$ git push -u origin main
error: src refspec main does not match any
error: failed to push some refs to '…/frostdates.git'
```

This commit worked, and the push still fails.

## `main` or `master`

The commit's own output names the branch it landed on:
`[master (root-commit) 3d53d2c]`. The instructions push `main`, and the
only branch in this repository is `master`. `git ls-remote origin` lists
the server's branches as `refs/heads/` and a name, and prints nothing for
an empty repository. If the server is empty, or already has a `main`, rename
yours and push again:

```sh
$ git branch -m main
$ git push -u origin main
To …/frostdates.git
 * [new branch]      main -> main
branch 'main' set up to track 'origin/main'.
```

`[new branch]` means the push worked.

If the server has a `master` and no `main`, keep your branch's name and
push that: `git push -u origin master`.

It also happens the other way around: you're on `main`, and the instructions push
`master`. If the server has a `master` and no `main`, run `git branch -m master`
and push again. Otherwise, push the name you have with `git push -u origin main`.

A push that now comes back `[rejected]` with "fetch first" is a different
problem. The server has a commit you don't, often a README the host added when
you created the repository. `git pull --rebase origin main` (or `master`, if
that's what you pushed) puts your commits on top of it, and then the same push
works. If both sides have a `README.md` and they differ, the pull stops on a
conflict. Edit the file down to one version and run `git add README.md`, and
do the same for any other file Git lists. Then run `git rebase --continue`
and save the commit message it opens. If it stops again at a later commit,
repeat those steps. Once Git says "Successfully rebased", run that push again.
If a pull without `--rebase` ended in "refusing to merge unrelated histories",
[its own post](/blog/refusing-to-merge-unrelated-histories/) covers that case.

You'll also see `git push -u origin master:main` suggested. In a push, the name
before the colon is yours and the one after it is the server's (in a fetch,
[the sides are swapped](/blog/update-a-branch-without-checking-it-out/)).
That push works, but by default a plain `git push` afterward stops with "The
upstream branch of your current branch does not match the name of your current
branch". Renaming the branch with `git branch -m main` clears that up.

The name you start with depends on who packaged your Git. Git's own default
is still `master`, and Git for Windows keeps that unless you pick another name
in its installer. The Git that Apple ships with its command line tools is set
to `main`, so the same instructions can work on a Mac and fail on a Windows
laptop. [Git 3.0 will switch the default to `main`][breaking].

## In a CI job

A repository that has had a `main` for years can still fail this way in CI.
Here a release job, started by the tag `v1.2.0`, commits a changelog entry
and tries to push it to `main`:

```sh
$ git commit -am "Update the changelog for v1.2.0"
[detached HEAD 93f0b22] Update the changelog for v1.2.0
 1 file changed, 3 insertions(+)
$ git push origin main
error: src refspec main does not match any
error: failed to push some refs to '…/frostdates.git'
```

The commit's output says `detached HEAD` where a branch name would be:
the job is [on a commit with no branch](/blog/detached-head/). On GitHub,
`actions/checkout` creates a local branch only when a branch started the
run, and only that branch. A run started by a tag, a release or an open pull
request has none, and one started by a push to `feature` has `feature` but
no `main`. Setting `fetch-depth: 0` downloads `origin/main` and still doesn't
give you a `main` of your own.

Check out the branch the job is going to push (if yours is called `master`,
use that name here and below):

```yaml
- uses: actions/checkout@v7
  with:
    ref: main
```

What you get is the latest commit on `main`, which may be newer than the
tag, so build the release itself in a job that checks out the tag. If
`git push origin main` then fails on permissions, look at the job's token.
In a new personal repository it's read-only by default. Put `contents: write`
under `permissions:` in the job that pushes, and the other jobs stay read-only.

GitLab's runner checks out a detached HEAD every time, even in a pipeline
for `main`. There the push is `git push origin HEAD:main`, which sends the
commit you're on. The job's own token can't push until you [allow it in
the project's settings][gitlab].

`HEAD:main` is common advice for GitHub too. On either host, keep it out of
jobs started by a pull request, a merge request or another branch. With enough
history in the checkout (`fetch-depth: 0` on GitHub, the default on GitLab),
that push can put the whole unreviewed branch on `main`, unless `main` is
protected from direct pushes, for example by a rule that [requires a pull
request](/blog/github-declined-your-push/). In a job started by a tag, begin
with `git fetch origin main` and `git switch -C main FETCH_HEAD` instead.
After that, `git push origin main` works even if `main` has moved past the
tag. The job then has `main`'s files, so build the release itself in a job
that stays on the tag.

A deploy server that has no `main` yet needs the full name, as in
`git push deploy HEAD:refs/heads/main`, because from a detached HEAD Git
can't tell whether `main` should be a branch or a tag. An empty server also
refuses a push from a shallow checkout, and both hosts make one by default,
at a depth of 1 on GitHub and 20 in new GitLab projects. For the full history,
set `fetch-depth: 0` on GitHub, or `GIT_DEPTH: 0` under `variables:` on GitLab.

## A name you don't have

`git branch` lists your branches, with a `*` beside the one you're on, and
`git tag` lists your tags. Push a name from those lists: on a branch called
`dev`, that's `git push -u origin dev`. Capitals count, so `Main` and `main`
are different names.

A teammate's branch isn't one of yours until you make a local branch from it. If
you cloned with `--depth` or `--single-branch`, your copy normally follows only
one branch, so first run `git remote set-branches origin "*"` to follow them
all. Then run `git fetch origin`, and the branch shows up in `git branch -a`
as `remotes/origin/teammate`. `git switch --track origin/teammate` makes the
local branch from it. It starts with your teammate's commits, and any you made
on another branch stay there.

If you're pushing a tag you haven't made yet, make it first: `git tag v1.2.0`
puts it on the commit you're on.

## When the name matches more than one

This repository has a branch and a tag that are both called `v1.3`:

```sh
$ git push origin v1.3
error: src refspec v1.3 matches more than one
error: failed to push some refs to '…/frostdates.git'
$ git push origin refs/heads/v1.3
To …/frostdates.git
 * [new branch]      v1.3 -> v1.3
```

The full name says which one you mean: `refs/heads/v1.3` is the branch, and
`refs/tags/v1.3` is the tag.

## Or don't do any of this

Once per computer, set your name and email as above, then the branch name new
repositories start with:

```sh
git config --global init.defaultBranch main
```

After the first commit, `git push -u origin HEAD` pushes the branch you're on
under its own name, so there's nothing to mistype. `HEAD` is Git's word for
where you are now. That push won't warn you if the server uses another name,
so if you're on `master` and the server uses `main`, or the other way around,
[fix that first](#main-or-master).

In a repository with an `origin`, [GitDesktop](/features/)'s **Publish
branch** button makes the same push the first time, so check the name there
too. Before the first commit it's disabled and says why: "Publish branch —
main has no commits yet; make your first commit to publish it". Your name,
email and default branch name are on the **Git** page of its settings, which
saves them to your global Git config.

Git can only push a name it can find on your side.

[breaking]: https://github.com/git/git/blob/v2.98.0/Documentation/BreakingChanges.adoc

[gitlab]: https://docs.gitlab.com/ci/jobs/ci_job_token/
