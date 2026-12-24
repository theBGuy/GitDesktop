import type {
  Checkpoint,
  Item,
  SessionSummary,
  Snapshot,
  Turn,
  Workspace,
} from "@/features/agent/contract";
import type { DraftComment } from "@/features/agent/store/types";
import type { RangeFile, RepoStatus } from "@/lib/git/types";
import { snapshot } from "./sessions";
import { REPO, summary, worktree } from "./summaries";

/** A full commit id that reads as its own letter: `oid("a")`. */
export const oid = (letter: string) => letter.repeat(40);

export const BASE = oid("b");
export const HEAD = oid("e");

export const saved = (
  type: "commit" | "snapshot",
  hash: string,
  parent?: string,
): Checkpoint => ({ type, hash, ...(parent && { parent }) });

export const NO_CHANGES: Checkpoint = { type: "none", reason: "noChanges" };
export const REFUSED: Checkpoint = { type: "none", reason: "refused" };

export const turn = (id: string, change: Partial<Turn> = {}): Turn => ({
  id,
  index: 0,
  trigger: "user",
  prompt: { text: "Go", attachments: [], comments: [], context: [] },
  agent: "claude",
  model: "",
  effort: "",
  access: "edit",
  permission: "editFreely",
  outcome: "done",
  items: [],
  ...change,
});

export const runningTurn = (id: string, change: Partial<Turn> = {}) =>
  turn(id, { outcome: undefined, ...change });

export const WORKTREE: Workspace = { ...worktree("one"), base: BASE };
export const CHECKOUT: Workspace = {
  mode: "checkout",
  path: REPO,
  branch: "",
  base: BASE,
};

/** A session as the list and its open channel both hold it. */
export function session(
  id: string,
  turns: Turn[],
  change: Partial<SessionSummary> = {},
  more: Partial<Snapshot> = {},
): { summary: SessionSummary; snapshot: Snapshot } {
  const row = summary(id, {
    workspace: { ...worktree(id), base: BASE },
    ...change,
  });
  const base = snapshot(id, { turns, phase: row.phase, ...more });
  return {
    summary: row,
    snapshot: {
      ...base,
      record: { ...base.record, workspace: row.workspace, kept: row.kept },
    },
  };
}

export const file = (
  path: string,
  change: Partial<RangeFile> = {},
): RangeFile => ({
  path,
  added: 1,
  deleted: 1,
  isBinary: false,
  kind: "modified",
  ...change,
});

export const manyFiles = (count: number): RangeFile[] =>
  Array.from({ length: count }, (_, i) =>
    file(`src/part-${i % 12}/deep/file-${i}.ts`),
  );

export const status = (head: string | null, paths: string[] = []): RepoStatus =>
  ({
    branch: { oid: head, name: "main", upstream: null },
    entries: paths.map((path) => ({
      path,
      staged: null,
      unstaged: "modified",
    })),
  }) as unknown as RepoStatus;

export const lineComment = (
  path: string,
  line: number,
  excerpt: string,
  change: Partial<DraftComment> = {},
): DraftComment => ({
  path,
  side: "new",
  line,
  excerpt,
  text: `About ${excerpt.trim()}`,
  ...change,
});

/** One hunk over `path`: each line as a patch spells it. */
export const patch = (
  path: string,
  lines: string[],
  { oldStart = 1, newStart = 1 } = {},
): string => {
  const count = (left: string) =>
    lines.filter((line) => line[0] === " " || line[0] === left).length;
  return `${[
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${oldStart},${count("-")} +${newStart},${count("+")} @@`,
    ...lines,
  ].join("\n")}\n`;
};

export const subagent = (
  id: string,
  change: Partial<Extract<Item, { type: "subagent" }>> = {},
): Item => ({
  type: "subagent",
  id,
  name: `Agent ${id}`,
  status: "done",
  ...change,
});

export const step = (id: string, parentId?: string): Item => ({
  type: "tool",
  id,
  tool: "run",
  title: `Step ${id}`,
  status: "done",
  stoppable: false,
  ...(parentId && { parentId }),
});
