import type { DiscardOutcome } from "@/features/agent/api";
import type {
  Access,
  Agent,
  Permission,
  ResearchStyle,
  SessionSummary,
  WorkspaceMode,
} from "@/features/agent/contract";
import type { RepoOp } from "@/lib/git/types";
import type { BranchCleanup } from "@/lib/git/worktree";

export const AGENT_LABEL: Record<Agent, string> = {
  claude: "Claude",
  codex: "Codex",
  copilot: "Copilot",
  opencode: "opencode",
  antigravity: "Antigravity",
  unknown: "Agent",
};

/** Who a session is named after: the agent at work, while the next turn is another's. */
export const agentShown = ({
  agent,
  workingAgent,
}: Pick<SessionSummary, "agent" | "workingAgent">): string =>
  AGENT_LABEL[workingAgent ?? agent];

export const ACCESS_LABEL: Record<Access, string> = {
  research: "Research",
  plan: "Plan",
  edit: "Edit",
  unknown: "Read only",
};

/** `short` is for a crowded row of pickers. */
export const PERMISSION_LABEL: Record<
  Permission,
  { long: string; short: string }
> = {
  askAll: { long: "Asks before every change", short: "Asks always" },
  editFreely: { long: "Asks to go further", short: "Asks" },
  auto: { long: "Decides when to ask", short: "Auto" },
  full: { long: "Never asks", short: "Never asks" },
  unknown: { long: "Permission unknown", short: "Unknown" },
};

export const RESEARCH_STYLE_LABEL: Record<ResearchStyle, string> = {
  brainstorm: "Brainstorm",
  deep: "Deep research",
  unknown: "Research",
};

export function sessionLabel(summary: Pick<SessionSummary, "title">): string {
  return summary.title.trim() || "Untitled session";
}

/** As much of a title as a sentence can hold: one can be a whole paragraph. */
const MAX_TITLE_CHARS = 60;

function shortTitle(title: string): string {
  const all = Array.from(title);
  return all.length > MAX_TITLE_CHARS
    ? `${all
        .slice(0, MAX_TITLE_CHARS - 1)
        .join("")
        .trimEnd()}…`
    : title;
}

/** A session's title inside a sentence. */
export const quotedTitle = (summary: Pick<SessionSummary, "title">) =>
  `“${shortTitle(sessionLabel(summary))}”`;

/** Where the edits of a copy of this session begin. */
export const newestCommitOf = (summary: Pick<SessionSummary, "title">) =>
  `the newest commit of ${quotedTitle(summary)}`;

export interface EndPrompt {
  title: string;
  body: string;
  confirmLabel: string;
}

const NO_WAY_BACK = "This can't be undone.";

/** How many side chats sessions have, and how often their agents asked another one. */
export interface Beside {
  sideChats: number;
  asked: number;
}
const NOTHING_BESIDE: Beside = { sideChats: 0, asked: 0 };

/** Said in a prompt about sessions that take these along; "" when there is nothing. */
export function besideGoes(
  { sideChats, asked }: Beside,
  whose: "Its" | "Their",
): string {
  const what = `hat ${whose === "Its" ? "it" : "they"} asked other agents`;
  switch (true) {
    case sideChats > 0 && asked > 0:
      return `${whose} side chats and w${what} go too.`;
    case asked > 0:
      return `W${what} goes too.`;
    case sideChats === 0:
      return "";
    default:
      return sideChats === 1
        ? `${whose} side chat goes too.`
        : `${whose} ${sideChats} side chats go too.`;
  }
}

/** The repositories agents put in the place of their folder's `.git`, by where they are kept
 *  now. */
export interface SetAside {
  folders: readonly string[];
  /** Not every session could be asked. */
  isUnsure: boolean;
}
const NOTHING_ASIDE: SetAside = { folders: [], isUnsure: false };

