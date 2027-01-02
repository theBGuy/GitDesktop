// What the page says about a session's branch: its name, its commits, and what becomes of both.
import type { AgentDialog } from "@/features/agent/store/dialogs";
import {
  type Beside,
  besideGoes,
  IGNORED_CHANGED,
  type Ignored,
  inWords,
  NO_WAY_BACK,
  namesOf,
  type SetAside,
  setAsideGoes,
} from "@/features/agent/words/copy";
import type { ForgeCreateHoldKind } from "@/features/pulls/create-pr-hold";
import type { NameProblem } from "@/lib/git/session-branch-name";
import type { ProviderName } from "@/lib/git/types";
import type { PrAudit } from "@/lib/pulls/audit";
import type { PrNoun } from "@/lib/pulls/pr-state";

export const KEEP_THIS = "Keep this session";
/** Said under the title, over the field with the branch's name. */
export const KEEP_TEXT =
  "Removes the session's worktree and leaves its work on this branch. You can resume the session later.";
/** The same where no field shows the name, which stands between the two. */
export const KEEP_TEXT_NAMED = [
  "Removes the session's worktree and leaves its work on ",
  ". You can resume the session later.",
] as const;
export const CANCEL = "Cancel";
/** Keep's button, by what goes along with it. */
export const KEEP_BUTTON = {
  nothing: "Keep",
  files: "Keep and delete",
  others: "Keep and discard",
};
/** Why Keep waits. */
export const LOOKING_FOR_IGNORED =
  "Checking the session's folder for files Git ignores.";

/** The choice to discard the other sessions on the task. */
export const discardOthersLabel = (count: number) =>
  count === 1
    ? "Discard the other session on this task"
    : `Discard the ${count} other sessions on this task`;

function othersDeleted(count: number, named: string[]): string {
  switch (true) {
    case named.length === 0:
      return count === 1
        ? "Deletes its worktree, branch and conversation, throwing away its work."
        : "Deletes their worktrees, branches and conversations, throwing away their work.";
    case count === 1:
      return `Deletes its worktree and conversation. Its branch ${named[0]} stays, with everything that is committed.`;
    case named.length === count:
      return "Deletes their worktrees and conversations. Their branches stay, with everything that is committed.";
    default:
      return "Deletes their worktrees and conversations, and each branch you haven't named, with the work on it. A branch you named stays, with everything that is committed.";
  }
}

/** What that choice deletes. `ignored` is of their worktrees alone. */
export const othersGo = ({
  count,
  named,
  beside,
  aside,
  ignored,
  isNews,
}: {
  count: number;
  /** Their branches that have a name of the user's. */
  named: string[];
  beside: Beside;
  aside: SetAside;
  ignored: Ignored;
  /** See `keepLoss`, for when nothing of the kept session's own says it. */
  isNews: boolean;
}): string =>
  inWords(
    isNews ? IGNORED_CHANGED : "",
    othersDeleted(count, named),
    besideGoes(beside, count === 1 ? "Its" : "Their"),
    setAsideGoes(aside, count === 1 ? "Other" : "Their"),
    ignored.names.length > 0
      ? `This also deletes files Git ignores, which are in no commit: ${namesOf(ignored)}.`
      : "",
    ignored.isUnsure
      ? `GitDesktop couldn't check all of ${count === 1 ? "its folder" : "the folders"} for files Git ignores. They are in no commit, so any in there go too.`
      : "",
    "A session that still works stays.",
    NO_WAY_BACK,
  );

/** Said when a press on Keep found less of the others to discard than it was asked about. */
export const OTHERS_CHANGED =
  "Another session on this task changed in the meantime, so nothing was kept yet.";

/** Said when a Keep ended without one after it had changed the branch; "" when it hadn't.
 *  `named` = the name it gave. */
