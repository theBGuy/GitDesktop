/** The byte count every pull request diff text read from a forge is cut at, on
 *  a char boundary and without a marker (github/pr.rs, forge/gitlab.rs,
 *  forge/bitbucket.rs, forge/pr_content.rs). KEEP IN SYNC with read_forge.rs's
 *  `FORGE_DIFF_READ_LIMIT_BYTES` and the `reached_limit` check in its
 *  `pr_diff_for_path`. */
export const FORGE_DIFF_READ_LIMIT_BYTES = 2_000_000;

/** Whether a forge diff text may have been cut at the read limit: a cut leaves
 *  between three bytes under the limit and the limit itself, counted in UTF-8.
 *  A complete text that close to the limit reads as cut too. */
export function reachedForgeReadLimit(text: string): boolean {
  return (
    new TextEncoder().encode(text).length >= FORGE_DIFF_READ_LIMIT_BYTES - 3
  );
}
