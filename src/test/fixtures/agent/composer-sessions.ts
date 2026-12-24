// A session for every state the composer knows, and what an agent can and can't do.
import type {
  Approval,
  Capabilities,
  ContextBlock,
  Item,
  LineComment,
  Question,
  Queued,
  SessionRecord,
  Snapshot,
  Turn,
} from "@/features/agent/contract";
import { CAPABILITIES, snapshot } from "./sessions";
import { NO_WORKSPACE, REPO } from "./summaries";

export const able = (change: Partial<Capabilities> = {}): Capabilities => ({
  ...CAPABILITIES,
  ...change,
});

const NOTE = {
  steer:
    "Copilot stops what it is doing when a message arrives, so yours waits until this turn ends.",
  declineFeedback:
    "Copilot ends its turn when you say no. Send your reason as the next message.",
  mcp: "GitDesktop doesn't pass tools to Antigravity yet.",
  attachments: "opencode takes images and text files here, no other kinds.",
};
export const noteOf = (feature: keyof typeof NOTE) => NOTE[feature];

/** Can't do `features`, and says so when `said`. */
export function unable(
  features: (keyof typeof NOTE)[],
  said = true,
): Capabilities {
  const off = Object.fromEntries(
    features.map((one) => [
      one,
      one === "attachments" ? { images: false, files: false } : false,
    ]),
  );
  return able({
    ...off,
    notes: said
      ? features.map((feature) => ({ feature, text: NOTE[feature] }))
      : [],
  });
}

export const oneShot = able({
  live: false,
  steer: false,
  declineFeedback: false,
  permissions: ["full"],
});

export function turn(id: string, change: Partial<Turn> = {}): Turn {
  return {
    id,
    index: 0,
    startedAt: 1000,
    endedAt: 2000,
    trigger: "user",
    prompt: {
      text: `Prompt ${id}`,
      attachments: [],
      comments: [],
      context: [],
    },
    agent: "claude",
    model: "",
    effort: "",
    access: "edit",
    permission: "editFreely",
    outcome: "done",
    items: [],
    ...change,
  };
}

export const running = (id: string) =>
  turn(id, { outcome: undefined, endedAt: undefined });

export const approval = (change: Partial<Approval> = {}): Approval => ({
  type: "approval",
  id: "ask-1",
  turnId: "t1",
  at: 1500,
  action: "command",
  title: "Claude wants to install a package",
  why: "It reaches the network.",
  command: "pnpm add date-fns-tz@4",
  options: [
    { id: "once", effect: "allowOnce" },
    { id: "session", effect: "allowSession" },
    { id: "no", effect: "decline" },
  ],
  takesFeedback: true,
  ...change,
});

const sub = (id: string, allowText = true) => ({
  id,
  text: "Which date format should the CSV use?",
  multi: false,
  allowText,
  options: [
    { label: "ISO 8601", recommended: true },
    { label: "The customer’s format", recommended: false },
  ],
});
export const question = (...ids: string[]): Question => ({
  type: "question",
  id: "ask-2",
  turnId: "t1",
  at: 1500,
  blocking: true,
  questions: (ids.length > 0 ? ids : ["q1"]).map((id) => sub(id)),
});

export const queued = (id: string, text = `Message ${id}`): Queued => ({
  id,
  prompt: { text, attachments: [], comments: [], context: [] },
  at: 1500,
});

export const plan = (state: "ready" | "draft"): Item => ({
  type: "plan",
  id: "t1/plan",
  title: "Keep drafts on this device until they sync",
  markdown: "Drafts save locally first.",
  state,
  missingPaths: [],
});

/** `record` changes only the fields it names. */
export function session(
  id: string,
  {
    record,
    ...change
  }: Partial<Omit<Snapshot, "record">> & {
    record?: Partial<SessionRecord>;
  } = {},
): Snapshot {
  const base = snapshot(id, { turns: [turn("t1")], ...change });
  return { ...base, record: { ...base.record, ...record } };
}

const reads = (access: "plan" | "research") => ({
  access,
  workspace: NO_WORKSPACE,
});

/** Its plan is ready and nothing is asked. */
export const planSession = (
  id: string,
  change: Parameters<typeof session>[1] = {},
) =>
  session(id, {
    turns: [turn("t1", { access: "plan", items: [plan("ready")] })],
    ...change,
    record: { ...reads("plan"), ...change.record },
  });

export const researchSession = (
  id: string,
  change: Parameters<typeof session>[1] = {},
) =>
  session(id, {
    turns: [turn("t1", { access: "research" })],
    ...change,
    record: { ...reads("research"), researchStyle: "deep", ...change.record },
  });

/** Two files that share a name, in two folders. */
export const COMMENTS: LineComment[] = [
  {
    path: "src/settings/SettingsPage.tsx",
    side: "new",
    line: 31,
    excerpt: "return <Section />",
    text: "Keep one instance and pass the id.",
  },
  {
    path: "src/settings/sections.ts",
    side: "new",
    line: 12,
    excerpt: "export const sections",
    text: "Sort these.",
  },
];
export const TWIN_COMMENTS: LineComment[] = [
  { ...COMMENTS[1], path: "src/a/index.ts" },
  { ...COMMENTS[1], path: "src/b/index.ts" },
];

export const ISSUE: ContextBlock = {
  type: "issue",
  title: "Login retries twice",
  body: "It asks for the password again.",
  ref: "#12",
};

export const OTHER_CHECKOUT = `${REPO}-other`;
