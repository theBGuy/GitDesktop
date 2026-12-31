/**
 * A section of the in-app user guide, rendered as Markdown in the Help screen.
 *
 * Keyboard shortcuts in `body` are written as tokens, NOT literal keys, so the
 * guide always shows the right key for the platform (⌘ on macOS) and reflects
 * the user's rebindings:
 *   - \`{{kbd:action-id}}\` — a rebindable action from the hotkey registry; resolves
 *     to its current effective binding (or "unbound" if the user cleared it, or if
 *     another action's override holds its default).
 *   - \`{{key:mod+b}}\` — a fixed, non-rebindable combo (e.g. the Markdown editor's
 *     formatting keys); resolves to the platform-formatted form only.
 *
 * AI content is gated by the "Hide AI features" setting:
 *   - A whole section with \`ai: true\` is dropped from the guide when AI is hidden.
 *   - An inline passage wrapped in \`{{ai}}…{{/ai}}\` is stripped when AI is hidden
 *     (and the markers alone are stripped when AI is on).
 * HelpScreen drops the hidden sections; resolve-body.ts does the rest, for the page
 * and for the search.
 */
export interface GuideSection {
  id: string;
  /** Left-nav label. */
  label: string;
  /** The page list's group; the order inside a group is guide-groups.ts. */
  group: "start" | "git" | "hosting" | "ai" | "app";
  /** AI-only section: hidden when "Hide AI features" is on. */
  ai?: boolean;
  /** Markdown body (with {{kbd:…}} / {{key:…}} / {{ai}}…{{/ai}} tokens). */
  body: string;
}

