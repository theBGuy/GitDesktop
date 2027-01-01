import "./fixtures/agent/composer-mocks";
import { act, fireEvent, screen } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Snapshot } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { useUiStore } from "@/lib/stores/ui";
import {
  answer,
  box,
  button,
  draftOf,
  drawComposer,
  flush,
  happens,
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
  writes,
} from "./fixtures/agent/composer-harness";
import {
  approval,
  planSession,
  question,
  queued,
  running,
  session,
  turn,
  unable,
} from "./fixtures/agent/composer-sessions";
import { OTHER_REPO, REPO } from "./fixtures/agent/summaries";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const busy = (id = "a", change: Parameters<typeof session>[1] = {}) =>
  session(id, { phase: "running", turns: [running("t1")], ...change });
const asked = (change: Parameters<typeof session>[1] = {}) =>
  busy("a", { phase: "waiting", requests: [approval()], ...change });
const closed = (requestId: string) =>
  ({ kind: "requestClosed", requestId, by: "agent" }) as const;
/** The text and the way a message was sent. */
const messages = () =>
  sent("sendToSession").map(([id, prompt, delivery]) => [
    id,
    (prompt as { text: string }).text,
    delivery,
  ]);

const ALL: [string, Snapshot[]][] = [
  ["new", []],
  ["running", [busy()]],
  ["stopping", [busy("a", { phase: "stopping" })]],
  ["approval", [asked()]],
  ["question", [asked({ requests: [question()] })]],
  ["paused", [session("a", { queue: [queued("q")], paused: "failed" })]],
  ["idle", [session("a")]],
];

describe("keys", () => {
  it.each(ALL)("%s: Shift+Enter starts a new line", async (_, sessions) => {
    const { user } = await drawComposer(sessions);
    await user.type(box(), "one{Shift>}{Enter}{/Shift}two");
    expect(box()).toHaveValue("one\ntwo");
    expect(writes()).toEqual([]);
  });

  it.each(ALL)(
    "%s: Enter an input method owns sends nothing",
    async (_, sessions) => {
      const { user } = await drawComposer(sessions);
      await user.type(box(), "one");
      fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
      fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 });
      expect(writes()).toEqual([]);
    },
  );

  it("a held Enter sends once", async () => {
    const { user } = await drawComposer([busy()]);
    await user.type(box(), "one{Enter}");
    setDraft("a", { text: "two" });
    fireEvent.keyDown(box(), { key: "Enter", repeat: true });
    expect(messages()).toEqual([["a", "one", "steer"]]);
  });

  it("Escape while a turn runs does nothing", async () => {
    const { user } = await drawComposer([busy()]);
    await user.type(box(), "one{Escape}");
    expect(writes()).toEqual([]);
    expect(box()).toHaveValue("one");
  });

  it("Tab leaves the box", async () => {
    const { user } = await drawComposer([session("a")]);
    await user.type(box(), "one");
    await user.tab();
    expect(box()).not.toHaveFocus();
    expect(box()).toHaveValue("one");
  });
});

describe("a message during a run", () => {
  it("steers on Enter and queues on Ctrl+Enter", async () => {
    const { user } = await drawComposer([busy()]);
    await user.type(box(), "now{Enter}");
    await user.type(box(), "later{Control>}{Enter}{/Control}");
    expect(messages()).toEqual([
      ["a", "now", "steer"],
      ["a", "later", "queue"],
    ]);
    expect(box()).toHaveValue("");
  });

  it("queues from the button's menu", async () => {
    const { user } = await drawComposer([busy()]);
    await user.type(box(), "later");
    await pickIn(user, "Other ways to send", "Queue for the next turn");
    expect(messages()).toEqual([["a", "later", "queue"]]);
  });

  it("only queues for an agent that can't be steered, and says why", async () => {
    const capabilities = unable(["steer"]);
    const { user } = await drawComposer([busy("a", { capabilities })]);
    await user.type(box(), "one{Enter}");
    await user.type(box(), "two{Control>}{Enter}{/Control}");
    expect(messages().map(([, , how]) => how)).toEqual(["queue", "queue"]);
    expect(noButton("Steer")).toBe(true);
    expect(screen.getByText(/yours waits until this turn ends/)).toBeVisible();
  });

  it("leaves the delivery to the backend while the run stops", async () => {
    const { user } = await drawComposer([busy("a", { phase: "stopping" })]);
    await user.type(box(), "one{Enter}");
    expect(messages()).toEqual([["a", "one", "auto"]]);
  });

  it("stops on Stop, and holds Stop while it ends", async () => {
    const { user } = await drawComposer([busy()]);
    await press(user, "Stop");
    expect(sent("stopSession")).toEqual([["a"]]);
    await happens("a", { kind: "phaseChanged", phase: "stopping" });
    expect(button("Stop")).toHaveAttribute("aria-disabled", "true");
    expect(button("Stop")).toHaveAccessibleDescription(
      "The agent is stopping.",
    );
  });
});

