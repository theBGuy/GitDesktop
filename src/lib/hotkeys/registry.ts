/**
 * Every hotkey-able action in the app. The settings editor, the shortcuts
 * cheat sheet, and the command palette all render from this list, so adding
 * an action here (plus a `useHotkeyAction` registration in the component
 * that owns it) is the whole job.
 *
 * Default bindings match GitHub Desktop where an equivalent exists.
 * `defaultBinding: null` means palette-only until the user binds a key.
 */

import { platform } from "./binding";

export type ActionCategory =
  | "Application"
  | "Navigation"
  | "Repository"
  | "Branches & stash"
  | "Changes"
  | "Agent"
  | "Pull requests"
  | "Actions";

export interface ActionDef {
  id: string;
  label: string;
  category: ActionCategory;
  /** Canonical binding ("mod+shift+p") or null for palette-only. */
  defaultBinding: string | null;
}

export const ACTIONS = [
  // Application
  {
    id: "open-settings",
    label: "Open settings",
    category: "Application",
    defaultBinding: "mod+,",
  },
  {
    id: "show-shortcuts",
    label: "Keyboard shortcuts",
    category: "Application",
    defaultBinding: "mod+/",
  },
  {
    id: "command-palette",
    label: "Command palette",
    category: "Application",
    defaultBinding: "mod+k",
  },
  {
    id: "show-help",
    label: "Open user guide",
    category: "Application",
    defaultBinding: "f1",
  },
  {
    id: "open-explore",
    label: "Explore repositories",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "open-my-work",
    label: "My work",
    category: "Application",
    // mod+m would shadow macOS's native minimize (the listener preventDefaults
    // registered chords), so the surface takes the shift layer with its opener
    // siblings.
    defaultBinding: "mod+shift+m",
  },
  {
    id: "my-work-review-any",
    label: "Filter My work: Any review state",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "my-work-review-requested",
    label: "Filter My work: To review",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "my-work-review-reviewed",
    label: "Filter My work: Reviewed",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "my-work-clear-filters",
    label: "Clear My work filters",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "open-mcp-servers-settings",
    label: "MCP server settings",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "browse-mcp-registry",
    label: "Browse MCP registry",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "toggle-notifications",
    label: "Activity & notifications",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "open-notifications-settings",
    label: "Notification settings",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "open-repo-notification-settings",
    label: "Repository notification settings",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "cycle-theme",
    label: "Cycle theme",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "customize-sidebar-tabs",
    label: "Customize sidebar tabs",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "set-up-folder-menus",
    label: 'Set up "Open in GitDesktop" in folder menus',
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "set-up-github-links",
    label: 'Set up "Open with GitHub Desktop" links',
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "set-up-terminal-command",
    label: "Set up the terminal command",
    category: "Application",
    defaultBinding: null,
  },
  {
    id: "keep-default-settings",
    label: "Keep defaults after a settings reset",
    category: "Application",
    defaultBinding: null,
  },

  // Navigation
  {
    id: "tab-changes",
    label: "Changes tab",
    category: "Navigation",
    defaultBinding: "mod+1",
  },
  {
    id: "tab-history",
    label: "History tab",
    category: "Navigation",
    defaultBinding: "mod+2",
  },
  {
    id: "tab-compare",
    label: "Compare tab",
    category: "Navigation",
    defaultBinding: "mod+3",
  },
  {
    id: "tab-pulls",
    label: "Pull Requests tab",
    category: "Navigation",
    defaultBinding: "mod+4",
  },
  {
    id: "tab-actions",
    label: "Actions tab",
    category: "Navigation",
    defaultBinding: "mod+5",
  },
  {
    id: "tab-issues",
    label: "Issues tab",
    category: "Navigation",
    defaultBinding: "mod+6",
  },
  {
    id: "tab-discussions",
    label: "Discussions tab",
    category: "Navigation",
    defaultBinding: "mod+7",
  },
  {
    id: "tab-tags",
    label: "Tags tab",
    category: "Navigation",
    defaultBinding: "mod+8",
  },
  {
    id: "tab-insights",
    label: "Insights tab",
    category: "Navigation",
    defaultBinding: "mod+9",
  },
  {
    id: "tab-projects",
    label: "Projects tab",
    category: "Navigation",
    // Palette-only by default: mod+1–9 are already taken by the other tabs, so
    // this tab has no default chord. Users can bind a key.
    defaultBinding: null,
  },
  {
    id: "tab-code-todos",
    label: "Code TODOs tab",
    category: "Navigation",
    // Palette-only by default: mod+1–9 are already taken by the other tabs, so
    // this tab has no default chord. Users can bind a key.
    defaultBinding: null,
  },
  {
    id: "tab-findings",
    label: "Findings tab",
    category: "Navigation",
    // Palette-only by default: mod+1–9 are already taken by the other tabs.
    defaultBinding: null,
  },
  {
    id: "tab-agent",
    label: "Agent tab",
    category: "Navigation",
    // Palette-only by default: mod+1–9 are taken by the other tabs, and this
    // tab only exists when AI features are enabled. Users can bind a key.
    defaultBinding: null,
  },
  {
    id: "tab-tasks",
    label: "Tasks tab",
    category: "Navigation",
    // Palette-only by default: mod+1–9 are already taken by the other tabs.
    defaultBinding: null,
  },
  {
    id: "show-repositories",
    label: "Show repositories",
    category: "Navigation",
    defaultBinding: "mod+t",
  },
  {
    id: "show-branches",
    label: "Show branches",
    category: "Navigation",
    defaultBinding: "mod+b",
  },
  {
    id: "back-to-repositories",
    label: "Back to repositories",
    category: "Navigation",
    defaultBinding: "mod+w",
  },
  {
    id: "go-back",
    label: "Go back",
    category: "Navigation",
    defaultBinding: "alt+left",
  },
  {
    id: "go-forward",
    label: "Go forward",
    category: "Navigation",
    defaultBinding: "alt+right",
  },
  {
    id: "next-repo-tab",
    label: "Next repository tab",
    category: "Navigation",
    defaultBinding: "mod+alt+right",
  },
  {
    id: "previous-repo-tab",
    label: "Previous repository tab",
    category: "Navigation",
    defaultBinding: "mod+alt+left",
  },
  {
    id: "go-to-repo-tab-1",
    label: "Go to repository tab 1",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "go-to-repo-tab-2",
    label: "Go to repository tab 2",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "go-to-repo-tab-3",
    label: "Go to repository tab 3",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "go-to-repo-tab-4",
    label: "Go to repository tab 4",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "go-to-repo-tab-5",
    label: "Go to repository tab 5",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "go-to-repo-tab-6",
    label: "Go to repository tab 6",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "go-to-repo-tab-7",
    label: "Go to repository tab 7",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "go-to-repo-tab-8",
    label: "Go to repository tab 8",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "go-to-repo-tab-9",
    label: "Go to repository tab 9",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "focus-filter",
    label: "Focus the filter",
    category: "Navigation",
    defaultBinding: "mod+f",
  },
  {
    id: "find-in-page",
    label: "Find in page",
    category: "Navigation",
    defaultBinding: "mod+alt+f",
  },
  {
    id: "focus-comment",
    label: "Focus the comment box",
    category: "Navigation",
    // Palette-only by default: it applies on the conversation surfaces alone, so
    // it ships without spending a chord. Users can bind a key.
    defaultBinding: null,
  },
  {
    id: "jump-to-thread-top",
    label: "Jump to the top of the thread",
    category: "Navigation",
    // Palette-only by default: conversation surfaces alone, so it ships without
    // spending a chord; native Home/End still scroll a focused thread.
    defaultBinding: null,
  },
  {
    id: "jump-to-thread-bottom",
    label: "Jump to the bottom of the thread",
    category: "Navigation",
    // Palette-only by default, for the same reason as the top jump.
    defaultBinding: null,
  },
  {
    id: "toggle-comment-composer",
    label: "Collapse or expand the comment box",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "toggle-sidebar",
    label: "Collapse or expand the sidebar",
    category: "Navigation",
    // mod+b is Show branches, so this takes the shifted form of VS Code's
    // sidebar chord rather than the plain one.
    defaultBinding: "mod+shift+b",
  },
  {
    id: "toggle-sidebar-tab-position",
    label: "Switch the sidebar tab position between top and side",
    category: "Navigation",
    defaultBinding: null,
  },
  {
    id: "toggle-diff-file-list",
    label: "Collapse or expand the diff file list",
    category: "Navigation",
    // Palette-only by default: it applies on the diff detail surfaces alone, so
    // it ships without spending a chord. Users can bind a key.
    defaultBinding: null,
  },
  {
    id: "toggle-file-list-tree",
    label: "Toggle directory tree view in file lists",
    category: "Navigation",
    // Palette-only by default, like its rail sibling above: it applies on the
    // diff detail surfaces alone. Users can bind a key.
    defaultBinding: null,
  },

  // Repository
  {
    id: "add-repo-tab",
    label: "Add repository to tabs",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "close-repo-tab",
    label: "Close repository tab",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "open-repo-in-new-tab",
    label: "Open repository in new tab…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "close-other-repo-tabs",
    label: "Close other repository tabs",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "move-repo-tab-left",
    label: "Move repository tab left",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "move-repo-tab-right",
    label: "Move repository tab right",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "push",
    label: "Push",
    category: "Repository",
    defaultBinding: "mod+p",
  },
  {
    id: "pull",
    label: "Pull",
    category: "Repository",
    defaultBinding: "mod+shift+p",
  },
  { id: "fetch", label: "Fetch", category: "Repository", defaultBinding: "f5" },
  {
    id: "push-to-origin",
    label: "Push to origin",
    category: "Repository",
    defaultBinding: "mod+alt+p",
  },
  {
    id: "update-from-upstream",
    label: "Update from upstream",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "repo-lens-origin",
    label: "Switch to fork view (pull requests & issues)",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "repo-lens-upstream",
    label: "Switch to upstream view (pull requests & issues)",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "open-in-terminal",
    label: "Open in terminal",
    category: "Repository",
    defaultBinding: "mod+`",
  },
  {
    id: "show-in-explorer",
    label: "Show in Explorer",
    category: "Repository",
    defaultBinding: "mod+shift+f",
  },
  {
    id: "open-in-editor",
    label: "Open in external editor",
    category: "Repository",
    defaultBinding: "mod+shift+a",
  },
  {
    id: "view-on-github",
    // Registry labels are static (no provider context here) — the action opens
    // the repo on whichever host it lives on.
    label: "View on GitHub/GitLab/Bitbucket",
    category: "Repository",
    defaultBinding: "mod+shift+g",
  },
  {
    id: "view-branch-on-forge",
    label: "View current branch on GitHub/GitLab/Bitbucket",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "view-commit-on-forge",
    label: "View commit on GitHub/GitLab/Bitbucket",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "list-diff-commits",
    label: "Show the commits in this diff",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "compare-on-forge",
    label: "Compare on GitHub/GitLab/Bitbucket",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "star-repository",
    label: "Star or unstar repository",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "create-issue",
    label: "Create issue",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "create-local-issue",
    label: "Create local issue",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "create-jira-issue",
    label: "Create Jira issue…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "refresh-issue-list",
    label: "Refresh issues",
    category: "Repository",
    defaultBinding: null,
  },
  // The issue list's scope switches sit in its own toolbar, so they ship
  // palette-only rather than spending a chord.
  {
    id: "issue-preset-all",
    label: "Show all issues",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "issue-preset-mine",
    label: "Filter issues: assigned to me",
    category: "Repository",
    defaultBinding: null,
  },
  // The board's own switcher sits in its View options popover, so this ships
  // palette-only rather than spending a chord.
  {
    id: "clear-project-view",
    label: "Clear project view",
    category: "Repository",
    defaultBinding: null,
  },
  // Its checkbox lives in that same View options popover, so it ships palette-only
  // for the same reason the row above does.
  {
    id: "toggle-archived-cards",
    label: "Show or hide archived cards",
    category: "Repository",
    defaultBinding: null,
  },
  // Both of these have a toolbar button one Tab from the project name, so they
  // ship palette-only for the same reason the row above does.
  {
    id: "add-board-item",
    label: "Add issue or pull request to board…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "new-board-draft",
    label: "New board draft…",
    category: "Repository",
    defaultBinding: null,
  },
  // Beside the Add item rows it shares a menu with, palette-only for their reason.
  {
    id: "post-project-status-update",
    label: "Post project status update…",
    category: "Repository",
    defaultBinding: null,
  },
  // The project board's container verbs, palette-only because their menu sits one
  // Tab from the project picker. Registered by ProjectsBoardPanel.
  {
    id: "new-project",
    label: "New project…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "edit-project-details",
    label: "Edit project details…",
    category: "Repository",
    defaultBinding: null,
  },
  // One row for both directions: a palette label can't follow the board's state,
  // so it names the toggle the way "Show or hide archived cards" does.
  {
    id: "close-reopen-project",
    label: "Close or reopen project",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "delete-project",
    label: "Delete project…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "new-project-view",
    label: "New project view…",
    category: "Repository",
    defaultBinding: null,
  },
  // Registered by ProjectsPopover and ProjectFieldsEditor themselves — they mount
  // on the issue rail and the PR header alike, and the dispatcher runs whichever
  // registrant is enabled. Filed here rather than under Pull requests because
  // `matchesActionText` searches the category too, so the PR-only spelling would
  // make an issue-flavoured query miss.
  {
    id: "edit-projects",
    label: "Edit projects…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "edit-project-fields",
    label: "Edit project fields…",
    category: "Repository",
    defaultBinding: null,
  },
  // The board answers Alt+Arrow on the card you're on, which is a chord only the
  // board itself can gate — "focus is on a card" is a DOM question, and a global
  // binding can't ask it. These four are the palette's way in to the same routine.
  {
    id: "move-card-up",
    label: "Move board card up",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "move-card-down",
    label: "Move board card down",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "move-card-top",
    label: "Move board card to top of column",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "move-card-bottom",
    label: "Move board card to bottom of column",
    category: "Repository",
    defaultBinding: null,
  },
  // A roadmap view's scale and its jump back to today. The zoom rows sit in View
  // options and the Today button in the timeline's header, so these ship
  // palette-only for the reason the View options rows above do.
  {
    id: "roadmap-zoom-in",
    label: "Zoom roadmap in",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "roadmap-zoom-out",
    label: "Zoom roadmap out",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "roadmap-jump-to-today",
    label: "Jump roadmap to today",
    category: "Repository",
    defaultBinding: null,
  },
  // The board's bulk verbs, live only while it has a real selection on it. The
  // bar carries every one of them as a button, so these ship palette-only for the
  // reason the rows above do — and there is no bulk MOVE here, since picking a
  // column needs a menu the palette can't put up. The fields editor DOES appear:
  // it opens a dialog that asks for everything itself, so a palette row reaches it
  // whole.
  {
    id: "edit-selected-card-fields",
    label: "Edit fields of selected board cards…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "archive-selected-cards",
    label: "Archive selected board cards…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "restore-selected-cards",
    label: "Restore selected board cards",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "remove-selected-cards",
    label: "Remove selected board cards from project…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "clear-card-selection",
    label: "Clear board card selection",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "create-discussion",
    label: "Create discussion",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "create-release",
    label: "Create release",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "create-tag",
    label: "Create tag",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "repository-statistics",
    label: "Repository statistics",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "manage-files",
    label: "Manage repository files",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "ai-excluded-files",
    label: "AI excluded files",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "blame-file",
    label: "Blame file…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "automations",
    label: "Automations",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "automation-history",
    label: "Automation history",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "link-jira-project",
    label: "Link Jira project…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "repository-settings",
    label: "Repository settings",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "branch-rules",
    label: "Branch rules",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "git-hooks",
    label: "Git hooks",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "run-task",
    label: "Run a task…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "submodules",
    label: "Submodules",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "add-submodule",
    label: "Add submodule",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "choose-submodule-commit",
    label: "Choose submodule commit…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "worktrees",
    label: "Worktrees",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "open-main-workspace",
    label: "Open main workspace",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "promote-worktree-to-main",
    label: "Promote this worktree to main workspace",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "change-remote-url",
    label: "Change remote URL",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "remove-upstream-remote",
    label: "Remove upstream remote…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "add-upstream-remote",
    label: "Add upstream remote",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "reconnect-forge-session",
    label: "Reconnect forge session",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "fork-repository",
    label: "Fork repository",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "repo-alias",
    label: "Create or change alias",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "copy-repo-path",
    label: "Copy repository path",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "copy-branch-name",
    label: "Copy branch name",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "copy-head-sha",
    label: "Copy HEAD SHA",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "remove-repository",
    label: "Remove repository",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "new-repository",
    label: "New repository",
    category: "Repository",
    defaultBinding: "mod+n",
  },
  {
    id: "add-local-repository",
    label: "Add local repository",
    category: "Repository",
    defaultBinding: "mod+o",
  },
  {
    id: "clone-repository",
    label: "Clone repository",
    category: "Repository",
    defaultBinding: "mod+shift+o",
  },

  // Branches & stash
  {
    id: "new-branch",
    label: "New branch",
    category: "Branches & stash",
    defaultBinding: "mod+shift+n",
  },
  {
    id: "rename-branch",
    label: "Rename current branch",
    category: "Branches & stash",
    defaultBinding: "mod+shift+r",
  },
  {
    id: "delete-branch",
    label: "Delete current branch",
    category: "Branches & stash",
    defaultBinding: "mod+shift+d",
  },
  {
    id: "cleanup-branches",
    label: "Clean up branches",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "toggle-keep-local",
    label: "Turn Keep local on or off for the current branch",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "keep-local-hook",
    label: "Terminal push guard…",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "update-from-default",
    label: "Update from default branch",
    category: "Branches & stash",
    defaultBinding: "mod+shift+u",
  },
  {
    id: "update-default-from-upstream",
    label: "Update default branch from its remote",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "merge-into-current",
    label: "Merge into current branch",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "squash-merge-into-current",
    label: "Squash and merge into current branch",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "rebase-current",
    label: "Rebase current branch",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "rebase-onto-new-base",
    label: "Change base (rebase onto a different branch)",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "stash-all",
    label: "Stash all changes",
    category: "Branches & stash",
    defaultBinding: "mod+shift+s",
  },
  {
    id: "pop-stash",
    label: "Pop latest stash",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "view-stashes",
    label: "View stashes",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "recover-lost-work",
    label: "Recover lost work",
    category: "Branches & stash",
    defaultBinding: null,
  },
  // The conflict banner's resolved-reapply decision; live only while it shows.
  {
    id: "drop-backup-stash",
    label: "Drop backup stash…",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "keep-backup-stash",
    label: "Keep backup stash",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "operation-history",
    label: "Operation history",
    category: "Branches & stash",
    defaultBinding: null,
  },
  {
    id: "discard-all",
    label: "Discard all changes",
    category: "Branches & stash",
    defaultBinding: null,
  },

  // Changes
  {
    id: "commit",
    label: "Commit",
    category: "Changes",
    defaultBinding: "mod+enter",
  },
  {
    id: "open-commit-dialog",
    label: "Open commit dialog",
    category: "Changes",
    // Palette-only: the dialog is the commit path that exists at every width and
    // collapse state, so it must be reachable without the inline commit box.
    defaultBinding: null,
  },
  {
    id: "toggle-commit-skip-hooks",
    label: "Skip hooks for the next commit",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "toggle-commit-signoff",
    label: "Add Signed-off-by to commits",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "toggle-push-after-commit",
    label: "Push after commit",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "generate-commit-message",
    // The id is persisted in user rebindings, so it keeps its commit-box origin;
    // the chord now drives whatever Generate surface is on screen.
    label: "Generate with AI",
    category: "Changes",
    defaultBinding: "mod+g",
  },
  {
    id: "resolve-conflict-ai",
    label: "Resolve conflict with AI",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "next-conflict",
    label: "Next conflict",
    category: "Changes",
    defaultBinding: "f7",
  },
  {
    id: "previous-conflict",
    label: "Previous conflict",
    category: "Changes",
    defaultBinding: "shift+f7",
  },
  {
    id: "mark-conflict-resolved",
    label: "Mark conflict resolved",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "undo-commit",
    label: "Undo last commit",
    category: "Changes",
    defaultBinding: "mod+z",
  },
  {
    id: "stage-all",
    label: "Stage all changes",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "unstage-all",
    label: "Unstage all changes",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "stage-selected-lines",
    label: "Stage or unstage selected lines",
    category: "Changes",
    defaultBinding: "mod+shift+enter",
  },
  {
    id: "clear-line-selection",
    label: "Clear line selection",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "stage-selected-files",
    label: "Stage selected files",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "unstage-selected-files",
    label: "Unstage selected files",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "stage-folder",
    label: "Stage folder",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "unstage-folder",
    label: "Unstage folder",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "discard-folder",
    label: "Discard changes in folder…",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "stash-folder",
    label: "Stash changes in folder…",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "toggle-changes-tree",
    label: "Toggle directory tree view",
    category: "Changes",
    defaultBinding: null,
  },
  {
    id: "change-diff-language",
    label: "Change diff language…",
    category: "Changes",
    // Palette-only: it opens the diff language picker, which the diff toolbar
    // hides at narrow pane widths.
    defaultBinding: null,
  },
  {
    id: "toggle-markdown-preview",
    label: "Toggle Markdown preview",
    category: "Changes",
    // Palette-only: live only while a markdown/MDX diff with readable local
    // revs is on screen (the toolbar's Raw ⇄ Preview control).
    defaultBinding: null,
  },
  {
    id: "toggle-hide-whitespace",
    // Two-way on purpose: a palette row can't show the mode it would flip.
    label: "Show or hide whitespace changes",
    category: "Changes",
    // Palette-only: live only while a diff that follows the setting is on
    // screen (local diffs and pull request diffs).
    defaultBinding: null,
  },
  {
    id: "toggle-diff-view-mode",
    label: "Use unified or split diff",
    category: "Changes",
    // Palette-only: live only while a text diff's toolbar is on screen and the
    // pane is wide enough for split.
    defaultBinding: null,
  },
  {
    id: "switch-image-view",
    label: "Switch image view",
    category: "Changes",
    // Palette-only: live only while an image diff draws both versions, whose
    // view switcher is then on screen.
    defaultBinding: null,
  },
  {
    id: "open-changed-file",
    label: "Open changed file",
    category: "Changes",
    // Palette-only: the pointer route is a double-click on the file's row.
    defaultBinding: null,
  },

  // Agent (only live on the Agent tab, which exists when AI features are on)
  {
    id: "agent-new-session",
    label: "New agent session",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-plan",
    label: "Plan a task (read-only)",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-research",
    label: "Research a topic (read-only)",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-keep-session",
    label: "Keep agent session",
    category: "Agent",
    defaultBinding: null,
  },
  // These two stand in for the one above while the session has several commits.
  {
    id: "agent-keep-one-commit",
    label: "Keep agent session as one commit",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-keep-all-commits",
    label: "Keep agent session with all its commits",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-keep-discard-others",
    label: "Keep agent session and discard the others",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-discard-session",
    label: "Discard agent session",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-resume-session",
    label: "Resume agent session",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-delete-session",
    label: "Delete agent session",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-create-pr",
    label: "Create local PR from agent session",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-toggle-view",
    label: "Show or hide a session's changes",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-toggle-uncommitted",
    label: "Show or hide a session's uncommitted edits",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-toggle-terminal",
    label: "Toggle terminal",
    category: "Agent",
    // `mod+\`` is already taken by `open-in-terminal` (the OS terminal) and the
    // listener is first-wins, so this needs its own binding. `mod+j` mirrors the
    // "toggle bottom panel" convention.
    defaultBinding: "mod+j",
  },
  {
    id: "agent-toggle-list-tab",
    label: "Show or hide earlier sessions",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-stop-session",
    label: "Stop the agent",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-continue-session",
    label: "Continue the interrupted turn",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-pin-session",
    label: "Pin or unpin the session",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-snooze-session",
    label: "Snooze the session until it needs you",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-settle-session",
    label: "Move the session to Earlier",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-mark-unread",
    label: "Mark the session as unread",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-focus-composer",
    label: "Focus the message box",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-jump-latest",
    label: "Jump to the latest message",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-toggle-subagents",
    label: "Show or hide subagents",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-side-chat",
    label: "Ask in a side chat",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-set-goal",
    label: "Set a goal for the session",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-stop-goal",
    label: "Stop the goal",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-allow-once",
    label: "Allow once",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-allow-session",
    label: "Allow for this session",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-decline-request",
    label: "Decline the request",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-comment-lines",
    label: "Comment on a line",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-scope-turn",
    label: "Show this turn's changes",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-scope-session",
    label: "Show the whole session's changes",
    category: "Agent",
    defaultBinding: null,
  },
  {
    id: "agent-open-changed-file",
    label: "Open the session's changed file",
    category: "Agent",
    defaultBinding: null,
  },

  // Pull requests
  {
    id: "create-pr",
    label: "Create pull request",
    category: "Pull requests",
    defaultBinding: "mod+r",
  },
  {
    id: "create-local-pr",
    label: "Create local pull request",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "open-current-branch-pr",
    label: "Open this branch's pull request",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "refresh-pr-list",
    label: "Refresh pull requests",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-archive",
    label: "Archive pull request",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-delete",
    label: "Delete pull request",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "show-kept-resolves",
    label: "Show unfinished conflict resolutions",
    category: "Pull requests",
    defaultBinding: null,
  },
  // The PR list's scope switches sit in its own toolbar, so they ship
  // palette-only rather than spending a chord.
  {
    id: "pr-preset-all",
    label: "Show all pull requests",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-preset-mine",
    label: "Filter pull requests: mine",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-preset-needs-review",
    label: "Filter pull requests: needs my review",
    category: "Pull requests",
    defaultBinding: null,
  },
  // The list's Open / Merged / Closed tabs, palette-only like the scopes.
  {
    id: "pr-state-open",
    label: "Filter pull requests: open",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-state-merged",
    label: "Filter pull requests: merged",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-state-closed",
    label: "Filter pull requests: closed",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-group-review",
    label: "Toggle grouping by my review",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-ready-for-review",
    label: "Ready for review",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-convert-to-draft",
    label: "Convert to draft",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "submit-review",
    label: "Submit review…",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "discard-pending-review",
    label: "Discard pending review",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "run-pr-automations",
    label: "Run automations on this pull request",
    category: "Pull requests",
    defaultBinding: null,
  },
  // The forge-side twin of the pair above: those act on the LOCAL draft comments this
  // app stores, these on a review already started on GitHub. Labels name the provider
  // literally because a registry label is a static string, while the strip's own
  // buttons template the detected remote's name.
  {
    id: "finish-review-on-github",
    label: "Finish review on GitHub",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "discard-review-on-github",
    label: "Discard review on GitHub",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-stack-next",
    label: "Next pull request in stack",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-stack-previous",
    label: "Previous pull request in stack",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-stack-create",
    label: "Create pull request stack",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-stack-add",
    label: "Add to pull request stack",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-stack-dissolve",
    label: "Dissolve pull request stack",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-resolve-conflicts",
    label: "Resolve pull request conflicts",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-update-branch",
    label: "Update pull request branch",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-rerun-failed-checks",
    // Every on-screen wording the rollup button takes, verbatim, so palette search
    // finds the action from whichever button the user just read.
    label: "Re-run failed jobs / Re-run all jobs / Retry pipeline",
    category: "Pull requests",
    defaultBinding: null,
  },
  {
    id: "pr-checkout-worktree",
    label: "Check out pull request in a worktree…",
    category: "Pull requests",
    defaultBinding: null,
  },

  // Actions
  {
    id: "run-workflow",
    // Registry labels are static (no provider context here) — one label covers
    // GitHub workflows and GitLab/Bitbucket pipelines alike.
    label: "Run workflow/pipeline…",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "rerun-run",
    label: "Re-run workflow run/pipeline",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "cancel-run",
    label: "Cancel workflow run/pipeline",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "approve-workflow-run",
    label: "Approve workflow run",
    category: "Actions",
    defaultBinding: null,
  },
  // App-wide GUI zoom, registered module-level by src/lib/zoom/zoom.ts so they
  // answer on every screen. Distinct from the roadmap-zoom-* rows above.
  {
    id: "app-zoom-in",
    label: "Zoom in",
    category: "Application",
    defaultBinding: "mod+=",
  },
  {
    id: "app-zoom-out",
    label: "Zoom out",
    category: "Application",
    defaultBinding: "mod+-",
  },
  {
    id: "app-zoom-reset",
    label: "Reset zoom",
    category: "Application",
    defaultBinding: "mod+0",
  },
  // Actions tab run filters and forge link-outs, palette-only. One link id per
  // provider so each static label can name its forge.
  {
    id: "filter-runs",
    label: "Filter runs…",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "clear-run-filters",
    label: "Clear filters",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "toggle-workflows-section",
    label: "Show or hide workflows",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-github-caches",
    label: "Open Actions caches on GitHub",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-github-deployments",
    label: "Open Deployments on GitHub",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-github-attestations",
    label: "Open Attestations on GitHub",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-github-runners",
    label: "Open Runners on GitHub",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-github-usage",
    label: "Open Actions usage on GitHub",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-github-performance",
    label: "Open Actions performance on GitHub",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-gitlab-pipelines",
    label: "Open Pipelines & caches on GitLab",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-gitlab-environments",
    label: "Open Environments on GitLab",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-gitlab-ci-settings",
    label: "Open CI/CD settings (runners) on GitLab",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-gitlab-ci-analytics",
    label: "Open CI/CD analytics on GitLab",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-bitbucket-pipelines",
    label: "Open Pipelines & caches on Bitbucket",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "open-actions-bitbucket-deployments",
    label: "Open Deployments on Bitbucket",
    category: "Actions",
    defaultBinding: null,
  },
  {
    id: "edit-commit-dates",
    label: "Edit dates…",
    category: "Repository",
    defaultBinding: null,
  },
  {
    id: "attach-image",
    label: "Attach image",
    category: "Navigation",
    // Palette-only by default: it applies only while an editor that accepts
    // images is on screen, so it ships without spending a chord. Users can
    // bind a key.
    defaultBinding: null,
  },
  {
    id: "toggle-editor-expand",
    label: "Expand or collapse the description editor",
    category: "Navigation",
    // Answered only by a dialog that calls `useExpandableEditor`, from its
    // DialogContent keydown.
    defaultBinding: "mod+shift+e",
  },
] as const satisfies readonly ActionDef[];

