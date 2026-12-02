- Branch safety checks read a worktree whose folder name contains a line break
  correctly (Linux and macOS, Git 2.36 or newer): a refusal to delete or reset
  its branch names the right worktree, an update that moves that branch runs in
  a worktree that has it checked out, and a folder name built to look like
  another worktree's entry can't hide the branch. With Git 2.36 or newer, the
  worktree manager lists such a worktree under its full folder name.
