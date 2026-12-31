// The words a version goes by. Imports relative .ts files only, so
// scripts/file-view-text.test.mjs loads it under Node's type stripping.
import { FULL_OID_RE } from "../../lib/git/oid.ts";

const PEEL = "^{commit}";
const PARENT = "~1";
const NAMED_REF = /^refs\/(?:heads|remotes)\/(.+)$/s;

const shortId = (id: string) => id.slice(0, 7);

/** The commit whose first parent `rev` names, when it is written as `<full id>~1`. */
export function childOfParentRev(rev: string): string | null {
  if (!rev.endsWith(PARENT)) return null;
  const child = rev.slice(0, -PARENT.length);
  return FULL_OID_RE.test(child) ? child : null;
}

/** How the title and the notes name a revision; null is the working tree. */
export function versionLabel(rev: string | null): string {
  if (rev === null) return "working tree";
  const name = rev.endsWith(PEEL) ? rev.slice(0, -PEEL.length) : rev;
  if (FULL_OID_RE.test(name)) return shortId(name);
  const child = childOfParentRev(name);
  if (child !== null) return `${shortId(child)}${PARENT}`;
  return NAMED_REF.exec(name)?.[1] ?? name;
}

/** Sentences for the status line: each part ends in a stop before the next one follows. */
export const spoken = (...parts: (string | null | undefined)[]): string =>
  parts
    .filter((part) => !!part)
    .map((part) => (/[.…!?]$/.test(part as string) ? part : `${part}.`))
    .join(" ");
