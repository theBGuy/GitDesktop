import type { GuideSection } from "../content";

export const syncingPage: GuideSection = {
  id: "syncing",
  label: "Syncing & conflicts",
  group: "git",
  body: `# Fetch, pull, push & conflicts

The header shows **Fetch / Pull / Push** (icons alone in a narrow window), with the number
of commits to push or pull shown right on the **Push** and **Pull** buttons.

- **Fetch** ({{kbd:fetch}}) updates your view of the remote without changing your branch.
- **Pull** ({{kbd:pull}}) is fast-forward only by design — it won't create surprise merge
  commits; the menu's caret offers rebase and merge for reconciling a diverged branch.
- **Push** ({{kbd:push}}) sends your commits. For a branch with no upstream yet, you'll
  see **Publish branch** instead, which sends it to the remote Git's push settings name
  for it (\`branch.<name>.pushRemote\`, else \`remote.pushDefault\`), else to \`origin\`;
  when neither is set and its \`branch.<name>.remote\` names a remote the repository
  doesn't have, it stops with \`unknown remote: <name>\` instead.
  A push that would create the branch on the remote asks first, naming the branch and
  where it's going: **Cancel** has the focus, so {{key:enter}} backs out, and **Publish**
  sends it. A branch the remote already has (as of the last fetch) just pushes, without
  asking; one this clone hasn't fetched, at another commit, stops the publish with the
  reason, leaving that branch alone. Afterwards the message says "Published" only when
  that fetch showed the branch was new to the remote, and "Pushed" otherwise.
  When the branch tracks a remote branch with a different name (after renaming a pushed
  branch, say) and Git would refuse a plain push, **Push** opens a small menu: push to
  the branch it tracks, or publish under its own name and track that, which asks the
  same question when it would create the branch there. When Git knows the tracked branch
  is the remote's default branch, only the publish item appears, and it stays available
  while you're behind that branch: those commits are the default branch's, not yours.
  While the names differ there's no force push: a diverged branch is reconciled from the
  **Pull** menu first. Setups that route pushes elsewhere keep a plain **Push**.
- On a branch marked **Keep local** (see *Branches & compare*), **Push**, **Publish
  branch** and force push are held with the reason, and so are the Push menu's items;
  {{kbd:push}} says why instead of pushing.{{ai}} An agent session's hidden branch is
  never pushed or published by GitDesktop: while it is checked out, its push buttons are
  held the same way.{{/ai}}
- A push to a **mirror remote** (one set up with \`remote.<name>.mirror\`), including a tag
  push and deleting a branch or tag there, is refused with the reason before Git runs,
  since a mirror push can remove branches on that remote. So is a push of a branch into
  the local branch it tracks.

## Publish a local repo

A repo with no remote gets **Publish repository…** in the sync bar (an icon when the
window is narrow), and in the panel that stands in for the forge tabs until a remote
exists. On **GitHub** the dialog opens with an **Owner** select above the name: your own
account first, then your organizations (up to 100). Whichever you pick is where the
repository is created — GitDesktop then adds it as \`origin\` and pushes the current
branch. Organizations that don't let you create repositories stay in the list, disabled,
with **Can't create repositories** on the row.

Typing \`owner/name\` in the **Name** field publishes under that owner rather than the
select — how you reach an organization the list doesn't show. The select itself only
disappears when the owner list has never loaded; once it has, a later refresh failure
leaves the cached list in place.

**GitLab** publishes into your own namespace, and **Bitbucket** asks for a **workspace**
(see *Bitbucket repositories*).

Before creating anything, publishing checks that the repository has no \`origin\` yet, that
a branch is checked out, and that it has a first commit, and stops with the reason if not.
When the current branch is marked **Keep local**, the dialog's publish button is held with
the reason instead. The repository is created first and the current branch pushed to it
after, so a large first push has as long as any other push. If only the push fails, the
repository exists and \`origin\` points at it; once the cause is fixed, push the branch
from the sync bar to finish. On a branch marked **Keep local**, that push is refused
until you remove the mark.

Publishing pushes the current branch's full history, so it can take a few minutes.
Closing the dialog doesn't stop it: a status line at the top of the repository shows it
until it finishes, and **Publish repository…** in the sync bar reads **Publishing…** (a
spinning icon when the window is narrow) and stays disabled meanwhile, so a second
publish can't start. Until it finishes, pushes from the sync bar and the branch list,
tag pushes, new pull requests, and deleting a branch or tag on a remote stop with a note
that a publish is running, in the repository and in its worktrees.

## Stash and reapply

When a **Pull** would overwrite uncommitted changes, git refuses it — and GitDesktop offers
**Stash and reapply**: your changes are set aside in the stash (untracked files included),
the pull runs, then they come back on top of it, with what you had staged still staged.
If what you staged conflicts with the new commits while the rest goes back cleanly, your
changes come back without it: a message says so, and the stash is kept with the staged
versions in it. If reapplying them hits conflicts, the banner in **Changes** says so, the
conflicted files appear there to resolve as usual, your other changes come back unstaged,
and the stash is kept as a backup that also holds what you had staged. Once every conflict
is resolved, the banner offers **Drop backup stash…**, which asks first, or **Keep it**,
which leaves the stash in **View stashes**; the command palette offers both too. There's
no offer when GitDesktop can't be sure that everything came back, for example because an
untracked file was in the way: the stash may then hold the only copy. The offer lasts
until you switch repositories or restart, or until you apply a stash or leave a newer one
on top in GitDesktop. If another program leaves one there, **Drop backup stash…** drops
nothing and says that the list changed; the backup stays in **View stashes** either way.
If some can't go back (say the pull brought in a file with the same name), all of them
stay safely in the stash.
The same recovery covers **Update from upstream**, updating the branch you're on from
another branch, **merging** a branch into the one you're on, and **rebasing** (the branch
menu's **Rebase** and **Change base…** alike). A **squash**, **no-fast-forward**, or
strategy merge reports the refusal instead: the recovery redoes the merge plainly, so
offering it there would drop the option you chose.

Tick **Always stash and reapply** in the prompt — or turn on **Automatically stash and
reapply on pull, merge, rebase, and branch updates** under **Settings → General** — and
those operations recover on their own, with no prompt. Either way it only kicks in when
uncommitted changes would otherwise block the operation.

Ignored files are handled differently. When a pull that merges or fast-forwards, a merge,
or an update of the branch you're on would replace a file Git ignores (a private config
or local build output, say), GitDesktop stops before touching your branch or files and
names the files in the way (the first few, with a count of the rest): move them aside,
then run it again. Where Git has to run the whole pull itself (with a remote set up to
fetch straight into your local branches, say), the check covers your upstream branch as it
was last fetched, and commits that arrive during that pull aren't checked. No stash prompt
appears for this, because the stash GitDesktop makes leaves ignored files where they are.

On Windows, GitDesktop also looks for junctions, which are links to another folder. Where
a branch, commit or stash has files in the place of a junction, Git can empty the folder
the junction leads to. So before a switch, merge, pull, rebase, cherry-pick, revert,
reset, stash, pull request checkout or submodule update that would do so, GitDesktop stops
and names the junction and that folder, and your branch and files stay as they are. If
only the submodules of a finished pull are in the way, the message says that the pull is
done. A junction that Git already tracks files through stops nothing as long as those
files stay tracked, unless you stash a new file that sits behind it. Delete the junction
itself, not the folder it leads to, then run it again. **Discard** removes only the
junction and goes on.

When your Git settings choose a subtree merge (\`pull.twohead\`, or a subtree strategy or
option in the branch's merge options), GitDesktop can't tell which files that merge would
write. **Pull with rebase**, **Merge**, **Update from** on the branch you have checked out,
and a pull Git has to run whole then stop whenever the setting is on. Other pulls,
**Update from** on a branch checked out in another worktree, and the fast-forward that
finishes a local pull request's merge or brings a GitLab or Bitbucket pull request's branch
up to date stop when there are changes to bring in. Your branch and files stay unchanged
either way; run it with Git in a terminal if you still want the subtree merge.

## Branches with no shared history

When Git refuses a pull without rebase, a merge or **Update from** another branch because
the two histories have no commit in common, a toast names both branches and says what to do
next. Some pulls that Git has to run whole keep Git's own message instead. A merge picked
in the **Merge** dialog is held there, before it runs, unless your branch's merge
options allow unrelated histories and the merge isn't fast-forward only. When it's the
wrong repository, fix \`origin\` under the repository menu's **Change remote URL…**, or
check any other remote's URL with \`git remote -v\`. To join two histories on purpose,
merge in a terminal with \`--allow-unrelated-histories\`. In a shallow clone the toast
points to \`git fetch --unshallow\` first, because the missing history can hold the shared
commit. Git's own message stays under **Details**.

## Safer pull with rebase

The Pull menu's caret offers **Pull with rebase**, which replays your local commits on top
of the upstream's. Before it runs, GitDesktop checks whether the upstream's history was
rewritten past commits that are still on your branch, which is the case where Git's own
fork-point rule replays them away with no conflict to stop it. When there are any, the pull
stops, names those commits, and asks whether to keep or drop them: keeping replays them on
top of the new upstream tip (Git skips any whose change the upstream already holds),
dropping leaves them behind. Nothing moves until you answer, uncommitted changes included
(the check runs before any stash), so cancelling leaves the branch exactly as it was. A drop
is recorded in **Operation history**, along with the commit your branch was on before it
ran. Rebase pulls with nothing at risk never ask this question. And if your branch moves
while the question is open (a commit made in another window, say), answering is refused so
you can pull again and see where things stand.

When the upstream shares no history with your branch and Git has no record of where your
work started on it, the pull stops before your branch changes and asks, naming the upstream,
its remote URL when it has one, and how many local commits would be replayed. The count is
the most Git would replay: it skips any commit whose change the upstream already holds.
**Cancel** has the focus. When Git can still trace where your work started on an upstream
with no shared history, the pull replays only your own commits, without asking.

## Update a fork from upstream

If your repo has an **\`upstream\`** remote (the source repo you forked), the Pull menu's
caret adds **Update from upstream** — also in the command palette ({{kbd:command-palette}}).
One click fetches upstream, resolves its default branch, and brings your current branch up to
date: it **fast-forwards** silently when it can, creates a **merge commit** when the histories
have cleanly diverged, and sends any conflicts to the **conflict editor** (below). It never
pushes for you — once you're ahead, **Push** lights up on its own. (Unless Git's
\`fetch.all\` setting is on, a plain **Fetch** reads only the remote of the branch you're on,
which is usually your fork, so this is how a fork sees the source repo's new commits.)

## Auto-fetch

By default, GitDesktop quietly fetches in the background so the ahead/behind counts stay
current without pressing **Fetch**. It runs on an interval while the window is focused, once
more when you return to the app or open a repo, and again right after you **merge a pull
request** so the merge shows up locally without a manual Fetch. By itself it only updates your
view of the remote: it **never changes your files or the branch you have checked out**, so
pulling and pushing stay deliberate.
There are no toasts; the **Fetch** button simply spins while it works, and hovering it shows
when the repo was last fetched. Turn it off, or change the interval, under
**Settings → General**; the fetch after you merge a pull request runs either way.

Turn on **Fast-forward other branches after a fetch or pull** under **Settings → General**
(off by default) and GitDesktop also moves each local branch that tracks a remote branch of
the same name, and is only behind it, up to that branch, so \`main\` already has what you last
fetched when you switch to it. It runs after the header's **Fetch**, the background fetch, the
fetches that follow merging a pull request or updating its branch, a **Pull** that succeeds,
and the fetch in **Update from upstream**. Other fetches, such as the ones Compare, New pull
request and **Add upstream remote** make, don't move anything. Unless Git's \`fetch.all\`
setting is on, **Fetch** reads only the remote of the branch you're on, so with several remotes
a branch that tracks another one moves up to what was last fetched from there.

The branch you have checked out waits for **Pull**. Branches checked out in any worktree,
branches with commits of their own, {{ai}}agent sessions' hidden branches, {{/ai}}and
branches that track no remote branch, or one with another name, stay where they are, and no
file changes. So a bookmark made with \`git branch before-x origin/main\` keeps its place.
The branch of an open **local PR** stays on the commit you approved, so you can merge it,
and a local PR's branch and base stay while a merge or update of it is paused on conflicts.
When this moves the branch of a local PR that isn't merged, its approval is cleared, so you
approve it again, after reopening it if it's closed.

A branch you reset to an older commit counts as behind. A branch it can't move safely stays
behind and is tried again the next time this runs. Where Git keeps a reflog for the branch,
it shows each move as a GitDesktop fast-forward.{{ai}} If an automation is set to review *On
new commits to a reviewed PR*, moving a local pull request's source branch counts as new
commits.{{/ai}}

## Safer force push

If your local history was rewritten (for example, after amending a commit that was
already pushed), GitDesktop detects the divergence and turns Push into a **confirmed
force push using \`--force-with-lease --force-if-includes\`** — which refuses to overwrite
work someone else pushed unless your branch already includes it, even when auto-fetch has
already updated your view of the remote. On a Git older than 2.30, or a branch with no
reflog for the check to read, the push falls back to \`--force-with-lease\` alone, and the
success toast says so. In a fresh clone, where Git has no fetch history for the check to
read, it pushes under a lease pinned to the remote tip from your last fetch instead, and
the toast says that too. If the branch changes after you confirm and before the push
starts, nothing is pushed and the toast says why. Where Git's \`push.default\` is
\`matching\`, or the remote has push refspecs of its own, the force push is refused
instead, since it could rewrite other branches too, and the message says to force-push
the branch from a terminal. When the remote has moved since your last look, the blocked
push explains it in plain words, with Git's full output one click away under **Details**.
(Anywhere a failure toast also offers to open what was created, such as **View on
GitHub** after a promote whose follow-up step failed, **Details** carries that link too.)
And when it's the **remote** that was rewritten (a server-side rebase, like GitHub's
*Update branch → rebase*) and every commit of yours already landed upstream under new
ids, the force-push confirmation warns that pushing would put the old history back,
and the Pull menu offers a confirmed **Reset to _origin/…_** that lines the two up
instead. The reset won't overwrite untracked files or folders unless they're ignored: if
any sit where the upstream version has files, it stops and names them so you can move
them aside first. If the branch moves or you switch branches before the reset starts,
nothing is reset. Just before it updates your files, the reset checks the branch once
more: if another Git process has switched branches or committed on it since the reset
moved it, the reset stops with your files as they were, and the toast says where the
branch points now when it can tell. If the upstream moves after the Pull menu measured
it, or the check when you confirm can't tell whether it still has every commit on the
branch, nothing is reset and the toast asks you to reopen the menu. In each case the
view refreshes so you can decide again.

## Resolving conflicts

During a **merge**, **rebase**, **cherry-pick**, or **revert**, a slim banner appears in
**Changes** naming the operation and its conflict count, or "no conflicts left" once none
remain (a rebase paused for an edit or a break, or stopped after an exec step or for
another reason, says so instead), with **Abort** and a finish control named for the
operation (**Finish merge**, **Continue rebase**, **Continue cherry-pick**,
**Continue revert**). If Git refuses to abort because files would be lost, the message
names them and says what to do: unstage a file, which leaves it on disk as it is, or move
it somewhere else. **Details** lists them when there are many. Then abort again. **Abort**
asks first. Its question names the other files whose changes would be lost, such as those
you staged since the operation stopped, and in a rebase also those you didn't stage. Where
they are still on disk, it also says how to keep them. When GitDesktop can't tell which
files would lose changes, the question says so.
Conflicts from reapplying your stashed changes get the same banner without **Abort** or a
finish control, since nothing is left in progress: resolve the files, and after a
**Stash and reapply** the banner then usually offers to drop or keep the backup stash.
Select a conflicted file (the \`!\` badge) to open the **conflict editor**: each conflict
region shows **Current (ours)** over **Incoming (theirs)** with **Accept current**,
**Accept incoming**, or **Both**, and the header adds whole-file **Accept all current** /
**Accept all incoming** and **Open in editor**. Those whole-file accepts ask first, since
taking a side replaces the file wholesale, conflict regions you already settled by hand
included. A confirmation left open checks the file again before it overwrites it, so a
file you resolved elsewhere meanwhile is left alone. A strip above
the regions counts the conflicts left, and its **Previous** and **Next** buttons ({{kbd:previous-conflict}} / {{kbd:next-conflict}},
also in the command palette as **Previous conflict** and **Next conflict**) take you from
one region to the next, wrapping around at either end; each region's header names its
place ("Conflict 2 of 3"). When the first conflict starts below the visible part of the
file, the editor scrolls down to it as it opens.
A conflicted file that isn't UTF-8 text skips the
per-region accepts and resolves through the whole-file accepts or your editor, keeping its
bytes exact. If the file changed on disk after the editor read it (saved from another
editor, say), **Accept current**, **Accept incoming**, and **Both** write nothing: a message
says so, and the editor re-reads the file so its regions match what's on disk. A conflicted
file that is itself a symbolic link skips the per-region accepts{{ai}} and
**Resolve with AI**{{/ai}}; its whole-file accepts replace or remove the link, not what it
points to. A file under a linked folder, or a Windows folder link, refuses them too. Files
mark themselves resolved as you go — the \`!\` badge clears — and the finish control stays
disabled, saying so, until every conflict is resolved. When nothing is staged but some
files have uncommitted changes, **Continue cherry-pick** asks before it skips the
commit, so you can go back and stage them. When one side of a conflict removed a file,
the editor names the removal instead of showing regions, and the same whole-file accept
actions choose between keeping the file and taking the deletion; when you've edited the
surviving file yourself, **Mark resolved** keeps that edit. A file you resolved outside
GitDesktop (its conflict markers gone, but Git still listing it as conflicted) offers
**Mark resolved** too, staging it exactly as it is on disk, and so does one you emptied,
deleted while both sides still have a version of it, or left with markers the editor can't
split into regions. **Mark resolved** asks before staging a file that still has conflict
markers, giving you the chance to clean them up first. The command palette offers all of
these as **Mark conflict resolved**. Staging a conflicted file any other way (its row's
**+** button, the right-click menu, **Stage all**, or the palette) asks the same question
while markers remain, checking files too large to show as well, and always asks for a
binary file or one it can't check. The editor shows files up to 1 MB region by region,
in plain text once a file passes 400,000 characters. A larger file, or a binary one,
offers **Mark resolved** in its pane once you've resolved it on disk: it stages the file
exactly as it is on disk, asking first while a large file still has conflict markers or
can't be checked, and always for a binary file. **Mark conflict resolved** in the
command palette works there too.

### Conflicts in a submodule

A conflicted submodule has no text to merge, so the editor shows its two commits instead:
**Current (ours)** over **Incoming (theirs)**, each with its short ID, plus its subject
and date once the commit is fetched in the submodule. A line between them says which
one includes the other, and that side's button adds "(newer)", or that the two have
diverged. **Accept current** or **Accept incoming** stages that commit as the one your
repository records. A note under them says what happens to the submodule's own checkout
before you pick: when the submodule is checked out with no local changes, it moves to the
commit you pick. It stays as it is when it has local changes, isn't checked out or
initialized here, can't be read as a submodule, is detached at a commit the conflict
doesn't record, or doesn't have the picked commit fetched. A side that removed the
submodule or put a file in its place has no Accept button; resolve that one in a terminal.

{{ai}}## Resolve conflicts with AI

Select a conflicted file and click **Resolve with AI** in the conflict editor's header (also
on the file's context menu, and in the command palette ({{kbd:command-palette}}) as
**Resolve conflict with AI**). Your configured **Review** model (Settings → AI) merges the
file's sides and streams a proposal; you review it as a diff against your side, flip to the
proposed file or the *ours* / *theirs* / *base* versions, then **Accept & stage** to apply
it — nothing is written until you accept. A file with any version over 80,000 characters
is too large for AI, and GitDesktop says so instead of sending it. If the file changed on
disk after the proposal started, accepting writes nothing and the proposal stays on screen
until you regenerate it from the file as it is now. **Regenerate** for another attempt, or
**Discard** to drop the proposal. When a proposal still has conflict markers, a warning
says so and the button reads **Accept**: it writes the file but leaves it unstaged and
moves on. The file stays listed as conflicted: finish it in the conflict editor, or
remove the markers yourself and **Mark resolved**. When the markers left can't be split
into regions, **Mark resolved** is offered right away and asks before staging them. The
banner's sparkle button (**Resolve all with AI** on hover) reads the conflicted files first,
showing a spinner while it does, then walks them in turn. It always leaves out files that
are already resolved. With more than one file it also leaves out binary files, files too
large for AI, symbolic links and files reached through one, files your AI ignore patterns
exclude or whose names aren't readable text, and files with text that isn't UTF-8. One
notice says what it skipped. The walk keeps its place while you peek at another tab (switching
repositories ends it). It runs on any provider, including local Ollama and keyless Claude
Code / Codex agents. A conflict that includes text that isn't UTF-8 is never sent to the
model; resolve it with the whole-file accepts or your editor.{{/ai}}`,
};
