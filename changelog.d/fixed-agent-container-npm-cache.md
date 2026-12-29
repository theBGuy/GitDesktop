- **Agent sessions in containers no longer share npm downloads.** Each session keeps its
  own copy of the tools that `npx` downloads for MCP servers, so one session can't change
  another's. A tool is downloaded again in each new session, and its copy goes when you
  discard or delete the session. A download cut short by the end of a turn starts again
  in the next one, and a tool there now has two minutes to start, or three with Copilot.