/** Said in a prompt about sessions that take these along; "" when there is nothing. */
export function setAsideGoes(
  { folders, isUnsure }: SetAside,
  whose: "Its" | "Their",
): string {
  const isOne = whose === "Its";
  const at = `set aside at ${folders.join(" and ")}`;
  const goes = (() => {
    switch (folders.length) {
      case 0:
        return "";
      case 1:
        return isOne
          ? `The repository the agent made in its folder, ${at}, goes too.`
          : `The repository one of the agents made in its folder, ${at}, goes too.`;
      default:
        return isOne
          ? `The repositories the agent made in its folder, ${at}, go too.`
          : `The repositories the agents made in their folders, ${at}, go too.`;
    }
  })();
  const unsure = isOne
    ? "GitDesktop couldn't check whether the agent left a repository of its own in this session's folder."
    : "GitDesktop couldn't check whether the agents left repositories of their own in these sessions' folders.";
  return [goes, isUnsure && unsure].filter(Boolean).join(" ");
}

/** Said after a Keep. */
export const setAsideNote = (folders: readonly string[]) =>
  `The agent had made a repository of its own in this session's folder. It is set aside until you delete the session: ${folders.join(", ")}`;

/** Files and folders in worktrees that git ignores, so nothing else has them. */
export interface Ignored {
  names: readonly string[];
  /** How many there are beside the named ones. */
  more: number;
  /** Not every worktree could be looked through. */
  isUnsure: boolean;
}
const NOTHING_IGNORED: Ignored = { names: [], more: 0, isUnsure: false };

const MOST_NAMES = 3;

/** "a", "a and b", "a, b, c and 2 more". */
export function namesOf({ names, more }: Ignored, most = MOST_NAMES): string {
  const shown = names.slice(0, most);
  const left = names.length - shown.length + more;
  const parts = left > 0 ? [...shown, `${left} more`] : shown;
  return [parts.slice(0, -1).join(", "), ...parts.slice(-1)]
    .filter(Boolean)
    .join(" and ");
}

const isOneOnly = ({ names, more }: Ignored) => names.length + more === 1;

const UNSURE_IGNORED =
  "GitDesktop couldn't check this session's folder for files Git ignores.";

/** Said in the prompt about one session; "" when there is nothing. */
function ignoredGoes(ignored: Ignored): string {
  if (ignored.isUnsure) return UNSURE_IGNORED;
  if (ignored.names.length === 0) return "";
  return `Git ignores ${namesOf(ignored)}, which ${isOneOnly(ignored) ? "goes" : "go"} too.`;
}

const inWords = (...sentences: string[]) => sentences.filter(Boolean).join(" ");

const endBody = (
  what: string,
  beside: Beside,
  aside: SetAside,
  ignored = NOTHING_IGNORED,
) =>
  inWords(
    what,
    ignoredGoes(ignored),
    besideGoes(beside, "Its"),
    setAsideGoes(aside, "Its"),
    NO_WAY_BACK,
  );

/** Why a Keep over files that aren't committed is refused. KEEP IN SYNC with `would_be_lost`
 *  in the engine's `manager/life.rs`, which says it when only the engine finds them. */
export const wouldBeLost = (files: number): string =>
  files === 1
    ? "1 file isn't committed in this session's folder, and keeping it would delete that file. Commit or discard it first."
    : `${files} files aren't committed in this session's folder, and keeping it would delete them. Commit or discard them first.`;

/** Why a session can't be kept while its folder is on another branch, or in the middle of
 *  something. KEEP IN SYNC with `HalfWay::refusal` and `refuse_off_session_branch` in the
 *  engine, which say it when only the engine finds it. */
