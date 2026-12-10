- **Pull with rebase asks before replaying your branch onto an unrelated
  history.** When the upstream shares no commit with your branch and Git has no
  record of where your work started on it, the pull stops before your branch
  changes and names the upstream, its remote URL when it has one, and how many
  local commits it would replay. **Cancel** has the focus and **Replay N
  commits** goes ahead, and the **Rebase** dialog asks the same way before
  rebasing onto a branch with no shared history. When Git can still trace where
  your work started, the pull replays only your own commits, as before. That
  also holds when your branch lists two upstream branches and the first was
  deleted on a remote that fetches only branches: only your own commits move
  onto the one that remains. Remotes that also fetch tags or custom refs get
  this question, and the keep-or-drop question for a rewritten upstream, too.
