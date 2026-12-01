- Branch safety checks now recognize a worktree whose folder name contains a
  line break (Linux and macOS, Git 2.36 or newer): deleting or resetting a
  branch checked out there is refused, and updating that branch runs inside
  that worktree.
