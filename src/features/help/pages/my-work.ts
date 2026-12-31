import type { GuideSection } from "../content";

export const myWorkPage: GuideSection = {
  id: "my-work",
  label: "My work",
  group: "start",
  body: `# My work

**My work** is a cross-repo inbox: your open pull requests, merge requests, and
issues from GitHub, GitLab, and Bitbucket, newest first, without opening a repository
to go looking. Open it with {{kbd:open-my-work}}, from the **My work** button on the
welcome screen, or from the command palette (*My work*).
**Back** in the header, or Esc, closes the inbox and returns you to the screen
underneath.

On **GitHub** it gathers anything you **authored**, are **assigned** to, were
**mentioned** in, or **commented on**, together with anything **awaiting your
review**, and open pull requests you've already **reviewed**, across every
repository your account can see, so items from repos you've
never cloned sit alongside the ones you have. **GitLab** contributes the merge
requests you authored, are assigned to, or are asked to review, plus the issues
you authored or are assigned to, from every host you're signed in to, and
**Bitbucket** the pull requests from the Bitbucket repositories in your recents
(Bitbucket has no account-wide search, so the inbox asks the checkouts it knows).

Only a forge you're signed in to is asked, and each one answers on its own: the first
paint waits a moment for a slower forge, and a forge you haven't connected is simply
absent. One that still lags, or couldn't be reached, gets a muted line under the
rows — what's already there stays put while it catches up.

Your review state follows the rows. GitHub's **To review** badges come with them;
its **Reviewed** badges, the pull requests you've only reviewed, and GitLab's review
states arrive a moment later, so a few rows can join the list then. While GitDesktop
checks your review state, a line under the rows can say *Checking your review state
on GitHub…* (or name the forge being checked); offline, it says your review state
will load once you're back online. Until a refresh's own check lands, rows still
waiting on it keep the badges the list last showed, and the rows the last check
added stay unless the refreshed list leaves them out; a row the refreshed list
badges itself shows that badge at once. With **To review** or **Reviewed** picked,
while the check runs and a pull request still waiting for its first review state
could get the badge you picked and passes your other filters, the list waits for
the check before it says nothing matches. While GitHub's first check runs, it also
waits if that check could add a pull request with the badge you picked, unless
you've filtered GitHub out.

## Reading the list

Each row is a single line: a pull-request or issue glyph, the item's number, its
title, then the forge's mark beside the repository it lives in, and when it last
changed. That mark is monochrome, drawn in the same ink as the rest of the row.
A draft pull or merge request carries a Draft badge after its title. A pull or
merge request that is waiting on your review carries a **To review** badge, and one
you've already reviewed a **Reviewed** badge with a check mark. A request you have
no review role on carries neither, and neither does one whose forge couldn't report
the state, or whose state hasn't arrived yet. The
number beside the title in the header is how many items came back, and each tab
carries its own count.

Rows are ordered by **most recently updated**, merged across the forges that answered.
Each forge fetches a single page of results, so a big inbox won't arrive whole. When
items may be missing (a page filled up, or part of a fetch didn't arrive or couldn't
be read) and rows are listed, a note says so at the bottom: *This list may be missing
items. Filter to narrow what's loaded.* You'll see it under the rows, and under a
filter that matches nothing as well, since that is when a missing item matters most.
When nothing loaded at all, the inbox says instead that not everything came back
and there may be work it can't show.

## Narrowing and opening

Three tabs pick the slice: **All**, **Pull requests**, and **Issues**. The **filter
box** beside them matches on **title**, **repository**, or **number** (\`#123\`,
\`!123\` for a GitLab merge request, or just the digits) as you type, filtering
what's already loaded rather than searching again.

### Filter by forge or review

Under the tabs, a second row appears when there is more to narrow by. With rows from
more than one forge or host it shows a **chip for each**, with its count: press one
or several to keep only those, and release them all to see every forge again. A forge
with two or more hosts gets one chip per host, labelled with the host. On that
row, the **Review** switch picks **Any**, **To review**, or **Reviewed** for pull
and merge requests. **To review** and **Reviewed** follow each forge's own review
record: on Bitbucket a reviewer who only commented stays under **To review**, and
GitLab counts a review you started but haven't submitted as **To review**. A review
pick shows pull and merge requests only, so on **All**
it leaves the issues out; on **Issues** the switch is held and your pick waits, since
issues have no review state. Each number counts under the other picks: a tab's number
counts the rows from the forges you pressed (and, except on **Issues**, in the review
state you picked), a chip's the
rows of the current tab and review pick, and the switch's the requests of the current
tab and forges. Text typed in the filter box narrows the list without changing any
of these numbers.

When a forge couldn't say whether a request belongs under the review pick you made,
the request is left out of that pick and still shows under **Any**; while the pick is
active, a line under the list says how many were left out.
When the filters leave nothing, the list names them and offers **Clear filters**. The
review picks and *Clear My work filters* are in the command palette too, and every
pick resets when you reopen My work.

### Move and open by keyboard

The keyboard flow lives in that box: **↑ / ↓** move the highlight through the visible
rows and **Enter** opens the highlighted one, so you can type, arrow, and open without
leaving it. Clicking a row does the same thing. {{key:tab}} moves on from the box to the
chips and the switch, where {{key:left}} / {{key:right}} move and {{key:space}} presses.

### Where a row opens

Where a row opens depends on whether GitDesktop recognizes its repository as one of
yours. An item from a repository you've added usually opens **in the app**: GitDesktop
switches to that repository and lands on the pull request or issue. A pull request from
a repository you haven't added offers to **clone** it: the row opens **Clone to review**,
where you pick a folder, and once the clone finishes GitDesktop opens the repository on
that pull request. You can close the dialog while it clones; a notice offers to open the
pull request when it's done. A fresh clone that can't be confirmed as the pull request's
repository opens the pull request in your browser instead. An issue from such a
repository opens **on its own host in your browser**. The match reads each repo's resolved owner,
host, and the name its remote spells, so a clone sitting in a folder you renamed still
counts as yours once GitDesktop has looked at it; one you added moments ago, before any
of that is resolved, can still go to the browser, or, for a pull request, offer a clone
instead. A clone of your **fork** counts for
items on the repository it was forked from, as long as the clone has an \`upstream\`
remote pointing there: the item opens under the **Upstream** view. A fork clone that
can't open the item (no \`upstream\` remote, one pointing somewhere else, or a forge
other than GitHub) opens it in your browser, and the row's ↗ says which (for a missing
or mismatched remote, once GitDesktop has read it). GitDesktop re-checks a GitHub fork
clone's \`upstream\` remote as you open the item.
The **↗** on a row marks the ones
GitDesktop already knows open in the browser, and a row that offers a clone carries a
download mark instead; a row without the **↗** can still land there
when its checkout can't be confirmed at open time, or not within a moment (a folder on a
drive that doesn't answer, say). Browsing the inbox changes nothing: it finds the item
and hands you to the place where you can act on it. **Clone to review** is the one
exception, since it writes the clone into the folder you pick and adds it to your recent
repositories.

### Pull requests in a worktree

A pull request usually lands where its branch already is. When one of the repository's
worktrees has that pull request's head branch checked out, GitDesktop opens it there
rather than in the main workspace, so you arrive in the checkout the work lives in.
Confirming the branch really belongs to that pull request takes a quick background
check, and whatever it can't confirm opens the main workspace instead: a pull
request whose branch lives in a repository other than the clone you open it in, a
branch that isn't checked out anywhere, a slow network. A row
shows a small spinner while GitDesktop works out where to open it, and a screen reader
hears that it's opening. Issues skip the branch check and open in the main workspace.

### Row menu and shortcuts

{{Secondaryclick}} a row for **Open on GitHub / GitLab / Bitbucket** (whichever host
the item lives on) and **Copy link**. A row that opens in the app starts the menu with
**Open in new tab**, which keeps the repository you're on as a tab and opens the item in
its repository's tab, adding that tab if it has none (a middle-click on the row does the
same); on a pull request from a repository you've added, **Open in main workspace** comes
next and skips the worktree for that one open. The menu opens from the keyboard too, with
{{key:shift+f10}} or the Menu key on the highlighted row. {{key:shift+enter}} opens the
main workspace directly, {{key:shift}}-click from the pointer.

## Keeping it current

**Refresh** in the header re-runs every connected forge and spins while the fetches
are in flight. It re-checks which forges are connected too, so one you signed in to
while the inbox was open joins the list on the next refresh.

Each forge rides its own connection: GitHub the GitHub CLI (\`gh\`), GitLab the GitLab
CLI (\`glab\`), and Bitbucket the Atlassian API token you saved. Set them up in
**Settings → Accounts**, and see *Getting started* for the sign-in options. With none
of them connected the screen says so and points you at the sign-in. When every
connected forge fails with nothing to show, the screen reports it with a
**Retry**, naming each forge that failed when more than one did, and **Details**
opens the full error text. If your only connected forge failed for a missing
CLI or token, the screen points you at that setup instead of the error behind it.`,
};
