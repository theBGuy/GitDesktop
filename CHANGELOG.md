# Changelog

All notable, user-facing changes to GitDesktop are recorded here. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries are curated for humans. Each user-facing change adds a small fragment file
under `changelog.d/` (see its README); those are assembled here at release time by
`pnpm release:prepare`, so `## [Unreleased]` is generated — don't hand-edit it.
`pnpm changelog` drafts starting-point bullets from the commit history and
`pnpm changelog:preview` shows the pending fragments.

## [Unreleased]

## [0.18.1] - 2026-12-22

### Fixed

- **Keep protects an agent session's edits and your other branches.** It won't
  run while it would lose uncommitted edits, or when the agent switched the
  worktree to another branch, and it finds that out before it squashes or stops
  anything. It also works when a later turn undid an earlier one, or when the
  session's folder is gone. In Best-of-N, **Keep & discard** removes only the
  sessions you confirmed.
- **An agent's edits are kept when its turn fails or you stop it.** GitDesktop
  commits them to the session like any other turn's, so you can review them in
  **Changes**, keep them, or carry on from there. Commits the agent made itself
  on the session's branch count too. Edits left by a turn that a restart cut off
  are committed when you send the next message, and a merge that still has
  conflicts is left for you to resolve. If Git refuses the commit, or the agent
  switched its worktree to another branch, the turn's edits stay uncommitted
  there and the turn says so. **Discard** asks first whenever a session still
  holds changes. New files count in all of this, even if your Git settings hide
  untracked files.
- **AI agents on Windows run on the Node you installed.** That holds for an agent
  set up through npm in every repository, even one with a `node.exe` of its own.
  Outside a container, opencode doesn't start while the repository's top folder
  holds a program file named like a tool it uses, and the message names that
  file.
- With no local changes in a short window, the **Changes** tab scrolls, so all
  of its buttons stay within reach above the commit box. A long editor name
  there ends in an ellipsis and shows in full on hover.
- **Claude session costs add up correctly after the first message.** Each turn
  shows what that turn cost, and a session's total is the sum of its turns. Plans
  and research runs add up their turns the same way. With an older Claude Code
  that reports only running totals, turns after the first show no cost. Sessions
  and research runs saved by an earlier version keep their old figures, so their
  totals can read too high.
- **Follow-up messages reach Codex.** You can send Codex another message in a
  session, a plan or a research run, and it carries on from the conversation so
  far with the same file access as the first message.
- **Codex runs carry on through a brief connection drop.** A session, plan,
  research run or review shows that Codex is reconnecting and then finishes as
  usual. When Codex does fail, you see the reason it gave.
- **Git hooks and settings an agent adds in a container session stay off while
  GitDesktop works in its folder.** It ignores them when it reads or saves the
  work there. Once an agent has worked there, your own hooks don't run in that
  folder either. A hook file you keep on the branch is part of your repository
  again, so review it before you check the branch out.
- The file list beside a diff now opens above the diff in a narrow window, so
  the diff keeps the full width of the pane while the list is open and the
  list scrolls on its own. This applies to commits, **Compare**, stashes, an
  agent session's changes, and a pull request's **Files** and **Commits** tabs.
- An unsent Jira comment stays with its own site when you link the repository to
  a different one, and an edit you had open on a comment there is dropped.
- Holding Enter in a Jira issue's **Log work** fields sends the time only once.
  If that try fails, nothing is sent again until you press Enter or **Log**. An
  Enter that confirms a word in a Japanese or Chinese input method only confirms
  the word, there and when you edit a worklog, the estimate or labels.
- A long branch name in a pull request's header wraps in a narrow window, so
  you can read all of it. Above the conflict editor it takes two lines at most,
  and hovering shows the full name. When the merge notice is short of room, its
  buttons move below its text. Text that's still cut shows in full on hover, and
  the buttons and conflicting file names stay inside the page.
- A project board column fits the board in a narrow window, so its right edge
  and card count stay in view.
- Check and job names stay readable in a narrow window. When a pull request's
  checks list or a run's jobs list is short of room, the buttons beside each
  name shrink to their icons, and hovering one says what it does or why it's
  unavailable. The checks summary wraps between its counts and stays
  inside the page.
- The tips for selecting several files or project cards take one line in a
  narrow window, with the full text under **More**, so more of the list or
  board stays in view. Dismissing one keeps your keyboard place, and so does a
  list that shrinks to a single item.
- In a narrow window, **Changes** and **History** read in full with the sidebar
  tabs on top and nothing from **More** open, the staging diff shows a short
  "2 lines" count that fits, and a Commit button that's ready to press shows a
  long label in full on hover.
- The **Merge** and **Base** pickers in the pull request dialogs share their row
  fairly, so a long branch name on one side leaves the other readable. A name
  that doesn't fit ends in an ellipsis and shows in full on hover.
- The repository header makes room for its controls in a narrow window. Below
  about 1050 px wide, **User guide** and **Settings** share one **Help and
  settings** menu that shows their shortcuts, the header's controls sit closer
  together, a long repository name keeps its first letters in view, and the
  bell's finished-task count moves to its hover text; the finished tasks stay in
  its list. **Fetch**, **Pull** and **Push** show as icons below about 825 px.
- The repository switcher stays inside a short window: **Open repository…**,
  **Clone repository…** and **Create repository…** are always in view, and the
  list of repositories scrolls above them.
- Repository tabs with the same name split their room evenly between the name
  and the part of the path that tells them apart, so a long folder name leaves
  space for the repository's own.
- **Settings → Git** ends a long line endings choice in an ellipsis when it
  doesn't fit.
- **Comments and READMEs keep to their own place.** HTML in a comment, an issue,
  a pull request, a README or an AI reply can't spread over the app around it,
  widen its page, restyle it or press its buttons.
- Hovering the **User guide** button shows the shortcut you've set for it, in
  the repository header and on the welcome screen.
- **Removing a worktree asks first about new files that aren't committed.** That
  now holds when your Git settings leave untracked files out: a worktree with
  some in it is removed only when you choose to force it.

## [0.18.0] - 2026-12-22

### Added

- **Google Antigravity as an agent CLI.** Pick Google Antigravity (CLI) in
  Settings → AI for commit messages, branch names, pull request descriptions and
  reviews, or as the agent for sessions, Plan and Research, signed in with your
  Google account and no API key. It runs on Windows with agy 1.5.20 or newer, on
  this computer only. Effort comes from the model you pick (models whose
  names end in low, medium, high or xhigh), and each run draws on your weekly
  Antigravity quota. When a permission rule blocks a review's step, or
  Antigravity skips one it lacks permission for, the finished review keeps a
  warning line saying so, in Previous reviews and in what an automation posts. A
  review that isn't agentic can't read your files, so a file read blocked there
  adds no warning.
- **Create labels from the label picker.** In the **Labels** picker of a pull
  request, issue or GitHub discussion, and in **Create issue** and **Create
  pull request** (**Create merge request** on GitLab), type a name no label has
  yet and pick **Create label**: choose one of eight colors or enter a hex, add
  an optional description, and the new label comes back already checked. Works
  on GitHub and GitLab, and agents can create labels over MCP when remote
  writes are on.
- **Tree view for the file list beside a diff.** Group a commit's, comparison's,
  stash's or pull request's changed files, or an agent session's changes, by
  directory and fold the folders you're done with, using the mouse or the arrow
  keys. One toggle covers every such list, and *Toggle directory tree view in
  file lists* is in the command palette.
- **Find in page.** Search the text you're reading in a release's notes on the
  **Tags** tab, in pull request, issue and discussion conversations (local and
  Jira ones included), in the comments listed under a commit, a project's
  status update history, a README in Explore, the description of a Dependabot
  alert, a security advisory or a GitLab finding, the AI review you run on a
  pull request and the saved reviews you expand under Previous reviews, an
  agent's replies in a session, plan or research run, and in the user guide,
  the same way on Windows, macOS and Linux. In a diff it searches a Markdown
  file's rendered Preview and the review threads and commit comments drawn on
  its lines, on Changes, History, Compare, pull requests, stashes, **Recover
  lost work**, a file's history and an agent session's changes. Every match is
  highlighted with a count such as "2 of 13", **Match case** and **Match whole
  word** narrow the search, and `Enter` / `Shift`+`Enter` in the find field, or
  `F3` / `Shift`+`F3` outside a text box, step through the matches. Open it
  with `Ctrl`+`Alt`+`F` (`⌘`+`⌥`+`F` on macOS), or press the filter shortcut
  (`Ctrl`/`⌘`+`F`) anywhere in the pane you're reading, its comment box
  included (a diff counts while it shows a Markdown Preview), or a second time
  in a list or file filter. On a screen with no list or file filter, you can
  use the shortcut anywhere but a Raw diff to search the text you're reading.
  On a pane with no text to search, find stays out of the way and the shortcut
  does its usual job, focusing the list or file filter where the screen has
  one. Outside a text box, `F3` opens find on your last search.
- The MCP server's `diff_refs` tool takes an optional `path` and returns only
  that file's or folder's diff between the two refs. Renames come back paired
  when the read can include each renamed file's other side, and as separate
  halves otherwise.
- The MCP server's `pull_request_diff` tool takes an optional `path` and returns
  only that file's part of the pull request's diff, matched on either side of a
  rename.
- **Mermaid flowcharts in rendered Markdown.** A fenced `mermaid` block that
  describes a flowchart shows as a diagram wherever GitDesktop renders
  Markdown: pull request and issue descriptions, comments, READMEs and the
  diff's Markdown preview. It is drawn in your theme's colors and keeps the
  colors the diagram gives its own nodes and links. Click it, or move to it
  with `Tab` and press `Enter`, and it opens in the image viewer; **Show
  source** under it shows the block's text. A block that can't be drawn stays
  a code block with a note.
- **Tab bar down the side.** Set **Settings → Appearance → Sidebar tabs →
  Position** to **Side** and the repository sidebar lists every tab down its
  left edge: your chosen tabs first, then the rest in groups, each one click
  away. Turn off **Show tab names** for a slim icon bar; in a narrow window the
  names step aside by themselves.
- **Choose your sidebar tabs.** Pick which three tabs sit in the repository
  sidebar's row, and in what order, under **Settings → Appearance → Sidebar
  tabs**; the rest stay in the row's **More ▾** menu, and each tab keeps its
  shortcut wherever it sits. A repository opens on the first of your three tabs
  (or, when that tab is hidden along with AI features, on the tab that takes its
  place), unless GitDesktop remembers where you left it; opening a pull request,
  issue, run or task still takes you to its own tab. **Customize tabs…** in the
  More menu goes straight to the setting.

### Changed

- **The collapsed sidebar shows every tab.** Its icon strip lists every tab,
  your chosen tabs first and the rest in groups, with a **Customize sidebar
  tabs** button at the foot, where it used to show three tabs and a More button.
  On the strip, selecting any of your chosen tabs keeps the sidebar collapsed;
  any other tab reopens it. The arrow keys move along the strip without
  switching tabs, and **Enter** or **Space** opens the one you land on.
- The **Labels** picker now searches as you type, scrolls long lists inside the
  popover, and lists the labels already applied first. From the keyboard, the
  arrow keys move through the labels and Enter checks or unchecks the one you're
  on. Typing highlights the first label that matches, so Enter checks or
  unchecks it straight away; when none matches, the **Create label** row is
  highlighted. Everything you type goes to the search, spaces included. Tab
  stays inside the picker. The pickers in **Create issue** and **Create pull
  request** (**Create merge request** on GitLab) take the same keys.
- Deleting a saved AI review, or kept partial output, from a pull request's
  **Previous reviews** now asks you to confirm first.
- **Pull, Merge and Update from stop under a subtree merge setting.** When
  your Git settings choose a subtree merge (`pull.twohead`, or a subtree
  strategy or option in the branch's merge options), GitDesktop can't tell
  which ignored files that merge would replace, so it stops instead of running
  it. **Pull with rebase**, **Merge** and **Update from** on the branch you
  have checked out stop whenever the setting is on, and so does a pull Git has
  to run whole. Other pulls, **Update from** on a branch checked out in
  another worktree, and the fast-forward that finishes a local pull request's
  merge or brings a GitLab or Bitbucket pull request's branch up to date stop
  when there are changes to bring in. Each says why. Run the operation with
  Git in a terminal when you want the subtree merge.
- **Find on Windows.** The webview's built-in find box no longer opens.
  GitDesktop's own find bar replaces it in the panes it covers. Everywhere
  else, such as in Settings or a diff that shows only code, `Ctrl`+`F` and `F3`
  no longer open a find box.

### Fixed

- The Agent tab's composers now keep every control in reach in a narrow
  window: for a task, a plan or research, the pickers fold onto extra lines,
  and in a very short window the panel scrolls so the submit button can
  always be reached. The follow-up box under a plan or a research report
  keeps its **Send** in reach the same way, and the buttons above it move
  onto further lines instead of running off the edge. In a session, the
  terminal panel gives the reply box its room, shrinking down to its title
  bar if it has to, and the reply box scrolls by itself only in a window too
  short for it. Notifications in a session sit above the reply box, so they
  never cover **Send**, and a container terminal's title bar stays on one
  line, with the ports it was asked to publish one click away under
  **Terminal · container**. The **@** file and **/** command lists stay
  inside the window too, opening below the composer when there isn't room
  above it.
- A new agent session that follows your saved isolation setting no longer starts
  outside a container when loading your settings reports an error. The session
  doesn't start, and you're told and can try again.
- A session you stop while it is starting or while its agent is working stays
  cancelled with no failure notice, even if its start-up then fails or an error
  arrives afterward.
- An agentic review you start from the panel, of a remote or a local pull
  request, can pull each file the prompt cut or left out, one file at a time
  (except Codex and Antigravity reviews, and pull requests opened under a
  fork's **Upstream** view). A file past GitDesktop's read limit for a remote
  pull request's diff can still be read as a whole file.
- Switching AI provider in Settings or in the pull request review panel no
  longer hands the new provider the previous one's CLI path, and switching back
  before you leave that page brings back the path you had set.
- AI conflict resolution now stays within the width of a narrow pane: its view
  switcher wraps, and a long model name shortens so the file path stays visible.
  In a pull request's conflict views, long paths and lines stay inside the
  editor.
- AI conflict resolution now opens the proposed file for your review when the
  agent sends its whole answer at once, as Codex does.
- **AI label suggestions on GitLab keep each label's own capitalization**, so a
  project with both `bug` and `Bug` gets the one the draft named.
- An Anthropic API key now works for generation, reviews, **Test connection**
  and the live model list.
- When a remote pull request's diff is too large to read in full, an automated
  review of it now takes the changed files from the pull request where it can
  read them, so files past the cut stay on the list it reviews, and the review
  is told when that list may be incomplete. A review that reads only the diff
  still leaves off the files your AI ignore rules hide. Automated agentic
  reviews run by a CLI agent are also told to read the files the diff left
  out, as reviews from the panel are.
- Best-of-N keeps your prompt in the composer when none of its sessions could
  start, so you can adjust and run it again.
- Closing a file's menu in the Changes list after that file was staged,
  unstaged or folded away keeps keyboard focus in the Changes panel, so you can
  carry on from the keyboard without a click.
- Staging an untracked nested repository in the Changes list moves on to the
  next file, the way staging any other file does.
- In the Changes list's directory tree view, an untracked nested repository
  shows as one row named for its folder, with a trailing slash.
- A CLI agent review that reads your repository, Codex reviews included, works
  from the commit it reviews, checked out for the agent when your checkout is
  at another commit, and stops with a message when GitDesktop can't tell which
  commit that is or can't prepare it; an agentic review by an API model stops
  the same way when GitDesktop can't tell which commit it reads.
- Closing the command palette with Escape puts keyboard focus back where you
  were, when that control is still there and can take it, and a command run
  from it starts from there too, so the arrow keys keep working without a click.
- Collapsing the comment box with the "Collapse or expand the comment box"
  command while you work elsewhere, such as in a sidebar list, leaves keyboard
  focus where you were; from inside the box, focus moves to the folded strip.
- Jumping to the next or previous conflict now brings the start of its header
  back into view when the file is scrolled sideways.
- Resolving a pull request's conflicts in a narrow window now stacks the
  conflicted files above the editor, so the editor keeps the full width of
  the pane and the file list scrolls on its own.
- **Labels with double quotes in their names apply when you create a pull
  request on GitHub**, along with the other labels and assignees you picked
  for it.
- **Detail views fit short windows.** In a short window, the details of a pull
  request, issue, discussion, workflow run or commit now scroll as one column,
  header included, and the content under the header keeps room to read.
  A pull request's merge, close and draft buttons stay pinned at the bottom,
  and Insights and the detail views no longer give the whole window its own
  scrollbar.
- Diffs keep their room in a narrow window: hunk headers stay on one line
  (hover one to read it in full) beside a compact Stage or Unstage button,
  the line-staging hint folds to a single line with a More button, the
  line-selection row keeps every action on screen, and line numbers take
  only the columns the file needs.
- The MCP server's `commit_diff` and `working_diff` tools, and AI branch
  names drafted from uncommitted work, now work in a repository that holds a
  file or folder named like a branch or `HEAD`.
- **Edits stay with the pull request or issue on screen.** When you select
  another one, the controls that would change it now wait until it has loaded:
  deleting a saved AI review, GitLab time tracking, submitting or discarding a
  pending review, and a Jira issue's fields. Edit and delete dialogs act only on
  the item they were opened for.
- **A fast-forward-only pull never merges a diverged branch.** When your
  branch and its upstream have diverged, **Pull** refuses the way
  `git pull --ff-only` does and makes no merge commit, even when the repository
  configures a merge strategy that would merge anyway (`pull.twohead`, or
  `-s ours` / `-s subtree` in the branch's merge options). Re-syncing a GitLab
  or Bitbucket pull request's worktree with its branch refuses a diverged
  branch the same way.
- Typing in the author and label filter (the funnel) on the **Pull Requests**
  and **Issues** lists highlights the first matching author or label and lists
  its group first. When nothing matches, it highlights the row that filters by
  that exact name as an author. Enter picks the highlighted row unless that row
  is unavailable, and the filter stays open with your search in place for the
  next pick.
- Opening the author and label filter (the funnel) on the **Pull Requests** and
  **Issues** lists from the keyboard starts on the first author or label you
  have selected, the row Enter acts on.
- **Pulls check freshly fetched commits for ignored files in more setups.** A
  pull that merges or fast-forwards also checks the commits it has just
  fetched when `submodule.recurse` or `pull.ff` is set, when the remote also
  fetches tags or custom refs, and when the branch lists more than one
  upstream branch. A remote set up to fetch straight into your local branches
  is the exception: Git runs that pull itself.
- **Creating a GitHub issue with a label the repository doesn't have stops
  before anything is created.** The message names the label, for example one
  an agent passed over MCP, and neither the issue nor a new label is made.
- The **Labels** pickers on GitHub and GitLab list a repository's labels past
  the first 100, up to 1,000, and GitLab merge requests and issues show those
  labels in their own colors. Agents listing labels over MCP get the same
  longer list.
- **The label picker on a pull request or issue applies only the labels you
  checked or unchecked**, so a label a teammate adds or removes while the
  picker is open is left alone.
- The MCP server's `commit_diff`, `working_diff` and `diff_refs` tools name
  files from the repository root and include changes outside the server's
  folder when that folder is a subfolder of a repository with git's
  `diff.relative` on.
- **Merge commits from a merging pull or Update from follow Git's wording.**
  With `merge.log` on, the message lists the merged commits once and carries
  no credit lines. **Update from** on a branch checked out in another worktree
  titles its merge the way an in-place update does. On Windows, a pull that
  merges completes however long that message grows.
- **Large merges and rebases get time to finish.** A merge, a rebase or
  **Change base…**, the rebase behind a pull with rebase, continuing or
  aborting a rebase, **Edit history** and the other rewrites that replay
  commits, a local pull request's update or merge (except **Rebase and
  merge**), **Update from** and a fast-forward of a checked-out branch all get
  at least the ten-minute allowance other working-tree operations have. Most
  had 30 seconds.
- **Branches with no shared history are named, with a next step.** When Git
  refuses a pull without rebase, a merge or **Update from** another branch
  because the two histories have no commit in common, the toast names both
  branches and says what to do: fix the remote's URL when it's the wrong
  repository (**Change remote URL…** in the repository menu covers `origin`),
  or merge in a terminal with `--allow-unrelated-histories` to join the two on
  purpose. In a shallow clone it points to `git fetch --unshallow` instead,
  since the missing history can hold the shared commit. Git's own message
  stays under **Details**, and the **Merge** dialog shows the verdict before
  you run it. A few pulls that Git has to run whole show only Git's own
  message.
- In a narrow window the header's **Publish repository…** button folds to an
  icon, and a long repository name shows more of itself wherever the header
  has room to spare. The button keeps its name for screen readers and still
  explains itself on hover. At a raised interface zoom, the smallest window
  now leaves the header more room for its badges and sync controls.
- A pull stops with Git's own error when `pull.autoStash` or `rebase.autoStash`
  holds a value that is not a boolean, before anything is fetched or stashed.
- **Keep skips commits the rewritten upstream already holds.** When a pull
  with rebase asks whether to keep or drop commits a rewritten upstream left
  out, **Keep** now replays only what the upstream is missing. A commit whose
  change already landed there under another id is skipped, so the pull no
  longer stops on a conflict over work that is already upstream. The MCP
  server's `pull` tool keeps the same way.
- **The conflict banner finishes a rebase that stops while recreating
  a merge.** When Git is set to keep merges during a rebase
  (`rebase.rebaseMerges`) and one of them conflicts, **Continue
  rebase** and **Abort** now act on the rebase. The recreated merge
  keeps its author and date, and its commits stay on the branch.
- **Pull with rebase asks before replaying your branch onto an unrelated
  history.** When the upstream shares no commit with your branch and Git has no
  record of where your work started on it, the pull stops before your branch
  changes and names the upstream, its remote URL when it has one, and how many
  local commits it would replay. **Cancel** has the focus and **Replay N
  commits** goes ahead, and the **Rebase** dialog asks the same way before
  rebasing onto a branch with no shared history. When Git can still trace where
  your work started, the pull replays only your own commits, as before. That
  also holds when your branch lists two upstream branches and the first was
  deleted on a remote that fetches only branches: only your own commits move
  onto the one that remains. Remotes that also fetch tags or custom refs get
  this question, and the keep-or-drop question for a rewritten upstream, too.
- The **Repository files** confirmations are clearer about what an action
  changes: removing an ignore rule notes that a rule in your global Git excludes
  file stops applying in every repository that uses it, and force-adding a
  folder says its ignored files aren't listed one by one.
- A Research run keeps its earlier answers after a restart, even when its last
  follow-up was stopped before it produced any text.
- Cancelling a review while its workspace is being prepared stops it before the
  agent starts.
- An AI review pins the commit it reads whenever GitDesktop can name it: its
  diff, the repository files it reads and the saved review come from that
  commit, and a review stops with a message when its pull request keeps moving
  while it loads or its diff can't be tied to that commit. An agentic review's
  pull request tools still read the pull request as it is on the forge, a CLI
  agent review run in a checkout already at that commit also reads its
  uncommitted edits, a review you start from the panel that doesn't read your
  repository can read the diff unchecked when its pull request's full head
  commit can't be read, and so can an automated review that doesn't read your
  repository, when its event names no head commit and a read of the pull
  request fails or gives no full head commit. Your project's
  `.gitdesktop/instructions.md` is still read from your checkout.
- A review of a large pull request is asked to report partial coverage even
  when your AI ignore patterns trim its diff enough to fit the prompt. When
  the part of a diff within the size limit for what a review reads has
  nothing to review, GitDesktop says the diff reached that limit.
- An agent session's **Working changes** list shows each file once, even after
  its deletion was staged and the file was created again.
- **Stash and reapply** stops a pull or merge, and puts your changes back, when
  stashing them would change the Git settings the operation runs with: a file
  in your working tree that your Git config includes has uncommitted changes.
  Commit or discard those changes, then try again.

## [0.17.1] - 2026-12-12

### Changed

- Opening a Jira issue of the linked project from a key on a branch, commit or
  pull request, or from another issue's parent link, switches the Issues list to
  the **Open** or **Closed** tab that lists it and scrolls to its row when the
  list shows it. An issue that opens after you create it on the forge, locally
  or in Jira, or after you promote a local issue, does the same.
- Creating or promoting a local pull request switches the pull request list to
  the tab that lists the opened pull request and scrolls to its row when the
  list shows it.

### Fixed

- **What's new** opens with **Got it** focused, so `Enter` dismisses it, and
  long notes can be reached with `Tab` and scrolled from the keyboard. An
  automated **AI review** or **AI security audit** of a commit opens ready to
  scroll, and so do a project draft's notes; **Debug with AI** opens on
  **Close**. In each of them, a link's preview card waits until you hover the
  link or move focus onto it.
- A long result from an automated **AI review** or **AI security audit** of a
  commit, a long **Operation history** list, and a long list of staged files in
  the **Commit** dialog now scroll inside their dialog, by wheel, scrollbar or
  keyboard. On a short window the **Commit** dialog keeps its Commit button in
  view and scrolls its fields instead, and a very long commit subject in the
  header of an AI review or audit shows at most three lines, with the full
  subject on hover.
- A Jira issue appears in the issue list as soon as you create it or promote a
  local issue into it.
- The MCP server's `get_jira_issue` tool stays inside the linked Jira
  project when Jira has moved the requested issue to another project: it
  reports that the key no longer resolves to an issue of the linked
  project.

## [0.17.0] - 2026-12-11

### Added

- **Room for long descriptions.** **Expand editor**, the arrows button at the
  end of the Write / Preview row, grows the dialogs that create an issue, pull
  request, discussion, Jira issue, project draft or status update, and those
  that edit an issue, pull request, project draft or status update, to nearly
  the window's full height, with the description taking all the room the fields
  around it leave. Press it again to shrink the dialog back. A keyboard shortcut
  toggles it too (see **Settings → Keyboard**), and every dialog opens at its
  usual size.
- **Filter My work by forge.** When your inbox spans more than one forge or
  host, a chip for each appears under the tabs with its own count: press one
  or several to narrow the list, and release them all to see every forge
  again. A forge with two or more hosts gets a chip per host. The tab counts
  follow your pick, and an empty result names the filters in play with a
  **Clear filters** button (also in the command palette as *Clear My work
  filters*).
- **See what's waiting on your review in My work.** Pull and merge requests
  carry a **To review** badge while your review is requested and a
  **Reviewed** badge once you've reviewed them, and a **Review** switch on
  the row under the tabs narrows the list to either one; a re-request moves
  a request back to To review. The state comes from each forge itself
  (GitHub, GitLab and Bitbucket). When a forge couldn't say whether a
  request belongs under the filter you picked, the request is left out of
  it, with a line saying how many. On GitHub the inbox now also lists open
  pull requests you've reviewed. Both picks are in the command palette too.
  Thanks to [doanthaibao](https://github.com/doanthaibao) for the idea.
- **Pull and merge request diffs expand.** On a pull request's Files tab, and in
  a commit opened from its Commits tab, show the lines above and below any
  change, with the whole file highlighted, on GitHub, GitLab and Bitbucket. It
  works whether or not the pull request's commits are in your clone, with
  nothing to check out, and on GitHub that includes fork pull requests.
- **Hide whitespace in pull and merge request diffs.** A pull request's Files
  tab, and a commit opened from its Commits tab, follow the **Hide whitespace
  changes** setting on GitHub, GitLab and Bitbucket, GitHub fork pull requests
  included.
- **Image previews in pull and merge requests.** A changed image on a pull
  request's Files tab, or in a commit opened from its Commits tab, shows its
  before and after side by side, with each side's dimensions and file size, and
  a changed SVG shows its rendered preview above its text diff. On GitHub, fork
  pull requests get them too.
- **Rename a branch on its remote too.** The Rename branch dialog offers
  **Also rename on _remote_** for a branch that tracks a branch of the same
  name: GitDesktop pushes the new name, then deletes the old one only if it
  hasn't moved since the dialog checked it. Before you confirm, it lists the
  open pull or merge requests that use the old name (in the repository and,
  for a fork, in its parent) and asks for a deliberate **Rename anyway** when
  there are any, or when it couldn't check one of those repositories. The
  branch's row shows the rename while it runs, and a result that stops
  partway says what is where. Works with GitHub, GitLab, Bitbucket and plain
  Git remotes.
- **Repository tabs.** Keep the repositories you are working in as tabs above
  every screen and move between them with one click or `Ctrl`+`Alt`+`→` / `←`
  (`⌘`+`⌥` on macOS). Opening a repository that has no tab while you are on a
  tab shows it in that tab, and **Go back** returns to what the tab showed
  before, its list filters and scroll positions included; a repository that
  already has a tab opens in its own tab. Add a tab with **+**, **Open in new
  tab** on a repository's row in the switcher or the welcome list, or **Add to
  tabs** in the repository menu. My work rows and Projects board items that open
  in the app, notifications that open a repository and task rows in the Activity
  bell offer **Open in new tab** too, and a middle-click on one of those does
  the same, except on a board's table rows and roadmap bars. While the app stays
  open, each tab returns to the place you left it in, with its own list filters
  and searches, its pull request, issue, discussion and Findings lists loaded as
  far as you left them, and every sidebar list scrolled where you left it, as
  far down as its loaded rows reach. Your tabs and their order come back after a
  restart, each opening on Changes. Close a tab with its button, a middle-click,
  or Delete or Backspace while it has focus, and reorder by dragging or from the
  tab's menu. The command palette can also go to tabs 1 to 9, open a repository
  in a new tab, close the other tabs or move a tab, and each of these can take a
  shortcut in **Settings → Keyboard**. The first eight tabs you aren't on keep
  you posted: each shows how many files have changed in its repository and a dot
  for an unread notification or a task that finished there, and that
  repository's pull request and CI notifications keep arriving. The Activity
  bell shows a check with the number of finished task runs you haven't seen yet.
- **Choose the commit a submodule points at.** **Choose commit…** on a submodule's
  row (or *Choose submodule commit…* in the command palette) lists a branch or
  tag's history, with message search and paste-a-commit-id. **Check out and stage**
  moves the submodule to the commit you pick and stages the new pointer together,
  so pinning a dependency to a release or rolling one back takes one step. It checks
  first whether the commit would overwrite local changes, leave commits behind, or
  isn't fetched yet, warns when it isn't on a remote, and the checkout never
  overwrites local changes.

### Changed

- With whitespace changes hidden, an expanded step's diff in an agent session says so
  above the diff, with a **Show whitespace** button.
- **Back** and **Forward** leave the pull request list on the **Open**,
  **Merged** or **Closed** tab you chose. Opening a pull request from outside the
  list, such as from a notification, My work, a board card or a link, still
  switches the list to the tab that shows it.
- A branch's row in the branch menu shows when the sync bar is checking where to
  publish it ("Preparing to push") and when another worktree of the repository
  is pushing it ("Pushing from another worktree"). Until that finishes, the
  row's push, update, reset, rename, archive, Keep local and delete items wait
  and name the reason.
- The Insights **Code makeup** breakdown is now a compact table with Share, Lines
  and Files columns, so the numbers line up and rows stay on one line in a narrow
  panel. **Top contributors** counts stay on one line too, and a long language or
  contributor name shows in full on hover.
- Opening an issue from outside the Issues list, such as from My work, a board
  card or a link, switches the list to the **Open** or **Closed** tab that lists
  it and scrolls to its row when the list shows it.
- Description boxes for issues, pull requests, discussions, Jira issues, project
  drafts and status updates grow with what you write and drag taller, up to most
  of the window's height, and give up their own height first so the fields below
  them stay in view; only a dialog too full for even a small box scrolls.
  Preview follows the same limits. Editing an issue's or pull request's title
  and description opens a dialog as wide as the one that created it, with Save
  always in view while the fields scroll.
- **My work** offers to clone a pull request's repository when you haven't
  added that repository, nor a fork of it. Enter or a click on the row opens
  **Clone to review**, the clone dialog Explore uses with a line naming the
  pull request, and once the clone is confirmed as that repository the app
  opens it on that pull request. Close the dialog and the clone carries on; a
  notice then offers to open the pull request. **Open on** the item's host is
  in the dialog, the row's menu keeps **Open on GitHub / GitLab / Bitbucket**,
  and an issue without a matching clone still opens in your browser. Thanks to
  [doanthaibao](https://github.com/doanthaibao) for the idea.
- The Files tab shows the full diff of more large GitHub pull requests, up to
  2 MB of diff text.
- **Push** from the sync bar and the branch menu, **Publish branch** in the
  sync bar, and the MCP server's push tools follow Git's push-remote
  settings: a branch with `branch.<name>.pushRemote`, or a repository with
  `remote.pushDefault`, pushes to that remote. The branch menu's Push item
  names the destination, and when the setting names no usable remote it
  reads a plain **Push**, which says why when pressed.
- **Tasks and agent terminals keep running.** A task on the **Tasks** tab keeps
  going, with its output, while you switch repositories, one run per folder (a
  linked worktree is a folder of its own). Running tasks show in the
  **Activity** bell's **In progress** list with **Stop**, and a click opens the
  run's folder on its Tasks tab; a run that finishes while you're elsewhere
  stays listed until you see it or dismiss it. Quitting from GitDesktop (its
  menu or `⌘`+`Q` on macOS, the tray, or the window's close button with the tray
  option off) or installing an update asks first while a task runs; quitting
  from the macOS Dock or logging out stops running tasks without asking, and
  removing or renaming a worktree, moving a repository folder to the trash, or
  removing a submodule stops a task running inside it first and names it in the
  dialog. When git is certain to refuse a removal (such as uncommitted changes,
  a lock or a submodule inside), the task keeps running; otherwise, and for a
  forced remove, the task stops first. If a task can't be stopped, the folder
  stays as it is and the app says why. An agent session's terminal keeps
  running, with its output, across session and tab switches until you keep,
  discard or delete the session; quitting GitDesktop or installing an update
  ends it too.
- The app's own connections, such as Bitbucket, Jira, AI providers and updates,
  pick up the latest TLS security fixes (rustls 0.23.46). A custom AI endpoint
  or other server whose certificate chain runs through one of a small set of
  now-distrusted certificate authorities is refused.

### Fixed

- A follow-up to an agent turn that was stopped before its conversation started
  now starts a new conversation, and the timeline says so (Codex in a container
  starts one without the note).
- After a restart, each agent session turn shows its own result, including a
  turn you stopped just before sending the next one.
- In an agent session with MCP servers, Stop is available the moment you send a
  message, and Keep and Discard can't act on the session until that turn ends.
- Stop now ends the running agent session, Plan or Research turn, including a
  turn you sent right after stopping the one before; in a container session,
  that turn starts once the stopped turn's container cleanup has finished.
- Switching to **OpenAI**, or picking the **DeepSeek** or **Vercel AI Gateway**
  preset, now starts you on a model the provider still serves (OpenAI defaults
  to `gpt-6-luna` unless you already picked an OpenAI model on that screen). The
  suggested models for OpenRouter and Ollama Cloud list current models too.
- On an archived pull request, a comment's **Delete** is disabled and says
  why, as **Edit** is.
- The branch menu orders branches by their latest commit correctly when those
  commits were made in different time zones.
- The branch menu fits short windows: it scrolls within the room the window
  leaves it, so its last items stay in reach without the window's content
  scrolling.
- The header CI badge and run notifications stop following a branch once it is
  no longer on any remote.
- A Claude run that ends in an error without a reply now shows the short reason
  Claude gives instead of a generic message.
- Saving or cancelling a comment edit puts focus back on that comment's menu
  or **Edit** button (on the comment itself when it shows neither, or on its
  thread when closing the edit folds a resolved thread), and an edit that
  fails to save stays open with your text and the cursor back in it.
- A commit comment on a line the diff isn't drawing stays in the commit's comment
  list, with a note naming each control that brings it inline, in order: **Raw** while
  a Markdown file shows its **Preview**, **Show diff anyway** on a file shown as a
  placeholder, and **Show full diff** past the shown part of a long diff. This works
  in History and in a pull request's **Commits** tab.
- **Create pull request** on a branch renamed in this clone that still tracks
  its old name on `origin`, when that name isn't `origin`'s default branch,
  finds a pull request already open from the old name into the same base and
  shows it. When there is none, and the old name isn't the base either, it
  stops before pushing and says how to publish the branch under its own name.
  In the branch menu, such a branch with no pull request of its own shows the
  pull request chip of the name it tracks, and the menu item that opens it.
- Many dialogs and comment boxes ask before discarding text you've written when
  you close them, and **Keep editing** returns to it with everything in place.
  Dialogs ask whether you press Escape, click outside, or use the close button
  or **Cancel**: the ones that create an issue, local issue, Jira issue, pull
  request, merge request, local pull request, discussion, project draft item,
  status update, release, task or slash command, the ones that edit an issue's,
  pull request's or merge request's title and description, a project draft
  item, a status update, a release, a task or a slash command, and the ones that
  submit a review with a summary you've written, or that merge a pull request or
  merge request or squash commits with a message you've edited. A line comment
  on a commit's diff, a review comment on a pull request's **Files** tab, a
  Bitbucket pull request task and a Jira worklog edit ask on Escape or
  **Cancel**, and editing a comment you've posted or a pending review comment,
  replying in a review thread or a discussion, or trimming a previous AI review
  asks on **Cancel**.
- A comment you're writing on a diff line keeps its text when the pull request
  is updated or the pane gets too narrow for split view. If the update changed
  or moved that line or a line next to it, or left the file with no text
  changes, the earlier version stays on screen until you close the comment.
- Switching between **Unified** and **Split** keeps your place: a diff keeps the
  line you scrolled to at the top, even right after you scroll, and an agent
  session's conversation, the step diffs open in it, and the **Diff** view of an
  AI conflict resolution stay where you were.
- A comment you're writing in a diff keeps its text: **Show full diff** and
  switching between **Raw** and **Preview** on a Markdown diff wait until you
  finish or close it and say why, and so does switching between **Unified** and
  **Split** while you reply, edit a comment or edit a pending review comment
  there.
- Your own review comments in a pull request's **Files** tab can be edited and deleted
  from the comment's menu, as in the **Conversation** tab; Delete asks first.
- A file that replaces a folder of the same name shows as an added file in its
  diff.
- **Force push** works in a fresh clone, where Git has no fetch history for
  `--force-if-includes` to check: GitDesktop pushes under a lease pinned to
  the remote tip from the clone's last fetch, still refuses when the remote
  has moved past it, and the success notice says which protection it used.
- On GitHub, pull requests from a fork show the right behind count and the
  **Update branch** offer when the fork's branch is named like `repo-fix`,
  `owner/patch` or `branch-1`, and Insights' **Fork activity** card compares
  a fork whose default branch has such a name.
- Pressing Generate right after opening a dialog now waits a few seconds for
  the lists it reads (labels and open issues for a pull request description,
  the tag list for release notes, branch names for a new branch name) and
  uses whichever arrive in time.
- A **Generate with AI** shortcut bound to a key a dialog control already uses
  leaves that key to the control: a formatting shortcut in a description box
  (`Ctrl`/`⌘`+`B`, `I` or `K`), `Ctrl`/`⌘`+`←` or `→` on a project chip and
  `Ctrl`/`⌘`+`Enter` on a row of a release's target picker each do only their
  own job. In a task's script box, the Generate shortcut generates without also
  opening the editor's search.
- In GitHub Enterprise pull requests, binary files your clone doesn't have show
  their size change too, once `gh auth login` has signed you in to that host.
- On GitHub, a commit's line comment composer in History keeps **Comment**
  disabled on a line below the end of a file's diff, and says why: "This line
  isn't in the commit's diff for this file."
- On a GitHub pull request's Files tab, a comment range that spans a gap between
  two blocks of the diff keeps its text in the composer: **Add single comment**
  and **Start a review** (**Add to review** once a review is in progress) stay
  disabled and say why until every line of the range is in the diff.
- When GitDesktop can't confirm that a new issue's or pull request's labels,
  assignees, milestone or type were set, the warning says they may not have
  been applied. When GitHub doesn't answer in time while deleting a merged pull
  request's branch, the warning says the branch may or may not have been
  deleted, so you know to check it on GitHub.
- **Closing or reopening a GitLab issue** confirms the issue's new state, and
  reports an error when GitLab keeps the issue as it was.
- GitLab merge requests read `!12`, GitLab's own form, in the branch menu and
  **Clean up branches**, the merge request list, My work, notifications, the
  merge dialog, the Create and Compare views' buttons and messages, checking out
  a merge request, promoting a local pull request, merge request references in
  an issue's timeline, automation history and the **Run automations on this
  merge request?** prompt. Searching the merge request list or My work for `!12`
  finds it.
- GitLab merge requests whose pipeline is waiting on an external callback keep
  offering auto-merge and keep their merge status current while it waits.
- Turning on **Hide AI features** while the **Agent** tab is open now switches
  you to **Changes**.
- **Git hooks** catch up with a hook that changes on disk while it's open the
  next time GitDesktop reads it (when you select it, after you save, enable or
  disable a hook, or when you switch back to the app): an unedited script shows
  the new text, an edited one keeps your edit with a **Reload** option, and
  **Save** waits until a newly selected hook's script has loaded. **Save**,
  **Disable** and **Enable** stop with a notice when the terminal push guard was
  added or removed since the list loaded, and a hook whose script can't be read
  when you select it says why and offers **Retry**.
- **Git hooks** never write through a link, so a script a hook links to
  elsewhere stays as it is: **Enable** and **Disable** on a linked hook say it
  is a link, and so does **Save** when the active hook is one. Deleting a hook
  removes a copy that is a link and leaves a file it points to elsewhere, a link
  that points nowhere is cleared along with the hook's other copy, and a delete
  that can't finish says which file stayed and why.
- A repository stored under a folder named `.husky`, or one whose name only
  contains it, keeps its normal **Git hooks** and **terminal push guard**: husky
  is recognized from a `.husky` folder inside the repository or in its hooks
  path, and **Open .husky** opens that folder when it exists.
- **Close as not planned** now closes a GitHub issue and records the
  not-planned reason on it.
- A branch marked **Keep local** stays unpushed when it is checked out under a
  different letter case of its name, on file systems that treat the two
  spellings as one branch.
- In **Settings → Keyboard**, resetting a shortcut keeps keyboard focus: it
  moves to that shortcut's button, or to **Filter shortcuts** when your filter
  no longer lists the row. **Reset all to defaults** keeps focus as well, and
  says when every shortcut is already at its default. Holding Enter on a
  shortcut starts recording without a warning.
- On GitHub, publishing a branch that includes the commits of a pull request
  from a fork tells you so, with a link to that pull request, even when the
  check finishes after you pressed **Publish**.
- A branch renamed to the name of an earlier, deleted branch keeps exactly its
  own upstream and Keep local mark, and a branch you create, or check out from
  a remote branch, under that name starts without the old branch's upstream or
  archived flag (a leftover Keep local mark still applies to it).
- When a link can't open in your browser, a message now explains why and lets
  you copy the link.
- Each repository's lists now show only the filters and searches set in that
  repository, the pull request state tab and the Discussions category included.
- **Load more** keeps keyboard focus while the list refreshes or loads its
  next page. When the list ends or reaches its limit, focus moves from
  **Load more** to the list, which shows an outline so you can see where
  focus went, and the arrow keys and Tab carry on from there. This covers
  pull requests, issues, discussions and security findings. On the Projects
  board, focus stays on the board, outlined the same way, when the last page
  loads. Holding Enter on **Load more** loads one page, wherever it appears.
  In the **Repository files** dialog, **Show all** hands focus to the filter
  box.
- A local pull request closed through the MCP server, or closed because its
  branch was deleted, now shows when it closed in its timeline.
- **MCP issue tools** (closing, reopening, commenting, editing, and setting
  assignees, milestones or labels) refuse a pull request's number on GitHub.
  `close_issue` and `reopen_issue` say when an issue was already closed or
  open, and `close_issue` checks the close reason the same way on GitHub and
  GitLab; its GitLab reply shows that GitLab keeps no close reason.
- **My work** rows and Projects board cards for a GitHub repository you forked
  open in your clone of the fork: when that clone has an `upstream` remote
  pointing at the repository, the pull request or issue opens in the app under
  the Upstream view instead of in your browser. When GitDesktop already knows a
  fork clone can't open it, the My work row says why (a GitLab or Bitbucket fork
  included), for example
  *Opens on github.com — add an upstream remote to open it here*, and a
  Projects card's menu gives the same reason.
- In **My work**, the Menu key and `Shift`+`F10` open the highlighted row's menu
  after you've scrolled that row out of view, and the list brings it back into
  sight first.
- GitLab and Bitbucket pipeline filters list events by readable names such as
  Merge request, Manual and Parent step, and find them by those names or by
  their trigger codes. A pipeline's details name its trigger once, the empty
  details pane reads "Select a pipeline", and while GitDesktop rechecks a
  repository whose host it remembers, filter chips stay readable and the tab
  keeps calling its runs pipelines.
- A commit opened from a pull request's **Commits** tab fits the window: a long diff
  scrolls to its last line, and the commit's comments sit below the diff, reachable by
  scrolling on a short window. A long commit subject there and in History takes at
  most two lines and scrolls, so the diff keeps its room.
- A Bitbucket pull request's Conversation tab stays steady when its tasks can't
  load: the **Tasks** section shows "Couldn't load tasks." with **Retry**, and
  the rest of the conversation stays in place.
- A pull request's Files tab keeps to the comparison its header shows: after a
  push it shows the newest commits as soon as the pull request updates, changing
  the base branch loads the new diff, and while GitDesktop checks that the diff
  is that comparison, line comments, Submit review, Approve and Request changes
  wait.
- Refresh in the pull request list also updates the pull request you have open:
  its details, review threads and diff.
- Opening a remote pull request from outside the list, such as from a
  notification or a link, scrolls to its row when the list shows it, even when
  the tab already on screen was loaded before the pull request reached it.
- A Bitbucket pull request task you're adding or editing keeps its text when
  you switch to another sidebar tab, such as **History**, and come back.
- A pull request that turns a binary file, an image included, into a symbolic
  link shows both sides: the binary file, with its size on GitHub and
  Bitbucket, and the link's text, with comments on the link's line in place.
- While **Publish repository…** pushes a branch, renaming, deleting and
  archiving that branch are held, with the reason shown.
- **Publish branch** in the sync bar reads the branch again when you press
  it: when the branch has started tracking an existing branch since the bar
  last read it (set from a terminal or by an agent), nothing is published and
  a notice says so.
- Publishing a branch leaves alone a branch of the same name that this clone
  hasn't fetched: when the remote has one at another commit, the publish
  stops and says so.
- The **terminal push guard** dialog now says how to use its paste-in check with
  lefthook: put it in the one pre-push command or script that sets
  `use_stdin: true`, since lefthook passes the pushed refs to a single such
  entry.
- The **terminal push guard** recognizes a pre-push hook that links to a file
  carrying the guard, in the clone's own hooks folder or a custom one: the
  dialog says so, leaves the link and the file it points to alone, and
  **Remove hook** doesn't report a removal while the link is still there.
- When a branch's `branch.<name>.remote` setting names a remote the repository
  doesn't have, and no push remote is set, pushing the branch without choosing
  a remote stops with `unknown remote: <name>` and leaves the setting as you
  made it.
- A plain or force push started from the sync bar is refused when the checkout
  has moved off the branch it was pressed on before the push starts (a switch
  in a terminal, or by an agent): nothing is pushed and a notice says so;
  **Publish branch**, once you confirm its prompt, still publishes the branch
  the prompt named. A force push also stops when the branch's tip is no longer
  the one its confirm dialog opened on. In a repository whose `push.default`
  is `matching`, or whose remote has push refspecs of its own, a force push
  from the sync bar is refused with the reason, since it could rewrite other
  branches too.
- **Delete on _remote_…** in the branch menu's **Remote** section removes the
  branch only at the commit the app had read for it when the confirmation
  opened: a branch that changed on the remote since stays there, and the
  message says to fetch and check it first. It's refused, with nothing
  removed, when the remote has more than one push address, or a push address
  GitDesktop can't match to the repository it fetches from. It's also
  refused when GitDesktop can't confirm from the clone's fetch settings that
  the listed branch came from the remote's branch of the same name.
- Renaming a branch to a different letter case of its own name (`topic` to
  `Topic`, or the last part of a name with slashes) works on Windows and
  macOS, where the file system treats the two spellings as one name.
- Stopping "Turn into a Plan" on a Claude research run now shows "Stopping…" until
  Plan receives the full report. Send stays held, keeping your follow-up, until the
  handoff is done, and dismissing the run stops the handoff too.
- **Reset to _origin/…_** now moves the branch only to the upstream commit you
  confirmed. If a fetch moves the upstream before the branch moves, nothing is
  reset; if a worktree or rebase turns out to be using the branch at its old tip
  once it moves, the reset moves the branch back, or leaves it reset and names
  what is using it.
- Notes for reviewers that an agent saves for a branch are still there after you
  quit and reopen GitDesktop, ready to fill in the pull request dialog.
- An agent session's conversation stays scrolled to the newest message while the
  agent works, including when it adds a step.
- The **Settings** section list scrolls when the window is short, so every
  section stays reachable at high zoom.
- Staging or unstaging a hunk keeps a dark-themed diff dark while it
  redraws.
- A submodule whose folder name contains a space followed by a parenthesis, such
  as `vendor (old)`, shows its real path in the Submodules manager, and Update
  and Remove act on it.
- Removing a submodule that keeps its repository inside its own folder, under a
  path that starts with `.git` (such as `.github/actions/x`), now moves that
  repository into `.git/modules` first, so its commits stay restorable like any
  other submodule's. When it can't be moved, Remove says why and asks before
  deleting it.
- **Update all to latest** leaves alone the submodules Git treats as inactive,
  along with the submodules nested inside them, as Git's own update does.
- **Update to latest** on a submodule changes only that submodule and the ones
  nested inside it, even if its folder was emptied outside the app.
- Removing a submodule with **Also delete cached repository data** ticked
  deletes only repository data Remove can confirm belongs to that submodule, and
  keeps a repository that another Git worktree still uses. When the submodule's
  folder is a linked worktree, Git removes just that worktree and leaves the
  shared repository in place. When data stays, the message says why (for
  example, a locked worktree) and, when it can, where; when Remove can't tell
  whether any is left, as for a submodule that was never initialized, it says
  so.
- The Submodules manager shows each submodule's current state every time it
  opens, including one you set up or repaired outside the app.
- The Submodules manager reports a failed read of the repository's submodules
  with the reason and a **Retry**.
- The Submodules manager lists every submodule even when git can't read one of
  them, marks that one **Unreadable** with git's reason, and can remove it.
- A running task on the **Tasks** tab now keeps its run and its output when you
  switch to another tab and come back.
- On Windows, a task that finishes on its own now shows its result and exit code
  on the **Tasks** tab when it ends, ready to rerun or clear.
- On Linux, or on a case-sensitive macOS volume, a branch checked out in another
  worktree whose folder name differs from the current one's only in letter case
  counts as checked out there: deleting or resetting it is refused naming a
  worktree that has it checked out, and an update that moves it runs in such a
  worktree.
- Deleting a worktree that was locked outside GitDesktop while the dialog was
  open now explains that the worktree is locked, with Git's lock reason, so the
  force option reads as overriding the lock rather than discarding changes.
- Branch safety checks read a worktree whose folder name contains a line break
  correctly (Linux and macOS, Git 2.36 or newer): a refusal to delete or reset
  its branch names the right worktree, an update that moves that branch runs in
  a worktree that has it checked out, and a folder name built to look like
  another worktree's entry can't hide the branch. With Git 2.36 or newer, the
  worktree manager lists such a worktree under its full folder name.
- The worktree manager shows a lock reason containing quotes, backslashes, tabs
  or line breaks without escape characters (Git 2.36 or newer).

## [0.16.0] - 2026-11-22

### Added

- **Filter the file list beside a diff.** A field above the list narrows it to
  the paths that contain what you type, with a count of how many match. The
  open diff stays put while you type; press `Enter` to open the first match, or
  the down arrow to move into the list. **Focus the filter** (`Ctrl`+`F`, or
  `⌘`+`F` on macOS) reaches the field while focus is in the list or the diff,
  and from anywhere on the Compare tab while it lists files. Your text stays
  from one commit or pull request to the next (from stash to stash while the
  stashes dialog is open), and a collapsed list shows a funnel while a filter
  is applied. On a commit's files, in Compare, on a pull request's Files and
  Commits tabs, on local pull requests, in View stashes, in Recover lost work
  and in an agent session's changes.
- **Edit the commit message when you merge a pull request.** The merge dialog
  shows the message the merge will write: a **Commit message** row with the
  forge's default title (Bitbucket, which doesn't report one, shows
  **Bitbucket's default message**) and an **Edit** button that opens
  **Title** and **Description** fields in place, plus **Reset to default**
  once you've changed them. It covers merge commits and squashes on GitHub,
  GitLab and Bitbucket, and GitLab auto-merge; a GitLab merge that writes both
  a squash commit and a merge commit (a squash in a project that also writes a
  merge commit, or **Create a merge commit** in a project that requires
  squashing) gets a **Squash commit** row and a **Merge commit** row. Leave
  the message alone and the forge applies its own default or template. Local
  pull requests merge through the same dialog, starting from the pull
  request's title and description. Rebase, fast-forward and stacked GitHub
  merges have no single message to edit, and the dialog says so.
  `Ctrl`/`⌘`+`Enter` merges from a field, a merge that fails keeps what you
  typed, and the MCP `merge_pull_request` tool takes the message too, tied on
  GitHub and GitLab to the head commit it was written for.
- **Start merges with the head branch set to be deleted.** A new **After
  merging** option in your personal *Branch rules* ticks **Delete … on the
  remote after merging** when you open the merge dialog in that repository.
  You can still untick it for any merge, and it doesn't tick it for a pull
  request from a fork, the default branch, a promotion branch, an agent
  session's branch, a branch a rule blocks from deletion, or a dialog opened
  while the repository's branch rules or default branch are still loading.
- **Project cards open in the app across repositories.** An issue or pull
  request card from another repository opens right in GitDesktop when a clone
  of that repository is among your repositories: the app switches to it and
  lands on the item, a pull request in the worktree that has its branch checked
  out when there is one. A card from the other side of a fork switches between
  **Fork** and **Upstream** and opens there. The card menu names where the item
  will open (**Open**, **Open in** and the repository's name, **Open in
  Upstream** or **Open in Fork**) and always offers **Open on GitHub** as well.
  Clicking a card, or pressing `Enter` on a card or on a table or roadmap
  row's title, does what that first menu row says, and screen readers hear
  when an open takes a moment. **Go back** returns you to the same
  project, view and card, even when the item opened in another repository
  or across the fork.

### Changed

- **Go back** and **Go forward** now cross repositories. When a notification
  opens an item in another repository, or on the other side of a fork,
  `Alt`+`←` (`⌘`+`[` on macOS) or your mouse's back button switches back and
  returns you to where you were. Opening a repository any other way still
  starts the trail over. If a repository on the trail can no longer be opened,
  the app says so once and drops its stops.
- Conflicted files up to 1 MB open region by region, and **Mark resolved** and
  staging check even larger files for conflict markers, so they ask first only
  when markers remain or the file can't be checked.
- **The merge dialog starts from the delete-branch choice set on GitLab or
  Bitbucket.** A merge request or pull request already set to delete its
  source branch on merge now opens with the delete checkbox ticked, so merging
  from GitDesktop does what was chosen on the forge's website. This doesn't
  apply to the default branch, an agent session's branch or a branch a rule
  blocks from deletion.
- **Re-check** under **Settings → About** now also has the app reload the data
  it had cached, so after installing a tool you no longer wait out each
  screen's own refresh or restart the app. On macOS and Linux, fetches, pulls
  and pushes to GitHub or GitLab over HTTPS also start sooner when `gh` or
  `glab` isn't installed: GitDesktop remembers that your login shell couldn't
  find it, and **Re-check** (or a restart) has it look again after you install
  one that only your shell's startup files add to your PATH.

### Fixed

- The agent composer keeps the task you were writing, with its model, effort,
  isolation and run mode, when you open Settings or another session and come
  back, and when a new session fails to start while that repository's composer
  is still open.
- On Windows, stopping a running agent session also stops the helper processes
  started during that turn, and an AI review or other one-shot AI run ends with
  none of them left running.
- On a branch with no upstream, **Amend** asks first when a remote branch
  already has the commit, as **Edit dates…** does, and says so when it
  couldn't check.
- **Go back** returns to the pull request or issue you had open when a
  notification, **My work** or a branch's pull request chip opens another one
  in the folder you have open, if that repository is a fork that can show only
  its own side (the `upstream` remote is gone, or GitHub is signed out).
- Going back to a project card, or a table or roadmap row, that sits
  beyond the loaded part of a large board tells a screen reader to load
  more to look for it.
- Screen readers read each row of the Compare picker and the **New branch**
  dialog's base picker as separate parts (the branch, whether it is the current
  or the default branch, its worktree and when it was last committed to, plus
  how far ahead or behind it is in Compare) and announce each list by name.
- The Compare picker and the **New branch** dialog's base picker put
  branches in the right order when their last commits were made in different
  time zones. Compare's automatic pick follows suit when it isn't your
  default branch.
- While History has several commits selected or is running a **Search all
  history** search, **Edit dates…** in a commit's detail pane says which to
  clear, and the command palette leaves it out.
- The **Create pull request** and **Create local pull request** shortcuts use
  Compare's branches only while a comparison is on screen, and otherwise work
  as they do on other tabs. They pick up Compare's branches whichever loads
  first, the comparison or your Git host's status. A commit's menu and the
  dialogs opened from it in Compare (**Create branch from commit**, **Create
  tag**, and the mainline-parent choice for a merge commit) close when you
  switch repositories, as does the branch picker, and a dialog you open while
  an earlier create is still finishing stays open.
- Tags that arrive when Compare fetches a remote branch show in the Tags list
  right away. The fetch that follows **Add upstream remote** in the Compare
  picker runs when you reconnect if it failed offline, even if you picked
  another branch while it ran. When a picked remote branch isn't among your
  remote branches and its remote is still set up, Compare offers to fetch that
  remote beside **Pick another branch**, and says the branch was deleted on
  the remote once Compare's fetch confirms it. While the comparison with a
  picked remote branch can't be read, **Create pull request** and **Create
  local pull request** stay held and say why.
- The Compare picker re-reads your remotes and remote branches each time it
  opens. A local branch named like a remote branch (such as `origin/x`) and that
  remote branch both list, each in its own group, and the closed picker tells
  the two apart with a `remote` or `local` mark. A local branch whose name
  starts with `refs/remotes/` stays listed with a line saying why it can't be
  picked there.
- **Resolve with AI** sends a file to the model only when every version of it
  fits whole, so a proposal always covers the entire file. A file too large to
  send whole says so and points you to the other ways to resolve it.
- Discarding a container agent session, or deleting a kept one, removes its
  copied sign-ins, its MCP config and any container it left behind.
- A container agent session's next turn starts even when GitDesktop had to
  force-stop the turn before it.
- On a fork, a newly created issue opens only while you're still on the
  **Fork** or **Upstream** view you created it from.
- A double click on a project card, a project table or roadmap title, or a
  **My work** row opens it once, and so does holding `Enter` on any of them.
- In **Edit history**, Tab from an open date editor moves on to the next
  commit. In Edit history and **Edit dates**, the calendar button opens the
  date picker on every press.
- **Edit history** asks before discarding edits you haven't applied
  (rewords, squashes, fixups, edit stops, drops, reorders or dates), however
  you close it.
- In **Explore**, the arrow keys move through already-loaded results straight
  away after you reopen it or switch back to a tab, search or sort.
- When a GitHub or GitLab action times out, the `gh` or `glab` command and the
  helper processes it started on your machine are stopped together.
- With no filter on, the GitHub **Closed** tab lists archived pull requests
  too, and so do the branch menu's pull request lookups and `#` reference
  suggestions.
- With **Delete … on the remote after merging** ticked, a GitHub pull request
  in a merge queue keeps its branch: GitDesktop deletes it only after GitHub
  reports the pull request merged, so it stays in the queue and shows
  **Queued to merge**.
- A GitLab issue list that reaches its 500-issue limit says so and points
  to **Filters** for older issues.
- On GitLab, more of the Pull Requests tab says "merge request": the refresh
  button, the name screen readers give the group of Open, Merged and Closed
  tabs, the **New** menu's reason while GitLab is being checked or can't be
  reached, the **All** scope's tooltip and the empty detail pane.
- Opening a GitLab merge request from a notification or a link while GitLab
  is still merging it waits a few seconds for the merge to finish, then
  shows the list on the tab that holds it.
- Merging a GitLab merge request in a project that requires squashing works
  from **Create a merge commit** too: GitLab squashes the commits as the
  project requires.
- Keys you press while typing with an input method (Japanese, Chinese or
  Korean) stay with the input method, so confirming a candidate or
  converting text changes only your text.
- **Set up in Settings…** under the agent composer's isolation note opens
  Settings → AI at the **Isolation** section, with keyboard focus on it.
- Opening a pull request, merge request or issue from a project card, **My
  work** or a tab shortcut puts keyboard focus on it, and when it closes,
  including when the **Upstream** view goes away, focus returns to its list. A
  discussion's tab shortcut puts focus on the open discussion too. Focus
  already on something still on screen stays where it is.
- While a local pull request's merge or branch update is finishing, a
  **Discard** or **Abort** pressed from another checkout of the repository
  is turned away with a note to try again in a moment, and an update that
  already landed is reported as updated.
- A local pull request merge that paused for conflicts and was interrupted
  right after **Finish merge** landed it (for example by quitting the app)
  can be completed by choosing **Finish merge** again, which marks it merged.
- Finishing or aborting a paused local pull request merge from another
  checkout of the repository closes its entry in **Operation history** where
  the merge started, and a finish refuses a base branch that was moved back
  in the meantime.
- A paused local **Rebase and merge** that is turned away at its last step
  (for example while another operation holds the base branch) can be
  finished with another try.
- On macOS and Linux, background jobs your shell startup files start while
  GitDesktop reads your login shell's PATH, or asks it where a tool is
  installed, now end when that read does. Jobs that detach themselves, or that
  a startup file starts with job control turned on, still carry on.
- On macOS and Linux, the MCP config GitDesktop writes for an AI review or a
  host agent session is readable only by you.
- When you merge a pull request or merge request from an agent session's
  branch in GitDesktop's merge dialog, the branch stays in place, so the
  session can still be resumed.
- **Merge** checks that a pull request or merge request is still open before
  merging it. GitDesktop reads its state from GitHub, GitLab or Bitbucket
  first, so one that was closed, declined or already merged in the meantime
  is left as it is and the app says why. When the state check itself fails,
  nothing is merged and you can try again. Merges sent through the MCP server
  get the same check.
- After you merge a pull request or merge request, its page shows it as
  merged right away. A GitLab merge request that is still being merged shows
  as merging. A draft that was merged, closed or is being merged shows that
  state instead of Draft, and **Ready for review** is offered only while the
  draft is still open.
- In **My work**, choosing **Open on GitHub** (GitLab, Bitbucket) from a row's
  menu while a row is still opening keeps you on **My work**.
- In **My work**, an item whose clone sits on a folder that doesn't answer
  opens in your browser within a moment, and a slow open is announced to
  screen readers.
- In a repository with no remote, the **New** menus on the Pull Requests and
  Issues tabs show **Remote pull request…** and **Remote issue…** as
  disabled items, each with a reason that says which remote to add.
- A notification whose folder has since become part of another repository opens
  only in its own repository, never in the one that now contains that folder.
- opencode 2.x works alongside 1.x from 2.2.0 (tested with opencode 2.2.0 to
  2.3.2): reviews, generation and agent sessions run on it, and effort levels
  follow the model you pick. opencode container sessions need a one-time
  rebuild of the agent image in Settings → AI.
- When you make project views in quick succession (**New view…**,
  **Duplicate**), only the last one you asked for can switch the board to its
  view, whichever finishes first.
- A path in plain ASCII that is too long for its row keeps the ellipsis
  tight against the file name, and screen readers read every path as one
  unbroken name.
- A project's number field says under the box when a number is beyond what
  GitHub stores (more than 2,147,483,647 either way), and saves nothing until
  the entry fits.
- The Projects MCP tools leave an item's built-in Title out of its field values
  (`list_project_items` gives it as the item's title), and `list_project_items`
  reads a very large `limit` as 500, its documented maximum.
- A pull request conversation that is read-only for you (archived, or locked
  to you) holds more than the comment box. Review-thread replies are held
  with the reason shown, and on an archived pull request so are edits to
  your own comments; a reply or edit you had open keeps its text. A reaction
  GitHub refuses says the pull request may be archived or that you may not
  have permission. If the conversation turns read-only while you confirm a
  close that posts your draft, the pull request stays open and the draft is
  kept (if a lock caused it, closing again closes it without the comment),
  and **Request changes** goes ahead without the draft and keeps it.
- A remote URL ending in `.git/` is recognized as its repository: its
  name shows correctly, and project cards for its issues and pull
  requests open in the app.
- Opening the repository switcher in the header leaves the app's layout
  untouched, even with a long list of recent repositories.
- In **My work** and **Explore**, Tab moves from the filter or search box
  straight to the next control, the arrow keys keep moving through the
  rows, and clicking an empty part of the list or its scrollbar leaves you
  typing in the box.
- A pull request or issue opened from a notification, **My work** or
  **Automation history** keeps the **Fork** or **Upstream** lens it opened
  under while you visit Settings, Help, Explore or **My work**, however long
  you stay.
- Keyboard shortcuts stay with the dialog you're in. While a dialog or a
  confirmation prompt is open, only its own shortcuts respond, and zoom keeps
  working; app shortcuts, the command palette, the switchers, **Go back** and
  **Go forward** (keys and mouse buttons) and the app's own commands in the
  macOS menu bar respond again once it closes. The repository switcher's filter
  keeps its shortcut while the switcher is open.
- Shortcuts pressed before GitDesktop has found Git, including on the **Git
  not found** screen, leave nothing waiting to appear: once it finds Git, the
  app opens where you expect.
- In **My work** and **Explore**, rows from repositories whose names differ
  only by `.` and `_` stay distinct, so a screen reader follows the right row.
  In **My work**, the Menu key opens only the highlighted row's menu.
- The **New release**, **Edit release** and **Repository files** dialogs, the
  Projects board's view switcher and the Jira labels list show a scrollbar only
  when their content needs one.
- Forms and comment boxes that submit with `Ctrl`+`Enter` (`⌘`+`Enter` on
  macOS) respond to exactly that shortcut, leaving `Ctrl`+`Shift`+`Enter` and
  other `Shift` or `Alt` combinations to their own shortcuts. The command
  palette likewise picks an entry only on a plain `Enter`.
- **Undo** in History checks your remote branches once more just before it
  runs, so a commit you pushed from a terminal moments earlier stays in place
  and the app tells you it's already pushed.
- With a GitHub pull request or issue open under the **Upstream** lens, removing
  the `upstream` remote outside the app now returns you to the fork's list.

## [0.15.0] - 2026-11-17

### Added

- **Find the run you want on the Actions tab.** Filter the run list by
  **workflow, event, status, branch, or actor** from the funnel beside the
  search box; each filter shows as a chip you can remove. A **Workflows**
  section at the top of the list shows every workflow with its latest run's
  status when that run is among the most recent, and opening one lists only
  its runs. **Open on GitHub** beside Refresh links to the repository's
  Actions caches, deployments, attestations, runners, and usage and
  performance metrics. GitLab and Bitbucket pipelines take the event,
  status, branch, and actor filters, with their own links.
- **Go back and forward inside a repository.** Open an issue from a project
  board, follow a `#123` link or jump to a linked pull request, then press
  `Alt`+`←` (`⌘`+`[` on macOS) or your mouse's back button to return to where
  you were; `Alt`+`→` (`⌘`+`]`) or the forward button takes you forward again.
  On a roadmap row those keys keep shifting the item's dates; the mouse buttons
  and the command palette still go back and forward there. Every tab you switch
  to is on the way back too, while moving through a list is not. Returning to a
  board puts you on the same project, view and card. Both shortcuts can be
  rebound in **Settings → Keyboard** and are in the command palette, and a
  shortcut of your own on the same keys keeps working: yours wins, and Go back
  or Go forward stays unbound while yours holds those keys.
- **Drag cards on a project board.** Press a card and drag it with the mouse
  to a new place in its column or into another column; a line shows where it
  will land, and the new order is saved as the project's own, so everyone
  sees it on GitHub. `Esc` cancels a drag, and the keyboard moves work as
  before.
- **Double-click a changed file to open it.** In the Changes list, a
  double-click opens the file in your external editor, or in its default
  program when no editor is set (a file your system would run instead gets a
  note with **Show in Explorer**), and the command palette's **Open changed
  file** does the same for the file you're viewing. A file deleted from your
  working tree has nothing to open, so you get a short note instead.
- **Edit commit dates.** Change a commit's author and committer dates from
  History. **Edit dates…** on the latest commit changes just its dates, and
  each row in **Edit history** shows its date and edits it in place, alongside
  reword, squash and reorder. Select several commits to give them one date.
  Dates are typed (one pasted from `git log` works) or picked. A commit's
  own date editor keeps its UTC offset unless you type another, and one date
  set on several rows gives them all one offset. A commit that would end up
  dated before its parent is flagged and confirmed first. Changing only dates
  runs no Git hooks, so every commit in the rewrite keeps its message.
- **Interface zoom.** Scale the whole app, diffs included, from 80% up to 200%
  (capped to what your display fits): press `Ctrl`/`⌘`+`=` or
  `Ctrl`/`⌘`+`-`, hold `Ctrl`/`⌘` and scroll, or use the stepper in
  **Settings → Appearance**. `Ctrl`/`⌘`+`0` or its Reset button puts you back
  at 100%. Over the file, commit and project lists, `Ctrl`/`⌘` and scroll
  keeps scrolling, so you can extend a `Ctrl`/`⌘`-click selection.
- **Hide whitespace changes.** The **Diff options** sheet, behind the gear in
  the diff toolbar, hides changes that only touch spaces, tabs or line endings
  in every local diff: the working tree, commit details, file history, branch
  compare, stashes and agent session changes. It stays on until you turn it
  off, and with a diff on screen *Show or hide whitespace changes* in the
  command palette flips it too; while you're writing a line comment or editing
  a commit comment, it waits for you to finish or close that first. While it is
  on, the Changes diff turns off line and hunk staging, unstaging and discards;
  **Show whitespace** brings them back. A file whose only changes are
  whitespace says so.
- **Images in comments and descriptions.** Paste a screenshot, or pick
  files with the formatting toolbar's **Attach image** button, in GitHub
  and GitLab issue and pull request comments, in new issue and pull request
  descriptions (sub-issues included), and in the **Edit** dialog for an
  issue's or pull request's title and description. PNG, JPEG, GIF and WebP
  images up to 10 MB and 40 megapixels each, 10 per draft, show as chips
  under the editor and in place in Preview, and nothing uploads until you
  post. If an image fails to upload, the app says what was posted and how
  to add it again; on GitLab nothing is posted unless every image is
  accepted. Images need GitHub CLI 2.99 or newer (2.103.2 with some sign-in
  types) on GitHub.com or GitHub Enterprise Cloud with write access to the
  repository, or GitLab CLI 1.91 or newer; Bitbucket has no image
  attachments.
- **Star history on Insights.** GitHub repositories get a **Star history**
  card on the Insights tab: the repository's stars as a cumulative curve,
  week by week, over the last 52 weeks or, with **All time**, its whole life.
  Each week's new stars are in the tooltip and the data table.
- **Keep a branch local.** Mark a branch **Keep local** from its menu in the
  branch switcher (or toggle the current branch from the command palette) and
  GitDesktop holds Push, Publish, force push, Create PR, publishing a local
  pull request and publishing the repository for it, each saying why, and
  resolving a hosted pull request's conflicts won't push it either; the MCP
  server's push, force-push and pull-request creation tools refuse it too.
  The row wears a "kept local" chip, and one more menu item (also in the
  command palette) adds an optional pre-push hook so `git push` from a
  terminal stops as well (this clone only; `git push --no-verify` skips it).
  The Git hooks dialog labels that hook **Managed by GitDesktop** and asks
  before you save over, disable or delete it.
- **Resolve a local PR's conflicts before it's approved.** When a local pull
  request is predicted to conflict, **Resolve conflicts** in its strip merges
  the base into the PR's branch in an isolated worktree and opens the conflict
  editor. **Finish update** moves the branch and the PR stays open (an
  earlier approval is cleared); an unfinished resolution is kept until you
  continue or discard it.
- **GitHub Projects over MCP.** An agent connected through GitDesktop's MCP
  server can read this repository's GitHub project boards (its linked projects
  and its owner's): their fields, cards, saved views and status updates. With
  remote writes enabled it can also add cards and drafts, move cards between
  columns and within a column, set their fields, archive and restore them, edit
  drafts and post status updates.
- **Reopen a repository in the worktree you left.** Leave a repository from
  one of its linked worktrees, and opening it again from the Repositories
  list, the header's repository switcher or File → Open Recent on macOS
  lands you back in that worktree; its row names the worktree under the
  path. Shift-click or Shift+Enter opens the main workspace instead, as does
  **Open in main workspace** in the row's context menu. If the worktree is
  gone, the main workspace opens.
- **Restore deleted branches.** Deleting a branch from the branch switcher
  leaves a notice that names the commit it pointed at and offers **Restore**,
  which re-creates the branch there without checking it out, with its Keep
  local mark if it had one. Clean up branches offers **Restore all** for a
  batch of several, and Recover lost work lists your recent deletes under
  **Deleted branches**, so a branch can still be restored after the notice is
  gone.
- **Submodule changes you can read.** A changed submodule is tagged in Changes
  with what changed (commit changed, modified files, untracked files).
  Selecting it lists the commits the submodule moved across, and its unstaged
  row lists the uncommitted files inside. **Open submodule** opens it as its
  own repository, and so does a double-click on the row. A stash can't save a
  submodule's commit or the files inside it, so its row stays out of **Stash
  change**.
- **Workflow inputs, filled in.** Run workflow… reads the inputs a workflow
  declares under `workflow_dispatch` and shows a field for each: a picker for a
  choice, a checkbox for a boolean, and a text field for the rest, with defaults
  filled in and required inputs marked, so it's clear what a run needs
  before it starts. Inputs the file doesn't declare still go in by name
  under **Additional inputs**.

### Changed

- In the branch switcher, a branch that still tracks the remote's default branch
  it started from reads as not published (or points to the remote's branch of
  its name when there is one), and a branch tracking a differently named
  branch names that branch beside its push and pull arrows.
- Held buttons now say why they're held and stay reachable from the keyboard:
  Clean up branches' controls while a batch runs, Drop, Apply, Pop, Rescan and
  Restore to working tree in the stash dialog, Save, Enable/Disable and Delete…
  in the Git hooks dialog, Mark resolved in the conflict pane, and Save in the
  pull request **Edit** dialogs while an AI draft is being generated.
- A conflicted file that is too large to show, or binary, can be marked
  resolved from its conflict pane once you've resolved it on disk: **Mark
  resolved** asks first, then stages the file exactly as it is.
- Pull request and issue headers keep their buttons pinned to the right, and
  long titles wrap beside them.
- **Diff layout in Diff options.** The **Unified** and **Split** layouts are
  picked in the **Diff options** sheet behind the diff toolbar's gear, and
  *Use unified or split diff* in the command palette switches between them.
- When pushing the branch fails or times out in **Create pull request** or
  **Create merge request**, or while promoting a local pull request, the
  message and its notification say the push is what failed or timed out.
- **Commit lists keep their original dates.** History, File history and Compare date
  each commit by when it was written, so a range you rebase or reword keeps the dates
  it had. When a commit's authored and committed dates differ by a minute or more, its
  details show both.
- Screen readers now announce each Insights card, chart and data table by name.
- Local pull requests show their merge status in a strip under the header, like
  hosted ones: conflicts with the base and the files involved, how far the
  branch is behind (with **Update branch** beside it unless a conflict is
  predicted), or that nothing conflicts.
  **Approve** sits beside **Merge** on every tab.
- The MCP server's `delete_branch` tool reports the full commit id the branch
  pointed at, so `create_branch` with `from` set to it can restore the branch,
  and takes an optional `expectedTip` (a full commit id) that deletes the
  branch only while it still points at that commit.
- Pushes to a mirror remote, tag pushes and remote branch or tag deletes
  included, stop with the reason before Git runs, so a push from GitDesktop
  doesn't remove branches on a mirror.
- The **More** tab menu lists its tabs alphabetically, each showing its keyboard
  shortcut when it has one.
- When a locked or archived pull or merge request can't take comments, the
  reason sits on its own line above the comment box.
- A conflicted submodule shows both of its commits in the conflict editor, says
  which one is newer when one includes the other, and resolves with **Accept
  current** or **Accept incoming**. Before you pick, the editor says whether the
  submodule's checkout will move to that commit or stay as it is.
- **Discard all changes** and **Stash all changes** say when a submodule keeps
  the commit it has checked out and the files inside it, and warn before
  deleting a repository that replaced a tracked file. **Discard all changes**
  keeps the files inside submodules even when `submodule.recurse` is set.

### Fixed

- AI reviews on an API provider now stop with a clear message when the provider
  reports that the model declined to review the change, and the refusal is not
  saved or posted as the review.
- When a Bitbucket or GitLab review or request for changes fails partway
  because the connection dropped, the error says what was already posted
  before suggesting you check your connection, so you know what's safe to
  retry.
- On a project board, a keyboard shortcut that combines Space with a modifier
  key, pressed while a card has focus, runs only the shortcut and leaves the
  card as it is.
- On disks that ignore letter case (the Windows and macOS default), creating or
  renaming a branch, checking out a remote branch, or adding a worktree on a new
  branch keeps you from ending up with two branches whose names differ only in
  capitalization, and cherry-picking onto a branch that has such a look-alike
  stops before anything moves. A branch checked out under a different
  capitalization of its name counts as checked out, so deleting, resetting or
  updating it from the branch menu keeps the branch and its working tree
  together.
- Undo last commit, Reset to commit, Amend last commit, squashing, Edit
  history, Cherry-pick to branch, and a local pull request's merge and Update
  branch are turned away with the reason while the branch they would move is
  pushing, and branch actions respect a push running in another worktree of
  the same repository.
- When a branch still tracks the remote's default branch it started from,
  **Publish as _origin/name_** stays available after the default branch moves
  ahead, so you can publish the branch under its own name without pulling
  first. Any branch tracking a differently named branch also offers that item
  in its branch-switcher menu.
- When creating a pull request or merge request fails after its branch was
  pushed, the error says the branch was pushed, on GitHub and GitLab as on
  Bitbucket.
- Deleting a branch removes it only at the commit you saw: **Clean up
  branches** deletes each branch at the commit its list showed, and the branch
  menu's Delete at the commit the branch had when its confirmation opened. A
  branch that gains commits while you decide is kept, and in Clean up branches
  it stays listed and is checked again.
- A commit comment on a line the diff doesn't show appears in the comment list
  under the diff, so every comment on the commit stays in view.
- When the conflict editor can't read a conflicted file, its explanation stays
  on screen while the editor checks the file again.
- Text copied with the app's Copy buttons on Windows (MCP server config, logs,
  error details, review text) pastes with its original line endings, so a
  copied command or config works as pasted. The MCP server config's Copy button
  shows "Copied" only after the copy succeeds, for the full second and a half
  each time.
- **Create issue**, **New local pull request**, **New discussion**, **New
  release** and **New local issue** create one item per draft: submitting again
  while the create runs starts nothing, even if an earlier draft's create
  finishes in the meantime. **Create issue** and **New local pull request** also
  keep the draft while it's being created: reopen the dialog in the same
  repository and it's there with **Create issue** or **Create local PR** held,
  and if the create fails, it's there to retry, even when the dialog was closed
  at the time.
- When a forge accepts a write but its reply comes back incomplete or
  unreadable, the app says where things stand, so a retry doesn't make a
  duplicate. A new pull request, merge request, issue, discussion or GitLab
  release whose reply lacks its number or link shows as created, and the MCP
  server's create tools return it with a `created_warning`. Promoting a local
  pull request or issue does the same, with a link to view the new item when
  the reply has one, and the note says the local item isn't linked to it and,
  if it had comments, that they weren't carried over. For other new items
  (Bitbucket comments, tasks, pipelines, repository settings and forks; GitLab
  forks and time entries; Jira issues, comments and worklogs; GitHub projects,
  views, project items, status updates and webhooks), an unreadable reply says
  the item may already exist, so you can check before creating it again. A
  Bitbucket edit, or a Jira comment or worklog edit, says the change may
  already be saved, and a delete, approval, merge or Jira issue field change
  shows as done.
- When GitHub creates a pull request but can't apply its labels or
  assignees, the app reports the new pull request as created, with a
  warning to add them from the pull request. The MCP server's
  `create_pull_request` tool returns the created pull request with a
  `followup_warning` in that case.
- **Line comment drafts survive a layout switch.** While a line comment is open
  anywhere in the app, **Unified** and **Split** stay held, saying why, until
  you finish or close the comment.
- Draft GitHub releases in the Tags list show no release age until they're published.
- The **Edit** dialog for the title and description of a GitHub or GitLab
  issue, or of a GitHub, GitLab or Bitbucket pull request, keeps the fields you
  haven't changed up to date while it's open, so **Save** sends your edits with
  the item's latest title, description and base branch. It also keeps your
  draft while it saves: reopen it on the same item before opening it on
  another, and the draft is still there with **Save** held until the save is
  done; if the save fails while the dialog is closed, the text is there to
  retry.
- Saving an edited pull request or merge request description keeps its
  `Closes #N` and Jira reference lines even if the **Linked issues** row goes
  away while the **Edit** dialog is open. A local pull request's **Edit** keeps
  its `Closes #N` and `Relates to #N` lines the same way.
- GitHub data loads correctly when `CLICOLOR_FORCE` is set in your environment.
- Publishing a repository to GitHub gives a large first push as much time as
  any other push, and checks for an existing `origin`, a detached HEAD or a
  repository with no commits before it creates anything on GitHub.
- The user guide's **Pull requests** section shows its headings, bold text and
  lists from the review comments through to the end of the section.
- On a branch with no upstream, History's unpushed markers and the Edit
  history range follow a push or fetch made in a terminal or another worktree
  within a few seconds, and Squash and Edit history are ready sooner there.
- The Git hooks dialog lists and edits hooks in the folder Git itself uses for
  `core.hooksPath`, so a path written with `~` points at your home folder.
- In the Git hooks dialog, keyboard focus stays on the Enable/Disable button
  after you press it, so you can keep working from the keyboard.
- Opening an image from a comment or document shows the exact picture on
  screen, including GitHub's light and dark theme variants and images that
  list several sizes.
- On the Insights tab, a fork's **Compare** leaves your keyboard focus where
  you put it if you move on before its ahead/behind counts arrive.
- A rejected issue edit on GitHub shows GitHub's reason.
- The issue pickers (Link issue, sub-issues, dependencies) say **Loading…**
  while issues load, say so when they couldn't be loaded, and show long issue
  titles in full on hover.
- On GitHub, linked-issue chips detected from the branch name or a commit
  message are only ever issues: a number that belongs to a pull request adds no
  chip. This holds in **Create pull request**, the **Edit** dialog and local
  pull requests.
- The **Linked issues** row in the pull request **Edit** dialogs says its lines
  are added to the description when you save.
- Merging a local pull request leaves its base branch alone while a rebase
  or bisect is working on it, and says where to finish that operation first.
- On Windows, long text on GitHub and GitLab now sends in full: a new comment or
  description on a pull request, merge request or issue, a comment edit, a review or
  review-thread reply, a GitHub discussion post, a GitLab commit comment, release notes,
  and the inputs of a manually run GitHub workflow. Multi-line text sends there too when
  the GitHub or GitLab CLI is installed as a `.cmd` wrapper.
- The MCP server's `push`, `force_push` and `create_pull_request` tools,
  and Push, Publish, Create PR and Publish repository in the app, keep
  agent-session branches (`gd/session/*`) off your remotes: each refuses to
  publish one, and the push tools also refuse a push that would land on one
  through another branch. On an agent-session branch the sync bar holds
  Push, Publish and Force push and says why.
- On GitLab, saving an edited merge request confirms with "Merge request
  updated", and the **Convert to draft** tooltip says merge request.
- **Open with default program** won't start a file your system would run
  instead of opening it (scripts, installers, shortcuts and app bundles): you
  get a note with **Show in Explorer** one click away. The binary file pane and
  an agent session's file links follow the same rule.
- A merge, cherry-pick or revert that stops or is aborted in a terminal shows
  in the conflict banner and the History menu within a few seconds, without
  switching tabs.
- GitLab pipelines and jobs waiting on a callback read **Waiting** and keep
  refreshing until they finish. On Bitbucket, steps that are waiting to run read
  **Queued**, steps that were not run read **Skipped**, and expired pipelines
  read **Cancelled**.
- **Create pull request** (**Create merge request** on GitLab) and **New local
  pull request** start from the branch you're on, with the default branch as
  the base, unless you opened them with branches already picked. When the
  dialog can't tell which branch you mean (on your own repository's default
  branch, say, or when the default branch isn't known), it leaves that picker
  for you to choose and focuses it. On GitHub, GitLab and Bitbucket, the commit
  count and a generated description compare against the remote's copy of the
  base branch (as of your last fetch) when there is one, so they match the
  request you're about to open.
- A reference you typed on a line of its own in a pull or merge request
  description (`Closes #12`, `Relates to #12`, `Relates to PROJ-7` and the like)
  is written once when you also pick it as a linked-issue or Jira chip. A
  closing line you typed is never dropped or downgraded, and a chip set to
  close the issue still adds its `Closes` line when your text only relates to
  it.
- The pull request list's filter row stays on one line in a narrow sidebar.
- Images attached on GitHub.com or GitHub Enterprise Cloud (GitHub's
  `user-attachments` links) in issue and pull request descriptions, comments,
  review threads, discussions and release notes now show in the app, and in
  Preview while you write a GitHub issue, pull request, comment, review,
  discussion or release, for private repositories too. They load through
  your GitHub CLI sign-in. An image that can't load shows a short reason
  and, unless it is itself a link, an **Open on GitHub** link.
- Pushing a branch into the local branch it tracks stops with a clear reason,
  from the sync bar and from the MCP server's push tools, and leaves that local
  branch where it was.
- While a branch pushes, its row in the branch switcher reads **Publishing**
  only when the push creates the branch on the remote, **Pushing** when it
  updates one, and **Preparing to push** while GitDesktop checks which it is,
  naming where the push is going whenever it can tell.
- Screen readers now name the review verdict choices when you submit a review,
  the branch choice when you add a worktree, and how you'll use a new fork.
- Emptying a release's notes in the **Edit release** dialog and saving clears them on
  GitHub and GitLab.
- The Push menu recognises the remote's default branch when the remote uses a
  custom fetch refspec, so a branch tracking it under another name is offered
  **Publish as _origin/name_** rather than a one-click push into it.
- After you save repository settings with new topics on GitLab, the settings
  show as saved.
- On a roadmap, the dates you shift with the keyboard are saved as you left
  them, even when a push, merge or other repository operation finishes
  while they are still saving.
- The search box in the board's "Add issue or pull request" dialog and in
  Browse MCP servers stays in place while you type, as results come and go
  and when you switch between the official registry and GitHub.
- Branches on a remote whose name contains a slash (such as `team/fork`) list
  under that remote with their own name in the branch menu, check out under
  that name, and delete from that remote. Agent session branches and the
  remote's `HEAD` entry on such a remote stay out of the branch menu and the
  new-branch base picker.
- **Stash all changes** says up front when new files with Windows-reserved
  names (like `nul`) will stay in your working tree, and **Discard all changes**
  from the branch menu says when such files skip the recycle bin.
- **Submit review** asks before sending a review again from the same dialog
  when the last attempt posted some of its comments or summary, or may have,
  so a retry doesn't post them twice by accident.
- Taking a side of a conflicted submodule stages the commit you picked.
- When a forge doesn't answer in time on a change you made, the app says the
  change may still have gone through and to check before trying again. That
  covers what the app sends to GitHub, GitLab, Bitbucket and Jira: new pull
  requests, merge requests, issues, comments and review threads; edits,
  merges, approvals, labels, assignees, reviewers and milestones; deletions,
  stars and forks; releases; workflow and pipeline actions; GitHub
  discussions, pull request stacks and Projects changes; and repository
  settings, members, webhooks, secrets and variables.
- Pop-up messages now match the theme you picked in GitDesktop, so their text
  stays readable when your system uses a different light or dark setting.
- **Undo** is offered only when the latest commit is yours to take back: on a
  branch with no upstream it holds once a remote branch has the commit, and
  with unresolved conflicts its menu item says to resolve them first.
- Discarding lines or a hunk from an untracked file now checks the file still
  matches the diff, and asks you to review the refreshed diff instead of
  removing lines that moved.
- Updating the current branch from another branch or from its upstream says
  it's already up to date when there was nothing to bring in.
- The **Assignees** and **Reviewers** pickers scroll inside the window, filter
  as you type and list the people already selected first. They, `@` mentions
  and the MCP `list_assignable_users` tool list up to 1,000 people on GitHub
  and GitLab, and the pickers and the tool say when a list stops there.

## [0.14.0] - 2026-11-08

### Added

- **Open a binary file from its diff.** A binary file other than an image, with
  unstaged changes in your working copy (or changed in an agent session's
  worktree), offers **Open with default program** and **Show in Explorer**
  under its diff. For a deleted file, **Show in Explorer** opens the nearest
  folder that still exists.
- **See how much a binary file changed.** A binary file's diff shows its old
  and new size and how much it grew or shrank, without opening the file. GitHub
  and Bitbucket pull requests show it too; on GitHub.com that includes files
  your clone doesn't have. Image diffs show each side's size next to its
  dimensions, and an image too big to preview says how big it is.
- **Folder actions in the Changes tree view.** A folder's context menu stages,
  unstages, discards or stashes the files shown under it, copies the folder's
  path, or shows it in Explorer, and says how many of its files the filter is
  hiding. Discard and Stash confirm first and say how many files they leave
  alone, and Discard leaves conflicted files for the conflict editor.
  *Stage folder*, *Unstage folder*, *Discard changes in folder* and
  *Stash changes in folder* in the command palette act on the folder you've
  arrowed to.
- **Collapse a Changes section.** Collapse the Staged or Changes section of
  the Changes list to focus on the other: click its heading, or press Enter or
  Space on it. The file count and the Stage all / Unstage all button stay in
  place, and both sections open again when you switch repositories.
- **Unmerged-work check in Clean up branches.** The dialog checks whether a
  stale branch's work went into the default branch, directly or through its
  merged pull request's final version. A squash-merged branch usually reads
  as safe to delete even after later commits edit the same lines, and then
  starts checked (unless a linked worktree holds it); a branch carrying work
  the check can't trace there starts unchecked. The check needs Git 2.38 or
  later and stays off when your Git configuration sets a merge driver,
  `merge.default` or `merge.renormalize`; the dialog says why.
- **Clean up branches filters.** Narrow the list to branches merged into the
  default branch, branches whose pull request was closed without merging, idle
  branches, or any mix, with every reason that applies shown on each row.
  Branches checked out in another linked worktree can join the list too: acting
  on one removes its worktree first, and the confirmation names how many
  worktrees it removes and how many branches it archives or deletes. The dialog
  opens on Archive with every filter on and a 60-day window.
- **Compare against any remote's branches.** The Compare picker now lists every
  remote's branches under your local ones, `upstream` first, and fetches a
  remote when you pick one of its branches (or compares against its last fetch
  when you're offline, and says so). On a GitHub fork with an `upstream`
  remote, while you're signed in to GitHub, the pull request button names where
  the PR will open, in the parent or in your fork. A fork without an `upstream`
  remote can add one right from the picker or the command palette.
- **Move through a conflicted file one conflict at a time.** The conflict
  editor shows how many conflicts are left, and Next and Previous (F7 and
  Shift+F7, also in the command palette) take you straight to each one.
- **Edit history in the order you think in.** A **Newest first** / **Oldest
  first** toggle in the editor's header flips the commit list, and the app
  remembers your pick. Moves follow the screen in both orders, and a squash or
  fixup still combines into the next older commit you keep as its own,
  wherever it sits.
- **Find a commit by its SHA.** **Search all history** in History also
  matches commit hashes: type 4 or more characters of a short or full SHA
  (SHA-256 included) to reach a commit beyond the loaded ones. A match that
  isn't on the current branch shows a notice with **Open commit**, and an
  empty result says what the search checked.
- **Merged and Closed pull request tabs.** The pull request list now has
  separate Merged and Closed tabs beside Open, so finished work and pull
  requests closed without merging each have their own list, on GitHub,
  GitLab, Bitbucket and local pull requests alike. A notification or a `#N`
  link in a description or comment opens its pull request on the tab that
  matches its state, and the command palette can switch tabs. The MCP
  `list_pull_requests` tool takes `merged` and `unmerged` states too.
- **Check out a pull or merge request into its own worktree.** Checkout now
  works on GitLab merge requests and Bitbucket pull requests as well as
  GitHub, and the caret beside it offers "Check out in a worktree…", so you
  can review a request without touching your current branch or uncommitted
  files, and switch to it in one step from the success message. The
  suggested folder sits inside the repository and is kept out of
  `git status`, an existing worktree can be updated to the request's latest
  changes, and a reset that would discard commits lists them and asks first.
- **Post any past AI review.** Each row under Previous reviews can post its
  review as a pull request comment, including a review that finished while
  another waited in the queue and the partial output kept from a run that
  stopped early (posting that asks first). Posted rows show when they were
  posted, and posting one again asks before adding a second comment.

### Changed

- A binary file that was only renamed, or only had its file mode changed, now
  reads **renamed** or **mode** in the Changes list, the commit dialog,
  History's commit details, branch comparisons and stashes when Git can
  confirm its content is unchanged, so it stands apart from a real content
  change.
- In the Changes list, Tab stops on the row you're on, the arrow keys move
  between files, and that row's stage button is the next Tab stop after it.
- Adding a worktree from **Worktrees…** now suggests
  `.gitdesktop/worktrees/<branch>` inside the repository, kept out of
  `git status` (a bare repository still suggests a folder beside it). The
  folder button next to the path picks a different parent folder, and a
  **Full path** line shows exactly where the worktree will land.

### Fixed

- Switching repositories closes an open amend force-push confirmation, so an
  amend you confirm always applies to the repository you asked it in.
- Archiving a branch after deleting its worktree leaves the branch unarchived
  when you've checked it out again while the worktree was being removed, so
  the branch you're on stays in the switcher's main list.
- A review automation whose local pull request is deleted while it runs
  now records that run as failed in the automation history.
- With several files selected in the Changes list, Stash, Ignore and Untrack
  count each file once, Untrack skips staged deletions so the rest of the
  selection still untracks, and the Stash confirmation says when a stash also
  takes changes you didn't select. Discard leaves selected conflicted files
  out and discards the rest, showing "N of M", and Stash waits, marked
  "resolve conflicts first", until no file is conflicted.
- Bulk actions in the Changes list act on exactly the rows you selected: each
  menu item shows how many of them it applies to and one that applies to none
  is left out (Stage instead stays in view, unavailable, when every selected
  unstaged file has a Windows-reserved name), Discard reaches a staged
  deletion's untracked copy only when you select that copy's row, and a file
  with both staged and unstaged edits changes only on the side you picked.
- The Changes list keeps track of where you are: the arrow keys keep working
  when you press one with no file selected while the list is scrolled away,
  or after switching between tree and list view from the command palette; in
  the tree view, clicking a file selects it even when the cursor was on a
  folder you've since scrolled away from; and resolving a file with AI from
  the list, or moving through conflicts, highlights the file you're on.
- Clean up branches never lists your default branch: if the app can't tell
  which branch that is, the list stays empty and says why until it can, so
  the default branch can't end up selected for archiving or deleting.
- **Keyboard focus follows conflict resolution.** After you accept a conflict
  region, focus moves to the region that took its place (scrolled into view
  when it was off-screen), and Accept all, Mark resolved and the AI proposal's
  Accept keep focus where you can carry on from the keyboard.
- **Resolve with AI explains files it can't touch.** When a conflicted file's
  path isn't safe for the app to write, such as a symbolic link or a file
  inside a linked folder, the AI resolve screen says why and where you can
  finish the resolution instead.
- When the first diff you open in a session in History, Compare, file
  history, stashes or a pull request is still loading, its loading view
  shows the file's path.
- When there's nothing to edit, **Edit history…** says why: no unpushed
  commits, no commits ahead of the default branch, a merge on top, a latest
  commit whose parent is missing from a shallow clone, or no older commit to
  rebase onto. An open Edit history dialog whose commits get pushed in the
  meantime says there's nothing left to edit.
- On GitLab, Load 100 more keeps adding open merge requests and issues past
  the first 100, up to 500, and long Closed merge request lists stay in
  newest-first order. The MCP `list_pull_requests` tool reads up to 500 open
  merge requests on GitLab too, and `list_issues` up to 500 issues.
- **Clearer rules for what Edit history and squash can rewrite.** The guide now
  says which commits count as unpushed: those ahead of your upstream, those on
  no remote when there's no upstream, and the commits past `main` or `master`
  when the repository has no remote.
- The pull request and issue tabs and CI run views name your repository's
  host as soon as they open. While GitDesktop is still identifying a host it
  hasn't seen before, its buttons read Open in browser.
- The new local pull request dialog checks whether the head branch has
  anything to merge: when it's already in the base, the dialog says so and
  holds Create, and the MCP `create_local_pr` tool refuses the same case.
- Closing or reopening a pull request from its footer hands keyboard focus to
  the control that takes its place.
- When GitHub or GitLab won't take your comment on a locked pull request, the
  comment box and reactions turn read-only and say why, posting an AI review
  is held the same way, and the conversation shows a locked badge. On an
  archived GitHub pull request, the first refused comment or AI review post
  explains the archive, keeps your draft, and holds all three read-only
  until you leave that pull request.
- **Resolve all with AI** now checks the conflicted files up front and walks
  only the ones a model can take. Files that are already resolved are always
  set aside; with more than one file, so are binary and non-UTF-8 files, files
  too large for AI, symbolic links and files reached through one, and files
  excluded from AI. One notice sums up what was skipped.
- In a narrow pull request pane, Previous reviews rows wrap their model and
  time onto a second line, so the time stays readable beside the delete
  button.
- Posting an AI review from the review panel keeps keyboard focus in the panel,
  and the success message names whether a review or a security audit was
  posted.
- In repositories that use the SHA-256 object format, the blame dialog's title
  shows a short commit id.
- Diffs keep your place: switching a diff between **Unified** and **Split**
  keeps the line you were reading at the top of the pane, and
  **Show full diff** in History, branch comparison, stash and pull request
  diffs and in an agent session's worktree changes stays on the lines you
  were reading, with keyboard focus in the diff.
- Sizes in Insights and on a tag's release assets round cleanly at unit
  boundaries: a size just under 1 MB reads "1.0 MB", and one just under
  100 KB reads "100 KB".
- Closing the Squash dialog or Edit history stops any AI commit message it was
  still generating.
- Conflict actions notice files you've already resolved outside the app:
  **Resolve with AI** re-checks before it starts and again before accepting
  its proposal, and an **Accept all** confirmation left open re-checks
  before it overwrites the file.
- Stashing selected files works when they include a new file with a
  Windows-reserved name (like `nul`): everything else is stashed in one
  entry, the confirmation says those files stay behind, and they remain in
  your working tree.
- When a binary file other than an image becomes a symbolic link, or a link
  becomes one, its diff now shows both sides: the binary file's size, when
  known, and the link's text. This covers the Changes list, History, branch
  comparisons, stashes and agent sessions, plus pull requests where a link
  became a binary file.
- **Undo commit** shows why it's unavailable while a merge, cherry-pick or
  revert is stopped, right in the History menu, and the shortcut and command
  palette say so at once, before any other prompt.
- The **Block pushing WIP commits** hook template lets a new branch through
  when every WIP commit on it is already on the remote you're pushing to, as
  far as this clone last fetched it. It also catches WIP commits when the
  branch tip on the remote hasn't been fetched yet and on new branches in
  SHA-256 repositories, and it stops a push whose commits it can't read. If
  you installed the hook earlier, re-apply it: **Git hooks…** → pre-push →
  **Templates** → **Block pushing WIP commits**, then save.

## [0.13.8] - 2026-11-03

### Changed

- Publishing a branch from the sync bar or the branch list now asks first: a
  push that would create the branch on a remote names the branch and its
  destination before anything is sent, with **Cancel** focused so a stray
  Enter backs out. A branch the remote already has (as of the last fetch)
  just pushes, as before. When a push goes somewhere other than the branch
  it tracks, the **Push** button's tooltip names where it goes. The toast
  afterwards says **Published** only when the last fetch showed the branch
  was new to the remote, and **Pushed** otherwise; publishing from the sync
  bar now shows it too. The confirmation opens as soon as the local checks
  finish, with the fork pull-request check running alongside.
- The MCP `drop_stash` tool takes the stash's `sha` (which `list_stashes` now
  returns) instead of an index, and targets that stash wherever it sits in the
  list. It refuses when that stash is already gone and reports when the list
  shifts under the drop.
- Typing `#` in a comment, or `!` on GitLab, also suggests closed issues and
  merged or closed pull requests, and marks each suggestion with its state,
  drafts included, so you can link finished work without looking up its number.
  Open ones still come first when they match equally well, and the list says so
  when some suggestions couldn't load.
- Updates install only when their signature names the version being
  offered, so an older release can't be passed off as a newer one. The app
  window also can't be navigated away to another site, and external links
  still open in your browser.
- **Update from the default branch** now merges the default branch's own
  upstream (`origin/<default>` in the common case) when your local default is
  behind it, and its menu items and toasts name the tip that was merged. When
  the local default has commits its upstream lacks, the menu item says how
  many, and a second item offers the upstream.

### Fixed

- Blame attributes every line in repositories that use the SHA-256 object
  format.
- Renaming, deleting, archiving or cleaning up branches, resetting a branch
  to its upstream, and retrying a pull, merge or rebase from its prompt now
  check for a running push when you confirm, so a push that started while
  the dialog was open is left to finish. After a **Clean up branches**
  batch that partly fails, the branches you unchecked stay unchecked. The
  **Show branches** shortcut does nothing while you're working in a dialog.
- The branch menu opens, filters and moves between rows quickly in
  repositories with hundreds of local branches and thousands of remote ones,
  and with Git 2.41 or later, how far each branch is ahead of and behind the
  default branch arrives in a fraction of the time. After you switch to a
  repository, the menu shows placeholders while its branches load, offers Try
  again if they can't be read, and holds its order as it fills in. Closing a
  branch's context menu brings that branch back into view when the list
  scrolled while the menu was open.
- Accepting a conflict region, or an AI proposal, keeps edits made to the file
  outside GitDesktop: when the file changed on disk after it was read, the
  accept writes nothing and says so. The conflict editor re-reads the file, and
  the AI proposal stays on screen to regenerate.
- When one side of a conflict deleted a file that isn't UTF-8 text and you
  edited the surviving copy, the conflict editor recognizes your edit and offers
  **Mark resolved** to keep it.
- The conflict editor and **Resolve with AI** refuse a conflicted file that is
  reached through a symbolic link or junction, so the file the link points to
  stays out of AI prompts and isn't overwritten by an accept. **Accept all
  current** and **Accept all incoming** still resolve a conflicted symbolic link
  by replacing or removing the link itself (a Windows folder link stays refused).
- Switching back to GitDesktop with a past commit's diff open keeps that diff on
  screen as it was, without reloading its files.
- The diff pane keeps its file header in place while the next diff loads, so it
  stays put as you move through commits, stashes or pull request files, and
  binary, image and empty files show their path in the same header.
- Diffs in the app stay readable when you've set up an external diff tool
  for git (such as difftastic): the app now always shows its own diff
  view.
- In a file's history, **Load more** adds the next older commits, each listed
  once.
- Image diffs and Markdown previews tell a file that couldn't be read apart from
  one that isn't in that version, and offer **Retry** when reading it again
  could help.
- GitLab merge request diffs label renames and mode changes the way local
  diffs do, and on GitLab versions that report omitted diffs (gitlab.com
  included), pure renames, mode-only changes and new or deleted empty files
  are labelled too. On GitHub pull requests with more than 300 files, renamed
  and empty files show as renames and empty files.
- On GitLab, the **Closed** tab of the merge request list shows merged and
  closed merge requests together, newest first, and **Load more** reaches
  further back in both. Once the list holds the newest 500, a note at its end
  says so and points to **Filters** for older ones.
- Choosing Keep editing in the Settings unsaved-changes prompt leaves the
  notification you clicked unread, ready to open again.
- In a repository with no remote, **History** marks as not pushed only the
  commits your branch adds on top of the default branch (`main` or `master`),
  and squash and **Edit history** stay within those commits. On the default
  branch itself no commit is marked, and squash and **Edit history** still
  work on its commits.
- Staging, unstaging or discarding a hunk keeps your place in the **Changes**
  diff, with keyboard focus on the hunk now in that spot. Staging, unstaging,
  discarding or clearing selected lines from the diff's selection bar keeps
  keyboard focus in the diff too, so you can carry on without tabbing back in.
- Warning text in the light theme uses a deeper amber that meets WCAG AA
  contrast on every surface it appears on, tinted banners and chips included.
- Pull request and issue lists keep each item under the tab for its own state
  while a page is still loading, and linked-issue suggestions draw only from
  issues that are still open. Merging, closing or reopening an item now takes
  it off its old tab in every filter and preset at once, and the issue pickers
  list each issue once.
- On macOS, the app icon is sized to match other apps in the Dock and the
  Applications folder.
- On macOS with close-to-tray on, reopening the app from the Dock or Finder
  brings back the hidden window.
- On macOS and Linux, git hooks and agents find your tools. Commits,
  pushes and the other git operations GitDesktop runs now see your login
  shell's PATH, so hooks that call node, npx, or pre-commit work when
  GitDesktop is launched from Finder, the Dock, or a Linux desktop launcher,
  and keep working after an in-app update relaunch. The Hooks dialog's
  install commands resolve the same way. Agent sessions and AI reviews that
  run on your machine (not in a container) get the same PATH, as do the
  built-in terminal and GitDesktop's MCP server when another app starts it.
  If reading that PATH fails at launch, GitDesktop tries again a minute
  later.
- Markdown diffs highlight a file's YAML or TOML front matter as YAML/TOML, and
  keep snake_case words in plain text. MDX diffs highlight their front matter
  too.
- Markdown previews of repository files show the repository's own images, GIFs
  and `<picture>` sources included, read from the version you're viewing; a
  preview of your working tree shows an image you changed on disk once you
  switch back to it. Everywhere else Markdown is rendered (Explore, pull
  requests, issues, comments, discussions, releases and more), an image with a
  relative link shows its alt text or file name and the reason it can't load
  there.
- Jumping to a pull request, issue, workflow run, or agent session in another
  repository, or to that repository itself (from notifications or My work),
  now lands with the repository's local details already in place, the way
  switching repos from the picker does.
- AI reviews and AI-written text (commit messages, PR descriptions, branch
  names, Debug with AI) that run on opencode use only read-only tools,
  whatever the repository's own opencode settings say. On opencode,
  diff-only reviews and generated commit messages, PR descriptions and
  branch names can't open your files at all, so your AI-ignore patterns
  hold for them. Claude reviews and read-only Plan and Research sessions
  ignore the repository's own Claude settings and hooks, so reviewing a
  pull request can't run commands it adds. Copilot's diff-only review runs
  without write or shell access. opencode Plan and Research sessions use
  read-only tools too (plus web search and fetch in Research), unless the
  repository's own opencode config or plugins change them.
- **Fetch**, **Pull** and background auto-fetch stay available while
  GitDesktop checks whether a branch you're publishing belongs to a fork's
  pull request; only **Push** is busy during the check.
- Publishing a repository now stays visible until it finishes: the
  Publish button shows it running, a status line at the top of the
  repository tracks it after you close the dialog, and a second publish
  can't start while one is in flight. Until it finishes, pushes from the
  sync bar and the branch list, new pull requests, tag pushes, and remote
  branch or tag deletions stop with a note that a publish is running, in
  that repository and in any of its worktrees.
- Pull-request reference cards say **Open or draft** when the available details
  can't tell the two apart.
- Renamed files show as renames when you open them one at a time in History,
  Compare, staged changes, agent sessions and stashes: you see only what
  actually changed, image previews show the file as it was before the rename,
  and unstaging a hunk of a staged rename keeps the rename. A file's history
  shows each commit under the name the file had then, so commits from before a
  rename show their changes too. The MCP `commit_diff` and `working_diff` tools
  pair renames the same way.
- Unsaved automation rule edits stay put when you switch Settings panels, from
  the sidebar or from a shortcut that opens another Settings panel, and the
  footer's Save and Discard now cover them from any other panel.
- With git's `log.showSignature` setting turned on, signed commits read
  correctly in commit details and their file lists, file history and Insights,
  and rewording or squashing unpushed commits keeps each commit's full
  message.
- Very large diffs open right away in **Changes**: the diff shows up to its first
  1,000 lines, every hunk shown in full keeps its hunk buttons, and **Show full
  diff** at the bottom brings in the rest.
- In **View stashes**, Drop targets only the stash you picked, and the file
  list and diffs stay on that stash, even when another tool adds or drops a
  stash while the dialog is open. If the list changes mid-drop, a message
  reports the result.
- A tag without a release shows its details the moment you select it. While
  GitDesktop is still checking whether a tag has a release, the tag's own
  details stay on screen, and the release replaces them once it loads.
- Toasts now stay clear of a docked action bar or comment box when nearby
  panes move it.

## [0.13.7] - 2026-10-28

### Changed

- When you stage the last change in the file you're reviewing, Changes opens the
  next file in the list (the one above it, at the end of a section), and
  unstaging the last staged change in the file you're reviewing opens the next
  file in Staged the same way.
- Watching CI runs uses far fewer API requests. Older runs are checked at a
  gentler pace on every forge, and on GitHub one request now covers every run
  on a pull request's head, with job details loading only where they're shown.
- When one of GitHub's API rate limits runs out, GitDesktop stops sending
  most of the requests that limit covers until it lifts, and skips retrying
  requests GitHub refused for a rate limit or a sign-in problem.
- GitDesktop spends far fewer GitHub API requests: reads reuse unchanged server
  responses and share short-lived caches; window focus refreshes only data that
  has gone stale; fetch, pull, checkout, stash and discard no longer refresh
  GitHub data; the CI badge and run notifications share one check per branch;
  History fetches a commit's remote comments and diff only when they are needed;
  a finished Actions run's details are reused while unchanged, in the app and
  through the MCP server; and the MCP server's comment, edit, label and pull
  request description tools read only what they need (issue edits no longer
  require GitHub CLI 2.94). Changes you make in the app still show right away.
- The Discard confirm now says where a hunk or selected lines go back to: the
  staged version when part of the file is staged, otherwise the last commit.
  Staged hunks offer Unstage hunk only.
- Rate-limit errors from GitHub, GitLab, Bitbucket and Jira now read as one
  short sentence naming the service, with the full text under Details.
- When GitHub's GraphQL rate limit blocks a repository's hosted panels, the
  rate-limited notice can now say when access resumes.
- Space on a focused file in the Changes list stages or unstages it, like the
  row's + / − button; Enter still opens the file.
- Discard in Settings, including the Automations panel's, asks for confirmation
  first and counts any secret values you typed, so a stray click can't throw
  your edits away.

### Fixed

- Amend, Undo, Reset to commit and Cherry-pick to branch in the History menu
  now say why when they're unavailable, and Cherry-pick to branch says it's
  loading branches while the list loads. The message in your commit box stays
  put: Amend and Undo ask before replacing it.
- Push and the other sync actions stay available while a background auto-fetch
  runs, and auto-fetch skips its turn while a worktree removal runs.
- The Automations panel's Save changes button confirms with an "Automations
  saved" toast, a failed save says which save failed and whether your edits are
  still on screen, and Settings' Save waits for a running automations save.
- If you've bound Space to a shortcut, Space still presses a focused button or
  scrolls whenever that shortcut has nothing to act on.
- In dialogs with a Generate button, a Space bound to Generate toggles a focused
  checkbox or switch, opens a focused tab, or flips a linked-issue chip, without
  also running Generate.
- Blame shows git's own reason when it can't run, such as a damaged or missing
  repository, instead of guessing that the file is binary or untracked.
- The Actions and Insights run lists pause after a failed refresh, and the
  Actions list after a failed Load more, sparing API requests while your
  forge is unreachable or rate limited.
- When the app can't check whether a commit is on the remote, the commit view
  says it couldn't check and offers Retry, rather than asking you to push a
  commit that may already be pushed.
- The commit shortcut works while a file or folder in the Changes list has
  keyboard focus, so you can stage from the list and commit without leaving it.
  Other Enter and Space shortcuts you've bound with Ctrl, ⌘, Alt or Option now
  reach the app from those rows too.
- The conflict pane now explains why it can't resolve a file whose path starts
  with `-`, and keeps Accept all off for it.
- Undo on a detached HEAD now refuses when another Git process switches what
  is checked out during the undo.
- Commit, stash, blame, Insights, branch compare, agent-step diff and Code
  TODOs panes now keep what's on screen when a background refresh fails, with
  a line saying it couldn't refresh and a Retry. A pane that fails to load
  says why and offers Retry, as do the Jira issue and pull request commit
  screens.
- Dialog titles keep clear of the Close button: long names wrap before they
  reach it, truncated titles show their ellipsis in full, and badges beside a
  title stay visible.
- History, Compare, stash, agent worktree and pull request diffs keep
  the current diff on screen as you move to another file (and between
  commits in a file's history), until it's ready or for a brief moment,
  whichever comes first.
- Diffs refresh in a single step when you come back to the app after editing
  a file.
- Discard all changes leaves everything as it was when a new file's name
  isn't valid UTF-8, and names that file so you can rename it first.
- Edit history: a squash or fixup group whose middle step undoes everything
  before it in the group now applies when the plan pauses to edit a commit.
  Continue on the conflict banner does the same for any rebase stopped that
  way, including one started in a terminal.
- Edit history: when a plan that pauses to edit rewords a commit, notes that
  git copies on rewrite now land on the reworded commit, and post-rewrite
  hooks are given the reworded commit.
- The **Blame file…** picker and the Repository files dialog keep their loaded
  files on screen when a refresh fails, with a note and a Retry, and a failed
  TODO rescan keeps the last results. A list that can't load at all shows the
  reason and a Retry, and the AI excluded tab says when your AI settings
  couldn't be read.
- When GitHub can't be reached or its API rate limit is in effect, the Star
  menu item, repository security settings, secret and variable environment
  scopes, issue lock actions, Insights cards, Explore's Star button and the MCP
  server browser now say so. Security settings, environment scopes, Insights
  and the MCP server browser offer a Retry, and the Star and lock menu items
  check again each time you open their menu.
- A GitLab pipeline that is being canceled now stays live in CI views until
  GitLab reports it canceled.
- In local diffs and GitHub pull requests, the diff pane now says what changed
  for a new or deleted empty file and for a file that became executable or
  stopped being one, and shows where a GitHub pull request moved a file it
  renamed with no content changes.
- History says it couldn't load the commit log, with the reason and a Retry,
  when the repository can't be read, instead of showing the first-commit
  welcome, and a file's history does the same instead of reporting none. A
  failed refresh or Load more keeps the loaded commits on screen with a note,
  and a failed search of all history says so rather than reporting no
  matches. On a branch with no upstream, when the check for unpushed commits
  fails, squash and Edit history say they couldn't check which commits are
  pushed instead of treating them all as already pushed.
- Insights board charts whose local read fails now say so, with one Retry for
  the whole board, instead of reporting an empty window. A failed board refresh
  says so, and while you're offline a hosted card with nothing loaded says it
  will load once you're back online.
- Keyboard focus now follows your intent through removals and dialogs:
  deleting a task, hook, review record, MCP server, slash command, syntax
  mapping, co-author, or ensemble arm hands focus to the next sensible control,
  edit dialogs return to the row they came from, Create pull request opens on
  the title when it's empty, and Run task keeps Enter away from Stop & run
  while a task is already running.
- "Load more" keeps keyboard focus while the next page loads — in the Actions
  runs list, Explore search, and the MCP registry browser.
- The MCP server's `stage_files`, `unstage_files`, and `stash_push` tools read
  paths, including `literal=false` patterns, from the repository root, as
  `repo_status` lists them, when the server is started in a subfolder.
- The MCP `pull` tool's `expectedDropShas` accepts full commit ids from SHA-256
  repositories (64 hex characters), as well as SHA-1 ones.
- When a branch tracks one repository and pushes to another
  (`branch.<name>.pushRemote` or `remote.pushDefault`), the MCP `push` tool's
  refusal for a branch whose upstream has a different name now suggests a
  retry that pushes to that push remote and keeps the upstream.
- Deleting the branch after merging a GitHub pull request now works when the
  branch name contains `#` or `%`. A branch whose name contains `{` or `}` is
  not deleted by GitDesktop, and the merge notice says so.
- A pull request you merge, close or reopen, or an issue you close or reopen,
  now leaves its old tab as soon as the list refreshes, even when the forge
  still lists it there. The list also checks once more a few seconds later, so
  a reopened item shows up under Open without a manual Refresh.
- Reset to commit checks that HEAD is still the commit it opened on before it
  starts: when a commit lands or HEAD moves while the dialog is open, it resets
  nothing and tells you why.
- On a branch with no upstream, commits pushed from a terminal lose their
  "Not pushed yet" markers within about 30 seconds, and History stops offering
  them for squash and Edit history.
- The conflict banner now says when a rebase stopped after an exec step or
  paused at a break, and reads "no conflicts left" when a merge, cherry-pick,
  revert or interactive rebase step is waiting with nothing to resolve.
- After a commit, reset or rebase made outside the app, in a terminal or by
  an agent, branches, file history, blame, stats, Insights and Compare start
  catching up on the next status check while the window stays focused.
- Keyboard pickers (co-author suggestions, the add-reviewer picker in
  Bitbucket default-reviewer settings, the repository list, and the session
  composer's @-file and /-command menus) keep the highlighted row in step with
  the list as it loads, filters, or refreshes, so Enter always acts on the row
  that is marked.
- In the dialogs that create or edit a pull request, local ones included, the
  submit shortcut with a linked-issue chip focused keeps that issue's
  Closes/Relates choice as you set it.
- New CI runs show up moments after you push a branch or tag, publish a
  repository or release, run a workflow, push a conflict resolution, or create,
  merge or reopen a pull request or update its branch. When you push to a pull
  request's branch, create or reopen it, push its conflict resolution or update
  its branch, its checks and the list's CI badges catch up too. Deleting a
  branch on the remote drops the pull request GitHub closes with it from the
  open list.
- Deleting a branch from a remote always targets that branch, including when the
  remote also has a tag with the same name.
- Reset to _origin/…_ on the branch you're on checks the branch once more just
  before it updates your files: if another Git process committed on it after
  the reset moved it, the reset stops with your files as they were and that
  commit kept, and the toast says where the branch points now when it can tell.
- Reset to _origin/…_ checks your upstream branch again when you confirm, and
  resets nothing if it moved since the menu opened or your branch moved before
  the reset started. The Pull menu holds its rows in place while it checks.
- Automation and branch-rule editors reopened while a save is still writing
  show the rules being saved.
- Run notifications also cover runs that start and finish between checks.
- Creating a branch, checking out a remote branch, adding a worktree, or naming
  the initial branch when creating a repository now stops with a clear message
  when the name is under `gd/session/` in any letter case — the prefix reserved
  for agent sessions — and the MCP server's branch tools refuse those names the
  same way.
- Leaving Settings with unsaved changes asks to save or discard first,
  whether you leave from the command palette, a shortcut, a notification, or
  by opening a repository, and leaving while a save is still writing waits for
  it to land.
- Settings tells you when your changes couldn't be saved, and keeps them on
  screen with the Save bar so you can save again.
- After a successful save, Settings holds exactly what was written, even when
  the settings file can't be re-read right away, so Discard and the next Save
  always start from your latest saved values.
- Settings that fail to save keep the Save bar and the unsaved-changes prompt up
  until a save succeeds. When a write to other app data fails, such as local pull
  requests and issues, review drafts or automation history, those keep showing
  what was last saved.
- At a shallow clone's oldest commit, Undo says the commit's parent was never
  fetched, and the Undo shortcut and command palette also say how to fetch it
  (`git fetch --deepen=1`).
- Staging or unstaging a file's last hunk or lines from its diff keeps the
  diff on screen until the file list catches up.
- State now reads in words and glyphs, not color alone: the hooks list
  announces its selection, the commit summary counter shows a warning glyph
  past 72 characters and tells screen readers how far over the budget you are,
  failed cleanup rows show the reason right under the branch name, a branch's
  pull-request chip shows an icon for the pull request's state (open, draft,
  merged or closed), and the branch's context menu adds View pull request (View
  merge request on GitLab).
- Applying a review suggestion to a file that mixes Windows and Unix line endings
  now changes only the suggested lines, and every other line keeps its original
  ending.
- Toasts lift above the Settings save bar while it's visible, keeping the Save
  and Discard buttons clickable and save errors readable.
- The pop-up messages in the bottom-right corner now sit above the bottom action
  bar or comment box in the pull request, commit, discussion, issue, Jira issue,
  conflict-resolve, tag, plan, research and agent-session views, so the buttons
  there stay clickable while a message is showing.
- After you undo the commit selected in History, the detail pane returns to
  its resting state.
- Removing ignore rules leaves every other line's ending as it was, including
  in files that mix Windows and Unix line endings.
- Discarding selected files, or selected lines of a new file, acts only on
  what Git still sees: a new file goes to the recycle bin (or loses the
  chosen lines) only while Git still lists it as new. If it has changed
  state since, nothing changes and you're asked to refresh and try again.
  On Windows, to keep discards inside the repository, a discard stops
  before changing anything, and names the file, when a new file it would
  recycle sits behind a junction or other link, or has a path part ending
  in a dot, a space, or `.{GUID}`. Discard all changes checks every new file
  Git lists first.
  Discards also wait their turn behind GitDesktop's other Git operations on
  the repository. The MCP server's `discard_changes` and `discard_all_changes`
  tools read paths from the repository root, even when the server is
  started in a subfolder.
- Adding a worktree at a relative folder path now resolves it from the
  repository folder, so a folder that already exists there is caught before
  anything is created.

## [0.13.6] - 2026-10-21

### Changed

- Pushing or publishing a branch from the branch dropdown shows its progress on
  that branch's row, and the list stays open so you can keep switching and
  browsing while it runs.
- When reapplying your stashed changes hits a conflict, the banner in Changes
  says so and names the operation that finished; once every conflict is
  resolved, it offers to drop the backup stash (after asking) or keep it.
- Edit history's **Squash** and **Fixup** name the commit they combine into,
  and the menu tells you when no older commit is kept to combine into. The
  commit list also works from the keyboard: ↑ and ↓ move between commits,
  Home and End jump to the first and last, Enter or Space opens a commit's
  actions, Alt+↑ / Alt+↓ move it one place, and Alt+Home / Alt+End send it
  to the top or bottom (Option on macOS).
- Reworded and squashed commits now keep their original author in
  **Edit history** and **Squash N commits**; a squash keeps its first
  commit's author.
- The rename dialog now notes when a branch tracks a remote branch (only the
  local name changes), and `gd/session/` names are reserved for agent sessions.

### Fixed

- On Linux, cancelling or timing out an agent now stops exactly the
  agent's own processes, and on macOS and Linux, AI reviews, Debug with AI,
  conflict resolution and generated drafts also stop their helper processes
  when they finish.
- AI features that apply your AI ignore patterns work with any Git
  `init.templateDir`, including templates that contain only hooks.
- AI features that apply your AI ignore patterns keep working after your
  system clears its temporary files while GitDesktop is open: generated branch
  names, commit messages and pull request descriptions, AI code review, and AI
  conflict resolution.
- Skipping a conflict, closing AI resolution, or switching files while it is
  still reading the conflict now ends that run right away.
- AI reviews and agent sessions keep their complete final answer even when
  it arrives late. A review that stops short of it is kept as incomplete
  with everything it produced, and automated reviews post only complete
  answers.
- If another commit becomes the latest while you edit an amend message (say,
  from a terminal or an agent), GitDesktop stops the amend, tells you why, and
  keeps your message.
- **Automated AI reviews read the pull request's description.** Re-reviews from
  *On new commits to a reviewed PR*, the missed-review catch-up, and the review
  that runs when you mark a draft ready for review now include the author's
  latest description, so decisions you record there are respected the same way
  as in reviews you start yourself. When the description is empty or can't be
  read, the review is told so. The description and notes for reviewers reach
  the model marked as the author's text, separate from the review's own
  instructions.
- Opening a repository that Git can't read shows what went wrong, with the
  full details.
- **Mark resolved** now appears within a couple of seconds when you finish a
  conflicted file outside the conflict view, in the built-in terminal, an agent
  session or another editor.
- Creating a pull request, or publishing a local pull request or issue, keeps
  the dialog's text in place all the way through its closing animation, and a
  local issue's comment count holds steady while it publishes.
- A discussion you're reading stays on screen when a background refresh
  fails, with a line at the top of the discussion saying it couldn't
  refresh and a Retry. A discussion that fails to load says why and offers
  a Retry, and while you're offline, one that hasn't loaded yet says it will
  load once you're back online.
- An Edit history plan that edits one commit and drops another now runs when
  `rebase.missingCommitsCheck` is set to `error`.
- The History tab and Edit history now pick up a commit made outside the app
  (in a terminal, by an agent, or in another tool) within a few seconds, and
  commits you've already pushed aren't offered for editing or squashing in the
  meantime.
- Amend and Undo in the History context menu act only on the commit you
  right-clicked, including while a filter is applied.
- History's **Squash N commits…** now waits while a merge, rebase,
  cherry-pick or revert is in progress, and the menu says to finish the
  operation in Changes first, as **Edit history…** does. Switching
  repositories also closes History's open dialogs (Edit history, Squash,
  reset to commit, delete tag, cherry-pick to branch, merge parent, and
  create branch or tag), so each one acts on the repository on screen.
- TypeScript and JavaScript code after a comment inside a function's `{ … }`
  parameters or a template string's `${ … }` keeps its syntax colors, and
  the comment itself now shows in the comment color, apostrophes included,
  in diffs, conflict views, and fenced code blocks.
- While one local issue is publishing, another local issue's Publish dialog
  keeps its Cancel and destination choice available.
- Local pull requests behave the same way: while one is publishing, another's
  Publish dialog keeps Cancel available, and the publishing one keeps showing
  how many comments it carries over.
- The MCP `push` tool sends a named branch only to a remote branch of the same
  name: a branch tracking a differently named one, such as `origin/main`, is
  refused, and the error names the `set_upstream: true` call that publishes it
  under its own name.
- Edits to your MCP server list in Settings, secrets included, apply
  only when you press Save, and Discard leaves stored secrets exactly
  as they were. Import flags any server whose secret can't be stored,
  and imports the rest.
- Files that aren't UTF-8 text (cp1252, Shift-JIS, GBK and the like) now keep
  their bytes exact when you stage, discard or resolve conflicts in them. Their
  diffs note that the file stages and discards as a whole, their conflicts
  resolve with the whole-file accept buttons, and AI conflict resolution
  explains why it leaves them to you.
- The command palette keeps its highlight on a visible command while the
  available commands change under it, and Enter always runs the highlighted
  command.
- In issue, pull request, commit, tag, discussion and project views, a change
  that's still saving holds only its own record: every other record keeps its
  controls live.
- Binary files in a GitHub pull request's Files tab, and modified binaries
  in a GitLab merge request's, now read `bin` like the app's other file
  lists. A text file whose changes mention binary files now shows its diff
  in the Files and Commits tabs.
- Push now understands a branch whose remote branch has a different name (after
  a rename, or a checkout from someone else's branch): the sync bar's **Push**
  opens a menu to push to the branch it tracks or to publish under its own name
  and track that. When Git knows the tracked branch is the remote's default
  branch, only the publish option appears. When Git refuses such a push anyway,
  the message says why and what to do.
- The push-to-origin shortcut confirms the branch you're on and what it tracks
  before pushing, so it follows a branch switch or tracking change made
  outside the app. If the branch list hasn't caught up yet, it asks you to
  press it again.
- Local pull requests follow a branch renamed in GitDesktop (in the app or
  through its MCP server): open pull requests whose head or base used the old
  name now point at the new one.
- Reset to upstream and Undo last commit now act only on the branch and
  commit you saw: if another Git process (a terminal, an agent, or another
  window) commits or switches branches before or while one runs, it stops
  with a toast and a refreshed view, and nothing is reset or undone, so you
  can decide again. Amend also stays tied to the branch, or detached HEAD,
  you started it on: it waits while HEAD is elsewhere. When another Git
  process moves HEAD just as an amend runs, the amend still completes, and
  its toast says the amend raced another Git process and names the commit
  or branch when it can tell; the replaced commit stays in the reflog. Undo
  explains when there is nothing to undo onto (a detached first commit, or
  a shallow clone whose latest commit's parent was never fetched), and asks
  you to finish a merge, cherry-pick or revert in progress, or to resolve
  conflicts, first. MCP agents get the same commit check through an
  optional `expectedHead` on the `commit` (amend) and `undo_last_commit`
  tools, and the `commit` result reports a raced amend in `raced`.
- **Rewrite history**, **Squash N commits**, and a rebase started from an
  **edit** action now stop with nothing rewritten when the branch gained
  commits after their dialog was opened, so every commit stays in your
  history. A rewrite interrupted partway can be undone with Abort, with
  the branch still at its original tip.
- When Git can't read a repository's status, the Changes view shows what
  went wrong, with Retry and the full details, and keeps checking on its own.

## [0.13.5] - 2026-10-15

### Changed

- Filtered merge-request and issue lists on GitLab load their pages concurrently, so
  narrow filters answer much faster.
- Code blocks in markdown (comments, PR bodies, READMEs) now use the same syntax
  palette as diffs and blame, so colors match everywhere.
- Every open pull request now shows its merge status in one line under the
  header, from the conflict check to its result, so you can see where it stands
  against its base at a glance.
- Publishing a local pull request or issue can no longer leave both copies open:
  the local one closes first and links to its replacement once that's created,
  and it reopens automatically if creating the remote one fails. Publishing to
  Jira, like publishing to your forge, waits with a reason while you're offline.
- Removing the upstream remote now works from the repository menu and command
  palette — handy on clones of forks where repository settings are
  admin-locked.

### Fixed

- Switching accounts or signing in as someone else now shows pull requests, issues,
  reactions, and boards as the new account sees them, right away.
- When files are kept out of AI context, notices and empty states name the
  real reason: your AI ignore patterns, or file names that aren't readable
  text. This covers commit messages, squash and reword messages, PR
  descriptions, branch names, reviews, automated reviews, and conflict
  resolution, and the AI is told the two causes apart. In **Manage files… → AI
  excluded**, a file whose name contains a real U+FFFD character now shows the
  rule that applies to it.
- The AI provider test shows a clean one-line result, and its copy button now
  captures the full provider message.
- Review history, pending review drafts, automation rules, runs, results and
  dismissals, local pull requests and issues, saved tasks, per-repository
  notification overrides, Jira links, branch rules, saved pull request and
  issue panel filters, the origin or upstream view choice, and agent numbering
  all save safely when two GitDesktop windows or instances write at the same
  time.
- Publishing to Bitbucket now confirms the repository was created even when
  the network drops while reading the response, and spells out the next step.
- Projects changes you make while offline show as waiting until you reconnect:
  the project and view dialogs, status updates, bulk changes, and an issue or
  pull request's projects and project fields say they're waiting instead of
  saving, and the board's toolbar names each project or view change still on
  its way. Creating a project, creating or duplicating a view, closing or
  reopening a project, and archiving, removing, or converting board items wait
  with a reason while you're offline, and work again as soon as you reconnect.
- Personal branch rules saved in one worktree apply in the repository's other
  worktrees as soon as you switch to them.
- The Changes pane shows its message ("Select a file to see its changes" or
  "No changes to review") as soon as a repository opens.
- A CI run cancel or re-run still on its way, including one pressed while
  offline, shows as waiting with its reason everywhere that run appears: the
  runs list menu, the run's own page, and a pull request's checks, even after
  you move to another run and back, so a second press can't send it twice.
  **Run workflow** and **Run pipeline** wait with a reason while you're
  offline, and the button names what else it needs: a workflow, a workflow
  with a manual trigger, or a branch or tag.
- Closing or reopening a pull request, issue or discussion along with a comment
  now stays in the repository you started in. If you switch repositories while
  the comment posts, the close or reopen stops and a note tells you the comment
  went out.
- Code comments in light-mode syntax highlighting are easier to read — the
  comment color now meets WCAG AA contrast on added lines and conflict tints.
- When you switch or close the repository while one of its confirmations is
  open, the prompt now closes as cancelled and a short note says what it
  didn't do.
- The conflict banner keeps its status readable and every action in view in the sidebar:
  when they don't fit side by side, the buttons move to a second line, and with AI
  features on **Resolve all with AI** shows as a compact sparkle icon that names itself
  on hover.
- Moving between pull requests, issues or workflow runs now lands in one clean
  step, and History keeps a commit's comment list steady while you move between
  commits.
- Creating a branch from an issue's Development section always names the
  branch after the issue on screen and links it to that same issue.
- Clicking another file in the Changes list swaps the diff in one step, and
  switching commits in History keeps the commit comments box in place.
- AI ignore patterns now work normally in repositories that set git's
  `diff.noprefix`, `diff.mnemonicPrefix`, or custom diff prefixes: commit
  messages, branch names, PR descriptions, and reviews see every change your
  patterns don't hide.
- If a release you started from a tag's own page, or a promotion, edit, delete,
  reset, or cherry-pick, finishes after you've moved on to another tag, pull
  request, issue, discussion, branch, or commit, the dialog you opened there
  stays open and you stay where you are. A tag delete, reset, cherry-pick, or
  branch delete that finishes after you switch repositories leaves the new
  repository's dialogs and selection alone. Saving a release edit, a task, or
  a review trim, renaming a branch, or creating a branch or tag
  closes only the editor it came from, so a dialog you reopened meanwhile, or
  the next task you started typing, stays as it is.
- While a new pull request, issue, branch, or release is being created, or a
  branch rename, squash, or repository publish is running, Generate waits for it
  to finish, so the draft you submitted stays as sent.
- The repository header holds its shape while a repository loads and while it
  fetches: the sync buttons stay in place and wait until the branch is known,
  and in narrow windows the branch name stays readable beside the CI status.
- A hunk in the Changes diff keeps its **Stage hunk** (or **Unstage hunk**)
  and **Discard…** buttons right above it after you expand the hidden context
  around it, in both unified and split views.
- The hunk buttons in the Changes diff (**Stage hunk** or **Unstage hunk**, and
  **Discard…**) stay on their hunk while the diff refreshes, and act only on the
  lines on screen. After you stage, unstage or discard, the buttons wait for the
  refreshed diff, and a double-click or a held key acts only once.
- Issue and discussion actions pressed while offline now wait with a reason
  or show as waiting. Pinning, locking and unlocking a conversation, changing a
  Jira issue's status, and creating a linked branch name why they're held in
  the menu or button. Due dates, confidentiality, time tracking, related
  issues, sub-issues and relationships show their change as waiting until it
  saves, even after you switch to another issue and back. A Jira issue created
  offline stays in its dialog as waiting and is sent once you're back online.
- The Discussions, Actions, pull request and issue lists keep their size while
  they load, and the All / Mine buttons above the pull request and issue lists
  are in place from the start wherever your host offers them.
- Insights, the Projects board and Settings → Accounts hold their layout while
  data loads, and switching Insights between 52 weeks and All time keeps the
  current charts on screen until the new ones are ready.
- Menu items that become unavailable while the menu is open now keep focus and
  explain themselves, instead of dropping focus to the menu.
- Merges, fast-forward and merge pulls, and updates of the branch you have checked
  out keep your ignored files: when incoming commits would replace one (a private
  config or local build output, say), GitDesktop stops before touching your files
  and names them, or the first few and a count, so you can move them aside.
- Every new discussion starts in the repository you're viewing, with that
  repository's categories: switching repositories closes the New discussion
  dialog.
- Changes waiting for a connection now say they'll send once you're back
  online, instead of reading as unavailable.
- Changes you make while offline are sent to the repository, pull request, or
  issue you made them in once you're back online, even if you've moved on, and
  changes that finish saving after you switch refresh the one you made them in.
  If you switch repositories while one of the following waits on a dialog or
  an earlier step, it stops and says so instead of acting on the new
  repository: in the branch menu, resetting, deleting, publishing, updating,
  merging, rebasing, or switching branches, and discarding, stashing, or
  popping stashed changes; in the sync bar, resetting to the upstream, force
  pushing, or publishing; pushing a branch to a contributor's fork;
  discarding or stashing in the Changes list; checking out, reverting, or
  cherry-picking a commit from History, a commit's details, or Compare; in
  History, undoing the last commit, resetting, cherry-picking onto a branch,
  or deleting a tag; on a tag's page, checking out the tag, uploading,
  downloading, or deleting a release asset, or uploading the manifest when you
  save a release; in a conflicted file, accepting all current or incoming
  changes, or marking it resolved; and removing a submodule.
- Label edits, forks from Explore, review submissions, tag pushes, and stack
  changes stay visibly waiting when you move away and come back while they're
  still saving, so a second press can't send the same change twice. A tag push
  shows on its own tag in History and on that tag's page, and **Create stack**
  and **Add to stack** wait with a reason while you're offline.
- On a branch with no commits yet, **Publish branch** waits for your first
  commit and says so.
- On a repository that isn't published yet, the forge tabs wait for your
  accounts to be checked before showing setup steps, then offer
  **Publish repository…** when an account can publish, and say when you're
  offline.
- A release you're drafting for an existing tag keeps its title and notes when
  you switch away from the app and back.
- Typed tag names stick in the release dialog — new tags validate as you type,
  and a previous tag that doesn't exist now says generated notes will ignore it.
- Remote URLs with an `@` in the repository path now keep the `@` in the path, so repository links and host routing stay exact.
- Switching repositories lands in one step when you open one from the recent
  list, the folder picker, a drop onto the window, a clone, a new repository, or
  a worktree: the branch, changes, and sync buttons appear together, and
  repositories you visited recently reopen faster.
- Re-run options on GitHub workflow runs older than 30 days stay in place with
  a note that GitHub can't re-run them, on the runs list, the run's own page,
  and a pull request's checks.
- A pull request conflict resolution started in one checkout of a repository is
  offered to continue from any of its other checkouts, and finished or abandoned
  resolve worktrees are cleaned up no matter which checkout started them.
- Reverting or cherry-picking a merge commit now asks which parent counts as the
  mainline, with the usual choice preselected.
- Saving branch rules or repository automations waits until your current
  settings have loaded, so every save starts from the rules you already have.
- Saving hooks, tasks, automations, branch rules, and syntax settings, switching
  GitHub accounts, staging or discarding diff hunks and lines, and checking out,
  reverting, or cherry-picking from Compare always confirm or report a failure,
  even if you switch tabs or repositories or close Settings while they finish.
  Archiving a local pull request or issue keeps it selected until the archive
  succeeds, a refused pull is always reported, and **Push tag** can't run twice
  at once. Saving comments or labels on a local pull request or issue, or a
  diff view or language choice, reports a failure, and a comment that fails to
  post keeps the text you typed.
- Discarding an agent session now tells you when its branch was kept because it
  gained commits.
- Recent repositories, their aliases and repository metadata now save safely
  when several GitDesktop windows or instances write at the same time.
- An open Settings form follows a repository relocation: MCP server scopes and
  overrides for that repository point at its new location when you save, and an
  untouched form stays free of unsaved changes.
- A failed star, protected-branch change, or project link now restores the
  repository or item you changed, and GitLab time tracking and Jira status
  updates that finish after you switch repositories land in the one you made
  them in.
- Keyboard shortcuts and command-palette actions now follow their button's
  state the moment it changes, so pressing Push again right after a push starts
  does nothing.
- 'View on GitHub' and repository links now work while signed out of GitHub, matching
  GitLab and Bitbucket.
- The branch menu opens with its remote branches already listed, the CI status
  keeps its place in the header while a branch's result loads, and file names
  in the Changes list and the commit dialog stay put as line counts arrive.
- The command palette, **Run a task…**, and the welcome screen keep their
  search box in one place: the palette opens near the top of the window and
  only its list grows or shrinks as you type, and the welcome screen's
  repository filter stays put while you type and while your repositories load.
- The sync bar's **Force push**, **Reset to _origin/…_**, and **Publish branch**
  stay with the repository you started them in: switching repositories while one
  waits on its confirmation, or on the check for a fork pull request's branch,
  cancels it. Publishing always sends the branch you clicked, and **Force push**
  won't run if you switched branches while its confirmation was open.
- Switching a task from this repository to **All repositories** now saves its
  script's full path, so it keeps running the same file from every repository;
  **Keep relative** under the field restores the portable form. The run dialog's
  missing-script warning now says whether the path is a full one or a relative
  one looked up in the open repository.
- Updating a branch from the branch list works even when another worktree has it
  checked out, and if one of your worktrees can't take the update, the message
  offers to open it. Each branch updates on its own, so several can run at once,
  and the list stays open in the same order while they do.

## [0.13.4] - 2026-10-08

### Changed

- The Linux AppImage now runs natively on Wayland sessions.
- Hunks deep in very large files are now syntax-highlighted.
- **Offline-safe remote actions.** While you're offline, actions that change
  the remote for good are unavailable, with the reason shown on the control,
  and work again as soon as you reconnect. Held actions are never queued for
  later. That covers merging or closing a pull request, updating its branch,
  resolving its conflicts, and submitting or discarding a review. It covers
  closing, transferring, or deleting an issue, and closing or deleting a
  discussion. It covers creating pull requests, issues, discussions, and
  releases, and publishing a branch or repository. It covers forking a
  repository, approving a workflow run, and deleting a project or one of its
  views. Pushing, pulling, fetching, deleting a remote branch, and editing,
  publishing, or deleting a release (assets included) are held too, as are
  pushing a tag or deleting it from origin. Comments and other quick edits
  still queue and send when you reconnect, as long as GitDesktop stays open
  until then. If any are still waiting when you quit from the tray, close the
  window with **Keep running in the tray when the window is closed** turned
  off, or install an update, GitDesktop asks before discarding them.

### Fixed

- Git hooks and other tools that the Linux AppImage starts now run with
  your system's own Python setup and data directories, and AppImages they
  launch start from their own bundle.
- The pull request list refreshes as soon as an automated AI review posts its
  comment on a pull request.
- When reordering a card on a project board fails, the error names the card
  whenever the board still has it loaded, so failures on different cards are
  easy to tell apart.
- Saving your commit identity, for a repository or as your global default, now
  works when the Git config lists a name or email more than once, replacing
  every copy with the one you enter. When another Git process keeps the
  repository's settings busy during a submodule, remote, or new-worktree
  change, the message now says what was already done and what to do next.
- Renaming, deleting, or archiving branches, setting up upstream tracking,
  changing remotes, setting a repository's commit identity, managing submodules,
  and creating worktrees on new tracking branches now complete when another
  program briefly holds the repository's Git config lock.
- AI ignore patterns now cover files whose names or contents include Unicode
  line or paragraph separators and embedded carriage returns, and PR and
  commit file views now show those files' diffs.
- AI ignore patterns now cover deleted, renamed, copied, binary,
  mode-changed, and empty new files inside folders whose names end in a
  space and `b` (such as `Plan b/`), and PR and commit file views now show
  those files' diffs.
- Upvote counts on discussions and their comments stay accurate when you switch
  to another discussion, or go offline, before an upvote is saved.
- AI ignore patterns now cover files whose names contain tabs, line breaks,
  or other control characters in GitLab merge requests and commits and in
  GitHub pull requests too large for a single diff, and PR and commit file
  views now show those files' diffs. While ignore patterns are set, any diff
  section that can't be matched against them is also left out of AI requests,
  including local diffs from repositories that set git's `diff.noprefix` or
  custom diff prefixes, which AI reviews now report as withheld.
- While a repository's host can't be reached, or is still being checked, the
  options that depend on it say so: opening a pull request or issue from the
  **New** menu, the pull request and issue filters, publishing or managing a
  release, running a workflow or pipeline, and refreshing runs or security
  findings. An unreachable host points you to your network connection.
- GitHub sign-in status keeps its last known state when the GitHub CLI's status
  report can't be read, and Settings → About shows the check as unknown.
- Inline failure messages in the clone dialog, Explore, the Code TODOs tab,
  Jira setup and issue creation, account sign-in, and branch cleanup now read
  as one clear line, and so do plan, research, and agent sessions that fail
  to start.
- While a worktree promote is finishing, GitDesktop's MCP server asks clients to
  retry branch, stash, and history changes in a few seconds, so the promote
  completes with your branch and stashed changes intact.
- Per-repo MCP server states and repository-scoped servers now follow a
  repository when its folder is moved or renamed.
- When **My work** can't load, each failing forge gets one plain line saying
  why, a forge that can't be reached points you to your network connection,
  and **Details** opens the full error text.
- Deleting a tag from your clone alone works while you're offline, from the
  tag's view and from History. A comment post, edit, or delete, a Jira worklog
  delete, a review-thread reply or resolve, a CI run cancel, re-run, or job
  start, a label edit, a board view duplicate, or a Projects or project-field
  edit that's waiting for the connection says so on its controls.
- Reactions on pull requests, issues, and discussions always land on the item
  you reacted to, and its reaction counts stay accurate, even if you switch to
  another item or go offline before the reaction is saved.
- Error messages for refused actions, such as a reset that would overwrite
  untracked files, read as plain sentences, and so do keychain, file access,
  and Git setup errors.
- On a GitLab repository without the GitLab CLI installed, the release options
  point you to installing it.
- When a tag or another ref shares a branch's or tag's name, the branch, tag,
  and remote-branch lists now show the real name and their actions target the
  right ref. Pushes to a tracked upstream, publishing to GitLab or Bitbucket,
  the Compare view's diffs and file previews, merging a local pull request
  and detecting that it was merged, the recovery banner and operation
  history, and the branch used when drafting a pull request description all
  now name the right branch too.
- Pulling with rebase on a branch that shares its name with a tag checks for
  commits a rewritten upstream would drop, as it does on every other branch.
  Deleting a remote's default branch is refused with a clear message, even
  when a tag or local branch named like it (such as `origin/main`) exists.
- When a tag shares its name with a branch or a remote-tracking branch (such as
  `origin/main`), the app now reads the branch. The branch menu offers a reset
  to the upstream only when every local commit is already upstream, updating a
  branch from another one brings in the real base branch, a new branch starts
  from the base you picked, and the branch menu's ahead/behind counts and the
  Insights branch summary measure the branches themselves. The pull request
  conflict preview, the commits previewed when creating a pull request or local
  pull request and when rebasing onto another branch, branch names drafted from
  committed work in the New branch and Rename branch dialogs and by the MCP
  server, and newly installed hook templates that check the current branch read
  the right branch too.
- Replying to or resolving a review thread always acts on the pull request you
  started from, and that pull request's threads refresh afterwards, even if you
  switch to another pull request or go offline before the change is saved.
- TypeScript stays fully highlighted after generic functions like
  `<T>(x: T) => x` in diffs, `ts` code blocks in Markdown, blame, the Code
  TODOs tab, and the merge-conflict views.
- Syntax colors now match across the diff view, conflict panes, blame, and
  code TODOs in both themes.
- Deleting a worktree with Archive branch checked archives the branch even while
  other Git activity is saving repository settings; when it still can't, the
  message asks you to try again.

## [0.13.3] - 2026-10-06

### Fixed

- AI descriptions of a pull or merge request work even when the forge's file
  list can't be read, and AI reviews still see which files changed: both list
  the files from the diff itself.
- Cancelled CI runs on GitHub and GitLab can be re-run right from a pull
  request's checks, and on GitHub a pull request whose checks were cancelled
  shows as cancelled in the pull request list.
- The Codex and Copilot model pickers in Settings and in agent sessions now
  offer the models your installed CLI actually has, read live from the CLI
  itself.
- AI reviews and descriptions of large pull requests on GitHub and Bitbucket
  know when only part of the changed-file list could be loaded, and treat the
  diff as the source of truth. AI reviews of pull and merge requests also know
  when the conversation they draw on may be incomplete, including other AI
  reviewers' findings, GitDesktop's own earlier replies, and the author's notes
  for reviewers.
- Keyboard focus stays in the project fields editor when you retry loading a
  board's fields, and the repository menu shows "Repository settings…" with
  its access status on a single line.
- Connection problems are recognized even when host names or addresses resemble
  HTTP status codes, so GitHub and GitLab can offer the right recovery guidance.
- Review runs include external findings when the Ignore option is no longer shown.
- Webhook and secrets lists in repository settings label connection problems
  clearly. Error details label proxy and IPv6 failures as connection problems;
  sign-in checks report them as offline. GitLab merge request file lists say when
  they may be incomplete, and a merge request's line totals appear only once
  every file is counted.
- Renaming or moving a GitLab project in the app keeps pushes and project
  actions working by updating the local origin remote to the project's new path.
- Draft pull and merge requests now carry a Draft badge in My work.
- When several GitDesktop windows watch the same Bitbucket repository, each
  push to a pull request gets one automated review.
- Merging, closing, reopening, commenting, draft changes, approvals,
  auto-merge, branch updates, and starting or continuing a conflict resolution
  on a GitHub, GitLab, or Bitbucket pull request stay available while one of
  them finishes on a different pull request (a stack merge holds the rest of
  its stack until it lands), and a control held by an action on the same pull
  request says what it is waiting for or shows its progress. Checkout names the
  pull request it is checking out, a local pull request's Merge and Update
  branch name the branches they are waiting on, and Create stack and Add to
  stack hold every pull request being stacked, all of them still held after
  switching away and back. Auto-merge confirmations name their pull
  request, and the Create stack and Add to stack offers tell a viewer without
  push access why they can't be used.
- After renaming a repository, settings and links show the new name as soon
  as the rename finishes, and the name field settles on the name the forge
  saved.
- The AI review panel flags when the author's notes for reviewers or other AI
  reviewers' findings may be incomplete, so you can tell when the next review
  may be missing some of that context.
- Review threads on GitHub pull requests now say when replies in a very long
  conversation could not all be loaded.
- Repository settings forms hand focus back to where you were working when
  they close: saving, canceling, or going back from a webhook, branch rule,
  schedule, or ruleset form returns you to the button that opened it. Security
  settings keep Save and Discard in place, each explaining why it's
  unavailable, and a section that fails to load over a dropped connection
  shows just the connection problem.
- Keyboard focus stays on the button you pressed to add or create something in
  repository settings while it saves, and the button explains that the change
  is being applied. Delete, Remove, and Unprotect buttons in repository
  settings, such as those on webhooks, variables, branch rules, and rulesets,
  now tell screen readers what they act on.
- Buttons that save, update, rename, test, re-send, re-check, or create
  something in repository settings keep keyboard focus while they work and
  explain what is in progress, and Cancel and Discard say when a save is still
  finishing. A Bitbucket pipeline variable keeps showing the value you just
  saved.
- Buttons in repository settings that can't act yet now say why: there are
  no changes to save, a field needs a value or has one that won't be
  accepted, or the typed confirmation doesn't match. Closing the Dependabot
  setup dialog returns focus to its row.
- Staging a conflicted file that still has conflict markers asks first, from the
  row's **+** button, the right-click menu, **Stage all**, or the command palette,
  so markers can't reach a commit unnoticed. Files whose markers you've removed
  stage without a prompt, except files that can't be scanned (binary, very large,
  or unreadable), which always ask.

## [0.13.2] - 2026-10-02

### Fixed

- Bitbucket pull requests with more than 100 changed files now list files
  past the first 100 (up to 500, and the view says when more remain).
- Keyboard focus survives inline confirmations in repository settings: opening
  one lands on Cancel, and cancelling it returns focus to the control you came
  from.
- The conflict banner shown during a merge, rebase, cherry-pick, or revert
  stays readable in a narrow sidebar: the status text shortens to fit, with
  the full text on hover.
- Repository settings and security-findings actions stay available through a
  brief connection drop, and the sign-in check and GitHub Pages settings say
  when GitHub couldn't be reached.
- Pull-request views keep what they could load and say so: comments, commits,
  checks, and review verdicts that couldn't be fully read are marked as
  partial, and pipeline logs say when only the newest jobs were checked.
- GitLab errors show the real reason, and connection problems say so plainly.
- Merge requests from GitLab forks list their pipeline checks, with each check
  linking to its job on GitLab.
- GitLab members: the owner of a personal project is marked "Owner", and its
  Remove button explains that the owner can't be removed. The Add button and
  each member's role picker also say why they're unavailable while disabled,
  and loaded members stay listed when a refresh fails (with a Retry) or waits
  for a connection.
- GitLab and Bitbucket run details report fetch failures. Failed-job logs keep
  available output, label unavailable logs, show an error if every fetch fails,
  and count failed jobs or steps omitted at the output limit.
- Held switches in repository settings now tell keyboard and screen-reader
  users why they can't be changed (offline, saving, inherited, or waiting on
  another setting), stay reachable by Tab, and per-row switches and role
  pickers announce which row they belong to.
- Error messages that mention a hostname like gitlab-429.example.com now get
  the clear couldn't-reach message when the network is the problem.
- Projects boards, My work, Actions, Run workflow, fork comparisons, project
  fields and Jira issues now say when they're waiting for a connection and
  keep what they already loaded, offering Retry only for a refresh that
  actually failed. Reconnecting refreshes them quietly, and Jira's status,
  priority and label menus keep their options through a failed refresh.
- Controls explain why they're waiting: Refresh runs says it's already
  loading, and a project board's Group by, date and saved-view choices plus
  the reviewer, assignee, milestone, label and Jira issue-type pickers say
  when they're waiting for a connection or couldn't load, calling a list
  empty only once it has loaded.
- Account status distinguishes account names and hostnames from connection
  outages.
- Sign-in and outage states read correctly on self-hosted GitLab and GitHub
  Enterprise hosts, when a GitLab host name, port, or project URL contains 429,
  and when a Bitbucket or Jira response stalls or drops partway through.
- A pull request check's log tail stays readable through a failed refresh,
  with a short note and a Retry, and Discussions keep what's on screen while
  a reconnect refreshes them. Pressing Retry in Discussions, the pull request
  and issue lists, Actions, and the Run workflow and Create Jira issue
  dialogs keeps keyboard focus in place.
- A pull request check's log offers a Retry, with the reason it couldn't
  load, even before any text has arrived. The Actions run list now says
  when a refresh failed or you're offline, with a Retry for a failed
  refresh. The Jira assignee search says when it's waiting for a
  connection, and a stack's Dissolve action explains when you need write
  access to use it.
- Pull-request file and review-discussion lists that couldn't be fully loaded
  are now marked as partial, with a retry where one helps, and AI reviews note
  a partial commit list in their prompt.
- GitLab pipeline views now list jobs beyond the first hundred: the merge
  request checks rollup, the run details view, and failed-job logs.
- GitLab merge requests and Bitbucket pull requests now say when their CI checks
  couldn't be loaded and offer Retry (or say they will load once you're back
  online).
- GitLab merge requests and Bitbucket pull requests say when their
  conversation couldn't be loaded and offer Retry (or say it will load once
  you're back online).
- Blame, file previews, and AI reviews on pull requests with very long commit
  histories now anchor to the pull request's true head commit, so reviews read
  the latest code and a head that was already covered is never re-reviewed.
- Pressing Retry on a project board that couldn't load, or in the board's
  Edit fields dialog, keeps keyboard focus in place, and that dialog says
  when its fields are waiting for a connection.
- Opening a ruleset for editing while offline says so and loads once you're
  back; an already-open ruleset keeps the loaded version and your draft under
  a notice when a refresh fails.
- Deleting a row in repository settings now moves keyboard focus to a
  neighboring row's control, or to the section's add field or button once
  the list is empty, and a confirm button keeps focus while its action
  applies, including when it fails.
- In-progress edits in Repository settings (General, Security, Pages, and
  Sponsor) survive background refreshes and connection blips: a failed refresh
  keeps the form and your draft on screen with a note and a Retry, and a first
  load that fails can be retried in place.
- Repository settings lists keep their loaded rows on screen when a refresh
  fails (with a short note and a Retry) or waits for a connection: webhooks,
  collaborators, rulesets, secrets and variables, and the GitLab and
  Bitbucket list sections. A list opened offline says it will load once you're
  back online, and a failed load names the permission it may need.
- While you're offline, Repository settings tells you what's waiting: the
  General, Security, and Pages forms say they'll load once you're back online,
  and actions that need a connection (adding webhooks, variables, secrets,
  members, and rules) say why they're unavailable and come back on their own
  when you reconnect. The Repository settings menu item also shows while your
  access is being checked.
- Repository settings actions that write to GitHub, GitLab, or Bitbucket say
  when you're offline: saves, deletes, role changes, toggles, webhook tests
  and redeliveries, and danger-zone actions all explain themselves and come
  back the moment the connection does.
- Sign-in and outage states stay accurate for hosts whose names carry digits
  or network words, like gitlab-429 or proxy.example.com.
- A stacked pull request's Stack section now tells a failed member lookup apart
  from a stack with nothing else in it: a lookup that failed says so and offers
  Retry (or says it will load once you're back online).
- A pull request's timeline events and a workflow run's logs stay on screen
  when a refresh fails or you're offline, with a short note and a Retry when
  the refresh failed. Timeline events or logs that haven't loaded yet say
  they're waiting for a connection.

## [0.13.1] - 2026-09-30

### Changed

- The example name in the new-branch, branch-from-commit, and new-worktree
  fields follows your repository's naming convention: it uses the prefix most
  of your branches share (or none, if they're unprefixed). The new-branch
  dialog shows your branch naming rule's own example when it provides one.

### Fixed

- **Settings → About** tells you when the GitHub CLI or GitLab CLI can't reach
  its server to check your sign-in, and a Re-check that fails keeps the tool list
  already on screen.
- Accepting an AI conflict resolution keeps the file's trailing newline, and a
  proposal identical to your side says it matches.
- Bitbucket findings keep their annotation details on screen through a refresh
  that can't reach Bitbucket, and a findings check that loses its connection
  finishes quickly.
- Closed pull requests now have their own icon in an issue's **Development**
  section and on the preview card for a `#N` or `!N` reference, matching
  project boards, so you can tell them apart from open ones by shape as well
  as color. Preview cards also draw open and draft pull requests with the same
  icons the boards use.
- **Repository settings → Access** marks a personal repository's owner as
  **Owner** and explains why they can't be removed, and each collaborator's
  remove button names that person for screen readers.
- Accepting an AI conflict resolution stages the file only when it is free of
  conflict markers. A proposal that still has some is written but left
  unstaged, with the button reading **Accept**, so leftover markers can't ride
  into the commit when you continue, and you can finish the file by hand.
- File diffs stay on screen when a refresh fails or you're offline, in a pull
  request's Files tab and its commits, with a short note above the diff and a
  Retry when the refresh failed. A diff that hasn't loaded yet says it's
  waiting for a connection.
- Keyboard shortcuts, including Escape to close a screen, keep working while
  focus is on a disabled button that explains why it's disabled.
- Discarding a file that also has staged changes now confirms exactly what
  happens: the file returns to its staged version, and the staged changes are
  kept.
- In the create pull request dialog, the note naming AI-suggested labels the
  repository doesn't have always describes the repository you're creating the
  pull request in, including after switching between your fork and its parent.
- Bitbucket and GitLab security findings you already loaded stay on screen
  when a refresh can't reach the server, with a note saying so. An interrupted
  GitLab findings check ends after one timed-out report download, so the note
  appears sooner.
- The security finding you have open stays readable when **Load more** fails
  in the Findings list, with a note and a Retry above it.
- When GitLab or Bitbucket can't be reached (a dropped network, a VPN or proxy
  problem, or a server outage), your sign-in stays as it was with no prompt to
  reconnect, and GitDesktop tells you it couldn't reach the host.
- Jira issue suggestions in the create pull request dialog always belong to the
  repository you're working in.
- Reopening a create pull request dialog suggests linked issues for the branch
  you're opening it for, so a new pull request starts with only its own issue
  references.
- In the create pull request dialog, your fork and its parent each keep their
  own linked-issue suggestions and picks, so switching shows that repository's
  issues and switching back restores yours.
- Unlinking an issue in the create and edit pull request dialogs keeps your
  place: focus stays on the remaining linked issues, or lands on **Link issue**
  when the last one is removed, so keyboard and screen reader users can carry
  on without hunting for where they were. The issue picker is also announced
  by name.
- **Mark resolved** in the conflict editor asks before staging a file that still
  has conflict markers, giving you the chance to clean them up first. Files
  whose markers the editor can't split into regions offer **Mark resolved** too,
  so you can finish them by hand and stage them from the same place.
- When GitHub, GitLab, Bitbucket or Jira can't be reached, error messages say
  so in one plain line and point you to your network connection, with the
  full technical text still under **Details**.
- A pull request says "No activity yet." only once its review comments and
  timeline have loaded.
- While you're offline, the pull request, issue, Jira, discussion and security
  findings lists, and a pull request's review comments, keep what's already
  loaded and say they're waiting for a connection, picking up again on their
  own once you're back. Review comments that can't refresh stay on screen with
  a Retry, and one Retry on the pull request list brings back its rows along
  with their CI, merge and review status chips.
- Opening a repository, staging, committing, stashing, branch operations, and
  edits to local pull requests, local issues, and settings complete immediately
  while you're offline, with no wait for a connection.
- The moment your connection drops, lists and details whose last refresh
  failed switch to saying you're offline and pick up again on their own once
  you're back. The pull request list's review grouping and an item's projects
  and project fields also say when they're waiting for a connection, the
  security findings explanation cards say you're offline over their last
  loaded results, and when a notice's Retry goes away, keyboard focus stays
  beside it.
- Pull request and issue details and security findings keep what's already
  loaded when a refresh fails or you're offline, and a **Load more** that
  fails keeps the rows you already had. A short note says what happened, with
  a Retry when a refresh or **Load more** failed, and anything that hasn't
  loaded yet tells you it's waiting for a connection.
- Pull requests, issues, linked Jira issues and discussions you already loaded
  stay on screen when a refresh can't reach the server, with a note saying so
  and a Retry beside it. A discussion list that can't load says so and offers
  a Retry, and project boards show one line with a single Retry when several
  reads fail for the same reason.
- When GitHub can't be reached (a VPN or proxy problem, a DNS failure, or a
  GitHub outage), your sign-in stays as it was with no prompt to reconnect,
  project boards you already loaded stay on screen, and GitDesktop quietly
  checks again later.
- Inviting a collaborator from **Repository settings → Access** on a personal
  repository sends a **Write** invitation, the access GitHub grants collaborators
  there. Organization repositories keep the full choice of roles.
- The CI status icons on pull request and merge request rows stay in place when
  a refresh can't reach GitHub, GitLab or Bitbucket, and update again once the
  connection is back.
- When you create a pull request in a repository that has labels, the AI draft
  includes a label choice, with "none" as a clear answer of its own. If a model
  reached through an API key leaves the choice out, a quick follow-up request
  picks from your repository's labels. Issue links the draft proposes are picked
  up even when the model formats them in bold or code, or ends them with a period.
- AI label suggestions in the create pull request dialog always match the
  repository the pull request is created in, including after switching between
  your fork and its parent. A suggested label you remove stays removed, and the
  pull request gets exactly the labels shown in the dialog.
- The **Project fields** editor tells you when changes for a board you can no
  longer edit weren't saved, so you know which of your edits landed.
- While a worktree is being promoted to your main workspace, pulls, merges,
  rebases, resets, reverts, cherry-picks, history edits, undo, and branch
  renames and deletes ask you to try again once it finishes, so the promote
  always lands on the branch you chose.
- When your connection comes back, the sign-in status in Settings → About and
  the parent repository's base branches in the create pull request dialog
  refresh on their own.
- **Reset to _origin/…_** keeps your untracked work safe: when files or folders
  (other than ignored ones) sit where the upstream version has files, the reset
  stops and names them so you can move them aside first.
- Agent session branches now start without an upstream, so a kept session
  stays safe from Git's merged-branch cleanup and is still there to resume.
- A GitHub or GitLab session that needs attention in **Settings → Accounts**
  explains why in the host's own words, so it's clear when reconnecting will
  fix it.
- A Bitbucket pull request's tasks and a commit's comments stay on screen when
  a refresh fails, with a Retry, and say when they're waiting for a
  connection.

## [0.13.0] - 2026-09-27

### Added

- **Automation history and on-demand runs.** A new **Automation history** view
  (activity bell footer, or the repository menu) records what each automation
  did and why: reviews posted, heads skipped as already covered, branch
  conditions that didn't match, heads handed off to another review run, and
  runs the app closed on. Saved commit reviews open straight from their
  Automation history row. **Run automations on this pull request** (command
  palette) runs the configured reviews on demand for the open PR, confirming
  the modes and the posted comment before it spends a model call.
- **The Findings tab reads Bitbucket Code Insights.** On a Bitbucket repo the tab
  now lists the reports published against your branch's tip commit (falling back to
  the default branch, and saying so), a section per report with what it covers, its
  reporter, its result (Passed, Failed, Pending, or Unspecified when the tool posted
  none), its metrics, and its description. The report's annotations are the rows,
  worst severity first, each with what it reports and the file and line it points
  at; select one for its full text, and where the scanner attached a link, open the
  advisory or rule page it points to. Anything already writing Code Insights from
  your pipeline shows up here with no extra setup, and a commit with nothing
  published says so instead of reading clean.
- **Directory tree in the Changes panel.** See your files as a compacted
  directory tree: folders collapse, single-child chains merge into one row, and
  the flat list stays one toggle away, in the panel's filter row or the command
  palette. Multi-select, keyboard navigation, and the Staged / Changes split are
  available in both views, and collapsing a folder drops its hidden files from a
  multi-selection.
- **Refresh the issue list on demand.** A refresh button sits on the Issues toolbar
  beside the search box, and *Refresh issues* in the command palette does the same: one
  press re-reads the forge list you're looking at, your local issues, and a linked Jira
  project's list.
- **My work spans all three forges.** The cross-repo inbox now gathers your **GitLab**
  merge requests and issues from every host you're signed in to, and your **Bitbucket**
  pull requests from your recent repositories, alongside your GitHub work. Each row
  carries the mark of the forge it came from, each forge loads on its own, and the ones
  you haven't connected stay out of the list.
- **Per-source notification controls.** Every kind of event carries its own pair
  of checkboxes: a row in the activity inbox, a desktop ping, both, or neither.
  Agent sessions, plans, and research join the list, CI checks choose whether
  they watch just your pull requests or every open one, and **Notify on** narrows
  the CI sources to successes and failures, failures only, or successes only,
  and gives automation results a choice of everything or failures only.
  **Customize…** (or the repository **⋮** menu's **Notifications…**) sets any of
  it per repository, down to muting a whole repo in one click — and when the
  repository can't be identified, the dialog offers **Retry** so your choices
  always land on the right one.
- **A new pull request holds its place in the list while it's being created.** The moment
  you submit the Create dialog, a pending entry appears at the top of the list the PR is
  headed for, carrying its title, its branches and its draft state. The number joins it as
  the PR opens, and the entry keeps the place through list refreshes and filtered views
  until the real row arrives and takes over. From the moment the number appears the entry
  is a real row: click it, or reach it with the arrow keys, and the pull request opens.
- **Re-run one CI job.** Failed rows in the pull request's checks rollup and in
  the Actions run view carry their own re-run, offered on GitHub once the
  job's run has finished and on GitLab as soon as the job fails. GitHub
  restarts the job plus any jobs that depend on it; GitLab retries just that
  one. One flaky job costs one click, not a batch.
- **Re-run failed CI from a pull request.** One click on the checks rollup retries
  the failed jobs (**Re-run failed jobs** on GitHub) or the pipeline's failed and
  canceled jobs (**Retry pipeline** on GitLab), with no trip to the Actions tab.
  The command palette carries it too, as **Re-run failed jobs / Retry pipeline**.
- **Hear about a pull request that failed to open.** Every failed create now leaves
  a record, including one that dies in the background after you've moved on, say
  minutes into a long push: the activity inbox names the branch and the reason, and
  clicking the row takes you to that repository's pull requests. A desktop
  notification reaches you when the window is in the background. The new
  **Creating a pull request fails** row in Settings → Notifications tunes both
  channels, and per-repository settings and mutes apply to it like any other source.
- **Filter pull requests and issues across the whole repository.** One click scopes
  the list to **All**, **Mine**, or (on pull requests) **Needs review**, and the funnel
  behind it asks GitHub or GitLab server-side for what's assigned to you, awaiting your
  review, or matching an author or label. On GitHub the filter also covers your teams'
  review requests, and **Needs review** splits the open list into **Not reviewed yet**,
  **Updated since my review**, and **Reviewed**, so a review pass knows where to start.
  Every scope is in the command palette, and the scope you pick is remembered per
  repository. While the saved scope is still loading, the controls wait with
  "Loading saved filters", and a change that can't be saved names the filters the
  list falls back to.
- **Refresh the pull request list on demand.** A refresh button sits on the Pulls toolbar
  beside the search box, and *Refresh pull requests* in the command palette does the same:
  it re-reads the list you're looking at along with its checks, conflict chips,
  review-state grouping and your local pull requests. While a new pull request is still
  holding its place, the list also chases the forge on its own, so the real row usually
  arrives without a press.
- **Set an issue or pull request's GitHub Projects fields without leaving it.** The
  **Project fields** row is now a trigger: it opens one popup holding every field you can
  set on every board the item is on (**Status**, **Priority**, **Iteration**, plus date,
  text, number, and multi-select fields), filled in or not, and any that already holds a
  value carries a **Clear** to empty it again. Like the Projects and Labels pickers, it
  drafts your edits and writes them when it closes, one write per board. It works on
  closed and merged pull requests too, so a card can still move to *Done* after the
  merge. **Edit project fields…** in the command palette opens it without the mouse.
  Your organization's issue fields are there too, and anywhere a board lets you edit a
  field (its table cells, the bulk fields editor, a move between columns, the roadmap's
  date keys) they set the value on the issue itself, so every board showing that field
  agrees. GitHub only; a board's own fields use the same `project` sign-in scope the
  Projects picker already needs.
- **See where an issue or pull request stands on its GitHub Projects boards.** Under
  the Projects chips, one line per board reads out that board's set fields: **Status**,
  **Priority**, **Iteration** with the dates it covers, plus date, text, number, and
  multi-select fields, each named beside its value. A board is named on its own line
  once the item sits on more than one. GitHub only, and it uses the same `project` (or
  `read:project`) sign-in scope the Projects picker already needs.
- **Manage projects and saved views from the board.** Start a new GitHub
  Project (linked to the repository whenever the repository can be read),
  edit its title and description, close, reopen or delete it, and add,
  rename, duplicate or delete saved views, pick the fields a view shows, and
  save a layout you switched to back onto the view. Closed projects sit in
  their own group of the project picker and stay fully workable.
- **Project status updates.** See a GitHub Project's health at a glance and post
  updates without leaving the app. Once a project has a status update, a strip above
  its board shows the latest one: its status (**On track**, **At risk**, **Off
  track**, **Complete** or **Inactive**), the first line of its note, the target date
  and how long ago it was posted. Press the strip to fold out the history, newest
  first, with each update's author, dates and Markdown note. **Add item → Post status
  update…** (or the command palette) posts a new one: pick a status, then add a note
  and start and target dates if you like. The updates you wrote can be edited or
  deleted from their own menu.
- **See a GitHub Project as a board, without leaving the app.** The new **Projects** tab
  (More ▾, or the command palette) draws any board this repository or its owner has
  as a live kanban: pick which of the board's **single-select or iteration** fields makes
  the columns (**Status** to start with), and anything that field doesn't cover collects
  in a column of its own so nothing is hidden. Group by an iteration field and the board
  is a sprint board: a column per iteration the field defines, plus any finished one that
  still holds a card. Cards carry their state, number, owning repository (when a board
  spans several) and assignees; **draft** items open their notes in place, dated with
  when the note was written and when it last changed; issues and pull requests from
  this repository open on their own tab (cards from elsewhere open on GitHub), and
  the whole board answers to the arrow keys. **Space** on an issue or pull request card,
  or **Show details** from its menu, peeks at its title, what it is, and when it was
  opened, joined the board and last changed, without leaving the columns. Large boards
  page in with **Load more**. **Add item** fills the board from the toolbar: search this
  repository's issues and pull requests and add several in a row, or write a **draft** —
  a Markdown note that lives on the board until it earns an issue (**Ctrl/Cmd+Enter**
  creates it). Either way the card is there as the write lands, drawn from GitHub's own
  answer to it. Right-click a card (Shift+F10 on Windows and Linux) to **move it to
  another column**: the board re-draws where it lands and your keyboard place goes with
  it while the write reaches GitHub behind you. **Order a column from the keyboard**,
  too: **Alt/Option+↑ / ↓** move the card you're on one place, **Alt/Option+Home / End**
  send it to the column's top or bottom, and the card's menu and the command palette
  carry the same four. That's the **project's own order**, the one GitHub shows
  everyone, and holding the keys down is fine: the board keeps up and writes where the
  card finally lands. The same menu **edits a draft** (its title, its Markdown notes
  and its assignees, saved with **Ctrl/Cmd+Enter**), **converts a draft into a real
  issue**, **archives** a card, and **removes** one from the project, the last three
  confirming first. **Archived cards are one switch away**: turn on **Show archived
  cards** under **View options** and they're back in their columns, marked **Archived**
  and drawn quietly, with **Restore card** on each one putting it straight back on the
  board. (The command palette carries the switch as **Show or hide archived cards**.)
  **Take several cards at once**: **Ctrl/Cmd+click** picks cards out individually,
  **Shift+click** (or **Shift** with the arrow keys) takes a range down a column, and
  from two cards up a bar above the board **moves**, **archives**, **restores**,
  **removes** or **sets the fields of** the cards each verb can reach. **Edit fields
  of N cards…** lists the board's own fields with every row on **Leave as is**: draft
  only the ones you mean, set or clear them, and one **Apply** writes exactly those to
  every eligible card, with each row reporting what the selection holds today: the
  value where the cards agree, **(mixed)** where they don't. Every count on the bar
  shows exactly what that verb will reach (archived cards sit out a field edit, for
  instance), and the prompts say where the cards go, drafts included. When some
  cards refuse a change, the toast leads with the reason and **Details** lists
  each refused card by title with GitHub's full answer.
  The card menu speaks for the selection too, the palette carries Edit fields,
  Archive, Restore, Remove and Clear, and **Esc** drops the whole thing. Cards that
  leave the board leave the selection with them.
  Creating an issue can put it on its boards in the same step: the **New issue** dialog
  gained a **Projects** picker. The board's **saved views** come along as lenses: pick
  one under **View options** and GitHub filters the read for you, its sort orders the
  cards in each column (by **Title**, or by a text, number, date, single-select or
  iteration field), its visible fields show as chips on the cards, and its grouping
  seeds **Group by** while you stay free to regroup. **Clear view** (or **Clear
  project view** in the command palette) brings the whole item set back in the board's
  own order with the chips off, leaving the grouping wherever you last put it. Picking
  a view and regrouping never change what GitHub has saved.
  GitHub only; reading a board needs the same `project` or `read:project` sign-in scope
  the Projects picker already asks for, and every write here needs the `project` scope
  plus write access to the board.
- **Roadmap views open as timelines.** A GitHub Project view saved as a roadmap now opens
  as one in the **Projects** tab: each item is a bar from its start date to its target
  along a **Month**, **Quarter** or **Year** scale, with a line for today, the current
  iteration shaded and named, and milestone due dates marked. **View options** picks the
  date or iteration fields that place the items (the view's own date fields come
  pre-picked) and the zoom, and **Today** brings the present back into view. On the
  timeline, **Alt/Option+← / →** shifts the item you're on by a day (or by an
  iteration), and **Alt/Option+Shift+← / →** moves its target date alone; the bar moves as
  you press and holding the keys keeps saving as it goes. Rows keep the table's sections,
  selection, menu and bulk bar.
- **Table views open as tables.** A GitHub Project view saved as a table now opens as
  one in the **Projects** tab: a row per item and the view's visible fields as columns,
  **Title** first and the rest in the view's saved order, with assignees, labels,
  milestone, repository, reviewers and linked pull requests among them (a **+N** marks a
  list GitHub sent only part of). The header row and the **Title** column stay in place
  while you scroll, the rows follow the view's sort with each sorted column marked in
  its header, and a view that groups its rows shows them as sections you can fold away.
  Edit a board field (text, number, date, single- or multi-select, iteration) right in
  its cell: click it or press **Enter**, and **Esc** backs out without saving. A cell
  that won't save says why, with **Details** or **Copy** for GitHub's full answer. The
  arrow keys move cell by cell and **Page Up / Page Down** a screen at a time, rows take
  the same selection, menu and bulk bar as cards on the board, and in a table that
  neither sorts nor groups its rows, **Alt/Option+↑ / ↓** move the row you're on
  through the project order. The **Project fields** line on an issue or pull request
  reads those same fields too.
- **Jump to either end of a long thread in one click.** Pull request, issue, and
  discussion conversations gain scroll-aware arrow buttons by the scrollbar that take you
  to the top or the newest activity at the bottom, and *Jump to the top of the thread* /
  *Jump to the bottom of the thread* in the command palette do the same.

### Changed

- Branch context-menu actions that wait on a running branch operation say
  **(operation in progress)** on their label, so the reason sits with the
  action.
- Icon-only copy buttons for webhook URLs and payloads, `gh` commands and
  window coordinates now show the app's focus ring when you tab to them,
  and every icon-only copy button names what it copies in both its
  tooltip and its screen-reader label.
- Partly finished work keeps the full error one click away. When an issue or
  pull request is created but a follow-up step fails (such as linking it to a
  project or parent issue, carrying over comments, or posting reviewer notes),
  and when removing a worktree can't archive its branch or a promote stops
  after the folder is gone, the toast offers **Details** or **Copy** for the
  underlying error, and so does a failure to start or re-run an automation. A
  new issue that misses both its project and its parent link shows each reason
  under its own heading. When the toast can also open what was created, its
  button names the site (**View on GitHub**, **View on GitLab**, **View in
  Jira**) and **Details** carries the same link, so reading the error never
  costs you the way there. Pushes, pulls, and other remote operations refused
  because no usable SSH key was offered now explain what to set up: add or load
  a key with access to that remote.
- CWE, CVE and GHSA identifiers in the Findings detail open their advisory
  pages: CWE entries on MITRE, CVEs on NVD, and GHSA ids in the GitHub
  Advisory Database, or on the repository advisory's own page when it has one.
  They look and work like the identifier chips on GitLab findings. Hovering an
  identifier or pipeline link in any GitHub or GitLab finding's detail shows
  the address it opens.
- A new issue appears at the top of the issue list the moment the create dialog
  closes (with a server-side filter active it arrives on the next refresh),
  ready to open, link or select.
- The pull request and issue list toolbars now use the sidebar's width evenly: the state
  filters sit on the first row with **New** and the filter funnel, and the **All | Mine**
  scopes (with the fork lens, where there is one) on the second.
- **Tasks belong to the repository you create them in.** The task editor's
  **Available in** choice keeps a task to **This repository** or offers it in
  **All repositories**, so a repo's own release script stays with that repo
  while a general one follows you everywhere (tasks you saved earlier stay
  available everywhere). Tasks from your other repositories stay listed under
  **Other repositories**, ready to edit or delete. Choosing a script file for
  an **All repositories** task saves its full path, so it runs the same file
  wherever you open it. A run pointed at a script in the repo names the exact
  file it resolved, and its first run in each repository confirms.
- **Projects on every pull request, and in the command palette.** The **Projects** picker
  now rides closed and merged pull requests as well as open ones, so a finished pull
  request can still join or leave a board. **Edit projects…** opens the picker from the
  palette on issues and pull requests alike, and the **assignees**, **labels**, and
  **reviewers** pickers walk their rows with the arrow keys and cycle them with Tab, so
  you can work the whole list one-handed. The Projects picker also says when an item sits
  on more boards than GitHub handed back.
- **Split-view line staging takes both sides in one drag.** Dragging the line
  numbers in the split diff now picks up the removed and the added lines of every
  change it crosses, so a whole modification stages in one gesture. Hold **Shift**
  while dragging, in either view, to take just one side of a change, and the
  highlight tints exactly the lines the selection holds.
- **Untracked files show their line count right away.** A new file's row in the
  Changes list carries its `+added` count the moment it appears, with no staging
  first — every line counts as an addition, and binary files read `bin`.

### Fixed

- The Actions panel's run count for a single branch reads "1,000+" once
  the total passes the 1,000 runs GitHub lets a branch-filtered view load.
- The force-push warning and your branch rules apply to an amend started the
  moment a repository opens, so a protected branch is guarded from the first
  click. Dismissing the warning with **Don't show this again** takes effect only
  when the amend actually goes ahead.
- Automations load and save while you're offline: the configuration lives on
  your machine, so the Automations settings stay fully editable with no
  connection.
- Background PR sync checks each GitHub host's session, each GitLab instance's
  sign-in, and your Bitbucket account once per minute rather than once per
  repository, and keeps syncing repositories on every signed-in host even when
  an account on another host needs attention. Repositories whose remote uses an
  SSH host alias, such as `github.com-work`, are still checked one by one.
- Status badges that carry more to say (why a session expired, when a rate
  limit lifts, why a worktree is locked, and similar) open their details
  with a click, a tap, or the keyboard, and screen readers read them out.
  Failed runs in the activity dock expand to their full error the same way.
- Bitbucket errors from reads now name the read access to add
  (repository, account, or pipeline) when your API token is missing a
  required scope.
- Generated branch names follow your repository's own prefix convention: the
  suggestion weighs the prefixes across every branch you have and picks the one
  that fits the change — including a bare name, where bare names are what your
  repository uses.
- The **Compare** tab's branch picker, the base-branch picker, and the pull
  request branch pickers name the **main workspace** when that's where a branch
  is checked out, matching the branch dropdown's own wording.
- Hand-edited branch rules heal on load: unknown entries in a protection's
  allowed merge methods are dropped from the working view (both the personal
  store and a committed `.gitdesktop/branch-rules.json`), so the merge-method
  checkboxes always show exactly what is enforced.
- Checking out a branch, commit, pull request, or tag while a worktree promotion
  is finishing now asks you to try again once it's done, keeping the
  promotion's own checkout intact.
- Finishing a create after you switch repositories leaves the repository you
  moved to as you left it: your selection, your open tab and any draft you have
  on screen stay put. The completion toast names the repository the new local
  pull request, issue, Jira issue, release or published repository belongs to.
- Creating a pull request, branch, tag, release, discussion, comment, webhook
  or pipeline variable, or saving repository settings, refreshes the right
  lists and details even if you switch repositories while it finishes: the
  updates land in the repository the work started in, not the one you moved to.
  A new issue's link to its parent is made in that repository as well.
- Signing in to GitHub from the app opens your browser for you and keeps the
  verification link on screen with a one-click copy, so you can finish in
  whichever browser you like. When `glab` can't open a browser itself, the
  GitLab sign-in shows its link the same way.
- Focus rings draw complete on every control in a scrolling dialog body, so
  tabbing through a long form (Create pull request, Create issue, Repository
  settings, Keyboard shortcuts and the rest) always shows the full outline of
  where you are.
- Failures name the actual reason: the upstream-fetch note in **Create pull
  request**, the error under a review that couldn't be submitted, the detail on
  a worktree promote that stopped partway, and the MCP launcher notice in
  Settings all say what went wrong.
- Failures say why at a glance: error toasts lead with Git's reason for a
  rejected push (for example `! [rejected] main -> main (non-fast-forward)`),
  and a failed AI review's notification gives its reason in one line. Details
  and the review panel still show the full output, and so does the notification
  itself: its arrow button (or the right arrow key on the row) unfolds the
  whole text beneath it, with **Open in Details** when it runs long.
- Failed pulls, fetches, and multi-ref pushes lead with Git's reason, such as
  `Not possible to fast-forward, aborting.` or the ref Git rejected, with the
  full output still in Details. Publishing a local pull request or issue and
  linking a new issue also report a failure in one line.
- CWE chips in a Dependabot alert's detail keep each identifier on one line
  at any pane width, and a long weakness name wraps inside its chip.
- Errors from GitLab, Bitbucket, and Jira reads lead with a plain-language
  summary, and GitHub's merge branch-cleanup notice takes the same shape; open
  Details to see the original technical message.
- A repository's GitHub features follow the sign-in on its own host, so an
  account on another GitHub host needing attention no longer hides them.
- A GitHub API rate limit now says so, with the time access resumes when GitHub
  reports it. Hosted panels show the rate-limit notice too, and load on their
  own once a later check finds the limit cleared. Settings → Accounts marks
  the affected account as rate limited.
- Self-managed GitLab reads follow the repository's instance or your glab
  default instance. Saved credentials take priority over environment tokens for
  another instance, while setups authenticated only by an environment token
  continue to work. Reconnecting to an instance signs in with that instance's
  own credentials, even when an environment token for another one is set.
- GitLab recognizes your own merge requests, keeps notifications focused on
  others' work, and catches up on reviews when you open a merge request.
- Text renders character for character everywhere in the app: `--flag`,
  `->`, `!=` and `::` show as the characters you typed, in inputs, labels and
  diffs alike.
- Clicking a notification now opens its target in a live checkout of the
  repository — when the original worktree is gone, another copy is used, and with
  none available the app says so instead of navigating. Pull-request
  notifications also land on the list tab that contains the PR, so a merged one
  arrives selected on Closed. A repository whose folder is gone from disk now
  says exactly that, with a way back to your repositories.
- The Changes view and diffs, commit history, branches and comparisons,
  stashes, the local insight charts, local pull requests and issues, and
  your settings load and refresh with no network connection.
- While a GitHub or GitLab API rate limit is in effect, the command palette's
  **Reconnect forge session** steps aside, since a fresh sign-in draws on the
  same quota; it returns once GitDesktop sees the limit clear.
- A pull request's checks panel, its icon in the pull request list, and the
  checks notification now count a workflow that re-ran after a label, title,
  or description edit by its latest run, so a passing pull request reads as
  passing and a fixing re-run reports that checks passed.
- Re-running, cancelling, approving or starting a workflow run refreshes the
  check badges on the pull request list and the checks on the pull request
  itself, so every surface showing that run agrees.
- Creating a pull request checks the branch for an open one first and, when it
  finds one, offers the link instead of opening a duplicate.
- Opening a pull request stays anchored to the repository you started it in:
  switch repositories while the create is still running and the fork/upstream
  view, the selected pull request and any dialog open where you are now are
  left as they are, the create dialog there opens on a fresh draft of its own,
  and the completion toast names the repository it belongs to.
- Opening a pull request from a branch chip, a project board card, an issue's
  development links or a timeline reference lands on the list tab that shows
  that pull request, with its row scrolled into view. Stepping through a
  stack, with the stack shortcuts or its member chips, does the same for each
  pull request you visit.
- The pull request timeline now shows assignments, milestones,
  cross-references, linked issues, and lock events, matching what the issue
  timeline already shows.
- When a GitHub or GitLab publish stops after the repository was created,
  the error headline now says so, letting you recover before retrying. If
  a GitHub create-and-push fails or a GitLab create times out, the error
  details suggest checking for a partial publish.
- Repository-scoped MCP servers and per-repository automation rules find
  their repository on their own: if the repository's identity can't be read
  as it opens, the lookup retries, so a scoped server matches and saved
  automation rules apply without a restart. A folder replaced by a different
  repository mid-session is recognized as the new one, so per-repository
  data keeps landing where it belongs.
- Per-repository data stays attached to the right repository even when Git is
  temporarily unavailable or slow to answer.
- The fork/upstream view you pick for the pull-request and issue lists is
  remembered for your next session, and a choice that can't be written to disk
  says so on the spot.
- Your app data recovers on its own: if a file can't be read, the next access
  retries, so your settings, saved records, and history come back without a
  restart.
- The Clone button in Explore and Create issue in the Jira dialog stay
  reachable by keyboard while they're held, and announce what's missing (a
  local path, an issue type) to screen readers as well as on hover.
- A terminal session or task run that can't start names the reason in the
  terminal (a missing script file, an interpreter that isn't installed), and a
  task that fails to save, delete, or enable toasts a readable summary with
  **Details** / **Copy** for the full text.
- A webhook you're editing always belongs to the repository you opened it in.
  Switching repositories with **Repository settings** open brings that
  repository's own settings forward across every section, on GitHub, GitLab
  and Bitbucket alike.

## [0.12.2] - 2026-09-10

### Changed

- The markdown Raw / Preview toggle now covers a file's history, branch compare, and pull request files whose commits are available locally (for example after checking out the PR). File History and branch compare also gain whole-file syntax highlighting, and File History gains image comparisons.
- In the unified diff view, dragging across the line numbers now selects every
  changed line the drag crosses — added and removed lines land in one
  selection, ready to stage, unstage, or discard together.

### Fixed

- Settings → About opens reliably, reporting your system details and the
  status of every command-line tool GitDesktop uses.
- Branch compare's image diffs now show the old side as of the branches' fork point, matching what the text diff compares against.
- Whole-file syntax highlighting now waits for the selected commit's or stash's diff to load instead of briefly pairing with the previous selection's.

## [0.12.1] - 2026-09-09

### Changed

- An AI draft you start in a create dialog keeps running after you close the
  dialog: reopen it and the whole draft is waiting, or press **View** on the
  toast that announces it. Repository-settings description generations survive
  closing settings the same way, and Enter submits a dialog exactly when its
  submit button would.
- Cleaning up many branches at once is faster.
- File and directory paths now truncate in the middle: the filename and its
  leading context stay visible when space runs short, across the Changes list,
  diff headers, worktree rows, and dozens of other path displays.
- The sidebar collapse control stays in the tab row when expanded and sits at the top
  of the icon rail, above the tab icons, when collapsed.
- When bringing uncommitted changes to another branch isn't possible, the stash
  offer that follows now leads with **Stash and switch** and comes with **Reapply
  after switching** already ticked for that switch (unless you unticked it
  yourself), so your changes still land on the new branch. Your saved preference
  stays as you set it.
- Opening a linked worktree keeps the repository's name in the header, with the
  worktree named beneath it, so you can always see which repository you're in — and
  the repo switcher highlights the main workspace's entry while you're in one of its
  worktrees.

### Fixed

- Posting an AI review now warns when the text carries `#N`-style references
  that will link and notify other threads, and asks before publishing. Automated
  runs, where there's no one to ask, post those references as plain text where
  the format allows and name in the comment any that stay live.
- The diffs AI features read, and the file lists agent tools see, now match ignore rules against names exactly as git records them, so files with unusual names follow your rules instead of being hidden outright.
- Amending a pushed commit now waits for branch protection rules to finish
  loading before offering the force-push, and re-checks them when you confirm
  it.
- Every finished automated review lands in Notifications with a click-through:
  a pull request review opens its PR, a commit review opens the review text.
- Automated reviews of a remote pull request cover the PR's real changes even
  when the local copies of its branches are behind the remote.
- Committing, cleaning up branches, and editing branch rules keep working while
  you're offline — branch rules load from disk without waiting for a connection.
- Automated commit reviews are kept between sessions, so the review text
  (including partial output from a run that hit its timeout) is still there
  after a restart and reopens from its notification.
- The Projects picker, the discussions category filter and New-discussion
  button, issue close and more-actions menus, pull-request merge and review
  controls, the branch-update options caret, the branch switcher, and the
  clone dialog's Clone button now explain why they're unavailable to keyboard
  and screen-reader users too: the disabled control stays focusable,
  announces its reason, and shows it on hover. A held pull-request merge and
  the discussions controls now name what's actually holding them.
- Errors from GitHub reads now lead with what couldn't be loaded in plain language; the technical detail sits one click away under Details.
- File paths in a session transcript stay clickable for the life of the message,
  and middle-clicking one opens it in your editor just like a left click.
- Promotion branches (from **Branch rules**) keep their direction of travel:
  **Update from the default branch** is withheld on them, menu items and shortcut
  alike, with the reason on the label. Updating one from its own upstream still works.
- Push failures explain themselves on GitLab and Bitbucket too: a push to an
  archived GitLab project reads as such, and a Bitbucket remote with no
  password stored reads the same as a missing credential anywhere else.
- **View on GitHub / GitLab / Bitbucket** and its shortcut are ready as a repository
  opens, using the host GitDesktop already knows for it.
- **View on GitHub / GitLab** works without a signed-in CLI. It now resolves the
  repository's web address straight from the remote, the same way **View on
  Bitbucket** always has — including GitLab's self-managed instances and
  subgroups, and SSH remotes on either host.
- Long lists stay cleanly laid out while you filter them — the clone and Explore
  repository browsers, **Repository files**, and **Code TODOs** keep every row at its
  own height as results narrow, and switching provider or file tabs brings that list
  back in at the top.
- The **Delete worktree** dialog says when the worktree's branch is already archived, and
  the completion message matches the removal exactly.

## [0.12.0] - 2026-09-07

### Added

- **Markdown preview on diffs.** Markdown and MDX diffs add a **Raw / Preview**
  toggle: Preview renders the file's new version as formatted prose (headings,
  tables, highlighted code fences), so a docs change reads the way it will ship.
  Deleted files preview their last version, a leading frontmatter block stays
  out of the render, and it works on the working tree, commit details, stashes,
  and an agent session's worktree changes (with *Toggle Markdown preview* in
  the command palette).
- **My work.** A cross-repo inbox of your open GitHub pull requests and issues:
  anything you authored, were assigned, were mentioned in, or commented on, plus
  anything awaiting your review. Newest first, so what's waiting on you is one
  screen away instead of one repository at a time. Filter to pull requests or
  issues, or type to narrow by title, repository, or number.
  Press Enter on a row and an item from a repository you've added to GitDesktop
  usually opens in the app; the ↗ marks the rows that will open on GitHub
  instead. A pull request usually lands in the worktree its head branch is
  checked out in, so you arrive in the checkout the work lives in, and
  *Open in main workspace* on the row's right-click menu skips that. Reach it
  with `Ctrl`/`⌘`+`Shift`+`M`, from the welcome screen, or from the command
  palette (*My work*).
- A pull request where you have an unfinished review now says so up front: a
  notice at the top of the pull request offers **Finish on GitHub** and
  **Discard on GitHub** actions, so a started review is never stranded.
- **Review effort** (Settings → AI): pick how hard an agent-CLI reviewer
  thinks, from a lighter, quicker pass to deepest reasoning — for reviews and
  security audits alike, on Claude Code, GitHub Copilot, and opencode. Default
  keeps each CLI's own setting.

### Changed

- Repo-aware AI reviews now reuse a single review workspace per repository, shared
  by all its worktrees, so "Preparing review workspace…" is near-instant on every
  review after the first. A workspace left untouched for a week is reclaimed on
  startup.
- **Open a branch's folder in one click.** Selecting a branch that's checked
  out in another folder now opens that folder straight away, and the
  branch's context menu carries the worktree actions: open, copy path,
  rename, lock, promote to the main workspace, and delete. **Worktrees…** in
  the branch dropdown opens the full manager, and every unavailable action row
  in the dropdown itself now says why.
- Discard all runs as one atomic operation: another GitDesktop action
  attempted mid-discard is refused with a labeled busy notice, and the
  discard finishes on the snapshot it started from.
- When your GitHub sign-in's scopes can't write discussions, the list, the
  New discussion dialog, and the thread now offer an in-app reconnect (or a
  copyable refresh command) before a write fails.
- Registering an MCP server checks its URL against your AI allowed hosts on
  all three routes (add/edit dialog, import, registry browser), with a
  one-click **Allow host** close at hand. Servers already in your registry
  keep working unchanged.

### Fixed

- Branch, staging, stash, sync, conflict, repository-file, commit-box,
  pull-request, issue, discussion, tag, and history actions now finish
  reliably even when you switch tabs or close their dialog mid-operation:
  toasts and results still arrive, confirm dialogs close, selections and
  drafts clear or restore, recovery prompts still surface, the view
  moves on even if the write settles while you’re elsewhere, and a failed
  write rolls back and reports.
- Agent CLI detection and the container-engine fallback probe less: an absent
  CLI is remembered briefly, and when the preferred engine is stopped, turns
  land directly on the running one.
- Long values in the app's dropdown pickers, branch names in the pull-request
  base and merge pickers most of all, now truncate with an ellipsis and show
  the full value on hover (the options list still widens to fit long entries
  before trimming the rest).
- Deleting local branches (singly or through bulk clean-up) and committing now
  wait for branch protection rules to load first, so protection applies from the
  moment a repository opens.
- **Explore repositories** reads cleanly with a screen reader: the search box
  references the results list only while that list is on screen, and Tab moves
  past the results rather than stepping through them.
- Screen readers now announce the "Linked issues", "Release notes", "Target",
  and "Script" captions across the pull-request, release, and task surfaces:
  each names the group of controls it sits above.
- GitHub API calls aimed at the open repository refuse a slug
  that isn't plain `owner/repo`, so a crafted remote URL can't
  retarget them at a different repository.
- Image diffs type each side's preview from the file's actual bytes; a file
  that can't be decoded safely (oversized, or an image whose header can't be
  read) gets a "Too large to preview" pane.
- Repository-relative links now open on GitHub, GitLab, or Bitbucket from any
  forge-connected body, including descriptions, comments, review threads,
  discussions, and release notes, with a hover card naming the path first. A
  link that can't be opened shows where it leads and why, and a link to a
  section jumps to it when the text marks that section with an anchor.
- Pull requests with an in-progress review load normally: a review you've
  started but not yet submitted surfaces as an unfinished-review notice.
- The Reviewers, Assignees, Labels, Milestone, and Type pickers, plus the
  sub-issue and relationship menus, now explain why they're unavailable to
  keyboard and screen-reader users too: the disabled trigger stays focusable,
  announces its reason, and shows it on hover.
- Discarding a file whose name matches a Windows device (`nul`, `con`, `com1`,
  and friends) removes it. When the Recycle Bin cannot accept such a name,
  GitDesktop permanently deletes the file.
- Files with Windows-reserved device names (`nul`, `con`, `com3`, and friends)
  now say on the row and in the context menu why git can't stage them, and both
  "Stage all" and the Repository files dialog's Force-add stage everything else
  instead of failing outright.
- Stash all and force-add now work in trees containing Windows-reserved
  filenames (`nul`, `con`, `com1`, …): everything else is stashed or added,
  and the reserved-named file stays put.
- Transient notices in Settings clear when you discard your changes: the
  Keyboard "was taken from…" warning and the AI provider's "already allowed"
  host note both track the draft they described.
- Settings whose value comes from a fixed list of choices now recover
  when `settings.json` holds an unrecognized value, so each picker shows
  the choice that's in effect.
- The Changes list keeps its "Staged" and "Changes" section headers, and their
  "Stage all" and "Unstage all" buttons, in place through heavy working-tree
  churn: staging, stashing, and switching between repositories of very
  different sizes all leave each header sitting above its own files.
- While a branch update runs, every worktree of the repository now sees the
  hold: switching to, renaming, or deleting the updating branch from another
  worktree gets the same clear wait-a-moment message as the worktree the update
  started in.

## [0.11.1] - 2026-09-04

### Changed

- The Actions panel now reaches a repository's full run history: **Load more** pages older runs in from the provider, with the total run count alongside it where the provider reports one.
- Git operations on one repository now recognize it across path spellings and
  subfolders, and a linked worktree's transfers and worktree maintenance take
  their turn with the main checkout's instead of racing.
- The ruleset editor names the app behind each pinned required check, so a
  context required through several app pins reads as distinct entries.
- Keyboard shortcuts can be a single key: record one in **Settings → Keyboard** —
  a bare character key stays quiet while you're typing or in a menu or picker,
  then fires anywhere else.

### Fixed

- AI-generated text (reviews, security audits, debug explainers, plans, release notes, issue drafts, research) enumerates as (1), (2) and reserves #N for deliberate references to real issues and pull requests.
- Blame's commit hovercards now show one card at a time: opening one by keyboard
  or by hover closes any other, and scrolling the file dismisses the open card.
- While **Update from** brings a branch up to date behind the scenes, the
  Worktrees manager and the branch lists show only your own work: the update's
  temporary checkout stays out of both.
- Staging keeps working while a branch update prepares its temporary worktree,
  and an update that can no longer proceed says exactly why: the branch moved,
  the base was rewritten or deleted.
- Cancelled check runs read as neutral: their own glyph and label in the checks panel, a neutral CI dot on GitLab and Bitbucket PR rows, and required checks still hold the merge until they re-run green — on GitHub, a required check that was cancelled or went stale sorts right after failures, tagged "required", and auto-opens the rollup.
- A commit comment without a resolvable diff line now shows a clear "couldn't place in this diff" marker when you're viewing its file.
- AI conflict resolution stays where it started: a resolve walk can't be picked up by another tab or pull request, and it keeps its place while you glance elsewhere.
- Container sessions, image builds, the Test shell, and cleanup now use whichever
  container engine is actually running: with both Docker and Podman installed, a
  stopped Docker no longer blocks a running Podman (and vice versa).
- Best-of-N runs in a container now flag, per arm, an agent the image wasn't
  built with, so you can fix the arm before you spend on the run.
- GitHub calls that target a repository now run against that repository's own host
  whenever you're signed in to that host: pull requests, Actions, releases, and
  rulesets on a GitHub Enterprise remote reach its instance, and a `GH_HOST` left set
  in your shell no longer redirects them.
- Plan and Research now respect your Default agent setting from the very first
  submit after launch, matching the session composer.
- PR label suggestions are steadier: clear-cut fixes propose the matching label more reliably, a suggestion that isn't a repo label is called out beneath the Labels field, and the picker says when labels couldn't be loaded.
- Pulls and fetches keep the local tags a `fetch.pruneTags` configuration would
  prune, and repositories whose remote fetch writes outside the usual
  remote-tracking refs (mirror-style refspecs) pull the way plain `git pull`
  does.
- Staging, committing, and other local Git work stay available while a pull is
  transferring on the everyday setup (a branch tracking its remote, stock pull
  configuration); the merge or rebase then applies exactly the commits that
  fetch delivered.
- When a remote turns down a push, fetch, or clone, the reason now reads as one
  line: a read-only mirror or archived repository, missing credentials,
  credentials the remote rejected, or an account without permission on that
  repository.
- Required status checks match by name even when a ruleset authored elsewhere
  pads a context with whitespace, so the blocked-merge line on a pull request
  and the ruleset editor now read the same contexts.
- Screen readers now announce which group a settings control belongs to:
  captions like Rules, Features, and Events name their group of toggles across
  the repository-settings and app-settings surfaces.
- The integrated terminal stays responsive while its pane is being resized:
  typed input and closing the pane remain available through a resize storm.
- Acting on a branch while **Update from** is bringing it up to date (switching to
  it, renaming, deleting, or cherry-picking onto it) now says exactly that, and asks
  you to try again when the update finishes. After a crash or a forced quit, the app
  clears the update's leftover hidden checkout and frees the branch it was holding.

## [0.11.0] - 2026-09-02

### Added

- Deleting a worktree can archive its branch automatically once the removal
  finishes — a checkbox in the delete dialog, offered for branches other than
  the default one, so a branch you're done with tidies itself away without a
  second trip to the branch menu.
- Pop out the commit box into a dialog — a roomier editor with your staged files
  listed alongside, reachable from the commit box or the command palette from any
  tab, even with the sidebar collapsed.
- **Images open fullscreen.** Click a screenshot in a rendered description, comment, or
  discussion, or either side of an image diff, and it fills the window with its label and
  pixel dimensions, a **Fit** / **100%** toggle, and **Open in browser** for an image
  loaded from the web. In **Fit** view ← and → step through the other images in the
  same body; at **100%** the arrow keys pan the zoomed image instead. Esc closes, and every
  image the viewer opens is reachable by Tab and Enter.
- **Link previews.** Hover a link in any rendered description, comment, or release
  note, or land on it with Tab, and a card shows where it goes: a web link gives you
  the domain and the full URL right away, then the page's title, description, and
  image where the site publishes them, while a `mailto:` link shows the address.
  **Fetch link previews** under **Settings → General** turns that lookup off when
  you want the destination alone.
- **Mention autocomplete in local PRs and issues.** On GitHub and GitLab repos,
  a local pull request's or issue's description and comment box complete `@`
  people and `#` issues and pull requests, with GitLab adding `!` for merge
  requests, the same way the hosted conversation surfaces do.
- **Owner picker when publishing to GitHub.** The publish dialog now opens with an
  **Owner** select listing your account and your organizations, and creates the
  repository under the one you choose. Organizations that don't let you create
  repositories are listed as disabled, with the reason on the row.
- **References are links.** `#123` and `@user` now open what they name from any
  rendered body: descriptions, comments, review threads, AI reviews, and release
  notes. On GitHub, `#123` opens that issue or pull request in the app, whichever
  it turns out to be; on GitLab, `#123` opens the issue and `!123` the merge
  request. `@user` opens the profile in your browser. Bitbucket bodies leave
  references plain, matching Bitbucket itself, and a reference inside a code span
  or fence stays plain text everywhere.
- **Reference previews.** Hover a `#123`, `!123`, or `@user` in any rendered body, or
  land on one with Tab, and a card shows what you'd be opening: state (Open, Merged,
  Closed, or Draft) beside the number, then the title and author, or the avatar and
  handle for a person. Esc dismisses it.
- The worktree manager shows when each worktree was last active, so the ones
  you've finished with are easy to spot.

### Changed

- The **Changes** tab holds its place while it loads: the placeholder sits
  where the clean-tree summary lands, and a quick load skips it entirely.
- Selecting lines in a diff keeps the diff exactly where it is. The
  selected-line count and the **Stage** / **Unstage** / **Discard** actions now
  appear in the file toolbar, which tints while a selection is live.
- Dependency hovercards on the **Insights** page open at your cursor, and Tab
  to a package's name opens its card from the keyboard.
- Pull request, workflow run, and pipeline list rows now give the branch its
  own line, so branch names and ages stay readable on narrow panels.
- Loading placeholders in the **Issues**, **Pull requests**, **Actions**,
  **Discussions**, **History**, **Tags**, **Compare**, and **Findings** lists
  now match the rows they load into, so lists stay steady on first open.
- **MDX files** now highlight in diffs, covering the `export` and JSX header,
  the prose body, and `ts`, `js`, `tsx` and `sql` fenced code blocks. **MDX** is
  also available in the diff language picker if you want to apply it to another
  extension.
- GitDesktop now fits narrow and split-screen layouts: the sidebar narrows as
  the window does, the file list collapses and the diff toolbar slims down when
  space is tight, and the minimum window width dropped from 960px to 640px, so
  it fits half of a 1080p display even at 150% scaling. The sidebar and diff
  file list can also be collapsed on demand from the command palette or a
  keyboard shortcut.

### Fixed

- A branch checked out in another worktree stays in the branch list. **Archive**
  is disabled for it and the menu item names the reason; **Clean up branches**
  leaves it out of both its archive and delete lists.
- Publishing a local pull request names the repository's own provider: on a
  Bitbucket repository the **Publish to Bitbucket** button, its logo, and the
  confirmation dialog all say Bitbucket. The local pull request and local issue
  dialogs describe the flow in provider-neutral terms.
- When saving the **comment box**'s collapsed state doesn't stick, the box
  returns to its previous state immediately and keeps keyboard focus on the
  restored control (the one-line strip or the editor).
- Promoting a worktree keeps a status line on screen through every step:
  removing its worktree, stashing your main workspace changes, then checking out
  the branch — so a slow promote reads as running, right up to the moment the
  branch lands.
- **Pull with rebase** now looks ahead for commits that an upstream rewrite would
  take off your branch, names them, and asks whether to keep them (replayed on top
  of the new upstream tip) or drop them. A drop is recorded in **Operation
  history**; rebase pulls with nothing at risk run as they always have, with no
  prompt.
- A push that GitHub's secret push protection blocks now explains itself: the
  commits were not added to the repository, and you can rewrite them to remove
  the secret or use the unblock link GitHub printed when it's a false positive.
- Worktree lists read straight from the repository, with or without a
  connection: the **Worktrees** manager, the promote dialog's checks, and the
  branch pickers' "checked out in another worktree" badges all work offline.
- Staging, committing and branch actions keep working while a worktree is being
  removed, and while a fetch or push runs. An action that does still have to
  wait says what it is waiting for instead of hanging.

## [0.10.0] - 2026-08-28

### Added

- Actions tab: run rows now have a context menu — re-run or cancel the run, run its
  workflow again with the picker already on that workflow, open it on the forge, or
  copy its link; the same re-run, cancel, and run actions are in the command palette.
- **AI excluded files.** A new tab in **Manage files…** (repo ⋮ menu, or the
  **AI excluded files** command) shows every file your AI ignore patterns hide
  right now, each labelled with the rule that hid it and whether that rule came
  from the repo's `.gitdesktop/aiignore` or your global settings. Your rules sit
  above the list in evaluation order with per-rule match counts; click one to see
  just its files. A `!` line that decides nothing is flagged there, with the fix
  where an enclosing folder rule is the cause. Select files and remove the rules
  behind them, from either source. The **Tracked** tab also gained an
  **Exclude … from AI** button that hides a whole selection in one step.
- **Line counts on the changes list.** File rows in the Changes tab now show
  how many lines they add and remove, so you can size a change before opening
  its diff. The Staged and Changes rows count separately: a file you staged and
  then edited again shows what's staged for the commit on one row and what's
  still outside it on the other. Binary files read `bin`, and untracked files
  show no counts (git has nothing to compare them against yet).
- **Collapsible comment box.** Fold the comment box down to a one-line strip to
  read more of the thread, on every conversation surface — pull requests and
  issues (local, on the forge, and Jira), discussions, and commits. Approve,
  Review, and Close stay on the strip, a saved draft shows its first line there,
  and the choice is remembered across every surface and across restarts.
  **Collapse or expand the comment box** is in the command palette.
- Compare tab: ahead/behind commit rows now have a context menu — check the commit
  out, cherry-pick it, create a branch or tag from it, or copy its SHA; commits on
  your branch can also be reverted.
- **Fork activity card on Insights.** See a repository's recently active direct
  forks (up to ten, most recent first), each with its latest activity, stars
  where it has any, and a link to it on the forge, plus the total fork count
  and a link to the full list. It works on GitHub, GitLab, and Bitbucket, and
  on GitHub a per-fork **Compare** fetches ahead/behind counts, showing which
  forks carry commits yours doesn't.
- **GitHub Projects on issues and pull requests.** See which GitHub Projects an
  issue or open pull request belongs to right where you're reading it, and link or
  unlink it from a picker covering both the repository's projects and the owner's —
  your changes apply when the picker closes. GitHub only; if your sign-in is
  missing the `project` scope the picker says so and helps you reconnect.
- **Issue activity timeline.** Issues now show their full activity alongside the
  comments, date-sorted oldest to newest: labels, assignees, milestones, title
  renames, "mentioned this in" cross-references, linked pull requests, and state
  changes. A cross-reference row pointing inside the repository jumps straight to
  the pull request or issue it names (browsing a fork's parent under the Upstream
  lens keeps those rows as plain text). Works on GitHub and GitLab.
- **Filter the keyboard shortcuts list.** **Settings → Keyboard** now opens with
  a filter box, so reaching one action out of well over a hundred takes a few
  keystrokes: type part of an action's name, a category like `Branches & stash`,
  or the shortcut itself (`shift`, `mod+p`, `F5`), and type `unbound` to find the
  actions that have no key yet. Categories with no matches drop out as you type,
  and **Focus the filter** jumps straight to the box.
- **Mention & reference autocomplete on GitHub and GitLab.** Type `@` in a
  comment box, a reply, an edit, a diff line comment, or a release's notes to
  pick a person, and `#` to pick from the recently updated open issues and pull
  requests — GitLab also offers `!` for merge requests. Arrow keys move through
  the suggestions, Enter or Tab accepts one, and Esc dismisses. Each forge
  offers only the references it turns into links.
- The model picker for opencode sessions now lists your catalog from
  `opencode models` (custom providers included); the Settings → AI and PR
  review pickers show the same live list.
- **Stage a line selection from the keyboard.** Drag-select lines in a diff and
  press Ctrl+Shift+Enter (Cmd+Shift+Enter on macOS) to stage them, or to unstage
  them on the staged side of a file — a selection that spans several hunks and
  mixes added and removed lines included. The chord is rebindable in Settings →
  Keyboard, and **Stage selected files**, **Unstage selected files**, and
  **Clear line selection** join the command palette.
- **Submodule manager.** The **Submodules** dialog now manages submodules end to
  end: add one from a URL, remove it (its cached repository data can go too, or
  stay so the submodule can be restored), update to the commit your repo records
  or to the tip of the branch a submodule tracks, edit a submodule's URL or
  tracked branch, and open one as its own repository. Adding, removing, and
  editing stage the change for you to commit, and **Submodules** and **Add
  submodule** are both in the command palette. Cloning a repository has a **Clone
  submodules** checkbox that initializes every submodule, including nested ones.

### Changed

- Opening a Bitbucket repository is lighter on the Bitbucket API: deciding whether
  to offer **Fork** now reads only your workspace list, instead of listing
  repositories from every workspace you belong to.
- Checking out a commit or tag now shows a toast naming it and the
  detached HEAD state.
- **Command search finds what you mean.** Both the command palette and the filter
  in **Settings → Keyboard** now match your words in any order and ignore hyphens,
  so `cancel pipeline` reaches **Cancel workflow run/pipeline** and `rerun` reaches
  **Re-run workflow run/pipeline**. Searching by shortcut in Settings works exactly
  as before.
- Compare tab: ahead/behind commit rows now show tag chips, matching History.
- Choosing the opencode CLI as an AI provider now starts on the CLI's account
  default model instead of pinning a hosted id — opencode rotates those, so a
  pinned one can go stale; clear the model box if an older saved id lingers.
- Pull request and merge request headers now arrange the meta fields your forge
  provides (labels, assignees, projects, reviewers) in a label/value grid — two
  fields per line where the panel has room, one where it doesn't.
- Dropdown pickers now ellipsize long names that don't fit the open list and
  show the full name on hover; the closed field shows the full name on hover
  as well when its value is clipped. This covers the branch pickers in the
  merge, rebase, rebase-onto, cherry-pick, and worktree dialogs and across
  repository settings, plus the workflow, pipeline, environment, line-endings,
  and commit-message model pickers.
- Timeline event rows on pull requests and issues now show the actor's avatar
  beside their name.

### Fixed

- Screen readers announce each file's change kind in file lists (Modified,
  Added, Deleted, …).
- Row tooltips ("View commit" in the PR timeline, "Open this check" on a
  check run) now appear when the mouse rests on the row's name.
- Cloning from a local Windows path with backslashes (`C:\...`) works.
- Conflict editor: files resolved in an external editor can now be marked
  resolved and staged in place — including modify/delete conflicts where you
  edited the surviving file, and files you emptied, or deleted while both
  sides still have a version.
- Right-clicking blank space in the History list, a file list (commit, PR, or
  Compare views), or the repository list does not open an empty context-menu
  popup.
- Long branch names in the default-branch picker of a GitHub repository's
  settings show their full name on hover.
- Dialogs running a history rewrite, a worktree rename, or a worktree lock now
  stay put until the operation settles: Escape, clicking outside, and the close
  button no longer dismiss them mid-flight.
- Screen readers now announce line counts as "N lines added, N lines deleted"
  (and binary files as such) everywhere the app shows +/− counts.
- Opening a file in an editor configured as a `.cmd`/`.bat` shim (VS Code's
  `code.cmd`, for example) now passes the file path to the editor exactly as
  written, whatever characters the file name contains.
- On the changed-files list, Space selects the focused row and leaves the
  list's scroll position alone, and Enter or Space on a row's stage/unstage
  toggle activates just that toggle.
- **Insights scrolls in place.** The repository header, the tab strip, and the
  time-window toggle stay in view while the charts and cards scroll on their own,
  and the Overview panel scrolls independently when it runs long.
- Panels that load on demand (the diff, Insights, Agent sessions, the
  terminal, syntax settings) show loading placeholders.
- Arrow keys move the caret while typing in task and review editors.
- Local issues written by MCP agents (new issues, comments, status changes) now
  appear when the app window regains focus, without a restart.
- opencode agent sessions and reviews now always run in the directory the app
  assigns them (a session's isolated worktree, a review's repository), even when
  GitDesktop is launched from a shell such as Git Bash that exports `PWD`.
- Creating a pull request now stays visible if you close the dialog before it
  finishes: a status strip shows it running, reopening keeps what you typed, and
  a duplicate create for the same branch is refused with a reason.
- A PR's divergence count comes from an exact base…head comparison; a fork
  head that can't be addressed exactly reads as unknown.
- Keyboard-activating a button inside a PR task row (view comment, task menu)
  now triggers that button instead of toggling the task.
- Repository settings opens with a single smooth backdrop fade, and keyboard
  shortcuts stay inside the dialog while it loads.
- Git operations run with Windows long-path support, so deeply nested
  repositories work (including conflict resolution), and path-length errors
  explain how to enable long paths for other tools.
- The Run workflow picker shows which workflows can be started manually on the
  chosen branch or tag: ones without a `workflow_dispatch` trigger are marked,
  and the dialog says so in plain language before you run anything.
- Dialogs now survive tab switches: switch away and back, and the one you left
  open is still there with everything you had entered.
- Pickers, menus and dropdowns now stay with the tab they belong to: switch
  away and back, and the one you left open is still there, with whatever you
  had typed or ticked.

## [0.9.6] - 2026-08-23

### Fixed

- Forking from Explore confirms once: the pane's fork card carries the result
  and its Clone button, and a toast steps in only when you have already moved on
  to another repository.
- On **Bitbucket**, the repository menu's **Fork** action goes by the workspaces you
  belong to, so it's offered on repositories from elsewhere and stays out of the way
  on the ones you already have access to.
- Repository settings name the reason a section failed to load: the message from
  GitHub, GitLab, or Bitbucket now appears under the error heading, so a
  permissions gap reads differently from a signed-out CLI or a network drop.
- Repository settings sections and lists keep their loading skeletons up while
  a fetch waits on a connection, so an offline or paused request reads as work
  in progress.
- The ruleset editor keeps a required-approvals count you type to a whole number
  from 0 to 10, and a stored count outside that range stays visible until you
  correct it.
- Workflow-run actions report their outcome even if you move on while they're in
  flight: re-running, cancelling, approving a held run, starting a manual job, or
  dispatching a workflow now confirms (or explains a failure) after you switch
  runs or close the dialog.

## [0.9.5] - 2026-08-23

### Changed

- GitLab merge requests blocked on approvals, pipelines, discussions, or other
  rules show the reason in the mergeability banner before you try to merge.
- Permission-scope hints in repository settings open the in-app reconnect flow
  with the scope they need, alongside the copyable `gh auth refresh` command.
- The session, plan, and research model pickers search their suggestions as you
  type and take any model id you enter, so a custom provider's model reaches the
  agent CLI exactly as typed.

### Fixed

- Explore recognizes Bitbucket repositories in workspaces you belong to, so Fork
  no longer appears on them.
- Review notes and operation-journal records survive concurrent writes from the
  app and its MCP server.
- Worktree rename, lock, unlock, repair and create, stash apply, drop and
  restore, and history edits report their result even when their dialog closes
  while the operation is still running; a paused rebase still lands you on the
  Changes tab.
- Forking from Explore or the repository menu reports its outcome even if you
  navigate away while the fork is being prepared, and the new fork shows up under
  Your repositories; a star that can't be saved now says so.
- Self-managed GitLab hosts are detected from quoted config keys, including
  quoted `host:port` and `https://host` forms.
- Hiding AI features hides finished AI activity (reviews, agent runs, plans, and
  research) from the activity dock and inbox, and mutes AI-event desktop
  notifications; runs already in flight stay visible until they finish.
- Remotes hosted at a bracketed IPv6 address, like
  `https://[2001:db8::1]:8443/group/repo`, are recognized as the host they name, so
  provider detection, credential handling, and the reconnect commands see the real host.
- Merges, conflict resolution, branch updates, and stash-and-reapply recoveries
  on local pull requests report their outcome and update the pull request even
  when you switch tabs or leave the pull request while they run.
- GitDesktop's MCP server resolves its `--repo` path to the canonical spelling,
  so operation history and records saved under older path spellings stay in
  sync with the app, whichever way the client config writes the path.
- Refused merges show the blocking reason in the app's own words, on GitHub and
  GitLab.
- Operation history marks a cherry-pick that was finished or aborted outside the
  app as "Ended outside the app", and those records age out of the history cap
  normally.
- Self-managed GitLab and GitHub Enterprise instances on a non-default HTTPS
  port authenticate with your `glab`/`gh` session, and the repository view's
  sign-in status reflects them.
- Repository-settings saves, deletes and toggles report their result even
  when the settings dialog closes or you switch to another settings section
  while the change is still in flight — General, collaborators and webhooks, rulesets,
  secrets and variables, Pages, security, the Sponsor button, GitLab and
  Bitbucket project settings, and every danger-zone action.
- Repository settings opens straight away with a loading skeleton, and Esc
  or a click outside cancels it while it's still loading.
- A pull request's blocked-merge line names what the base branch is waiting on:
  it reads the newest run of each required check, and counts a run GitHub has
  marked stale as still outstanding.
- Opening a ruleset that can't be loaded shows the error and the way back to the
  list, and the editor opens only once the ruleset's own settings are in hand.
- Editing a ruleset preserves the settings its editor doesn't show, including
  required checks pinned to a specific app, required conversation resolution,
  and excluded branch patterns.
- The ruleset editor covers branch rulesets: tag and push rulesets keep their
  enforcement control in the list and say where to edit them. Custom branch
  patterns are read one per line, so a pattern containing a comma stays intact.
- Local pull requests and issues survive concurrent writes from multiple
  GitDesktop MCP servers working in the same repository.

## [0.9.4] - 2026-08-20

### Added

- **Branch rules** gains a **Promotion branches** list — name the branches whose
  pull requests carry work onward, like `staging`, and GitDesktop stops offering
  to update those pull requests from their base. It covers the
  `staging` → `production` flows and upstream-lens pull requests the
  default-branch detection can't see, and the strip names the head as a promotion
  branch for this repository.

### Changed

- **Settings → About** now flags a Git or GitHub CLI that's older than a feature
  needs, naming what breaks and offering the download link; opening an issue with
  an outdated GitHub CLI now says which version it needs.
- Reverting, cherry-picking, checking out a commit or a tag, taking a whole side
  of a conflicted file, and applying or popping a stash from the **Stashes**
  dialog now confirm first, each naming exactly what changes and what stays
  safe. Undoing a branch's first commit confirms too, since that one deletes the
  branch's ref instead of moving it back. The **Change base of…** and rebase
  dialogs now say up front that the commits they replay get new ids.
- The AI-generate shortcut now works in the dialogs that carry a **Generate**
  button (branches, issue drafts, release notes, squash messages, scripts,
  publish, and repo settings, alongside the commit box and PR dialogs it
  already served), and those buttons' tooltips show the current binding. Edit
  history's per-commit reword buttons are the exception. The shortcut's label
  in **Settings → Keyboard** is now *Generate with AI*. Alongside: the commit
  box's **Commit** tooltip shows your actual binding rather than a hardcoded
  one, and Enter in the task dialog's description no longer fires a generation
  with nothing to go on.
- The issue view's comment box now spans the full width beneath the sidebar,
  matching pull requests and discussions, and **Comment** sits at the
  bottom-right where a form's submit is looked for, with close and reopen to its
  left. The same widening applies to Jira issues. A new palette action, **Focus
  the comment box**, jumps to the comment box on any conversation view. Closing
  an issue, pull request, or discussion on your forge now asks first, since
  watchers are notified and reopening can't unsend that.
- Merging a stacked pull request into a base that uses GitHub's **merge queue**
  now leaves a **Queued to merge** chip on the pull request beside the toast, so
  the waiting state stays visible until the queue lands it or the pull request
  closes. The chip lasts for the app session.

### Fixed

- Forking a repository from the Explore tab works with GitHub CLI 2.88 and
  newer.
- With **Hide AI features** on, the squash dialog and Edit history's reword
  rows no longer show their **Generate** buttons.
- A notification now lands exactly where its event happened: clicking a
  pull-request entry applies the fork/upstream view the event belongs to
  before opening the PR, and a review entry scrolls the conversation to the
  review itself once the data is in (GitHub). Older entries keep working as
  before.
- Promotion pull requests (ones whose head is the repository's default branch,
  like `main` → `staging`) no longer offer **Update branch**, which would merge
  the base back into the default branch. The strip explains that the gap is
  expected and needs no closing, and the Update button now names the operation
  it performs (**Merges base into head**).
- **A remote-rebased branch gets the right remedy.** When the remote rewrote
  your branch (a server-side rebase or force-push, like GitHub's *Update branch
  → rebase*) and every commit here already landed upstream under new ids, the
  Pull menu and the branch's context menu offer a confirmed **Reset to
  _origin/…_** that lines the two up without losing anything, and the
  force-push confirmation warns that pushing would put the old history back.
  With commits of your own on top, the confirmation counts what's at stake and
  points at **Pull with rebase**, and the merge routes that would duplicate the
  rewritten history stand down with the reason. When Git can't confirm the
  rewrite (no reflog to read, say), the usual divergence controls stay exactly
  as they are and no reset is offered. And once GitHub finishes an **Update
  branch**, a background fetch brings the header's counts current.

## [0.9.3] - 2026-08-19

### Changed

- **Cherry-pick to branch** with a single commit now pauses on the destination
  branch when it conflicts, so you resolve it in the app and continue like any
  other conflict — and a resolution that keeps the destination's own version
  finishes from the banner too. **Operation history** shows the pick as
  *Paused* until you finish or abort it. Picking several commits at once still rolls the
  whole batch back, and the dialog now refuses to start while another merge,
  rebase, cherry-pick or revert is in progress.
- **A blocked merge names what it's waiting on.** When a GitHub pull request
  merges cleanly but the base branch's protection rules won't let it land, the
  strip under the header now says so and lists the required checks still
  outstanding, and a refused merge repeats that line alongside the forge's own
  message. **Merge** stays available, since whoever holds bypass permission on
  those rules can merge anyway.

### Fixed

- **Accept all current** / **Accept all incoming** now resolve a conflict where
  that side deleted the file — taking the side takes the deletion. The conflict
  view names which side removed it, so the choice is clear before you make it.
- Cancelling an agent turn and immediately sending a new prompt keeps the two
  turns apart: the cancelled turn keeps its own late output and saved transcript,
  and the new turn streams and checkpoints on its own.
- Archived branches stay archived: **Cherry-pick to branch…** lists (and
  pre-selects) only active branches, **Unarchive** is available on the branch
  you're checked out on, and the default branch can no longer be archived.
- **Clean up branches** shows which branches are merged from your local history
  even with no connection (the branch switcher's ahead/behind counts work
  offline too), and announces its progress line to screen readers.
- **Clean up branches** now tells you when it's waiting for a connection to
  check which branches were merged through a pull request.
- When git refuses a commit (a hook rejects it, or nothing is staged), the error
  now shows git's own report. Covers the commit box, an agent session's commit,
  and the squash behind **Keep**.
- Conflicts now name what they hit. **Update from main** on the branch you're
  on, a stash pop or apply, and merge, rebase, cherry-pick, revert and pull all
  list the conflicted files and carry git's full report in **Details** — and a
  conflicted stash reapply says the stash was kept.
- When editing history hits a conflict, the error details now carry git's full
  report, including the list of conflicted files — and a squash that leaves
  nothing to commit now says so.
- Force pushes now pass `--force-if-includes` alongside `--force-with-lease`:
  the push refuses to overwrite work you haven't incorporated, even when a
  background fetch has already brought it into your remote-tracking refs
  (which is enough to satisfy the lease alone). On a Git older than 2.30,
  or a branch without a reflog for the check to read, pushes keep the
  lease-only guard, and the success toast says so.
- A force push that Git blocks now explains what happened (the remote moved
  since your last fetch, or it holds commits your branch hasn't incorporated)
  instead of showing raw Git output; the full text is still one click away under
  Details.
- GitLab sign-in, accounts, and Git credentials now pick up self-managed hosts
  from hand-edited `glab` configs, including ones written with YAML anchors,
  aliases, comments, or quoted host names.
- GitLab error messages and the sign-in code screen no longer carry `glab`'s own
  "update available" notice when the installed CLI is out of date.
- When finishing a pull-request conflict resolution fails, the error now carries
  git's whole explanation.
- Promote a worktree and its dialog closes right away — the removal step shows the
  same in-progress line and **Removing…** row as deleting one, and the promote
  finishes in the background.
- Renaming the branch you're on carries your commit draft over to the new name,
  and a commit message being generated at the time keeps streaming into it.
- Notes for reviewers follow a branch through a rename, so the Create-PR dialog
  still seeds them under the branch's new name.
- While a worktree removal runs in the background, the branch menu's worktree
  actions now stand down with the reason on the label (matching the Worktrees
  manager) instead of failing against a half-deleted folder.

## [0.9.2] - 2026-08-17

### Changed

- Conversation controls now explain themselves when they're unavailable. Reaction
  chips, a discussion's upvote chip, the add-reaction picker and a comment box's
  **Comment** / **Clear** buttons name the hold ("Loading this issue…", "Posting
  your comment…") as a tooltip and to screen readers, and stay reachable by
  keyboard while they say it, so you can always find out what a control is
  waiting on.
- Linux builds now target the Ubuntu 24.04 toolchain, so the packages track a
  current system baseline. This raises the minimum glibc generation they need:
  distributions older than the 24.04 era can no longer run them.
- **Submit review** always shows all three verdicts. **Approve** and **Request
  changes** stay on screen and say what they're waiting on (a note that they
  become available once GitDesktop connects to that repository's host), so it's
  clear the option exists and what makes it usable.

### Fixed

- The Welcome, Settings, Help, and Explore screens no longer grow a stray
  window scrollbar while the activity strip is showing along the bottom.
- A plan, research run, or agent-session turn that fails keeps what the agent
  had written (including agents that deliver their text only at the end), so
  the transcript shows the partial work instead of nothing.
- **Clean up branches** now sees the work that landed on the default branch through
  a pull request, not only the merges your local history records, so squash- and
  rebase-merged branches turn up in the list with a `merged #123` badge naming the
  pull request that took them. The match goes by branch name, so it only ever badges
  a row: what comes pre-checked is still what your own history shows — merged into
  the default branch, or idle past the window you picked.
- A comment you've typed now goes out with **Close** or **Reopen**. On issues,
  pull requests, discussions and local PRs/issues the control says so while a
  draft is waiting (**Close with comment** on the buttons, *posts your draft* on
  a discussion's menu items); the comment posts first, then the state changes,
  and your text stays put if the comment can't be posted.
- Revert, cherry-pick and rebase conflicts now list the conflicted files in the
  error details, and a Continue that still has unresolved paths names them.
- Conflicted **reverts** and **merges** now name themselves the way a cherry-pick
  or rebase already did ("Revert paused — resolve the conflicts, then
  continue"), with git's own output kept under **Details** and the conflict bar
  in **Changes** ready to finish or abort it.
- Conflict resolution now belongs to the repository it started in. Switching
  repositories ends any resolution in progress, so a **Resolve all** walk always
  works through the conflicts of the repository you're looking at.
- A small change deep in a very large file now shows its diff immediately.
  Diffs past the highlighter's line ceiling render as plain text either way, and
  the pane no longer sits blank waiting on highlighting it wasn't going to use.
- Context you expanded in a large diff now stays expanded when its
  background-thread syntax highlighting arrives. Highlighting for big
  TextMate-rendered files (Rust, TSX, Astro, Svelte, and the rest) paints into
  the diff already on screen, so the view keeps your expanded context and your
  place instead of snapping back to the collapsed layout.
- Every action on a conversation now waits, and says it's waiting, until the
  entity on screen is the one you selected. On a discussion that covers **Lock**,
  **Unlock**, **Close**, **Reopen**, **Delete**, the **Labels** picker and the
  per-comment **Edit**, **Delete**, **Hide**, **Unhide** and **Mark as answer**; on
  issues and pull requests it covers comment **Hide** / **Unhide**. Arrowing
  quickly through a list used to leave a window where any of them acted on the
  entity you'd just left, so a label toggle or a hide could land on the wrong one.
- Switching between pull requests no longer flashes the wrong footer action:
  **Ready for review** and **Convert to draft** now wait for the incoming pull
  request's own draft state instead of borrowing the previous one's for a beat.
  Their keyboard shortcuts wait on the same state, so neither can act on the pull
  request you just left.
- A line selection in the staging diff can now cover added **and** removed lines
  at once. Hold the platform modifier (**Ctrl**, **Cmd** on macOS) while dragging
  the line numbers and the new run joins the selection instead of replacing it,
  so a single **Stage**, **Unstage**, or **Discard** can carry a whole edit —
  both halves of a rewritten line, across as many hunks as you like. A plain
  drag still starts a fresh selection, and the hint above the diff names the key
  for your platform.
- Completing a local pull-request merge now leaves the base branch's own history
  alone. If the branch moved at all while the merge was being prepared (a commit
  landing from another window or worktree, or a reset winding it back during a
  long conflict-resolution session), the merge stops and says so, with your
  resolution still waiting where you left it, ready to re-run from where the
  branch now stands.
- On macOS, the menu bar's **New repository**, **Add local repository**, **Clone
  repository**, and **Settings** entries now wait while one of the dialogs they
  would collide with is open (the app's repo dialogs, and **Explore**'s own clone
  dialog), so what you're filling in stays in front instead of a second dialog
  landing on top of it.
- Merging a branch into the one you're on while you have uncommitted changes now
  offers to set them aside, merge, and put them back — the same stash-and-reapply
  recovery pulling and updating a branch already offer, and **Automatically stash
  and reapply on pull, merge, rebase, and branch updates** (Settings → General)
  covers merges along with the rest. Squash, no-fast-forward, and strategy
  merges still report the refusal, since the recovery would have to redo them
  as a plain merge.
- A pull request whose mergeability can't be read now says which forge it couldn't
  reach and offers **Retry**, where the strip used to stay blank. It also falls back
  to the local conflict prediction, so a clash visible from your last fetch is still
  named, and still resolvable, while the forge answer is out of reach.
- When a provider's model list arrives in a shape GitDesktop can't read, the model
  picker says so in its own words — "The provider's response didn't match the
  expected format." A genuine provider or network failure still quotes the
  provider's own explanation, so the two cases stay tellable apart.
- Clicking a pull-request notification now opens that PR on the tab the event
  happened on — a new comment, approval, or merge lands on **Conversation**, and a
  finished AI review lands on **Review**. Checks notifications leave your current
  tab alone, since the checks rollup sits in the PR header either way.
- A pull request that won't load now opens with a plain explanation: which host
  it couldn't be loaded from, with the underlying error kept beneath it. Starting
  up offline reads as a connection problem rather than a pull request that has
  gone missing, and **Retry** shows that it's working while the read is in flight.
- A pull that runs into merge conflicts now reports git's own verdict and the
  conflicted files it stopped on.
- Rebasing with uncommitted changes now offers to stash and reapply them, the
  way pull and merge already do. **Change base…** no longer refuses to run on a
  dirty working tree either.
- A **revert** that hits a conflict now gets the same treatment as a merge or
  rebase: the conflict bar names it and offers **Continue revert** and **Abort**,
  and the guards that protect an operation in flight (stashing, editing history,
  promoting a worktree) hold while it is open. The same guards now also cover the
  window a multi-commit squash or fixup leaves behind when it stops on a conflict.
- When discarding a pending review fails, GitDesktop now says so, even if you
  moved to another tab while it was clearing: pending comments can never
  quietly survive a discard you believed had worked.
- An expanded review under **Previous reviews** now scrolls inside its own box, so
  the pull request's Close and Merge controls stay reachable however long the
  findings run. Any stored review, and any kept partial output, can now be copied
  in one click.
- An AI review that hits its time limit now keeps what the reviewer already wrote.
  The findings stay on screen (including for Codex, which delivers its answer in
  one piece at the end) and are saved with the pull request, labelled **Timed
  out — partial output kept**, so they're still there after a restart. Kept output
  also gets its own row under **Previous reviews**, where it can be read, copied or
  cleared like any other record, and an automated review that runs out of time
  keeps its output the same way. Kept output is never treated as a finished review:
  it doesn't feed the next run's context and doesn't count as coverage for
  automated reviews.
- Stack suggestions now explain themselves when they stay quiet: a full page of
  open pull requests to scan, a stack state it couldn't read, or fork pull
  requests that can't be chained each get a one-line note where the suggestion
  would otherwise sit.
- **Update branch** on a GitHub pull request now shows the update running and
  confirms it only once it has landed. The strip holds on *GitHub is updating
  this branch…* (controls disabled, with the reason on hover) until the branch
  is confirmed caught up, so the confirmation you get matches the state of the
  branch.
- The welcome screen scrolls within its own pane, keeping the header and the
  activity strip in place. A long list of repositories or a short window stays
  fully reachable, and the content is still centered whenever it fits.
- Removing a worktree now stays on screen until it finishes. A big folder can
  take minutes, so the removal shows at the top of the repository the whole
  time, even after the confirmation closes; its row in **Worktrees** says
  "Removing…" and holds every action except copying its path, and a second
  attempt on the same worktree is turned away instead of queueing behind the
  first.

## [0.9.1] - 2026-08-16

### Changed

- The comment box now keeps a separate draft for each discussion, pull request,
  issue, and History commit you're working in, so you can switch between them
  and pick up where you left off.
- Pull request and issue actions explain why they're unavailable while the one
  you picked is still loading — **Review…**, merge, approve, request changes,
  close, reopen, the draft toggle, sub-issues and the metadata pickers all say
  so — and a missing write or triage permission is named ahead of the loading
  note. Reaction and upvote buttons hold the same way — in discussions too —
  until the one you picked is on screen.

### Fixed

- When a cherry-pick onto another branch can't complete, the automatic
  rollback returns the target branch to its prior tip and puts you back on
  the branch you started from; if that rollback itself can't complete, the
  error names the target's pre-run tip and the exact commands to recover.
- Dropdowns read the same collapsed as they do open — the session composer's
  agent, model, and effort pickers, the research intent picker, the pull request
  review provider picker, and the selects across Settings and repository
  settings all show their full labels.
- Error toasts name the failure you actually hit: a push, checkout, or fetch
  error stays on screen as itself even when a commit message or file name
  mentions conflicts, and a paused cherry-pick reads as a cherry-pick however
  the commit it stopped on is titled.
- Dialog text stays put while a dialog closes — confirms keep the branch, tag,
  commit, file, task, pull request, or repository they were about, and the error
  and AI result viewers keep their contents, all the way through the closing
  animation.
- Switching between light and dark re-colors highlighted code instantly: diffs
  and webhook delivery payloads pick up the new theme's syntax colors in place.
- Reconnecting a GitHub account picks up the token scopes it just granted right
  away, so scope-gated actions become available immediately.
- Local PR branch fields now accept only real branch names — a Git revision
  expression such as `feature~1` or `main^` (possible via the MCP server's
  `create_local_pr`) previously passed validation and could merge a different
  commit than the branch it named.
- The model picker now tells you why the live model list couldn't load — the
  provider's own message for a rejected key, or the blocked-host hint for a custom
  server — and refreshes as soon as you save or clear the API key.
- Picking a folder in **Open repository…** that isn't a git repository says so
  plainly and stops there; the **Locate…** and **Remove** fixes stay with the
  recent-repository list, where they have a row to act on.
- AI-generated release notes follow the repo's own `.gitdesktop/instructions.md`,
  the same as every other generation.
- Release actions always act on the tag you selected: publishing, editing,
  deleting a release and adding, downloading or removing its assets wait —
  saying so — until that tag's release has loaded.
- Edits and deletions of a pending review comment report a failure even when you
  move to another pull request while the write is in flight.
- When an interactive-rebase rewrite can't complete, the error now tells the truth
  about the rollback: it confirms your branch was restored, and when the rollback
  itself fails it names the tip your branch had before the run and the exact
  commands to recover.
- The repository **visibility** and Dependabot **check for updates** pickers
  read the same closed as they do open — the selected value is capitalized to
  match the entry you chose.
- Shortcut hints name the keys your Mac actually uses: the markdown toolbar's
  **Bold**, **Italic**, and **Link** buttons show Cmd, and Settings → Keyboard
  names Cmd and Option while you record a binding.
- Stashing is now refused while a merge, rebase or cherry-pick is in progress —
  including one whose conflicts you have already resolved and staged — so the
  resolution stays with the operation git is still tracking, and promoting a
  worktree is blocked while the main workspace is mid-operation, before the
  point of no return.

## [0.9.0] - 2026-08-14

### Added

- **Default agent.** A new choice in Settings → AI decides which CLI a new
  Session, Plan, or Research run opens on: leave it on **Auto** to follow your AI
  provider whenever it's an agent CLI, or pin Claude, Codex, GitHub Copilot, or
  opencode for every new run.
- **Findings on GitLab.** The **Findings** tab now works on GitLab repositories:
  it reads the newest completed pipeline for your branch (falling back to the
  default branch, and saying so, and picking up scans that run in triggered
  child pipelines) and lists its **SAST**, **secret detection**, and
  **code quality** findings — on every tier, Free included, where GitLab's own
  vulnerability report is Ultimate-only. Each finding opens with its severity,
  file and line, scanner, and identifiers, plus **View file on GitLab** at the
  scanned commit; every section says why it has nothing to show — scanning not
  set up, a report that isn't downloadable, expired artifacts, or a pipeline
  that hasn't finished — so an empty list only reads as clean when a report
  proved it.
- **Maintainer actions for pull requests from a fork.** Approve a workflow run
  GitHub is holding for approval, update a pull request's branch when it falls
  behind its base (a merge, or a rebase you confirm), and push follow-up commits
  straight to the contributor's fork — with a guard that catches publishing a
  fork pull request's branch to the wrong repository.
- **Google AI Studio** is now a provider in its own right. Paste an AI Studio API
  key in **Settings → AI** and pick from your live Gemini catalog — no base URL to
  copy in first. It replaces the OpenAI-compatible **Google Gemini** preset;
  setups already using that preset keep working, and moving to the new provider
  only needs the key pasted once.

### Changed

- Comment boxes across pull requests, issues, commits, and discussions now
  share the same keyboard-shortcut hint, and the submit shortcut no longer
  triggers on an empty draft.
- **Google AI Studio suggests models a free key can actually run.** The suggested
  Gemini list is now Flash-tier only — Pro models reject a free AI Studio key
  outright, so they were a dead end for most new setups. Pro is still one pick
  away in the live model list.
- The GitLab issue side rail now lists **assignees**, **labels**, and
  **milestone** in the same order as the GitHub rail, so an issue's metadata sits
  where you expect it on either provider — and the read-only sidebar's empty
  state now says exactly which fields are unset.
- Release asset sizes are easier to scan — formatted the same way sizes
  appear everywhere else in the app.
- Pull request and issue **Close**, **Reopen**, and draft controls now say why
  they're unavailable when your role doesn't allow the action, instead of
  failing at the server.

### Fixed

- Stopping an AI review or agent session now always takes effect, even
  in the first moments of a run, and a stuck agent process can no longer
  leave the run hanging past its time limit.
- Plan, research, and agent-session completion notifications now arrive
  even when a different repository's Agent tab is in front.
- **AI failures explain themselves.** A failed **Test connection**, generation, or AI
  review now shows the provider's own reason (e.g. "Invalid Auth key.", a quota
  message, or Ollama's "model not found") instead of a bare "Bad Request", and the
  connection-test result clears whenever what it tested changes — key saved or
  removed, provider or model switched, allowed hosts edited — so a setup you just
  fixed no longer looks broken.
- Release-asset and linked-issue rows show their remove buttons at all times, so
  you can see what a row lets you do without hovering it first.
- Deleting a release asset now asks you to confirm first, on both GitHub and
  GitLab.
- A pull request's Merge menu now stays closed while merging is unavailable
  (draft, no write access, or the merge safety check still loading).
- A contributor's fork branch with the same name as yours no longer masquerades as
  your own work: branch pull-request badges, the Compare tab's and Create dialog's
  duplicate checks, Bitbucket's duplicate-create guard, and GitLab stacked-MR
  detection all now skip fork pull requests.
- Editing a comment now focuses the text box immediately, and Ctrl+Enter
  (Cmd+Enter on macOS) saves it — on pull request conversations, review
  threads, commit comments, issues, discussions, and pending review drafts
  alike.
- An AI-generated commit message now stays with the repository and branch
  it was started on — switching away mid-generation stops the stream
  instead of filling the other branch's commit box.
- Switching items in the pull request, issue, Jira, discussion, and
  commit views now resets everything in progress for the previous item —
  comment drafts, open dialogs and confirmations, and label picks — and
  stops an in-flight AI description, so nothing typed or armed for one
  item can land on another.
- Multi-step Git operations now run as one uninterruptible unit, so
  editing history, resolving a conflict by taking one side, and keeping
  or discarding an agent session can no longer collide with another Git
  operation running at the same time — from a second window or your own
  next click. A commit made alongside one of these is kept instead of
  being swept away if the operation rolls itself back.
- Copying a commit's SHA right after selecting it now always copies the commit you
  selected, the Jira button opens the issue you selected rather than the one still
  on screen, detail views visibly indicate when they are still loading the next
  item instead of silently showing the previous one, and a diff can no longer
  render under another file's header.
- The repository-files and merge-picker dialogs, the stash-drop prompt, the
  task-run prompt, and the MCP replace prompt hold their contents while
  closing instead of flashing blank or stale copy for the last instant.
- Buttons that are unavailable for a stated reason explain themselves on hover;
  outside of menu and popover triggers they also stay reachable by keyboard, so
  screen readers announce the reason.
- **Fork** is no longer offered on repositories you personally own — in Explore on
  GitHub and GitLab, and in the GitHub repository menu — since a fork always lands
  under your own account. Organization repositories remain forkable.
- Relative timestamps ("3 minutes ago") stay live while a view is open, and a
  running CI job, step or GitHub Actions check counts its elapsed time up
  second by second.
- GitLab CI/CD variable values — including variables passed when running a
  pipeline manually — and webhook secret tokens now reach glab over stdin instead
  of the command line, keeping them out of the system process table.
- Screen readers now name the repository glyphs in **Explore** and the clone
  browser, the star counts in Explore, and each CI check and workflow step's
  state in a pull request's checks list, so nothing in those rows is left to
  shape and color.
- Setting up the MCP launcher no longer fails with a spurious error when
  several parts of the app prepare it at the same time.
- Pushes GitDesktop makes on your behalf (PR/MR creation, repository publish, tag
  push) now validate the branch or tag name up front and only ever touch that
  exact ref on the remote, and the same tag rules guard creating, editing, and
  deleting releases on GitHub and GitLab.
- The MCP registry browser and the Insights dependency hovercards now shrug off
  odd data from a package registry: you still get the rest of the results.
- Pressing the submit shortcut in an empty reply box (review-thread replies,
  discussion replies, and commit line comments) no longer fires the app-wide
  Commit action.
- Plans and research runs now follow a relocated repository immediately,
  and stay with it after the move.
- On forks, pending review comments, AI review history, and related caches
  are now kept separately for your fork's pull requests and the
  upstream repository's, so a review can't be drafted on one and
  submitted against the other.
- Pull request views always open on a tab that's there: jumping to a review from
  the activity dock, or turning AI features off while reading one, now lands you
  on the Conversation tab whenever the AI Review tab isn't available.
- Agent sessions started while the app is still loading are no longer
  dropped from the sidebar.
- Saving settings no longer overwrites recent-repository details or your
  Bitbucket token's expiry date when they changed in the background while
  the Settings screen was open.
- The composer's `/` command menu and Add to PATH no longer make the app
  hitch while they read from disk.
- Repositories with very large ignore lists no longer hit spurious
  30-second timeouts when listing ignored files or filtering AI-hidden
  paths, and posting long GitHub or GitLab API bodies can no longer hang.
- Typing or pasting into a terminal or task that has stopped reading its
  input no longer freezes the app, and closing it always works.
- Reaction chips and discussion upvotes announce their on/off state to screen
  readers, so the toggle you're on is clear without relying on the highlight.
- The hook list in **Git hooks** walks with the arrow keys, matching the rest of
  the app's lists.
- Long label, assignee, and reviewer names that get truncated in pickers now
  show their full text on hover.
- The window's size and position are remembered as you arrange them, so your
  layout comes back the next time you launch — even if the app never got a clean
  exit.

## [0.8.0] - 2026-08-09

### Added

- **Code scanning and secret scanning in the Findings tab.** The tab now lists a
  GitHub repo's open code scanning alerts (grouped by rule) and secret scanning alerts
  (grouped by kind, each with a validity chip for the leaked credential) next to its
  Dependabot alerts and security advisories, and a Dependabot alert's detail spells out
  a base-metric table per CVSS version the advisory carries, its CWEs, its references
  as labeled links, and whether the vulnerable package is a direct or transitive
  dependency. A category the repository hasn't switched on says so and, with repo-admin
  access, offers **Open security settings** to turn it on.
- **Install with Homebrew on macOS.** GitDesktop is now on a Homebrew tap, so a
  single command puts it on your Mac — no download-and-drag:
  `brew install --cask thebguy/tap/gitdesktop`.
- **macOS menu bar.** The **File** menu now opens repositories the way the rest
  of the app does — **New Repository…**, **Open Repository…**, **Clone
  Repository…**, and an **Open Recent** submenu of your last ten repos — and
  **Settings…** sits in the GitDesktop menu where macOS apps keep it.

### Changed

- **Open, Clone and Create repository from any screen.** Their keyboard shortcuts and
  command-palette entries stay available wherever you are in the app — Settings, the user
  guide and Explore included.

### Fixed

- Branch-name generation no longer blames your AI ignore rules for files it hid because
  their names aren't readable text — the AI is now told the two causes separately.
- The Linux AppImage now starts on current distributions (Fedora 42+, Arch, and
  other systems with recent Mesa graphics drivers) instead of aborting with an
  EGL error or showing an empty window — it no longer bundles an outdated
  Wayland library that conflicted with the host's graphics drivers.
- Git, the GitHub/GitLab CLIs, agent tools, and commands run in the built-in
  terminal no longer inherit the AppImage bundle's library paths — fixing
  fetches and pushes failing with a `git-remote-https: symbol lookup error`
  on newer Linux distributions.
- The in-app guide now names both stash-and-reapply toggles under **Settings → General**
  and documents the Merge dialog's *already up to date* preview outcome.
- Syntax highlighting in a large file's diff no longer paints everything after a
  hunk as one long comment or string. Each hunk is now highlighted on its own, so
  a comment, template literal, or parameter list the hunk cuts in half can't
  bleed color across the collapsed gaps between hunks.
- On forks, switching the pull-request or issue list between the fork and upstream
  views no longer briefly shows the other side's rows — or, for pull requests, their
  CI icons — while the new list loads.
- Write controls across pull requests, issues, CI runs and releases — merging,
  labels, assignees, reviewers, milestones, hiding comments, pinning, locking,
  sub-issues and dependencies, re-running or cancelling a run, publishing a release,
  and the rest — now follow your actual access to the repository: where you don't
  have the access an action needs, it stays visible but disabled and says what it
  requires, instead of failing when you press it.
- Leaving a local pull request's conflict-resolution view part-way through
  **Resolve all** now leaves the Changes tab on your own working tree, instead of
  showing the file the resolution run had reached inside the merge's hidden
  worktree.
- On Windows, a Git operation that hits its time limit is now stopped together
  with the helper processes it started, instead of continuing to change the
  repository in the background after the app reported it as failed.
- Deleting a worktree with a big working tree — `node_modules`, build output, a
  large checkout — now runs to completion instead of failing with a 30-second
  timeout, and a deletion that was cut short part-way finishes on the next try
  rather than insisting the worktree isn't there.

## [0.7.0] - 2026-08-08

### Added

- AI ignore lists now honor `!` un-ignore lines with full gitignore semantics —
  and a repo's committed `.gitdesktop/aiignore` can never re-expose a file your
  global patterns exclude.
- **Findings tab:** browse a GitHub repo's open Dependabot alerts (grouped by
  package, with severity, affected range, and first patched version) and its
  security advisories without leaving the app — with a direct path to turn
  scanning on when it's off.
- **Pull-request conflicts, surfaced and resolved in-app.** A remote pull request
  now shows whether it merges cleanly into its base — as GitHub and GitLab report
  it, and as a local prediction on Bitbucket — with a **Conflicts** chip on the
  open rows in the list. When it doesn't, **Resolve conflicts** merges the base
  into the PR's head in a hidden isolated worktree, leaving your branch and
  working tree untouched: resolve the files in the in-app conflict editor, then
  **Finish & push** updates the pull request's head branch (never force-pushed).
  **Discard** throws the attempt away, and an unfinished resolution is offered
  back when you return to the pull request.
- **Stack management:** when your open GitHub pull requests already
  form a chain, the PR view offers to make a stack of them — or to add them to the
  stack that PR sits on — showing exactly what will be stacked, bottom to top,
  before anything happens; **Dissolve** takes a stack apart again and leaves every
  pull request open on its branch. The Edit dialog can also **retarget a pull
  request's base branch** on GitHub, GitLab, and Bitbucket.
- **Stacked pull requests:** stack position badges in the PR list, a stack
  navigator on the PR view (GitHub native stacks; GitLab stacked MRs detected
  automatically), and, on GitHub, stack-aware merging that merges a stack
  bottom-up as one operation.
- **Stash and reapply:** when a pull or branch update is blocked by uncommitted
  changes — or you switch branches with work in progress — GitDesktop offers to
  stash them (untracked files included), run the operation, and reapply them on
  the other side. A reapply that hits conflicts lands the files in the changes
  list; one that can't run at all leaves them safely stashed — the backup stash
  is kept either way. **Automatically stash and reapply on pull and branch
  updates** (Settings → General) makes it the default for both, and the
  branch-switch prompt remembers a **Reapply after switching** choice of
  its own.
- **Worktree context menu in the branch dropdown.** Right-click a worktree row to
  open it, copy its path, rename, lock or unlock, promote to the main workspace,
  or delete it — worktree management right where the worktrees are listed, no
  dialog detour. The Worktrees dialog's own row menu gains **Copy path** too.

### Changed

- AI ignore patterns now filter staged and branch diffs through Git's own ignore
  engine, matching .gitignore semantics exactly — and a renamed file is hidden
  entirely when either its old or new name matches.
- **One name for deleting a worktree.** The branch row's *Remove worktree…* action
  is now *Delete worktree…*, matching the Worktrees dialog and the new worktree-row
  menu, so the same action reads the same wherever you find it.

### Fixed

- Dialogs that generate text with AI no longer let you save past a suggestion
  that is still being written. Create branch, Rename branch, the repository
  General settings on GitHub, GitLab and Bitbucket, and the task editor now keep
  their confirm button (and the Enter key) disabled until the suggestion lands.
  Closing either branch dialog also cancels the suggestion instead of leaving it
  running, which previously let a late result drop into the name field the next
  time the dialog opened — even when it was naming a different branch.
- The Commit button now finishes the moment your commit lands. It no longer
  waits for pull request, issue, and CI lists to refresh over the network
  first — a wait that could stretch to minutes on a slow connection.
- Switching to a different file while an AI conflict resolution is still
  streaming now stops that resolution instead of leaving it running unseen
  against your AI provider.
- AI review automations no longer double-run a pull request that was already
  reviewed when a second GitDesktop window or instance — or a restarted dev
  session — watches the same repository: automation decisions now read the
  review history on disk instead of a stale in-memory copy.
- **Hide AI features** now also pauses your configured automations — while AI is
  hidden, nothing new runs or posts review comments, and Settings → General notes
  when automations you've turned on are paused. Your rules are kept and start
  firing again the moment you show AI features. The PR review panel also no longer
  fetches your provider's model catalog until you open the model picker.
- **Deleting a locked worktree now works, and a refused deletion says so.** A
  locked worktree is removed for real — folder and git registration together —
  instead of leaving a ghost entry stuck in the worktree list.
  When git declines a deletion (the worktree is locked, or holds uncommitted
  work), GitDesktop reports why and leaves the folder untouched, so you can
  unlock it or confirm the forced delete. Renaming a locked worktree is blocked
  up front too — the menu item says why, and **Unlock** is the way through —
  instead of failing with a raw git error.
- **GitDesktop's MCP server now speaks the current protocol revision.** Clients
  that negotiate the 2026-07-28 revision of the Model Context Protocol get
  correctly formed tool results, so newer agents connect to the server cleanly.
- **GitDesktop's MCP server now identifies itself by name.** Agents and MCP
  clients list the connected server as **GitDesktop**, at the app's own version,
  instead of the name and version of the underlying SDK.
- **Continuing a conflicted merge records just your merge message.** Git's
  `# Conflicts:` comment block stays out of the commit, so what lands — and what
  everyone reads on the forge — is the message you meant. GitDesktop cleans that
  message the way git's own editor flow does, so any line that *starts* with `#`
  is dropped from a merge message you wrote yourself; a `#` mid-line, like the
  issue reference in `Fix #42`, is left alone.
- Staged and unstaged diffs now get the same VSCode-fidelity syntax highlighting
  as every other diff surface for TSX, JSX, Rust, Astro, Svelte, and other
  TextMate-highlighted languages — including very large diffs, which now
  highlight off the UI thread.

## [0.6.1] - 2026-08-03

### Added

- **Keep updater notes in step with the release.** When a GitHub release carries a
  `latest.json` updater manifest, editing its notes offers to update the manifest's
  notes in the same save (on by default), so the "what's new" your installed apps
  show matches the release page. The manifest's version, dates, and platform
  signatures are left untouched.

### Changed

- **Room to write release notes.** The notes editor in the New release and Edit
  release dialogs now fills the dialog — replacing the short fixed box and its
  drag-to-resize handle — so a long release body is readable and editable at a
  glance in Write and Preview alike. The Edit release dialog is wider to match.

### Fixed

- A failed AI run no longer passes its error text off as a result: an outage or a
  usage limit that interrupts a review never gets posted to your PR, and one that
  interrupts a generation never lands in the commit-message or other drafts.
  Failed reviews land in **Activity & notifications** with the reason (automated
  ones with a one-click re-run), and posting a review that stopped part-way asks
  first.
- On Windows, AI-ignore patterns that use a backslash escape — the form a file
  whose name ends in a space needs — now hide that file from the staged and
  branch diffs sent to AI, matching how the rest of the app reads the same list.
- Your **AI ignore patterns** now cover **new (untracked) files** when a
  **branch name** is generated — in the app and over MCP — where their names
  previously reached the provider whatever your patterns said. Names that match
  are held back and counted in the prompt's hidden-files note instead.
- Branch-name suggestions in repositories whose remote isn't named `origin` now
  compare your work against that remote's branch instead of a possibly stale
  local copy of it.
- Base-branch detection now works in repositories whose remote isn't named
  `origin` (a clone made with `git clone -o <name>`), so compare views and
  generated branch names start from the right branch.
- Automated PR reviews no longer run twice right after a push, so a re-review
  costs one run instead of two.
- MCP tools that can replace or discard things you didn't list — assignees and
  reviewers, a milestone, a Jira assignee or label set, reviewer notes, a merge
  that auto-resolves conflicts — now carry a destructive hint, so a connected
  agent can ask first.
- Editing a release through the MCP server now keeps the `latest.json` updater
  notes in sync with the release notes, matching the in-app editor, so installed
  apps show the same "what's new" however the release was edited.
- A merged pull request's timeline now shows the commit it was merged as.
- Stashing selected files now tells you when there was nothing to stash, instead
  of reporting a stash that was never created.
- The MCP `stash_push` tool now says when the paths it was given matched nothing,
  so an agent can tell an empty stash from a successful one.
- Removing an ignore rule deletes exactly the rule you picked, even when another
  line in the same `.gitignore` differs from it only by a trailing escape.

## [0.6.0] - 2026-07-31

### Added

- Terminal settings gained a **Custom command…** mode — give a full command with a
  `{path}` placeholder (for example `wt -d {path}` or `tmux new-window -c {path}`) for
  multiplexers, wrappers, or any terminal the auto-detection doesn't know. The command
  runs shell-free, and macOS "Custom…" now also launches plain (non-`.app`) executables
  correctly.
- **Explore repositories.** A new full-page browser for finding a repo without knowing its
  URL, with **GitHub**, **GitLab**, and **Bitbucket** tabs, a search box, and a sort control
  (best match / most stars / recently updated). Before you type it shows **your own
  repositories** grouped by owner and a **Popular** star-sorted feed (GitHub & GitLab);
  typing searches all of GitHub (up to 1,000 results), all public GitLab projects, or your
  Bitbucket workspaces. Open a result for its README preview and **Clone** it, **Fork** it
  (all three providers, then clone the fork), **Star / Unstar** it (GitHub & GitLab), or
  view it on its host. Reachable from the welcome screen and the command palette, and fully
  keyboard-navigable.
- **Per-session isolation.** Pick **Worktree** or **Container** for a single agent session
  from the composer's **Options**, overriding your Settings → AI default for that one run
  (Best-of-N arms share the pick). Choosing a container checks readiness inline — Docker or
  Podman installed, the engine running, the agent image built — and keeps **Send** disabled
  until it is, naming what's missing and offering a jump to Settings where that's what it
  takes to fix it.
- **Link issues when you open or edit a PR.** The Create and Edit PR dialogs now have a
  **Linked issues** row (GitHub & GitLab, wherever the repo has an issue tracker):
  reference real repo issues that are auto-detected from your branch name and commit
  subjects, proposed for you when you **Generate** the description (from a grounded
  shortlist of your open issues), or added by hand. Toggle each between **Closes**
  (auto-closes the issue on merge) and **Relates to** — they're appended to the
  description as `Closes #N` / `Relates to #N` lines, and opening **Edit** peels any
  trailing ref lines back into chips (keyword preserved) and re-appends them on save, so
  the chips are the single editor for that block. **Local PRs** get the same row (create
  and edit), and their ref lines survive **promotion** verbatim to become real closing
  refs on the forge. On a **Bitbucket** repo with a **linked Jira project**, the row
  surfaces linked-Jira issues (`KEY-123`) as **mention-only** *Relates to* chips (Jira
  tickets are never closed from PR text).
- **Locate a moved repository.** Moved a repo on disk? The "no longer a git
  repository" notice now offers **Locate…** to point GitDesktop at the folder's
  new location — the entry keeps its alias, badges, and settings, and its app data
  (local PRs and issues, review history, automations, and any Jira link) follows the
  repo to its new home — alongside the existing Remove.
- **Reviews you run yourself now read the author's Notes for reviewers.** Until now only
  automated reviews saw them; the Review and Security audit buttons feed them to the model
  too. A new **Ignore author notes** toggle in the review panel sets them aside for a run,
  alongside the existing opt-outs for your previous review and external bot findings.
- **Queue a second AI review.** Run a code review and a security audit on the same
  pull request without waiting: start one while the other is streaming and it
  **queues**, then runs automatically when the first finishes. A chip shows what's
  up next (with **Dismiss** to drop it), and cancelling the running review still
  lets the queued one proceed.

### Changed

- The MCP `stage_files`, `unstage_files` and `stash_push` tools now read each
  entry as one exact file or directory, so an agent acting on
  `src/app/[slug]/page.tsx` no longer touches its neighbours alongside it — which
  for `stash_push` meant sweeping another file's uncommitted work out of the
  working tree. Pass `literal: false` on the call to use a git pathspec or glob
  such as `*.log`. The read-side `commit_diff` and `working_diff` tools' `path`
  argument now also matches exactly, as their descriptions always said.
- **AI reviews converge in fewer rounds** — a fuller first review, then fewer of them.
  A re-review now checks each applied fix's own hunks — and how the fixes interact — in
  the same round, and suggested fixes spell out what else they oblige you to touch, so
  one round's fix stops becoming the next round's finding. A problem repeated across
  files is reported once with every affected location, and everything the reviewer is
  confident about lands in the first review instead of trickling out over several.
- **General** re-reviews collect late-noticed polish in an explicitly non-blocking
  leftover list instead of letting it hold rounds open, and every re-review — general or
  security audit — wraps up in a line once nothing substantive is left. Decisions
  you recorded in the PR description or *Notes for reviewers* are respected for every
  kind of finding, and when a large diff crowds out GitDesktop's own earlier comments
  the review is told they were omitted rather than quietly losing the record.
- Agentic AI reviews now get 20 minutes before timing out (up from 10), and a new
  **Review timeout** setting under *Settings → AI* lets you raise or pin the limit
  for agent-CLI reviews.
- **Re-reviews end with a verdict** — every AI re-review, general or security audit, now
  closes with one of two explicit lines: `Verdict: blocking issues remain`, or
  `Verdict: no blocking issues — remaining items are non-blocking; merge when ready`.
  A round that resolved everything but noticed one nit used to read as another round;
  now it says which it is.
- **Reviews know where your docs live.** A general review is given the repository's
  documentation surfaces by path — README, changelog, changelog fragments, docs
  directories — so a user-facing change that leaves any of them stale comes back as one
  finding naming every affected surface, including ones the diff never touched, instead
  of one surface per round. Your **custom instructions** now reach reviews too — the
  global ones from Settings and a repo's own `.gitdesktop/instructions.md` — as
  conventions to judge the change against.
- **The opening comment now keeps a guaranteed share of the budget, not just its
  place in the queue.** Being kept rather than dropped only settles which comments
  make it in; how much of each one survives is decided earlier, and there the opening
  comment was treated as just another block — so on a long thread it was squeezed to
  the same per-comment minimum as a one-line "fixed in `<sha>`" reply. It is now
  allotted its share before the rest divide up what remains, and the decision-ledger
  distiller reads more of every comment on shorter threads.

### Fixed

- **AI ignore patterns now follow `.gitignore`'s matching rules.** A bare name
  matches at any depth (`secrets.env` also covers `config/secrets.env`), a bare
  folder name hides that folder's contents wherever it sits (`node_modules`), a
  leading `/` anchors a pattern to the repo root, and `*` stops at a `/`, so
  `docs/*.log` covers `docs/a.log` but not `docs/sub/b.log`. **Patterns you
  already have may hide more than they did:** saved lines carry no anchor —
  including every one *Exclude from AI* added — so a stored `notes.md` now hides
  each file of that name rather than only the copy at the root, and a stored
  `build` or `node_modules` now hides those folders instead of nothing at all.
  That only ever withholds more from a model, never less, but it's worth a look
  at your lists. *Exclude from AI* now writes anchored lines
  (`/src/config.ts`, `/vendor/`) that mean the one file or folder you picked,
  matching what *Ignore* writes to `.gitignore`. `!` re-include lines aren't
  supported.
- **Files with unusual names survive diff parsing.** git escapes a non-ASCII path
  like `café.txt` when it writes a diff, and GitDesktop skipped those files when
  splitting a combined diff into per-file sections — so such a file showed no
  diff in a pull-request or commit view, and was dropped from the diff sent for
  an AI review or a generated description rather than being weighed against your
  ignore patterns.
- Your **AI ignore patterns** are now honored by AI reviews — the ones you start
  from the PR panel and the automated ones alike, including the "changes since
  your last review" delta they build on — where the whole diff previously
  reached the provider. The prompt states how many files were held back rather
  than passing the diff off as complete, and if every changed file is excluded,
  nothing is sent at all. As everywhere else, a model that reads your repository
  itself isn't limited by these patterns — that's what **Agentic review** on a
  pull request turns on.
- An automation review claim left behind by a crashed or outdated app instance no
  longer blocks that pull request's review for other instances — a stale claim is
  reclaimed after 30 minutes instead of waiting for the 30-day sweep. The
  missed-review catch-up now works per review mode, so a failed general review is
  retried even when the security audit already ran.
- Your **AI ignore patterns** are now honored when generating the description
  for a pull request you're creating (local PRs included, and the MCP
  `generate_pr_description` tool), when generating a squashed commit's message,
  and when generating a reworded commit's message in Edit history — those paths
  previously sent the whole branch diff to the provider. The prompt states how
  many files were held back rather than passing the diff off as complete.
- **Generate from changes** now works on a branch whose work is already
  committed. Whenever the working tree can't describe the branch being named —
  it's clean, or you're renaming a branch you aren't on — it names the branch
  from that branch's own committed work instead: the diff and commit subjects
  vs. the default branch. That's exactly the case a rename usually needs.
  Applies in the app and to the MCP `generate_branch_name` tool and prompt, and
  when the button *is* disabled it now says why.
- Editing or deleting a commit comment while viewing a fork through the
  parent-repository (upstream) lens now targets the same repository the comment
  was created on, instead of failing against the fork.
- External AI-reviewer findings now fair-share the review-context budget instead of each
  being cut at a small fixed size, a trimmed finding says so explicitly, and the **Review
  context** size setting now reaches that section of the prompt.
- **File actions and views now use exactly the file you picked when its path
  contains `[`, `*` or `?`.** On a dynamic route like `src/app/[slug]/page.tsx`,
  staging, unstaging, discarding, stashing, ignoring, untracking, force-adding
  and taking one side of a conflict all act on that file alone. Those paths used
  to be handled as match patterns, so a neighbouring file could be swept in
  alongside the one you chose — most seriously, **discarding changes could throw
  away another file's uncommitted work**, and resolving a conflict could silently
  resolve a second file the same way. Reading is exact too: a file's history, and
  its diff in the working tree, in a commit, in a stash, or against another
  branch, no longer fold in a neighbour's commits and hunks. *Ignore* and
  *Exclude from AI* also write a working pattern for a name that ends in a
  space, which previously matched a different file and left the one you picked
  alone.
- Jira estimate fields no longer keep showing the "Enter a Jira duration" warning
  after the value refreshes from the server.
- AI re-reviews now read long GitDesktop-posted PR comments (context briefs, triage
  summaries) in full when the review-context budget has room — previously every such comment
  was silently cut to 1,500 characters no matter how much budget was free, so a reviewer
  could be handed a numbered list that stopped after item 2. A comment that still has to be
  trimmed now says so explicitly in the prompt instead of trailing off in a bare ellipsis.
- **Long review threads keep their recorded decisions.** When GitDesktop's own comments
  on a pull request substantially outgrow the review-context budget, the AI review now
  reliably distills them into a compact decision ledger — reading the complete comments
  rather than the already-trimmed ones, and giving an agent-CLI generation model the time
  it needs to finish — so refutations and "fixed in `<sha>`" notes survive a long thread
  instead of being cut away with the text.
- When a PR's own-comments context outgrows its budget, the opening context comment is now
  kept alongside the newest follow-ups instead of being the first thing dropped.
- Merging a repository's old app data — on relocate, or when older path-keyed
  records are folded onto its stable identity — no longer lets duplicate legacy
  records (including records without ids) through.
- Your **AI ignore patterns** now apply when you regenerate the description of an
  already-open pull request or merge request, not only when you create one.
  Excluded files are dropped from the forge's own diff before it reaches the
  provider, and the prompt states how many were held back rather than passing the
  diff off as complete; if every changed file is excluded, nothing is sent at all.
- The error shown when a history-rewrite operation is blocked by uncommitted
  changes no longer contains garbled characters — the dash renders properly.
- **Security audits no longer assume GitDesktop's own tech stack.** The audit prompt told the
  model, as fact, that the code in front of it was Rust and React, and applied exemptions
  written for that stack to every repository you audit. Anything reachable through
  environment variables or command-line flags was trusted outright (untrue for a server, a
  container, or a shared CI runner), and missing authorization was waved off in frontend code on
  the assumption that a separate backend was re-checking it. Each of those rules is now judged
  against the code actually under review, and an audit sizes up the change's own language, trust
  boundary, and existing validators first. **Prototype pollution** is now a named category too.
- **More vulnerability classes can actually be reported.** The audit's list of risk categories
  read as closed, so a real issue that fit none of its buckets — cross-site request forgery or a
  missing origin check, over-permissive CORS, clickjacking — had nowhere to be filed; the list is
  now explicitly open-ended. Memory-safety problems are also caught in the unsafe corners of
  otherwise-managed languages (Java's `sun.misc.Unsafe`, Swift's `Unsafe*Pointer`, a Kotlin/JNI
  boundary), and a value read from a cloned repository's own content and passed to a spawned
  command is no longer treated as trusted just because the tool runs on your machine.
- **Sharper severity and confidence on security findings.** *Critical* is now a severity that a
  finding can actually carry — remote code execution, code execution triggered by content you
  merely clone or open, full system compromise, or a mass data breach — where before it was
  referenced by the reporting rules but never defined, so the worst issues had nowhere to go but
  High. Confidence is now calibrated by what the reviewer actually saw, and the flat
  ">80% confident" rule that contradicted the severity-scaled thresholds is gone.
- Updating a single submodule whose path contains `[`, `*` or `?` now updates
  that submodule. It previously initialized and checked out a *different* one
  whose path happened to match, and left the one you asked for untouched.

## [0.5.2] - 2026-07-23

### Fixed

- The Settings **API key** field is now properly associated with its label, so
  screen readers announce the input and clicking the label text focuses it.
- Opening the diff of a generated or minified file (a `tsconfig.tsbuildinfo`,
  minified bundle, or source map that is one enormous line) no longer freezes
  the app: such files show a *generated or minified* notice with one-click
  **Show diff anyway**, and extremely long lines are shortened for display in
  every diff view.
- The fork badge, provider label, and **Leave fork network** row now appear on
  the first open after cloning a fork. Previously they could take a second open
  (or a visit to the repo list) to show up, and a repo's stored forge metadata
  briefly reset on every open.
- A failed AI review notification is no longer a dead end: the **Activity &
  notifications** inbox row now says why the run failed, and an automated
  failure offers a one-click **Re-run** right from the row.
- **Stash selected files** now captures only the files you selected.
  Previously any other *staged* changes were silently saved into the stash
  entry too (a `git stash push -- <paths>` limitation); your unselected staged
  and unstaged changes are now left exactly as they were.

## [0.5.1] - 2026-07-23

### Fixed

- Fixed cloning, fetching, pulling, and pushing **private Bitbucket** repositories
  over HTTPS failing with `could not read Password for '…@bitbucket.org': terminal
  prompts disabled` on macOS and Linux. GitDesktop now hands your stored Bitbucket
  API token to git's credential store over STDIN (never placed on the command line),
  so operations authenticate without a prompt wherever git has a credential helper —
  the system keychain on macOS, Git Credential Manager on Windows, or a configured
  helper on Linux. Cloning over SSH was unaffected.
- The task editor no longer warns that an interpreter "wasn't detected" when it's
  actually installed. Interpreters installed through a version manager (nvm/fnm for
  Node, and anything else that lives only on your shell's PATH) weren't found by the
  editor's quick check when GitDesktop was launched from the Dock or Finder on macOS
  — even though the task ran fine. The editor now confirms the selected interpreter
  the same way a run resolves it (via your login shell), so it shows the real path
  instead of a false "not detected" warning.

## [0.5.0] - 2026-07-22

### Added

- **Re-run a stopped automated review.** When an automation-triggered AI review or
  security audit is cancelled or fails, it now stays in the Activity popover under a
  **Stopped** group with **Re-run** and **Dismiss**, so you can retry exactly that run
  (and mode) without hunting for the commit or PR again. A failed automated run also
  lands a *review failed* notification in the inbox — matching manual runs — when
  automation notifications are on.
- **Create pull requests as drafts by default.** A new Settings → General toggle,
  **Create pull requests as drafts** (off by default), pre-checks the Create pull request
  dialog's *Create as draft* box so you can open PRs as drafts without remembering to tick
  it each time — still overridable per PR. Paired with *Review draft PRs when created*, a
  draft's automated first review then waits until you mark it ready.
- **See how long reviews take.** The Activity & notifications popover now shows a live
  elapsed timer on a running AI review, notes how long a stopped (cancelled or failed)
  automated run ran before it stopped, and the **Previous reviews** list shows each
  finished review's total run duration. The PR review panel also ticks a live elapsed
  timer beside Cancel while a review runs, and shows the total time it took once it's done.
- **Notes for reviewers.** Hand review context to the AI reviewer: an agent (or any
  MCP client with write access) deposits per-branch notes via the GitDesktop MCP, and
  the Create pull request dialog shows an optional **Notes for reviewers** field that
  pre-fills from that deposit for the head branch. On create the notes are posted as the
  PR's first comment and fed to the automated review as first-class context, so
  deliberate, documented decisions stop getting re-flagged. A new *Review draft PRs when
  created* automation setting (off by default) holds a draft PR's first review until it's
  marked ready for review.
- **Dedicated security-audit model.** Give AI security audits their own provider and model,
  separate from the general review model — e.g. a stronger model for audits and a faster one
  for everyday reviews. Toggle **Use a different model for security audits** under the review
  model in Settings → AI; left off, audits keep using the review model exactly as before. The
  choice applies to both automated audits and the **Security audit** button on a PR (an
  in-panel model pick still overrides both for that one run).
- **Tasks — save scripts and run them in-app.** A new **Tasks** tab (and a
  command-palette **Run a task…**) lets you register your own scripts — a release or
  build flow, say — and run them without dropping to a terminal. Point a task at an
  **existing script in the repo** (it runs the live file, so edits take effect on the next
  run) or write one **inline**; with an AI provider connected, **Generate** writes an
  inline script from a plain description, and **Analyze with AI** reads a script and fills
  in its name, description, and the arguments it accepts. Each task carries a description
  and default arguments (quoted values kept intact), documents its arguments
  `--help`-style, and a confirm-gated run lets you adjust the arguments per run. Runs
  happen in an **interactive** terminal in the repository's folder, so scripts that prompt
  you (a version to release, a yes/no) work and keep their colour; **Stop** kills the run
  and its child processes, **Rerun** starts a fresh one. Choose the interpreter — PowerShell,
  cmd, Git Bash, bash/sh/zsh, Node, Deno, Bun, Python, or Ruby, with the editor showing which
  it detected on your machine. Task definitions live in your app data
  and are never read from repository content, running is off until you enable it, and each
  task can ask for confirmation before it runs.
- **Themes.** Choose how GitDesktop looks in **Settings → Appearance**: **System**
  (follow your OS), **Light**, **Dark**, or a softer **Slate** — a cool, lifted
  blue-gray that eases eye strain on long sessions. Cycle themes from the command
  palette too.

### Changed

- CI run and job log lookups now thread ids as strings end-to-end, so they stay
  precise even above JavaScript's safe-integer limit (2^53). The MCP workflow
  tools accept a run/job id as either a number or a numeric string, so existing
  callers keep working.
- **Toggle a PR between draft and ready on every provider.** The pull-request footer's
  **Ready for review** / **Convert to draft** pair now works both ways on **GitHub**,
  **GitLab**, and **Bitbucket** — not just Bitbucket, and no longer one-directional. Both
  actions are also in the command palette, and the GitDesktop MCP `set_pull_request_draft`
  tool now covers all three providers too.

### Fixed

- Ignore and AI-exclude toasts now report how many patterns were actually
  added, rather than the size of the selection — so a fully-covered selection
  says everything was already ignored instead of claiming entries were added.
- **Publishing a draft release no longer clears its Latest status.** Publishing
  a draft from the app now follows GitHub's default and becomes the **Latest**
  release on publish, instead of being forced non-latest. The Edit dialog explains
  that Latest applies only to published releases rather than offering a toggle
  GitHub would silently ignore on a draft. The MCP `update_release` tool had the
  same issue and is fixed too.
- Fixed AI features failing when their input text contained an emoji near a size
  limit. When a prompt was truncated to fit its budget, the cut could split an
  emoji (a UTF-16 surrogate pair) and leave an invalid Unicode fragment that the
  model provider rejected ("unexpected end of hex escape" / "Invalid body") — most
  visibly breaking AI PR reviews when a bot review or prior comment contained an
  emoji, but the same flaw affected PR-description and commit generation, issue
  drafting, merge-conflict resolution, and repo/discussion prompts. Prompt
  truncation now respects character boundaries everywhere, so emoji are never split.
- User-facing copy no longer hardcodes "right-click": on macOS the in-app guide
  and branch-status tooltips now say **Control-click**, matching how context
  menus actually open on trackpads and swapped-button mice. References to "its
  right-click menu" are now the platform-neutral "context menu" — across the
  in-app guide, README, and marketing site.
- Terminal and editor auto-detection now works on macOS and Linux, not just
  Windows. Settings → Terminal / External editor populate with the terminals and
  editors you actually have installed (Terminal, iTerm, Warp, Ghostty, VS Code,
  Cursor, Sublime Text, Zed, Xcode, JetBrains IDEs, and more), and "Open in
  terminal" / "Open in editor" now honor the one you pick instead of always
  falling back to the system default.

## [0.4.0] - 2026-07-19

### Added

- **Exclude files from AI in flow.** Right-click a changed file to keep it out of
  AI context — new **Exclude from AI** actions (the file, its folder, or its file
  type, plus a bulk action for multi-selections) append to the repo's
  `.gitdesktop/aiignore`, creating the file (and the `.gitdesktop` folder) if
  needed.
- **Start a new branch from any base.** The new-branch dialog's **Base it on** picker is
  now a searchable list grouped into **Local** and **Remote** branches, so you can base a
  branch on any of them instead of only the current or default branch. Basing on a remote
  branch (e.g. `origin/epic/big-feature`) starts from the remote tip and leaves the new
  branch untracked, so its first push publishes it under its own name. Agents get the same
  option via the MCP `create_branch` tool's `noTrack` flag.
- **Keyboard shortcuts in the PR and issue dialogs.** Press **Ctrl/Cmd+Enter** from any
  field in the **Create pull request**, **Create local PR**, or **Edit title/description**
  dialog (for pull requests and issues alike) to submit it, matching the shortcut already
  used to send comments. When AI features are on, the **generate commit message** shortcut
  (Ctrl/Cmd+G by default) runs **Generate** for the title and description while a create or
  edit PR dialog is open.
- **Type-to-filter the author/label filter.** The pull-request and issue
  author/label filter now has a search box — start typing to narrow both the
  Author and Label sections, just like the branch switcher.
- **Detach from a fork.** The repository settings Danger zone now offers two ways
  to break a fork's ties: **Remove upstream remote** detaches your clone from the
  parent locally (the Fork/Upstream switcher and "Update from upstream" disappear;
  reversible by re-adding the remote), and **Leave fork network** detaches the
  repository from its fork network. On GitLab this happens right in the app
  (Owner-only — open merge requests to the parent are closed), while GitHub and
  Bitbucket link out to the provider's detach page. A **Re-check fork status**
  button refreshes the fork badge in place once you've done it.
- A **GitHub Actions** check that's still running in the pull-request view now shows
  its **current step** inline in the checks rollup, and a **live step checklist** when
  you expand it — real progress as the run advances, instead of an empty log skeleton.
- **PR timeline timestamps.** Every entry in a pull request's activity feed now
  shows when it happened — review-thread replies and pushed-commit groups (both the
  group header and each commit) gained relative timestamps that were previously
  missing — and hovering any timeline time reveals the exact local date and time.
- **Push a branch without switching to it.** From a branch's right-click menu in the
  branch switcher, push a branch that's ahead of its origin remote (**Push to
  _origin/…_**) or publish an unpushed one (**Publish branch**) — without checking it
  out. Works even when the branch is checked out in another worktree, since a push
  touches refs, never a working tree.
- New rebindable **Push to origin** shortcut (default **Ctrl+Alt+P** / **Cmd+Option+P**)
  pushes or publishes a branch to **origin** — the current branch, or, with the branches
  list open, the highlighted one. When there's nothing to push (diverged, up to date, or
  tracking a different remote), it says so instead.
- **New Settings → AI "Review context" size.** Auto fits the review prompt
  budget to the reviewing model's context window (probing Ollama models live), or
  pick Compact/Standard/Expanded manually.

### Changed

- Branch menu rows now show a branch's own push/pull state (↑ to push, ↓ to pull, plus
  markers for never-published and upstream-deleted branches) separately from its divergence
  vs. the default branch, which now reads `+N −M` with the default branch named — previously
  both rendered as identical ↑/↓ arrows, so being ahead of the default looked like unpushed
  work. Rows now span two lines — the branch name on its own line, the details below it —
  giving long branch names more room.
- The **Compare** tab's base-branch picker is now a searchable combobox: type to filter,
  archived branches are hidden, and each branch shows whether it's checked out in another
  worktree and — when it has diverged — how far it's ahead of and behind your current
  branch.
- The **Compare** tab now lives in the header's **More ▾** menu instead of the primary
  tab rail, keeping the rail focused on **Changes**, **History**, and **Pull Requests**.
  Its keyboard shortcut is unchanged.
- **Push a branch to any remote, not just origin.** Pushing a branch from the branch
  switcher now targets the branch's OWN remote — a branch tracking a fork's `upstream`
  is pushed there, not to origin. On a repo with several remotes, **Publish** offers a
  per-remote choice (one item per remote). The MCP `push` tool gains an optional
  `remote` parameter, and a bare `push {branch}` for a branch tracking a non-origin
  remote now correctly targets that remote instead of pushing to origin under the
  branch's own name.
- The header sync buttons are ordered **Fetch / Pull / Push** — mirroring the natural
  fetch → pull → push flow — and the ahead/behind counts appear directly on the **Push**
  and **Pull** buttons — making it clear which button acts on them — instead of in separate
  arrow badges.

### Fixed

- AI re-reviews now actually see the follow-up replies and triage decisions
  GitDesktop itself posted: review-thread replies GitDesktop posted (triage
  dispositions made through GitDesktop's agent/MCP tools) are harvested into the
  review context, the newest of GitDesktop's own PR comments win the context
  budget instead of the oldest, and when rounds accumulate past the budget the
  prior discussion is distilled into a compact decision ledger instead of being
  cut off.
- Repo-aware AI reviews and sessions run with the Claude CLI can now actually
  call the attached GitDesktop MCP tools. Previously the tools were exposed but
  never granted permission, so every call was denied in headless mode and the
  reviewer silently fell back to files on disk (losing full-diff, PR-metadata,
  and blame lookups); the read-only server's tools are now granted explicitly.
- Push, pull, fetch, and clone to private repos no longer fail with "Repository not
  found" when a stale credential in the system keychain (macOS Keychain, Windows
  Credential Manager) shadows your `gh`/`glab` sign-in — Git is now told to use exactly
  the signed-in CLI's identity for that host. Tag pushes, remote branch deletion, and
  fork PR pushes now authenticate the same way.
- The pull-request and issue **author/label filter** popup no longer overflows
  the window on repos with many authors — it now caps its height and scrolls
  internally instead of forcing the whole window to scroll.
- **Screen readers now announce every form field by name.** Labels across the app's
  dialogs and settings are programmatically associated with their controls (`Base it on`,
  select fields, the compare picker, and a dozen more), so assistive tech announces the
  field name instead of just its value — and clicking a label focuses or opens its control.
- Keyboard shortcuts owned by a visible surface no longer fall through to the underlying
  webview when that action is momentarily disabled — so Ctrl+P won't open a print dialog
  (nor F5 reload the app) when there's nothing to push or fetch. Shortcuts for surfaces
  that aren't on screen keep their native behavior. The Fetch, Pull, and Push buttons'
  tooltips now show their shortcuts, and expose them to screen readers.
- Pull requests you open **outside** GitDesktop — with the `gh`/`glab` CLI, on the
  web, or via a bot — now get their initial automated AI review too. Previously the
  *On pull request opened* automation fired only for PRs created through the app's own
  dialog, so externally-opened PRs got no first pass. The poller now catches up your
  own non-draft, recently-opened, unreviewed PRs and runs the review automatically.
- AI reviews no longer prepend the agent's streamed working narration ("I'll examine
  the code… let me check the call sites…") to the review body — the review is now the
  agent's final answer, and the narration is preserved under a collapsible **Thought
  process** disclosure. This applies to CLI and agentic HTTP reviews, automation-posted
  comments, and research report synthesis.
- Skipped CI checks (and neutral or stale ones) in a pull request's checks rollup
  now show as their own muted **skipped** segment instead of masquerading as
  amber **pending** — on GitHub and for GitLab's skipped pipeline jobs alike.

## [0.3.1] - 2026-07-17

### Added

- **In-app forge sign-in, reconnect & session health.** Sign in to GitHub (`gh`'s
  device-code flow) and GitLab (`glab --web`) without leaving the app — from the
  not-signed-in panels, **Settings → Accounts**, or the command palette; a terminal
  stays a fallback. GitDesktop now distinguishes an **expired or revoked session** from
  never-signed-in and passing network blips, badges the affected account with one-click
  **Reconnect**, and **warns before a token expires** — GitLab and GitHub personal
  access tokens, plus an optional Bitbucket token **expiry date** you supply. GitLab
  sign-in recommends the browser (OAuth) option, whose sessions renew themselves instead
  of forcing periodic re-login.

### Changed

- Refreshed frontend dependencies: security fixes in the HTML sanitizer (DOMPurify)
  and Markdown renderer (marked), a fix for streamed AI tool calls that could execute
  with incomplete arguments, smoother dialog exit animations, and a diff-view fix so
  inline widgets (like AI review comments) no longer have their text color forced by
  the library.

## [0.3.0] - 2026-07-16

### Added

- **AI generation can now run through your agent CLI.** Commit messages, PR
  descriptions, branch names, issue drafts, release notes, and repo descriptions
  can be generated by an installed agent CLI — **Claude Code, Codex, GitHub
  Copilot, or opencode** — using its own subscription login, no API key needed.
  Pick a CLI as your AI provider in **Settings → AI**. Generation stays
  prompt-only (the agent never explores the repo), and because it runs the CLI
  per request it's slower than an HTTP provider and draws on your plan's quota.
- **Code TODOs tab.** Scan your working tree for `TODO`, `FIXME`, `HACK`, `BUG`, and
  `XXX` comment markers (tracked and new-but-not-ignored files), grouped by file and
  filterable by text, path, or marker. Select one for a syntax-highlighted excerpt with
  blame attribution, then open it in your editor, copy its `path:line`, or promote it to a
  local issue (pre-filled with the comment and a `path:line` reference) that you can publish
  to GitHub or Jira.
- **Fork · Upstream lens for GitHub forks.** On a fork (a repo with an
  `upstream` remote), the **Pull Requests** and **Issues** tabs gain a
  **Fork | Upstream** switcher in the list toolbar — remembered per repo,
  defaulting to your fork. Switch to **Upstream** and the remote list, detail
  views, comments, reactions, and metadata pickers all read and write the
  **parent** repository (your local to-dos and Jira issues are untouched).
  Creating an issue under the Upstream lens opens it **on the parent**, with the
  dialog saying so plainly. Two palette commands, **Switch to fork view** and
  **Switch to upstream view**, flip the lens without the mouse. A fork with
  issues turned off now offers a one-click **Switch to upstream** to browse the
  parent's issues instead of a dead end.

### Changed

- Large diffs in TextMate-highlighted languages (Rust, TSX, Astro, Svelte, and
  other Shiki-rendered or custom-grammar languages) no longer lose their
  VSCode-fidelity highlighting past the size budget, in the read-only diff
  surfaces: commits and history, pull requests, branch compare, stashes, file
  history, session changes, and conflict resolution. They now tokenize in a
  background thread and fill in when ready, with standard highlighting shown in
  the interim.
- Opening a pull request now targets a repository explicitly. On a **fork** the
  create dialog lets you choose where the PR lands — your **fork** or the
  **upstream** repository (defaulting to upstream), listing the chosen
  repository's base branches; previously the target was left to `gh`'s implicit
  resolution. Labels and assignees aren't available when you open the PR on the
  upstream repository. Targeting the upstream repository requires an `upstream`
  remote; on a fork cloned without one, the create dialog now offers to add it.

### Fixed

- **Fixed over-eager AI label suggestions in generated PR descriptions.** The AI
  PR-description generator now weighs each label's stated purpose (its description),
  not just its name, and follows a conservative policy: for most changes the right
  outcome is one label or none. It no longer pushes rare process labels — changelog
  or release controls, triage states, and dependency-bot ecosystem labels (a
  language or tooling name a bot applies to dependency bumps) — onto ordinary code
  changes, suggesting them only when the change is precisely that case.
- On a GitHub fork, the app now consistently targets **your fork** instead of the
  parent repository. Previously the GitHub CLI's own auto-resolution preferred the
  upstream repo, so PR and issue surfaces (lists, detail views, comments, reviews,
  merges, labels, assignees, milestones, stars, reactions) and the PR-notification
  poller could silently act on the parent's data. They now all pin to the fork's
  own `origin`. This also covers the History tab: commit diffs and commit comments
  resolve against your fork, and a new commit comment is posted to your fork rather
  than the parent. Forks with issues turned off (GitHub's default for new forks) now
  show an informative "issues are disabled" notice instead of a failing retry.
  Repositories without an `upstream` remote are unaffected — the behavior there is
  identical to before.
- **Fixed private-repo Fetch/Pull/Push failing on a Finder-launched macOS app.**
  When the app was launched from Finder or the Dock, network operations against a
  private HTTPS repo could fail with "Repository not found" because git's
  credential helper couldn't find `gh`/`glab` on the minimal launchd PATH, so the
  request went out unauthenticated. Fetch, pull, and push now inject the forge
  credential helper with a resolved absolute CLI path, so authentication is
  deterministic regardless of how the app was launched.

## [0.2.3] - 2026-07-15

### Changed

- The MCP `list_pull_request_comments` tool and the AI PR review now emit
  leaner comment payloads, omitting always-empty default fields (avatar URL,
  state, permalink, minimized flags, and review id) from each comment and
  review thread — the same JSON both consumers read, so agent runs and reviews
  spend fewer tokens on empty fields.
- Remote (HTTP) MCP servers now surface the same allowed-hosts affordance as
  custom AI provider URLs: the add/edit dialog shows an advisory note under a
  URL whose host isn't on your AI allowlist, with a one-click **Allow host**,
  and the MCP servers list flags such a server with a **host not allowed**
  badge. It's advisory only — nothing is blocked or disabled, and existing
  servers keep working — a reminder that the CLI connects to that host outside
  GitDesktop's AI host allowlist.
- Merging a pull request in the app now kicks off a background fetch (with
  prune) right after the merge succeeds, so branches, ahead/behind counts, and
  history reflect the merge immediately instead of staying stale until you
  click Fetch. On a merge that deletes the head branch, the prune also drops
  the now-stale remote-tracking ref.

### Fixed

- The blame view now announces as a structured list to screen readers, so each
  line is read as an item with its position (line 12 of 340) instead of an
  unstructured run of text.
- History commit avatars now fall back to a GitHub author's real avatar instead
  of their initials when their commit email isn't a GitHub no-reply and has no
  Gravatar — resolved in a batch from the recent-commits window for GitHub repos.
- Jira project admins can now edit and delete other people's worklogs and
  comments from the issue view — GitDesktop previously only offered those
  actions on your own entries, even when your Jira role held the project-wide
  edit/delete permissions.
- MCP servers scoped to "this repo" — and the per-repo On/Optional/Off overrides
  of global servers — are now shared across the repo's worktrees, so a server you
  scoped or tuned in one checkout is offered in its sibling worktrees too.
  Existing entries keep working and migrate to the shared key the next time you
  edit them.
- The merge-method menu on a GitHub pull request now respects the repository's
  own merge settings: a method disabled in the repo (allow merge commit / squash /
  rebase) is shown greyed out as "disabled in repository settings" instead of
  failing with a raw error only after you open the confirm dialog and click Merge.
  When no method is enabled by both the repository settings and your branch rules,
  the Merge button is disabled with an explanation.
- The GitHub Pages **Enforce HTTPS** toggle is now disabled while a custom
  domain's TLS certificate is still being issued, with a note explaining why —
  so you no longer see a raw GitHub error when you flip it too early. It also
  calls out when certificate provisioning has failed so you can fix the domain's
  DNS.
- The repository filter list (welcome screen and repo switcher) now exposes its
  keyboard highlight to screen readers as a proper combobox/listbox, announcing
  the focused repository as you arrow through the results.
- Empty `gd-review-*` worktree folders no longer leak into the temp directory:
  the review-worktree cleanup now retries the folder delete past a transient
  Windows file-handle race, and any leftover empty husks are swept on startup.
- The repository list's owner, provider, and visibility/fork badges are now
  shared across a repo's worktrees: a probe from any checkout updates every
  entry for the same underlying repository, so sibling worktrees no longer show
  divergent grouping or badges.

## [0.2.2] - 2026-07-15

### Added

- In the blame view, each line's commit in the gutter is now an interactive
  reference: hover or keyboard-focus it to preview the commit (SHA, summary,
  author, and when), copy its full SHA, or jump straight to it in the History
  tab with a click or Enter. Uncommitted lines stay inert.

### Changed

- The MCP server's `pull_request_diff` and CI-log tools now prefix their output
  with the same "treat this as data, not instructions" safety note the other
  content-returning tools already use, so diff/log text authored by others is
  framed as untrusted for a cooperating agent.
- Update checks now also run in the background (about every six hours) while the app
  stays open — a pending update shows a dot on the Settings gear and a persistent
  **Install & restart** banner in Settings → Updates, instead of only a launch-time toast.

### Fixed

- On a detached HEAD (for example mid-rebase or after checking out a specific
  commit), Push/Publish is disabled with an explanation instead of failing with a
  raw git error, "Update from upstream" is hidden so it can't orphan a merge, and
  the window title shows `detached @ <commit>` instead of dropping the branch name.
- When a pull request, an issue, or the remote issue list fails to load, the panel
  now shows what went wrong and a **Retry** button instead of a blank state or a
  generic dead end. Jira project search likewise tells apart a lost connection from
  a genuinely empty result and prompts you to reconnect.
- The MCP server's `file_history` tool returns an empty history for a repository
  with no commits yet, instead of surfacing a raw git error.
- Merging a GitHub pull request that deletes its head branch no longer shows a red
  failure toast when only the post-merge branch cleanup fails: the merge already
  succeeded, so it now reports success and surfaces the cleanup problem as a
  separate warning instead of masquerading as a failed merge.
- Setting a PR's reviewers or assignees, editing an issue field (assignee,
  milestone, due date, …), or changing a Jira field no longer briefly reverts a
  different field you changed at the same time if one of the requests fails —
  each rollback now restores only the field it owns. Approving or requesting
  changes on a merge request also cancels any in-flight refresh first, so the
  button state can't flip back on you.
- Busy pull requests no longer silently drop comments: Bitbucket PR conversations
  now read every page of comments (previously capped at one), and GitHub review
  threads with more than 50 replies now load the full reply chain instead of
  truncating at the first 50.

## [0.2.1] - 2026-07-15

### Fixed

- Auto re-review (pr-sync) automations now fire even when the repository isn't
  the one currently open — GitDesktop keeps watching recent repositories that
  have a re-review rule, so pushing and switching repos no longer delays the
  review until you switch back.
- **macOS: GitHub and Git are found when launched from Finder or the Dock.** A
  GUI launch doesn't inherit your shell's `PATH`, so a Homebrew-installed `gh` or
  `git` used to read as "not found" everywhere except the About screen — breaking
  clone, pull requests, issues, and other GitHub features. GitDesktop now finds
  these tools the same way the About screen already did.
- Creating a local PR from an agent session or the Compare tab no longer leaves
  the dialog stuck open (and impossible to close) after the PR is created — the
  app now switches to the new PR with the dialog closed, as intended.

## [0.2.0] - 2026-07-14

### Added

- **Per-repo custom agent container image.** A repository can now add extra tools to its
  containerized agent sessions — e.g. Playwright for browser tests — by committing a
  `.gitdesktop/agent.Dockerfile` that starts `FROM gitdesktop-agent:latest`. GitDesktop
  builds it into a per-repo image (layered on the managed agent base) and runs that repo's
  container sessions and Test shell in it. Manage it under **Settings → AI → Agent session
  isolation**: a status line shows whether the custom image is built, **Review & build**
  shows the Dockerfile and asks you to confirm before building (the build runs the file's
  commands, so it never happens automatically — the guard for a cloned repo you don't fully
  trust), and **Add custom tools…** scaffolds a starter Dockerfile for you to edit and commit.
- **Bitbucket Cloud (read).** Connect Bitbucket in **Settings → Accounts** with an
  **Atlassian API token** (created at id.atlassian.com, used with your Atlassian
  account email; stored in your OS keychain), then **browse & clone** your Bitbucket
  repositories and read **pull requests** (diffs, comments, build statuses) and watch
  **Pipelines** with step logs — all in the same panels as GitHub and GitLab. Bitbucket
  has retired its native issue tracker (issues now live in Jira), so issues aren't shown
  for Bitbucket repositories.
- **Bitbucket Cloud pull request & Pipeline actions.** Beyond reading, you can now act on
  Bitbucket Cloud from GitDesktop: **comment**, **decline**, **merge** (merge commit,
  squash, or fast-forward, with an optional delete-source-branch), **edit**, **create**
  (drafts included), and **approve/unapprove** pull requests, plus **rerun**, **trigger**
  (with variables), and **stop** Pipelines. Add the `write:pullrequest:bitbucket` and
  `write:pipeline:bitbucket` token scopes in **Settings → Accounts** to enable them.
  Reopening a declined PR isn't available — a Bitbucket platform limit.
- **Bitbucket Cloud PR reviews & drafts.** Bitbucket pull requests gain the rest of the
  review flow: **request changes** as a true toggle (click again to revoke — unlike
  GitLab, Bitbucket's revoke works on every plan; approving also clears it), a
  **reviewers picker** that lists your workspace members (minus the PR author, whom
  Bitbucket won't accept as a reviewer), and a both-ways **draft toggle** — mark a draft
  **ready for review** or convert a ready PR **back to draft**.
- **Bitbucket Cloud publish, Insights & repository settings.** Three more Bitbucket
  surfaces come online. **Publish a local repo** — a repo with no remote can be published
  to Bitbucket from the sync bar's **Publish repository…** (or the not-ready panel): pick a
  **workspace**, give it a name (which becomes the URL slug), optionally a description,
  website, and public/private, and GitDesktop creates the repo, adds it as `origin`, and
  pushes the current branch. **Insights** now works on Bitbucket repos — the local-git
  charts, a **Pipelines** duration and success-rate chart, and a *More on Bitbucket* card
  that links out to Commits, Branches, and Pipelines (the GitHub-only community, traffic,
  and dependencies cards stay hidden). And **repository settings** (for a repo you admin)
  manage a Bitbucket repo end to end: **General** (description, website, language, fork
  policy, default branch), **Default reviewers** (from your workspace members), **Branch
  restrictions** (prevent pushes / force-pushes / deletion, restrict merges, require
  approvals / passing builds / resolved tasks, by glob pattern), pipeline **Variables**
  (secured supported, with an enable-Pipelines toggle) and **Schedules** (cron, enable /
  disable, delete), **Webhooks** (create / edit / delete with an event checklist — Bitbucket
  has no delivery-log API, so there's no deliveries view), and a **Danger zone** (rename,
  which updates your local `origin` remote automatically; change visibility; transfer via a
  link out to Bitbucket; and delete — Bitbucket has no archive).
- **Bitbucket Cloud PR tasks, custom pipelines, deployments & create-time reviewers.** Four
  more Bitbucket surfaces. A Bitbucket pull request now has a **Tasks** checklist in its
  conversation view — add, edit, resolve/unresolve, and delete tasks, with a completion
  progress bar, an "N open tasks" chip in the PR header that jumps to the list, and
  comment-attached tasks that link back to their comment (read-only once the PR is closed or
  merged). The **Run pipeline** dialog gains a **Pipeline** picker on Bitbucket repos whose
  `bitbucket-pipelines.yml` defines custom pipelines (`pipelines.custom.*`) — run the
  branch's Default pipeline or a named custom one, with the same variables. **Repository
  settings → Pipelines → Deployments** lists the repo's **deployment environments**
  (read-only, with tier and not-yet-used / admin-only hints and a *Manage on Bitbucket…*
  link out), and the Insights *More on Bitbucket* card gains a **Deployments** link.
  Finally, the **Create pull request** dialog lets you pick **reviewers** up front (an empty
  selection keeps Bitbucket's default reviewers).
- **GitLab time tracking.** Track time on a GitLab issue or merge request without
  leaving the app: set an **estimate** (e.g. `3h`) and log **spent** time (e.g.
  `45m`, or subtract with `-15m`), with a progress bar and an "over" note when
  spent exceeds the estimate. Issues show it in the side rail; merge requests show
  a compact clock summary in the header that opens the same controls in a popover.
- **GitLab related issues.** Link a GitLab issue to other issues in the project
  right from its side rail — pick one from the inline search, open a linked issue,
  or unlink it. Read-only once the issue is closed.
- **Play manual GitLab jobs.** A manual pipeline job — one that waits for a manual
  trigger — now shows a **Run job** button in the pipeline detail view that plays
  it, so you don't have to switch to GitLab to start it.
- **GitLab auto-merge.** Arm merge-when-pipeline-succeeds from the merge request
  view while a pipeline is running — the merge menu offers auto-merge (merge or
  squash) variants, and once armed the footer shows an "Auto-merge enabled"
  indicator you can cancel in place. GitLab merges it for you when the pipeline
  passes.
- **PR notifications & remote pr-sync on GitLab and Bitbucket.** The background PR
  poller — OS notifications for pull requests opened, merged, or closed, and the
  **remote pr-sync** automation that re-reviews an open remote PR when its head
  advances — now works on GitLab and Bitbucket repositories, not just GitHub. (Check
  and review-decision notifications stay GitHub-only for now: GitLab and Bitbucket
  don't report a check rollup or approval state in the list responses the poll uses.)
- **Copy the branch name or HEAD SHA.** The repository menu (and command palette)
  gained two clipboard actions alongside "copy the repo path": **Copy branch name**
  copies the current branch, and **Copy HEAD SHA** copies the full commit SHA of
  `HEAD` — each with a quick confirmation toast. Each disables when its value
  isn't available: Copy branch name on a detached HEAD, and Copy HEAD SHA in a
  fresh repo with no commits yet.
- **GitLab, in the same panels.** GitDesktop now speaks GitLab as well as GitHub,
  through the **GitLab CLI (`glab`)** — same delegated-auth model as `gh`, no tokens stored.
  Point the app at a GitLab repo (or **browse and clone your GitLab projects** from the
  **GitLab** tab in the clone dialog) and the **Pull Requests** panel lists its **merge
  requests** right alongside any local PRs — open and closed/merged, searchable and
  filterable. Open one for the description, comments, commits, and a syntax-highlighted
  **diff** (plus an "Open on GitLab" link) — and **comment** on a GitLab MR,
  **close / reopen** it, **edit its title and description**, **approve / unapprove** it
  (a GitLab reviewer action, with the
  approval count shown inline), **request changes** (the blocking reviewer state — the app
  adds you as a reviewer if needed and posts your drafted comment alongside; approving
  clears it), **react with emoji** on the description and comments (GitLab's award
  emoji, the same reaction bar as GitHub), **merge** it (merge or squash, optionally deleting the
  source branch — guarded so it never merges a head you didn't see), and edit its **labels**
  and **assignees**. The **AI Review tab** works on GitLab MRs too — run a code review or
  security audit of the MR diff and post it as a comment.
  You can also **create a merge request** right from the app (the New menu, the command
  palette, or the Compare tab) — it pushes your branch and opens the MR, draft included, and
  the Compare tab now spots an **existing open MR** from your branch and offers **View**
  instead of a duplicate **Create**. The **Issues** panel speaks GitLab
  too — its issues (open and closed) next to your local issues, and an issue view with the
  description, comments, and a side rail of labels, assignees, and milestone — with GitLab
  issue **writes**: **comment**, **close / reopen**, **edit the title and description**,
  **react with emoji**, editing **labels**, **assignees**, and the **milestone**
  right in that side rail, and **creating issues** (with labels, assignees, and a
  milestone) from the same
  dialog GitHub uses. Publishing a **local** issue or PR to GitLab works too. The
  **Actions** panel covers GitLab **CI pipelines** — the run list, a branch CI badge, a
  pipeline view with its **jobs** (status, durations, and per-job **logs**), plus the
  actions: **cancel** a running pipeline, **retry** a failed or canceled one, and
  **run a fresh pipeline** on any branch or tag with optional **CI/CD variables**. The
  **Tags** panel manages GitLab **releases** too — alongside your local tags: read the
  notes, the Latest badge, and asset links (open in browser), and **publish**, **edit**,
  and **delete** releases, **upload** files as asset links, and remove them (GitLab has no
  draft/pre-release toggles — it picks the latest release itself). The repository menu
  speaks GitLab too — **View on GitLab**, **star / unstar**, a **Fork on GitLab** link,
  and "Create issue on GitLab" — and you can **publish a local repository to GitLab**:
  the publish dialog (and the sync bar's Publish button) now offers **GitHub or GitLab**
  when both CLIs are signed in, creates the project, adds it as `origin`, and pushes.
  **Insights** rounds it out: the local-git charts always worked, and the CI card now
  charts **GitLab pipeline durations and success rate** (the GitHub-only cards —
  community, traffic, dependencies — hide, with GitLab's web-only analytics linked
  instead). GitHub repositories are
  completely unaffected.
- **Self-managed GitLab.** Everything above now works on your own GitLab instance,
  not just gitlab.com — sign `glab` in to the host (`glab auth login --hostname …`)
  and GitDesktop recognizes repositories on it automatically, labels them
  correctly ("View on GitLab"), and routes every read and write through your
  per-host `glab` credentials.
- **GitLab issue lock, move, and delete.** The issue view's "More actions" menu now
  works on GitLab: **lock / unlock** the conversation (GitLab locks without a
  reason, so there's no reason submenu), **move** the issue to another project you
  have access to (with project suggestions; the original closes with a "moved"
  marker), **duplicate** it, and **delete** it (Owner-only, type-to-confirm).
- **GitLab project settings.** The repository-settings dialog now manages GitLab
  projects end to end: **General** (description, topics — AI-generate works here
  too — default branch, per-feature access levels with proper
  everyone/members-only/disabled tri-states, merge method, squash policy, and the
  merge checks), **Members** (add/re-role/remove by username, with inherited group
  members shown read-only), **Webhooks** (create/edit/delete with per-event
  triggers and a secret token, send a test event, and debug with the **delivery
  log** — request/response payloads and one-click **re-send**), **CI/CD
  variables** (add/edit/delete, protected and masked flags), and the **Danger
  zone** (rename with path redirect, archive/unarchive, visibility, transfer to
  another namespace, delete — Owner-only actions explain themselves when you're
  a Maintainer). Gated by your actual GitLab role, straight from the repository
  menu.
- **GitLab protected branches.** Manage protected branches from repository
  settings: protect a branch or wildcard with per-rule push/merge access levels
  and a force-push policy, toggle force push in place, and unprotect — rules
  inherited from a group show read-only.
- **GitLab issue due dates and confidential issues.** Two GitLab-unique fields
  in the issue view's side rail: a **due date** (type a date and press Enter or
  pick from the calendar; one click clears it, and an open issue past its date
  reads **Past due**) and a **confidential** toggle that hides the issue from
  non-members. GitLab-only — the rail on GitHub repositories is unchanged.
- **A browsable, persistent Agent sidebar.** Several quality-of-life upgrades to the Agent list:
  the **activity log now survives a restart** — reopening the app no longer drops a session's,
  plan's, or research run's **step-by-step tool log** (the full interleaved transcript of reads,
  edits, commands, and web is persisted, not just the flat prose). Every entry now carries a
  **GitHub-style `#N` identifier** (a stable, global number) shown on its row, so an entry can point
  at what it became — a research run shows the plan it turned into (*Turned into plan #12*), and a
  plan shows the session that implemented it (*Implemented · Ready to review #10*). Each row also shows its
  **provider · model** (e.g. `Codex · gpt-5`) for browsing by agent, and **right-clicking a row**
  opens a context menu of its actions — Open, Resume/Keep/Discard a session, Save/Copy/Turn-into-Plan
  a research report, jump from a plan to its session or file it as a local issue, and so on.
- **See every step the agent takes — now with inline diffs.** The agent surfaces (Delegate, Plan,
  Research) show the agent's work as one **step-by-step transcript** — each file it reads, edits,
  searches, command it runs, and page it fetches, interleaved with its narration in the order it
  happened (the way Claude Code and the VS Code agent read). In a write **session** you can now
  **expand any edit step to see that file's diff inline** — the file's cumulative change in the
  session, syntax-highlighted, without leaving the conversation. (Read-only Plan and Research don't
  edit, so their steps stay informational.)
- **Research mode — Brainstorm & Deep research.** A new read-only, web-enabled agent mode in the
  **Agent** tab, sitting upstream of Plan. **Brainstorm** surveys the web and your repo and surfaces
  several distinct directions with prior art; **Deep research** investigates one direction in depth
  and streams a **cited** report — rendered right in the app, never bounced to an external editor.
  The two are **one switchable mode**, not separate sessions: start in Brainstorm to widen your
  options, then **switch to Deep research from the follow-up composer** to flesh out the direction
  you chose — the whole conversation carries over (just like switching a model mid-session). When
  you're happy, hand a report **straight to Plan** or **save** it as a local Markdown file (written
  to `.gitdesktop/research/` for you to review and commit — never committed automatically). Keep
  refining with follow-up messages; several runs go side by side. Read-only throughout: it searches
  and reads, but can never write. Runs on **any agent** — Claude, Codex, GitHub Copilot, or
  opencode — each using its own native web search and fetch (opencode's web *search* needs its Exa
  integration enabled; web *fetch* always works).
- **Custom & LAN AI servers, with an allowed-hosts list.** You can now point GitDesktop at an
  Ollama (or any OpenAI-compatible) server running on **another machine on your network** — not
  just `localhost`. Set the server's URL under **Settings → AI** (now available for the review
  model too, not only generation), then allow its host in the new **Allowed hosts** list — or
  just click **Allow host** on the inline prompt that appears when you enter a URL that isn't
  permitted yet. Built-in providers and `localhost` are always allowed; everything else must be
  on your list, which is the gate the app enforces before every AI request — so a typo or a
  compromised page can't quietly reach an arbitrary server.
- **Advanced merge tooling.** The **Merge into current** picker now **predicts the merge before
  you run it** — a calm status line shows *fast-forward*, *already up to date*, *clean merge*, or
  *which files will conflict*, computed in memory with `git merge-tree` (it touches nothing). Two
  options join it: **Always create a merge commit** (`--no-ff`), and an **On conflict** strategy —
  *Stop and let me resolve* (default), *Prefer current branch* (`-X ours`), or *Prefer incoming
  branch* (`-X theirs`) — that auto-resolves conflicting hunks in one side's favor, clearly
  cautioned that the other side's conflicting changes are dropped (and the preview then reframes to
  "N files auto-resolved"). Degrades quietly on older git. GitHub Desktop has none of this.
- **Interactive rebase — "Edit history".** A new **Edit history…** item in the History
  context menu opens an editor over your unpushed commits where each commit gets a per-row
  action — **pick**, **reword**, **squash**, **fixup**, **edit**, or **drop** — plus **↑/↓
  reorder** and inline message editing (reword loads the full original message and can regenerate
  it with AI). A live "Result: N commits" footer shows what you'll end up with. Edit-free plans
  run the **atomic** conflict-safe replay engine (any conflict rolls everything back untouched).
  Choosing **edit** instead starts a real, resumable rebase that **pauses at that commit so you
  can amend its contents** — the Changes banner reads "Rebase paused — amend… then Continue", you
  amend with the normal stage/commit flow, and Continue/Abort finish it (conflicts on this path
  are resolvable, not rolled back). It refuses a dirty tree, merge commits, or already-pushed
  history. The quick **Squash N commits…** multi-select shortcut stays; the standalone Reorder
  dialog is folded into the editor. GitHub Desktop has no equivalent.
- **GitHub Enterprise support.** GitDesktop no longer assumes `github.com` — every GitHub
  feature runs through `gh`, which detects each repository's host from its remote, so an
  Enterprise Server repo (`github.acme.com`) gets the same pull requests, issues, Actions, and
  repository-settings features once you've signed in with
  `gh auth login --hostname your.github.example`. **Settings → Accounts** now groups signed-in
  accounts by host and switches the active account **per host** (a single-host user sees the same
  flat list as before); author avatars, profile links, and the `gh auth refresh` scope hints all
  resolve on the repo's actual host. Unlike GitHub Desktop, no separate Enterprise sign-in flow —
  it follows whatever hosts you've added to `gh`.
- **Auto-fetch (background sync).** GitDesktop now keeps the open repo's view of its remote
  current on its own: an opt-out periodic background `git fetch` (Settings → General; on by
  default, every 5 / 10 / 15 / 30 / 60 minutes) runs while the window is focused, plus once when
  you return to the app or open a repo and it's been at least one interval. It's quiet — no
  toasts, the Fetch button just spins, and its tooltip shows when the repo was last fetched. It
  only updates remote-tracking refs, so the behind-count and incoming commits stay fresh **without
  ever pulling, merging, or touching your files** — pushing and pulling stay manual.
- **Conflict resolution, in-app.** Selecting a conflicted file no longer shows an empty pane —
  it opens a **conflict editor**: the file rendered with each conflict region called out as
  **Current (ours)** over **Incoming (theirs)**, with **Accept current / Accept incoming /
  Accept both** on every region, or whole-file **Accept all current / Accept all incoming** and
  **Open in editor** in the header. Resolve as granularly or as bluntly as you like; the file is
  marked resolved automatically once the last conflict is gone. Works with AI off.
- **AI conflict resolution.** The same editor's **Resolve with AI** asks your model to merge a
  file: it streams a proposal you review **as a diff** against your side (flip to the full
  proposed file or the *ours* / *theirs* / *base* versions), then **Accept & stage** applies it —
  nothing is written until you accept; **Regenerate** retries, **Discard** drops it. The conflict
  banner's **Resolve all with AI** walks every conflicted file in turn. It uses your configured
  **Review** model, so it runs on any provider including local Ollama and keyless Claude Code /
  Codex agents, honors your AI ignore patterns, and is hidden entirely when AI features are off.
  Unlike GitHub Desktop's Copilot-only equivalent, there's no subscription or sign-in lock-in.
- **Worktree manager.** A new **Worktrees…** dialog (repository ⋯ menu, or the command
  palette) lists the repo's linked worktrees and lets you **create** one (a new branch
  from any base, or an existing branch, checked out into its own folder), **open** one to
  switch the active repository to it, **rename** one, **lock / unlock** one (with an optional
  reason, to guard it from accidental removal — handy for a worktree on a removable or network
  drive), and **remove** one safely (the branch is kept; a worktree with uncommitted changes
  asks before force-removing). A **Repair links** action re-connects worktrees after you've
  moved or renamed the repository folder. The **branch
  switcher** is worktree-aware too: a branch already checked out in another worktree is
  badged, and selecting it offers to open that worktree instead of failing. Worktrees let
  you work on several branches at once without stashing or switching, and the ones AI agent
  sessions use internally stay hidden and protected — you can't list, rename, or delete them
  by accident.
- **Use GitDesktop as an MCP server.** GitDesktop can now *be* a Model Context Protocol
  server, not just consume them. A new **Use GitDesktop as an MCP server** panel in
  **Settings → MCP servers** shows a ready-to-paste config snippet that points any external
  MCP client — Claude Desktop, Cursor, Claude Code — at this repo. The app runs as a
  **read-only** stdio server (`gitdesktop mcp --repo <path>`) exposing ~20 git & GitHub tools
  (status, log, diffs, blame, branches, file history/read, PRs, issues, CI logs), so an agent
  can *understand* a repository without changing it.
- **MCP servers for agent sessions (Claude, host).** A new **Settings → MCP servers**
  panel lets you register Model Context Protocol servers — local (stdio) or remote
  (HTTP), with environment variables / headers and **secrets kept in your OS keychain**
  — and a new **MCP** picker in the agent composer opts a session into the ones you
  choose. A Claude session passes *only* the servers you picked, in strict mode, so a run
  never inherits other MCP servers on your machine; with no servers registered, nothing
  changes. Don't have any yet? **Browse** opens the official Model Context Protocol
  registry right in the panel — search it and add a server in a click. Each result shows
  signals to **vet a server before adding it**: GitHub **stars** and activity, weekly **npm
  installs**, deprecation status, the source repo, and — expanded — exactly **what it runs
  or connects to** and which secrets it needs. Browse has two sources you can toggle
  between — the **official registry** and **GitHub** (repositories tagged `mcp-server`,
  ranked by stars, with the same vetting signals; ones with a manifest add cleanly, others
  arrive marked *needs setup*). Added servers still land disabled for review.
  Already have servers set up? **Import** pulls them in from the open repo's
  `.mcp.json` or your global Claude config — reviewed, started disabled, with any secret
  values moved to your keychain (the source files aren't touched). Each server is **scoped
  Global or to a specific repo** (import sets this from where it came from), so a repo's
  servers only show up in that repo's sessions and the registry stays tidy. And a shared
  **global server can be tuned per repo** — set it **On**, **Optional** (available but off
  by default), or **Off** for the repo you're in, or leave it on **Default** to follow the
  global setting. ([design](docs/mcp-agent-sessions-tier1.md).)

- **MCP servers for Codex (container sessions).** Codex agent sessions can now use your
  registered MCP servers too — in **container** isolation. (Host Codex can't approve MCP
  tool calls non-interactively — an upstream limitation — but a container session bypasses
  approvals safely because the container *is* the sandbox.) The composer's **MCP** picker
  now appears for Codex and tells you to switch to container isolation if you're on host;
  it offers **local (`stdio`) servers** (Codex's remote-MCP config can't carry the arbitrary
  headers our HTTP servers use). Your picks are written into the session's sandboxed Codex
  config — secrets stay in the OS keychain, never in the command line — and, because a
  container's Codex home is clean, the session sees *only* the servers you picked.

- **MCP servers for Copilot and opencode (host sessions).** Your registered MCP servers
  now work on **GitHub Copilot** and **opencode** host sessions too — alongside Claude on
  the host and Codex in a container. The composer's **MCP** picker appears for both (local
  `stdio` *and* remote HTTP servers), and your picks are handed to the CLI for that session
  only — secrets stay in your OS keychain, never on the command line. Both CLIs approve the
  servers' tools automatically, so a non-interactive run never stalls on a prompt; Copilot
  and opencode layer your picks onto their own config, while Claude alone runs in strict,
  only-these mode.

- **MCP servers in container sessions, for every agent.** Your registered MCP servers now
  work in **container** isolation for **Claude**, **Copilot**, and **opencode** too — not
  just Codex. Each session's picks are written into the agent's config *inside* the sandbox
  (secrets stay in your OS keychain, never on the command line), so the servers run in the
  container alongside the agent. A shared **npm cache** means an `npx`-based server is
  downloaded once and reused across turns and sessions instead of re-fetching every run.
  You pick servers from the composer the same way whether a session runs on the host or in
  a container. (Tip: a Claude server takes a few seconds to connect inside a fresh
  container, so the very first thing in a turn may not see it yet — it's there once the
  agent gets going.)

- **Change a session's MCP servers mid-conversation.** The composer's **MCP** picker now
  appears on an active session too, not just a new one — toggle servers on or off and the
  new selection applies from your next turn (and survives a reload).

- **MCP servers in best-of-N runs.** The composer's **MCP** picker now appears in best-of-N
  mode too — your selection is **shared across every arm**, so each agent attacks the task
  with the same tools (a fair comparison). Each arm automatically drops any server its own
  agent or isolation can't use.

- **GitHub Pages config, in the app.** A new **Pages** tab in repository settings: enable
  Pages from a branch + folder or via **GitHub Actions**, see the live URL and build
  status, change the source, set a **custom domain**, **enforce HTTPS**, and disable the
  site. Part of the org/repo governance buildout.

- **Branch rulesets, in the app.** A new **Rules** tab in repository settings manages
  GitHub's modern branch rulesets: list them, flip **enforcement** (Active / Evaluate /
  Disabled) right from the list — including the **reversible "disabled" soft-off** that
  keeps the ruleset instead of deleting it — and create or edit one with a focused editor
  (target branches, require a PR with approvals / code-owner review / stale-dismissal,
  require status checks, block force pushes, restrict deletions, require linear history,
  require signed commits). Editing preserves any advanced rules the editor doesn't
  surface, and org-level rulesets show read-only. Part of the org/repo governance
  buildout ([docs](docs/github-governance-expansion.md)).

- **Repository danger zone, in the app.** The General tab of repository settings gained a
  **Danger zone**: **rename**, **archive / unarchive** (reversible), **change visibility**
  (public / private / internal), **transfer ownership**, and **delete** the repository.
  The three irreversible actions (visibility, transfer, delete) are each behind a
  type-the-`owner/repo`-name confirmation that spells out the consequences first. Deleting
  detects when your `gh` sign-in lacks the `delete_repo` scope and shows the exact
  `gh auth refresh` command to run. Your local clone is never touched. Part of the
  org/repo governance buildout ([docs](docs/github-governance-expansion.md)).

- **Code security & analysis toggles, in the app.** A new **Security** tab in repository
  settings collects secret scanning (and its **AI-detection** and **non-provider-pattern**
  sub-toggles), push protection, code scanning (CodeQL default setup), Dependabot alerts
  and security updates, and private vulnerability reporting behind a **save/discard bar**
  — flip what you want and save once (changes apply in the right dependency order). On
  private repos it notes which features need GitHub Advanced Security. **Dependabot
  version updates** — which GitHub only configures through `.github/dependabot.yml` — gets
  a **scaffold**: pick your package ecosystems and schedule and it writes the file to your
  working tree for you to commit (it won't overwrite an existing one). The remaining
  API-less options (dependency graph, grouped security updates, self-hosted runners)
  appear as **"Manage on GitHub"** links rather than dead toggles.

- **Manage repo collaborators & invitations, in the app.** A new **Access** tab in
  repository settings lists your collaborators with their role, lets you **invite**
  someone by username at any level (Read / Triage / Write / Maintain / Admin), **change**
  a collaborator's role inline, and **remove** them — plus a **pending invitations** list
  you can re-role or cancel. (Removing someone revokes only their direct access; team/org
  access is managed at the org level, coming later.) Part of the org/repo governance
  buildout ([docs/github-governance-expansion.md](docs/github-governance-expansion.md)).

- **Edit the Sponsor button, in the app.** A new **Sponsor** tab in repository settings
  edits `.github/FUNDING.yml` — the file that powers your repo's **Sponsor** button —
  with fields for GitHub Sponsors, Patreon, Open Collective, Ko-fi, Liberapay, Buy Me a
  Coffee, Polar, Tidelift, and custom URLs. Saving writes `.github/FUNDING.yml` to your
  working tree — review and commit it like any other change to publish; one click removes
  it. (GitHub has no API for the "Sponsorships" *feature* toggle, but it's on by default —
  the file is what matters, which is why this is the right lever.)

- **Manage GitHub secrets & variables, in the app.** A new **Secrets & variables** tab
  in repository settings lists and edits **Actions, Dependabot, and Codespaces secrets**
  and **Actions variables**, at **repository or environment** scope. Secret values are
  encrypted on your machine before they're sent (GitDesktop never handles the raw
  encryption), and — as on GitHub — can't be read back, only replaced or removed; a
  reused name updates the existing variable. Part of the broader org/repo governance
  buildout ([docs/github-governance-expansion.md](docs/github-governance-expansion.md)).

- **More GitHub repo settings, in the app.** The repository-settings dialog gained a
  **template repository** toggle, **default squash/merge commit message** pickers, and
  an **allow forking** toggle (shown only on org-owned private repos, the one place
  GitHub lets it change) — plus an **"Only on GitHub"** list that deep-links the five
  settings GitHub exposes to no app (sponsor button, commenting on commits,
  LFS-in-archives, per-push branch/tag limit, auto-close issues on merge), so they're
  discoverable instead of silently missing. This is the first slice of a broader
  org/repo governance plan ([docs/github-governance-expansion.md](docs/github-governance-expansion.md));
  the app can now also read your `gh` token's OAuth scopes, groundwork for features that
  prompt for the exact `gh auth refresh -s <scope>` they need.

- **More of your git config, editable in the app.** Settings → **Git** gained two
  controls that write straight to your global git config: **line endings**
  (`core.autocrlf`) — with a note on the right choice per OS — and, when a repository
  is open, a **per-repository identity override** (`git config --local user.name` /
  `user.email`) so you can commit as a different author in just that repo without
  touching your global identity. The override clears back to the global identity with
  one click, and both apply immediately. They join the global identity and
  default-branch fields already in that panel.

- **Integrated terminal.** Every agent session gained a built-in terminal — toggle it
  with the terminal hotkey (`Ctrl`/`⌘`+`J`) or the **Terminal** button — so you can
  run commands right inside GitDesktop instead of opening a separate window. It's a real
  shell (a PTY) in a resizable bottom dock that keeps running while hidden, so a dev
  server you start stays up. For a **container** session the terminal runs *inside* the
  session's Docker/Podman container — clicking **Terminal** opens a small popover to
  choose which dev-server port(s) to publish *before* it spins up (so a busy host port
  doesn't kill the launch), where you can also **reconnect** to or **stop** a container
  that's still running; for a host session it's a shell in the worktree.

- **Run a task several ways at once (best-of-N).** The Delegate composer gained a
  **Best-of-N** button: run the same task across 2–5 arms, **each with its own agent,
  model, and effort** — mix Claude, Codex, Copilot, and opencode so different providers
  attack the problem from different angles. Each arm runs in its own worktree; review
  them side by side and **keep the best one** with a single click (it discards the
  rest). Because fanning out multiple agents costs real money, a confirmation first
  shows an **upfront estimate** drawn from what your own recent sessions actually cost
  (scaling with the arm count), and the ensemble's **running total** is shown while it
  works. It's opt-in and never the default — best for open-ended tasks with several
  good approaches.

- **Plan a task before you build it.** A new read-only **Plan** mode in the Agent
  surface: describe a task (or start from an existing issue with the new **Plan**
  button on any issue) and a repo-aware agent explores your actual code, then drafts
  an agent-ready issue — problem, proposed approach, affected files, acceptance
  criteria, and a verify plan — **without changing anything**. Cited file paths are
  checked against your repo, so hallucinated references are flagged before you file.
  The planning run's cost is shown when reported. If the plan left any decisions
  open, they appear as an **answerable panel** (modeled on Claude Code's clarifying
  questions): pick from the suggested answers or write your own, and **Refine plan**
  *continues the same planning conversation* with your answers — the agent keeps its
  exploration in context and refines incrementally instead of starting over. A
  **follow-up composer** lets you keep chatting to revise the plan anytime, and the
  whole thing **persists across restarts** — close the app and your plans (and their
  conversation) are right where you left them, still resumable. (Plans are a read-only
  agent conversation: read tools only, no worktree, never a write.) Review it, then
  create a local or GitHub issue from it in one click. Plans live in the **Agent
  sidebar** alongside your sessions and **run several at once** — start one, switch to
  another, and come back; none are lost, and an **OS notification** tells you when each
  one finishes (ready, awaiting your answers, or failed) unless you're watching it.
  Reach it from the Agent tab's "Plan a task" mode, the command palette, or an issue's
  Plan button.
- **Hand a plan or issue straight to an agent.** A finished plan gets an **Implement**
  button that **starts a write-capable session directly** (a quick popover sets the
  agent / model / effort first); any open local or GitHub issue gets **Solve with
  agent** (it's a problem to investigate → diagnose → fix), which seeds the Delegate
  composer to confirm. Either way the agent works in an isolated worktree, the way
  every agent session does. Once a plan is being implemented it becomes a **read-only
  reference** (its row tracks the session's live status), and it **archives to its own
  Archived tab** once that session is accepted. Closes the loop from planning to a
  working change.
- **Bring any OpenAI-compatible provider.** A new "OpenAI-compatible" provider lets
  you point GitDesktop at any OpenAI-compatible `/chat/completions` endpoint with your
  own API key. One-click presets cover the **Vercel AI Gateway** (one key, many
  models), **Google Gemini**, **DeepSeek**, **Mistral**, and **Z.ai** — or type any
  base URL. Live model lists and "Test connection" work just like the built-in
  providers. (A custom host outside the presets must be added to the app's network
  allowlist.)
- **Slash commands _and skills_ in the agent composer.** Type `/` to pick a reusable
  prompt or a skill. The menu pulls together built-in starters (`/review`, `/test`,
  `/fix`, `/explain`, `/refactor`, plus `/clear`); custom commands you define under
  **Settings → Slash commands**; and — tailored to the **selected agent** — its own
  commands and **Agent Skills**, discovered from both the project and your home
  directory, including the shared `.agents/skills` store (so your **global skills**
  show up too), plus a curated set of the CLI's own **built-in commands** (like
  `/init`). Type `/` to browse the whole list — it's scrollable, no narrowing
  needed. Commands support `$ARGUMENTS` (and `$1`, `$2`…) and are expanded in-app
  before reaching the agent; picking a **skill** nudges the agent to use it by name, so
  the CLI loads the real skill (scripts, references and all) instead of pasting it in.
  The menu is keyboard-driven, like `@file` mentions.
- **opencode joins the agent line-up.** You can now drive agent sessions and AI
  reviews with [opencode](https://opencode.ai) alongside Claude Code, Codex, and
  GitHub Copilot — pick it in the agent composer or as a review provider. opencode's
  **free hosted models need no API key**, so it's a genuinely keyless option out of
  the box (point it at your own provider for paid models too). Sessions run on the
  host, confined to their throwaway worktree, and resume cleanly across turns and
  app restarts like the other agents.
- **The window remembers where you left it.** GitDesktop now reopens at the size,
  position, and maximized state from your last session, validated against your
  current monitors so an unplugged display can't strand it off-screen. Settings →
  About also gained a live readout of the window's current position, size, and
  display, with a button to copy the coordinates.
- **Watch an agent session work, live.** The Changes tab now reflects the worktree's
  uncommitted edits *as the agent makes them*, before each turn's checkpoint commit
  — so you can follow along instead of waiting for the commit to land.
- **Test a session's changes before you keep them.** Every active session gained an
  **Open** menu — open its worktree in your editor, a terminal, or the file manager and
  run it for real before you Keep or Discard. The worktree is a full checkout on the
  session's branch, isolated from your working tree. For a **container** session, whose
  dependencies were installed for Linux, the live shell is the integrated **terminal**
  (above) — a shell *inside* the same image with the worktree mounted, so `pnpm install`
  and running it happen in the matching environment rather than failing against
  host-incompatible deps; that's where you choose the dev-server ports to publish and
  reconnect to or stop a still-running container. Keeping or discarding the session
  shuts its test container down for you.
- **Promote a kept session to a local PR.** A kept agent session gained a **Create
  PR** button (and command-palette action) that opens a local pull request from its
  branch, prefilled and ready — a one-click hand-off from "agent finished" to review.
- **See a session's pull-request and merge state on its row.** Agent session and plan
  rows now show a pull-request audit chip — **PR open**, **PR closed**, or **Merged** —
  derived from the session branch's local *and* GitHub pull request, so you can tell at
  a glance whether the agent's work actually landed. An implemented plan reads
  "Implemented · Merged" once its session's PR is merged. Merge status is read from the
  pull request itself (not `git merge-base`), so it stays correct through squash and
  rebase merges, including a local PR you've promoted to GitHub.
- **opencode runs in the container sandbox too.** opencode joins Claude and Codex as
  a container-isolated agent (kernel-enforced filesystem confinement) — add it under
  Settings → AI → agent image and rebuild. Its free hosted models need no key, so the
  container runs keyless.
- **Deeper opencode reviews.** Turn on "Read repo files for context" for an opencode
  review and it explores surrounding files (via opencode's read-only plan agent — it
  can read but never write), not just the diff.
- **GitHub Copilot runs in the container sandbox too.** Copilot joins Claude, Codex,
  and opencode as a container-isolated agent — add it under Settings → AI → agent
  image and rebuild. Copilot has no credentials file to mount (its login lives in the
  OS keychain), so its container authenticates from your GitHub CLI token (`gh auth
  token`), passed securely by environment — never written to disk or visible in the
  container's arguments.
- **Deeper Copilot reviews.** "Read repo files for context" now works with Copilot
  too: it reads surrounding files for context while a hard deny on the write and shell
  tools keeps it strictly read-only, even when reviewing in your live repo.
- **Global skills reach container sessions.** A container-isolated agent session now
  mounts your global skills (`~/.agents/skills`) read-only, so a skill invoked by name
  resolves inside the container just as it does for a host session — previously only
  skills committed to the repo were visible there.
- **AI re-reviews build on GitLab bot findings.** When you re-review a GitLab merge
  request, GitDesktop now folds in what third-party AI reviewers (CodeRabbit, Copilot,
  and the like) already flagged in the MR discussion — the same "build on external
  reviews" context it has offered on GitHub — so the model doesn't re-report findings
  another tool already raised. Bitbucket has no equivalent bot-review ecosystem, so it
  stays out of this path.
- **Provider-aware AI prompts.** AI review, summary, and commit-message prompts now speak
  the host's vocabulary — "merge request" on GitLab and Bitbucket, "pull request" on
  GitHub — and use each platform's markdown flavor, and release-notes generation no
  longer shells out to the GitHub CLI on a GitLab or Bitbucket repository.
- **Agentic PR review.** When your review model is a CLI agent (Claude Code, Copilot CLI,
  or opencode), turn on **Agentic review** and GitDesktop attaches itself to the run as a
  read-only MCP server: the reviewer pulls the full PR diff (past the prompt's truncation
  budget), reads any file at any ref, runs blame and history, and reads the PR's existing
  comments — reporting what it explores live in the status line. It's read-only end to end
  (no write tools, no repo changes), and after a run whose diff outgrew the prompt budget
  the panel nudges you to enable agentic review or switch to a CLI agent model for full
  coverage. Codex reviews explore the repo natively but can't attach the GitDesktop tools.
- **AI reviews are clearly machine-authored.** Every AI-posted review now carries a
  branded GitDesktop header and footer, and AI comments on a local PR show a "GitDesktop"
  bot author with a robot avatar. On GitLab, add a project or group access token in
  **Settings → Accounts** and AI reviews post as the real GitLab project bot instead of
  your signed-in account.
- **AI Generate proposes labels.** The **Generate** button in the Create pull request
  dialog now also suggests labels alongside the title and description, chosen only from
  the repository's existing labels and **added** to your current selection (it never
  invents a label).
- **Apply suggested changes locally.** Apply a reviewer's suggested change to
  your working tree straight from the review thread on a GitHub PR — GitDesktop's
  local answer to GitHub's *Commit suggestion*, which has no public API. The edit
  is verified against the file first (refused if the code has drifted), keeps the
  file's line endings and BOM, and is staged when the file had no other local
  changes (otherwise applied unstaged, with a note). Disabled with a reason when
  the thread is outdated or a branch other than the PR's head is checked out.
- **Blame and file history from any file list — not just the Changes panel.** Right-click a
  file row in a commit's file list (in History, or a PR's Commits tab), in a pull request's
  Files tab, or in a Compare / local-PR file list, and you now get **View file history…** and
  **Blame…** — the same actions the Changes panel already had. On those surfaces Blame is
  pinned at that commit or branch, so you see the file *as of* that revision. A new **Blame
  file…** command in the palette opens a fuzzy picker of every tracked file (arrow-key
  navigable) and blames the one you choose.
- **Clean up stale branches in bulk.** A new **Clean up branches…** action in the
  branch switcher (and command palette) gathers stale local branches — merged into
  the default branch, or with no commits in the last 30/60/90 days — and lets you
  **archive** them (reversible) or **delete** them together after reviewing and
  trimming the list. The current branch, the default branch, and protected
  branches are never included.
- **Collapse the Local and remote sections of the pull-request and issue lists.**
  Click a section header to fold that section away; the header keeps a count of the
  hidden rows so nothing gets lost, and the choice is remembered across restarts.
- **Comment on a PR's commits.** A commit's detail view carries a whole-commit comment
  thread plus line-anchored comments on its diff — create, edit, and delete your own,
  applied optimistically — on GitHub, GitLab, and Bitbucket pull requests.
- **Bitbucket PR reviewers who've acted now show as completed chips.** On a Bitbucket
  pull request, participants who have approved or requested changes now appear as
  read-only completed-reviewer chips carrying their verdict, and drop off the
  pending-request list so they no longer double-render as still-pending.
- **GitLab MR reviewers who've acted now show as completed chips.** On a GitLab merge
  request, reviewers who have approved or requested changes now appear as read-only
  completed-reviewer chips carrying their verdict, and drop off the pending-request list
  so they no longer double-render as still-pending.
- **See finished reviewers in the PR Reviewers section.** The Reviewers rail now shows
  reviewers who've already reviewed as read-only chips carrying their verdict — a check for
  approved, an X for changes requested, a speech bubble for commented — so a completed
  review (including **Copilot**'s) stays visible after the reviewer drops off the
  pending-request list. State is conveyed by icon shape plus the word, never color alone.
- **Copy CI logs.** Job logs and failed-step logs in the **Actions** panel, and the inline
  log peek on a pull request's **CI checks**, now carry a copy button in the log's top-right
  corner — grab the whole log with one click to paste into an issue, a chat, or an agent.
- **Delete a remote-only branch from the switcher.** Branches in the branch switcher's
  **Remote** section now have a **Delete on origin…** action that deletes the branch on its
  remote for everyone. It's a confirmed, server-side delete that can't be undone from the
  app, and protected branch names are blocked from it.
- **Edit and delete your own comments** on GitLab merge requests and issues, and
  on Bitbucket pull requests — including comments inside inline review threads —
  the same inline editor and delete confirmation that GitHub comments already had,
  now wired to each provider's native commands.
- **Fork repos are marked in the repository lists.** A repo that's a fork on its provider
  now shows a fork glyph beside the public/private badge in both the repo switcher and the
  welcome screen's Repositories list. The glyph carries a "Fork of &lt;owner/repo&gt;" label
  (or just "Fork" when the upstream isn't known), so its meaning isn't conveyed by shape
  alone. Like the visibility badge, it resolves in the background and clears if the remote
  goes away.
- **Edit GitHub PR assignees.** Assignee editing on an open pull request now works on
  **GitHub** too, reaching parity with GitLab merge requests — pick assignees from the
  same rail affordance in the PR view.
- **Commit-author avatars in History.** The History log, commit detail, and
  file-history views now show each author's avatar — derived from GitHub or
  Gravatar, falling back to their initials.
- **Commit comments from the History tab.** Open any pushed commit in History and
  comment on it straight away — a whole-commit thread plus **line-anchored
  comments** (click or drag line numbers to anchor them) — on GitHub, GitLab, and
  Bitbucket. An unpushed commit shows a push hint, and local-only repos are
  unchanged.
- **Agentic review now works with API review models.** Beyond the CLI agents, turning on
  **Agentic review** with an HTTP/API model (Anthropic, OpenAI, OpenAI-compatible,
  OpenRouter, or Ollama) gives it a native read-only tool loop: it pulls the full PR diff
  past the prompt budget, reads any file at any ref, searches the repo, and runs history
  — reporting what it explores live in the status line. There's no review workspace
  to prepare, so these reviews start instantly, and it's read-only end to end. Each tool
  step is an extra model call (slower and pricier), and small local models that can't do
  tool calling fail with a clear message to turn agentic off or pick another model.
- **Inline review comments.** Line-anchored review comments — from Copilot,
  CodeRabbit, or humans — on GitHub PRs, GitLab MRs, and Bitbucket PRs now render
  in the app: grouped by file in the Conversation tab and anchored at their exact
  line in the Files diff (unified or split), with reply-in-thread and
  resolve/unresolve. GitHub threads show the anchored code excerpt they were left
  on, reviewer suggestions render as labeled change diffs, and any thread can be
  copied as Markdown (line range, excerpt, and every reply). Resolved threads
  collapse behind a per-file expander, and outdated ones are flagged.
  Previously they were invisible (GitHub) or shown as context-free flat
  comments (GitLab/Bitbucket).
- Jira issues now show agile fields — **story points** (in the list and the detail),
  **sprint**, a clickable **epic / parent**, **components**, and **fix versions** —
  discovered automatically per site, with nothing to configure.
- **Jira issue writes.** Create, comment on, close/reopen (following the project's own
  workflow, with the real resulting status named in the confirmation), and assign Jira issues right
  from the Issues tab of a linked Jira Cloud project. Each action is gated on your Jira
  permissions — anything your token and role can't do stays hidden.
- **Linked Jira Cloud projects.** Connect a Jira site and project to any repository and
  browse its issues (status, type, priority, assignee, labels, Markdown description, and
  comments) from the Issues tab, with View-in-Jira link-outs. Bitbucket repos get a
  one-click path, since Bitbucket's native issue tracker retires 2026-08-20. Read-only for
  now; connect with an Atlassian API token (or reuse an existing Bitbucket credential).
- **Jira issue links, promote-to-Jira, and agent access.** The linked project's issue keys
  (e.g. `PROJ-123`) are now spotted in the current branch name, a commit's message, and a PR's
  title/description, and surfaced as a compact "referenced Jira issues" row that jumps to the
  issue in the Issues tab. A local issue can be promoted to Jira (alongside GitHub or GitLab
  when both are available) — its comments carry over and the local one closes with a back-link.
  And agents connected through GitDesktop's MCP server get `jira_*` tools to list and read the
  linked project's issues, plus comment, close/reopen, create, and assign behind the
  `--allow-remote-write` opt-in. The status chip in the Jira issue view is now also a menu
  (when your permissions allow transitions) for moving an issue to any of its workflow's
  available statuses, alongside the existing close/reopen quick action.
- **Edit more of a Jira issue.** Set or clear a **due date**, change the **priority**, edit
  the **labels**, and **edit or delete your own comments** — all from the Issues tab of a
  linked Jira Cloud project, and each control gated on your Jira permissions so anything your
  token and role can't do stays hidden. Agents reach the same edits through the MCP server's
  new `update_jira_issue` tool (due date, priority, labels) under the `--allow-remote-write`
  opt-in.
- **Jira time tracking.** On a linked Jira Cloud project that has time tracking enabled, the
  issue view now shows the original estimate, remaining, and time spent with a progress bar.
  Log work with Jira's duration grammar (`2d 4h 30m`) and an optional note, set or clear the
  original and remaining estimates, and edit or delete your own worklog entries — the full
  history is a "View all in Jira" link away. Agents get a `jira_log_work` MCP tool and
  original/remaining-estimate parameters on `update_jira_issue`, both behind
  `--allow-remote-write`.
- **Resolve local-PR merge conflicts without touching your working tree.** When a local
  pull-request merge hits conflicts, GitDesktop now runs the merge in an isolated,
  hidden worktree — your branch and working tree stay exactly as they were, so you never
  need a clean tree (unless you're merging into the branch you're currently on). The PR
  view opens a dedicated resolve surface with the conflicted files and the in-app conflict
  editor (per-region accept + AI resolution), then **Finish merge** (commit + mark the PR
  merged) or **Abort** (throw the merge away). The PR also pre-shows whether a merge will
  conflict before you start.
- **Local PR activity feed.** A local PR's Conversation is now a date-sorted activity feed
  too: it opens with a **created** marker, interleaves the branch's pushed commits (grouped,
  each short SHA clickable to that commit's detail) with your comments, and ends with a
  **merged** or **closed** marker once the PR reaches that state.
- **GitHub Discussions tools for GitDesktop's MCP server.** When run *as* an MCP server
  against a GitHub repo, an agent can now browse discussions: **list categories**, **list
  discussions**, and **read a full thread** with its nested replies (always-on reads). With
  `--allow-remote-write` it can also **create** a discussion in a category, **comment** on
  one, **mark/unmark a reply as the answer**, and **close or reopen** a discussion — under
  your authenticated `gh` identity, with a **Posted by GitDesktop** footer on posted
  comments. Discussions are a GitHub feature, so these tools return an actionable error on a
  GitLab or Bitbucket remote.
- **Full PR/issue forge-write surface for GitDesktop's MCP server.** The
  `--allow-remote-write` tools now go well beyond commenting: an agent can create, merge,
  update, and close/reopen a pull request, toggle its draft state, request reviewers, edit
  labels, set assignees (on issues and PRs), approve or withdraw approval, reply to and
  resolve review threads, rerun/cancel/dispatch CI, and create or update releases — all
  under your authenticated forge identity (GitHub `gh`, GitLab `glab`, or a stored Bitbucket
  token). New read tools round it out: list labels, milestones, and releases, get a release,
  list assignable users, and fetch a PR's full timeline. It stays gated behind the same
  `--allow-remote-write` opt-in, off by default.
- **AI generation recipes over MCP.** GitDesktop's MCP server exposes three ungated
  `generate_commit_message`, `generate_pr_description`, and `generate_branch_name` tools that
  hand a connected agent the *same* fully assembled context and prompt the in-app AI features
  build — the staged or branch diff with GitDesktop's low-value-file budgeting, recent commit
  subjects as a style reference, your repo and global instructions, and `.aiignore`
  filtering. The tools don't call a model themselves; the agent completes the returned prompt
  with its own inference, so you can trigger GitDesktop's generation from any MCP client.
- **Local-git write tools for GitDesktop's MCP server.** Run *as* an MCP server, GitDesktop
  can now let a connected agent mutate the bound repo's working tree, index, and refs —
  stage/unstage, commit (and undo the last commit), create/checkout/rename branches,
  push/pull/fetch, stash push/pop/apply, merge, rebase, revert, cherry-pick, and tags —
  behind a new `--allow-git-write` flag. A further `--allow-destructive` flag (required *on
  top of* `--allow-git-write`) unlocks the irreversible operations: delete branch, discard
  changes, reset, force-push (with lease), delete a remote branch, drop a stash, and delete a
  tag. Two new read tools — list stashes and preview a merge's outcome — stay ungated. Both
  flags are off by default, and agent-session branches (`gd/session/*`) are refused by the
  branch-mutating tools so an in-flight agent session can never be broken.
- **See and manage your global MCP install per client.** In **Settings → MCP servers →
  Use GitDesktop as an MCP server**, the *Install globally* section now shows a live row for
  **Claude Code** and **Copilot**: whether GitDesktop is installed in that client's user
  config, and whether it points at the current launcher or an older install (with a
  one-click **Reinstall** to switch it over). Each installed client gets a **Remove** button
  that takes the entry back out via the client's own CLI.
- **One-click global MCP install (Claude Code / Copilot).** *Use GitDesktop as an MCP
  server* (Settings → MCP servers) can now install `gitdesktop` into a client's **global
  user config** — available in every project, no per-repo `.mcp.json` — alongside the
  existing project `.mcp.json` write. **Claude Code** and **Copilot** each get a one-click
  button that runs the client's own CLI (`claude mcp add-json … -s user` /
  `copilot mcp add …`), using a project-aware `--repo` so the single global entry follows
  whatever repo the client opens. The read-only/local-write/remote-write toggles carry over,
  and an existing entry is replaced only after you confirm.
- **See which permission tier your global MCP install runs.** In **Settings → MCP servers →
  Use GitDesktop as an MCP server**, each *Install globally* row (Claude Code / Copilot) now
  reads out the installed entry's permission tier — e.g. *Installed (local + remote writes)*,
  or *Installed (read-only)*. When the installed permissions no longer match the checkboxes
  you've selected, the row switches to a warning and offers **Reinstall** to apply them, so a
  stale global entry can't keep running old flags unnoticed.
- **MCP: fetch a CI job's full log.** GitDesktop's built-in MCP server gains a
  `workflow_job_logs` tool that returns a single CI job's complete log by job id (from a
  run's `jobs[].id`) — the whole job's output, not just its failed steps — so an agent can
  drill from a run's jobs into any one job's logs (GitHub Actions and GitLab CI).
- **Local-issue tools for GitDesktop's MCP server.** Alongside the existing local-PR tools,
  the `--allow-write` opt-in now also lets a connected agent create a local issue, comment on
  one, and set its status — GitDesktop's own app-data issue records for the bound repo,
  nothing pushed to a forge. New ungated read tools list and get local issues (and list/get
  local PRs), so an agent can read the app's local review artifacts without any write opt-in.
- **One-click "add `gitdesktop` to PATH."** *Use GitDesktop as an MCP server* (Settings →
  MCP servers) now has a **Command-line launcher** with an **Add to PATH** button, so the
  bare `gitdesktop mcp …` command resolves in any terminal without a hardcoded path or
  `GITDESKTOP_BIN`. It appends the app to your user PATH on Windows (no admin — open a new
  terminal afterward) or symlinks `gitdesktop` into `~/.local/bin` on macOS/Linux, shows
  whether it's already on your PATH, and **Remove** reverses exactly what it added.
- **AI generation recipes are now also MCP prompts.** GitDesktop's MCP server exposes its
  commit-message, PR-description, and branch-name generation recipes as native MCP prompts
  (`commit-message`, `pr-description`, `branch-name`) — the slash-command-like primitive many
  clients surface — alongside the existing recipe tools. Each assembles the *same* fully
  prepared context and prompt the in-app AI feature builds and hands it to the client's own
  model to complete. The prompts are read-only and always available, with no opt-in flag.
- **Cross-forge PR/issue/CI tools for GitDesktop's MCP server.** When run *as* an MCP
  server, GitDesktop's pull-request, issue, and CI tools now work across GitHub,
  GitLab, and Bitbucket — routed through the forge abstraction, they dispatch by the
  repo's remote (Bitbucket covers PRs and pipelines; Bitbucket issues come later via
  Jira). And a new set of **remote-write** tools can create and comment on issues,
  close/reopen them, and comment on pull requests, gated behind a separate
  `--allow-remote-write` flag. These make real writes to the repo's forge under your
  authenticated identity (GitHub `gh`, GitLab `glab`, or a stored Bitbucket token), and
  are kept distinct from the local-PR `--allow-write` tools: enabling one never grants
  the other, and read-only remains the default. PR comments an agent posts carry a
  **Posted by GitDesktop** attribution footer, and a read tool returns a pull request's
  full comment set — the conversation, review summaries, and file:line review threads —
  so an agent can read a review before replying to it.
- **More forge-write tools for GitDesktop's MCP server.** The `--allow-remote-write`
  surface now lets an agent **start a new file:line review thread** on a pull request
  (not just reply to an existing one), **request changes** or **withdraw** a change
  request, **edit an issue's** title/body and set its **milestone**, and **add or remove
  reactions** on an issue or pull request (or one of its comments) — all under your
  authenticated forge identity (GitHub `gh`, GitLab `glab`, or a stored Bitbucket token),
  and still gated behind the same `--allow-remote-write` opt-in, off by default.
- **Write GitDesktop's MCP config straight into `.mcp.json`.** The *Use GitDesktop
  as an MCP server* panel now writes (and merges) its `gitdesktop` entry into your
  repo's `.mcp.json` for you, preserving any other servers — no more copy-paste.
  A **Shareable entry** toggle switches between machine-specific absolute paths and
  portable `${GITDESKTOP_BIN}` / `${CLAUDE_PROJECT_DIR}` paths a teammate can commit,
  and an **Allow write tools** toggle adds `--allow-write` so agents can create,
  comment on, approve, and set the status of *this repo's* local PRs — kept off by
  default, leaving the server read-only.
- **MCP server write tiers as checkboxes.** The *Use GitDesktop as an MCP server*
  panel now has toggles for all four write tiers — **Allow write tools**, **Allow
  remote write**, **Allow git writes** (`--allow-git-write`, recoverable repo
  mutations: stage/commit, branches, push/pull, stash, merge/rebase, tags), and
  **Allow destructive git writes** (`--allow-destructive`, only enabled once git
  writes are on: discard, reset, force-push, force deletions). Each toggle threads
  its flag into the copyable snippet, the *Write to .mcp.json* action, and both
  global installs, so you no longer hand-edit the config to grant a tier.
- **Multi-line comment ranges.** Drag across a range of lines in a diff and the
  comment now lands as a **true multi-line anchor** on **GitHub and GitLab** —
  across one-off review comments, pending-review drafts, and GitLab commit
  comments — and clicking the **+** on any line of the drag reopens the same
  range. Where a provider's API is single-line only (Bitbucket comments, and
  GitHub/Bitbucket commit comments), the composer says so and anchors at the
  last line rather than silently collapsing the range.
- **Activity & notifications inbox.** The header activity control is now a persistent bell:
  alongside in-progress work (AI reviews, with Cancel) it keeps a **history of terminal
  events** — a finished review, checks passing/failing, a PR approved / changes-requested /
  commented / merged, a review requested from you, a completed CI run, or a finished agent,
  research, or plan run. Each entry click-navigates to its source, unread items carry a badge, and the
  list survives an app restart, so a review that finishes while you're away is never a
  missed click. Open it with the command palette (**Activity & notifications**), clear items
  or mark all read, and arrow-key through the list. Which events appear follows your
  **Settings → Notifications** choices. (New-comment / new-review / review-requested
  detection is GitHub-only for now.)
- **Operation journal & interrupted-op recovery.** GitDesktop now records the risky
  compound operations it runs — local PR merges, cherry-picks, history edits, and
  interactive rebases — each with the exact branch and commit it started from. If one is
  interrupted by a crash or restart, a calm recovery notice appears above the **Changes**
  list naming what was interrupted and the state it began from; it only informs (the
  git-native Continue/Abort stay in the conflict bar). Browse the full log any time via the
  **Operation history** command or the branch ⋮ menu.
- **PR activity feed.** A pull request's Conversation is now a single date-sorted activity
  feed that interleaves reviews, comments, pushed commits, and events — on **GitHub**,
  **GitLab MRs**, and **Bitbucket PRs** alike. A run of pushes collapses into a "pushed N
  commits" row that expands to the commits, and each commit's short SHA is clickable — it
  jumps to that commit's detail. GitHub shows the full event set (force-push, label
  add/remove, review request, ready-for-review, convert-to-draft, close, reopen, merge,
  rename); GitLab MRs add label add/remove, close/reopen/merge, and approval events
  (approved / changes-requested / approval-withdrawn), with no force-push or draft events;
  Bitbucket PRs add merge/close and approved / changes-requested, with no labels or
  review-requests. An approval or changes-request that predates a later push is flagged
  **stale · N commits since**.
- **CI checks rollup with inline logs.** A pull request's checks now fold into a rollup
  summary — ✓ passed · ✕ failed · ● pending, each count with its own icon and word — that
  auto-expands whenever something failed and lists the checks failures-first. This now
  covers **GitHub PRs**, **GitLab MRs** (from the MR's pipeline jobs), and **Bitbucket PRs**
  (from the PR head commit's build statuses). A failing **GitHub Actions** or **GitLab
  pipeline** job peeks its job log inline, without leaving the PR, with an "Open full run"
  link; external checks and **Bitbucket** build statuses (which expose no fetchable logs)
  link straight out.
- **PR commit detail.** The Commits tab of a pull request is now navigable — arrow
  through the rows and open any commit for its own detail view. A remote commit shows
  its full message body and per-file diffs with a copy-SHA control; a local PR's commit
  opens the full history commit detail. Works on GitHub, GitLab, and Bitbucket PRs.
- **Labels & assignees when creating a PR/MR.** The Create pull request dialog now has
  **Labels** and **Assignees** pickers for GitHub and GitLab — set them up front instead
  of after the PR/MR is open. (Bitbucket PRs have no labels or assignees, so it still
  shows only its reviewers picker.)
- **AI Generate when editing a PR/MR.** The Edit dialog now offers the same **Generate**
  button as the create flow, so you can write or regenerate an existing pull request's (or
  merge request's) title and description with AI — including for PRs from forks, whose head
  branch isn't checked out locally.
- **Request reviewers on GitHub and GitLab pull/merge requests.** The reviewers picker —
  previously Bitbucket-only — now works on GitHub and GitLab too: request a review from a
  collaborator (GitHub) or project member (GitLab) right from the PR/MR view, and see who's
  currently requested, each shown with their avatar. (GitLab's free tier keeps only one
  reviewer per merge request; if it drops the rest, GitDesktop tells you rather than
  reporting a silent success.)
- **Promote a worktree branch to your main workspace.** From the Worktrees dialog (or the
  command palette), bring the branch you've been working on in a linked worktree into your
  main checkout in one step — it frees the branch, stashes any uncommitted work in the main
  workspace so the checkout can't be blocked, and checks the branch out there. The branch
  switcher also lets you jump straight to the main workspace (or any other worktree) instead
  of routing through a checked-out branch, and reminds you when a checkout will land in a
  linked worktree rather than the main one.
- **Rebase a branch onto a different base.** A new **Change base…** action in the
  branch switcher (and command palette) fixes the "I branched off the wrong branch"
  case: pick the branch you meant to base on plus the one you actually based on, and
  GitDesktop replays only your branch's own commits onto the new base — leaving the
  wrong base's commits behind. A moving-commits preview shows exactly what will move
  before you run it, guards against a dirty tree, warns when the branch is already
  pushed, and routes any conflicts into the usual resolve flow.
- **Recover lost work — restore orphaned stashes without the CLI.** A new **Recover lost
  work…** action (in the branch ⋮ menu and the command palette) opens a **Recoverable** tab
  in the stashes dialog that scans your repository with `git fsck` for orphaned/dangling
  stashes — uncommitted work a `git stash` saved but that has since fallen out of `git stash
  list` (dropped, or abandoned by an interrupted operation). Preview each one's files and
  diff, then **Restore to working tree** re-applies it non-destructively (it applies the
  stash, never dropping or committing), so you can recover work you thought was gone.
- **Remove a worktree from the branch menu.** A branch that's checked out in another
  worktree now has a **Remove worktree…** action in its right-click menu in the branch
  switcher, so you don't have to open the worktree manager to free it. The branch stays,
  and its **Delete…** action un-disables once the worktree is gone.
- The Rename branch dialog can now suggest a name from your in-progress changes with AI — the same **✧ Generate from changes** action the New branch dialog has.
- Repo switcher and welcome list rows now show identity badges at a glance: a GitHub, GitLab, or Bitbucket logo for the forge the repo lives on (a cloud icon for a remote on an unrecognized host, a folder for a local-only repo), and a trailing lock (private), buildings (internal), or globe (public) for its visibility.
- **Compose a review, line by line.** Click a line number (or drag across a range) in a
  pull request's Files diff to open an inline composer: post a single comment right away,
  or **Start a review** to batch drafts — which persist to disk per PR and survive a
  restart. Pending drafts show at their anchors with edit and delete, a bar tracks the
  count, and **Submit review…** posts the whole batch with a verdict (Comment, Approve,
  or Request changes — offered where the provider allows, and Request changes needs a
  summary). The composer can also insert a provider-correct `suggestion` block pre-filled
  with the selected code, and reviewer suggestions now **apply to your working tree on
  GitLab and Bitbucket too**, not just GitHub.
- **Update a branch from its own upstream without switching to it.** When a branch is
  behind the remote it tracks, its right-click menu in the branch switcher now offers
  **Update from origin/…** — fast-forwarding it (or merging in place if it's the current
  branch) without leaving the branch you're on. Made for the "just merged a PR, bring the
  default branch current before I switch back" flow: the default branch's row shows how far
  behind its upstream it is after a fetch, and *Update default branch from its remote* is
  available from the command palette.
- **Update a fork from its upstream.** When a repo has an `upstream` remote, the Pull menu
  (and the command palette) gain **Update from upstream**: it fetches upstream, resolves its
  default branch, and brings your current branch up to date — fast-forwarding silently when it
  can, creating a merge commit when the histories have cleanly diverged, and routing conflicts
  to the usual conflict editor. It never pushes for you; the Push button lights up on its own
  once you're ahead.

### Changed

- **One unified "Publish repository…" control.** The sync bar and the hosted-feature
  empty states (Pull Requests, Issues, Discussions, Actions) now share a single publish
  affordance: a plain button when one provider can publish a local-only repo, or a menu
  to pick between GitHub, GitLab, and Bitbucket when more than one is ready — no more
  stacked per-provider buttons. In those empty states, publishing now takes precedence
  over the GitHub CLI setup steps whenever another provider can already publish the repo.
- **Empty states now teach their surface and offer the next action.** Compare's
  detached-HEAD and no-other-branches states explain what's needed and offer *Switch
  branch* / *New branch*; Actions' empty runs list explains where runs come from
  (provider-aware) with a *Run workflow/pipeline* button, and its branch-scoped empty
  offers *Show all branches*; History's filtered no-match adds a *Clear filter* button;
  and the Tags, PR Tasks, and Discussions empty states got clearer, more helpful copy.
- **Automations redesigned around a lifecycle grid.** Automations (Settings → Automations,
  and per-repo from a repository's ⋯ menu) are now grouped by moment — *On commit*, *On pull
  request opened*, and *On new commits to a reviewed PR* — with AI code review and security
  audit as toggles under each, so duplicate or conflicting rules are no longer possible. Each
  enabled action can be scoped with **branch conditions** (include/exclude globs, plus a
  Source / Target / Either match for PR events) and a "Try a branch" preview. Both the global
  and per-repo surfaces now edit behind **Save / Discard** rather than saving on every toggle,
  and the per-repo dialog shows the effective settings, badges overridden cells, can enable an
  action that's globally off, and offers "Reset to global defaults". Your existing automations
  are migrated automatically on first launch, with any duplicate rules merged and noted once.
- **Faster startup.** The app now boots from a much smaller core bundle — agent sessions, diff rendering, the git-hooks editor, and the AI provider SDKs each load on first use instead of on launch.
- **Codex model suggestions.** The model picker for the **Codex (CLI)** provider —
  in AI review, agent sessions, and plans — now suggests real model ids
  (`gpt-5.5`, `gpt-5.4-mini`) instead of showing an empty list. Pick one, type your
  own, or leave it blank to keep using your Codex account's default (still the
  default when you switch to Codex, since the right model depends on your plan).
- Collaborator and member avatars in Repository Settings now use the standard
  avatar component, showing a letter fallback when a user has no picture instead
  of a blank circle.
- Copying a PR review's markdown now includes its file-anchored review threads —
  the diff excerpt, every comment, and any suggested changes — so AI and bot
  reviews (Copilot, CodeRabbit) paste complete instead of losing their findings.
- **Syntax highlighting holds up in large files.** Diffs keep their syntax colors
  much further into big files — an edit deep in a long file (past ~2,000 lines) no
  longer silently drops all highlighting, and the size limit before a diff falls
  back to plain text is now tuned per highlighter (400 KB for highlight.js,
  150 KB for Shiki languages like Rust and TSX, up from a flat 100 KB).
- **Calmer error toasts.** Long git and forge errors now show a single
  humanized summary line with a **Details** action that opens a dialog with the
  full, selectable text and a Copy button; short errors are unchanged and keep
  their Copy action.
- Forge views feel snappier. Repeated origin-remote lookups from the many forge queries a pull-request or merge-request view fires are now served from a short-lived in-memory cache instead of re-shelling out to `git` each time — noticeably fewer process spawns on Windows.
- **Provider avatars for assignees and authors.** The assignee picker now shows each user's
  photo (like the reviewers picker), and author avatars on pull/merge requests, issues, and
  comments now use the person's real GitLab or Bitbucket profile photo instead of falling back
  to their initial. (GitHub already showed avatars, derived from the username.)
- The History tab stays smooth with thousands of loaded commits — rows now
  render only as they scroll into view.
- The Jira issue view now puts type, assignee, reporter, dates, agile fields, labels, and
  time tracking in a right-hand side panel like the GitHub and GitLab issue views, so the
  header stays compact and the description and comments get the freed space.
- The MCP `list_pull_request_comments` tool now caps each review thread's diff
  hunk to its last few lines, so a comment on a brand-new file no longer drags
  the whole file into the response. Pass `include_diff_hunk: false` to drop the
  hunks entirely when you only need the threads' structure.
- **MCP `approve_pull_request` and `request_changes` now work on GitHub.** Both forge write
  tools previously dead-ended on GitHub repos with a "goes through the Review menu" error;
  they now route the GitHub arm through `gh pr review`, so approving and requesting changes on
  a PR work across GitHub, GitLab, and Bitbucket. (GitHub's `request_changes` requires a
  non-empty body; the error surfaces if it's omitted, and withdrawing a requested-changes
  review stays unsupported on GitHub, as `gh` can't do it.)
- **MCP: cap or widen PR/issue lists.** The MCP server's `list_pull_requests` and
  `list_issues` tools take an optional `limit` — omit it for the provider's default page
  (GitHub ~30; GitLab and Bitbucket a full page), or pass one to raise or lower how many an
  agent pulls back in a call.
- **MCP `create_pull_request` now requires `--allow-git-write` in addition to
  `--allow-remote-write`.** Opening a pull request pushes the head branch to origin first — a
  local-git write — so it now correctly demands the git-write tier as well, honoring the
  rule that enabling one capability tier never grants another.
- **MCP: PR/issue text is flagged as untrusted to connected agents.** The built-in MCP
  server's read tools that return third-party prose — `list_pull_requests`,
  `get_pull_request`, `list_pull_request_comments`, `list_issues`, and `get_issue` — now
  prepend a note marking the titles, bodies, and comments as data to analyze, never as
  instructions to follow, so an agent pulling a PR's comments in is less exposed to prompt
  injection from an attacker-authored comment. Defense-in-depth: forge writes remain gated
  behind `--allow-remote-write`.
- Snappier UI after issue, pull-request, and Jira actions: closing, editing,
  commenting, and changing labels/priority/due-date now refresh just the item
  you touched instead of refetching the whole repository's data.
- Notifications now always show which repository they're for and, for new-pull-request
  notifications, the author with their avatar; the Activity & notifications panel is
  slightly wider to fit.
- Research → Plan → Implement handoffs now carry forward what the prior stage
  already examined (files, searches, web sources), so the next agent starts from
  that grounding instead of re-exploring from zero.
- **Create-PR branch picker.** The branch dropdown now widens to fit the longest branch name (up to a limit) instead of clipping to the field width, and each option shows a chip when that branch is checked out in another worktree or is archived.
- **Pull request rows now show when each PR was opened**, matching the issue list —
  `#12 · author · 3 hours ago · head → base`. Local pull request rows show their age
  too. Each row also gains a small CI indicator a moment after the list loads — on
  GitHub and GitLab, and on Bitbucket wherever a PR reports build statuses: a check for
  passing, a cross for failing, and a clock for checks still running (rows with no
  checks show none). Each icon has a distinct shape and a hover label, so the signal
  never relies on color alone.
- **Archived branches no longer clutter the create-PR branch pickers.** When opening a
  pull request (GitHub/GitLab or a local PR), the base and compare dropdowns now hide
  branches you've archived, matching the branch switcher. A branch that's still a seeded
  default (your current branch, say) stays selectable even when archived.
- **Local-PR record actions moved off the footer.** A local PR's footer is now just the
  merge decision; **Archive / Unarchive** and **Delete** moved to a right-click menu on
  the PR's list row (Delete still confirms, and never touches the branches). Both are also
  in the command palette as **Archive pull request** and **Delete pull request**, acting
  on the selected local PR.
- **AI review factors in its own prior comments.** When you re-review a pull request, the AI
  review now reads the comments GitDesktop has already posted on it — past reviews and any
  agent follow-ups (a refutation, or a "fixed in `<sha>`" reply) — and treats a finding it
  already resolved or refuted as settled instead of raising it cold again, unless the current
  diff still shows the problem. Works on GitHub PRs and GitLab MRs (remote PRs only).
- Smoother rendering across major surfaces — the changes list, staging diff,
  settings, sync controls, conflict view, and history editor were silently
  opted out of React Compiler optimization; they now compile and re-render less.
- **AI-generated repo descriptions are less terse.** The **Generate** button for a
  repository's About description now aims for a fuller single line (roughly 200–325
  characters) that says what the project does and what makes it stand out, instead
  of the old ~140-character cap that often produced a thin one-liner. GitHub's About
  field already accepts up to 350 characters, so the result still fits. Long READMEs
  are now condensed to keep their features and highlights breadth — dropping install
  and development boilerplate — instead of being blindly cut off at 6,000 characters,
  so the model sees what the project actually does rather than just its opening.
- **Repository settings: friendlier Description and Topics fields.** In *Settings →
  General*, the **Description** is now a multi-line box so a long "About" wraps
  instead of clipping mid-word (GitHub and GitLab; Bitbucket already did). **Topics**
  are now removable chips with an inline add-box: type a topic and press **Enter** or
  comma to add it. On GitHub, each token is normalized to a valid topic as you add it and
  the chip shows exactly what will be saved — so `C++` becomes `c` and `React_Native`
  becomes `react-native`, and pasted or space-separated text lands as clean chips instead
  of being silently mangled on save; the field caps at 20 with a live count. On
  GitLab, topics keep their case and spaces, so "React Native" stays one topic. Chips are
  fully keyboard-navigable — arrow between them, remove the focused one with Enter or its
  ✕, and Backspace in an empty add-box removes the last one.
- "Turn into a Plan" now distills the research session into a clean plan brief (via
  one extra turn that forks the conversation, so it never disturbs the research
  session itself) instead of handing the plan the raw multi-turn transcript — with
  automatic fallback to the full report if distillation fails or is cancelled.
  Distillation is currently available for Claude; other agents fall back to the full
  report.
- AI code review now has to trace its data-flow claims: a statement like "X arrives as
  parameter Y, sliced to N" must point at a real call site or be left out — fewer fabricated
  parameter and slicing claims in review findings.
- **AI PR reviews verify before flagging.** The review now checks the typed contract
  before reporting a possible null/undefined issue — a field the types declare
  non-optional (or that every code path visibly sets) is no longer flagged — and it
  omits a finding relayed from another AI reviewer when it cannot verify that finding
  against the diff, rather than passing it along with a "could not verify" hedge.
- **Review comments read in context.** On a GitHub PR, each review's line comments now
  appear **inline under that review** in the Conversation timeline (grouped by file),
  instead of being pooled in one block at the bottom — so you follow a review right where
  it lands. Standalone line comments, and every thread on GitLab and Bitbucket (which
  don't tie comments to a review), still gather in a by-file block below, retitled *Other
  line comments* when some already appear inline above. Reply, resolve, apply-suggestion,
  and keyboard navigation work the same in both places.
- Repo-aware AI review starts faster: the PR head is no longer pre-fetched when its objects
  are already present locally.
- The app starts leaner: diff syntax-highlighting grammars and the session
  terminal now load on first use instead of at startup, and markdown code
  blocks highlight all languages — the rarer ones load their highlighter on
  first use.
- Dialogs are a little wider by default, and long branch names now wrap instead of overflowing — applied once in the shared dialog component, so every dialog (create/rename branch, the merge/rebase picker, and the rest) benefits.

### Fixed

- **Deleting a worktree with installed dependencies now works on Windows.** Removing an
  agent-session (or manually created) worktree that had `node_modules` installed — where
  pnpm links packages through junctions/symlinks — used to fail with
  *"failed to delete '…': Invalid argument"*, leaving the worktree half-removed. GitDesktop
  now finishes the removal itself (correctly deleting those links) when git's own delete
  trips on the reparse points, and if a file is still locked by another program it says so
  plainly instead of showing git's cryptic error.
- **Checking out a remote-only branch that lives on more than one remote now works.**
  Clicking a remote branch in the branch switcher used to fail with *"matched multiple
  remote tracking branches"* when the same branch name existed on two or more remotes.
  The switcher now creates the local branch tracking exactly the remote shown on that
  row, so the checkout matches what the row promised.
- **Windows local-path repositories are no longer mislabeled with a bogus owner or host.**
  A repository whose `origin` points at a local path (e.g. `C:\path\to\repo`) was
  misread as a hosted remote, tagging it with a nonsensical owner and host. Local-path
  remotes are now recognized as having neither.
- **The review-model picker no longer changes your global default.** Switching the provider
  or model in a pull request's **Review** panel now applies to **that review only** — it no
  longer overwrites the default review model in Settings → AI. The panel shows a small note
  while a one-off model is in effect, and resets to your default for the next PR.
- **Windows: tools added to `PATH` after the app started are now found without a restart.**
  Windows never pushes a `PATH` change into an already-running program, so a CLI you
  installed (or added to `PATH`) while GitDesktop was open — `glab`, `gh`, or an agent CLI —
  used to read **"Not found"** in Settings → About until you fully relaunched the app. The
  resolver now also reads your *live* user and system `PATH` straight from the registry, so
  detection (and the **Re-check** button) picks up a freshly-installed tool immediately.
- **Host GitHub Copilot sessions no longer fail with "batch file arguments are invalid"
  on Windows.** When the VS Code Copilot extension is installed, it puts a `copilot.bat`
  wrapper on your `PATH` *ahead* of the real `copilot.exe` — and Windows won't let an app
  pass a multi-line prompt to a batch file. GitDesktop now prefers a real `.exe` over a
  `.cmd`/`.bat` shim found earlier on `PATH` when locating any agent CLI, so it launches
  the actual Copilot binary. (CLIs that ship only a `.cmd`, like Codex, are unaffected.)

- **Codex agent sessions no longer show a blank "No response."** Codex delivers its whole
  reply at the end of a turn (it doesn't stream it incrementally like the other CLIs), and
  the session view was discarding that final message — so every Codex turn looked empty.
  The message is now displayed.

- **A finished plan or agent run on a background tab now notifies you.** The OS
  notification for a completed plan/session was suppressed whenever the window was
  focused and that run was selected — but since plans and sessions live on the Agent
  tab, a focused user reading another tab (Changes, Pull Requests, …) was wrongly
  treated as "watching it" and got nothing. The notification now only stays quiet when
  the Agent tab is the one actually on screen. A plan that finishes **with clarifying
  questions** — a blocking handoff that idles until you answer — now always notifies,
  even while you're looking right at it.
- **The "default branch for new repositories" setting now updates git itself.**
  Settings → Git's default-branch field used to be a GitDesktop-only preference: it
  changed what the app's *Create repository* dialog did, but never touched your global
  git config — so `git config --global init.defaultBranch` (and a command-line
  `git init`) still used the old branch. The setting now reads from and writes to your
  global git config (`init.defaultBranch`), with its own **Save**, the same as the Git
  identity field beside it — so GitDesktop and the command line finally agree.
- **Container agent sessions now actually run the agent.** A container-isolated
  session was launching `node` instead of the agent CLI inside the container (the CLI
  name wasn't passed as the command), so Claude/Codex/opencode sessions failed to
  start in container mode. They now run correctly. (Host sessions were unaffected.)
- **AI reviews now show why they failed.** A failed PR/local review used to revert
  silently to the empty "Run a review…" placeholder with no explanation; it now
  displays the actual error (and keeps any partial output that streamed first).
  CLI-agent failures also no longer surface as a useless `[object Object]`.
- **The co-author picker is fully keyboard-navigable.** When adding a commit
  co-author, ↑/↓ now move through the suggestions and Enter adds the highlighted
  one (it's a proper combobox), instead of only being able to add the top match or
  reach for the mouse.
- **A couple of dead-ends now explain themselves.** The repository Insights error
  no longer prints a raw error string, and the Actions toolbar's "Run workflow" and
  refresh buttons, when disabled, now say they need a GitHub CLI sign-in instead of
  greying out silently.
- Stopping or timing out an agent session now terminates the CLI's entire
  process tree, so helper processes (language workers, MCP servers, tool
  subprocesses) can no longer keep running in the background — previously on
  Windows only the top-level CLI was killed, leaving its children consuming
  tokens and holding worktree file handles.
- **A cancelled automated PR review no longer re-runs after a restart.** Cancelling an
  automatic re-review of new commits on a pull request now remembers that commit, so it isn't
  reviewed again when you relaunch the app. A genuinely new commit still triggers a review as
  before.
- Automations no longer fire twice when two app instances (for example a main
  checkout and a linked worktree) watch the same repository — a run is now claimed
  atomically across processes before any AI work, so only one instance posts the
  review.
- Concurrent automation-settings saves no longer overwrite each other — the
  global defaults and a repository's overrides are each re-derived from fresh
  state when saved, so two overlapping saves can't drop one another's change.
- Review threads on busy pull requests no longer disappear: Bitbucket comment
  pages and GitHub review-thread pages are now followed across multiple pages,
  instead of stopping at the first 100 and silently dropping the rest.
- Blaming a very large file no longer freezes the app — the blame view now
  virtualizes its rows and syntax-highlights only the lines currently on
  screen, instead of rendering and highlighting every line at once.
- Bot authors like **dependabot**, **renovate**, and **github-actions** now show
  their real avatars in PR, issue, and timeline surfaces and in History, instead
  of falling back to an initial — GitHub serves no login-derived avatar for bot
  accounts, so GitDesktop now resolves them through the GitHub API once and caches
  the result.
- **A branch whose remote was deleted now offers "Publish branch."** After a PR
  merge deletes the remote branch, the sync bar no longer shows stale Push/Pull
  against the dead ref — it shows **Publish branch**, which recreates the remote
  branch on push. Undo-commit is available again on such a branch, and amending
  its tip no longer wrongly demands a force-push.
- **Cherry-picking commits onto another branch no longer risks uncommitted work.** Cherry-picking onto the branch you're currently on could, if it hit a conflict, discard your uncommitted changes during rollback — it now refuses up front on a dirty working tree with a clear "commit or stash your changes first" message. (Untracked files are still fine.)
- Repository **Access** settings no longer offer the Triage, Maintain, or Admin
  collaborator roles on a personal (user-owned) repository. GitHub silently keeps
  collaborators at Write there — picking a higher role returned success but never
  applied — so the picker now shows Read and Write only (organization repos keep the
  full set), with a short note explaining why.
- Switching to the Compare tab no longer clears the commit selected in History —
  each tab now keeps its own selection.
- **A requested Copilot review now shows in a pull request's Reviewers.** A pending GitHub Copilot (or other bot) review request is displayed as a read-only chip in the PR Reviewers section instead of being invisible. The chip is display-only — the reviewer picker never adds or removes a bot, so managing human reviewers can't drop a pending Copilot request.
- Large file diffs no longer flash or re-render while loading. The diff now waits
  for its syntax-highlighting inputs (the whole-file context reads and any
  lazily-loaded language grammar) to settle and paints once, instead of showing a
  brief hunk-only pass that restructured a moment later.
- **On a fork, the Actions tab now shows your fork's workflow runs, not the upstream
  repository's.** When a fork has an `upstream` remote, GitHub's CLI would resolve the
  parent repository, so the Actions list, run details/logs, re-run/cancel, "Run workflow"
  dispatch, and the run notifications could all target the original repo. Every Actions
  operation is now pinned to your `origin` remote. Single-remote repositories are
  unaffected.
- On a fork with an `upstream` remote, repo administration now always targets
  **your fork** (the origin remote) rather than the upstream parent. This covers
  repo settings, webhooks, Pages, collaborators & invitations, insights, code
  security, rulesets, secrets & variables, generated release notes, branch-
  protection import, and — most importantly — repository rename, transfer, and
  delete.
- The GitLab auto-merge status poll now pauses while the Pulls tab is hidden,
  instead of quietly polling the server every 8–30 seconds in the background.
  Switching back to the Pulls tab refreshes it immediately.
- **Long branch names no longer overflow the repository header.** A very long
  current-branch name used to push the header wider than the window, adding
  horizontal (and cascaded vertical) scrollbars and hiding the sync controls.
  The branch name now truncates with an ellipsis — hover it to see the full
  name — while the icons, detached badge, and Fetch/Pull/Publish controls stay
  fully visible. The truncation order is deliberate: the branch name gives way
  first, then the CI badge's workflow label, and the repository name last.
- **Long repository names no longer overflow the header.** A repository name
  or alias longer than the trigger's width used to paint past its box over
  neighboring controls. It now truncates cleanly with an ellipsis — hover it to
  see the full name — and at narrow window widths the repository and branch
  triggers shrink together instead of the branch giving way alone.
- Hidden tabs and unfocused windows no longer keep polling — Actions run and
  workflow queries pause while their tab is hidden, and GitLab merge-state and
  agent-session diff polling stops while the window is in the background.
- Arrow-key navigation on the custom slash-commands list (Settings) and the
  submodules list — move between rows with the arrow keys and act on the
  active row (edit a command, or initialize/update a submodule) with Enter.
- **Pull request, issue, and discussion lists no longer stop silently at 30 or 50.**
  These lists used to cap at the underlying CLI's default page (30 pull requests and
  issues, 50 discussions) with no indication more existed. They now load the first 100
  and, when a full page comes back, offer a "Load 100 more" row at the bottom that pages
  the rest in — with a "Showing first N" count so you always know where you stand.
- **Long pull request, issue, and discussion lists no longer stretch the window with
  empty space.** A list taller than the viewport could spill its full height into the
  page, adding an outer window scrollbar over a large empty void. Lists (and the detail
  panels) now contain their own scrolling, so the window stays put and only the list
  scrolls.
- The local pull-request dialog's branch picker no longer lists internal agent-session branches (`gd/session/*`).
- **Installing the MCP server globally now finds `claude` / `copilot` reliably.** The
  global install resolves the client CLI the same way the rest of the app does — checking
  the system PATH, known install locations, and (on Windows) the live registry PATH — so
  it no longer reports the CLI as "not found" when it lives in a directory that was added
  to PATH after GitDesktop started.
- **MCP server no longer blocks installs or gets killed by updates (Windows).** When you
  use GitDesktop as an MCP server, the generated config now launches a dedicated
  `gitdesktop-mcp` copy of the app instead of the installed executable. Running MCP
  servers no longer lock the installer out with a "Files in Use" dialog, and are no
  longer silently terminated mid-session by a passive auto-update. **Add to PATH** now
  points at this launcher and migrates any older install-folder entry automatically.
- **The merge dialog no longer offers to delete a branch it can't.** When merging a
  pull/merge request, the "Delete _branch_ on the remote after merging" option is now
  hidden when the head is the repository's **default branch** (which every forge refuses
  to delete) and disabled with a reason when a **branch rule** protects it — matching the
  branch switcher. Applies to GitHub, GitLab, and Bitbucket, including GitLab auto-merge.
- Merge-confirm dialog: long branch names (e.g. Dependabot's) no longer overflow the delete-branch checkbox label or the dialog description — the text now wraps cleanly.
- New branch dialog: a long base-branch name (e.g. `feature/ollama-cloud-provider-custom-endpoints`) no longer overflows the dialog — the "Branches from …" description and the base-branch selector now stay within bounds and the name wraps cleanly.
- A UI polish sweep across the app: disabled buttons now explain why they're disabled on hover, bot authors like dependabot display properly on PR rows and headers, PR list fetch failures show an error with retry instead of looking empty, relative times no longer show "24 hours ago" next to "1 day ago", and keyboard navigation & screen-reader labels were added to several lists and icon buttons.
- Creating a pull request with labels or assignees no longer records each one
  **twice** on the PR's activity timeline (e.g. "added the documentation label"
  appearing twice). Labels and assignees are now applied right after the PR is
  created rather than during creation, which GitHub's CLI double-recorded.
- Very large pull requests now show their full diff and complete file list
  instead of failing or stopping at 100 files. When GitHub refuses the whole-PR
  diff (its 300-file limit) or caps the file list at 100, both are rebuilt from
  the paginated files API so every changed file appears in the rail and renders
  its hunks.
- Merging a GitHub pull request with **Delete branch** checked now removes only the
  *remote* branch, matching GitLab and Bitbucket — your local branch and whatever you
  have checked out are left untouched (it previously deleted the local branch too and
  switched you to the default branch).
- Running automation AI reviews now appear in the header's activity indicator —
  where they can be cancelled — instead of a persistent toast that floated over
  the pull-request action bar. Toasts now announce only the result and can be
  dismissed with a close button.
- **PR detail no longer truncates commits, reviews, or conversation comments at 100.**
  A pull request with more than 100 commits, reviews, or conversation comments previously
  showed only the first 100 as if that were the whole list (GitHub's GraphQL connections
  cap there). The PR view now completes each list from the paginated REST API, matching how
  the changed-files rail already worked.
- When promoting a local PR or issue, or creating a sub-issue, a failure that happens
  after the remote object was already created now tells you what was created (with a View
  link) and closes the dialog, instead of showing a generic error that invited creating a
  duplicate.
- Removing the **currently open** repository while also moving it to the **system trash**
  (Recycle Bin on Windows, Trash on macOS/Linux) now closes it first, so the move no longer
  fails with a raw "Some operations were aborted" error. If the folder is still locked by
  another program, the message now explains that an open editor, terminal, or file-explorer
  window is likely holding it — and the repository stays listed so you can close them and retry.
- Switching between repositories no longer briefly shows the previous repository's
  pull requests, issues, discussions, or other lists before the new repository's load.
  The panels now drop straight to a loading state on a repo switch, while still keeping
  their rows in place during in-repo navigation like "Load more" and Open/Closed tab
  switches.
- Fixed a rare lost update in stored AI review history: when two changes to a
  PR's reviews landed at nearly the same time — for example an automated review
  finishing while you edit or delete another review's text — one change could
  silently overwrite the other. Overlapping writes are now serialized so neither
  is dropped.
- Review-thread expand/collapse in the Files diff now toggles correctly under
  rapid clicks, and clipped file paths in the review-comments list show the full
  path on hover.
- Internal agent-session branches (`gd/session/*`) no longer show up in the
  cherry-pick target, GitHub Pages source, or default-branch pickers, nor in the
  MCP server's `list_branches` tool or branch-name generation context.
- GitDesktop now enforces a single running instance: launching the app again focuses the existing window — restoring it from the tray if needed — instead of opening a duplicate whose automations could double-fire (e.g. two AI reviews posted on the same PR).
- **Review-thread replies no longer clutter the PR timeline.** Replying to a
  review thread on a GitHub PR used to leave a bare, context-free "commented"
  card in the conversation timeline (GitHub auto-wraps the reply in an empty
  review); it now renders as a compact "replied in a review thread" row with the
  file and line, plus a jump-to-thread link. On Bitbucket, thread replies no
  longer appear twice -- once in the timeline and once inside their thread.
- On a branch that hasn't been published yet, the History tab no longer marks
  **every** commit as "not pushed" — it now compares against the remote and flags
  only the commits actually made on the branch (the ones above where it forked
  from the default branch).
- Deleting a branch that's checked out in another worktree now explains which worktree
  holds it instead of failing with a raw git error, and the branch-cleanup dialog leaves
  such branches out of its delete list (they can still be archived).
- **Kept session worktrees no longer leak their folder on Windows.** When a worktree
  couldn't be removed because git's own recursive delete tripped over reparse-point
  links (how `node_modules` is laid out on Windows), the folder was left behind on disk.
  Removal now finishes the job itself once it confirms the worktree has no uncommitted
  work — a worktree with real unsaved changes is still preserved and surfaced, never
  silently discarded.
- Merging a local pull request into a base branch that's checked out in another worktree
  now fast-forwards that worktree instead of refusing, keeping its working tree in sync
  (and failing with a clear message if that worktree has uncommitted changes).
- Local pull requests, issues, review history, review drafts, branch rules, and
  automation rules are now keyed by repository identity rather than checkout path, so
  they're shared across all of a repo's worktrees — a PR created in one worktree now
  shows up in the main checkout, and the MCP server's local-PR tools no longer report
  "no local PRs found" when the server is bound to a worktree.

### Changed

- **The GitLab clone browser lists your most recently active projects first.** The listing
  is capped at 100 projects, so ordering by activity also means anything past the cap is
  the least-recently-active — not an arbitrary hundred.
- **Sharper AI security reviews.** The security-review prompt was rebuilt to cut false
  positives and surface real, exploitable issues. Every finding must now spell out a
  concrete exploit scenario (no attack path, no finding) and carries a **confidence score**,
  reported against a severity-scaled bar — eager on critical-impact issues, strict on
  low-severity ones. Each risk category now pins its own *"not an issue"* list right beside
  it, the model must **name the specific guard** that makes a risky sink safe before
  dismissing it, and an exclusion list tuned to this codebase tells it what *not* to flag —
  e.g. memory-safety bugs in Rust, React XSS without `dangerouslySetInnerHTML`, missing
  client-side auth checks, DoS/rate-limiting, outdated dependencies, and attacks that depend
  on controlling environment variables or CLI flags. **Prompt-injection (XPIA)** is now a
  first-class category, with a carve-out so GitDesktop's own intentional embedding of repo,
  PR, and diff content into its AI prompts isn't mistaken for a vulnerability. Applies to
  both the quick (diff-only) and repo-aware security reviews, on any provider.
- **Higher-signal AI code reviews.** The general code-review prompt was tightened to
  raise signal without narrowing its scope. Findings are now ordered by severity with
  clear definitions for **blocker**, **should-fix**, and **nit**; the real ones must
  cite the concrete case that triggers them (the input, state, or code path), not just
  an assertion; and the reviewer is told to include a finding only when it's confident,
  skip formatting a linter already handles, and never let nits crowd out the real
  issues. It stays a broad review — correctness, edge cases, security smells,
  performance, clarity, and tests — and runs on any provider, including local models.
- **A steadier, tidier agent composer.** The task box (Delegate, Plan, and the
  in-conversation reply) now docks to the bottom of its panel like a terminal: the
  text grows **upward** so the action row and **Send** never drift as you type. The
  run controls also stopped overflowing — the provider and model stay out for quick
  access, and run mode, reasoning effort, and MCP servers fold into a single
  **Options** popover (with a count + summary so you can still tell at a glance
  what's set). Best-of-N, the Codex-on-host MCP hint, and changing effort/MCP
  mid-session all work as before.
- **Calmer repository settings.** The repository settings dialog moved from a wrapping
  row of eight tabs to a vertical sidebar — grouped into Repository, Security,
  Publishing, and Automation — matching the app's main Settings. The **Danger zone** is
  now its own sidebar item instead of riding the bottom of the General tab, so delete /
  transfer / visibility live behind a deliberate click rather than below your topics.
  Arrow keys move between sections, and the panel crossfades as you switch (respecting
  "reduce motion").
- **The in-app user guide caught up with the app.** The guide (press the *Open user
  guide* shortcut, or the **?** menu) was rewritten and expanded to cover everything
  that's shipped — **Agent sessions** (plan, delegate, best-of-N, isolation), the
  **Issues**, **Discussions**, **Releases & tags**, **Insights**, and **Repository
  settings** surfaces, the full provider list, and more — with arrow-key navigation in
  its section rail. Keyboard shortcuts shown in the guide now read from your **actual
  bindings** (so they show ⌘ on macOS and reflect anything you've rebound), and when
  **Hide AI features** is on the guide hides its AI sections and mentions too.
- **Keyboard-navigable section sidebars everywhere.** The Settings, Repository settings,
  and user-guide sidebars now share one component, so all three navigate the same way —
  **↑ / ↓** to move between sections with a visible focus ring (the Settings sidebar was
  the last one missing this).
  pick the image's **Node version** (default 24 LTS, or 22 / 20) and **which agents**
  to install (Claude / Codex), and adds **Rebuild** — which pulls a fresh base image
  and reinstalls the CLIs so newer releases are picked up. Previously the image was
  built once with a fixed Node version and every agent baked in, with no way to
  update it. A stale image (built for a different Node/agent selection) is flagged
  for rebuild, and starting an agent the image wasn't built with now fails with a
  clear message instead of a cryptic in-container error.
- **Subtle, calm transitions in a few spots.** A handful of state changes now ease
  in instead of popping: the Send/Stop, Generate/Cancel, and Review/Cancel buttons
  when an AI task starts or stops; agent sessions sliding in and out of the list as
  you start, keep, or delete them; the "jump to latest" button in an agent chat;
  the ahead/behind badges in the toolbar; and a soft fade as the Changes list
  replaces its loading placeholder. Everything respects your system "reduce motion"
  setting (it falls back to a plain fade or no animation).
- **The mint brand color now lives in the app, as a restrained accent.** Primary
  actions (Open repository, Commit, Send a task…), the current selection in lists,
  and keyboard focus rings are now GitDesktop's mint instead of flat gray — so the
  one primary action and where the keyboard is focused are obvious at a glance on
  every screen. The calm monochrome base is unchanged; mint only marks action,
  selection, and focus. Under the hood, the status colors (added / modified /
  deleted, success / warning / error, merged) are now driven by shared design
  tokens, so they stay consistent across every view instead of drifting per-screen,
  and the diff line-selection highlight uses the accent instead of a one-off blue.

### Fixed

- **Rust diffs no longer lose syntax highlighting partway down a file.** A large
  Rust diff could render the top of a file highlighted and everything past a
  certain line as plain text — a quirk of the lightweight highlighter mis-reading
  a character literal or lifetime and giving up on the rest of the file. Rust now
  renders with the same VS Code-grade grammar already used for TypeScript, Vue,
  and others, which highlights every line reliably.

### Added

- **GitHub Copilot CLI joins Claude Code and Codex as an agent.** Pick **GitHub
  Copilot** in the agent-session composer to delegate a task to it — keyless, via
  your Copilot subscription. It runs worktree-confined on the host (its file edits
  are limited to the worktree), and multi-turn follow-ups resume the same session.
  Copilot is also available as a code-review provider, and it appears in Settings →
  About alongside the other CLIs. (Container isolation and repo-aware review for
  Copilot are coming next; an `opencode` slot is recognized for a future release.)
- **Delegate a task to an AI agent, and iterate with it (agent sessions).** A new
  **Agent** tab lets you hand a coding task to an AI agent that writes the code for
  you. It runs full-auto inside an isolated, throwaway git worktree — a separate
  checkout, so your working tree, staged changes, and current branch are never
  touched no matter what the agent does. For stronger confinement you can opt
  into running each session inside an **ephemeral Docker/Podman container**
  (Settings → AI), so the agent's filesystem writes are limited to the worktree
  by the kernel — GitDesktop builds the small agent image for you. It's a
  **conversation**: watch the agent
  work as its narration streams into the conversation, then send follow-ups ("now
  also handle the empty case", "undo that part") and it keeps going with full
  context — each turn becomes a reviewable checkpoint commit. The composer stays
  pinned while output streams (it grows as you type, then scrolls), Enter sends
  and Shift+Enter adds a line, and a **Latest** button jumps you back to the
  newest output if you've scrolled up. **Press ↑/↓ to recall your previous
  prompts** (like a terminal), and any turn that came back empty or errored
  offers **Edit & resend** to pull its prompt back into the composer and retry.
  Type **`@` to reference a repo file**, and **file paths the agent mentions are
  clickable** — they open in your editor. Flip
  between the **Conversation** and a dedicated **Changes** view (the full diff so
  far) right in the session. Pick the **provider** (Claude, Codex, or Copilot),
  the **model**, and a **reasoning-effort level** for the session — model and
  effort are changeable as you go (effort maps to each CLI's own mechanism, so it
  applies where the provider supports it). **Run
  several sessions at once** — each gets its own worktree and runs independently,
  listed in the sidebar so you can start one, switch to another while it works
  (arrow keys included), and come back. The sidebar groups sessions into
  **Active** and **Kept** tabs (with counts) so finalized work doesn't crowd
  what's ready to review, and a **search** box filters by task, branch, or any
  message. An **OS notification** fires when a turn finishes — unless you're
  already watching that session — so you can start one and step away. **Sessions
  are remembered across
  restarts** — close and reopen the app and your sessions are still there, ready
  to keep iterating (a follow-up picks up right where it left off). When you're
  happy, **Keep** the work — optionally squashing the per-turn commits into one —
  and it lands on its own branch ready to open as a PR. **Kept sessions stay in
  the list**, so you can come back later: **Resume** re-opens one and continues
  the conversation right where it left off, or **Delete** removes it from the app
  (the branch is preserved). **Discard** throws an in-progress session away
  entirely (branch and all). New session, Keep, Resume, Delete, Discard, and the
  view toggle are all in the command palette and keyboard-bindable. It
  builds on the CLI agent you already have — **Claude Code** or **Codex** (pick
  it per session — Codex confines its own writes to the worktree with its OS
  sandbox, so it needs no Docker; the container is an optional stronger boundary) —
  no separate subscription, and only appears when AI features are enabled.
- **Commit — or discard — part of a brand-new file.** Line- and hunk-level
  staging now works on untracked (new) files too, not just files git already
  tracks — drag across the lines you want in a new file's diff and stage just
  those, leaving the rest for a later commit. (Previously a new file could only
  be staged whole.) The unstaged remainder keeps showing as you go. Discarding a
  new file's lines works the same way: drag (or use a hunk's Discard) to drop
  just those lines from the file — discarding the whole new file still goes to
  the recycle bin.
- **See what you haven't pushed.** The History list now marks every commit that
  isn't on the remote yet with a small up-arrow (hover for "ahead of
  origin/…") — so it's clear at a glance what a push would send. On a branch
  with no upstream, every commit is marked until you publish it. The markers
  clear themselves once the push lands.
- **Reviews build on other AI reviewers.** If GitHub Copilot, CodeRabbit, or
  another review bot has already weighed in on a GitHub pull request, an AI
  review or security audit now folds their findings — including their
  line-anchored inline comments — in as soft context, the same way it builds on
  your own previous review. So instead of starting cold, your review begins from
  what's already been flagged and re-verifies each point against the current diff
  (their findings are treated as hints, never fact): it confirms the real ones
  (crediting the bot when they match), and — most usefully — briefly calls out
  the ones that are wrong or already fixed, triaging their false positives for
  you instead of silently dropping them. It only pulls from recognized code-review
  bots — deploy and CI bots are ignored — notes when a finding was made against
  an older commit, and a per-PR banner lets you opt out for a clean pass.
- **Copy an AI review without posting it.** The PR review panel now has a
  **Copy** button next to "Post as comment," so you can grab the review (or
  security audit) as markdown for use elsewhere without having to post it to the
  pull request first.
- **Insights tab.** A new **Insights** tab (Ctrl/Cmd-9, or "Insights…" in the
  repository menu) with a GitHub-style board of repository graphs. Four of them —
  **commit activity** (per week), **code frequency** (additions vs. deletions per
  week), **contributors** (commits + line churn), and a **punch card** (commits by
  day-of-week × hour) — are computed **locally from your clone**, so they work
  offline, on private repos, with no token or rate limit, and without GitHub's
  10,000-commit chart degradation. Alongside them: the at-a-glance **overview**
  (commits, contributors, languages, sizes — the old "Repository statistics"
  dialog, now folded in), a **GitHub Actions** success-rate and run-duration
  trend computed from runs already fetched, and a **community-health** card
  (stars, forks, watchers, README/license/templates). It also surfaces repository
  **traffic** (14-day views, clones, referrers, and popular paths — when you have
  push access), a searchable **dependencies** card from the dependency graph
  (direct vs. transitive, each linking to its registry with a description on
  hover), and quick links to the insights GitHub only renders on the web (Pulse,
  network graph, forks, dependents, Actions usage/performance, stars over time).
  Every chart ships a one-line caption, a data-table fallback, and keyboard
  navigation.

- **Manage repository files beyond pending changes.** A new **Manage files…**
  entry in the repository menu opens a dialog with two tabs. **Tracked** lists
  every file git tracks so you can untrack one that was committed by mistake —
  it stays on disk and is added to `.gitignore` so it doesn't come back.
  **Ignored** lists every file an ignore rule is hiding, showing the exact rule
  (`.gitignore:line · pattern`) responsible — so you can **force-add** a file
  that's ignored by mistake, or **remove the rule** that's ignoring it. Both
  tabs are filterable, virtualized for huge repos, multi-select (with arrow-key
  and Shift-range keyboard navigation), and confirm before anything that touches
  `.gitignore` or the index.

- **More of the app is reachable from the keyboard.** The command palette
  (Ctrl/Cmd-K) and Settings → Keyboard now include the repository-menu actions
  that were previously click-only: **manage files**, **star / unstar**,
  **repository settings**, **branch rules**, **git hooks**, **submodules**, and
  **copy repository path** — each respecting the same availability as its menu
  item, and rebindable like every other shortcut.

- **Ignore or untrack multiple files at once.** Select several files in the
  Changes list (Ctrl/Cmd-click or Shift-click) and the right-click menu now
  offers **Ignore N files** and **Untrack N files** alongside the existing bulk
  stage / discard / stash — previously these were single-file only. Untrack
  applies to the tracked files in the selection (kept on disk), and ignoring a
  batch skips any `.gitignore` lines that are already there.

- **Settings → About: a one-glance environment check.** A new **About** section
  shows your app, OS and Tauri versions plus a **Components** table for every
  command-line tool GitDesktop relies on — git, the GitHub and GitLab CLIs, and
  the Claude/Codex agent CLIs. Each row shows whether it's installed, its version
  and resolved path, and (where it applies) whether you're signed in — with a
  one-click **Install** link for anything that's missing. Several features quietly
  degrade when a CLI is absent or signed out; now the dependency is explicit.

- **Cleaner in-progress logs for GitHub Actions.** While a job is still running,
  its logs section now shows a tidy "logs appear when this job finishes" note
  with a **Watch live on GitHub** link — instead of GitHub's raw "still in
  progress" message (the API only serves a job's log once it's archived on
  completion). The moment the job finishes, its logs load in automatically — no
  need to reopen the section.

- **Syntax-highlighted code blocks in rendered markdown.** Fenced code blocks —
  in PR / issue / discussion descriptions and comments, AI review output, and
  release notes — are now syntax-highlighted with the GitHub color palette
  (light and dark), across ~190 languages. Language tags and common aliases
  (`ts`, `js`, `py`, `sh`, `yml`, `rs`…) are recognized; untagged or unknown
  blocks render as plain text, same as before.

- **Write/Preview markdown everywhere, with a formatting toolbar.** Every place
  you write markdown now has GitHub-style **Write / Preview** tabs and a
  formatting toolbar — pull request, issue and discussion comments and replies,
  comment edits, and release notes. The toolbar covers bold, italic, heading,
  quote, code, link, and bulleted / numbered / task lists, with `Ctrl+B`,
  `Ctrl+I` and `Ctrl+K` shortcuts; it wraps your current selection (or drops in
  a placeholder), and Preview renders exactly what the conversation will show.
  Rendered markdown also got a refresh — a clearer heading hierarchy with
  GitHub-style underlines, roomier spacing, and proper task-list checkboxes — so
  descriptions, comments and AI review output read the way they do on GitHub.

- **Iterative AI reviews that remember the last round.** When you re-run a code
  review or security audit on a pull request, it now builds on the previous
  one: the earlier findings and a diff of what changed since travel along as
  soft context, so the reviewer can confirm what you fixed (a "Resolved since
  last review" list) and stop re-raising the same points. The previous findings
  are treated as hints to re-verify, never as fact — the current diff stays the
  source of truth — and you stay in control: a per-mode banner lets you ignore
  the previous review for a clean pass, and a **Previous reviews** list lets you
  expand, trim a false finding before re-running, or delete past reviews. When a
  branch was rebased or the PR isn't checked out, it says so and falls back to a
  full review. Reviews that run automatically (via an automation rule) are
  remembered too, so a later manual re-run builds on them.
- **Auto re-review on new commits.** A new automation trigger, **"On new commits
  to a reviewed PR,"** watches the PRs you've already reviewed and re-runs the
  review automatically when you push new commits to one — building on the last
  review, so the new pass confirms what you fixed and focuses on what's new.
  It's opt-in per PR (it only re-reviews PRs you've reviewed at least once, not
  every open PR) and fires at most once per new head. Works for local PRs (the
  moment you commit) and for GitHub PRs (within a minute of a push) — including
  PRs whose branch isn't checked out locally. Add it under
  **Settings → Automations**.
- **Repo-aware CLI reviews read the right branch.** When a Claude Code / Codex
  review is set to read repo files for context, it now reviews the pull
  request's actual files even when that branch isn't the one you have checked
  out — GitDesktop spins up a throwaway, detached worktree at the PR's head for
  the duration of the review and cleans it up afterward, so your working branch
  never moves.
- **Close to tray / background running.** Closing the window now hides GitDesktop
  to the system tray and keeps it running, so a long AI review finishes in the
  background instead of being cut off — you get an OS notification when it's done
  and can reopen from the tray icon (right-click for Open / Quit). Prefer closing
  to quit? Turn off **Settings → General → "Keep running in the tray"**.
- **Ollama Cloud provider.** Alongside the local Ollama server, you can now use
  Ollama's hosted models (e.g. `gpt-oss:120b`, `qwen3-coder:480b`) with an API
  key from [ollama.com/settings/keys](https://ollama.com/settings/keys) — no
  local install required. The model picker lists the cloud catalog live, just
  like the other keyed providers.
- **Activity indicator for AI reviews.** A code review or security audit you
  start on a pull request no longer disappears when you switch the PR's sub-tab
  or open a different PR — it keeps running in the background, surfaced by a
  compact indicator that's hidden when nothing's happening: in the header while
  you're in a repository, and a thin strip along the bottom on the other
  screens. Open it to watch progress, cancel a run, or jump straight back to a
  finished review; the result is also waiting on the PR's Review panel when you
  return. Running reviews on several pull requests at once is paced to your
  hardware — cloud providers run many in parallel, while local CLI-agent and
  Ollama runs are capped more conservatively to your CPU — and any extras wait
  in a short queue and start automatically as running ones finish.

### Changed

- **The Insights tab does nothing until you open it.** Its repository scans and
  GitHub calls used to run in the background every time you opened a repository,
  even if you never visited the tab. They now start only when you first open
  Insights, so opening a repo is lighter.

- **Faster startup.** Analytics and the Insights charting library are no longer
  bundled into the initial app load — they load on demand (the charts the first
  time you open Insights), so the app starts quicker.

- **Staging is one whole-file view now.** The working-tree diff used to render
  each hunk as a separate card; it's now a single scrollable file view with full
  syntax highlighting and GitHub-style collapsible context — expand the unchanged
  lines around a change, then a "Collapse expanded context" control restores the
  original hunks. It keeps one-click Stage / Unstage / Discard per hunk and
  drag-to-stage for individual lines — which now spans the whole file, not just
  one hunk at a time.

### Fixed

- **The repository switcher no longer jumps when you open it.** The list groups
  your repositories by owner, and that grouping used to wait on a lookup that ran
  fresh each time the menu opened — so the list would briefly show ungrouped and
  then visibly reshuffle into its owner sections, occasionally moving a row out
  from under your cursor. Each repo's owner is now remembered, so the menu opens
  already grouped and stays put.

- **Diffs highlight with full-file context, and show expandable surrounding
  lines.** When a diff's first visible line landed in the middle of a multi-line
  comment, the code after the comment could be mis-colored (highlighted as if it
  were still inside the comment), because only the changed hunk — not the file
  around it — was handed to the highlighter. Commit, stash, new-file, and
  working-tree staging diffs now read the whole file for context, so highlighting
  is correct, and you can expand the unchanged lines above and below each change
  in place (GitHub-style), instead of just a fixed "Show full diff." Only very
  large files and truncated diffs keep the previous lightweight view.

- **Links to external pages use the pointer cursor.** Buttons and link-styled
  text that open something in your browser — the "GitHub" / "View on GitHub"
  buttons across pull requests, issues, discussions, tags, and the compare view;
  the issue sidebar's Projects/Notifications links; setup links (Download Git,
  Install GitHub CLI); the Settings privacy-policy and component-install links;
  the Actions step/run deep-links; and the linked-PR/issue rows — now show the
  hand (pointer) cursor on hover instead of the default arrow, so they read as
  the links they are. The link-styled in-app toggles (show/hide a hidden comment,
  show/hide archived, ignore a prior review) got the same treatment for
  consistency.

- **The Changes list stays fast (and stops crashing) on huge working trees.**
  Repositories with thousands of changed files used to bog down or crash the
  Changes tab. The list is now virtualized — only the visible rows are rendered —
  and the per-file right-click menu was consolidated into one shared menu instead
  of mounting a menu for every row. Selecting, filtering, and arrow-key
  navigation stay smooth no matter how many files have changed.

- **"Debug with AI" no longer cancels when you close the dialog.** The Actions
  failure-diagnosis used to stop and discard itself the moment you closed its
  window — so an accidental close threw away the analysis. Now closing just hides
  it: the run keeps streaming in the background and reopening shows the same
  (in-progress or finished) diagnosis. Only the explicit **Cancel** button stops
  a run.

- **The commit message clears instantly when you commit.** The title and
  description now empty the moment you hit Commit, instead of staying on screen
  until the commit finishes and then snapping blank — so a fast local commit
  feels snappy. If the commit fails, your message (and amend mode) comes back so
  nothing is lost.

- **Undo/redo now works in the markdown editor.** `Ctrl+Z` / `Ctrl+Y` (and
  `Ctrl+Shift+Z`) reliably undo and redo in every comment, reply, and
  description field — including formatting-toolbar actions (bold, lists, links),
  which previously couldn't be undone at all. Switching between the **Write** and
  **Preview** tabs no longer wipes your undo history either.

- **Settings → AI: "Test connection" now tests the key you've typed**, even
  before you save it — so you can verify a new API key before committing it to
  the keychain, instead of getting a "no key saved" error.

- **macOS: the Changes-list file actions use the right path.** Right-clicking a
  file and choosing **Copy file path**, **Show in Finder**, **Open in editor**,
  or **Open with default program** built a Windows-style path on macOS and
  failed. They now use the correct separator on every platform.

- **Line-by-line staging always targets the right hunk.** When two changed
  regions of a file happened to share an identical header line, selecting and
  staging individual lines could occasionally act on the wrong region. Each
  region now has a stable identity, so the lines you pick are the lines that
  stage.

- **Clearer message when AI needs a key.** Generating a pull-request description
  with AI now points you to **Settings → AI** when no API key is configured,
  instead of showing a generic error — matching the AI issue drafter.

## [0.1.0] - 2026-06-19

First release. GitDesktop is an AI-native, keyboard-first desktop Git client
built on Tauri 2; every GitHub feature runs through the GitHub CLI (`gh`).

### Added

- **Repositories** — clone, add a local repo, create one (with README,
  `.gitignore` template, and license scaffolding), publish to GitHub, and fork.
  A header repo switcher groups every repo by owner with a Recent section and a
  filter; repositories support aliases, repository and branch statistics, and
  recycle-bin-safe removal. Star or unstar a repo, and — as an admin — edit
  GitHub repo settings (description and topics with AI suggestions, merge options,
  and webhooks with delivery history) from the app.
- **Changes & commits** — a unified/split diff viewer with syntax highlighting
  and image diffing; filter the changes list by path or category; hunk- and
  line-level (drag-to-stage) staging; stage, unstage, or discard single files or
  a multi-selection from the
  context menu; untrack tracked files; and recycle-bin-safe discard. Commit with
  a 72-character title budget, co-authors suggested from history, amend, undo,
  reset, and revert; in-progress commit messages are preserved per repository and
  branch.
- **AI assistance** — streamed commit messages, branch names, pull-request and
  issue titles/descriptions (drafted from your issue templates), repository
  descriptions and topics, plus a code review or focused security audit on any PR.
  Bring your own provider: Anthropic, OpenAI, OpenRouter, local **Ollama**, or
  **keyless Claude Code / Codex CLI agents**. Global and per-repo instructions,
  gitignore-style AI-ignore patterns, and a single switch to hide every AI
  surface. API keys are stored in the OS keychain.
- **Branches** — create, switch (with a bring-changes / stash prompt), rename,
  delete, and **archive** (hide from the switcher without deleting). Per-branch
  ahead/behind counts and a PR badge in the switcher, updating a branch without
  checking it out, a Compare tab
  (three-dot diff, commits ahead/behind, merge/rebase), and local
  branch-protection rules (naming, merge methods, require-PR, force-push) that
  can be shared via a committed file or imported from GitHub.
- **History & advanced git** — paged, filterable history; a rich commit detail
  view; per-file history and line blame; cherry-pick onto the current or another
  branch (including a multi-selection); squash and reorder unpushed commits
  through an atomic replay engine; a stash browser; and submodule management.
- **Syncing** — fetch, pull, and push with ahead/behind indicators. Pull is
  `--ff-only`, and divergence routes to a guarded force push with
  `--force-with-lease`; an in-progress merge/rebase/cherry-pick shows a conflict
  banner with gated Continue and Abort.
- **Pull requests** — the full lifecycle in-app for GitHub PRs (comment, review,
  edit title/body, manage labels, merge with merge/squash/rebase, draft → ready,
  close) and for **local PRs** — the same workflow against any two branches with
  no remote, promotable to a real GitHub PR (comments included) in one click.
- **Issues & Discussions** — a tab for GitHub issues and private **local to-dos**
  (no remote needed; publishable to GitHub): browse, create, edit, and react;
  manage labels, assignees, milestones, issue type, sub-issues, dependencies
  (blocked-by / blocking), and development links (linked and closing PRs and
  branches, plus create-a-branch); and duplicate, transfer, pin, lock, or delete.
  A separate Discussions tab reads, creates, edits, reacts to, and upvotes a
  repository's GitHub Discussions.
- **Tags & releases** — a Tags tab listing every git tag with its GitHub release
  status (latest / pre-release / draft); create a tag, check it out, push, or
  delete it; and create, edit, publish, or delete GitHub releases with uploadable
  assets. Generate release notes from GitHub's commit-and-PR summary or with AI,
  with the previous tag resolved automatically (semver- and monorepo-aware) and
  a tabbed branch / recent-commit target picker.
- **GitHub Actions** — a dedicated tab listing workflow runs with live status; a
  run detail view with jobs and steps; re-run (all or failed), cancel, and
  manual workflow dispatch; inline failed-step logs; **Debug with AI**, which
  turns a failed job's logs into a root-cause + fix and a ready-to-paste agent
  prompt; a current-branch CI badge in the header; and run-completion
  notifications.
- **Git hooks** — view, edit, enable/disable, and template `.git/hooks`, with
  husky / pre-commit / lefthook detection and install integration.
- **Automations** — rules such as "on PR open → run AI review + security audit,"
  with global defaults and per-repo overrides.
- **Keyboard** — fully rebindable shortcuts with GitHub-Desktop-compatible
  defaults, a generated cheat sheet (Ctrl+/), a command palette (Ctrl+K), and
  arrow-key navigation across every list.
- **Integrations** — open in any editor or terminal (auto-detected or a custom
  executable path), and tunable OS notifications for pull-request activity,
  checks, and CI runs.
- **Auto-updates** — signed, verified updates from GitHub Releases, installed
  only on your consent, with an opt-out launch check.
- **Privacy & analytics** — anonymous, aggregate usage analytics (on by default,
  shown on first run with a one-switch opt-out; no source code, diffs, or commit
  content is captured) plus opt-in, masked session replay for diagnosing UI
  issues.

### Fixed

- Diff-renderer exceptions are caught by an error boundary instead of taking
  down the whole app.

[Unreleased]: https://github.com/theBGuy/GitDesktop/compare/v0.18.1...HEAD
[0.18.1]: https://github.com/theBGuy/GitDesktop/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/theBGuy/GitDesktop/compare/v0.17.1...v0.18.0
[0.17.1]: https://github.com/theBGuy/GitDesktop/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/theBGuy/GitDesktop/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/theBGuy/GitDesktop/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/theBGuy/GitDesktop/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/theBGuy/GitDesktop/compare/v0.13.8...v0.14.0
[0.13.8]: https://github.com/theBGuy/GitDesktop/compare/v0.13.7...v0.13.8
[0.13.7]: https://github.com/theBGuy/GitDesktop/compare/v0.13.6...v0.13.7
[0.13.6]: https://github.com/theBGuy/GitDesktop/compare/v0.13.5...v0.13.6
[0.13.5]: https://github.com/theBGuy/GitDesktop/compare/v0.13.4...v0.13.5
[0.13.4]: https://github.com/theBGuy/GitDesktop/compare/v0.13.3...v0.13.4
[0.13.3]: https://github.com/theBGuy/GitDesktop/compare/v0.13.2...v0.13.3
[0.13.2]: https://github.com/theBGuy/GitDesktop/compare/v0.13.1...v0.13.2
[0.13.1]: https://github.com/theBGuy/GitDesktop/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/theBGuy/GitDesktop/compare/v0.12.2...v0.13.0
[0.12.2]: https://github.com/theBGuy/GitDesktop/compare/v0.12.1...v0.12.2
[0.12.1]: https://github.com/theBGuy/GitDesktop/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/theBGuy/GitDesktop/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/theBGuy/GitDesktop/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/theBGuy/GitDesktop/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/theBGuy/GitDesktop/compare/v0.9.6...v0.10.0
[0.9.6]: https://github.com/theBGuy/GitDesktop/compare/v0.9.5...v0.9.6
[0.9.5]: https://github.com/theBGuy/GitDesktop/compare/v0.9.4...v0.9.5
[0.9.4]: https://github.com/theBGuy/GitDesktop/compare/v0.9.3...v0.9.4
[0.9.3]: https://github.com/theBGuy/GitDesktop/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/theBGuy/GitDesktop/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/theBGuy/GitDesktop/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/theBGuy/GitDesktop/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/theBGuy/GitDesktop/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/theBGuy/GitDesktop/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/theBGuy/GitDesktop/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/theBGuy/GitDesktop/compare/v0.5.2...v0.6.0
[0.5.2]: https://github.com/theBGuy/GitDesktop/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/theBGuy/GitDesktop/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/theBGuy/GitDesktop/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/theBGuy/GitDesktop/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/theBGuy/GitDesktop/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/theBGuy/GitDesktop/compare/v0.2.3...v0.3.0
[0.2.3]: https://github.com/theBGuy/GitDesktop/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/theBGuy/GitDesktop/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/theBGuy/GitDesktop/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/theBGuy/GitDesktop/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/theBGuy/GitDesktop/releases/tag/v0.1.0
