// Single source of truth for the capability catalog. The /features page renders
// every entry, grouped by `group`; the home page renders the `highlight` subset
// as "everything else you'd reach for". `ai: true` entries are the hide-AI set —
// on the site they live under [data-view="ai"] so "Just Git" hides them wholesale
// (kept out of the non-AI groups so no group empties out in that view).
//
// Keep labels SHORT and scannable — one atomic capability each, not a paragraph.
// This mirrors the app's real feature set and is its public catalog (the README
// keeps only headline highlights); when a feature ships or changes, update the
// matching entry here in the same change.

export interface Capability {
  label: string;
  group: string;
  /** AI feature — hidden in the "Just Git" view. */
  ai?: boolean;
  /** Surfaced in the home page's curated highlights. */
  highlight?: boolean;
}

// Non-AI groups render in both views, in this order; AI groups follow, gated.
export const GROUP_ORDER = [
  "Diffs & staging",
  "Branches & history",
  "Rewrite & recovery",
  "Pull requests & review",
  "Forges & trackers",
  "Issues & discussions",
  "Projects",
  "CI, tags & releases",
  "Repository & workspace",
  "Admin & settings",
  "Keyboard & Markdown",
  "AI · generate & review",
  "AI · agents & sessions",
  "AI · MCP & providers",
] as const;

