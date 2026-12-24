import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageEvent } from "@/features/agent/contract";
import { expectedSnapshot, titled, turnEnded } from "./fixtures/agent/sessions";
import {
  callsOf,
  channelOf,
  emit,
  fake,
  loadList,
  loadPage,
  openOn,
  type Page,
  settle,
  unloadPage,
} from "./fixtures/agent/store-harness";
import {
  asking,
  manySummaries,
  NO_WORKSPACE,
  OTHER_REPO,
  REPO,
  summary,
  working,
} from "./fixtures/agent/summaries";

const { ensureNumbers } = vi.hoisted(() => ({ ensureNumbers: vi.fn() }));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/agent/agentNumber", () => ({
  useAgentNumbers: { getState: () => ({ ensure: ensureNumbers }) },
}));
vi.mock("@/features/terminal/session-shells", () => ({
  releaseFolder: vi.fn(),
  endSessionShell: vi.fn(),
}));

beforeEach(async () => {
  await unloadPage();
  localStorage.clear();
  ensureNumbers.mockClear();
});
afterEach(() => vi.useRealTimers());

const opens = () => fake.log.filter((line) => /^(open|close)/.test(line));
const titleOf = (page: Page, id: string) => page.get().open[id]?.record.title;

describe("opening and closing", () => {
  it("opens one at a time, and never the ones passed over", async () => {
    const page = await loadList();
    page.get().setActive("a");
    page.get().setActive("b");
    page.get().setActive("c");
    expect(page.get().activeId).toBe("c");
    await settle();
    expect(opens()).toEqual(["open a"]);
    await channelOf("a").open();
    expect(opens()).toEqual(["open a", "open c", "close a #1"]);
    expect(page.get().open.a).toBeUndefined();
    await channelOf("c").open();
    expect(Object.keys(page.get().open)).toEqual(["c"]);
    // A late event of the closed one changes nothing.
    channelOf("a").emit(titled("Late", 11));
    expect(page.get().open.a).toBeUndefined();
  });

  it("stores a session that is selected again before it opened", async () => {
    const page = await loadList();
    page.get().setActive("a");
    page.get().setActive("b");
    page.get().setActive("a");
    await channelOf("a").open();
    expect(opens()).toEqual(["open a"]);
    expect(page.get().open.a).toBeDefined();
  });

  it("applies what arrives before the snapshot after it", async () => {
    const page = await loadList();
    page.get().setActive("a");
    channelOf("a").emit(titled("Old", 10));
    channelOf("a").emit(titled("Newer", 11));
    await channelOf("a").open({ seq: 10 });
    expect(titleOf(page, "a")).toBe("Newer");
    channelOf("a").emit(titled("Newest", 12));
    expect(titleOf(page, "a")).toBe("Newest");
    expect(page.get().open.a.seq).toBe(12);
  });

  it("opens the session both folds agree on", async () => {
    const page = await loadList([summary("s1")]);
    await openOn(page, "s1", expectedSnapshot);
    expect(page.get().open.s1).toEqual(expectedSnapshot);
  });

  it("uses the open one again within the grace time, and closes it after", async () => {
    const page = await loadList();
    await openOn(page, "a");
    await openOn(page, "b");
    vi.useFakeTimers();
    page.get().setActive("a");
    await vi.advanceTimersByTimeAsync(10_000);
    page.get().setActive("b");
    await vi.advanceTimersByTimeAsync(14_999);
    expect(opens()).toEqual(["open a", "open b"]);
    channelOf("a").emit(titled("Still live", 11));
    expect(titleOf(page, "a")).toBe("Still live");
    await vi.advanceTimersByTimeAsync(1);
    expect(opens()).toEqual(["open a", "open b", "close a #1"]);
    expect(Object.keys(page.get().open)).toEqual(["b"]);
  });

  it("lets three linger and closes the oldest for a fourth", async () => {
    const page = await loadList();
    for (const id of ["a", "b", "c", "d"]) await openOn(page, id);
    expect(opens().filter((line) => line.startsWith("close"))).toEqual([]);
    // Back to the oldest one: leaving "d" must not close what was just selected.
    page.get().setActive("a");
    await settle();
    expect(Object.keys(page.get().open).sort()).toEqual(["a", "b", "c", "d"]);
    await openOn(page, "e");
    expect(opens().at(-1)).toBe("close b #2");
  });

  it("keeps a failed open's error until a retry or the next selection", async () => {
    const page = await loadList();
    page.get().setActive("a");
    await channelOf("a").fail("no");
    expect(page.get().openErrors).toEqual({ a: "no" });
    expect(page.get().open).toEqual({});
    expect(opens()).toEqual(["open a"]);
    page.get().retryOpen("a");
    expect(page.get().openErrors).toEqual({});
    await channelOf("a").fail("again");
    page.get().setActive("b");
    await channelOf("b").open();
    page.get().setActive("a");
    await channelOf("a").open();
    expect(page.get().openErrors).toEqual({});
    expect(page.get().open.a).toBeDefined();
  });

  it("closes the channel when a held event can't be applied", async () => {
    const page = await loadList([summary("s1")]);
    page.get().setActive("s1");
    channelOf("s1").emit({
      kind: "itemUpserted",
      turnId: "t1",
      seq: 999,
    } as unknown as PageEvent);
    await channelOf("s1").open(expectedSnapshot);
    expect(page.get().open).toEqual({});
    expect(page.get().openErrors.s1).toBeInstanceOf(TypeError);
    expect(opens()).toEqual(["open s1", "close s1 #1"]);
  });

  it("closes a session removed while it opens, and stores nothing", async () => {
    const page = await loadList();
    page.get().setActive("a");
    emit({ kind: "removed", id: "a" });
    expect(page.get().activeId).toBeNull();
    await settle();
    expect(opens()).toEqual(["open a"]);
    await channelOf("a").open();
    expect(opens()).toEqual(["open a", "close a #1"]);
    expect(page.get().open).toEqual({});
    expect(page.get().openErrors).toEqual({});
  });

  it("drops everything about a removed session and shows the composer", async () => {
    const page = await loadList();
    await openOn(page, "a");
    page.get().setDraft("a", { text: "Unsent" });
    page.useAgentStore.setState({ busy: { a: "keep", b: "keep" } });
    emit({ kind: "removed", id: "a" });
    await settle();
    const { summaries, open, drafts, busy, activeId } = page.get();
    expect(summaries.a).toBeUndefined();
    expect({ open, drafts, busy, activeId }).toEqual({
      open: {},
      drafts: {},
      busy: { b: "keep" },
      activeId: null,
    });
    expect(opens()).toEqual(["open a", "close a #1"]);
  });

  it("opens a session anew once another window let go of it", async () => {
    const page = await loadList([summary("a", { heldElsewhere: true })]);
    await openOn(page, "a", { heldElsewhere: true });
    emit({ kind: "upserted", summary: working("a", { heldElsewhere: true }) });
    expect(opens()).toEqual(["open a"]);
    emit({ kind: "upserted", summary: summary("a") });
    await settle();
    // What is on screen stays until the new snapshot is in.
    expect(page.get().open.a.heldElsewhere).toBe(true);
    expect(opens()).toEqual(["open a", "open a", "close a #1"]);
    await channelOf("a").open({ seq: 20 });
    expect(page.get().open.a).toMatchObject({ heldElsewhere: false, seq: 20 });
  });
});

