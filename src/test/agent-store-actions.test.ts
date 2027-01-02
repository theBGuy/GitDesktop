import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type {
  BranchWish,
  Item,
  PageEvent,
  Prompt,
  SessionSummary,
  SummaryEvent,
  Turn,
} from "@/features/agent/contract";
import type { Draft, StartChoices } from "@/features/agent/store";
import type { KeepAsk } from "@/features/agent/store/dialogs";
import { discardOthersLabel, othersGo } from "@/features/agent/words/branch";
import { COMMIT_REFUSED, keepLoss } from "@/features/agent/words/copy";
import { worktreeRemoveRefusalError } from "@/lib/git/worktree";
import { running } from "./fixtures/agent/session-turns";
import { attachment, comment, issueBlock } from "./fixtures/agent/sessions";
import {
  callsOf,
  channelOf,
  emit,
  fake,
  loadList,
  loadPage,
  OF,
  openOn,
  type Page,
  settle,
  settledAs,
  unloadPage,
} from "./fixtures/agent/store-harness";
import {
  asking,
  NO_WORKSPACE,
  OTHER_REPO,
  REPO,
  summary,
  working,
  worktree,
} from "./fixtures/agent/summaries";

const { shells, refusal, nested, commits, toasts, gitStatus, gitOpState } =
  vi.hoisted(() => ({
    commits: vi.fn(),
    gitStatus: vi.fn(),
    gitOpState: vi.fn(),
    shells: { releaseFolder: vi.fn(), endSessionShell: vi.fn() },
    refusal: vi.fn(),
    nested: vi.fn(),
    toasts: {
      error: vi.fn(),
      composed: vi.fn(),
      plain: vi.fn(),
      success: vi.fn(),
      info: vi.fn(),
    },
  }));
vi.mock("@/features/agent/api", async () => ({
  ...(await import("./fixtures/agent/store-harness")).fakeApi,
  sessionNestedRefusal: nested,
  sessionCommits: commits,
}));
vi.mock("@/features/agent/agentNumber", () => ({
  useAgentNumbers: { getState: () => ({ ensure: () => undefined }) },
}));
vi.mock("@/features/terminal/session-shells", () => shells);
vi.mock("@/lib/stores/worktree-removal", () => ({
  certainRemoveRefusal: refusal,
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  gitStatus,
  gitOpState,
}));
vi.mock("@/lib/hotkeys/binding", async (original) => ({
  ...(await original<typeof import("@/lib/hotkeys/binding")>()),
  isWindows: true,
}));
vi.mock("@/lib/toast", () => ({
  toastError: toasts.error,
  toastComposedError: toasts.composed,
}));
vi.mock("sonner", () => ({
  toast: {
    error: toasts.plain,
    success: toasts.success,
    info: toasts.info,
  },
}));

const NO_OPERATION = {
  merging: false,
  rebasing: false,
  cherryPicking: false,
  reverting: false,
};

/** What stopped, ran and was let go of, in order. */
const order = (): string[] =>
  fake.log.filter((line) => !/^open|watch/.test(line));

// The first load takes seconds on a busy machine, which the first test would pay for.
beforeAll(async () => {
  await loadPage();
}, 60_000);
beforeEach(async () => {
  await unloadPage();
  localStorage.clear();
  vi.clearAllMocks();
  refusal.mockResolvedValue(null);
  nested.mockReset();
  nested.mockResolvedValue(null);
  commits.mockReset();
  commits.mockResolvedValue({ ...OF, whyNot: null });
  gitStatus.mockImplementation(async (folder: string) => ({
    branch: { name: `gd/session/${folder.split("/").at(-1)}` },
    entries: [],
  }));
  gitOpState.mockResolvedValue(NO_OPERATION);
  shells.endSessionShell.mockImplementation(async () => {
    fake.log.push("end shell");
  });
  shells.releaseFolder.mockImplementation(async (folder: string) => {
    fake.log.push(`release ${folder}`);
    return {
      forget: async () => void fake.log.push("forget"),
      done: () => void fake.log.push("done"),
    };
  });
});
afterEach(() => vi.useRealTimers());

const CHOICES: StartChoices = {
  access: "edit",
  permission: "editFreely",
  agent: "claude",
  model: "",
  effort: "",
  isolation: "host",
  workspace: { mode: "worktree", from: "main" },
  mcpServers: null,
};
const NEW = `new:${REPO}`;
const DONE = { now: [], nextTurn: [] };
const EMPTY = { text: "", attachments: [], comments: [], context: [] };

/** The texts above a box. */
const waiting = (page: Page, key: string) =>
  page.get().drafts[key]?.unsent?.map(({ text }) => text);
const rowId = (page: Page, key: string) =>
  page.get().drafts[key]?.unsent?.at(-1)?.id ?? "";

/** Answers the prompt with `ok` and lists what was asked. */
const DISCARDED = {
  branchCleanup: "deleted",
  folderStayed: null,
  branchStayed: null,
};

/** What a look answers without an ignored file, and what is handed over of it. */
const NOTHING_THERE = { names: [], more: 0, key: "" };
const NONE = { names: [], key: "" };

const STAYS =
  "This session or its folder changed after you were asked, so it wasn't discarded.";
const ONE_STAYED =
  "1 other session stayed, because it or its folder changed after you were asked.";

/** What a question that comes back begins with. */
const AGAIN = {
  session:
    "This session or its folder changed after you were asked, so nothing was deleted yet. ",
  talk: "This changed after you were asked, so nothing was deleted yet. ",
  files:
    "Files that Git ignores changed after you were asked, so nothing was deleted yet. ",
};

const CHANGED = {
  kind: "agentSession",
  code: "changedSince",
  message: "Another turn came.",
};

function answerPrompts(page: Page, ok: boolean, meanwhile?: () => unknown) {
  const asked: string[] = [];
  page.useConfirm.setState({
    ask: async ({ title, body }) => {
      asked.push(`${title} ${body}`);
      await meanwhile?.();
      return ok;
    },
  });
  return asked;
}

describe("start", () => {
  it("empties the box, creates one session and selects it", async () => {
    const page = await loadList([]);
    page.get().setDraft(NEW, {
      text: "Fix it",
      attachments: [attachment("a1")],
      comments: [comment(1)],
      context: [issueBlock("42")],
      start: { model: "opus" },
    });
    const draftId = page.draftIdOf(NEW);
    const started = page.actions.start(REPO, CHOICES);
    expect(page.get().drafts[NEW]).toMatchObject({
      id: draftId,
      text: "",
      attachments: [],
      start: { model: "opus" },
    });
    expect(page.get().starting).toEqual({ [REPO]: true });
    page.get().setDraft(NEW, { text: "Next thing" });
    // One at a time for a repository.
    expect(await page.actions.start(REPO, CHOICES)).toBe(false);
    expect(page.get().drafts[NEW].text).toBe("Next thing");
    const [create, ...more] = callsOf("createSession");
    expect(more).toEqual([]);
    expect(create.args[0]).toEqual({
      ...CHOICES,
      repoPath: REPO,
      prompt: {
        text: "Fix it",
        attachments: [attachment("a1")],
        comments: [comment(1)],
        context: [issueBlock("42")],
      },
      links: [{ type: "issue", ref: "42", title: "Issue 42" }],
      groupId: undefined,
      draftId,
    });
    await create.resolve("new-1");
    expect(await started).toBe(true);
    expect(page.get()).toMatchObject({ activeId: "new-1", starting: {} });
  });

  it("sends the text it is given, and gives back what was typed", async () => {
    const page = await loadList();
    page.get().setDraft(NEW, { text: "/fix cart" });
    page.get().setDraft("a", { text: "/fix tax" });
    void page.actions.start(REPO, CHOICES, "Fix the cart.");
    void page.actions.send("a", "Fix the tax.");
    const [create] = callsOf("createSession");
    const [sent] = callsOf("sendToSession");
    expect(create.args[0]).toMatchObject({ prompt: { text: "Fix the cart." } });
    expect(sent.args[1]).toMatchObject({ text: "Fix the tax." });
    await create.reject();
    await sent.reject();
    expect(waiting(page, NEW)).toEqual(["/fix cart"]);
    expect(waiting(page, "a")).toEqual(["/fix tax"]);
    const again = [
      page.actions.startAgain(REPO, CHOICES, rowId(page, NEW)),
      page.actions.sendAgain("a", "steer", rowId(page, "a")),
    ];
    expect(callsOf("createSession")[1].args).toEqual(create.args);
    expect(callsOf("sendToSession")[1].args).toEqual([
      ...sent.args.slice(0, 2),
      "steer",
      sent.args[3],
    ]);
    await callsOf("createSession")[1].resolve("s");
    await callsOf("sendToSession")[1].resolve("steered");
    expect(await Promise.all(again)).toEqual([true, true]);
    expect(page.get().drafts).toEqual({});
  });

  it("does nothing with an empty box", async () => {
    const page = await loadList([]);
    page.get().setDraft(NEW, { start: { model: "opus" } });
    expect(await page.actions.start(REPO, CHOICES)).toBe(false);
    expect(callsOf("createSession")).toEqual([]);
  });

  it("gives the text back when it fails, above what was typed since", async () => {
    const page = await loadList([]);
    page.get().setDraft(NEW, { text: "Fix it" });
    const started = page.actions.start(REPO, CHOICES);
    page.get().setDraft(NEW, { text: "and this" });
    // Also when the user looks at something else by then.
    await page.goTo(OTHER_REPO);
    await callsOf("createSession")[0].reject("busy");
    expect(await started).toBe(false);
    expect(page.get().drafts[NEW].text).toBe("and this");
    expect(waiting(page, NEW)).toEqual(["Fix it"]);
    expect(toasts.error).not.toHaveBeenCalled();
    expect(toasts.composed.mock.calls[0][0].title).toMatch(
      /^“Fix it” couldn't be started\. Its message waits above the box for a new session in shop\. /,
    );
  });

  it.each<[string, (page: Page) => unknown]>([
    ["session", (page) => page.get().setActive("a")],
    ["tab", (page) => page.useUiStore.setState({ repoTab: "history" })],
  ])("names one that failed to a user in another %s", async (_, move) => {
    const page = await loadList();
    page.get().setDraft(NEW, { text: "Fix it\nplease" });
    void page.actions.start(REPO, CHOICES);
    await move(page);
    await callsOf("createSession")[0].reject("busy");
    expect(toasts.composed.mock.calls[0][0].title).toMatch(
      /^“Fix it” couldn't be started\. Its message waits above the box for a new session\. /,
    );
    // Who still looks at the box sees it there.
    toasts.composed.mockClear();
    page.get().setActive(null);
    page.useUiStore.setState({ repoTab: "agent" });
    page.get().setDraft(NEW, { text: "Again" });
    void page.actions.start(REPO, CHOICES);
    await callsOf("createSession")[1].reject("busy");
    expect(toasts.composed).not.toHaveBeenCalled();
    expect(toasts.error.mock.calls).toEqual([["busy"]]);
  });

  it.each([
    ["selected something", (page: Page) => page.get().setActive("a")],
    [
      "went away and back",
      (page: Page) => {
        page.get().setActive("a");
        page.get().setActive(null);
      },
    ],
    ["switched the repository", (page: Page) => page.goTo(OTHER_REPO)],
  ])("leaves the user alone who %s meanwhile", async (_, move) => {
    const page = await loadList();
    page.get().setDraft(NEW, { text: "Fix it" });
    const started = page.actions.start(REPO, CHOICES);
    await move(page);
    const { activeId } = page.get();
    await callsOf("createSession")[0].resolve("new-1");
    expect(await started).toBe(true);
    expect(page.get().activeId).toBe(activeId);
    expect(toasts.info.mock.calls).toEqual([
      ["Started “Fix it” in the background."],
    ]);
  });

  it("raises the user's epoch at the press, so no landing from before replaces it", async () => {
    const page = await loadList();
    const epoch = () => page.useUiStore.getState().interactionEpoch;
    const before = epoch();
    page.get().setDraft(NEW, { text: "Fix it" });
    void page.actions.start(REPO, CHOICES);
    expect(epoch()).toBe(before + 1);
    // Refused, so nothing was pressed for.
    await page.actions.start(REPO, CHOICES);
    void page.actions.fork({
      id: "a",
      as: "fork",
      workspace: { mode: "share" },
    });
    expect(epoch()).toBe(before + 2);
    await callsOf("createSession")[0].resolve("new-1");
    await callsOf("forkSession")[0].resolve("copy");
    expect(epoch()).toBe(before + 2);
  });

  it("takes the caller's word on where the user was at the press", async () => {
    const page = await loadList();
    const { interactionEpoch } = page.useUiStore.getState();
    page.get().setDraft(NEW, { text: "Fix it" });
    const started = page.actions.start(REPO, CHOICES, undefined, () => false);
    await callsOf("createSession")[0].resolve("new-1");
    expect(await started).toBe(true);
    expect(page.get().activeId).toBeNull();
    expect(page.useUiStore.getState().interactionEpoch).toBe(interactionEpoch);
  });

  it("starts every agent in one group, the main choice first", async () => {
    const page = await loadList([]);
    page.get().setDraft(NEW, { text: "Fix it" });
    const started = page.actions.start(REPO, {
      ...CHOICES,
      compareWith: [
        { agent: "codex", model: "x", effort: "high", permission: "full" },
        { agent: "copilot", model: "", effort: "" },
      ],
    });
    await callsOf("createSession")[0].resolve("s1");
    expect(page.get().activeId).toBe("s1");
    await callsOf("createSession")[1].reject(new Error("No quota left"));
    await callsOf("createSession")[2].resolve("s3");
    expect(await started).toBe(true);
    const inputs = callsOf("createSession").map(
      ({ args }) => args[0] as Record<string, unknown>,
    );
    expect(inputs.map(({ agent, permission }) => [agent, permission])).toEqual([
      ["claude", "editFreely"],
      ["codex", "full"],
      ["copilot", "editFreely"],
    ]);
    expect(inputs[0].groupId).toEqual(expect.any(String));
    expect(new Set(inputs.map(({ groupId }) => groupId)).size).toBe(1);
    expect(inputs[0]).not.toHaveProperty("compareWith");
    expect(toasts.composed.mock.calls[0][0].title).toBe(
      "Started 2 of 3 sessions for “Fix it”. No quota left",
    );
    expect(page.get().drafts[NEW]).toBeUndefined();
    expect(page.get().activeId).toBe("s1");
  });
});

describe("messages to a session", () => {
  it.each([
    ["send", "auto"],
    ["steer", "steer"],
    ["queue", "queue"],
  ] as const)("%s delivers the draft as %s", async (action, delivery) => {
    const page = await loadList();
    page.get().setDraft("a", { text: "Go on" });
    const draftId = page.draftIdOf("a");
    const sent = page.actions[action]("a");
    expect(page.get().drafts.a).toBeUndefined();
    expect(await page.actions[action]("a")).toBe(false);
    expect(callsOf("sendToSession").map(({ args }) => args)).toEqual([
      [
        "a",
        { text: "Go on", attachments: [], comments: [], context: [] },
        delivery,
        draftId,
      ],
    ]);
    await callsOf("sendToSession")[0].resolve("started");
    expect(await sent).toBe(true);
  });

  it("gives a refused message back to its own session, attachments included", async () => {
    const page = await loadList();
    await openOn(page, "a");
    page
      .get()
      .setDraft("a", { text: "Go on", attachments: [attachment("a1")] });
    const draftId = page.draftIdOf("a");
    const sent = page.actions.send("a");
    page.get().setActive("b");
    page.get().setDraft("a", { text: "wait", attachments: [attachment("a2")] });
    page.get().setDraft("b", { text: "B's own" });
    await callsOf("sendToSession")[0].reject("no");
    expect(await sent).toBe(false);
    expect(page.get().drafts.a).toMatchObject({
      id: draftId,
      text: "wait",
      attachments: [attachment("a2")],
      unsent: [
        {
          text: "Go on",
          why: "failed",
          draftId,
          attachments: [attachment("a1")],
        },
      ],
    });
    expect(page.get().drafts.b.text).toBe("B's own");
  });

  it("doesn't bring a removed session's draft back", async () => {
    const page = await loadList();
    page.get().setDraft("a", { text: "Go on" });
    const sent = page.actions.send("a");
    emit({ kind: "removed", id: "a" });
    await callsOf("sendToSession")[0].reject("gone");
    await sent;
    expect(page.get().drafts).toEqual({});
  });

  it("ends the snooze of a session that is answered", async () => {
    const page = await loadList([asking("a", { snoozedUntil: 0 })]);
    const replied = page.actions.reply("a", "r1", { type: "skip" });
    await callsOf("replyToRequest")[0].resolve("alreadyClosed");
    expect(await replied).toBe(true);
    expect(page.get().summaries.a.snoozedUntil).toBeUndefined();
    const [wake] = callsOf("configureSession");
    expect(wake.args).toEqual(["a", { snoozedUntil: null }]);
    await wake.reject();
    expect(toasts.error).not.toHaveBeenCalled();
    expect(page.get().summaries.a.snoozedUntil).toBe(0);
  });

  describe("an answer typed in the box", () => {
    const decline = (feedback: string) =>
      ({ type: "decline", feedback }) as const;
    const box = { text: "Not that one", attachments: [attachment("a1")] };

    it("takes the text and leaves what an answer can't carry", async () => {
      const page = await loadList([asking("a", { snoozedUntil: 0 })]);
      page.get().setDraft("a", box);
      const replied = page.actions.replyWithDraft("a", "r1", decline);
      expect(page.get().drafts.a).toMatchObject({
        text: "",
        attachments: [attachment("a1")],
      });
      expect(callsOf("replyToRequest")[0].args).toEqual([
        "a",
        "r1",
        { type: "decline", feedback: "Not that one" },
      ]);
      await callsOf("replyToRequest")[0].resolve("sent");
      expect(await replied).toBe(true);
      expect(callsOf("configureSession")).toHaveLength(1);
      expect(await page.actions.replyWithDraft("a", "r2", decline)).toBe(false);
      expect(callsOf("replyToRequest")).toHaveLength(1);
    });

    it("comes back when it failed, or when the request was gone", async () => {
      const page = await loadList();
      page.get().setDraft("a", box);
      const refused = page.actions.replyWithDraft("a", "r1", decline);
      page.get().setDraft("a", { text: "and more" });
      await callsOf("replyToRequest")[0].reject("no");
      expect(await refused).toBe(false);
      expect(page.get().drafts.a).toMatchObject({
        text: "and more",
        attachments: [attachment("a1")],
        unsent: [{ text: "Not that one", why: "answerFailed" }],
      });
      expect(page.get().answered).toEqual({ a: [] });
      const late = page.actions.replyWithDraft("a", "r1", decline);
      await callsOf("replyToRequest")[1].resolve("alreadyClosed");
      expect(await late).toBe(false);
      expect(page.get().drafts.a.text).toBe("");
      expect(page.get().drafts.a.unsent?.[1]).toMatchObject({
        text: "and more",
        why: "requestClosed",
      });
      expect(page.get().answered).toEqual({ a: ["r1"] });
      expect(toasts.info.mock.calls).toEqual([
        ["That request was already answered. Your text is still here."],
      ]);
    });
  });

  it("toasts what a plain command refused", async () => {
    const page = await loadList();
    const stopped = page.actions.stop("a");
    await callsOf("stopSession")[0].reject("no");
    expect(await stopped).toBe(false);
    expect(toasts.error.mock.calls).toEqual([["no"]]);
  });
});

