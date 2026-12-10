import { afterEach, describe, expect, it } from "vitest";
import {
  __resetWatchForTests,
  dropWatcher,
  HIDDEN_TAB_CI_POLL_MS,
  HIDDEN_TAB_COUNT_POLL_MS,
  HIDDEN_TAB_WATCH_CAP,
  noteWatcherPoll,
  WATCH_COVER_MS,
  watchedTabs,
  watcherCovers,
} from "@/lib/repo-tabs/watch";

const tabs = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    identity: `C:\\Repos\\Repo${i + 1}\\.git`,
    path: `C:\\Repos\\Repo${i + 1}`,
  }));
const ids = (list: readonly { identity: string }[]) =>
  list.map((tab) => tab.identity.split("\\")[2]);

it("keeps the ruled cadence: 8 tabs, the count at 30 s, CI at 45 s", () => {
  expect(HIDDEN_TAB_WATCH_CAP).toBe(8);
  expect(HIDDEN_TAB_COUNT_POLL_MS).toBe(30_000);
  expect(HIDDEN_TAB_CI_POLL_MS).toBe(45_000);
});

describe("watchedTabs", () => {
  it("watches every tab up to the cap when nothing tabbed is open", () => {
    expect(watchedTabs([], null)).toEqual([]);
    expect(ids(watchedTabs(tabs(1), null))).toEqual(["Repo1"]);
    expect(watchedTabs(tabs(8), null)).toHaveLength(8);
    expect(ids(watchedTabs(tabs(9), null))).toEqual(
      ids(tabs(8)), // the ninth tab is past the cap
    );
    expect(watchedTabs(tabs(10), "C:\\Elsewhere\\.git")).toHaveLength(
      HIDDEN_TAB_WATCH_CAP,
    );
  });

  it("returns the listed tab objects, in list order", () => {
    const list = tabs(3);
    const watched = watchedTabs(list, null);
    expect(watched[0]).toBe(list[0]);
    expect(watched[2]).toBe(list[2]);
  });

  it("leaves out the current tab wherever it sits, and the next tab fills the cap", () => {
    const list = tabs(10);
    expect(ids(watchedTabs(list, list[0].identity))).toEqual([
      "Repo2",
      "Repo3",
      "Repo4",
      "Repo5",
      "Repo6",
      "Repo7",
      "Repo8",
      "Repo9",
    ]);
    expect(ids(watchedTabs(list, list[2].identity))).toEqual([
      "Repo1",
      "Repo2",
      "Repo4",
      "Repo5",
      "Repo6",
      "Repo7",
      "Repo8",
      "Repo9",
    ]);
    expect(ids(watchedTabs(list, list[8].identity))).toEqual(ids(tabs(8)));
    expect(ids(watchedTabs(list, list[9].identity))).toEqual(ids(tabs(8)));
    expect(ids(watchedTabs(tabs(1), "C:\\Repos\\Repo1\\.git"))).toEqual([]);
  });

  it("matches the current identity under another case and slash spelling", () => {
    const list = tabs(3);
    expect(ids(watchedTabs(list, "c:/repos/repo2/.git"))).toEqual([
      "Repo1",
      "Repo3",
    ]);
  });
});

describe("watcher coverage", () => {
  afterEach(() => __resetWatchForTests());

  const ID = "C:\\Repos\\Demo\\.git";
  const MAIN = "C:\\Repos\\Demo";
  const WT = "C:\\Repos\\Demo-wt";
  const T = 1_000_000;

  it("is null for a repository no watcher polled", () => {
    expect(watcherCovers(ID, T)).toBeNull();
  });

  it("returns the rules and folder noted with the poll, under any spelling of the identity", () => {
    noteWatcherPoll(ID, T, { prSync: true, prOpen: false }, WT);
    expect(watcherCovers("c:/repos/demo/.git", T + 1_000)).toEqual({
      prSync: true,
      prOpen: false,
      folder: WT,
    });
  });

  it("coverage lapses after WATCH_COVER_MS", () => {
    noteWatcherPoll(ID, T, { prSync: true, prOpen: true }, MAIN);
    expect(watcherCovers(ID, T + 129_000)).toEqual({
      prSync: true,
      prOpen: true,
      folder: MAIN,
    });
    expect(watcherCovers(ID, T + WATCH_COVER_MS)).not.toBeNull();
    expect(watcherCovers(ID, T + 131_000)).toBeNull();
  });

  it("keeps the newest poll; an equal poll time replaces the rules", () => {
    noteWatcherPoll(ID, T, { prSync: false, prOpen: false }, MAIN);
    noteWatcherPoll(ID, T, { prSync: true, prOpen: true }, MAIN);
    expect(watcherCovers(ID, T)).toEqual({
      prSync: true,
      prOpen: true,
      folder: MAIN,
    });
    noteWatcherPoll(ID, T - 1, { prSync: false, prOpen: false }, MAIN);
    expect(watcherCovers(ID, T)).toEqual({
      prSync: true,
      prOpen: true,
      folder: MAIN,
    });
    noteWatcherPoll(ID, T + 60_000, { prSync: false, prOpen: true }, MAIN);
    expect(watcherCovers(ID, T + 60_000)).toEqual({
      prSync: false,
      prOpen: true,
      folder: MAIN,
    });
  });

  it("carries the noted folder, and the newest note's folder wins", () => {
    const all = { prSync: true, prOpen: true };
    noteWatcherPoll(ID, T, all, MAIN);
    expect(watcherCovers(ID, T)?.folder).toBe(MAIN);
    noteWatcherPoll(ID, T, all, WT);
    expect(watcherCovers(ID, T)?.folder).toBe(WT);
    noteWatcherPoll(ID, T + 60_000, all, MAIN);
    expect(watcherCovers(ID, T + 60_000)?.folder).toBe(MAIN);
    noteWatcherPoll(ID, T + 1_000, all, WT);
    expect(watcherCovers(ID, T + 60_000)?.folder).toBe(MAIN);
  });

  it("a dropped watcher covers nothing", () => {
    noteWatcherPoll(ID, T, { prSync: true, prOpen: true }, MAIN);
    dropWatcher("c:/repos/demo/.git");
    expect(watcherCovers(ID, T)).toBeNull();
  });

  it("keeps the noted rules apart from the caller's object", () => {
    const rules = { prSync: true, prOpen: true };
    noteWatcherPoll(ID, T, rules, MAIN);
    rules.prSync = false;
    const cover = watcherCovers(ID, T);
    expect(cover).toEqual({ prSync: true, prOpen: true, folder: MAIN });
    if (cover) cover.prOpen = false;
    expect(watcherCovers(ID, T)).toEqual({
      prSync: true,
      prOpen: true,
      folder: MAIN,
    });
  });
});
