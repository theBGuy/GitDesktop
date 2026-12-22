- The MCP server's `diff_refs` tool takes an optional `path` and returns only
  that file's or folder's diff between the two refs. Renames come back paired
  when the read can include each renamed file's other side, and as separate
  halves otherwise.