describe("answering with the box", () => {
  it("declines with the text as the reason", async () => {
    const { user } = await drawComposer([asked()]);
    await user.type(box(), "Use Intl instead{Enter}");
    expect(sent("replyToRequest")).toEqual([
      ["a", "ask-1", { type: "decline", feedback: "Use Intl instead" }],
    ]);
    expect(messages()).toEqual([]);
  });

  it.each<[string, Snapshot]>([
    ["the request", asked({ requests: [approval({ takesFeedback: false })] })],
    ["the agent", asked({ capabilities: unable(["declineFeedback"]) })],
  ])("steers when %s takes no reason", async (_, open) => {
    const { user } = await drawComposer([open]);
    await user.type(box(), "one{Enter}");
    expect(messages()).toEqual([["a", "one", "steer"]]);
    expect(sent("replyToRequest")).toEqual([]);
  });

  it("says why a reason can't go along with a no", async () => {
    await drawComposer([asked({ capabilities: unable(["declineFeedback"]) })]);
    expect(
      screen.getByText(/Send your reason as the next message/),
    ).toBeVisible();
  });

  it("answers a question of one part", async () => {
    const { user } = await drawComposer([asked({ requests: [question()] })]);
    await user.type(box(), "Unix time{Enter}");
    expect(sent("replyToRequest")).toEqual([
      [
        "a",
        "ask-2",
        {
          type: "answer",
          answers: [{ questionId: "q1", labels: [], text: "Unix time" }],
        },
      ],
    ]);
  });

  it("keeps steering beside a question of two parts", async () => {
    const { user } = await drawComposer([
      asked({ requests: [question("q1", "q2")] }),
    ]);
    await user.type(box(), "one{Enter}");
    expect(messages()).toEqual([["a", "one", "steer"]]);
  });
});

describe("text typed for a request that closed", () => {
  const NOTICE =
    /No, use Intl The request you wrote this for is no longer open/;
  /** From above the box, it goes as a message. */
  async function sendsIt(user: UserEvent) {
    expect(box()).toHaveValue("");
    await user.keyboard("{Enter}");
    expect(writes()).toEqual([]);
    await press(user, "Edit: No, use Intl");
    await user.keyboard("{Enter}");
    expect(sent("replyToRequest")).toEqual([]);
    expect(messages()).toEqual([["a", "No, use Intl", "steer"]]);
  }

  it("goes above the box at the press, and stays in it until then", async () => {
    const { user } = await drawComposer([asked()]);
    await user.type(box(), "No, use Intl");
    await happens("a", closed("ask-1"), {
      kind: "phaseChanged",
      phase: "running",
    });
    expect(box()).toHaveValue("No, use Intl");
    await user.keyboard("{Enter}");
    expect(notice()).toMatch(NOTICE);
    await sendsIt(user);
  });

  it("doesn't answer the next request with it", async () => {
    const { user } = await drawComposer([asked()]);
    await user.type(box(), "No, use Intl");
    await happens("a", closed("ask-1"), {
      kind: "requestOpened",
      request: approval({ id: "ask-9" }),
    });
    await user.keyboard("{Enter}");
    expect(notice()).toMatch(NOTICE);
    await sendsIt(user);
  });

  it("means the same after a visit to another session", async () => {
    const { user } = await drawComposer([asked(), session("b")]);
    await user.type(box(), "No, use Intl");
    await show(session("b"));
    await show(asked());
    expect(button("Decline")).toBeVisible();
    await user.type(box(), "{Enter}");
    expect(sent("replyToRequest")).toEqual([
      ["a", "ask-1", { type: "decline", feedback: "No, use Intl" }],
    ]);
  });

  it("takes another answer when the first try failed", async () => {
    const { user } = await drawComposer([asked()]);
    await user.type(box(), "No{Enter}");
    await refuse("replyToRequest");
    expect(box()).toHaveValue("");
    await user.type(box(), "Not that{Enter}");
    expect(sent("replyToRequest").map(([, , reply]) => reply)).toEqual([
      { type: "decline", feedback: "No" },
      { type: "decline", feedback: "Not that" },
    ]);
  });

  it("forgets the request once the box was emptied", async () => {
    const { user } = await drawComposer([asked()]);
    await user.type(box(), "No");
    await happens("a", closed("ask-1"), {
      kind: "phaseChanged",
      phase: "running",
    });
    await user.clear(box());
    await user.type(box(), "Carry on{Enter}");
    expect(messages()).toEqual([["a", "Carry on", "steer"]]);
  });
});

