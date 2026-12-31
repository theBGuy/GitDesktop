import type { GuideSection } from "../content";

export const issuesPage: GuideSection = {
  id: "issues",
  label: "Issues",
  group: "hosting",
  body: `# Issues

The **Issues** tab ({{kbd:tab-issues}}, in the More ▾ menu by default) manages GitHub
issues, GitLab issues, and private local issues. (The **GitLab issues** section below
covers exactly which GitLab actions are available.)

## GitHub issues

Browse, filter, and open issues in a full view: body, comments, labels, assignees,
milestone, and reactions. An **All | Mine** switch in the toolbar scopes the list to the
issues **assigned to you** (**All** clears the funnel along with it), and the **funnel**
at the right end of the row above is the same popup as the PR list: an **Assigned to
me** row over searchable author and label rows. On **GitHub** and **GitLab** those axes
are applied on the server, across the whole repository you're currently viewing — see
*Pull requests* for how they combine. Both scopes are in the command palette as **Show
all issues** and **Filter issues: assigned to me**. **Refresh issues**, beside the
search box, re-reads the list you're looking at along with your local issues and a
linked Jira project's list; it spins while the forge or Jira read is in flight.
*Refresh issues* in the command palette does the same (palette-only by default — bind a
key in **Settings → Keyboard**). An issue opened from outside the list (from **My work**,
a board card, a \`#\` reference, another issue's links, or a Jira key of the linked
project) switches the list to the **Open** or **Closed** tab that lists it and scrolls
to its row when the list shows it. An issue that opens after you create it, or after you
promote a local issue, does the same.
{{kbd:go-back}}, {{kbd:go-forward}} and coming back to a repository tab leave the list on
the tab it had. **Create** an issue, comment with the Markdown editor, edit,
add labels (the same **Labels** picker as pull requests, which can also create a label),
**close / reopen** (closing asks first; either way your drafted comment posts
alongside), and from the issue's **More actions** menu **lock** it, **pin** it (GitHub
only, up to three per repository; a pinned issue carries a **pinned** badge,
and **Unpin issue** takes it off), **duplicate** it (the **Create issue** dialog opens
with its title, description and labels filled in), **transfer** it to another repo
(**Move issue…** on GitLab), or **delete** it for good after a confirm. The comment box
sits at the bottom of the issue, past the side rail, and the command palette's **Focus
the comment box** jumps straight to it — no default shortcut, so give it one in
**Settings → Keyboard**. It folds to a one-line strip and completes **@** mentions and
**#** references the same way it does on the Pull Requests tab. On a GitHub or GitLab
issue it also takes pasted or attached images, just as a pull request's comment box
does, and so do the description fields of the **Create issue** and **Edit** dialogs. In
those dialogs, and in the local issue create and **Edit** dialogs and the Jira issue
create dialog, **Expand editor** or {{kbd:toggle-editor-expand}} grows the dialog to
nearly the window's full height, with the description taking its spare height. The
create dialogs for an issue, local issue and Jira issue, and the **Edit** dialog of an
issue or local issue, ask before discarding text you've typed, whether you press
{{key:escape}}, click outside, or use the close button or **Cancel** (*Pull requests*
covers what counts). On a long thread (local and Jira issues included), the arrow
buttons by the scrollbar jump to its top or bottom, and the command palette's **Jump to
the top of the thread** and **Jump to the bottom of the thread** do the same.

### The activity feed

Comments share the issue with a **date-sorted activity feed**: timeline events interleave
with the conversation oldest-to-newest, each a calm one-line entry carrying the actor's
avatar and a relative timestamp. Labels added and removed, assignment, milestones,
title renames, **mentioned this in** cross-references, linked pull requests,
marked-as-duplicate, pin, lock, transfer, and close (with GitHub's close reason) or
reopen all land there. A cross-reference, link, or duplicate row pointing inside this
repository jumps to the pull request or issue it names. One pointing at another GitHub
repository, and every one under the **Upstream** lens, opens on GitHub in your browser.
**GitLab** issues get the same feed for labels, state changes, milestones, assignment,
locks, duplicates, and same-project mentions. If the issue's reactions can't be loaded,
a line beside the description's reaction button says so and offers **Retry**.

### Related issues and pull requests

In the sections below, a parent, sub-issue, dependency, or linked pull request from
another repository shows that repository's name and opens on GitHub in your browser. A
linked branch from another repository shows that repository's name too.

- **Sub-issues** — break an issue into a parent/child checklist with completion tracking.
- **Dependencies** — link issues as blocked-by / blocking.
- **Development** — see linked PRs and branches, and **create a branch** wired to the
  issue.

### Projects and their fields

- **Projects** — chips in the side rail show which **GitHub Projects** the issue belongs to,
  and a picker links or unlinks it across the repository's projects and the owner's; your
  changes apply when the picker closes. The **Create issue** dialog carries a **Projects**
  band under its description (**Add to project** picks a board, each one becomes a chip
  the arrows walk and **Delete** removes), so an issue can land on its boards as it's
  created; if the issue opens but a board refuses it, the dialog closes and says which
  part didn't happen. Below the chips, one line per board reads out where
  the issue stands: **Status**, **Priority**, **Iteration** (with the dates it covers), plus
  date, text, number, and multi-select fields, and the board's own reading of its assignees,
  labels, milestone, repository, reviewers, and linked pull requests (a **+N** ends a list
  GitHub sent only part of), each named beside its value. A board is named
  on its own line once the issue sits on more than one. The **Project fields** row itself is
  the trigger: it opens one popup holding every field you can set on every board the issue is
  on, filled in or not, and any field that already holds a value carries a **Clear** to empty
  it again. Like the pickers above it, the popup drafts your edits and writes them when it
  closes — one write per board. An organization's issue fields are among them: they live on
  the issue itself, so a board that shows one is showing the issue's value, and when two
  boards carry the same field its rows share one edit. On a pull request those rows hold,
  since issue fields belong to issues, and they also hold when the issue's organization
  doesn't let you set its fields. The command palette opens either popup without the mouse:
  **Edit projects…** and **Edit project fields…**, on an issue or a pull request alike
  (palette-only by default — bind a key in Settings if you want one). GitHub hands back
  only so much at a time, and a muted note says when a list is partial rather than letting
  it read as complete: *Some projects aren't shown* under the picker's rows means the
  boards on offer are cut short, while *Some of this item's projects aren't shown* means
  the item sits on more boards than came back: some of its chips and field lines are
  missing, and a board it's already on can even show unchecked in the picker. GitHub
  only, and changing a board's fields needs the \`project\`
  scope: with just \`read:project\` the boards still show but every row is locked, and with
  neither the picker says so and helps you get it — when your sign-in's scopes are readable,
  that's a one-click **Reconnect GitHub…** plus a copyable \`gh auth refresh\` command
  already pointed at your host.

### Access you need

As on the Pull Requests tab, these follow your access on the repository: an action you
don't have the access for — a lighter tier for labels, assignees, milestones, and
closing or reopening, push access for pinning, transferring or creating a branch —
stays visible but disabled and says what it needs. Creating a label follows the same rule
as on the Pull Requests tab.

## Fork · Upstream lens

When the repo is a **GitHub fork** (an \`upstream\` remote alongside your \`origin\`), the
same **Fork | Upstream** switch as the Pull Requests tab appears in the toolbar —
**remembered per repository**, defaulting to **Fork**, and also reachable as the
**Switch to fork view** ({{kbd:repo-lens-origin}}) and **Switch to upstream view**
({{kbd:repo-lens-upstream}}) palette commands. It scopes **only the GitHub (remote)
section** — your local to-dos and any linked Jira issues are unaffected. Under **Upstream**
the list, and every issue you open, read and write the **parent** repository. Because a
fresh GitHub fork starts with **issues turned off**, browsing your fork may show an
*issues are disabled* notice — from there a one-click **Switch to upstream** jumps you to
the parent's issues rather than a dead end. **Creating** an issue while the **Upstream**
lens is active opens it **on the parent repository, not your fork** — the create dialog
retitles to *New issue in \\<parent\\>*, says so in its description, and its submit button
reads **Create in \\<parent\\>**.

## GitLab issues

Point the app at a **GitLab** repo and the same tab lists its **issues** (open and closed)
next to any local issues; **Load 100 more** keeps adding issues up to 500, where the
list says so and points to **Filters** for older issues. Open one to
read the description and comments — and the GitLab issue **writes**: **comment** on the issue (and **edit** or **delete** your own comments),
**close / reopen** it (closing asks first; either way your drafted comment posts
alongside), **edit** its title and
description, **react** with emoji on the description and comments (GitLab's award emoji),
and set its **assignees**, **labels** (label creation included), and **milestone** right
in the side rail. The rail also carries GitLab-unique fields: a **due date** (type a
date and press Enter, or pick from the calendar; **Clear** removes it, and an open issue
past its date reads "Past due"), a **confidential** toggle (hides the issue from
non-members), **time tracking** (type an **estimate** like \`3h\`, log **spent** time
like \`45m\` or subtract with \`-15m\`, with a progress bar and an "over" note when
spent exceeds the estimate), and **related issues** (link other issues in this project,
with an inline picker; open one from the rail or unlink it). A related issue from another
project shows that project's name and opens on GitLab in your browser. The **More actions** menu works too: **lock / unlock** the conversation (GitLab
locks without a reason, so there's no reason submenu), **duplicate** the issue, **move**
it to another project you have access to (the original closes with a "moved" marker),
and **delete** it (Owner-only). **Creating issues** works too — the New menu (or
{{kbd:create-issue}} from the
palette) opens the same dialog GitHub uses, with labels (the picker can create one),
assignees, and a milestone (the org issue type is the one GitHub-only picker). The
repository menu works too: **View on GitLab**, **star / unstar**, and a **Fork on
GitLab** link, **Repository settings** (see that section — the dialog manages GitLab
projects too), and you can **publish** a local repository straight to GitLab (it creates
the project, adds it as \`origin\`, and pushes).

## Jira issues

Link a **Jira Cloud** project to any repository and the Issues tab gains a
**Jira · PROJECTKEY** section. Link one from the repo **⋯** menu's **Link Jira project…**
(pick your Jira site and a project), then browse the project's issues alongside any local
ones. The open / closed / all filter maps to Jira's status **categories** — "To Do" and
"In Progress" issues count as open, and anything in the **Done** category counts as closed
— while each row still shows its real status name (e.g. *Selected for Development*,
*In Review*, *Done*). Open an issue to read its **status**, **type**, **priority**,
**assignee**, and **labels**, plus the Markdown **description** and **comments** — the
command palette's **Focus the comment box** jumps to the composer here too. Every
issue links out with **View in Jira**.

An issue you're reading stays on screen if a background refresh fails, with a line at the
top saying it couldn't refresh and a **Retry**; while you're offline, the line says so
instead. One that fails to load says why and offers **Retry**, and while you're offline,
one that hasn't loaded yet says it will load once you're back online.

When the project uses them, issues also show their **agile fields** — **story points** (both
on the list rows and in the detail), **sprint**, a clickable **epic / parent** (open it to
jump to that issue), **components**, and **fix versions**. These are resolved automatically
per Jira site, so there's nothing to configure; all of these agile fields are read-only
here (edit them in Jira).

**Time tracking** appears when the linked project has it enabled (on projects without it,
the section simply doesn't show). You'll see the **original estimate**, **remaining**, and
**time spent** — Jira's own values — with a progress bar. **Log work** using Jira's duration
grammar (\`2d 4h 30m\` — weeks, days, hours, and minutes) with an optional note, and Jira
decrements the remaining estimate for you; you can also **set or clear the original and
remaining estimates** directly. The most recent **worklog entries** are listed (Jira returns
the first 20), you can **edit or delete your own** entries — or anyone's, if you hold Jira's
project-admin worklog permissions — and the full history is a **View all in Jira** link away.
As with every other action here, these are gated on your Jira permissions — logging work,
editing estimates, and worklog edits each need the matching permission, so a control appears
only when your role allows it.

You can work an issue without leaving the tab. **Create** one ({{kbd:create-jira-issue}}
from the palette) with a summary, Markdown description, and an **issue-type** picker;
**comment** in Markdown; **close or reopen** it by following the project's own workflow —
the confirmation names the real resulting status, not a generic "closed" — or move it to
any workflow status from the **status menu** on the chip, which lists the transitions your
role allows by their target status name; **assign or unassign** it by searching your
project's users; set or clear its **due date**, change its **priority**, and edit its
**labels**; and **edit or delete your own comments** (or anyone's, with Jira's project-admin
comment permissions). Each action is gated on your Jira permissions, so anything your token
and role can't do simply doesn't appear — a control shows up only when your permissions allow
it.

**Referenced issues follow your work.** When a **branch name**, a commit's message (in the
commit detail view), or a pull request's title or description mentions one of the linked
project's issue keys (e.g. \`PROJ-123\`), GitDesktop shows a compact **referenced Jira
issues** row there. Click a key to jump to that issue in the **Jira** section of the Issues
tab. The issue list switches to the **Open** or **Closed** tab that lists it and scrolls
to its row when the list shows it.
Only the **linked project's** key is matched — no other project and no generic key
pattern.

You can also **promote a local issue to Jira.** When a repo is linked, the local issue's
**publish** action offers Jira as a destination (alongside GitHub or GitLab when both are
available); its comments carry over to the new Jira issue, and the local issue closes with a
back-link to it.

To connect, add an **Atlassian API token** (your Atlassian account email plus the
token, validated against the site before it's saved and stored in your OS keychain); if
you've already connected Bitbucket (see *Bitbucket repositories*), you can **reuse that
credential** with one button instead of re-entering it.

## Local issues

A **local issue** is a private, offline to-do tracked in the app — create, edit, label,
and close or reopen it with no remote, your drafted comment posted alongside. When it's
ready to share, **promote** it to a GitHub or GitLab issue — or, when the repo has a
**linked Jira project**, to a Jira issue — in one click. On a GitHub or GitLab repo its
description and comments complete **@** mentions and **#** references (**!** merge
requests too on GitLab), and render them as links, the same way the hosted issues do.
{{ai}}
## Hand off to an agent

On an issue's page, **Plan** and **Solve with agent** open the box for a new agent session
with the issue in it, set to plan or to edit. Read it over and press **Start** (see *Agent
sessions*).{{/ai}}`,
};