export function notKeptBut({
  named,
  joined,
}: {
  named?: string;
  joined: boolean;
}): string {
  const now = inWords(
    named ? `its branch is named ${named}${joined ? "" : " now"}` : "",
    named && joined ? "and" : "",
    joined ? "its commits are one now" : "",
  );
  return now && `The session wasn't kept, but ${now}.`;
}

/** Said before a Discard of a session whose branch has a name of the user's. */
export const DISCARD_NAMED = (branch: string) =>
  `Deletes this session's worktree and conversation. Its branch ${branch} stays, with everything that is committed.`;

export const NAME_FIRST = "Name the branch first";
/** What the notice of a cancelled Name dialog begins with. */
export const NAME_LEAD = "Name the branch";
export const CONTINUE = "Continue";
/** Said ahead of Git's own words. */
export const NAME_REFUSED = "The branch wasn't named: Git refused the commit.";
/** Said under that title. `noun` = what the host calls a pull request; a local one is called
 *  that everywhere. */
export const nameText = (noun: PrNoun, isOpen: boolean) =>
  inWords(
    `The ${noun} is made from this branch.`,
    isOpen ? "The session stays open, so you can go on working in it." : "",
  );

/** The two ways of Create PR. `host` null = nothing names the repository's host. */
export const forgePull = (host: ProviderName | null, noun: PrNoun) =>
  host ? `${host} ${noun}` : "Remote pull request";
export const LOCAL_PULL = "Local pull request";
/** In brackets behind the first while it can't be created there. Without a remote there is no
 *  such choice. */
export const FORGE_ITEM_SHORT: Record<
  Exclude<ForgeCreateHoldKind, "noRemote">,
  string
> = {
  checking: "checking the host",
  unreachable: "host not reached",
  signedOut: "not signed in",
  notInstalled: "CLI not installed",
  notConnected: "not connected",
};

const countOf = (count: number) => `${count} commit${count === 1 ? "" : "s"}`;

/** The button, and the title of its dialog. */
export const pushCommits = (count: number) => `Push ${countOf(count)}`;
export const PUSH = "Push";
/** Said under that title; the branch's name stands between the two. */
export const pushText = ({
  count,
  place,
  pull,
}: {
  count: number;
  /** What a sentence calls the remote it goes to. */
  place: string;
  /** The open pull request there that gets them. */
  pull: { noun: PrNoun; label: string } | null;
}): [string, string] => {
  const them = count === 1 ? "it" : "them";
  const noun = pull && `${pull.noun[0].toUpperCase()}${pull.noun.slice(1)}`;
  return [
    `Sends ${them} to `,
    inWords(
      ` on ${place}.`,
      pull ? `${noun} ${pull.label} updates with ${them}.` : "",
    ),
  ];
};
export const pushedText = (count: number, branch: string) =>
  `Pushed ${countOf(count)} to ${branch}`;
/** Said ahead of Git's own words. */
export const PUSH_REFUSED = "Nothing was pushed: Git refused the commit.";
export const PUSH_FAILED_AFTER_JOIN =
  "The commit has its new words, but the push didn't work.";
// Two refusals of the engine, in its own sentences, for where they are certain before it is asked.
/** The commits aren't those that the words were written for. */
export const JOIN_CHANGED =
  "This session's work changed since you opened this. Look at it, then try again.";
/** The branch isn't the app's to name any more. */
export const HAS_NAME = (branch: string) =>
  `This session's branch already has a name, ${branch}. Rename it from the branch menu.`;
/** The same in the Push dialog. */
export const PUSH_CHANGED =
  "This session's work changed since you opened this. Look at it, then push again.";
/** The branch goes to another remote than the dialog named. */
export const PUSH_ELSEWHERE =
  "This branch's remote changed since you opened this. Look at it, then push again.";
export const PUSH_UNREAD =
  "GitDesktop couldn't read this branch, so nothing was pushed.";
/** Said in place of the create dialog. */
export const PULL_UNSURE =
  "GitDesktop couldn't tell which branch is this session's, so no pull request was started.";