describe("text typed before a request opened", () => {
  const opens = (request: ReturnType<typeof approval | typeof question>) =>
    happens(
      "a",
      { kind: "requestOpened", request },
      { kind: "phaseChanged", phase: "waiting" },
    );

  it("a steer stays a steer, on the button and on Enter", async () => {
    const { user } = await drawComposer([busy()]);
    await user.type(box(), "Also fix the footer");
    await opens(approval());
    expect(button("Steer")).toBeVisible();
    expect(noButton("Decline")).toBe(true);
    await user.type(box(), " too{Enter}");
    expect(messages()).toEqual([["a", "Also fix the footer too", "steer"]]);
    await user.type(box(), "No");
    expect(button("Decline")).toBeVisible();
  });

  it("an answer goes to its question when an approval opens", async () => {
    const { user } = await drawComposer([asked({ requests: [question()] })]);
    await user.type(box(), "ISO dates");
    await opens(approval());
    expect(button("Send answer")).toBeVisible();
    await user.type(box(), "{Enter}");
    expect(sent("replyToRequest")).toEqual([
      [
        "a",
        "ask-2",
        {
          type: "answer",
          answers: [{ questionId: "q1", labels: [], text: "ISO dates" }],
        },
      ],
    ]);
  });

  it("a question that closes under an answer never declines the approval", async () => {
    const { user } = await drawComposer([asked({ requests: [question()] })]);
    await user.type(box(), "ISO dates");
    await opens(approval());
    await happens("a", closed("ask-2"));
    await user.type(box(), "{Enter}");
    expect(writes()).toEqual([]);
    expect(notice()).toMatch(/ISO dates .*no longer open/);
    expect(box()).toHaveValue("");
  });

  it("says how to reach the card while the box is empty", async () => {
    await drawComposer([busy()]);
    await opens(approval());
    expect(box().placeholder).toBe(
      "Reply to decline with a reason, or Shift+Tab to answer Claude…",
    );
    await happens("a", closed("ask-1"), {
      kind: "requestOpened",
      request: question("q1", "q2"),
    });
    expect(box().placeholder).toBe(
      "Shift+Tab to answer Claude, or type a message…",
    );
  });
});

