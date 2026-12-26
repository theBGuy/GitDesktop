import type { CommitAuthor } from "./types";

/** "Name <email>" — the form git expects in a Co-authored-by trailer. */
export function formatCoAuthor(author: CommitAuthor): string {
  return `${author.name} <${author.email}>`;
}

/**
 * Parses free-form co-author input: "Name <email>" or a bare email (the
 * local part becomes the name). Returns null when there's no usable email.
 */
export function parseCoAuthorInput(text: string): CommitAuthor | null {
  const trimmed = text.trim();
  const withName = trimmed.match(/^(.+?)\s*<([^<>\s]+@[^<>\s]+)>$/);
  if (withName) return { name: withName[1].trim(), email: withName[2] };
  const bareEmail = trimmed.match(/^([^<>\s]+)@[^<>\s]+$/);
  if (bareEmail) return { name: bareEmail[1], email: trimmed };
  return null;
}

const TRAILER = /^[A-Za-z0-9-]+[ \t]*:/;
const GIT_WRITTEN = /^(?:Signed-off-by: |\(cherry picked from commit )/;
const LINK = /^[A-Za-z0-9-]+:\/\//;

/** Whether git reads the last paragraph of `text` as trailers, by the rule in its
 *  `find_trailer_block_start` (trailer.c, v2.51.1). Two differences: links alone have no
 *  trailer to keep, so they don't count, and a `#` line counts as text, since a setting
 *  decides which lines git skips as comments. */
function endsInTrailers(text: string): boolean {
  const lines = text.split("\n");
  const start = lines.findLastIndex((line) => /^[ \t\r]*$/.test(line)) + 1;
  let trailers = 0;
  let others = 0;
  let gitWritten = false;
  let linksOnly = true;
  let continues = false;
  for (const line of lines.slice(start)) {
    if (/^[ \t\r]/.test(line)) {
      if (!continues) others++;
    } else {
      const own = GIT_WRITTEN.test(line);
      continues = own || TRAILER.test(line);
      gitWritten ||= own;
      if (!continues) others++;
      else {
        trailers++;
        linksOnly &&= LINK.test(line);
      }
    }
  }
  if (linksOnly) return false;
  // A line git writes itself lets other text in, up to three lines per trailer.
  return others === 0 || (gitWritten && trailers * 3 >= others);
}

/**
 * `body` with a Co-authored-by trailer per co-author under it. Git reads trailers
 * from the message's last paragraph alone, so they join a body that already ends in
 * trailers and start a paragraph of their own under any other.
 */
export function withCoAuthorTrailers(
  body: string,
  coAuthors: CommitAuthor[],
): string {
  const text = body.trim();
  const trailers = coAuthors
    .map((a) => `Co-authored-by: ${formatCoAuthor(a)}`)
    .join("\n");
  if (text === "" || trailers === "") return text || trailers;
  return `${text}${endsInTrailers(text) ? "\n" : "\n\n"}${trailers}`;
}