describe("a message that its agent never read", () => {
  const PROMPT = {
    text: "Only the totals",
    attachments: [attachment("shot")],
    comments: [],
    context: [],
  };
  const steer = (state: "sent" | "read" | "returned", text = PROMPT.text) => ({
    kind: "itemUpserted" as const,
    turnId: "t1",
    item: {
      type: "steer" as const,
      id: "t1/m1",
      prompt: { ...PROMPT, text },
      state,
    },
  });
  const RUNNING = {
    phase: "running" as const,
    turns: [{ ...running("t1"), agent: "claude" as const }],
  };
  const tell = (...states: Parameters<typeof steer>[0][]) => {
    for (const state of states) channelOf("a").emit(steer(state));
  };
  const rows = (page: Page) =>
    page
      .get()
      .drafts.a?.unsent?.map(({ why, text, steer: of }) => [why, text, of]);
  const ROW = [
    "unread",
    PROMPT.text,
    { id: "t1/m1", agent: "claude" as const },
  ];
  const opened = async (state: Parameters<typeof openOn>[2] = RUNNING) => {
    const page = await loadList();
    await openOn(page, "a", state);
    return page;
  };

  it("comes back above the box with its files, long after it was sent", async () => {
    const page = await opened();
    page.get().setDraft("a", { ...PROMPT });
    const going = page.actions.steer("a");
    tell("sent");
    await callsOf("sendToSession")[0].resolve("steered");
    expect(await going).toBe(true);
    expect(rows(page)).toBeUndefined();
    tell("returned", "returned");
    expect(rows(page)).toEqual([ROW]);
    expect(page.get().drafts.a.unsent?.[0].attachments).toEqual([
      attachment("shot"),
    ]);
  });

  it("isn't there twice when its own send gives it back", async () => {
    const page = await opened();
    // Told before the answer, and after it.
    for (const isFirst of [true, false]) {
      page.get().setDraft("a", { ...PROMPT, unsent: undefined } as never);
      const going = page.actions.steer("a");
      tell("sent");
      if (isFirst) tell("returned");
      expect(rows(page)).toBeUndefined();
      await callsOf("sendToSession").at(-1)?.reject("Claude has finished");
      if (!isFirst) tell("returned");
      expect(await going).toBe(false);
      expect(rows(page)).toEqual([["failed", PROMPT.text, undefined]]);
      page.takeUnsent("a", rowId(page, "a"));
    }
  });

  it("comes back when it was told of before a send that worked was over", async () => {
    const page = await opened();
    page.get().setDraft("a", { ...PROMPT });
    const going = page.actions.steer("a");
    tell("sent", "returned");
    expect(rows(page)).toBeUndefined();
    await callsOf("sendToSession")[0].resolve("steered");
    await going;
    expect(rows(page)).toEqual([ROW]);
  });

  it("comes back though the same words failed once before", async () => {
    const page = await opened();
    page.get().setDraft("a", { ...PROMPT });
    const first = page.actions.steer("a");
    await callsOf("sendToSession")[0].reject("no");
    await first;
    const again = page.actions.sendAgain("a", "steer", rowId(page, "a"));
    await callsOf("sendToSession")[1].resolve("steered");
    await again;
    tell("sent", "returned");
    expect(rows(page)).toEqual([ROW]);
  });

  it("is one row when it is told again after a reload", async () => {
    await opened();
    tell("returned");
    const page = await opened();
    expect(rows(page)).toEqual([ROW]);
    tell("returned");
    expect(rows(page)).toEqual([ROW]);
  });

  it("stays away once the user removed it", async () => {
    const page = await opened();
    tell("returned");
    page.takeUnsent("a", rowId(page, "a"));
    tell("returned");
    expect(rows(page)).toBeUndefined();
  });

  it("leaves again once it was read after all, but not from the box", async () => {
    const page = await opened();
    tell("returned");
    tell("read");
    expect(page.get().drafts.a).toBeUndefined();
    tell("returned");
    page.editUnsent("a", rowId(page, "a"));
    tell("read");
    expect(page.get().drafts.a.text).toBe(PROMPT.text);
  });

  it("isn't given back when it was read before its send was over", async () => {
    const page = await opened();
    page.get().setDraft("a", { ...PROMPT });
    const going = page.actions.steer("a");
    tell("sent", "returned", "read");
    await callsOf("sendToSession")[0].resolve("steered");
    await going;
    expect(rows(page)).toBeUndefined();
  });

  it("stays in the queue when it went there", async () => {
    const page = await opened({
      ...RUNNING,
      queue: [{ id: "m1", prompt: PROMPT, at: 1 }],
    });
    tell("returned");
    expect(rows(page)).toBeUndefined();
  });

  it("says that the agent was stopped", async () => {
    const page = await opened({ ...RUNNING, phase: "stopping" });
    tell("returned");
    expect(rows(page)?.[0][0]).toBe("stopped");
  });
});

describe("a flagged message that the user took back", () => {
  const SENTENCE =
    "Claude's safety check flagged this, so it came back to you.";
  const own = (change: Partial<Prompt> = {}): Prompt => ({
    text: "Only the totals",
    attachments: [attachment("shot"), attachment("log")],
    comments: [comment(4)],
    context: [
      { type: "digest", title: "Earlier turns", body: "What was said" },
      issueBlock("#7"),
      { type: "goal", title: "Goal", body: "Another goal" },
    ],
    ...change,
  });
  const BACK = {
    text: "Only the totals",
    attachments: [attachment("shot"), attachment("log")],
    comments: [comment(4)],
    context: [issueBlock("#7")],
  };
  const NO_WORDS = own({
    text: "",
    attachments: [],
    comments: [],
    context: [],
  });
  const OWN_ROW = ["flagged", BACK.text, { id: "t1", agent: "claude" }];

  type SteerState = "read" | "returned" | "takenBack";
  const steerOf = (
    id: string,
    state: SteerState,
    change: { readIn?: string } = {},
  ) => ({
    type: "steer" as const,
    id,
    prompt: own({ text: `Words of ${id}`, attachments: [], comments: [] }),
    state,
    ...change,
  });
  const steerRow = (id: string, why = "flagged") => [
    why,
    `Words of ${id}`,
    { id, agent: "claude" },
  ];
  const tell = (...items: ReturnType<typeof steerOf>[]) => {
    for (const item of items)
      channelOf("a").emit({
        kind: "itemUpserted",
        turnId: item.id.split("/")[0],
        item,
      });
  };
  type End = Extract<PageEvent, { kind: "turnEnded" }>;
  const end = (change: Partial<End> = { takenBack: true }) =>
    channelOf("a").emit({
      kind: "turnEnded",
      turnId: "t1",
      outcome: "failed",
      withheld: "flagged",
      ...change,
    });

  const turnOf = (change: Partial<Turn> = {}, items: Item[] = []) =>
    running("t1", items, { agent: "claude", prompt: own(), ...change });
  const opened = async (...turns: Turn[]) => {
    const page = await loadList();
    await openOn(page, "a", {
      phase: "running",
      turns: turns.length > 0 ? turns : [turnOf()],
    });
    return page;
  };
  const draft = (page: Page) => page.get().drafts.a;
  const rows = (page: Page) =>
    draft(page)?.unsent?.map(({ why, text, steer }) => [why, text, steer]);
  /** `loadPage` makes every module anew. */
  const boxes = () => import("@/features/agent/composer/pending");

  it("is in the empty box as it was sent, once its turn has ended", async () => {
    const page = await opened();
    page.get().setDraft("a", { start: { model: "opus" } });
    end();
    expect(draft(page)).toMatchObject({ ...BACK, start: { model: "opus" } });
    expect(rows(page)).toBeUndefined();
    expect((await boxes()).boxAt("a").notice).toBe(SENTENCE);
  });

  it("goes over a box with nothing but spaces", async () => {
    const page = await opened();
    page.get().setDraft("a", { text: "  " });
    end();
    expect(draft(page).text).toBe(BACK.text);
    expect(rows(page)).toBeUndefined();
  });

  it("comes back when it is only a file", async () => {
    const page = await opened(
      turnOf({ prompt: { ...NO_WORDS, attachments: [attachment("shot")] } }),
    );
    end();
    expect(draft(page)).toMatchObject({
      text: "",
      attachments: [attachment("shot")],
    });
  });

  it.each([
    ["words", { text: "Typed meanwhile" }],
    ["only a file", { attachments: [attachment("mine")] }],
    ["only a comment", { comments: [comment(9)] }],
  ])("waits above a box that holds %s", async (_, mine) => {
    const page = await opened();
    page.get().setDraft("a", mine);
    const { unsent: _none, ...before } = draft(page);
    end();
    const { unsent, ...after } = draft(page);
    expect(after).toEqual(before);
    expect(rows(page)).toEqual([OWN_ROW]);
    expect(unsent?.[0]).toMatchObject(BACK);
    expect((await boxes()).boxAt("a").notice).toBeNull();
    expect(page.isJustFilled("a")).toBe(false);
  });

  it.each([
    ["an earlier prompt", { recalling: true }],
    ["a queued message", { editing: { id: "q", prompt: own(), at: 1 } }],
    ["the answer to a request", { aim: { request: "r1" } }],
    ["a file on its way", { files: [{ id: "f", label: "a.png" }] }],
    ["an issue on its way", { references: [{ id: "i", label: "#7" }] }],
  ])("waits above a box that is there for %s", async (_, state) => {
    const page = await opened();
    const { patchBox } = await boxes();
    patchBox("a", state);
    end();
    expect(draft(page).text).toBe("");
    expect(rows(page)).toEqual([OWN_ROW]);
  });

  it.each([
    ["ship it", "/goal ship it"],
    ["ship all of it", "ship it"],
  ])("says %s as its goal and comes back as %s", async (body, text) => {
    const page = await opened(
      turnOf({
        prompt: own({
          text: "ship it",
          context: [{ type: "goal", title: "Goal", body }],
        }),
      }),
    );
    end();
    expect(draft(page)).toMatchObject({ text, context: [] });
    expect(page.rowOfReturned("a", "t1")).toBeNull();
  });

  it("stays where it is when its turn ends without the mark", async () => {
    const page = await opened();
    end({});
    expect(draft(page)).toBeUndefined();
  });

  it("isn't looked for when a turn ends that wasn't flagged", async () => {
    const page = await opened();
    tell(steerOf("t1/m1", "takenBack"));
    end({ outcome: "done", withheld: undefined });
    expect(draft(page)).toBeUndefined();
  });

  it("isn't given back into a box that holds it already", async () => {
    const page = await opened();
    page.get().setDraft("a", BACK);
    end();
    expect(rows(page)).toBeUndefined();
  });

  it("says that the box filled by itself, for as long as a press can be late", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const page = await opened();
    expect(page.isJustFilled("a")).toBe(false);
    end();
    expect(page.isJustFilled("a")).toBe(true);
    vi.setSystemTime(Date.now() + 400);
    expect(page.isJustFilled("a")).toBe(false);
    page.get().setDraft("a", { ...EMPTY });
    const row = page.rowOfReturned("a", "t1");
    page.editUnsent("a", row ?? "");
    expect(draft(page)).toMatchObject(BACK);
    expect(page.isJustFilled("a")).toBe(false);
  });

  it("holds a press back only while the box has what was put there", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const change of [
      { text: `${BACK.text} ` },
      { attachments: [attachment("shot")] },
      { comments: [] },
    ]) {
      const page = await opened();
      end();
      expect(page.isJustFilled("a")).toBe(true);
      page.get().setDraft("a", change);
      expect(page.isJustFilled("a")).toBe(false);
      page.get().setDraft("a", EMPTY);
    }
  });

  it("finds the row of one that was in the box since, which has no id any more", async () => {
    const page = await opened(turnOf({ outcome: "failed", takenBack: true }));
    const other = { ...EMPTY, id: page.draftIdOf("a"), text: "Another" };
    page.returnDraft("a", other, { why: "failed" });
    page.editUnsent("a", page.rowOfReturned("a", "t1") ?? "");
    page.editUnsent("a", rowId(page, "a"));
    expect(draft(page).text).toBe("Another");
    expect(rows(page)).toEqual([["replaced", BACK.text, undefined]]);
    expect(draft(page).unsent?.[0]).toMatchObject(BACK);
    const row = page.rowOfReturned("a", "t1");
    expect(row).toBe(rowId(page, "a"));
    expect(rows(page)).toHaveLength(1);
    page.editUnsent("a", row ?? "");
    expect(draft(page)).toMatchObject(BACK);
    expect(rows(page)).toEqual([["replaced", "Another", undefined]]);
  });

  it("has a row again when it is asked for, and only one", async () => {
    const page = await opened(turnOf({ outcome: "failed", takenBack: true }));
    page.get().setDraft("a", { text: "Typed meanwhile" });
    const row = page.rowOfReturned("a", "t1");
    expect(rows(page)).toEqual([OWN_ROW]);
    expect(page.rowOfReturned("a", "t1")).toBe(row);
    page.editUnsent("a", row ?? "");
    expect(page.rowOfReturned("a", "t1")).toBeNull();
  });

  describe("sent while the agent worked", () => {
    it("waits above the box, and stays there when the box has words", async () => {
      const page = await opened();
      page.get().setDraft("a", { text: "Typed meanwhile" });
      tell(steerOf("t1/m1", "read"));
      tell(steerOf("t1/m1", "takenBack"));
      expect(rows(page)).toBeUndefined();
      end({});
      expect(draft(page).unsent?.[0].context).toEqual([issueBlock("#7")]);
      expect(draft(page).text).toBe("Typed meanwhile");
      expect(rows(page)).toEqual([steerRow("t1/m1")]);
    });

    it("gives the box the newest of two when the turn has ended", async () => {
      const page = await opened();
      tell(steerOf("t1/m1", "read"), steerOf("t1/m2", "read"));
      tell(steerOf("t1/m1", "takenBack"), steerOf("t1/m2", "takenBack"));
      expect(draft(page)).toBeUndefined();
      end({});
      expect(draft(page).text).toBe("Words of t1/m2");
      expect(rows(page)).toEqual([steerRow("t1/m1")]);
      expect((await boxes()).boxAt("a").notice).toBe(SENTENCE);
    });

    it("leaves the box to the turn's own message", async () => {
      const page = await opened();
      tell(steerOf("t1/m1", "takenBack"));
      end();
      expect(draft(page).text).toBe(BACK.text);
      expect(rows(page)).toEqual([steerRow("t1/m1")]);
    });

    it("waits below the turn's own message, in the order they were sent", async () => {
      const page = await opened();
      page.get().setDraft("a", { text: "Typed meanwhile" });
      tell(steerOf("t1/m1", "takenBack"), steerOf("t1/m2", "takenBack"));
      end();
      expect(rows(page)).toEqual([
        OWN_ROW,
        steerRow("t1/m1"),
        steerRow("t1/m2"),
      ]);
    });

    it("goes straight into the box, with no row above it on the way", async () => {
      const page = await opened();
      const drawn: unknown[] = [];
      // As React does: once what runs now is over.
      const stop = page.useAgentStore.subscribe(() =>
        queueMicrotask(() =>
          drawn.push([draft(page)?.text ?? "", rows(page) ?? []]),
        ),
      );
      tell(steerOf("t1/m1", "read"), steerOf("t1/m1", "takenBack"));
      await settle();
      channelOf("a").emit({ kind: "meterChanged", costUsd: 1 });
      await settle();
      expect(new Set(drawn.map((one) => JSON.stringify(one)))).toEqual(
        new Set(['["",[]]']),
      );
      drawn.length = 0;
      end({});
      await settle();
      stop();
      expect(new Set(drawn.map((one) => JSON.stringify(one)))).toEqual(
        new Set(['["Words of t1/m1",[]]']),
      );
    });

    it("stays above the box when its own send was still open", async () => {
      const page = await opened();
      page.get().setDraft("a", {
        text: "Words of t1/m1",
        context: [issueBlock("#7")],
      });
      const going = page.actions.steer("a");
      tell(steerOf("t1/m1", "read"), steerOf("t1/m1", "takenBack"));
      end({});
      expect(draft(page)).toBeUndefined();
      await callsOf("sendToSession")[0].resolve("steered");
      await going;
      expect(draft(page).text).toBe("");
      expect(rows(page)).toEqual([steerRow("t1/m1")]);
    });

    it("fills the box after a turn of Claude's own that read it", async () => {
      const readIn = { readIn: "t2" };
      const page = await opened(
        turnOf({ outcome: "done" }, [steerOf("t1/m1", "read", readIn)]),
        running("t2", [], {
          agent: "claude",
          trigger: "agent",
          prompt: NO_WORDS,
        }),
      );
      tell(steerOf("t1/m1", "takenBack", readIn));
      expect(rows(page)).toBeUndefined();
      end({ turnId: "t2", takenBack: true });
      expect(draft(page).text).toBe("Words of t1/m1");
      expect(rows(page)).toBeUndefined();
    });

    it("stays above the box when no agent ever read it", async () => {
      const page = await opened();
      tell(steerOf("t1/m1", "returned"));
      end({});
      expect(draft(page).text).toBe("");
      expect(rows(page)).toEqual([steerRow("t1/m1", "unread")]);
    });

    /** The message as it was sent, and the queue with the copy the user rewrote there. */
    const rewritten = (state: SteerState) => {
      const item = steerOf("t1/m1", state);
      item.prompt.attachments = [attachment("shot")];
      const prompt = own({ text: "Other words", attachments: [] });
      return { item, queue: [{ id: "m1", prompt, at: 1 }] };
    };

    it("comes back as it was sent although a rewritten copy waits in the queue", async () => {
      const page = await opened();
      const { item, queue } = rewritten("takenBack");
      channelOf("a").emit({ kind: "queueChanged", queue });
      page.get().setDraft("a", { text: "Typed meanwhile" });
      tell(item);
      end({});
      expect(rows(page)).toEqual([steerRow("t1/m1")]);
      expect(draft(page).unsent?.[0].attachments).toEqual([attachment("shot")]);
      expect(page.get().open.a.queue).toEqual(queue);
    });

    it("stays in the queue when the same words wait there", async () => {
      const page = await opened();
      const item = steerOf("t1/m1", "takenBack");
      const queue = [{ id: "m1", prompt: item.prompt, at: 1 }];
      channelOf("a").emit({ kind: "queueChanged", queue });
      tell(item);
      end({});
      expect(draft(page)).toBeUndefined();
    });

    it("is what the user made of it in the queue when no agent read it", async () => {
      const page = await opened();
      const { item, queue } = rewritten("returned");
      channelOf("a").emit({ kind: "queueChanged", queue });
      tell(item);
      end({});
      expect(draft(page)).toBeUndefined();
    });

    describe("into a turn that ended before its send was over", () => {
      const WORDS = {
        text: "Words of t1/m1",
        attachments: [attachment("shot")],
        context: [issueBlock("#7")],
      };
      // That send leaves the words in the box until its answer.
      const sentBefore = async () => {
        const page = await opened();
        page.get().setDraft("a", WORDS);
        const going = page.actions.steerBefore("a");
        const files = { prompt: own({ ...WORDS, comments: [] }) };
        tell({ ...steerOf("t1/m1", "read"), ...files });
        tell({ ...steerOf("t1/m1", "takenBack"), ...files });
        end({});
        expect(draft(page)).toMatchObject(WORDS);
        expect(rows(page)).toBeUndefined();
        return { page, going };
      };

      it("waits above the box that its send has emptied", async () => {
        const { page, going } = await sentBefore();
        await callsOf("sendToSession")[0].resolve("steered");
        await going;
        expect(draft(page)).toMatchObject({ text: "", attachments: [] });
        expect(rows(page)).toEqual([steerRow("t1/m1")]);
        expect(draft(page).unsent?.[0]).toMatchObject(WORDS);
      });

      it("stays in the box when its send failed", async () => {
        const { page, going } = await sentBefore();
        await callsOf("sendToSession")[0].reject("no");
        await going;
        expect(draft(page)).toMatchObject(WORDS);
        expect(rows(page)).toBeUndefined();
      });
    });

    it("isn't there twice when its own send gave it back", async () => {
      const page = await opened();
      page.get().setDraft("a", { text: "Words of t1/m1" });
      page.get().setDraft("a", { context: [issueBlock("#7")] });
      const going = page.actions.steer("a");
      tell(steerOf("t1/m1", "read"));
      await callsOf("sendToSession")[0].reject("no");
      await going;
      tell(steerOf("t1/m1", "takenBack"));
      page.get().setDraft("a", { text: "Typed meanwhile" });
      end({});
      expect(rows(page)).toEqual([["failed", "Words of t1/m1", undefined]]);
    });

    it("isn't given back into a box that holds it already", async () => {
      const page = await opened();
      tell(steerOf("t1/m1", "returned"));
      page.editUnsent("a", rowId(page, "a"));
      tell(steerOf("t1/m1", "read"), steerOf("t1/m1", "takenBack"));
      end({});
      expect(draft(page).text).toBe("Words of t1/m1");
      expect(rows(page)).toBeUndefined();
    });
  });

  describe("in a window that only watches", () => {
    const ENTRY = "gd-agent-draft:a";
    const stored = () => localStorage.getItem(ENTRY);
    const typedThere = JSON.stringify({
      at: Date.now(),
      draft: { ...EMPTY, id: "d", text: "Typed there" },
    });
    const watches = async (...turns: Turn[]) => {
      const page = await loadList([summary("a", { heldElsewhere: true })]);
      await openOn(page, "a", {
        phase: "running",
        heldElsewhere: true,
        turns,
      });
      return page;
    };
    const takesBack = () => {
      tell(steerOf("t1/m1", "read"), steerOf("t1/m1", "takenBack"));
      end();
      // Writes what waits to be stored.
      window.dispatchEvent(new Event("pagehide"));
    };
    const ENDED = turnOf({ outcome: "failed", takenBack: true }, [
      steerOf("t1/m1", "takenBack"),
    ]);

    it.each([
      ["nothing", null],
      ["what was typed there", typedThere],
    ])(
      "changes no draft when the turn ends, with %s stored",
      async (_, entry) => {
        const page = await watches(turnOf());
        // The window that drives wrote it since.
        if (entry) localStorage.setItem(ENTRY, entry);
        takesBack();
        expect(draft(page)).toBeUndefined();
        expect(stored()).toBe(entry);
        expect((await boxes()).boxAt("a").notice).toBeNull();
        expect(page.isJustFilled("a")).toBe(false);
      },
    );

    it("leaves a draft that it has read alone, too", async () => {
      localStorage.setItem(ENTRY, typedThere);
      const page = await watches(turnOf());
      const before = draft(page);
      expect(before.text).toBe("Typed there");
      takesBack();
      expect(draft(page)).toBe(before);
      expect(stored()).toBe(typedThere);
    });

    it.each([
      ["nothing", null],
      ["what was typed there", typedThere],
    ])(
      "changes no draft when a message comes back unread, with %s stored",
      async (_, entry) => {
        const page = await watches(turnOf());
        if (entry) localStorage.setItem(ENTRY, entry);
        tell(steerOf("t1/m1", "returned"));
        window.dispatchEvent(new Event("pagehide"));
        expect(draft(page)).toBeUndefined();
        expect(stored()).toBe(entry);
      },
    );

    it("keeps the row of one that was read after all", async () => {
      const row = {
        ...EMPTY,
        id: "r",
        draftId: "d",
        text: "Words of t1/m1",
        why: "unread",
        steer: { id: "t1/m1", agent: "claude" },
      };
      const entry = JSON.stringify({
        at: Date.now(),
        draft: { ...EMPTY, id: "d", text: "Typed there", unsent: [row] },
      });
      localStorage.setItem(ENTRY, entry);
      const page = await watches(turnOf());
      const before = draft(page);
      expect(rows(page)).toEqual([steerRow("t1/m1", "unread")]);
      tell(steerOf("t1/m1", "read"));
      window.dispatchEvent(new Event("pagehide"));
      expect(draft(page)).toBe(before);
      expect(stored()).toBe(entry);
    });

    it("puts what comes back above the other one's words as it takes over", async () => {
      const page = await watches(turnOf({ outcome: "done" }));
      localStorage.setItem(ENTRY, typedThere);
      const { capabilities } = page.get().open.a;
      channelOf("a").emit({
        kind: "connectionChanged",
        capabilities,
        heldElsewhere: false,
      });
      tell(steerOf("t1/m1", "returned"));
      // The list hears of it last.
      emit({ kind: "upserted", summary: summary("a") });
      window.dispatchEvent(new Event("pagehide"));
      expect(draft(page).text).toBe("Typed there");
      expect(rows(page)).toEqual([steerRow("t1/m1", "unread")]);
      expect(stored()).toContain("Typed there");
      expect(stored()).toContain("Words of t1/m1");
    });

    it("has it from the other one's draft once it takes over", async () => {
      const page = await watches(turnOf());
      takesBack();
      const filled = { ...EMPTY, id: "d", text: BACK.text };
      localStorage.setItem(
        ENTRY,
        JSON.stringify({ at: Date.now(), draft: filled }),
      );
      emit({ kind: "upserted", summary: summary("a") });
      await settle();
      await channelOf("a").open({ turns: [ENDED] });
      expect(draft(page).text).toBe(BACK.text);
      expect(rows(page)).toBeUndefined();
    });

    it("can get it back in the conversation once it takes over", async () => {
      const page = await watches(turnOf());
      takesBack();
      emit({ kind: "upserted", summary: summary("a") });
      await settle();
      await channelOf("a").open({ turns: [ENDED] });
      expect(draft(page)).toBeUndefined();
      const [item] = ENDED.items;
      if (item.type !== "steer") throw new Error("no message");
      expect(page.rowOfReturned("a", "t1", item)).not.toBeNull();
      expect(page.rowOfReturned("a", "t1")).not.toBeNull();
      expect(rows(page)).toEqual([steerRow("t1/m1"), OWN_ROW]);
    });
  });

  describe("told more than once", () => {
    it("is in the box once, and not again after the user emptied it", async () => {
      const page = await opened();
      end();
      end();
      expect(draft(page)).toMatchObject(BACK);
      expect(rows(page)).toBeUndefined();
      page.get().setDraft("a", EMPTY);
      end();
      expect(draft(page)).toBeUndefined();
    });

    it("is one row above the box, and stays away once removed", async () => {
      const page = await opened();
      page.get().setDraft("a", { text: "Typed meanwhile" });
      const again = steerOf("t1/m1", "takenBack");
      tell(again, again);
      expect(rows(page)).toBeUndefined();
      end();
      end();
      expect(rows(page)).toEqual([OWN_ROW, steerRow("t1/m1")]);
      page.takeUnsent("a", rowId(page, "a"));
      page.takeUnsent("a", rowId(page, "a"));
      tell(again);
      end();
      expect(rows(page)).toBeUndefined();
      expect(draft(page).text).toBe("Typed meanwhile");
    });

    it("gives nothing back after a reload", async () => {
      const steer = steerOf("t1/m1", "takenBack");
      const before = await opened();
      tell(steer);
      end();
      expect(rows(before)).toEqual([steerRow("t1/m1")]);
      before.takeUnsent("a", rowId(before, "a"));
      before.get().setDraft("a", EMPTY);
      const page = await opened(
        turnOf({ outcome: "failed", takenBack: true }, [steer]),
      );
      expect(draft(page)).toBeUndefined();
      tell(steer);
      end();
      expect(draft(page)).toBeUndefined();
    });
  });
});

