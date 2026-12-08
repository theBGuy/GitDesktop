- Removing a submodule that keeps its repository inside its own folder, under a
  path that starts with `.git` (such as `.github/actions/x`), now moves that
  repository into `.git/modules` first, so its commits stay restorable like any
  other submodule's. When it can't be moved, Remove says why and asks before
  deleting it.
