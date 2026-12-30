import type {
  Attachment,
  Capabilities,
  ContextBlock,
  LineComment,
  PageEvent,
  Snapshot,
} from "@/features/agent/contract";
import expected from "../../../../src-tauri/src/live/fixtures/session-expected.json";
import { REPO, worktree } from "./summaries";

export const CAPABILITIES: Capabilities = {
  live: true,
  steer: true,
  interrupt: "clean",
  stopItem: true,
  approvals: true,
  questions: "blocking",
  declineFeedback: true,
  permissions: ["askAll", "editFreely", "full"],
  permissionLive: true,
  modelLive: true,
  accessLive: false,
  moveFolder: true,
  fork: true,
  rewind: true,
  tasks: true,
  subagents: true,
  reasoning: true,
  toolOutput: true,
  attachments: { images: true, files: true },
  mcp: true,
  web: true,
  goal: false,
  usage: true,
  limits: true,
  notes: [],
};

/** The session both folds agree on, as `agent_session_open` would answer it. */
export const expectedSnapshot = {
  capabilities: CAPABILITIES,
  heldElsewhere: false,
  nextTurn: [],
  phase: "idle",
  ...expected,
} as unknown as Snapshot;

export function snapshot(id: string, change: Partial<Snapshot> = {}): Snapshot {
  return {
    record: {
      id,
      createdAt: 1000,
      repoPath: REPO,
      title: `Session ${id}`,
      titleSource: "prompt",
      workspace: worktree(id),
      isolation: "host",
      agent: "claude",
      model: "",
      effort: "",
      access: "edit",
      permission: "editFreely",
      mcpServers: [],
      conversations: {},
      links: [],
      kept: false,
      pinned: false,
      seenSeq: 0,
    },
    turns: [],
    requests: [],
    queue: [],
    phase: "idle",
    capabilities: CAPABILITIES,
    heldElsewhere: false,
    nextTurn: [],
    seq: 10,
    ...change,
  };
}

export const titled = (title: string, seq: number): PageEvent => ({
  kind: "sessionPatched",
  patch: { title },
  seq,
});

export const turnEnded = (seq: number): PageEvent => ({
  kind: "turnEnded",
  turnId: "t1",
  outcome: "done",
  seq,
});

export const attachment = (id: string): Attachment => ({
  id,
  name: `${id}.png`,
  mime: "image/png",
  bytes: 2048,
});

export const comment = (line: number): LineComment => ({
  path: "src/cart.ts",
  side: "new",
  line,
  excerpt: "return a + b",
  text: `Look at line ${line}`,
});

export const issueBlock = (ref: string, body = "It is off by a cent.") =>
  ({
    type: "issue",
    title: `Issue ${ref}`,
    body,
    ref,
  }) satisfies ContextBlock;
