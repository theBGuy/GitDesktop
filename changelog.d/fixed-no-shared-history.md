- **Branches with no shared history are named, with a next step.** When a pull,
  a merge or **Update branch** meets two histories with no commit in common, the
  toast names both branches and says what to do: fix the remote under
  **Repository → Change remote URL…** when it's the wrong repository, or merge
  in a terminal with `--allow-unrelated-histories` to join the two on purpose.
  In a shallow clone it points to `git fetch --unshallow` first, since the
  missing history can hold the shared commit. Git's own message stays under
  **Details**, and the **Merge** dialog shows the verdict before you run it.