export const KEEP_REFUSED = {
  conflicts: (files: number) =>
    `This session's folder has conflicts in ${files === 1 ? "1 file" : `${files} files`}, so it can't be kept yet. Ask the agent to finish, or resolve them yourself, then keep it.`,
  halfWay: (operation: RepoOp) =>
    `This session's folder is in the middle of a ${operation}, so it can't be kept yet. Ask the agent to finish or cancel the ${operation}, or do it yourself, then keep it.`,
  offBranch: (on: string | null, branch: string) =>
    `This session's folder is on ${on === null ? "no branch" : `the branch ${on}`}, not on ${branch}. Switch it back, then keep it.`,
};

/** For a Keep that deletes something no commit has, or might. `name` = the session, when it
 *  can't be seen beside the prompt. */
export function keepPrompt(ignored: Ignored, name?: string): EndPrompt {
  const confirmLabel = "Keep and delete";
  if (ignored.isUnsure)
    return {
      title: name
        ? `Keep ${name}, and delete its folder?`
        : "Keep, and delete this session's folder?",
      body: inWords(
        UNSURE_IGNORED,
        "They are in no commit, so any in there go with the folder.",
        NO_WAY_BACK,
      ),
      confirmLabel,
    };
  const isOne = isOneOnly(ignored);
  const isFile = isOne && !ignored.names[0].endsWith("/");
  return {
    title: `Keep ${name ?? "the session"} and delete ${isFile ? "this file" : "these files"}?`,
    body: inWords(
      `Git ignores ${namesOf(ignored)}, so no commit has ${isOne ? "it, and it goes" : "them, and they go"} with this session's folder.`,
      NO_WAY_BACK,
    ),
    confirmLabel,
  };
}

/** For a Keep that discards the other sessions on the task. `ignored` is of all their
 *  worktrees and of the kept one's, `commits` = how many of its own become one, `name` as in
 *  `keepPrompt`. */
export function keepOverPrompt(
  others: number,
  beside: Beside,
  aside: SetAside,
  ignored: Ignored,
  commits = 0,
  name = "this one",
): EndPrompt {
  const isNamed = ignored.names.length > 0;
  return {
    title: `Keep ${name} and discard ${others} other${others === 1 ? "" : "s"}?`,
    body: inWords(
      commits > 1 ? `Its ${commits} commits become one.` : "",
      "Deletes the worktree, branch and conversation of the other sessions on this task, throwing away their work.",
      besideGoes(beside, "Their"),
      setAsideGoes(aside, "Their"),
      isNamed
        ? `This also deletes files Git ignores, which are in no commit: ${namesOf(ignored)}.`
        : "",
      ignored.isUnsure
        ? "GitDesktop couldn't check all of the folders for files Git ignores. They are in no commit, so any in there go too."
        : "",
      "A session that still works stays.",
      NO_WAY_BACK,
    ),
    confirmLabel: "Keep and discard",
  };
}

/** Said when the commits became one before a question that ended the Keep. */
export const ONLY_SQUASHED =
  "The session wasn't kept, but its commits are one now.";

/** For one that can't be seen beside the prompt. */
export const namedDiscard = (
  prompt: EndPrompt,
  summary: Pick<SessionSummary, "title">,
): EndPrompt => ({ ...prompt, title: `Discard ${quotedTitle(summary)}?` });

/** Said when it changed after the question and isn't asked about again. */
export const DISCARD_CHANGED =
  "This session or its folder changed after you were asked, so it wasn't discarded.";

/** For a Discard that is asked about again after a yes. `hasFolder` = it has
 *  a worktree of its own. */
export const changedDiscard = (
  prompt: EndPrompt,
  hasFolder: boolean,
): EndPrompt => ({
  ...prompt,
  body: `${hasFolder ? "This session or its folder" : "This"} changed after you were asked, so nothing was deleted yet. ${prompt.body}`,
});

/** The same for a Keep, where other ignored files are there. */
export const changedKeep = (prompt: EndPrompt): EndPrompt => ({
  ...prompt,
  body: `Files that Git ignores changed after you were asked, so nothing was deleted yet. ${prompt.body}`,
});

