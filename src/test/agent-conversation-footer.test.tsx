import { act, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SessionSummary,
  Snapshot,
  Trigger,
  Turn,
} from "@/features/agent/contract";
import { Timeline } from "@/features/agent/conversation/Timeline";
import { useAgentStore } from "@/features/agent/store";
import { gitStatus } from "@/lib/git/api";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import {
  Box,
  drawPart,
  put,
  resetScreen,
  send,
} from "./fixtures/agent/session-harness";
import {
  prompt,
  readOnly,
  run,
  running,
  turn,
} from "./fixtures/agent/session-turns";
import { snapshot } from "./fixtures/agent/sessions";
import { type Call, callsOf, settle } from "./fixtures/agent/store-harness";
import { NO_WORKSPACE, NOW } from "./fixtures/agent/summaries";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/terminal/session-shells", () => ({}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  resetScreen();
});
afterEach(() => {
  // An open question holds the next press.
  act(() => useConfirm.getState().answer(false));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const TURNS = [
  turn("t1", [], { prompt: prompt("First ask") }),
  turn("gone", [], { hidden: true }),
  turn("t2", [], { prompt: prompt("Second ask") }),
  turn("t3", [], { prompt: prompt("Third ask") }),
];
const CHECKOUT = {
  record: {
    ...snapshot("s").record,
    workspace: {
      mode: "checkout" as const,
      path: "C:/r",
      branch: "",
      base: "b",
    },
  },
};

function draw(
  state: Partial<Snapshot> = {},
  about: Partial<SessionSummary> = {},
) {
  put("s", { turns: TURNS, ...state }, about);
  return drawPart(
    <div data-agent-screen="">
      <Timeline sessionId="s" onViewDiff={vi.fn()} onOpenSubagents={vi.fn()} />
      <Box />
    </div>,
  );
}
const block = (name: string) => within(screen.getByRole("group", { name }));
const goBack = (name: string) =>
  block(name).getByRole("button", { name: "Edit from here" });
const prompted = () => screen.findByRole("dialog");
const confirmBack = async (user: ReturnType<typeof draw>["user"]) =>
  user.click(within(await prompted()).getByRole("button", { name: "Go back" }));
const answer = (call: Call, value?: unknown) => act(() => call.resolve(value));
const draftText = () => useAgentStore.getState().drafts.s?.text ?? "";
const box = () => screen.getByRole("textbox", { name: "Message" });

describe("the footer", () => {
  const footer = (change: Partial<Turn>) => {
    const { unmount } = draw({ turns: [turn("t1", [], change)] });
    const text = goBack("Ask t1").closest("div")?.firstElementChild;
    const words = text?.textContent;
    unmount();
    return words;
  };

  it("says what the turn came to, how long it took and what it cost", () => {
    const startedAt = NOW - 252_000;
    expect(
      footer({
        startedAt,
        endedAt: NOW,
        checkpoint: { type: "commit", hash: "b", files: 3 },
      }),
    ).toBe("Committed 3 files · 4m 12s");
    expect(footer({ startedAt: undefined, costUsd: 0.25 })).toBe(
      "Done · $0.250",
    );
  });

  it("says why a turn failed or wasn't saved", () => {
    draw({
      turns: [
        turn("t1", [], {
          outcome: "failed",
          error: "Codex exited",
          checkpoint: {
            type: "none",
            reason: "refused",
            detail: "The folder is on branch fix/other.",
          },
        }),
      ],
    });
    screen.getByText("Codex exited");
    screen.getByText("The folder is on branch fix/other.");
  });

  it("waits for the turn to end", () => {
    draw({ turns: [running("t1")], phase: "running" });
    expect(screen.queryByRole("button", { name: "Edit from here" })).toBeNull();
  });
});

describe("edit from here", () => {
  it("asks first, with what leaves, and offers the files back", async () => {
    const { user } = draw();
    await user.click(goBack("First ask"));
    const dialog = within(await prompted());
    dialog.getByText("Go back to before this message?");
    dialog.getByText(/This message and the 2 after it leave the conversation/);
    const files = dialog.getByRole("checkbox", {
      name: "Also put the files back as they were then",
    });
    expect(files).not.toBeChecked();
    await user.click(files);
    await user.click(dialog.getByRole("button", { name: "Go back" }));
    expect(callsOf("rewindSession").map(({ args }) => args)).toEqual([
      ["s", null, true],
    ]);
  });

  it("asks only once another prompt has closed", async () => {
    const { user } = draw();
    const back = goBack("First ask");
    act(() => {
      void useConfirm
        .getState()
        .ask({ title: "Other?", body: "", confirmLabel: "Delete" });
    });
    await prompted();
    act(() => back.click());
    await act(settle);
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Other?");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText("Go back to before this message?");
  });

  /** Presses `times` times under another prompt, which then closes. */
  async function pressUnder(times: number, meanwhile?: () => void) {
    const { user } = draw();
    const back = goBack("First ask");
    act(() => {
      void useConfirm
        .getState()
        .ask({ title: "Other?", body: "", confirmLabel: "Delete" });
    });
    await prompted();
    for (let i = 0; i < times; i++) act(() => back.click());
    act(() => meanwhile?.());
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    return user;
  }
  const noPrompt = async () => {
    // Longer than a prompt that is closing counts for.
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    expect(screen.queryByRole("dialog")).toBeNull();
  };

  it("asks once for two presses, and again for a later one", async () => {
    const user = await pressUnder(2);
    await screen.findByText("Go back to before this message?");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await noPrompt();
    await user.click(goBack("First ask"));
    await screen.findByText("Go back to before this message?");
  });

  it("asks nothing once another session is shown", async () => {
    await pressUnder(1, () => useAgentStore.setState({ activeId: "b" }));
    await noPrompt();
  });

  it("goes back to the last turn that shows before it", async () => {
    const { user } = draw();
    await user.click(goBack("Second ask"));
    within(await prompted()).getByText(/This message and the one after it/);
    await confirmBack(user);
    expect(callsOf("rewindSession")[0].args).toEqual(["s", "t1", false]);
  });

  it("does nothing when the answer is no", async () => {
    const { user } = draw();
    await user.click(goBack("Third ask"));
    const dialog = within(await prompted());
    dialog.getByText(/^This message and its answer leave/);
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(callsOf("rewindSession")).toEqual([]);
  });

  it.each([
    ["checkout", CHECKOUT, /this session works in your own checkout\.$/],
    ["read-only", { record: readOnly("s").record }, /only reads\.$/],
  ])("leaves the files of a %s session alone", async (_, state, note) => {
    const { user } = draw(state);
    await user.click(goBack("Third ask"));
    const dialog = within(await prompted());
    dialog.getByText(note);
    expect(dialog.queryByRole("checkbox")).toBeNull();
  });

  it("puts the message into an empty box, and focus with it", async () => {
    const { user } = draw();
    await user.click(goBack("Second ask"));
    await confirmBack(user);
    expect(draftText()).toBe("");
    await answer(callsOf("rewindSession")[0]);
    expect(draftText()).toBe("Second ask");
    await waitFor(() => expect(document.activeElement).toBe(box()));
  });

  it("puts a goal's own words back with its command", async () => {
    const context = [
      { type: "goal" as const, title: "Goal", body: "Go green" },
    ];
    const { user } = draw({
      turns: [turn("t1", [], { prompt: { ...prompt("Go green"), context } })],
    });
    await user.click(goBack("Go green"));
    await confirmBack(user);
    await answer(callsOf("rewindSession")[0]);
    expect(draftText()).toBe("/goal Go green");
  });

  it("leaves a draft in the box, and says where the message is", async () => {
    const said = vi.spyOn(toast, "info");
    const { user } = draw();
    act(() => useAgentStore.getState().setDraft("s", { text: "Mine" }));
    await user.click(goBack("Second ask"));
    await confirmBack(user);
    await answer(callsOf("rewindSession")[0]);
    expect(draftText()).toBe("Mine");
    expect(said).toHaveBeenCalledWith(
      "Your draft is still in the box. Press Up to bring the earlier message back.",
    );
  });

  it("touches nothing of a session that isn't shown any more", async () => {
    const { user } = draw();
    await user.click(goBack("Second ask"));
    await confirmBack(user);
    put("other");
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();
    await answer(callsOf("rewindSession")[0]);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(draftText()).toBe("");
    expect(document.activeElement).toBe(button);
    button.remove();
  });

  it("leaves the box alone when going back failed", async () => {
    vi.spyOn(toast, "error").mockReturnValue(1);
    const { user } = draw();
    await user.click(goBack("Second ask"));
    await confirmBack(user);
    await act(() => callsOf("rewindSession")[0].reject());
    expect(draftText()).toBe("");
  });

  it.each<[string, Partial<Snapshot>, Partial<SessionSummary>, string]>([
    ["running", { phase: "running" }, {}, "The agent is still working."],
    [
      "in the background",
      { turns: [turn("t3", [run("dev", { status: "running" })])] },
      {},
      "Something the agent started is still running. Stop it first.",
    ],
    ["kept", {}, { kept: true }, "This session is kept. Resume it to go back."],
    [
      "held elsewhere",
      { heldElsewhere: true },
      {},
      "This session is open in another window.",
    ],
  ])("waits while the session is %s", async (_, state, about, reason) => {
    const { user } = draw(state, about);
    const [first] = screen.getAllByRole("button", { name: "Edit from here" });
    expect(first).toHaveAccessibleDescription(reason);
    await user.click(first);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("waits for no side chat that reads the folder", () => {
    put(
      "side",
      {},
      {
        workspace: NO_WORKSPACE,
        links: [{ type: "sideOf", sessionId: "s" }],
      },
      { active: false },
    );
    draw();
    expect(goBack("Third ask")).not.toHaveAttribute("aria-disabled");
  });
});

describe("what the prompt says", () => {
  const body = async (state: Partial<Snapshot>, name: string) => {
    const { user } = draw(state);
    await user.click(goBack(name));
    const text = (await prompted()).textContent ?? "";
    return text;
  };

  it("stays in the folder, and is replaced with the files", async () => {
    const text = await body({}, "Third ask");
    expect(text).toContain("Later changes and commits in its folder stay");
    expect(text).toContain("also replaces what you changed there yourself");
  });

  it("doesn't come back of a message", async () => {
    const sent = prompt("With files", {
      attachments: [{ id: "a", name: "a.png", mime: "image/png", bytes: 1 }],
      context: [{ type: "issue", title: "T", body: "B" }],
    });
    const text = await body(
      { turns: [turn("t1", [], { prompt: sent })] },
      "With files",
    );
    expect(text).toContain(
      "What went along with it (files, context) doesn't come back.",
    );
  });

  it("leaves with a turn nobody sent", async () => {
    const text = await body(
      {
        turns: [turn("t1", [], { trigger: "agent", prompt: prompt("<note>") })],
      },
      "Started by the agent",
    );
    expect(text).toContain("What the agent did here leaves");
  });
});

describe("after the prompt", () => {
  it.each<Trigger>(["agent", "continue", "goal", "schedule", "asked"])(
    "gives back no words the user didn't write (%s)",
    async (trigger) => {
      const { user } = draw({
        turns: [
          turn("t1", [], { prompt: prompt("First") }),
          turn("t2", [], { trigger, prompt: prompt("<task-notification>") }),
        ],
      });
      // A turn nobody wrote anything for goes by what started it.
      const name =
        { agent: "Started by the agent", goal: "Working on the goal" }[
          trigger as string
        ] ?? "<task-notification>";
      await user.click(goBack(name));
      await confirmBack(user);
      await answer(callsOf("rewindSession")[0]);
      expect(draftText()).toBe("");
    },
  );

  it.each<[string, Partial<Snapshot>, string]>([
    [
      "a turn that started",
      { turns: [...TURNS, turn("t4")] },
      "The conversation went on while you decided, so nothing was changed.",
    ],
    ["a turn that runs", { phase: "running" }, "The agent is still working."],
  ])("changes nothing over %s meanwhile", async (_, now, why) => {
    const said = vi.spyOn(toast, "info");
    const { user } = draw();
    await user.click(goBack("Second ask"));
    await prompted();
    act(() => put("s", { turns: TURNS, ...now }));
    await confirmBack(user);
    expect(callsOf("rewindSession")).toEqual([]);
    expect(said).toHaveBeenCalledWith(why);
  });
});

describe("fork", () => {
  const pick = async (user: ReturnType<typeof draw>["user"], name: string) => {
    await user.click(block("Second ask").getByRole("button", { name: "Fork" }));
    await user.click(await screen.findByRole("menuitem", { name }));
  };

  const offered = async (
    user: ReturnType<typeof draw>["user"],
    name: string,
  ) => {
    await user.click(block(name).getByRole("button", { name: "Fork" }));
    return screen.findByRole("menuitem", { name: /new worktree/ });
  };

  const commit = (hash: string) =>
    ({ checkpoint: { type: "commit", hash } }) as const;

  it("into a worktree starts with the files of its turn", async () => {
    const [first, hidden, second, third] = TURNS;
    const turns = [
      { ...first, ...commit("one") },
      { ...hidden, ...commit("gone") },
      { ...second, ...commit("two") },
      { ...third, ...commit("three") },
    ];
    const { user } = draw({ turns });
    const item = await offered(user, "Second ask");
    expect(item).toHaveAccessibleDescription(
      "Starts with the files as they were after this turn.",
    );
    await user.click(item);
    expect(callsOf("forkSession")[0].args).toMatchObject([
      { workspace: { mode: "worktree", from: "two" } },
    ]);
  });

  it.each([
    ["noChanges", "This turn changed no files."],
    ["refused", "This turn's changes couldn't be committed."],
  ] as const)(
    "names the turn whose files it starts with instead (%s)",
    async (reason, why) => {
      const [first, hidden, second, third] = TURNS;
      const turns = [
        { ...first, ...commit("one") },
        { ...hidden, ...commit("gone") },
        { ...second, checkpoint: { type: "none", reason } } as const,
        { ...third, ...commit("three") },
      ];
      const { user } = draw({ turns });
      const item = await offered(user, "Second ask");
      expect(item).toHaveAccessibleDescription(
        `${why} Starts with the files as they were after “First ask”.`,
      );
      await user.click(item);
      expect(callsOf("forkSession")[0].args).toMatchObject([
        { workspace: { mode: "worktree", from: "one" } },
      ]);
    },
  );

  it("waits for the commit it would start from", async () => {
    const { user } = draw({ phase: "committing" });
    const item = await offered(user, "Third ask");
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription(
      "This turn's changes are still being committed.",
    );
    await user.click(item);
    expect(callsOf("forkSession")).toEqual([]);
    await send(
      "s",
      { kind: "checkpointed", turnId: "t3", ...commit("three") },
      { kind: "phaseChanged", phase: "idle" },
    );
    await user.click(item);
    expect(callsOf("forkSession")[0].args).toMatchObject([
      { workspace: { mode: "worktree", from: "three" } },
    ]);
  });

  it("into a worktree starts where this session did without a commit", async () => {
    const { user } = draw();
    const item = await offered(user, "Second ask");
    expect(item).toHaveAccessibleDescription(
      "This turn has no commit of its own. Starts with the files as they were when this session began.",
    );
    await user.click(item);
    expect(callsOf("forkSession")[0].args).toEqual([
      {
        id: "s",
        turnId: "t2",
        as: "fork",
        workspace: { mode: "worktree", from: "aaa111" },
      },
    ]);
  });

  it.each([
    ["without a folder", { record: readOnly("s").record }],
    ["in the checkout", CHECKOUT],
  ])(
    "of a session %s starts at the checkout, and says so",
    async (_, state) => {
      vi.mocked(gitStatus).mockResolvedValue({
        branch: { name: "main", oid: "c" },
        entries: [],
      } as never);
      const { user } = draw(state);
      await user.click(
        block("Second ask").getByRole("button", { name: "Fork" }),
      );
      const item = await screen.findByRole("menuitem", {
        name: /new worktree/,
      });
      expect(item).toHaveAccessibleDescription(
        "Starts at your checkout's last commit. Edits that aren't committed stay behind.",
      );
      await user.click(item);
      await waitFor(() => expect(callsOf("forkSession")).toHaveLength(1));
      expect(callsOf("forkSession")[0].args).toMatchObject([
        { workspace: { mode: "worktree", from: "main" } },
      ]);
    },
  );

  it.each([
    ["without a folder", { record: readOnly("s").record }, true],
    ["with a worktree", {}, false],
  ])(
    "into a worktree, of a session %s, in a repository without a commit",
    async (_, state, waits) => {
      vi.mocked(gitStatus).mockResolvedValue({
        branch: { name: "main", oid: null },
        entries: [],
      } as never);
      const { user } = draw(state);
      const item = await offered(user, "Second ask");
      if (waits) {
        await waitFor(() =>
          expect(item).toHaveAccessibleDescription(
            "Make a first commit before an agent works in its own worktree.",
          ),
        );
        expect(item).toHaveAttribute("aria-disabled", "true");
        await user.click(item);
        expect(callsOf("forkSession")).toEqual([]);
      } else {
        await waitFor(() => expect(gitStatus).toHaveBeenCalled());
        await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
        expect(item).not.toHaveAttribute("aria-disabled", "true");
      }
    },
  );

  it("leaves going back off in a folder that is only partly there", () => {
    draw({}, { removingSince: 1, removingBy: "resume" });
    expect(goBack("Second ask")).toHaveAttribute("aria-disabled", "true");
    expect(goBack("Second ask")).toHaveAccessibleDescription(
      "Resume stopped half way. Choose Resume again to finish.",
    );
  });

  it("into a worktree counts as the user's move at the press", async () => {
    const answers: ((status: unknown) => void)[] = [];
    vi.mocked(gitStatus).mockImplementation(
      () => new Promise((resolve) => answers.push(resolve as never)),
    );
    const { user } = draw(CHECKOUT);
    const item = await offered(user, "Second ask");
    const before = useUiStore.getState().interactionEpoch;
    await user.click(item);
    const pressed = useUiStore.getState().interactionEpoch;
    expect(pressed).toBeGreaterThan(before);
    act(() => useAgentStore.getState().setActive("elsewhere"));
    await act(async () => {
      for (const one of answers)
        one({ branch: { name: "main", oid: "c" }, entries: [] });
    });
    await waitFor(() => expect(callsOf("forkSession")).toHaveLength(1));
    await answer(callsOf("forkSession")[0], "late");
    expect(useAgentStore.getState().activeId).toBe("elsewhere");
    expect(useUiStore.getState().interactionEpoch).toBe(pressed);
  });

  it("without editing reads in the same folder", async () => {
    const { user } = draw();
    await pick(user, "Fork without editing");
    expect(callsOf("forkSession")[0].args).toEqual([
      {
        id: "s",
        turnId: "t2",
        as: "fork",
        access: "plan",
        workspace: { mode: "share" },
      },
    ]);
  });

  it("shows the copy only while its source is still shown", async () => {
    const { user } = draw();
    await pick(user, "Fork without editing");
    await answer(callsOf("forkSession")[0], "copy");
    expect(useAgentStore.getState().activeId).toBe("copy");
    act(() => put("s", { turns: TURNS }));
    await pick(user, "Fork without editing");
    act(() => useAgentStore.getState().setActive("elsewhere"));
    await answer(callsOf("forkSession")[1], "late");
    expect(useAgentStore.getState().activeId).toBe("elsewhere");
  });
});
