- **Pull, Merge and Update from stop under a subtree merge setting.** When
  your Git settings choose a subtree merge (`pull.twohead`, or a subtree
  strategy or option in the branch's merge options), GitDesktop can't tell
  which ignored files that merge would replace, so it stops instead of
  running it. When there are changes to bring in, **Pull** in every mode,
  **Merge**, **Update from** a checked-out branch, and the fast-forward that
  finishes a local pull request's merge or brings a GitLab or Bitbucket pull
  request's branch up to date stop before the merge and say why. Run the
  operation with Git in a terminal when you want the subtree merge.