/** Said after such a Keep, about those that weren't any more what the prompt counted. */
export const othersStayed = (count: number) =>
  count === 1
    ? "1 other session stayed, because it or its folder changed after you were asked."
    : `${count} other sessions stayed, because they or their folders changed after you were asked.`;

const LOSES_WORK =
  "Deletes the worktree and its branch, throwing away the agent's work.";
const DISCARD_BODY: Record<
  WorkspaceMode,
  (hasWork: boolean, hasIgnored: boolean) => string
> = {
  worktree: (hasWork, hasIgnored) =>
    hasWork
      ? LOSES_WORK
      : inWords(
          "Deletes the session, its worktree and its conversation.",
          hasIgnored ? "" : "It has no changes to lose.",
        ),
  checkout: () =>
    "Deletes the session and its conversation. The changes it made stay in your files.",
  none: () =>
    "Deletes the session and its conversation. Your files aren't touched.",
  unknown: () => LOSES_WORK,
};

export function discardPrompt(
  mode: WorkspaceMode,
  hasWork: boolean,
  beside = NOTHING_BESIDE,
  aside = NOTHING_ASIDE,
  ignored = NOTHING_IGNORED,
): EndPrompt {
  const hasIgnored = ignored.isUnsure || ignored.names.length > 0;
  return {
    title: "Discard this session?",
    body: endBody(
      DISCARD_BODY[mode](hasWork, hasIgnored),
      beside,
      aside,
      ignored,
    ),
    confirmLabel: "Discard",
  };
}

/** For one that shows beside its session. */
export const DISCARD_SIDE_CHAT: EndPrompt = {
  title: "Discard this side chat?",
  body: "Deletes its questions and answers. The session stays as it is.",
  confirmLabel: "Discard",
};

/** The same for what another agent was asked. `asker` = the session it belongs to, where a
 *  copy of that one shows it. */
export const discardAskedPrompt = (
  asker: Pick<SessionSummary, "title"> | undefined,
): EndPrompt => ({
  title: "Discard this conversation?",
  body: [
    "Deletes what the other agent was asked and what it answered here. The session stays as it is.",
    asker && `It also goes from “${sessionLabel(asker)}”.`,
  ]
    .filter(Boolean)
    .join(" "),
  confirmLabel: "Discard",
});

export const removePrompt = (
  beside: Beside,
  aside = NOTHING_ASIDE,
): EndPrompt => ({
  title: "Delete this session?",
  body: endBody(
    "Removes the session and its conversation. Its branch stays.",
    beside,
    aside,
  ),
  confirmLabel: "Delete",
});

/** A hook, most often; its own words stand below. */
export const COMMIT_REFUSED = "Nothing was kept: Git refused the commit.";

const KEPT_BRANCH: Partial<Record<BranchCleanup, (branch: string) => string>> =
  {
    sparedMoved: (branch) =>
      `Its branch ${branch} gained new commits, so it was kept.`,
    sparedUnreadable: (branch) => `Its branch ${branch} was kept.`,
  };

/** Said after a discard that left the branch or the folder behind; "" when neither. */
export function discardNote(
  { branchCleanup, folderStayed }: DiscardOutcome,
  branch: string,
): string {
  const left = inWords(
    KEPT_BRANCH[branchCleanup]?.(branch) ?? "",
    folderStayed === null
      ? ""
      : `The folder at ${folderStayed} isn't this session's worktree any more, so it stays.`,
  );
  return left && `Session discarded. ${left}`;
}

export const SESSION_GONE = "That session isn't here any more.";
export const SESSION_FOLDER_GONE =
  "This session's folder isn't there, or isn't a repository any more.";

/** The Agent tab's name, with what its badge counts. */
export function needsYouLabel(count: number): string {
  if (count === 0) return "Agent";
  return count === 1
    ? "Agent, 1 session needs you"
    : `Agent, ${count} sessions need you`;
}