/** The side chat's own state, read through the page that is loaded. */
const sideStore = async () =>
  (await import("@/features/agent/store/side")).useSideChats;
const chat = (id: string, parent: string, change = {}) =>
  summary(id, {
    access: "plan",
    workspace: NO_WORKSPACE,
    links: [{ type: "sideOf", sessionId: parent }],
    ...change,
  });

describe("a side chat beside its session", () => {
  const withChats = (...more: Parameters<typeof loadList>[0] & object) =>
    loadList([
      summary("a"),
      summary("b"),
      chat("c1", "a"),
      chat("c2", "a"),
      ...more,
    ]);
  const openIds = (page: Page) => Object.keys(page.get().open).sort();

  it("opens after it, one at a time, and both stream", async () => {
    const page = await withChats();
    page.get().setActive("a");
    page.showSide("c1");
    await settle();
    expect(opens()).toEqual(["open a"]);
    await channelOf("a").open();
    expect(opens()).toEqual(["open a", "open c1"]);
    await channelOf("c1").open();
    channelOf("a").emit(titled("Session goes on", 11));
    channelOf("c1").emit(titled("Chat answers", 11));
    expect(titleOf(page, "a")).toBe("Session goes on");
    expect(titleOf(page, "c1")).toBe("Chat answers");
  });

  it("opens though its session couldn't be", async () => {
    const page = await withChats();
    page.get().setActive("a");
    page.showSide("c1");
    await channelOf("a").fail("no");
    await channelOf("c1").open();
    expect(openIds(page)).toEqual(["c1"]);
    expect(page.get().openErrors).toEqual({ a: "no" });
  });

  it("closes alone after the grace once its pane is gone", async () => {
    const page = await withChats();
    await openOn(page, "a");
    vi.useFakeTimers();
    const hide = page.showSide("c1");
    await channelOf("c1").open();
    hide();
    expect(page.get().sideId).toBeNull();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(openIds(page)).toEqual(["a", "c1"]);
    // Shown again within it, as a second effect run does.
    const again = page.showSide("c1");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(openIds(page)).toEqual(["a", "c1"]);
    again();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(openIds(page)).toEqual(["a"]);
    expect(opens().at(-1)).toBe("close c1 #2");
  });

  it("gives its place to another one, whose cleanup comes late", async () => {
    const page = await withChats();
    await openOn(page, "a");
    const hide = page.showSide("c1");
    await channelOf("c1").open();
    page.showSide("c2");
    hide();
    expect(page.get().sideId).toBe("c2");
    await channelOf("c2").open();
    expect(openIds(page)).toEqual(["a", "c1", "c2"]);
  });

  it("gives up the one it replaces, whose cleanup never comes", async () => {
    const page = await withChats();
    await openOn(page, "a");
    page.showSide("c1");
    await channelOf("c1").open();
    vi.useFakeTimers();
    page.showSide("c2");
    await channelOf("c2").open();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(openIds(page)).toEqual(["a", "c2"]);
  });

  it("tries again when it is shown again after a failure", async () => {
    const page = await withChats();
    await openOn(page, "a");
    const hide = page.showSide("c1");
    await channelOf("c1").fail("no");
    expect(page.get().openErrors).toEqual({ c1: "no" });
    hide();
    page.showSide("c1");
    expect(page.get().openErrors).toEqual({});
    await settle();
    await channelOf("c1").open();
    expect(openIds(page)).toEqual(["a", "c1"]);
  });

  it("is no longer asked for once the user goes on or its session goes", async () => {
    const page = await withChats();
    const wanted = async () => (await sideStore()).getState().wanted;
    page.get().setActive("c1");
    expect(await wanted()).toEqual({ parentId: "a", tab: "side" });
    page.get().setActive(null);
    expect(await wanted()).toBeNull();
    page.selectIn(OTHER_REPO, "c1");
    expect(await wanted()).toEqual({ parentId: "a", tab: "side" });
    emit({ kind: "removed", id: "b" });
    expect(await wanted()).toEqual({ parentId: "a", tab: "side" });
    emit({ kind: "removed", id: "a" });
    expect(await wanted()).toBeNull();
  });

  it.each([
    ["another session", (page: Page) => page.get().setActive("b")],
    ["another repository", (page: Page) => page.goTo(OTHER_REPO)],
  ])("closes with its session for %s", async (_, leave) => {
    const page = await withChats();
    await openOn(page, "a");
    page.showSide("c1");
    await channelOf("c1").open();
    vi.useFakeTimers();
    await leave(page);
    // Nobody ran the pane's cleanup yet.
    expect(page.get().sideId).toBeNull();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(openIds(page)).toContain("a");
    expect(openIds(page)).toContain("c1");
    await vi.advanceTimersByTimeAsync(1);
    expect(openIds(page)).not.toContain("a");
    expect(openIds(page)).not.toContain("c1");
  });

  it("is opened anew with its session after a new watch", async () => {
    const page = await withChats();
    await openOn(page, "a");
    page.showSide("c1");
    await channelOf("c1").open();
    fake.answers = { reopenSessions: undefined };
    void page.reopenAgentSessions();
    await settle();
    emit({ kind: "all", summaries: Object.values(page.get().summaries) });
    await callsOf("watch")[1].resolve();
    await channelOf("a").open({ seq: 30 });
    await channelOf("c1").open({ seq: 31 });
    expect(page.get().open).toMatchObject({ a: { seq: 30 }, c1: { seq: 31 } });
  });

  it("stays as a session of its own when its session goes", async () => {
    const page = await withChats();
    await openOn(page, "a");
    page.showSide("c1");
    await channelOf("c1").open();
    emit({ kind: "removed", id: "a" });
    expect(page.get()).toMatchObject({ activeId: null, sideId: null });
    page.get().setActive("c1");
    expect(page.get().activeId).toBe("c1");
    await settle();
    // Within its grace, so nothing opens again.
    expect(opens()).toEqual(["open a", "open c1", "close a #1"]);
  });

  it("takes what the page kept of it along when it goes", async () => {
    const page = await withChats();
    await openOn(page, "a");
    page.get().setActive("c1");
    page.showSide("c1");
    await channelOf("c1").open();
    page.get().setDraft("c1", { text: "Unsent" });
    // Another window discarded it.
    emit({ kind: "removed", id: "c1" });
    await settle();
    expect(page.get()).toMatchObject({
      activeId: "a",
      sideId: null,
      drafts: {},
    });
    expect(openIds(page)).toEqual(["a"]);
    expect((await sideStore()).getState().picked).toEqual({});
  });

  it("is reached through its session, from every way in", async () => {
    const page = await withChats(chat("y", "x", { repoPath: OTHER_REPO }));
    emit({
      kind: "upserted",
      summary: summary("x", { repoPath: OTHER_REPO }),
    });
    const side = await sideStore();
    page.get().setActive("c2");
    expect(page.get().activeId).toBe("a");
    expect(side.getState()).toMatchObject({
      picked: { a: "c2" },
      wanted: { parentId: "a", tab: "side" },
    });
    // The session itself was picked: its panel stays as it is.
    page.get().setActive("a");
    expect(side.getState()).toMatchObject({
      picked: { a: "c2" },
      wanted: null,
    });
    // From a repository that isn't open.
    page.selectIn(OTHER_REPO, "y");
    expect(page.get().activeId).toBe("a");
    expect(side.getState().wanted).toEqual({ parentId: "x", tab: "side" });
    await page.goTo(OTHER_REPO);
    expect(page.get().activeId).toBe("x");
    expect(side.getState().picked).toEqual({ a: "c2", x: "y" });
  });
});

