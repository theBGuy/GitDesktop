import type { GuideSection } from "../content";

export const settingsPage: GuideSection = {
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
  other, what happens when Claude flags a message, when finished ones move to
  **Earlier**, isolation (this computer or a container), and the container image.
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
};
