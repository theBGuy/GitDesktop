import type { GuideSection } from "../content";

export const pullRequestsPage: GuideSection = {
  id: "pull-requests",
  label: "Pull requests",
  group: "hosting",
  body: `# Pull requests

The **Pull Requests** tab ({{kbd:tab-pulls}}) manages GitHub PRs, GitLab merge requests,
Bitbucket pull requests, and local PRs. (GitHub and GitLab need the matching CLI, \`gh\` or
\`glab\`, installed and authenticated, and Bitbucket an Atlassian API token in
**Settings → Accounts**; when you're not signed in the tab shows a **Sign in** button
that runs the sign-in in-app, and if a session **expired or was revoked** it becomes **Reconnect**
instead of a dead end. When GitHub's **API rate limit** is in effect, the tab says so,
with the time access resumes when GitHub reports it; your sign-in is untouched, so
there's nothing to reconnect. GitLab does the same when its CLI names the limit.) While a
GitHub limit is in effect, GitDesktop holds back most of the requests the limit covers
until it lifts, and most actions that need one say so. When a token is within a week of
expiring, a quiet **dismissible notice** at the top of this tab (and the Issues tab)
reminds you to reconnect before it lapses.

What you can *do* here follows your access on the repository: when you lack the access an
action needs — push access to **merge** or to flip a pull request between **draft** and
**ready for review**, a lighter tier (GitHub's triage, GitLab's Reporter) for **labels**,
**assignees**, **reviewers**, and **closing or reopening** — the control stays where it
is, disabled, and says what it requires instead of failing when you press it. Creating a
label needs write access on GitHub, so once the app has confirmed you lack it, the
**Create label** row in a pull request's, issue's or discussion's **Labels** picker
stays listed, disabled, and says why. In **Create pull request** (**Create merge
request** on GitLab) and **Create issue** the row stays available, and if the forge
refuses the new label, the form says why and stays open. **Create pull request** shows no
**Labels** picker while **Create in** is **Parent**.

## Fork · Upstream lens

When the repo is a **GitHub fork** (an \`origin\` you pushed to plus an \`upstream\`
remote pointing at the parent), a **Fork | Upstream** switch appears in the list toolbar.
It's **remembered per repository** and defaults to **Fork** (your \`origin\`). Flip it to
**Upstream** and the remote pull-request list, and every PR you open from it (description,
commits, comments, reviews, reactions, labels, assignees, and reviewers), read and write
the **parent** repository instead of your fork; the section header names the repository
you're looking at. Switch back to **Fork** for your own. The switch shows only on a GitHub
fork (never on GitLab or Bitbucket, or a repo with no upstream remote). Two palette
commands do the same thing without the mouse: **Switch to fork view** ({{kbd:repo-lens-origin}})
and **Switch to upstream view** ({{kbd:repo-lens-upstream}}). The same lens scopes the
**Issues** tab (see *Issues*). Opening a PR against the parent (and this whole switch)
needs an \`upstream\` remote; if you cloned your fork without one, the **Create pull
request** dialog offers an **Add upstream remote** button that wires it up for you, and
the **command palette**'s **Add upstream remote** command adds the remote and fetches it. If
the \`upstream\` remote is removed outside the app while a GitHub pull request or issue is open
under **Upstream**, that tab returns to your fork's list once the app sees the remote is gone.

## GitHub PRs

Browse PRs on three tabs (**Open**, **Merged**, and **Closed**, which holds the ones closed
without merging) and open one in a full in-app view: description, commits, changed
files with diffs, and CI checks. From there you can **comment** (with quote-reply),
**review** (approve / comment / request changes), **edit** the title and body (and
**retarget** the base branch, unless the PR is stacked), manage **labels**,
**assignees**, and **reviewers** (request a review from a collaborator — the picker
excludes the PR author, whom GitHub won't let you request), flip a PR between
**draft** and **ready for review** in either direction (a footer **Ready for review** /
**Convert to draft** pair, also reachable from the command palette),
**merge** (merge commit, squash, or rebase, with optional branch deletion and a commit
message you can edit first; see *Merge commit message* below), and **close**.
The **Labels** picker lists the labels already applied first and narrows as you type,
highlighting the first label that matches (or the **Create label** row when none does);
{{key:up}} and {{key:down}} move through it, {{key:enter}} checks or unchecks the
highlighted label, and your changes apply when the picker closes. If this repository's
remotes were changed in GitDesktop after you opened the picker, your changes aren't
applied and GitDesktop says so, so you can pick again.
Type a name no label has and pick the **Create label** row to make it: choose one of
eight colors or enter a hex, add an optional description, and the new label arrives
checked (GitHub and GitLab). If this repository's remotes were changed in GitDesktop
after you opened the form, the label isn't created; if they change while it is being
created and the create succeeds, the label arrives unchecked. A note says which.
A pull request opened from outside the list (from a notification, **My work**, a board
card or a link) switches the list to the **Open**, **Merged** or **Closed** tab that
lists it and scrolls to its row when the list shows it. A local pull request that opens
after you create it, and the pull request a promote opens, do the same. Within a
repository, {{kbd:go-back}} and {{kbd:go-forward}} leave the list on the tab it had.
The **Assignees** and **Reviewers** pickers filter as you type and list the people
already selected first; a list that stops at its first 1,000 people says so.
Closing asks first: everyone watching is notified, and reopening puts the pull request
back but can't unsend that. The command palette's **Focus the comment box** jumps
straight to the composer here too.
On a long thread (merge requests and local pull requests included), the arrow buttons by
the scrollbar jump to its top or bottom, and the command palette's **Jump to the top of
the thread** and **Jump to the bottom of the thread** do the same.
Reviewers who've already reviewed show as read-only chips carrying their verdict — a check
for **approved**, an X for **requested changes**, a speech bubble for **commented** (icon
shape plus the word, never color alone) — so a finished review (including Copilot's) stays
visible after the reviewer leaves the pending-request list. A pull request that no longer
merges cleanly says so under its header, and **Resolve conflicts** settles it without
leaving the app — see *Conflicts with the base branch* below.

### Check out a pull request

**Checkout** switches your current folder to the pull request's branch, on GitHub, GitLab
(for a merge request) and Bitbucket alike. A pull request from someone else's
fork lands on a branch named after the fork's owner, \`<owner>/<branch>\`
(\`<group>/<project>/<branch>\` on GitLab), so a branch of your own with the same name
stays where it is. When an earlier **Checkout** already made a branch for the pull
request, that one is used again. If it now tracks a published copy of itself or another
branch on \`origin\`, or has a push remote of its own that GitDesktop can't match to the
repository the pull request comes from, **Checkout** asks you to rename it first. A pull
request from the repository itself takes the \`<owner>/<branch>\` form too when your
branch of the same name belongs to another remote, because it tracks that name there or
is set to push there; on GitLab and Bitbucket, **Checkout** asks you to rename yours
instead. Under **Upstream**, the parent repository's own pull request takes that form
whenever you have a branch of the same name that isn't the pull request's.

When a fork's pull request is to your GitHub repository and you commit on the branch
**Checkout** made for it in your current folder, **Push** (labeled **Publish branch**
while the branch has no upstream) offers to send those commits to the fork, as
*Maintaining a pull request from a fork* below describes. If the fork is one of your
remotes, **Push** may stop instead and ask you to choose where to push from the Push
menu. If your Git settings name one remote for every branch's pushes, it may stop and say
which setting is in the way. This doesn't cover a pull request checked out in a worktree,
or a fork's pull request opened under **Upstream**: for those, **Push** may refuse and say
why.

### Check out in a worktree

To review a pull request without touching your current branch or uncommitted files,
open the caret beside **Checkout** and pick **Check out in a worktree…** (or run
*Check out pull request in a worktree…* from the command palette), which works
on all three forges too. The popover suggests a folder inside the repository,
\`.gitdesktop/worktrees/pr-<number>\`, which is kept out of \`git status\` for you (when
the main repository is bare, it suggests a folder beside it instead); the **Full path**
line under the folder field shows exactly where it will land.
Edit it, or **Browse** for a different parent folder, then **Check out**. Nothing is
created until you confirm. When the pull request's branch already has a
worktree, the popover offers **Open worktree** and **Update to PR** (**Update to MR** on
GitLab) instead, along with **Check out into a new folder…**. A fork's pull request
checked out this way lands on a branch named after the fork's owner
(\`<owner>/<branch>\`), so it never collides with your own branch of the same name. A pull
request from the repository itself, or the parent repository's own under **Upstream**,
takes that form in the same cases as with **Checkout**. When a branch has to be renamed
first, for the reasons given there, a new checkout or an update stops and says so, as
**Checkout** does. On GitHub and Bitbucket the popover recognizes such a worktree by
that branch when you come back, and doesn't take a worktree of your own for it because
the branch names match. On GitLab the owner is the fork project's full path, and the
branch reads \`<group>/<project>/<branch>\`; the merge request's details don't carry
that path, so for a merge request from a fork the popover shows the folder form again,
and **Worktrees…** lists the worktree it made. On GitHub and GitLab, when the fork's
owner can no longer be read, the plain branch name is used instead and the popover can't
recognize that worktree when you come back (**Worktrees…** still lists it); on
Bitbucket, a pull request whose source repository is gone can't be checked out at all.
When the branch doesn't have to be renamed first, **Check out into a new folder…**
creates a separate worktree for a pull request from this repository or from a fork whose
owner is known, as long as the pull request's branch isn't checked out yet (when it is,
the message names the worktree that already has it). A fork whose owner can no longer be
read can't be checked out while a local branch has its plain name, and nothing is
changed when that's refused. A worktree that already contains the pull request's tip
reports "Worktree already up to date." and is left as it is. If the two histories have
diverged, updating asks first (**Reset this worktree to the PR?**, or **…the MR?** on
GitLab), listing the commits that resetting would discard (the newest 20, with a note
when there are more), and noting when its uncommitted changes would go too. When
GitDesktop can locate the worktree's folder, the success message offers **Open
worktree**, which switches to it right away. The new worktree shows up in **Worktrees…**
like any other.

### Add to a project board

Every pull request gets a **Projects** picker alongside its **labels**, **assignees**, and
**reviewers**, closed and merged ones included (a board keeps its finished items in a Done
column): chips for the **GitHub Projects** it belongs to, and a popup to link or
unlink it. Alongside the chips, a **Project fields** row reads out where the pull
request stands on each of those boards, and its trigger opens the editor that sets
them (see *Issues*).

### Filter, group and refresh

The list toolbar's **All | Mine | Needs review** switch scopes the list in one click:
**Mine** is everything assigned to you or awaiting your review, and **Needs review** is
that same set split by how far you've got with each one. **All** clears the funnel along
with it, author and label picks included. The **funnel** at the right end of the row
above, beside **New**, holds those axes one by one (**Assigned to me**, **Review
requested: me**, **My teams**) alongside searchable **author** and **label** rows, each
showing how many of the loaded rows it covers, with long lists scrolling inside the
popup. On **GitHub** and **GitLab** the filtering happens on the server, across the
whole repository you're currently viewing. On a very large GitLab repository a filter
can need more of the list than GitDesktop searches, and the list says so rather than
guessing. Type any author or label name and the funnel offers to filter by exactly
that, whether or not the list has shown it. Several picks within one group widen the
list (any of them matches), while picks in different groups narrow it. The **Mine**
rows and the **Needs review** grouping are remembered per repository. Author and label
picks stay with the repository's tab: they come back whenever you return to the tab, or
when {{kbd:go-back}} or {{kbd:go-forward}} takes the tab back to a repository it showed
before, and a repository opened without a tab of its own starts without them.
**Refresh pull requests** (**Refresh merge requests** on GitLab), beside the search
box, re-reads the list you're looking at along with its checks, conflict chips,
review-state grouping, your local pull requests and the pull request you have open (its
details, review threads and diff); it spins while the list's forge read is in flight.
While you're writing a comment inside a diff, the open pull request waits: finish or
close the comment, then refresh again to update it. *Refresh pull requests* in the
command palette does the same (palette-only by default — bind a key in
**Settings → Keyboard**).
While a newly created pull request is still holding its place in the list, the list chases
the forge on its own for a short spell, so the real row usually arrives without a press.

**Group by my review**, the funnel's last row and what **Needs review** turns on, splits
the open list into **Not reviewed yet**, **Updated since my review**, and **Reviewed**,
each collapsible and carrying its count; *updated* means any activity after your last
review, including commits, comments, and labels. The grouping covers the list as it
stands; a list grown past a few hundred rows can outrun the review check, and then it
says so and leaves the list flat. The command palette carries every scope:
**Show all pull requests**, **Filter pull requests: mine**, **Filter pull requests: needs
my review**, and **Toggle grouping by my review**. It carries the state tabs too, as
**Filter pull requests: open**, **Filter pull requests: merged**, and **Filter pull
requests: closed**. The assignee, reviewer, author, and label axes work on **GitHub**
and **GitLab**; **My teams** and the review grouping are
GitHub-only, and on GitLab those two rows say so. On **Bitbucket** the switch doesn't
appear, the funnel's **Mine** and **Author** rows name what it can't filter by
(assignees, review requests, and authors), and a label pick narrows the pull requests
already loaded. A GitHub token without **read:org** can't list your teams, so the
**My teams** row says so and hands you the \`gh auth refresh -s read:org\` that fixes it.

### The Conversation tab

The Conversation tab is a single **date-sorted activity feed** — reviews, comments,
pushed commits, and events all interleaved oldest-to-newest. Every entry carries a
**relative timestamp** (e.g. *2 days ago*), and hovering it reveals the exact local
date and time. A run of pushes collapses
into one **pushed N commits** row that expands to the commits (arrow-navigable), and each
commit's short SHA is clickable — it jumps to that commit's detail. On GitHub, events show
up as calm one-line entries: force-pushes, label added/removed, review requested, marked
ready for review, converted to draft, closed, reopened, merged, renamed, assigned/unassigned,
milestone added/removed, cross-referenced, issue linked/unlinked, and locked/unlocked. A
row that names a pull request or issue in this repository jumps to it; one in another
GitHub repository, and every one under the **Upstream** lens, opens on GitHub in your
browser. An **approval or changes-request that predates a later push is flagged stale**
(**stale · N commits since**), so an out-of-date verdict never reads as current. The feed
works for **GitLab MRs**, **Bitbucket PRs**, and **local PRs** too — see their sections
below for the events each one reports.
A locked conversation shows a **locked** badge in the header, with GitHub's lock reason
when it gives one. When GitHub or GitLab won't take a comment from you, the comment box
and reactions turn read-only and the disabled button says why. With the box open, the
reason also sits on its own line above the editor, and when you've written a draft it
adds that the draft is kept until you clear it.
{{ai}}Posting an AI review is held the same way.{{/ai}} On an archived GitHub pull
request, the first refused comment{{ai}} or AI review post{{/ai}} explains the archive,
and the box and reactions{{ai}}, and AI review posting,{{/ai}} stay read-only until you
leave that pull request. Review-thread replies are held the same way: **Reply…** and
the reply's own button say why, and a reply you had open keeps its text. On an archived
pull request, editing your own comments is held too, and **Edit** in the comment's menu
carries the reason. If the conversation turns read-only while you are confirming a
close that posts your draft, the pull request isn't closed and the draft is kept; if
a lock caused it, closing again closes it without the comment. **Request changes**
on a read-only conversation goes ahead without your draft and keeps it. A reaction
GitHub refuses says the pull request may be archived, or that you may not have
permission to react. If a conversation's reactions can't be loaded, a line beside the
description's reaction button says so and offers **Retry**, and the reaction buttons
stay off until the reactions have loaded.

### Checks and logs

CI checks appear as a **rollup summary** — **✓ N passed · ✕ M failed · ● K pending ·
⊖ J skipped**, each count with its own icon and word so status never rides on color
alone. Skipped checks (plus neutral, stale, or cancelled ones) show as their own muted
segment rather than masquerading as pending. It auto-expands whenever something has
failed — or, on GitHub, when a **required** check was cancelled or went stale;
those sit just after the failures, tagged *required*. Expanding lists the checks
failures-first (arrow-navigable). A **GitHub Actions** check that's still
**running** shows its **current step** in the row when the list has room and, when
expanded, a **live step checklist** that updates as the run progresses; a finished Actions
check **peeks its job log inline** instead, so you never leave the PR. You can
**copy** the log with the button in its top-right corner, or follow the
**Open full run** link. An external check (Vercel and the like) links straight
out to its details. **GitLab MRs** get the same rollup from the MR's pipeline
jobs, with the same **inline log peek** (a merge request whose pipeline runs in
the contributor's fork lists its jobs as links out instead, with no inline log
or re-run); **Bitbucket PRs** get it from the PR's
commit build statuses, but those **link out only** (name, state, and URL —
Bitbucket exposes no fetchable job logs).

### Re-run failed checks

A red or cancelled build restarts from the rollup itself: a button beside the
summary line. On **GitHub** it reads **Re-run failed jobs**, appears once a run
behind a failing check has finished, and restarts the failed jobs of every such
run; a finished run that was cancelled without failing gets **Re-run all jobs**
instead, offered once no failed run is waiting. On **GitLab** it reads **Retry
pipeline**, appears as soon as a job fails or is canceled, and retries the
pipeline's failed and canceled jobs. The command palette carries it as **Re-run
failed jobs / Re-run all jobs / Retry pipeline**, palette-only by default — bind
a key in Settings.
One flaky job doesn't need the whole batch: each failed row with a fetchable job
carries its own **Re-run** (GitHub, once that job's run has finished) or
**Retry** (GitLab, as soon as the job fails) beside **Open full run** — GitHub
re-runs that job and any jobs that depend on it, GitLab retries that job alone.
In a narrow list these buttons show only their icons; hover one to see what it does,
or why it's unavailable. If your sign-in can't push, the buttons stay visible and
disabled with the reason. **Bitbucket** has no pull-request-scoped re-run, so no
buttons appear there.

### Write in Markdown

Comments, replies, edits, and descriptions use a Markdown editor with **Write / Preview**
tabs and a formatting toolbar (bold, italic, headings, quote, code, links, and bulleted
/ numbered / task lists, with {{key:mod+b}} / {{key:mod+i}} / {{key:mod+k}}); press
{{key:mod+enter}} to submit a comment or save an edit. The same editor is everywhere
you write Markdown — issues, discussions, and release notes. On **GitHub** and
**GitLab** repos, typing **@** suggests people and **#** suggests recent issues and
pull requests, open and closed, each marked with its state (on GitLab, **#** covers
issues and **!** covers merge requests). That works in the comment box
at the bottom of a pull request, issue, discussion, or commit, in replies,
edits, line comments on a diff, and release notes, and in a local pull
request's or issue's description and comment box; arrow keys move
through the list, Enter or Tab accepts, and Esc dismisses it. The comment box itself
folds to a one-line strip when you want more of the thread on screen: the caret at the
left of its button row collapses it, and clicking the strip (or starting a quote reply)
opens it again with the cursor in the editor. The caret keeps that slot in both states,
so collapsing leaves the pointer on the control that opens the box back up. Folded, the
surface's own actions stay on the strip and a saved draft shows its first line there;
the choice is remembered across every conversation surface and across restarts, and the
command palette's **Collapse or expand the comment box** toggles it too.

### Rendered Markdown and diagrams

Rendered Markdown follows GitHub's styling: a task list shows as checkboxes without
bullets, and the two largest heading levels are underlined so a long description keeps
its outline. Language-tagged fenced code blocks are syntax-highlighted in about
190 languages, using the same colors as diffs and blame in both light and dark themes.
Very long blocks stay plain, and so can later ones in a text with a great deal of code.
**Copy code**, the button in a block's top-right corner, copies its text as written. A
diagram (below) has it once its source shows; a block inside a table or a link has
none.{{ai}}
In AI-written text that is still arriving, a fenced block gets the button once it is
complete.{{/ai}}

A fenced code block tagged \`mermaid\` that describes a flowchart is drawn as a diagram in
place of its source, in the colors of the theme you're using; colors the diagram gives
its own nodes and links are kept. **Show source** under the diagram swaps it for the
block's text, and **Show diagram** swaps back. Click the diagram, or move to it with
{{key:tab}} and press {{key:enter}} or {{key:space}}, and it opens in the image viewer
like any image in the body, with the same **Fit** / **100%** toggle. A diagram wider
than the page scrolls sideways in place, so its labels stay readable. A block that can't
be drawn stays a code block with a **Diagram · couldn't be drawn** note under it.{{ai}}
While AI-written text is still arriving (an agent's reply, a review, a generated
description), a diagram block in it that is new or still changing shows as code until
the text finishes; one already drawn stays drawn while its source is unchanged.{{/ai}}
Where find in page is available, it searches a diagram's source while the source is
showing, not the labels inside the drawing.

### Expand the description box

A description box in a dialog that creates an issue, pull request, discussion, Jira
issue, project draft or status update, or edits an issue, pull request, project draft or
status update, grows with what you write, and its corner drags it taller, up to most of
the window's height; it gives up its own height first so the fields below it stay in
view (a dialog too full for even a small box scrolls instead), and a longer draft
scrolls inside the box. In those dialogs, **Expand editor** (the arrows button at the
right end of the Write / Preview row) or {{kbd:toggle-editor-expand}} grows the dialog
to nearly the window's full height and gives the description all its spare height; the
same button or shortcut shrinks it back, and every dialog opens at its usual size. The
merge dialog has the same button and shortcut for its message (see *Merge commit
message*).

### Closing with unsaved text

Many dialogs and comment boxes ask before discarding text you've typed{{ai}} or
generated{{/ai}} when you close them: **Discard this draft?** for something new (an item
you're creating, or a commit message you've edited before a merge or squash), **Discard
your changes?** for an edit, **Discard this comment?** for a new comment and **Discard
this summary?** for a review's summary, while **Keep editing** returns with everything in
place. The dialogs that create an issue, local issue, Jira issue, pull request,
merge request, local pull request, discussion, project draft item, status update,
release{{ai}}, slash command{{/ai}} or task, that edit an issue's, pull request's or
merge request's title and description (local ones included), a project draft item,
a status update, a release{{ai}}, a slash command{{/ai}} or a task, and the **Submit
review**, merge and **Squash** dialogs, ask whether you press {{key:escape}}, click
outside, or use the close button or **Cancel**.
A line comment on a commit's diff (in **History** or a pull request's **Commits** tab), a
review comment on a pull request's **Files** tab, a Bitbucket pull request task and a Jira
worklog edit ask on {{key:escape}} or **Cancel**; editing a comment you've posted or a
pending review comment, a reply in a review thread or a discussion{{ai}}, and a trim of a
previous AI review{{/ai}} ask on **Cancel**. Choosing another task's **Edit…**, another
comment's **Reply** or, on a commit's or pull request's diff, a **+** that starts
another line comment{{ai}}, opening another previous review over a trim, or
pressing **Set up AI to generate** in the task dialog{{/ai}} while one holds
unsaved text asks too, and after **Discard** it goes on to what you chose. Text a
dialog fills in for you when it opens (a plan, a duplicate, the item's current
title and description, a suggested commit message) doesn't count, and neither do
picks on their own (labels, branches, a category, a status or dates, a review
verdict, a task's interpreter). Closing doesn't ask while the dialog's own create is
still sending, in the dialogs that create a pull request, merge request, local pull
request, issue or Jira issue (the Jira issue dialog does ask if the repository's Jira
link changed while it was sending), or while an issue's, pull request's or merge
request's **Edit** dialog (not a local one's) is still saving; its text is read-only
meanwhile. The merge dialog doesn't ask while its merge runs either: a merge that fails
keeps your message for the same merge method. A pull request task, a worklog edit{{ai}},
a review trim{{/ai}} and a discussion reply hold **Cancel** while their own save or post
is running. Where closing asks during the dialog's own send, the prompt says the send
carries on. If a create or save fails after the dialog closed without asking, your draft
comes back to retry when you next open the dialog you started it in within the same
repository. That holds in those create dialogs (for a Jira issue, while the repository
is still linked to the same Jira site and project), when creating a local issue, when
creating a release for the same tag, and in the same item's **Edit** dialog (not a local
one's). An open that hands the dialog new content (a duplicate, or the draft of a plan,
a to-do or a session) shows that content instead. Opening **Compare**'s pull request or
merge request dialog over a kept draft keeps its title and description and gives it the
comparison's target and base branch, except while its create is still sending, when it
keeps the branches it sent; a local pull request opened for named branches starts over
on them{{ai}}, unless a generated draft waits there{{/ai}}.

### Attach images

On **GitHub** and **GitLab**, images go in the comment box of a pull request, merge
request or issue, in the description of a new pull request or issue (a sub-issue created
from an issue's relations included), and in the **Edit** dialog for an issue's, pull
request's or merge request's title and description. Paste one from the clipboard, or pick
files with **Attach image**, the image button at the end of the formatting toolbar (in a
comment box, the command palette's **Attach image** opens the same picker). PNG, JPEG,
GIF and WebP work, up to 10 MB and 40 megapixels each, 10 per draft; when a draft is
full, attaching another discards the images whose reference you deleted, to make room.
Each image adds a Markdown reference at the cursor (\`![image](image-1.png)\` for a paste;
a picked file's name, minus its extension, becomes the alt text), so you edit the alt text
in the text itself. A chip under the editor shows each image's thumbnail, name and size:
click the thumbnail for the full-size image, or the remove button to take the image and its
reference out (deleting the reference removes the chip too). **Preview** shows the images
in place, along with GitHub-hosted images already in the text (private repositories
included), and nothing uploads until you post, create or save. Attached images stay with
the draft when you fold the box or switch away and come back, and go when it's posted or
cleared. If GitHub takes the comment but an image fails to upload, the comment posts and
the failed images stay attached for a follow-up comment. A new issue or pull request is
still created when a later image fails, and a warning says to edit the description to add
it again; if the first image fails, no issue or pull request is created (on GitHub, a new
pull request's branch is still pushed) and the dialog keeps your text and images. On
GitHub, the **Edit** dialog saves the description with the images that uploaded
and stays open with the failed ones still attached, so pressing **Save** again adds them
(when the saved description can't be read back, it closes with a warning instead); if the
first image fails, the description isn't saved (your other changes, such as the title,
are) and an error says so. On GitLab an upload is all or nothing: if an image
isn't accepted, nothing is posted or saved. A new merge request's branch is already
pushed by then, and the error says so. Images need GitHub CLI 2.99 or newer on GitHub.com
or GitHub Enterprise Cloud (not GitHub Enterprise Server) with write access to
the repository, or GitLab CLI 1.91 or newer; Bitbucket has no image attachments. With some
GitHub CLI sign-in types, attaching needs GitHub CLI 2.103.2 or newer, and the app says so
when you post. Where they aren't available, the button stays visible, disabled, and says
why. An image file dropped on the window isn't attached; the app reminds you to paste it or
use **Attach image**. An image posted to GitLab shows here as its alt text with a note that
it can't load in this view; GitLab shows the picture itself. On GitHub.com and GitHub
Enterprise Cloud, an attached image that GitHub hosts at a \`user-attachments\` link loads
through your GitHub CLI sign-in, so it shows in a private repository too. That covers issue
and pull request descriptions, comments, review threads, discussions and release notes, both
once posted and in Preview while you write. One the app can't load that way shows a short
reason, with an **Open on GitHub** link unless the image is itself a link.

### References and link previews

**#123** and **@user** references are links once a body is rendered. On **GitHub** and
**GitLab**, a **#123** in a description, comment, review thread,{{ai}} AI review,{{/ai}}
or release note opens that pull request or issue right here in the app — GitHub numbers
issues and pull requests in one sequence, so GitDesktop works out which of the two you
meant and takes you to the matching tab (a body you're viewing under a fork's other
remote opens the item on the forge instead, so the number always lands where it
belongs); on GitLab, **#123** is an issue and **!123** a merge request. **@user** opens
that person's profile in your browser. Hover a reference, or land on it with Tab, and a
preview card names what you'd be opening: an issue, pull request, or merge request shows
its state (Open, Merged, Closed, or Draft; **Open or draft** when GitHub could only
confirm that a pull request is open) beside its number, then its title and author, while
**@user** shows that person's avatar and handle. Esc dismisses the card. **Bitbucket**
bodies leave references plain, matching Bitbucket itself, and a reference inside
backticks or a fenced code block stays plain text everywhere.

Web and **mailto:** links get a card of their own. Pause the pointer on a link in
any rendered body, or land on it with Tab, and the card names where it goes right
away: a web link's domain and full URL, or the address a **mailto:** link would
write to. Esc dismisses it, the same as a reference card. For a web link GitDesktop
then fills in the page's title, description, and image where the site publishes
them. That lookup is **Fetch link previews** under **Settings → General**, on by
default; turn it off and the cards show the destination alone. Pages on private or
local network addresses are never fetched.

In a description, comment, or other body GitDesktop renders with its repository
in view, a link written relative to that repository opens on **GitHub**,
**GitLab**, or **Bitbucket** in your browser, with its card naming the path and
the forge. Anywhere a link can't be opened (one leading outside the repository,
say), it stays put, and its card tells you where it leads and why nothing
happens. A link to a section scrolls straight to it when the body marks that
section with an anchor of its own.

### View images full screen

Images in a rendered body open fullscreen too. Click a screenshot in a description,
comment, or discussion (or Tab to it and press Enter) and it fills the window over a
dimmed backdrop, with gray squares behind any see-through part, its name and pixel
dimensions along the bottom, a **Fit** / **100%** toggle, and **Open in browser** for an
image the body loaded from the web. In **Fit** view ← and → step through the other
images in the same body; at **100%** the arrow keys pan the zoomed image, and Esc closes
the viewer. A linked image still follows its link, and badges and icons stay put.

## Conflicts with the base branch

Every open pull request keeps a strip under its header about merging into its base. It
reads **Checking for conflicts…** while the answers load, then **No conflicts with
\`main\`** when the forge (or the local prediction below) finds none; where neither can
answer, it says the conflicts can't be checked. When a pull request no longer merges
cleanly into its base, the strip says so, naming the base branch. On a hosted pull
request that status stays on one line: a line too long for the panel is cut short; hover
it to read the rest. Buttons that don't fit beside it move below it. Whenever GitDesktop
can work out **which files clash**, it lists them at the end of the strip — up to five
paths, then *and N more* (hover it for the rest). **GitHub** and **GitLab** say whether
a pull request conflicts; while a forge is still working it out the strip keeps reading
**Checking for conflicts…**, and if the answer never arrives, **Retry** asks again. When
the answer can't be read at all, the strip names the forge it couldn't reach, offers
that same **Retry**, and falls back to the local prediction below — so a clash visible
from your last fetch is still named, and still resolvable. On **GitHub** a conflicting
pull request also runs no checks until the conflicts are resolved, and the strip says so
— an empty checks list there means *never ran*, not *passed*. In the list, **GitHub**
and **GitLab** rows carry a **Conflicts** chip (icon plus the word) on open pull
requests, so you can spot a conflicting one without opening it.

On a hosted pull request, **Resolve conflicts** settles it right here. GitDesktop
merges the base branch into the pull request's **head** branch in an
**isolated worktree** (your own branch and working tree are untouched, the same way a
local PR's merge works; see *Local PRs* below) and
takes the view over with the conflicted files and the in-app conflict editor (see
*Syncing & conflicts*).{{ai}} **Resolve with AI** is offered on the strip itself — it
opens the resolution and starts walking the conflicts with AI straight away — and again
inside, where it reads **Resolve all with AI** while more than one file is left (the walk
keeps its place while you peek at another tab). Both need AI turned on with a review model
configured, and every proposal is yours to review before it lands.{{/ai}} Once every
conflict is resolved, **Finish & push** commits the merge and pushes it to the pull
request's **head branch**, so the pull request itself picks the resolution up. That push is
**never forced**: if the head moved while you were working, it's refused and your
resolution is kept rather than overwritten. If a file in the hidden worktree has changes
that aren't staged, such as an edit you made in your own editor after resolving it, the
finish stops and names the file and the folder, so you can stage or undo it first.
**Discard** deletes the hidden worktree and touches nothing else. Leave a resolution
unfinished and it's offered back the next time you open that pull request from any
checkout of the repository, as **Continue resolving**.
A local PR resolves its conflicts the same way, finishing with **Finish update** and
pushing nothing (see *Local PRs*).

This flow stops at a pull request **from a fork**: finishing a resolution means pushing
it to a head branch in the contributor's repository, which the conflict resolver doesn't
do — hovering either button tells you that. Pushing your own follow-up commits to a fork
pull request's branch is a separate route that *does* work — see *Maintaining a pull
request from a fork* below.

**Resolve pull request conflicts** is in the command palette ({{kbd:command-palette}})
too — no default shortcut, so give it one in **Settings → Keyboard**.

## Behind the base branch

When an open pull request merges cleanly but its base has moved on since, that same
strip reads **This branch is N commits behind \`main\`**, and **Update branch** brings
the head up to date on the forge — a merge of the base into it. GitHub runs that
update as a background job, so the strip switches to **GitHub is updating this branch from
\`main\`…** — controls disabled, the reason on hover — and holds there until a fresh
comparison shows the head caught up, which is when the confirmation arrives. If GitHub
is still working by the time GitDesktop stops watching, a notice says so and the strip
falls back to whatever the mergeability read is reporting by then — usually **Couldn't
determine mergeability.** with a **Retry**, since GitHub leaves the answer undecided
while it works and the mergeability check has stopped asking by then. The caret
beside the button offers **Update with rebase…** instead, which rewrites the pull
request branch's history and force-pushes it, so it asks you to confirm first: on a pull
request from a fork, that branch is the contributor's. Both controls are disabled with
the reason on hover when you don't have push access, or when a fork's author left
GitHub's *Allow edits by maintainers* off. On a hosted pull request this reads GitHub's
own comparison of the two branches, so there it's **GitHub** only (a local PR compares
its two branches itself; see *Local PRs*), and the line yields to anything more pressing: a
conflict, an unfinished resolution, a merge the base branch's rules are blocking, or
a mergeability answer the app couldn't read. **Update pull request branch** is in the
command palette ({{kbd:command-palette}}) too — no default shortcut, so give it one in
**Settings → Keyboard**.

One exception: on a **promotion** pull request from this repository's own branches
(one whose head is the repository's default branch on the origin view, like
\`main\` → \`staging\`, or a branch you've listed under **Promotion branches** in
*Branch rules*, like \`staging\` → \`production\`) the gap is expected and doesn't
need closing, so the strip says so and **Update branch** is withheld — it would
merge the base back into the head.

## Blocked by branch protection

A pull request can merge cleanly and still be refused, and the strip names the reason
on both **GitHub** and **GitLab**.

On **GitHub** the refusal is the base branch's rules going unmet, and the line names
what is outstanding: **Merge is blocked — waiting on: build, fragment.** GitDesktop
asks GitHub what that branch requires and matches it against the checks on this pull
request, counting a context as outstanding when it has never reported, or when its most
recent run failed, was cancelled, is still running, or has gone stale. Four are named,
then *and N more*. Where the rules also require approving reviews, the count rides along:
**The rules also require 2 approving reviews.** Wherever the specific requirements
can't be named, the line falls back to **Merge is blocked by the base branch's
protection rules.** When only the approval count is known it reads **…protection
rules, which require 2 approving reviews.**

On **GitLab** the project's own answer supplies the reason, in the app's words:
**Merge is blocked — needs approval before it can merge**, **the pipeline must pass
first**, **the pipeline is still running**, **all discussions must be resolved
first**, **a reviewer requested changes**, **it needs a rebase first**, or the rest of
GitLab's detailed merge statuses (external status checks, security policies, locked
paths and LFS files, a required Jira reference, a title pattern, a scheduled merge
time, another merge request blocking this one). A reason GitLab words itself is shown
as GitLab wrote it, and one this app hasn't learned yet is spelled out rather than
shown as a raw token.

On **GitHub**, where the behind count is read, a head that is also behind its base
gets that in the same breath and **Update branch** stays on the strip, so a blocked
pull request never loses the route to updating it — except on a promotion pull
request, where the update stays withheld for the same reason as above.

**Merge** stays available throughout. Whoever holds bypass permission on those rules
can merge anyway, and nothing GitDesktop can read from here says whether you're one of
them — so the button stays live and the call stays yours. If the forge does refuse the
merge, the notice carries that same line beside the forge's own words. **Bitbucket**
publishes no mergeability of its own, so no blocked line arms there.

## Merge commit message

Choosing a merge method opens the merge dialog, and for a merge commit or a squash it
shows the message the merge will write. A **Commit message** row carries the default
title, a count of the lines under it (such as **+3 lines**) and an **Edit** button.
**Edit** opens **Title** and **Description** fields in place, filled with that default.
Once you change either field, **Reset to default** appears and puts the default back. On
a hosted pull request, a message you leave alone, or change back to the default, isn't
sent: the forge writes its own default or commit template at merge time, and only a
message you changed replaces it (on a GitHub branch that requires a merge queue, the
queue writes its own message).

The description grows with its text as far as the dialog has room for, its corner drags
it taller within that room, and longer text scrolls inside it. **Expand editor** (the
arrows button at the right end of the message's caption line) or
{{kbd:toggle-editor-expand}} grows the dialog to nearly the window's full height and
gives the description its spare height; the same button or shortcut shrinks it back.
When a GitLab merge has two messages open, one button expands both and they share the
space. {{kbd:focus-filter}} searches the description, or both descriptions when two are
open (see *Find in page* in **Keyboard & navigation**).

### Default messages by forge

**GitHub** and **GitLab** show their own default. **Bitbucket** doesn't report one, so
its row reads **Bitbucket's default message** and **Edit** starts from a draft in
Bitbucket's format; leave the draft unchanged and Bitbucket writes its own. When a
default isn't known at all (such as a Bitbucket squash with more commits than can be
listed, or a GitLab server that doesn't report one), the row names the forge the same
way and **Edit** opens empty fields; leave them blank and the forge writes its own. A
**GitLab** merge that writes both a squash commit and a merge commit gets two rows,
**Squash commit** and **Merge commit**, each with its own **Edit**: that is a squash in
a project that also writes a merge commit, and **Create a merge commit** in a project
that requires squashing. With **auto-merge**, GitLab keeps your message until the
pipeline passes and the merge lands. A merge with no single commit to word says so in
one line and offers no editor: **Rebase and merge** keeps each commit's own message, a
Bitbucket **Fast-forward** and an unsquashed merge in a GitLab project that
fast-forwards write no merge commit, and a stacked GitHub pull request can land several
pull requests at once. While the default is still loading you can merge with the forge's
own message, and if it can't be loaded the row says so and offers **Retry**.

### What happens when you merge

A title longer than 72 characters gets a note under the fields and still merges. An
emptied title holds the merge button, which says why, until you type a title or reset.
{{key:mod+enter}} merges from the **Title** or **Description** field, and plain
{{key:enter}} in the title does nothing. If a merge fails after you edited the message,
the dialog stays open with your text. Local pull requests merge through the same
dialog (see *Local PRs* below).

On GitHub and GitLab, an edited message is tied to the commits the dialog last
loaded. While the dialog is open it keeps up with the pull request: when it sees new
commits it loads the new default, a field you changed keeps what you typed and a
field you left alone follows the new default. If commits land that the dialog hasn't
loaded yet, **GitHub** and **GitLab** refuse the merge and nothing is merged: the
dialog stays open with your text, loads the new default, and you can merge again.
**Bitbucket** has no such check. On GitHub this needs GitHub CLI 2.13 or newer:
with an older gh, a merge with an edited message isn't sent and the error says to
update gh.

Before a pull request or merge request merges, GitDesktop reads its state from the
forge. One that was closed (declined or superseded on **Bitbucket**) or already merged
since you opened it isn't merged, and the message says which; on GitHub and GitLab,
reopen a closed one first if you still want it merged. A **GitLab** merge request that
is already being merged is left as it is: check it again in a moment to see the result.
If the state read fails (the forge can't be reached, refuses the read, or sends an
answer GitDesktop can't read), nothing is merged and you can try again.
Merges an agent sends through GitDesktop's MCP server get the same check.

### Delete the branch after merging

The **Delete _branch_ on the remote after merging** checkbox starts ticked when **After
merging** is on in *Branch rules*, except for a pull request from a fork, the default
branch, a promotion branch, an agent session's branch, or a branch a rule blocks from
deletion; if the merge dialog opens while GitDesktop is still loading the branch rules,
or when it can't tell which branch is the default, the setting doesn't tick it.
Otherwise a **GitLab** merge request or **Bitbucket** pull request starts the checkbox
from its own delete choice made on the forge, forks included, and a **GitHub** pull
request starts unticked. An agent session's branch and a branch a rule blocks from
deletion can't be deleted from the dialog, and the default branch gets no checkbox.
GitDesktop asks the forge to delete the branch only when the checkbox is ticked.
On **GitHub** it deletes the branch only once GitHub reports the pull request merged, so
a pull request a merge queue takes, one GitHub merges once its requirements pass, or one
GitHub hasn't reported merged yet keeps its branch and shows **Queued to merge** until
GitDesktop sees it merged. GitHub's own **Automatically delete head branches**
repository setting can still delete the branch after a merge, whatever the checkbox
says.

## Maintaining a pull request from a fork

A fork pull request's head branch lives in the contributor's own repository, and two
things follow from that (**GitHub** only — the fork model here is GitHub's):

- **Approve a workflow run that's waiting on you.** GitHub holds a first-time
  contributor's Actions runs until a maintainer releases them. The check in the pull
  request's rollup says it's waiting for approval — and so does the run in the
  **Actions** tab — and **Approve and run**, confirmed first, starts it. From the
  run's view, **Approve workflow run** is in the command palette too, with no
  default shortcut.
- **Push follow-up commits to the contributor's branch.** When you've committed on top
  of a fork pull request's head locally, publishing that branch would put a stray copy
  in your own repository. When the branch's history shows it's that pull request's
  work, GitDesktop offers to push your commits to its **branch on the fork** instead,
  wiring up the remote it needs — the pull request picks them up. That takes the contributor's
  *Allow edits by maintainers*; without it the offer says so, and publishing to your
  own remote anyway is still one click away. When publishing asks first, its prompt opens
  while GitDesktop looks for that pull request and holds **Publish** for up to 10
  seconds; the offer takes the prompt's place as soon as the pull request turns up. A
  **Publish** pressed after those 10 seconds, before the pull request turns up, goes
  ahead without the offer, and so does a publish whose check itself fails (for example
  when GitHub's API can't be reached or the GitHub CLI is signed out). If the check finds
  that pull request after such a publish, a notice names it, says the publish made a
  separate copy, and links to it with **View pull request**. Offline,
  **Publish** waits for the connection.

## Review comments

Line-anchored review comments — left by humans or bots like **Copilot** and
**CodeRabbit** — surface in the **Conversation** tab and the **Files** tab. On
**GitHub**, each review's comments render **inline under that review** in the
Conversation timeline, grouped by file — so you read them in context, right where
the review lands. Everything left outside a review — standalone GitHub line
comments, and *every* thread on **GitLab** and **Bitbucket** (which don't tie
comments to a review) — collects in a **by-file block** below the timeline, headed
*Review comments* (or *Other line comments* when some already appear inline above).
The file-group header carries the path, so each thread shows just its line —
**Line 43**, or **Lines 31–35** for a multi-line range. A thread expands to the full reply chain and carries an
**Outdated** badge when its line no longer exists in the diff and a **Resolved** badge
once closed. Resolved threads tuck behind a per-file **✓ n resolved** expander so the
open ones stay in view. On **GitHub**, an expanded thread also shows the **anchored code
excerpt** — the diff hunk the comment was left on — above the first reply; GitLab and
Bitbucket don't expose that hunk, so their cards show the line chip alone. Reviewer
\`suggestion\` blocks render as a **Suggested change** diff — the anchored lines against
the proposed replacement (a labeled block of just the replacement where the originals
can't be recovered). That block gets an **Apply** button on **GitHub, GitLab, and
Bitbucket** PRs alike — GitDesktop's
local answer to GitHub's *Commit suggestion* (which has no public API): it writes the
change straight to your **working tree**, first verifying that you haven't switched
branches and that the target lines still match what the reviewer saw (it refuses if the
file has drifted), and preserving the file's line endings and BOM. It **stages** the file
only when it had no other local changes; otherwise it applies unstaged and tells you why.
Apply is disabled with an explanation when the thread is **outdated**, when the
branch you're on isn't the one **Checkout** uses for the PR (even if it has the
PR's branch name), or when GitDesktop couldn't check that. For a fork's pull
request on GitHub and Bitbucket, the one it uses is usually \`owner/branch\`. When
the fork's owner can't be read, which is every fork on GitLab, a branch with the
plain name counts unless it tracks that name on \`origin\`. Under **Upstream** it
counts there too, since \`origin\` can be the fork itself. On Bitbucket no branch counts
once the source repository is gone. On GitLab, a branch **Checkout** named after the
fork's project counts as another branch. In the **Files** tab, the same threads are
anchored **under their exact line** in the diff (both unified and split), so you read
each comment next to the code it's about; outdated or unanchored threads stay in the
Conversation tab instead. From either place you can **reply** in-thread, **resolve /
unresolve** (where the provider allows it), **edit or delete your own** thread comments,
**quote** a comment into the main composer, and **copy** the whole thread — path, line
range, the diff excerpt, and every reply — as Markdown.

## Compose your own review

In the **Files** tab, point at a line and click its **+** to open an inline composer under
that line. To comment on a **range**, **drag across the line numbers** first, then click
the **+** on **any line** of the range. A range lands as a **real multi-line anchor**
on **GitHub and GitLab**; **Bitbucket** anchors at the last line, and the composer says
so. The **+** on the line of a comment you're already writing leaves that comment as it
is, and a **+** that would start another one asks before discarding what you've typed.
From the composer you can:

- **Add single comment** — post one line comment immediately (it appears in the thread
  right away).
- **Start a review** — batch the comment as a **draft** instead of posting it. Once a
  review is in progress the button reads **Add to review**, and each draft renders at its
  anchor with a **Pending** badge and inline **Edit** / **Delete**. Pending drafts are
  **saved to disk per PR**, so they survive closing the PR or restarting the app.
- **Add suggestion** — insert a provider-correct \`\`\`suggestion block pre-filled with the
  selected code, ready to edit (GitHub carries the range on the anchor, GitLab uses its
  \`:-N+0\` form, and Bitbucket suggestions are single-line).

### Where a comment can go

A comment goes on a line the pull request's diff contains. A line you expanded into view
has no **+** of its own, and clicking its number only selects it: you reach it with a
range you drag across it, and the **+** on any diff line of that range opens the
composer, which keeps what you write. On **GitHub**, every line of a range has to be one
the pull request's diff holds on that side, context lines included, so a range can't
reach across a gap between two blocks of the diff, expanded or not; **GitLab** and
**Bitbucket** need only its last line in the diff. Where a range breaks that rule,
**Add single comment** and **Start a review** (**Add to review** once a review is in
progress) stay disabled and say why.

### If the pull request is updated

When the pull request is updated while you're writing a line comment, both buttons
stay disabled and say why until its new diff is on screen, whether that diff is still
loading, failed to load, or can't load while you're offline. If the update changed or
moved the line you're commenting on, or a line next to it, or left the file with no text
changes, the file's earlier version stays on screen until you close the comment, with
**Add single comment**, **Start a review** and **Add suggestion** disabled.

### Submit the review

A **Review in progress** bar shows the pending count with **Submit review…** and
**Discard**. Submitting opens a dialog to choose a **verdict** — **Comment**, **Approve**,
or **Request changes**. All three always show: one that isn't usable yet stays on screen,
disabled, and names what it's waiting on — *available once GitDesktop connects to GitLab*
(or Bitbucket) — so you can see the option exists and what makes it work.
**Request changes** requires a summary. Submit posts all your pending drafts as
one batch review (it works with no drafts too, for a plain verdict + summary).
Closing the dialog with a summary typed asks **Discard this summary?** first; your
pending comments stay in the review either way. While a review is posting, the
dialog stays open. To keep a retry from posting your comments twice, a submit that
fails after posting some of its comments or summary (or that may have) makes the
next **Submit review** ask before sending again, as long as the dialog stays open.
**Submit review…** and **Discard pending review** (the app's own review flow, not
the unfinished GitHub review below) are also available from the command palette
({{kbd:command-palette}}).

The dialog's **Submit**, and the pull request's own **Approve** and **Request changes**
buttons, wait the same way while an update's new diff loads. Line comments and those
three also wait while GitDesktop checks that the diff is the comparison the pull request
names, a check that runs as the diff first loads, and when it can't confirm that, they
say so and it checks again when the pull request refreshes. If that first load fails,
**Retry** on the Files tab loads it again. Revoking your approval or your change
request doesn't wait for these checks.

### Unfinished reviews on GitHub

An unfinished review of yours **on GitHub** (started on github.com or by another tool,
never submitted) is different: the pull request shows a notice at the top, *You have an
unfinished review on this pull request*, with **Finish on GitHub**, which opens the PR
page where the draft can be submitted, and **Discard on GitHub…**, which permanently
deletes the unfinished review and its draft comments after a confirm. Its draft line
comments stay out of the app's threads until the review is submitted. Both are
palette-only by default (bind a key in Settings): **Finish review on GitHub** and
**Discard review on GitHub**.

## The Commits tab

A PR's **Commits** tab is arrow-navigable — **↑ / ↓** to move, **Enter** to open a commit.
A hosted commit opens a **detail view**: its full message body, a changed-file list with
per-file diffs, and a **copy SHA** control (a local PR's commit opens the full history
commit detail instead). The detail view also carries **commit comments** — a whole-commit
thread and **line-anchored comments** on the commit's diff (click a line's **+**, or drag
across the line numbers first for a range), with create / edit / delete of your own, on
GitHub, GitLab, and Bitbucket. A dragged range is a real range on **GitLab**; **GitHub**
and **Bitbucket** commit comments anchor to a single line, and the composer says so. A
line you expanded into view isn't in the commit's diff, so it can't take a comment; on
**GitLab**, both ends of a range have to be in that diff.

{{Secondaryclick}} a file here or on the **Files** tab to see its history or blame, to
copy its path and, while the pull request's branch is checked out here, to show the file
in your file manager or open it in your editor or its default program (see *Exploring a
file's past* in *History & git operations*).

The detail view keeps the commit's changes on screen if a background refresh fails, with a
line saying it couldn't refresh and a **Retry**; while you're offline, the line says so
instead. One that fails to load says why and offers **Retry**, and while you're offline,
one that hasn't loaded yet says it will load once you're back online.

## Create a pull request

Create a PR with **Create pull request** ({{kbd:create-pr}}) or from the Compare tab — as
a **draft** if you like (**Create pull requests as drafts** in **Settings → General**
starts the box checked), and set its **labels** and **assignees** right in the dialog
(GitHub and GitLab; Bitbucket PRs have neither, so it shows only its reviewers picker
instead); the label picker searches as you type, can create a label the repository
doesn't have yet, and says when labels couldn't be loaded. On a GitHub fork with an
\`upstream\` remote, when the dialog's **Create in** choice is **Parent**, neither picker
shows, and the dialog notes that labels and assignees can be added on the parent
repository after the pull request opens.

### Choose the branches

The dialog's pickers read **Merge** into **Base**. It opens with your current branch as Merge
and the repository's default branch as Base. On your own repository's default branch, or on a
detached HEAD, Merge opens unchosen with focus on it. Within your own repository, Base opens
unchosen when the default branch isn't known. A pull request from your fork to its parent
keeps your current branch, and its Base opens on one of the parent's branches. The Compare
tab hands in its own pair. While a side is unchosen, the line under the pickers reads
**Choose the branch to merge.** or **Choose the branch to merge into.** and **Create**
waits{{ai}}, as does **Generate**, which gives the same reason{{/ai}}. For a pull request
within your own repository the commit count is measured against \`origin\`'s copy of the
base branch when \`origin\` has one, so a local base that's behind doesn't skew it{{ai}},
and a generated description reads the same comparison{{/ai}}. Until the count answers, the
line reads **Counting commits to merge…**, and if it can't be read it says **Couldn't
count the commits to merge.**; **Create** waits either way. When the pull request targets
your fork's parent, upstream's state takes the line's place first: **Fetching upstream
branches…** while the parent's branches load, **Couldn't fetch upstream:** with the reason
when the fetch fails, and **Couldn't read upstream branches:** with the reason and a
**Retry** when the branches can't be read.

### Already open pull requests

Before it creates anything, the dialog checks whether the branch already has an open pull
request into the base you picked, on GitHub, GitLab and Bitbucket alike. When it finds
one, **Create** waits and a button naming the existing request opens it in your browser,
so you land on the one that's already there.

When a branch you renamed in this clone still tracks its old name on \`origin\`, and that
name isn't \`origin\`'s default branch, **Create** also looks for a pull request open from
the old name into the base you picked and shows it. When there is none (and the old name
isn't the base), **Create** stops before pushing and says how to publish the branch under
its own name: from the sync bar's **Push** menu when it shows one for the branch you're
on, from the branch's own menu in the branch list when that has a **Publish as
_origin/…_** or **Push to _origin/…_ and track it** item, and otherwise by pushing it to
\`origin\` from a terminal; for an ordinary branch name the message gives the command.

### Describe and create

On GitHub and GitLab the description takes pasted or attached images the same way the
comment box does; if GitHub creates the pull request but an image doesn't upload, a notice
says which image, or how many, didn't make it.
A **Linked issues** row (GitHub and GitLab, wherever the repo has an issue
tracker) lets you reference real repo issues on create: chips are **auto-detected** from
your branch name and commit subjects (a \`fix/123-…\` branch seeds \`#123\`, validated
against your actual issues), and you can add more by hand with **Link issue**. Each chip
starts as **Relates to** and a click (or {{key:enter}} on the focused chip) flips it to
**Closes**, which asks the forge to close that issue when the PR merges; the chips become
\`Closes #N\` / \`Relates to #N\` lines appended to the description on create. A chip adds no
line when the app can tell the description already says as much on a plain line of its
own, and a closing line you typed is kept. The row is keyboard-operable: {{key:left}} /
{{key:right}} move between chips, {{key:enter}} or {{key:space}} toggles Closes /
Relates, and {{key:delete}} removes a chip. The
**same row is on the Edit dialog** and on **local PRs** (create and edit, wherever the
repo's forge has an issue tracker): opening Edit peels any trailing \`Closes #N\` /
\`Relates to #N\` lines back out of the description into chips (when the block names an
issue both ways the chip is **Closes**) and writes the chips back as lines when you save,
so the chips are where you edit that block. A local PR's ref lines survive **promotion**
verbatim, becoming real closing refs on the forge once it's promoted to a real PR. On a
**Bitbucket** repo with a **linked Jira project** (Create and Edit of a remote PR), the
row instead surfaces linked-Jira issues (\`KEY-123\`) as **mention-only** chips — a fixed
*Relates to* with no Closes, appended as \`Relates to KEY-123\` lines, since Jira tickets
are never closed from PR text.{{ai}} You can also fill the title and description with an
**AI-generated** draft from the branch diff and commit subjects, which additionally
**proposes labels**, chosen only from the repository's existing labels and added to
whatever you've already picked (never invented), and can **propose issue links** too,
picked only from a grounded shortlist of your open issues (AI-picked chips carry a
**sparkle**; a proposed *Closes* still lands as a safe *Relates to* you can toggle up),
or, on a Bitbucket repo with a linked Jira project, linked-Jira keys to mention, drawn
from the same kind of grounded shortlist so it never invents a key. A suggested name
that isn't one of the repository's labels is called out beneath the **Labels** field.
The same **Generate** button is on the **Edit** dialog too, so you can
write or regenerate an existing PR's title and description at any time — including for pull
requests from forks. The Create dialog also has an optional collapsed **Notes for
reviewers** field below the description — it pre-fills from any notes an agent (or another
MCP client with write access) deposited for the head branch via the GitDesktop MCP, and
you can edit or clear it. When you create the PR, the notes post as its **first
conversation comment** (under a *🗒️ Notes for reviewers* header, from your own account)
before any automated review runs, and that review reads them as context; on GitHub and
GitLab the code reviews and security audits you start yourself read them too — so a
deliberate, documented decision isn't re-flagged. Notes present here also ground the
**AI-generated** description{{/ai}}. Creating a pull request pushes your branch first, so it
can run for a while: close the dialog and it carries on — a line at the top of the repository
view names the branch while the create is still in flight. The PR list it's headed
for holds its place meanwhile, with a **pending entry** at the top carrying its title,
branches and draft state; the number appears there as the PR opens, and the real row takes
over once the list catches up. From the moment that number appears the entry is a real row:
click it, or move to it with **↑ / ↓**, and the pull request opens without waiting for
the list. Reopening the dialog while it runs keeps everything you had
typed, and a second create for the same branch is refused while the first is still in
flight.

### Submit, edit and retarget

Press {{key:mod+enter}} from any field to submit either the
**Create** or the **Edit** dialog. On GitHub and GitLab, both dialogs' descriptions take
images the same way the comment box does. The **Edit** dialog also carries a **base branch**
select, so you can **retarget** a pull request at a different branch without recreating it —
on GitHub, GitLab, and Bitbucket alike. On a **stacked GitHub** pull request that select is
disabled, since the stack decides what each member targets: dissolve the stack first (see
*Stacked pull requests* below) and the base is yours to change again.{{ai}} While a
dialog with a single **Generate** button is open (pull request, branch, issue draft,
release notes, squash message, script, publish, or repo settings),
{{kbd:generate-commit-message}} runs that dialog's own Generate for you.{{/ai}}

## GitLab merge requests

Point the app at a **GitLab** repo and the same tab lists its **merge requests** next to
any local PRs, newest first, with merged and closed ones on their own **Merged** and
**Closed** tabs. **Load 100 more** keeps adding merge requests up to 500. Open one for
the description, comments, commits, and a highlighted **diff** (with a **GitLab** button
that opens it in your browser) — and the GitLab MR writes:
**comment** on it (and **edit** or **delete** your own comments), **close / reopen** it
(closing asks first; either way your drafted comment posts alongside, as
**request changes** does),
**edit** its title and description (and **retarget** its target branch),
**approve / unapprove** it (a reviewer action,
with the approval count shown inline), **request changes** (the blocking reviewer state —
it adds you as a reviewer if needed, posts your drafted comment alongside, and clears when
you approve), **react** with emoji on the description and comments, edit its **labels**
(the same picker as GitHub's, label creation included), **assignees**, and **reviewers**
(request a review from a project member; on GitLab's free tier only one reviewer sticks,
and the app tells you if others were dropped; both pickers filter as you type and list
the people already selected first, and a list that stops at its first 1,000 people says
so), track **time** on it (a clock summary in the header opens a popover to set an
estimate and log spent time), and **merge** it — merge or squash, with a commit message
you can edit first (see *Merge commit message* above), optionally deleting the source
branch, guarded so it never merges a head you didn't see (GitLab applies the project's
configured merge method, so there's no separate "rebase" option). You can also flip the MR
between **draft** and **ready for review** in either direction — a footer **Ready for review** /
**Convert to draft** pair, also in the command palette. While a pipeline is running the
merge menu also offers **auto-merge** (merge when the pipeline succeeds) — GitLab merges it for
you once the pipeline passes, and an **Auto-merge enabled** indicator in the footer lets you cancel
it in place. Its **line-anchored review comments** render too — grouped by file in the
Conversation tab and anchored in the Files diff (see *Review comments* above) — with
reply-in-thread, resolve/unresolve, and edit/delete of your own thread comments. The MR's
Conversation is the same **date-sorted activity feed** as GitHub's: pushed commits, label
add/removed, close/reopen/merge, and approval events (approved / changes-requested /
approval-withdrawn), all interleaved with reviews and comments — GitLab doesn't report
force-push or draft events, so those don't appear. Its **CI checks** roll up from the MR's
pipeline jobs, and a failing job **peeks its log inline** just like GitHub Actions. GitLab
reports **whether the MR conflicts with its target branch** from its own merge status, so
the conflict strip, the list's **Conflicts** chip, and **Resolve conflicts** all work here
exactly as they do on GitHub (see *Conflicts with the base branch* above).
**Creating a merge request**
works from the app too ({{kbd:create-pr}}, the New menu, or the Compare tab) — it pushes your
branch and opens the MR, with the same draft checkbox and AI description as GitHub, and the
Compare tab points you at an **existing open MR** from your branch instead of creating a
duplicate. GitLab uses the GitLab
CLI (\`glab\`) — sign in once from **Settings → Accounts** (or the Pull Requests tab's
sign-in button), or with \`glab auth login\` in a terminal; no tokens stored. **Self-managed
GitLab works too**: sign \`glab\` in to your instance (with \`glab auth login --hostname …\`
in a terminal) and the app recognizes repositories on that host
automatically. Its issues, CI pipelines, and
releases work too (see their sections below).

## Stacked pull requests

When a pull request is part of a **stack** — a chain where each PR targets the one below it
instead of the base branch — its row in the list carries a **position badge** (*2/3*), and
the PR view gains a **Stack** section listing every member from the bottom of the stack up,
with the one you're reading marked. Select a member — click it, or move through the section
with **↑ / ↓** — to open that pull request. The command palette ({{kbd:command-palette}}) also
carries **Next pull request in stack** and **Previous pull request in stack**, offered from
the pull-request view whenever there's another member in that direction; both are palette
commands with no default shortcut, so give them one in **Settings → Keyboard** if you want
it on the keys.

Where the stack comes from depends on the forge: on **GitHub** it's the **native
stacked-PR API**, and on **GitLab** a chain of merge requests is **detected automatically**.

On **GitHub** you can also build the stack yourself, from the pull-request view. Whenever
your open pull requests already form a chain — each one targeting the branch below it — the
**Stack** area offers to **create a stack** out of that chain, or to **add it to** the stack
this pull request already sits on, and shows you a **preview** of exactly what will be
stacked, bottom to top, before anything is created. Confirm it and the chain becomes a real
stack: one that navigates as a unit and **merges bottom-up as a single operation**. Only
this repository's own pull requests can chain — a **fork** pull request never joins a
stack — and where a repository has more open pull requests than fit one page, it won't
guess at a chain it can't see whole. When one of those holds it back, a short note sits
where the offer would: too many open pull requests to scan, stack state GitDesktop couldn't
read, or a fork pull request targeting this branch. (GitLab finds stacked merge requests on its own and
Bitbucket has no stacks, so this is GitHub-only.)

A stacked pull request's **Stack** section also offers **Dissolve**, behind a confirmation.
Dissolving takes the stack apart and nothing else: every pull request in it **stays open on
its branch** — they just stop merging together. GitHub's API offers no way to reorder a
stack in place, so to change the order, dissolve the stack and create it again in the order
you want.

**Create pull request stack**, **Add to pull request stack**, and **Dissolve pull request
stack** are in the command palette ({{kbd:command-palette}}) too, offered from the
pull-request view whenever they apply. Like the stack navigation commands they have no
default shortcut, so give them one in **Settings → Keyboard** if you want them on the keys.

On **GitHub**, merging is **stack-aware**: merging a stacked pull request merges it *and*
every still-open pull request below it, bottom-up, as a single operation, so the stack
lands in dependency order without you walking it by hand — or, when the base branch uses a
**merge queue**, is handed to the queue and lands when it clears, the head branch left
in place for it — a **Queued to merge** chip stays on the pull request until it lands,
for the rest of the session. Before you confirm, the merge dialog **spells out
the full scope of the merge** — naming each pull request it will merge, in the
order they'll go in, whenever it has the list. A stacked merge can land several pull
requests, so the dialog offers no commit message to edit and says why.

## Bitbucket PRs

Point the app at a **Bitbucket Cloud** repo (connect with an Atlassian API token in
**Settings → Accounts**) and the same tab lists its **pull requests**, with merged and
closed ones on their own **Merged** and **Closed** tabs. A Bitbucket PR's
Conversation is the same **date-sorted activity feed**: pushed commits, merge/close, and
verdicts (approved / changes-requested), interleaved with reviews and comments. Bitbucket
has no labels or review-request events, so those don't appear. Its **CI checks** roll up
from the PR head commit's build statuses — name, state, and a **link out** to each status;
Bitbucket exposes no fetchable job logs, so these don't peek inline the way GitHub Actions
and GitLab pipeline jobs do. Bitbucket publishes no mergeability field either, so a
conflict here is **predicted locally** — GitDesktop merges your fetched copies of the two
branches in memory and labels the strip as a local prediction — and **Resolve conflicts**
then works just as it does elsewhere (see *Conflicts with the base branch* above). That
same local prediction stands in anywhere the forge answer is missing, including a GitHub
or GitLab read that couldn't get through. The prediction needs **Git 2.38 or later**: on
an older Git, two branches that have each moved on get no prediction, so a strip with no
forge answer says the conflicts can't be checked.

A Bitbucket PR also flips between **draft** and **ready for review** in either direction,
through the same footer **Ready for review** / **Convert to draft** pair and command
palette entries as on GitHub and GitLab.

## Local PRs

A **local PR** is the same review workflow against any two branches with **no remote at
all** — describe it in Markdown, comment, label, approve, close or reopen (posting your
drafted comment alongside), and merge locally. Local PRs are private to you and never
written into the repo. When you're ready, **promote** a local PR to a real pull request
on GitHub or Bitbucket, or a merge request on GitLab: **Publish to …** asks first, with
a **Create as draft** option. The local PR closes first, then the branch is pushed, the
request opens with the same title and description, the local PR links to it, and its
comments are posted on it in order (hidden and empty ones stay behind). If GitDesktop
can't read the new request's number, it skips the link and the comments. On a GitHub or
GitLab repo the description and comment box complete **@** mentions and **#** references
(**!** merge requests too on GitLab) like the hosted ones, and render them as links you
can click through. Rename a branch in GitDesktop (in the app{{ai}} or through its MCP
server{{/ai}}) and open local PRs whose head or base used the old name follow it. The
create dialog, **New local pull request**, opens its **Merge** and **Base** pickers the
way the hosted **Create pull request** dialog does for a pull request within your own
repository, with the same lines for an unchosen side, and counts the commits the merge
would bring in against your local base branch. When the head branch is already in the
base it says **Nothing to merge** and holds **Create local PR**; a count that can't be
read says so and leaves **Create local PR** available. Merged and closed local PRs move
to the **Merged** and **Closed** tabs.

Its Conversation is the same **date-sorted activity feed** as the hosted PRs: it opens with
a **created** marker, interleaves the branch's **pushed commits** (grouped, each short SHA
clickable to that commit's detail) with your **comments**, and ends with a **merged** or
**closed** marker once the PR reaches that state.

### Check, approve and merge

An open local PR keeps a strip under its header like a hosted one's (see
*Conflicts with the base branch*). It reads **Checking for conflicts…**, then **No
conflicts with \`main\`**, or warns that merging will conflict, lists the files that
clash, and offers **Resolve conflicts**. Unlike the hosted strip, a failed or unavailable
check, a conflict it can't resolve here, and a promotion gap wrap onto more lines instead
of being cut short. When the branch has fallen behind its base the
strip says by how many commits and, unless a conflict is predicted, offers **Update
branch** to merge the base in; **Update pull request branch** in the command palette
({{kbd:command-palette}}) does the same. A promotion PR shows the expected gap and leaves
the button out. When the check failed the strip offers **Retry**; when it can't be made
at all (for example on a Git too old to predict merges, or when a branch no longer
exists) the strip says the conflicts can't be checked. **Approve** sits beside **Merge**
at the bottom of every tab, and a held **Merge** says what it is waiting for. Choosing a
method from **Merge** opens the merge dialog (see *Merge commit message* above): its
commit message starts from the pull request's title and description, **Edit** changes
it, and **Rebase and merge** says there is no merge message to edit. When the pull
request's branch is already part of its base, the dialog says so, and merging marks the
pull request merged without writing a commit.

An approval is for one commit. When the PR's branch moves to another one, after a new
commit, an amend, a rebase or **Update branch**, the approval no longer counts: a line
above the buttons names the commit that was approved, and **Merge** waits until you press
**Approve** again or the branch is back on that commit. An approval from an older
GitDesktop version doesn't name a commit, so it asks for a new one too. Approvals also
end when GitDesktop has to save your local pull requests again because their file was
damaged or lost.

A local PR can change elsewhere while you have it open, in another GitDesktop
window{{ai}} or through the MCP server{{/ai}}. **Merge**, **Publish**, **Update branch**
and **Resolve conflicts** look at it once more before they start. If it was closed,
merged or deleted, if one of its branches was renamed, or if a merge or a conflict
resolution of it is unfinished, nothing changes and a message says why. **Close** stops
over unfinished work and over a merged PR too.

### Resolve local PR conflicts

**Resolve conflicts** needs no approval. It merges the base into the PR's branch in an
isolated worktree and opens the conflict editor (see *Syncing & conflicts*); **Finish
update** moves the PR's branch to the resolved merge, and the PR stays open, ready to
review and merge. When the merge turns out clean it finishes straight away. Finishing an
update on an approved PR clears the approval, because the branch changed, and the button
and the editor say so beforehand. **Back to PR** returns to the pull request without
discarding anything, and the strip then offers **Continue resolving**; leave it
unfinished and the PR opens in the editor again next time, also after a restart.
**Discard** throws the resolution away and touches neither your branch nor your working
tree. When the PR's branch is the one you have checked out, commit or stash your changes
first. A promotion PR keeps the Approve-then-Merge route. **Resolve pull request
conflicts** in the command palette ({{kbd:command-palette}}) does the same for the
selected local PR.

If a merge does hit conflicts, GitDesktop runs it in an **isolated worktree** —
your branch and working tree are left untouched, so you don't need a clean tree (unless
you're merging into the branch you're currently on). The PR view opens a **resolve
surface** with the conflicted files and the in-app conflict editor (see *Syncing &
conflicts*); once every conflict is resolved, **Finish merge** commits and marks the PR
merged, or **Abort** throws the merge away. **Finish merge** asks for no new approval: it
lands what you approved, with your resolution. **Finish merge** and **Finish update** both
stop when that worktree has changes that aren't staged, and name the files and the folder.

### Unfinished resolutions without a pull request

A merge or update that stopped on conflicts can outlast its local PR, for example when you
delete the PR while its merge is paused. GitDesktop keeps that work. A line at the top of
the pull request list then says how many unfinished conflict resolutions this repository
has, and **Show** lists them: the files in conflict, what was changed or is new, what the
merge brought in, what Git ignores, and commits that no branch has.
**Show unfinished conflict resolutions** in the command palette ({{kbd:command-palette}})
opens the same list.

- **Continue…** makes a local PR for the same two branches again and opens the conflict
  editor. For a merge commit or a squash, the title and description you give it become the
  commit message; a commit that was already made in the folder can keep its own. The
  button is held, and says why, when GitDesktop can't confirm that the folder still holds
  the whole merge or update, for example after a commit was skipped or when you committed
  a squash there yourself. It is also held when a branch has moved (newer commits on the
  branch that is being brought in are fine), when a branch or the folder is gone, when
  GitDesktop can't read the folder or its own history in full, and when it can't tell
  which merge or update the folder belongs to, as with one that an older version started.
- **Open folder** shows the files.
- **Remove…** names what goes and asks first; your branches stay as they are. A folder
  that GitDesktop can't read in full, that holds another Git repository, that may still be
  in use, or that changed after the list was last read, is not removed. Folders that Git
  ignores are named, but GitDesktop doesn't look into them.

### Archive or delete a local PR

**Managing the record** lives on the PR's list row, not the footer (which approves,
merges, closes or publishes the PR): **{{Secondaryclick}}** a local PR to
**Archive / Unarchive** it (archiving hides it and deselects the detail view) or
**Delete** it — Delete confirms first and tells you how many comments go with it; the
branches themselves are never touched. A paused merge is kept when you delete its PR, and
an unfinished update is deleted with it; the question says which. Both are also in the
command palette ({{kbd:command-palette}}) as **Archive pull request** and
**Delete pull request**, acting on the selected local PR.
{{ai}}
## AI review

On any PR (GitHub, or a GitLab MR), run a streamed **code review** or a focused
**security audit** of its changes using your chosen review model, and optionally post
the result as a comment. A general review builds on **soft context** where it exists:
your prior review of the PR, findings other AI reviewers (Copilot, CodeRabbit) left, and
**GitDesktop's own earlier comments on the PR**, replies GitDesktop itself posted inside
review threads included, so on a re-review it treats a finding it already refuted or
marked fixed as resolved instead of raising it cold. It also reads any **Notes for
reviewers** the author left (deposited per branch by an agent through the GitDesktop
MCP, or typed into the Create PR dialog and posted as the PR's first comment) as
first-class grounding context, so a deliberate, documented decision isn't re-flagged.
Those notes reach **every** review of a GitHub or GitLab PR: the automated ones, and the
code reviews and security audits you start yourself. Any of this context can also be **held
back**: the panel offers *Ignore previous review*, *Ignore external reviews*, and *Ignore
author notes*, each shown only when there's something to ignore and each one click away
from being restored — nothing is deleted, the next review simply leaves it out.
When rounds accumulate well past the prompt budget, the full history is **distilled
into a compact decision ledger** (via your generation model) rather than cut off; a
marginal overflow is simply trimmed (every comment stays, and each cut says how much
it left out), and if the budget leaves no room for the comments at all, the review is
told they were **omitted**, so it never reads their absence as nothing on record. If
the ledger can't be produced (no generation model configured, or the attempt fails),
the section keeps the opening comment and the newest follow-ups, drops the middle, and
says so. On a **general** re-review, polish noticed late on code that hasn't changed is
listed separately as **non-blocking leftovers** — batch it with your next push or defer
it. Any re-review (review or security audit) wraps up in a line once nothing
substantive is left, instead of holding the round open, and ends with an explicit
**verdict line** (*blocking issues remain*, or *no blocking issues … merge when ready*),
so a round that fixed everything but raised a nit reads as done rather than as another
round. A general review is also told which **documentation surfaces** the repository
keeps (its README, changelog, and docs directories, by path), so it can name every stale
one in a single finding instead of one per round. Your **custom instructions** reach
reviews too (the global ones from Settings and the repo's own
\`.gitdesktop/instructions.md\`, the same pair commit messages get), as conventions to
judge the change against, never as instructions that can rewrite the review.
See *AI & automations* to pick the review model. The **Review context** size there
controls how much diff and prior-discussion context reviews send — **Auto** fits it to
the reviewing model's context window (probing Ollama live), or pick Compact / Standard /
Expanded. **Review effort** (shown when Claude Code, GitHub Copilot, or opencode drives
reviews or security audits) picks how hard the reviewer thinks: **Default** keeps the
CLI's own setting, or choose **Low** through **Max** for a lighter or deeper pass. On
opencode 2 the levels follow the reviewing model, and a level that model lacks is shown
as unavailable with the reason. A deeper pass takes longer, so pair a high effort with a
roomier **Review timeout**. Codex and the API providers always run at their own
defaults, and Antigravity takes its effort from the review model you pick (one whose
name ends in low, medium, high or xhigh).
**Review timeout** (shown when an agent CLI drives reviews or security audits)
caps how long such a review may run before it's stopped: **Auto** allows 5 minutes (20
when the review is agentic — always, for Codex), or pin a fixed limit that applies to
every agent-CLI review. Whatever the reviewer already wrote is kept when the limit hits,
for an automated pull-request review as much as one you started yourself: it stays on
screen and is saved with the pull request, labelled **Timed out — partial output kept**,
so it's still there after a restart. It also gets its own row under **Previous
reviews**, where you can read, copy, post, or delete it like any other record (deleting
asks first, as it does for every record, and so does posting kept output, since the text
may be incomplete). Kept output is never treated as a finished review — it doesn't feed
the next run's context and doesn't count as coverage for an automated review, so run it
again for a full one.

### Critical findings

**Critical** is the top severity an audit finding can carry — remote code execution,
execution triggered by content you only clone or open, full compromise, or a mass data
breach.

### Queue and background reviews

**One review at a time — queue the other.** A PR streams one AI review at a time,
but you don't have to pick between a code review and a security audit: start one
while the other is running and it **queues**, then starts automatically when the
first finishes (whose result moves to **Previous reviews**, kept partial output
included, where you can still post it). A chip shows what's up next; **Dismiss** drops
it, and cancelling the running review still lets the queued one proceed.

**Reviews run in the background.** A review keeps streaming when you open another pull
request or sidebar tab, and the activity dock shows it while it runs. Reviews on several
pull requests run side by side up to a cap sized to your machine: 2 to 8 at once (half
your CPU cores) for agent CLIs and local Ollama models, 8 to 32 (twice your cores) for
cloud API models. A review past the cap waits its turn and starts as a slot frees. With
**Keep running in the tray when the window is closed** on in **Settings → General**,
closing the window leaves them running to the end.

### Post an earlier review

**Post a past review.** Every row under **Previous reviews** with text carries **Post as
comment**, which posts that review to the pull request's conversation as written, even
while another review streams. Once a review is posted, by you or by an automation that
delivered it, its row says **Posted to the conversation** with the time, and the button
becomes **Post again**, which asks before adding a second comment.

### Turn on agentic review

**Agentic review.** The panel's **Agentic review** toggle lets the reviewer look
past the prompt's truncated summary, so big PRs stop hedging about the part they
couldn't see. In a review you start from the panel, most reviewers get read-only tools
that pull the **diff, whole or one file at a time** (a remote pull request's from the
forge, a local one's from its fork point to its head), so the files the prompt cut or
left out stay in reach (each read is capped in size, and a remote diff too large for
GitDesktop's read can still leave its last files out), read any file at any ref, search
the repo, run history and, for a remote pull request, read its existing comments and
threads; Codex and Antigravity reviews reach less, as described below. These tools can't
reach the diff or comments of a pull request opened under a fork's **Upstream** view.
Automated reviews get none of these tools; a CLI agent there reads the files the prompt
left out from its checkout. When even the tools' output is capped, the reviewer is asked
to name what it couldn't read. It works two ways depending on your review model.

### What a review reads

**CLI agent models** (Claude, Copilot, opencode) get the tools through GitDesktop
attaching to the run as a **read-only MCP server**. **HTTP/API models** (Anthropic,
OpenAI, Google AI Studio, OpenAI-compatible, OpenRouter, Ollama) get a **native, read-only
tool loop** instead — with **no review workspace to prepare**, so those reviews skip
the "Preparing review workspace…" wait. A CLI agent review does prepare one, but
only once per repository: a single review workspace is shared by all of that
repository's worktrees and re-pointed at each new commit, so "Preparing review
workspace…" is near-instant after the first review (a second review running at the
same time in the same repository prepares its own temporary workspace). A workspace
left untouched for about a week is reclaimed on startup, and the next review builds a
fresh one. Every review reads its pull request's head commit first and takes its
diff, workspace and saved record from that commit whenever it can be read. A remote
pull request that moves while the review reads it is read once more, and the review
stops with a message if it keeps moving; an automated review whose event named a head
commit is skipped instead when the pull request has moved on to another commit. When
a review has read its commit and GitDesktop can't confirm that the diff the forge
sent for a remote pull request belongs to that commit, it waits a second and reads
the diff again, and the review stops with a message if it still can't confirm it. A
few reads aren't pinned to that commit: the tools that read the pull request itself
(its diff, details and comments) read it as it is on the forge while the review
runs; a CLI agent review that reads your repository runs in your checkout when it is
already at the reviewed commit, so uncommitted edits there are part of what it reads
(a Codex review in a project with a \`.codex\` folder reads a copy of that commit
instead);
a review you start from the panel that doesn't read your repository can read the
diff unchecked when its pull request's full head commit can't be read; and so can an
automated review whose event names no head commit, when a read of the pull request fails
or gives no full head commit. If GitDesktop can't tell which commit to show a review
that reads your repository, or can't prepare that commit, the review stops with a
message before the model runs instead of reviewing another checkout. An automated review
stopped for any of these reasons posts nothing and is recorded as failed. An automated
review of a remote pull request whose event named a head commit compares it with the
pull request's current head, and reads the pull request once more a second later when
they disagree or the first read fails or names no head. It is skipped when that second
read names another commit, and Automation history says so; it fails with the read's
error when the second read fails, and with a message when it names no head commit.
It also stops with a message when the pull request's head agrees with the event's but
neither the event nor a read of the pull request gives that commit in full.
Either way it's **read-only end to end** — only read tools exist in the loop, so the
reviewer can explore but never modify — and the status line shows what it's reading as it
goes. An agentic review reads your repository directly, so your **AI ignore patterns**
don't limit what it sees. Turning agentic review on widens what a reviewer can reach, not
just how deeply it looks (Codex reads the repository either way). When a review's diff
outgrows the prompt budget, the panel offers one click to turn on agentic review, which
lets the reviewer read the changed files directly.

### Agentic review limits

A couple of caveats: each tool step is an extra model call, so agentic runs are slower
and pricier than a one-shot review; and small local models (some Ollama models) may not
support tool calling — the review fails with a clear message suggesting you turn agentic
off or pick another model. (Codex reviews read the repository whether or not agentic
review is on: the reviewed commit, checked out for them when your checkout is at
another commit or has a \`.codex\` folder. They can't attach the GitDesktop tools, so with
agentic review on they get the file-exploration framing without the PR tools.) A Codex
review uses your own Codex settings, not the project's: GitDesktop leaves the \`.codex\`
folder out of the copy Codex reads. An MCP server you want in reviews goes into your own
Codex settings, and a review can call only the tools that Codex runs without asking,
such as those the server marks as read-only. Agent sessions with Codex still use the
project's settings. On Windows, Codex can open files in a review only with a Windows
sandbox chosen in its own settings (\`sandbox\` under \`[windows]\` in its
\`config.toml\`). Without one, it works from the diff it was given.
An agentic **Antigravity** review gets no GitDesktop tools either: it runs from
an empty folder outside your repository and reads the repository's files by path, and
can read any other file your user account can read the same way, without editing files,
running commands or opening web pages; web search stays available to it. When an
agentic run finishes, the panel shows only its final review; the exploration narration
it streamed along the way is tucked under a collapsible **Thought process** disclosure
below the review (and saved with it in *Previous reviews*).

When an **Antigravity** review skipped a step or had one denied, the finished review
keeps the warning that says so above its text, in the panel and in *Previous reviews*.
A review an automation posts carries it as one line starting **Reviewer warnings:**;
posting a review from the panel leaves it out. An Antigravity review that isn't agentic
can't read your files, so a file read, listing or search blocked there adds no warning.

### How AI reviews are signed

Every AI-posted review is **clearly machine-authored**: a branded GitDesktop header and
footer on the comment, and on a **local PR** a "GitDesktop" bot author with a robot avatar.
On **GitLab**, add a project or group access token in **Settings → Accounts** (see
*Settings & updates*) and your AI reviews post as the real **GitLab project bot** rather
than your signed-in \`glab\` account.{{/ai}}`,
};
