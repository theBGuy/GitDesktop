// What a new session starts with: the user's picks over the defaults of the moment.
import type {
  Agent,
  Capabilities,
  Isolation,
  NewWorkspace,
  Permission,
  When,
} from "@/features/agent/contract";
import type { PickedWhen, StartChoices } from "@/features/agent/store";
import type { Draft, DraftContent } from "@/features/agent/store/types";
import { AGENT_LABEL, PERMISSION_LABEL } from "@/features/agent/words/copy";
import { SCHEDULE_HOLD } from "@/features/agent/words/schedule";
import { type AgentKind, isAgentKind } from "@/lib/ai/agent";
import type { RemoteLens } from "@/lib/git/types";

/** The agents a user can pick. */
export const AGENTS = (Object.keys(AGENT_LABEL) as Agent[]).filter(isAgentKind);

/** Strictest first. */
const PERMISSION_ORDER: readonly Permission[] = [
  "askAll",
  "editFreely",
  "auto",
  "full",
];
/** What is suggested while the user picked none. */
export const DEFAULT_PERMISSION: Permission = "editFreely";

/** Best-of-N, the main choice included. */
export const MIN_ARMS = 2;
export const MAX_ARMS = 5;

/** What stands in for a permission on this offer: itself, else the nearest stricter one.
 *  Undefined when only looser ones are left: those the user picks, never the page. */
export function fittingFor(
  wanted: Permission,
  offered: Permission[] | undefined,
): Permission | undefined {
  if (!offered?.length || offered.includes(wanted)) return wanted;
  return PERMISSION_ORDER.slice(
    0,
    Math.max(PERMISSION_ORDER.indexOf(wanted), 0),
  ).findLast((one) => offered.includes(one));
}

/** What the agent can do with this model. A name counts as it is written, and blank is the
 *  agent's own choice. KEEP IN SYNC with `model_takes_auto` in `live/claude/protocol.rs`: both go
 *  by the list alone. For a model it doesn't name, the engine takes Claude's own word as well. */
export function forModel(
  capabilities: Capabilities,
  model: string,
): Capabilities {
  const { autoModels, permissions, notes } = capabilities;
  if (!autoModels || autoModels.includes(model.trim() || "default"))
    return capabilities;
  return {
    ...capabilities,
    permissions: permissions.filter((one) => one !== "auto"),
    notes: [
      ...notes.filter(({ feature }) => feature !== "auto"),
      { feature: "auto", text: "Auto isn't offered for this model." },
    ],
  };
}

/** The permission that makes sense only for the work it was picked for. */
export const isLoosest = (permission: Permission | undefined) =>
  permission === "full";

/** A field that is undefined follows the default again. */
export function mergePicks(
  start: Draft["start"],
  patch: Partial<StartChoices>,
): Partial<StartChoices> {
  return Object.fromEntries(
    Object.entries({ ...start, ...patch }).filter(
      ([, value]) => value !== undefined,
    ),
  );
}

/** "Never asks" is picked for the work at hand. Away from Edit nothing on the page names
 *  it, so it is taken back there; a stricter one stays. */
export const withoutLoosest = (
  start: Partial<StartChoices>,
): Partial<StartChoices> =>
  start.access === undefined || start.access === "edit"
    ? start
    : stricter(start);

/** Without "Never asks". */
export function stricter(start: Partial<StartChoices>): Partial<StartChoices> {
  return mergePicks(start, {
    ...(isLoosest(start.permission) && { permission: undefined }),
    compareWith: start.compareWith?.map((arm) =>
      isLoosest(arm.permission) ? { ...arm, permission: undefined } : arm,
    ),
  });
}

/** Picks over picks. Nobody is there when a schedule runs, so "Never asks" is picked again
 *  whenever the work turns into a scheduled one or back. */
