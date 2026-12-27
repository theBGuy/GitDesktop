import "./fixtures/agent/composer-mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { say } from "@/features/agent/composer/pending";
import { ScheduleList } from "@/features/agent/composer/ScheduleList";
import {
  firstRun,
  firstWhen,
  scheduleHold,
  whenOf,
} from "@/features/agent/composer/start-choices";
import type {
  LastRun,
  NewSchedule,
  Permission,
  Schedule,
  When,
} from "@/features/agent/contract";
import { AGENTS_ID } from "@/features/agent/contract";
import { AgentSidebar } from "@/features/agent/list/AgentSidebar";
import { ScheduleLine } from "@/features/agent/list/ScheduleLine";
import {
  type DraftPatch,
  type PickedWhen,
  useAgentStore,
} from "@/features/agent/store";
import { openNewSession } from "@/features/agent/store/entry";
import { relocateRepo } from "@/features/agent/store/index";
import {
  showSchedules,
  useListRequest,
} from "@/features/agent/store/schedules";
import {
  overdueSince,
  scheduleCount,
  scheduleMeta,
  scheduleResults,
} from "@/features/agent/words/schedule";
import {
  momentText,
  timeOfDay,
  weekdayName,
} from "@/features/agent/words/time";
import { readAgentCommands } from "@/lib/git/api";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import type { SettingsDoubt } from "@/lib/settings/trust";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { composerClient } from "./fixtures/agent/composer-client";
import {
  answer,
  box,
  button,
  draftOf,
  drawComposer,
  flush,
  NEW,
  noButton,
  notice,
  pickIn,
  press,
  refuse,
  resetComposer,
  sent,
  setDraft,
  show,
  showNew,
  unsent,
} from "./fixtures/agent/composer-harness";
import { able, ISSUE, session } from "./fixtures/agent/composer-sessions";
import { emit, fake, settle } from "./fixtures/agent/store-harness";
import {
  DAY,
  HOUR,
  MINUTE,
  NOW,
  OTHER_REPO,
  REPO,
  summary,
  THIRD_REPO,
} from "./fixtures/agent/summaries";
import { DOUBTS, settingsIn } from "./fixtures/settings-doubt";
import { unmockedCommands } from "./setup";

vi.setConfig({ testTimeout: 30_000 });

vi.mock("@/lib/settings/api", async (original) => {
  const real = await original<typeof import("@/lib/settings/api")>();
  return { ...real, loadSettings: vi.fn(real.loadSettings) };
});
vi.mock("@/lib/pulls/audit", () => ({ usePrAuditByBranch: () => new Map() }));
vi.mock("@/features/pulls/useReconcileLocalPrs", () => ({
  useReconcileLocalPrs: () => undefined,
}));

const HOME_ZONE = new Intl.DateTimeFormat().resolvedOptions().timeZone;
/** What `ask` answers on a computer in another time zone, which a page can come to while
 *  it is open. */
function inZone<T>(name: string, ask: () => T): T {
  process.env.TZ = name;
  try {
    return ask();
  } finally {
    // Node keeps the last zone when the variable only goes.
    process.env.TZ = HOME_ZONE;
  }
}

/** `NOW` is a Wednesday at 15:00. */
const NINE = (day: number) => new Date(2026, 2, day, 9).getTime();
const [WED, THU] = [NINE(11), NINE(12)];
const said = (at: number) => momentText(at, NOW);

const input = (text: string, change = {}): Schedule["input"] => ({
  repoPath: REPO,
  prompt: { text, attachments: [], comments: [], context: [] },
  access: "plan",
  permission: "editFreely",
  agent: "claude",
  model: "",
  effort: "",
  isolation: "host",
  workspace: { mode: "none" },
  mcpServers: null,
  links: [],
  ...change,
});

/** Every weekday at nine; the later in the alphabet, the older. */
function schedule(id: string, change: Partial<Schedule> = {}): Schedule {
  return {
    id,
    createdAt: NOW - (id.charCodeAt(0) - 96) * MINUTE,
    input: input(`Task ${id}`),
    when: { type: "weekly", days: [1, 2, 3, 4, 5], minute: 540 },
    nextAt: THU,
    failures: 0,
    ...change,
  };
}
const ran = (result: LastRun["result"], why?: string): Partial<Schedule> => ({
  last: { due: WED, result, why },
});

const list = (schedules: Schedule[], unreadable = false) =>
  act(async () => {
    emit({ kind: "schedules", schedules, unreadable });
    await settle();
  });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  useConfirm.setState({ request: null });
  await resetComposer();
  // Back to the real one.
  vi.mocked(loadSettings).mockReset();
  await list([]);
  vi.mocked(toast.info).mockClear();
  vi.mocked(toast.error).mockClear();
});
afterEach(async () => {
  vi.useRealTimers();
  // A write that never ends would hold the next test's.
  await act(async () => {
    for (const { resolve } of fake.calls) await resolve();
    await flush();
  });
});
afterAll(() => expect(unmockedCommands).toEqual([]));

/** A command of the repository, whose text the page writes out. */
const REVIEW = {
  name: "review",
  description: "Look closely",
  prompt: "Review $ARGUMENTS with care.",
  kind: "command",
  scope: "project",
};

const start = () => draftOf(NEW)?.start;
const pickWhen = (user: UserEvent, name: string) =>
  pickIn(user, /^When: /, name);
