// A session never starts on this computer because settings.json couldn't be read.
import "./fixtures/agent/composer-mocks";
import { act, screen } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { toast } from "sonner";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PLACE_LOST, PLACE_UNREADABLE } from "@/features/agent/composer/place";
import type { NewSession } from "@/features/agent/contract";
import { startFromPull } from "@/features/agent/entry/start-from-pull";
import { useAgentStore } from "@/features/agent/store";
import { openOnIssue, openOnPlan } from "@/features/agent/store/entry";
import { fetchPrHead } from "@/lib/git/api";
import type { AppSettings } from "@/lib/settings/api";
import { setLost, useSettingsFile } from "@/lib/settings/file-state";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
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
  writes,
} from "./fixtures/agent/composer-harness";
import { ISSUE } from "./fixtures/agent/composer-sessions";
import { fake } from "./fixtures/agent/store-harness";
import { OTHER_REPO, REPO } from "./fixtures/agent/summaries";
import { disk, putSettings } from "./fixtures/settings-disk";
import { unmockedCommands } from "./setup";

vi.setConfig({ testTimeout: 30_000 });

beforeEach(async () => {
  await resetComposer();
  setLost(false);
  disk.wait = null;
  vi.mocked(toast.info).mockClear();
});
afterAll(() => expect(unmockedCommands).toEqual([]));

const CORRECTED_CONTAINER =
  "Your settings say that sessions run in a container. Check where this one runs, then start it.";
const CORRECTED_HOST =
  "Your settings say that sessions run on this computer. Check where this one runs, then start it.";
const settingsOn = (agentIsolation: "worktree" | "container") => ({
  ...DEFAULT_SETTINGS,
  agentIsolation,
});
const places = () =>
  sent("createSession").map(([one]) => (one as NewSession).isolation);
const type = (text = "Do it") => setDraft(NEW, { text });
/** Everything that would begin work now or later. */
const begun = () => [...writes(), ...sent("createSchedule")];
/** Where a sentence stands on the page, without what only a button's description says. */
const seen = (text: string) =>
  screen.queryAllByText(text, { ignore: ".sr-only" });
/** Holds the next re-read of the file, and answers how to end it. */
function holdRead() {
  let end = () => undefined as void;
  disk.wait = new Promise<void>((resolve) => {
    end = resolve;
  });
  return () =>
    act(async () => {
      disk.wait = null;
      end();
      await flush();
    });
}

describe("no way in starts where a default says, with settings that can't be read", () => {
  const arm = { agent: "codex" as const, model: "", effort: "" };
  const PULL = { number: 7, ref: "#7", lens: "origin" as const };
  it.each<[string, (user: UserEvent) => Promise<void>]>([
    [
      "Start",
      async (user) => {
        type();
        await press(user, "Start");
      },
    ],
    [
      "Enter",
      async (user) => {
        await user.type(box(), "Do it{Enter}");
        await act(flush);
      },
    ],
    [
      "a goal",
      async (user) => {
        type("/goal all tests pass");
        await press(user, "Start");
      },
    ],
    [
      "several agents",
      async (user) => {
        setDraft(NEW, { text: "Do it", start: { compareWith: [arm] } });
        await act(flush);
        await press(user, "Start 2 sessions");
      },
    ],
    [
      "a schedule",
      async (user) => {
        type();
        await pickIn(user, /^When: /, "Every day");
        await press(user, "Schedule");
      },
    ],
    [
      "Solve with agent",
      async (user) => {
        act(() => openOnIssue(REPO, { ...ISSUE, title: "Slow" }, "solve"));
        await act(flush);
        await press(user, "Start");
      },
    ],
    [
      "a pull request",
      async (user) => {
        vi.mocked(fetchPrHead).mockResolvedValue({
          commit: "a".repeat(40),
          sameRepo: true,
          runs: [],
        } as never);
        type();
        await act(() => startFromPull(REPO)(PULL));
        await press(user, "Start");
      },
    ],
  ])("%s", async (_, go) => {
    const { user } = await drawComposer();
    disk.isLocked = true;
    await go(user);
    // The first look at the file is followed by a second one, a moment later.
    await vi.waitFor(() => expect(notice()).toBe(PLACE_UNREADABLE));
    await act(flush);
    expect(begun()).toEqual([]);
    // Said once, with what can be done about it.
    expect(seen(PLACE_UNREADABLE)).toHaveLength(1);
    expect(button("Try again")).toBeVisible();
    expect(draftOf(NEW)?.text).not.toBe("");
  });

  it("Send again", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Do it{Enter}");
    await act(flush);
    await refuse("createSession");
    disk.isLocked = true;
    await press(user, "Send again: Do it");
    expect(sent("createSession")).toHaveLength(1);
    expect(notice()).toContain(PLACE_UNREADABLE);
    expect(button("Send again: Do it")).toBeVisible();
  });
});