export function applyPicks(
  start: Draft["start"],
  patch: Partial<StartChoices>,
): Partial<StartChoices> {
  const next = withoutLoosest(mergePicks(start, patch));
  const staysTimed = (start?.when === undefined) === (next.when === undefined);
  return staysTimed ? next : stricter(next);
}

export const quoted = (permission: Permission) =>
  `“${PERMISSION_LABEL[permission]}”`;

/** An offer without anything as strict as what is wanted. */
export interface Looser {
  agent: Agent;
  wanted: Permission;
  offered: Permission[];
}

export const looserText = ({ agent, wanted }: Looser): string =>
  `${AGENT_LABEL[agent]} offers nothing as strict as ${quoted(wanted)} here. It runs at a looser level only if you pick one.`;

export const pickText = (permission: Permission): string =>
  `Use ${quoted(permission)}`;

/** What the move to Edit does to the session's permission, with the agent it has. `reasons` =
 *  what the agent says about the one that is lost: it can be that nobody knows yet whether it
 *  is on offer, so nothing is claimed beside them. */
export const moveLossOf = (
  agent: Agent,
  from: Permission,
  to: Permission,
  reasons: string[],
): string =>
  reasons.length > 0
    ? `${reasons.join(" ")} At Edit, this session goes on at the stricter ${quoted(to)}.`
    : `At Edit, ${AGENT_LABEL[agent]} doesn't offer ${quoted(from)}. This session goes on at the stricter ${quoted(to)}.`;

/** The same for a change to another agent. */
export const lossOf = (
  agent: Agent,
  from: Permission,
  to: Permission,
  reasons: string[],
): string =>
  reasons.length > 0
    ? `${reasons.join(" ")} With ${AGENT_LABEL[agent]}, this session goes on at the stricter ${quoted(to)}.`
    : `${AGENT_LABEL[agent]} doesn't offer ${quoted(from)}. With it, this session goes on at the stricter ${quoted(to)}.`;

/** What another agent starts to edit at, where that isn't on the page yet. */
export const runsAtText = (agent: Agent, permission: Permission): string =>
  `With ${AGENT_LABEL[agent]}, this session edits at ${quoted(permission)}.`;

/** A pull request whose head a new worktree starts from. */
export interface StartPull {
  number: number;
  /** As the user reads it: "#12", or GitLab's "!12". */
  ref: string;
  lens: RemoteLens;
}

/** A session at whose newest commit a new worktree starts. */
export interface StartSource {
  /** The session's own branch. It can go with the session, so no start names it. */
  branch: string;
  title: string;
}

/** What stands beside a pick's commit, for as long as that pick does. It stays on the page: a
 *  start sends only the commit. */
type Picked = NewWorkspace & { pull?: StartPull; source?: StartSource };
export const pullOf = (workspace: Picked): StartPull | undefined =>
  workspace.pull;
export const sourceOf = (workspace: Picked): StartSource | undefined =>
  workspace.source;

/** The days a schedule names, but for the one the user picks. */
const DAYS = { day: [1, 2, 3, 4, 5, 6, 7], weekday: [1, 2, 3, 4, 5] };

/** What the fields hold first: tomorrow, or Monday, at nine. */
export function firstWhen(now: number): Omit<PickedWhen, "every"> {
  // From the calendar: a day can have 23 or 25 hours.
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const date = [
    tomorrow.getFullYear(),
    tomorrow.getMonth() + 1,
    tomorrow.getDate(),
  ].map((part) => String(part).padStart(2, "0"));
  return { date: date.join("-"), time: "09:00", day: 1 };
}

/** Null while a field is empty. A time that a clock change leaves out moves on, and of one
 *  that comes twice the first counts. */
export function whenOf({ every, date, time, day }: PickedWhen): When | null {
  if (every === "once") {
    const at = new Date(`${date}T${time}`).getTime();
    return Number.isNaN(at) ? null : { type: "once", at };
  }
  const [hours, minutes] = time.split(":").map(Number);
  return time === ""
    ? null
    : {
        type: "weekly",
        days: every === "week" ? [day] : DAYS[every],
        minute: hours * 60 + minutes,
      };
}