describe("starting to edit from a plan session", () => {
  const go = async (text: string) => {
    const drawn = await drawComposer([planSession("a")]);
    await drawn.user.type(box(), text);
    await pickIn(drawn.user, /What the agent may do/, /Edit/);
    expect(button("Start editing and send")).toBeVisible();
    expect(noButton("Start editing")).toBe(true);
    return drawn;
  };

  it("makes the folder, then sends", async () => {
    const { user } = await go("Go ahead");
    await press(user, "Start editing and send");
    expect(writes()).toEqual(["startEditingSession"]);
    expect(sent("startEditingSession")).toEqual([
      ["a", { mode: "worktree", from: "main" }, undefined],
    ]);
    await answer("startEditingSession");
    expect(messages()).toEqual([["a", "Go ahead", "auto"]]);
    expect(draftOf("a")).toBeUndefined();
  });

  it("sends nothing when there is no folder", async () => {
    const { user } = await go("Go ahead");
    await press(user, "Start editing and send");
    await refuse("startEditingSession");
    expect(messages()).toEqual([]);
    expect(box()).toHaveValue("Go ahead");
    expect(button("Start editing and send")).toBeVisible();
  });

  it("goes to the session it was pressed in", async () => {
    const { user } = await go("Go ahead");
    await press(user, "Start editing and send");
    await showNew();
    await answer("startEditingSession");
    expect(messages()).toEqual([["a", "Go ahead", "auto"]]);
  });

  it("can work in the current checkout", async () => {
    const { user } = await go("Go ahead");
    await pickIn(user, /Where it edits/, /Current checkout/);
    await press(user, "Start editing and send");
    expect(sent("startEditingSession")[0][1]).toEqual({ mode: "checkout" });
  });
});

describe("a new session", () => {
  it("shows it once it started", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Fix it{Enter}");
    await answer("createSession", "fresh");
    expect(useAgentStore.getState().activeId).toBe("fresh");
    expect(draftOf(NEW)).toBeUndefined();
  });

  it("stays where the user went meanwhile", async () => {
    const { user } = await drawComposer([session("a")]);
    await showNew();
    await user.type(box(), "Fix it{Enter}");
    await show(session("a"));
    await answer("createSession", "fresh");
    expect(useAgentStore.getState().activeId).toBe("a");
  });

  it("stays in the repository the user went to meanwhile", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Fix it{Enter}");
    await act(async () => useUiStore.setState({ repoPath: OTHER_REPO }));
    await answer("createSession", "fresh");
    expect(useAgentStore.getState().activeId).toBeNull();
  });

  it("holds a second start while one runs, and says so on Enter", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "One{Enter}");
    await user.type(box(), "Two{Enter}");
    expect(sent("createSession")).toHaveLength(1);
    expect(box()).toHaveValue("Two");
    expect(notice()).toBe("The session is starting.");
  });
});

describe("what is typed stays with its session", () => {
  it("comes back with the session, and shows in no other", async () => {
    const [a, b] = [session("a"), session("b")];
    const { user } = await drawComposer([a, b]);
    await user.type(box(), "For a");
    await show(b);
    expect(box()).toHaveValue("");
    await user.type(box(), "For b");
    await show(a);
    expect(box()).toHaveValue("For a");
  });

  it("is kept per repository for a new session", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "For the shop");
    await act(async () => useUiStore.setState({ repoPath: OTHER_REPO }));
    expect(box()).toHaveValue("");
    await user.type(box(), "For the docs");
    await act(async () => useUiStore.setState({ repoPath: REPO }));
    expect(box()).toHaveValue("For the shop");
  });
});

