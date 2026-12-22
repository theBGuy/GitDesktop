- **An agent's edits are kept when its turn fails or you stop it.** GitDesktop
  commits them to the session like any other turn's, so you can review them in
  **Changes**, keep them, or carry on from there. Commits the agent made itself
  on the session's branch count too. Edits left by a turn that a restart cut off
  are committed when you send the next message, and a merge that still has
  conflicts is left for you to resolve. If Git refuses the commit, or the agent
  switched its worktree to another branch, the turn's edits stay uncommitted
  there and the turn says so. **Discard** asks first whenever a session still
  holds changes. New files count in all of this, even if your Git settings hide
  untracked files.
