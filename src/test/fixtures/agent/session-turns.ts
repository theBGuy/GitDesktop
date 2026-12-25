// Builders for the conversation: turns, items and requests with only what a test names.
import type {
  Approval,
  Item,
  Prompt,
  Question,
  Snapshot,
  SubQuestion,
  ToolKind,
  ToolStatus,
  Turn,
} from "@/features/agent/contract";
import { snapshot } from "./sessions";
import { MINUTE, NO_WORKSPACE, NOW } from "./summaries";

export type ToolItem = Extract<Item, { type: "tool" }>;

export const prompt = (text: string, change: Partial<Prompt> = {}): Prompt => ({
  text,
  attachments: [],
  comments: [],
  context: [],
  ...change,
});

/** A finished edit turn that committed nothing yet. */
export function turn(
  id: string,
  items: Item[] = [],
  change: Partial<Turn> = {},
): Turn {
  return {
    id,
    index: 0,
    startedAt: NOW - 10 * MINUTE,
    endedAt: NOW - 5 * MINUTE,
    trigger: "user",
    prompt: prompt(`Ask ${id}`),
    agent: "claude",
    model: "",
    effort: "",
    access: "edit",
    permission: "editFreely",
    outcome: "done",
    items,
    ...change,
  };
}

export const running = (
  id: string,
  items: Item[] = [],
  change: Partial<Turn> = {},
) => turn(id, items, { outcome: undefined, endedAt: undefined, ...change });

export const text = (id: string, words: string, final = true): Item => ({
  type: "text",
  id,
  text: words,
  final,
});

export const thought = (id: string, words = "Cents, then format."): Item => ({
  type: "reasoning",
  id,
  text: words,
});

export const tool = (
  id: string,
  kind: ToolKind,
  target?: string,
  change: Partial<ToolItem> = {},
): ToolItem => ({
  type: "tool",
  id,
  tool: kind,
  title: `Title of ${id}`,
  target,
  status: "done",
  stoppable: false,
  ...change,
});

export const read = (path: string, change: Partial<ToolItem> = {}) =>
  tool(`read-${path}`, "read", path, change);

export const search = (words: string, change: Partial<ToolItem> = {}) =>
  tool(`search-${words}`, "search", words, change);

export const edit = (
  path: string,
  additions = 6,
  deletions = 1,
  change: Partial<ToolItem> = {},
) =>
  tool(`edit-${path}`, "edit", path, {
    files: [{ path, change: "edit", additions, deletions }],
    ...change,
  });

export const run = (command: string, change: Partial<ToolItem> = {}) =>
  tool(`run-${command}`, "run", command, change);

export const KINDS: Record<ToolKind, true> = {
  read: true,
  search: true,
  list: true,
  edit: true,
  write: true,
  run: true,
  webFetch: true,
  webSearch: true,
  mcp: true,
  task: true,
  other: true,
  unknown: true,
};

export const STATUSES: Record<ToolStatus, true> = {
  running: true,
  done: true,
  failed: true,
  declined: true,
  stopped: true,
  unknown: true,
};

export const linesOf = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");

/** `count` turns of two texts and five steps, the last one still running. */
export function longSession(id: string, count = 200): Snapshot {
  const turns = Array.from({ length: count }, (_, index) => {
    const key = `t${index}`;
    const items: Item[] = [
      text(`${key}/a`, `First look ${index}.`),
      read(`src/a${index}.ts`, { id: `${key}/r1` }),
      search(`thing ${index}`, { id: `${key}/s1` }),
      edit(`src/b${index}.ts`, 2, 1, { id: `${key}/e1` }),
      run("pnpm test", { id: `${key}/x1`, exitCode: 0 }),
      read(`src/c${index}.ts`, { id: `${key}/r2` }),
      text(`${key}/b`, `Answer ${index}.`, index < count - 1),
    ];
    return index < count - 1
      ? turn(key, items, { index })
      : running(key, items, { index });
  });
  return snapshot(id, { turns, phase: "running" });
}

export const approval = (
  id: string,
  change: Partial<Approval> = {},
): Approval => ({
  type: "approval",
  id,
  turnId: "t1",
  at: NOW,
  action: "command",
  title: "Claude wants to install a package",
  why: "It reaches the network and runs the package’s install scripts, so it needs your OK.",
  reason: "parsing needs the report’s own time zone.",
  command: "pnpm add date-fns-tz@4",
  options: [
    { id: "once", effect: "allowOnce" },
    { id: "session", effect: "allowSession" },
    { id: "no", effect: "decline" },
  ],
  takesFeedback: true,
  ...change,
});

export const subQuestion = (
  id: string,
  change: Partial<SubQuestion> = {},
): SubQuestion => ({
  id,
  text: `Which ${id}?`,
  multi: false,
  allowText: true,
  options: [
    { label: "First", detail: "The plain one.", recommended: false },
    { label: "Second", recommended: true },
    { label: "Third", recommended: false },
  ],
  ...change,
});

export const question = (
  id: string,
  questions: SubQuestion[] = [subQuestion("format")],
  change: Partial<Question> = {},
): Question => ({
  type: "question",
  id,
  turnId: "t1",
  at: NOW,
  blocking: true,
  questions,
  ...change,
});

/** A session with no folder of its own: it only reads. */
export const readOnly = (id: string, change: Partial<Snapshot> = {}) => {
  const state = snapshot(id, change);
  return {
    ...state,
    record: { ...state.record, access: "plan", workspace: NO_WORKSPACE },
  } satisfies Snapshot;
};

export const PLAN: Item = {
  type: "plan",
  id: "plan",
  title: "Keep drafts on this device until they sync",
  markdown:
    "Drafts save to the server on every pause today, so a lost connection loses the last edit. Save locally first and send in the background.\n\n1. **Add a local draft store.** One record per draft, keyed by its id, with the last synced version.\n2. **Write there first.** The editor saves locally on every pause, online or not.\n3. **Send when online.** A queue sends each draft and marks it synced.\n\n**Files it expects to change**\n\n- `src/drafts/store.ts` (new)\n- `src/drafts/useDraft.ts`",
  state: "ready",
  missingPaths: [],
};

export const REPORT: Item = {
  type: "report",
  id: "report",
  title: "Why login retries twice",
  markdown:
    "The client retries once on its own, and `src/auth/login.ts` retries again.\n\n## What happens\n\nBoth retries fire on a 401.",
};
