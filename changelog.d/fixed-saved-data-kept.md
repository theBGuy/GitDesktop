- **Your saved data is kept when its file can't be read.** If another program holds one
  of GitDesktop's saved files, such as your notification history, while the app starts,
  closing GitDesktop no longer replaces it with an empty one. Changes an agent made to your
  local pull requests and issues through the MCP server while the app was open are kept
  too. Your automation rules, branch rules, notification settings and saved filters load as
  soon as their file is free again, and can't be saved over before that. A pull request
  review waits until your pending comments have loaded, so it's never sent without them. A
  file that turns out to be damaged is moved aside, next to the original, with ".damaged"
  added to its name.
