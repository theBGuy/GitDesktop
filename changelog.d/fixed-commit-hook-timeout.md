- **Commits wait for slow hooks.** A commit, an amend, and the commit that
  finishes a merge, cherry-pick or revert now get up to ten minutes, so a
  repository whose `pre-commit` hook runs lint, type checks or tests can be
  committed from the app. A local pull request's **Squash and merge** and
  **Rebase and merge** get the same allowance, and so does keeping an agent
  session as one commit.
