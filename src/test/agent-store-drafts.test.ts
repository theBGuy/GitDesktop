import { renderHook } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDraftStorage,
  DRAFT_MAX_AGE_MS,
  EMPTY_DRAFT,
  hasContent,
  linksOf,
  mergeDrafts,
  patchDraft,
  seedDraft,
  takeContent,
  useDraftStored,
  withUnsent,
} from "@/features/agent/store/drafts";
import type { Draft } from "@/features/agent/store/types";
import { attachment, comment, issueBlock } from "./fixtures/agent/sessions";

const draft = (change: Partial<Draft> = {}): Draft => ({
  ...EMPTY_DRAFT,
  id: "d1",
  ...change,
});

const ROW = { draftId: "d1", why: "failed" } as const;

describe("taking a draft and giving it back", () => {
  const full = draft({
    text: "Fix the rounding",
    attachments: [attachment("a1")],
    comments: [comment(10)],
    context: [issueBlock("42")],
    start: { access: "plan", model: "" },
  });

  it("empties the box and keeps the staging id and the picks", () => {
    const { taken, rest } = takeContent(full);
    expect(rest).toEqual(draft({ start: { access: "plan", model: "" } }));
    expect(taken).toMatchObject({ id: "d1", text: "Fix the rounding" });
    expect(takeContent(draft({ text: "Hi" })).rest).toBeNull();
  });

  it("gives it back beside what was typed since, never in it", () => {
    const { taken } = takeContent(full);
    const typed = draft({ text: "and the tax", start: { access: "edit" } });
    const { unsent, ...box } = withUnsent(typed, taken, ROW);
    expect(box).toEqual(typed);
    expect(unsent).toEqual([
      {
        ...ROW,
        id: expect.any(String),
        text: "Fix the rounding",
        attachments: [attachment("a1")],
        comments: [comment(10)],
        context: [issueBlock("42")],
      },
    ]);
    const twice = withUnsent({ ...box, unsent }, draft({ text: "Later" }), ROW);
    expect(twice.unsent?.map(({ text }) => text)).toEqual([
      "Fix the rounding",
      "Later",
    ]);
  });

  it("keeps nothing of a text that says nothing, unless a file is missing", () => {
    const box = draft({ text: "x" });
    expect(withUnsent(box, draft({ text: " " }), ROW)).toBe(box);
    const lost = withUnsent(box, draft(), { ...ROW, lost: ["a.png"] });
    expect(lost.unsent).toHaveLength(1);
  });

  it("stays in the store for the unsent texts alone, over a send", () => {
    const waiting = withUnsent(draft(), full, ROW);
    expect(patchDraft(waiting, {})).toEqual(waiting);
    const { taken, rest } = takeContent({ ...waiting, text: "Next" });
    expect(taken).not.toHaveProperty("unsent");
    expect(rest?.unsent).toEqual(waiting.unsent);
    expect(patchDraft(waiting, { unsent: undefined })).toBeNull();
  });
});

describe("mergeDrafts", () => {
  const moved = draft({
    id: "moved",
    text: "From the old folder",
    attachments: [attachment("a")],
    start: { access: "plan", model: "x" },
  });
  const there = draft({
    id: "there",
    text: "From the new one",
    start: { access: "edit" },
  });

  it("puts no “Never asks” beside a level that isn't Edit", () => {
    const loose = { ...moved, start: { permission: "full" as const } };
    const plans = { ...there, start: { access: "plan" as const } };
    expect(mergeDrafts(loose, plans).start).toEqual({ access: "plan" });
    expect(mergeDrafts(loose, there).start?.permission).toBe("full");
  });

  it("keeps the box that is there and every pick, and sets the other text above it", () => {
    const merged = mergeDrafts(moved, there);
    expect(merged).toMatchObject({
      ...there,
      start: { access: "edit", model: "x" },
      unsent: [
        {
          draftId: "moved",
          why: "replaced",
          text: "From the old folder",
          attachments: [attachment("a")],
        },
      ],
    });
  });

  it("keeps the texts above both", () => {
    const [one, two] = [moved, there].map((box) =>
      withUnsent(box, draft({ text: `Above ${box.id}` }), ROW),
    );
    expect(mergeDrafts(one, two).unsent?.map(({ text }) => text)).toEqual([
      "Above moved",
      "From the old folder",
      "Above there",
    ]);
    expect(mergeDrafts(draft(), there).unsent).toBeUndefined();
  });
});

