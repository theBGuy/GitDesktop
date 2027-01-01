import { isSessionBranchName, sanitizeRefName } from "./ref-name";

/** Longest name made from a title, in code points, before a `-2`. */
const MAX_FROM_TITLE = 40;

/** What a typed branch name is checked against. */
export interface NameFacts {
  /** The local branches, without the one that is getting the name. */
  locals: readonly string[];
  /** origin's branches as of the last fetch; null when they weren't read,
   *  which skips that check. */
  originNames: readonly string[] | null;
  /** The repository's naming rules: the text of the rule `name` breaks. */
  rules: (name: string) => string | null;
}

/** Why a name can't be used. The caller words it. */
export type NameProblem =
  | { kind: "required" }
  | { kind: "reserved" }
  | { kind: "rules"; text: string }
  /** `existing` as the repository spells it, which can differ in case. */
  | { kind: "taken"; existing: string }
  /** One of the two would be a folder of the other. */
  | { kind: "folder"; name: string; existing: string }
  | { kind: "onOrigin"; name: string };

function cutAtWord(slug: string): string {
  const chars = [...slug];
  if (chars.length <= MAX_FROM_TITLE) return slug;
  const dash = chars.lastIndexOf("-", MAX_FROM_TITLE);
  return chars.slice(0, dash > 0 ? dash : MAX_FROM_TITLE).join("");
}

/**
 * A branch name made from a session's title, or "" when the title holds no
 * letter or digit. `isTaken` must answer false for some `-<n>`, so it covers
 * existing branches only, never the naming rules.
 */
export function branchNameFromTitle(
  title: string,
  isTaken: (name: string) => boolean,
): string {
  // Emoji are partly made of marks, some invisible (U+FE0F, the keycap around a
  // digit): those go, and a mark counts only after a letter or digit.
  const words = title
    .toLowerCase()
    .replace(/[\p{Variation_Selector}\p{Me}]/gu, "")
    .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu);
  if (!words) return "";
  const base = cutAtWord(words.join("-"));
  let name = base;
  for (let n = 2; isTaken(name); n++) name = `${base}-${n}`;
  return name;
}

/** The first problem with `typed`, read as the name it would be created as. */
export function branchNameProblem(
  typed: string,
  facts: NameFacts,
): NameProblem | null {
  const name = sanitizeRefName(typed);
  if (!name) return { kind: "required" };
  if (isSessionBranchName(name)) return { kind: "reserved" };
  const text = facts.rules(name);
  if (text !== null) return { kind: "rules", text };

  // Any casing: a case-insensitive filesystem keeps both spellings in one file.
  const lower = name.toLowerCase();
  const taken = facts.locals.find((local) => local.toLowerCase() === lower);
  if (taken !== undefined) return { kind: "taken", existing: taken };
  const folder = facts.locals.find((local) => {
    const other = local.toLowerCase();
    return lower.startsWith(`${other}/`) || other.startsWith(`${lower}/`);
  });
  if (folder !== undefined) return { kind: "folder", name, existing: folder };
  if (facts.originNames?.includes(name)) return { kind: "onOrigin", name };
  return null;
}