export type ActionId = (typeof ACTIONS)[number]["id"];

/** Actions that a Mac doesn't have, since what they lead to isn't there. */
const NOT_ON_MAC: ReadonlySet<string> = new Set<ActionId>([
  "set-up-folder-menus",
]);

/** Whether `id` is an action on this system. A list of actions for the user leaves
 *  out the rest, and whatever registers one takes its `enabled` from this. */
export function isActionHere(id: ActionId): boolean {
  return platform !== "mac" || !NOT_ON_MAC.has(id);
}

/** Actions whose default differs on macOS. Read only through `defaultBindingOf`
 *  (default-binding.ts); `scripts/zoom-steps.test.mjs` reads this literal, so
 *  each entry stays one plain `"id": "binding",` pair. */
export const MAC_DEFAULT_BINDINGS: Partial<Record<ActionId, string>> = {
  "go-back": "mod+[",
  "go-forward": "mod+]",
};

/** The default `action` ships with on a platform. The table is read by own key
 *  only, so an id spelled like an `Object.prototype` member keeps its row's
 *  value. */
export function resolveDefaultBinding(
  action: { id: string; defaultBinding: string | null },
  mac: boolean,
): string | null {
  if (mac && Object.hasOwn(MAC_DEFAULT_BINDINGS, action.id)) {
    return MAC_DEFAULT_BINDINGS[action.id as ActionId] ?? null;
  }
  return action.defaultBinding;
}