describe("a release by another window", () => {
  const held = (id: string) => summary(id, { heldElsewhere: true });
  const letGo = (id: string) =>
    emit({ kind: "upserted", summary: summary(id) });

  it("opens again though this page holds a live channel, and the old one is dead", async () => {
    const page = await loadList([held("a")]);
    await openOn(page, "a", { heldElsewhere: false });
    const old = channelOf("a");
    old.emit(titled("Before", 11));
    expect(titleOf(page, "a")).toBe("Before");
    letGo("a");
    old.emit(titled("Late", 12));
    expect(titleOf(page, "a")).toBe("Before");
    await channelOf("a").open({ seq: 20 });
    old.emit(titled("Later", 21));
    expect(titleOf(page, "a")).toBe("Session a");
    expect(opens()).toEqual(["open a", "open a", "close a #1"]);
  });

  it("opens again after an open that was still running", async () => {
    const page = await loadList([held("a")]);
    page.get().setActive("a");
    letGo("a");
    await settle();
    expect(opens()).toEqual(["open a"]);
    await channelOf("a").open({ heldElsewhere: true });
    expect(page.get().open).toEqual({});
    expect(opens()).toEqual(["open a", "open a", "close a #1"]);
    await channelOf("a").open({ seq: 20 });
    expect(page.get().open.a.seq).toBe(20);
  });

  it("opens again after a failed one, and gives up one off screen", async () => {
    const page = await loadList([held("a"), held("b")]);
    await openOn(page, "b");
    page.get().setActive("a");
    await channelOf("a").fail("held");
    letGo("b");
    expect(page.get().open).toEqual({});
    letGo("a");
    expect(page.get().openErrors).toEqual({});
    await channelOf("a").open();
    expect(Object.keys(page.get().open)).toEqual(["a"]);
  });

  it("leaves no snapshot behind when the user goes on before the new open", async () => {
    const page = await loadList([held("a"), summary("b"), summary("c")]);
    await openOn(page, "a");
    // An open that runs keeps the next one waiting.
    page.get().setActive("b");
    page.get().setActive("a");
    letGo("a");
    expect(page.get().open.a).toBeDefined();
    page.get().setActive("c");
    expect(page.get().open).toEqual({});
  });
});