describe("a place the user picked is never held", () => {
  it.each([
    ["This computer", "host"],
    ["Container", "container"],
  ] as const)("%s", async (name, isolation) => {
    const { user } = await drawComposer();
    type();
    disk.isLocked = true;
    await press(user, "Start");
    // Also for the one it shows already.
    await pickIn(user, /^Where it runs/, name);
    expect(screen.queryByText(PLACE_UNREADABLE)).toBeNull();
    expect(noButton("Try again")).toBe(true);
    await press(user, "Start");
    expect(places()).toEqual([isolation]);
  });

  it("nor is one that came with a plan", async () => {
    const { user } = await drawComposer();
    disk.isLocked = true;
    act(() =>
      openOnPlan(
        REPO,
        { title: "Totals", body: "1. Add them" },
        { isolation: "container" },
      ),
    );
    await act(flush);
    await press(user, "Start");
    expect(places()).toEqual(["container"]);
  });

  it("nor is a session that only reads, which runs here whatever is set", async () => {
    const { user } = await drawComposer();
    await press(user, "Plan");
    type();
    disk.isLocked = true;
    act(() => setLost(true));
    await press(user, "Start");
    expect(places()).toEqual(["host"]);
  });
});

describe("the place in the form and the one in the file", () => {
  it("starts where both say so, and on a first run without a file", async () => {
    const { user } = await drawComposer([], {
      settings: { agentIsolation: "container" },
    });
    type();
    await press(user, "Start");
    await answer("createSession", "a");
    act(() => useAgentStore.getState().setActive(null));
    putSettings(null);
    type();
    await press(user, "Start");
    expect(places()).toEqual(["container", "container"]);
  });

  it.each([
    ["worktree", "container", CORRECTED_CONTAINER, "Container"],
    ["container", "worktree", CORRECTED_HOST, "This computer"],
  ] as const)(
    "%s in the form and %s in the file: shows it first",
    async (agentIsolation, now, says, shows) => {
      const { user } = await drawComposer([], { settings: { agentIsolation } });
      type();
      putSettings(settingsOn(now));
      await press(user, "Start");
      expect(begun()).toEqual([]);
      expect(notice()).toBe(says);
      expect(button(`Where it runs: ${shows}`)).toBeVisible();
      await press(user, "Start");
      expect(places()).toEqual([now === "container" ? "container" : "host"]);
    },
  );

  it("needs no check any more once the user picked", async () => {
    const { user } = await drawComposer();
    type();
    putSettings(settingsOn("container"));
    await press(user, "Start");
    await pickIn(user, /^Where it runs/, "This computer");
    expect(notice()).toBe("");
    await press(user, "Start");
    expect(places()).toEqual(["host"]);
  });
});

describe("Try again", () => {
  it("lets go of a file that was locked, and shows its place", async () => {
    const { user } = await drawComposer();
    type();
    putSettings(settingsOn("container"));
    disk.isLocked = true;
    await press(user, "Start");
    expect(notice()).toBe(PLACE_UNREADABLE);
    await press(user, "Try again");
    expect(button("Try again")).toBeVisible();
    disk.isLocked = false;
    await press(user, "Try again");
    expect(notice()).toBe(CORRECTED_CONTAINER);
    expect(begun()).toEqual([]);
    await press(user, "Start");
    expect(places()).toEqual(["container"]);
  });

  it("goes with its reason, and leaves the focus in the box", async () => {
    const { user } = await drawComposer();
    type();
    disk.isLocked = true;
    await press(user, "Start");
    putSettings(settingsOn("worktree"));
    await press(user, "Try again");
    expect(noButton("Try again")).toBe(true);
    expect(notice()).toBe("");
    expect(box()).toHaveFocus();
  });

  it("reads the settings again for the whole page", async () => {
    const { user, client } = await drawComposer();
    type();
    disk.isLocked = true;
    await press(user, "Start");
    putSettings({ ...settingsOn("worktree"), aiIgnorePatterns: "secrets/**" });
    await press(user, "Try again");
    expect(client.getQueryData<AppSettings>(["settings"])).toMatchObject({
      aiIgnorePatterns: "secrets/**",
    });
  });
});