describe("patchDraft", () => {
  it("removes an empty draft that has no picks", () => {
    expect(patchDraft(draft({ text: "x" }), { text: "" })).toBeNull();
    expect(patchDraft(draft(), { start: {} })).toBeNull();
    expect(patchDraft(draft(), { start: { model: "" } })).not.toBeNull();
    expect(patchDraft(draft(), { start: { mcpServers: null } })).not.toBeNull();
    // Someone is typing it.
    expect(patchDraft(draft(), { text: " " })?.text).toBe(" ");
  });

  it("doesn't count spaces as something to send", () => {
    expect(hasContent(draft({ text: " \n" }))).toBe(false);
    expect(hasContent(draft({ context: [issueBlock("1")] }))).toBe(true);
  });
});

describe("seedDraft", () => {
  const seed = {
    text: "Plan a fix.",
    context: [issueBlock("42", "newer")],
    start: { access: "plan" },
  } as const;

  it("fills an empty box and remembers the text it put there", () => {
    const seeded = seedDraft(draft(), { ...seed, context: [...seed.context] });
    expect(seeded).toEqual(
      draft({
        text: "Plan a fix.",
        seedText: "Plan a fix.",
        context: [issueBlock("42", "newer")],
        start: { access: "plan" },
      }),
    );
  });

  it("replaces an earlier seed nobody touched", () => {
    const first = seedDraft(draft(), {
      text: "First",
      context: [issueBlock("1")],
      start: { access: "plan", agent: "codex" },
    });
    const second = seedDraft(first, {
      context: [issueBlock("2")],
      start: { access: "edit" },
    });
    expect(second).toEqual(
      draft({
        context: [issueBlock("2")],
        start: { access: "edit", agent: "codex" },
      }),
    );
  });

  it("starts other work at the default place, unless the box holds the user's own", () => {
    const start = {
      agent: "codex",
      workspace: { mode: "worktree", from: "a1" },
    } as const;
    const solve = {
      context: [issueBlock("42")],
      start: { access: "edit" },
    } as const;
    const into = (box: Parameters<typeof draft>[0]) =>
      seedDraft(draft({ ...box, start }), {
        ...solve,
        context: [...solve.context],
      }).start;
    const picks = { agent: "codex", access: "edit" };
    expect(into({})).toEqual(picks);
    expect(into({ context: [issueBlock("7")] })).toEqual(picks);
    expect(into({ text: "Mine" })).toEqual({ ...start, access: "edit" });
    // A time was picked for that work too, and "Never asks" for that time.
    const when = { every: "day", date: "", time: "09:00", day: 1 } as const;
    const arm = { agent: "codex", model: "", effort: "" } as const;
    const timed = (permission: "full" | "askAll", box = {}) =>
      seedDraft(
        draft({
          ...box,
          start: {
            when,
            permission,
            compareWith: [{ ...arm, permission: "full" }],
          },
        }),
        { ...solve, context: [...solve.context] },
      ).start;
    const compareWith = [{ ...arm, permission: undefined }];
    expect(timed("full")).toEqual({ access: "edit", compareWith });
    expect(timed("askAll")).toEqual({
      access: "edit",
      permission: "askAll",
      compareWith,
    });
    expect(timed("full", { text: "Mine" })).toMatchObject({
      when,
      permission: "full",
    });
    // Picks alone are about the work that is there.
    expect(
      seedDraft(draft({ start }), { start: { access: "plan" } }).start,
    ).toEqual({ ...start, access: "plan" });
  });

  it("leaves typed text byte for byte and joins the context", () => {
    const text = "  My own words\r\n\twith a tab \u{1F389}";
    const typed = draft({
      text,
      context: [issueBlock("7"), issueBlock("42", "older")],
      start: { access: "edit" },
    });
    const seeded = seedDraft(typed, { ...seed, context: [...seed.context] });
    expect(seeded.text).toBe(text);
    expect(seeded.context).toEqual([
      issueBlock("7"),
      issueBlock("42", "newer"),
      { type: "grounding", title: "From GitDesktop", body: "Plan a fix." },
    ]);
    expect(seeded.start).toEqual({ access: "plan" });
  });

  it("counts an attachment or a comment as the user's own", () => {
    for (const own of [
      { attachments: [attachment("a1")] },
      { comments: [comment(1)] },
    ]) {
      const seeded = seedDraft(draft(own), { text: "Seed" });
      expect(seeded.text).toBe("");
      expect(seeded.context).toHaveLength(1);
    }
  });

  it("puts an empty box back to the defaults when it brings nothing", () => {
    const picks = { access: "plan" } as const;
    expect(seedDraft(draft({ start: picks }), {}).start).toBeUndefined();
    const box = draft({ text: "Typed", start: picks });
    expect(seedDraft(box, {})).toBe(box);
  });

  it("leaves the box alone when it only brings picks", () => {
    const box = draft({ context: [issueBlock("7")] });
    expect(seedDraft(box, {})).toBe(box);
    expect(seedDraft(box, { start: { access: "research" } })).toEqual({
      ...box,
      start: { access: "research" },
    });
  });
});

