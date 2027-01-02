import type { GuideSection } from "../content";

export const keyboardPage: GuideSection = {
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
  a release) does the same from anywhere in it but a **Raw** diff; with no text to
  search, the shortcut does nothing there. When a file filter is on screen, pressing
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
  one. With the bar closed, {{key:f3}} / {{key:shift+f3}} open it on your last search,
  but not from a text box. It opens at the first or last match when there is one or, in
  **View file**, at the next or previous one from the line you're reading. Bound to an
  action, each runs it instead. **Match case** finds only text with the same capitals.
  **Match whole word** skips a match where a letter, digit or underscore at
  its start or end runs on into another one, so \`foo\` finds \`foo-bar\` but not
  \`food\` or \`foo_bar\`. Your search and both toggles are remembered until the app
  closes. On an older system web view find can't show matches anywhere but in
  **View file**, and it shows a notice naming what to update instead.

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
};