describe("two repositories", () => {
  const both = () => [
    summary("a"),
    summary("b"),
    summary("x", { repoPath: OTHER_REPO }),
    asking("y", { repoPath: OTHER_REPO }),
  ];

  it("restores each one's selection", async () => {
    const page = await loadList(both());
    await openOn(page, "a");
    await page.goTo(OTHER_REPO);
    expect(page.get().activeId).toBeNull();
    await openOn(page, "x");
    await page.goTo(REPO);
    expect(page.get().activeId).toBe("a");
    await page.goTo(OTHER_REPO);
    expect(page.get().activeId).toBe("x");
    await page.goTo(null);
    expect(page.get().activeId).toBeNull();
    // Both were still open the whole time.
    expect(opens()).toEqual(["open a", "open x"]);
  });

  it("doesn't restore one that went away meanwhile", async () => {
    const page = await loadList(both());
    await openOn(page, "a");
    await page.goTo(OTHER_REPO);
    emit({ kind: "removed", id: "a" });
    await page.goTo(REPO);
    expect(page.get().activeId).toBeNull();
  });

  it("only records a selection of another repository", async () => {
    const page = await loadList(both());
    await openOn(page, "a");
    page.get().setActive("x");
    await settle();
    expect(page.get().activeId).toBe("a");
    expect(opens()).toEqual(["open a"]);
    await page.goTo(OTHER_REPO);
    expect(page.get().activeId).toBe("x");
    expect(opens()).toEqual(["open a", "open x"]);
  });

  it("goes on with the one in the background, for its grace time", async () => {
    const page = await loadList(both());
    await openOn(page, "a");
    await page.goTo(OTHER_REPO);
    channelOf("a").emit(titled("Went on", 11));
    emit({ kind: "upserted", summary: asking("a") });
    expect(titleOf(page, "a")).toBe("Went on");
    const { summaries } = page.get();
    expect(summaries.a.approvals).toBe(1);
    const now = Date.now();
    expect(page.needsYouCount(summaries, REPO, now)).toBe(1);
    expect(page.needsYouCount(summaries, OTHER_REPO, now)).toBe(1);
  });
});

