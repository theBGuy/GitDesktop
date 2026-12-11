- On Linux, or on a case-sensitive macOS volume, a branch checked out in another
  worktree whose folder name differs from the current one's only in letter case
  counts as checked out there: deleting or resetting it is refused naming a
  worktree that has it checked out, and an update that moves it runs in such a
  worktree.
