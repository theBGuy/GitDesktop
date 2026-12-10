---
title: "GH001 and GH013: why GitHub declined your push"
description: "A GH001 or GH013 error means GitHub declined your push before the branch moved. How to read it, then get past a large file, a committed secret or a branch rule."
pubDate: 2026-12-09
author: theBGuy
pillar: git-safety
tags: ["git", "github", "push"]
ogImage: "/og/github-declined-your-push.png"
ogImageAlt: "GitDesktop blog card reading “GitHub Declined Your Push”, above three lines that pair GitHub's error codes with their messages: GH001, Large files detected; GH013, GITHUB PUSH PROTECTION; GH013, Changes must be made through a pull request. Captioned “three declined pushes, and nothing landed from any of them”."
---

You recorded a five-minute walkthrough of the app this morning, committed it with
a page that links to it, fixed a tag bug, and pushed. GitHub sends the push back:

```sh
$ git push
remote: error: Trace: 06c1d12d6fd41f3879d7715fb4d6c16646f16b6a422874fb0a8ace9cd9d80f95
remote: error: See https://gh.io/lfs for more information.
remote: error: File media/walkthrough.mp4 is 120.00 MB; this exceeds GitHub's file size limit of 100.00 MB
remote: error: GH001: Large files detected. You may want to try Git Large File Storage - https://git-lfs.github.com.
remote: pre-receive hook declined
To https://github.com/theBGuy/field-notes.git
 ! [remote rejected] main -> main (pre-receive hook declined)
error: failed to push some refs to 'https://github.com/theBGuy/field-notes.git'
```

The `remote:` lines come from GitHub, and they hold the reason. Skip the
`Trace` line. The `File` line names the file and its size against a 100 MB
limit, and `GH001` is GitHub's code for that large-file check.

The last three lines are Git's. `[remote rejected]` means GitHub received your
commits and declined them, and `pre-receive hook declined` says the check ran
on GitHub before any branch moved.

