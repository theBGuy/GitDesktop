- **Keep skips commits the rewritten upstream already holds.** When a pull
  with rebase asks whether to keep or drop commits a rewritten upstream left
  out, **Keep** now replays only what the upstream is missing. A commit whose
  change already landed there under another id is skipped, so the pull no
  longer stops on a conflict over work that is already upstream. The MCP
  server's `pull` tool keeps the same way.