describe("the watch", () => {
  it("is one command for callers that share it, and tries again after a failure", async () => {
    const page = await loadPage();
    const [first, second] = [page.ensureWatching(), page.ensureWatching()];
    expect(second).toBe(first);
    expect(fake.log).toEqual(["watch"]);
    await callsOf("watch")[0].reject("offline");
    await first;
    expect(page.get()).toMatchObject({
      listState: "failed",
      listError: "offline",
    });
    void page.ensureWatching();
    expect(page.get()).toMatchObject({ listState: "loading" });
    // The failed one's channel is dead, whatever still comes out of it.
    fake.watches[0].emit({ kind: "all", summaries: [summary("ghost")] });
    expect(page.get().summaries).toEqual({});
    emit({ kind: "all", summaries: [summary("a")] });
    await callsOf("watch")[1].resolve();
    expect(page.get()).toMatchObject({
      listState: "ready",
      listError: undefined,
    });
    await page.ensureWatching();
    expect(fake.log).toEqual(["watch", "watch"]);
  });

  it("tries again after a watch that failed before it had to wait", async () => {
    const page = await loadPage();
    fake.refuseWatch = new Error("no transport");
    await page.ensureWatching();
    expect(page.get().listState).toBe("failed");
    const again = page.ensureWatching();
    expect(page.ensureWatching()).toBe(again);
    emit({ kind: "all", summaries: [] });
    await callsOf("watch")[0].resolve();
    await again;
    expect(page.get().listState).toBe("ready");
  });

  it("resolves only once the list is in", async () => {
    const page = await loadPage();
    let ready = false;
    void page.ensureWatching().then(() => {
      ready = true;
    });
    await callsOf("watch")[0].resolve();
    expect(ready).toBe(false);
    emit({ kind: "all", summaries: [] });
    await settle();
    expect(ready).toBe(true);
  });

  it("opens what it holds again, since a watch drops the page's channels", async () => {
    const page = await loadPage();
    void page.ensureWatching();
    await callsOf("watch")[0].reject();
    await openOn(page, "a");
    await openOn(page, "b");
    void page.ensureWatching();
    emit({ kind: "all", summaries: [summary("a"), summary("b")] });
    await callsOf("watch")[1].resolve();
    // The one on screen is opened anew, the lingering one is given up.
    expect(opens()).toEqual([
      "open a",
      "open b",
      "open b",
      "close a #1",
      "close b #2",
    ]);
    await channelOf("b").open({ seq: 30 });
    expect(page.get().open).toMatchObject({ b: { seq: 30 } });
    expect(page.get().open.a).toBeUndefined();
  });

  it("holds an open back until a running watch has answered", async () => {
    const page = await loadPage();
    page.get().setActive("a");
    await settle();
    // Selecting is enough to start the watch.
    expect(fake.log).toEqual(["watch"]);
    emit({ kind: "all", summaries: [summary("a")] });
    await callsOf("watch")[0].resolve();
    await channelOf("a").open();
    expect(fake.log).toEqual(["watch", "open a"]);
  });

  it("keeps an untouched session's object", async () => {
    const page = await loadList(manySummaries());
    const before = page.get().summaries;
    emit({ kind: "upserted", summary: working("many-3") });
    const after = page.get().summaries;
    expect(after["many-3"].phase).toBe("running");
    for (const id of Object.keys(before))
      if (id !== "many-3") expect(after[id]).toBe(before[id]);
  });

  it("numbers every session, oldest first, when one is new", async () => {
    await loadList([
      summary("late", { createdAt: 30 }),
      summary("early", { createdAt: 10 }),
    ]);
    expect(ensureNumbers.mock.lastCall).toEqual([["early", "late"]]);
    emit({ kind: "upserted", summary: summary("late", { createdAt: 30 }) });
    expect(ensureNumbers).toHaveBeenCalledOnce();
    emit({ kind: "upserted", summary: summary("mid", { createdAt: 20 }) });
    expect(ensureNumbers.mock.lastCall).toEqual([["early", "mid", "late"]]);
  });
});

