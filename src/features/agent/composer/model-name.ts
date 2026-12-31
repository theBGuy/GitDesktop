const CLAUDE_ID =
  /^claude-([a-z])([a-z]*)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?(\[[^[]*\])?$/;

/** `Opus 4.8` for Claude's own `claude-opus-4-8`; any other id stays as it is. KEEP IN SYNC with
 *  `model_name` in `live/claude/protocol.rs`, but for two differences on purpose: a `[…]` behind
 *  the id stays, since the user can have picked it, and an id with a provider in front does too. */
export function modelName(id: string): string {
  const parts = CLAUDE_ID.exec(id);
  if (!parts) return id;
  const [, first, rest, major, minor, suffix] = parts;
  const version = minor ? `${major}.${minor}` : major;
  const name = `${first.toUpperCase()}${rest} ${version}`;
  return suffix ? `${name} ${suffix}` : name;
}