export const capabilities: Capability[] = [
  // — Diffs & staging —
  {
    group: "Diffs & staging",
    label: "Unified & split diffs, syntax-highlighted in ~190 languages",
  },
  {
    group: "Diffs & staging",
    label:
      "Hide whitespace changes in working-tree, commit, file-history, compare, stash and pull request diffs, so re-indented code shows only the lines whose content changed",
  },
  {
    group: "Diffs & staging",
    label:
      "Line, hunk & file staging — drag the line numbers or use a keybind; one drag picks up added and removed lines together in unified or split view, with Shift to take one side; files that aren't UTF-8 text stage and discard as a whole",
  },
  {
    group: "Diffs & staging",
    label:
      "Space on a focused file stages or unstages it — staging the last change in the file you're viewing opens the next file in the list (the one above it, at the end of a section), and unstaging works the same way in Staged",
  },
  {
    group: "Diffs & staging",
    label:
      "Double-click a changed file to open it in your editor, or its default program",
  },
  {
    group: "Diffs & staging",
    label: "Stage or discard part of a brand-new, untracked file",
  },
  {
    group: "Diffs & staging",
    label: "Image diffs with dimensions and file sizes",
  },
  {
    group: "Diffs & staging",
    label:
      "Swipe, onion skin and difference views for changed images, with the last view remembered",
  },
  {
    group: "Diffs & staging",
    label: "Collapsible surrounding context",
  },
  {
    group: "Diffs & staging",
    label:
      "Expand the lines around a change in pull request diffs — GitHub, GitLab and Bitbucket, GitHub fork pull requests included",
  },
  {
    group: "Diffs & staging",
    label: "Image previews in pull request files and commits",
  },
  {
    group: "Diffs & staging",
    label:
      "Binary files show their size change — old and new size, and how much larger or smaller, on GitHub and Bitbucket pull requests too",
  },
  {
    group: "Diffs & staging",
    label:
      "Open a non-image binary file with unstaged changes, or one an agent session changed, in its default program, or show it in Explorer, right from its diff",
  },
  {
    group: "Diffs & staging",
    label:
      "Raw ⇄ Preview toggle on markdown & MDX diffs — read the change as rendered prose, repository images included",
    highlight: true,
  },
  {
    group: "Diffs & staging",
    label: "Filter the changes list by path or category",
  },
  {
    group: "Diffs & staging",
    label: "Filter the file list beside a diff by path",
  },
  {
    group: "Diffs & staging",
    label:
      "Group the file list beside a diff by directory, with collapsible folders and arrow-key folding",
  },
  {
    group: "Diffs & staging",
    label:
      "Flat list ⇄ compacted directory tree in the Changes panel — collapsible folders, keyboard-first",
  },
  {
    group: "Diffs & staging",
    label:
      "Stage, unstage, discard or stash the shown files of a folder from its context menu in the directory tree view",
  },
  {
    group: "Diffs & staging",
    label:
      "Collapse the Staged or Changes section to focus on the other, counts and Stage all / Unstage all still in reach",
  },
  {
    group: "Diffs & staging",
    label: "Per-file added/deleted line counts on the changes list",
  },
  {
    group: "Diffs & staging",
    label: "Commit with co-authors suggested from history; amend, undo, revert",
  },
  {
    group: "Diffs & staging",
    label:
      "Commit options: skip the pre-commit and commit-msg hooks for one commit, add Signed-off-by, push a published branch after each commit",
  },
  {
    group: "Diffs & staging",
    label:
      "Pop the commit box out into a dialog — a roomier editor with your staged files alongside",
  },
  { group: "Diffs & staging", label: "Recoverable, recycle-bin discards" },

  // — Branches & history —
  {
    group: "Branches & history",
    label:
      "Branch compare — ahead/behind, three-dot diff, jump to PR, commit menu + tags, against local or any remote's branches",
    highlight: true,
  },
  {
    group: "Branches & history",
    label: "Update a branch from its upstream — no checkout needed",
  },
  {
    group: "Branches & history",
    label:
      "Push or publish a branch to any remote — no checkout needed, with its progress on the branch's row; pushes follow Git's push-remote settings, and publishing a new branch asks first and names where it's going",
  },
  {
    group: "Branches & history",
    label:
      "Rename a branch on its remote too — open pull or merge requests on the old name are listed before you confirm, and the dialog says so when it couldn't check for them",
  },
  {
    group: "Branches & history",
    label:
      "Start a branch from any base — another local branch or a remote ref",
  },
  {
    group: "Branches & history",
    label: "Check out or delete remote-only branches from the switcher",
  },
  {
    group: "Branches & history",
    label: "Archive branches — hide from the switcher without deleting",
  },
  {
    group: "Branches & history",
    label:
      "Pull request chip in the switcher on branches with a recent same-repo PR or a local one — open, draft, merged or closed at a glance, and a click opens it",
  },
  {
    group: "Branches & history",
    label:
      "Pull request number under the branch name — see which open pull or merge request you're about to commit to, and open it from the command palette",
  },
  {
    group: "Branches & history",
    label:
      "Keep a branch local — Push, Publish, force push and Create PR are held with the reason, plus an optional pre-push hook that stops terminal pushes in that clone",
  },
  {
    group: "Branches & history",
    label:
      "Clean up branches in bulk — archive or delete stale ones in one sweep, filtered by merged, closed pull request, or idle",
    highlight: true,
  },
  {
    group: "Branches & history",
    label:
      "See whether a stale branch's work already went into the default branch before you delete it, usually even when later commits edited the same lines (Git 2.38+)",
  },
  {
    group: "Branches & history",
    label:
      "Include worktree-held branches in a cleanup, removing each clean, unlocked worktree first unless it holds another one",
  },
  {
    group: "Branches & history",
    label:
      "Restore a deleted branch at its commit — from the delete notice or from Recover lost work, with Clean up deleting each branch only at the commit it listed",
  },
  {
    group: "Branches & history",
    label: "Paged, filterable commit history with rich detail",
  },
  {
    group: "Branches & history",
    label:
      "Read several commits as one diff — select a run in History, with a line that points out any commits a merge brings in",
  },
  {
    group: "Branches & history",
    label:
      "Search all history by message or SHA — paste a full or short hash to find its commit",
  },
  { group: "Branches & history", label: "File history & line blame" },
  {
    group: "Branches & history",
    label:
      "Open a commit, a branch or a comparison on its GitHub, GitLab or Bitbucket page",
  },
  {
    group: "Branches & history",
    label:
      "Copy a file's path from a commit, comparison or pull request, or, with that branch checked out, open the file in your editor or its default program, or show it in Explorer",
  },
  { group: "Branches & history", label: "Commit-author avatars in history" },
  { group: "Branches & history", label: "Unpushed commits flagged in history" },

  // — Rewrite & recovery —
  {
    group: "Rewrite & recovery",
    label:
      "Interactive rebase — reword / squash / fixup / edit / drop / reorder, atomic replay, newest- or oldest-first list",
    highlight: true,
  },
  {
    group: "Rewrite & recovery",
    label:
      "Edit a commit's author and committer dates — one commit or several, typed or picked",
  },
  {
    group: "Rewrite & recovery",
    label: "Change base — replay only a branch's own commits onto a new base",
  },
  {
    group: "Rewrite & recovery",
    label: "Cherry-pick commits onto the current or another branch",
  },
  {
    group: "Rewrite & recovery",
    label:
      "Merge preview — fast-forward / already up to date / clean / which files conflict / no shared history, before you merge",
    highlight: true,
  },
  {
    group: "Rewrite & recovery",
    label:
      "In-app conflict editor — current / incoming / both, a conflicts-left count with next / previous jumps, submodule conflicts resolved by picking a commit, or mark files resolved as they stand on disk",
  },
  { group: "Rewrite & recovery", label: "Stash browser" },
  {
    group: "Rewrite & recovery",
    label:
      "Stash and reapply — one click when a pull, merge, rebase, update or switch is blocked",
  },
  {
    group: "Rewrite & recovery",
    label:
      "Recover lost work — git fsck for orphaned stashes, restored non-destructively",
  },
  {
    group: "Rewrite & recovery",
    label:
      "Operation journal — records risky ops, and names the one a crash interrupted and where it started",
  },

  // — Pull requests & review —
  {
    group: "Pull requests & review",
    label: "PRs on GitHub, GitLab & Bitbucket + private, offline local PRs",
    highlight: true,
  },
  {
    group: "Pull requests & review",
    label: "Local PRs follow a branch renamed in GitDesktop",
  },
  {
    group: "Pull requests & review",
    label:
      "Promote a local PR to GitHub, GitLab or Bitbucket — title, description & comments carry over",
  },
  {
    group: "Pull requests & review",
    label:
      "Local-PR merges pre-show conflicts, resolved in an isolated worktree",
  },
  {
    group: "Pull requests & review",
    label:
      "Resolve a local PR's conflicts before it's approved, in an isolated worktree",
  },
  {
    group: "Pull requests & review",
    label:
      "A local PR's approval is for one commit, so Merge waits when the branch moves on",
  },
  {
    group: "Pull requests & review",
    label:
      "See when a pull request won't merge cleanly — and resolve the conflicts in-app, in an isolated worktree",
  },
  {
    group: "Pull requests & review",
    label:
      "A blocked merge names why — unmet checks & required approvals (GitHub), the blocking reason (GitLab)",
  },
  {
    group: "Pull requests & review",
    label:
      "Edit the merge commit message before you merge, in a box you can expand and search, with Reset to default (GitHub, GitLab, Bitbucket & local PRs)",
  },
  {
    group: "Pull requests & review",
    label:
      "Merge dialog starts from a GitLab or Bitbucket request's own delete-source-branch choice",
  },
  {
    group: "Pull requests & review",
    label: "Set labels & assignees when you open a PR/MR (GitHub & GitLab)",
  },
  {
    group: "Pull requests & review",
    label:
      "Searchable label picker — create a new label, color included, while opening or editing a PR or issue (GitHub & GitLab) or on a GitHub discussion",
  },
  {
    group: "Pull requests & review",
    label:
      "A PR you're opening holds its place in its list — title, branches & draft state, then its number",
  },
  {
    group: "Pull requests & review",
    label:
      "Create checks for a branch's already-open PR into the same base and links you to one it finds (GitHub, GitLab & Bitbucket)",
  },
  {
    group: "Pull requests & review",
    label:
      "A failed PR create raises a notification — branch and reason named, even when it fails in the background",
  },
  {
    group: "Pull requests & review",
    label:
      "Link related issues as you open or edit a PR — auto-detected from your branch and commits (GitHub & GitLab; Bitbucket via linked Jira)",
  },
  {
    group: "Pull requests & review",
    label: "Request reviewers on a PR/MR (GitHub, GitLab & Bitbucket)",
  },
  {
    group: "Pull requests & review",
    label:
      "Draft pull requests — flip between draft and ready either way (GitHub, GitLab & Bitbucket), or have new PRs start as drafts",
  },
  {
    group: "Pull requests & review",
    label: "Inline review comments — reply, resolve, apply suggestions locally",
    highlight: true,
  },
  {
    group: "Pull requests & review",
    label:
      "Compose a review from the diff — batch drafts, submit with a verdict, and a retry from the same dialog that could post twice asks first",
  },
  {
    group: "Pull requests & review",
    label:
      "Drill into a PR's commits — per-file diffs, whole-commit & line comments",
  },
  {
    group: "Pull requests & review",
    label:
      "PR activity feed — reviews, comments, grouped commits, stale-approval marks, all timestamped",
  },
  {
    group: "Pull requests & review",
    label: "Comment on commits from History — whole-commit or line-anchored",
  },
  {
    group: "Pull requests & review",
    label:
      "Fork · Upstream lens — browse & work a fork's PRs and issues or the parent's",
  },
  {
    group: "Pull requests & review",
    label:
      "Fork PR maintainer actions — approve blocked workflow runs, update the branch, and push follow-ups to the contributor's fork",
  },
  {
    group: "Pull requests & review",
    label:
      "Stacked PRs — position badges and a stack navigator; create, extend, or dissolve a stack from the PR view; on GitHub, merge a stack bottom-up in one go",
  },
  {
    group: "Pull requests & review",
    label:
      "Retarget a pull request's base branch from the edit dialog — on GitHub, GitLab, and Bitbucket",
  },
  {
    group: "Pull requests & review",
    label:
      "Unfinished-review notice — a review you started on GitHub surfaces on the PR, to finish or discard",
  },
  {
    group: "Pull requests & review",
    label:
      "Triage the PR list — All | Mine | Needs review presets and whole-repo filters (GitHub & GitLab), with grouping by your review state (GitHub)",
    highlight: true,
  },
  {
    group: "Pull requests & review",
    label:
      "Open, Merged & Closed PR tabs — merged work kept apart from PRs closed without merging",
  },
  {
    group: "Pull requests & review",
    label:
      "Refresh the PR list on demand — one press re-reads the list, its checks, conflict chips, review grouping & the pull request you have open",
  },

  // — Forges & trackers —
  {
    group: "Forges & trackers",
    label: "GitHub, GitLab & Bitbucket — first-class, each on its own identity",
    highlight: true,
  },
  {
    group: "Forges & trackers",
    label: "GitHub Enterprise — same features, via gh",
  },
  {
    group: "Forges & trackers",
    label: "Self-managed GitLab — any host glab is signed in to",
  },
  {
    group: "Forges & trackers",
    label: "Multiple accounts, switch the active one per host",
  },
  {
    group: "Forges & trackers",
    label:
      "Sign in & reconnect in-app — session-expired detection & token-expiry warnings, rate limits told apart (with GitHub's reset time, and most GitHub requests a limit covers held back until it lifts), plus scope hints that reconnect with the needed scope",
  },
  {
    group: "Forges & trackers",
    label:
      "Repo switcher — forge logo & visibility badge per row, grouped by owner",
  },
  {
    group: "Forges & trackers",
    label: "Jira Cloud — link a project, browse & work issues in-app",
    highlight: true,
  },
  {
    group: "Forges & trackers",
    label: "Jira keys in branches, commits & PRs link back to the Issues tab",
  },

  // — Issues & discussions —
  {
    group: "Issues & discussions",
    label: "GitHub & GitLab issues, plus private local to-dos",
  },
  {
    group: "Issues & discussions",
    label:
      "Refresh the issue list on demand — forge, local & linked-Jira lists in one press",
  },
  {
    group: "Issues & discussions",
    label:
      "Code TODOs — scan TODO/FIXME/HACK comments, jump to blame, promote to an issue",
    highlight: true,
  },
  {
    group: "Issues & discussions",
    label:
      "Issue types, sub-issues & dependencies on GitHub; related issues on GitLab",
  },
  {
    group: "Issues & discussions",
    label:
      "Issue list filters — All | Mine, plus author & label across the whole repository (GitHub & GitLab)",
  },
  {
    group: "Issues & discussions",
    label:
      "Issue activity timeline — labels, assignees, milestones, renames, linked PRs, mentions & state changes, with actor avatars",
  },
  {
    group: "Issues & discussions",
    label:
      "Issue housekeeping in one menu — lock, duplicate, transfer (move on GitLab) & delete, plus pin on GitHub",
  },
  {
    group: "Issues & discussions",
    label: "GitHub Discussions — read, start, comment, react & upvote",
  },
  {
    group: "Issues & discussions",
    label:
      "Close or reopen with a comment — on PRs, issues & discussions, your draft posts alongside",
  },

  // — Projects —
  {
    group: "Projects",
    label:
      "Project boards — GitHub Projects as a kanban, table or roadmap, with saved views and drag or keyboard reordering",
  },
  {
    group: "Projects",
    label:
      "Project board columns — from Status or any single-select field, or by iteration for a sprint board",
  },
  {
    group: "Projects",
    label:
      "Project card order — in a view without a sort, drag cards to a new place or another column, or reorder them from the keyboard, and the change is saved to the project on GitHub",
  },
  {
    group: "Projects",
    label:
      "Project cards & drafts — add issues, PRs or Markdown drafts, edit a draft or convert it to an issue & peek at issue and PR cards with Space",
  },
  {
    group: "Projects",
    label:
      "Project cards open in the app — another repository's issue or PR in your local clone of it or of your fork (through its upstream remote), or across a fork, with Open on GitHub always one row away",
  },
  {
    group: "Projects",
    label:
      "Project card actions — move, archive, restore or remove a card from its menu or many at once, and set fields across a selection in one go",
  },
  {
    group: "Projects",
    label:
      "Project tables — a saved table view's columns, sort & foldable row groups, with field values edited right in their cells",
  },
  {
    group: "Projects",
    label:
      "Project roadmaps — item bars on a month, quarter or year axis marking today, the current iteration & milestones, with dates you nudge from the keyboard",
  },
  {
    group: "Projects",
    label:
      "Project status updates — the latest status, note & target date above the board, the history newest-first, and post, edit or delete your own updates",
  },
  {
    group: "Projects",
    label:
      "Project & view management — create, edit, close, reopen or delete projects; add, rename, duplicate or delete saved views",
  },
  {
    group: "Projects",
    label: "GitHub Projects — link issues & PRs to repo and owner projects",
  },
  {
    group: "Projects",
    label:
      "Project field values — read & set Status, Priority, Iteration & dates on issues and PRs, plus organization issue fields on issues",
  },

  // — CI, tags & releases —
  {
    group: "CI, tags & releases",
    label: "GitHub Actions — runs, jobs, steps, re-run, cancel & dispatch",
    highlight: true,
  },
  {
    group: "CI, tags & releases",
    label:
      "GitLab & Bitbucket pipelines — runs, job logs, re-run, cancel & trigger, in-app",
  },
  {
    group: "CI, tags & releases",
    label:
      "CI checks rollup — pass/fail/pending/skipped, live step progress on running Actions checks, one-click re-run of failed or cancelled runs, plus single failed jobs (GitHub & GitLab; fork-sourced MRs link out)",
  },
  {
    group: "CI, tags & releases",
    label:
      "Actions run filters & typed inputs — filter runs by workflow, event, status, branch and actor; typed Run-workflow inputs; a Workflows section and forge link-outs (GitLab & Bitbucket take the pipeline filters)",
  },
  {
    group: "CI, tags & releases",
    label:
      "Tags, releases & cross-platform assets — edit notes (GitHub & GitLab), sync the updater manifest (GitHub)",
  },
  {
    group: "CI, tags & releases",
    label:
      "Insights graphs — commit activity, code frequency, contributors & a punch card, computed from your clone: offline, private repos, no token or rate limit",
  },
  {
    group: "CI, tags & releases",
    label:
      "Fork activity — a repo's recently active forks, with ahead/behind on GitHub",
  },
  {
    group: "CI, tags & releases",
    label:
      "Star history — a GitHub repo's stars week by week, over a year or all time",
  },
  {
    group: "CI, tags & releases",
    label:
      "Findings tab — GitHub Dependabot/scanning alerts & advisories; GitLab SAST, secrets & code quality; Bitbucket Code Insights",
    highlight: true,
  },

  // — Repository & workspace —
  {
    group: "Repository & workspace",
    label: "Clone, add local, create (README/.gitignore/license) or fork",
  },
  {
    group: "Repository & workspace",
    label:
      "Make a folder a repository — open, drop or name a folder that isn't one yet and start there, with nothing committed yet and a README or .gitignore if you want one",
    ai: false,
  },
  {
    group: "Repository & workspace",
    label:
      "Terminal command — gitdesktop open brings up the repository in the current folder, and gitdesktop clone opens the Clone dialog filled in; add it in Settings, which says if your shell profile needs a line too (the Linux .deb and .rpm already include it)",
    ai: false,
  },
  {
    group: "Repository & workspace",
    label:
      "Folder menus — right-click a folder and choose Open in GitDesktop: in Finder it comes with the app, and in File Explorer, Dolphin and Thunar you turn it on in Settings",
    ai: false,
  },
  {
    group: "Repository & workspace",
    label:
      'GitHub links — the "Open with GitHub Desktop" button on github.com (on Linux, "Checkout with GitHub Desktop" on pull requests) opens the repository or pull request in GitDesktop, asks before it switches to a branch, and can show a file in its folder, once you turn that on in Settings; nothing is cloned and no branch is switched until you press a button',
    ai: false,
  },
  {
    group: "Repository & workspace",
    label:
      "Repository tabs — keep the repositories you work in as tabs above every screen, switch with a click or a shortcut, and open a My work row, board card, task run or notification in its repository's tab; while the app stays open, each tab comes back to where you left it, its lists' filters, searches and scroll positions included, and the first eight tabs you aren't on show how many files changed there and a dot for new notifications or finished tasks",
  },
  {
    group: "Repository & workspace",
    label:
      "Explore repositories — search GitHub, GitLab & Bitbucket, then clone, fork or star",
    ai: false,
    highlight: true,
  },
  {
    group: "Repository & workspace",
    label:
      "My work — one cross-repo inbox of your open GitHub PRs and issues, GitLab MRs and issues, and PRs from your recent Bitbucket repositories",
    ai: false,
    highlight: true,
  },
  {
    group: "Repository & workspace",
    label:
      "Clone to review — open a pull request from My work in a repository you haven't added to GitDesktop: clone its repository and land on the request",
    ai: false,
  },
  {
    group: "Repository & workspace",
    label:
      "My work filters — narrow the inbox by forge or host, and by what's waiting on your review or already reviewed",
    ai: false,
  },
  {
    group: "Repository & workspace",
    label:
      "Update a fork from its upstream — fetch, then fast-forward or merge",
  },
  {
    group: "Repository & workspace",
    label:
      "Detach from a fork — remove the upstream remote from the repository menu, palette, or settings; leave the fork network on GitHub, GitLab, or Bitbucket (in-app on GitLab)",
  },
  {
    group: "Repository & workspace",
    label:
      "Publish a local repo to GitHub, GitLab or Bitbucket — choose the GitHub owner or Bitbucket workspace",
  },
  {
    group: "Repository & workspace",
    label:
      "Locate a moved repo — repoint the entry and bring its local PRs, issues, review history & automations along",
    ai: false,
  },
  {
    group: "Repository & workspace",
    label:
      "Worktree manager — create, switch, rename, lock, promote & remove, with a last-active time per worktree",
  },
  {
    group: "Repository & workspace",
    label:
      "Open a branch's worktree from its row in the branch list, with the worktree actions on the branch's context menu",
  },
  {
    group: "Repository & workspace",
    label:
      "Reopen a repository in the worktree you left it from, with the worktree named on its row and Shift-click to open the main workspace",
  },
  {
    group: "Repository & workspace",
    label:
      "Check out a GitHub, GitLab, or Bitbucket pull or merge request in place, or into its own worktree so reviewing it never touches your current branch or files",
  },
  {
    group: "Repository & workspace",
    label:
      "Submodule manager — add, remove, update & track branches, edit URLs, open as repo",
    highlight: true,
  },
  {
    group: "Repository & workspace",
    label:
      "Pin a submodule to any commit: pick it from a branch or tag's history and it is checked out and staged together",
  },
  {
    group: "Repository & workspace",
    label:
      "Changed submodules say what changed in the Changes list, with the commits and uncommitted files listed in place of a diff",
  },
  {
    group: "Repository & workspace",
    label:
      "Tasks — register a repo script or write one inline and run it in an interactive terminal, kept to one repository or available in all; a run keeps going across tab and repository switches, one per folder (a worktree is its own), listed in the Activity bell's In progress list with Stop and a click to its Tasks tab, a run that finished unseen kept there until you see or dismiss it and counted by a check on the bell (in a narrow window, by its hover text), and a prompt before quitting from the app or updating",
    highlight: true,
  },
  {
    group: "Repository & workspace",
    label:
      "Manage tracked & ignored files — untrack without deleting, see the rule behind each ignored file or folder, then force-add it or remove the rule",
  },
  {
    group: "Repository & workspace",
    label:
      "Remove a repository from the app — keep its folder, or send it to the Recycle Bin or Trash in the same step",
  },
  {
    group: "Repository & workspace",
    label:
      "Force pushes use --force-with-lease, plus --force-if-includes where your Git can check it (2.30+)",
  },
  {
    group: "Repository & workspace",
    label:
      "Publish a branch under its own name when it tracks a differently named one, from the sync bar or the branch's menu; a push into the tracked branch is left out when that's the remote's default branch",
  },
  {
    group: "Repository & workspace",
    label:
      "Rewrite-aware divergence — a server-rebased branch gets a confirmed Reset to origin/…",
  },
  {
    group: "Repository & workspace",
    label:
      "Fork-point guard — a rebase pull asks before an upstream rewrite drops your commits, or before replaying them onto unrelated history it can't trace",
    highlight: true,
  },
  {
    group: "Repository & workspace",
    label: "Auto-fetch — quiet background sync, never auto-pulls",
    highlight: true,
  },
  {
    group: "Repository & workspace",
    label:
      "Keep other branches current — an opt-in setting fast-forwards branches that are only behind after a fetch or pull",
  },
  {
    group: "Repository & workspace",
    label:
      "Activity & notifications inbox — never miss a finished review or check",
    highlight: true,
  },
  {
    group: "Repository & workspace",
    label:
      "Per-source notification controls — in-app vs OS channels, failures-only CI, per-repo overrides",
  },
  {
    group: "Repository & workspace",
    label:
      "Clickable system notifications — click one to open the pull request, run or repository it's about (on Windows, from Action Center too, even after you quit the app)",
  },
  {
    group: "Repository & workspace",
    label:
      "Environment & CLI health check — each tool's version, path & sign-in state where it can be checked, with Install & Update links",
  },
  {
    group: "Repository & workspace",
    label: "Native macOS menu bar — File menu with Open Recent",
  },
  {
    group: "Repository & workspace",
    label:
      "Remembers window size, position & maximized state, and reopens on a display that's still connected",
  },
  {
    group: "Repository & workspace",
    label:
      "Narrow windows & split-screen layouts — down to 640px at 100% zoom, with a collapsible sidebar and diff file list",
  },
  {
    group: "Repository & workspace",
    label: "Themes — System, Light, Dark & a softer Slate",
  },
  {
    group: "Repository & workspace",
    label:
      "Choose the three tabs in the repository sidebar's row, and their order",
  },
  {
    group: "Repository & workspace",
    label:
      "Put the sidebar's tabs down the side, with every tab one click away",
  },
  {
    group: "Repository & workspace",
    label:
      "Interface zoom — 80–200% (capped to what your display fits), from the keyboard, Ctrl/⌘+scroll or a Settings stepper with one-press Reset",
  },

  // — Admin & settings —
  { group: "Admin & settings", label: "Repo settings & webhooks (admin)" },
  { group: "Admin & settings", label: "Collaborators & invitations (admin)" },
  {
    group: "Admin & settings",
    label: "Branch rulesets — create, edit, enable/disable (admin)",
  },
  {
    group: "Admin & settings",
    label: "Code security & analysis toggles (admin)",
  },
  {
    group: "Admin & settings",
    label:
      "Danger zone — rename, archive, visibility, transfer, delete (admin)",
  },
  {
    group: "Admin & settings",
    label: "GitHub Pages — source, custom domain, HTTPS (admin)",
  },
  {
    group: "Admin & settings",
    label: "Actions/Dependabot/Codespaces secrets & variables (admin)",
  },
  {
    group: "Admin & settings",
    label: "Edit the Sponsor button (.github/FUNDING.yml)",
  },
  { group: "Admin & settings", label: "Branch-protection rules, locally" },
  {
    group: "Admin & settings",
    label:
      "Promotion branches — update offers withheld on their PRs and branch menus",
  },
  {
    group: "Admin & settings",
    label: "Per-repo merge default — start with the head-branch delete ticked",
  },
  {
    group: "Admin & settings",
    label: "Git hooks manager — husky / pre-commit / lefthook aware",
  },
  {
    group: "Admin & settings",
    label: "Edit git config — identity, default branch, line endings",
  },

  // — Keyboard & Markdown —
  {
    group: "Keyboard & Markdown",
    label:
      "Command palette + rebindable, filterable keys — down to a single key",
    highlight: true,
  },
  { group: "Keyboard & Markdown", label: "Arrow-key navigation on every list" },
  {
    group: "Keyboard & Markdown",
    label:
      "Type on a closed branch picker to open it and search — in Compare, in the New branch dialog, and for a submodule's commit",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Back & Forward — keys or mouse side buttons, across repositories after a board card or notification, and back to what a repository tab showed before",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Find in page — release notes, conversations, commit comment lists, project status updates, READMEs, Dependabot alerts, security advisories, GitLab findings, Markdown previews and the comments drawn in diffs, the guide, and the merge message or release notes you're writing, with Match case and Match whole word",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "In-app user guide — opens on the page about the screen you're on, searches every page, and lists the headings of the one you're reading",
  },
  { group: "Keyboard & Markdown", label: "Generated shortcut cheat sheet" },
  { group: "Keyboard & Markdown", label: "GitHub-Desktop-compatible defaults" },
  {
    group: "Keyboard & Markdown",
    label: "Markdown editor — formatting toolbar & live preview",
    highlight: true,
  },
  {
    group: "Keyboard & Markdown",
    label:
      "GitHub-style rendered Markdown — task-list checkboxes & language-tagged code blocks highlighted in ~190 languages, in the same colors as diffs",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Copy button on code blocks in rendered Markdown — take a command or a snippet from a description, comment or README in one press",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Mermaid flowcharts drawn in rendered Markdown — descriptions, comments, READMEs and Markdown previews show the diagram in your theme's colors; it opens in the image viewer, and its source stays one click away",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Collapsible comment box — reclaim reading space, actions stay docked",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Expandable description editor — grow an issue, PR, discussion, Jira, draft or status update dialog to nearly full height",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Ask before discarding a draft — many create and edit dialogs, comment and reply boxes, review summaries and edited merge or squash messages confirm before a close drops text you've written, and Keep editing returns to it",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Jump to either end of a long thread — scroll-aware buttons on PR, issue & discussion conversations",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "@mention & #reference autocomplete, plus !123 on GitLab, with open, closed and merged work marked by state — GitHub & GitLab comments, replies, release notes, local PRs & issues",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Images in comments & descriptions — paste a screenshot or attach an image in GitHub & GitLab issue and pull request comments, new issues & pull requests, and title and description edits",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Reference autolinks — #123, @user, and GitLab's !123 open the issue, pull request, or profile they name",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Lists follow the references you open — a #123, a !123 or a linked Jira project's issue key that opens in the app switches the issue or pull request list to the matching state tab and scrolls to its row when the list shows it; an issue or local pull request that opens after you create it, and the issue or pull request a promote opens, do the same",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Reference preview cards — hover or Tab to a #123 or !123 for its state, title & author, or to an @user for their avatar & handle",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Link previews — hover or Tab to a link for its domain & full URL, plus the page's title, description & image",
  },
  {
    group: "Keyboard & Markdown",
    label:
      "Fullscreen image viewer — screenshots in any rendered body and both sides of an image diff, with fit/100% zoom and arrow-key stepping in fit view",
  },

  // — AI · generate & review —
  {
    group: "AI · generate & review",
    ai: true,
    label: "Generated commit messages, PR & issue titles/descriptions",
    highlight: true,
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "AI branch names — from your in-progress changes, or the branch's own committed work",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label: "AI suggests PR/MR labels from your repo's existing set",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label: "AI issue drafting from your repo's templates",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label: "AI repo descriptions & topics",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Generate a task's script from plain English — or analyze one to document it",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label: "AI code review & security audit on any PR",
    highlight: true,
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Hand review context to the AI reviewer — per-branch notes deposited by your agent, read by every review (automated or one you start) with a per-run opt-out",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Agentic review — a review you start from the panel pulls the diff file by file past the prompt's cut, plus files, search & history, read-only (Codex and Antigravity reviews reach less)",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Reviews keep running in the background, and finish after you close the window while 'Keep running in the tray when the window is closed' is on (the default)",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label: "Queue the other review mode while one streams — runs it next",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Post any past review from its history row — posted ones are marked, and posting twice asks first",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Review effort — dial the reviewer's reasoning from a light pass to Max",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Review timeout — agentic reviews get 20 minutes, or pin your own limit",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "AI ignore patterns — .gitignore syntax, keeping chosen files' diffs out of drafts and non-agentic reviews (agent sessions, agentic reviews and Codex can read them anyway)",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "AI excluded files view — every hidden file with the rule that hid it, a warning on a ! line that decides nothing, and rule removal in place",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label: "Iterative reviews build on the last round & other bots' findings",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Re-reviews remember the discussion — triage replies honored, context sized to your model",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Reviews converge — a fuller first round, non-blocking leftovers listed apart",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Every re-review ends with a verdict — blocking issues remain, or merge when ready",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Reviews know where your docs live — one finding names every stale surface",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "AI reviews are clearly machine-authored — post as a GitLab project bot",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Automations — review or audit on commit, PR open, or new commits, with notifications for everything or failures only",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label:
      "Automation history — a per-repo log of what ran, what was skipped & why, plus run an automation on demand",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label: "Resolve merge conflicts with AI — review the proposal, then accept",
  },
  {
    group: "AI · generate & review",
    ai: true,
    label: "Debug failed CI with AI — logs to a root-cause & fix",
  },

  // — AI · agents & sessions —
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Research, plan and edit in one session with Claude, Codex, Copilot, opencode or Antigravity (Antigravity on Windows)",
    highlight: true,
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Four permission levels: Manual, Accept edits, Auto and Never asks (which ones depends on the agent)",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Answer an agent's requests and questions in the app, with the whole command or the lines an edit would change in view: allow once, allow for the session, or decline and say why",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Steer an agent while it works (Claude, Codex, opencode, Antigravity; in a container, or with an older CLI, a message waits for the next turn), or queue messages for its next turns",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Go back to an earlier message, with the files as they were then if you like, or fork the session from there",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Attach files and pictures to a message by pasting, dropping or picking them",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Comment on lines of an agent's changes and send the comments with your next message",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Give an agent a goal to work toward turn after turn, with limits on turns, time and cost",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Schedule agent sessions: once, daily, on weekdays or weekly, while GitDesktop is open",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label: "Ask a side question in a side chat while the session goes on",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label: "Let one agent ask another for a second opinion, read-only",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Change the agent or model in the middle of a session, see which model Claude is on after it switches by itself, or have it ask you first",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Work in a new worktree or in your current checkout, chosen per session",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Start a session from an issue or from a pull request's newest commit",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Open a pull request on GitHub, GitLab or Bitbucket (or a local one) from a session, with a branch name and commit message you pick, and push more commits as it goes on",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Sessions can go on by themselves after a restart or an update (can be turned off)",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Searchable model picker with the live opencode, Codex, Copilot and Antigravity catalogs, or type an id yourself (Copilot and Antigravity take only models they offer)",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label: "Default agent — pin one, or follow a CLI-agent AI provider",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "opencode 1.x and 2.x (2.x from 2.2.0, tested with opencode 2.2.0 to 2.3.2) — on opencode 2, effort levels follow the model",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Watch the agent work step by step, with its changes per turn or for the whole session beside the conversation",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Send the same task to two to five agents and keep the best, with a cost estimate from past sessions that recorded one",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Run agents that edit in a Docker/Podman sandbox (opt-in), per session or by default (every agent but Antigravity; one turn at a time, without asking)",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label: "Add per-repo tools to the agent container via a custom image",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Integrated terminal in each session (host & container), kept running with its output across session, tab and repository switches until the session ends or GitDesktop quits or updates",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Container terminal — choose the ports to publish, then reconnect to or stop a container that's still running",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Research a topic with web search — Brainstorm & Deep research, cited",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Plan a change, with its file paths checked against the repo, then start editing in the same conversation or file it as an issue (local, GitHub or GitLab)",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label: "Hand an issue to an agent to plan or to solve",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Find in page through the AI review you run on a pull request, the saved reviews you expand under Previous reviews, and the conversation of an agent session",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Sessions sorted by what needs you, what works and what is ready, with search through the conversations and an alert when one finishes or needs you",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Pin and snooze sessions; finished ones move out of the way after a time you choose",
  },
  {
    group: "AI · agents & sessions",
    ai: true,
    label:
      "Slash commands & Agent Skills in the agent composer — project and global, the shared .agents/skills folder included (Antigravity reads the project's .agents/skills only)",
  },

  // — AI · MCP & providers —
  {
    group: "AI · MCP & providers",
    ai: true,
    label:
      "Use GitDesktop as an MCP server — read-only default, opt-in write ladder",
    highlight: true,
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label:
      "Projects over MCP — agents read GitHub project boards, and with remote writes on add & move cards, set fields and post status updates",
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label:
      "Jira over MCP — agents read the linked project's issues, and with remote writes on comment, close or reopen, create, assign, log work & set estimates",
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label: "Trigger GitDesktop's AI generation from an external MCP client",
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label:
      "Bring your own MCP servers, opted in per session (local servers only with Codex)",
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label: "Browse the official MCP registry to add servers",
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label:
      "Bring your own model — Anthropic, OpenAI, Google AI Studio, OpenRouter, Ollama, or a keyless agent CLI (generation & review)",
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label:
      "opencode with no API key or sign-in, on the free models in its hosted catalog (agent sessions & reviews)",
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label:
      "Google Antigravity CLI with no API key, through your Google account (Windows, agy 1.5.20 or newer) — generation, reviews and agent sessions; effort follows the model",
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label:
      "Google AI Studio as a first-class provider — paste an AI Studio key and pick from your live Gemini catalog",
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label: "Point AI at a custom or LAN Ollama / OpenAI-compatible server",
  },
  {
    group: "AI · MCP & providers",
    ai: true,
    label: "Keys live in your OS keychain; one switch hides every AI surface",
  },
];

export const highlightCapabilities = capabilities.filter((c) => c.highlight);
