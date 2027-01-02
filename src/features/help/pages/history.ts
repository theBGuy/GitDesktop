import type { GuideSection } from "../content";

export const historyPage: GuideSection = {
  id: "history",
  label: "History & git operations",
  group: "git",
  body: `# History & git operations

The **History** tab ({{kbd:tab-history}}) is the commit log for the current branch — each
entry shows the author's avatar (from GitHub or Gravatar, or their initials). Click
a commit to see its message, author, and full diff.

Select several commits to read them as **one diff**: {{key:shift}}-click, or
{{key:shift+up}} / {{key:shift+down}}, picks a run, and the pane shows one file list and
one set of changes, from before the oldest commit to the newest. The count at the top
opens the list of commits, and so does *Show the commits in this diff* in the command
palette (palette-only by default; bind a key in Settings). When a merge or a filter
brings in commits you didn't select, a line above the files says so and names the newest
of them; a second line does the same for any you selected that aren't part of the diff.
Commits picked with gaps between them ({{key:mod}}-click) have no single diff, and
neither do commits where the newest doesn't build on the oldest: the pane then shows the
one you clicked or moved to last and says why. A selected commit that the list hasn't
loaded yet can join a diff once **Load more** brings it in. In **Search all history** you
select one commit at a time.

Each commit is dated by when it was written (its author date), so a range you rebase or
reword keeps the dates it had. When a commit's authored and committed dates are a minute
or more apart, the commit detail names both.

History's unpushed markers, the branch menu's ahead and behind counts, and the holds on
Undo, Squash and Edit history follow fetches, pushes and branch moves made outside the
app, including from another worktree, within a few seconds while the window is visible. A
merge, cherry-pick or revert that stops or is aborted in a terminal shows up just as fast.

If the history can't be read, the tab says why and offers **Retry**. A failed refresh or
**Load more** keeps the commits already loaded under a line saying so.

## Searching history

The box above the list filters the commits already loaded by subject, author or SHA.
{{kbd:focus-filter}} focuses the box, or the file filter from the file list or **Raw**
diff beside it. When the diff (a Markdown **Preview**, or comments drawn on a commit's
lines) or the comments listed under a commit's diff have text to search, press
{{kbd:focus-filter}} in that **Preview** or in the listed comments, or a second time in
the box or the file filter, to open find. In either place, the shortcut works in a text
box only if it is a function key or uses {{key:mod}} or {{key:alt}}, and isn't reserved
for editing text. To look past those commits, choose **Search all history for "…"**
below the list: it searches the message of every commit on the branch, and a query of 4
to 64 hex characters also finds the commit with that SHA, so a hash pasted from a
terminal, a CI log or a review comment lands on its commit even when it isn't loaded
yet. A short hash that fits several commits lists them, up to the 20 newest; a longer
hash narrows the list. A match that isn't on this branch shows as a line with its short
SHA and an **Open commit** button; past three such matches, a last line counts the
rest. When nothing matches, the list says what it checked. If the message search fails
and the SHA lookup has nothing to show, the list says the search couldn't run, with a
**Retry**. Otherwise, when either one fails before it finds anything, a line names the
part that failed, with a **Retry**, and whatever the other one found stays on screen. A
refresh that fails over results already on screen keeps them under a line saying so, or
under the failed part's line when one shows. **Back to recent history** returns to the
loaded list.

## Commit actions

{{Secondaryclick}} a commit (or use the commit detail view) for:

- **Amend** the most recent commit (reword, or fold in staged changes). If the commit
  box already holds a title or description other than that commit's message, Amend
  asks before replacing it, and Cancel does nothing. While a commit from the
  commit box is still running in this repository, Amend asks you to try again when it
  finishes. When the branch's upstream already has the commit, Amend asks first, because
  the branch will then need a force push. On a branch with no upstream, it asks when a
  remote branch already has the commit, and says so when it couldn't check. **Don't show
  again** in that prompt turns it off for both cases. The amend stays tied to where you
  started it: that commit, on that branch or on a detached HEAD. If a new commit
  lands, or HEAD detaches from that branch or reattaches from a detached
  start, the commit box holds the amend and says why until HEAD is back where you
  started; switching to another branch shows that branch's own draft instead. While it
  holds, **Stop amending** ends amend mode with your message kept. If another Git
  process moves HEAD in the instant before the amend runs, the amend still completes,
  and a toast says the amend raced another Git process and names the commit or branch
  when it can tell; the replaced commit stays in the reflog.

### Change a commit's dates

- **Edit dates…** — change when a commit says it was written and committed. On the
  latest commit it opens a small dialog that changes only the dates: the message and
  your staged and unstaged changes stay as they are, and the commit gets a new ID. If
  that commit is already pushed to the branch's upstream, the dialog warns that the
  branch will need a force push, and a protected branch refuses. On a branch with no
  upstream, it also warns when a remote branch already has that commit. On an older
  unpushed commit it opens **Edit history** with that commit's date editor open. Elsewhere
  the item is held and says why. It's in the command palette too (palette-only by
  default; bind a key in Settings). While History has several commits selected or
  is running a **Search all history** search, the palette leaves it out, and the commit
  detail view, where one is shown, holds the item and says which to clear.
  Type a date as \`YYYY-MM-DD HH:MM:SS ±HH:MM\`; a \`T\`
  separator, \`±HHMM\`, \`Z\`, no seconds, and a date pasted from \`git log\`, in its
  default or \`--date=iso\` form and with its \`Date:\` label, all work. Where your
  system has date and time pickers, the calendar button shows them and opens the date
  picker each time you press it, and a pick keeps the offset you typed. Leaving the
  offset out keeps the commit's current one, **Now** uses this computer's offset, and
  **Reset** restores the commit's current dates.
  **Same as author date** is ticked when the commit's two dates are the same; untick
  it to set the committer date on its own. Years run from 1970 to 2099 and offsets
  from -12:00 to +14:00. A date in the future, or an author date later than the
  committer date, is flagged and allowed. An author date earlier than the parent
  commit's is flagged too, and the dialog asks once before changing it.

### Revert, cherry-pick or reset

- **Revert** — create a new commit that undoes a commit's changes. It asks first, and
  says that history keeps both commits. Reverting or cherry-picking a merge commit asks
  which of its parents counts as the mainline instead, with Parent 1 (the usual choice)
  already selected.
- **Cherry-pick** a commit onto the current branch (it asks first, and says where the
  copy lands), or **Cherry-pick to branch…** to copy
  it (or a multi-selection) onto another branch and switch to it. A single commit that
  conflicts pauses on the destination branch so you can resolve it and continue; a
  multi-commit batch rolls back automatically on any failure. Unstaged changes that Git
  shows in tracked files at that point go to **Stashes** before the rollback; if it
  can't finish, the error says what to do. A multi-commit cherry-pick that includes a
  merge is disabled — select the merge on its own to choose its mainline.
- **Reset** the current branch to a commit — a **mixed reset**, so the changes from later
  commits return to your working tree as uncommitted changes. If HEAD moves while the
  dialog is open, or another Git process commits or switches branches before the reset
  starts, nothing is reset and a toast says so.

### Reword, squash or reorder commits

- **Edit history** — open the interactive-rebase editor over your unpushed commits, where
  each commit gets an action: **pick** (keep), **reword** (edit its message),
  **squash** (combine it into the next older commit kept as its own commit, joining the
  messages),
  **fixup** (combine it in, keeping that older commit's message), **edit** (pause to amend
  its changes), or **drop** (remove it). The **Newest first** / **Oldest first** toggle in
  the editor's header sets the list's order; it starts with the newest on top and
  remembers your choice. **Oldest first** reads the way git's own rebase todo list does.
  A squash or fixup combines into the nearest older commit that stays its own commit (a
  pick, reword or edit), skipping rows that are dropped or folded in themselves. That
  commit sits below it with the newest on top, and above it with the oldest on top. The
  action menu names the commit a squash or fixup combines into, and a folding row shows
  **into** and that commit's subject; when no older commit in the list is kept as its own
  commit, **Squash** and **Fixup** are held, and the menu says why.
  {{key:up}} and {{key:down}} move between commits, {{key:home}} and {{key:end}} jump to the
  first and last, and {{key:enter}} or {{key:space}} opens the commit's action menu.
  {{key:alt+up}} and {{key:alt+down}} move the commit one place up or down the list, as
  its arrow buttons do; {{key:alt+home}} and {{key:alt+end}} send it to the top or bottom,
  in either order.{{ai}} Reword can
  regenerate a message with AI.{{/ai}} Each row also shows the commit's author date:
  click it, or press {{key:d}} on the focused commit, to open a date editor under the
  row. Several can be open at once, and dates combine with any action in the same
  rewrite. With a date editor open, {{key:tab}} from its last field moves on to the next
  commit in the list. To give several commits one date, select them with {{key:shift+up}} /
  {{key:shift+down}}, {{key:shift}}-click or {{key:mod}}-click; a strip above the list
  sets the date, and **Apply to N** writes it to each selected commit. They keep their
  order. Squashed, fixed-up and dropped rows take no dates of their own; a squash uses
  the dates of the commit it combines into. A commit that would end up dated before
  its parent is flagged on its row and counted in the footer, and **Rewrite history**
  asks once before going ahead. Rewritten commits you leave alone keep their author
  date, and Git stamps their committer date with the time of the rewrite. On a row set
  to **edit**, its dates are applied after the pause and replace any set by hand during
  it. A rewrite that changes only dates skips the scripts in your hooks folder, so they
  can't change a message, not even of the commits above a dated one. Once the plan also
  rewords, squashes, reorders, drops or edits, Git runs its pick hooks on each commit it
  has to move, and a failing hook stops the rewrite; a row that changes only its dates
  still keeps its message, a row set to **edit** keeps what its pause leaves, a hook's
  trailer included, and a reword with dates runs hooks as a reword does. A "Result"
  count shows what you'll end up with. Reworded and squashed commits keep
  their original author; a squash keeps its first commit's author. With no **edit**,
  it applies all at once — a conflict rolls it back. If you choose **edit**, it starts
  a rebase that **pauses** at that commit — amend it in the **Changes** tab (stage
  and commit/amend as usual), then **Continue** from the banner there. A quick
  **Squash N commits…** is also on the context menu when you select adjacent
  commits; both it and **Edit history** wait while a merge, rebase, cherry-pick or revert
  is in progress, and the menu says to finish the operation in **Changes** first. When
  there's nothing to edit (every commit is pushed, or in a repository with no remote
  there are no commits ahead of the default branch; the latest commit is a merge; its
  parent isn't in a shallow clone; or there's no older commit to rebase onto),
  **Edit history** is held and the menu says which. If the editor is open when that
  happens, its footer says so. Closing the editor with edits you haven't applied
  (rewords, squashes, fixups, edit stops, drops, reorders or dates) asks before
  discarding them, whether you press {{key:escape}}, click outside it, or use its close
  button or **Cancel**.

> History-rewriting actions (Edit history, squash, and Edit dates on any commit but the
> latest) are offered only for **unpushed** commits: the ones your branch is ahead of its
> upstream by, or, with no upstream (or one that's gone), the ones on no remote. In a
> repository with no remote, that's the commits your branch adds on top of \`main\` or
> \`master\`, or every commit while you're on that branch or when neither exists. A push
> of rewritten history becomes a safe **force-with-lease --force-if-includes** push
> (the second flag needs Git 2.30+; see *Syncing & conflicts*).

### Branch, tag or check out

- **Create a branch** or **create a tag** at a commit, **check out** a commit (it asks
  first and explains the detached HEAD you land in), or copy
  its SHA.

### Open a commit's web page

- **View on GitHub** (or **GitLab**, or **Bitbucket**) opens the commit's page in your
  browser, one commit at a time. When several remotes have the commit, it opens on the
  first of these with a web page: the remote your current branch tracks, \`origin\`, then
  the others; the item names that host. It's held, with the reason on its label, until
  the remotes have been checked (**checking…**), when that check failed (**couldn't check
  the remotes**), when none of your remotes had the commit at your last fetch or push
  (**not on your remotes**), and when GitDesktop can't tell the remote's web address
  (**no web page for _remote_**). An item that already opens stays usable while the
  remotes are checked again, unless a remote that comes first turns up and isn't
  checked yet. The item is there whenever the ⋮ menu has its own **View on …** item.
  *View commit on GitHub/GitLab/Bitbucket* in the command palette (palette-only by
  default; bind a key in Settings) opens the page of the commit you're viewing in
  **History**, **Compare** or a local pull request, or says why it can't.

### If a commit won't load

The commit detail view stays on screen if a background refresh fails, with a line saying it
couldn't refresh and a **Retry**. A commit that fails to load says why and offers **Retry**.

## Commit comments

When the repo is connected to **GitHub**, **GitLab**, or **Bitbucket** and the commit is
**pushed**, opening it shows a **comments pane** below the diff: a **whole-commit
composer** plus its thread. You can also comment **on the diff's lines**: point at one and
click its **+**, or drag across the line numbers first for a range (create / edit / delete
your own). A range stays a range on **GitLab**; **GitHub** and **Bitbucket** anchor it to
a single line, and the composer says so. An **unpushed** commit shows a push hint instead,
and a local-only repo shows no comment pane at all. Several commits read as one diff have
no comments pane either; select one commit to comment on it. If the app can't check
whether the commit is on the remote, it says so and offers **Retry**.

## Exploring a file's past

- **File history** — see every commit that touched a specific file.
- **Blame** — line-by-line, which commit last changed each line. Hover (or
  keyboard-focus) a line's commit in the gutter to preview it; click or press
  Enter to jump straight to that commit in **History**. A line longer than 1,000
  characters has no colors. One longer than 4,000 is cut, and its end says how many
  more characters aren't shown.
- **View file** — read the whole file, as it is now or as it was in a commit.

The **Blame file…** command (from the command palette) opens a fuzzy picker of every
tracked file and blames the one you choose as it is now.

Blame keeps its lines up if a background refresh fails, with a line saying it couldn't
refresh and a **Retry**. A file that fails to blame says why and offers **Retry**. File
history and the **Blame file…** picker work the same way: a failed refresh keeps what's
shown, and a list that can't load says why and offers **Retry**.

### Read a whole file

**View file** opens a file in a large dialog, with line numbers and syntax colors. The
title names the version you're reading after an **@**: *working tree*, a commit's short
id, a branch or *HEAD* (the last commit).

- In **Changes**, the file in your working tree, whichever side its row is on. It follows
  your edits: a file under 1 MB is read again every few seconds, a larger one when you
  come back to GitDesktop.
- In a commit, the file as it was in that commit; in several commits read as one diff, as
  it was in the newest of them.
- In **Compare** or a local pull request, the file on the branch being compared; on a
  pull request's **Files** tab, at its latest commit.

A deleted file opens at the version from before that commit or those changes (in
**Changes**, the last committed version, if there is one), and a line above it says so.
When a pull request's earlier version can't be found, the dialog says **Nothing at this
path** instead. In **Changes**, a file deleted while you're reading it stays on screen,
with a line saying it was deleted. While the app can't tell which version to open (it's
still loading, you're offline, or the version isn't known), the menu item is held and says
why.

Press {{kbd:focus-filter}} or {{kbd:find-in-page}} to search the file, type a number into
**Line** and press {{key:enter}} to go to that line, or click a line's number to mark it;
click it again, or empty **Line** and press {{key:enter}}, to remove the mark. A search
starts at the line you're reading and, past the end of the file, goes on from the top.
Drag to select text, or use {{key:shift+up}} and {{key:shift+down}} to select whole
lines, from the marked one if it's on screen and otherwise from the top one, and
{{key:mod+a}} for all of it. Then copy as usual: the copy is the file's text, without the
line numbers. A line longer than 4,000 characters is cut on screen, and its end says how
many more characters aren't shown; a search and a copy still take all of it. **Blame…**
and **File history…** open on top, so closing them brings you back to the same line.
**More actions** copies the whole file or its path.

An SVG opens on **Preview**, its picture, and **Raw** shows its source, where find, go to
line and copying work. Most other picture files show as the picture. A link shows where it
points. Where Git checks links out as plain files, as it often does on Windows, a link in
**Changes** is shown as text. So is a link in a pull request whose commits aren't in your
clone (on Bitbucket, it can't be shown). A binary file, a submodule, or a file over 19 MB
or 1,500,000 lines (fewer when zoomed in or on a high-resolution screen) has no text here,
and the dialog says so. **View file** is for reading only: to change a file from
**Changes**, use **Open in _your editor_** (once you've set one in **Settings**), or
**Open with default program** under **More actions**.

### Use a file's menu

{{Secondaryclick}} any file row to reach all three: in the **Changes** list, in the file
list of a commit (in **History**, or a PR's **Commits** tab) or of several commits read as
one diff, in a PR's **Files** tab, or in a **Compare** / local-PR file list. On those
historical surfaces **Blame** is pinned at that commit or branch (the newest commit, when
there are several) — you see the file *as of* that revision, not your working copy. In
**Changes**, a new file has no history or blame yet, and a submodule can't be opened with
**View file**.

In **History**, **Compare** or a pull request, the same menu copies the file's path, as
**Copy file path** (the full path in the folder you have open) or **Copy relative file
path**. When the diff belongs to the branch you have checked out, the menu also has an
**In your working tree** group: **Show in Explorer**, **Open in _your editor_** (once
you've set an external editor in **Settings**) and **Open with default program** (a file
your system would run instead is refused). These act on the file as it is on disk now,
not on the version in the diff. The group shows for a commit opened from **History** or
**Compare** when that commit is in the history you have checked out, for several commits
read as one diff when the newest of them is, for **All changes** in **Compare**, and for a
pull request, its commits included, while its branch is checked out here. If nothing is at
that path now, and it isn't inside a linked folder, the group reads **Not in your working
tree** and its items are held. For a folder, such as a submodule, or a link, it has only
**Show in Explorer**. Choosing an item checks the path again first: if the file has gone,
a short message says so, and if the check fails, or the path is inside a linked folder,
nothing opens and the error is shown.`,
};
