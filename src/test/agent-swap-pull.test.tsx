// "Start from a pull request": the pick, the fetch behind it, and the start.
import "./fixtures/agent/composer-mocks";
import { act, screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { boxAt, stopWaiting } from "@/features/agent/composer/pending";
import type { NewSession } from "@/features/agent/contract";
import { startFromPull } from "@/features/agent/entry/start-from-pull";
import { useAgentStore } from "@/features/agent/store";
import { openOnIssue } from "@/features/agent/store/entry";
import { seedNewDraft, takeUnsent } from "@/features/agent/store/index";
import {
  fetchPrHead,
  forgeIssueList,
  forgePrList,
  forgePrView,
  forgeStatus,
} from "@/lib/git/api";
import { useUiStore } from "@/lib/stores/ui";
import {
  answer,
  box,
  button,
  draftOf,
  drawComposer,
  flush,
  NEW,
  notice,
  pickIn,
  press,
  refuse,
  resetComposer,
  sent,
  setDraft,
  unsent,
} from "./fixtures/agent/composer-harness";
import { OTHER_REPO, REPO, summary } from "./fixtures/agent/summaries";

const pull = (number: number, title: string) => ({
  number,
  title,
  state: "OPEN",
  isDraft: false,
  createdAt: "2026-03-09T10:00:00Z",
});

/** The fetches still open, oldest first. */
let fetches: {
  args: unknown[];
  resolve: (commit: string) => void;
  reject: () => void;
}[] = [];
const answerFetch = (commit: string, at = -1) =>
  act(async () => {
    fetches.at(at)?.resolve(commit);
    await flush();
  });
const failFetch = (at = -1) =>
  act(async () => {
    fetches.at(at)?.reject();
    await flush();
  });

beforeEach(async () => {
  await resetComposer();
  fetches = [];
  vi.mocked(fetchPrHead).mockImplementation(
    (...args) =>
      new Promise((resolve, reject) => {
        fetches.push({
          args,
          resolve: (commit) =>
            resolve({ commit, branch: "feat", sameRepo: true, runs: [] }),
          reject: () =>
            reject({ kind: "git", message: "", stderr: "fatal: no route" }),
        });
      }),
  );
  vi.mocked(forgeIssueList).mockResolvedValue([]);
  vi.mocked(forgePrList).mockImplementation((async (
    _: string,
    state: string,
  ) =>
    state === "open"
      ? [pull(12, "Round the totals"), pull(13, "Sort the rows")]
      : []) as never);
  vi.mocked(forgePrView).mockImplementation((async (
    _: string,
    number: number,
  ) => ({ title: `Title ${number}`, body: "Why", comments: [] })) as never);
  vi.mocked(toast.info).mockClear();
  vi.mocked(toast.error).mockClear();
});

const draw = (more: Parameters<typeof drawComposer>[1] = {}) =>
  drawComposer([], { onStartFromPull: startFromPull(REPO), ...more });
const ROW = /^Start from a pull request/;
async function pickPull(user: UserEvent, number = 12) {
  await press(user, ROW);
  await user.keyboard(`${number}{Enter}`);
  await act(flush);
}
const chips = () =>
  within(screen.getByRole("list", { name: "Sent with the message" }))
    .getAllByRole("listitem")
    .map((one) => one.textContent);
const place = () => draftOf(NEW)?.start?.workspace;
const base = () =>
  screen.getByRole("combobox", { name: /starts from/ }).textContent;
const made = () => sent("createSession").map(([one]) => one as NewSession);

const at = { every: "day", date: "", time: "09:00", day: 1 } as const;

describe("the pick", () => {
  it("lists only pull requests, and seeds the chip, then the commit", async () => {
    const { user } = await draw();
    setDraft(NEW, { start: { access: "plan" } });
    await press(user, ROW);
    expect(box()).toHaveValue("#");
    expect(screen.getAllByRole("option")).toHaveLength(2);
    await user.keyboard("12{Enter}");
    await act(flush);
    expect(fetches.map(({ args }) => args)).toEqual([[REPO, 12, "origin"]]);
    expect(chips()).toEqual(["#12 Title 12fetching…"]);
    expect(draftOf(NEW)?.start).toEqual({ access: "edit" });
    expect(button("Start")).toHaveAccessibleDescription(
      "Wait until #12 is fetched.",
    );
    await answerFetch("a1");
    expect(chips()).toEqual(["#12 Title 12"]);
    expect(place()).toMatchObject({ mode: "worktree", from: "a1" });
    expect(base()).toContain("from #12");
    expect(box()).toHaveFocus();
    expect(made()).toEqual([]);
  });

  it("picked again is read again, and stands there until then", async () => {
    const { user } = await draw();
    await pickPull(user);
    await answerFetch("a1");
    let read: (value: unknown) => void = () => undefined;
    vi.mocked(forgePrView).mockImplementation(
      () =>
        new Promise((resolve) => {
          read = resolve as never;
        }),
    );
    await user.type(box(), " #12");
    await act(flush);
    await user.keyboard("{Enter}");
    await act(flush);
    expect(chips()).toEqual(["#12 Title 12reading…"]);
    await act(async () => {
      read({ title: "Newer", body: "Changed", comments: [] });
      await flush();
    });
    expect(chips()).toEqual(["#12 Newer"]);
    expect(draftOf(NEW)?.context).toMatchObject([
      { ref: "#12", body: "Changed", lens: "origin" },
    ]);
  });

  it("isn't the other repository's of the same number", async () => {
    const { user } = await draw();
    setDraft(NEW, {
      context: [
        {
          type: "pull",
          ref: "#12",
          title: "Theirs",
          body: "Do something else",
          lens: "upstream",
        },
      ],
    });
    await user.type(box(), "#12");
    await act(flush);
    await user.keyboard("{Enter}");
    await act(flush);
    expect(chips()).toEqual(["#12 Theirsin upstream", "#12 Title 12in origin"]);
  });

  it("says so when it couldn't be read again, and goes along as it was", async () => {
    const { user } = await draw();
    await user.type(box(), "#12");
    await act(flush);
    await user.keyboard("{Enter}");
    await act(flush);
    vi.mocked(forgePrView).mockRejectedValue(new Error("offline"));
    await user.type(box(), " #12");
    await act(flush);
    await user.keyboard("{Enter}");
    await act(flush);
    expect(chips()).toEqual(["#12 Title 12"]);
    expect(notice()).toBe(
      "#12 couldn't be read again, so it goes along as it was. offline",
    );
  });

  it("isn't meant when a number is picked by typing #", async () => {
    const { user } = await draw();
    await user.type(box(), "#12");
    await act(flush);
    await user.keyboard("{Enter}");
    await act(flush);
    expect(chips()).toEqual(["#12 Title 12"]);
    expect(fetches).toEqual([]);
  });

  it("seeds nothing once its chip is gone", async () => {
    const { user } = await draw();
    await pickPull(user);
    await press(user, "Remove Title 12");
    await answerFetch("a1");
    expect(place()).toBeUndefined();
    expect(base()).toContain("from main");
  });

  it.each([
    ["first", [0, 1]],
    ["last", [1, 0]],
  ])("is the last of two, with the other one answered %s", async (_, order) => {
    const { user } = await draw();
    await pickPull(user, 12);
    await pickPull(user, 13);
    for (const at of order) await answerFetch(["a1", "b1"][at], at);
    expect(place()).toMatchObject({ from: "b1" });
    expect(base()).toContain("from #13");
  });

  it("gives way to another place that is picked while it is fetched", async () => {
    const { user } = await draw();
    await pickPull(user);
    await pickIn(user, /^Where it edits/, /Current checkout/);
    await answerFetch("a1");
    expect(place()).toEqual({ mode: "checkout" });
  });

  it("stays a chip when the fetch fails, and says so", async () => {
    const { user } = await draw();
    await pickPull(user);
    await act(async () => {
      fetches[0].reject();
      await flush();
    });
    expect(chips()).toEqual(["#12 Title 12"]);
    expect(place()).toBeUndefined();
    expect(vi.mocked(toast.error).mock.calls[0][0]).toMatch(
      /^#12 couldn't be fetched, so the session won't start from it\. .+/,
    );
  });

  it("still starts from it when only its text couldn't be read", async () => {
    vi.mocked(forgePrView).mockRejectedValue(new Error("offline"));
    const { user } = await draw();
    await pickPull(user);
    expect(chips()).toEqual(["#12fetching…"]);
    await answerFetch("a1");
    expect(place()).toMatchObject({ from: "a1" });
  });

  it("asks for a merge request on GitLab", async () => {
    const { user } = await draw({ provider: "gitlab" });
    await press(user, /^Start from a merge request/);
    expect(box()).toHaveValue("!");
    await user.keyboard("12{Enter}");
    await act(flush);
    await answerFetch("a1");
    expect(base()).toContain("from !12");
  });

  const ISSUE_ROW = /^Start from an issue/;
  it.each([
    [null, ROW, /no host that you're signed in to/],
    [null, ISSUE_ROW, /no host that you're signed in to/],
    ["bitbucket", ROW, /Bitbucket can't be picked here/],
    ["bitbucket", ISSUE_ROW, /Bitbucket can't be picked here/],
  ] as const)("is held on %s, with the reason", async (provider, row, why) => {
    await draw({ provider });
    expect(button(row)).toHaveAccessibleDescription(why);
  });

  it("is held while the host isn't known, and never says that there is none", async () => {
    let fail: (error: Error) => void = () => undefined;
    vi.mocked(forgeStatus).mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    await draw({ provider: "unasked" });
    for (const row of [ROW, ISSUE_ROW])
      expect(button(row)).toHaveAccessibleDescription(
        "GitDesktop is still checking this repository's host.",
      );
    await act(async () => {
      fail(new Error("offline"));
      await flush();
    });
    for (const row of [ROW, ISSUE_ROW])
      expect(button(row)).toHaveAccessibleDescription(
        /^This repository's host couldn't be checked\./,
      );
  });

  it("fetches from the side the list shows", async () => {
    const { user } = await draw({ lens: "upstream" });
    await pickPull(user);
    expect(fetches.map(({ args }) => args)).toEqual([[REPO, 12, "upstream"]]);
  });

  it("isn't touched by an earlier fetch of the same number", async () => {
    const { user } = await draw();
    await pickPull(user);
    await press(user, "Remove Title 12");
    await user.clear(box());
    await pickPull(user);
    expect(fetches).toHaveLength(2);
    await failFetch(0);
    expect(toast.error).not.toHaveBeenCalled();
    expect(chips()).toEqual(["#12 Title 12fetching…"]);
    await answerFetch("a2");
    expect(place()).toMatchObject({ from: "a2" });
  });

  it("is the pull request of the last side, whichever answers first", async () => {
    await draw();
    const pick = (lens: "origin" | "upstream") =>
      act(async () => {
        void startFromPull(REPO)({ number: 12, ref: "#12", lens });
        await flush();
      });
    await pick("upstream");
    await pick("origin");
    await answerFetch("theirs", 0);
    expect(place()).toBeUndefined();
    await answerFetch("ours", 1);
    expect(place()).toMatchObject({ from: "ours", pull: { lens: "origin" } });
  });

  it.each(["solve", "plan"] as const)(
    "isn't the start of other work that takes the box: %s",
    async (work) => {
      const { user } = await draw();
      const asked: ((value: unknown) => void)[] = [];
      vi.mocked(forgePrView).mockImplementation(
        () => new Promise((resolve) => asked.push(resolve as never)),
      );
      await pickPull(user);
      await user.clear(box());
      expect(chips()).toEqual(["#12reading…"]);
      const issue = { title: "Off by one", body: "", ref: "#40" };
      await act(async () => {
        openOnIssue(REPO, issue, work);
        await flush();
      });
      expect(notice()).toBe("");
      await answerFetch("a1");
      await act(async () => {
        asked[0]({ title: "Title 12", body: "Why", comments: [] });
        await flush();
      });
      expect(place()).toBeUndefined();
      expect(chips()).toEqual(["#40 Off by one"]);
      expect(notice()).toBe("");
    },
  );

  it("goes on for a box that holds the user's own words", async () => {
    const { user } = await draw();
    await pickPull(user);
    await user.type(box(), "Mine");
    const issue = { title: "Off by one", body: "", ref: "#40" };
    act(() => openOnIssue(REPO, issue, "solve"));
    await answerFetch("a1");
    expect(place()).toMatchObject({ from: "a1" });
  });

  it("says where the session starts only while the level is Edit", async () => {
    const { user } = await draw();
    await pickPull(user);
    await user.type(box(), "Mine");
    const issue = { title: "Off by one", body: "", ref: "#40" };
    act(() => openOnIssue(REPO, issue, "plan"));
    await answerFetch("a1");
    expect(notice()).toBe("#12 is fetched.");
    const level = (access: "edit" | "research") =>
      setDraft(NEW, { start: { ...draftOf(NEW)?.start, access } });
    level("edit");
    expect(notice()).toBe(
      "#12 is fetched. The session starts from its newest commit.",
    );
    level("research");
    expect(notice()).toBe("#12 is fetched.");
    await user.type(box(), "x");
    level("edit");
    expect(notice()).toBe("");
  });

  it("says nothing of a start while a time is picked", async () => {
    const { user } = await draw();
    await pickPull(user);
    await answerFetch("a1");
    setDraft(NEW, { start: { ...draftOf(NEW)?.start, when: at } });
    expect(notice()).toBe("#12 is fetched.");
  });

  it("takes that sentence back when another place is picked", async () => {
    const { user } = await draw();
    await pickPull(user);
    await answerFetch("a1");
    setDraft(NEW, { start: { ...draftOf(NEW)?.start, model: "opus" } });
    expect(notice()).toMatch(/newest commit/);
    setDraft(NEW, {
      start: {
        ...draftOf(NEW)?.start,
        workspace: { mode: "worktree", from: "main" },
      },
    });
    expect(notice()).toBe("");
  });

  it("is given up with the chip that is still read", async () => {
    vi.mocked(forgePrView).mockReturnValue(new Promise(() => undefined));
    const { user } = await draw();
    await pickPull(user);
    expect(chips()).toEqual(["#12reading…"]);
    await press(user, "Remove #12");
    expect(
      screen.queryByRole("list", { name: "Sent with the message" }),
    ).toBeNull();
    await answerFetch("a1");
    expect(place()).toBeUndefined();
  });

  it("says when the fetch begins and when it is done", async () => {
    const { user } = await draw();
    await pickPull(user);
    expect(notice()).toBe("Fetching #12.");
    await answerFetch("a1");
    expect(notice()).toBe(
      "#12 is fetched. The session starts from its newest commit.",
    );
  });

  it("leaves what else was said, and nothing behind a failure", async () => {
    vi.mocked(forgePrView).mockRejectedValue(new Error("offline"));
    const { user } = await draw();
    await pickPull(user);
    expect(notice()).toMatch(/^#12 couldn't be read/);
    await answerFetch("a1");
    expect(notice()).toMatch(/^#12 couldn't be read/);
    await user.type(box(), "x");
    await pickPull(user, 13);
    await failFetch();
    expect(notice()).not.toMatch(/Fetching/);
  });
});

describe("the start", () => {
  async function picked(user: UserEvent) {
    await pickPull(user);
    await answerFetch("a1");
    await user.type(box(), "Review it");
    fetches = [];
  }

  it("goes from the head of now, and sends only the commit", async () => {
    const { user } = await draw();
    await picked(user);
    await press(user, "Start");
    expect(made()).toEqual([]);
    expect(button("Start")).toHaveAttribute("aria-disabled", "true");
    await answerFetch("a2");
    expect(made()).toHaveLength(1);
    expect(made()[0].workspace).toEqual({ mode: "worktree", from: "a2" });
    expect(made()[0].links).toEqual([
      { type: "pull", ref: "#12", title: "Title 12" },
    ]);
  });

  it("doesn't happen when the head can't be fetched, and keeps the text", async () => {
    const { user } = await draw();
    await picked(user);
    await press(user, "Start");
    await act(async () => {
      fetches[0].reject();
      await flush();
    });
    expect(made()).toEqual([]);
    expect(box()).toHaveValue("#12 Review it");
    expect(vi.mocked(toast.error).mock.calls[0][0]).toMatch(
      /^#12 couldn't be fetched, so no session started\./,
    );
  });

  it("asks again when something changed while it was fetched", async () => {
    const { user } = await draw();
    await picked(user);
    await press(user, "Start");
    await pickIn(user, /^Permission/, /Never asks/);
    await answerFetch("a2");
    expect(made()).toEqual([]);
    expect(notice()).toMatch(/You changed this while #12 was fetched/);
    await press(user, "Start");
    await answerFetch("a2");
    expect(made()[0].permission).toBe("full");
  });

  it.each([
    ["session", () => useAgentStore.getState().setActive("other")],
    ["repository", () => useUiStore.setState({ repoPath: OTHER_REPO })],
  ])(
    "goes on for a user who opened another %s, and leaves them there",
    async (_, go) => {
      const { user } = await draw();
      await picked(user);
      await press(user, "Start");
      act(go);
      const { activeId } = useAgentStore.getState();
      await answerFetch("a2");
      expect(made()).toMatchObject([
        { repoPath: REPO, workspace: { from: "a2" } },
      ]);
      act(() =>
        useAgentStore.setState((s) => ({
          summaries: {
            ...s.summaries,
            fresh: summary("fresh", { title: "Review the totals" }),
          },
        })),
      );
      await answer("createSession", "fresh");
      expect(useAgentStore.getState().activeId).toBe(activeId);
      expect(vi.mocked(toast.info).mock.calls).toEqual([
        ["Started “Review the totals” in the background."],
      ]);
    },
  );

  it("counts as the user's move at the press, and not again later", async () => {
    const { user } = await draw();
    await picked(user);
    const epoch = () => useUiStore.getState().interactionEpoch;
    const before = epoch();
    await press(user, "Start");
    const pressed = epoch();
    expect(pressed).toBeGreaterThan(before);
    await answerFetch("a2");
    await answer("createSession", "fresh");
    expect(epoch()).toBe(pressed);
    expect(useAgentStore.getState().activeId).toBe("fresh");
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("uses the pull request up, so the next session starts at the default", async () => {
    const { user } = await draw();
    await picked(user);
    await press(user, "Start");
    await answerFetch("a2");
    expect(place()).toMatchObject({ from: "a1" });
    await answer("createSession", "fresh");
    expect(draftOf(NEW)?.start).toEqual({ access: "edit" });
  });

  it.each([
    ["another one", 13],
    ["the same one", 12],
  ])(
    "leaves %s that was picked while the session was made",
    async (_, number) => {
      const { user } = await draw();
      await picked(user);
      await press(user, "Start");
      await answerFetch("a2");
      await pickPull(user, number);
      // The next one's fetch answers after the used place is gone.
      await answer("createSession", "fresh");
      expect(place()).toBeUndefined();
      await answerFetch("b1");
      expect(place()).toMatchObject({ from: "b1", pull: { number } });
    },
  );

  it("leaves the same one that is fetched again before the session is there", async () => {
    const { user } = await draw();
    await picked(user);
    await press(user, "Start");
    await answerFetch("a2");
    await pickPull(user);
    await answerFetch("a3");
    await answer("createSession", "fresh");
    expect(place()).toMatchObject({ from: "a3" });
  });

  const infos = () => vi.mocked(toast.info).mock.calls.map(([text]) => text);
  const LEFT: [string, () => void, string][] = [
    [
      "session",
      () => useAgentStore.getState().setActive("other"),
      "Your message is still in the box for a new session.",
    ],
    [
      "tab",
      () => useUiStore.setState({ repoTab: "history" }),
      "Your message is still in the box for a new session.",
    ],
    [
      "repository",
      () => useUiStore.setState({ repoPath: OTHER_REPO }),
      "Your message is still in the box for a new session in shop.",
    ],
  ];
  it.each(LEFT)(
    "says by name that it didn't happen, to a user in another %s",
    async (_, go, where) => {
      const { user } = await draw();
      await picked(user);
      await press(user, "Start");
      setDraft(NEW, { start: { ...draftOf(NEW)?.start, access: "edit" } });
      act(go);
      await answerFetch("a2");
      expect(made()).toEqual([]);
      expect(infos()).toEqual([
        `You changed the new session while #12 was fetched, so it didn't start. ${where}`,
      ]);
    },
  );
  it.each(LEFT)(
    "says by name that its fetch failed or stopped, to a user in another %s",
    async (_, go, where) => {
      const { user } = await draw();
      await picked(user);
      await press(user, "Start");
      act(go);
      await failFetch();
      const [title] = vi.mocked(toast.error).mock.calls[0];
      expect(title).toContain(
        `#12 couldn't be fetched, so no session started. ${where}`,
      );
      act(() => useUiStore.setState({ repoPath: REPO, repoTab: "agent" }));
      act(() => useAgentStore.getState().setActive(null));
      await press(user, "Start");
      act(go);
      await act(async () => {
        const [one] = boxAt(NEW).references;
        stopWaiting(NEW, "references", one.id);
        await flush();
      });
      expect(infos()).toEqual([`The start from #12 stopped. ${where}`]);
    },
  );

  const openOther = () =>
    act(() => useAgentStore.getState().setActive("other"));
  const stopFetch = () =>
    act(async () => {
      const [one] = boxAt(NEW).references;
      stopWaiting(NEW, "references", one.id);
      await flush();
    });
  const said = () =>
    [toast.info, toast.error].flatMap((one) =>
      vi.mocked(one).mock.calls.map(([text]) => String(text)),
    );
  const changeIsolation = () =>
    setDraft(NEW, {
      start: { ...draftOf(NEW)?.start, isolation: "container" },
    });
  const ENDS: [string, () => Promise<unknown>][] = [
    ["failed", () => failFetch()],
    ["stopped", stopFetch],
    [
      "was for a changed draft",
      async () => {
        changeIsolation();
        await answerFetch("a3");
      },
    ],
  ];
  it.each(ENDS)(
    "says that a text sent again is above the box when its fetch %s",
    async (_, end) => {
      const { user } = await draw();
      await picked(user);
      await press(user, "Start");
      await answerFetch("a2");
      await refuse("createSession");
      vi.mocked(toast.error).mockClear();
      await press(user, /^Send again/);
      openOther();
      await end();
      expect(said()).toHaveLength(1);
      expect(said()[0]).toContain(
        " Your message is still above the box for a new session.",
      );
    },
  );

  it.each([
    ["is in the box", false, "Press Start again."],
    ["is above it", true, "Press Send again."],
  ])(
    "names the button to press for a text that %s",
    async (_, again, words) => {
      const { user } = await draw();
      await picked(user);
      await press(user, "Start");
      if (again) {
        await answerFetch("a2");
        await refuse("createSession");
        await press(user, /^Send again/);
      }
      setDraft(NEW, { start: { ...draftOf(NEW)?.start, model: "opus" } });
      await answerFetch("a3");
      expect(boxAt(NEW).notice).toBe(
        `You changed this while #12 was fetched. ${words}`,
      );
    },
  );

  it("names no button once a time is picked during the fetch", async () => {
    const { user } = await draw();
    await picked(user);
    await press(user, "Start");
    setDraft(NEW, { start: { ...draftOf(NEW)?.start, when: at } });
    await answerFetch("a3");
    expect(boxAt(NEW).notice).toBe(
      "You changed this while #12 was fetched, so it didn't start.",
    );
  });

  it("doesn't say that a text is above the box once it is removed there", async () => {
    const { user } = await draw();
    await picked(user);
    await press(user, "Start");
    await answerFetch("a2");
    await refuse("createSession");
    await press(user, /^Send again/);
    openOther();
    const [row] = draftOf(NEW)?.unsent ?? [];
    act(() => void takeUnsent(NEW, row.id));
    await answerFetch("a3");
    expect(boxAt(NEW).notice).toBe(
      "You changed this while #12 was fetched, so it didn't start.",
    );
    expect(infos()).toEqual([
      "You changed the new session while #12 was fetched, so it didn't start.",
    ]);
  });

  it.each(ENDS)(
    "doesn't say that a cleared text is in the box when its fetch %s",
    async (_, end) => {
      const { user } = await draw();
      await picked(user);
      await press(user, "Start");
      setDraft(NEW, { text: "" });
      openOther();
      await end();
      expect(said()).toHaveLength(1);
      expect(said()[0]).not.toContain("Your message");
    },
  );

  it("tells work with the same words apart by what goes with it", async () => {
    await draw();
    const text = "Solve the issue below.";
    const solve = (ref: string) =>
      act(async () => {
        const issue = { type: "issue" as const, title: "Off by one", body: "" };
        seedNewDraft(REPO, { text, context: [{ ...issue, ref }] });
        await flush();
      });
    await solve("#40");
    await act(async () => {
      void startFromPull(REPO)({ number: 12, ref: "#12", lens: "origin" });
      await flush();
    });
    await answerFetch("a1");
    act(() => button("Start").click());
    await act(flush);
    openOther();
    await solve("#41");
    expect(draftOf(NEW)?.text).toBe(text);
    expect(infos()).toEqual(["The start from #12 stopped."]);
  });

  it.each(ENDS)(
    "tells a user who came back to the box nothing twice when its fetch %s",
    async (_, end) => {
      const { user } = await draw();
      await picked(user);
      await press(user, "Start");
      openOther();
      act(() => useAgentStore.getState().setActive(null));
      await end();
      expect(infos()).toEqual([]);
      for (const text of said()) expect(text).not.toContain("Your message");
    },
  );

  it("leaves a place that was picked while the session was made", async () => {
    const { user } = await draw();
    await picked(user);
    await press(user, "Start");
    await answerFetch("a2");
    const other = { mode: "worktree" as const, from: "release" };
    setDraft(NEW, { start: { workspace: other } });
    await answer("createSession", "fresh");
    expect(place()).toEqual(other);
  });

  it("stops with its chip, says so at once, and can be pressed again", async () => {
    const { user } = await draw();
    await picked(user);
    await press(user, "Start");
    expect(notice()).toBe(
      "Fetching the newest commit of #12. The session starts after that.",
    );
    await press(user, "Remove Title 12");
    expect(notice()).toBe("Start stopped.");
    await answerFetch("a2");
    expect(made()).toEqual([]);
    expect(base()).toContain("from #12");
    await press(user, "Start");
    await failFetch(0);
    expect(toast.error).not.toHaveBeenCalled();
    await answerFetch("a3");
    expect(made()).toMatchObject([{ workspace: { from: "a3" } }]);
  });

  it("isn't made of a text above the box while one is fetched", async () => {
    const { user } = await draw();
    await user.type(box(), "First");
    await press(user, "Start");
    await refuse("createSession");
    expect(unsent()).toEqual(["First"]);
    await pickPull(user);
    await press(user, /^Send again/);
    expect(notice()).toContain("Wait until #12 is fetched.");
    expect(made()).toHaveLength(1);
    expect(unsent()).toEqual(["First"]);
  });

  it("fetches again for a text that comes back", async () => {
    const { user } = await draw();
    await picked(user);
    await press(user, "Start");
    await answerFetch("a2");
    await refuse("createSession");
    expect(unsent()).toEqual(["#12 Review it"]);
    await press(user, /^Send again/);
    await answerFetch("a3");
    expect(made().at(-1)?.workspace).toEqual({ mode: "worktree", from: "a3" });
  });

  it("needs no fetch from a branch", async () => {
    const { user } = await draw();
    await user.type(box(), "Do it");
    await press(user, "Start");
    expect(fetches).toEqual([]);
    expect(made()).toHaveLength(1);
  });
});
