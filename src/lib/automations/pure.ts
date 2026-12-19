// The automation decisions that are plain data in, plain data out. They live
// apart from their callers so `scripts/*.test.mjs` can import this file under
// Node's type stripping: every import here must stay type-only and every path
// relative (stripping erases types but resolves no bundler aliases), or the
// tests stop resolving.
import type { AutomationRunResult } from "./results";

/** Shape-guard one record out of untrusted store JSON: a hand-edited (or older)
 *  `automation-results.json` reaches the dialog verbatim, so a malformed record is
 *  dropped rather than blanking the list or throwing mid-render. Every field left
 *  unchecked is guarded at its consumer instead: `mode` / `phase` / `timedOut` are
 *  compared by exact value in `AutomationResultDialog` and `error` is typeof-guarded
 *  at its render site there, `repoPath` is dereferenced only on the write path
 *  (`persist`, whose caller is runner-typed), and `schemaVersion` is write-only. */
export function isStoredResult(x: unknown): x is AutomationRunResult {
  if (typeof x !== "object" || x === null) return false;
  const r = x as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    typeof r.text === "string" &&
    typeof r.subject === "string" &&
    typeof r.createdAt === "string" &&
    typeof r.hash === "string"
  );
}

/** Newest `max` by `createdAt`. A record whose stamp doesn't parse can't be
 *  ordered, so those sort after the dated ones and keep their insertion order —
 *  a junk stamp costs its own position, never someone else's. */
export function pruneByCreatedAt<T extends { createdAt: string }>(
  records: T[],
  max: number,
): T[] {
  return records
    .map((record, index) => {
      const ts = new Date(record.createdAt).getTime();
      return { record, index, ts: Number.isNaN(ts) ? null : ts };
    })
    .sort((a, b) => {
      if (a.ts === null || b.ts === null) {
        if (a.ts !== b.ts) return a.ts === null ? 1 : -1;
        return a.index - b.index;
      }
      return b.ts - a.ts;
    })
    .slice(0, max)
    .map((x) => x.record);
}
