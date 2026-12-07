- Removing a submodule whose folder is a linked Git worktree, with **Also delete
  cached repository data** ticked, has Git remove just that worktree and leaves the
  shared repository in place. When Git keeps the worktree's data, for example because
  it is locked, the message says why.