describe("sessions that can't take a message now", () => {
  it("kept: says so, and resumes", async () => {
    const { user } = await drawComposer([
      session("a", { record: { kept: true } }),
    ]);
    expect(screen.getByText(/Kept on branch gd\/session\/a/)).toBeVisible();
    expect(box()).toHaveAttribute("readonly");
    await press(user, "Resume");
    expect(sent("resumeSession")).toEqual([["a"]]);
  });

  it("kept, its branch gone: says so until it is back", async () => {
    const { client } = await drawComposer([
      session("a", { record: { kept: true } }),
    ]);
    const key = ["repo", REPO, "branches"];
    const rows = client.getQueryData<{ name: string }[]>(key) ?? [];
    /** react-query tells of an answer a task later. */
    const told = () => act(() => new Promise((done) => setTimeout(done)));
    const list = (next: object[]) => {
      client.setQueryData(key, next);
      return told();
    };
    const GONE =
      "Its branch gd/session/a is gone from this repository. If you deleted it in GitDesktop, bring it back with Recover lost work, then resume.";
    const KEPT = "Kept on branch gd/session/a. Resume it to keep working here.";
    expect(box()).toHaveAccessibleDescription(KEPT);
    const others = rows.filter(({ name }) => name !== "gd/session/a");
    await list(others);
    expect(box()).toHaveAccessibleDescription(GONE);
    expect(button("Resume")).not.toHaveAttribute("aria-disabled", "true");
    // The name was used again, for another session's.
    await list([...others, { name: "gd/session/a", session: "b" }]);
    expect(box()).toHaveAccessibleDescription(GONE);
    // A rename that the session hasn't heard of yet.
    await list([...others, { name: "fix/new", session: "a" }]);
    expect(box()).toHaveAccessibleDescription(KEPT);
    await list(others);
    expect(box()).toHaveAccessibleDescription(GONE);
    await client
      .fetchQuery({
        queryKey: key,
        queryFn: () => Promise.reject(new Error("no list")),
        staleTime: 0,
        retry: false,
      })
      .catch(() => undefined);
    await told();
    expect(box()).toHaveAccessibleDescription(KEPT);
    await list(rows);
    expect(box()).toHaveAccessibleDescription(KEPT);
  });

  it("open in another window: says so and takes nothing", async () => {
    const { user } = await drawComposer([
      session("a", { heldElsewhere: true }),
    ]);
    setDraft("a", { text: "one" });
    expect(
      screen.getByText("This session is open in another window."),
    ).toBeVisible();
    await user.type(box(), "two{Enter}");
    expect(box()).toHaveValue("one");
    expect(writes()).toEqual([]);
    expect(noButton("Send")).toBe(true);
  });

  it("interrupted: continues, or takes a message", async () => {
    const { user } = await drawComposer([
      session("a", { turns: [turn("t1", { outcome: "interrupted" })] }),
    ]);
    await press(user, "Continue");
    expect(sent("continueSession")).toEqual([["a"]]);
    await answer("continueSession");
    await user.type(box(), "one{Enter}");
    expect(messages()).toEqual([["a", "one", "auto"]]);
  });

  it("still opening: takes text, and sends it only once it is open", async () => {
    const { user } = await drawComposer([]);
    await act(async () => {
      useAgentStore.setState({ activeId: "a" });
      await flush();
    });
    await user.type(box(), "one{Enter}");
    expect(writes()).toEqual([]);
    expect(box()).toHaveValue("one");
    expect(notice()).toBe("The session is still opening.");
  });
});

it("moves focus to the box when the focused button goes away", async () => {
  await drawComposer([busy()]);
  button("Stop").focus();
  await happens(
    "a",
    {
      kind: "turnEnded",
      turnId: "t1",
      outcome: "done",
    },
    { kind: "phaseChanged", phase: "idle" },
  );
  await vi.waitFor(() => expect(box()).toHaveFocus());
});

it("sends what stood in the box at the press, and takes no more until then", async () => {
  const { user } = await drawComposer([planSession("a")]);
  await user.type(box(), "Do it");
  await pickIn(user, /What the agent may do/, /Edit/);
  await user.type(box(), "{Enter}");
  expect(notice()).toMatch(/^The session is moving to Edit/);
  await user.type(box(), " but dele{Enter}");
  expect(box()).toHaveFocus();
  expect(box()).toHaveValue("Do it");
  expect(button("Attach files")).toHaveAttribute("aria-disabled", "true");
  await answer("startEditingSession");
  expect(messages()).toEqual([["a", "Do it", "auto"]]);
  expect(notice()).toBe("");
  await user.type(box(), "And");
  expect(box()).toHaveValue("And");
});

it("holds a message while the session continues", async () => {
  const { user } = await drawComposer([
    session("a", { turns: [turn("t1", { outcome: "interrupted" })] }),
  ]);
  await press(user, "Continue");
  await user.type(box(), "one{Enter}");
  expect(messages()).toEqual([]);
  expect(notice()).toBe("Wait until the last step is done.");
  await answer("continueSession");
  expect(notice()).toBe("");
  expect(box()).toHaveValue("one");
});

it("leaves every key alone in a box that is locked, and says why it is", async () => {
  await drawComposer([session("a", { record: { kept: true } })]);
  setDraft("a", { text: "one" });
  expect(box()).toHaveAccessibleDescription(/^Kept on branch/);
  for (const key of ["Enter", "ArrowUp", "Tab"])
    expect(fireEvent.keyDown(box(), { key })).toBe(true);
});
