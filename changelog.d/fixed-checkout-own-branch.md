- **Checking out a pull request from a fork on GitHub leaves your own branches where they
  are.** It lands on `owner/branch`, or on the branch an earlier **Checkout** made for it.
  When you work from a fork, the parent repository's own pull requests do the same if you
  have a branch of that name, in a worktree too. An `owner/branch` that is already
  published under that name stays where it is as well, whichever way you check out. On a
  pull request to your own repository, **Push** can then send the commits you add to a
  fork that allows edits by maintainers. If you're on a branch you checked out before this
  update, switch to another branch and press **Checkout** again first.
