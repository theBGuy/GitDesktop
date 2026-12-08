- **Pull with rebase asks before replaying your branch onto an unrelated
  history.** When the upstream shares no commit with your branch, the pull stops
  before your branch changes and names the upstream, its remote URL and how many
  local commits it would replay. **Cancel** has the focus and **Replay N
  commits** goes ahead, and the **Rebase** dialog asks the same way before
  rebasing onto a branch with no shared history. A rewritten upstream that Git
  can still trace your work from pulls as before.
