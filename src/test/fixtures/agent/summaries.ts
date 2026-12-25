import type { SessionSummary, Workspace } from "@/features/agent/contract";

/** A fixed "now" for tests that pass their own clock: 2026-03-11, a Wednesday, 15:00. */
export const NOW = new Date(2026, 2, 11, 15).getTime();
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const REPO = "C:/repos/shop";
export const OTHER_REPO = "C:/repos/docs";
export const THIRD_REPO = "D:/work/api";

export function worktree(id: string): Workspace {
  return {
    mode: "worktree",
    path: `C:/worktrees/${id}`,
    branch: `gd/session/${id}`,
    base: "aaa111",
  };
}

export const NO_WORKSPACE: Workspace = {
  mode: "none",
  path: "",
  branch: "",
  base: "",
};

/** A worktree session whose last turn finished five minutes ago with three files. */
export function summary(
  id: string,
  change: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    repoPath: REPO,
    createdAt: NOW - HOUR,
    title: `Session ${id}`,
    agent: "claude",
    model: "",
    access: "edit",
    workspace: worktree(id),
    isolation: "host",
    links: [],
    kept: false,
    pinned: false,
    imported: false,
    phase: "idle",
    background: false,
    approvals: 0,
    questions: 0,
    queued: 0,
    last: { outcome: "done", endedAt: NOW - 5 * MINUTE, access: "edit" },
    changes: { files: 3, additions: 214, deletions: 96 },
    unread: false,
    heldElsewhere: false,
    ...change,
  };
}

export const working = (id: string, change: Partial<SessionSummary> = {}) =>
  summary(id, {
    phase: "running",
    since: NOW - 2 * MINUTE,
    activity: "Running tests",
    ...change,
  });

export const asking = (id: string, change: Partial<SessionSummary> = {}) =>
  working(id, {
    phase: "waiting",
    approvals: 1,
    waitingFor: "command",
    since: NOW,
    ...change,
  });

/** An old plan brought over by the import: one turn, and no time anywhere. */
export const importedPlan = (
  id: string,
  change: Partial<SessionSummary> = {},
) =>
  summary(id, {
    imported: true,
    access: "plan",
    workspace: NO_WORKSPACE,
    last: { outcome: "done", access: "plan", artifact: "plan" },
    changes: undefined,
    ...change,
  });

const ODD_ONES: SessionSummary[] = [
  summary("letter-case", { repoPath: REPO.toUpperCase() }),
  summary("same-title-1", { title: "Tidy the date utils" }),
  summary("same-title-2", { title: "Tidy the date utils" }),
  summary("no-title", { title: "" }),
  summary("long-title", { title: "Round every total once ".repeat(13) }),
  summary("rtl-title", {
    title: String.fromCharCode(1514, 1511, 1503, 32, 1488, 1514),
  }),
  importedPlan("imported"),
  asking("both-asks", { questions: 1 }),
  summary("arm-1", { groupId: "g1" }),
  summary("arm-2", { groupId: "g1", agent: "codex" }),
  working("arm-3", { groupId: "g1", agent: "opencode" }),
  summary("side", {
    access: "plan",
    workspace: NO_WORKSPACE,
    links: [{ type: "sideOf", sessionId: "arm-1" }],
  }),
  summary("held-idle", { heldElsewhere: true }),
  working("held-running", { heldElsewhere: true }),
  summary("snoozed-past", { snoozedUntil: NOW - HOUR }),
  summary("snoozed-until-asked", { snoozedUntil: 0 }),
  summary("snoozed-timed", { snoozedUntil: NOW + 2 * HOUR }),
  summary("newer-build", {
    agent: "unknown",
    access: "unknown",
    isolation: "unknown",
    queued: 1,
    paused: "unknown",
    workspace: { ...worktree("newer-build"), mode: "unknown" },
    last: { outcome: "unknown", access: "unknown" },
  }),
];

/** 200 sessions over three repositories, every odd one first. */
export function manySummaries(): SessionSummary[] {
  const repos = [REPO, OTHER_REPO, THIRD_REPO];
  const filler = Array.from({ length: 200 - ODD_ONES.length }, (_, index) =>
    summary(`many-${index}`, {
      repoPath: repos[index % repos.length],
      createdAt: NOW - index * HOUR,
      last: {
        outcome: index % 5 === 0 ? "stopped" : "done",
        endedAt: NOW - index * HOUR + MINUTE,
        access: "edit",
      },
    }),
  );
  return [...ODD_ONES, ...filler];
}
