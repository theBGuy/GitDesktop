- **Push after commit.** Turn it on in the menu beside **Commit**, and your
  branch is pushed as soon as each commit lands. Commit again while a push runs,
  and the new commit goes out right after it. It's off at first and remembered
  per repository. It only updates a branch that's already on the remote, so it
  never publishes and never force pushes. It doesn't push after an amend, for a
  branch marked **Keep local** or when there are commits to pull first, and the
  option's label says why. If a push fails, your commit stays and a message
  gives the reason.
