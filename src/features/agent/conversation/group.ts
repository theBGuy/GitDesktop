// Turns a turn's items into the timeline's rows: quiet steps fold into one line.
import type { Item, ToolFile, ToolKind } from "@/features/agent/contract";
import { toolWords } from "@/features/agent/words/timeline";
import { dirName, shownPath } from "./paths";

export type ToolItem = Extract<Item, { type: "tool" }>;
export type ReasoningItem = Extract<Item, { type: "reasoning" }>;

export type Row =
  | { kind: "item"; key: string; item: Item }
  | { kind: "quiet"; key: string; items: (ToolItem | ReasoningItem)[] }
  | { kind: "edits"; key: string; items: ToolItem[] };

/** The steps a row shows, by id. */
export const membersOf = (row: Row): string[] =>
  row.kind === "item" ? [row.item.id] : row.items.map(({ id }) => id);

type Family = "quiet" | "edits";

/** The kinds that fold; the rest always stand alone. */
const FAMILY: Partial<Record<ToolKind, Family>> = {
  read: "quiet",
  search: "quiet",
  list: "quiet",
  webFetch: "quiet",
  webSearch: "quiet",
  edit: "edits",
  write: "edits",
};

/** Edits of fewer files stay rows of their own. */
const MIN_EDITED_FILES = 3;

interface Run {
  family: Family;
  /** The first step of the run, a running one included, so the group keeps its key when
   *  that step settles. */
  first: string;
  done: (ToolItem | ReasoningItem)[];
  /** Still running: shown after the group they join once they settle. */
  live: ToolItem[];
}

const itemRow = (item: Item): Row => ({ kind: "item", key: item.id, item });

const isTool = (item: Item): item is ToolItem => item.type === "tool";

/** The files an edit touched; a step that lists none names its target. */
export function filesOf(item: ToolItem): ToolFile[] {
  if (item.files?.length) return item.files;
  return item.target ? [{ path: item.target, change: "edit" }] : [];
}

/** Undefined = not counted, so no total comes from it. */
const sum = (a: number | undefined, b: number | undefined) =>
  a === undefined || b === undefined ? undefined : a + b;

/** One entry per file, a file edited twice counted once. */
export function mergedFiles(items: ToolItem[]): ToolFile[] {
  const byPath = new Map<string, ToolFile>();
  for (const file of items.flatMap(filesOf)) {
    const before = byPath.get(file.path);
    byPath.set(
      file.path,
      before
        ? {
            ...before,
            additions: sum(before.additions, file.additions),
            deletions: sum(before.deletions, file.deletions),
          }
        : file,
    );
  }
  return [...byPath.values()];
}

/** Undefined when one of the files wasn't counted. */
export function lineTotals(
  files: ToolFile[],
): { added: number; deleted: number } | undefined {
  const added = files.map((file) => file.additions).reduce(sum, 0);
  const deleted = files.map((file) => file.deletions).reduce(sum, 0);
  return files.length > 0 && added !== undefined && deleted !== undefined
    ? { added, deleted }
    : undefined;
}

function runRows({ family, first, done, live }: Run): Row[] {
  const tools = done.filter(isTool);
  const key = `${family}:${first}`;
  const rows: Row[] = (() => {
    switch (true) {
      case family === "quiet" && tools.length > 0 && done.length > 1:
        return [{ kind: "quiet", key, items: done }];
      case family === "edits" && mergedFiles(tools).length >= MIN_EDITED_FILES:
        return [{ kind: "edits", key, items: tools }];
      default:
        return done.map(itemRow);
    }
  })();
  return [...rows, ...live.map(itemRow)];
}

/** Steps a subagent ran are left out, since its own row counts them, and so is what asks
 *  another agent. */
