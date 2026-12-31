// The side chat's half of the Agent screen: its first question, its conversation, and that
// each half keeps its own keys, focus and files.
import "./fixtures/agent/composer-mocks";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askNow } from "@/features/agent/panel/ask-side";
import { TOO_SOON } from "@/features/agent/requests/card";
import { SETTLE_MS } from "@/features/agent/requests/use-card-sight";
import { endHold, useAgentStore } from "@/features/agent/store";
import { sideDraftKey } from "@/features/agent/store/drafts";
import { claimFileDrop } from "@/features/agent/store/drop";
import {
  NEW_SIDE_CHAT,
  openSide,
  useSideChats,
} from "@/features/agent/store/side";
import * as api from "@/lib/hotkeys/handler-registry";
import {
  dispatchAction,
  type HandlerEntry,
} from "@/lib/hotkeys/handler-registry";
import type { ActionId } from "@/lib/hotkeys/registry";
import {
  draftOf,
  flush,
  press,
  refuse,
  sent,
  setDraft,
} from "./fixtures/agent/composer-harness";
import {
  approval,
  question,
  queued,
  running,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import {
  chat,
  chatBox,
  chatRow,
  drawSide,
  isPaneShown,
  mainBox,
  newBox,
  openAll,
  pane,
  reports,
  resetSide,
  said,
  shelve,
} from "./fixtures/agent/side-harness";
import { callsOf, channelOf, emit, fake } from "./fixtures/agent/store-harness";
import { NO_WORKSPACE, summary } from "./fixtures/agent/summaries";

const size = vi.hoisted(() => ({
  width: 1200,
  set: undefined as (() => void) | undefined,
}));
vi.mock("@/lib/use-container-width", async () => {
  const { useReducer } = await import("react");
  const ref = () => undefined;
  return {
    useContainerWidth: () => {
      const [, redraw] = useReducer((n: number) => n + 1, 0);
      size.set = redraw;
      return [ref, size.width];
    },
  };
});
vi.mock("@/features/agent/panel/ChangesPane", () => ({
  ChangesPane: () => <p>Changes of the session</p>,
}));
vi.mock("@/features/agent/panel/TerminalPane", () => ({
  openTerminal: () => undefined,
  TerminalPane: () => <p>Terminal of the session</p>,
}));
vi.mock("@/lib/pulls/audit", async (original) => ({
  ...(await original<object>()),
  usePrAuditByBranch: () => new Map(),
}));

beforeEach(async () => {
  size.width = 1200;
  await resetSide();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const A = summary("a");
const KEY = sideDraftKey("a");
const inPane = () => within(pane());
const tab = () => screen.getByRole("tab", { name: /^Side chat/ });
const isLive = (id: ActionId) =>
  api.hasEligibleHandler(id, ({ enabled }: HandlerEntry) => enabled);
const run = (id: ActionId) =>
  act(async () => {
    dispatchAction(id);
    await flush();
  });
const openPane = async (pick: string) => {
  await act(async () => {
    openSide("a", pick);
    await flush();
  });
  await openAll();
};
/** The engine made the chat: its row, the answer to the call, and its conversation. */
async function made(id: string) {
  shelve(chat(id));
  await reports(chatRow(id, "a", { phase: "running" }));
  await act(async () => {
    await callsOf("forkSession").at(-1)?.resolve(id);
    await flush();
  });
  await openAll();
}

describe("the first question", () => {
  it("is asked in the box, which freezes until the chat takes its place", async () => {
    const { user } = await drawSide([A], [session("a")]);
    await user.click(tab());
    expect(pane()).toHaveTextContent(
      "Claude answers here with what this session has said so far. It reads the same folder and changes no file. The session goes on.",
    );
    await user.type(newBox(), "Why twice?");
    await user.keyboard("{Enter}");
    expect(sent("forkSession")).toEqual([
      [
        {
          id: "a",
          as: "side",
          workspace: { mode: "share" },
          prompt: {
            text: "Why twice?",
            attachments: [],
            comments: [],
            context: [],
          },
          draftId: expect.any(String),
        },
      ],
    ]);
    expect(newBox()).toHaveAttribute("readonly");
    expect(inPane().getByRole("button", { name: "Asking…" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.keyboard("{Enter}");
    expect(sent("forkSession")).toHaveLength(1);
    await made("c");
    expect(pane()).toHaveTextContent("Answer of c");
    expect(chatBox()).toHaveFocus();
    expect(chatBox()).toHaveAttribute("placeholder", "Ask another question…");
    expect(draftOf(KEY)).toBeUndefined();
  });

  it("leaves the text where it is when it can't be asked", async () => {
    const { user } = await drawSide([A], [session("a")]);
    await run("agent-side-chat");
    expect(newBox()).toHaveFocus();
    await user.type(newBox(), "Why twice?");
    await press(user, "Ask");
    await refuse("forkSession");
    expect(newBox()).toHaveValue("Why twice?");
    expect(newBox()).not.toHaveAttribute("readonly");
    expect(inPane().getByRole("button", { name: "Ask" })).toBeEnabled();
  });

  it("puts no earlier question into the box that is on its way out", async () => {
    const { user } = await drawSide([A], [session("a")]);
    await run("agent-side-chat");
    await user.type(newBox(), "One?{Enter}");
    await refuse("forkSession");
    act(() => askNow("a", "Two?"));
    await user.click(inPane().getByRole("button", { name: /^Edit: One/ }));
    expect(newBox()).toHaveValue("Two?");
    expect(pane()).toHaveTextContent("Your last question is still on its way.");
  });

  it("keeps its tab in a narrow window while it is only written", async () => {
    size.width = 600;
    const { user } = await drawSide([A], [session("a")]);
    await run("agent-side-chat");
    await user.type(newBox(), "Later");
    await user.click(screen.getByRole("tab", { name: "Conversation" }));
    expect(isPaneShown()).toBe(false);
    expect(tab()).toBeVisible();
    setDraft(KEY, { text: "" });
    expect(screen.queryByRole("tab", { name: /^Side chat/ })).toBeNull();
  });

  it("lands nowhere else when the user went to another session", async () => {
    const { user } = await drawSide(
      [A, summary("b")],
      [session("a"), session("b")],
    );
    await run("agent-side-chat");
    await user.type(newBox(), "Why twice?{Enter}");
    await act(async () => {
      useAgentStore.getState().setActive("b");
      await flush();
    });
    await openAll();
    await user.click(mainBox());
    await made("c");
    expect(useAgentStore.getState().activeId).toBe("b");
    expect(mainBox()).toHaveFocus();
    expect(document.body).not.toHaveTextContent("Answer of c");
    expect(useSideChats.getState().picked.a).toBe("c");
  });

  it("writes out a command of the repository, and clears for /clear", async () => {
    const { user } = await drawSide([A], [session("a")]);
    await run("agent-side-chat");
    await user.type(newBox(), "/explain total ");
    await press(user, "Ask");
    const [[input]] = sent("forkSession") as [[{ prompt: { text: string } }]];
    expect(input.prompt.text).toMatch(/^Explain how the following works/);
    await refuse("forkSession");
    expect(newBox()).toHaveValue("/explain total ");
    setDraft(KEY, { text: "/clear" });
    await press(user, "Ask");
    expect(newBox()).toHaveValue("");
    expect(sent("forkSession")).toHaveLength(1);
  });

  it("waits with the reason while its session is kept", async () => {
    const { user } = await drawSide(
      [{ ...A, kept: true }],
      [session("a", { record: { kept: true } })],
    );
    await user.click(tab());
    await user.type(newBox(), "Why?{Enter}");
    expect(sent("forkSession")).toEqual([]);
    expect(pane()).toHaveTextContent(
      "This session is kept. Resume it to ask here.",
    );
    expect(isLive("agent-side-chat")).toBe(false);
  });
});

describe("/side", () => {
  const type = async (text: string, start = session("a")) => {
    const drawn = await drawSide([A], [start]);
    await drawn.user.click(mainBox());
    await drawn.user.paste(text);
    return drawn;
  };

  it("alone opens the tab with the focus in its box", async () => {
    const { user } = await type("/side");
    // The first one picks it in the list.
    await user.keyboard("{Enter}{Enter}");
    await act(flush);
    expect(newBox()).toHaveFocus();
    expect(mainBox()).toHaveValue("");
    expect(sent("sendToSession")).toEqual([]);
  });

  it("with a question asks at once and leaves the focus", async () => {
    await type("/side why twice?");
    await press(
      { click: async (one: Element) => fireEvent.click(one) } as never,
      "Ask",
    );
    expect(sent("forkSession")).toMatchObject([
      [{ id: "a", as: "side", prompt: { text: "why twice?" } }],
    ]);
    expect(mainBox()).toHaveValue("");
    expect(newBox()).not.toHaveFocus();
    await made("c");
    expect(pane()).toHaveTextContent("Answer of c");
    expect(chatBox()).not.toHaveFocus();
  });

  it("asks while an approval is open, and declines nothing", async () => {
    const { user } = await type(
      "",
      session("a", {
        phase: "waiting",
        turns: [running("t1")],
        requests: [approval()],
      }),
    );
    await user.type(mainBox(), "/side why?");
    expect(screen.queryByText(/declines/i)).toBeNull();
    await user.keyboard("{Enter}");
    await act(flush);
    expect(sent("forkSession")).toHaveLength(1);
    expect(sent("replyToRequest")).toEqual([]);
    // What is typed next answers the card again.
    await user.type(mainBox(), "no");
    await user.keyboard("{Enter}");
    expect(sent("replyToRequest")).toHaveLength(1);
  });

  it("keeps what was written for a new question before", async () => {
    const { user } = await type("/side why twice?");
    setDraft(KEY, { text: "An older one" });
    await user.keyboard("{Enter}");
    await act(flush);
    expect(newBox()).toHaveValue("why twice?");
    expect(
      inPane().getByRole("listitem", { name: /An older one/ }),
    ).toBeInTheDocument();
    await made("c");
    expect(draftOf(KEY)?.unsent?.map(({ text }) => text)).toEqual([
      "An older one",
    ]);
  });

  it("holds while the last question is on its way, and puts nothing aside", async () => {
    const { user } = await type("/side one");
    await user.keyboard("{Enter}");
    await user.paste("/side two");
    await user.keyboard("{Enter}");
    await act(flush);
    expect(sent("forkSession")).toHaveLength(1);
    expect(mainBox()).toHaveValue("/side two");
    expect(newBox()).toHaveValue("one");
    expect(draftOf(KEY)?.unsent).toBeUndefined();
    // Past the box as well.
    act(() => askNow("a", "three"));
    expect(newBox()).toHaveValue("one");
  });

  it("waits while the session is busy with a fork", async () => {
    const { user } = await type("/side why?");
    act(() => useAgentStore.setState({ busy: { a: "fork" } }));
    await user.keyboard("{Enter}");
    await act(flush);
    expect(sent("forkSession")).toEqual([]);
    expect(mainBox()).toHaveValue("/side why?");
    expect(mainBox()).toHaveAccessibleDescription(
      "GitDesktop is still finishing your last action here.",
    );
  });

  it("shows the new chat even while an older one is picked", async () => {
    const { user } = await drawSide(
      [A, chatRow("old", "a")],
      [session("a"), chat("old")],
    );
    await openPane("old");
    expect(pane()).toHaveTextContent("Answer of old");
    await user.click(mainBox());
    await user.paste("/side why?");
    await user.keyboard("{Enter}");
    await made("c");
    expect(pane()).toHaveTextContent("Answer of c");
    expect(mainBox()).toHaveFocus();
  });

  it("stays behind the conversation in a narrow window", async () => {
    size.width = 600;
    const { user } = await type("/side why?");
    expect(screen.queryByRole("tab", { name: /^Side chat/ })).toBeNull();
    await user.keyboard("{Enter}");
    await act(flush);
    expect(mainBox()).toHaveFocus();
    expect(isPaneShown()).toBe(false);
    await made("c");
    await reports(chatRow("c", "a", { unread: true }));
    expect(tab()).toHaveTextContent("A side chat has a new answer");
    await user.click(tab());
    await openAll();
    expect(pane()).toHaveTextContent("Answer of c");
  });

  it("is no command in a side chat", async () => {
    const { user } = await drawSide(
      [A, chatRow("c", "a")],
      [session("a"), chat("c")],
    );
    await openPane("c");
    await user.click(chatBox());
    await user.keyboard("/");
    expect(await screen.findByRole("listbox")).not.toHaveTextContent("/side");
    await user.paste("side why?");
    await user.keyboard("{Enter}");
    await act(flush);
    expect(sent("sendToSession")).toMatchObject([
      ["c", { text: "/side why?" }, "auto", expect.any(String)],
    ]);
  });
});

describe("a chat", () => {
  const two = () =>
    drawSide(
      [
        A,
        chatRow("c1", "a", { createdAt: 1 }),
        chatRow("c2", "a", { createdAt: 2, title: "x".repeat(80) }),
      ],
      [session("a"), chat("c1"), chat("c2")],
    );

  it("shows the newest first, and any other from the menu", async () => {
    const { user } = await two();
    await user.click(tab());
    await openAll();
    expect(pane()).toHaveTextContent("Answer of c2");
    await user.click(inPane().getByRole("button", { name: /^Side chat: x/ }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitemradio")
        .map((one) => one.textContent),
    ).toEqual([
      `${"x".repeat(80)}Answered`,
      "Chat c1Answered",
      "New side chat",
    ]);
    await user.click(within(menu).getByRole("menuitemradio", { name: /c1/ }));
    await openAll();
    expect(pane()).toHaveTextContent("Answer of c1");
    expect(useAgentStore.getState().sideId).toBe("c1");
  });

  it("is discarded in its own words, with the focus on the menu, then in the new box", async () => {
    const { user } = await two();
    await openPane("c2");
    for (const id of ["c2", "c1"]) {
      fake.answers.sessionHasWork = false;
      await press(user, "Discard side chat");
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent("Discard this side chat?");
      expect(dialog).toHaveTextContent(
        "Deletes its questions and answers. The session stays as it is.",
      );
      const count = callsOf("discardSession").length;
      const opener = inPane().getByRole("button", {
        name: "Discard side chat",
        hidden: true,
      });
      let focused: Element | null = null;
      const stop = useAgentStore.subscribe(({ busy }) => {
        if (busy[id] === "discard") focused ??= document.activeElement;
      });
      await user.click(within(dialog).getByRole("button", { name: "Discard" }));
      await vi.waitFor(() =>
        expect(callsOf("discardSession")).toHaveLength(count + 1),
      );
      stop();
      expect(focused).toBe(opener);
      await act(async () => {
        emit({ kind: "removed", id });
        await callsOf("discardSession").at(-1)?.resolve(null);
        await flush();
      });
      await openAll();
      if (id === "c2")
        expect(
          inPane().getByRole("button", { name: "Side chat: Chat c1" }),
        ).toHaveFocus();
      else expect(newBox()).toHaveFocus();
    }
  });

  it("can't be discarded while it works", async () => {
    await drawSide(
      [A, chatRow("c", "a", { phase: "running" })],
      [session("a"), chat("c", { phase: "running", turns: [running("t1")] })],
    );
    await openPane("c");
    expect(endHold(useAgentStore.getState(), "c")).toBe("working");
    expect(
      inPane().getByRole("button", { name: "Discard side chat" }),
    ).toHaveAccessibleDescription("The agent is still working.");
  });

  it("gives way when the picked one is gone and can't be opened", async () => {
    await drawSide([A], [session("a")]);
    await openPane("gone");
    await act(async () => {
      await channelOf("gone").fail(new Error("no such session"));
      await flush();
    });
    expect(newBox()).toBeInTheDocument();
  });

  it("adds an answer to the session's box once, and says why it can't", async () => {
    const { user } = await drawSide(
      [A, chatRow("c", "a")],
      [
        session("a"),
        chat("c", {
          turns: [
            turn("t1", {
              prompt: {
                text: "Why twice?\nAnd where?",
                attachments: [],
                comments: [],
                context: [],
              },
              items: [said("One moment."), said("The wrapper does it.")],
            }),
            turn("t2", { items: [] }),
          ],
        }),
      ],
    );
    await openPane("c");
    const [first, second] = inPane().getAllByRole("button", {
      name: "Add to chat",
    });
    expect(second).toHaveAccessibleDescription(
      "This turn has no answer to add.",
    );
    expect(
      inPane().queryByRole("button", { name: "Edit from here" }),
    ).toBeNull();
    expect(inPane().queryByRole("button", { name: "Fork" })).toBeNull();
    await user.click(first);
    expect(draftOf("a").context).toEqual([
      {
        type: "quote",
        title: "Side chat: Why twice?",
        body: "The wrapper does it.",
      },
    ]);
    expect(first).toHaveFocus();
    expect(first).toHaveAccessibleDescription(
      "This is in the session's message box already.",
    );
    await user.click(first);
    expect(draftOf("a").context).toHaveLength(1);
    await press(user, "Remove Side chat: Why twice?");
    expect(first).toHaveAccessibleDescription("");
  });

  it("quotes nothing of a question that is held back in the title of its answer", async () => {
    const { user } = await drawSide(
      [A, chatRow("c", "a")],
      [
        session("a"),
        chat("c", {
          turns: [
            turn("t1", {
              prompt: {
                text: "A pineapple?",
                attachments: [],
                comments: [],
                context: [],
              },
              withheld: "flagged",
              items: [said("Half an answer.")],
            }),
          ],
        }),
      ],
    );
    await openPane("c");
    const [add] = inPane().getAllByRole("button", { name: "Add to chat" });
    await user.click(add);
    expect(draftOf("a").context).toEqual([
      { type: "quote", title: "Side chat", body: "Half an answer." },
    ]);
    expect(add).toHaveAccessibleDescription(
      "This is in the session's message box already.",
    );
  });

  it("is named first by its own voice", async () => {
    await drawSide(
      [A, chatRow("c", "a", { phase: "running" })],
      [session("a"), chat("c", { phase: "running", turns: [running("t1")] })],
    );
    await openPane("c");
    await act(async () => {
      channelOf("c").emit({
        kind: "requestOpened",
        request: question("q1"),
        seq: 11,
      } as never);
      await flush();
    });
    expect(
      within(pane())
        .getAllByRole("status")
        .map((one) => one.textContent)
        .join(""),
    ).toContain("Side chat: Which date format");
  });

  it("belongs to nothing the chat could show in the session's own tabs", async () => {
    await drawSide(
      [A, chatRow("c", "a")],
      [
        session("a"),
        chat("c", {
          turns: [
            turn("t1", {
              items: [
                {
                  type: "tool",
                  id: "e",
                  tool: "edit",
                  title: "a.ts",
                  target: "src/a.ts",
                  status: "done",
                  stoppable: false,
                  files: [{ path: "src/a.ts", kind: "modified" }],
                } as never,
              ],
            }),
          ],
        }),
      ],
    );
    await openPane("c");
    expect(inPane().queryByRole("button", { name: /diff/i })).toBeNull();
  });

  it("starts none of its own once its session is gone", async () => {
    const { user } = await drawSide(
      [chatRow("orphan", "gone")],
      [chat("orphan")],
    );
    expect(isLive("agent-side-chat")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Show panel" }));
    expect(screen.getByRole("tab", { name: "Changes" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /^Side chat/ })).toBeNull();
    // The tab that shows counts, not the one that was picked elsewhere.
    await act(async () => {
      emit({ kind: "upserted", summary: A });
      shelve(session("a"));
      useAgentStore.getState().setActive("a");
      await flush();
    });
    await openAll();
    await user.click(tab());
    await act(async () => {
      useAgentStore.getState().setActive("orphan");
      await flush();
    });
    expect(screen.getByText("Changes of the session")).toBeVisible();
    await run("agent-toggle-view");
    expect(screen.queryByText("Changes of the session")).toBeNull();
    await user.type(mainBox(), "/side why?{Enter}");
    await act(flush);
    expect(sent("sendToSession")).toHaveLength(1);
  });
});

describe("the dot in a narrow strip", () => {
  const box = (left: number, right: number) => ({ left, right }) as DOMRect;
  async function drawNarrow() {
    size.width = 600;
    await drawSide([A, chatRow("c", "a")], [session("a"), chat("c")]);
    const by = vi.fn();
    const strip = tab().closest<HTMLElement>(".overflow-x-auto");
    if (!strip) throw new Error("no strip");
    strip.scrollBy = by;
    strip.getBoundingClientRect = () => box(0, 600);
    tab().getBoundingClientRect = () => box(629, 720);
    return by;
  }
  const answered = () => reports(chatRow("c", "a", { unread: true }));

  it("scrolls its tab into view once", async () => {
    const by = await drawNarrow();
    expect(by).not.toHaveBeenCalled();
    await answered();
    expect(by.mock.calls).toEqual([[{ left: 130, behavior: "smooth" }]]);
    await reports(chatRow("c", "a", { questions: 1 }));
    expect(by).toHaveBeenCalledTimes(1);
  });

  it("doesn't slide with reduced motion", async () => {
    const by = await drawNarrow();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: query.includes("reduced-motion") }) as never,
    );
    await answered();
    expect(by).toHaveBeenCalledWith({ left: 130, behavior: "instant" });
  });

  it("leaves the strip alone while another tab has the focus", async () => {
    const by = await drawNarrow();
    act(() => screen.getByRole("tab", { name: /^Changes/ }).focus());
    await answered();
    expect(by).not.toHaveBeenCalled();
  });
});

describe("beside a session that is kept", () => {
  const HOLD = "This session is kept. Resume it to ask here.";
  const KEPT = { ...A, kept: true };
  const keptA = session("a", { record: { kept: true } });

  it("sends no message, and continues nothing", async () => {
    const { user } = await drawSide(
      [KEPT, chatRow("c", "a")],
      [keptA, chat("c", { turns: [turn("t1", { outcome: "interrupted" })] })],
    );
    await openPane("c");
    await user.type(chatBox(), "More?");
    for (const name of ["Send", "Continue"]) {
      const button = inPane().getByRole("button", { name });
      expect(button, name).toHaveAccessibleDescription(HOLD);
      await user.click(button);
    }
    await user.type(chatBox(), "{Enter}");
    expect(pane()).toHaveTextContent(HOLD);
    expect(sent("sendToSession")).toEqual([]);
    expect(sent("continueSession")).toEqual([]);
  });

  const asked = (change: Parameters<typeof chat>[1]) =>
    chat("c", {
      requests: [{ ...question(), turnId: "t1", blocking: false }],
      ...change,
    });

  /** A card takes a press only once it stood still for a moment. */
  const settle = () =>
    act(() => new Promise<void>((done) => setTimeout(done, 450)));

  it("takes no answer to a card whose turn is over", async () => {
    const { user } = await drawSide(
      [KEPT, chatRow("c", "a", { questions: 1 })],
      [keptA, asked({ turns: [turn("t1")] })],
    );
    await openPane("c");
    await settle();
    await user.click(inPane().getAllByRole("radio")[0]);
    expect(pane()).toHaveTextContent(`This turn is over. ${HOLD}`);
    for (const name of [/^Send answer/, "Skip"]) {
      const button = inPane().getByRole("button", { name });
      expect(button).toHaveAccessibleDescription(HOLD);
      await user.click(button);
    }
    act(() => inPane().getAllByRole("radio")[0].focus());
    await settle();
    await user.keyboard("{Enter}");
    await act(flush);
    expect(sent("replyToRequest")).toEqual([]);
  });

  it("answers a card while its turn runs, which starts none", async () => {
    const { user } = await drawSide(
      [KEPT, chatRow("c", "a", { phase: "running", questions: 1 })],
      [keptA, asked({ phase: "running", turns: [running("t1")] })],
    );
    await openPane("c");
    await settle();
    const skip = inPane().getByRole("button", { name: "Skip" });
    expect(skip).toHaveAccessibleDescription("");
    await user.click(skip);
    expect(sent("replyToRequest")).toEqual([["c", "ask-2", { type: "skip" }]]);
  });

  it("lets nothing out of the queue or from above the box", async () => {
    await drawSide(
      [KEPT, chatRow("c", "a", { queued: 1, paused: "stopped" })],
      [keptA, chat("c", { queue: [queued("q1")], paused: "stopped" })],
    );
    setDraft("c", { text: "" });
    act(() =>
      useAgentStore.setState((s) => ({
        drafts: {
          ...s.drafts,
          c: {
            id: "d",
            text: "",
            attachments: [],
            comments: [],
            context: [],
            unsent: [
              {
                id: "u",
                draftId: "d2",
                why: "failed",
                text: "Lost one",
                attachments: [],
                comments: [],
                context: [],
              },
            ],
          },
        },
      })),
    );
    await openPane("c");
    for (const name of [
      "Resume queue",
      "Send now: Message q1",
      "Send again: Lost one",
    ])
      expect(
        inPane().getByRole("button", { name }),
        name,
      ).toHaveAccessibleDescription(HOLD);
  });

  it.each<[string, Partial<typeof A>, string]>([
    [
      "in another window",
      { heldElsewhere: true },
      "This session is open in another window.",
    ],
    [
      "with half a folder",
      { removingSince: 5, removingBy: "discard" },
      "Discard stopped half way.",
    ],
  ])("holds too %s", async (_, change, why) => {
    await drawSide(
      [{ ...A, ...change }, chatRow("c", "a")],
      [session("a"), chat("c")],
    );
    await openPane("c");
    setDraft("c", { text: "More?" });
    expect(
      inPane().getByRole("button", { name: "Send" }),
    ).toHaveAccessibleDescription(expect.stringContaining(why));
    expect(isLive("agent-side-chat")).toBe(false);
  });
});

describe("two conversations on screen", () => {
  const asks = (id: string) => ({
    phase: "waiting" as const,
    turns: [running("t1")],
    requests: [approval({ id: `ask-${id}` })],
  });

  it("leaves the session's own actions to its half", async () => {
    await drawSide(
      [A, chatRow("c", "a", { phase: "waiting", approvals: 1 })],
      [session("a"), chat("c", asks("c"))],
    );
    await openPane("c");
    expect(inPane().getByRole("button", { name: "Stop" })).toBeEnabled();
    for (const id of [
      "agent-stop-session",
      "agent-continue-session",
      "agent-jump-latest",
    ] as const)
      expect(isLive(id), id).toBe(false);
    // The only card on screen takes them, whoever asks.
    for (const id of [
      "agent-allow-once",
      "agent-allow-session",
      "agent-decline-request",
    ] as const)
      expect(isLive(id), id).toBe(true);
    await run("agent-decline-request");
    expect(callsOf("replyToRequest").map(({ args }) => args[0])).toEqual(["c"]);
  });

  it("answers the card with the focus, of either half, and none without", async () => {
    await drawSide(
      [
        summary("a", { phase: "waiting", approvals: 1 }),
        chatRow("c", "a", { phase: "waiting", approvals: 1 }),
      ],
      [session("a", asks("a")), chat("c", asks("c"))],
    );
    await openPane("c");
    const replied = () => callsOf("replyToRequest").map(({ args }) => args[0]);
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await run("agent-allow-once");
    expect(replied()).toEqual([]);
    const cards = [
      ...document.querySelectorAll<HTMLElement>("[data-agent-request-card]"),
    ];
    const own = cards.find((one) => !pane().contains(one));
    const beside = cards.find((one) => pane().contains(one));
    act(() => beside?.focus());
    await run("agent-decline-request");
    expect(replied()).toEqual(["c"]);
    // The second half of a double press.
    act(() => own?.focus());
    await run("agent-decline-request");
    expect(replied()).toEqual(["c"]);
    expect(own).toHaveTextContent(TOO_SOON);
    const later = Date.now() + SETTLE_MS;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await run("agent-decline-request");
    expect(replied()).toEqual(["c", "a"]);
  });

  it("lands a card's focus in the box of its own half", async () => {
    await drawSide(
      [A, chatRow("c", "a", { phase: "waiting" })],
      [session("a"), chat("c", asks("c"))],
    );
    await openPane("c");
    const card = pane().querySelector<HTMLElement>("[data-agent-request-card]");
    act(() => card?.focus());
    await act(async () => {
      channelOf("c").emit({
        kind: "requestClosed",
        id: "ask-c",
        requestId: "ask-c",
        seq: 11,
      } as never);
      await flush();
    });
    expect(chatBox()).toHaveFocus();
  });

  it("goes with the message box's shortcut to the half the user is in, then to the other", async () => {
    await drawSide([A, chatRow("c", "a")], [session("a"), chat("c")]);
    await openPane("c");
    act(() => pane().querySelector<HTMLElement>("[data-turn]")?.focus());
    await run("agent-focus-composer");
    expect(chatBox()).toHaveFocus();
    await run("agent-focus-composer");
    expect(mainBox()).toHaveFocus();
  });

  it("gives dropped files to the half they fall on", async () => {
    await drawSide([A, chatRow("c", "a")], [session("a"), chat("c")]);
    await openPane("c");
    const over = { node: pane() as Element };
    document.elementFromPoint = () => over.node;
    const drop = (path: string) =>
      act(async () => {
        claimFileDrop({ x: 1, y: 1 })?.([path]);
        await flush();
      });
    await drop("C:/one.txt");
    over.node = document.body;
    await drop("C:/two.txt");
    const at = (key: string) => useAgentStore.getState().drafts[key]?.id;
    expect(sent("addAttachment")).toHaveLength(2);
    const [[side], [main]] = sent("addAttachment");
    await act(async () => {
      for (const call of callsOf("addAttachment"))
        await call.resolve({
          id: String(call.args[1]),
          name: String(call.args[1]),
          mime: "text/plain",
          bytes: 1,
        });
      await flush();
    });
    expect([at("c"), at("a")]).toEqual([side, main]);
  });

  it("opens the tab for a notification of a side chat", async () => {
    await drawSide(
      [summary("b"), A, chatRow("c", "a")],
      [session("b"), session("a"), chat("c")],
    );
    await act(async () => {
      useAgentStore.getState().setActive("c");
      await flush();
    });
    await openAll();
    expect(useAgentStore.getState().activeId).toBe("a");
    expect(pane()).toHaveTextContent("Answer of c");
    expect(useSideChats.getState().wanted).toBeNull();
  });
});

it("shows the tab beside a session without a folder too", async () => {
  await drawSide(
    [summary("p", { access: "plan", workspace: NO_WORKSPACE })],
    [session("p", { record: { access: "plan", workspace: NO_WORKSPACE } })],
  );
  expect(isPaneShown()).toBe(false);
  await run("agent-side-chat");
  expect(newBox()).toHaveFocus();
  expect(useSideChats.getState().picked.p).toBe(NEW_SIDE_CHAT);
  expect(toast.error).not.toHaveBeenCalled();
});