/** The same, while an interrupted "One commit" still has the branch where it began. */
export const PULL_NOT_BACK =
  "This session's commits aren't back on its branch yet, so no pull request was started. Resume the session first.";
/** Said in place of the rename dialog. */
export const RENAME_UNSURE =
  "GitDesktop couldn't tell which branch is this session's, so nothing was renamed.";
/** Why Push waits on a branch whose open pull request is on the host, but which has no upstream
 *  there any more. */
export const PUSH_NOT_LINKED =
  "This branch isn't linked to a remote. Publish it from the branch menu.";

export const RENAME_BRANCH = "Rename branch";
/** Read in the rename dialog directly after "Renames X.". */
export const RENAME_NOTE = {
  open: "The session goes on working on it.",
  kept: "The session goes on working on it when you resume it.",
};

/** The pull request on a session's branch, in short. */
export const pullShown = ({ label, state }: PrAudit) =>
  label === "local" ? `Local PR ${state}` : `${label} ${state}`;
export const openPull = ({ label }: PrAudit, noun: PrNoun) =>
  label === "local" ? "Open local pull request" : `Open ${noun} ${label}`;

export const BRANCH_NAME = "Branch name";
export const GENERATE = "Generate from changes";
/** Read after that label by assistive technology alone: the name's button says the same. */
export const GENERATE_FOR_COMMIT = " for the commit";

const REQUIRED = "Required";

/** Said under the name, and why the dialog's press waits. */
export function nameProblemText(problem: NameProblem): string {
  switch (problem.kind) {
    case "required":
      return REQUIRED;
    case "reserved":
      return "Names under gd/session/ are reserved for agent sessions.";
    case "rules":
      return problem.text;
    case "taken":
      return `A branch named ${problem.existing} already exists.`;
    case "folder":
      return `${problem.name} can't be used while a branch named ${problem.existing} exists.`;
    case "onOrigin":
      return `origin already has a branch named ${problem.name}.`;
  }
}

/** What the name's Generate compares the session's work with, in the notice of an empty one. */
export const BASE_LABEL = "the commit this session started from";
export const NO_COMMITS_TO_NAME =
  "This session has no commits yet to name the branch after.";

export const COMMITS = "Commits";
export const ONE_COMMIT = "One commit";
export const allCommits = (count: number) => `All ${count} commits`;
/** The same choice over a single commit that the app named. */
export const COMMIT = "Commit";
export const NEW_TITLE = "With a new title";
export const AS_IT_IS = "As it is";
export const COMMIT_TITLE = "Commit title";
export const COMMIT_DESCRIPTION = "Description (optional)";
export const TITLE_REQUIRED = REQUIRED;
/** Said under the words of the one commit. */
export const STAGED_TOO =
  "Files that are staged in this session's folder go into this commit too.";

/** Why a dialog offers no words for the commits. The engine refuses a join with the
 *  sentence of `shared`, however many there are. */
export const COMMITS_STAY = {
  unknown:
    "GitDesktop couldn't read this session's commits, so they stay as they are.",
  shared:
    "These commits stay as they are, since some of them are on a remote already or came from another branch.",
  sharedOne:
    "This commit stays as it is, since it is on a remote already or came from another branch.",
};
export const COUNTING_COMMITS = "Counting the session's commits.";

export const SET_UP_AI_WORDS = "Set up AI to write commit messages";
export const GENERATE_WORDS = "Generate the commit message with AI";
/** Why a dialog's press waits. */
export const GENERATING_HOLD = "Wait for the suggestion, or cancel it.";
/** Why Generate waits: what it would change is on its way. */
export const GENERATE_HELD: Record<
  Exclude<AgentDialog["kind"], "rename">,
  string
> = {
  keep: "The session is being kept.",
  name: "The branch is being named.",
  push: "A push is running.",
};
