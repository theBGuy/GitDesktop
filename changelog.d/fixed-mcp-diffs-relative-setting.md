- The MCP server's `commit_diff`, `working_diff` and `diff_refs` tools name
  files from the repository root and include changes outside the server's
  folder when that folder is a subfolder of a repository with git's
  `diff.relative` on.