/** The first time after `now`, by the engine's rule. */
export function firstRun(when: When, now: number): number | undefined {
  if (when.type === "once") return when.at;
  if (when.type !== "weekly") return undefined;
  const today = new Date(now);
  const at = (offset: number, minute: number) =>
    new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() + offset,
      0,
      minute,
    );
  return Array.from({ length: 8 }, (_, offset) => offset)
    .filter((offset) => when.days.includes(at(offset, 0).getDay() || 7))
    .map((offset) => at(offset, when.minute).getTime())
    .find((one) => one > now);
}

/** Whether a time to run once is over by now. */
export const isPassed = (when: When | null, now: number): boolean =>
  when?.type === "once" && when.at <= now;

/** Why the fields name no time yet. */
export function whenHold(picked: PickedWhen, now: number): string | null {
  const when = whenOf(picked);
  if (when === null)
    return SCHEDULE_HOLD[picked.every === "once" ? "noDate" : "noTime"];
  return isPassed(when, now) ? SCHEDULE_HOLD.passed : null;
}

/** Why what stands in the form can't be scheduled. */
export function scheduleHold(
  { workspace, compareWith }: Pick<StartChoices, "workspace" | "compareWith">,
  { attachments, comments, context }: DraftContent,
  isGoal: boolean,
): string | null {
  switch (true) {
    case compareWith !== undefined:
      return SCHEDULE_HOLD.agents;
    case isGoal:
      return SCHEDULE_HOLD.goal;
    case attachments.length + comments.length + context.length > 0:
      return SCHEDULE_HOLD.words;
    case workspace.mode === "checkout":
      return SCHEDULE_HOLD.checkout;
    // Only a start of now can fetch its newest commit, and git may clean up this one.
    case pullOf(workspace) !== undefined:
      return SCHEDULE_HOLD.pull;
    case sourceOf(workspace) !== undefined:
      return SCHEDULE_HOLD.session;
    default:
      return null;
  }
}

export interface StartDefaults {
  agent: AgentKind;
  isolation: Isolation;
  /** What a new worktree starts from. */
  branch: string;
}

/** Where a session runs. One that only reads has no worktree of its own, which the engine
 *  asks for with a container; the pick counts again at Edit. */
export const isolationOf = (
  { access = "edit", isolation }: Partial<StartChoices>,
  fallback: Isolation,
): Isolation => (access === "edit" ? (isolation ?? fallback) : "host");

/** Without the permission: which ones there are depends on the choices here. */
export function startChoices(
  picked: Partial<StartChoices>,
  defaults: StartDefaults,
): Omit<StartChoices, "permission"> & { agent: AgentKind } {
  const access = picked.access ?? "edit";
  const compareWith = access === "edit" ? picked.compareWith : undefined;
  const { agent } = picked;
  return {
    access,
    researchStyle:
      access === "research"
        ? (picked.researchStyle ?? "brainstorm")
        : undefined,
    agent: agent && isAgentKind(agent) ? agent : defaults.agent,
    model: picked.model ?? "",
    effort: picked.effort ?? "",
    isolation: isolationOf(picked, defaults.isolation),
    workspace: workspaceFor(
      access === "edit",
      compareWith !== undefined,
      picked.workspace,
      defaults.branch,
    ),
    mcpServers: picked.mcpServers ?? null,
    compareWith,
  };
}

/** Sessions that do the same task each need a folder of their own. */
function workspaceFor(
  edits: boolean,
  compares: boolean,
  picked: NewWorkspace | undefined,
  branch: string,
): NewWorkspace {
  if (!edits) return { mode: "none" };
  if (picked?.mode === "worktree") return picked;
  return picked?.mode === "checkout" && !compares
    ? picked
    : { mode: "worktree", from: branch };
}