If your message says `GH013` instead, skip to [push
protection](#gh013-push-protection-found-a-secret) or [rules that require
a pull request](#gh013-a-rule-that-requires-a-pull-request).

## Nothing landed on GitHub

Nothing moved: `origin/main` is where it was, and Git still counts your
commits as unpushed:

```sh
$ git status
On branch main
Your branch is ahead of 'origin/main' by 2 commits.
  (use "git push" to publish your local commits)

nothing to commit, working tree clean
```

That keeps the fix cheap. The commits exist only on your machine, so you can
rewrite them and send them with a plain `git push`.

A line that says `[rejected]` without `remote` is a different case. There,
Git stopped before sending anything, after comparing the remote's branch
with yours. The [force push](/blog/force-push-without-overwriting-work/) and
[`pull --rebase`](/blog/pull-rebase-deleted-your-commit/) posts cover that case.

## GH001: a file over 100 MB, in any commit

[GitHub's documentation][large-files] sets two sizes. GitHub declines a push
that carries a file larger than 100 MiB, and it warns about files larger than
50 MiB but accepts them. Its messages say MB where the documentation says
MiB, and Git LFS counts in decimal megabytes, so the same video shows as 126
MB in the LFS output further down.

Both ways past it, taking the file out or moving it to Git LFS, start from a
clean working tree, a file that kept one name, and no other remote with the
declined commits. If yours differs, or you already deleted the file with a plain
`git rm`, read [When your setup differs](#gh001-when-your-setup-differs) first.

If the video should stay in the repository, go to [Keep the file in Git
LFS](#gh001-keep-the-file-in-git-lfs) before you commit anything else.

You untrack the video, add `media/walkthrough.mp4` to `.gitignore` in your
editor, commit, and push again. (In Windows PowerShell 5.1, `>>` would add
that line in UTF-16, which Git can't read.)

```sh
$ git rm --cached media/walkthrough.mp4
rm 'media/walkthrough.mp4'
$ git add .gitignore
$ git commit -m "Stop tracking the walkthrough video"
[main 955494a] Stop tracking the walkthrough video
 2 files changed, 1 insertion(+)
 delete mode 100644 media/walkthrough.mp4
$ git push
remote: error: Trace: 55efa67fa343c678c328ad7a73893f4f0c3bba20a0fbc6d2b86b43d65f978a73
remote: error: See https://gh.io/lfs for more information.
remote: error: File media/walkthrough.mp4 is 120.00 MB; this exceeds GitHub's file size limit of 100.00 MB
remote: error: GH001: Large files detected. You may want to try Git Large File Storage - https://git-lfs.github.com.
remote: pre-receive hook declined
To https://github.com/theBGuy/field-notes.git
 ! [remote rejected] main -> main (pre-receive hook declined)
error: failed to push some refs to 'https://github.com/theBGuy/field-notes.git'
```

GitHub declines the push again. GitHub checks every commit in it, and the
commit that added the video, two commits back, is still there. The new commit
removes the file only from the tip. Keep that untrack commit anyway, because
it stops the rewrite below from deleting the video from your folder.

## GH001: take the file out of every declined commit

`git filter-branch` rewrites a range of commits, and its `--index-filter` runs
a command against each commit's files without checking them out:

```sh
$ git filter-branch -f --prune-empty --index-filter "git rm --cached --ignore-unmatch 'media/walkthrough.mp4'" -- HEAD --not --remotes
WARNING: git-filter-branch has a glut of gotchas generating mangled history
	 rewrites.  Hit Ctrl-C before proceeding to abort, then use an
	 alternative filtering tool such as 'git filter-repo'
	 (https://github.com/newren/git-filter-repo/) instead.  See the
	 filter-branch manual page for more details; to squelch this warning,
	 set FILTER_BRANCH_SQUELCH_WARNING=1.
Proceeding with filter-branch...

Rewrite 3f47b5f1f75693692d9808b7840d07101b81ce2a (1/3) (0 seconds passed, remaining 0 predicted)    rm 'media/walkthrough.mp4'
Rewrite 28577863f81fa6cbead95876fd56c84fc272a87e (2/3) (0 seconds passed, remaining 0 predicted)    rm 'media/walkthrough.mp4'
Rewrite 955494aa8e17447b051433df140b7bd8e7fb4c37 (3/3) (1 seconds passed, remaining 0 predicted)
Ref 'refs/heads/main' was rewritten
```

Reading the command from the end:

- `-- HEAD --not --remotes` picks the commits on your current branch that no
  remote-tracking branch has, which are the ones in the declined push. Commits
  GitHub already has keep their hashes.
- `git rm --cached --ignore-unmatch 'media/walkthrough.mp4'` takes the file out
  of each of those commits. `--ignore-unmatch` lets it pass over commits that
  never had the file, and the single quotes keep a path with spaces in one piece.
- `--prune-empty` drops any commit left with no changes, such as one that
  added nothing but the file.
- `-f` lets it replace the backup ref a previous run left (more on
  that ref below).

The `rm` at the end of the first two `Rewrite` lines marks the two commits
that had the file. Git prints that warning on every run, then waits ten seconds
before it starts. The tool it points to, `git filter-repo`, is a separate
install, and it's the one GitHub's documentation recommends.

In tests on Git 2.56.0, the shorter route, a soft reset to the commit before
the first declined one plus a fresh commit, flattened a merge of `origin/main`
into your own commit. It also failed on a first push to an empty repository.
`filter-branch` handled both.

Afterward the log has the same commits under new hashes, except `3c40cfb`,
which GitHub already had. The video is still in `media/`, marked `!!` as
ignored, and the push goes through:

```sh
$ git log --oneline
6b16b3d Stop tracking the walkthrough video
ca0e37e Match tags case-insensitively
b010cdd Add a walkthrough page and video
3c40cfb Start field-notes
$ git status --short --ignored
!! media/
$ git push
To https://github.com/theBGuy/field-notes.git
   3c40cfb..6b16b3d  main -> main
```

After the untrack commit, the same command took the file out of every declined
commit and left your copy in the folder in each case tested: the file in the
newest commit or an older one, a branch never pushed, a branch pushed before,
a first push to an empty repository, and a merge of `origin/main` among the
declined commits. When a later commit had already deleted the file, it cleared
the declined commits as well, with no copy left to keep.

The old commits, video included, stay in your repository after the push.
`git for-each-ref refs/original` lists the backup ref `filter-branch` made,
and `git update-ref -d` with that name deletes it. The reflog keeps them for
a while longer, as [Undo a hard reset](/blog/undo-a-hard-reset/) explains.
Without `-f`, a second run stops with `A previous backup already exists` while
that ref is there.

## GH001 between 50 and 100 MB: a warning

The 50 MiB line is only a warning. Later that day a 60 MB teaser clip, pushed
on a branch of its own, shows the difference. The lines say `warning:` where
the declined push said `error:`, and the push ends in `* [new branch]`:

```sh
$ git push -u origin teaser
remote: warning: See https://gh.io/lfs for more information.
remote: warning: File media/teaser.mp4 is 60.00 MB; this is larger than GitHub's recommended maximum file size of 50.00 MB
remote: warning: GH001: Large files detected. You may want to try Git Large File Storage - https://git-lfs.github.com.
remote:
remote: Create a pull request for 'teaser' on GitHub by visiting:
remote:      https://github.com/theBGuy/field-notes/pull/new/teaser
remote:
To https://github.com/theBGuy/field-notes.git
 * [new branch]      teaser -> teaser
```

## GH001: keep the file in Git LFS

If the video belongs in the repository, convert it to Git LFS instead, starting
from the first declined push and before any untrack commit. LFS stores the
video outside the commits and commits a small pointer file in its place.
It ships with Git for Windows and with GitHub Desktop; elsewhere, install
it from git-lfs.com.

`git lfs migrate import` rewrites the declined commits. It stops at any
uncommitted change, untracked files included, and offers to override them
while warning they'll be lost; answer `n` and see [the cases after this
section](#gh001-when-your-setup-differs). From a clean working tree:

```sh
$ git lfs migrate import --include="media/walkthrough.mp4"
Fetching remote refs: ..., done.
Sorting commits: ..., done.
Rewriting commits: 100% (2/2), done.
Updating refs: ..., done.
Checkout: ..., done.
$ git lfs ls-files
5c4fb902a2 - media/walkthrough.mp4
$ git status --short
```

It rewrote the two declined commits, left `3c40cfb` alone, and added the video
to a `.gitattributes` file so later commits store it in LFS too. `git status`
is clean, but the `-` in the `ls-files` line means the file in your folder is
now that pointer, where `*` would mean the full video. The pointer was left in
place in every run on Windows with Git LFS 3.7.1 and 3.8.1. `git lfs checkout`
brings the video back:

```sh
$ git lfs checkout
Checking out LFS objects: 100% (1/1), 126 MB | 0 B/s, done.
$ git lfs ls-files
5c4fb902a2 * media/walkthrough.mp4
```

The migration also installed LFS's hooks, so the next push uploads the video
to LFS storage. A free account includes 10 GiB of LFS storage ([GitHub's
LFS billing page][lfs-billing]).

## GH001: when your setup differs

Both routes above assume the clean setup described before the untrack step.
Each case below adds or changes a step.

- With uncommitted changes, commit anything staged before the untrack commit,
  which would otherwise sweep it in. After that commit, run `git stash`
  before `filter-branch`, and if it says `Saved working directory`, run
  `git stash pop` after the push. The file is untracked by then, so the stash
  leaves it in your folder.
- On the LFS route, commit any change to the video itself or to `.gitattributes`
  first, since the migration rewrites both. Then run `git stash -u` before
  migrating, and if it says `Saved working directory`, run `git stash pop` after.
- A file you deleted with a plain `git rm` is gone from your folder too,
  so copy it back first, whichever route you take. The first line of
  `git log --oneline --diff-filter=AM -- media/walkthrough.mp4` is the
  newest commit that added or changed the file, since the filter skips
  the commit that deleted it. Here that's `3f47b5f`, so the command is
  `git restore --source=3f47b5f media/walkthrough.mp4`, with your own hash
  in its place. To take the file out, add the path to `.gitignore` and commit
  that in place of the untrack commit. To keep it in LFS, `git add` it and
  commit before migrating.
- A file renamed in any declined commit needs every name in the command, or
  it still goes out under the old name and GitHub declines the push again.
  `git log --follow --name-only --format= -- media/walkthrough.mp4` lists
  them; run it before rewriting. Put each name, in single quotes, after
  `--ignore-unmatch`, or join them with commas in `--include` for LFS.
- When another remote, such as a mirror, already has some of the declined
  commits, both commands skip them and leave the file in them. `filter-branch`
  then prints `Found nothing to rewrite` or warns that `refs/heads/main` is
  unchanged, or GitHub declines the next push again. Use `--remotes=origin`
  in place of `--remotes` for `filter-branch`. For the migration, add
  `--include-ref=HEAD --exclude-ref=refs/remotes/origin/main`, naming
  the `origin` branch your declined commits were built on, and leave out
  `--exclude-ref` when `origin` has no branches yet.
- Signed commits need signing again after either rewrite: `filter-branch` drops
  their signatures, and the migration keeps the old ones, which no longer verify.

## GH013: push protection found a secret

The next morning you add syncing to a gist. The token it needs sits in `.env`,
which you commit along with the code, and after one more commit you push:

```sh
$ git push
remote: error: GH013: Repository rule violations found for refs/heads/main.
remote:
remote: - GITHUB PUSH PROTECTION
remote:   —————————————————————————————————————————
remote:     Resolve the following violations before pushing again
remote:
remote:     - Push cannot contain secrets
remote:
remote:
remote:      (?) Learn how to resolve a blocked push
remote:      https://docs.github.com/code-security/secret-scanning/working-with-secret-scanning-and-push-protection/working-with-push-protection-from-the-command-line#resolving-a-blocked-push
remote:
remote:
remote:       —— GitHub Personal Access Token ——————————————————————
remote:        locations:
remote:          - commit: 94f3e4ffc2668a7cfcc3748c1211e0956c8703a4
remote:            path: .env:1
remote:
remote:        (?) To push, remove secret from commit(s) or follow this URL to allow the secret.
remote:        https://github.com/theBGuy/field-notes/security/secret-scanning/unblock-secret/3NDJ8rdVREWu4EnS3VxvGl4jIt9
remote:
remote:
remote:
To https://github.com/theBGuy/field-notes.git
 ! [remote rejected] main -> main (error: GH013: Repository rule violations found for refs/heads/main.

- GITHUB PUSH PROTECTION
  —————————————————————————————————————————
    Resolve the following violations before pushing again

    - Push cannot contain secrets


     (?) Learn how to resolve a blocked push
     https://docs.github.com/code-security/secret-scanning/working-with-secret-scanning-and-push-protection/working-with-push-protection-from-the-command-line#resolving-a-blocked-push


      —— GitHub Personal Access Token ——————————————————————
       locations:
         - commit: 94f3e4ffc2668a7cfcc3748c1211e0956c8703a4
           path: .env:1

       (?) To push, remove secret from commit(s) or follow this URL to allow the secret.
       https://github.com/theBGuy/field-notes/security/secret-scanning/unblock-secret/3NDJ8rdVREWu4EnS3VxvGl4jIt9



)
error: failed to push some refs to 'https://github.com/theBGuy/field-notes.git'
```

`GH013` is GitHub's code for a repository rule violation, and the bullet under
it names the rule. `GITHUB PUSH PROTECTION` means secret scanning matched
something in the push: a GitHub personal access token, on line 1 of `.env`,
in the commit it lists. The token itself isn't printed. GitHub sends the whole
message again as its reason for declining, and Git prints that reason inside
the `[remote rejected]` line, so you see the message twice.

By default, GitHub blocks secrets in your pushes to public repositories
([GitHub's documentation][push-protection]). A private repository gets
push protection only when it's turned on for that repository, which needs
GitHub Secret Protection.

When the secret sits in a file that shouldn't be in the repository at
all, like this `.env`, take it out the way the [video came
out](#gh001-take-the-file-out-of-every-declined-commit). The `filter-branch`
[cases for other setups](#gh001-when-your-setup-differs) apply here too, with
`.env` in place of the video. Untrack it with `git rm --cached .env`, add it
to `.gitignore` and commit. That commit alone isn't enough, because the commit
that added the token is still in the push. Then run the same `filter-branch`
command with `.env`:

```sh
$ git filter-branch -f --prune-empty --index-filter "git rm --cached --ignore-unmatch '.env'" -- HEAD --not --remotes
WARNING: git-filter-branch has a glut of gotchas generating mangled history
	 rewrites.  Hit Ctrl-C before proceeding to abort, then use an
	 alternative filtering tool such as 'git filter-repo'
	 (https://github.com/newren/git-filter-repo/) instead.  See the
	 filter-branch manual page for more details; to squelch this warning,
	 set FILTER_BRANCH_SQUELCH_WARNING=1.
Proceeding with filter-branch...

Rewrite 94f3e4ffc2668a7cfcc3748c1211e0956c8703a4 (1/3) (0 seconds passed, remaining 0 predicted)    rm '.env'
Rewrite f696f6115542e0dbcb1817e32456496c41927ade (2/3) (0 seconds passed, remaining 0 predicted)    rm '.env'
Rewrite 2742801f7e475b8628ac3dc3b7ffb7684bd87ce3 (3/3) (1 seconds passed, remaining 0 predicted)
Ref 'refs/heads/main' was rewritten
```

The log keeps every commit, `.env` stays in your folder as an ignored file,
and the push goes through:

```sh
$ git log --oneline
839ae38 Stop tracking .env
db45f63 Retry the sync on network errors
12bc863 Sync notes to a gist
6b16b3d Stop tracking the walkthrough video
ca0e37e Match tags case-insensitively
b010cdd Add a walkthrough page and video
3c40cfb Start field-notes
$ git status --short --ignored
!! .env
!! media/
$ git push
To https://github.com/theBGuy/field-notes.git
   6b16b3d..839ae38  main -> main
```

When the token sits in code you keep, removing the file would remove that code
too. Edit the token out of each commit the message lists instead. [GitHub's
guide to blocked pushes][blocked-push] does that with an interactive rebase.

With either fix, the token never reached the repository on GitHub, but your
own repository still has it in the old commits, through the reflog and, after
`filter-branch`, its backup ref.

For a test value or a false positive, the `unblock-secret` URL lets you push
the match as it is. Open the URL signed in as the account that pushed, give a
reason if asked, and push again within three hours. When the repository itself
has push protection on, "It's used in tests" and "It's a false positive"
record a closed secret scanning alert, and "I'll fix it later" leaves the
alert open. In an organization that reviews bypasses, the page asks you to
request one instead.

A real secret that reaches a remote, through an allowed push or some other
way, needs revoking, since rewriting history doesn't take it back.

## GH013: a rule that requires a pull request

That afternoon someone adds a ruleset to `main` that requires pull requests,
and you push a one-line README fix straight to it:

```sh
$ git push
remote: error: GH013: Repository rule violations found for refs/heads/main.
remote: Review all repository rules at https://github.com/theBGuy/field-notes/rules?ref=refs%2Fheads%2Fmain
remote:
remote: - Changes must be made through a pull request.
remote:
To https://github.com/theBGuy/field-notes.git
 ! [remote rejected] main -> main (push declined due to repository rule violations)
error: failed to push some refs to 'https://github.com/theBGuy/field-notes.git'
```

The error code is the same and the rule is different. The bullet is the rule's
own message, the `Review all repository rules` line above it links the rules,
and Git's ref line says `push declined due to repository rule violations`.
The commit itself is fine; it has to reach `main` through a pull request. Put
it on a branch, move `main` back to `origin/main`, and push the branch:

```sh
$ git switch -c fix-readme-tagline
Switched to a new branch 'fix-readme-tagline'
$ git branch -f main origin/main
branch 'main' set up to track 'origin/main'.
$ git push -u origin fix-readme-tagline
remote:
remote: Create a pull request for 'fix-readme-tagline' on GitHub by visiting:
remote:      https://github.com/theBGuy/field-notes/pull/new/fix-readme-tagline
remote:
To https://github.com/theBGuy/field-notes.git
 * [new branch]      fix-readme-tagline -> fix-readme-tagline
branch 'fix-readme-tagline' set up to track 'origin/fix-readme-tagline'.
$ git log --oneline -2
58e07f1 Fix the README tagline
839ae38 Stop tracking .env
$ git log --oneline -1 main
839ae38 Stop tracking .env
```

Run `git switch -c` before `git branch -f`. Git won't move the branch
you have checked out, so from `main` the `git branch -f` line stops with
`cannot force update the branch`. The [post on updating a branch without
checking it out](/blog/update-a-branch-without-checking-it-out/) covers why.
Uncommitted changes come along to the new branch. To open the pull request,
follow the URL GitHub printed.

GitHub's older branch protection rules decline a push with a different
code, `GH006`, and the words *Protected branch update failed*, as
[GitHub's documentation][protected-branches] shows.

Until a push lands, your history is still yours to edit.

[large-files]: https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github

[lfs-billing]: https://docs.github.com/en/billing/concepts/product-billing/git-lfs

[push-protection]: https://docs.github.com/en/code-security/concepts/secret-security/push-protection

[blocked-push]: https://docs.github.com/en/code-security/how-tos/secure-your-secrets/work-with-leak-prevention/push-protection-on-the-command-line

[protected-branches]: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches
