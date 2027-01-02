import {
  AppWindowIcon,
  ChatCircleDotsIcon,
  CheckCircleIcon,
  CircleDashedIcon,
  CircleHalfIcon,
  CircleNotchIcon,
  FileTextIcon,
  HandPalmIcon,
  type Icon,
  PauseCircleIcon,
  StopCircleIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import { describe, expect, it } from "vitest";
import type {
  LastTurn,
  Paused,
  RemovingBy,
  Request,
  SessionSummary,
} from "@/features/agent/contract";
import { notKeptBut, othersGo } from "@/features/agent/words/branch";
import {
  besideGoes,
  discardNote,
  discardPrompt,
  keepLoss,
  needsYouLabel,
  removePrompt,
  sessionLabel,
  setAsideGoes,
} from "@/features/agent/words/copy";
import {
  type BusyKind,
  rowStatus,
  type StatusContext,
} from "@/features/agent/words/status";
import {
  rowTime,
  shortAgo,
  snoozedUntilText,
} from "@/features/agent/words/time";
import {
  choicesHelp,
  isWarning,
  toolWords,
  turnFooter,
  turnSaid,
} from "@/features/agent/words/timeline";
import {
  asking,
  DAY,
  HOUR,
  importedPlan,
  MINUTE,
  NOW,
  summary,
  working,
} from "./fixtures/agent/summaries";

type Case = [
  note: string,
  icon: Icon,
  tone: string,
  session: SessionSummary,
  context?: StatusContext,
];

const last = (change: Partial<LastTurn>) => ({
  last: { outcome: "done" as const, access: "edit" as const, ...change },
});
const paused = (paused: Paused, queued = 2) => summary("s", { paused, queued });
const busy = (kind: BusyKind): StatusContext => ({ busy: kind });
const kept = summary("s", { kept: true });
const cut = (removingBy: RemovingBy | undefined) =>
  summary("s", { removingSince: NOW, removingBy });
const NO_FILES = { changes: undefined };
const audit = (
  label: string,
  state: "open" | "draft" | "merged" | "closed",
) => ({
  audit: { label, state },
});

const LEFT = { notCommitted: "This turn left conflicts in 1 file." };
const CASES: Case[] = [
  ["Not committed, 3 files", WarningCircleIcon, "warning", summary("s", LEFT)],
  [
    "Not committed",
    WarningCircleIcon,
    "warning",
    summary("s", { ...LEFT, ...NO_FILES, ...last({ outcome: "stopped" }) }),
  ],
  [
    "Failed, not committed, 3 files",
    WarningCircleIcon,
    "destructive",
    summary("s", { ...LEFT, ...last({ outcome: "failed" }) }),
  ],
  ["Keeping", CircleNotchIcon, "muted", summary("s"), busy("keep")],
  ["Discarding", CircleNotchIcon, "muted", summary("s"), busy("discard")],
  ["Resuming", CircleNotchIcon, "muted", kept, busy("resume")],
  ["Deleting", CircleNotchIcon, "muted", kept, busy("remove")],
  ["Copying", CircleNotchIcon, "muted", summary("s"), busy("fork")],
  [
    "Starting to edit",
    CircleNotchIcon,
    "muted",
    summary("s"),
    busy("startEditing"),
  ],
  ["Going back", CircleNotchIcon, "muted", summary("s"), busy("rewind")],
  ["Continuing", CircleNotchIcon, "muted", summary("s"), busy("continue")],
  [
    "Running in another window",
    AppWindowIcon,
    "muted",
    asking("s", { heldElsewhere: true }),
  ],
  ["Wants to run a command", HandPalmIcon, "warning", asking("s")],
  [
    "Wants to change a file",
    HandPalmIcon,
    "warning",
    asking("s", { waitingFor: "edit" }),
  ],
  [
    "Wants to go online",
    HandPalmIcon,
    "warning",
    asking("s", { waitingFor: "network" }),
  ],
  [
    "Wants to use a tool",
    HandPalmIcon,
    "warning",
    asking("s", { waitingFor: "mcp" }),
  ],
  [
    "Wants to ask another agent",
    HandPalmIcon,
    "warning",
    asking("s", { waitingFor: "agent" }),
  ],
  [
    "Wants to ask another agent",
    HandPalmIcon,
    "warning",
    asking("s"),
    {
      request: {
        type: "approval",
        action: "mcp",
        asks: { agent: "codex", task: "Look" },
      } as Request,
    },
  ],
  [
    "Waiting for you",
    HandPalmIcon,
    "warning",
    asking("s", { waitingFor: "other" }),
  ],
  [
    "Waiting for you",
    HandPalmIcon,
    "warning",
    asking("s", { waitingFor: "unknown" }),
  ],
  [
    "Waiting for you",
    HandPalmIcon,
    "warning",
    asking("s", { waitingFor: undefined }),
  ],
  [
    "Waiting for you",
    HandPalmIcon,
    "warning",
    asking("s", { waitingFor: "question", questions: 1 }),
  ],
  [
    "Wants to change a file",
    HandPalmIcon,
    "warning",
    asking("s", { waitingFor: "question", questions: 1 }),
    { request: { type: "approval", action: "edit" } as Request },
  ],
  [
    "Has a question",
    ChatCircleDotsIcon,
    "warning",
    asking("s", { approvals: 0, questions: 1 }),
  ],
  [
    "Has 2 questions",
    ChatCircleDotsIcon,
    "warning",
    summary("s", { questions: 2 }),
  ],
  ["Running tests", CircleNotchIcon, "primary", working("s")],
  [
    "Working",
    CircleNotchIcon,
    "primary",
    working("s", { activity: undefined }),
  ],
  [
    "Working",
    CircleNotchIcon,
    "primary",
    working("s", { phase: "waiting", activity: "" }),
  ],
  ["Starting", CircleNotchIcon, "primary", working("s", { phase: "starting" })],
  ["Stopping", CircleNotchIcon, "primary", working("s", { phase: "stopping" })],
  [
    "Saving the changes",
    CircleNotchIcon,
    "primary",
    working("s", { phase: "committing" }),
  ],
  ["Kept", CheckCircleIcon, "muted", kept],
  ["Keep stopped half way", WarningCircleIcon, "warning", cut("keep")],
  ["Discard stopped half way", WarningCircleIcon, "warning", cut("discard")],
  ["Resume stopped half way", WarningCircleIcon, "warning", cut("resume")],
  ["Folder only partly there", WarningCircleIcon, "warning", cut("halfGone")],
  ["Folder only partly there", WarningCircleIcon, "warning", cut("unknown")],
  ["Folder only partly there", WarningCircleIcon, "warning", cut(undefined)],
  [
    "Folder only partly there",
    WarningCircleIcon,
    "warning",
    { ...cut("keep"), heldElsewhere: true },
  ],
  ["Keeping", CircleNotchIcon, "muted", cut("keep"), busy("keep")],
  [
    "Resuming",
    CircleNotchIcon,
    "muted",
    { ...cut("resume"), phase: "committing" },
  ],
  [
    "Working on its folder",
    CircleNotchIcon,
    "muted",
    { ...cut("halfGone"), phase: "committing" },
  ],
  [
    "Working on its folder",
    CircleNotchIcon,
    "muted",
    { ...cut(undefined), phase: "stopping" },
  ],
  [
    "Kept, PR #42 merged",
    CheckCircleIcon,
    "muted",
    kept,
    audit("#42", "merged"),
  ],
  [
    "Kept, PR #42 a draft",
    CheckCircleIcon,
    "muted",
    kept,
    audit("#42", "draft"),
  ],
  ["Kept, MR !12 open", CheckCircleIcon, "muted", kept, audit("!12", "open")],
  [
    "Kept, local PR closed",
    CheckCircleIcon,
    "muted",
    kept,
    audit("local", "closed"),
  ],
  ["Stopped, 2 messages waiting", PauseCircleIcon, "muted", paused("stopped")],
  [
    "Stopped, 1 message waiting",
    PauseCircleIcon,
    "muted",
    paused("stopped", 1),
  ],
  [
    "Failed, 2 messages waiting",
    PauseCircleIcon,
    "destructive",
    paused("failed"),
  ],
  [
    "Couldn't commit its changes",
    PauseCircleIcon,
    "destructive",
    paused("notCommitted"),
  ],
  [
    "Went back, 2 messages waiting",
    PauseCircleIcon,
    "muted",
    paused("rewound"),
  ],
  ["Hit a usage limit", PauseCircleIcon, "warning", paused("limit")],
  ["2 messages waiting", PauseCircleIcon, "muted", paused("restart")],
  ["2 messages waiting", PauseCircleIcon, "muted", paused("unknown")],
  ["Imported", FileTextIcon, "muted", importedPlan("s", { last: undefined })],
  [
    "Nothing has run yet",
    CircleDashedIcon,
    "muted",
    summary("s", { last: undefined }),
  ],
  ["Plan ready", FileTextIcon, "foreground", importedPlan("s")],
  [
    "Report ready",
    FileTextIcon,
    "foreground",
    summary("s", last({ artifact: "report" })),
  ],
  ["3 files", CircleHalfIcon, "foreground", summary("s")],
  [
    "1 file",
    CircleHalfIcon,
    "foreground",
    summary("s", { changes: { files: 1, additions: 1, deletions: 0 } }),
  ],
  [
    "Answered",
    FileTextIcon,
    "foreground",
    summary("s", { ...NO_FILES, ...last({ access: "research" }) }),
  ],
  [
    "Answered",
    FileTextIcon,
    "foreground",
    summary("s", { ...NO_FILES, ...last({ access: "plan" }) }),
  ],
  ["No changes", CircleDashedIcon, "muted", summary("s", NO_FILES)],
  [
    "No changes",
    CircleDashedIcon,
    "muted",
    summary("s", { ...NO_FILES, ...last({ access: "unknown" }) }),
  ],
  [
    "Stopped after you said no",
    HandPalmIcon,
    "muted",
    summary("s", last({ outcome: "declined" })),
  ],
  [
    "Failed",
    WarningCircleIcon,
    "destructive",
    summary("s", last({ outcome: "failed" })),
  ],
  [
    "Stopped, edits kept",
    StopCircleIcon,
    "muted",
    summary("s", last({ outcome: "stopped" })),
  ],
  [
    "Stopped",
    StopCircleIcon,
    "muted",
    summary("s", { ...NO_FILES, ...last({ outcome: "stopped" }) }),
  ],
  [
    "Interrupted",
    WarningCircleIcon,
    "warning",
    summary("s", last({ outcome: "interrupted" })),
  ],
  [
    "Finished",
    CircleDashedIcon,
    "muted",
    summary("s", last({ outcome: "unknown" })),
  ],
];

describe("rowStatus", () => {
  it.each(CASES)("says %s", (note, icon, tone, session, context) => {
    const status = rowStatus(session, context);
    expect(status.note).toBe(note);
    expect(status.icon).toBe(icon);
    expect(status.tone.replace("text-", "").replace("-foreground", "")).toBe(
      tone,
    );
    expect(status.spin ?? false).toBe(icon === CircleNotchIcon);
  });

  it("speaks the app's language", () => {
    for (const [note] of CASES) {
      expect(note).not.toMatch(/thread|sandbox|token|prompt/i);
      if (/commit/i.test(note))
        expect(note).toMatch(/^Couldn't commit its changes$|not committed/i);
    }
  });
});

describe("the row's clock", () => {
  it.each([
    [NOW + HOUR, "now"],
    [NOW - 59_999, "now"],
    [NOW - MINUTE, "1m"],
    [NOW - HOUR + 1, "59m"],
    [NOW - HOUR, "1h"],
    [NOW - DAY + 1, "23h"],
    [Number.NaN, ""],
    [1e20, ""],
  ])("shows %d as %s", (ms, text) => {
    expect(shortAgo(ms, NOW)).toBe(text);
  });

  it("goes from a weekday to a date, and names another year", () => {
    const format = (ms: number, options: Intl.DateTimeFormatOptions) =>
      new Date(ms).toLocaleDateString(undefined, options);
    expect(shortAgo(NOW - DAY, NOW)).toBe(
      format(NOW - DAY, { weekday: "short" }),
    );
    expect(shortAgo(NOW - 6 * DAY + 1, NOW)).toBe(
      format(NOW - 6 * DAY + 1, { weekday: "short" }),
    );
    expect(shortAgo(NOW - 6 * DAY, NOW)).toBe(
      format(NOW - 6 * DAY, { day: "numeric", month: "short" }),
    );
    expect(shortAgo(NOW - 200 * DAY, NOW)).toContain("2025");
  });

  it("says how long a snooze lasts", () => {
    const at17 = NOW + 2 * HOUR;
    expect(snoozedUntilText(at17, NOW)).toBe(
      `until ${new Date(at17).toLocaleTimeString(undefined, { timeStyle: "short" })}`,
    );
    expect(snoozedUntilText(NOW + 18 * HOUR, NOW)).toMatch(/^until \D+$/);
    // On a Monday afternoon, until next Monday morning.
    const monday = new Date(2026, 2, 16, 15).getTime();
    const next = new Date(2026, 2, 23, 9).getTime();
    expect(snoozedUntilText(next, monday)).toBe(
      `until ${new Date(next).toLocaleDateString(undefined, { day: "numeric", month: "short" })}`,
    );
    for (const over of [undefined, 0, NOW, NOW - 1])
      expect(snoozedUntilText(over, NOW)).toBe("");
  });

  it("counts from the work, the last turn or the creation", () => {
    expect(rowTime(working("s"))).toBe(NOW - 2 * MINUTE);
    // Never the previous turn's end: it would read as the running time.
    expect(rowTime(working("s", { since: undefined }))).toBeUndefined();
    expect(rowTime(summary("s", { questions: 1, since: NOW - MINUTE }))).toBe(
      NOW - MINUTE,
    );
    expect(rowTime(summary("s"))).toBe(NOW - 5 * MINUTE);
    expect(rowTime(summary("s", { last: undefined }))).toBe(NOW - HOUR);
    expect(rowTime(importedPlan("s"))).toBeUndefined();
    // An agent it asked waits: its own request still comes first.
    const since = NOW - 3 * MINUTE;
    expect(rowTime(summary("s"), since)).toBe(since);
    expect(rowTime(working("s"), since)).toBe(since);
    expect(rowTime(asking("s"), since)).toBe(NOW);
  });
});

describe("other words", () => {
  it("names a session without a title", () => {
    expect(sessionLabel({ title: "  " })).toBe("Untitled session");
    expect(sessionLabel({ title: " Fix it " })).toBe("Fix it");
  });

  it("counts who needs you", () => {
    expect(needsYouLabel(2)).toBe("Agent, 2 sessions need you");
    expect(needsYouLabel(1)).toBe("Agent, 1 session needs you");
    expect(needsYouLabel(0)).toBe("Agent");
  });

  it("only threatens the work when there may be some", () => {
    expect(discardPrompt("worktree", true).body).toMatch(/agent's work/);
    expect(discardPrompt("worktree", false).body).toMatch(/no changes to lose/);
    expect(discardPrompt("unknown", false).body).toMatch(/agent's work/);
    expect(discardPrompt("checkout", true).body).toMatch(/stay in your files/);
    expect(discardPrompt("none", true).body).toMatch(/aren't touched/);
  });

  it("says what else goes, before that it can't be undone", () => {
    const beside = (sideChats: number, asked = 0) => ({ sideChats, asked });
    expect(discardPrompt("none", false, beside(1)).body).toBe(
      "Deletes the session and its conversation. Your files aren't touched. Its side chat goes too. This can't be undone.",
    );
    expect(discardPrompt("worktree", true, beside(3)).body).toBe(
      "Deletes the worktree and its branch, throwing away the agent's work. Its 3 side chats go too. This can't be undone.",
    );
    expect(removePrompt(beside(0)).body).toBe(
      "Removes the session and its conversation. Its branch stays. This can't be undone.",
    );
    expect(removePrompt(beside(2)).body).toContain("Its 2 side chats go too.");
    expect(besideGoes(beside(1), "Their")).toBe("Their side chat goes too.");
    expect(besideGoes(beside(0, 2), "Their")).toBe(
      "What they asked other agents goes too.",
    );
    expect(removePrompt(beside(0, 1)).body).toContain(
      "What it asked other agents goes too.",
    );
    expect(discardPrompt("none", false, beside(2, 1)).body).toContain(
      "Its side chats and what it asked other agents go too.",
    );
  });

  it("says which repositories go too, and when that isn't known", () => {
    const [one, two] = ["C:/a", "C:/b"];
    const beside = { sideChats: 0, asked: 0 };
    const body = (folders: string[], isUnsure = false) =>
      removePrompt(beside, { folders, isUnsure }).body;
    const START = "Removes the session and its conversation. Its branch stays.";
    const END = "This can't be undone.";
    const UNSURE =
      "GitDesktop couldn't check whether the agent left a repository of its own in this session's folder.";
    expect(body([])).toBe(`${START} ${END}`);
    expect(body([one])).toBe(
      `${START} The repository the agent made in its folder, set aside at C:/a, goes too. ${END}`,
    );
    expect(body([one, two])).toBe(
      `${START} The repositories the agent made in its folder, set aside at C:/a and C:/b, go too. ${END}`,
    );
    expect(body([], true)).toBe(`${START} ${UNSURE} ${END}`);
    expect(
      discardPrompt("worktree", false, beside, { folders: [], isUnsure: true })
        .body,
    ).toContain(UNSURE);
    expect(
      setAsideGoes({ folders: [one, two], isUnsure: false }, "Their"),
    ).toBe(
      "The repositories the agents made in their folders, set aside at C:/a and C:/b, go too.",
    );
  });

  it("names what git ignores before a Discard, never beside that nothing is lost", () => {
    const beside = { sideChats: 0, asked: 0 };
    const aside = { folders: [], isUnsure: false };
    const body = (
      names: string[],
      { hasWork = false, isUnsure = false } = {},
    ) =>
      discardPrompt("worktree", hasWork, beside, aside, {
        names,
        more: 0,
        isUnsure,
      }).body;
    const START = "Deletes the session, its worktree and its conversation.";
    const END = "This can't be undone.";
    expect(body([])).toBe(`${START} It has no changes to lose. ${END}`);
    expect(body([".env"])).toBe(
      `${START} Git ignores .env, which goes too. ${END}`,
    );
    expect(body([".env", "drafts/"], { hasWork: true })).toBe(
      `Deletes the worktree and its branch, throwing away the agent's work. Git ignores .env and drafts/, which go too. ${END}`,
    );
    expect(body([], { isUnsure: true })).toBe(
      `${START} GitDesktop couldn't check this session's folder for files Git ignores. ${END}`,
    );
  });

  it("names three at most of what a Keep deletes", () => {
    const goes = (names: string[], more = 0) =>
      keepLoss({ names, more, isUnsure: false });
    const END = "with this session's folder. This can't be undone.";
    expect(goes([])).toBe("");
    expect(goes(["draft.local"])).toBe(
      `Git ignores draft.local, so no commit has it, and it goes ${END}`,
    );
    expect(goes(["drafts/"])).toBe(
      `Git ignores drafts/, so no commit has it, and it goes ${END}`,
    );
    expect(goes([".env.local", "uploads/"])).toBe(
      `Git ignores .env.local and uploads/, so no commit has them, and they go ${END}`,
    );
    expect(goes(["a", "b", "c", "d", "e"], 7)).toContain(
      "Git ignores a, b, c and 9 more, so",
    );
    expect(keepLoss({ names: ["a"], more: 0, isUnsure: false }, true)).toBe(
      `Files that Git ignores changed after you were asked, so nothing was deleted yet. Git ignores a, so no commit has it, and it goes ${END}`,
    );
  });

  it("speaks of a folder it couldn't look through", () => {
    expect(keepLoss({ names: [], more: 0, isUnsure: true })).toBe(
      "GitDesktop couldn't check this session's folder for files Git ignores. They are in no commit, so any in there go with the folder. This can't be undone.",
    );
  });

  it("says what goes with the others on the task, and what stays", () => {
    const text = ({
      count = 2,
      names = [] as string[],
      isUnsure = false,
      named = [] as string[],
      sideChats = 0,
      folders = [] as string[],
      isNews = false,
      isAsideUnsure = false,
    } = {}) =>
      othersGo({
        count,
        named,
        beside: { sideChats, asked: 0 },
        aside: { folders, isUnsure: isAsideUnsure },
        ignored: { names, more: 0, isUnsure },
        isNews,
      });
    const START =
      "Deletes their worktrees, branches and conversations, throwing away their work.";
    const END = "A session that still works stays. This can't be undone.";
    const NAMED =
      "This also deletes files Git ignores, which are in no commit: .env and a.";
    const UNSURE =
      "GitDesktop couldn't check all of the folders for files Git ignores. They are in no commit, so any in there go too.";
    expect(text()).toBe(`${START} ${END}`);
    expect(text({ count: 1 })).toBe(
      `Deletes its worktree, branch and conversation, throwing away its work. ${END}`,
    );
    expect(text({ names: [".env", "a"] })).toBe(`${START} ${NAMED} ${END}`);
    expect(text({ isUnsure: true })).toBe(`${START} ${UNSURE} ${END}`);
    expect(text({ names: [".env", "a"], isUnsure: true })).toBe(
      `${START} ${NAMED} ${UNSURE} ${END}`,
    );
    expect(text({ sideChats: 2, folders: ["C:/x"], isNews: true })).toBe(
      `Files that Git ignores changed after you were asked, so nothing was deleted yet. ${START} Their 2 side chats go too. The repository one of the agents made in its folder, set aside at C:/x, goes too. ${END}`,
    );
    const ONE =
      "Deletes its worktree, branch and conversation, throwing away its work.";
    expect(text({ count: 1, isUnsure: true })).toBe(
      `${ONE} GitDesktop couldn't check all of its folder for files Git ignores. They are in no commit, so any in there go too. ${END}`,
    );
    expect(text({ count: 1, folders: ["C:/x"] })).toBe(
      `${ONE} The repository the other session's agent made in its folder, set aside at C:/x, goes too. ${END}`,
    );
    expect(text({ count: 1, folders: ["C:/x", "C:/y"] })).toBe(
      `${ONE} The repositories the other session's agent made in its folder, set aside at C:/x and C:/y, go too. ${END}`,
    );
    expect(text({ count: 1, isAsideUnsure: true })).toBe(
      `${ONE} GitDesktop couldn't check whether the other session's agent left a repository of its own in its folder. ${END}`,
    );
  });

  it.each<[string, number, string[], string]>([
    [
      "one without a name",
      1,
      [],
      "Deletes its worktree, branch and conversation, throwing away its work. Its",
    ],
    [
      "one with a name",
      1,
      ["fix/c"],
      "Deletes its worktree and conversation. Its branch fix/c stays, with everything that is committed. Its",
    ],
    [
      "several without one",
      2,
      [],
      "Deletes their worktrees, branches and conversations, throwing away their work. Their",
    ],
    [
      "several, all with one",
      2,
      ["fix/b", "fix/c"],
      "Deletes their worktrees and conversations. Their branches stay, with everything that is committed. Their",
    ],
    [
      "several, some with one",
      3,
      ["fix/c"],
      "Deletes their worktrees and conversations, and each branch you haven't named, with the work on it. A branch you named stays, with everything that is committed. Their",
    ],
  ])("says which of the others' branches stay: %s", (_, count, named, text) => {
    expect(
      othersGo({
        count,
        named,
        beside: { sideChats: 1, asked: 0 },
        aside: { folders: [], isUnsure: false },
        ignored: { names: [], more: 0, isUnsure: false },
        isNews: false,
      }),
    ).toBe(
      `${text} side chat goes too. A session that still works stays. This can't be undone.`,
    );
  });

  it("says what a Keep that wasn't one did to the branch", () => {
    expect(notKeptBut({ joined: false })).toBe("");
    expect(notKeptBut({ named: "x", joined: false })).toBe(
      "The session wasn't kept, but its branch is named x now.",
    );
    expect(notKeptBut({ joined: true })).toBe(
      "The session wasn't kept, but its commits are one now.",
    );
    expect(notKeptBut({ named: "x", joined: true })).toBe(
      "The session wasn't kept, but its branch is named x and its commits are one now.",
    );
  });

  it("says what a discard left behind, in one note", () => {
    const FOLDER =
      "The folder at C:/w/a isn't this session's worktree any more, so it stays.";
    const note = (
      branchCleanup: "deleted" | "sparedUnreadable",
      folderStayed: string | null,
    ) =>
      discardNote(
        { branchCleanup, folderStayed, branchStayed: null },
        "gd/session/a",
      );
    expect(note("deleted", null)).toBe("");
    expect(note("deleted", "C:/w/a")).toBe(`Session discarded. ${FOLDER}`);
    expect(note("sparedUnreadable", "C:/w/a")).toBe(
      `Session discarded. Its branch gd/session/a was kept. ${FOLDER}`,
    );
  });

  it("puts a step's verb in the form its status needs", () => {
    expect(toolWords("run", "running").verb).toBe("Running");
    expect(toolWords("run", "failed").verb).toBe("Ran");
    expect(toolWords("run", "declined").verb).toBe("Run");
    expect(toolWords("edit", "failed").verb).toBe("Edit");
    expect(toolWords("write", "failed").verb).toBe("Write");
    expect(toolWords("write", "stopped").verb).toBe("Wrote");
    expect(toolWords("unknown", "unknown").verb).toBe("Used");
  });

  it("sums a turn up", () => {
    const commit = { type: "commit", hash: "a" } as const;
    const edit = { access: "edit", outcome: "done" } as const;
    expect(turnFooter({ ...edit, checkpoint: { ...commit, files: 3 } })).toBe(
      "Committed 3 files",
    );
    expect(turnFooter({ ...edit, checkpoint: commit })).toBe(
      "Committed its changes",
    );
    expect(
      turnFooter({
        access: "edit",
        outcome: "stopped",
        checkpoint: { type: "snapshot", hash: "a", files: 1 },
      }),
    ).toBe("Stopped · Changed 1 file");
    const none = { type: "none", reason: "noChanges" } as const;
    expect(turnFooter({ ...edit, checkpoint: none })).toBe("No files changed");
    expect(turnFooter({ ...edit, access: "plan", checkpoint: none })).toBe(
      "Done",
    );
    expect(turnFooter({ access: "edit" })).toBe("");
  });

  it("warns of a step Codex's reviewer kept from running, and of no other", () => {
    const codes = [
      "reviewing",
      "reviewAllowed",
      "reviewRefused",
      "reviewUndecided",
      "reviewWarning",
    ];
    expect(codes.filter(isWarning)).toEqual([
      "reviewRefused",
      "reviewUndecided",
    ]);
    const items = codes.flatMap((code) =>
      ["a", "b"].map((id) => ({
        type: "note" as const,
        id: `${code}-${id}`,
        code,
        text: "Long.",
      })),
    );
    expect(turnSaid({ access: "edit", outcome: "done", items })).toBe(
      "Done. Codex's reviewer refused a step. Codex's reviewer didn't decide about a step.",
    );
  });

  it("warns of files that stayed behind, and not of files that wait", () => {
    const codes = ["filesWait", "filesStay", "fileGone"];
    expect(codes.filter(isWarning)).toEqual(["filesStay", "fileGone"]);
    const items = codes.map((code) => ({
      type: "note" as const,
      id: code,
      code,
      text: "Long.",
    }));
    expect(turnSaid({ access: "edit", outcome: "done", items })).toBe(
      "Done. An attached file didn't go along. Attach the files again if the next message needs them.",
    );
  });

  it("promises nothing about files or branches where nothing is asked", () => {
    for (const workspace of ["worktree", "checkout", "none"] as const)
      expect(choicesHelp("edit", workspace, "full")).toBe(
        "It can reach everything on this computer and never asks.",
      );
  });

  it("says what the picks mean, in the approved words", () => {
    expect(choicesHelp("edit", "worktree", "editFreely")).toBe(
      "Edit works on its own branch, so your files stay as they are. Edits files in its folder freely. Asks before commands and anything beyond.",
    );
  });
});
