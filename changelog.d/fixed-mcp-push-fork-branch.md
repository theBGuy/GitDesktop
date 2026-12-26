- When a branch tracks another repository's address and no push remote is set, the MCP
  server's **push** tool no longer publishes it to `origin` when asked for that branch by
  name or to set its upstream. It pushes nothing and says how to reach the right repository.