export function rowsOf(items: Item[], showReasoning = true): Row[] {
  const rows: Row[] = [];
  // The cast keeps TypeScript from reading it as null for good: `end` sets it, too.
  let run = null as Run | null;
  // They belong to the quiet run that may follow them.
  let thoughts: ReasoningItem[] = [];
  const end = () => {
    if (run) rows.push(...runRows(run));
    rows.push(...thoughts.map(itemRow));
    run = null;
    thoughts = [];
  };
  for (const item of items) {
    if (item.type === "reasoning") {
      if (!showReasoning) continue;
      if (run?.family === "quiet") {
        run.done.push(item);
        continue;
      }
      if (run) end();
      thoughts.push(item);
      continue;
    }
    if (isTool(item) && (item.parentId || item.shownElsewhere)) continue;
    const family = isTool(item) ? FAMILY[item.tool] : undefined;
    if (
      !isTool(item) ||
      !family ||
      (item.status !== "running" && item.status !== "done")
    ) {
      end();
      rows.push(itemRow(item));
      continue;
    }
    if (run?.family !== family) {
      const done: ReasoningItem[] = family === "quiet" && !run ? thoughts : [];
      if (done.length > 0) thoughts = [];
      end();
      run = { family, first: item.id, done, live: [] };
    }
    (item.status === "running" ? run.live : run.done).push(item);
  }
  end();
  return rows;
}

export const countSteps = (items: Item[], subagentId: string): number =>
  items.filter(
    (item) =>
      isTool(item) && item.parentId === subagentId && !item.shownElsewhere,
  ).length;

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

const FEW_TIMES: Record<number, string> = { 1: "once", 2: "twice" };
const times = (count: number) => FEW_TIMES[count] ?? `${count} times`;

/** `alone` = the sentence names nothing else, so the folder is true of all of it. */
function filesText(paths: string[], alone: boolean): string {
  const [first] = paths;
  if (paths.length === 1) return first;
  if (paths.length <= 3) return `${first} and ${paths.length - 1} more`;
  const dir = dirName(first);
  const shared = alone && dir && paths.every((path) => dirName(path) === dir);
  return `${paths.length} files${shared ? ` in ${dir}` : ""}`;
}

/** What the kinds beside the reads add to the sentence, in this order. */
const COUNTED: { kind: ToolKind; text: (count: number) => string }[] = [
  { kind: "search", text: times },
  { kind: "list", text: (count) => plural(count, "folder") },
  { kind: "webFetch", text: (count) => plural(count, "page") },
  { kind: "webSearch", text: times },
];

const PATH_KINDS: ReadonlySet<ToolKind> = new Set([
  "read",
  "list",
  "edit",
  "write",
]);

/** What a step worked on, with a path as the reader knows it. */
export function stepTarget(
  { tool, target, title, files }: ToolItem,
  folders: readonly string[],
): { text: string; isPath: boolean } {
  const path = target ?? (files?.length === 1 ? files[0].path : undefined);
  if (path && PATH_KINDS.has(tool))
    return { text: shownPath(path, folders), isPath: true };
  return { text: target || title, isPath: false };
}

export interface Sentence {
  kind: ToolKind;
  verb: string;
  text: string;
}

/** A verb and "4 files and searched twice": the first kind present gives the verb. */
export function quietSentence(
  items: (ToolItem | ReasoningItem)[],
  folders: readonly string[],
): Sentence {
  const tools = items.filter(isTool);
  const part = (kind: ToolKind, text: string): Sentence => ({
    kind,
    verb: toolWords(kind, "done").verb,
    text,
  });
  if (tools.length === 1)
    return part(tools[0].tool, stepTarget(tools[0], folders).text);
  const parts = COUNTED.flatMap(({ kind, text }) => {
    const count = tools.filter(({ tool }) => tool === kind).length;
    return count > 0 ? [part(kind, text(count))] : [];
  });
  const read = new Set(
    tools
      .filter(({ tool }) => tool === "read")
      .map((tool) => stepTarget(tool, folders).text),
  );
  if (read.size > 0)
    parts.unshift(part("read", filesText([...read], parts.length === 0)));
  const [lead, ...rest] = parts;
  const tail = rest.map(({ verb, text }) => `${verb.toLowerCase()} ${text}`);
  const last = tail.pop();
  const start = [lead.text, ...tail].join(", ");
  return { ...lead, text: last ? `${start} and ${last}` : start };
}

/** "3 files", behind the verb of an edit. */
export const editsSentence = (items: ToolItem[]) =>
  plural(mergedFiles(items).length, "file");
