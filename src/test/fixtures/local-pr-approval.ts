import type { LocalPr } from "@/lib/pulls/local";

/** The commit the head branch is on in the files that render `LocalPrView`. */
export const HEAD_TIP = "e".repeat(40);

/** `record` with an approval that names {@link HEAD_TIP}, when it is approved and says
 *  nothing about a commit: an own `approvedCommit`, undefined included, stays. */
export function named(record: LocalPr): LocalPr {
  return record.approved && !Object.hasOwn(record, "approvedCommit")
    ? { ...record, approvedCommit: HEAD_TIP }
    : record;
}