export const CATEGORY_ORDER: ActionCategory[] = [
  "Application",
  "Navigation",
  "Repository",
  "Branches & stash",
  "Changes",
  "Agent",
  "Pull requests",
  "Actions",
];

/**
 * Fixed keys that aren't actions and can't be rebound — shown in the cheat
 * sheet's "Built-in" section so the documentation is complete.
 */
export const BUILT_IN_KEYS: {
  keys: string;
  what: string;
  /** Canonical binding, formatted per-platform at render (⌘ on macOS). When set,
   *  it supersedes the literal `keys` display string. */
  binding?: string;
}[] = [
  {
    keys: "↑ / ↓",
    what: "Move through lists (files, commits, PRs, repositories)",
  },
  {
    keys: "Shift+↑ / Shift+↓",
    what: "Extend the selection in History and Edit history",
  },
  {
    keys: "Shift+click",
    what: "Select a range of commits in History and Edit history",
  },
  {
    keys: "Ctrl+click",
    what: "Add or remove a commit from the selection in History and Edit history",
    binding: "mod+click",
  },
  { keys: "D", what: "Open the focused commit's date editor in Edit history" },
  { keys: "Enter", what: "Open or select the highlighted item" },
  { keys: "Space", what: "Stage or unstage the focused file in Changes" },
  { keys: "Esc", what: "Close dialogs, menus, and settings" },
  {
    keys: "Mouse back / forward",
    what: "Go back or forward through the sidebar tabs and items you visited, including other repositories you opened from the current tab, a board card or a notification",
  },
  {
    keys: "Ctrl+Enter",
    what: "Submit a comment from its text box, or a PR or issue create/edit dialog from any field",
    binding: "mod+enter",
  },
  // Display-only: "scroll" is no event key, and formatBinding passes it through
  // as spelled, matching the Settings hint and the guide.
  {
    keys: "Ctrl+scroll",
    what: "Zoom the app in or out",
    binding: "mod+scroll",
  },
];