describe("seen", () => {
  const news = (unread = true) => summary("a", { unread });
  let focused = true;
  beforeEach(() => {
    focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  });
  afterEach(() => vi.restoreAllMocks());
  const marks = () => callsOf("configureSession").map(({ args }) => args);

  it("marks an unread session once it is open and looked at", async () => {
    const page = await loadList([news()]);
    page.get().setActive("a");
    expect(marks()).toEqual([]);
    await channelOf("a").open({ seq: 40 });
    expect(marks()).toEqual([["a", { seenSeq: 40 }]]);
    expect(page.get().summaries.a.unread).toBe(false);
    // The mark's own log line comes back before the mark is applied, still unread.
    emit({ kind: "upserted", summary: news() });
    await callsOf("configureSession")[0].resolve({ now: [], nextTurn: [] });
    emit({ kind: "upserted", summary: news() });
    expect(marks()).toHaveLength(1);
    emit({ kind: "upserted", summary: news(false) });
    emit({ kind: "upserted", summary: news() });
    expect(marks()).toHaveLength(2);
  });

  it("counts a side chat as looked at only while its pane shows", async () => {
    const page = await loadList([
      summary("a"),
      chat("c1", "a", { unread: true }),
    ]);
    await openOn(page, "a");
    page.get().setActive("c1");
    expect(marks()).toEqual([]);
    const hide = page.showSide("c1");
    await channelOf("c1").open({ seq: 40 });
    expect(marks()).toEqual([["c1", { seenSeq: 40 }]]);
    await callsOf("configureSession")[0].resolve({ now: [], nextTurn: [] });
    emit({ kind: "upserted", summary: chat("c1", "a") });
    hide();
    emit({ kind: "upserted", summary: chat("c1", "a", { unread: true }) });
    channelOf("c1").emit(turnEnded(50));
    window.dispatchEvent(new Event("focus"));
    expect(marks()).toHaveLength(1);
    page.showSide("c1");
    expect(marks().at(-1)).toEqual(["c1", { seenSeq: 50 }]);
  });

  it("marks a side chat's answer on the way back to it", async () => {
    const answered = (id: string) => chat(id, "a", { unread: true });
    const page = await loadList([summary("a"), chat("c1", "a")]);
    await openOn(page, "a");
    page.showSide("c1");
    await channelOf("c1").open({ seq: 40 });
    focused = false;
    emit({ kind: "upserted", summary: answered("c1") });
    expect(marks()).toEqual([]);
    focused = true;
    window.dispatchEvent(new Event("focus"));
    expect(marks()).toEqual([["c1", { seenSeq: 40 }]]);
    await callsOf("configureSession")[0].resolve({ now: [], nextTurn: [] });
    emit({ kind: "upserted", summary: chat("c1", "a") });
    page.useUiStore.setState({ repoTab: "history" });
    emit({ kind: "upserted", summary: answered("c1") });
    expect(marks()).toHaveLength(1);
    page.useUiStore.setState({ repoTab: "agent" });
    expect(marks()).toHaveLength(2);
  });

  it("waits for the window to be focused, and the tab to be shown", async () => {
    const page = await loadList([news()]);
    focused = false;
    await openOn(page, "a");
    expect(marks()).toEqual([]);
    focused = true;
    page.useUiStore.setState({ view: "settings" });
    window.dispatchEvent(new Event("focus"));
    expect(marks()).toEqual([]);
    page.useUiStore.setState({ view: "repo", repoTab: "history" });
    expect(marks()).toEqual([]);
    page.useUiStore.setState({ repoTab: "agent" });
    expect(marks()).toHaveLength(1);
    window.dispatchEvent(new Event("focus"));
    expect(marks()).toHaveLength(1);
  });

  it("covers a turn's end that comes after the summary about it", async () => {
    const page = await loadList([news(false)]);
    await openOn(page, "a", { seq: 40 });
    emit({ kind: "upserted", summary: news() });
    channelOf("a").emit(turnEnded(41));
    expect(marks()).toEqual([
      ["a", { seenSeq: 40 }],
      ["a", { seenSeq: 41 }],
    ]);
    channelOf("a").emit(titled("The mark's own line", 42));
    expect(marks()).toHaveLength(2);
  });

  it("marks a row that was marked as unread before it was selected", async () => {
    const page = await loadList([news(false), summary("b")]);
    await openOn(page, "b");
    void page.actions.markUnread("a");
    await callsOf("configureSession")[0].resolve({ now: [], nextTurn: [] });
    await openOn(page, "a", { seq: 60 });
    expect(marks().at(-1)).toEqual(["a", { seenSeq: 60 }]);
  });

  it("believes a report that came after the mark was sent", async () => {
    const page = await loadList([news()]);
    await openOn(page, "a");
    emit({ kind: "upserted", summary: news() });
    expect(page.get().summaries.a.unread).toBe(false);
    await callsOf("configureSession")[0].resolve({ now: [], nextTurn: [] });
    expect(page.get().summaries.a.unread).toBe(true);
    emit({ kind: "upserted", summary: news(false) });
    expect(page.get().summaries.a.unread).toBe(false);
  });

  it("takes the mark back quietly when it is refused", async () => {
    const page = await loadList([news()]);
    await openOn(page, "a");
    await callsOf("configureSession")[0].reject();
    expect(page.get().summaries.a.unread).toBe(true);
    expect(marks()).toHaveLength(1);
  });

  it("leaves a session unread that the user marked so, until it is left", async () => {
    const page = await loadList([news(false), summary("b")]);
    await openOn(page, "a");
    void page.actions.markUnread("a");
    expect(page.get().summaries.a.unread).toBe(true);
    await callsOf("configureSession")[0].resolve({ now: [], nextTurn: [] });
    emit({ kind: "upserted", summary: news() });
    window.dispatchEvent(new Event("focus"));
    channelOf("a").emit(turnEnded(50));
    expect(marks()).toEqual([["a", { seenSeq: 0 }]]);
    page.get().setActive("b");
    page.get().setActive("a");
    expect(marks()).toEqual([
      ["a", { seenSeq: 0 }],
      ["a", { seenSeq: 50 }],
    ]);
  });
});