/** What a note can be about that has a control of its own on this page, which shows it:
 *  beside the box, except `stopItem` (the conversation), `subagents` (the panel) and
 *  `background` (the permission menu). A control that takes another name adds it here, or its
 *  note shows twice. `mcp` isn't one: its control is there only for a repository with servers. */
const CONTROL_FEATURES = [
  "attachments",
  "attachments.images",
  "attachments.files",
  "images",
  "files",
  "steer",
  "declineFeedback",
  "stopItem",
  "subagents",
  "background",
] as const;
/** An agent can say one sentence under several names. */
export const eachOnce = (texts: string[]): string[] => [...new Set(texts)];

export type NoteFeature =
  (typeof CONTROL_FEATURES)[number] | "mcp" | Permission;

/** Where notes are read: a permission at Edit (null while none fits), or a session that only
 *  reads. */
export type NotesAt = Permission | "reads" | null;

/** What isn't so there. Codex has no sandbox at the loosest permission, and one that only reads
 *  is set up at once. */
function untrueAt(at: NotesAt): string[] {
  if (at === "reads") return ["firstCommand"];
  return at !== null && isLoosest(at) ? ["offline", "firstCommand"] : [];
}

/** The notes that no control and no permission on offer shows. An agent can write one
 *  under any name, and some say that commands run unasked, so none is left out.
 *  `showsTools` = the tools' control is on the page, with their note. A look at the models
 *  that still runs is no news: its answer is there within seconds. */
export function otherNotes(
  capabilities: Capabilities | undefined,
  at: NotesAt,
  showsTools = false,
): string[] {
  const { notes = [], permissions = [], autoPending } = capabilities ?? {};
  const shown: readonly string[] = [
    ...CONTROL_FEATURES,
    ...untrueAt(at),
    ...permissions,
    ...(autoPending ? ["auto"] : []),
    ...(showsTools ? ["mcp"] : []),
  ];
  return eachOnce(
    notes
      .filter(({ feature }) => !shown.includes(feature))
      .map(({ text }) => text),
  );
}

const NO_REASON_TO_ASK = ["research", "plan", "firstCommand"];

/** Without what is no reason to ask before a start at Edit: what the agent says about Research
 *  and Plan, and that its first command is slow. */
export const aboutEditing = (capabilities: Capabilities): Capabilities => ({
  ...capabilities,
  notes: capabilities.notes.filter(
    ({ feature }) => !NO_REASON_TO_ASK.includes(feature),
  ),
});

/** What changes no answer the user gives while the agent edits: what it reports, what it can't
 *  go back to, its other levels, how its sandbox works. The agent's own notes say it. */
const NOT_ABOUT_ANSWERS: ReadonlySet<string> = new Set([
  ...CONTROL_FEATURES,
  ...PERMISSION_ORDER,
  "research",
  "plan",
  "offline",
  "firstCommand",
  "live",
  "questions",
  "tasks",
  "reasoning",
  "toolOutput",
  "fork",
  "rewind",
  "web",
  "cost",
  "usage",
  "limits",
]);

/** What the agent says about its asking at Edit with this permission. A note under a name
 *  that isn't known here counts, and so does "mcp": both can say that something runs unasked. */
export const answerNotes = (
  capabilities: Capabilities | undefined,
  permission: Permission,
): string[] =>
  eachOnce([
    ...notesFor(capabilities, permission),
    ...(capabilities?.notes ?? [])
      .filter(({ feature }) => !NOT_ABOUT_ANSWERS.has(feature))
      .map(({ text }) => text),
  ]);

/** The sentences for something this agent can't do, under any of the names given. */
export function notesFor(
  capabilities: Capabilities | undefined,
  ...names: NoteFeature[]
): string[] {
  const features: string[] = names;
  return eachOnce(
    (capabilities?.notes ?? [])
      .filter((note) => features.includes(note.feature))
      .map((note) => note.text),
  );
}