const fill = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const why = () => {
  const held = button("Schedule");
  expect(held).toHaveAttribute("aria-disabled", "true");
  return screen.getByText((_, node) =>
    (held.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .includes(node?.id ?? "-"),
  ).textContent;
};
const made = () => sent("createSchedule").at(-1)?.[0] as NewSchedule;
/** The line above the schedules. */
const ABOVE: Record<SettingsDoubt, string> = {
  unchecked: "Schedules are paused until you've checked your settings.",
  unreadable: "Schedules are paused until GitDesktop can read settings.json.",
};

describe("the words", () => {
  const nine = timeOfDay(540);
  it.each<[When, string]>([
    [{ type: "once", at: THU }, `Once, ${said(THU)}`],
    [{ type: "weekly", days: [1, 2, 3, 4, 5, 6, 7], minute: 540 }, "Every day"],
    [{ type: "weekly", days: [1, 2, 3, 4, 5], minute: 540 }, "Every weekday"],
    [
      { type: "weekly", days: [1, 5], minute: 540 },
      `Every ${weekdayName(1)}, ${weekdayName(5)}`,
    ],
  ])("name %j", (when, words) => {
    const isOnce = when.type === "once";
    expect(scheduleMeta(schedule("a", { when }), NOW, false)).toBe(
      isOnce
        ? `${words} · Claude · Plan`
        : `${words} at ${nine} · Claude · Plan · next ${said(THU)}`,
    );
  });

  it.each([
    [NOW + 1, true],
    [NOW, false],
    [NOW - MINUTE, false],
  ])("name a next time only while it is to come: %i", (nextAt, isNamed) =>
    expect(
      scheduleMeta(schedule("a", { nextAt }), NOW, false).includes("next"),
    ).toBe(isNamed),
  );

  it("start the week on a Monday", () => {
    const monday = new Date(2026, 2, 9);
    const name = new Intl.DateTimeFormat(undefined, { weekday: "long" });
    expect(weekdayName(1)).toBe(name.format(monday));
  });

  it("follow a change of the time zone", () => {
    const at = Date.UTC(2026, 2, 12, 13);
    const told = () =>
      [new Date(at).getHours(), momentText(at, at), timeOfDay(540)] as const;
    const [hour, moment, nine] = inZone("America/New_York", told);
    const [later, moved, stillNine] = inZone("Asia/Tokyo", told);
    expect([hour, later]).toEqual([9, 22]);
    expect(moment).toContain(nine);
    expect(moved).not.toContain(nine);
    expect(stillNine).toBe(nine);
    const name = new Intl.DateTimeFormat(undefined, { weekday: "long" });
    for (const zone of ["America/New_York", "Asia/Tokyo"])
      expect(inZone(zone, () => weekdayName(1))).toBe(
        name.format(new Date(2001, 0, 1, 12)),
      );
  });

  it("name “Never asks” where a run edits", () => {
    const meta = (access: "edit" | "plan", permission: Permission) =>
      scheduleMeta(
        schedule("a", { input: input("A", { access, permission }) }),
        NOW,
        false,
      );
    expect(meta("edit", "full")).toContain("Claude · Edit · Never asks · next");
    expect(meta("edit", "auto")).toContain("Claude · Edit · next");
    expect(meta("plan", "full")).toContain("Claude · Plan · next");
  });

  it("give the date of a day that could be another week's", () => {
    const day = new Intl.DateTimeFormat(undefined, { weekday: "short" });
    expect(said(THU)).toContain(day.format(THU));
    expect(said(NINE(18))).not.toContain(day.format(NINE(18)));
    expect(said(NINE(18))).toContain("18");
  });

  it.each<[Partial<Schedule>, string[]]>([
    [{}, []],
    [ran("started"), []],
    [ran("starting"), ["Starting"]],
    [
      ran("missed"),
      [
        `Missed ${said(WED)}. It couldn't start within an hour, for example because GitDesktop was closed, the computer was asleep or all schedules were paused.`,
      ],
    ],
    [
      ran("busy"),
      [`Skipped ${said(WED)}, its last run was still going or waiting for you`],
    ],
    [
      ran("waiting"),
      [`Skipped ${said(WED)}, 5 of its runs still wait for you`],
    ],
    [ran("failed", "a\nb"), [`Couldn't start ${said(WED)}: a\nb`]],
    [ran("failed"), [`Couldn't start ${said(WED)}.`]],
    [ran("unknown"), []],
    [{ paused: "user", nextAt: undefined }, ["Paused"]],
    [
      { ...ran("failed", "No."), paused: "failed", nextAt: undefined },
      [
        "Paused after three failed runs in a row",
        `Couldn't start ${said(WED)}: No.`,
      ],
    ],
  ])("say what became of %j", (change, words) =>
    expect(scheduleResults(schedule("a", change), NOW, null)).toEqual(words),
  );

  it("count the paused ones, and name only a time to come", () => {
    const paused = schedule("a", { paused: "user", nextAt: undefined });
    expect(scheduleCount([paused], NOW, null)).toBe("1 scheduled");
    expect(scheduleCount([paused, schedule("b")], NOW, null)).toBe(
      `2 scheduled, next ${said(THU)}`,
    );
    const due = schedule("c", { nextAt: NOW - MINUTE });
    expect(scheduleCount([due], NOW, null)).toBe("1 scheduled");
  });

  it.each<[Partial<Schedule>, boolean]>([
    [{ nextAt: NOW - HOUR }, false],
    [{ nextAt: NOW - HOUR - 1 }, true],
    [{ nextAt: NOW - 2 * HOUR, paused: "user" }, false],
    [{ nextAt: NOW - 2 * HOUR, ...ran("starting") }, false],
    [{ nextAt: undefined }, false],
  ])("know an overdue time: %j", (change, isOverdue) =>
    expect(overdueSince(schedule("a", change), NOW) !== undefined).toBe(
      isOverdue,
    ),
  );
});

describe("what the fields mean", () => {
  const once = { every: "once", date: "2026-03-12", time: "09:00", day: 1 };
  const picked = (change: Partial<PickedWhen>) =>
    whenOf({ ...(once as PickedWhen), ...change });

  it("is a moment, or days and a minute", () => {
    expect(picked({})).toEqual({ type: "once", at: THU });
    expect(picked({ every: "day" })).toEqual({
      type: "weekly",
      days: [1, 2, 3, 4, 5, 6, 7],
      minute: 540,
    });
    expect(picked({ every: "week", day: 7, time: "00:05" })).toEqual({
      type: "weekly",
      days: [7],
      minute: 5,
    });
  });

  it("is nothing while a field is empty", () => {
    expect(picked({ date: "" })).toBeNull();
    expect(picked({ time: "" })).toBeNull();
    expect(picked({ every: "weekday", time: "" })).toBeNull();
    expect(picked({ every: "weekday", date: "" })).not.toBeNull();
  });

  it("begins at tomorrow, nine o'clock", () => {
    expect(whenOf({ ...firstWhen(NOW), every: "once" })).toEqual({
      type: "once",
      at: THU,
    });
  });

  it("finds tomorrow in the calendar, over a change of the clocks", () => {
    const after = (...of: [number, number, number, number, number]) =>
      inZone(
        "America/New_York",
        () => firstWhen(new Date(...of).getTime()).date,
      );
    // A day of 25 hours, the eve of one of 23, and the end of a year.
    expect(after(2026, 10, 1, 0, 30)).toBe("2026-11-02");
    expect(after(2026, 2, 7, 23, 30)).toBe("2026-03-08");
    expect(after(2026, 11, 31, 12, 0)).toBe("2027-01-01");
  });

  it.each<[number[], number, number]>([
    [[1, 2, 3, 4, 5], 540, THU],
    [[3], 540, NINE(18)],
    [[3], 15 * 60, NOW + 7 * DAY],
    [[3], 15 * 60 + 1, NOW + MINUTE],
    [[7], 540, NINE(15)],
  ])("runs days %j at minute %i first at", (days, minute, at) =>
    expect(firstRun({ type: "weekly", days, minute }, NOW)).toBe(at),
  );
});

describe("the form", () => {
  it("makes a schedule in place of a session", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Look for flaky tests");
    await pickWhen(user, "Every weekday");
    expect(noButton("Start")).toBe(true);
    await press(user, "Schedule");
    expect(made()).toEqual({
      when: { type: "weekly", days: [1, 2, 3, 4, 5], minute: 540 },
      input: {
        ...input("Look for flaky tests"),
        access: "edit",
        researchStyle: undefined,
        workspace: { mode: "worktree", from: "main" },
        mcpServers: [AGENTS_ID, "github", "browser"],
      },
    });
    // Until the engine has it, it stays as it is and nothing is sent twice.
    expect(box()).toHaveValue("Look for flaky tests");
    expect(box()).toHaveAttribute("readonly");
    expect(why()).toBe("The schedule is being saved.");
    await press(user, "Schedule");
    expect(sent("createSchedule")).toHaveLength(1);

    await answer("createSchedule", "s1");
    expect(box()).toHaveValue("");
    expect(box()).not.toHaveAttribute("readonly");
    expect(start()?.when).toBeUndefined();
    expect(button("When: Now")).toBeVisible();
    expect(button("Start")).toBeVisible();
    expect(notice()).toContain(`Scheduled. It starts ${said(THU)}.`);
    expect(sent("createSession")).toEqual([]);
    expect(useAgentStore.getState().activeId).toBeNull();
    await user.type(box(), "x");
    expect(notice()).not.toContain("Scheduled.");
  });

  describe("the line that says when it starts", () => {
    const LINE = /^Scheduled[.] It starts /;
    const make = async () => {
      const drawn = await drawComposer();
      setDraft(NEW, { text: "Task a" });
      await pickWhen(drawn.user, "Every day");
      await press(drawn.user, "Schedule");
      await answer("createSchedule", "a");
      await list([schedule("a"), schedule("b")]);
      expect(notice()).toMatch(LINE);
      return drawn;
    };

    it("goes with its schedule, not with another", async () => {
      await make();
      await list([schedule("a")]);
      expect(notice()).toMatch(LINE);
      await list([schedule("b")]);
      expect(notice()).not.toMatch(LINE);
    });

    it.each<[string, Partial<Schedule>]>([
      ["it is paused", { paused: "user", nextAt: undefined }],
      ["its time changes", { nextAt: THU + HOUR }],
    ])("goes when %s, not when another's does", async (_, change) => {
      await make();
      await list([schedule("a"), schedule("b", change)]);
      expect(notice()).toMatch(LINE);
      await list([schedule("a", change), schedule("b", change)]);
      expect(notice()).not.toMatch(LINE);
    });

    it("goes with the next form", async () => {
      await make();
      await show(session("s"));
      await showNew();
      expect(notice()).not.toMatch(LINE);
    });

    it("goes when the form that shows is opened anew", async () => {
      await make();
      await act(async () => openNewSession(REPO));
      expect(notice()).not.toMatch(LINE);
    });

    it("goes once the user types, and takes no other line along", async () => {
      const { user } = await make();
      await user.type(box(), "N");
      expect(notice()).not.toMatch(LINE);
      act(() => say(NEW, "Something else."));
      await list([]);
      expect(notice()).toBe("Something else.");
    });
  });

  describe("made while the settings are in doubt", () => {
    const pressed = async (doubt: SettingsDoubt | null) => {
      const drawn = await drawComposer([], { settings: settingsIn(doubt) });
      await drawn.user.type(box(), "Do it");
      await pickWhen(drawn.user, "Every day");
      await press(drawn.user, "Schedule");
      return drawn;
    };
    const leave = () => act(() => useUiStore.setState({ repoTab: "changes" }));

    it.each(DOUBTS)("names no start, beside the pause: %s", async (doubt) => {
      vi.mocked(loadSettings).mockResolvedValue(settingsIn(doubt));
      await pressed(doubt);
      await answer("createSchedule", "a");
      await list([schedule("a")]);
      expect(notice()).toContain("Scheduled.");
      expect(notice()).not.toContain("It starts");
      expect(screen.getByText(ABOVE[doubt])).toBeVisible();
      expect(toast.info).not.toHaveBeenCalled();
    });

    it.each(DOUBTS)("says so to a user who left: %s", async (doubt) => {
      vi.mocked(loadSettings).mockResolvedValue(settingsIn(doubt));
      await pressed(doubt);
      leave();
      await answer("createSchedule", "a");
      expect(vi.mocked(toast.info).mock.calls).toEqual([
        [`“Do it”: Scheduled. ${ABOVE[doubt]}`],
      ]);
    });

    it("tells it where the user is once the settings are read", async () => {
      let read = (_: AppSettings) => undefined as void;
      vi.mocked(loadSettings).mockReturnValue(
        new Promise((resolve) => {
          read = resolve;
        }),
      );
      await pressed("unchecked");
      await answer("createSchedule", "a");
      // Nothing can be typed that would then get this one's line.
      expect(box()).toHaveValue("Do it");
      expect(box()).toHaveAttribute("readonly");
      leave();
      await act(async () => {
        read(settingsIn("unchecked"));
        await flush();
      });
      expect(box()).toHaveValue("");
      expect(notice()).not.toContain("Scheduled.");
      expect(toast.info).toHaveBeenCalledOnce();
    });

    it("counts as made when the settings can't be asked", async () => {
      vi.mocked(loadSettings).mockRejectedValue(new Error("no store"));
      await pressed(null);
      await answer("createSchedule", "a");
      expect(box()).toHaveValue("");
      expect(notice()).toContain(`Scheduled. It starts ${said(THU)}.`);
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  it("leaves everything as it was when that fails", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Do it");
    await pickWhen(user, "Every day");
    const before = start();
    await user.type(box(), "{Enter}");
    await refuse("createSchedule");
    expect(box()).toHaveValue("Do it");
    expect(start()).toEqual(before);
    expect(draftOf(NEW)?.unsent).toBeUndefined();
    expect(toast.error).toHaveBeenCalledOnce();
    expect(button("Schedule")).not.toHaveAttribute("aria-disabled", "true");
  });

  it("touches only its own box when the answer finds another repository", async () => {
    const { user } = await drawComposer();
    const OTHER = `new:${OTHER_REPO}`;
    await user.type(box(), "Do it");
    await pickWhen(user, "Every day");
    await press(user, "Schedule");
    await act(async () => {
      useUiStore.setState({ repoPath: OTHER_REPO });
      await flush();
    });
    expect(box()).not.toHaveAttribute("readonly");
    const theirs = { text: "Mine", start: start() };
    setDraft(OTHER, theirs);
    await answer("createSchedule", "s1");
    expect(draftOf(NEW)).toBeUndefined();
    expect(draftOf(OTHER)).toMatchObject(theirs);
    expect(notice()).not.toContain("Scheduled.");
    expect(toast.info).toHaveBeenCalledWith(
      `“Do it”: Scheduled. It starts ${said(THU)}.`,
    );
  });

  it("says where the words are when it fails out of sight", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Do it");
    await pickWhen(user, "Every day");
    await press(user, "Schedule");
    act(() => useUiStore.setState({ repoTab: "changes" }));
    await refuse("createSchedule");
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(
      "“Do it” couldn't be scheduled. It is still in the box for a new session. createSchedule refused",
    );
  });

  it("keeps a time and words that came meanwhile", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Do it");
    await pickWhen(user, "Every day");
    await press(user, "Schedule");
    await pickWhen(user, "Every week");
    setDraft(NEW, { text: "Another" });
    await answer("createSchedule", "s1");
    expect(start()?.when?.every).toBe("week");
    expect(box()).toHaveValue("Another");
  });

  describe("“Never asks”", () => {
    const [NEVER, ASKS] = [
      "Permission: Never asks",
      "Permission: Accept edits",
    ];
    it.each<[Permission, boolean]>([
      ["full", false],
      ["askAll", true],
    ])("picked before the time: %s", async (permission, stays) => {
      const { user } = await drawComposer();
      setDraft(NEW, { start: { permission } });
      await pickWhen(user, "Once");
      expect(start()?.permission).toBe(stays ? permission : undefined);
      await pickWhen(user, "Now");
      expect(start()?.permission).toBe(stays ? permission : undefined);
    });

    it("picked for a schedule stays through its times, and goes with it", async () => {
      const { user } = await drawComposer();
      await pickWhen(user, "Once");
      await pickIn(user, /^Permission/, /Never asks/);
      await pickWhen(user, "Every day");
      fill("Time", "10:00");
      expect(button(NEVER)).toBeVisible();
      await pickWhen(user, "Now");
      expect(button(ASKS)).toBeVisible();
    });

    it("isn't left for the next session once the schedule is made", async () => {
      const { user } = await drawComposer();
      await user.type(box(), "Do it");
      await pickWhen(user, "Every day");
      await pickIn(user, /^Permission/, /Never asks/);
      await press(user, "Schedule");
      expect(made().input.permission).toBe("full");
      await answer("createSchedule", "s1");
      expect(start()?.permission).toBeUndefined();
    });

    it("isn't left either when the time was changed while it was saved", async () => {
      const { user } = await drawComposer();
      await user.type(box(), "Do it");
      await pickWhen(user, "Every day");
      await pickIn(user, /^Permission/, /Never asks/);
      await press(user, "Schedule");
      fill("Time", "10:00");
      await answer("createSchedule", "s1");
      expect(start()).toMatchObject({ when: { every: "day", time: "10:00" } });
      expect(start()?.permission).toBeUndefined();
    });
  });

  describe("the tools", () => {
    it("are the ones the form shows, when nobody touched them", async () => {
      const { user } = await drawComposer();
      setDraft(NEW, { start: { agent: "codex" } });
      await user.type(box(), "Do it");
      await pickWhen(user, "Every day");
      expect(button("Tools: 3 tools")).toBeVisible();
      await press(user, "Schedule");
      expect(made().input.mcpServers).toEqual([AGENTS_ID, "github", "browser"]);
    });

    it("are none where the form shows none", async () => {
      const { user } = await drawComposer([], {
        settings: { mcpServers: [], letAgentsAskAgents: false },
      });
      await user.type(box(), "Do it");
      await pickWhen(user, "Every day");
      await press(user, "Schedule");
      expect(made().input.mcpServers).toEqual([]);
    });

    it("are the picked ones, and a start of now still follows the default", async () => {
      const { user } = await drawComposer();
      await user.type(box(), "Do it");
      await press(user, "Start");
      expect(sent("createSession")[0][0]).toMatchObject({ mcpServers: null });
      await refuse("createSession");
      setDraft(NEW, { text: "Do it", start: { mcpServers: ["database"] } });
      await pickWhen(user, "Every day");
      await press(user, "Schedule");
      expect(made().input.mcpServers).toEqual(["database"]);
    });
  });

  it("sends what a slash command stands for", async () => {
    vi.mocked(readAgentCommands).mockResolvedValue([REVIEW] as never);
    const { user } = await drawComposer();
    await user.type(box(), "/review totals.ts");
    await act(flush);
    await pickWhen(user, "Every day");
    await press(user, "Schedule");
    expect(made().input.prompt.text).toBe("Review totals.ts with care.");
    expect(box()).toHaveValue("/review totals.ts");
  });

  it("leaves a text above the box there while it is saved", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "First{Enter}");
    await refuse("createSession");
    await user.type(box(), "Second");
    await pickWhen(user, "Every day");
    await press(user, "Schedule");
    await press(user, /^Edit: First/);
    expect(notice()).toContain("The schedule is being saved.");
    expect(unsent()).toEqual(["First"]);
    expect(box()).toHaveValue("Second");
    await answer("createSchedule", "s1");
    await press(user, /^Edit: First/);
    expect(box()).toHaveValue("First");
  });

  it("empties the box where its repository is by then", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Do it");
    await pickWhen(user, "Every day");
    await press(user, "Schedule");
    act(() => void relocateRepo(REPO, THIRD_REPO));
    await answer("createSchedule", "s1");
    expect(draftOf(`new:${THIRD_REPO}`)).toBeUndefined();
  });

  it("doesn't say that the words are in the box when others are", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Do it");
    await pickWhen(user, "Every day");
    await press(user, "Schedule");
    act(() => useUiStore.setState({ repoTab: "changes" }));
    setDraft(NEW, { text: "Another" });
    await refuse("createSchedule");
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(
      "“Do it” couldn't be scheduled. createSchedule refused",
    );
  });

  it("says for each level what a run means", async () => {
    const { user } = await drawComposer();
    const [limits, mayAsk, never] = [
      /^Runs only while GitDesktop is open, in the tray too/,
      /^Nobody may be there to answer/,
      /^Nobody is there to watch/,
    ];
    const shown = () =>
      [limits, mayAsk, never].map((one) => screen.queryByText(one) !== null);
    expect(shown()).toEqual([false, false, false]);
    await pickWhen(user, "Every day");
    expect(shown()).toEqual([true, true, false]);
    await pickIn(user, /^Permission/, /Never asks/);
    expect(shown()).toEqual([true, false, true]);
    expect(screen.getAllByText(/reach everything on this/)).toHaveLength(1);
    await press(user, "Plan");
    expect(shown()).toEqual([true, false, false]);
    expect(screen.getByText(/^Plan reads your files/)).toBeVisible();
  });

  const file = { id: "f1", name: "a.png", mime: "image/png", bytes: 1 };
  const arm = { agent: "codex" as const, model: "", effort: "" };
  const fromPull = {
    mode: "worktree" as const,
    from: "a1",
    pull: { number: 12, ref: "#12", lens: "origin" as const },
  };
  it.each<[string, DraftPatch, string]>([
    [
      "a file added later",
      { attachments: [file] },
      "A schedule takes only words. Remove the files and references first.",
    ],
    [
      "an issue",
      { context: [ISSUE] },
      "A schedule takes only words. Remove the files and references first.",
    ],
    [
      "a second agent",
      { start: { compareWith: [arm] } },
      "A schedule works with one agent.",
    ],
    [
      "the current checkout",
      { start: { workspace: { mode: "checkout" } } },
      "A schedule can't change your current checkout. Pick a new worktree.",
    ],
    [
      "a pull request without its chip",
      {
        start: {
          workspace: fromPull,
        },
      },
      "A schedule can't start from a pull request. Pick a branch.",
    ],
    [
      "another session's newest commit",
      {
        start: {
          workspace: {
            mode: "worktree",
            from: "a1",
            source: { branch: "gd/session/p", title: "Session p" },
          } as never,
        },
      },
      "A schedule can't start from another session. Pick a branch.",
    ],
  ])("waits with %s", async (_, { start: more, ...change }, reason) => {
    const { user } = await drawComposer();
    await user.type(box(), "Do it");
    await pickWhen(user, "Every day");
    setDraft(NEW, { ...change, start: { ...start(), ...more } });
    await act(flush);
    expect(why()).toBe(reason);
    await user.type(box(), "{Enter}");
    expect(notice()).toContain(reason);
    expect(sent("createSchedule")).toEqual([]);
  });

  it("holds the picks that no schedule takes", async () => {
    const { user } = await drawComposer();
    await pickWhen(user, "Every day");
    expect(button(/^Send the same task/)).toHaveAccessibleDescription(
      "A schedule works with one agent.",
    );
    await user.click(button(/^Where it edits/));
    expect(
      await screen.findByRole("menuitemradio", { name: /Current checkout/ }),
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("lets a level that only reads be scheduled from the checkout", async () => {
    const { user } = await drawComposer();
    setDraft(NEW, {
      text: "Look",
      start: { access: "plan", workspace: { mode: "checkout" } },
    });
    await pickWhen(user, "Every day");
    await press(user, "Schedule");
    expect(made().input.workspace).toEqual({ mode: "none" });
  });

  it("waits with a goal in the box", async () => {
    const { user } = await drawComposer();
    await pickWhen(user, "Every day");
    setDraft(NEW, { text: "/goal all tests pass" });
    await act(flush);
    expect(why()).toBe("A goal can't be scheduled.");
  });

  it("refuses a goal", () => {
    const words = { text: "", attachments: [], comments: [], context: [] };
    const choices = { workspace: { mode: "none" as const } };
    expect(scheduleHold(choices, words, true)).toBe(
      "A goal can't be scheduled.",
    );
    expect(scheduleHold(choices, words, false)).toBeNull();
  });

  it("wants a time to come", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Do it");
    await pickWhen(user, "Once");
    expect(screen.getByLabelText("Date")).toHaveValue("2026-03-12");
    fill("Date", "2026-03-11");
    expect(why()).toBe("Pick a time that hasn't passed.");
    expect(screen.getByLabelText("Time")).toBeInvalid();
    expect(screen.getByLabelText("Date")).toHaveAccessibleDescription(
      "Pick a time that hasn't passed.",
    );
    // The minute that runs began already.
    fill("Time", "15:00");
    expect(why()).toBe("Pick a time that hasn't passed.");
    fill("Time", "15:01");
    expect(button("Schedule")).not.toHaveAttribute("aria-disabled", "true");
    fill("Date", "");
    expect(why()).toBe("Pick a date and a time.");
    expect(screen.getByLabelText("Date")).toBeInvalid();
    expect(screen.getByLabelText("Date")).toHaveAccessibleDescription(
      "Pick a date and a time.",
    );
    expect(screen.getByLabelText("Time")).not.toBeInvalid();
    expect(screen.getByLabelText("Time")).not.toHaveAccessibleDescription();
    await pickWhen(user, "Every day");
    expect(screen.queryByLabelText("Date")).toBeNull();
    fill("Time", "");
    expect(why()).toBe("Pick a time.");
  });

  it("looks at the clock again at the press", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Do it");
    await pickWhen(user, "Once");
    fill("Date", "2026-03-11");
    fill("Time", "15:01");
    vi.setSystemTime(NOW + MINUTE);
    await press(user, "Schedule");
    expect(sent("createSchedule")).toEqual([]);
    expect(notice()).toContain("Pick a time that hasn't passed.");
    expect(box()).toHaveValue("Do it");
    // A better one takes that back, and nothing else that was said.
    fill("Time", "18:00");
    expect(button("Schedule")).not.toHaveAttribute("aria-disabled", "true");
    expect(notice()).not.toContain("Pick a time");
    act(() => say(NEW, "#12 is fetched."));
    fill("Time", "19:00");
    expect(notice()).toContain("#12 is fetched.");
  });

  it("says a reason once while the box says it", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "/goal all tests pass");
    await pickWhen(user, "Every day");
    const lines = () =>
      screen
        .getAllByText("A goal can't be scheduled.")
        .filter((one) => !one.classList.contains("sr-only"));
    expect(lines().map((one) => one.getAttribute("role"))).toEqual([null]);
    await user.click(box());
    await user.keyboard("{Enter}");
    expect(lines().map((one) => one.getAttribute("role"))).toEqual(["status"]);
    await user.type(box(), "x");
    expect(lines().map((one) => one.getAttribute("role"))).toEqual([null]);
  });

  it("doesn't start what is above the box at once", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Do it{Enter}");
    await refuse("createSession");
    expect(button(/^Send again/)).not.toHaveAttribute("aria-disabled", "true");
    await pickWhen(user, "Every day");
    expect(button(/^Send again/)).toHaveAccessibleDescription(
      "This starts a session now. Pick “Now” in place of a time first.",
    );
  });

  it("waits for a pick where the agent offers only looser levels", async () => {
    fake.answers.agentCapabilities = able({ permissions: ["full"] });
    const { user } = await drawComposer();
    await user.type(box(), "Do it");
    await press(user, "Use “Never asks”");
    await pickWhen(user, "Every day");
    expect(why()).toMatch(/nothing as strict/);
  });
});