it("links a session to its issues and pull requests", () => {
  expect(
    linksOf([
      issueBlock("42"),
      { type: "pull", title: "A pull", body: "" },
      { type: "grounding", title: "From GitDesktop", body: "x" },
    ]),
  ).toEqual([
    { type: "issue", ref: "42", title: "Issue 42" },
    { type: "pull", ref: undefined, title: "A pull" },
  ]);
});

describe("the stored copy", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  const KEY = "new:C:/repos/shop";
  const kept = draft({
    text: "Later",
    attachments: [attachment("a1")],
    comments: [comment(3)],
    context: [issueBlock("42")],
    start: { model: "", mcpServers: null },
    seedText: "Later",
  });

  it("is written half a second after a change, and read back whole", () => {
    const storage = createDraftStorage();
    storage.save(KEY, draft({ text: "Lat" }));
    storage.save(KEY, kept);
    vi.advanceTimersByTime(499);
    expect(createDraftStorage().load(Date.now())).toEqual({});
    vi.advanceTimersByTime(1);
    expect(createDraftStorage().load(Date.now())).toEqual({ [KEY]: kept });
  });

  it("holds the texts above the box, without what can't be read of them", () => {
    const storage = createDraftStorage();
    const waiting = withUnsent(kept, kept, { ...ROW, written: "Do it." });
    const [row] = waiting.unsent ?? [];
    storage.save(KEY, waiting);
    storage.save("s1", {
      ...withUnsent(draft(), kept, ROW),
      unsent: [row, { id: "x" } as never, { ...row, comments: 3 } as never],
    });
    storage.flush();
    const stored = createDraftStorage().load(Date.now());
    expect(stored[KEY]).toEqual(waiting);
    expect(stored.s1.unsent).toEqual([row, { ...row, comments: [] }]);
  });

  it("is written at once by a flush, and deleted with its draft", () => {
    const storage = createDraftStorage();
    storage.save(KEY, kept);
    storage.save("s1", draft({ text: "Other" }));
    storage.flush();
    expect(Object.keys(storage.load(Date.now())).sort()).toEqual([KEY, "s1"]);
    storage.save(KEY, undefined);
    storage.flush();
    expect(Object.keys(storage.load(Date.now()))).toEqual(["s1"]);
  });

  it("comes back when another window deleted what is still typed here", () => {
    const [here, other] = [createDraftStorage(), createDraftStorage()];
    here.save(KEY, kept);
    here.flush();
    other.save(KEY, draft({ id: "d2", text: "Theirs" }));
    other.flush();
    other.save(KEY, undefined);
    other.flush();
    expect(localStorage.length).toBe(0);
    here.leave();
    expect(createDraftStorage().load(Date.now())).toEqual({ [KEY]: kept });
    // One this page let go of itself stays gone.
    here.save(KEY, undefined);
    here.leave();
    expect(localStorage.length).toBe(0);
  });

  it("stays deleted when it was a session's, which only one window has at a time", () => {
    const here = createDraftStorage();
    for (const key of ["s1", "new:queued/s1/q"]) here.save(key, kept);
    here.flush();
    localStorage.clear();
    here.leave();
    expect(localStorage.length).toBe(0);
  });

  it("makes room with what goes before it stores the rest", () => {
    const storage = createDraftStorage();
    storage.save("s1", draft({ text: "long, and in the way" }));
    storage.flush();
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (this.length > 0) throw new Error("quota");
      set.call(this, key, value);
    });
    storage.save("s2", kept);
    storage.save("s1", undefined);
    storage.leave();
    vi.restoreAllMocks();
    expect(createDraftStorage().load(Date.now())).toEqual({ s2: kept });
  });

  it("stays deleted when this page had only read it, or changed no more than a pick", () => {
    const first = createDraftStorage();
    first.save(KEY, kept);
    first.flush();
    const here = createDraftStorage();
    here.load(Date.now());
    const deleteAndLeave = () => {
      localStorage.clear();
      here.leave();
      return createDraftStorage().load(Date.now());
    };
    expect(deleteAndLeave()).toEqual({});
    here.save(KEY, { ...kept, start: { access: "plan" } });
    here.flush();
    expect(deleteAndLeave()).toEqual({});
    const typed = { ...kept, text: "Later, and more" };
    here.save(KEY, typed);
    here.flush();
    expect(deleteAndLeave()).toEqual({ [KEY]: typed });
  });

  it("that was read again counts as another window's, too", () => {
    const [here, other] = [createDraftStorage(), createDraftStorage()];
    expect(here.readAgain(KEY, Date.now())).toBeUndefined();
    other.save(KEY, kept);
    other.flush();
    expect(here.readAgain(KEY, Date.now())).toEqual(kept);
    expect(here.readAgain(KEY, Date.now())).toBeUndefined();
    here.save(KEY, { ...kept, start: { access: "plan" } });
    // Its own write is on the way.
    localStorage.clear();
    expect(here.readAgain(KEY, Date.now())).toBeUndefined();
    here.flush();
    localStorage.clear();
    here.leave();
    expect(localStorage.length).toBe(0);
    expect(here.readAgain(KEY, Date.now())).toBeNull();
  });

  it("is dropped after 60 days", () => {
    expect(DRAFT_MAX_AGE_MS).toBe(60 * 24 * 60 * 60_000);
    const storage = createDraftStorage();
    storage.save(KEY, kept);
    storage.flush();
    const saved = Date.now();
    expect(storage.load(saved + DRAFT_MAX_AGE_MS)).toEqual({ [KEY]: kept });
    expect(storage.load(saved + DRAFT_MAX_AGE_MS + 60_000)).toEqual({});
    expect(localStorage.length).toBe(0);
  });

  it("is dropped when it can't be read, and nothing else is touched", () => {
    localStorage.setItem("theme", "dark");
    const at = Date.now();
    const broken: [string, string][] = [
      ["json", "{"],
      ["null", "null"],
      ["no-draft", JSON.stringify({ at })],
      ["no-id", JSON.stringify({ at, draft: { text: "x" } })],
      ["no-time", JSON.stringify({ draft: { id: "d", text: "x" } })],
    ];
    for (const [name, json] of broken)
      localStorage.setItem(`gd-agent-draft:${name}`, json);
    localStorage.setItem(
      "gd-agent-draft:odd-lists",
      JSON.stringify({
        at,
        draft: { id: "d2", text: "x", attachments: "no", comments: [null, 3] },
      }),
    );
    expect(createDraftStorage().load(at)).toEqual({
      "odd-lists": draft({ id: "d2", text: "x" }),
    });
    expect(localStorage.length).toBe(2);
    expect(localStorage.getItem("theme")).toBe("dark");
  });

  it("says while one can't be stored, and tries it again with the next write", () => {
    const { result } = renderHook(() => useDraftStored(KEY));
    const storage = createDraftStorage();
    const flush = () => act(storage.flush);
    const set = Storage.prototype.setItem;
    const full = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, key, value) {
        if (value.includes("long")) throw new Error("quota");
        set.call(this, key, value);
      });
    expect(result.current).toBe(true);
    storage.save(KEY, draft({ text: "long" }));
    flush();
    expect(result.current).toBe(false);
    // Another draft that fits, or one that goes, doesn't store this one.
    storage.save("s1", draft({ text: "short" }));
    storage.save("s2", undefined);
    flush();
    expect(result.current).toBe(false);
    // Which is stored, and says so.
    expect(renderHook(() => useDraftStored("s1")).result.current).toBe(true);
    full.mockRestore();
    storage.save("s1", undefined);
    flush();
    expect(result.current).toBe(true);
    expect(createDraftStorage().load(Date.now())).toEqual({
      [KEY]: draft({ text: "long" }),
    });
  });

  it("is given up quietly when localStorage throws", () => {
    const refuse = () => {
      throw new Error("denied");
    };
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
    const storage = createDraftStorage();
    storage.save(KEY, kept);
    storage.save("s1", undefined);
    expect(storage.flush).not.toThrow();
    // One that goes has nothing left to store.
    storage.save(KEY, undefined);
    storage.flush();
    expect(renderHook(() => useDraftStored(KEY)).result.current).toBe(true);
    vi.stubGlobal("localStorage", undefined);
    expect(storage.load(Date.now())).toEqual({});
    vi.unstubAllGlobals();
  });
});
