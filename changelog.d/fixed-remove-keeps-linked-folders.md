- **Removing a worktree or a submodule keeps the folders it links to.** On Windows, a
  folder that a junction inside it leads to, such as a `node_modules` shared between
  checkouts, stays as it is with every version of Git. That holds for agent sessions too,
  and for a clone of yours when the submodule's own folder is a junction to it. On
  Windows, removing a submodule with square brackets in its path, such as `lib[1]`, no
  longer touches the submodule `lib1` beside it.
