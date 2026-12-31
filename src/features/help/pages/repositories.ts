import type { GuideSection } from "../content";

export const repositoriesPage: GuideSection = {
  id: "repositories",
  label: "Repositories",
  group: "start",
  body: `# Repositories

## Switching repos

The repository name in the header is a **switcher** ({{kbd:show-repositories}}). Click it
to see every repo you've opened, grouped by GitHub owner, with a Recent section and a
filter box — jump between repos without returning to the welcome screen. Each row shows
its **forge** as a leading logo (GitHub, GitLab, or Bitbucket; a cloud for a remote on an
unrecognized host, a folder for a local-only repo) and, once resolved, a trailing
**visibility** icon — a lock (private), buildings (internal), or globe (public) — plus a
**fork** glyph when the repo is a fork of another (hover it for the upstream repo).

If a repo's folder was moved or deleted, opening it offers to **Locate…** its new folder or
**Remove** it from the list. After you confirm the folder, the entry keeps its alias and
settings, and its local PRs, issues, and review history follow along to the new
location{{ai}}, as do its automations and MCP server settings{{/ai}}.

## Repository tabs

Keep the repositories you're working in as **tabs** in a strip above every screen, the
welcome screen included. The strip appears with your first tab and goes when you close the
last one. Click a tab to open its repository where you left it or, after a restart, on
the first of your three sidebar tabs (see *Finding your way around*); a click on the
tab you're on does nothing in the repository itself, and from **My work**, **Settings** or
another screen takes you back to it. Step through your tabs with {{kbd:next-repo-tab}}
and {{kbd:previous-repo-tab}}; they wrap around at the ends, and from a repository
without a tab they go to the first or the last tab. *Go to repository tab 1* to *9* are
in the command palette, ready for a key of your own.

### Add a tab

**Adding tabs.** **+** at the end of the strip opens your repository list, and the one you
pick opens in a new tab; one that already has a tab switches to it. A repository's
{{secondaryclick}} menu in the switcher or the welcome list has **Open in new tab**, and the
repository menu (**⋮**) has **Add to tabs**, which reads **Close tab** once the repository
has one; *Add repository to tabs* and *Close repository tab* are in the command palette too,
and so is *Open repository in new tab…* once you have a tab; it opens the same list as **+**.
While you have tabs, a repository you have open without one shows at the end of the strip,
in italics, with a **Keep** button that makes it a tab right where it is. Two tabs whose
repositories share a name each show part of their path beside it to tell them apart.

### Where a repository opens

**Opening from elsewhere.** Opening a repository while you're on a tab shows it in that tab,
in the same place on the strip, and {{kbd:go-back}} returns the tab to what it showed before. A
repository that already has a tab opens in that tab instead, and a linked worktree shares
its repository's tab, which marks the worktree. A **My work** row or a project board
card that opens in the app, a notification that opens a repository, and a task row in
the **Activity & notifications** bell have **Open in new tab** first on their
{{secondaryclick}} menu, and a middle-click does the same: the repository you're on is
kept as a tab and the item opens in its repository's tab, which is added if it has none.
An item in the repository you're on opens right there. A row that opens in your browser,
or needs a clone first, doesn't offer it. On a board's table or roadmap layout the menu
offers it, but a middle-click doesn't.

### What each tab remembers

**Where each tab was.** While the app stays open, each tab comes back to the sidebar tab,
item and trail you left it on, so {{kbd:go-back}} carries on from there; switching tabs adds
nothing to go back through. Each tab's lists keep their own filters as well: the **Open**,
**Merged** or **Closed** choice, searches, author and label picks, the **Actions** run
filters, the **Insights** period and how far the pull request, issue, discussion and
**Findings** lists have loaded stay with the tab you set them in. Every sidebar list also
comes back scrolled where you left it, after a trip to **Settings**, **My work**,
**Explore** or **Help** too. **History** and **Actions** come back only as far down as
the commits and runs they still have loaded. A pull request opened from elsewhere in
the app, such as a notification or **My work**, scrolls the list to it instead,
when the list shows it; an issue opened from **My work**, a board card, a link
or a Jira key does so in the issue list. An issue that opens after you create
it or promote a local issue, a local pull request that opens after you create
it, and the pull request a promote opens are scrolled to the same way. A commit
opened from **Blame** scrolls **History** to it the same way, when **History**
shows it. When {{kbd:go-back}} or {{kbd:go-forward}} takes the tab back to a
repository it showed before, that repository's list filters and scroll positions come back
too. A repository without a tab starts its lists at the top and on the default filters
each time it opens (**Open**, no searches or picks, archived local pull requests and
issues hidden), apart from the **Mine** rows and the **Needs review** grouping each
repository remembers (see *GitHub PRs*). Your tabs and their order are kept across
restarts, and after a restart each repository tab opens its repository on the first
of your three sidebar tabs (see *Finding your way around*), in the checkout it last
used, its lists back at the top and on those starting filters. The tab of a bare
repository, or of one with a separate Git folder, always opens the folder it's named
after. At launch nothing opens until you pick a tab.

### Watch your other tabs

**What a tab you aren't on shows.** A tab you aren't on keeps watching its repository, in
the checkout it would open in. A number shows how many files have changed there (staged,
unstaged, untracked or conflicted, each file once), checked every 30 seconds, and a dot
shows an unread notification for that repository or a task that finished there since you
last left the tab (or, for a tab you haven't been on yet, since it appeared). Opening the
tab clears the dot, and so does reading those notifications and, for each finished task,
showing its folder's **Tasks** tab or dismissing the task. Hover the number or the dot to
see what it stands for. Pull request and CI notifications for that repository keep
arriving, the same kinds as for the tab you're on, with its CI checked every 45 seconds.
The first eight tabs you aren't on are watched, in strip order; a tab past them shows no
marks and says it isn't watched. Folded tabs show the same marks in the **more** menu. A
tab whose folder has gone missing, past the first eight or not, shows no marks and says
only that its folder is missing.

### Close and reorder tabs

**Closing and arranging.** Close a tab with its close button, a middle-click, or
{{key:delete}} or {{key:backspace}} while it has focus; its {{secondaryclick}} menu
also has **Close tab**, **Close other tabs**, **Move left** and **Move right**, and for
the tab you're on the command palette has *Close other repository tabs*, *Move
repository tab left* and *Move repository tab right*. Closing a tab never closes the
repository, and a task running there keeps going. Close the one you're on while other tabs
remain and it stays at the end of the strip with **Keep**, so one click undoes it; close
your last tab and the strip goes away, with the repository still open. **Remove…** on a
repository's menu in the switcher or the welcome list closes its tab too when that row is
the folder the tab is named after: the repository's main folder or, for a bare
repository, one of its worktrees. Another worktree's row, or the **Remove** on a missing
folder's notice, leaves the tab. Drag a tab to reorder. When there are more
tabs than fit, the last ones fold into a **more** menu that counts them; the tab you're on,
the **Keep** slot and **+** always stay in view. A tab whose folder has gone missing shows
a warning, and stays until you close it.

### Use tabs from the keyboard

**From the keyboard.** The strip is a single {{key:tab}} stop: {{key:left}} / {{key:right}},
{{key:home}} and {{key:end}} move along it, {{key:enter}} or {{key:space}} opens the tab,
{{key:delete}} or {{key:backspace}} closes it, and {{key:shift+f10}} or the Menu key opens
its menu. When a tab starts showing another repository, a screen reader hears which.

## The repository menu

Click the **⋮** menu next to the repo name for repo-wide actions:

- **View on GitHub / GitLab / Bitbucket** ({{kbd:view-on-github}}), open a **terminal**
  at the repo root ({{kbd:open-in-terminal}}), **show in your file manager**
  ({{kbd:show-in-explorer}}), or **open in your editor** ({{kbd:open-in-editor}}).
- On the host: **Star** the repository, **create an issue**, or **Fork** it (on GitLab
  and Bitbucket, forking opens the web fork page). Bitbucket has no stars and its
  issue tracker is retired, so those two actions don't appear for Bitbucket repos.
  **Fork** is for repositories outside your own space. It doesn't come up on a
  **GitHub** repository you own personally, since the in-app fork always lands under
  your own account (organization repositories stay forkable), or on a **Bitbucket**
  repository in a workspace you belong to, which GitDesktop reads from your workspaces
  on the host. GitLab's fork page asks where the fork should go, so the item stays
  offered on any project, including your own.
- **Add to tabs** (or **Close tab**, when the repository has one; see *Repository tabs*),
  **Insights** (analytics), **manage files**, **submodules**, the **remote URL**,
  **branch rules**, **git hooks**, **notifications** for this repository,
  {{ai}}**automations**, {{/ai}}**repository settings**, an **alias**, copy the repo
  path, copy the branch name, copy the HEAD SHA, remove the **upstream remote** on a
  clone of a fork, and **Remove…** the repo from the list. Removing keeps the folder on
  disk unless you tick the option to also move it to the recycle bin (the trash on macOS
  and Linux); **Remove…** in the switcher, the welcome list or the tab strip's list asks
  the same way.

## Manage files

**Manage files…** (in the ⋮ menu, or *Manage repository files* in the command palette)
opens **Repository files**, which covers what Git tracks and ignores beyond your pending
changes. Filter either list, select files, then act on the selection; each action below
asks before it runs.{{ai}} With AI features on, a third tab, **AI excluded**, lists what
your AI ignore patterns hide (see *AI & automations*).{{/ai}}

- **Tracked** lists the files Git tracks. **Untrack** takes a file committed by mistake
  out of Git while it stays on disk, and adds an anchored rule to \`.gitignore\` so it
  isn't picked up again.
- **Ignored** lists ignored files with the rule responsible: the file and line the rule
  sits on, and its pattern; a folder Git ignores whole shows as one row. **Force-add**
  starts tracking the selection despite the rule (a folder brings in its ignored
  contents, which the confirm doesn't list one by one; on Windows, files with reserved
  device names such as \`nul\` aren't added). **Remove rules** deletes the rules behind
  the selection from the file each sits in (a \`.gitignore\`, \`.git/info/exclude\`, or
  your global Git excludes file, which other repositories can share); the files they
  matched are un-ignored unless another rule still covers them.

## Submodules

**Submodules…** (in the ⋮ menu, or the command palette) manages the repositories this one
references. Each row shows the submodule's folder, the commit it's checked out at,
and a status badge — **Up to date**, **Not initialized**, **Modified**, **Conflict**, or
**Unreadable**. A submodule marked **Conflict** resolves in the conflict editor: select its
row in **Changes** and pick the commit to keep (see *Resolving conflicts* below).
A submodule marked **Unreadable** is one git can't open, usually because its repository
data under \`.git/modules\` is gone; its row says what git reported, and **Remove…** still
works on it.
Arrow keys move between rows and Enter runs the row's button, which reads **Initialize**
for a submodule that has never been checked out and **Update** for the rest.

### Submodules in Changes

A submodule with changes appears in **Changes** tagged **Submodule**, with what changed
where line counts sit on other rows: *commit changed*, *modified files*, *untracked files*.
Selecting it lists the commits the submodule moved across (from the commit your repo
records to the checked-out one, or to the staged one on the staged row); its unstaged row
also lists the uncommitted files inside, read-only. Staging the row records the commit the
submodule points at; a stash can't save a submodule's commit or the files inside it, so its
row stays out of **Stash change** and you stash from inside it. **Open submodule** (or a
double-click on the row) opens it as its own repository, where you stage, commit and stash
what's inside.

### Update a submodule

- **Update** follows the submodule's \`update\` setting from your Git config, or from
  \`.gitmodules\` when your config has none. By default that checks out the commit your
  repo records; with \`rebase\` your local commits in the submodule are replayed on top of
  it; with \`merge\` it is merged into the submodule's current branch; with \`none\` the
  submodule is left alone. It initializes the submodule and any nested submodules on the
  way, and **Update all** in the footer does the whole set.
- **Update to latest** (on a row's ⋮, or **Update all to latest** in the footer's ⋮)
  updates a submodule from the tip of the branch it tracks instead: the branch recorded
  in \`.gitmodules\`, or the remote's default branch when none is recorded. By default it
  checks that tip out; with \`rebase\` your local commits are replayed on top of it; with
  \`merge\` it is merged into the submodule's current branch; with \`none\` the submodule
  is left alone. Nested submodules follow to the commits the moved submodule records, not
  their own tips. That changes the commit your repo points at, so it arrives as a change
  to review and stage in **Changes**.

### Choose a submodule's commit

- **Choose commit…** (on a row's ⋮) lists the history of a branch or tag inside the
  submodule; search the commit messages, or paste a commit id to reach any other commit.
  Typing while the branch and tag picker is closed opens it and searches.
  Arrow keys move through the commits, and {{key:enter}} on one, or **Check out and
  stage**, checks it out in the submodule and stages the new pointer together. Before you
  apply, it checks whether the commit would overwrite local changes or files in its way,
  leave commits behind, isn't fetched yet, or isn't on a remote, and the checkout itself
  never overwrites local changes or files in its way. **Fetch** reaches the network,
  as does **Fetch full history** on a shallow submodule; in a partial clone, checking out
  a commit can download its files.
  *Choose submodule commit* is a command palette entry that opens straight onto the
  picker when the repository has one initialized submodule.

### Add, edit or open a submodule

- **Add submodule…** clones another repository into a folder of this one. Give it a URL;
  the folder defaults to the URL's last segment and the branch to the remote's default.
  *Add submodule* is a command palette entry of its own, and opens straight onto the form.
- **Edit URL…** repoints a submodule at a different remote. **Set branch…** picks which
  branch *Update to latest* follows.
- **Open as repository** makes a submodule the active repository, with its own history,
  branches, and remote. The submodule has to be initialized first.

### Remove a submodule

- **Remove…** deletes a submodule from the working tree and \`.gitmodules\`. Its cached
  repository data under \`.git/modules\` is kept so the submodule can be restored — tick
  **Also delete cached repository data** in the confirmation to erase that too. Remove
  erases only data it can confirm belongs to that submodule. For a submodule whose
  folder is a linked Git worktree, Git removes just that worktree and the shared
  repository stays. A repository that another worktree is registered to is kept as well.
  When data stays, the message says where it is or why it was kept (a locked worktree,
  for example); when Remove can't tell whether any is left, it says so. A submodule that
  keeps its repository inside its own folder has that repository moved into
  \`.git/modules\` first. When Remove can't move it, it says why, and it deletes that
  repository only after you confirm. A submodule with local changes, or one at a
  different commit than this repository records, asks a second time before that state is
  discarded, and so does one git can't read, since its local changes can't be checked.
  While a worktree is inside the submodule's folder, which is where the submodule's own
  new ones go by default, Remove stops and names the worktree to remove first. For a
  submodule whose folder is a linked Git worktree, or whose own repository is deleted with
  it, a worktree of a submodule nested in it can stop Remove too, wherever it is.

### Commit and clone submodules

Updating fetches over the network; adding, removing, editing, and choosing a commit stage
their change for you to commit. When you clone a repository, the **Clone submodules** checkbox initializes
every submodule, including nested ones, in the same pass.

## Aliases

An **alias** gives a repo a friendly name shown in the lists, header, and window title —
handy when several repos share a name. For repository statistics and analytics (commits,
contributors, language makeup, activity, traffic), open **Insights** from the menu or the
**Insights** tab.

The app remembers each window's **position and size** across launches, including which
monitor it was on, and reopens it maximized if that is how you left it. If that monitor
is no longer connected, the window opens on a display that is. Your layout is saved as
you arrange the window, so an unexpected shutdown doesn't lose it. The window goes down
to a narrow, split-screen width (the floor grows with your interface zoom), so
GitDesktop can sit beside your editor on half a screen. See **Settings → About** for the
current coordinates.`,
};
