import type { Artifact, Item, Snapshot, Turn } from "@/features/agent/contract";
import { withoutTitle } from "@/features/agent/words/plain";
import { createRunCleaner } from "@/lib/ai/own-folders";
import { ownFoldersOf } from "./folder";

type PlanItem = Extract<Item, { type: "plan" }>;
type ReportItem = Extract<Item, { type: "report" }>;
/** What an artifact is read from. */
type Source = Pick<Snapshot, "record" | "turns">;

const NO_WORDS = "> **Continued**";

/** The plan that counts: the newest one no other replaced. */
export function currentPlan(turns: Turn[]): PlanItem | undefined {
  return turns
    .filter((turn) => !turn.hidden)
    .flatMap(({ items }) => items)
    .findLast(
      (item): item is PlanItem =>
        item.type === "plan" && item.state !== "superseded",
    );
}

/** What the newest card with actions of its own holds: a plan or a report that later answers
 *  left standing. The one of a turn that still runs isn't done. */
export function currentArtifact(turns: Turn[]): Artifact | undefined {
  for (const { hidden, outcome, items } of turns.toReversed()) {
    if (hidden || outcome === undefined) continue;
    const found = items.findLast(
      (item) =>
        item.type === "report" ||
        (item.type === "plan" && item.state !== "superseded"),
    );
    if (found) return found.type === "plan" ? "plan" : "report";
  }
}

/** What leaves the app names no folder of this computer. The engine takes a fence around a
 *  whole answer off only with its partner, so the stored text is cleaned as it stands. */
const cleanerOf = ({ record }: Source) =>
  createRunCleaner(...ownFoldersOf(record));

const titled = ({ title, markdown }: PlanItem | ReportItem) =>
  markdown.trimStart().startsWith("# ")
    ? markdown
    : `# ${title}\n\n${withoutTitle(markdown, title)}`;

/** The plan as a new issue. */
export function planIssue(
  session: Source,
): { title: string; body: string } | null {
  const plan = currentPlan(session.turns);
  if (!plan) return null;
  const clean = cleanerOf(session);
  return { title: clean(plan.title), body: clean(plan.markdown) };
}

export function planText(session: Source): string {
  const plan = currentPlan(session.turns);
  return plan ? cleanerOf(session)(titled(plan)) : "";
}

/** The reports with what each answers, oldest first. */
const reportsOf = ({ turns }: Source) =>
  turns
    .filter((turn) => !turn.hidden)
    .flatMap(({ prompt, items }) =>
      items.flatMap((item) =>
        item.type === "report" ? [{ asked: prompt.text.trim(), item }] : [],
      ),
    );

export function reportTitle(session: Source): string {
  const newest = reportsOf(session).at(-1);
  return newest ? cleanerOf(session)(newest.item.title) : "";
}

/** The newest report, then what was found before it, so a copy leaves nothing behind. */
export function reportText(session: Source): string {
  const reports = reportsOf(session);
  const newest = reports.pop();
  if (!newest) return "";
  // Each on its own: a fence that one leaves open would make the next read as code.
  const clean = cleanerOf(session);
  const earlier = reports.map(
    ({ asked, item }) =>
      `${asked ? `> **Asked:** ${clean(asked).replaceAll("\n", "\n> ")}` : NO_WORDS}\n\n${clean(titled(item))}`,
  );
  return [
    clean(titled(newest.item)),
    ...(earlier.length > 0
      ? [`## Earlier in this session\n\n${earlier.join("\n\n---\n\n")}`]
      : []),
  ].join("\n\n---\n\n");
}