export const GUIDE_SECTIONS: GuideSection[] = [
  {
    id: "getting-started",
    label: "Getting started",
    group: "start",
    body: `# Welcome to GitDesktop

GitDesktop is a desktop Git client{{ai}} with AI built in{{/ai}}: GitHub Desktop-style
fundamentals — status, staging, branches, history, diffs, sync — plus the full
pull-request lifecycle, GitHub Actions, issues, discussions, releases, repository
insights{{ai}}, and sessions with a coding agent{{/ai}}, all in one app.

A few things to know up front:

- **Git is required.** GitDesktop drives your system \`git\`, so anything it does is
  standard Git you could do on the command line.
- **GitHub features use the GitHub CLI (\`gh\`).** Pull requests, issues, discussions,
  Actions, and repository settings appear once \`gh\` is installed and you've signed in —
  from inside the app (**Settings → Accounts**, or the **Sign in** button right on the
  Pull Requests / Issues tabs), or from a terminal with \`gh auth login\`. There's no
  separate GitDesktop sign-in, and the app never stores your GitHub tokens. Plain Git
  (clone/fetch/pull/push) works against any remote without GitHub.
- **GitHub Enterprise works too.** GitDesktop follows \`gh\`, which detects each repo's
  host from its remote — so sign in to your Enterprise server with
  \`gh auth login --hostname your.github.example\` and its repos get the same PR, issue,
  and Actions features. **Settings → Accounts** lists every signed-in host and lets you
  switch the active account per host.
- **Bitbucket Cloud.** Connect in **Settings → Accounts** with an **Atlassian
  API token** (created at id.atlassian.com, used with your Atlassian account email) —
  the token is stored in your OS keychain. Then browse & clone your repositories, and
  read and act on pull requests and Pipelines. (See **Bitbucket repositories** below.)
- **Make it yours.** Pick a theme (**System**, **Light**, **Dark**, or a softer
  **Slate** that's easier on the eyes) in **Settings → Appearance**, or cycle
  themes from the command palette ({{kbd:command-palette}}). Choose which three tabs
  lead the repository sidebar, and in what order, under **Sidebar tabs**, and whether
  its tabs sit in a row on top or in a bar down the side.
{{ai}}- **AI is optional.** Commit messages, PR descriptions, reviews and CI debugging can
  use Anthropic, OpenAI, Google AI Studio, OpenRouter, Ollama (local or cloud), an
  OpenAI-compatible endpoint, or the Claude Code / Codex / GitHub Copilot / opencode /
  Google Antigravity CLIs (Antigravity on Windows). Agent sessions need one of those
  CLIs. You can hide every AI feature in **Settings → General**.
{{/ai}}
## Open your first repository

Use the welcome screen's buttons, the repo switcher in the header, or the command
palette. Once GitDesktop has found Git, these actions and their shortcuts work
wherever you are in the app, except while a dialog is open:

- **Open repository** ({{kbd:add-local-repository}}) — point at a folder. If it isn't
  a Git repository yet, GitDesktop offers to make it one (see *Make a folder a
  repository* below).
- **Clone repository** ({{kbd:clone-repository}}) — clone from a URL or a GitHub
  \`owner/name\`, or browse and clone your **GitHub**, **GitLab**, or **Bitbucket**
  repos from their tabs.
- **Create repository** ({{kbd:new-repository}}) — start a new repo with an optional
  README, \`.gitignore\`, and license. If Git has no name and email for the first
  commit, the dialog asks for them. They're saved for all your repositories, or for the
  new one alone when your Git settings pick a name by folder.

On macOS, the menu bar mirrors these: **File → New / Open / Clone Repository…** plus
an **Open Recent** list of your last ten repos, with **Settings…** in the **GitDesktop**
menu. Once GitDesktop has found Git, menu items work from any screen except while a
dialog is open.

### Start from a terminal

You can also start from a terminal. Press **Add to PATH** beside **Terminal command** in
**Settings → Terminal** (no admin rights needed), open a new terminal, and run:

- \`gitdesktop open\` — open the repository in the current folder. Add a folder, as in
  \`gitdesktop open ../website\`, to open another one; \`gitdesktop ../website\` is the
  short form.
- \`gitdesktop clone <address>\` — open the Clone dialog with that address, or a GitHub
  \`owner/name\`, filled in and the terminal's folder as the destination. Nothing is
  cloned until you press **Clone**.
- \`gitdesktop\` — start GitDesktop, or bring it to the front.

On macOS and Linux the command goes in \`~/.local/bin\`. If that folder isn't on your
PATH, the setting says so: add \`export PATH="$HOME/.local/bin:$PATH"\` to your shell
profile (\`~/.zshrc\` on a Mac), then open a new terminal.

If GitDesktop is already running, its window takes the request. If a dialog is open
there, a message asks you to close it and run the command again. If you also click a
notification that takes you to a repository around the same time, whichever you did last
decides what opens. If the notification's repository can't be opened, a command, a link
or a folder menu's choice from the last 15 seconds that was still waiting goes ahead,
unless you've gone somewhere else in the app since. The Linux .deb and .rpm packages
already include the command. *Set up the terminal command* in the command palette goes
straight to the setting.

Your file manager can open a folder here too, with **Open in GitDesktop** in its
{{secondaryclick}} menu:

- **Windows** — right-click a folder or drive in File Explorer, or the empty space
  inside one. On Windows 11, the entry is under **Show more options**.
- **macOS** — {{secondaryclick}} a folder in Finder. The entry comes with the app. To
  hide it, open System Settings and go to **Keyboard**, **Keyboard Shortcuts…**,
  **Services**, **Files and Folders**.
- **Linux** — right-click a folder in Dolphin, or the empty space inside one. In Thunar,
  right-click a folder and look under **Send To**.

On Windows and Linux, turn it on first: press **Turn on** beside **"Open in GitDesktop"
in folder menus** in **Settings → General** (no admin rights needed). On Windows, the
last page of the .exe installer has a box for it as well, **Add "Open in GitDesktop" to
folder menus**. *Set up "Open in GitDesktop" in folder menus* in the command palette goes
straight to the setting.

Choose one folder at a time: with several selected, the entry is hidden, or a message
asks you to choose one. If a dialog is open in GitDesktop, a message asks you to close it
and choose the entry again. **Turn off** takes the entry out. On Linux, press it before
you uninstall GitDesktop, or Dolphin may keep an entry that no longer works; on Windows,
uninstalling takes it out for your account.

### Open links from GitHub

GitHub's **Open with GitHub Desktop** button can open GitDesktop instead. Press **Turn
on** beside **"Open with GitHub Desktop" links** in **Settings → General** (no admin
rights needed). From then on:

- A link to a repository opens it here. If it isn't in your repository list, the Clone
  dialog opens filled in, and nothing is cloned until you press **Clone**.
- A link to a pull request opens the pull request. GitHub calls that button
  **Checkout with GitHub Desktop**.
- A link to a branch asks before it switches, and fetches the branch if you don't have
  it yet. The button in GitHub's **Code** menu names the branch its page shows, so with
  another one checked out, GitDesktop asks there too.
- A link to a file asks about its branch first if it names another one, then offers
  **Show in folder**. GitDesktop never opens the file itself.

This works for github.com and for GitHub Enterprise hosts you're signed in to with
\`gh\`. Any web page can send such a link, so GitDesktop checks every part of it and
refuses one it can't use, with a message. If a dialog is open, a message asks you to
close it and open the link again. GitHub offers a download in place of the link while
you're signed out there, and may do so if you've never used GitHub Desktop. On Linux,
GitHub shows the button only on pull requests.

One app has these links at a time, and the setting says so when it isn't GitDesktop.
On macOS and Linux, GitHub Desktop takes them back each time it starts; **Use GitDesktop
again** switches them over. Windows may ask which app to use: choose GitDesktop, and
tell Windows to always use it. If another app keeps them there, **Open Windows Settings**
beside the setting takes you to Default apps. Go by protocol (on Windows 11, by link
type), find X-GITHUB-CLIENT, and choose GitDesktop. **Turn off** gives the links back to
the app that had them. On macOS and Linux, press it before you uninstall GitDesktop; on
Windows, uninstalling does it for your account. *Set up "Open with GitHub Desktop"
links* in the command palette goes straight to the setting.

### When the repository is ready

GitDesktop opens a cloned or newly created repository when it's ready. If you've opened
another repository in the meantime, or another dialog is open, you stay there, and a
message offers to open the new one.

## Make a folder a repository

Open a folder that isn't a repository yet, drop it on the window, name it with
\`gitdesktop open\`, or choose **Open in GitDesktop** in its {{secondaryclick}} menu,
and GitDesktop offers to make it one. Press **Create repository** and it opens with your
files in **Changes**, uncommitted, except the ones Git ignores, so you choose what goes in
the first commit. The dialog can also add a README and a \`.gitignore\`, unless the folder
already has them.

There's no offer for a folder that holds other repositories (ones Git ignores don't
count), your home folder, a whole drive, or a folder whose repository Git can't read. A
message says which it is.{{ai}} On the Agent screen, dropping a folder doesn't bring up
the offer, since a drop there adds files to your message.{{/ai}}

## Finding your way around

The sidebar's tab row holds three tabs you choose in **Settings → Appearance → Sidebar
tabs** (**Changes**, **History**, and **Pull Requests** to start), and a **More ▾** menu
holds the rest (to start, **Actions**, {{ai}}**Agent**, {{/ai}}**Code TODOs**,
**Compare**, **Discussions**, **Findings**, **Insights**, **Issues**, **Projects**,
**Tags**, and **Tasks**), each showing its shortcut when it has one. When the open tab
isn't in the row, the More button shows its name, so the sidebar always says where you
are. **Customize tabs…** at the bottom of the More menu goes straight to the setting.

Set **Position** to **Side** in the same setting and the tabs leave the row for a bar
down the sidebar's left edge: your chosen tabs first under **Pinned**, then every other
tab in its group (**Repository**, **Collaborate**, **Automation**, and **Code health**),
each one click away, with **Customize** at the foot. Turn off **Show tab names** for a
slim icon bar; in a narrow window the bar switches to icons on its own. *Switch the
sidebar tab position between top and side* in the command palette flips between the two.
A repository opens on the first of your three tabs, unless GitDesktop remembers where
you left it; opening a pull request, issue, run or task still takes you to its own tab.
If that first tab is hidden along with AI features, the first of **Changes**,
**History** and **Pull Requests** that isn't one of your three takes its place.

The lists those tabs open (by default changes, commits, pull requests) fill the
**sidebar** down the left. It narrows as you narrow the window, and collapses to a strip
of tab icons: use the button at the end of the tab row (at the top of the bar when the
tabs are on the side), {{kbd:toggle-sidebar}}, or the command palette. Collapsed, that
same button sits at the top of the icon strip and the detail pane takes the rest of the
width. The strip lists every tab, your chosen tabs first and the rest in their groups,
with the **Customize sidebar tabs** button at the foot. On the strip, selecting any of
your chosen tabs switches to it and keeps the sidebar collapsed; any other tab also
reopens the sidebar. A tab's keyboard shortcut or its command palette entry switches
tabs and leaves the sidebar collapsed. {{key:up}} and {{key:down}} move along the strip
without switching tabs, and {{key:enter}} or {{key:space}} opens the one you land on.
Your filters, selections, and scroll position are all where you left them when you
expand it again.

Switch tabs with the number keys ({{kbd:tab-changes}} through {{kbd:tab-insights}}; see
*Keyboard & navigation*). Issues, Discussions, Actions, and Tags need \`gh\` and a
GitHub remote; **Findings** works on a GitHub remote with \`gh\`, a GitLab one with
\`glab\`, or a Bitbucket one with an Atlassian API token{{ai}}; the **Agent** tab appears
only when AI features are enabled{{/ai}}.

This guide opens on the page about the screen or sidebar tab you came from. Reopen it
from the same place and you're back where you stopped reading, until you open it from
somewhere else or quit GitDesktop. **Search the guide**, above the page list, looks
through every page, and picking a result takes you to it. **On this page**, beside the
text (above it in a narrower window), lists the page's headings: pick one to jump there.

> Tip: press {{kbd:command-palette}} for the command palette — the fastest way
> to find a feature when you don't know where it lives — or {{kbd:show-help}} to reopen
> this guide.`,
  },
  {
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
  },
  {
    id: "explore",
    label: "Explore repositories",
    group: "start",
    body: `# Explore repositories

**Explore repositories** is a full-page browser for finding a repo to clone, fork, or
star — without knowing its URL. Open it from the **Explore repositories** button on the
welcome screen, or from the command palette (*Explore repositories*).

Across the top are **GitHub**, **GitLab**, and **Bitbucket** tabs (each needs its account
connected — see *Getting started*), a **search box**, and a **sort** control:
**Best match**, **Most stars**, or **Recently updated**.

## Before you search

With the search box empty, the page shows two sections:

- **Your repositories** — grouped by owner: your own repos, ones you collaborate on, and
  those in an organization, group, or Bitbucket workspace you belong to.
- **Popular** — a star-sorted feed of popular repositories (**GitHub and GitLab** only;
  Bitbucket has no popular feed here).

## Searching

Start typing to search the active provider. What each covers differs by provider:

- **GitHub** — all of GitHub, up to GitHub's cap of **1,000 search results**.
- **GitLab** — all public projects.
- **Bitbucket** — **your Bitbucket workspaces only**. Bitbucket retired global repository
  search from its API, so the page notes that *search covers your Bitbucket workspaces*.

The results list is **keyboard-navigable**: with the search box focused, press **↑ / ↓**
to move through the results — the detail pane follows along — and **Enter** to jump to the
highlighted repository's actions.

## The detail pane

Selecting a result opens a detail pane with its **description**, **stars**, **language**,
and **last-updated** time, plus a **README preview** (loaded when you open the result).
From here:

- **Clone** — pick a folder to clone into; GitDesktop opens the repo once it finishes, or
  offers to open it if you've opened another repository since or have another dialog open.
- **Fork** — create a fork of the repository. On **GitHub** and **GitLab** it lands
  under your own account; on **Bitbucket** the host picks the destination workspace.
  The fork is created in the background, and you'll be told how it went even if you've
  moved on; while you're still on the repository, you're offered to **clone** it. It
  doesn't appear on a repository that already counts as yours, which each host defines
  its own way: on **GitHub** and **GitLab** that's your personal account or namespace
  (organization and group repositories stay forkable), and on **Bitbucket** it's any
  workspace you belong to. Since Explore on Bitbucket lists only workspaces you
  belong to, **Fork** doesn't normally come up there.
- **Star / Unstar** — on **GitHub and GitLab** only. Bitbucket has no stars, so this action
  doesn't appear on Bitbucket results.
- **View on GitHub / GitLab / Bitbucket** — open the repository on its host in your browser.

> A provider tab you haven't connected shows a **connect prompt** pointing at
> **Settings → Accounts**, rather than empty results.`,
  },
  {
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
  },
  {
    id: "repo-settings",
    label: "Repository settings",
    group: "hosting",
    body: `# Repository settings

**Repository settings** (the repo ⋮ menu) manages your GitHub repository — a GitLab
project (see **GitLab projects** below) or a Bitbucket repository (see **Bitbucket
repositories** below) too — without leaving the app. It's organized as a sidebar of
grouped sections; changes apply on the host immediately unless noted. On GitHub it looks
like this:

- **General** — description, topics, homepage, default branch, features (issues,
  projects, wiki, discussions), pull-request merge options (allowed merge methods,
  default squash/merge commit messages, auto-merge, delete-branch-on-merge), template
  repository, and (on org-owned private repos) allow-forking.
- **Access** — collaborators and their roles; invite someone at any level on an
  organization repo (Read / Triage / Write / Maintain / Admin) and change a role
  inline, invite someone with Write access on a personal repo (the one level GitHub
  grants there), remove access, and manage pending invitations.
- **Rules** — GitHub's **rulesets**: list them, flip enforcement
  (Active / Evaluate / Disabled), and create or edit a **branch** ruleset (require a PR
  with approvals / code-owner review, required status checks, block force pushes,
  restrict deletions, linear history, signed commits). Tag and push rulesets appear in
  the list with the same enforcement control, and are edited on GitHub. Rulesets
  inherited from an **organization** are read-only here, with their enforcement
  shown as a badge.
- **Security** — secret scanning (with AI detection and non-provider-pattern
  sub-toggles), push protection, code scanning, Dependabot alerts and security updates,
  and private vulnerability reporting, behind a save/discard bar. Dependabot **version
  updates** scaffolds a \`.github/dependabot.yml\` for you to commit.
- **Pages** — enable GitHub Pages from a branch + folder or via Actions, set a custom
  domain, enforce HTTPS, and see the live URL and build status.
- **Sponsor** — edit \`.github/FUNDING.yml\` (GitHub Sponsors, Patreon, Open Collective,
  Ko-fi, and more); saving writes the file to your working tree to commit.
- **Secrets** — Actions, Dependabot, and Codespaces **secrets** plus Actions
  **variables**, at repository or environment scope. Values are encrypted on your
  machine and, as on GitHub, can't be read back — only replaced or removed.
- **Webhooks** — add, edit, and remove webhooks; pick events, send a ping or test
  delivery, and inspect recent **deliveries** with their request/response payloads.
- **Danger zone** — **rename**, **archive / unarchive**, **change visibility**,
  **transfer ownership**, and **delete** the repository. The three irreversible actions
  are each behind a type-the-\`owner/repo\`-name confirmation, and your local clone is
  never touched. When the repo has an **upstream remote**, **Remove upstream remote**
  detaches this clone from the parent locally (the Fork/Upstream switcher and "Update
  from upstream" disappear — reversible by re-adding the remote); it also lives in the
  **repository menu** and the **command palette**, so it works on clones where
  repository settings need admin access. On a **fork**, **Leave
  fork network** detaches the repository from its fork network: on **GitLab** it happens
  right here (Owner-only — open merge requests to the parent are closed, and stay closed),
  while on **GitHub** and **Bitbucket** it links out to the provider's page (neither has an
  API for it; the action can't be undone). **Re-check fork status** then refreshes the badge
  in place.

> Some options GitHub exposes to no app appear as **"Manage on GitHub"** links rather
> than dead toggles.

## GitLab projects

The same dialog manages a **GitLab** project (it needs the **Maintainer** role; the
menu item appears only when you have it, greyed out while your access is being checked):

- **General** — description and topics (AI-generate works here too), default branch,
  per-feature **access levels** (Issues, Merge requests, Wiki, Snippets, Forking — each
  everyone / members-only / disabled), the **merge method** (merge commit, semi-linear,
  fast-forward), the **squash policy**, and the merge checks (pipelines must succeed,
  all threads resolved, delete source branch by default).
- **Members** — add someone by username at a role (Guest … Owner), change a role
  inline, or remove them. A personal project's owner is badged **Owner**, and its
  Remove button explains the owner can't be removed; Add and the role pickers say
  why they're unavailable while held (offline, or a change still saving). Loaded
  members stay listed when a refresh fails (with a **Retry**) or you're offline.
  Members **inherited from a group** show read-only — they're managed on the group.
- **Protected branches** — protect a branch or wildcard with per-rule **allowed to
  push** / **allowed to merge** access levels and an **allow force push** toggle;
  unprotect with a confirm. Rules **inherited from a group** show read-only. Access
  levels are set when you protect a branch — to change them, unprotect and re-protect.
- **Variables** — the project's **CI/CD variables**: add, edit, and delete, with
  **protected** (protected refs only) and **masked** (hidden in job logs) flags.
- **Webhooks** — create, edit, and delete hooks with per-event triggers and a secret
  token; **send a test event**; and debug with the **delivery log** — each delivery's
  request/response payloads, with one-click **re-send**. A hook GitLab auto-disabled
  after failures shows a **disabled** badge.
- **Danger zone** — **rename** (name + path) and **transfer** to a new namespace
  (GitDesktop updates your local \`origin\` remote automatically for both),
  **archive / unarchive**, **change visibility**, and **delete**. The Owner-only
  actions disable with an explanation when you're a Maintainer.

## Bitbucket repositories

The same dialog manages a **Bitbucket** repository (it needs **admin** on the repo; the
menu item appears only when you have it, greyed out while your access is being checked):

- **General** — description, **website**, primary **language**, **fork policy** (allow
  all forks / private forks only / no forks), and the **default branch**, saved behind a
  Save button.
- **Default reviewers** — the accounts auto-added to every new pull request: add one from
  the workspace members not already listed, or remove one.
- **Branch restrictions** — rules that limit matching branches (by a **glob** like
  \`release/*\`): **prevent pushes**, **prevent force pushes**, **prevent branch
  deletion**, **restrict merges**, and **require approvals / passing builds / resolved
  tasks** to merge (the count-based ones take a number). Edit a rule's pattern or count,
  or delete it.
- **Variables** — the repo's **pipeline variables**: add, edit, and delete, with a
  **secured** flag (a secured value is write-only and never shown again). If Pipelines
  are off, an **Enable pipelines** action turns them on first.
- **Schedules** — **pipeline schedules** that run a branch's pipeline on a recurring
  **cron** (Bitbucket uses Quartz cron, e.g. \`0 0 12 * * ?\`): add one, toggle it
  enabled/disabled in place, or delete it.
- **Deployments** — a read-only list of the repo's **deployment environments** (with tier,
  and hints for ones not yet used or restricted to admins). Environments are created and
  managed on Bitbucket, so there's a **Manage on Bitbucket…** link out rather than editing
  here. (Like Variables and Schedules, deployments need Pipelines enabled first.)
- **Webhooks** — create, edit, and delete webhooks with a payload URL, an active toggle,
  and an event checklist. Bitbucket has no delivery-log API, so there's no deliveries
  view.
- **Danger zone** — **rename** (this changes the repository's URL slug; GitDesktop
  updates your local \`origin\` remote automatically), **change visibility**
  (public / private), **transfer** (a link out to Bitbucket, which handles transfers on
  the web), and **delete**. Bitbucket has no archive, so that action isn't shown. Your
  local clone is never touched.`,
  },
  {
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

### Open a file in your editor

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
  it was. A very large file keeps the changes-only view.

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
  },
  {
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
  Enter to jump straight to that commit in **History**.
- **View file** — read the whole file, as it is now or as it was in a commit.

### Read a whole file

**View file** opens a file in a large dialog, with line numbers and syntax colors. The
title names the version you're reading after an **@**: *working tree*, a commit's short id,
a branch or *HEAD* (the last commit).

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
path** instead. A file deleted while you're reading it stays on screen, with a line saying
it was deleted. While the app can't tell which version to open (it's still loading, you're
offline, or the version isn't known), the menu item is held and says why.

Press {{kbd:focus-filter}} or {{kbd:find-in-page}} to search the file, type a number into
**Line** and press {{key:enter}} to go to that line, or click a line's number to mark it;
click it again, or empty **Line** and press {{key:enter}}, to remove the mark. A search
starts at the line you're reading and, past the end of the file, goes on from the top.
Drag to select text, or use {{key:shift+up}} and {{key:shift+down}} to select whole lines
from the marked one on, and {{key:mod+a}} for all of it. Then copy as usual: the copy is
the file's own text, without the line numbers. **Blame…** and **File history…** open on
top, so closing them brings you back to the same line. **More actions** copies the whole
file or its path.

An SVG opens on **Preview**, its picture, and **Raw** shows its source, where find, go to
line and copying work. Most other picture files show as the picture. A link shows where it
points. A binary file, a submodule or a file over 19 MB has no text here, and the dialog
says so. **View file** is for reading only: to change a file from **Changes**, use **Open
in _your editor_** (once you've set one in **Settings**), or **Open with default program**
under **More actions**.

### Use a file's menu

{{Secondaryclick}} any file row to reach all three: in the **Changes** list, in the file list
of a commit (in **History**, or a PR's **Commits** tab) or of several commits read as one
diff, in a PR's **Files** tab, or in a **Compare** / local-PR file list. On those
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
nothing opens and the error is shown.

The **Blame file…** command (from the command palette) opens a fuzzy picker of every
tracked file and blames the one you choose as it is now.

Blame keeps its lines up if a background refresh fails, with a line saying it couldn't
refresh and a **Retry**. A file that fails to blame says why and offers **Retry**. File
history and the **Blame file…** picker work the same way: a failed refresh keeps what's
shown, and a list that can't load says why and offers **Retry**.

> History-rewriting actions (Edit history, squash, and Edit dates on any commit but the
> latest) are offered only for **unpushed** commits: the ones your branch is ahead of its
> upstream by, or, with no upstream (or one that's gone), the ones on no remote. In a
> repository with no remote, that's the commits your branch adds on top of \`main\` or
> \`master\`, or every commit while you're on that branch or when neither exists. A push
> of rewritten history becomes a safe **force-with-lease --force-if-includes** push
> (the second flag needs Git 2.30+; see *Syncing & conflicts*).`,
  },
  {
    id: "branches",
    label: "Branches & compare",
    group: "git",
    body: `# Branches & compare

The branch name in the header opens the **branch switcher** ({{kbd:show-branches}}).
When pushing the branch would update an open pull request (merge request on GitLab) in
this repository, that request's number shows under the branch name, with a different icon
for a draft; hover it to read the title. One opened from a fork isn't counted. **Open this
branch's pull request** in the command palette goes to it. A **+1** after the number means
the branch has one more open request; the palette action opens the one shown.

## Read the branch list

- Branches are sorted by most recent commit, with the default branch pinned on top. Each
  row shows two distinct indicators: the branch's own **push/pull state** vs. its upstream
  (↑ commits to push, ↓ commits to pull, plus a marker for a never-published branch and one
  for a branch whose upstream was deleted on the remote — or whose tracked remote is no
  longer configured), and its **+/− divergence vs. the default branch**, written \`+N −M\`
  and labeled with the default branch's name. A branch that still tracks the remote's
  default branch it was started from shows the not-published marker instead of arrows (its
  hover text says when the remote already has a branch of its name, which its context menu
  can track), and a branch tracking a differently named branch names that branch after its
  arrows. A branch marked **Keep local** shows a **kept local** chip, and its markers
  never suggest publishing it.

## Create, rename, archive or delete

- **Create** a branch ({{kbd:new-branch}}), **rename** ({{kbd:rename-branch}}), **delete**
  ({{kbd:delete-branch}}), or **archive** it — archiving hides a branch without deleting
  it, collapsing it into an "Archived" section. The branch you're on, the default branch,
  and a branch checked out in another folder can't be archived (unless you're already
  deleting that worktree); **Unarchive** has no such limit — it works even on the branch
  you're checked out on. When creating, the **Base it on** picker is a searchable list
  grouped into **Local** and **Remote** branches, so you can start from *any* branch — not
  just the one you're on. Typing while the picker is closed opens it and searches.
  Basing on a remote branch (e.g. \`origin/epic/…\`) starts from the remote tip and
  leaves the new branch with **no upstream**, so its first push publishes it under its own
  name — pairs with pushing a branch without switching to it (below).
  Renaming changes only the local name unless you tick the dialog's **Also rename on
  _remote_** box. The box appears for a branch that tracks a branch of the same name on
  one of the repository's remotes and starts unticked when you open the dialog (reopened
  while a rename runs, it shows that rename, ticked and held). It's held, with the reason
  beside it, when that branch is the remote's default branch, when the branch is marked
  **Keep local**, when Git's push settings send the branch to another remote, and while
  another branch is being renamed on its remote. Offline the box can't be ticked; a box
  already ticked renames only here until you're back online, and the line under it says
  so. Ticked, the dialog checks the remote before anything is renamed, and **Rename** is
  held with the reason when, for example, the remote has commits the branch doesn't (pull
  first), already has the new name, or can't be reached. The check also lists the open
  pull or merge requests that use the old name, in the repository and, for a fork, in its
  parent, each with what the rename does to it (a GitHub pull request or GitLab merge
  request is closed; a Bitbucket pull request stays open and loses its source branch).
  When there are any, or one of those repositories couldn't be checked for them, the
  button reads **Rename anyway** and {{key:enter}} in the name field doesn't rename; a
  lookup that fails outright holds the button with the reason instead. Pressing **Rename**
  or **Rename anyway** looks for open requests once more. **Rename** goes ahead only when
  the answer is still clear, and **Rename anyway** only when nothing has turned up that
  the dialog hadn't listed. Otherwise, or when that look fails, nothing is renamed and the
  dialog shows the answer it got (if the dialog is closed or showing another branch by
  then, a notice says the branch wasn't renamed). The rename pushes the new name, then
  deletes the old one only if it hasn't moved since the check; a result that stops partway
  says what is where, and how to finish when the old name is left on the remote. You can
  close the dialog while it runs, and the notice still reports the result. Once the rename
  has started, the branch's row in the branch menu shows **Renaming on _remote_** and holds
  what a push of the branch would hold until it ends; **Rename branch…** stays available
  and reopens the dialog on the running rename.
  Names under \`gd/session/\` are reserved for agent sessions.
  Deleting asks first and removes the branch only at the commit it had when the
  confirmation opened; a branch that changed since is kept. The notice that follows names
  the commit the branch pointed at (**Deleted _name_ (was _abc1234_)**) with a **Restore**
  button for about 15 seconds (when the delete couldn't be added to **Recover lost work**,
  the notice stays open, so a failed Restore can be retried from it, until you close it or
  the branch is restored or can no longer be).
  Restore re-creates the branch at that commit without checking it out, marks it **Keep
  local** again if it was, and doesn't restore its upstream link; if a branch of that name
  exists again, nothing is overwritten. Once the notice is gone, restore it from **Recover
  lost work** (see *Stash*).

## Stop a branch being pushed

- **Keep a branch local.** Tick **Keep local** in a branch's context menu, or toggle the
  current branch with *Turn Keep local on or off for the current branch* in the command
  palette, and GitDesktop{{ai}} and its MCP server{{/ai}} won't push or publish it. Push,
  Publish branch, force push, creating a pull request, publishing a local pull request and
  publishing the repository are held with the reason, the branch's row shows a **kept
  local** chip, and its menu's push and publish items read **(kept local)**. Resolving a
  hosted pull request's conflicts won't push a kept-local branch either: when the pull
  request's head branch is marked here, GitDesktop won't start or finish the resolve. Any
  local branch can be marked, the current and default branch included; marking one that's
  already on a remote stops further pushes, and unticking the item lifts the mark. A
  kept-local branch's menu also offers **Block terminal pushes too…**, which opens a dialog
  that installs a pre-push hook so \`git push\` in a terminal stops as well; *Terminal push
  guard…* in the command palette opens the same dialog, whether or not a branch is kept
  local yet. The hook lives in this clone only, and \`git push --no-verify\` skips it. Once
  it's installed the menu item reads **Terminal push guard (on)…** and the dialog offers
  **Remove hook**.
  When the clone already has a pre-push hook file of its own, keeps its hooks in a custom
  folder, or uses a hook manager, GitDesktop doesn't add one and shows the check to paste
  into your own hook instead (put it above anything else in the hook that reads the
  pushed refs); if a hook from an earlier install is still in the clone, that dialog
  offers **Remove hook** too.
  When the clone's pre-push hook is a link to a file that carries the guard, the dialog
  says so, and installing or removing the guard leaves the link as it is. With lefthook,
  put the check in the one pre-push command or script that sets \`use_stdin: true\`:
  lefthook passes the pushed refs to a single such entry.

## Clean up stale branches

- **Clean up branches** opens from the switcher's menu or the command palette and gathers
  stale branches into one reviewed list. Three toggles choose what it lists, in any mix:
  **Merged** (into the default branch directly, or through a recent pull request where the
  repository's forge connection can supply one, so squash and rebase merges count),
  **Closed PR** (a pull request closed without merging), and **Idle** for 30, 60, or 90 days.
  The dialog opens on **Archive** with all three toggles on and a 60-day idle window.
  Each row names every reason that applies, such as **merged #123**, **closed #45**, or
  **worktree**, and the dialog names pull requests only where it read them. On Git 2.38 or
  later, unless your Git configuration sets a merge driver, \`merge.default\` or
  \`merge.renormalize\`, a branch your history doesn't already call merged is also checked
  against the newer of your local default branch and its remote copy: the row shows whether
  its changes went into the default branch, at its tip or in an earlier commit, or flags
  work the check can't trace there, and a check that can't decide shows nothing. When the
  check is off, the dialog says why. A squash-merged branch reads as merged even after later
  commits edit the same lines, and the badge's explanation names the commit its changes went
  into. To find that commit, the check reads a limited stretch of history and tries only a
  few commits in it, so a branch that split off long ago, or whose files other commits also
  changed, can still be flagged. A branch also reads as merged if the default branch later
  reverted its changes; the badge doesn't mention the revert. A branch that is an older
  version of a merged pull request reads as merged once the pull request's final version
  passes the check, even if a later commit on that pull request undid part of it. Branches
  your own history calls merged start **pre-checked**. While **Idle** is on, idle branches
  do too unless that check flags them; any other listed branch starts checked only once the
  check shows its work went into the default branch, directly or through its merged pull
  request's final version. Turn on **Include branches checked out in a worktree** to list
  branches held by another linked folder. Acting on one removes that worktree first, never
  by force; a worktree row never starts checked; and a worktree that is locked, has
  uncommitted changes, or couldn't be checked is listed but can't be selected. If, when its
  turn comes, the worktree has switched to another branch or is in the middle of a merge,
  rebase, cherry-pick, or revert, it's left in place. Review the list, then **archive** the
  checked branches (reversible) or **delete** them. Deleting asks first, and so does
  archiving when it removes a worktree; the confirmation names how many worktrees it removes
  and how many branches it archives or deletes. The current branch, the default branch,
  branches checked out in the main workspace, and agent session branches are never included
  (when the default branch can't be read, the list stays empty and says why), and deleting
  skips protected branches. A branch that couldn't be archived or deleted stays in the list
  with the reason under its name, ready to retry. Deleting removes each branch only at the
  commit the list showed: a branch that changed since the list loaded is kept, stays
  listed and is checked again. The result notice offers **Restore all** (**Restore** for a
  single branch), which re-creates the deleted branches at their commits, and **Recover
  lost work** lists each one it could record (the notice stays open for any it couldn't). A
  worktree removed along the way isn't restored, only its branch.

{{ai}}## Name a branch with AI

- **Generate a branch name with AI** from your working-tree changes when creating
  or renaming one. Whenever the working tree can't describe the branch being named —
  it's clean, or you're renaming a branch you aren't on — it names it from that
  branch's own committed work instead: its diff and commit subjects vs. the default
  branch. (Creating from a base other than the branch you're on uses your in-progress
  changes only, since the new branch won't carry that committed work.) The suggested
  name follows the prefix convention your own branches show, so it picks up whatever
  prefix you actually use — including no prefix, when bare names are your convention.

{{/ai}}## Switch with uncommitted changes

- Switching with **uncommitted changes** prompts you to bring them along or stash
  and switch. Tick **Reapply after switching** on that prompt to have the stashed changes
  put back for you once the switch lands, with what you had staged still staged; leave it
  unticked and they stay in the stash until you pop them. If bringing changes along
  doesn't work, the prompt returns suggesting **Stash and switch**, with **Bring changes**
  set aside and its reason on hover, and **Reapply after switching** already ticked for
  that switch (an untick you made yourself stands). Your saved choice changes only when
  you tick or untick it yourself. If reapplying them hits conflicts, the files appear in
  **Changes** to resolve and the stash is kept as a backup, which the banner usually
  offers to drop or keep once they're resolved (see *Stash and reapply*).

## Merge, rebase or update

- {{Secondaryclick}} a branch to **merge**, **squash and merge**, **rebase**, or **update it
  from the default branch** ({{kbd:update-from-default}}) — the last *without* checking it
  out. The update brings in the newest base: when your local default branch is behind its
  own upstream (**_origin/…_** in the common case), it merges that upstream tip instead,
  and the menu item and the toast name the tip that was merged. When there's nothing to
  bring in, the current branch included, the toast says it's already up to date. When the
  local default has commits its upstream lacks, the item says how many, and a second item
  offers the upstream. On a branch listed under **Promotion branches** in *Branch rules*,
  that update offer is withheld, since a promotion branch takes its changes through
  promotions; the reason rides the menu item's label, and its own **Update from
  _origin/…_** is unaffected.

## Open a branch's web page

- **View on GitHub** (or **GitLab**, or **Bitbucket**) in a branch's context menu opens
  the branch's page in your browser, on the remote it tracks and under the name it has
  there. A branch in the **Remote** section opens on its own remote. When there's no page
  to open, the item is held and its label says why: the branch is **not published**, was
  **deleted on the remote**, or has **no remote branch** because it tracks something else,
  such as another local branch. As on a commit's menu, it can also say **checking…**,
  **couldn't check the remotes** or **no web page for _remote_**. *View current branch
  on GitHub/GitLab/Bitbucket* in the command palette (palette-only by default; bind a key
  in Settings) opens the page of the branch you're on, or says why it can't.

## Change a branch's base

- **Change base…** — from the switcher's menu or the command palette — rebases the current
  branch onto a *different* branch, for the "I branched off the wrong one" case: pick the
  branch you meant to base on and the branch you actually did, and only your branch's own
  commits move — the wrong base's commits are left behind. A preview lists exactly which
  commits will move before you run it, and any conflicts drop into the resolve flow below.
  Run it with uncommitted changes and it offers to stash them, rebase, and put them back
  (see *Stash and reapply*).

## Update without switching branches

- **Update a branch from its own upstream** without switching to it: when a branch is
  behind the remote it tracks, its context menu offers **Update from _origin/…_**. If the
  remote was rewritten (a rebase or force-push) and every commit here already landed
  upstream under new ids, the item becomes a confirmed **Reset to _origin/…_** instead —
  and when you still have commits of your own on top of a proven rewrite, the update is
  disabled with the reason, since a merge would duplicate the rewritten history. On the
  branch you're on, that reset rewrites your files too, so it stops and names any
  untracked files or folders (ignored ones aside) sitting where the upstream version has
  files; move them aside and run it again. If the branch moved, or you switched onto or
  off it, after you confirmed but before the reset started, or it is checked out in
  another worktree or being rebased or bisected anywhere, the reset leaves it alone and
  says why. A branch you're not on that turns out to be in use at its old tip once the
  reset moves it is moved back, or left reset with what is using it named; a bisect
  started meanwhile doesn't stop the reset by itself, though a worktree still on the
  branch counts as using it. If the reset can't check what is using the branch, or
  can't move it back, it stops and says where things stand. On the
  branch you're on, the reset checks the branch once more just before it
  updates your files: if another Git process has committed on it since the
  reset moved it, the reset stops with your files as they were, and the toast
  says where the branch points now when it can tell. The reset of the branch
  you're on also measures it against its upstream again when you confirm: if
  the upstream moved after the menu opened, or that check can't tell whether it
  still has every commit on the branch, nothing is reset and the toast asks
  you to reopen the branch menu. This is the "just merged a PR — bring the
  default branch current before I switch back" flow; every branch's row shows its own
  push/pull state (↑/↓ vs. its upstream) after a fetch, so the branches with commits
  to pull are visible at a glance, and *Update default branch from its remote* is
  available from the command palette too.
- **While an update runs, its branch is held.** Switching to that branch, renaming or
  deleting it, or starting a second update is turned away with a short message until the
  update completes. Every worktree of the repository sees the same hold. An update a crash
  or a quit cut short doesn't stay in the way: the next update, delete, or reset of that
  branch clears it on the spot, and a background pass catches the rest.
- **A branch checked out in another worktree updates too** — the update runs inside that
  worktree when it's clean and between operations; otherwise the message names the
  checkout and, for your own worktrees, offers to open it. Each branch updates on its
  own, so several can run at once.

## Push without switching branches

- **Push a branch without switching to it** — the outbound counterpart: a branch ahead
  of the remote it tracks offers **Push to _its remote/…_** in its context menu — so a
  branch tracking a fork's _upstream_ is pushed there, not to origin. When Git's
  \`branch.<name>.pushRemote\` or \`remote.pushDefault\` names another remote, the item
  pushes there instead and names it (**Push to _fork/…_**); a setting that names no usable
  remote leaves a plain **Push**, which says why when pressed. A branch whose push goes
  to another remote this way has the item whether or not it's ahead of what it tracks,
  held as diverged when it's both ahead and behind. An unpushed or upstream-deleted
  branch offers **Publish**; on a repo with several remotes you pick the destination
  (one **Publish to _…_** item per remote). A branch tracking a differently
  named branch also offers **Publish as _origin/…_** (**Push to _origin/…_ and track it**
  when the remote already has its name), which pushes it under its own name and tracks
  that; one whose push settings send it to another remote doesn't offer it. When the
  tracked branch is the remote's default branch, as for a branch still tracking the
  branch it was started from, that item takes the place of a push into the default branch
  and isn't held while the branch is behind it. On a branch marked **Keep local**, these
  items stay in the menu, held with **(kept local)** on the label, and {{kbd:push-to-origin}}
  says why instead of pushing. None of them checks the branch out or touches your working
  tree, so they work even for a branch checked out in another worktree.
  A publish that would create the branch on the remote asks first, from these items and
  from {{kbd:push-to-origin}} alike: a prompt names the branch and its destination, with
  **Cancel** focused, and the list closes for it if it was open. A branch the remote
  already has (as of the last fetch) just pushes and starts tracking it; when the remote
  has a branch of that name this clone hasn't fetched, at another commit, the publish
  stops, says so, and leaves that branch alone. Otherwise the list stays open while the
  push runs, so you can keep switching and browsing, and the branch's row shows a spinner
  naming where the push is going: **Preparing to push to _…_** while GitDesktop checks
  whether the push creates the branch there, **Publishing to _…_** when it does, and
  **Pushing to _…_** otherwise; a push that your push settings route away from the
  branch's upstream reads **Pushing to _…_** either way. A push from the sync bar may not
  name one, since git's own
  push settings decide where it lands. The row also shows **Preparing to push** while the
  sync bar checks where to publish the branch, and **Pushing from another worktree** while
  another worktree of the repository pushes it; until that finishes, the row's push,
  update, reset, rename, archive, **Keep local** and delete items wait and name the
  reason.
  {{kbd:push-to-origin}} is the keyboard shortcut for pushing to **origin** specifically:
  with the **branches** list open it targets the **highlighted** branch, otherwise the
  **current** one, and pushes or publishes it to origin. A branch that tracks a different
  remote, has diverged, or has nothing to push says so in a short message, and so does one
  whose push settings send it to another remote, naming where it goes; for those, use
  the branch's context menu. The exception is a branch that tracks another remote while
  its push settings send it to origin: it is pushed to origin, unless it has diverged. One
  that tracks a branch with a different name says so too: push the current branch with
  **Push** in the sync bar, or a highlighted one from its context menu. If a branch or
  what it tracks just changed outside the app, the shortcut may ask you to press it again
  while the branch list catches up.

## While a push runs

- **While a push runs, its branch is held.** The pushing branch can't be renamed, deleted,
  archived, reset or updated until the push finishes, and **Clean up branches…**, which
  could remove it, waits too; while it's the current branch it can't be rebased or given a
  new base either. **Undo last commit**, **Reset to commit…**, amending the last commit,
  squashing, **Edit history**, **Edit dates…**, **Cherry-pick to branch…**, and a local
  pull request's merge, **Update branch**, **Finish merge** and **Finish update** are
  turned away with the reason too while the branch they would move is pushing. The
  hold also applies when another worktree of the same repository is the one pushing
  the branch, and the message then says so. While **Publish repository…** pushes the
  current branch, that branch can't be renamed, deleted or archived either, and a rename
  that would also rename on the remote waits for any publish of the repository. A plain
  commit isn't held, and pushes
  started from a terminal{{ai}} or the MCP server{{/ai}} aren't seen. One push runs
  at a time, and anything that would wait behind it holds with the reason: another push or
  publish, merging into the current branch, updating the current branch, deleting a branch
  on a remote, and the sync bar's **Fetch**, **Pull** and **Push**. The branch menu's
  shortcuts say why instead of starting, and so does a press in a menu that was already
  open when the push started. A dialog that was already open checks again when you
  confirm it, so renaming, deleting, archiving or cleaning up branches, resetting a branch
  to its upstream or to a commit, and retrying a pull, merge or rebase from its prompt
  leave the running push to finish.

## Remote branches

- The **Remote** section lists branches on your remotes you haven't checked out locally
  yet — click one to check it out (creating a local tracking branch), or {{secondaryclick}} to
  **Delete on _origin_…**, a server-side delete that removes the branch from the remote for
  everyone (protected names are blocked; it removes the branch only at the commit the app
  had read for it when the confirmation opened, so a branch that changed on the remote
  since is kept; and it can't be undone from the app). It's refused, with nothing deleted,
  when the remote has more than one push address, or a push address GitDesktop can't match
  to the repository it fetches from. It's also refused when GitDesktop can't confirm from
  your clone's fetch settings that the listed branch came from the remote's branch of the
  same name (a pull request fetched as \`origin/pr/5\`, for example).

## The Merge dialog

- The **Merge** dialog previews the result before you commit to it — *fast-forward*, *already
  up to date*, *clean merge*, or *which files will conflict* — worked out in memory without
  touching your files. Telling a clean merge from a conflicting one needs **Git 2.38 or
  later**: on an older Git, two branches that have each moved on get no preview line, and
  **Merge** stays available. **Settings → About** flags a Git older than that. When the
  picked branch shares no history with yours, the dialog says so and holds **Merge**,
  with the reason on the button. The hold lifts only when your branch's merge options
  (\`branch.<name>.mergeoptions\`) allow unrelated histories and the merge isn't limited
  to fast-forwards, and the dialog then says Git will join the two. When only a
  fast-forward-only setting keeps the hold, ticking **Always create a merge commit**
  lifts it. **Rebase** onto such a branch warns the same way and asks before it replays
  every commit, with **Cancel** focused. A **Rebase** whose history check can't answer
  runs nothing and asks you to try again. Two options sit alongside: **Always create a
  merge commit** (no fast-forward), and an **On conflict** strategy — *Stop and let me
  resolve* (default), or *Prefer current* / *Prefer incoming* to auto-resolve
  conflicting changes in one branch's favor (the other side's conflicting changes are
  dropped, so it's used deliberately).

## Stash

**Stash all changes** ({{kbd:stash-all}}) sets your working changes aside; **View
stashes** lists them to apply, pop, or drop (each asks first, and the apply and pop
prompts say whether the stash stays in the list afterwards), and **Pop latest stash**
restores the most recent. A drop only ever targets the stash you picked, even when another
tool adds or drops a stash while the list is open; if the list changes mid-drop, a message
reports the result. Setting changes aside is refused while conflicts are still
unresolved, or while a merge, rebase, cherry-pick or revert is in progress — finish or abort
it first, so a resolution you've already staged can't be swept out of the operation.

**Recover lost work** (in the branch ⋮ menu, or the command palette) opens the
**Recoverable** tab in the stashes dialog, whose title reads **Recover lost work** there
and **Stashes** on the other tab. Its **Deleted branches** list shows each branch you
deleted in GitDesktop with its short commit id, when it was deleted, and a **Keep local**
tag if it was kept local; arrow keys walk it, and **Restore branch** re-creates the
selected one at that commit without checking it out. A row whose commit Git has removed
says it can't be restored and offers **Remove from list**. A row whose name is in use
again is held until you rename or delete that branch; when that branch already sits at
the recorded commit the row says so, and **Restore branch** just clears the entry
(turning **Keep local** back on if it was). If that branch's commit couldn't be read,
the row says so and **Restore branch** stays available: it checks again and overwrites
nothing. The list keeps the newest 50
deletes per repository, and only branches deleted from the branch switcher or **Clean up
branches**: a branch deleted in a terminal{{ai}} or by an MCP client{{/ai}} isn't listed.

Under **Lost stashes**, it scans your repository (with \`git fsck\`) for *orphaned* stashes — uncommitted work a stash once saved that has since fallen out of
**View stashes** (dropped, or abandoned by an interrupted operation) — and lists each one
with a file-by-file diff preview. **Restore to working tree** re-applies the one you pick;
it's non-destructive (it applies the stash, never dropping or committing anything), so you
can safely preview and recover work you thought was gone.

In both tabs, a stash's file list stays up if a background refresh fails, with a line
saying it couldn't refresh and a **Retry**. One that fails to load says why and offers
**Retry**.

**Operation history** (in the branch ⋮ menu, or the command palette) opens a
journal of the *risky* operations GitDesktop runs: local PR merges and local PR branch
updates, cherry-picks, history edits, interactive rebases, and a rebase pull that drops
commits. Each is recorded with the exact branch and commit it started from, and whether
it finished, failed, is paused on conflicts, is still pending, or **ended outside the app**
(a cherry-pick or rebase pull you continued or aborted in a terminal, which the journal
only knows is over). If one of these operations is interrupted (a crash or a restart
mid-op), a calm recovery line appears above the **Changes** list naming what was
interrupted and the state it started from. That notice only informs — it never resets or
continues anything on its own (the git-native **Continue**/**Abort** for an in-progress
merge, rebase, cherry-pick, or revert live in the conflict bar right above it); from it
you can open this history, jump to **Recover lost work** to rescue any
orphaned changes, or dismiss the notice.

## Compare

The **Compare** tab (in the **More ▾** menu by default, or {{kbd:tab-compare}}) lets you
pick a base branch, local or on a remote, and see what the current branch adds: the
commits ahead and behind, and the full three-dot diff a PR would show. The base-branch
picker is searchable (type to filter; typing while it is closed opens it and searches)
and lists your **Local** branches, then a **Remote** group with every remote's
branches: \`upstream\` first, then \`origin\`, then any others.
It hides archived branches, and shows which local branches live in other worktrees plus,
when one has diverged, how far it is ahead of and behind your current branch. A local
branch named like a remote branch (such as \`origin/x\`) is listed as well as that remote
branch, each in its own group, and the closed picker tells the two apart with a **local**
or **remote** mark after the name (the **local** mark shows once that remote branch is
listed). A local branch whose name starts with \`refs/remotes/\` is listed but can't be
picked there. The picker re-reads your remotes and their branches each time it opens. From
here you can jump straight to opening a pull request.

Picking a remote branch fetches that remote once, with a status line across the panel
("Fetching origin…") while it runs. If the fetch fails, or you're offline, a branch
still among your remote branches is compared against that remote's last fetch; the line
says so, and offers **Retry** after a failed fetch. A picked branch that's no longer
among your remote branches says so and offers to fetch its remote (**Fetch origin**, for
a branch on \`origin\`) beside **Pick another branch**; once Compare's own fetch
confirms it, the line says the branch was deleted on that remote. A branch whose remote
was removed offers **Pick another branch**. Picking your own branch's copy on \`origin\`
offers no pull request buttons, and when that copy is your branch's upstream, a line
explains the counts: ahead is what you haven't pushed, behind is what you haven't
pulled.

On a GitHub fork with an \`upstream\` remote, while you're signed in to GitHub, the pull
request button names where the PR goes: an \`upstream\` branch offers
**Create pull request in parent…** and an \`origin\` branch
**Create pull request in your fork…**. Otherwise an \`origin\` branch offers the plain
create button (a merge request on GitLab), and an \`upstream\` branch outside that
setup, or a branch on any other remote, offers none. The create buttons wait for the
fetch and a successful comparison, and stay off while there's nothing ahead to propose
or while the picked branch, or its remote, is gone. **Create local PR…** is offered only
against a local branch. On a GitHub fork with no \`upstream\` remote, the **Remote** group
starts with an **Add upstream remote** row, which adds the remote and fetches it.

The icon button to the right of your branch's name, **Compare on GitHub** (or **GitLab**,
or **Bitbucket**), opens the same comparison in your browser: what the current branch adds
to the picked one, with both as they are on the remote, so commits you haven't pushed
aren't in it. The button is held, with the reason on hover, until you pick a branch and
the remotes have been checked; when either branch isn't on a remote (never published,
deleted there, or tracking something else, such as another local branch); when the two
are on different remotes, or are the same branch on one remote; and when GitDesktop can't
check the branches or remotes, or can't tell the remote's web address. *Compare on
GitHub/GitLab/Bitbucket* in the command palette (palette-only by default; bind a key in
Settings) does the same, and is listed while the button can be pressed.

The diff stays on screen if a background refresh fails, with a line saying it couldn't
refresh and a **Retry**. One that fails to load says why and offers **Retry**.

A commit that carries tags shows them as chips beside its subject in the ahead and behind
lists: the first two by name, then a **+N** whose hover text names them all.

{{Secondaryclick}} any commit in the ahead or behind list for **Checkout commit**,
**Cherry-pick commit**, **Create branch from commit…**, **Create tag…**, **Copy SHA**,
and **View on GitHub** (or **GitLab**, or **Bitbucket**), which opens the commit's page
in your browser (see *Commit actions* in *History & git operations*). Commits in the
ahead list (the ones on your branch) also offer **Revert changes in commit**. On a merge
commit, both Revert and Cherry-pick first ask which parent counts as the mainline.

## Branch rules

**Branch rules…** (in the ⋮ menu) sets local protections — naming patterns, blocked
deletion, allowed merge methods, require-PR, and force-push blocking. They're enforced
inside the app, can be shared with your team via a committed file, and can be imported
from a repo's GitHub branch-protection rules. The same dialog keeps a **Promotion
branches** list: a pull request from a branch you name there carries work onward rather
than catching up, so GitDesktop stops offering to update it from its base. That applies
to the repository's own pull requests — one from a fork keeps the update offer even if
its branch shares the name. The branch switcher reads the same list: on a branch named
there, **Update from _the default branch_** is withheld from the menus and the shortcut,
with the reason on the label, while updating that branch from its own upstream stays
available. In your **Personal** rules, **After merging** starts the merge dialog with
**Delete _branch_ on the remote after merging** ticked in this repository. You can still
untick it for any merge, and the setting doesn't tick it for a pull request from a fork,
the default branch, a promotion branch, an agent session's branch, or a branch a rule
blocks from deletion. Shared rules don't carry it. (For server-side enforcement, use
**Rules** in *Repository settings*.)

## Worktrees

**Worktrees…** manages linked worktrees — extra folders that each check out a different
branch of the same repository, so you can build, test, or review several branches at once
without stashing or switching. Open it from the ⋮ menu, the command palette, or the
**Worktrees…** row in the branch switcher, which shows a count once you have some.
Each row shows when git last did work in that worktree (hover the time for the exact date),
so the ones you've finished with stand out. What the branch switcher can show doesn't limit
this list: one on a detached checkout has no branch row at all, one on an archived branch
sits in the collapsed "Archived" section, and filter text can hide the rest.

### Add or open a worktree

- **Add** a worktree on a new branch (from any base) or an existing one; it's checked out
  into its own folder, by default \`.gitdesktop/worktrees/<branch-name>\` inside the
  repository (slashes in the name become dashes), which is kept out of \`git status\`
  for you (when the main repository is bare, the suggestion is a folder beside it
  instead). The **Full path** line under the folder field shows exactly where it will
  land, and the folder button browses for a different parent. A pull request (a merge
  request on GitLab) can also be checked out into a worktree from its own view, on
  GitHub, GitLab and Bitbucket (see *GitHub PRs*, under *Pull requests*); that worktree
  is listed here too.
- **Open** a worktree to make it the active repository — git commands then run in that
  folder and the window title follows. The header keeps the repository's name, with the
  worktree named beneath it, so you always know which repo you're in. Open the main
  workspace to switch back.

### Rename, lock or delete

- **Rename** a worktree to move its folder to a new name in place; its branch is unchanged.
- **Lock** a worktree (with an optional reason) so it won't be pruned, renamed, or
  removed: renaming needs an unlock first, and deleting asks for a forced confirmation.
  Useful for one on a removable or network drive; **Unlock** to undo. While that drive
  is away, opening the repository keeps an unlocked worktree too, but opening the branch
  menu, **Clean up branches…** or **Worktrees…**, or an action on a branch or worktree,
  can make GitDesktop forget it for good.
- **Delete** a worktree to remove its folder; its branch is kept. The dialog offers to
  **archive that branch after the worktree is removed**, so a branch you're finished with
  drops into the "Archived" section on its own (offered whenever the worktree is on a
  branch other than the default one that isn't already archived — the dialog says so when
  it is). If you check the branch out again before the removal finishes, it stays
  unarchived. A worktree with uncommitted changes, or a locked one, asks before
  force-removing. A folder that Git no longer lists as a worktree asks as well if it still
  holds files, and it is left alone if another Git checkout is in its place. A worktree
  that has another worktree in its folder, or that holds another worktree's Git data,
  isn't removed, by force either: the message names that other one and says what to do
  with it first. Removing a worktree can take a few minutes, and you can close the dialog
  and carry on: the removal keeps a line at the top of the repository view until it
  finishes, its row here reads **Removing…**, and the actions held while it runs say
  *removal in progress*. It runs to completion once started, so there's nothing to
  cancel. The main workspace, and whichever worktree you're currently in, can't be
  renamed or deleted — switch away first. A locked worktree can't be renamed until you
  unlock it.

### Promote a worktree

- **Promote to main workspace** brings a worktree's branch into your main checkout: it
  removes the worktree (a branch can't be checked out in two at once) and checks that branch
  out in the main workspace. The worktree must be clean first; any uncommitted work in the
  main workspace is stashed so the checkout can't be blocked (restore it with *Pop latest
  stash*), and promoting is blocked while the main workspace has a merge, rebase,
  cherry-pick or revert in progress, or unresolved conflicts. Works even on the worktree
  you're currently in. The dialog closes right away and the promote finishes on its own;
  a status line at the top of the repository view names each step (removing the worktree,
  stashing your changes, checking out the branch) until the branch lands in your main
  workspace. For those few moments the main workspace turns away checkouts, pulls, merges,
  rebases, resets, reverts, cherry-picks, undo and history edits, along with branch
  renames and deletes, with a short message, so the promote lands on the branch you chose.

### Repair links after a move

- **Repair links** (footer) re-connects worktrees if you moved or renamed the repository
  folder in your file manager, which otherwise breaks the path each worktree records.

### Where a repository reopens

A repository you leave from one of its linked worktrees reopens in that worktree:
pick it from the welcome screen's **Repositories** list, the header's repository
switcher, or *File → Open Recent* on macOS and you land back where you were.
Leaving from the main workspace is remembered the same way, and GitDesktop keeps
track across restarts. A row that will reopen a worktree shows that worktree's
folder name with a tree icon under its path; hover it for the way back to main.
{{key:shift}}-click the row or press {{key:shift+enter}} to open the main
workspace instead, or {{secondaryclick}} it for **Open in main workspace**, which
heads the menu; {{key:shift+f10}} or the Menu key opens that menu on the
highlighted row. If the worktree has been removed or can't be opened, the main
workspace opens. The row of the repository you're already in still opens its
main workspace, and opening a repository any other way (such as the folder
picker, dropping a folder on the window, the terminal command, a folder's
{{secondaryclick}} menu, a submodule, cloning, My work, or picking a worktree)
goes where you chose.

### Worktrees in the branch switcher

A branch can only be checked out in one worktree at a time, so the list excludes branches
already in use. The **branch switcher** knows this too, and every branch appears there
exactly once: a branch that's checked out in another folder is badged with where it lives
(another worktree, or your main workspace when you're working in a linked one), and
choosing it opens that folder straight away. That badged row owns the checkout, so its
context menu carries the worktree actions as their own group: **Open worktree**
(**Open main workspace** on a main-workspace row), **Copy path**, **Rename worktree…**,
**Lock…**/**Unlock**, **Promote to main workspace…**, and
**Delete worktree…**. The ones a worktree doesn't support are hidden or disabled with the
reason in the label — a main-workspace row drops **Lock…**/**Unlock** and **Promote to main
workspace…** entirely and can't be renamed or removed, a locked worktree has to be unlocked
before it can be renamed or promoted, and one whose removal is already running turns its
actions away until it finishes. Renaming a worktree stops a task running inside it first,
and the rename dialog names that task; if the task can't be stopped, the worktree keeps its
name and the app says why.

The branch's own items read **Rename branch…** and **Delete branch…**, so the two pairs
can't be confused; a deleted worktree leaves its branch behind, and **Delete branch…**
un-disables once the worktree is gone. A branch with a recent non-fork pull request
shows a chip under its name marking the pull request's state, and its context menu adds
**View pull request #…** (**View merge request !…** on GitLab; **View local pull request**
for a local one) to jump straight to it; clicking the chip opens it too. The dropdown's
own action rows say why when one of them is unavailable. When you're in a linked
worktree the switcher reminds you that a branch checkout lands *there* (not the main
workspace) and offers a one-click **Open main workspace**. That action and **Promote
this worktree to main workspace** are in the command palette too.

### What worktrees share

A repository's local pull requests, issues, review history, and per-repo settings are shared
across all its worktrees, so you see the same ones whichever folder you're working in.{{ai}}
Worktrees that AI agent sessions use internally are hidden here.{{/ai}}`,
  },
  {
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
  {{kbd:push}} says why instead of pushing.{{ai}} A checked-out agent-session branch is
  never pushed or published by GitDesktop: its push buttons are held the same way.{{/ai}}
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
branches with commits of their own, {{ai}}agent session branches, {{/ai}}and branches that
track no remote branch, or one with another name, stay where they are, and no file changes. So
a bookmark made with \`git branch before-x origin/main\` keeps its place. The branch of an
open **local PR** stays on the commit you approved, so you can merge it, and a local PR's
branch and base stay while a merge or update of it is paused on conflicts. When this moves
the branch of a local PR that isn't merged, its approval is cleared, so you approve it
again, after reopening it if it's closed.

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
**Continue revert**). If Git can't abort a merge, cherry-pick or revert because of a
staged file, the message names it. Where it says so, unstage it and abort again: the file
on disk stays as it is. Conflicts from reapplying your stashed changes get the same banner
without **Abort** or a finish control, since nothing is left in progress: resolve the
files, and after a **Stash and reapply** the banner then usually offers to drop or keep
the backup stash. Select a conflicted file (the \`!\` badge) to open the **conflict
editor**: each conflict region shows **Current (ours)** over **Incoming (theirs)** with
**Accept current**, **Accept incoming**, or **Both**, and the header adds whole-file
**Accept all current** / **Accept all incoming** and **Open in editor**. Those whole-file
accepts ask first, since taking a side replaces the file wholesale, conflict regions you
already settled by hand included. A confirmation left open checks the file again before
it overwrites it, so a file you resolved elsewhere meanwhile is left alone. A strip above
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
  },
  {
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

{{Secondaryclick}} a file here or on the **Files** tab to read all of it, to see its
history or blame, to copy its path and, while the pull request's branch is checked out
here, to show the file in your file manager or open it in your editor or its default
program (see *Exploring a file's past* in *History & git operations*).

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

### Archive or delete a local PR

**Managing the record** lives on the PR's list row, not the footer (which approves,
merges, closes or publishes the PR): **{{Secondaryclick}}** a local PR to
**Archive / Unarchive** it (archiving hides it and deselects the detail view) or
**Delete** it — Delete confirms first and tells you how many comments go with it; the
branches themselves are never touched. Both are also in the command palette
({{kbd:command-palette}}) as **Archive pull request** and **Delete pull request**,
acting on the selected local PR.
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
  },
  {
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
  },
  {
    id: "projects",
    label: "Project boards",
    group: "hosting",
    body: `# Project boards

The **Projects** tab (in the More ▾ menu by default, with no key until you bind one in
Settings) shows a **GitHub Project** as a board, so you can see where a whole piece of
work stands without leaving the app, and move a card along its columns without switching
to the browser.

## Picking a board and its columns

The toolbar above the board holds your choices. Which board, which view, how it's grouped
and whether archived cards show are for this visit only, so looking around saves nothing.
Adding items and the project and view actions do change what's on GitHub:

- **Project** lists the boards this repository and its owner have, the repository's own
  first. Closed ones follow in their own **Closed** group, each marked **(closed)**, and
  open and work like any other board. The **⋯** menu beside it manages the project itself
  (see *Managing projects and views*).
- **Add item** puts work on the board (below).
- **View options** gathers the controls for how the board is laid out. **View** picks one of
  the board's saved views as a lens over it (below). **Group by** picks which of the board's
  **single-select or iteration** fields becomes the columns, starting on **Status**, since
  that's what a board's columns usually mean; group by an iteration field and you get a
  sprint board — a column per iteration it defines, in the field's own order, followed by
  any finished iteration that still holds a card. **Show archived cards** brings the
  board's archived items back into view (below). All three apply straight away, so you can
  try a few without closing the popup. Anything the grouping field doesn't cover collects
  in a final **No {field}** column, so nothing on the board is hidden from you. A board
  with no field of either kind shows every card in one column.

Beside them, the count says how much of the board you're looking at, and **Load more**
fetches the next page of a big one. Both the count and the board's own total describe the
cards the current read asked for, archived ones included only when you've asked for them.

## Archived cards

Archiving takes a card out of the board's columns without taking it off the project, and
**View options → Show archived cards** is how you look at what's there. With it on, archived
cards sit in the columns their fields put them in, marked **Archived** and drawn quietly so
a live card still reads first, and they count in the column headers like everything else.
The switch is for this visit only (nothing is saved), and the command palette carries it as
**Show or hide archived cards**.

**Restore card** on an archived card's own menu puts it back on the board, in place and
with no prompt, since archiving was the step that asked. The card stops being archived as
you click, and stays that way: GitHub's own read of it can lag by a few seconds, so
GitDesktop keeps the answer the write gave rather than asking again. Under a saved view
the card is back straight away too, and the next refresh settles whether that view's
filter keeps it. **Remove from project…** is still there too, and still confirms. Four
rows would change what the card IS: **Move to**, **Position**, **Edit draft…** and
**Convert to issue…**. Each of them says **Restore this card to change it** instead,
since those four work only on a live card; restoring comes first.

Every other card can still be repositioned while archived cards are shown, and the
archived ones never move on their own account. GitHub won't place a card against an
archived one, so each move anchors on the nearest card that isn't archived. **Move down**
lands the card just below the next live card. **Move up** lands it above the previous
live card, and usually above the archived cards directly over that one too. **Move to
top** lands it above the column's first live card, and usually above any archived cards
heading the column as well. The order you see is the order GitHub keeps.

## Adding items

**Add item** offers two ways to put work on the board; the command palette carries both,
as **Add issue or pull request to board…** and **New board draft…**.

- **Add issue or pull request…** searches this repository: the one the board was opened
  from, on whichever side of a fork's **Fork | Upstream** lens you're on. Each result
  carries its state glyph, its number and its title. Pick one and its row says it's
  being added, then that it was; the dialog stays open, so you can add several in a
  row. A row that's already on the board says that instead of offering a second
  copy — for the pages the board has loaded, which is why an item further down a big
  board can still be offered (adding it again changes nothing). The arrows walk the
  results, **Enter** adds the one you're on, and **Esc** ends the run — closing over an
  add still in flight is fine, the board finishes it and says so in the toolbar.
- **New draft…** writes a note that lives on this board and nowhere else. It takes a
  title and **Markdown** notes, kept exactly as you write them — the card's own popover
  renders them. {{key:mod+enter}} creates it from anywhere in the dialog, and
  **Expand editor** or {{kbd:toggle-editor-expand}} grows the dialog (and **Edit draft…**)
  to nearly the window's full height, with the notes taking its spare height. Closing
  either one asks before discarding a project draft item's title or notes you've typed,
  whether you press {{key:escape}}, click outside, or use the close button or **Cancel**;
  assignees picked on their own don't count.

While any of this is on its way, a spinner in the toolbar, just left of **View
options**, says what the board is waiting on (the count, when there's more than one thing; the spinner alone, in a
narrow window, with the words on hover). The card is there as that clears: the board
draws it from GitHub's own answer to the write rather than waiting on a fresh read of the
project. After a change the board has to re-read, the same spot says **Updating the
board…** until the new read lands, so nothing looks finished before it is. Under a saved view, the next
refresh settles whether that view's filter really keeps the item; **Clear view** shows the
whole board either way.

**Add item** is held with its reason on it when your GitHub sign-in can read projects but
not change them, when you don't have write access to the board, and while **Load more** is
still fetching a page. Its last row, **Post status update…**, is covered next.

## Status updates

A project's **status updates** say how the work as a whole is going. Once a project has
one, a strip between the toolbar and the board shows the latest: its status as a named
chip (**On track**, **At risk**, **Off track**, **Complete** or **Inactive**; an update
posted with no status reads **Status update**), the first line of its note, its target
date, and how long ago it was posted. A project with no updates shows no strip at all.

Click the strip, or press {{key:enter}} or {{key:space}} on it, to fold out the history
below it, newest first. Each entry carries its status, who posted it, when, its start and
target dates, and its note rendered as Markdown. {{key:up}} and {{key:down}} move
between entries and {{key:home}} and {{key:end}} reach the first and last. GitDesktop
reads the newest 25; when there are more, the history ends with **Older updates
are on GitHub**. The history starts folded each time you pick a project. Use
{{kbd:find-in-page}} to search the notes in the expanded history.

**Add item → Post status update…** posts a new one, and so does the command palette's
**Post project status update…**. Pick a status (**Post update** says it's waiting on
one until you do), write a Markdown note if you like, and set a start or target date
with the date fields; **Clear** beside each empties it. {{key:mod+enter}} posts from
anywhere in the dialog, and **Expand editor** or {{kbd:toggle-editor-expand}} grows it to
nearly the window's full height, with the note taking its spare height. Closing the
dialog asks before discarding a note you've typed or changed, whether you press
{{key:escape}}, click outside, or use the close button or **Cancel**; a status or dates
picked on their own don't count. The new update leads the strip straight away while
GitHub takes it.

The updates **you** posted carry a menu, from the **⋯** button on the entry or
{{secondaryclick}}: **Edit update…** reopens the dialog with everything filled in (an
edit can also set **No status**), and **Delete update…** asks first. Both change the
project for everyone. Updates other people posted are read-only here; edit those on
GitHub.

## Saved views

A board's saved views, whether they were set up on GitHub or here, are listed under
**View** in **View options**.
Pick one and it becomes a lens over the board:

- Its **filter** travels to GitHub with the read, so the columns and the count are the
  filtered set rather than the whole board.
- Its **grouping** seeds **Group by** at the moment you pick it, whether the view groups by
  a single-select or by an iteration field. Change **Group by** afterwards and the board
  regroups with the view still on, filter, sort and chips intact. A view grouped by
  something that makes no columns here (a multi-select, say) leaves your current grouping
  alone.
- Its **sort** orders the cards inside each column, on the **Title** column or on a text,
  number, date, single-select or iteration field. A card with nothing in the sorted field
  goes last whichever way the sort runs, and cards the sort can't separate keep the board's
  own order. A view sorted by a multi-select, or by something GitHub owns on the issue
  itself (assignees, labels), keeps the board's own order instead.
- Its **visible fields** show as chips on the cards, in the view's order, skipping what the
  card already carries: the title, the assignees, and the field the columns are grouped by.
  Fields GitHub owns on the issue itself (labels, milestone) carry no chip either, and a
  field you haven't filled in draws nothing.

A view saved as a **table** opens as a table (see *Working in the table*), and one saved as
a **roadmap** opens as a timeline (see *Working in the roadmap*). The strip above the board
names the view and its filter, and carries **Clear view**;
the command palette's **Clear project view** does the same from the keyboard, and **No
view** in the popover is the third route back. Picking a view changes what you see, never
what GitHub has saved; changing the view itself is covered next.

While a view's read is on its way, the board you were already looking at stays put, with
the count, **Load more**, and the card menu's move rows held until the new one lands. A
filter that matches nothing says so in place of the columns, and offers **Clear view**
there too.

## Managing projects and views

The **⋯** menu beside **Project** looks after the project itself:

- **New project…** creates one under this repository's owner and puts it on screen. It
  is linked to this repository whenever GitDesktop could read the repository; the dialog
  names the repository it links to, or says the project will be created unlinked under the
  owner's account. It starts with a single table view and GitHub's default fields. A
  repository with no projects offers **New project…** in place of the board.
- **Edit details…** changes the title and the short description. A description can be
  rewritten but not cleared: GitHub only clears it from the project's settings page on
  github.com, so the dialog won't save an emptied one and says why.
- **Close project…** asks first, then files the project under **Closed** in the list; it
  stays on screen and keeps working. **Reopen project** brings it back straight away.
- **Delete project…** asks first, naming the project. Its items, fields, views and status
  updates go with it, for everyone, and there's no undo. Draft items live only in the
  project and go with it too; the issues and pull requests on it stay in their
  repositories.

Under the **View** list in **View options**, **New view…** adds a saved view with the name
and layout (table, board or roadmap) you give it, and picks it. The rest act on the view the
list has picked:

- **Rename…** changes its name for everyone.
- **Duplicate** makes **Copy of** the view, with its layout, filter and shown fields, and
  picks the copy. The copy's shown fields follow the project's own field order, and GitHub
  offers no way to write a view's grouping or sort, so the copy starts without them.
- **Fields…** picks which of the project's fields the view shows. **Title** always stays,
  and the shown fields follow the project's own field order.
- **Delete…** asks first, naming the view. GitHub can't bring a deleted view back, and a
  project always keeps one view, so Delete is held on its last.

These project and view actions all need the \`project\` sign-in scope, and all but **New
project…** also need write access to the project itself; a menu row or button that can't
act says why. The command palette carries **New project…**, **Edit project details…**,
**Close or reopen project**, **Delete project…** and **New project view…**.

With a view on, **Layout** switches between table, board and roadmap for this visit only.
Once the layout differs from the saved one, **Save layout to view** writes it to the view,
which takes the same write access.

## Working in the table

A table view shows the board's items as rows and the view's **visible fields** as columns:
**Title** first, then the rest in the view's saved order. Fields GitHub keeps on the issue itself get columns too:
assignees, labels, milestone, repository, reviewers, and linked pull requests, each list
ending in **+N** when GitHub sent only part of it. A field an item hasn't filled in leaves
its cell empty, and hovering a cell that cuts its value short shows all of it. The header
row stays put as you scroll down, and the **Title** column stays put as a wide table
scrolls sideways. Each title carries the item's type and state glyph; with **Show archived
cards** on, an archived row reads quietly and carries an **Archived** badge.

The view's **sort** orders the rows, and each sorted column's header carries ▲ or ▼,
numbered when the sort has several keys. A view sorted only by fields the table can't
order (a multi-select, or assignees and labels) keeps the project order, and the strip
says so. A view that groups its rows by a single-select or iteration field shows each
value as a section headed by its count; click the header to fold the section away.
Grouped by any other field, the table lists every row in one run and the strip names the
field. **Group by** in **View options** belongs to boards: a table keeps the grouping it
was saved with.

{{key:up}} and {{key:down}} move between rows, skipping a folded section's rows,
{{key:left}} and {{key:right}} move between cells, {{key:home}} and {{key:end}} reach a
row's first and last cell, {{key:mod+home}} and {{key:mod+end}} the first and last row,
and **Page Up** and **Page Down** move a screen at a time. On a board field's cell,
{{key:enter}} and {{key:space}} edit it (below); on the title or any other cell,
{{key:enter}} opens the item and {{key:space}} peeks at it, as on a card (a draft shows
its notes either way); on a section header, either one folds or unfolds it. Clicking a
title opens it too.

A board field's cell (text, number, date, single-select, multi-select or iteration)
edits in place: click it, or press {{key:enter}} or {{key:space}} on it, and a small
editor opens over the cell. Type a text, number or date and press {{key:enter}} to save
it; empty the box and {{key:enter}} clears the field, and an entry the field can't take
(a half-typed number or date, or a number beyond what GitHub stores, which the editor
names under the box) saves nothing. A single-select or an iteration saves
the option you pick, and **Clear** empties it; the arrow keys move the choice, and
{{key:enter}} saves the one you're on. A multi-select saves when its editor closes.
{{key:escape}} leaves without saving, and every way out puts you back on the cell. The
write shows beside **View options** while it's on its way, then **Updating the
table…** until the re-read lands, and the cell shows GitHub's answer when it does; if the view sorts or groups by that field, the row moves
to where the new value puts it and your place goes with it. A cell that won't save says
why in a toast, with **Details** or **Copy** for GitHub's full answer. One cell saves at
a time, so the next edit opens once the last one has landed. Fields GitHub keeps on the issue
itself (assignees, labels, milestone and the rest) aren't edited here, and a cell that
can't be edited says why when you try: a sign-in or access that can't change the
board, an archived row, an organization's issue field on a pull request or draft (or on
an issue whose organization doesn't let you set it), multi-line text, or another change
still being written.

Selecting rows works the way selecting cards does: {{key:mod}}-click, {{key:shift}}-click,
or {{key:shift}} with the row keys. A range runs straight down the rows, across sections,
and never into a folded one. The selection bar, the row menu ({{secondaryclick}}, or
{{key:shift+f10}} on Windows and Linux) and every bulk verb are the board's own, worded
for rows, and **Move N rows to** lists the sections of a grouped table. In a table that
neither sorts nor groups its rows, {{key:alt+up}} and {{key:alt+down}} move the row
you're on through the project order and {{key:alt+home}} and {{key:alt+end}} send it to
the top or bottom; otherwise the **Position** rows say what's holding them.

## Working in the roadmap

A roadmap view lays the board's items along a timeline: each row keeps its title on the
left, where it stays as you scroll sideways, and draws the item on its timeline to the
right. An item with a start and a target date is a bar between them; one with a single
date is a diamond on that day; one whose target comes before its start sits at the
earlier date and says **Dates reversed**; one with neither says **No dates**. Placed by
an iteration field, an item spans its whole iteration.

GitHub doesn't say which fields a roadmap is drawn from, so **View options** does:
**Start field** and **Target field** each list the project's date and iteration fields,
plus **None**, and **Zoom** switches between **Month**, **Quarter** and **Year**. Picking
the view fills the two fields in for you: the first two date fields the view shows, else
the project's own, else an iteration field for both. Your picks and the zoom hold until
you switch to another view; switching back fills them in afresh, at **Month**, and
nothing is saved. With no field to draw from, a line above
the timeline says so, beside a button that opens **View options**.

The header's scale reads months over days at **Month**, months over weeks at **Quarter**
and years over months at **Year**. A strip under it names what's drawn down the timeline:
**Today** on its line, each iteration (of the iteration field placing the items, else the
project's first; the current one shaded and marked **Current**), and each milestone due
date on its line, several due the same day sharing one mark that names them all on
hover. **Today** in the header's corner
brings today back into view, and the command palette carries **Jump roadmap to today**,
**Zoom roadmap in** and **Zoom roadmap out**. A timeline wider than five years is cut
around today, and a line above it says so; a bar running past the cut shows an arrow at
that edge.

The keys are the table's: {{key:up}} and {{key:down}} move between rows, {{key:left}} and
{{key:right}} between the title and the timeline, {{key:enter}} opens the item and
{{key:space}} peeks at it. On the timeline, {{key:alt+left}} and {{key:alt+right}} move
the item a day earlier or later (start and target together), or to the previous or next
iteration when an iteration field places it, stopping at the first and last.
{{key:alt+shift+left}} and {{key:alt+shift+right}} move the target date alone, never to
before the start; an item placed by an iteration can't be resized that way. On the title
cell these keys say to move to the timeline first. The bar moves as you press and the
toolbar shows the write on its way; hold the keys down and GitDesktop keeps saving to
catch up with the bar. A very long hold can stop short of it, and then the roadmap
refreshes to show the dates GitHub saved. A write GitHub refuses puts the dates back and
says why. When a shift can't happen (no dates to move, a sign-in or access that can't
change the board, an archived row, another change still being written, or the roadmap
still refreshing after one) the keys say why instead. A date that is an organization's
issue field moves only on an issue whose fields you can set, and a bar moves whole or not
at all: if any date it would write can't change on that row, none of them move.
On a roadmap row {{key:alt+left}} and {{key:alt+right}} always belong to the dates, so a
Go back ({{kbd:go-back}}) or Go forward ({{kbd:go-forward}}) bound to one of them does
nothing there; the mouse's side buttons and the command palette still work.

Sections, selection, the row menu and the bulk bar work as they do in the table, and so
do {{key:alt+up}} and {{key:alt+down}} for the project order.

## Reading a card

A card carries its type and state glyph, its title, its number, and up to three assignee
faces (with a **+N** for any beyond that). A card from another repository names that
repository, so a board that spans several stays readable. **Draft** items (the notes that
live only on the board) say so, and open their text in place, with when the note was
written and when it last changed under it — hover either for the exact time. An item you
don't have access to shows as **redacted** and says so, rather than silently thinning the
board.

Open an issue or pull request from its card and it lands on its own sidebar tab. A card from the
other side of a fork's **Fork | Upstream** lens switches sides and opens there. One from
another repository opens in the app too when a clone of it is among your repositories
(a clone of your fork counts when its \`upstream\` remote points at that repository):
GitDesktop switches to it and opens the item, a pull request in the worktree that has its
branch checked out when there is one, an issue in the main workspace. A card with no
clone among your repositories opens on GitHub in your browser, and so does one whose
clone can't be confirmed in time, or turns out not to be that repository (its folder is
on a drive that doesn't answer, or its origin now points somewhere else, say). If that
check takes more than a moment, the card (or its row, in a table or roadmap) dims while
it runs and a screen reader hears that it's opening. Clicking a card or pressing
{{key:enter}} on it, and clicking a title or pressing {{key:enter}} on it in a table or
roadmap, opens it where the menu's destination row says (the row under **Open in new tab**,
when the menu has one). When that row names another of
your clones, GitDesktop confirms that checkout as you open the card, and a card it can't
confirm opens on GitHub instead; a card the menu sends to GitHub because of a fork
clone's \`upstream\` remote checks that remote again first and opens in the app when it
now can.

From an item you opened here, {{kbd:go-back}} or your mouse's back button returns to the
board on the same project and view with that card focused (its row, in a table or
roadmap), and {{kbd:go-forward}} goes forward again. When the item opened in another
repository or on the other side of the fork, Go back switches back to the board's
repository and side first. That holds after a visit to Settings or another screen too:
the board comes back on its view as saved, so any unsaved layout, grouping, date fields
or zoom you had picked on the board starts over, and **Show archived cards** is put back
as you had it, so an archived card is found again. If the board is still there but the
card can't be found, focus goes to the first card instead, when there is one (in a table
or roadmap, to a row that is still there). A screen reader is told the card is gone, or,
on a board with more to load, to load more to look for it: there the card may only sit
past **Load more**. Focus you have moved to another card or row while the board loaded is
left where it is, and a screen reader may be told nothing then.

{{key:space}} peeks at an issue or pull request card instead of opening it: a small panel
with the title, what the card is, and its dates — when it was opened, when it joined this
board, and when it last changed. Hover any of them for the exact time. **Enter** still
opens the item, {{secondaryclick}} → **Show details** is the same peek from the pointer,
and **Esc** closes it and leaves you back on the card. Drafts have no separate peek,
since their card already opens their notes, and a **redacted** card has nothing to show.

## Working on several cards at once

{{key:mod}}-click cards to pick them out one at a time, or {{key:shift}}-click for a
range down a column. From the keyboard, hold {{key:shift}} with **↑ / ↓** or **Home /
End** to extend the range from the card you started on. A plain click or a plain arrow
goes back to one card, and {{key:escape}} drops a selection of several back to none.

A range runs down **one column**: the columns are buckets of a field rather than an
order, so a {{key:shift}}-click in another column adds that card instead of drawing a
box across both. Selected cards carry a tick beside the title as well as the highlight.

From two cards up, a bar appears above the columns with what the selection can do:

- **Move N cards to** picks a column, exactly as the card menu's **Move to** does.
- **Edit fields of N cards…** opens an editor for the board's own fields (below).
- **Archive N cards…** and **Remove N cards from project…** ask first, and each prompt
  says where the cards go: with **Show archived cards** off, archiving takes them out of
  the columns; with it on, they stay in place under their new badge. A removal names how
  many drafts are in the set, since those live on this project and nowhere else.
- **Restore N cards** puts archived ones back, with no prompt, for the reason the
  single-card restore has none.
- **Clear** ends the selection and hands the keyboard back to the card you were on.
  {{key:escape}} does the same from the board or from the bar itself.

Every count is the number the verb will actually reach. A mixed selection **scopes** a
verb rather than blocking it: **Archive** over three live cards and one archived one
says **Archive 3 cards…** and leaves the fourth where it is, and a verb with nothing to
reach says so in place of its count. The command palette carries four of them
(**Edit fields of selected board cards…**, **Archive selected board cards…**,
**Restore selected board cards** and **Remove selected board cards from project…**)
plus **Clear board card selection**. There is no palette move, since picking a column
needs the menu.

{{Secondaryclick}} a card in the selection and the menu speaks for the whole set. The
rows that can only mean one card (**Position**, **Edit draft…** and **Convert to
issue…**) say **Acts on one card — clear the selection** rather than quietly acting on
the one under the pointer; **Show details** still reads the card you pointed at.
{{Secondaryclick}}ing a card **outside** the selection drops the selection onto that card
first, so the menu and the board always agree about what a click will do.

A card that leaves the board leaves the selection with it, whatever took it away — the
archived toggle, a view's filter, a refresh, or another change. The verbs act on what
the board is drawing, never on what it was drawing when you picked.

When some cards refuse a move, archive, restore, remove, or field edit, the toast counts
them and names the first reason GitHub gave, and **Details** lists each refused card by
title with GitHub's full answer, even when only one card refused.

## Setting fields on several cards

**Edit fields of N cards…**, from the selection bar, the card menu or the command
palette, opens the board's writable fields as a list of rows. Every row starts on
**Leave as is**, and a row left there is not written at all — so a bulk edit carries
exactly the fields you meant and nothing else. Each row offers three choices:

- **Leave as is** — the default. The field keeps whatever each card already holds.
- **Set to** — reveals the field's own control (options, iterations, a date, a number,
  a line of text) and writes the value you pick to every eligible card.
- **Clear** — unsets the field on every eligible card.

Beside each field name, **Now:** says what the selection holds today: the value itself
where every eligible card agrees, or **(mixed)** where they don't. It's there to tell
you what you're about to overwrite; it never decides what gets written, and a mixed
field is as editable as an agreed one.

Nothing is sent until you press **Apply** ({{key:mod+enter}} from anywhere in the
dialog), and **Cancel** or {{key:escape}} discards the whole draft without asking.
Reopening starts fresh on **Leave as is** everywhere. **Apply** says **Nothing to apply
yet** until you've drafted at least one row.

Archived cards are skipped, so the count on the button is the number of cards the write
reaches. An organization's issue field reaches fewer: it's set on issues, so its row
reaches only the issues you can set it on, says how many (**Issues only: 2 of 5
cards**), and reads **Now:** from those alone. A card with nothing left to write is
skipped and counted apart when the write lands. Fields GitHub owns on the issue itself
(assignees, labels, milestone) carry no row here. If a card refuses the write, the rest
still land and a message says how many didn't. While the write is on its way, the toolbar
says so beside **View options**, whether or not you left the dialog open.

## Moving a card

{{Secondaryclick}} a card for its menu. On Windows and Linux, {{key:shift+f10}} (or the Menu
key) opens it on the card you're on. For an issue or pull request that opens in the app,
the menu starts with **Open in new tab**, which keeps the repository you're on as a tab
and opens the item in its repository's tab, adding that tab if it has none; a middle-click
on a card does the same, though not on a table row or a roadmap bar. Next comes a row that
names where the item will open: **Open** for this repository, **Open in** and
the repository's name for a clone of another one, **Open in Upstream** or **Open in
Fork** for the other side of a fork, and **Open on GitHub** when the app has nowhere to
open it (with the reason beside it when a clone of your fork can't open it). Under it, **Open on GitHub** is always there too, unless the first row already
says it. Next, **Move to** lists the columns of whatever the board is grouped by: pick one
and the card is there straight away, with the write going to GitHub behind it. The row
matching the card's current value is ticked and can't be picked, so a move can't be sent as a
no-op; the **No {field}** column clears the field rather than setting it, and stays pickable
for a card whose stored option the board no longer offers. Your keyboard place follows the
card, so the arrows carry on from where it landed; if GitHub refuses the write, the card
returns to its old column and a message says why. A **draft** card carries no **Open** row,
since its notes already open from the card itself.

With the mouse, drag the card there instead: press it, move into another column and let
go where the line shows. The card lands in that column at the place the line marked, with
its new column written to GitHub first and its place right after. A column that can't
take the card shows no line, and letting go over it says why instead of writing. The
reasons are the ones that hold **Move to**, below, plus one of a drag's own: on a board
still paging in, a drop below a column's last card may need **Load more** first. Which
cards lift, and dragging inside a column, are covered under **Ordering a card inside its
column**.

One move at a time: while a write is in flight the menu says so in place of the columns, and
it waits the same way while **Load more** is still fetching, so a move can't cut the page you
asked for short. **Load more** waits for a move to finish for the same reason, and says so —
the two never run at once, in either order. The section is held with its reason on it when
your GitHub sign-in can read project fields but not change them, and when you don't have write
access to the board. On a board grouped by an organization's issue field, a move sets that
field on the issue, so it holds for a pull request or a draft, and for an issue whose
organization doesn't let you set its fields; a move across a selection takes only the
issues it can. An ungrouped board has no columns to move between, so its cards carry
no **Move to** section, and a card whose contents you can't see carries none either.

{{ai}}An agent connected to GitDesktop's MCP server can read this repository's boards too.
With remote writes allowed it can add, move, archive and restore cards, set their fields,
edit drafts and post status updates (see *Agent sessions*).

{{/ai}}## Ordering a card inside its column

A column's cards sit in the **project order** — the one GitHub keeps for the board itself,
shared with everyone who opens it. {{key:alt+up}} and {{key:alt+down}} move the card you're
on one place along that order; {{key:alt+home}} and {{key:alt+end}} send it to the top or
the bottom of its column. The card's menu carries the same four as **Move up**, **Move
down**, **Move to top** and **Move to bottom**, and so does the command palette for the
card you're on (**Move board card up**, and its three siblings). Your keyboard place
follows the card each time, and the board says where it landed.

With the mouse, drag the card instead: press it and move, and a copy of it follows the
pointer while a line shows where it will land. Let go and the card takes that place, and
the board says where it landed, as it does from the keyboard. A press that barely moves is
still a click, so opening and selecting cards work as before, and a press on a card in a
selection drags that card alone. Dragging works on the board layout; table and roadmap
views don't drag. {{key:escape}}, a right press, switching to another window or letting go
outside the columns cancels the drag without writing anything, and letting go on the
card's own place changes nothing.

Hold the keys down and the board keeps up: the cards move as fast as you press, and
GitDesktop writes where the card finally rests rather than every step it passed through.
The card holds its new spot until GitHub's answer is known. GitHub sometimes reports a
failure for a move it did make, so while the board is on screen GitDesktop reads it again
before saying anything: a move that landed stays where you put it with no message, and one
GitHub refused goes back, with a message saying why. It goes back with that message too
if no fresh read arrives in time, or straight away once no view on screen can check the
move: you left the board, or switched to a view that hides the card or the one it was
moved after, or one that hasn't loaded yet. If another card on the board is repositioned,
archived, restored or removed before the read, the message comes at once, and the board's
next read from GitHub settles where it sits.

A row that would change nothing is greyed out, and the keyboard says **Already first** or
**Already last** instead. Only cards that aren't archived count toward a column's ends:
the first of them can't go up, and the last can't go down, whatever archived cards sit
beyond it. On a board that's still paging in, **Move to bottom** is greyed with
**(load more first)**, and so is **Move down** on the column's last card: the rest of the
column may be in a page that hasn't arrived, so moving it past the loaded end would be a
guess. The keyboard route says the same in full — **Load more cards to move past the
loaded end**. Under a saved view that
**sorts**, the whole section says **This view orders cards by its sort** — the columns are
drawn in the sort's order there, not the board's own, so **Clear view** (or a view without
a sort) is what brings the project order back. Reordering needs the same write access and
\`project\` scope every other board write does, and waits the same way while another change
to that card, or a **Load more** page, is still finishing.

A drag keeps the same rules. A drop beside archived cards lands above them, where the line
shows it. An archived card doesn't lift, and neither does a card in a view that sorts, one
with another change still finishing, or any card on a board you can't write to: each says
why instead. On a board that's still paging in, a drop at the very end of a column, below
its last card, may need **Load more** first; every other place works.

## Editing, converting, archiving and removing

Below **Move to**, the same menu holds the rows that change what a card is. The last three
ask first, and each prompt says where the card goes:

- **Edit draft…** reopens a **draft** for rewriting: its title, its **Markdown** notes,
  and who it's assigned to — the picker offers this repository's collaborators, and
  changing it replaces the draft's assignees. {{key:mod+enter}} saves from anywhere
  in the dialog, and the card carries the new text as soon as GitHub takes it. Drafts
  only: an issue or a pull request is edited on its own tab.
- **Convert to issue…** turns a **draft** into a real issue in this repository, and swaps
  the card over to it in place — the draft's title and notes become the issue's. The swap
  lands when GitHub answers; until then the card itself dims and the toolbar says what's
  happening beside **View options**. Drafts only: anything else on the board is already an issue or a
  pull request.
- **Archive card…** takes the card out of the columns and leaves it on the project. Turn
  on **View options → Show archived cards** and it's back in front of you, with **Restore
  card** on its own menu (above).
- **Remove from project…** takes the card off this project. For an issue or a pull request
  that unlinks the membership and nothing else — the issue itself is untouched, and you can
  add it back from **Add item**. For a **draft** it's a deletion: a draft lives on this
  project and nowhere else, and the prompt says so.

When a card leaves the columns (any removal, or an archive while archived cards are
hidden), your keyboard place lands on the card that took its slot, or on the board's first
card when that column emptied. When nothing is left to stand on, focus moves to
**Add item** in the toolbar, or to the notice's **Clear view** when this view's filter is
what left the board empty. Archiving with **Show archived cards** on moves nothing: the
card keeps its slot under its new badge, and so do you. A card whose contents you don't
have access to still carries **Remove from project…**, and **Archive card…** or **Restore
card** according to which state it's in, since all of them reach it by its place on the
board rather than by what's inside it; **Show details**, **Edit draft…** and **Convert to
issue…** aren't offered there.

**Edit draft…**, **Convert to issue…**, **Archive card…**, **Restore card** and **Remove
from project…** are each held with their reason on them when your GitHub sign-in can read
projects but not change them, when you don't have write access to the board, and while
another card write or a **Load more** page is still finishing. On an archived card the
first two are held as well (above), while the restore and the removal stay live. **Show
details** is never held: reading a card's dates asks nothing of the board.

## Keyboard

The board is fully keyboard-operable: **↑ / ↓** move through a column, **← / →** step to
the next column at the same height, **Home / End** jump to a column's first or last card,
**Enter** opens the card you're on and {{key:space}} peeks at its details; on Windows and
Linux, {{key:shift+f10}} opens its menu. Hold {{key:alt}} with **↑ / ↓** or **Home / End**
and the card moves instead of the cursor (above); hold {{key:shift}} with the same keys
and the selection extends instead (above), with {{key:escape}} to drop it. Collapsing the
sidebar ({{kbd:toggle-sidebar}}) hands the board its width. {{kbd:go-back}} and
{{kbd:go-forward}} work from a card and from any row in a table layout, section
headers included, unless you rebind one to a key the board uses itself.

GitHub only. Reading a board needs the same \`project\` or \`read:project\` sign-in scope the
Projects picker on issues and pull requests already asks for; with neither, the tab says so
and offers a one-click **Reconnect GitHub…**, which requests \`project\`. Every write here
(adding, moving, reordering, editing a draft, converting, archiving, restoring, removing,
and posting, editing or deleting a status update) needs the full
\`project\` scope, so a \`read:project\` sign-in draws the board with those controls held.`,
  },
  {
    id: "discussions",
    label: "Discussions",
    group: "hosting",
    body: `# Discussions

The **Discussions** tab ({{kbd:tab-discussions}}, in the More ▾ menu by default) browses
and takes part in GitHub Discussions for the repo. (Discussions must be enabled on the
repo.)

## Read and reply

- Read **threaded conversations** — top-level comments with nested replies — and post,
  edit, delete, or hide comments with the Markdown editor. The comment box folds to a
  one-line strip and completes **@** mentions and **#** references the same way it does
  on the Pull Requests tab.
- In a Q&A discussion, **mark a reply as the answer**.
- Add **reactions**. If they can't be loaded, a line beside the discussion's own reaction
  button says so and offers **Retry**.
- **Upvote** it or its comments. The upvote chip stays keyboard-reachable while a vote is
  being recorded, or while the discussion you picked is still loading, and says what it's
  waiting on.

## Close, reopen, lock or delete

- Manage a discussion's lifecycle: **close** (as resolved / outdated / duplicate),
  **reopen**, **lock**, and **delete**. Closing or reopening posts your drafted comment
  alongside, and the menu item says so while a draft is waiting. Closing asks first:
  everyone watching is notified, and reopening puts the discussion back but can't
  unsend that. The command palette's **Focus the comment box** works here too.

## Jump through a long thread

- On a long thread, the arrow buttons by the scrollbar jump to its top or bottom, as do
  the command palette's **Jump to the top of the thread** and **Jump to the bottom of
  the thread**.

## Create a discussion

- **Create a discussion**, or **create an issue from a discussion** when a thread turns
  into actionable work (the new issue links back to it). For a long write-up,
  **Expand editor** or {{kbd:toggle-editor-expand}} grows the New discussion dialog to
  nearly the window's full height, with the body taking its spare height. Closing that
  dialog asks before discarding a title or body you've typed, whether you press
  {{key:escape}}, click outside, or use the close button or **Cancel**.

## Sign-in and loading problems

- If GitDesktop can see that your GitHub sign-in can't write discussions, the
  discussion list, the New discussion dialog, and the thread all say so up front and
  offer an in-app reconnect (or a copyable refresh command) before a write fails.
- A discussion you're reading stays on screen if a background refresh fails, with a line
  at the top saying it couldn't refresh and a **Retry**. One that fails to load says why
  and offers **Retry**, and while you're offline, one that hasn't loaded yet says it will
  load once you're back online.`,
  },
  {
    id: "releases",
    label: "Releases & tags",
    group: "hosting",
    body: `# Releases & tags

The **Tags** tab ({{kbd:tab-tags}}, in the More ▾ menu by default) manages your
repository's tags and releases — GitHub and **GitLab** releases both (the GitLab section
below covers the provider differences).

- See every tag and **create a tag** (also available from a commit in History).
- **Create a release** from a tag: set the title and notes, mark it a **pre-release** or
  **draft**, and publish. Releases show badges (**Latest**, **Pre-release**, **Draft**).
  A new tag name is checked as you type, and a **target** picker appears once you
  leave the field; a **previous tag** that doesn't exist is flagged as ignored
  (generated notes use their default range). Closing the dialog asks before discarding
  a title or notes you've typed or generated, whether you press {{key:escape}}, click
  outside, or use the close button or **Cancel**. {{kbd:focus-filter}} finds text in the
  notes, in **Write** or **Preview**. While the find bar is open, {{key:escape}} closes
  the bar first.
- **Edit a release** — revise its title and notes any time, in an editor that fills the
  dialog. When a **GitHub** release carries a \`latest.json\` updater manifest, the dialog
  offers to update the manifest's notes in the same save, so the "what's new" that
  installed apps show on update matches the release page. Emptying the notes clears
  them on the release; the manifest's notes stay as they were. {{kbd:focus-filter}}
  finds text in the notes here too, in **Write** or **Preview**.
{{ai}}- **Generate release notes with AI** — draft the notes from the commits and
  changelog between this tag and the previous one, then edit before publishing.{{/ai}}

## GitLab releases

Point the app at a **GitLab** repo and the **Tags** tab lists its **releases** alongside your
local tags (release rows carry the **Latest** badge). Open one to read the release **notes**,
who published it and when, and its **asset links** — click to open them in your browser. The
release actions work here too: **publish a release** (from an existing tag or a new one
created from a target branch/commit), **edit** its title and notes, **delete** it (optionally
deleting the tag), **upload** a file as an asset link, and **delete asset links**. GitLab has
no draft or pre-release concept and picks the latest release itself, so those GitHub toggles
don't appear.`,
  },
  {
    id: "actions",
    label: "GitHub Actions",
    group: "hosting",
    body: `# GitHub Actions

The **Actions** tab ({{kbd:tab-actions}}, in the More ▾ menu by default) is a cockpit for
your GitHub Actions workflow runs (needs \`gh\` + a GitHub remote). **GitLab** and
**Bitbucket** pipelines show here too (see below).

- The list shows recent runs with live status, refreshing while any run is active;
  loading older runs pauses the auto-refresh, and **Refresh** updates everything
  you've loaded. **Load more** at the bottom pages older runs in, all the way back
  through the repository's history, and shows GitHub's total run count while older
  pages remain. **Filter** the list from the funnel beside the search box by
  **workflow, event, status, branch, or actor** (each filter shows as a chip you can
  remove; **Clear filters** drops them all, from the chips or the command palette), or
  press **This branch** for the current branch; the search box narrows the loaded rows
  by text. Filtering by branch, event, status, or actor caps what GitHub pages at 1,000
  runs, so the count reads 1,000+ once there are more; a workflow filter alone shows
  the full count. A **Workflows** section at the top of the list shows each workflow
  with its latest run's status when that run is among the most recent (pick one to
  see only its runs), and the **Open on GitHub** button beside Refresh opens the
  repository's Actions caches, deployments, attestations, runners, and usage and
  performance metrics on GitHub.
- Click a run to see its **jobs and steps** with status and durations — a job or step
  that's still running counts its elapsed time up live.
- **Re-run all jobs**, **Re-run failed jobs**, or **Cancel** an in-progress run; a
  failed job's own row adds **Re-run job** once the run has finished, restarting
  that job and any jobs that depend on it. In a narrow pane the buttons on a job's
  row show only their icons. A pull request's checks rollup carries its own re-runs
  as well (on GitHub the failed batch, or every job of a run cancelled without
  failing; the pipeline retry on GitLab; and per-job for failed jobs on both), so a
  red or cancelled build restarts without a trip here.
- {{Secondaryclick}} a run in the list for its actions without leaving the list — the
  run is selected, so the detail pane follows. You get the same **re-run** and **cancel**
  offers, **Run workflow again…** (the Run dialog opens with that run's workflow already
  picked), **View on GitHub**, and **Copy run URL**. Only what applies to that run
  appears; if your sign-in can't push, the write actions stay visible and disabled with
  the reason. The command palette carries these too, with no default shortcut:
  **Run workflow/pipeline…** from anywhere in the tab, and re-run or cancel for whichever
  run you have open.
- A run GitHub is **holding for approval** — its gate on a first-time contributor's
  fork pull request — says so in the run, and **Approve and run** (it confirms first)
  releases it. The same offer appears above the pull request's checks list,
  and in the command palette with no default shortcut. Run approval is a GitHub feature,
  so GitDesktop offers it there only — there's no approval action on GitLab or Bitbucket
  pipelines.
- **Run workflow…** manually dispatches a workflow (one with a \`workflow_dispatch\`
  trigger) on a branch you choose. The workflow's \`workflow_dispatch\` inputs show as
  fields (a picker for a choice, a checkbox for a boolean, a text field for the rest)
  with their defaults filled in and required ones marked; anything the workflow doesn't
  declare goes in by name under **Additional inputs**, which is also where every input
  goes when the file can't be read on the ref you picked. The
  picker marks a workflow that has no \`workflow_dispatch\` trigger on the ref you picked
  as **(no manual trigger)** and won't let you choose it; if the workflow you already had
  selected turns out not to have one there, a line under the picker says so.
- Expand any job for its **logs** — or a failed run's **failed-step logs** — inline, and
  **copy** them with the button in the log's top-right corner.

## GitLab and Bitbucket pipelines

Point the app at a **GitLab** repo and the same tab lists its **pipelines** (newest first,
filterable by **event, status, branch, or actor** from the funnel, optionally scoped to
the current branch; there is no workflow filter, since GitLab has one pipeline
configuration per project), with the header CI badge tracking the
latest one. Open a pipeline to see its **jobs** (status + durations, counting up live while
a job runs); expand a job for its **log** (copyable from its corner). The pipeline actions
work here too: **Cancel** a running pipeline, **Retry** a failed or canceled one (GitLab
restarts its failed and canceled jobs), **Retry job** on a failed job's row to retry just
that job, and **Run pipeline…** starts a fresh pipeline on a branch or tag, with optional
**CI/CD variables**. The row {{secondaryclick}} menu carries the same offers, named for
pipelines. A **manual job** (one that waits for a manual trigger) shows a **Run job**
button that plays it. The **Open on GitLab** button links to the project's pipelines and
caches, environments, CI/CD settings, and CI/CD analytics.

A **Bitbucket** repo lists its **pipelines** in the same tab too, filterable by **event,
status, branch, or actor** from the funnel (again with no workflow filter), and its
**Open on Bitbucket** button links to the repository's pipelines and caches, and to its
deployments.
{{ai}}
## Debug with AI

On a failed job, **Debug with AI** reads that job's logs and streams a diagnosis: the
likely **root cause**, a concrete **fix**, and — at the end — a ready-to-paste **agent
prompt** you can hand to a coding agent to implement the fix. Copy just that prompt with
**Copy fix prompt**.

{{/ai}}## The CI badge and notifications

A small **CI badge** in the header tracks the latest run of the current branch
while that branch is on a remote; click it to jump to that run. You can also get an OS
**notification** when a run finishes: successes and failures, only the failures,
or only the successes
(**Settings → Notifications**).`,
  },
  {
    id: "findings",
    label: "Findings",
    group: "hosting",
    body: `# Findings

The **Findings** tab (in the More ▾ menu by default, with no key until you bind one in
**Settings → Keyboard**) collects what your repository's security scanning has turned up,
so you can read it without opening the browser. It covers **GitHub**, **GitLab**, and
**Bitbucket** repositories, each read the way that host publishes results.

## On a GitHub repository

- **Dependabot alerts** — every open alert, grouped by the vulnerable package. Each one
  shows its **severity**, the **affected version range**, the **first patched version**,
  and a **CVSS** score when GitHub reports one.
- **Code scanning alerts** — the open alerts the repo's code scanning tools have
  raised, grouped by the **rule** that fired.
- **Secret scanning alerts** — the open alerts for credentials found committed to the
  repository, grouped by the kind of secret, each with a **validity** chip —
  **Active**, **Inactive**, or **Unknown** — for the leaked credential.
- **Security advisories** — the advisories published on the repository itself.

Move through the list with **↑ / ↓**; select a row for its detail, then **View on
GitHub** to open it there. A Dependabot alert's detail goes further: whether the
vulnerable package is a **direct** or **transitive** dependency, a **base-metric
table** for each CVSS version the advisory carries (**3.x** and **4.0** can both be
there), the **CWEs** GitHub classified it under, and its **references** as labeled
links. The **GHSA**, **CVE**, and **CWE** ids in an alert's or advisory's detail open
their advisory pages: CWEs on MITRE, CVEs on NVD, and GHSA ids in the GitHub Advisory
Database, or on a repository advisory's own page when it has one. Hover an id to
preview the full URL.

A category that isn't reporting tells you why rather than looking empty — a category
only reads as clean once GitHub has confirmed it's switched on. When **Dependabot
alerts**, **code scanning**, or **secret scanning** is switched off for the repo and you
have repo-admin access, **Open security settings** takes you straight to **Repository
settings → Security**, where you turn that scanning on (see *Repository settings*).
**Code scanning** hedges on purpose: GitHub reports nothing whether it was never set up
or its first analysis is still running, so its card says results haven't arrived yet
instead of guessing, and keeps the settings link for either case. Advisories have no
such switch — they're only published on public repositories, so their card says just
that. When your GitHub access can't read a category, you see what GitHub said about it;
when the check couldn't complete at all, you get a **Retry**.

## On a GitLab repository

GitLab keeps findings in a **pipeline's report artifacts** rather than in a
repository-wide alert list, so the tab reads the newest **completed pipeline** for your
checked-out branch — falling back to the **default branch** when your branch has no
pipelines yet, and saying so — and splits it into **SAST**, **Secret detection**, and
**Code quality**. Scans that run in **triggered child pipelines** are picked up too, so
a parent that only orchestrates still reports what its children found. A line above the
list names the pipeline, branch, and commit the findings came from, with **View
pipeline** to open it on GitLab.

Those analyzers run on **every GitLab tier**, Free included; it's GitLab's own
vulnerability report that's Ultimate-only, so this is often the only place you'll see
findings your pipelines already produce.

Move through the list with **↑ / ↓** and select a row for its detail: its **severity**,
the **file and line**, the **scanner** that raised it, its **identifiers** (CVE, CWE,
rule keys) as links where the report gives one, each previewing the full URL on hover,
and the description. **View file on GitLab** opens that line in the file at the exact
commit the pipeline scanned. Detected secret *values* never leave the report — the raw
extract is dropped before a finding reaches the app.

Each section explains itself rather than looking clean; when one cause covers all
three — no pipeline to read yet, or one problem across every category — a single card
stands in for them:

- **Scanning isn't set up** — no pipeline was found on your branch or the default
  branch, or the pipeline published no report of that kind. **Open scanning setup on
  GitLab** goes to the project's Security configuration page.
- **The report isn't downloadable** — the job lists it but GitLab returns a 404 for the
  file; add the \`gl-*-report.json\` to that job's \`artifacts:paths\` to expose it.
- **The artifacts expired** — findings come back with the next pipeline run.
- **Nothing has finished yet** — the branch has pipelines but none has completed.
- **Your GitLab sign-in can't read** the project's pipelines or job artifacts.
- **The check didn't complete** — you get a **Retry**.

An empty section only reads as clean once a report was actually parsed, and when part
of a pipeline's output couldn't be read, a quiet line above the rows says so — a short
list is never passed off as a whole one.

## On a Bitbucket repository

Bitbucket keeps findings as **Code Insights** reports attached to a **commit**, so the
tab reads the tip of your checked-out branch — falling back to the **default branch**
when your branch's tip has no reports, and saying so. A line above the list names the
**commit** and the **ref** they came from, and links the commit where Bitbucket gives a
URL. Anything that writes Code Insights lands here, so a scanner already running in
your pipeline needs nothing extra.

Each report gets its own section, newest first, headed by its **title**, what it
covers (**Security**, **Coverage**, **Test**, or **Bug**), the **reporter** that
published it, and a **Passed** / **Failed** / **Pending** chip (or **Unspecified**
when the tool posted none). Where the report carries a link, a button beside them
opens it, named for the site it lands on (**Open on sonarcloud.io**, say) rather
than for Bitbucket, since a Code Insights link goes wherever the scanner pointed
it. Hover the button to preview the full URL. Under the header sits the report's
**metrics** (counts, durations, percentages, dates, and pass/fail flags, each
formatted for the type the report declared), and its **description** where the
report carries one.

The report's **annotations** are the rows: worst severity first, then by path, each with
its **severity**, what it reports (**Vulnerability**, **Code smell**, or **Bug**), and
the **file and line** where the report gives one. An annotation with no severity carries
no chip rather than being assigned a rung Bitbucket never claimed. Move through them
with **↑ / ↓**, across report sections as well as within one, and select a row for its
full text, location, reporter, and result. Where the scanner attached a link to the
annotation, the detail opens it the same way, named for the host it lands on (an advisory
page, the rule's own docs) and previewing the full URL on hover. A report's own link
stays with the report, in its section header.

Sections say what they are rather than looking clean. A **coverage** or **test** report
carries no annotations at all, so its section is the header and its metrics, marked as
such. When nothing has been published against the commit, the tab says so (most likely
no scanner or pipe is set up yet) and offers a **Retry**. When neither your branch nor
the default branch could be resolved, it names both; when your Bitbucket sign-in can't
read the repository's reports, it says so; and when some or all of a report's annotations
couldn't be read, a line under that section says so, so a short list is never passed off
as a complete one.

The tab fetches when you open it — use the refresh button for the current state.`,
  },
  {
    id: "bitbucket",
    label: "Bitbucket repositories",
    group: "hosting",
    body: `# Bitbucket repositories

## Connect with an API token

GitDesktop works with **Bitbucket Cloud** repositories. Connect once in **Settings →
Accounts**: create an **Atlassian API token** at id.atlassian.com, then enter your
Atlassian **account email** (not your Bitbucket username) and the token. It needs the
five read scopes \`read:user:bitbucket\`, \`read:workspace:bitbucket\`,
\`read:repository:bitbucket\`, \`read:pullrequest:bitbucket\`, and
\`read:pipeline:bitbucket\`. To also **act on** pull requests and Pipelines (below), add
the write scopes \`write:pullrequest:bitbucket\`, \`write:pipeline:bitbucket\`, and
\`admin:pipeline:bitbucket\` (pipeline variables & config). To **manage repositories** —
publish a local repo, edit repository settings, branch restrictions, default reviewers,
webhooks, or delete — also add \`write:repository:bitbucket\`,
\`admin:repository:bitbucket\`, \`delete:repository:bitbucket\`, and the webhook scopes
\`read:webhook:bitbucket\`, \`write:webhook:bitbucket\`, and \`delete:webhook:bitbucket\`.
A write fails with a clear message if the token lacks the matching scope. The token is
stored in your OS keychain — never in app files.

## Clone a repository

Once connected:

- **Clone browser** — the **Clone repository** dialog ({{kbd:clone-repository}}) gains a
  **Bitbucket** tab that lists your repositories to filter and clone. (Cloning a private
  repo uses your system git credentials, e.g. Git Credential Manager — GitDesktop doesn't
  inject the API token into git.)

## Work on pull requests

- **Pull requests** — the **Pull Requests** tab lists a Bitbucket repo's PRs; open one to
  read its **diff**, **comments**, and **build statuses**, and to act on it: **comment**,
  **decline**, **merge** (merge commit, squash, or fast-forward, with an optional
  delete-source-branch; a merge commit or squash takes a commit message you can edit
  first, see *Merge commit message* under *Pull requests*), **edit** the
  title/description (and **retarget** the destination
  branch), **approve/unapprove**, **request changes** (a true toggle — click again to
  revoke; approving also clears it), pick **reviewers** from your workspace members (the
  PR author can't review their own PR, so they never appear; the picker filters as you
  type, and a list that stops at its first 500 people says so), and flip **draft ↔ ready**
  in either direction. Its
  **line-anchored review comments** render too — grouped by file in the conversation
  column and anchored in the Files diff (see *Review comments* under *Pull requests*) —
  with reply-in-thread and edit/delete of your own thread comments (Bitbucket has no
  thread resolve/unresolve). Use
  **Create** to open a new PR (drafts included) — the create dialog also lets you pick
  **reviewers** up front (leave it empty to keep Bitbucket's default reviewers). An open PR
  also gets a **Tasks** checklist in the conversation column: **add**, **edit**, and
  **delete** tasks, **resolve/unresolve** them (a progress bar tracks completion), and jump
  to the list from an "N open tasks" chip in the PR header; a task attached to a comment
  links back to it. On a closed or merged PR the checklist is read-only. One thing Bitbucket
  itself can't do from the API: **reopening a declined PR** (so there's no Reopen button — a
  Bitbucket platform limit).

## Run and stop pipelines

- **Pipelines** — the **Actions** tab lists Bitbucket **Pipelines**; open one to see its
  **steps** with their **logs**. You can **rerun** a finished pipeline (re-triggers its
  branch), **trigger** a new one on a branch or tag (with optional variables), and **stop**
  a running pipeline. The row {{secondaryclick}} menu carries the same actions, named for
  pipelines: **Rerun pipeline** on a finished one, **Cancel pipeline** on a running one,
  **Run pipeline…**, **View on Bitbucket**, and **Copy pipeline URL**. They're in the
  command palette too, with no default shortcut. When the repo's \`bitbucket-pipelines.yml\`
  defines **custom pipelines** (\`pipelines.custom.*\`), the **Run pipeline** dialog adds a
  **Pipeline** picker — run the branch's **Default** pipeline or a named custom one, with
  the same variables.

## Insights and findings

- **Insights** — the **Insights** tab works on Bitbucket repos: the local-git charts
  (commit activity, code frequency, contributors, punch card), a **Pipelines** duration
  and success-rate chart, a **Fork activity** card listing the repo's recently active
  forks, and a **More on Bitbucket** card that links out to the
  **Commits**, **Branches**, **Pipelines**, and **Deployments** pages (these only render on
  the web). GitHub-only cards (community, traffic, dependencies, star history) stay
  hidden.
- **Code Insights** — the **Findings** tab lists the reports published against your
  branch's tip commit, a section each, with their metrics and annotations (see
  *Findings*).

## Publish or manage a repository

- **Publish a local repo** — a repo with no remote can be published to Bitbucket. From
  the sync bar's **Publish repository…** (or the not-ready panel), pick **Bitbucket**,
  choose a **workspace**, give it a name (which becomes the URL slug), and optionally a
  description, website, and private/public — GitDesktop creates the repo, adds it as
  \`origin\`, and pushes the current branch. (Bitbucket has no topics, so there's no topics
  field.)
- **Repository settings** — for a repo you **admin**, the repo ⋮ menu's **Repository
  settings** manages the Bitbucket repo: General, Default reviewers, Branch restrictions,
  Variables, Schedules, and Deployments (Pipelines), Webhooks, and a Danger zone (rename,
  visibility, transfer, delete). See **Repository settings → Bitbucket repositories** for
  the details.

## Issues and Jira

- **Issues** — Bitbucket has retired its native issue tracker (issues live in **Jira**),
  so a Bitbucket repo shows no native issues. Instead, **link a Jira project** to browse
  its issues right here (see *Jira issues* under *Issues*) — the Issues tab's empty state
  offers this directly. Private **local to-dos** still work too.

## If sign-in fails

If a Bitbucket panel says it can't sign in, your token may be expired, revoked, or
missing scopes — update it in **Settings → Accounts**.`,
  },
  {
    id: "insights",
    label: "Insights",
    group: "hosting",
    body: `# Insights

The **Insights** tab ({{kbd:tab-insights}}, in the More ▾ menu by default) is a dashboard
of repository analytics, mixing local Git history with hosted data (GitHub, GitLab, or
Bitbucket). The repository statistics, commit activity, code frequency, top contributors,
and punch card are computed from your clone: they work offline and on private
repositories, need no sign-in or token, and never meet a rate limit. **All time** reads
the whole history. The other cards read from the forge.

## Cards from your clone

- **Repository statistics** — commits, contributors, branch and tag counts, and sizes,
  plus a **Code makeup** breakdown: a language bar over a table of the top languages'
  share, lines and files, with the rest under **Other**. On a branch other than the
  default, a section below compares the two: commits ahead, contributors, files and
  lines changed, and the dates of the branch's first and latest commits.
- **Commit activity** — commits per week, and a **code-frequency** chart of additions and
  deletions over time.
- **Top contributors** and a **punch card** heatmap of commits by day and hour.

## Cards from the forge

- **CI usage** — recent run duration and success rate (GitHub workflow runs, GitLab
  pipelines, or Bitbucket Pipelines).
- On GitHub: **community health** (stars, forks, watchers, a health percentage),
  **traffic** (14-day views, clones, and top referrers — needs push access), and
  **dependencies**.
- **Star history** (GitHub) — a cumulative curve of the repository's stars by the week
  each current stargazer starred, following the board's **52 weeks** / **All time**
  toggle. Hover or arrow through the chart for a week's new stars and running total, or
  open **Show data table**. All time loads the full history page by page, with a counter
  in the card header while it loads; if a page fails, the card keeps the weeks it loaded,
  says from when, and offers **Retry**. While you're offline, it says the older weeks will
  load once you're back online. If GitHub doesn't report the star total and the history
  runs past what the 52-week view loads, the card plots new stars per week instead; the
  running total returns once **All time** has loaded every page. The tooltip and table
  label each week by the date it starts ("Week of Nov 1, 2026"), never a time of day.
- **Fork activity** — the repo's recently active direct forks on GitHub, GitLab, and
  Bitbucket: up to ten, most recent first. Each row links to the fork on its forge and
  shows how recently it has been active and its stars where it has any (Bitbucket has no
  stars); the card header counts every fork, and a footer link opens the full list on
  the forge. On GitHub, a row's **Compare** fetches that fork's ahead/behind counts on
  demand, so you can see which forks carry commits this repo doesn't.

## Links to the web

- Quick links jump to the pages best viewed on the web — GitHub's Pulse, Network,
  Dependents, and Actions (the Network graph is where forks of forks live), plus
  **Stars over time** on star-history.com for github.com repositories; GitLab's
  Activity, CI/CD analytics, and value stream analytics; or Bitbucket's Commits,
  Branches, Pipelines, and Deployments.

## Read a chart

The plotted charts (commit activity, code frequency, CI run duration, traffic, and star
history) each carry a one-line caption describing the data, with **Show data table**
beneath it for the same numbers as rows. Once a chart has focus, {{key:left}} /
{{key:right}} step through its points. The punch card is a grid instead: {{key:left}},
{{key:right}}, {{key:up}} and {{key:down}} move cell by cell, and its caption reads out
the focused cell.

## If a card can't load

The repository statistics stay up if a background refresh fails, with a line saying they
couldn't refresh and a **Retry**. If they fail to load, the panel says why and offers
**Retry**. On the board, a chart whose local read fails says so, and one line at the top
offers a single **Retry** for every failed chart. When a failed chart has nothing loaded,
that line gives the first failure's reason in board order, if known. A local chart that
fails to refresh keeps its last loaded data. While you're offline, a hosted card with
nothing loaded says it will load once you're back online.`,
  },
  {
    id: "code-todos",
    label: "Code TODOs",
    group: "git",
    body: `# Code TODOs

The **Code TODOs** tab (in the More ▾ menu by default, with no key until you bind one in
Settings) scans your working tree for the TODO-style markers left in your code comments
and gathers them in one place.

## What it scans

It searches for whole-word, case-sensitive **\`TODO\`**, **\`FIXME\`**, **\`HACK\`**,
**\`BUG\`**, and **\`XXX\`** markers in your files' comments — across both **tracked** files
and **new files that aren't ignored** (it respects your \`.gitignore\`), skipping binaries.
Very large working trees are capped at 2,000 matches.

## Finding a TODO

Results are **grouped by file** in collapsible sections. **Filter** them by typing text or
a path fragment, or narrow to one or more **markers** (show only \`FIXME\`s, say). The list
is fully keyboard-navigable. A failed rescan keeps the last results under a line saying
so, with a **Retry**.

## The detail pane

Select a TODO to see a **syntax-highlighted excerpt** of the code around that line, along
with **blame attribution** — who wrote that line, and how long ago.

The excerpt and its attribution stay on screen if a background refresh fails, with a line
saying it couldn't refresh and a **Retry**. A file Git doesn't track yet (or any file
before the repository's first commit) shows its excerpt read straight from disk, marked
*Not tracked yet*. If Git can't read a tracked file's
history, the excerpt still shows, with the reason and a **Retry**. Only when nothing can be
read does the pane say why and offer **Retry**.

From there you can:

- **Open in editor** — jump to the file in your configured editor.
- **Promote to issue** — create a private **local issue** pre-filled with the comment text
  and a \`path:line\` reference back to it; from there it's publishable to GitHub or Jira
  like any other local issue (see *Issues → Local issues*).
- **Copy \`path:line\`** — copy the file and line reference to your clipboard.

Code TODOs are ephemeral and anchored to a file and line — you resolve one by editing the
code, not by closing a record. (They're distinct from **local issues**, which are
hand-authored to-dos you track in the app; see the *Issues* section.)`,
  },
  {
    id: "agent",
    label: "Agent sessions",
    group: "ai",
    ai: true,
    body: `# Agent sessions

In the **Agent** tab a coding agent on your computer can research a question, plan a
change or edit your files, in one conversation you can follow, answer and steer. Each
conversation is a **session**. GitDesktop works with **Claude Code**, **Codex**,
**GitHub Copilot**, **opencode** and, on Windows, **Google Antigravity**. Each one needs
its own CLI, installed and signed in. The tab is there while AI features are on.

**If you know Delegate, Plan and Research:** they are now the three levels of one
session, **Research**, **Plan** and **Edit** (Edit is what Delegate did). You can change
the level in the middle of a conversation, so a plan is carried out where it was
written. Best-of-N is now **Send the same task to several agents**. Your older sessions,
plans and research are in the list (see *Sessions from older versions*).

## Start a session

1. Press **New** above the list, or run *New agent session* from the command palette
   ({{kbd:command-palette}}).
2. Say what the agent should do.
3. Pick a level: **Research**, **Plan** or **Edit**. The buttons beside it choose the
   agent, its model and how hard it thinks. The row below the box chooses where it works
   and what it may do without asking, and the line under that row says what your choices
   mean.
4. Press **Start** or {{key:enter}}.

While you write:

- **@** finds a file of the repository.
- **#** finds an issue or a pull request (on GitLab, **!** finds a merge request) and
  sends its description and comments along, up to 8,000 characters.
- **/** opens the commands: \`/review\`, \`/test\`, \`/fix\`, \`/explain\`,
  \`/refactor\`, the agent's own commands, your custom ones and its **Agent Skills**.
  Skills are read from the project and from your home folder, the shared
  \`.agents/skills\` folder included (with Antigravity, only from the project's).
  \`/goal\` keeps the agent going until something is true (see *Goals*).
- **Files and pictures** come in by pasting, by dropping them on the window or with the
  **Attach files** button, up to 50 MB each. opencode takes text files up to 256 KB and
  PNG, JPEG, GIF or WebP pictures up to 3.75 MB. An agent that runs one turn at a time,
  as every agent does in a container, takes none.

The agent opens on your **Default agent** from **Settings → AI**. The model box lists
what the agent's CLI reports. You can type another id, though Copilot and Antigravity
refuse one their CLI doesn't offer, or leave the box empty for the agent's own default.
Levels of effort a model lacks are listed with the reason. Antigravity takes its effort
from the model you pick.

## Other ways to start

- **Start from an issue** puts its description and comments beside your text. **Plan**
  and **Solve with agent** on an issue's own page do the same and set the level. Nothing
  runs until you press **Start**.
- **Start from a pull request** fetches its newest commit and starts a new worktree from
  it. If it isn't from a branch of the repository and has files that can start
  programs, such as an agent's hooks, GitDesktop names them and asks before a session on
  this computer starts. Issues and pull requests on Bitbucket can't be picked here: check
  the pull request out on its own page, then start from its branch.
- **Send the same task to several agents** gives one task to two to five agents, each in
  its own worktree. Pick an agent, a model and an effort for each. Once past sessions
  have recorded a cost, a line estimates the total from each agent's own average and
  names the agents it can't count. The sessions stand in the list one by one; look
  through their changes and keep the best (see *Finish*).

## On a schedule

Set **When** to **Once**, **Every day**, **Every weekday** or **Every week**, pick the
time, and **Start** becomes **Schedule**. Each time, a new session begins with the same
words and choices. Your schedules are listed under the box, where you can **Run now**,
**Pause** or **Delete** each one. The line under the list of sessions leads there.

- They run only while GitDesktop is open, in the tray too. A time that passed more than
  an hour ago is skipped.
- They start nothing while GitDesktop runs on its defaults after your settings were lost,
  until you've checked them (see *Settings & updates*). **Run now** still works.
- A schedule takes words only, works with one agent, starts from a branch rather than a
  pull request, and never edits your current checkout. A goal can't be scheduled.
- Nobody may be there to answer. When the agent asks, its session waits under **Needs
  you**, and that schedule starts nothing new until you answer. **Never asks** has to be
  picked again for each schedule.
- At most three scheduled sessions work at the same time. A schedule stops starting new
  ones while five of its sessions wait for you to read them or to keep or discard their
  worktree. **Run now** starts one all the same, unless the schedule's last session still
  works or waits for your answer.
- After three failed runs in a row a schedule pauses.

## Research, Plan and Edit

- **Research** reads your files and the web and changes nothing. **Brainstorm** looks
  for several directions with their tradeoffs; **Deep research** follows one in depth
  and names its sources. The result is a report you can **Copy** or, with **Save
  report**, write to \`.gitdesktop/research/\` in the repository. Committing it is up to
  you. Antigravity searches the web here but can't open pages.
- **Plan** reads your files and changes nothing. It can ask you questions. Ask for a
  plan and you get one with the approach, the files and how to test it; ask something
  else and you get an answer. File paths the plan names that aren't in the repository
  are listed at its top, apart from new files it proposes. **Create issue** turns the
  plan into a local issue, or a GitHub or GitLab one.
- **Edit** can change files.

When a plan is ready, type what should be different, or press **Start editing**. The
agent keeps the conversation and works on a new branch, or goes on in the worktree or
checkout the session already has. If it has neither, the arrow beside the button also
offers **In my current checkout** and, when a container is ready for that agent, **In a
container, as a new session**, which opens the box for a new session with the plan in it.
**Use another agent** hands the plan to a different one.

The level is in a menu under the message box of a session, so you can go from research
to a plan to edits, or back, at any time. When a change has to wait, the page says **from
the next turn** beside it.

Research and Plan are held to reading by the agent's own rules. Codex and Antigravity
can also read files outside the repository at these levels, and settings, rules, hooks
or plugins of the agent, yours or the repository's, can let some actions run without
asking. The page says so for the agent you picked. Look at what a repository brings
along before you start an agent in one you don't trust.

## Where it works

At Edit you choose the place:

- **New worktree** is a copy of the repository in a folder of its own, on its own branch
  (\`gd/session/…\`). It starts from the branch, pull request or session named beside
  it. Your files stay as they are, and the agent's changes are committed there after
  each turn. When a branch picker is shown beside it, typing while the picker is closed
  opens it and searches.
- **Current checkout** edits the files you have open. There is no extra branch, and
  nothing is committed to yours: the changes are on the **Changes** tab, for you to look
  through and commit. To show what each turn changed, GitDesktop keeps hidden snapshots
  of your files in the repository until you discard the session. They leave out what Git
  ignores, but a file you start to ignore during the session stays in them. One session
  at a time can edit in a checkout.

**Where it runs** is **This computer** or **Container**. On this computer, Codex works
inside its own sandbox, except at **Never asks**; the other agents' commands can reach
outside the session's folder once they are allowed to run.

**In a container.** With Docker or Podman, a session on any agent but Antigravity can
edit inside a container that confines it and its commands. It needs a new worktree, not
your current checkout. **Settings → AI** builds the image and sets the default. Research
and Plan only read, so they run on this computer whatever the default is. The page says
what is missing when a container can't start, with a way to **Set up in Settings…** where
that helps. An agent there runs one turn at a time:

- It can't ask, so at Edit the one permission on offer is **Never asks**, and you have
  to pick it yourself.
- It can't read a message while it works, so what you send waits for the next turn.
- After going back or forking it starts from a summary of the conversation.
- Settings, skills and commands it leaves for itself outside the session's folder are
  gone at the next turn. The conversation stays, and so do the tools \`npx\` downloaded.

GitDesktop keeps your repository's Git hooks from running on what an agent in a
container wrote, because the agent can edit hook files:

- They don't run in a container session's folder.
- In a repository where such a session has worked, they also don't run when GitDesktop
  merges a pull request, local or remote, or updates a branch in a checkout of its own
  that you don't see. In every other repository they run there as usual.
- In the separate checkout an AI review reads they never run, in any repository.

Changes inside a repository nested in a container session's folder aren't saved by a turn
or listed in **Changes**; commit them in that repository. If the agent put a repository
of its own in the place of the session's, GitDesktop sets it aside, says where, and
deletes it along with the session.

The agent image installs opencode 2, so an image built earlier asks for a rebuild (about
1 GB more to download) before opencode runs in a container. When this computer runs
opencode 2, a container session copies its opencode sign-ins in at the start, and the
conversation says so when that couldn't be done or there was nothing to copy.

A repo can also layer **extra tools** into the agent container: commit a
\`.gitdesktop/agent.Dockerfile\` (it must start \`FROM gitdesktop-agent:latest\`), and,
after you review and confirm it in **Settings → AI**, GitDesktop builds it into a
per-repo image this repo's container sessions then run in.

A CLI that is too old for a live session, or doesn't start one, can also run one turn at
a time on this computer, with much the same limits. Codex stays in its sandbox there:
the one permission on offer is **Accept edits**, but it can't ask. It changes files that
can start programs, such as hooks in \`.husky\`, without asking, and its commands are told
to stay offline. On Windows, some programs, such as Node, can still connect. The page says
so, and updating the CLI gives you the rest.

## What it may do without asking

**Permission** applies at Edit and can be changed in the middle of a session:

- **Manual** asks before each edit and command. Claude and Codex let simple commands that
  only read run without it.
- **Accept edits**, the default, changes files in its folder freely and asks before
  commands and anything beyond. Claude also runs common file commands there, such as
  \`mkdir\`, \`mv\` and \`rm\`. Codex runs commands inside its sandbox and asks when one
  has to leave it. Edits to files that can start programs, such as Git hooks and the
  agents' own settings, still ask, but commands can change some of them without asking.
  Codex asks only for those that were there when it started, and in your current checkout
  only for those in \`.git\`, \`.codex\` and \`.agents\`. The end of the turn names the
  ones that changed, except those you allowed, or says that GitDesktop couldn't check
  them.
- **Auto** lets the agent judge in your place. Claude offers it with the models that have
  it. It edits files in its folder freely, checks riskier steps itself and can still ask.
  Codex does what it does at **Accept edits**, and where it would ask you, its own
  reviewer answers instead. A request too long for the reviewer still comes to you. The
  conversation shows what the reviewer allowed or refused, and why. Your own settings for
  the agent count too. With Claude, GitDesktop adds no question of its own about files
  that can start programs, such as Git hooks and the agents' own settings. With Codex, its
  reviewer answers about those it would ask you about at **Accept edits**. The end of the
  turn names the ones that changed, except those you allowed, or says that GitDesktop
  couldn't check them. With Codex, a change into or out of Auto counts from the next turn.
  With Claude, a change to Auto can too, and the page says so.
- **Never asks** lets it reach everything on this computer. In a container it is held to
  the container.

What an agent can't hold to is said in the same menu, under the level or, when it holds
for several, under **About** and the agent's name, and GitDesktop never moves a session to
a looser level by itself. The settings, rules and hooks from *Research, Plan and Edit*
count here too.

If you lower the permission, go into or out of **Auto**, or leave Edit, commands Codex
left running in the background stop when your next turn starts.

## Answer the agent

When the agent needs an answer, a card opens above the message box, and the session
moves to **Needs you** in the list, unless you snoozed it for a set time. The Agent tab
counts those sessions, and a notification tells you when you're looking at something
else. Click it to open the session.

- **A request** shows the whole command, or the lines an edit adds and removes. The card
  says so when the agent sent no lines, or when a part of the change can't be shown.
  **Allow once**, **Allow for this session** or **Decline** it with the buttons, or with
  the numbers on them once the card has the focus ({{key:shift+tab}} from the message
  box). Some requests offer fewer answers. A long one opens in full with **Review all …
  lines** before you can allow it. The same answers are in the command palette. When
  several cards are open, they answer the one that has the focus.
- **Say why.** Type into the message box to decline with a reason. Copilot and
  Antigravity end their turn when you say no, so send the reason as your next message.
- **A question** takes one of its answers or your own words. Copilot asks in its reply
  instead of on a card.

## While it works

The conversation shows each file the agent reads, each command with its output, each
edit and what the agent says about them. Steps of the same kind fold into one line.
**View diff** on an edit opens the change in the panel beside the conversation.

- **Send a message** and it reaches the agent in the middle of its turn (**Steer**).
  {{key:mod+enter}} queues it for the next turn. Copilot can't be interrupted this way,
  nor can an agent that runs one turn at a time, so your message waits in the queue.
- **The queue** stands above the box. Reorder it with {{key:alt+up}} and
  {{key:alt+down}}, or use **Send now**, **Edit** and **Remove** on a message. After a
  stop or a failure the queue waits until you press **Resume queue**.
- **Stop** ends the turn and keeps the edits it made. On Claude and opencode, **Stop
  this command** ends one command and lets the turn go on.
- **The small meter** by the button shows how much of the agent's memory for this
  conversation is used, where the agent reports it.
- {{key:up}} in an empty box brings back your earlier messages.
- **Text that wasn't sent** waits above the box, for example when sending it failed or
  the agent finished before reading it. **Edit** puts it back into the box, and so does
  {{key:up}} with the newest one. GitDesktop keeps what you never sent for 60 days, with
  its files and comments.

## Goals

Type \`/goal\` and what has to be true, for example \`/goal all tests pass\`. The agent
then goes on turn after turn until that is met. You can begin a session with a goal or
set one later (*Set a goal for the session* in the command palette).

- A goal ends after 10 turns or 2 hours, or once its turns cost $10 or more where the
  agent reports a cost. GitDesktop looks at these limits between turns, so the last turn
  can run past them.
- A goal also ends when two turns in a row change no file, when a turn fails or can't be
  committed, when you decline a request, and when the agent needs you. The line above
  the box says why it ended.
- **Stop goal** ends it (*Stop the goal* in the palette) and lets the running turn
  finish. **Go on** takes it up again. If the goal ended because the agent needs you,
  your reply does that too. Either way it starts with fresh limits.
- A goal needs Edit and one agent, takes only words, and can't be set in a side chat.

## The side panel

The panel beside the conversation has four tabs. In a narrow window they stand in a
strip, one at a time.

**Changes** shows what the agent did: **This turn**, the **Whole session**, or what is
**Uncommitted**. It follows the agent while it works. {{Secondaryclick}} a file to open
it, see its history or blame, or copy its path. To comment, press the **+** beside a
line, or use **Comment on a line** in the bar above the diff. Your comments wait beside
the message box and go along with your next message, each with its file, line and the
text it is about.

**Terminal** ({{kbd:agent-toggle-terminal}}) is a real shell in the session's folder, or
inside its container. It keeps running, with its output, while you hide it or go to
another session, tab or repository, so a dev server you start stays up. It ends when you
keep, discard or delete the session, and when you quit GitDesktop or install an update.
For a container you choose the ports to publish before it starts. When a container still
runs after its shell has ended, the tab offers **Reconnect**, which leaves its server
and ports as they are, and **Stop container**, which frees them.

**Subagents** lists the helpers an agent started, with their steps. Antigravity doesn't
report what its subagents do. Claude starts them only at Edit.

**One agent can ask another.** During a turn an agent can ask another one you have
installed for a second opinion. The other one reads files, changes nothing and answers in
the same turn; it is stopped when that turn ends, and its provider sees what it reads.
With Codex, rules you have set can still let a command run. You allow each start on a
card, once or for the session. At Edit with **Auto** or **Never asks** an agent can
start one by itself, as long as GitDesktop is certain that the turn runs at that level.
If the agent began the turn by itself, your current pick must also be Edit with **Auto**
or **Never asks**.

- A session can have two such questions open at once and four in a turn, with four at
  once in the whole app. Each has 15 minutes.
- They stand in the **Subagents** tab. Open one to read it, stop it, discard it or write
  to it yourself. **Add to chat** puts its answer into the session's message box.
- When the other agent needs an answer from you, the session moves to **Needs you**, and
  its row names who asks.
- An agent in a container can't ask another one, and neither can one whose CLI runs one
  turn at a time.
- A goal's cost leaves out what the agent asked others.
- Turn it off with **Let agents ask other agents** under **Settings → AI**, or untick
  **Other agents** in a session's tools.

**Side chat** answers a question while the session goes on. It starts with a summary of
the conversation up to then, reads the same folder and changes nothing. It doesn't hear
what the session does later.

- Ask in the tab, with \`/side\` and your question, or by marking text in the
  conversation and pressing **Ask in a side chat**.
- **Add to chat** puts an answer into the message box of the session as a quote.
- Side chats have no row of their own. The session's row shows a mark when one has news.
  A search finds their words too: when only a side chat has them, picking the row opens
  that chat. They go when you discard or delete the session. A kept session has to be
  resumed before you can ask.

## Go back, or try another way

Every turn ends with two ways on:

- **Edit from here** goes back to before that message. It and everything after it leave
  the conversation, and your words return to the box so you can change them. In a
  worktree you can also tick **Also put the files back as they were then**, which
  replaces edits you made there yourself. In your own checkout the files stay as they
  are.
- **Fork** makes a second session that knows the conversation up to there. **Fork into a
  new worktree** starts with the files as they were after that turn, or, for a session
  in your current checkout, at your last commit. **Fork without editing** reads in the
  same folder. If you start editing there later, its branch begins at the first session's
  newest commit.

Copilot and Antigravity can't go back in a conversation or branch it, so they continue
from a summary.

## Change the agent or the model

Open the agent's button under the message box. A new model or effort counts from the
next turn at the latest. A new agent takes over with your next message, once the one at
work has finished. It gets a summary of the conversation, or remembers its own part when
it has worked here before. Requests that are still open stay with the agent that asked.

If the new agent doesn't offer the session's permission, the session goes on at a
stricter one. Where only looser ones are left, nothing changes until you pick one. MCP
servers the new agent can't use stay picked for the others. A session in a container
can't change to Antigravity.

## Finish

- **Keep** removes the worktree and leaves the work on the session's branch. With more
  than one commit you choose **Keep as one commit** or **Keep all … commits**. If the
  worktree holds files that Git ignores and you could miss, such as local settings,
  **Keep** names them and asks first, because no commit has them. For a task you gave to
  several agents, **Keep and discard … others** joins this one's commits into one where it
  can, and discards the sessions it counts. One that is still working stays, and so does
  one that changes after the question.
- **Discard** deletes the session, its worktree and its branch, unless the branch gained
  commits from somewhere else. It names the ignored files that go too. A session in your
  current checkout leaves its changes in your files, and has no **Keep**.
  In a session's own worktree, **Keep** and **Discard** both stop when another worktree is
  in that folder, or has its Git data there, and say what to do with that one first.
- A kept session offers **Create PR** (a local pull request from its branch, proposed for
  the branch the session started from) and **Delete**, which removes the conversation and
  leaves the branch. **Resume** builds the worktree again so you can go on. The row shows
  the state of a pull request on its branch.
- If a session's worktree was deleted outside GitDesktop, **Changes** says so and offers
  **Resume** too.
- If a session's folder is only partly there, **Resume** makes it complete again. When
  that would delete edits, or ignored files you could miss, it names them and stops. Move
  them somewhere else, then resume again.

Discard and Delete ask before they delete anything. A session shows its **cost** where
the agent reports one: Codex, Copilot and Antigravity don't.

When a turn fails, or you stop it, the edits it made are committed as after any other
turn. If Git refuses that commit, the edits stay in the worktree and are listed under
**Uncommitted**. Send another message to have them committed, or commit them yourself.

GitDesktop doesn't commit a turn that left conflicts, or that ended in the middle of a
merge or a rebase. The turn says so, your queued messages wait, and **Keep** refuses
until that is done. Ask the agent to finish, or resolve them yourself.

GitDesktop commits only on the session's own branch. If the agent left the worktree
somewhere else, first finish or abort any rebase, merge, cherry-pick or revert there, in
a terminal. If the worktree isn't on a branch at all, create one for the commits made
there, because switching away leaves them on none. Then switch back to the session's
branch and send a message.

**Keep** won't run while it would lose edits in the worktree. If a program held the
folder open while Git removed it, files can stay behind. **Keep** then names the folder:
move out what you need, delete it, and keep the session again.

## The list of sessions

Sessions stand in groups: **Needs you**, **Working**, **Ready for you**, **Snoozed** and
**Earlier**. {{Secondaryclick}} a row to pin it, mark it as unread or move it to
**Earlier**, and to keep or discard the session. **Snooze** puts it away for an hour,
until tomorrow or Monday, or until it needs you. With a set time it stays silent until
then, even when the agent asks you something, so pick **Until it needs you** if you want
to hear of that.

A session you have read moves to **Earlier** when nothing has happened in it for 7 days.
Pinned, unread and interrupted sessions stay, and nothing is kept, discarded or deleted
by the move. Change the time, or pick **Never**, under **Settings → AI** with **Move
finished sessions to Earlier**. **Move out of Earlier** brings one back until you move
it again yourself.

The search field looks at titles, branches, agents and numbers (\`#12\`), and at what
was said in the conversations. With the focus on a row, typing the start of a title
jumps to it.

## After a restart

You can quit or update GitDesktop while a session works. A session that was in the
middle of a turn goes on by itself at the next start, if that turn began in the last 24
hours. An older one shows as **Interrupted** and waits until you press **Continue**. So
does one whose agent you changed during that turn, or whose agent hadn't saved the
conversation yet. To decide each time, turn off **Continue sessions after a restart**
under **Settings → AI**. Messages that were still in the queue wait for **Resume
queue**.

## Sessions from older versions

The first start brings your sessions, plans and research over. They are only read, so an
older version still finds its own. If you keep one of these sessions later, GitDesktop
notes that in its old file, because the worktree is gone for the older version too. Most
stand under **Earlier**; work nobody has kept yet stands under **Ready for you**. A plan
and the session that carried it out are two rows.

An older version of GitDesktop doesn't show sessions made here, and an older session you
go on with there continues from where it was before the move.

## MCP servers

Register **Model Context Protocol** servers under **Settings → MCP servers** — local
(\`stdio\`) processes or remote (HTTP) endpoints, with environment variables / headers
and **secrets kept in your OS keychain**, never in your settings file. Edits to the
list, secrets included, apply only when you press **Save changes**; **Discard** asks
first and leaves stored secrets exactly as they were.

### Use servers in a session

Each session takes the ones you tick in its tools menu, which counts what is on
(**No tools**, **2 tools** and so on). Its first entry, **Other agents**, is GitDesktop's
own (see *The side panel*). In a running session the menu is behind the agent's button,
and a change counts from the next turn at the latest. All five agents can use them at
every level. **Codex** takes local (\`stdio\`) servers only. A server's tools ask before
they run, unless you picked a permission that doesn't. When the agent runs one turn at a
time they never ask, not even at Research and Plan. In a container the servers run
*inside* it. Each session there keeps its own downloads of \`npx\` servers, and so does a
side chat or another agent you switch to, so a server's first start takes longer. Codex
and opencode begin without it and use it once it is ready. Claude waits for it up to two
minutes, and Copilot up to three. In a live session on this computer Claude, Codex,
Copilot and opencode get the servers you ticked and none of the others in their own
settings. An agent that runs one turn at a time there can't always do that, and Codex and
Antigravity then can't use your servers; the page says which applies.

### Remote servers and allowed hosts

**Remote (HTTP)** servers are checked against your **AI allowed hosts** list: a server
already in your registry keeps working and carries a **host not allowed** badge as a
reminder, while adding a new server, importing one, or saving an edit needs its host on
the list first. Each route offers a one-click **Allow host** that adds it; the registry
browser keeps it in the row's expanded detail.

### GitDesktop as a server

**The other direction — GitDesktop *as* a server.** At the bottom of the panel, **Use
GitDesktop as an MCP server** lets any external MCP client (Claude Desktop, Cursor, Claude
Code) use *this* repo's tools. **Reads are always on and are the default**: status, log,
diffs, blame, branches, file history/read, PRs, issues, CI logs, labels, milestones,
releases, a PR's full timeline, and **project boards** (their fields, cards, saved views
and status updates). The PR, issue, and CI tools work
across **GitHub, GitLab, and Bitbucket** — they route through GitDesktop's forge layer and
dispatch by the repo's remote (Bitbucket covers PRs and pipelines, but not issues — its
native tracker is deprecated). The project tools are GitHub-only and reach this
repository's linked projects, then its owner's, resolved from the **origin** remote. If the
repo has a **linked Jira project**, a set of \`jira_*\` tools list and read that project's
issues too — the tools resolve the repo's stored link themselves, so an agent never passes
a site or project. The app itself runs as a stdio server, so an agent can understand a repo
without changing it: on macOS and Linux that's the app binary directly, or the AppImage
file when you run GitDesktop from one (a Personal config embeds its absolute path), and on
Windows a dedicated update-safe \`gitdesktop-mcp\` copy (so running servers never block
app updates).
**Copy** the snippet and paste it into your client's config, or hit **Write to
.mcp.json** to merge the \`gitdesktop\` entry into the open repo's \`.mcp.json\` for you —
existing servers are preserved, and you're asked before an existing GitDesktop entry is
replaced. Or **install it globally** for **Claude Code** or **Copilot** — a per-client row
for each adds the \`gitdesktop\` entry to that client's user config (so it's in *every*
project, no per-repo file) via the client's own CLI, with a project-aware \`--repo\` so the
single entry follows whatever repo you open. Each row shows its **live state**: already
installed and pointing at the current launcher, or pointing at an older install (a one-click
**Reinstall** switches it over) — with **Remove** to take it back out, no confirmation needed.
An installed row also reads out the entry's **permission tier** (e.g. *Installed (local +
remote writes)*, or *read-only*), and once you change the permission checkboxes so they no
longer match the installed entry it flags the mismatch and offers **Reinstall** to apply the
new selection.
Two toggles shape what gets written: **Shareable entry** swaps machine-specific
absolute paths for portable \`\${GITDESKTOP_BIN:-gitdesktop-mcp}\` / \`\${CLAUDE_PROJECT_DIR}\`
ones a teammate can commit (they point \`GITDESKTOP_BIN\` at their own launcher, or keep
\`gitdesktop-mcp\` on their PATH), and **Allow write tools** adds \`--allow-write\` so an agent
can also **create**, **comment on**, set the **status** of, and **approve** *this repo's*
local PRs — and create, comment on, and set the status of its **local issues** — GitDesktop's
own app-data review artifacts (nothing is pushed). An agent that approves can name the
commit it reviewed: it is refused when the branch is on another one, or when the PR isn't
open.

### Launcher and AppImage paths

To make the bare launcher command actually resolve in a terminal (so the **Shareable
entry** works with no hardcoded path and no \`GITDESKTOP_BIN\`), use the **Command-line
launcher** at the bottom of the disclosure: **Add to PATH** puts the launcher's folder on
your user PATH on Windows so \`gitdesktop-mcp\` resolves, or symlinks \`gitdesktop-mcp\` into
\`~/.local/bin\` on macOS/Linux (open a new terminal afterward on Windows), and **Remove**
undoes exactly that — no admin needed either way. On Windows, **Add to PATH** also
replaces an entry for the app's install folder that an earlier version added.

If you run GitDesktop from an AppImage, a Personal config, a global install and the
\`gitdesktop-mcp\` link all name the AppImage file. After you move or rename that file,
open GitDesktop from its new place and set up the ones you use again.

### Let agents write

Writes escalate through **four separate flags**, each unlocking one tier — enabling one
never grants another, and every flag is **off by default**, so read-only stays the default.

Beyond \`--allow-write\` (local PRs and issues, above), **Allow remote write**
(\`--allow-remote-write\`) lets an agent make **real forge writes** in this repo under your
authenticated identity (GitHub \`gh\`, GitLab \`glab\`, or a stored Bitbucket token):
**create, merge, update**, and **close/reopen** pull requests, **create, extend, or
dissolve** a GitHub PR stack, toggle **draft** state, **request reviewers**, **edit**
and **create labels**, set **assignees** (on issues and PRs), **approve**, **request
changes**, or **withdraw** either, **start**, **reply to**, and **resolve** review
threads, add or remove **reactions**, **rerun/cancel/dispatch** CI, **create/update
releases**, **create, comment on, close/reopen**, and set the **milestone** of issues,
and, on GitHub, edit **project boards** (**add** this repo's issues and PRs or new
drafts as cards, **move**, **archive** or **restore** cards, set their **fields**,
**edit drafts**, and post **status updates**) and **create, comment on, answer, and
close/reopen discussions**. An agent can set text, number, date, single-select and
iteration fields, and setting **Status** moves a card between columns on a board grouped
by Status. One caveat: **creating** a pull request pushes its head branch first, so it
additionally needs \`--allow-git-write\` (below). A **merge** can carry its own commit
message, a title and an optional description. On GitHub and GitLab it is sent with the
head commit it was written for, and the merge is refused if the pull request has moved
on. A GitLab squash that also writes a merge commit takes a second pair for that commit.
The same flag also unlocks the linked Jira project's write \`jira_*\` tools —
**comment**, **close/reopen**, **create**, **assign**, **log work** (a Jira duration
such as \`2d 4h\`, with an optional note), and **update** (due date, priority, labels,
and the original and remaining estimates) its issues. Issue writes cover GitHub and
GitLab (not Bitbucket); discussions and project boards are GitHub-only; PR comments
cover all three. PR comments an agent posts carry a small **Posted by GitDesktop**
footer so they're identifiable as automated, and on the read side an agent can pull a
pull request's full comment set — the conversation, review summaries, and the file:line
review threads. A board open in the app picks up an agent's project change on its next
refresh: when you switch back to the app or reopen the board, once its data is over a
minute old.

**Allow git write** (\`--allow-git-write\`) is a further, independent tier for **recoverable
local-git mutations** of the bound repo — stage/unstage, commit (and undo the last commit),
create/checkout/rename branches, push/pull/fetch, stash push/pop/apply, merge, rebase,
revert, cherry-pick, and tags — plus two always-on reads it pairs with: list stashes and
preview a merge's outcome. On top of that, **Allow destructive** (\`--allow-destructive\`,
which requires \`--allow-git-write\` too — on its own it grants nothing) unlocks the
**irreversible** operations: delete a branch, discard changes, reset, force-push (with
lease), delete a remote branch, drop a stash (by the sha that list stashes reports), delete
a tag, and drop commits on a guarded rebase pull. Agent-session branches
(\`gd/session/*\`) are refused by the branch-mutating tools; push and force-push refuse
one, whether named or checked out, and it can't be a pull request's head. Push and
force-push also refuse a push that would land on a \`gd/session/*\` branch through another
branch, and a push of a branch into the local branch it tracks. An in-flight
agent session is never broken: these tools, and Push or Publish in the app, never
publish its branch. A branch marked **Keep local** is refused the same way: push,
force-push and pull-request creation won't publish it, and none of the three pushes to a
remote configured as a mirror.

### AI generation recipes

The server also exposes GitDesktop's own **AI generation recipes** (always on, no flag):
\`generate_commit_message\`, \`generate_pr_description\`, and \`generate_branch_name\` each hand
the agent the *same* fully assembled context and prompt the in-app feature builds — the
staged or branch diff (with the same low-value-file budgeting), recent commit subjects as a
style reference, and your repo and global instructions, with your AI-ignore patterns
(global and \`.gitdesktop/aiignore\`) applied. They refuse while your settings can't be
read, or were lost and not checked yet, so files you keep from AI aren't handed over. The
tools don't call a model; the agent completes the returned prompt with its own inference,
so you can trigger GitDesktop's generation from any client. The same three recipes are
also exposed as native **MCP prompts** (\`commit-message\`, \`pr-description\`,
\`branch-name\`) — the slash-command-like primitive many clients surface — each handing
your model the assembled prompt to complete.

### Find and import servers

New to MCP? **Browse** opens the official Model Context Protocol registry right in that
panel — search it and add a server in a click; it arrives **disabled** for you to review
and enable. You can also reach it from the command palette (*Browse MCP registry*). Each
result carries signals to vet a server first — **GitHub stars** and last-updated, weekly
**npm installs**, deprecation status, and (when you expand it) the source repo plus exactly
**what it runs or connects to** and which secrets it needs. Toggle between two sources: the
**official registry** and **GitHub** (repositories tagged \`mcp-server\`, ranked by stars).
GitHub results are rougher — ones with a manifest add cleanly, the rest arrive marked
*needs setup* for you to finish.

Already have servers configured? Use **Import** in that panel to pull them in from the
open repo's \`.mcp.json\` or your global Claude config — you pick which ones, they arrive
**disabled** for you to review, and any secret-looking values are moved to your keychain
when you save. A server whose secret can't be stored there is held, with the reason on its
row. Nothing is inherited automatically; the source files are left untouched.

### Servers per repository

Each server is **scoped** either **Global** (every repo) or to **one repo** — import sets
this from where the server came from, and you can change it when editing. The panel groups
the list accordingly, and a repo-scoped server only appears in that repo's session picker,
so the registry stays tidy as it grows.

When you open Settings **with a repo active**, each global server's row shows a per-repo
control: **On** (available and pre-selected here), **Optional** (available but off by
default), **Off** (not offered in this repo), or **Default** to follow its global setting.
That lets you keep a shared server on in one repo and off in another without touching the
others.`,
  },
  {
    id: "ai",
    label: "AI & automations",
    group: "ai",
    ai: true,
    body: `# AI & automations

GitDesktop uses AI for commit messages, branch names, PR titles/descriptions, issue and
release drafts, PR reviews, CI debugging, and agent sessions. It's entirely optional and
configured in **Settings → AI**.

## Providers

Bring your own model:

- **Anthropic, OpenAI, Google AI Studio, OpenRouter, Ollama Cloud** — paste an API key
  (stored in your OS keychain, never in app files). Google AI Studio is Gemini: save
  the key and the model picker fills with your live Gemini catalog.
- **OpenAI-compatible** — any endpoint that speaks the OpenAI API, with one-click presets
  for **Vercel AI Gateway, DeepSeek, Mistral, and Z.ai (GLM)**.
- **Ollama (local or LAN)** — a local model (your code never leaves your machine), or one
  running on another machine on your network — set its URL in Settings.
- **Claude Code, Codex, GitHub Copilot, opencode, Google Antigravity CLIs** — *keyless*:
  they reuse your existing CLI login, with no API key (Antigravity signs in with your
  Google account in \`agy\` itself, and GitDesktop never reads its credentials). Pick
  **opencode**, **Codex**, **GitHub Copilot**, or **Google Antigravity (CLI)** and the
  model picker fills from the CLI's own catalog (opencode's custom providers included);
  opencode, Codex, and Antigravity start on your account's default model.
  opencode's own hosted catalog includes free models that need no sign-in. The
  CLI agents also power agent sessions, where they can change files, and can
  read repo files for deeper reviews. They also drive **generation** (commit messages,
  PR descriptions, and the rest): pick one under the AI provider or review model in
  Settings. Generation runs the CLI per request, so it's noticeably slower than an
  HTTP provider and draws on your plan's quota; the agent only completes the prepared
  prompt and never explores the repo on the generation path. Codex is the exception: it
  has no prompt-only mode, so it may still read files in the repo (read-only sandbox).
  In a project with a \`.codex\` folder it starts in an empty folder outside the project,
  with the prompt GitDesktop prepared and the project's \`AGENTS.md\` files, or
  \`AGENTS.override.md\` where a folder has one, up to 32 KiB in all.
  GitDesktop runs opencode 1.x and 2.x (2.x from 2.2.0,
  tested with opencode 2.2.0 to 2.3.2), and an opencode it can't run is named, with the
  version it reports, in **Settings → AI**, the PR review panel, and **Settings → About**
  before any run. On Windows, opencode doesn't start while the repository's top folder
  holds a program file named like a tool opencode uses, such as \`git.exe\`, and the
  message names the file to remove or rename; a session in a container still starts.
  Google Antigravity runs on Windows only in this release and needs agy 1.5.20 or newer;
  an older agy, or another operating system, is named in the same places. Each
  Antigravity run draws on your weekly Antigravity quota, and its effort comes from the
  model you pick (one whose name ends in low, medium, high or xhigh).

You can set **separate models** for generation (commit/PR messages) versus review. Toggle
**Use a different model for security audits** under the review model to give audits their own
provider/model — e.g. a stronger model for audits and a faster one for general reviews.
Left off, security audits use the review model. The choice applies to both automated audits
and the **Security audit** button on a PR; picking a model in the PR panel still overrides
both for that one run.

**Default agent.** Under **Agent sessions**, *Default agent* decides which CLI new
sessions open on. On **Auto** they follow the AI provider above whenever it's an agent
CLI (and start on Claude when it isn't), so choosing Codex as your provider starts your
sessions on Codex too. Pick an agent explicitly to pin it whatever the provider is.
Either way it's only the starting point: each session can pick another. The same group
holds **Continue sessions after a restart**, **Let agents ask other agents**, **Move
finished sessions to Earlier** and the isolation new sessions start with (see *Agent
sessions*).

**Custom & LAN servers — allowed hosts.** To reach an Ollama or OpenAI-compatible server
that isn't \`localhost\` (a box on your network, or a self-hosted endpoint), enter its URL in
Settings → AI and add its host to the **Allowed hosts** list — or click **Allow host** on the
prompt that appears next to a not-yet-permitted URL. Built-in providers and \`localhost\` are
always allowed; every other host must be on your list, which GitDesktop checks before each AI
request so it never reaches a server you didn't authorize.

## Generation

AI streams into the same inputs you'd type in, so it's always editable: **commit
messages**, **branch names**, **PR titles and descriptions**, **issue drafts**, **release
notes**, and **repository descriptions**. With Codex and Antigravity the whole draft
arrives at once.

The dialogs that draft an issue, a pull request, or release notes keep generating after
you close them before any of the draft has arrived. Close one with nothing typed and
nothing generated yet, and the run still finishes: a toast announces the draft when it
lands, and its **View** action brings the dialog back with the draft in place. Once
there's text to lose, closing asks first: **Keep editing** leaves the run going, and
**Discard draft** stops it, so no draft and no toast follow. Switching repositories
discards a draft that's still in flight, since it belongs to the repository it started in.

A repository description generated in **Repository settings** keeps running across a
repository switch, held for the repository it started in. Close that dialog while it
runs and a toast tells you when the description is ready; **View** reopens it on
**General**, and from another repository it names the one to switch back to.

## Instructions & privacy

- **Instructions** steer AI generations and reviews: set **global** instructions in
  Settings (e.g. "Follow Conventional Commits") and project rules in a per-repo
  \`.gitdesktop/instructions.md\`; the two are used together.
- **AI-ignore patterns** keep sensitive or noisy files (lockfiles, vendored folders) out
  of the AI's context while still committing them normally — global in Settings, or
  per-repo via \`.gitdesktop/aiignore\`. A model that reads your repository itself isn't
  limited by them: an agent session, a review with **Agentic review** on (see *Pull
  requests*), or Codex, which can read files for a draft too. They're \`.gitignore\`
  patterns: \`secrets.env\` hides that file at any depth, \`/secrets.env\` only the copy
  at the repo root, \`node_modules\` or \`vendor/\` a folder wherever it sits, and
  \`docs/*.log\` just that folder's logs. A \`!\` line puts back something a broader
  pattern hid — to spare a file inside an excluded folder, exclude the folder's
  *contents* (\`vendor/*\`, not \`vendor/\`), since git never re-includes below an
  excluded directory. Your global patterns are applied last, so a repo's committed file
  can never re-expose what you excluded yourself.
  While patterns are set, any part of a diff whose file can't be identified is kept
  from AI too, so outside an agentic review GitDesktop puts no part of a diff into a
  draft or review prompt without checking it against them.
  No need to hand-edit the file: {{secondaryclick}} a changed file → *Exclude from AI*
  (the file, its folder, or its file type — or a multi-selection) appends to
  \`.gitdesktop/aiignore\`, creating it if needed — an anchored line (\`/src/config.ts\`,
  \`/vendor/\`) for exactly the file or folder you picked.
- **See what your patterns hide.** The repo ⋮ menu → *Manage files…* has an **AI
  excluded** tab (also a command palette entry of its own, **AI excluded files**,
  which opens straight onto it). It lists every tracked or untracked file the
  patterns hide right now, plus any file whose name can't be read as text: those
  are always kept from AI, in their own always-hidden row. Rule-hidden files are
  labelled with the rule that decided them and whether it came from **Repo**
  (\`.gitdesktop/aiignore\`) or **Global** (Settings). Untracked files your
  \`.gitignore\` already hides aren't listed, since the diffs GitDesktop sends never
  include them.
  Above the list are your rules in evaluation order with how many files each one
  hides; click a rule to narrow the list to its own matches. A \`!\` line that
  decides nothing is flagged right there, and where an earlier rule excludes the
  folder it sits in, the flag carries the fix (exclude \`dir/*\` rather than
  \`dir/\`). Select files and **Remove** the rules behind them — repo rules are
  deleted from \`.gitdesktop/aiignore\`, so commit the change to share it; global
  rules leave your Settings patterns and stop applying in every repository. Going
  the other way, the **Tracked** tab's **Exclude … from AI** hides a whole selection
  in one step. If your AI settings can't be read, the **AI excluded** tab says so and
  offers **Retry**.
- **AI text leaves out your folders.** In commit messages, pull request text, reviews,
  plans and research reports, a file is named from the project down (\`src/cart.ts\`) and
  your home folder reads \`~\`. Code blocks normally stay as the AI wrote them.
- **Hide AI features** (Settings → General) hides the AI surfaces (finished AI activity
  in the activity dock and notification inbox included), mutes AI desktop notifications,
  and pauses your automations — nothing new runs or posts while it's on. Your
  configuration and rules are kept, and automations start again when you turn AI
  features back on.

## Automations

**Automations** (Settings → Automations, and per-repo via the repo ⋮ menu → *Automations…*)
run an AI action automatically at a point in your workflow — so a routine review happens
without you asking. It's a **lifecycle grid**: one section per moment — *On commit*, *On pull
request opened*, and *On new commits to a reviewed PR* — with **AI code review** and **AI
security audit** as toggles under each. There's no "add a rule" — a given moment × action
exists at most once, so you can't create conflicting duplicates. Reviews use the review model
from the AI section (security audits use the dedicated audit model when you've set one); PR
results are posted as a comment, commit results open from their notification row, and from
**Automation history** whatever your **Notify on** choice for **Automation results** is.
**Review draft PRs when created** (off by default) controls draft handling:
left off, a draft PR gets its automated first review when it's marked ready for review, not
at creation — marking it ready **in GitDesktop** always fires that first review, while a
draft readied elsewhere is picked up by the background catch-up poller within its window.

- **Branch conditions.** Each enabled action can be scoped to branches: *only these branches*
  (include globs) and *except these* (exclude globs — an exclude always wins; an empty include
  means all branches). For the PR moments, a **Match against** selector picks *Source branch*,
  *Target branch*, or *Either branch*. A **Try a branch** field tells you live whether a branch
  would run, and names the exclude that skips it. Glob syntax matches branch rules — \`*\` within
  a path segment, \`**\` across \`/\`, \`?\` one character, \`{a,b}\` alternation.
- **Save / Discard.** Both surfaces edit a draft (no per-toggle autosave): the repo dialog
  behind Cancel / **Save changes**, and Settings behind **Save changes** / **Discard**, where
  Discard asks first.
- **Per-repo overrides.** The repo dialog shows the **effective** state (global defaults merged
  with this repo's overrides), badges each overridden cell as *Overridden*, and can enable an
  action that's globally off. **Reset to global defaults** drops every override so the repo
  inherits again.

On new commits to a reviewed PR only re-reviews PRs you've already reviewed in that mode, and
cancelling an auto re-review dismisses that commit so it won't run again on restart — a genuinely
new commit still triggers. On pull request opened also catches up your own PRs opened outside the
app (via the CLI, the web, or a bot) that never got their initial review — a non-draft PR of yours
opened in the last two weeks and not yet reviewed gets one automatically on the next poll. Existing rules from the older flat list are migrated automatically on
first load; any duplicates are merged and disclosed once with a toast.

## Automation history

**Automation history…** (the repo ⋮ menu, or the *Automation history* row at the bottom of
the activity bell) is this repository's decision log. It opens on the repository's effective
configuration, one line per moment, then lists every recorded decision, newest first.

- **Skips are recorded too.** Each line names the action it belongs to and what came of it:
  posted as a comment, review saved, skipped because branch conditions didn't match, already
  reviewed, a draft while draft reviews are off, skipped because the pull request's head
  commit changed before the review ran, handed off to another review run, failed (with
  the error), timed out, cancelled, or didn't settle (the app closed mid-run, or another
  instance owns the run and will still post). When a moment is switched off entirely,
  nothing is recorded for it, and the configuration lines at the top say so.
- **Repeats read as summaries.** A decision that recurred coalesces into one row with its
  count — "Skipped 23 commits — branch conditions didn't match" for a run of commits, or
  "(seen 4×)" for a pull request checked again.
- **Pull request rows open their pull request** on click or Enter; a commit row with a
  stored result carries a **View result** button that opens it, and markers are text. The
  arrow keys walk the whole list.
- **Pausing is logged.** With an automation enabled, turning **Hide AI features** on
  records *Automations paused*, and turning it off records *Automations resumed*, so a
  quiet stretch in the log carries its own reason. While GitDesktop runs on its defaults
  after your settings were lost, automations stay paused and a line at the top of the log
  says so.

The command palette ({{kbd:command-palette}}) can also run your enabled automations
against the pull request you currently have open, without waiting for the next trigger.
It needs a pull request in view to have a target, and it confirms before starting, since
the result posts as a comment on that pull request.`,
  },
  {
    id: "hooks",
    label: "Git hooks",
    group: "git",
    body: `# Git hooks

**Git hooks…** (in the repo ⋮ menu) manages the scripts in your repo's \`.git/hooks\` —
the small programs Git runs at points like *before commit* or *before push*. When
\`core.hooksPath\` points Git at another folder, the dialog works there and names it.

## Edit, enable or delete hooks

- See every hook with its state (active / disabled / inactive) — the list is
  arrow-navigable — and **edit** it in a built-in editor.
- **Enable or disable** a hook without deleting it, or delete it outright. To skip the
  pre-commit and commit-msg hooks for one commit and leave them enabled, use the arrow
  beside **Commit** (see *Committing*, under *Changes, diffs & commits*).

## Start from a template

- **Templates** give you a one-click starting script for any of the standard hooks
  (pre-commit, commit-msg, pre-push, …). The pre-push **Block pushing WIP commits**
  template stops a push carrying WIP, \`fixup!\` or \`squash!\` commits, checking only the
  commits not already on the destination remote as this clone last fetched it, and
  refuses a push whose commits it can't list.

## The terminal push guard

- The **terminal push guard** for branches marked **Keep local** is installed from a
  kept-local branch's context menu (**Block terminal pushes too…**) or the command
  palette (*Terminal push guard…*), not from here. It's a pre-push hook that stops
  \`git push\` for a kept-local branch{{ai}}, in a terminal or in an agent's own
  shell{{/ai}}. It covers this clone only, and \`git push --no-verify\` skips it. Once
  installed it's listed here like any other pre-push hook, so editing, disabling or
  deleting it here changes the guard too. While it's active, its row reads **Managed by
  GitDesktop**, and **Save**, **Disable** and **Delete** on it ask first.

## Changed, unreadable and linked hooks

- When a hook changes on disk while it's open, the dialog catches up the next time it
  reads the script (when you select the hook, after you save, enable or disable one, or
  when you switch back to the app): an unedited script shows the new text, and an edited
  one keeps your edit and offers **Reload**. A hook whose script can't be read
  when you select it shows the reason and a **Retry**. **Save**, **Disable** and
  **Enable** stop with a notice when the terminal push guard was added or removed since
  the list loaded, and GitDesktop never writes through a link: **Enable** and **Disable**
  on a hook that is a link stop and say so, as does **Save** when the active hook is a
  link. **Delete** removes a hook's active and disabled copies together. A copy that is a
  link is removed as a link, so a file it points to elsewhere stays.

## Hook managers

- If your repo uses a hook manager — **husky**, **pre-commit**, or **lefthook** —
  GitDesktop detects it, opens its config, and can run the right install/update command
  for you.`,
  },
  {
    id: "tasks",
    label: "Tasks",
    group: "app",
    body: `# Tasks

Save your own scripts — a release or build flow, say — and run them from inside
GitDesktop, without dropping to a terminal. Open the **Tasks** tab from the **More ▾**
tab menu (its place by default), or from the command palette ({{kbd:command-palette}}).

## Turn on tasks

- **Turn it on first.** Running scripts is off until you enable it — the Tasks tab has an
  **Enable task running** button. Your saved tasks live in GitDesktop's own data on this
  machine and are **never read from a repository**, so opening or cloning a repo can never
  add or run one.

## Create a task

- **Add a task.** Give it a name, an optional one-line description, and pick an
  interpreter — **PowerShell**, **cmd**, **Git Bash**, **bash / sh / zsh**, **Node**,
  **Deno**, **Bun**, **Python**, or **Ruby** (the editor shows which it detected on your
  machine, and where). Then
  either **point it at an existing script** in the repo (it runs the live file, so edits
  take effect on the next run) or write one **inline** — the script's contents, written
  in your chosen interpreter's language (shell for PowerShell or bash, JavaScript for
  Node, and so on).{{ai}} With an AI
  provider connected, **Generate** writes an inline script from a short description, and
  **Analyze with AI** reads the script and fills in the name, description, and the
  arguments it accepts.{{/ai}} Either way it runs in the open repository's folder.

## Choose where a task shows

- **Available in.** A new task belongs to the repository you have open. Switch
  **Available in** to **All repositories** for one you want everywhere (a general
  cleanup script, say), and switch it back at any time from the same editor. For an
  all-repositories task, choosing a script file saves its full path, so it runs the
  same file wherever you are. Switching a task from this repository to **All
  repositories** does the same for a relative script path, and **Keep relative**
  under the field undoes it. Tasks you saved before this choice existed stay
  available in every repository.
- **Tasks from your other repositories.** They stay listed in a collapsed **Other
  repositories** group, each with the repo it belongs to, so nothing you saved goes
  missing. A task's **⋮** menu there offers **Edit** and **Delete**; **Run** waits until
  you open the repository that task belongs to, which its row and the menu both name.

## Give a task arguments

- **Arguments.** A task carries default **arguments** (e.g. \`--preview\`; quote values with
  spaces), and you can **document the arguments** the script accepts — each with a short
  description, like a CLI's \`--help\` — shown as a reference wherever you set arguments.

## Run, stop and rerun

- **Run it.** Click a task, or use **Run a task…** from the command palette. A
  confirm-gated run shows the arguments prefilled and lets you **adjust them for that run**
  (the saved task is untouched) — press {{key:enter}} to run. Runs happen in an **interactive**
  terminal, so a script that prompts you — the next version to release, a yes/no — works,
  and output keeps its colour. **Stop** ends a run and the processes it started; **Rerun**
  starts a fresh one with the same arguments.

## Follow running tasks

- **One run per folder, and it keeps going.** Each repository folder runs one task at a
  time, and a linked worktree counts as a folder of its own, so a build in one worktree and
  a test in another run side by side. A run keeps going, with its output, while you switch
  to another tab or repository; that folder's **Tasks** tab shows it again when you return.
- **Runs in the Activity dock.** The header's **Activity & notifications** bell lists each
  running task under **In progress**, with how long it has run, a **Stop** button (it reads
  **Stopping…** while the task stops), and the repository's name when it runs outside the
  folder you have open; two folders with the same name show enough of their paths to tell
  them apart. Click the row, or press {{key:enter}} on it, to open its folder on the
  **Tasks** tab; its {{secondaryclick}} menu has **Open in new tab** (a middle-click does the
  same) and the row's **Stop** or **Dismiss**. A run that finishes while its Tasks tab isn't showing stays in the list,
  marked exited, failed or stopped, until you open that Tasks tab or dismiss the row.
  While finished runs are listed, the bell shows a check with how many there are; in a
  narrower window the header's bell moves the count to its hover text, and the runs stay
  in its list.

## What stops a task

- **Quitting and updating.** While a task is running, quitting from GitDesktop's tray, its
  macOS menu, or its window with the tray option off, or installing an update, asks first
  and names what is still running. Going ahead stops every running task and terminal. With
  the tray option on, closing the window only hides GitDesktop, and everything keeps
  running. Quitting from the macOS Dock or logging out stops running tasks without asking.
- **Deleting or moving a folder stops its task first.** Removing a worktree (also when
  promoting one or in **Clean up branches**), renaming a worktree, moving a repository
  folder to the trash, or removing a submodule first stops a task running inside that
  folder, and the dialog names the task. If the task can't be stopped, the folder
  stays as it is and the app says why. When git is certain to refuse a removal
  (such as uncommitted changes, a lock, a submodule inside, or, for a submodule, a merge
  or rebase in progress in the repository holding it), the task keeps running; when the
  app can't tell, it stops the task first. A forced remove, where the dialog offers one,
  stops it first too, unless it can't go ahead because another worktree is in the folder
  or, when you remove a worktree, has its Git data there.{{ai}}
  Keeping or discarding an agent session stops a task running in its worktree first. A
  **Keep** that is certain to be refused leaves the task running, for example when it
  would lose edits or when the worktree is on another branch, and so does a **Discard**
  while another worktree is in the session's folder or has its Git data there.{{/ai}}

## Before a task runs

- **Which file it runs.** A task pointed at a script in the repo names the **exact file**
  it resolved in this repository, in the confirmation and again in the running task's
  header, and says so when that file isn't there.
- **Confirm before running.** Each task can ask for confirmation first (on by default) —
  turn it off per task once you trust it (it then always runs its saved arguments). Even
  then, a task pointed at a script in the repo confirms its **first** run in each
  repository, so a path that resolves differently from repo to repo gets a look first.
  Starting a task while another is still running in the same folder asks before it replaces
  it (a run in another folder keeps going): the prompt starts on **Cancel**, and
  {{key:enter}} in its arguments field won't stop the running task, so choose
  **Stop & run** to replace it. The new run starts once the old one has stopped; if it
  can't be stopped, it keeps running and the new one doesn't start.`,
  },
  {
    id: "keyboard",
    label: "Keyboard & navigation",
    group: "start",
    body: `# Keyboard & navigation

GitDesktop is built to be driven from the keyboard. The shortcuts below show your current
bindings (formatted for your platform) — rebind any of them in **Settings → Keyboard**.

- **Command palette — {{kbd:command-palette}}.** Search and run any action available right
  now. The fastest way to find a feature when you don't know where it lives. While a dialog
  or a confirmation prompt is open, only that dialog's own shortcuts respond (zooming the
  app still works); the rest, the palette and the repository switcher included, respond
  again once it closes.
- **Keyboard shortcuts — {{kbd:show-shortcuts}}.** A cheat sheet of every shortcut, always
  reflecting your customizations.

## Moving around

- {{key:up}} / {{key:down}} navigate every list — files, commits, branches, PRs, stack
  members, runs, sessions, and the side rails (Settings, Repository settings, and this
  guide). {{key:shift+up}} / {{key:shift+down}} extends a selection in **History**,
  except in **Search all history**.
  {{key:enter}} opens the highlighted item; {{key:escape}} closes dialogs and menus.
- **Sidebar tabs:** {{kbd:tab-changes}} Changes · {{kbd:tab-history}} History ·
  {{kbd:tab-compare}} Compare · {{kbd:tab-pulls}} Pull Requests · {{kbd:tab-actions}}
  Actions · {{kbd:tab-issues}} Issues · {{kbd:tab-discussions}} Discussions ·
  {{kbd:tab-tags}} Tags · {{kbd:tab-insights}} Insights. The **Projects**, **Code TODOs**,
  **Findings**, and **Tasks** tabs are palette-only by default{{ai}}, as is
  **Agent**{{/ai}} (bind a key in **Settings → Keyboard**).
- {{kbd:show-repositories}} repositories · {{kbd:show-branches}} branches ·
  {{kbd:back-to-repositories}} back to repositories · {{kbd:focus-filter}} focus the
  filter, or find in the page while you're reading (see *Find in page* below).

### Find in page

- **Find in page — {{kbd:find-in-page}}.** Search the text of the release notes, the pull
  request, issue or discussion conversation (local and Jira ones included), the
  comments listed under a commit, a project's status update history, a README in
  **Explore**, the description of a Dependabot alert, a security advisory or a GitLab
  finding{{ai}}, the AI review you run on a pull request, the conversation of an agent
  session{{/ai}}, the guide section you're reading or a file opened with **View file**
  (every line of it, the ones off screen included). It also searches text you're
  writing: the description in the merge dialog, and the notes in the dialogs that create
  and edit a release, in **Write** or **Preview** (titles are not searched).
  In a diff, find searches a Markdown file's **Preview**, the review threads
  drawn on a pull request's lines and the commit comments drawn on a commit's
  lines: on **Changes**, one commit or several in **History**, **Compare**, local pull
  requests, a pull request's **Files** and **Commits** tabs, and the diffs
  in **View stashes**, **Recover lost work** and **File history**{{ai}}, plus
  an agent session's changes{{/ai}}. Only what the diff draws is searched: the code
  lines are not, and neither is a folded thread (resolved threads start folded), the box
  where you start a new comment on a line, or the lines past **Show full diff**; a
  reply's **Preview** and a pending review comment are searched. The comments drawn on a
  commit's lines and the comments listed under it are two separate searches.{{ai}} In an
  agent conversation find searches the agent's replies; your prompts and the tool steps
  are not searched. In an AI review it searches the review you ran and, while you have
  one expanded under **Previous reviews**, that saved review, whose matches come first;
  a folded saved review is not searched, and a **Thought process** is searched only
  while it's open.{{/ai}} Every match is highlighted and the bar counts them ("2 of
  13"); {{key:enter}} / {{key:shift+enter}} in the field, or {{key:f3}} /
  {{key:shift+f3}} outside a text box, move to the next or previous match, and
  {{key:escape}} in the bar or the pane you're reading (outside the text box of a new
  line comment you're writing, which takes it first) closes the bar unless a menu, popup
  or preview card is open anywhere on the page, which closes first; in a dialog it
  closes the bar first, then the menu, then the dialog (an open suggestion list, or a
  menu you're in, closes before the bar). In the merge dialog and the dialogs that
  create and edit a release, {{key:escape}} in the bar, or the bar's close button,
  selects the current match in the text box, ready to type over (a **Preview** has
  nothing to select), and {{key:escape}} pressed anywhere else in the dialog closes the
  bar and leaves you where you are. Wherever {{kbd:focus-filter}} opens find,
  the shortcut works in a text box only if it is a function key or uses {{key:mod}} or
  {{key:alt}}, and isn't reserved for editing text. To open find, press the shortcut in
  the pane you're reading, including its comment box (a diff counts only while it shows
  a Markdown **Preview**), or a second time in the list or file filter or this guide's
  search field. In **Explore**, {{kbd:focus-filter}} opens find from anywhere. In this
  guide, it opens find once you've clicked in the text, jumped to a heading or opened a
  search result. Right after the guide opens, or from the page list, it goes to the
  search field instead; while search results are showing, find stays closed. On
  **Projects**, it opens find only while the status history is expanded and has text to
  search. When the history is folded, the shortcut does nothing. With the sidebar
  collapsed on any tab but **Compare**, {{kbd:focus-filter}} opens find outside file
  lists and **Raw** diffs if there's text to search. A dialog with no filter of its own
  (**View file**, **File history**, the merge dialog, and the dialogs that create and edit
  a release) does the same from anywhere in it but a **Raw** diff; with no text to search, the
  shortcut does nothing there. When a file filter is on screen, pressing
  {{kbd:focus-filter}} in the file list or a **Raw** diff focuses that filter. On
  **Compare**, this applies across the tab while it lists files, except in a Markdown
  **Preview** or a commit's comments with text to search, where it opens find. To search
  a reading pane from a file list or a **Raw** diff, use {{kbd:find-in-page}}, press
  {{kbd:focus-filter}} again in the file filter, or press {{key:f3}} outside a text box.
  When the diff and another pane on the screen (the comments listed under a commit) both
  have text to search, find opens on the pane you're in; from anywhere else, on the pane
  whose bar is already open, and otherwise on the diff. While a bar is open, {{key:f3}}
  outside a text box steps through its matches from any pane. Moving to another file, or
  between **Raw** and **Preview**, closes the diff's bar. Switching between **Write**
  and **Preview** on a release's notes keeps the bar open and counts the matches in the
  one showing. On a pane with no text to search (a code scanning alert, a diff
  that shows only code and folded threads{{ai}}, or a run the agent hasn't
  answered yet{{/ai}}), find stays out of the way and {{kbd:focus-filter}}
  does its usual job, focusing the list or file filter where the screen has
  one. With the bar closed, {{key:f3}} / {{key:shift+f3}} open it on your
  last search, at its first or last match when there is one, but not from a text box.
  Bound to an action, each runs it instead. **Match case** finds only text with the same
  capitals. **Match whole word** skips a match where a letter, digit or underscore at
  its start or end runs on into another one, so \`foo\` finds \`foo-bar\` but not
  \`food\` or \`foo_bar\`. Your search and both toggles are remembered until the app
  closes. On an older system web view find can't show matches anywhere but in **View file**,
  and it shows a notice naming what to update instead.

### Repository tab shortcuts

- {{kbd:next-repo-tab}} next · {{kbd:previous-repo-tab}} previous repository tab (see
  *Repository tabs*); *Go to repository tab 1* to *9*, *Add repository to tabs*, *Close
  repository tab*, *Open repository in new tab…*, *Close other repository tabs*, *Move
  repository tab left* and *Move repository tab right* are palette-only until you bind
  a key.

### Back and forward

- {{kbd:go-back}} back · {{kbd:go-forward}} forward through the sidebar tabs and items
  you visited: a sidebar tab switch, a \`#123\` link, a linked pull request, a card
  opened from a board. The mouse's back and forward buttons do the same. A board card or a
  notification (one for a pull request, a workflow run, {{ai}}an agent session, {{/ai}}or
  a repository's sidebar tab) that opens in another repository, or on the other side of
  a fork, keeps the trail, so going back switches repositories (or sides) and returns to
  where you were. One exception: a GitHub pull request or issue you had open under the
  **Upstream** lens comes back as its sidebar tab's list with nothing selected once the
  app sees that the \`upstream\` remote has been removed, and that part of the trail
  starts again. Moving through a list adds nothing to go back through. On a repository
  tab, opening a repository that has no tab shows it in that tab (one that has a tab
  opens in its own tab instead), and going back returns the tab to what it showed
  before. Going back over such a step never lands in another tab's repository:
  if the repository the tab showed has since got a tab of its own, that stop is passed over
  (now and then the first press only says so, and the next goes past it). A board card or
  notification jump (above) is not such a step. Each tab keeps its own trail, and switching
  tabs adds nothing to it. Without a tab, the trail starts again when you open another
  repository any other way, such as from the repository switcher or **My work**, and
  switching between **Fork** and **Upstream** yourself
  starts this repository's part of it again. If a repository on the trail can no longer
  be opened (its folder is missing or is no longer a Git repository, or Git refuses to
  open it), going back or forward to it says so once, drops every stop in it and leaves
  you where you are; the next press goes on to the nearest stop left. If the app can't
  check the folder (no answer within ten seconds, or an error that says nothing about
  the folder), it says so and keeps the trail, so you can try the same press again. While
  a dialog is open, those keys and buttons do nothing.

## Doing things

- **Repository:** {{kbd:fetch}} fetch · {{kbd:pull}} pull · {{kbd:push}} push ·
  {{kbd:push-to-origin}} push to origin ·
  {{kbd:open-in-terminal}} terminal · {{kbd:show-in-explorer}} file manager ·
  {{kbd:open-in-editor}} editor · {{kbd:view-on-github}} GitHub · {{kbd:new-repository}}
  new repo · {{kbd:add-local-repository}} add local · {{kbd:clone-repository}} clone.
- **Branches & stash:** {{kbd:new-branch}} new · {{kbd:rename-branch}} rename ·
  {{kbd:delete-branch}} delete · {{kbd:update-from-default}} update from default ·
  {{kbd:stash-all}} stash all.
- **Changes:** {{kbd:commit}} commit{{ai}} · {{kbd:generate-commit-message}} generate
  with AI (the open dialog's Generate when one is up){{/ai}} · {{kbd:stage-selected-lines}}
  stage/unstage the selected diff lines · {{kbd:undo-commit}} undo last commit ·
  {{kbd:next-conflict}} / {{kbd:previous-conflict}} next / previous conflict.
- **Pull requests:** {{kbd:create-pr}} create pull request.
- **Zoom:** {{kbd:app-zoom-in}} zoom in · {{kbd:app-zoom-out}} zoom out ·
  {{kbd:app-zoom-reset}} reset · {{key:mod}}+scroll zooms too, except over the
  changed-files, project and (outside a search) history lists, where it scrolls.
{{ai}}- **Agent:** {{kbd:agent-toggle-terminal}} toggle the session terminal.
{{/ai}}
Every shortcut is **rebindable** in **Settings → Keyboard**: click a binding, press a new
combination, and if it clashes with another action the app moves it for you. Your own
shortcut also outranks another action's built-in default on the same keys: that action
shows as unbound for as long as yours holds them, even after a reset. A shortcut can
be a single key: a bare character key stays quiet while you're typing or in a menu or
picker, and fires everywhere else. A function key works in a text box too, except
{{key:shift+f10}}, which the box keeps for opening a menu. {{key:space}} stays quiet as
well on rows, cards and controls that use it themselves (a file in **Changes** stages, a
board card peeks, a checkbox or switch toggles, a tab opens, a linked-issue chip flips
its keyword), and when its shortcut has nothing to act on, {{key:space}} presses the
focused button or scrolls as usual. The list there is filterable by action name, category,
or key — {{kbd:focus-filter}} jumps to the filter while the section is open. Many
actions (creating issues/releases, repository settings, stash views{{ai}}, most agent
commands{{/ai}}) are palette-only until you bind a key. Defaults match GitHub Desktop
where there's an equivalent.`,
  },
  {
    id: "settings",
    label: "Settings & updates",
    group: "app",
    body: `# Settings & updates

Open **Settings** from the header gear, or in a narrower window from the repository
header's **Help and settings** menu (or {{kbd:open-settings}}). Leaving Settings with
unsaved changes asks to save or discard first, whether you leave through Back,
{{key:escape}}, the command palette, a shortcut, a notification, or by opening a
repository. A move made while a save is still writing waits for it and continues once it
lands; if the save fails, Settings stays open with your changes. Edits wait behind a
**Save changes** / **Discard** bar: **Discard** asks first and counts any secret values
you typed, and a failed save says so and keeps the bar up until one succeeds.

If the settings file is empty or damaged when GitDesktop starts, GitDesktop uses its
defaults and says so in a notice. Until you press **Keep defaults** there, choose
**Keep defaults after a settings reset** in the command palette or save Settings, usage data
and link previews are paused{{ai}}, and so are automations, agent schedules and AI features.
Agent sessions you start and the AI setup in Settings still work, but until then sessions
don't continue by themselves after a restart or ask other agents{{/ai}}.

Sections:

## General settings

- **General** — hide AI features (which also hides finished AI activity in the activity
  dock and notification inbox, mutes AI desktop notifications, and pauses your automations
  until you show them again — your rules are kept), keep running in the **system tray** on
  close (so background work continues; launching the app again while it's running —
  tray-hidden or not — focuses the existing window), **automatically fetch from your
  remotes** (a background fetch on an interval you pick — it never changes your files or the
  branch you have checked out), **fast-forward other branches after a fetch or pull** (off by
  default: branches that track a remote branch of the same name and are only behind it move up
  to it), **automatically stash and reapply on pull, merge, rebase, and branch updates**
  (an operation uncommitted changes would otherwise block recovers on its own,
  no prompt), **reapply stashed changes after switching branches** (*Stash and switch*
  puts your changes back once the switch lands), **create pull requests as drafts** by
  default (off by default — pre-checks the Create-PR dialog's draft box, still
  overridable per PR; pairs with *Review draft PRs when created* so a draft's automated
  first review waits until it's marked ready), **fetch link previews** (the title,
  description, and image behind a link in a rendered body; off leaves the card showing
  the destination alone), **"Open in GitDesktop" in folder menus** (on Windows and Linux,
  off by default; see *Getting started*), **open GitHub's "Open with GitHub Desktop"
  links** (off by default; see *Getting started*), and privacy options. If changes made
  offline are still waiting to send, quitting from the tray or closing the window with the
  tray option off asks before discarding them.

## Theme, zoom and sidebar tabs

- **Appearance** — pick a theme: **System** (follows your OS's light/dark setting),
  **Light**, **Dark**, or **Slate** (a softer, blue-gray dark). Applies as you pick it,
  and *Cycle theme* in the command palette steps through them. **Interface zoom**
  scales the whole app, diffs included, from 80% up to 200% (capped to what your
  display fits): step it with the − and + buttons, and **Reset** returns to 100%.
  {{kbd:app-zoom-in}} zooms in, {{kbd:app-zoom-out}} zooms out, {{kbd:app-zoom-reset}}
  resets, and {{key:mod}}+scroll zooms as well. Over a list where
  {{key:mod}}+click picks several items (changed files, history outside a search,
  project boards, tables and roadmaps), {{key:mod}}+scroll scrolls the list
  instead, so you can keep adding to a selection. While *Zoom in* keeps its default
  shortcut, the plus key ({{key:mod++}}, numpad included) zooms in too, unless you
  bind that key to another action. **Sidebar tabs** sets the repository sidebar's
  tabs. **Position** is **Top**, a row above the list, or **Side**, a bar down the
  sidebar's left edge that lists your chosen tabs first and every other tab in groups
  (*Switch the sidebar tab position between top and side* in the command palette
  flips it). **Show tab names** puts each tab's name beside its icon in that bar while
  the sidebar is open, and applies only on the side; in a narrow window the bar shows
  icons only. The **First**, **Second**, and **Third** pickers choose the three tabs
  that lead: in the row the other tabs stay in the More ▾ menu, and on the side they
  follow in groups. Each tab keeps its shortcut wherever it sits. Picking a tab that's
  already in another slot swaps the two, and **Reset** returns the pickers to Changes,
  History, and Pull Requests. *Customize sidebar tabs* in the command palette opens it.

{{ai}}## AI, MCP servers and automations

- **AI** — providers, models, keys, instructions, and agent-session defaults: the
  default agent, whether sessions continue after a restart, whether agents may ask each
  other, when finished ones move to **Earlier**, isolation (this computer or a
  container), and the container image.
- **Slash commands** — manage built-in and custom agent commands.
- **MCP servers** — register Model Context Protocol servers (secrets in your OS keychain)
  that agent sessions can opt into.
- **Automations** — AI actions that run on triggers.

{{/ai}}## Choose your notifications

- **Notifications** — pick, for each source, where its events land: a row in the
  header's **Activity & notifications** bell, an OS notification, both, or neither (a
  source with both boxes clear records nothing, and a result outside a source's
  **Notify on** choice stays quiet too). OS notifications are sent only while the
  window isn't focused{{ai}}, apart from **Agent tasks finish** (a session finishes or
  needs you), which pings even while you're working elsewhere in the app{{/ai}}.
  Clicking one brings the window forward.
  When it has something to open, the click opens that, as clicking its entry in the bell
  does. If a dialog is open at that point, nothing opens and the app tells you so. On
  Windows, clicks work from the pop-up and from Action Center, even after you quit
  GitDesktop: the click starts the app, then opens the right place. A Windows click opens
  a repository only if it's open or in your repository list, or is a worktree of one that
  is{{ai}}, or if the click is about an agent session that works there{{/ai}}; otherwise
  the app comes forward and says why. Clicking the entry in the bell has no such limit.
  On macOS and Linux, clicks work until you quit GitDesktop, and
  on macOS that includes entries in Notification Center. On those two, for a notification
  from before you quit, open its entry from the bell, if its source also lands there. On
  Linux with Wayland, the desktop may leave the window behind the others, with the right
  place already open. On Xfce, press the blank button in the pop-up, since clicking its
  text only closes it.
  The sources are **CI checks finish** (which also carries a **Watch** choice of *My pull
  requests only* or *All open pull requests*), **Pull requests opened, merged, or
  closed**, **Creating a pull request fails** (any failed create, including one that
  fails in the background after you've moved on, such as minutes into a long push),
  **Reviews on my pull requests**, and **Workflow runs finish on the current
  branch**{{ai}}, plus **AI reviews I start**, **Automation results**, and **Agent tasks
  finish**{{/ai}}. Both CI sources carry a **Notify on** choice (*Successes and
  failures*, *Failures only*, or *Successes only*), so a green day can stay silent and
  a red one still reaches you; *Failures only* covers runs that timed out or failed to
  start as well.{{ai}}
  **Automation results** carries a **Notify on** choice of its own (*Everything* or
  *Failures only*), so reviews that your automations post or leave ready can stay
  quiet while a failed automation still reaches you; a quieted ready review can be
  opened from **Automation history** instead.{{/ai}} **Customize…**
  opens the per-repository overrides: **Mute this repository** silences every source for
  that repo, or you can set individual cells, the CI-checks **Watch** choice, and every
  **Notify on** choice, with anything you leave alone following your global settings.
  *Notification settings* and *Repository notification settings* in the command
  palette open each directly, and the repo **⋮** menu's **Notifications…**
  opens the current repository's overrides.
  The bell is a persistent, click-to-open history (it survives a restart) so a finished
  review or a PR update is never a missed moment. Open it from the command palette
  ({{kbd:command-palette}} → *Activity & notifications*), click an entry to jump
  to it (for an entry that opens a repository, **Open in new tab** on its {{secondaryclick}}
  menu, or a middle-click, opens it in its repository's tab, adding that tab if it has
  none), arrow-key through the list, and clear items or mark all read. An entry that
  carries a longer reason, such as a failed pull request create{{ai}} or a failed AI
  review{{/ai}}, has a **Show full text** caret beside it: press it, or {{key:right}} on
  the row ({{key:left}} folds it again), to unfold the full text beneath the row. When
  that text runs long, **Open in Details** shows it in the full error viewer with
  **Copy**. A
  pull-request entry opens that PR on the tab its event happened on, under the
  fork/upstream view it belongs to, so a new comment or approval lands on
  **Conversation** — and a review entry scrolls to the review itself. The
  pull-request list itself switches to **Open**, **Merged**, or **Closed** to match the
  PR's current state, so one merged since the event still arrives selected. A failed
  create's entry opens that repository's pull-request list. When the
  checkout an entry points to has been removed, GitDesktop opens another copy of
  that repository when it knows one; with none left it says so and changes
  nothing. A pull-request entry from the upstream view opens nothing and says why when the
  checkout's \`upstream\` remote is gone or no longer points to the project the entry
  recorded, or GitDesktop can't confirm your access to GitHub.{{ai}} A review still
  running shows a live **elapsed timer** so you can see how long it's taken. When an
  **automated** review or security audit is cancelled or fails, it stays in the popover
  under a **Stopped** group with **Re-run** (re-fires exactly that run's mode) and
  **Dismiss**. A stopped row notes how long it ran before it stopped, and a failed one
  expands in place to its full error, offering **Open in Details** when it's long. A
  failed automated run also lands a *review failed* row in the inbox (whenever the
  **Automation results** source keeps its in-app channel on) that shows why it failed and
  offers a one-click **Re-run** right from the row, matching manual-run failures (which
  show their reason too).{{/ai}}

## Rebind shortcuts

- **Keyboard** — rebind any shortcut, with live key-capture, filterable by name, category,
  or key.

## Sign-ins and tokens

- **Accounts** — your **GitHub** and **GitLab** sign-ins and your **Bitbucket**
  connection. **Sign in to GitHub…** and **Sign in to gitlab.com…** run the CLI's
  sign-in in-app (GitHub's one-time device code, GitLab's browser flow) — no terminal
  needed, though \`gh\`/\`glab auth login\` in a terminal still works. GitHub's flow
  opens your browser for you and keeps the verification link on screen with a
  one-click copy, so you can finish in whichever browser you like; when \`glab\` can't
  open a browser itself, GitLab's dialog shows its link the same way. Each signed-in
  account lists here, and a **session that expired or was revoked** shows a *session
  expired* badge with a one-click **Reconnect** (GitHub reconnects the active account;
  switch first if it's another one). A GitHub account that hit the API rate limit shows
  a *rate limited* badge instead, with no Reconnect since signing in again can't lift
  it; select the badge for GitHub's message and, on the active account, when access
  resumes if GitHub reports it. A GitLab host gets the same badge when \`glab\` names
  the limit. GitDesktop also **warns before a token lapses**: a
  GitLab personal-access-token session shows *token expires in N days* once it's within
  two weeks (browser/OAuth sessions renew themselves, so they carry no warning — the
  reason the sign-in flow recommends the browser option), and a GitHub PAT's expiry is
  flagged the same way when its host reports one. **Bitbucket** connects with an
  Atlassian API token (your Atlassian account email + a token with the five
  \`read:…:bitbucket\` scopes, plus the \`write:…:bitbucket\` scopes to act on PRs and
  Pipelines and the \`admin:…:bitbucket\` / \`delete:…:bitbucket\` / webhook scopes to
  manage repositories); because Atlassian never reports a token's expiry, you can enter
  an optional **Token expires on** date so GitDesktop can warn you before it lapses.
  Everything here is stored in the OS keychain, replaceable or removable in place, and
  the **Reconnect forge session** command in the palette opens the same sign-in dialog
  from anywhere. While a GitHub or GitLab API rate limit is in effect, the command steps
  aside, since reconnecting can't lift a rate limit; it returns once GitDesktop sees the
  limit clear.{{ai}} A separate **GitLab review-bot** block takes an optional **project
  or group access token** so your AI reviews post as that project's bot rather than your
  signed-in \`glab\` account (also OS-keychain-stored, connect or disconnect here).{{/ai}}

## Git, syntax, editor and terminal

- **Git** — the default branch name for new repos, your global identity, a per-repository
  identity override, and line endings (\`core.autocrlf\`).
- **Syntax** — map file extensions to languages or add custom grammars, personally or
  shared with the repo via \`.gitdesktop/syntax.json\`.
- **External editor / Terminal** — auto-detected, point at any executable, or set a full
  custom terminal command with a \`{path}\` placeholder (for multiplexers, wrappers, or a
  terminal the detection doesn't know). These power the "Open in…" actions throughout the
  app. **Terminal** also has the **Terminal command** row, which adds or removes the
  \`gitdesktop\` command (see *Getting started*).

## Versions and health check

- **About** — app, OS, and component versions, a **health check** for your installed
  tools (Git, the GitHub / GitLab CLIs{{ai}}, and the Claude Code / Codex / Copilot /
  opencode / Google Antigravity agents{{/ai}}) that flags anything missing (and warns
  when Git or the GitHub CLI is older than a feature needs), with an **Install** link for
  a missing tool and an **Update** link for a Git or GitHub CLI that is too old; a tool
  the app can't use says how to fix it instead. Each installed tool shows its version
  (when it reports one) and the path GitDesktop found it at, and the GitHub and GitLab
  CLIs{{ai}}, Claude Code and Codex{{/ai}} also show their sign-in state. The panel shows
  the window's live position, size and display too, with a button that copies the
  coordinates. **Re-check** runs the health check again and has the app reload the data
  it had cached; use it after installing a tool so GitDesktop looks for it afresh without
  waiting for each screen's own refresh. On macOS and Linux it also forgets which tools
  your login shell couldn't find, so they are looked up again.

## Staying up to date

GitDesktop updates itself from GitHub Releases. It checks for a newer version on launch
and roughly every six hours in the background while the app stays open (you can turn these
automatic checks off in **Settings → Updates**). When an update is waiting it shows a
toast, a dot on the **Settings** gear (on the repository header's **Help and settings**
button in a narrower window), and an **Install & restart** banner in **Settings →
Updates** — but it only ever installs **on your consent**, never silently. If changes made
offline are still waiting to send, GitDesktop asks before the restart discards them.
Updates are cryptographically signed and verified by the app. You can also check anytime
with **Check for updates now**.`,
  },
];
