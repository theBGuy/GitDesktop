- **Branches with no shared history are named, with a next step.** When Git
  refuses a pull without rebase, a merge or **Update from** another branch
  because the two histories have no commit in common, the toast names both
  branches and says what to do: fix the remote's URL when it's the wrong
  repository (**Change remote URL…** in the repository menu covers `origin`),
  or merge in a terminal with `--allow-unrelated-histories` to join the two on
  purpose. In a shallow clone it points to `git fetch --unshallow` instead,
  since the missing history can hold the shared commit. Git's own message
  stays under **Details**, and the **Merge** dialog shows the verdict before
  you run it. A few pulls that Git has to run whole show only Git's own
  message.