/** The form and the session list, as the tab draws them. */
async function drawAll(schedules: Schedule[]) {
  const drawing = await drawComposer();
  render(
    <QueryClientProvider client={composerClient()}>
      <AgentSidebar repoPath={REPO} />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  await list(schedules);
  return drawing;
}
const listOf = () => screen.queryByRole("list", { name: "Schedules" });
const rows = () => {
  const found = listOf();
  return found ? within(found).getAllByRole("listitem") : [];
};
const names = () =>
  rows().map((row) => row.getAttribute("aria-label")?.split(". ")[0]);
const inRow = (index: number, name: string) =>
  within(rows()[index]).getByRole("button", { name: new RegExp(`^${name}: `) });
const changes = () => sent("changeSchedule");
const line = () => screen.queryByRole("button", { name: /scheduled/ });

/** Lets a prompt close, whose end is told a task later. */
const closes = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    await flush();
  });

describe("the list", () => {
  it("is this repository's, the newest first", async () => {
    await drawAll([
      schedule("b"),
      schedule("x", { input: input("Theirs", { repoPath: OTHER_REPO }) }),
      schedule("a"),
    ]);
    expect(names()).toEqual(["Task a", "Task b"]);
    expect(rows()[0]).toHaveTextContent(
      `Every weekday at ${timeOfDay(540)} · Claude · Plan · next ${said(THU)}`,
    );
    expect(rows()[0].querySelector("svg")?.closest("button")).not.toBeNull();
    expect(line()).toHaveTextContent(`2 scheduled, next ${said(THU)}`);
  });

  it("isn't there without one, and neither is the line", async () => {
    await drawAll([]);
    expect(listOf()).toBeNull();
    expect(screen.queryByRole("heading", { name: "Scheduled" })).toBeNull();
    expect(line()).toBeNull();
  });

  it("is one stop for Tab, and the arrows go through it", async () => {
    const { user } = await drawAll(
      Array.from({ length: 30 }, (_, at) =>
        schedule(String.fromCharCode(97 + at)),
      ),
    );
    expect(rows().filter((row) => row.tabIndex === 0)).toHaveLength(1);
    act(() => rows()[0].focus());
    await user.keyboard("{ArrowDown}");
    expect(rows()[1]).toHaveFocus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(inRow(1, "Pause")).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(inRow(2, "Pause")).toHaveFocus();
    act(() => rows()[29].focus());
    await user.keyboard("{ArrowDown}");
    expect(rows()[29]).toHaveFocus();
    expect(rows()[29].tabIndex).toBe(0);
  });

  it("runs one now, once for two presses", async () => {
    const { user } = await drawAll([schedule("a")]);
    await user.dblClick(inRow(0, "Run now"));
    fireEvent.click(inRow(0, "Run now"));
    expect(changes()).toEqual([["a", { op: "runNow" }]]);
    expect(inRow(0, "Run now")).toHaveAccessibleDescription(
      "Its session is starting.",
    );
    await answer("changeSchedule");
    expect(toast.info).toHaveBeenCalledWith(
      "Started “Task a” in the background.",
    );
    expect(useAgentStore.getState().activeId).toBeNull();
    await list([schedule("a", ran("starting"))]);
    expect(inRow(0, "Run now")).toHaveAccessibleDescription(
      "Its session is starting.",
    );
    await list([schedule("a", ran("started"))]);
    expect(inRow(0, "Run now")).not.toHaveAttribute("aria-disabled", "true");
  });

  it("pauses or deletes one while its run begins", async () => {
    const { user } = await drawAll([schedule("a")]);
    await user.click(inRow(0, "Run now"));
    await user.click(inRow(0, "Pause"));
    expect(changes().map(([, op]) => op)).toEqual([
      { op: "runNow" },
      { op: "pause" },
    ]);
    // Only a second change waits, and says so.
    for (const name of ["Pause", "Delete"])
      expect(inRow(0, name)).toHaveAccessibleDescription("It is being paused.");
    await user.click(inRow(0, "Delete"));
    expect(screen.queryByRole("dialog")).toBeNull();
    await answer("changeSchedule");
    expect(inRow(0, "Run now")).toHaveAccessibleDescription(
      "Its session is starting.",
    );
    await user.click(inRow(0, "Delete"));
    await confirm(user, "Delete");
    expect(changes().at(-1)).toEqual(["a", { op: "delete" }]);
  });

  it("starts nothing of one that is being deleted", async () => {
    const { user } = await drawAll([schedule("a")]);
    await user.click(inRow(0, "Delete"));
    await confirm(user, "Delete");
    expect(inRow(0, "Run now")).toHaveAccessibleDescription(
      "It is being deleted.",
    );
  });

  it("says why a run couldn't begin, and pauses and resumes", async () => {
    const { user } = await drawAll([schedule("a")]);
    await user.click(inRow(0, "Run now"));
    await refuse("changeSchedule");
    expect(toast.error).toHaveBeenCalledOnce();
    await user.click(inRow(0, "Pause"));
    // The first is still on its way.
    fireEvent.click(inRow(0, "Pause"));
    await answer("changeSchedule");
    await list([schedule("a", { paused: "user", nextAt: undefined })]);
    expect(rows()[0]).toHaveTextContent(/Paused/);
    expect(inRow(0, "Resume")).toHaveFocus();
    await user.click(inRow(0, "Resume"));
    expect(changes().map(([, op]) => op)).toEqual([
      { op: "runNow" },
      { op: "pause" },
      { op: "resume" },
    ]);
  });

  const confirm = async (user: UserEvent, name: "Delete" | "Cancel") => {
    const prompt = await screen.findByRole("dialog");
    expect(prompt).toHaveTextContent("Delete this schedule?");
    expect(prompt).toHaveTextContent("Its sessions stay.");
    await user.click(within(prompt).getByRole("button", { name }));
    await closes();
  };

  it("deletes one after a question, and the focus goes on", async () => {
    const all = ["a", "b", "c"].map((id) => schedule(id));
    const { user } = await drawAll(all);
    await user.click(inRow(1, "Delete"));
    await confirm(user, "Cancel");
    expect(changes()).toEqual([]);
    expect(inRow(1, "Delete")).toHaveFocus();
    await user.click(inRow(1, "Delete"));
    await confirm(user, "Delete");
    expect(changes()).toEqual([["b", { op: "delete" }]]);
    await list([all[0], all[2]]);
    expect(inRow(1, "Delete")).toHaveFocus();
    await answer("changeSchedule");
    await list([all[2]]);
    await list([]);
    expect(box()).toHaveFocus();
  });

  it("finds the focus a place when the row goes under the question", async () => {
    const all = ["a", "b"].map((id) => schedule(id));
    const { user } = await drawAll(all);
    await user.click(inRow(0, "Delete"));
    await screen.findByRole("dialog");
    await list([all[1]]);
    await confirm(user, "Cancel");
    expect(rows()[0]).toHaveFocus();
  });

  it("goes on by itself when a run for once begins", async () => {
    const once = schedule("a", { when: { type: "once", at: THU } });
    await drawAll([once, schedule("b")]);
    act(() => inRow(0, "Pause").focus());
    await list([schedule("b")]);
    expect(inRow(0, "Pause")).toHaveFocus();
  });

  it("says that nothing runs while the file can't be read", async () => {
    const { user } = await drawAll([schedule("a")]);
    await user.type(box(), "Do it");
    await pickWhen(user, "Every day");
    await list([], true);
    const words = "Your schedules couldn't be read, so none runs.";
    expect(rows()).toEqual([]);
    expect(why()).toBe(words);
    expect(screen.getByRole("heading", { name: "Scheduled" })).toBeVisible();
    await user.click(button(words));
    expect(box()).toHaveFocus();
  });

  it("says that a time is stuck only once it has been so for a minute", async () => {
    vi.useFakeTimers({
      now: NOW,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    const stuck = `Couldn't start ${said(WED)}. GitDesktop couldn't read or write its schedules.`;
    render(
      <QueryClientProvider client={composerClient()}>
        <ScheduleList repoPath={REPO} inputRef={{ current: null }} />
      </QueryClientProvider>,
    );
    act(() =>
      emit({
        kind: "schedules",
        schedules: [schedule("a", { nextAt: WED })],
        unreadable: false,
      }),
    );
    act(() => void vi.advanceTimersByTime(MINUTE - 1));
    expect(rows()[0]).not.toHaveTextContent(stuck);
    expect(rows()[0]).not.toHaveTextContent("next");
    act(() => void vi.advanceTimersByTime(1));
    expect(rows()[0]).toHaveTextContent(stuck);
    expect(rows()[0]).not.toHaveTextContent("next");
    act(() =>
      emit({
        kind: "schedules",
        schedules: [schedule("a", ran("missed"))],
        unreadable: false,
      }),
    );
    expect(rows()[0]).toHaveTextContent(`Missed ${said(WED)}.`);
  });
});

describe("while the settings are in doubt", () => {
  const BELOW: Record<SettingsDoubt, string> = {
    unchecked: "paused until you've checked your settings",
    unreadable: "paused until GitDesktop can read settings.json",
  };
  const above = () => screen.queryByText(/^Schedules are paused/);
  const stuck = `Couldn't start ${said(WED)}. GitDesktop couldn't read or write its schedules.`;
  const words = () => {
    const [row] = rows();
    return [row.textContent ?? "", row.getAttribute("aria-label") ?? ""];
  };
  const tick = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

  function draw(settings: AppSettings | undefined, schedules: Schedule[]) {
    vi.useFakeTimers({
      now: NOW,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    const client = composerClient();
    const give = (next: AppSettings) => {
      act(() => void client.setQueryData(settingsKeys.settings, next));
      // react-query tells its readers in a later task.
      tick(0);
    };
    // Without a reader react-query would share with what is there, and drop the mark.
    client.removeQueries({ queryKey: settingsKeys.settings });
    if (settings) client.setQueryData(settingsKeys.settings, settings);
    render(
      <QueryClientProvider client={client}>
        <ScheduleList repoPath={REPO} inputRef={{ current: null }} />
        <ScheduleLine repoPath={REPO} />
      </QueryClientProvider>,
    );
    const put = (all: Schedule[], unreadable = false) =>
      act(() => emit({ kind: "schedules", schedules: all, unreadable }));
    put(schedules);
    return { give, put };
  }

  it.each(DOUBTS)("says so at once, and promises no time: %s", (doubt) => {
    const once = schedule("b", { when: { type: "once", at: THU } });
    const paused = schedule("c", { paused: "user", nextAt: undefined });
    const { give } = draw(settingsIn(doubt), [schedule("a"), once, paused]);
    expect(above()).toHaveTextContent(ABOVE[doubt]);
    expect(line()).toHaveTextContent(`3 scheduled, ${BELOW[doubt]}`);
    for (const said of words()) expect(said).not.toContain("next");
    expect(rows()[1]).toHaveTextContent(`Once, ${said(THU)}`);
    expect(rows()[2]).toHaveTextContent("Paused");
    give(settingsIn(null));
    expect(above()).toBeNull();
    expect(line()).toHaveTextContent(`3 scheduled, next ${said(THU)}`);
    for (const said of words()) expect(said).toContain("next");
  });

  it("says nothing of it while the settings load", () => {
    draw(undefined, [schedule("a")]);
    expect(above()).toBeNull();
    expect(line()).toHaveTextContent(`1 scheduled, next ${said(THU)}`);
  });

  it.each(DOUBTS)("has no line without a schedule: %s", (doubt) => {
    draw(settingsIn(doubt), []);
    expect(above()).toBeNull();
    expect(line()).toBeNull();
  });

  it.each(DOUBTS)("lets schedules that can't be read go first: %s", (doubt) => {
    const { put } = draw(settingsIn(doubt), [schedule("a")]);
    put([schedule("a")], true);
    expect(above()).toBeNull();
    expect(line()).toBeNull();
    expect(screen.getAllByText(/couldn't be read, so none runs/)).toHaveLength(
      2,
    );
  });

  it.each(DOUBTS)("doesn't blame the schedules for it: %s", (doubt) => {
    const at = NOW - HOUR - MINUTE;
    draw(settingsIn(doubt), [schedule("a", { nextAt: at })]);
    // At once, and the same after the minute that it waits without a doubt.
    for (const wait of [0, 2 * MINUTE]) {
      tick(wait);
      for (const told of words()) {
        expect(told).toContain(`Didn't start ${said(at)}.`);
        expect(told).not.toContain("Couldn't start");
        expect(told).not.toContain("next");
      }
    }
    expect(above()).toHaveTextContent(ABOVE[doubt]);
  });

  it.each(DOUBTS)("names no cause for a time before it: %s", (doubt) => {
    // GitDesktop was closed then, and the loss was found as it started.
    const yesterday = NINE(10);
    draw(settingsIn(doubt), [schedule("a", { nextAt: yesterday })]);
    expect(within(rows()[0]).getByText(/^Didn't start/).textContent).toBe(
      `Didn't start ${said(yesterday)}.`,
    );
    expect(rows()[0]).not.toHaveTextContent(/paused|closed|schedules/);
  });

  it.each(DOUBTS)("speaks only of those that would run: %s", (doubt) => {
    const paused = schedule("a", { paused: "user", nextAt: undefined });
    const failed = schedule("b", { paused: "failed", nextAt: undefined });
    const { put } = draw(settingsIn(doubt), [paused]);
    expect(above()).toBeNull();
    expect(line()?.textContent).toBe("1 scheduled");
    put([paused, failed]);
    expect(above()).toBeNull();
    expect(line()?.textContent).toBe("2 scheduled");
    put([paused, schedule("c")]);
    expect(above()).toHaveTextContent(ABOVE[doubt]);
    expect(line()?.textContent).toBe(`2 scheduled, ${BELOW[doubt]}`);
  });

  it.each(DOUBTS)("doesn't count one that has no time left: %s", (doubt) => {
    const missed = schedule("a", {
      when: { type: "once", at: WED },
      nextAt: undefined,
      ...ran("missed"),
    });
    const { put } = draw(settingsIn(doubt), [missed]);
    expect(above()).toBeNull();
    expect(line()?.textContent).toBe("1 scheduled");
    put([missed, schedule("b")]);
    expect(above()).toHaveTextContent(ABOVE[doubt]);
    expect(line()?.textContent).toBe(`2 scheduled, ${BELOW[doubt]}`);
  });

  it.each(DOUBTS)("gives the engine a minute once it ends: %s", (doubt) => {
    const late = () => [schedule("a", { nextAt: WED })];
    const { give, put } = draw(settingsIn(null), late());
    tick(MINUTE);
    expect(rows()[0]).toHaveTextContent(stuck);
    // Shorter than that minute.
    give(settingsIn(doubt));
    tick(1000);
    for (const said of words()) {
      expect(said).not.toContain("Couldn't start");
      expect(said).toContain("Didn't start");
    }
    give(settingsIn(null));
    tick(MINUTE / 2);
    // Neither settings saved meanwhile nor the list anew begin that minute again.
    give(settingsIn(null, { zoom: 2 }));
    put(late());
    tick(MINUTE / 2 - 1);
    for (const said of words()) expect(said).not.toMatch(/n't start|next/);
    tick(1);
    for (const said of words()) expect(said).toContain(stuck.slice(0, 14));
    expect(rows()[0]).toHaveTextContent(stuck);
  });

  it("leaves the focus in the list when it begins and ends", () => {
    const { give } = draw(settingsIn(null), [schedule("a")]);
    act(() => inRow(0, "Pause").focus());
    give(settingsIn("unchecked"));
    expect(above()).not.toBeNull();
    expect(inRow(0, "Pause")).toHaveFocus();
    give(settingsIn(null, { zoom: 2 }));
    expect(above()).toBeNull();
    expect(inRow(0, "Pause")).toHaveFocus();
  });
});

describe("a request for the list", () => {
  it.each<[string, () => void]>([
    ["another session", () => useAgentStore.getState().setActive("s")],
    ["another tab", () => useUiStore.setState({ repoTab: "changes" })],
    ["another repository", () => useUiStore.setState({ repoPath: OTHER_REPO })],
    ["another view", () => useUiStore.setState({ view: "settings" })],
  ])("ends with %s", (_, go) => {
    showSchedules(REPO);
    act(() => useUiStore.setState({ repoName: "shop" }));
    expect(useListRequest.getState().list).not.toBeNull();
    act(go);
    expect(useListRequest.getState().list).toBeNull();
  });
});

describe("the line under the sessions", () => {
  it("leads to the list, and keeps what the form holds", async () => {
    const { user } = await drawAll([schedule("a"), schedule("b")]);
    await pickWhen(user, "Every day");
    act(() => useAgentStore.getState().setActive("gone"));
    await act(flush);
    await user.click(line() as HTMLElement);
    await act(flush);
    expect(useAgentStore.getState().activeId).toBeNull();
    expect(rows()[0]).toHaveFocus();
    expect(start()?.when?.every).toBe("day");
    expect(useListRequest.getState().list).toBeNull();
    // Also with the form on screen already.
    act(() => box().focus());
    await user.click(line() as HTMLElement);
    expect(rows()[0]).toHaveFocus();
  });

  it("stands outside the list of sessions", async () => {
    await drawAll([schedule("a")]);
    expect(
      screen.getByRole("group", { name: "Sessions" }),
    ).not.toContainElement(line());
  });
});

it("leaves the user where they are when a scheduled session begins", async () => {
  const { user } = await drawAll([schedule("a")]);
  await user.type(box(), "Half a sen");
  await act(async () => {
    emit({
      kind: "upserted",
      summary: summary("run", {
        phase: "running",
        links: [{ type: "schedule", scheduleId: "a", due: THU }],
      }),
    });
    await flush();
  });
  await list([schedule("a", ran("started"))]);
  expect(useAgentStore.getState().activeId).toBeNull();
  expect(box()).toHaveFocus();
  await user.keyboard("tence");
  expect(box()).toHaveValue("Half a sentence");
});
