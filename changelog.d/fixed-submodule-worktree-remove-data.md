- Removing a submodule with **Also delete cached repository data** ticked keeps a
  repository that another Git worktree still uses. When the submodule's folder is a
  linked worktree, Git removes just that worktree and leaves the shared repository in
  place. When data stays, for example because the worktree is locked, the message says
  why.
