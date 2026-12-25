- **Tabs open repositories whose Git folder is kept elsewhere.** This covers a bare
  repository with worktrees, a repository made with a separate Git folder, and a
  submodule. The tab shows the name of the folder you work in and opens it again
  after a restart; for a bare repository, that's one of its worktrees. A tab you
  already have is updated the next time its repository opens. If the tab itself
  doesn't open, open the repository once from your repository list. A new worktree of
  a submodule also goes inside the submodule by default, in
  `.gitdesktop/worktrees`.