describe("changes that show at once", () => {
  const pinned = (page: Page) => page.get().summaries.a.pinned;

  it("shows a pin before the answer, and takes it back when refused", async () => {
    const page = await loadList();
    const done = page.actions.configure("a", { pinned: true });
    expect(pinned(page)).toBe(true);
    await callsOf("configureSession")[0].reject("held");
    expect(await done).toBeNull();
    expect(pinned(page)).toBe(false);
    expect(toasts.error.mock.calls).toEqual([["held"]]);
  });

  it("ends as the newest of two pins, whichever answers last", async () => {
    const page = await loadList();
    void page.actions.configure("a", { pinned: true });
    void page.actions.configure("a", { pinned: false });
    const [on, off] = callsOf("configureSession");
    expect(pinned(page)).toBe(false);
    await off.resolve(DONE);
    expect(pinned(page)).toBe(false);
    await on.reject();
    expect(pinned(page)).toBe(false);
  });

  it("falls back to the older change when the newer one fails", async () => {
    const page = await loadList();
    void page.actions.configure("a", { pinned: true, title: "Older" });
    void page.actions.configure("a", { title: "Newer" });
    const [older, newer] = callsOf("configureSession");
    await newer.reject();
    expect(page.get().summaries.a).toMatchObject({
      title: "Older",
      pinned: true,
    });
    await older.resolve(DONE);
    expect(page.get().summaries.a.title).toBe("Older");
  });

  it("doesn't flicker on an older report", async () => {
    const page = await loadList();
    void page.actions.configure("a", { pinned: true, settledAt: 5 });
    emit({ kind: "upserted", summary: working("a", { snoozedUntil: 9 }) });
    expect(page.get().summaries.a).toMatchObject({
      pinned: true,
      settledAt: 5,
      snoozedUntil: 9,
      phase: "running",
    });
    await callsOf("configureSession")[0].resolve(DONE);
    expect(pinned(page)).toBe(true);
    void page.actions.configure("a", { settledAt: null });
    expect(page.get().summaries.a.settledAt).toBeUndefined();
  });

  it("leaves the other settings to the backend", async () => {
    const page = await loadList();
    const before = page.get().summaries.a;
    const done = page.actions.configure("a", { agent: "codex", model: "x" });
    expect(page.get().summaries.a).toEqual(before);
    await callsOf("configureSession")[0].resolve({
      now: [],
      nextTurn: ["agent"],
    });
    expect(await done).toEqual({ now: [], nextTurn: ["agent"] });
  });

  it("marks a session as read up to everything so far, without opening it", async () => {
    const page = await loadList([summary("a", { unread: true })]);
    const read = page.actions.markRead("a");
    expect(page.get().summaries.a.unread).toBe(false);
    expect(callsOf("configureSession")[0].args).toEqual([
      "a",
      { seenSeq: Number.MAX_SAFE_INTEGER },
    ]);
    expect(fake.channels).toEqual([]);
    await callsOf("configureSession")[0].resolve(DONE);
    expect(await read).toBe(true);
  });
});

/** What the engine answers to a Keep that worked. */
const KEPT = {
  branch: "gd/session/a",
  head: "h",
  joined: false,
  warning: null,
};
const JOIN = { title: "T", description: "D", of: OF };
/** The engine has the Keep. */
const isAsked = () =>
  vi.waitFor(() => expect(callsOf("keepSessionAs")).toHaveLength(1));
const PLAIN = { wish: {}, discardOthers: false };

/** What the Keep dialog shows of a look; "" when there is nothing to read. */
const wordsOf = (ask: KeepAsk, id: string, discardOthers: boolean) =>
  [
    keepLoss(ask.ignored, ask.isNews),
    ...(discardOthers && ask.others.length > 0
      ? [
          `${discardOthersLabel(ask.others.length)}.`,
          othersGo({
            count: ask.others.length,
            named: [],
            beside: ask.beside,
            aside: ask.aside,
            ignored: {
              names: ask.said.flatMap((one) =>
                one.id === id ? [] : one.names,
              ),
              more: 0,
              isUnsure: ask.said.some((one) => one.id !== id && one.isUnsure),
            },
            isNews: false,
          }),
        ]
      : []),
  ]
    .filter(Boolean)
    .join(" ");

/** The user's part of a Keep, and the dialog's: looks, reads what there is to read (see
 *  `answerPrompts`), presses, and does so again for every look that comes back. Says a failure,
 *  and answers once the others are discarded that are answered at once. */
async function press(
  page: Page,
  id: string,
  {
    squash = false,
    discardOthers = false,
  }: { squash?: boolean; discardOthers?: boolean },
): Promise<boolean> {
  const { lookToKeep, keep, keepTitle, ownBusy, toastFailed } = page.actions;
  const isKept = await ownBusy(id, "keep", async () => {
    let ask = await lookToKeep(id);
    let wish = squash ? { join: JOIN } : {};
    while (ask) {
      const body = wordsOf(ask, id, discardOthers);
      const question = { title: keepTitle(id), body, confirmLabel: "Keep" };
      if (body && !(await page.useConfirm.getState().ask(question)))
        return false;
      const how = { wish, discardOthers };
      const answer = await keep(id, how, { ...ask, wasAsked: true });
      if (answer.type === "kept") return true;
      if (answer.type === "refused") {
        if (answer.error !== null)
          toastFailed(COMMIT_REFUSED, wish, answer.error);
        return false;
      }
      ask = answer.ask;
      if (ask.filesOnly) wish = {};
    }
    return false;
  });
  if (isKept) {
    await new Promise((resolve) => setTimeout(resolve));
    for (let i = 0; i < 5; i++) await settle();
  }
  return isKept ?? false;
}

