- **Agent sessions in containers no longer share npm downloads.** Each session keeps its
  own copy of the tools that `npx` MCP servers run, so one session can't change
  another's. A tool is downloaded again in each new session, and its copy goes when you
  discard or delete the session. A download cut short by the end of a turn starts again
  in the next one, and with Claude, Codex and opencode a tool there now has two minutes
  to start.
