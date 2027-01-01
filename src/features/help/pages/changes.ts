import type { GuideSection } from "../content";

export const changesPage: GuideSection = {
  id: "changes",
  label: "Changes, diffs & commits",
  group: "git",
  body: `# Changes, diffs & commits

The **Changes** tab ({{kbd:tab-changes}}) lists your modified files, split into
**Staged** (included in the next commit) and **Changes** (not yet staged).

If Git can't read the status (a broken submodule, for example), the tab says so with
Git's message: **Retry** checks again, **Details** shows the full text with Copy, and
the view keeps checking on its own. A check that fails after the list has loaded keeps
the last list up, with a line above it saying it couldn't refresh.

## Staging

- Click a file to see its diff. The gear at the top of the diff opens the
  **Diff options** sheet, where you pick **Unified** or **Split** (see below).
- Stage or unstage a file with the **+ / −** button on its row, or press
  {{key:space}} on the focused row; {{key:enter}} on a row opens its diff.
  In the list, {{key:tab}} stops on the file you're on, {{key:up}} and {{key:down}}
  move between files, and the next {{key:tab}} reaches that row's stage button.
  **Stage all** and **Unstage all** do the whole list.

### Open or read a file

- Double-click a file to open it in your external editor (set in **Settings**), or in
  its default program when none is set. A file your system would run rather than open
  (a script, an installer, a shortcut) is refused with a note, and **Show in Explorer**
  is a click away. A renamed file opens under its new name. A file deleted from your
  working tree has nothing to open, and a short message says so. The command palette's
  **Open changed file** opens the file you're viewing. A file's {{secondaryclick}} menu
  marks the item a double-click runs, and leaves its Open items out for a deletion you
  haven't staged yet. A submodule opens as its own repository instead, and an untracked
  folder shows in your file manager. To read a file here in the app, choose **View file**
  in the same menu (see *Exploring a file's past* in *History & git operations*).

### Submodule rows

- A changed submodule's row is tagged **Submodule**, and selecting it lists its commits
  and the files changed inside in place of a diff (see *Submodules*). A submodule whose
  commit hasn't changed has nothing to stage: its **+** says to commit inside the
  submodule first.

### The next file to stage

- When the file you're viewing has nothing left to stage, the next file in
  **Changes** opens in its place (the one above it, at the end of a section),
  whether you staged it whole or line by line. Files the filter hides, files in
  a folded folder and conflicted files are skipped. If the staged file's row had
  focus, focus moves to that file's row too. Unstaging works the same way in
  **Staged**. When no file is left in the section, the diff pane goes back to
  *Select a file to see its changes*, and if the row had focus, focus moves to
  the file's new row (or above the list, when the filter or a folded folder
  hides that row).

### Line counts on rows

- File rows show their own **+added -deleted** line counts, left of that button. They
  count per side, so a file you staged and then edited again shows what's staged on
  its Staged row and what's still outside it on its Changes row. Binary files read
  \`bin\`, or \`mode\` / \`renamed\` when only the file mode changed or the file moved
  and Git can confirm its content is unchanged. Untracked files count every line as an
  addition from the moment they appear (files Git converts as it stores them, such as
  Git LFS files, wait until they're staged), and conflicted rows show none while the
  conflict is unresolved.

### Stage hunks or lines

- **Hunk-level staging** — in a file's diff, each hunk has its own Stage hunk and
  Discard… buttons, or Unstage hunk on a staged file's diff (in a narrow diff pane they
  read Stage and Unstage, and a long hunk header shows in full on hover). Discard
  returns the hunk to the file's staged version when part of the file is staged, to the
  last commit otherwise, and removes it from an untracked file. To discard a staged
  hunk, unstage it first. A very large diff opens with up to its first 1,000 lines, and
  every hunk shown in full keeps its hunk buttons; **Show full diff** at the bottom
  brings in the rest. A hunk that limit cuts short gets its buttons once the full diff
  shows; until then, a drag selection still acts on just its visible lines. Staging,
  unstaging or discarding a hunk keeps your place in the diff, with keyboard focus on
  the hunk now in that spot.
- **Line-level staging** — drag across the line-number gutter to select specific lines,
  spanning as many hunks as you like, then stage or discard just those (or unstage
  them, on a staged file's diff). Discarded lines go back where a discarded hunk would:
  to the staged version or the last commit, or out of an untracked file. In both the
  unified and the split view a drag picks up every changed line it crosses, added and
  removed alike; hold Shift while dragging to take one side of a change on its own.
  Hold {{key:mod}} while dragging and the new run joins the selection instead of
  replacing it; a plain drag starts a fresh one.
  {{kbd:stage-selected-lines}} stages the selection (or unstages it, on a staged file's
  diff) without reaching for the button, and the command palette offers **Clear line
  selection**. Acting on a selection from its bar, clearing it included, keeps keyboard
  focus in the diff. A file whose change isn't UTF-8 text stages, unstages and discards
  only as a whole, keeping every byte exact; its diff says so.

### Act on several files

- Select multiple files ({{key:mod}}-click, or Shift-click for a range), then {{secondaryclick}}
  to act on the selection. Each menu action shows how many selected items it applies
  to, and one that applies to none is left out of the menu; the exception is **Stage**,
  which stays in view but unavailable when every selected unstaged file has a name
  Windows reserves. **Stage** and **Discard** take the selected unstaged rows, and
  **Unstage** the selected staged ones. **Stash**{{ai}}, **Exclude from AI**{{/ai}} and
  **Ignore** count each selected file once, and a stash takes the whole file, staged and
  unstaged changes alike, even when only one of its rows is selected. **Untrack** covers
  the selected files Git can untrack, skipping new files and staged deletions.
  **Discard** leaves selected conflicted files out and shows "N of M" when it does;
  **Stash** is unavailable while any file in the repository is conflicted. The command
  palette ({{kbd:command-palette}}) offers Stage / Unstage selected files too.

### Filter, fold and group the list

- Filter the list by path, or by category (new / modified / deleted, included /
  excluded) with the funnel button.
- Click the **Staged** or **Changes** heading to collapse that section, and again to
  bring it back ({{key:enter}} or {{key:space}} on the focused heading does the same).
  The heading keeps its file count, and **Stage all** / **Unstage all** still act on
  every file in a collapsed section. Collapsing drops the section's files from a
  multi-selection and leaves the diff you have open on screen. Both sections open
  again when you switch repositories.
- The **Directory tree view** button in the filter row swaps the flat list for a
  compacted directory tree: single-child folder chains merge into one row, and shared
  prefixes roll up. Click a folder to collapse or expand it ({{key:enter}} or
  {{key:space}} does the same); from the keyboard {{key:up}} and {{key:down}} walk
  folders and files alike, {{key:left}} folds the folder you're on or jumps to its
  parent, and {{key:right}} unfolds a folder or steps inside it. Collapsing a folder
  drops its hidden files from a multi-selection, and the diff you have open stays open. Selection, staging,
  and filtering behave the same in both views, and file rows keep their
  {{secondaryclick}} menu. A folder row's {{secondaryclick}} menu stages, discards
  or stashes the files shown under it (in Staged: unstages or stashes them), and can
  copy the folder's path or **Show in Explorer**. Its stage, unstage, discard and
  stash items count the files they apply to; **Discard** and **Stash** are left out
  when they'd apply to none, and **Stage** stays unavailable when every file shown
  has a name Windows reserves. **Discard** leaves conflicted files for the conflict editor
  and its confirm says how many it skipped. **Stash** stays unavailable, marked
  "resolve conflicts first", while any file is conflicted. When the filter hides
  some of the folder's files, the menu says how many it leaves alone. *Stage
  folder*, *Unstage folder*, *Discard changes in folder* and *Stash changes in
  folder* in the command palette do the same for the folder you've arrowed to.
  The view you pick is remembered for every
  repository. *Toggle directory tree view* in
  the command palette ({{kbd:command-palette}}) flips it too (palette-only by
  default — bind a key in **Settings → Keyboard**).

### Discard all changes

- **Discard all changes…** clears the whole working tree after a confirm. It sits on the
  changes list's own {{secondaryclick}} menu (over the header or the empty space below
  the files), in the branch ⋮ menu beside **Stash all changes…**, and in the command
  palette ({{kbd:command-palette}}). Tracked files go back to the last commit, and untracked
  files move to the **recycle bin**, so they stay recoverable. While a merge, rebase,
  cherry-pick or revert is in progress, both menus hold it and the command palette answers
  with the reason: finish or abort that operation first, for example with **Abort** in the
  banner over the changes list. A stopped \`git am\` holds it too, and ends only in a
  terminal. A discard runs as one operation on the snapshot it took when you confirmed, so
  nothing staged or written midway is swept away without a recycle-bin copy. Two things
  get no copy: a new file with a Windows-reserved device name (below), and a repository
  that replaced a tracked file, which Git deletes outright, commits included — the confirm
  says so whenever one is present. On a large working tree that can take a while,
  and another GitDesktop action started meanwhile waits for it: if the discard is still
  going after ten seconds, that action stops with *A discard is still running — try
  again when it finishes.* rather than landing partway through. On Windows, a junction (a
  link to another folder) that stands where Git puts something else back, or whose files
  Git lists as new, is removed as a link, and the folder it leads to keeps its files. A
  junction that Git tracks files through stays, and those files are put back where they
  are. If a new file sits behind such a junction or any other link, or has a path part
  ending in a dot, a space, or \`.{GUID}\`, nothing is discarded and the message names
  that file.

## The diff viewer

- **Syntax highlighting** for most languages, with a per-file **language override** if a
  file is detected wrong (or turn highlighting off). A narrow pane drops the override's
  button from the toolbar; *Change diff language…* in the command palette (palette-only
  by default — bind a key in **Settings → Keyboard**) still opens the picker.

### Compare images

- **Image diffs** caption each version with its pixel dimensions and file size, and show
  the two side by side until you pick another view (below). A file too large to decode
  safely shows a **Too large to preview** pane instead, with the file's size when it's
  known. A side that couldn't be read says why, with **Retry** when reading it again could
  help. In **Side by side**, or when only one version is drawn, click an image, or
  {{key:tab}} to it and press {{key:enter}}, to open it fullscreen: the image over a
  dimmed backdrop, with gray squares behind any see-through part, its label and pixel
  dimensions along the bottom, and a **Fit** / **100%** toggle. In **Fit** view
  {{key:left}} and {{key:right}} move between the old and new sides; at **100%** the arrow
  keys pan the zoomed image, and {{key:escape}} closes either way. The **SVG** preview
  above a text diff and the image diffs inside the stashes dialog open the same viewer.
- **Image views** — when both the old and the new version of an image are drawn, a
  switcher above them offers four ways to compare: **Side by side**, **Swipe**,
  **Onion skin** and **Difference**. The last three lay both versions in one frame at the
  same scale with their top-left corners together, so a change of size shows too.
  **Swipe** puts the old version to the left of a line and the new one to the right; drag
  anywhere on the image, or use the slider under it, to move the line. **Onion skin** lays
  the new version over the old, and its slider sets how much of the new one shows.
  **Difference** turns whatever is the same in both black, so what changed stands out.
  Each slider starts in the middle and takes the arrow keys, {{key:home}} and
  {{key:end}}. The switcher is one {{key:tab}} stop, and the arrow keys change the view at
  once. The view you pick is remembered for every image diff, the SVG preview above a text
  diff included. Run *Switch image view* from the command palette
  ({{kbd:command-palette}}) to step to the next view while the switcher is on screen. To
  use it in a dialog such as **View stashes**, where the palette can't open, assign it a
  key binding in **Settings → Keyboard** (it has none by default). An added or deleted
  image has no switcher, and neither does a pair with a side that's too large to preview,
  couldn't be read or has no picture to show.

### Binary files

- **Other binary files** show their size change under the binary-file notice, such as
  *1.2 MB → 725 KB · 486 KB smaller (−40%)*, or *Deleted file · 900 KB* for a removed one.
  When two different sizes round to the same figure, the line gives exact byte counts.
  A screen reader always hears the exact counts. A changed file mode gets its own line.
  GitHub and Bitbucket pull requests show sizes too, and on GitHub that covers files
  your clone doesn't have (on a GitHub Enterprise host once \`gh auth login\` has
  signed you in to it). A non-image binary file with unstaged changes (in your
  working tree or an agent session's) also offers **Open with default program** (a file
  your system would run instead is refused) and **Show in Explorer**; for a deleted one,
  **Show in Explorer** shows the nearest folder that still exists. When a non-image
  binary file and a symbolic link trade places, in either direction, local diffs show
  both the binary side's size line and the link's text. A pull request's **Files** and
  **Commits** tabs do the same for any binary file, an image included (with the size
  line on GitHub and Bitbucket only). The link's line takes comments on the **Files**
  tab, and on the **Commits** tab when the file became the link, since commit comments
  anchor to the new side.

### Diffs in pull requests

- **Pull request diffs** on a pull request's **Files** tab, and in a commit opened from
  its **Commits** tab, expand the lines above and below each change and preview changed
  images (an SVG shows its preview above its text diff), on GitHub, GitLab and
  Bitbucket. The files are read from your clone when it holds the pull request's
  commits, and from the forge otherwise, so on GitHub a pull request from a fork needs
  nothing checked out. A renamed file's old side is read at its old path, and a commit
  is compared with its first parent. The diff may show just its changes first, then
  fill in the surrounding lines in place, keeping the line at the top of the view where
  it was. A very large file, or one with a line longer than 4,000 characters, keeps the
  changes-only view.

### Preview Markdown

- **Markdown preview** — markdown and MDX diffs add a **Raw / Preview** toggle to the
  diff toolbar. **Preview** renders the file's new version as formatted prose
  (headings, tables, highlighted code fences, mermaid flowcharts), so a docs change
  reads the way it will ship, and frontmatter (an unbroken leading \`---\` or \`+++\`
  block) stays out of the render. Images stored in the repository render from the
  version being previewed.
  MDX renders approximately: components and expressions appear as plain text.
  **Raw** stays the default for every file. The toggle appears on the working tree,
  commit details, several commits read as one diff, stashes, an agent session's worktree
  changes, a file's history, and branch compare — on those a deleted file previews
  the version from before the diff instead. A pull request's **Files** tab (and a commit
  drilled into from its **Commits** tab) offers it once the PR's commits are available
  locally, after **Checkout** or a fetch that brought them in; those read the new version
  alone, so a file the PR deletes shows **Nothing to preview**. *Toggle Markdown preview*
  in the command palette (palette-only by default — bind a key in **Settings →
  Keyboard**) flips it too.
  While a comment you're writing is open in the diff, the toggle waits: finish or close
  the comment first, so its text isn't lost.

### Large and generated files

- Very large diffs are capped (with a **Show full diff** escape hatch) so a huge file
  never freezes the view.
- Files that look **generated or minified** (one enormous line — bundles, source maps,
  \`.tsbuildinfo\`) show a placeholder instead of freezing the view — **Show diff anyway**
  renders a safely shortened version.
- In a diff, a line of 4,000 characters or more is cut. When a changed line differs
  from its old version only past that point, both are shown from near the change.

### Diff layout and whitespace

- **Diff options** — the gear in the diff toolbar opens one sheet for the diff's view
  settings: **Hide whitespace changes** and the **Unified** or **Split** layout. Each
  change applies at once, and the sheet stays open while the diff it sits on stays in
  view; {{key:escape}} or a click outside closes it. *Use unified or split diff* in the command
  palette (palette-only by default — bind a key in **Settings → Keyboard**) switches
  the layout too while a diff is on screen and wide enough for split, though not
  during a line selection, a discard confirmation or Markdown preview. While you're
  writing a line comment, replying to a thread in a diff, or editing a review comment
  or a pending review comment there, Unified and Split stay locked until you finish or
  close it, and that diff's **Show full diff** waits too, so the text isn't lost.
- **Split renders as unified** while the pane is too narrow for two readable columns;
  hovering the sheet's **Split** option shows why, and screen readers read the reason
  with it. Your preference is kept either way, so widening the pane brings the split
  view back.
- **Hide whitespace changes** — the **Diff options** sheet hides changes that only
  touch spaces, tabs or line endings, so a re-indented file shows only the lines whose
  content changed; an added or removed blank line still shows. It applies to every
  local diff (the working tree, commit details, several commits read as one diff, a
  file's history, branch compare, stashes and an agent session's changes) and to pull
  request diffs on GitHub, GitLab and Bitbucket (the **Files** tab and a commit in the
  **Commits** tab), and stays on until you turn it off; a dot on the gear marks it. While
  it is on, hunks and lines can't be staged, unstaged or discarded from the Changes
  diff, and the note above the diff offers **Show whitespace**; whole files still stage
  from their rows. A file whose only changes are whitespace says so. The line counts in
  file lists keep counting whitespace changes. While a diff is on screen, *Show or hide
  whitespace changes* in the command palette (palette-only by default — bind a key in
  **Settings → Keyboard**) flips it too. While you're writing a line comment on one of
  these diffs, replying to a thread, editing a comment or editing a pending review
  comment inside it, it stays locked until you finish or close the comment, so the draft
  isn't lost. A commit comment you're editing in the list below the diff stays in that
  list, draft and all, until you finish or close the edit, whatever the diff shows
  meanwhile. A commit comment on a line hidden this way stays in the comment list; while
  its file is open, **Show whitespace** sits beside it. A commit comment the open diff
  doesn't draw for another reason stays listed too, naming each control that draws it
  inline, in the order you press them: **Raw** while Markdown **Preview** is up, **Show
  diff anyway** on a file that looks generated, and **Show full diff** past the shown
  part of a long diff. A pull request file keeps showing whitespace changes, and says so
  above its diff, when its two versions couldn't be compared, when it is over the size
  limit, when the versions read don't match the pull request's diff, or when you're
  offline and a version it needs can't be read.

### The file list beside a diff

- **The file list beside a diff collapses** to a thin strip, handing the diff the whole
  pane. Use the caret above the list, or *Collapse or expand the diff file list*
  (palette-only by default — bind a key in Settings); a pane too narrow to hold both
  collapses it for you, and opening it there puts the list above the diff, where it
  scrolls on its own. You'll find that list on a commit's files, in **Compare**, on a
  pull request's **Files** and **Commits** tabs, and anywhere else a file list
  sits beside a diff.
- **Filter the file list beside a diff** by typing in the field above it: the list
  narrows to the paths that contain what you typed, and the count in the field shows
  how many match ("2 of 13"). The open file's diff stays where it is while you type.
  Press {{key:enter}} to open the first match, or {{key:down}} to move into the list.
  When a Markdown **Preview** in the diff, or the comments listed under a commit, has
  focus and text to search, {{kbd:focus-filter}} opens find. Otherwise it focuses the
  field from the file list or diff, or anywhere on the **Compare** tab while it lists
  files, expanding a collapsed file list first; pressed again in the field, it opens
  find when the diff or the commit's comments have text to search. {{key:escape}} or
  the field's clear button empties it. Your text stays as you move from one commit,
  comparison or pull request to the next (from stash to stash while the stashes dialog
  is open), and a collapsed list shows a funnel while a filter is applied. The filter
  is on the files of one commit or several, in **Compare**, on local pull requests, on a
  pull request's **Files** and **Commits** tabs, in **View stashes** and in **Recover
  lost work**{{ai}}, plus an agent session's changes{{/ai}}.
- **Group the file list beside a diff by directory** with the **Directory tree view**
  button beside its filter field. It works wherever that list has a filter (see
  the list above). Fold a folder you're done with by clicking it or pressing
  {{key:enter}} or {{key:space}} on it. {{key:up}} and {{key:down}} walk folders
  and files, {{key:left}} folds the focused folder or jumps to its parent, and
  {{key:right}} unfolds it or steps inside. While a filter is applied, every
  folder that holds a match opens and folds don't change; your folds come back
  when the filter clears. Folds belong to the list on screen: a list that shows
  a different commit, comparison, stash or pull request{{ai}}, or another agent
  session,{{/ai}} starts unfolded, and switching repositories clears them all.
  GitDesktop remembers one view for the file lists above and a separate one for
  the Changes list. Run *Toggle directory tree view in file lists* from the
  command palette ({{kbd:command-palette}}). To use it in a dialog such as
  **View stashes**, where the palette can't open, assign it a key binding in
  **Settings → Keyboard** (it has none by default).

## Committing

Write a **summary** (there's a 72-character budget indicator) and an optional
**description**, then **Commit** ({{kbd:commit}}).

- **Co-authors** — add collaborators; the picker suggests people from the repo's history
  and writes proper \`Co-authored-by:\` trailers.

### Hooks, sign-off and push

- **Commit options** — the arrow at the right end of **Commit**, in the box and in the
  dialog, opens a menu of three options, each described below. A line above the button
  sums up what they add to the next commit, such as *Skipping hooks · Signed off · Then
  push to origin/main*. The command palette ({{kbd:command-palette}}) has the same three,
  as *Skip hooks for the next commit*, *Add Signed-off-by to commits* and *Push after
  commit*.
- **Skip pre-commit and commit-msg hooks** covers one commit: the one you're writing. Git
  skips those two hooks and still runs any others. The option turns itself off when the
  commit lands; if the commit fails, it stays on with your message.
- **Add Signed-off-by** adds a \`Signed-off-by:\` line, with the name and email Git
  commits as, to every commit you make here, amends included. A message that already
  ends with your line, alone or among other trailers, doesn't get a second one. It's off
  until you turn it on, and remembered per repository.
- **Push after commit** pushes the branch to the remote branch it tracks as soon as the
  commit lands. It's also off at first and remembered per repository. It only updates a
  branch that's already on the remote: it never publishes one and never force pushes. It
  doesn't push after an amend, on a detached HEAD, or while the branch isn't published,
  is marked **Keep local**{{ai}}, belongs to an agent session{{/ai}} or has commits to
  pull first. It also holds back when a plain **Push** wouldn't go to the branch yours
  tracks. Whatever the reason, the option's label gives it in parentheses. Switching to
  another repository while the commit's hooks still run doesn't stop the push. If a push
  is still running when your commit lands, the new push waits for it, then goes out too.
  If one of your Git hooks replaces the commit once it's made, for example by amending
  it, the push is skipped and a message says so. If a push it starts is stopped or fails,
  your commit stays and a message says why. To send it yourself, start with **Fetch** in
  the commit's repository: **Pull** and **Push** beside it then show what comes next,
  such as commits to pull first.

### Write the message

- **Pop the box out** into a dialog with room to write and your staged files listed
  beside it: use the commit box's **Open commit dialog** button, or the same command
  in the palette (palette-only by default — bind a key in Settings). That list is
  read-only; staging stays in the **Changes** panel. The palette route reaches the
  dialog from any tab, and with the sidebar collapsed.
{{ai}}- **Generate with AI** ({{kbd:generate-commit-message}}) — write the summary and
  description from your staged diff (see *AI & automations*).

{{/ai}}### Undo the last commit

- After committing, **Undo** ({{kbd:undo-commit}}) reverses the last commit and
  returns your message to the box. If the box already holds a title or description
  other than that commit's message, Undo asks before replacing it, and Cancel does
  nothing. Undoing a branch's *first* commit also asks — it has no parent to fall
  back to, so the branch ref goes with it. If another Git process commits or switches
  branches after History last showed it, or while the undo runs, Undo stops without
  undoing anything and says so. While a commit from the commit box is still running in
  this repository, Undo asks you to try again when it finishes. While a merge, cherry-pick
  or revert is in progress, Undo is held: its menu item says to finish or abort that
  first, and the shortcut and command palette say the same before any other prompt. With
  unresolved conflicts and no operation in progress, Undo is held the same way until they
  are resolved. Undo is offered only while the latest commit is unpushed: on a branch with
  an upstream, while the branch is ahead of it; on a branch with no upstream whose latest
  commit a remote branch already has, its menu item says the commit is already pushed.
  While History is still checking which commits are pushed, the menu item waits and says
  so, and the shortcut says to try again in a moment. Undo checks the remotes once more
  just before it runs, so a commit you pushed from a terminal a moment earlier stays where
  it is and Undo says it's already pushed. If the repository's state can't be
  read, Undo stops without undoing anything and says so. On a detached first commit,
  or when the latest commit's parent was never fetched (the oldest commit of a shallow
  clone), there is nothing to undo onto, and Undo says so instead. Fetching more
  history from a terminal (\`git fetch --deepen=1\`) gives that commit a parent, and
  Undo works again once you're back in the app.

### Untracked files and reserved names

> Discarding an **untracked** file moves it to the recycle bin, so it's recoverable —
> it isn't deleted outright. The exception is a name Windows reserves for a device
> (\`nul\`, \`con\`, \`com3\`): the recycle bin can't take one, so those are removed
> permanently. On Windows git can't stage such a file at all, so its **Stage**
> control explains that rather than failing, and **Stage all** stages everything else.
> **Stash** works around them too, whether it's **Stash all** or a stash of selected
> files or a folder: everything else is stashed and the reserved-named file stays put;
> if they're the only changes, Stash all explains why nothing can be stashed.`,
};
