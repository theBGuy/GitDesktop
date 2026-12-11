- Removing a submodule with **Also delete cached repository data** ticked
  deletes only repository data Remove can confirm belongs to that submodule, and
  keeps a repository that another Git worktree still uses. When the submodule's
  folder is a linked worktree, Git removes just that worktree and leaves the
  shared repository in place. When data stays, the message says why (for
  example, a locked worktree) and, when it can, where; when Remove can't tell
  whether any is left, as for a submodule that was never initialized, it says
  so.
