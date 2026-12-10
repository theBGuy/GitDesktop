- **A fast-forward-only pull never merges a diverged branch.** When your
  branch and its upstream have diverged, **Pull** refuses the way
  `git pull --ff-only` does and makes no merge commit, even when the repository
  configures a merge strategy that would merge anyway (`pull.twohead`, or
  `-s ours` / `-s subtree` in the branch's merge options). Re-syncing a GitLab
  or Bitbucket pull request's worktree with its branch refuses a diverged
  branch the same way.
