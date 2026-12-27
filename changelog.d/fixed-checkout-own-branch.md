- **Checking out a pull request on GitHub leaves your own branches where they are.** One
  from a fork lands on `owner/branch`, or on the branch an earlier **Checkout** made for
  it. The repository's own pull requests do the same when your branch of that name belongs
  to another remote, and so do the parent repository's when you work from a fork. An
  `owner/branch` that tracks its own published copy, or is set to push somewhere else,
  stays where it is as well. Checking out in a worktree leaves your branches alone in the
  same way. On a pull request to your own repository, **Push** can then send the commits
  you add to a fork that allows edits by maintainers. If you're on a branch you checked
  out before this update, switch to another branch and press **Checkout** again first.