describe("settings that a crash left empty", () => {
  it("or damaged are said at the press, with nothing to try again", async () => {
    const { user } = await drawComposer();
    act(() => useSettingsFile.setState({ isKnown: false }));
    type();
    disk.memory = {};
    putSettings("{");
    await press(user, "Start");
    expect(begun()).toEqual([]);
    expect(notice()).toBe(PLACE_LOST);
    expect(seen(PLACE_LOST)).toHaveLength(1);
    expect(noButton("Try again")).toBe(true);
  });

  it("wait for a pick before anything is pressed", async () => {
    const { user } = await drawComposer();
    act(() => setLost(true));
    type();
    await act(flush);
    expect(seen(PLACE_LOST)).toHaveLength(1);
    expect(button("Start")).toHaveAccessibleDescription(PLACE_LOST);
    expect(noButton("Try again")).toBe(true);
    await user.click(box());
    await user.keyboard("{Enter}");
    await act(flush);
    expect(begun()).toEqual([]);
    expect(seen(PLACE_LOST)).toHaveLength(1);
    await pickIn(user, /^Where it runs/, "This computer");
    await press(user, "Start");
    expect(places()).toEqual(["host"]);
  });

  it("are answered for every later session by a pick of this computer", async () => {
    const { user } = await drawComposer();
    act(() => setLost(true));
    await pickIn(user, /^Where it runs/, "This computer");
    setDraft(NEW, { text: "Do it", start: {} });
    expect(seen(PLACE_LOST)).toEqual([]);
    await press(user, "Start");
    expect(places()).toEqual(["host"]);
  });

  it("ask again after a session that was put in a container", async () => {
    const { user } = await drawComposer();
    act(() => setLost(true));
    type();
    await pickIn(user, /^Where it runs/, "Container");
    expect(seen(PLACE_LOST)).toEqual([]);
    await press(user, "Start");
    expect(places()).toEqual(["container"]);
    await answer("createSession", "a");
    act(() => useAgentStore.getState().setActive(null));
    setDraft(NEW, { text: "Do it", start: {} });
    await act(flush);
    expect(seen(PLACE_LOST)).toHaveLength(1);
    await user.click(box());
    await user.keyboard("{Enter}");
    await act(flush);
    expect(places()).toEqual(["container"]);
  });

  it.each<[string, (user: UserEvent) => Promise<void>]>([
    [
      "a plan that goes into a container",
      async () => {
        act(() => setLost(true));
        const plan = { title: "Totals", body: "1. Add them" };
        act(() => openOnPlan(REPO, plan, { isolation: "container" }));
        await act(flush);
      },
    ],
    [
      "a pick from before",
      async (user) => {
        await pickIn(user, /^Where it runs/, "Container");
        act(() => setLost(true));
        await pickIn(user, /^Where it runs/, "This computer");
      },
    ],
    [
      "a pick at Plan",
      async (user) => {
        await press(user, "Plan");
        act(() => setLost(true));
        await pickIn(user, /^Where it runs/, "This computer");
      },
    ],
    [
      "a pick while the file can't be read",
      async (user) => {
        act(() => setLost(true));
        act(() => useSettingsFile.setState({ isUnreadable: true }));
        await pickIn(user, /^Where it runs/, "This computer");
        act(() => useSettingsFile.setState({ isUnreadable: false }));
      },
    ],
  ])(
    "aren't answered by %s, which the line wasn't there for",
    async (_, pick) => {
      const { user } = await drawComposer();
      await pick(user);
      expect(seen(PLACE_LOST)).toEqual([]);
      setDraft(NEW, { text: "Do it", start: {} });
      await act(flush);
      expect(seen(PLACE_LOST)).toHaveLength(1);
    },
  );
});

describe("while the file is read", () => {
  it("two presses start one session", async () => {
    const { user } = await drawComposer();
    type();
    const go = holdRead();
    await press(user, "Start");
    await press(user, "Start");
    await go();
    expect(places()).toEqual(["host"]);
    expect(notice()).toBe("");
  });

  it("the start stays the repository's it was pressed in", async () => {
    const { user } = await drawComposer();
    type();
    const go = holdRead();
    await press(user, "Start");
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    await go();
    expect(sent("createSession")[0][0]).toMatchObject({ repoPath: REPO });
    await answer("createSession", "a");
    expect(toast.info).toHaveBeenCalledWith(
      "Started “Do it” in the background.",
    );
    expect(useAgentStore.getState().activeId).toBeNull();
  });

  it("takes nobody away from a session they went to meanwhile", async () => {
    const { user } = await drawComposer();
    type();
    const go = holdRead();
    await press(user, "Start");
    act(() => useAgentStore.getState().setActive("b"));
    await go();
    await answer("createSession", "a");
    expect(useAgentStore.getState().activeId).toBe("b");
  });

  it("says it elsewhere when nothing started there", async () => {
    const { user } = await drawComposer();
    type();
    const go = holdRead();
    disk.isLocked = true;
    await press(user, "Start");
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    await go();
    expect(fake.calls.filter(({ name }) => name === "createSession")).toEqual(
      [],
    );
    expect(toast.info).toHaveBeenCalledWith(
      `${PLACE_UNREADABLE} Nothing started in shop, and your message is still there.`,
    );
    expect(draftOf(NEW)?.text).toBe("Do it");
  });

  it("doesn't start what changed after the press", async () => {
    const { user } = await drawComposer();
    type();
    const go = holdRead();
    await press(user, "Start");
    type("Something else");
    await go();
    expect(begun()).toEqual([]);
    expect(notice()).toBe(
      "You changed this before it started. Press Start again.",
    );
  });
});
