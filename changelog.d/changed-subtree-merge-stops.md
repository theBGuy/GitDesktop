- **Pull, Merge and Update from stop under a subtree merge setting.** When
  your Git settings choose a subtree merge (`pull.twohead`, or a subtree
  strategy or option in the branch's merge options), GitDesktop can't tell
  which ignored files that merge would replace, so it stops instead of running
  it. **Pull with rebase**, **Merge** and **Update from** on the branch you
  have checked out stop whenever the setting is on, and so does a pull Git has
  to run whole. Other pulls, **Update from** on a branch checked out in
  another worktree, and the fast-forward that finishes a local pull request's
  merge or brings a GitLab or Bitbucket pull request's branch up to date stop
  when there are changes to bring in. Each says why. Run the operation with
  Git in a terminal when you want the subtree merge.