describe("keep", () => {
  const FOLDER = "C:/worktrees/a";

  it("stops what runs, keeps, forgets and lets go, in that order", async () => {
    const page = await loadList();
    const kept = press(page, "a", { squash: true });
    expect(page.get().busy).toEqual({ a: "keep" });
    expect(await page.actions.discard("a")).toBe(false);
    await isAsked();
    expect(callsOf("keepSessionAs")[0].args).toEqual([
      "a",
      { join: JOIN },
      { names: [], key: "" },
    ]);
    await callsOf("keepSessionAs")[0].resolve({
      ...KEPT,
      branch: "fix/upload",
      warning: "Its remote wasn't told.",
    });
    expect(await kept).toBe(true);
    expect(order()).toEqual([
      `release ${FOLDER}`,
      "keepSessionAs",
      "forget",
      "done",
    ]);
    expect(toasts.success.mock.calls).toEqual([["Kept on branch fix/upload"]]);
    expect(toasts.info.mock.calls).toEqual([["Its remote wasn't told."]]);
    expect(page.get().busy).toEqual({});
  });

  it("lets go without forgetting when it fails", async () => {
    const page = await loadList();
    const kept = press(page, "a", { squash: false });
    await isAsked();
    await callsOf("keepSessionAs")[0].reject("dirty");
    expect(await kept).toBe(false);
    expect(order()).toEqual([`release ${FOLDER}`, "keepSessionAs", "done"]);
    expect(toasts.error.mock.calls).toEqual([["dirty"]]);
  });

  it.each([
    ["a hook that refused the one commit", true, 1, true],
    ["a removal that failed after it", true, 128, false],
    ["a removal without one", false, 1, false],
  ])("says what %s means for the work", async (_, squash, code, isRefused) => {
    const page = await loadList();
    const kept = press(page, "a", { squash });
    await isAsked();
    const error = {
      kind: "git",
      code,
      message: "drive hook: commit refused",
      stderr: "drive hook: commit refused",
    };
    await callsOf("keepSessionAs")[0].reject(error);
    expect(await kept).toBe(false);
    expect(page.get().busy).toEqual({});
    if (isRefused) {
      expect(toasts.error).not.toHaveBeenCalled();
      expect(toasts.composed.mock.calls).toEqual([
        [
          {
            title: "Nothing was kept: Git refused the commit.",
            description: "drive hook: commit refused",
            errors: [error],
          },
        ],
      ]);
    } else expect(toasts.error.mock.calls).toEqual([[error]]);
  });

  it("stops nothing when git is certain to refuse", async () => {
    const locked = { kind: "git", message: "fatal: cannot remove a locked" };
    refusal.mockResolvedValue(locked);
    const page = await loadList();
    expect(await press(page, "a", { squash: false })).toBe(false);
    expect(refusal).toHaveBeenCalledWith(REPO, FOLDER);
    expect(order()).toEqual([]);
    expect(toasts.error.mock.calls).toEqual([[locked]]);
  });

  it.each([
    [
      "is on another branch",
      { name: "main" },
      {},
      [],
      "is on the branch main, not on gd/session/a. Switch it back, then keep it.",
    ],
    [
      "is on no branch",
      { name: null },
      {},
      [],
      "is on no branch, not on gd/session/a. Switch it back, then keep it.",
    ],
    [
      "is rebasing",
      { name: null },
      { rebasing: true },
      [],
      "is in the middle of a rebase, so it can't be kept yet. Ask the agent to finish or cancel the rebase, or do it yourself, then keep it.",
    ],
    [
      "is merging",
      { name: "gd/session/a" },
      { merging: true },
      [],
      "is in the middle of a merge, so it can't be kept yet. Ask the agent to finish or cancel the merge, or do it yourself, then keep it.",
    ],
    [
      "has conflicts",
      { name: "gd/session/a" },
      { merging: true },
      [{ path: "a", staged: null, unstaged: "conflicted" }],
      "has conflicts in 1 file, so it can't be kept yet. Ask the agent to finish, or resolve them yourself, then keep it.",
    ],
  ])(
    "stops nothing when the folder %s",
    async (_, branch, operation, entries, why) => {
      gitStatus.mockResolvedValue({ branch, entries });
      gitOpState.mockResolvedValue({ ...NO_OPERATION, ...operation });
      const page = await loadList();
      for (const squash of [true, false])
        expect(await press(page, "a", { squash })).toBe(false);
      const refused = [
        { kind: "command", message: `This session's folder ${why}` },
      ];
      expect(toasts.error.mock.calls).toEqual([refused, refused]);
      expect(order()).toEqual([]);
    },
  );

  describe("once the engine has settled the branch", () => {
    const ALL = { squash: false };
    const DIRTY = {
      locked: false,
      lockReason: null,
      submodules: false,
      dirty: true,
    };

    it("goes by the name that a terminal gave it", async () => {
      const page = await loadList();
      const moves = vi.fn();
      page.useUiStore.setState({ migrateCommitDraft: moves });
      gitStatus.mockResolvedValue({ branch: { name: "fix/new" }, entries: [] });
      fake.settles = async () => settledAs("fix/new");
      fake.answers = { keepSessionAs: { ...KEPT, branch: "fix/new" } };
      expect(await press(page, "a", ALL)).toBe(true);
      expect(toasts.error).not.toHaveBeenCalled();
      expect(moves.mock.calls).toEqual([[REPO, "gd/session/a", "fix/new"]]);
    });

    it.each([
      [
        "what a join that was cut off left staged",
        { path: "a", staged: "modified", unstaged: null },
      ],
      [
        "edits that it commits first",
        { path: "a", staged: null, unstaged: "modified" },
      ],
    ])("doesn't count %s as lost", async (_, entry) => {
      const page = await loadList();
      const edits = (entries: object[]) => {
        gitStatus.mockResolvedValue({
          branch: { name: "gd/session/a" },
          entries,
        });
        refusal.mockResolvedValue(
          entries.length > 0 ? worktreeRemoveRefusalError(FOLDER, DIRTY) : null,
        );
      };
      edits([entry]);
      fake.settles = async (id) => {
        edits([]);
        return settledAs(`gd/session/${id}`);
      };
      fake.answers = { keepSessionAs: KEPT };
      expect(await press(page, "a", ALL)).toBe(true);
      expect(toasts.error).not.toHaveBeenCalled();
    });

    it.each<[string, () => void]>([
      [
        "can't be read",
        () => void commits.mockRejectedValue(new Error("no answer")),
      ],
      [
        "aren't known",
        () =>
          void commits.mockResolvedValue({ ...OF, tip: "", whyNot: "unknown" }),
      ],
      [
        "have nothing staged any more",
        () => void commits.mockResolvedValue({ ...OF, whyNot: null }),
      ],
    ])("leaves commits that %s to the engine", async (_, set) => {
      const page = await loadList();
      set();
      fake.answers = { keepSessionAs: KEPT };
      const join = { ...JOIN, of: { ...OF, staged: "s1" } };
      const look = await page.actions.lookToKeep("a");
      const how = { wish: { join }, discardOthers: false };
      expect(await page.actions.keep("a", how, look)).toMatchObject({
        type: "kept",
      });
    });

    const ENGINE = {
      kind: "command",
      message: "Its branch stays as it is. Look at it, then try again.",
    };
    const LOST = [{ path: "a", staged: null, unstaged: "modified" }];
    it.each<[string, string, object, object[], string | null]>([
      [
        "a merge",
        "gd/session/a",
        { merging: true },
        [],
        "is in the middle of a merge, so it can't be kept yet. Ask the agent to finish or cancel the merge, or do it yourself, then keep it.",
      ],
      [
        "conflicts",
        "gd/session/a",
        { merging: true },
        [{ path: "a", staged: null, unstaged: "conflicted" }],
        "has conflicts in 1 file, so it can't be kept yet. Ask the agent to finish, or resolve them yourself, then keep it.",
      ],
      [
        "another branch",
        "main",
        {},
        [],
        "is on the branch main, not on gd/session/a. Switch it back, then keep it.",
      ],
      ["a healthy folder", "gd/session/a", {}, [], null],
      ["files that aren't committed", "gd/session/a", {}, LOST, null],
    ])(
      "says it in Keep's own words where the engine refuses over %s",
      async (_, name, operation, entries, why) => {
        const page = await loadList();
        gitStatus.mockResolvedValue({ branch: { name }, entries });
        gitOpState.mockResolvedValue({ ...NO_OPERATION, ...operation });
        refusal.mockResolvedValue(worktreeRemoveRefusalError(FOLDER, DIRTY));
        fake.settles = () => Promise.reject(ENGINE);
        expect(await press(page, "a", ALL)).toBe(false);
        expect(toasts.error.mock.calls).toEqual([
          [
            why === null
              ? ENGINE
              : { kind: "command", message: `This session's folder ${why}` },
          ],
        ]);
        expect(order()).toEqual([]);
      },
    );

    it("goes by a new name that the engine noted before it refused", async () => {
      const page = await loadList();
      gitStatus.mockResolvedValue({ branch: { name: "fix/new" }, entries: [] });
      fake.settles = async () => {
        emit({
          kind: "upserted",
          summary: summary("a", {
            workspace: { ...worktree("a"), branch: "fix/new" },
          }),
        });
        throw ENGINE;
      };
      expect(await press(page, "a", ALL)).toBe(false);
      expect(toasts.error.mock.calls).toEqual([[ENGINE]]);
    });

    it("says why that failed, and stops nothing", async () => {
      const page = await loadList();
      const why = { kind: "command", message: "It is in a merge." };
      fake.settles = () => Promise.reject(why);
      expect(await press(page, "a", ALL)).toBe(false);
      expect(toasts.error.mock.calls).toEqual([[why]]);
      expect(order()).toEqual([]);
      expect(page.get().busy).toEqual({});
    });

    it("keeps nothing that went back to work meanwhile", async () => {
      const page = await loadList();
      fake.settles = async (id) => {
        emit({ kind: "upserted", summary: working(id) });
        return settledAs(`gd/session/${id}`);
      };
      expect(await press(page, "a", ALL)).toBe(false);
      expect(order()).toEqual([]);
    });

    it("leaves the branch alone in a folder that is only partly there", async () => {
      const page = await loadList([
        summary("a", { removingSince: 1, removingBy: "halfGone" }),
      ]);
      fake.settles = vi.fn();
      fake.answers = { keepSessionAs: KEPT };
      expect(await press(page, "a", ALL)).toBe(true);
      expect(fake.settles).not.toHaveBeenCalled();
    });
  });

  it("leaves a cherry-pick on the session's own branch to the engine", async () => {
    gitOpState.mockResolvedValue({ ...NO_OPERATION, cherryPicking: true });
    const page = await loadList();
    fake.answers = { keepSessionAs: KEPT };
    expect(await press(page, "a", { squash: true })).toBe(true);
  });

  describe("over files that no commit has", () => {
    const isNew = (path: string) => ({
      path,
      staged: null,
      unstaged: "untracked",
    });
    const attempt = async (entries: object[] | null, squash = false) => {
      refusal.mockResolvedValue(
        worktreeRemoveRefusalError(FOLDER, {
          locked: false,
          lockReason: null,
          submodules: false,
          dirty: true,
        }),
      );
      if (entries)
        gitStatus.mockResolvedValue({
          branch: { name: "gd/session/a" },
          entries,
        });
      else gitStatus.mockRejectedValue(new Error("no"));
      const page = await loadList();
      fake.answers = { keepSessionAs: KEPT };
      return press(page, "a", { squash });
    };

    const STAGED = { path: "c", staged: "modified", unstaged: null };
    it("stops nothing for one commit that would leave some behind", async () => {
      expect(await attempt([isNew("notes.txt"), STAGED], true)).toBe(false);
      expect(toasts.error.mock.calls).toEqual([
        [
          {
            kind: "command",
            message:
              "1 file isn't committed in this session's folder, and keeping it would delete that file. Commit or discard it first.",
          },
        ],
      ]);
      expect(order()).toEqual([]);
    });

    it("takes what is staged into the one commit", async () => {
      expect(await attempt([STAGED], true)).toBe(true);
      expect(callsOf("keepSessionAs")).toEqual([]);
      expect(fake.log).toContain("keepSessionAs");
    });

    it.each([
      [
        "one",
        [isNew("notes.txt"), isNew("tmp/NUL")],
        "1 file isn't committed in this session's folder, and keeping it would delete that file. Commit or discard it first.",
      ],
      [
        "several, a rename as two",
        [
          isNew("notes.txt"),
          { path: "b", origPath: "a", staged: "renamed", unstaged: null },
        ],
        "3 files aren't committed in this session's folder, and keeping it would delete them. Commit or discard them first.",
      ],
    ])(
      "counts them in the engine's words, stopping nothing: %s",
      async (_, entries, message) => {
        expect(await attempt(entries)).toBe(false);
        expect(gitStatus).toHaveBeenCalledWith(FOLDER);
        expect(toasts.error.mock.calls).toEqual([
          [{ kind: "command", message }],
        ]);
        expect(order()).toEqual([]);
      },
    );

    it.each([
      ["only what the engine throws away", [isNew("nul")]],
      ["what can't be counted", null],
    ])("leaves %s to the engine", async (_, entries) => {
      expect(await attempt(entries)).toBe(true);
      expect(toasts.error).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["background work", { background: true }, []],
    [
      "a side chat that works",
      {},
      [
        working("chat", {
          workspace: NO_WORKSPACE,
          links: [{ type: "sideOf", sessionId: "a" }],
        }),
      ],
    ],
  ])("stops nothing for %s, and says so", async (_, change, others) => {
    const page = await loadList([summary("a", change), ...others]);
    const asked = answerPrompts(page, true);
    expect(await press(page, "a", { squash: true })).toBe(false);
    expect(await page.actions.discard("a")).toBe(false);
    expect(asked).toEqual([]);
    expect(order()).toEqual([]);
    expect(toasts.info).toHaveBeenCalledTimes(2);
  });

  it("writes nothing when the session went back to work meanwhile", async () => {
    const page = await loadList();
    shells.releaseFolder.mockImplementationOnce(async () => {
      emit({ kind: "upserted", summary: working("a") });
      return { forget: vi.fn(), done: () => void fake.log.push("done") };
    });
    expect(await press(page, "a", { squash: true })).toBe(false);
    expect(order()).toEqual(["done"]);
  });

  it("is only for a resting worktree session", async () => {
    const page = await loadList([
      summary("a", { workspace: NO_WORKSPACE }),
      summary("b", { heldElsewhere: true }),
      working("c"),
      summary("d", { kept: true }),
    ]);
    for (const id of ["a", "b", "c", "d", "missing"])
      expect(await press(page, id, { squash: false })).toBe(false);
    expect(order()).toEqual([]);
  });

  it("then discards the resting ones of its group, once asked", async () => {
    const arm = { groupId: "g" };
    const page = await loadList([
      summary("a", arm),
      summary("b", arm),
      working("c", arm),
      summary("d", { ...arm, kept: true }),
      summary("e", { ...arm, heldElsewhere: true }),
      summary("f", { ...arm, workspace: NO_WORKSPACE }),
      summary("g"),
    ]);
    fake.answers = { keepSessionAs: KEPT, discardSession: DISCARDED };
    const asked = answerPrompts(page, true);
    expect(await press(page, "a", { squash: false, discardOthers: true })).toBe(
      true,
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("Discard the 2 other sessions on this task.");
    expect(toasts.info).not.toHaveBeenCalled();
    expect(order().slice(4)).toEqual([
      "release C:/worktrees/b",
      "discardSession",
      "forget",
      "done",
      "discardSession",
      "end shell",
    ]);
  });

  it("discards none when the keep failed", async () => {
    const page = await loadList([
      summary("a", { groupId: "g" }),
      summary("b", { groupId: "g" }),
    ]);
    answerPrompts(page, true);
    const kept = press(page, "a", { squash: true, discardOthers: true });
    await isAsked();
    await callsOf("keepSessionAs")[0].reject();
    expect(await kept).toBe(false);
    expect(order()).not.toContain("discardSession");
  });

  describe("and discard others", () => {
    const arm = { groupId: "g" };
    const last = (endedAt: number) =>
      ({ outcome: "done", access: "edit", endedAt }) as const;
    const discarded = () =>
      order()
        .filter((line) => line.startsWith("release "))
        .map((line) => line.slice("release C:/worktrees/".length))
        .slice(1);
    const keepOver = (page: Page) =>
      press(page, "a", { squash: false, discardOthers: true });

    it("leaves one that finished after the question", async () => {
      const page = await loadList([
        summary("a", arm),
        summary("b", arm),
        working("c", arm),
      ]);
      fake.answers = { discardSession: DISCARDED };
      const asked = answerPrompts(page, true);
      const kept = keepOver(page);
      await isAsked();
      emit({ kind: "upserted", summary: summary("c", arm) });
      await callsOf("keepSessionAs")[0].resolve(KEPT);
      expect(await kept).toBe(true);
      expect(asked[0]).toContain("Discard the other session on this task.");
      expect(discarded()).toEqual(["b"]);
      // The question never spoke of it.
      expect(toasts.info).not.toHaveBeenCalled();
    });

    it.each<[string, () => void]>([
      [
        "had a turn more",
        () =>
          emit({
            kind: "upserted",
            summary: summary("c", { ...arm, last: last(9) }),
          }),
      ],
      [
        "works again",
        () => emit({ kind: "upserted", summary: working("c", arm) }),
      ],
      [
        "was kept",
        () =>
          emit({
            kind: "upserted",
            summary: summary("c", { ...arm, kept: true }),
          }),
      ],
      [
        "has a side chat more",
        () =>
          emit({
            kind: "upserted",
            summary: summary("chat", {
              workspace: NO_WORKSPACE,
              links: [{ type: "sideOf", sessionId: "c" }],
            }),
          }),
      ],
    ])("leaves one that %s since, and says so", async (_, change) => {
      const page = await loadList(
        ["a", "b", "c"].map((id) => summary(id, arm)),
      );
      fake.answers = { discardSession: DISCARDED };
      const asked = answerPrompts(page, true);
      const kept = keepOver(page);
      await isAsked();
      change();
      await callsOf("keepSessionAs")[0].resolve(KEPT);
      expect(await kept).toBe(true);
      expect(asked[0]).toContain("Discard the 2 other sessions");
      expect(discarded()).toEqual(["b"]);
      expect(toasts.info.mock.calls).toEqual([[ONE_STAYED]]);
    });

    it("leaves one that had a turn while its folder was let go of", async () => {
      const page = await loadList([summary("a", arm), summary("b", arm)]);
      fake.answers = { keepSessionAs: KEPT, discardSession: DISCARDED };
      answerPrompts(page, true);
      const release = shells.releaseFolder.getMockImplementation();
      shells.releaseFolder.mockImplementation(async (folder: string) => {
        if (folder.endsWith("b"))
          emit({
            kind: "upserted",
            summary: summary("b", { ...arm, last: last(9) }),
          });
        return release?.(folder);
      });
      expect(await keepOver(page)).toBe(true);
      expect(order()).not.toContain("discardSession");
      expect(toasts.info).toHaveBeenCalledTimes(1);
    });

    it("counts one that the engine found changed among those that stayed", async () => {
      const page = await loadList([
        summary("a", arm),
        summary("b", { ...arm, turns: 2, lastTurnId: "t2" }),
      ]);
      fake.answers = { keepSessionAs: KEPT };
      answerPrompts(page, true);
      const kept = keepOver(page);
      await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
      expect(callsOf("discardSession")[0].args).toEqual([
        "b",
        { turns: 2, lastTurnId: "t2" },
        { nothing: false, ignored: NONE },
      ]);
      await callsOf("discardSession")[0].reject(CHANGED);
      expect(await kept).toBe(true);
      expect(toasts.info.mock.calls).toEqual([[ONE_STAYED]]);
      expect(toasts.error).not.toHaveBeenCalled();
    });

    it("still counts one whose changes git only just counted", async () => {
      const page = await loadList([summary("a", arm), summary("b", arm)]);
      fake.answers = { keepSessionAs: KEPT, discardSession: DISCARDED };
      answerPrompts(page, true, () =>
        emit({
          kind: "upserted",
          summary: summary("b", {
            ...arm,
            unread: true,
            changes: { files: 9, additions: 1, deletions: 1 },
          }),
        }),
      );
      expect(await keepOver(page)).toBe(true);
      expect(discarded()).toEqual(["b"]);
      expect(toasts.info).not.toHaveBeenCalled();
    });
  });

  describe("with files git ignores", () => {
    const finds = (byId: Record<string, string[]>) => {
      fake.ignored = async (id) => ({ names: byId[id] ?? [], more: 0 });
    };

    it.each([
      ["no", false],
      ["yes", true],
    ])("asks once, and goes by a %s", async (_, answer) => {
      const page = await loadList();
      fake.answers = { keepSessionAs: KEPT };
      finds({ a: ["draft.local"] });
      const asked = answerPrompts(page, answer);
      expect(await press(page, "a", { squash: true })).toBe(answer);
      expect(asked).toEqual([
        "Keep “Session a” Git ignores draft.local, so no commit has it, and it goes with this session's folder. This can't be undone.",
      ]);
      expect(order().includes("keepSessionAs")).toBe(answer);
      expect(page.get().busy).toEqual({});
    });

    it("asks nothing when there are none", async () => {
      const page = await loadList();
      fake.answers = { keepSessionAs: KEPT };
      const asked = answerPrompts(page, false);
      expect(await press(page, "a", { squash: false })).toBe(true);
      expect(asked).toEqual([]);
    });

    it("asks when it couldn't look", async () => {
      const page = await loadList();
      fake.answers = { keepSessionAs: KEPT };
      fake.ignored = () => Promise.reject(new Error("too slow"));
      const asked = answerPrompts(page, true);
      expect(await press(page, "a", { squash: false })).toBe(true);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain("GitDesktop couldn't check this session's");
      expect(toasts.error).not.toHaveBeenCalled();
    });

    it("asks again for a file that the question didn't name", async () => {
      const page = await loadList();
      fake.answers = { keepSessionAs: KEPT };
      finds({ a: ["one", "two"] });
      const asked = answerPrompts(page, true, () =>
        finds({ a: ["two", "three"] }),
      );
      expect(await press(page, "a", { squash: false })).toBe(true);
      expect(asked).toHaveLength(2);
      expect(asked[0]).not.toContain(AGAIN.files);
      expect(asked[1]).toContain(`${AGAIN.files}Git ignores two and three, so`);
    });

    const left = {
      kind: "agentSession",
      code: "ignoredLeft",
      message: "draft.local isn't in any commit.",
    };
    const keeps = () => callsOf("keepSessionAs").map(({ args }) => args);

    /** Twenty names and what is only counted behind them. */
    const findsMore = (more: number, key: string) => {
      const names = Array.from({ length: 20 }, (_, at) => `${at + 10}.local`);
      fake.ignored = async () => ({ names, more, key });
    };

    it.each([
      ["another file among those only counted", 5, "other", 2],
      ["fewer of those", 4, "fewer", 2],
      ["the same ones", 5, "same", 1],
    ])("asked over some it only counted: %s", async (_, more, key, times) => {
      const page = await loadList();
      fake.answers = { keepSessionAs: KEPT };
      findsMore(5, "same");
      const asked = answerPrompts(page, true, () => findsMore(more, key));
      expect(await press(page, "a", { squash: false })).toBe(true);
      expect(asked).toHaveLength(times);
    });

    it.each<[string, string[], number]>([
      ["again when one of them is gone", ["two"], 2],
      ["nothing more when all of them are", [], 1],
    ])("asks %s", async (_, names, times) => {
      const page = await loadList();
      finds({ a: ["one", "two"] });
      const asked = answerPrompts(page, true, () => finds({ a: names }));
      void press(page, "a", { squash: false });
      await vi.waitFor(() => expect(keeps()).toHaveLength(1));
      expect(asked).toHaveLength(times);
      expect(keeps()).toEqual([["a", {}, { names, key: names.join("|") }]]);
    });

    describe("of which two are shown alike", () => {
      const shown = (key: string, ...names: string[]) => {
        fake.ignored = async () => ({ names, more: 0, key });
      };

      it("asks again when the other one is there while it asks", async () => {
        const page = await loadList();
        shown("1", "a?.local", "b.local");
        const asked = answerPrompts(page, true, () => shown("2", "a?.local"));
        void press(page, "a", { squash: false });
        await vi.waitFor(() => expect(keeps()).toHaveLength(1));
        expect(asked).toHaveLength(2);
        expect(keeps()).toEqual([["a", {}, { names: ["a?.local"], key: "2" }]]);
      });

      it("asks again when the engine finds the other one", async () => {
        const page = await loadList();
        shown("1", "a?.local", "b.local");
        const asked = answerPrompts(page, true);
        void press(page, "a", { squash: false });
        await vi.waitFor(() => expect(keeps()).toHaveLength(1));
        expect(asked).toHaveLength(1);
        shown("2", "a?.local");
        await callsOf("keepSessionAs")[0].reject(left);
        await vi.waitFor(() => expect(keeps()).toHaveLength(2));
        expect(asked).toHaveLength(2);
        expect(asked[0]).not.toContain(AGAIN.files);
        expect(asked[1]).toContain(`${AGAIN.files}Git ignores`);
        expect(keeps()[1]).toEqual([
          "a",
          {},
          { names: ["a?.local"], key: "2" },
        ]);
      });
    });

    describe("in the others of a group", () => {
      const arm = { groupId: "g" };
      const load = () =>
        loadList(["a", "b", "c"].map((id) => summary(id, arm)));
      const keepOver = (page: Page) =>
        press(page, "a", { squash: false, discardOthers: true });
      const told = (id: string) =>
        callsOf("discardSession").find(({ args }) => args[0] === id)?.args[2];

      it("hands each one's own over, as the last look found them", async () => {
        const page = await load();
        fake.answers = { keepSessionAs: KEPT };
        finds({ a: ["mine"], b: ["b.local"], c: ["c.local"] });
        const asked = answerPrompts(page, true, () =>
          finds({ a: ["mine"], c: ["c.local"] }),
        );
        const kept = keepOver(page);
        await vi.waitFor(() => expect(told("b")).toBeDefined());
        expect(told("b")).toEqual({ nothing: false, ignored: NONE });
        await callsOf("discardSession")[0].resolve(DISCARDED);
        await vi.waitFor(() => expect(told("c")).toBeDefined());
        expect(told("c")).toEqual({
          nothing: false,
          ignored: { names: ["c.local"], key: "c.local" },
        });
        await callsOf("discardSession")[1].resolve(DISCARDED);
        expect(await kept).toBe(true);
        expect(asked).toHaveLength(1);
      });

      /** `b` can't be looked at. */
      const findsBut = (names: string[]) => {
        fake.ignored = async (id) => {
          if (id === "b") throw new Error("too slow");
          return { names: id === "c" ? names : [], more: 0 };
        };
      };

      it("hands only the one over without files that couldn't be looked at", async () => {
        const page = await load();
        fake.answers = { keepSessionAs: KEPT };
        findsBut(["c.local"]);
        const asked = answerPrompts(page, true);
        void keepOver(page);
        await vi.waitFor(() => expect(told("b")).toBeDefined());
        expect(told("b")).toEqual({ nothing: false });
        await callsOf("discardSession")[0].resolve(DISCARDED);
        await vi.waitFor(() => expect(told("c")).toBeDefined());
        expect(told("c")).toEqual({
          nothing: false,
          ignored: { names: ["c.local"], key: "c.local" },
        });
        expect(asked).toHaveLength(1);
      });

      it("asks again for a new file beside one that couldn't be looked at", async () => {
        const page = await load();
        findsBut([]);
        const asked = answerPrompts(page, true, () => findsBut(["new.local"]));
        void keepOver(page);
        await vi.waitFor(() => expect(keeps()).toHaveLength(1));
        expect(asked).toHaveLength(2);
        expect(asked[0]).not.toContain("new.local");
        expect(asked[1]).toContain("new.local");
      });

      it("asks again, once, when one can't be looked at any more", async () => {
        const page = await load();
        finds({ b: ["b.local"] });
        const asked = answerPrompts(page, true, () => findsBut([]));
        void keepOver(page);
        await vi.waitFor(() => expect(keeps()).toHaveLength(1));
        expect(asked).toHaveLength(2);
        expect(asked[1]).toContain("couldn't check all of the folders");
        // Nobody knows whether they changed.
        expect(asked[1]).not.toContain(AGAIN.files);
      });

      it("asks again when one of the others went back to work after the look", async () => {
        const page = await load();
        fake.answers = { keepSessionAs: KEPT, discardSession: DISCARDED };
        finds({ b: ["b.local"] });
        const asked = answerPrompts(page, true, () => {
          finds({ b: ["b.local", "new.local"] });
          emit({ kind: "upserted", summary: working("b", arm) });
        });
        expect(await keepOver(page)).toBe(true);
        expect(asked).toHaveLength(2);
        expect(asked[0]).toContain("Discard the 2 other sessions");
        expect(asked[1]).toContain("Discard the other session on this task.");
        // It isn't in the count any more, so nothing of it is news.
        expect(asked[1]).not.toContain("local");
        expect(toasts.info).not.toHaveBeenCalled();
      });

      it("leaves one alone that was away at the press, though it came back", async () => {
        const page = await load();
        const answer = await page.actions.lookToKeep("a");
        emit({
          kind: "upserted",
          summary: summary("b", { ...arm, heldElsewhere: true }),
        });
        const again = await page.actions.keep(
          "a",
          { wish: {}, discardOthers: true },
          answer,
        );
        if (again.type !== "asksAgain") throw new Error(again.type);
        expect(again.ask.others.map((one) => one.summary.id)).toEqual(["c"]);
        expect(again.ask.isNews).toBe(false);
        expect(keeps()).toEqual([]);
        emit({ kind: "upserted", summary: summary("b", arm) });
        fake.answers = { keepSessionAs: KEPT, discardSession: DISCARDED };
        await page.actions.keep(
          "a",
          { wish: {}, discardOthers: true },
          again.ask,
        );
        await vi.waitFor(() => expect(order()).toContain("discardSession"));
        expect(order()).toContain("release C:/worktrees/c");
        expect(order()).not.toContain("release C:/worktrees/b");
      });

      it("asks nothing again over those that stay", async () => {
        const page = await load();
        fake.answers = { keepSessionAs: KEPT };
        const look = await page.actions.lookToKeep("a");
        finds({ b: ["new.local"] });
        emit({ kind: "upserted", summary: working("c", arm) });
        expect(await page.actions.keep("a", PLAIN, look)).toEqual({
          type: "kept",
          branch: "gd/session/a",
        });
      });
    });

    it("hands over the names of its own that were asked about", async () => {
      const arm = { groupId: "g" };
      const page = await loadList([summary("a", arm), summary("b", arm)]);
      finds({ a: ["mine"], b: ["other"] });
      answerPrompts(page, true);
      void press(page, "a", { squash: false, discardOthers: true });
      await isAsked();
      expect(keeps()).toEqual([["a", {}, { names: ["mine"], key: "mine" }]]);
    });

    it.each([
      [
        "none",
        async () => ({ names: [], more: 0, key: "" }),
        { names: [], key: "" },
      ],
      ["no look", () => Promise.reject(new Error("too slow")), undefined],
    ])("hands over what a look answered: %s", async (_, look, told) => {
      const page = await loadList();
      fake.ignored = look;
      answerPrompts(page, true);
      void press(page, "a", { squash: false });
      await isAsked();
      expect(keeps()).toEqual([["a", {}, told]]);
    });

    it("looks and asks again when the engine finds one more, once", async () => {
      const page = await loadList();
      const asked = answerPrompts(page, true);
      const kept = press(page, "a", { squash: true });
      await isAsked();
      expect(asked).toEqual([]);
      finds({ a: ["draft.local"] });
      await callsOf("keepSessionAs")[0].reject(left);
      await settle();
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain(`${AGAIN.files}Git ignores draft.local`);
      // The commits are one by now.
      const told = { names: ["draft.local"], key: "draft.local" };
      expect(keeps()[1]).toEqual(["a", {}, told]);
      expect(toasts.error).not.toHaveBeenCalled();
      await callsOf("keepSessionAs")[1].reject(left);
      expect(await kept).toBe(false);
      expect(asked).toHaveLength(1);
      expect(toasts.error.mock.calls).toEqual([[left]]);
    });

    it.each<[BranchWish]>([[{ branch: "fix/upload", join: JOIN }], [{}]])(
      "asks about the files alone after a hook left one (%o)",
      async (wish) => {
        const arm = { groupId: "g" };
        const page = await loadList([summary("a", arm), summary("b", arm)]);
        const look = await page.actions.lookToKeep("a");
        const how = { wish, discardOthers: true };
        const first = page.actions.keep("a", how, look);
        await isAsked();
        finds({ a: ["draft.local"] });
        await callsOf("keepSessionAs")[0].reject(left);
        const answer = await first;
        if (answer.type !== "asksAgain") throw new Error(answer.type);
        expect(answer.ask).toMatchObject({
          filesOnly: true,
          ignored: { names: ["draft.local"] },
        });
        expect(answer.ask.others.map((one) => one.summary.id)).toEqual(["b"]);
        // Nothing goes on by itself.
        expect(keeps()).toHaveLength(1);
        expect(toasts.info).not.toHaveBeenCalled();
      },
    );

    it("offers the others no more after a hook left a file, where they stay", async () => {
      const arm = { groupId: "g" };
      const page = await loadList([summary("a", arm), summary("b", arm)]);
      const look = await page.actions.lookToKeep("a");
      const first = page.actions.keep("a", PLAIN, look);
      await isAsked();
      await callsOf("keepSessionAs")[0].reject(left);
      expect(await first).toMatchObject({
        type: "asksAgain",
        ask: { filesOnly: true, others: [] },
      });
    });

    it("refuses when a hook leaves a file twice", async () => {
      const page = await loadList();
      const look = await page.actions.lookToKeep("a");
      if (!look) throw new Error("no look");
      const second = page.actions.keep("a", PLAIN, {
        ...look,
        filesOnly: true,
      });
      await isAsked();
      await callsOf("keepSessionAs")[0].reject(left);
      expect(await second).toEqual({
        type: "refused",
        error: left,
        underName: false,
      });
    });

    it("tells a refusal of the name by its code", async () => {
      const page = await loadList();
      const taken = {
        kind: "agentSession",
        code: "branchName",
        message: "A branch named fix/upload already exists.",
      };
      const how = { wish: { branch: "fix/upload" }, discardOthers: false };
      const kept = page.actions.keep("a", how, null);
      await isAsked();
      await callsOf("keepSessionAs")[0].reject(taken);
      expect(await kept).toEqual({
        type: "refused",
        error: taken,
        underName: true,
      });
    });

    it("names the session in the question only when it isn't the one shown", async () => {
      const page = await loadList();
      finds({ a: ["draft.local"] });
      const asked = answerPrompts(page, false);
      page.get().setActive("a");
      await press(page, "a", { squash: false });
      page.get().setActive("b");
      await press(page, "a", { squash: false });
      expect(asked.map((one) => one.split(" Git ")[0])).toEqual([
        "Keep this session",
        "Keep “Session a”",
      ]);
    });

    it("keeps nothing that went back to work during the question", async () => {
      const page = await loadList();
      finds({ a: ["draft.local"] });
      answerPrompts(page, true, () =>
        emit({ kind: "upserted", summary: working("a") }),
      );
      expect(await press(page, "a", { squash: false })).toBe(false);
      expect(order()).toEqual([]);
    });

    it("names those of every session that goes, in the one question", async () => {
      const arm = { groupId: "g" };
      const page = await loadList([
        summary("a", arm),
        summary("b", arm),
        summary("c", arm),
        working("d", arm),
      ]);
      fake.answers = { keepSessionAs: KEPT, discardSession: DISCARDED };
      fake.ignored = async (id) => {
        // Goes back to work before the question, so it isn't in it.
        if (id === "c") emit({ kind: "upserted", summary: working("c", arm) });
        return {
          names: { a: [".env", "mine"], b: [".env"], c: ["c.txt"] }[id] ?? [id],
          more: 0,
        };
      };
      const asked = answerPrompts(page, true);
      await press(page, "a", { squash: false, discardOthers: true });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain("Git ignores .env and mine, so");
      expect(asked[0]).toContain("Discard the other session on this task.");
      expect(asked[0]).toContain(
        "This also deletes files Git ignores, which are in no commit: .env.",
      );
    });
  });
});

describe("the press on Keep", () => {
  const NAMED = { ...worktree("a"), branch: "fix/upload" };
  const named = (change: Partial<SessionSummary> = {}) =>
    summary("a", { workspace: NAMED, ...change });
  const load = async (...sessions: SessionSummary[]) => {
    const page = await loadList(sessions);
    const { useAgentDialogs } = await import("@/features/agent/store/dialogs");
    fake.settles = async () => settledAs(sessions[0].workspace.branch);
    gitStatus.mockResolvedValue({
      branch: { name: sessions[0].workspace.branch },
      entries: [],
    });
    return { page, shown: () => useAgentDialogs.getState().dialog };
  };

  it("keeps at once when there is nothing to ask", async () => {
    const { page, shown } = await load(named());
    const asked = page.actions.askKeep("a");
    expect(page.get().busy).toEqual({ a: "keep" });
    await isAsked();
    expect(callsOf("keepSessionAs")[0].args).toEqual(["a", {}, NONE]);
    await callsOf("keepSessionAs")[0].resolve({
      ...KEPT,
      branch: "fix/upload",
    });
    await asked;
    expect(shown()).toBeNull();
    expect(toasts.success.mock.calls).toEqual([["Kept on branch fix/upload"]]);
    expect(page.get().busy).toEqual({});
  });

  it.each<[string, SessionSummary[]]>([
    ["a branch without a name", [summary("a")]],
    [
      "others on the task",
      [named({ groupId: "g" }), summary("b", { groupId: "g" })],
    ],
  ])(
    "opens the dialog for %s, and is not busy while it is only open",
    async (_, sessions) => {
      const { page, shown } = await load(...sessions);
      await page.actions.askKeep("a");
      expect(shown()).toMatchObject({ kind: "keep", id: "a", repoPath: REPO });
      expect(page.get().busy).toEqual({});
      expect(order()).toEqual([]);
    },
  );

  it.each<[string, () => ReturnType<typeof fake.ignored>, object]>([
    [
      "files that Git ignores",
      async () => ({ names: [".env"], more: 0 }),
      { names: [".env"], more: 0, isUnsure: false },
    ],
    [
      "a folder nobody could look through",
      () => Promise.reject(new Error("too slow")),
      { names: [], more: 0, isUnsure: true },
    ],
  ])("opens the dialog with the look for %s", async (_, look, ignored) => {
    const { page, shown } = await load(named());
    fake.ignored = look;
    await page.actions.askKeep("a");
    expect(shown()).toMatchObject({ kind: "keep", shown: { ignored } });
    expect(page.get().busy).toEqual({});
    expect(order()).toEqual([]);
  });

  it("opens the dialog for a file that came after the look", async () => {
    const { page, shown } = await load(named());
    let looks = 0;
    fake.ignored = async () => ({ names: looks++ ? [".env"] : [], more: 0 });
    await page.actions.askKeep("a");
    expect(shown()).toMatchObject({
      shown: { ignored: { names: [".env"] }, isNews: false },
    });
    expect(order()).toEqual([]);
  });

  it("shows nothing once the repository changed", async () => {
    const { page, shown } = await load(named());
    fake.ignored = async () => {
      await page.goTo(OTHER_REPO);
      return { names: ["draft.local"], more: 0 };
    };
    await page.actions.askKeep("a");
    expect(shown()).toBeNull();
    expect(order()).toEqual([]);
    expect(toasts.info).not.toHaveBeenCalled();
  });

  it("goes by the repository it began in, though another one shows after the look", async () => {
    const { page } = await load(named());
    const { branchesOptions } = await import("@/lib/git/queries");
    const { queryClient } = await import("@/lib/query-client");
    const reread = vi.spyOn(queryClient, "invalidateQueries");
    let isFirst = true;
    fake.ignored = async () => {
      if (isFirst) await page.goTo(OTHER_REPO);
      isFirst = false;
      return { names: [], more: 0 };
    };
    void page.actions.askKeep("a");
    await isAsked();
    await callsOf("keepSessionAs")[0].resolve({
      ...KEPT,
      branch: "fix/upload",
    });
    const keyOf = (repo: string) => ({
      queryKey: branchesOptions(repo).queryKey,
    });
    await vi.waitFor(() => expect(reread).toHaveBeenCalledWith(keyOf(REPO)));
    expect(reread).not.toHaveBeenCalledWith(keyOf(OTHER_REPO));
  });

  it("says what stopped it, without a dialog", async () => {
    const { page, shown } = await load(named());
    const locked = { kind: "git", message: "fatal: cannot remove a locked" };
    refusal.mockResolvedValue(locked);
    await page.actions.askKeep("a");
    expect(toasts.error.mock.calls).toEqual([[locked]]);
    expect(shown()).toBeNull();
  });

  it("does nothing while a dialog is open", async () => {
    const { page, shown } = await load(named(), summary("b"));
    await page.actions.askKeep("b");
    const open = shown();
    await page.actions.askKeep("a");
    expect(open).toMatchObject({ id: "b" });
    expect(shown()).toBe(open);
    expect(order()).toEqual([]);
  });

  it("says why it is held", async () => {
    const { page, shown } = await load(working("a"));
    await page.actions.askKeep("a");
    expect(shown()).toBeNull();
    expect(toasts.info.mock.calls).toEqual([["The agent is still working."]]);
  });
});

describe("over another worktree inside the session's folder", () => {
  const FOLDER = "C:/worktrees/a";
  const NESTED = {
    kind: "invalidArgument",
    message:
      "invalid argument: Can't remove the worktree while another one is inside its folder — remove or move the one at C:/worktrees/a/.claude/worktrees/x first.",
  };
  /** Another worktree is there from now on. */
  const appears = () => nested.mockResolvedValue(NESTED);
  const ignores = () => {
    fake.ignored = async () => ({ names: ["draft.local"], more: 0 });
  };

  it("Keep refuses after the press, with nothing stopped", async () => {
    appears();
    const page = await loadList();
    ignores();
    const asked = answerPrompts(page, true);
    expect(await press(page, "a", { squash: true })).toBe(false);
    expect(nested.mock.calls).toEqual([["a"]]);
    expect(asked).toHaveLength(1);
    expect(order()).toEqual([]);
    expect(toasts.error.mock.calls).toEqual([[NESTED]]);
    expect(page.get().busy).toEqual({});
  });

  it("Keep refuses after a yes when one appeared during the question", async () => {
    const page = await loadList();
    ignores();
    const asked = answerPrompts(page, true, () => {
      // As the real one does, which asks the backend itself.
      refusal.mockResolvedValue(NESTED);
      appears();
    });
    expect(await press(page, "a", { squash: true })).toBe(false);
    expect(asked).toHaveLength(1);
    expect(order()).toEqual([]);
    expect(toasts.error.mock.calls).toEqual([[NESTED]]);
  });

  it("Keep doesn't read the other one's path as files in no commit", async () => {
    const named = {
      ...NESTED,
      message: NESTED.message.replace(
        "/x first",
        "/contains modified or untracked files first",
      ),
    };
    refusal.mockResolvedValue(named);
    nested.mockResolvedValueOnce(null).mockResolvedValue(named);
    const page = await loadList();
    expect(await press(page, "a", { squash: false })).toBe(false);
    expect(order()).toEqual([]);
    expect(toasts.error.mock.calls).toEqual([[named]]);
  });

  it("Keep lets the engine answer over a folder that isn't the session's", async () => {
    refusal.mockResolvedValue(NESTED);
    const page = await loadList();
    fake.answers = { keepSessionAs: KEPT };
    expect(await press(page, "a", { squash: false })).toBe(true);
    expect(nested.mock.calls).toEqual([["a"], ["a"]]);
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it.each(["Keep", "Discard"])(
    "%s goes on when nobody could look",
    async (act) => {
      nested.mockRejectedValue({ kind: "command", message: "No answer." });
      const page = await loadList();
      fake.answers = {
        keepSessionAs: KEPT,
        sessionHasWork: true,
        discardSession: DISCARDED,
      };
      answerPrompts(page, true);
      const goes =
        act === "Keep" ? press(page, "a", {}) : page.actions.discard("a");
      expect(await goes).toBe(true);
      expect(nested).toHaveBeenCalled();
      expect(toasts.error).not.toHaveBeenCalled();
    },
  );

  it("Keep that was pressed says what stops it in another repository too", async () => {
    const page = await loadList();
    nested.mockImplementation(async () => {
      await page.goTo(OTHER_REPO);
      return NESTED;
    });
    expect(await press(page, "a", { squash: true })).toBe(false);
    expect(order()).toEqual([]);
    expect(toasts.error.mock.calls).toEqual([[NESTED]]);
  });

  it("Keep goes on in another repository when there is nothing to say or ask", async () => {
    const page = await loadList();
    fake.answers = { keepSessionAs: KEPT };
    const asked = answerPrompts(page, true);
    nested.mockImplementationOnce(async () => {
      await page.goTo(OTHER_REPO);
      return null;
    });
    expect(await press(page, "a", { squash: false })).toBe(true);
    expect(asked).toEqual([]);
    expect(order()).toEqual([
      `release ${FOLDER}`,
      "keepSessionAs",
      "forget",
      "done",
    ]);
    expect(toasts.success.mock.calls).toEqual([
      ["Kept on branch gd/session/a"],
    ]);
  });

  /** What the engine answers when the squash's hook left a file. */
  const LEFT = { kind: "agentSession", code: "ignoredLeft", message: "Left." };
  /** Ends the first try of a Keep that way. */
  const leavesOne = async () => {
    await vi.waitFor(() => expect(callsOf("keepSessionAs")).toHaveLength(1));
    return callsOf("keepSessionAs")[0].reject(LEFT);
  };

  it("Keep says why it stopped when its second press meets one", async () => {
    const page = await loadList();
    nested.mockResolvedValueOnce(null).mockResolvedValue(NESTED);
    const kept = press(page, "a", { squash: true });
    await leavesOne();
    expect(await kept).toBe(false);
    expect(callsOf("keepSessionAs")).toHaveLength(1);
    expect(toasts.error.mock.calls).toEqual([[NESTED]]);
  });

  it("Keep's second press says why in another repository too", async () => {
    const page = await loadList();
    nested.mockResolvedValueOnce(null).mockImplementation(async () => {
      await page.goTo(OTHER_REPO);
      return NESTED;
    });
    const kept = press(page, "a", { squash: false });
    await leavesOne();
    expect(await kept).toBe(false);
    expect(toasts.error.mock.calls).toEqual([[NESTED]]);
    expect(toasts.info).not.toHaveBeenCalled();
  });

  describe.each([
    ["with a squash", true],
    ["without one", false],
  ])("Keep's second press, %s, over a file its hook left", (_, squash) => {
    const triesAgain = async (page: Page, ok: boolean) => {
      nested.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
        ignores();
        return null;
      });
      const asked = answerPrompts(page, ok);
      const kept = press(page, "a", { squash });
      await leavesOne();
      return { asked, kept };
    };

    it("asks about it", async () => {
      const page = await loadList();
      const { asked, kept } = await triesAgain(page, true);
      await vi.waitFor(() => expect(callsOf("keepSessionAs")).toHaveLength(2));
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain("draft.local");
      await callsOf("keepSessionAs")[1].resolve(KEPT);
      expect(await kept).toBe(true);
      expect(toasts.info).not.toHaveBeenCalled();
    });
  });

  it("Keep looks again in a folder that is only partly there, where git isn't asked", async () => {
    const cut = { removingSince: 1, removingBy: "discard" } as const;
    const page = await loadList([summary("a", { ...cut, changes: undefined })]);
    ignores();
    const asked = answerPrompts(page, true, appears);
    expect(await press(page, "a", { squash: false })).toBe(false);
    expect(asked).toHaveLength(1);
    expect(refusal).not.toHaveBeenCalled();
    expect(order()).toEqual([]);
    expect(toasts.error.mock.calls).toEqual([[NESTED]]);
  });

  it("Keep says nothing of it over a session that works again by then", async () => {
    const page = await loadList();
    nested.mockImplementation(async () => {
      emit({ kind: "upserted", summary: working("a") });
      return NESTED;
    });
    expect(await press(page, "a", { squash: true })).toBe(false);
    expect(toasts.error).not.toHaveBeenCalled();
    expect(toasts.info).toHaveBeenCalledOnce();
  });

  it("Discard refuses before it asks, with nothing stopped", async () => {
    appears();
    const page = await loadList();
    fake.answers = { sessionHasWork: true };
    const asked = answerPrompts(page, true);
    expect(await page.actions.discard("a")).toBe(false);
    expect(nested.mock.calls).toEqual([["a"]]);
    expect(asked).toEqual([]);
    expect(order()).toEqual(["sessionHasWork"]);
    expect(toasts.error.mock.calls).toEqual([[NESTED]]);
    expect(page.get().busy).toEqual({});
  });

  it("Discard refuses after a yes when one appeared during the question", async () => {
    const page = await loadList();
    fake.answers = { sessionHasWork: true };
    const asked = answerPrompts(page, true, appears);
    expect(await page.actions.discard("a")).toBe(false);
    expect(asked).toHaveLength(1);
    expect(order()).toEqual(["sessionHasWork"]);
    expect(toasts.error.mock.calls).toEqual([[NESTED]]);
    expect(toasts.info).not.toHaveBeenCalled();
    expect(page.get().busy).toEqual({});
  });

  it("Discard stops nothing for a session that had a turn during that last look, and asks anew", async () => {
    const page = await loadList();
    fake.answers = { sessionHasWork: true };
    let answers = true;
    let asked = 0;
    page.useConfirm.setState({
      ask: async () => {
        asked++;
        const said = answers;
        answers = false;
        nested.mockImplementationOnce(async () => {
          emit({
            kind: "upserted",
            summary: summary("a", {
              last: { outcome: "done", access: "edit", endedAt: 9 },
            }),
          });
          return null;
        });
        return said;
      },
    });
    expect(await page.actions.discard("a")).toBe(false);
    expect(asked).toBe(2);
    expect(shells.releaseFolder).not.toHaveBeenCalled();
  });

  it.each(["none", "checkout"] as const)(
    "Discard doesn't look in a folder that stays: %s",
    async (mode) => {
      appears();
      const page = await loadList([
        summary("a", { workspace: { ...NO_WORKSPACE, mode, path: REPO } }),
      ]);
      fake.answers = { sessionHasWork: false, discardSession: DISCARDED };
      answerPrompts(page, true);
      expect(await page.actions.discard("a")).toBe(true);
      expect(nested).not.toHaveBeenCalled();
    },
  );

  it("Keep and discard others leaves each one that has it, and says why", async () => {
    const arm = { groupId: "g" };
    const page = await loadList(["a", "b", "c"].map((id) => summary(id, arm)));
    fake.answers = { keepSessionAs: KEPT, discardSession: DISCARDED };
    nested.mockImplementation(async (id: string) =>
      id === "b" ? NESTED : null,
    );
    answerPrompts(page, true);
    expect(await press(page, "a", { squash: false, discardOthers: true })).toBe(
      true,
    );
    expect(order().filter((line) => line.startsWith("release "))).toEqual([
      `release ${FOLDER}`,
      "release C:/worktrees/c",
    ]);
    expect(toasts.error.mock.calls).toEqual([[NESTED]]);
    // It hasn't changed: the error is all there is to say of it.
    expect(toasts.info).not.toHaveBeenCalled();
  });

  it("Resume doesn't look, since it doesn't always delete", async () => {
    appears();
    const page = await loadList([
      summary("a", { removingSince: 1, removingBy: "discard" }),
    ]);
    fake.answers = { resumeSession: undefined };
    expect(await page.actions.resume("a")).toBe(true);
    expect(nested).not.toHaveBeenCalled();
  });
});

describe("a question that comes while another prompt is open", () => {
  const DISCARD = "Discard “Session a”?";
  it.each<[string, string, SessionSummary, (page: Page) => Promise<boolean>]>([
    ["Discard", DISCARD, summary("a"), ({ actions }) => actions.discard("a")],
    [
      "Delete",
      "Delete this session?",
      summary("a", { kept: true }),
      ({ actions }) => actions.remove("a"),
    ],
  ])("%s waits until that one has closed", async (_, title, one, go) => {
    const page = await loadList([one]);
    fake.answers = { sessionHasWork: true, sessionSetAside: [] };
    fake.ignored = async () => ({ names: [".env"], more: 0 });
    const { ask, answer, noteCloseCompleted } = page.useConfirm.getState();
    const asked = () => page.useConfirm.getState().request?.title;
    const other = ask({ title: "Other?", body: "", confirmLabel: "Delete" });
    const done = go(page);
    const turns = () => new Promise((resolve) => setTimeout(resolve, 20));
    await turns();
    expect(asked()).toBe("Other?");
    answer(true);
    expect(await other).toBe(true);
    // Its button still works until it is gone.
    await turns();
    expect(asked()).toBeUndefined();
    noteCloseCompleted();
    await vi.waitFor(() => expect(asked()).toBe(title));
    answer(false);
    expect(await done).toBe(false);
  });

  it("opens the Keep dialog once that one has closed", async () => {
    const page = await loadList([summary("a")]);
    const { useAgentDialogs } = await import("@/features/agent/store/dialogs");
    const { ask, answer, noteCloseCompleted } = page.useConfirm.getState();
    void ask({ title: "Other?", body: "", confirmLabel: "Delete" });
    const asked = page.actions.askKeep("a");
    answer(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useAgentDialogs.getState().dialog).toBeNull();
    noteCloseCompleted();
    await asked;
    expect(useAgentDialogs.getState().dialog).toMatchObject({
      kind: "keep",
      id: "a",
      repoPath: REPO,
    });
  });

  it("isn't held for good where nothing reports the close", async () => {
    const page = await loadList([summary("a")]);
    fake.answers = { sessionHasWork: true, sessionSetAside: [] };
    const { ask, answer } = page.useConfirm.getState();
    void ask({ title: "Other?", body: "", confirmLabel: "Delete" });
    answer(false);
    void page.actions.discard("a");
    await vi.waitFor(
      () => expect(page.useConfirm.getState().request?.title).toBe(DISCARD),
      { timeout: 5_000 },
    );
    answer(false);
  });
});

describe("discard, resume and remove", () => {
  it("asks, then deletes the folder with everything in it stopped", async () => {
    const page = await loadList();
    fake.answers = {
      sessionHasWork: true,
      discardSession: {
        branchCleanup: "sparedMoved",
        folderStayed: null,
        branchStayed: null,
      },
    };
    const asked = answerPrompts(page, true);
    expect(await page.actions.discard("a")).toBe(true);
    expect(asked).toEqual([
      "Discard “Session a”? Deletes the worktree and its branch, throwing away the agent's work. This can't be undone.",
    ]);
    expect(order()).toEqual([
      "sessionHasWork",
      "release C:/worktrees/a",
      "discardSession",
      "forget",
      "done",
    ]);
    expect(toasts.info.mock.calls).toEqual([
      [
        "Session discarded. Its branch gd/session/a gained new commits, so it was kept.",
      ],
    ]);
  });

  it("asks again when only the engine knows of a turn more, once, then says so", async () => {
    const page = await loadList([summary("a", { turns: 1, lastTurnId: "t1" })]);
    fake.answers = { sessionHasWork: true };
    const asked = answerPrompts(page, true);
    const gone = page.actions.discard("a");
    await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    const [{ args, reject }] = callsOf("discardSession");
    const told = { nothing: false, ignored: NONE };
    expect(args).toEqual(["a", { turns: 1, lastTurnId: "t1" }, told]);
    // The page hears of the turn with the refusal.
    emit({
      kind: "upserted",
      summary: summary("a", { turns: 2, lastTurnId: "t2" }),
    });
    await reject(CHANGED);
    await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(2));
    expect(asked).toHaveLength(2);
    expect(toasts.info).not.toHaveBeenCalled();
    expect(callsOf("discardSession")[1].args).toEqual([
      "a",
      { turns: 2, lastTurnId: "t2" },
      told,
    ]);
    await callsOf("discardSession")[1].reject(CHANGED);
    expect(await gone).toBe(false);
    expect(asked).toHaveLength(2);
    expect(toasts.info.mock.calls).toEqual([[STAYS]]);
    expect(toasts.error).not.toHaveBeenCalled();
    expect(page.get().busy).toEqual({});
  });

  it("asks again about a turn that the user went back before, and sends nothing until then", async () => {
    const page = await loadList([summary("a", { turns: 1, lastTurnId: "t1" })]);
    fake.answers = { sessionHasWork: true };
    const asked = answerPrompts(page, true, () =>
      emit({
        kind: "upserted",
        summary: summary("a", { turns: 2, lastTurnId: "t2" }),
      }),
    );
    void page.actions.discard("a");
    await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    expect(asked).toHaveLength(2);
    expect(callsOf("discardSession")[0].args[1]).toEqual({
      turns: 2,
      lastTurnId: "t2",
    });
  });

  const toldOf = (at: number) => callsOf("discardSession")[at].args[2];

  it.each<[string, boolean, () => ReturnType<typeof fake.ignored>, unknown]>([
    [
      "nothing to lose",
      false,
      async () => NOTHING_THERE,
      { nothing: true, ignored: NONE },
    ],
    [
      "work and a file",
      true,
      async () => ({ names: ["draft.local"], more: 3, key: "k" }),
      { nothing: false, ignored: { names: ["draft.local"], key: "k" } },
    ],
    [
      "no look",
      false,
      () => Promise.reject(new Error("too slow")),
      { nothing: true },
    ],
  ])(
    "hands over what its question said: %s",
    async (_, hasWork, look, told) => {
      const page = await loadList();
      fake.answers = { sessionHasWork: hasWork };
      fake.ignored = look;
      answerPrompts(page, true);
      void page.actions.discard("a");
      await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
      expect(toldOf(0)).toEqual(told);
    },
  );

  it("looks again after the engine found more, and asks and tells that", async () => {
    const page = await loadList();
    fake.answers = { sessionHasWork: false };
    const asked = answerPrompts(page, true);
    const gone = page.actions.discard("a");
    await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    expect(asked[0]).toContain("It has no changes to lose.");
    expect(asked[0]).not.toContain(AGAIN.session);
    fake.answers = { sessionHasWork: true };
    fake.ignored = async () => ({ names: ["draft.local"], more: 0 });
    await callsOf("discardSession")[0].reject(CHANGED);
    await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(2));
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain(`? ${AGAIN.session}Deletes the worktree`);
    expect(asked[1]).toMatch(/the agent's work.*draft\.local/);
    expect(toldOf(1)).toEqual({
      nothing: false,
      ignored: { names: ["draft.local"], key: "draft.local" },
    });
    await callsOf("discardSession")[1].resolve(DISCARDED);
    expect(await gone).toBe(true);
  });

  it.each<[string, Partial<SessionSummary>]>([
    ["a session without a folder", { workspace: NO_WORKSPACE }],
    [
      "a side chat",
      {
        workspace: NO_WORKSPACE,
        links: [{ type: "sideOf", sessionId: "b" }],
      },
    ],
  ])("says why it asks again about %s", async (_, change) => {
    const page = await loadList([summary("a", change), summary("b")]);
    fake.answers = { sessionHasWork: false };
    const asked = answerPrompts(page, true);
    void page.actions.discard("a");
    await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    await callsOf("discardSession")[0].reject(CHANGED);
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[0]).not.toContain(AGAIN.talk);
    expect(asked[1]).toBe(asked[0].replace("? ", `? ${AGAIN.talk}`));
  });

  const ended = (endedAt: number) =>
    summary("a", { last: { outcome: "done", access: "edit", endedAt } });
  const chatOfA = () =>
    summary("chat", {
      workspace: NO_WORKSPACE,
      links: [{ type: "sideOf", sessionId: "a" }],
    });

  it.each<[string, SessionSummary, RegExp]>([
    ["a turn ran", ended(9), /throwing away the agent's work/],
    ["a side chat was added", chatOfA(), /Its side chat goes too/],
  ])("asks anew when %s during the question", async (_, change, says) => {
    const page = await loadList();
    fake.answers = { sessionHasWork: false, discardSession: DISCARDED };
    const asked = answerPrompts(page, true, () => {
      if (asked.length > 1) return;
      fake.answers.sessionHasWork = change.id === "a";
      emit({ kind: "upserted", summary: change });
    });
    expect(await page.actions.discard("a")).toBe(true);
    expect(asked).toHaveLength(2);
    expect(asked[0]).not.toMatch(says);
    expect(asked[0]).not.toContain(AGAIN.session);
    expect(asked[1]).toMatch(says);
    expect(asked[1]).toContain(`? ${AGAIN.session}Deletes the`);
    expect(order().filter((one) => one === "discardSession")).toHaveLength(1);
  });

  it("looks again before it asks when a turn ran during the look", async () => {
    const page = await loadList();
    const asked = answerPrompts(page, false);
    const discarded = page.actions.discard("a");
    emit({ kind: "upserted", summary: ended(9) });
    await callsOf("sessionHasWork")[0].resolve(false);
    expect(asked).toEqual([]);
    await callsOf("sessionHasWork")[1].resolve(true);
    expect(await discarded).toBe(false);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("? Deletes the worktree and its branch");
    expect(asked[0]).toContain("throwing away the agent's work");
  });

  it("shows that it looks, and takes no second press", async () => {
    const page = await loadList();
    const asked = answerPrompts(page, false);
    const discarded = page.actions.discard("a");
    expect(page.get().busy).toEqual({ a: "discardLook" });
    expect(await page.actions.discard("a")).toBe(false);
    expect(callsOf("sessionHasWork")).toHaveLength(1);
    await callsOf("sessionHasWork")[0].resolve(true);
    await discarded;
    expect(asked).toHaveLength(1);
    expect(page.get().busy).toEqual({});
  });

  it("doesn't ask once another session was picked", async () => {
    const page = await loadList();
    page.get().setActive("a");
    const asked = answerPrompts(page, true);
    const discarded = page.actions.discard("a");
    page.get().setActive("b");
    await callsOf("sessionHasWork")[0].resolve(true);
    expect(await discarded).toBe(false);
    expect(asked).toEqual([]);
    expect(toasts.info).not.toHaveBeenCalled();
    expect(page.get().busy).toEqual({});
  });

  it("says that it wasn't discarded when that was after a yes", async () => {
    const page = await loadList();
    page.get().setActive("a");
    answerPrompts(page, true, () =>
      emit({ kind: "upserted", summary: ended(9) }),
    );
    const discarded = page.actions.discard("a");
    await callsOf("sessionHasWork")[0].resolve(true);
    await vi.waitFor(() => expect(callsOf("sessionHasWork")).toHaveLength(2));
    page.get().setActive("b");
    await callsOf("sessionHasWork")[1].resolve(true);
    expect(await discarded).toBe(false);
    expect(toasts.info.mock.calls).toEqual([[STAYS]]);
  });

  it.each<[string, SessionSummary]>([
    ["another window has it", summary("a", { heldElsewhere: true })],
    ["it works again", working("a")],
    ["it was kept", summary("a", { kept: true })],
  ])("says once that it stayed when after a yes %s", async (_, change) => {
    const page = await loadList();
    fake.answers = { sessionHasWork: true };
    // Before the press on Discard, and once the engine has refused it.
    answerPrompts(page, true, () =>
      emit({ kind: "upserted", summary: change }),
    );
    expect(await page.actions.discard("a")).toBe(false);
    expect(callsOf("discardSession")).toEqual([]);
    expect(toasts.info.mock.calls).toEqual([[STAYS]]);
    emit({ kind: "upserted", summary: summary("a") });
    answerPrompts(page, true);
    const discarded = page.actions.discard("a");
    await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    emit({ kind: "upserted", summary: change });
    await callsOf("discardSession")[0].reject(CHANGED);
    expect(await discarded).toBe(false);
    expect(toasts.info.mock.calls).toEqual([[STAYS], [STAYS]]);
  });

  it("says nothing after a yes when another window deleted it", async () => {
    const page = await loadList();
    fake.answers = { sessionHasWork: true };
    answerPrompts(page, true, () => emit({ kind: "removed", id: "a" }));
    expect(await page.actions.discard("a")).toBe(false);
    expect(toasts.info).not.toHaveBeenCalled();
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("names the session in the question unless it is the one shown", async () => {
    const page = await loadList();
    fake.answers = { sessionHasWork: true };
    const asked = answerPrompts(page, false);
    page.get().setActive("a");
    await page.actions.discard("a");
    await page.actions.discard("b");
    page.useUiStore.setState({ repoTab: "history" });
    await page.actions.discard("a");
    expect(asked.map((one) => one.split("?")[0])).toEqual([
      "Discard this session",
      "Discard “Session b”",
      "Discard “Session a”",
    ]);
  });

  it("says that a folder which isn't its worktree any more stays", async () => {
    const page = await loadList();
    fake.answers = {
      sessionHasWork: true,
      discardSession: {
        branchCleanup: "sparedUnreadable",
        folderStayed: "C:/worktrees/a",
        branchStayed: null,
      },
    };
    answerPrompts(page, true);
    expect(await page.actions.discard("a")).toBe(true);
    expect(toasts.info.mock.calls).toEqual([
      [
        "Session discarded. Its branch gd/session/a was kept. The folder at C:/worktrees/a isn't this session's worktree any more, so it stays.",
      ],
    ]);
  });

  describe("of a session whose branch has a name", () => {
    const load = (hasWork: boolean, branchStayed: string | null) => {
      fake.answers = {
        sessionHasWork: hasWork,
        discardSession: { ...DISCARDED, branchStayed },
      };
    };
    const named = summary("a", {
      workspace: { ...worktree("a"), branch: "fix/upload" },
    });

    it.each([true, false])(
      "says that a named branch stays, before and not again (%s)",
      async (hasWork) => {
        const page = await loadList([named]);
        load(hasWork, "fix/upload");
        const asked = answerPrompts(page, true);
        expect(await page.actions.discard("a")).toBe(true);
        expect(asked).toEqual([
          "Discard “Session a”? Deletes this session's worktree and conversation. Its branch fix/upload stays, with everything that is committed. This can't be undone.",
        ]);
        expect(toasts.info).not.toHaveBeenCalled();
      },
    );

    it("leaves a hidden branch's question as it was", async () => {
      const page = await loadList();
      load(true, null);
      const asked = answerPrompts(page, true);
      await page.actions.discard("a");
      expect(asked).toEqual([
        "Discard “Session a”? Deletes the worktree and its branch, throwing away the agent's work. This can't be undone.",
      ]);
    });

    it("names one that stayed and that the question didn't name", async () => {
      const page = await loadList();
      load(true, "fix/upload");
      answerPrompts(page, true);
      await page.actions.discard("a");
      expect(toasts.info.mock.calls).toEqual([
        ["Session discarded. Its branch fix/upload was kept."],
      ]);
    });
  });

  it("names what git ignores in its worktree, and looks nowhere else", async () => {
    const page = await loadList([
      summary("a"),
      summary("b", {
        workspace: { ...NO_WORKSPACE, mode: "checkout", path: REPO },
      }),
    ]);
    fake.answers = { sessionHasWork: false };
    fake.ignored = async () => ({ names: ["draft.local"], more: 0 });
    const asked = answerPrompts(page, false);
    await page.actions.discard("a");
    await page.actions.discard("b");
    expect(asked[0]).toBe(
      "Discard “Session a”? Deletes the session, its worktree and its conversation. Git ignores draft.local, which goes too. This can't be undone.",
    );
    expect(asked[1]).not.toContain("draft.local");
  });

  const contained = (change: Partial<SessionSummary> = {}) =>
    summary("a", { isolation: "container", ...change });
  const ASIDE = "C:/aside/a";

  it("names the repository a container's agent left, wherever it goes along", async () => {
    const page = await loadList([contained()]);
    fake.answers = {
      sessionHasWork: false,
      sessionSetAside: [ASIDE],
      keepSessionAs: KEPT,
      removeSession: undefined,
    };
    const asked = answerPrompts(page, false);
    await page.actions.discard("a");
    expect(asked[0]).toContain(`set aside at ${ASIDE}, goes too.`);
    expect(await press(page, "a", { squash: false })).toBe(true);
    await settle();
    expect(toasts.info.mock.calls).toEqual([
      [
        `The agent had made a repository of its own in this session's folder. It is set aside until you delete the session: ${ASIDE}`,
      ],
    ]);
    emit({ kind: "upserted", summary: contained({ kept: true }) });
    await page.actions.remove("a");
    expect(asked[1]).toContain(`set aside at ${ASIDE}, goes too.`);
  });

  it("says before it deletes that it couldn't look, and only then", async () => {
    const page = await loadList([contained()]);
    fake.answers = { sessionHasWork: false, keepSessionAs: KEPT };
    const asked = answerPrompts(page, false);
    const refuse = async () => {
      await settle();
      await callsOf("sessionSetAside").at(-1)?.reject();
    };
    const discarded = page.actions.discard("a");
    await refuse();
    await discarded;
    await press(page, "a", { squash: false });
    await refuse();
    expect(toasts.info).not.toHaveBeenCalled();
    emit({ kind: "upserted", summary: contained({ kept: true }) });
    const removed = page.actions.remove("a");
    await refuse();
    await removed;
    expect(asked).toHaveLength(2);
    for (const one of asked)
      expect(one).toContain(
        "GitDesktop couldn't check whether the agent left a repository of its own in this session's folder.",
      );
  });

  it("reads the branches again once a kept session is deleted", async () => {
    const page = await loadList([summary("a", { kept: true })]);
    const [{ queryClient }, { branchesOptions }] = await Promise.all([
      import("@/lib/query-client"),
      import("@/lib/git/queries"),
    ]);
    const { queryKey } = branchesOptions(REPO);
    queryClient.setQueryData(queryKey, []);
    answerPrompts(page, true);
    const removed = page.actions.remove("a");
    await vi.waitFor(() => expect(callsOf("removeSession")).toHaveLength(1));
    const isOld = () => queryClient.getQueryState(queryKey)?.isInvalidated;
    expect(isOld()).toBe(false);
    await callsOf("removeSession")[0].resolve();
    expect(await removed).toBe(true);
    expect(isOld()).toBe(true);
  });

  it("asks nothing of the kind for a session on this computer", async () => {
    const page = await loadList([summary("a", { kept: true }), summary("b")]);
    fake.answers = { sessionHasWork: false };
    answerPrompts(page, false);
    await page.actions.remove("a");
    await page.actions.discard("b");
    expect(order()).toEqual(["sessionHasWork"]);
  });

  it("doesn't ask about a deletion once the repository changed", async () => {
    const page = await loadList([contained({ kept: true })]);
    const asked = answerPrompts(page, true);
    const removed = page.actions.remove("a");
    await page.goTo(OTHER_REPO);
    await callsOf("sessionSetAside")[0].resolve([]);
    expect(await removed).toBe(false);
    expect(asked).toEqual([]);
  });

  it("asks once about a deletion that is pressed twice, and again later", async () => {
    const page = await loadList([contained({ kept: true })]);
    const { answer, noteCloseCompleted } = page.useConfirm.getState();
    const request = () => page.useConfirm.getState().request;
    const first = page.actions.remove("a");
    const second = page.actions.remove("a");
    // It only looks yet.
    expect(page.get().busy).toEqual({});
    for (const look of callsOf("sessionSetAside")) await look.resolve([]);
    await vi.waitFor(() => expect(request()).not.toBeNull());
    answer(false);
    noteCloseCompleted();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(request()).toBeNull();
    expect(await Promise.all([first, second])).toEqual([false, false]);
    fake.answers = { sessionSetAside: [] };
    const again = page.actions.remove("a");
    await vi.waitFor(() => expect(request()).not.toBeNull());
    answer(false);
    expect(await again).toBe(false);
  });

  it("does nothing when the user says no", async () => {
    const page = await loadList();
    fake.answers = { sessionHasWork: false };
    const asked = answerPrompts(page, false);
    expect(await page.actions.discard("a")).toBe(false);
    expect(asked[0]).toContain("no changes to lose");
    expect(order()).toEqual(["sessionHasWork"]);
  });

  it("takes an unread answer for work", async () => {
    const page = await loadList();
    const asked = answerPrompts(page, false);
    const discarded = page.actions.discard("a");
    await callsOf("sessionHasWork")[0].reject();
    await discarded;
    expect(asked[0]).toContain("throwing away the agent's work");
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it.each(["none", "checkout"] as const)(
    "never releases a folder that isn't the session's: %s",
    async (mode) => {
      const page = await loadList([
        summary("a", { workspace: { ...NO_WORKSPACE, mode, path: REPO } }),
      ]);
      fake.answers = { sessionHasWork: false };
      answerPrompts(page, true);
      const gone = page.actions.discard("a");
      await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
      // There is nothing to compare.
      expect(toldOf(0)).toBeUndefined();
      await callsOf("discardSession")[0].resolve(null);
      expect(await gone).toBe(true);
      expect(order()).toEqual([
        "sessionHasWork",
        "discardSession",
        "end shell",
      ]);
    },
  );

  it.each([
    ["the session went away", () => emit({ kind: "removed", id: "a" })],
    [
      "it went back to work",
      () => emit({ kind: "upserted", summary: working("a") }),
    ],
    ["the repository changed", (page: Page) => page.goTo(OTHER_REPO)],
  ])("doesn't ask once %s", async (_, move) => {
    const page = await loadList();
    const asked = answerPrompts(page, true);
    const discarded = page.actions.discard("a");
    await move(page);
    await callsOf("sessionHasWork")[0].resolve(true);
    expect(await discarded).toBe(false);
    expect(asked).toEqual([]);
  });

  it("deletes nothing when the session works again by the time of the answer", async () => {
    const page = await loadList();
    fake.answers = { sessionHasWork: true };
    answerPrompts(page, true, () =>
      emit({ kind: "upserted", summary: working("a") }),
    );
    expect(await page.actions.discard("a")).toBe(false);
    expect(order()).toEqual(["sessionHasWork"]);
  });

  it("clears its mark and leaves the selection to the removal", async () => {
    const page = await loadList();
    await openOn(page, "a");
    fake.answers = { sessionHasWork: true };
    answerPrompts(page, true);
    const discarded = page.actions.discard("a");
    await settle();
    page.get().setActive("b");
    await callsOf("discardSession")[0].resolve(DISCARDED);
    expect(await discarded).toBe(true);
    expect(page.get()).toMatchObject({ busy: {}, activeId: "b" });
    expect(page.get().summaries.a).toBeDefined();
    emit({ kind: "removed", id: "a" });
    expect(page.get().activeId).toBe("b");
  });

  it("finishes what stopped half way in a folder", async () => {
    const cut = { removingSince: 1, removingBy: "discard" } as const;
    refusal.mockResolvedValue("dirty");
    const page = await loadList([summary("a", { ...cut, changes: undefined })]);
    fake.answers = { resumeSession: undefined, keepSessionAs: KEPT };
    // What is left is deleted before it is built again.
    expect(await page.actions.resume("a")).toBe(true);
    expect(order()).toEqual([
      "release C:/worktrees/a",
      "resumeSession",
      "forget",
      "done",
    ]);
    // Git would call what is missing an edit.
    expect(await press(page, "a", { squash: false })).toBe(true);
    expect(refusal).not.toHaveBeenCalled();
    emit({
      kind: "upserted",
      summary: summary("a", { ...cut, heldElsewhere: true }),
    });
    expect(await page.actions.resume("a")).toBe(false);
  });

  it("builds a folder again that was found missing, and then calls it there", async () => {
    const page = await loadList();
    const { folderIsBack, isFolderGone, useGoneFolders } = await import(
      "@/features/agent/store/folders"
    );
    fake.answers = { resumeSession: undefined };
    expect(await page.actions.resume("a")).toBe(false);
    useGoneFolders.setState({ paths: new Set(["C:/worktrees/a"]) });
    const isGone = () => isFolderGone(page.get().summaries.a);
    expect(isGone()).toBe(true);
    expect(await page.actions.resume("a")).toBe(true);
    expect(order()).toContain("resumeSession");
    expect(isGone()).toBe(false);
    folderIsBack("C:/worktrees/a");
  });

  it("resumes and deletes only a kept session", async () => {
    const page = await loadList([summary("a", { kept: true }), summary("b")]);
    fake.answers = { resumeSession: undefined, removeSession: undefined };
    const asked = answerPrompts(page, true);
    expect(await page.actions.resume("b")).toBe(false);
    expect(await page.actions.remove("b")).toBe(false);
    expect(await page.actions.resume("a")).toBe(true);
    expect(await page.actions.remove("a")).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("Delete this session?");
    expect(order()).toEqual(["resumeSession", "removeSession", "end shell"]);
  });
});

describe("side chats", () => {
  const chat = (id: string, change: Partial<SessionSummary> = {}) =>
    summary(id, {
      access: "plan",
      workspace: NO_WORKSPACE,
      links: [{ type: "sideOf", sessionId: "a" }],
      ...change,
    });
  const ASIDE = "new:side/a";
  const sideStore = async () => await import("@/features/agent/store/side");
  const write = (page: Page) =>
    page.get().setDraft(ASIDE, {
      text: "Why two loops?",
      attachments: [attachment("a1")],
      comments: [comment(1)],
      context: [issueBlock("42")],
    });
  const forks = () => callsOf("forkSession");

  it("go with a session that is discarded or deleted, which says so", async () => {
    const page = await loadList([summary("a"), chat("c1"), chat("c2")]);
    fake.answers = { sessionHasWork: false };
    const asked = answerPrompts(page, false);
    await page.actions.discard("a");
    emit({ kind: "removed", id: "c2" });
    await page.actions.discard("a");
    emit({ kind: "upserted", summary: summary("a", { kept: true }) });
    await page.actions.remove("a");
    expect(
      asked.map(
        (words) => /Its (2 )?side chats? go(es)? too[.]/.exec(words)?.[0],
      ),
    ).toEqual([
      "Its 2 side chats go too.",
      "Its side chat goes too.",
      "Its side chat goes too.",
    ]);
  });

  it("leave a session that another one needs as it is, before it asks", async () => {
    const page = await loadList([
      summary("a"),
      summary("copy", {
        access: "plan",
        workspace: NO_WORKSPACE,
        links: [{ type: "forkOf", sessionId: "a" }],
      }),
    ]);
    const asked = answerPrompts(page, true);
    expect(await page.actions.discard("a")).toBe(false);
    expect(asked).toEqual([]);
    expect(order()).toEqual([]);
    const why = expect.stringMatching(
      /^“.+” still needs this session[.] Discard that one first[.]$/,
    );
    expect(toasts.info.mock.calls).toEqual([[why]]);
    emit({ kind: "upserted", summary: summary("a", { kept: true }) });
    emit({
      kind: "upserted",
      summary: chat("copy", { workspace: summary("copy").workspace }),
    });
    expect(await page.actions.remove("a")).toBe(false);
    expect(asked).toEqual([]);
    expect(toasts.info.mock.calls).toEqual([[why], [why]]);
  });

  it("that work hold back what deletes their session, before it asks", async () => {
    const page = await loadList([
      summary("a", { workspace: NO_WORKSPACE }),
      chat("c1", { phase: "running" }),
    ]);
    const asked = answerPrompts(page, true);
    expect(await page.actions.discard("a")).toBe(false);
    emit({ kind: "upserted", summary: summary("a", { kept: true }) });
    expect(await page.actions.remove("a")).toBe(false);
    expect(asked).toEqual([]);
    expect(order()).toEqual([]);
    const why = "A side chat of this session is still working. Stop it first.";
    expect(toasts.info.mock.calls).toEqual([[why], [why]]);
    emit({ kind: "upserted", summary: chat("c1", { heldElsewhere: true }) });
    expect(await page.actions.remove("a")).toBe(false);
    expect(toasts.info).toHaveBeenLastCalledWith(
      "A side chat of this session is in use in another GitDesktop window.",
    );
  });

  it("that began to work during the prompt keep their session", async () => {
    const page = await loadList([summary("a", { kept: true }), chat("c1")]);
    answerPrompts(page, true, () =>
      emit({ kind: "upserted", summary: chat("c1", { phase: "running" }) }),
    );
    expect(await page.actions.remove("a")).toBe(false);
    expect(order()).toEqual([]);
  });

  it("that rest let the others of a group be discarded", async () => {
    const page = await loadList([
      summary("b", { groupId: "g" }),
      summary("a", { groupId: "g" }),
      chat("c1"),
    ]);
    fake.answers = { keepSessionAs: KEPT, discardSession: DISCARDED };
    answerPrompts(page, true);
    await press(page, "b", { squash: true, discardOthers: true });
    expect(order().slice(4)).toContain("discardSession");
  });

  it("start with what is written for them, which then leaves the box", async () => {
    const page = await loadList();
    const { openSide, NEW_SIDE_CHAT, useSideChats } = await sideStore();
    page.get().setActive("a");
    openSide("a", NEW_SIDE_CHAT);
    write(page);
    const draft = page.get().drafts[ASIDE];
    const asked = page.actions.askAside("a");
    expect(useSideChats.getState().asking).toEqual({ a: true });
    // A second press while it is on its way.
    expect(await page.actions.askAside("a")).toBe(false);
    expect(forks().map(({ args }) => args)).toEqual([
      [
        {
          id: "a",
          as: "side",
          workspace: { mode: "share" },
          prompt: {
            text: "Why two loops?",
            attachments: draft.attachments,
            comments: draft.comments,
            context: draft.context,
          },
          draftId: draft.id,
        },
      ],
    ]);
    // It is on its way, not gone.
    expect(page.get().drafts[ASIDE]).toBe(draft);
    // Marked text joins the next question.
    const marked = { type: "quote", title: "From", body: "x" } as const;
    page.get().setDraft(ASIDE, ({ context }) => ({
      context: [...context, marked],
    }));
    // Whatever is on screen by then.
    page.get().setActive("b");
    await forks()[0].resolve("c1");
    expect(await asked).toBe(true);
    expect(page.get().activeId).toBe("b");
    expect(page.get().drafts[ASIDE]).toMatchObject({
      text: "",
      attachments: [],
      comments: [],
      context: [marked],
    });
    expect(page.get().drafts.b).toBeUndefined();
    expect(useSideChats.getState()).toMatchObject({
      picked: { a: "c1" },
      asking: {},
    });
  });

  it("don't replace the one that was picked meanwhile", async () => {
    const page = await loadList([summary("a"), chat("c1")]);
    const { openSide, NEW_SIDE_CHAT, useSideChats } = await sideStore();
    openSide("a", NEW_SIDE_CHAT);
    write(page);
    const asked = page.actions.askAside("a");
    openSide("a", "c1");
    await forks()[0].resolve("c2");
    await asked;
    expect(useSideChats.getState().picked).toEqual({ a: "c1" });
    expect(page.get().drafts[ASIDE]).toBeUndefined();
  });

  it("keep the question in the box when they can't be made", async () => {
    const page = await loadList();
    write(page);
    const draft = page.get().drafts[ASIDE];
    const asked = page.actions.askAside("a");
    await forks()[0].reject("no");
    expect(await asked).toBe(false);
    expect(page.get().drafts).toEqual({ [ASIDE]: draft });
    expect(toasts.error.mock.calls).toEqual([["no"]]);
    expect(await page.actions.askAside("b")).toBe(false);
    void page.actions.askAside("a");
    expect(forks()).toHaveLength(2);
  });

  it("give the question back when their session went meanwhile", async () => {
    const page = await loadList();
    write(page);
    const { id } = page.get().drafts[ASIDE];
    page.get().setDraft(NEW, { text: "Another thing" });
    page.get().setActive("b");
    const asked = page.actions.askAside("a");
    emit({ kind: "removed", id: "a" });
    expect(page.get().drafts[ASIDE]).toBeUndefined();
    await forks()[0].reject("gone");
    expect(await asked).toBe(false);
    expect(Object.keys(page.get().drafts)).toEqual([NEW]);
    expect(page.get().drafts[NEW]).toMatchObject({
      text: "Another thing",
      unsent: [
        {
          text: "Why two loops?",
          draftId: id,
          why: "failed",
          attachments: [attachment("a1")],
        },
      ],
    });
    expect(toasts.composed.mock.calls[0][0].title).toBe(
      "That session isn't here any more. Your question waits above the box for a new session.",
    );
  });

  it("give it back where their repository is by then", async () => {
    const page = await loadList();
    write(page);
    const asked = page.actions.askAside("a");
    void page.relocateRepo(REPO, OTHER_REPO);
    emit({ kind: "removed", id: "a" });
    await forks()[0].reject("gone");
    expect(await asked).toBe(false);
    expect(Object.keys(page.get().drafts)).toEqual([`new:${OTHER_REPO}`]);
    expect(waiting(page, `new:${OTHER_REPO}`)).toEqual(["Why two loops?"]);
  });

  it("leave nothing behind when they were made and their session went", async () => {
    const page = await loadList();
    write(page);
    const asked = page.actions.askAside("a");
    emit({ kind: "removed", id: "a" });
    await forks()[0].resolve("c1");
    expect(await asked).toBe(true);
    expect(page.get().drafts).toEqual({});
  });
});

describe("going back, copying, going on", () => {
  it("rewinds to before the first turn", async () => {
    const page = await loadList();
    const done = page.actions.rewind("a", null, true);
    expect(page.get().busy).toEqual({ a: "rewind" });
    expect(await page.actions.rewind("a", null, true)).toBe(false);
    expect(callsOf("rewindSession")[0].args).toEqual(["a", null, true]);
    await callsOf("rewindSession")[0].resolve();
    expect(await done).toBe(true);
  });

  it("selects a copy only for a user who waited", async () => {
    const page = await loadList();
    page.get().setActive("a");
    const input = {
      id: "a",
      as: "fork",
      workspace: { mode: "share" },
    } as const;
    const first = page.actions.fork(input);
    await callsOf("forkSession")[0].resolve("copy-1");
    expect(await first).toBe(true);
    expect(page.get().activeId).toBe("copy-1");
    expect(toasts.info).not.toHaveBeenCalled();
    const second = page.actions.fork(input);
    page.get().setActive("b");
    await callsOf("forkSession")[1].resolve("copy-2");
    expect(await second).toBe(true);
    expect(page.get().activeId).toBe("b");
    expect(toasts.info.mock.calls).toEqual([
      ["Forked “Session a” in the background."],
    ]);
  });

  it("shows the conversation of what was started or copied, from behind a panel", async () => {
    const page = await loadList();
    const { setMaximized, useMaximized } = await import(
      "@/features/agent/store/front"
    );
    const isCovered = () => useMaximized.getState().isMaximized;
    setMaximized(true);
    page.get().setDraft(NEW, { text: "Fix it" });
    const started = page.actions.start(REPO, CHOICES);
    expect(isCovered()).toBe(true);
    // Its row comes later.
    await callsOf("createSession")[0].resolve("new-1");
    await started;
    expect(page.get().summaries["new-1"]).toBeUndefined();
    expect(isCovered()).toBe(false);

    setMaximized(true);
    const fork = () =>
      page.actions.fork({ id: "a", as: "fork", workspace: { mode: "share" } });
    const copied = fork();
    await callsOf("forkSession")[0].resolve("copy-1");
    await copied;
    expect(page.get().activeId).toBe("copy-1");
    expect(isCovered()).toBe(false);

    // Nothing comes up over a user who went on, and a side chat stays in its panel.
    setMaximized(true);
    const late = fork();
    page.get().setActive("b");
    await callsOf("forkSession")[1].resolve("copy-2");
    await late;
    page.get().setDraft(`new:side/b`, { text: "Why?" });
    const asked = page.actions.askAside("b");
    await callsOf("forkSession")[2].resolve("chat");
    expect(await asked).toBe(true);
    expect(isCovered()).toBe(true);
  });

  it("continues once per press", async () => {
    const page = await loadList();
    void page.actions.continueTurn("a");
    expect(await page.actions.continueTurn("a")).toBe(false);
    expect(callsOf("continueSession")).toHaveLength(1);
  });
});

describe("drafts in the store", () => {
  it("stay under their own key through a selection, a tab and a repository", async () => {
    const page = await loadList();
    page.get().setDraft(NEW, { text: "New one" });
    page.get().setDraft("a", ({ comments }) => ({
      comments: [...comments, comment(1)],
    }));
    const { drafts } = page.get();
    page.get().setActive("b");
    page.useUiStore.setState({ view: "settings", repoTab: "history" });
    await page.goTo(OTHER_REPO);
    await page.goTo(REPO);
    expect(page.get().drafts).toEqual(drafts);
  });

  it("survive a reload, the staging id included", async () => {
    const page = await loadPage();
    const id = page.draftIdOf(NEW);
    page.get().setDraft(NEW, { text: "Later", start: { model: "" } });
    page.get().setDraft("a", { text: "gone again" });
    page.get().setDraft("a", { text: "" });
    window.dispatchEvent(new Event("pagehide"));
    const again = await loadPage();
    expect(again.get().drafts).toEqual({
      [NEW]: {
        id,
        text: "Later",
        attachments: [],
        comments: [],
        context: [],
        start: { model: "" },
      },
    });
    expect(again.draftIdOf(NEW)).toBe(id);
  });

  it("go with their session, the stored copy too", async () => {
    const page = await loadList();
    page.get().setDraft("a", { text: "Unsent" });
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(1);
    emit({ kind: "removed", id: "a" });
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(0);
  });

  it("go with the session a question was for, and are never written back", async () => {
    const page = await loadList();
    page.get().setDraft("new:side/a", { text: "Why?" });
    window.dispatchEvent(new Event("pagehide"));
    // Another window asked it.
    localStorage.clear();
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(0);
    localStorage.setItem("gd-agent-draft:new:side/a", "written elsewhere");
    emit({ kind: "removed", id: "a" });
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(0);
    expect(page.get().drafts).toEqual({});
  });

  it("delete the stored copy another window wrote, with their session", async () => {
    await loadList();
    localStorage.setItem("gd-agent-draft:a", "written elsewhere");
    emit({ kind: "removed", id: "a" });
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(0);
  });

  it("take a changed queued message along with its session", async () => {
    const page = await loadList();
    const [mine, theirs, other] = ["a/q1", "a/q2", "b/q1"].map(
      (at) => `new:queued/${at}`,
    );
    page.get().setDraft(mine, { text: "Changed" });
    page.get().setDraft(other, { text: "Another session's" });
    localStorage.setItem(`gd-agent-draft:${theirs}`, "written elsewhere");
    window.dispatchEvent(new Event("pagehide"));
    emit({ kind: "removed", id: "a" });
    expect(Object.keys(page.get().drafts)).toEqual([other]);
    window.dispatchEvent(new Event("pagehide"));
    expect(Object.keys(localStorage)).toEqual([`gd-agent-draft:${other}`]);
  });

  describe("with a second window", () => {
    const box = { attachments: [], comments: [], context: [] };
    const NOTE = { path: "a.ts", side: "new", line: 1, excerpt: "x" } as const;
    /** What the other window makes of an entry; null = it sent or emptied it. */
    const elsewhere = (key: string, draft: Partial<Draft> | null) => {
      const name = `gd-agent-draft:${key}`;
      if (draft === null) localStorage.removeItem(name);
      else
        localStorage.setItem(
          name,
          JSON.stringify({
            at: Date.now(),
            draft: { id: "d", ...box, ...draft },
          }),
        );
    };
    const held = () => summary("a", { heldElsewhere: true });
    const letGo = () => emit({ kind: "upserted", summary: summary("a") });
    const focus = () => window.dispatchEvent(new Event("focus"));
    const loadPanel = () => import("@/features/agent/panel/store");

    it("show what it wrote in a session once it lets go", async () => {
      const page = await loadList([held()]);
      const { panelSession, openEditor } = await loadPanel();
      elsewhere("a", {
        text: "Long message",
        unfinished: [{ ...NOTE, text: "half" }],
      });
      emit({ kind: "upserted", summary: held() });
      expect(page.get().drafts.a).toBeUndefined();
      letGo();
      expect(page.get().drafts.a).toMatchObject({
        id: "d",
        text: "Long message",
      });
      expect(page.draftIdOf("a")).toBe("d");
      expect(panelSession("a").editors).toMatchObject([
        { text: "half", open: false, lines: NOTE },
      ]);
      // The next thing that is done here keeps all of it.
      openEditor("a", { ...NOTE, line: 9 }, "mouse");
      page.get().setDraft("a", { text: "Long message, and more" });
      window.dispatchEvent(new Event("pagehide"));
      const again = await loadPage();
      expect(again.get().drafts.a).toMatchObject({
        text: "Long message, and more",
        unfinished: [{ ...NOTE, text: "half" }],
      });
    });

    it("show what it changed of the session's queued messages, too", async () => {
      const [was, sent, other] = ["a/q1", "a/q2", "b/q1"].map(
        (at) => `new:queued/${at}`,
      );
      elsewhere(sent, { text: "Sent there" });
      const page = await loadList([held()]);
      elsewhere(was, { text: "Changed there" });
      elsewhere(sent, null);
      elsewhere(other, { text: "Another session's" });
      letGo();
      const { drafts } = page.get();
      expect(drafts[was]).toMatchObject({ text: "Changed there" });
      expect(Object.keys(drafts)).toEqual([was]);
    });

    it("no longer show what it sent", async () => {
      elsewhere("a", { text: "Sent", unfinished: [{ ...NOTE, text: "half" }] });
      const page = await loadList([held()]);
      const { panelSession } = await loadPanel();
      expect(page.get().drafts.a.text).toBe("Sent");
      expect(panelSession("a").editors).toHaveLength(1);
      elsewhere("a", null);
      emit({ kind: "all", summaries: [summary("a")] });
      expect(page.get().drafts).toEqual({});
      expect(panelSession("a").editors).toEqual([]);
      window.dispatchEvent(new Event("pagehide"));
      expect(localStorage.length).toBe(0);
    });

    it("stay when they were typed here, with its texts beside them", async () => {
      const page = await loadList([held()]);
      const { panelSession, openEditor, patchEditor } = await loadPanel();
      page.get().setDraft("a", { text: "Typed here" });
      const mine = openEditor("a", NOTE, "mouse");
      patchEditor("a", mine, { text: "mine" });
      window.dispatchEvent(new Event("pagehide"));
      elsewhere("a", {
        text: "Typed there",
        unfinished: [
          { ...NOTE, text: "mine" },
          { ...NOTE, line: 2, text: "theirs" },
        ],
      });
      letGo();
      expect(page.get().drafts.a).toMatchObject({
        text: "Typed here",
        unfinished: [{ text: "mine" }, { text: "theirs" }],
      });
      expect(waiting(page, "a")).toEqual(["Typed there"]);
      expect(panelSession("a").editors).toMatchObject([
        { id: mine, text: "mine", open: true },
        { text: "theirs", open: false },
      ]);
      // It lets go again, with nothing new.
      window.dispatchEvent(new Event("pagehide"));
      const { a } = page.get().drafts;
      emit({ kind: "upserted", summary: held() });
      letGo();
      expect(page.get().drafts.a).toBe(a);
      // It read what this window stored, and sent it.
      elsewhere("a", null);
      emit({ kind: "upserted", summary: held() });
      letGo();
      expect(page.get().drafts.a).toBeUndefined();
    });

    it("show the new-session text it left, on coming back to this one", async () => {
      const page = await loadList();
      const wrote = (text: string) => elsewhere(NEW, { text });
      wrote("Hel");
      expect(page.get().drafts[NEW]).toBeUndefined();
      focus();
      expect(page.get().drafts[NEW].text).toBe("Hel");
      // Nobody touched it here, so it goes on.
      wrote("Hello");
      focus();
      expect(page.get().drafts[NEW].text).toBe("Hello");
      page.get().setDraft(NEW, { text: "Hello from here" });
      window.dispatchEvent(new Event("pagehide"));
      wrote("Hello there");
      focus();
      expect(page.get().drafts[NEW]).toMatchObject({ text: "Hello from here" });
      expect(waiting(page, NEW)).toBeUndefined();
    });

    it("keep a pick that was made in an empty new-session box", async () => {
      const page = await loadList();
      page.get().setDraft(NEW, { start: { access: "plan" } });
      elsewhere(NEW, { text: "Theirs" });
      focus();
      expect(page.get().drafts[NEW]).toMatchObject({
        text: "",
        start: { access: "plan" },
      });
    });
  });

  describe("for a side chat, in two windows", () => {
    const ASIDE = "new:side/a";
    /** Two pages over one storage. The first one's listeners are gone, so it stores by its
     *  timer. */
    async function openWindows() {
      const pages = [await loadList([summary("a")])];
      const watches = [fake.watches[0]];
      pages.push(await loadList([summary("a")]));
      watches.push(fake.watches[0]);
      vi.useFakeTimers();
      const tell = (at: number, heldElsewhere: boolean, isAll = false) => {
        const a = summary("a", { heldElsewhere });
        watches[at].emit(
          isAll
            ? { kind: "all", summaries: [a] }
            : { kind: "upserted", summary: a },
        );
      };
      return {
        write: (at: number, text: string) => {
          pages[at].get().setDraft(ASIDE, { text });
          vi.advanceTimersByTime(500);
        },
        /** The window works in the session and lets go of it, which the other one hears. */
        useIn: async (
          at: number,
          work: (page: Page) => unknown = () => undefined,
          isAll = false,
        ) => {
          tell(1 - at, true);
          await work(pages[at]);
          vi.advanceTimersByTime(500);
          tell(1 - at, false, isAll);
        },
        boxes: () =>
          pages.map((page) => page.get().drafts[ASIDE]?.text ?? null),
        above: (at: number) => waiting(pages[at], ASIDE),
      };
    }
    const ask = async (page: Page) => {
      const asked = page.actions.askAside("a");
      await callsOf("forkSession").at(-1)?.resolve("c1");
      expect(await asked).toBe(true);
    };

    it.each([
      ["a summary", false],
      ["a whole list", true],
    ])("show what was typed there, told by %s", async (_, isAll) => {
      const { write, useIn, boxes } = await openWindows();
      await useIn(0, () => write(0, "Why two loops?"), isAll);
      expect(boxes()).toEqual(["Why two loops?", "Why two loops?"]);
    });

    it("no longer show what was asked there, wherever it was typed", async () => {
      const { write, useIn, boxes } = await openWindows();
      await useIn(0, () => write(0, "Why two loops?"));
      await useIn(0, ask);
      expect(boxes()).toEqual([null, null]);
      await useIn(0, () => write(0, "And here?"));
      await useIn(1, ask);
      expect(boxes()).toEqual([null, null]);
      expect(localStorage.length).toBe(0);
    });

    it("keep both when each window typed one", async () => {
      const { write, useIn, boxes, above } = await openWindows();
      write(1, "Typed here");
      await useIn(0, () => write(0, "Typed there"));
      expect(boxes()).toEqual(["Typed there", "Typed here"]);
      expect(above(1)).toEqual(["Typed there"]);
    });
  });

  it("go when the window that has their session now sent them", async () => {
    const page = await loadList([summary("a"), summary("b")]);
    page.get().setDraft("a", { text: "Typed and stored" });
    page.get().setDraft("b", { text: "Typed and stored" });
    window.dispatchEvent(new Event("pagehide"));
    for (const id of ["a", "b"])
      emit({ kind: "upserted", summary: summary(id, { heldElsewhere: true }) });
    page.get().setDraft("b", { text: "Changed since" });
    window.dispatchEvent(new Event("pagehide"));
    page.get().setDraft("b", { text: "Changed again" });
    localStorage.clear();
    for (const id of ["a", "b"])
      emit({ kind: "upserted", summary: summary(id) });
    expect(page.get().drafts.a).toBeUndefined();
    expect(page.get().drafts.b.text).toBe("Changed again");
  });

  it("outlive a start in another window", async () => {
    const page = await loadList();
    page.get().setDraft(NEW, { text: "Typed here" });
    window.dispatchEvent(new Event("pagehide"));
    localStorage.clear();
    const again = await loadPage();
    expect(again.get().drafts[NEW].text).toBe("Typed here");
  });

  it("wait above the one already at a moved repository's new folder", async () => {
    const page = await loadList();
    const THERE = `new:${OTHER_REPO}`;
    page.get().setDraft(NEW, { text: "Old", attachments: [attachment("a1")] });
    page
      .get()
      .setDraft(THERE, { text: "New", attachments: [attachment("b1")] });
    void page.relocateRepo(REPO, OTHER_REPO);
    expect(Object.keys(page.get().drafts)).toEqual([THERE]);
    expect(page.get().drafts[THERE]).toMatchObject({
      text: "New",
      attachments: [attachment("b1")],
      unsent: [{ text: "Old", attachments: [attachment("a1")] }],
    });
  });

  it("follow a repository that moves while they are being sent", async () => {
    const page = await loadList();
    const THERE = `new:${OTHER_REPO}`;
    page.get().setDraft(NEW, { text: "Sent" });
    const started = page.actions.start(REPO, CHOICES);
    void page.relocateRepo(REPO, OTHER_REPO);
    // Someone writes in the moved repository, and another one takes the old folder.
    page.get().setDraft(THERE, { text: "Since" });
    page.get().setDraft(NEW, { text: "Unrelated" });
    await callsOf("createSession")[0].reject();
    expect(await started).toBe(false);
    expect(page.get().drafts[THERE].text).toBe("Since");
    expect(waiting(page, THERE)).toEqual(["Sent"]);
    expect(page.get().drafts[NEW].text).toBe("Unrelated");
  });

  it("take a file under the id they have once it is there", async () => {
    const page = await loadList();
    const THERE = `new:${OTHER_REPO}`;
    page.get().setDraft(NEW, { text: "Old" });
    page.get().setDraft(THERE, { text: "New" });
    const before = page.draftIdOf(NEW);
    const after = page.draftIdOf(THERE);
    const attached = page.actions.attach(NEW, "a.png", { path: "C:/a.png" });
    void page.relocateRepo(REPO, OTHER_REPO);
    await callsOf("addAttachment")[0].resolve(attachment("a1"));
    await callsOf("addAttachment")[1]?.resolve(attachment("a2"));
    expect(await attached).toBe(true);
    expect(callsOf("addAttachment").map(({ args }) => args[0])).toEqual([
      before,
      after,
    ]);
    expect(page.get().drafts[THERE]).toMatchObject({
      id: after,
      attachments: [attachment("a2")],
    });
  });

  it("take no file that failed, nor one for a session that is gone", async () => {
    const page = await loadList();
    const gone = page.actions.attach("a", "a.png", { path: "C:/a.png" });
    emit({ kind: "removed", id: "a" });
    await callsOf("addAttachment")[0].resolve(attachment("a1"));
    await gone;
    const failed = page.actions.attach("b", "b.png", { path: "C:/b.png" });
    await callsOf("addAttachment")[1].reject();
    expect(await failed).toBe(false);
    expect(page.get().drafts).toEqual({});
  });

  it("take no file that was on its way into a box when its session went", async () => {
    const page = await loadList();
    const { addFiles } = await import("@/features/agent/composer/attachments");
    const free = {
      images: null,
      files: null,
      both: null,
      agent: "claude" as const,
    };
    const keys = ["a", "new:side/a"];
    const added = keys.map((key) => addFiles(key, ["C:/a.png"], free));
    await settle();
    emit({ kind: "removed", id: "a" });
    expect(callsOf("addAttachment")).toHaveLength(2);
    await callsOf("addAttachment")[0].resolve(attachment("a1"));
    await callsOf("addAttachment")[1].resolve(attachment("a2"));
    await Promise.all(added);
    expect(page.get().drafts).toEqual({});
  });

  it("follow a repository that moves, with its selection", async () => {
    const page = await loadList();
    page.get().setActive("a");
    page.get().setDraft(NEW, { text: "Later" });
    const id = page.draftIdOf(NEW);
    void page.relocateRepo(REPO, OTHER_REPO);
    expect(callsOf("relocateSessions")[0].args).toEqual([REPO, OTHER_REPO]);
    expect(Object.keys(page.get().drafts)).toEqual([`new:${OTHER_REPO}`]);
    expect(page.draftIdOf(`new:${OTHER_REPO}`)).toBe(id);
    emit({ kind: "upserted", summary: summary("a", { repoPath: OTHER_REPO }) });
    await page.goTo(OTHER_REPO);
    expect(page.get().activeId).toBe("a");
  });
});

const NOTHING_IMPORTED: SummaryEvent = {
  kind: "import",
  running: false,
  stopped: false,
  failed: 0,
  unreadable: [],
};
const IMPORTING: SummaryEvent = { ...NOTHING_IMPORTED, running: true };

describe("a session that may still come over from an older version", () => {
  it("is waited for, however long the import takes", async () => {
    const page = await loadList([]);
    emit(IMPORTING);
    const opened = page.entry.openSession("old");
    await settle();
    emit({ kind: "upserted", summary: summary("other") });
    await settle();
    expect(toasts.plain).not.toHaveBeenCalled();
    emit({ kind: "upserted", summary: summary("old", { imported: true }) });
    expect(await opened).toBe(true);
    expect(page.get().activeId).toBe("old");
  });

  it("is gone only once the import ended without it", async () => {
    const page = await loadList([]);
    const opened = page.entry.openSession("ghost");
    emit(IMPORTING);
    await settle();
    expect(toasts.plain).not.toHaveBeenCalled();
    emit(NOTHING_IMPORTED);
    expect(await opened).toBe(false);
    expect(toasts.plain).toHaveBeenCalledOnce();
  });

  it("is given up for what the user did meanwhile", async () => {
    const page = await loadList([]);
    emit(IMPORTING);
    const opened = page.entry.openSession("old");
    await settle();
    page.useUiStore.getState().setRepoTab("history");
    emit({ kind: "upserted", summary: summary("old") });
    expect(await opened).toBe(false);
    expect(page.useUiStore.getState().repoTab).toBe("history");
    expect(toasts.plain).not.toHaveBeenCalled();
  });

  it("isn't waited for when no word on an import comes at all", async () => {
    const page = await loadList([]);
    vi.useFakeTimers();
    const opened = page.entry.openSession("ghost");
    await vi.advanceTimersByTimeAsync(999);
    expect(toasts.plain).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    expect(await opened).toBe(false);
    expect(toasts.plain).toHaveBeenCalledOnce();
  });
});

describe("after the engine was shut down for an update that wasn't installed", () => {
  it("watches again and opens the session on screen anew", async () => {
    const page = await loadList();
    await openOn(page, "a");
    fake.log = [];
    void page.reopenAgentSessions();
    await callsOf("reopenSessions")[0].resolve();
    expect(fake.log).toEqual(["reopenSessions", "watch"]);
    expect(page.get().summaries.a).toBeDefined();
    await callsOf("watch").at(-1)?.resolve();
    expect(fake.log.filter((line) => line.startsWith("open"))).toEqual([
      "open a",
    ]);
  });

  it("starts nothing on a page that never watched", async () => {
    const page = await loadPage();
    const reopened = page.reopenAgentSessions();
    await callsOf("reopenSessions")[0].resolve();
    await reopened;
    expect(fake.log).toEqual(["reopenSessions"]);
  });
});

describe("the ways in", () => {
  it("shows the composer with the seed in it", async () => {
    const page = await loadList();
    page.get().setActive("a");
    page.useUiStore.setState({ repoTab: "issues" });
    page.entry.openNewSession(REPO, {
      context: [issueBlock("42")],
      start: { access: "plan" },
    });
    expect(page.get().activeId).toBeNull();
    expect(page.useUiStore.getState().repoTab).toBe("agent");
    expect(page.get().drafts[NEW]).toMatchObject({
      context: [issueBlock("42")],
      start: { access: "plan" },
    });
  });

  it("shows another repository's composer, whatever was selected there", async () => {
    const page = await loadList([
      summary("a"),
      summary("x", { repoPath: OTHER_REPO }),
    ]);
    page.get().setActive("a");
    page.get().setActive("x");
    page.entry.openNewSession(OTHER_REPO);
    await settle();
    expect(page.useUiStore.getState()).toMatchObject({
      repoPath: OTHER_REPO,
      repoName: "docs",
      repoTab: "agent",
    });
    expect(page.get().activeId).toBeNull();
    await page.goTo(REPO);
    expect(page.get().activeId).toBe("a");
  });

  it("opens a session of this repository, from under Settings too", async () => {
    const page = await loadList();
    page.useUiStore.setState({ view: "settings", repoTab: "history" });
    expect(await page.entry.openSession("a")).toBe(true);
    expect(page.useUiStore.getState()).toMatchObject({
      view: "repo",
      repoTab: "agent",
    });
    expect(page.get().activeId).toBe("a");
  });

  it("opens a session of another repository, and only that one", async () => {
    const page = await loadList([
      summary("a"),
      summary("x", { repoPath: OTHER_REPO }),
      summary("y", { repoPath: OTHER_REPO }),
    ]);
    page.get().setActive("y");
    const onApplied = vi.fn();
    expect(await page.entry.openSession("x", { onApplied })).toBe(true);
    await settle();
    expect(page.get().activeId).toBe("x");
    expect(onApplied).toHaveBeenCalledOnce();
    expect(fake.log).toEqual(["watch", "open x"]);
  });

  it("selects nothing when the landing was refused", async () => {
    const page = await loadList([summary("x", { repoPath: OTHER_REPO })]);
    await page.entry.openSession("x", { stillValid: () => false });
    await settle();
    expect(page.get().activeId).toBeNull();
    expect(page.useUiStore.getState().repoPath).toBe(REPO);
  });

  it("lets a landing be refused in the open repository too", async () => {
    const page = await loadList();
    page.useUiStore.setState({ repoTab: "history" });
    const landing = { stillValid: vi.fn(() => false), onApplied: vi.fn() };
    expect(await page.entry.openSession("a", landing)).toBe(false);
    expect(page.get().activeId).toBeNull();
    expect(page.useUiStore.getState().repoTab).toBe("history");
    expect(landing.onApplied).not.toHaveBeenCalled();
    const { interactionEpoch } = page.useUiStore.getState();
    expect(landing.stillValid).toHaveBeenCalledWith(interactionEpoch);
  });

  it("says when a session is gone, or the list couldn't be read", async () => {
    const page = await loadPage();
    const opened = page.entry.openSession("ghost");
    await callsOf("watch")[0].reject("no list");
    expect(await opened).toBe(false);
    expect(toasts.error.mock.calls).toEqual([["no list"]]);
    const again = page.entry.openSession("ghost");
    emit({ kind: "all", summaries: [] });
    emit(NOTHING_IMPORTED);
    await callsOf("watch")[1].resolve();
    expect(await again).toBe(false);
    expect(toasts.plain.mock.calls).toEqual([
      ["That session isn't here any more."],
    ]);
  });

  it("yields to a move made while the list was loading", async () => {
    const page = await loadPage();
    const opened = page.entry.openSession("a");
    page.useUiStore.getState().setRepoTab("history");
    emit({ kind: "all", summaries: [summary("a")] });
    await callsOf("watch")[0].resolve();
    expect(await opened).toBe(false);
    expect(page.useUiStore.getState().repoTab).toBe("history");
  });
});
