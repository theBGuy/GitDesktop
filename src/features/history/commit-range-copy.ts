import type { CommitGroup, CommitSummary } from "@/lib/git/types";
import type { RangeDiff } from "./commit-range-revs";

export const RANGE_FAILED = "Could not load these commits";

/** How many commits a line above the files names; the count's list has more. */
const LINE_COMMITS = 2;

const LINE_LEADS = {
  notSelected: "Also in this diff, not selected: ",
  leftOut: "Selected, not in this diff: ",
} as const;

/** A line saying where the selection and the diff differ, in the parts the view
 *  draws: only the names in `named` may be cut short. */
export interface RangeLine {
  group: keyof typeof LINE_LEADS;
  lead: string;
  named: CommitSummary[];
  /** " and 3 more", or "" when every commit is named. */
  tail: string;
}

export const shortHash = (hash: string) => hash.slice(0, 7);

/** "and 3 more" for the entries of a cut list that aren't shown, else null. */
export function moreLabel(total: number, shown: number): string | null {
  return total > shown ? `and ${total - shown} more` : null;
}

/** "6 commits": every commit in the diff. Never one, since a range takes two. */
export function rangeCountLabel(range: RangeDiff): string {
  return `${range.selected.total + range.notSelected.total} commits`;
}

function rangeLine(group: RangeLine["group"], of: CommitGroup): RangeLine[] {
  if (of.total === 0) return [];
  const named = of.commits.slice(0, LINE_COMMITS);
  const more = moreLabel(of.total, named.length);
  return [
    { group, lead: LINE_LEADS[group], named, tail: more ? ` ${more}` : "" },
  ];
}

/** The lines above the files, in order; none when the diff holds exactly the
 *  selected commits. */
export function rangeLines(range: RangeDiff): RangeLine[] {
  return [
    ...rangeLine("notSelected", range.notSelected),
    ...rangeLine("leftOut", range.leftOut),
  ];
}

/** A line's whole text, as a reader hears it. */
export function rangeLineText({ lead, named, tail }: RangeLine): string {
  const commits = named.map((c) =>
    `${shortHash(c.hash)} ${c.subject}`.trimEnd(),
  );
  return `${lead}${commits.join(", ")}${tail}`;
}
