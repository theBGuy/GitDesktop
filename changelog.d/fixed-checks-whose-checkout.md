- **AI reviews leave your own checkouts alone.** When a repository, a worktree or
  a link to one is where GitDesktop keeps its review folder, or you review
  another commit from inside that folder, the review reads the code from a
  temporary copy instead. **Delete worktree…**, forced or not, and **Promote to
  main workspace…** first check which worktree is at that path: when it is
  another one of the repository's by now, GitDesktop keeps it and tells you which
  branch or commit it is on. Where two worktrees' paths differ only in letter
  case, as they can on Linux, only the one you chose is removed.
