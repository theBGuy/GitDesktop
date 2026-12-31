import type { GuideSection } from "../content";

export const gettingStartedPage: GuideSection = {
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
};
