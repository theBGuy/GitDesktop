import "./fixtures/agent/composer-mocks";
import { act, fireEvent, screen } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { openNewSession } from "@/features/agent/store/entry";
import {
  forgeIssueList,
  forgeIssueView,
  forgePrList,
  forgePrView,
  gitListTracked,
  readAgentCommands,
} from "@/lib/git/api";
import { SERVERS } from "./fixtures/agent/composer-client";
import {
  answer,
  box,
  button,
  draftOf,
  drawComposer,
  flush,
  NEW,
  notice,
  press,
  refuse,
  resetComposer,
  sent,
  setDraft,
  show,
  showNew,
  unsent,
  writes,
} from "./fixtures/agent/composer-harness";
import {
  approval,
  ISSUE,
  planSession,
  queued,
  running,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import { REPO } from "./fixtures/agent/summaries";
import { unmockedCommands } from "./setup";

const reference = (number: number, title: string) => ({
  number,
  title,
  state: "OPEN",
  updatedAt: "2026-03-08T10:00:00Z",
});
const details = (title: string, body: string, comments: object[] = []) =>
  ({ title, body, comments }) as never;
const LOGIN = details("Login retries twice", "It asks again.", [
  { author: "kim", body: "Only on Firefox." },
]);

beforeEach(async () => {
  await resetComposer();
  vi.mocked(forgeIssueList)
    .mockClear()
    .mockImplementation((async (_: string, state: string) =>
      state === "open"
        ? [reference(12, "Login retries twice"), reference(31, "Export as CSV")]
        : []) as never);
  vi.mocked(forgeIssueView).mockClear().mockResolvedValue(LOGIN);
  vi.mocked(readAgentCommands).mockResolvedValue([
    {
      name: "notes",
      description: "Write the release notes",
      prompt: "",
      kind: "skill",
      scope: "project",
    },
  ] as never);
});
afterAll(() => expect(unmockedCommands).toEqual([]));

const options = () =>
  screen.queryAllByRole("option").map((one) => one.textContent);
const texts = () =>
  sent("sendToSession").map(([, prompt]) => (prompt as { text: string }).text);
const draw = () => drawComposer([session("a")]);

/** A read that answers when told. */
function slowRead() {
  let resolve!: (details: never) => void;
  vi.mocked(forgeIssueView).mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  return () =>
    act(async () => {
      resolve(LOGIN);
      await flush();
    });
}

describe("/side", () => {
  const bring = (kind: "skill" | "command") =>
    vi.mocked(readAgentCommands).mockResolvedValue([
      {
        name: "side",
        description: "Another",
        prompt: "",
        kind,
        scope: "project",
      },
    ] as never);

  it.each(["skill", "command"] as const)(
    "is GitDesktop's own beside a repository's %s of that name",
    async (kind) => {
      bring(kind);
      const { user } = await draw();
      await user.type(box(), "/sid");
      await act(flush);
      expect(options()).toEqual([
        "/side[question]Ask on the side while the session goes on",
      ]);
      await user.type(box(), "e why?");
      expect(button("Ask")).toBeVisible();
    },
  );

  it("gives its name to a command the user wrote", async () => {
    const { user } = await drawComposer([session("a")], {
      settings: {
        customCommands: [
          { id: "1", name: "side", description: "Mine", prompt: "Look aside." },
        ],
      } as never,
    });
    await user.type(box(), "/side ");
    await user.keyboard("{Enter}");
    await act(flush);
    expect(texts()).toEqual(["Look aside."]);
  });

  it("isn't offered where a session starts, nor in a queued message", async () => {
    const { user } = await drawComposer([
      session("a", { queue: [queued("q", "Later")], paused: "stopped" }),
    ]);
    await press(user, "Edit: Later");
    await user.clear(box());
    await user.type(box(), "/sid");
    await act(flush);
    expect(options()).toEqual([]);
    await showNew();
    await user.type(box(), "/sid");
    await act(flush);
    expect(options()).toEqual([]);
  });
});

describe("@ files", () => {
  it("lists the files of the session's folder and writes the path", async () => {
    const { user } = await draw();
    await user.type(box(), "Look at @rep");
    await act(flush);
    expect(gitListTracked).toHaveBeenLastCalledWith("C:/worktrees/a");
    expect(options()).toEqual([
      "weekly.tssrc/reports/",
      "daily.tssrc/reports/",
    ]);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(box()).toHaveValue("Look at @src/reports/daily.ts ");
    expect(writes()).toEqual([]);
  });

  it("lists the repository's before there is a session", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "@READ");
    await act(flush);
    expect(gitListTracked).toHaveBeenLastCalledWith(REPO);
    await user.keyboard("{Tab}");
    expect(box()).toHaveValue("@README.md ");
    expect(draftOf(NEW).context).toEqual([]);
  });

  it("Escape closes the list and nothing else", async () => {
    const { user } = await draw();
    await user.type(box(), "@rep");
    await act(flush);
    await user.keyboard("{Escape}");
    expect(options()).toEqual([]);
    expect(box()).toHaveValue("@rep");
  });

  it("Enter in the list steers nothing during a run", async () => {
    const { user } = await drawComposer([
      session("a", { phase: "running", turns: [running("t1")] }),
    ]);
    await user.type(box(), "@weekly");
    await act(flush);
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("@src/reports/weekly.ts ");
    expect(writes()).toEqual([]);
  });
});

describe("# issues", () => {
  it("brings the issue along, and waits until it is read", async () => {
    const answerRead = slowRead();
    const { user } = await draw();
    await user.type(box(), "Fix #log");
    await act(flush);
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("Fix #12 ");
    expect(button("Send")).toHaveAccessibleDescription(
      "Wait until #12 is read.",
    );
    await user.keyboard("{Enter}");
    expect(writes()).toEqual([]);
    expect(notice()).toBe("Wait until #12 is read.");
    await answerRead();
    expect(forgeIssueView).toHaveBeenCalledWith(REPO, 12, "origin");
    expect(draftOf("a").context).toEqual([
      {
        type: "issue",
        ref: "#12",
        title: "Login retries twice",
        body: "It asks again.\n\nkim: Only on Firefox.",
        lens: "origin",
      },
    ]);
    expect(button("Send")).not.toHaveAttribute("aria-disabled");
  });

  it("does the same for a pick with the mouse", async () => {
    const { user } = await draw();
    await user.type(box(), "Fix #");
    await act(flush);
    await user.click(screen.getByRole("option", { name: /Export as CSV/ }));
    await act(flush);
    expect(forgeIssueView).toHaveBeenCalledWith(REPO, 31, "origin");
    expect(draftOf("a").context).toHaveLength(1);
  });

  type Pick = (user: UserEvent, row: RegExp) => Promise<void>;
  const byKey: Pick = (user) => user.keyboard("{Enter}");
  const byMouse: Pick = (user, name) =>
    user.click(screen.getByRole("option", { name }));
  /** Writes as a browser does, which jsdom can't. The `user` can't type after it. */
  const writeNatively = () => {
    const native = vi
      .spyOn(document, "execCommand")
      .mockImplementation((_, __, text = "") => {
        const field = document.activeElement as HTMLTextAreaElement;
        const { value, selectionStart, selectionEnd } = field;
        const next =
          value.slice(0, selectionStart) + text + value.slice(selectionEnd);
        fireEvent.change(field, { target: { value: next } });
        return true;
      });
    onTestFinished(() => native.mockRestore());
  };

  describe.each<[string, Pick, () => void]>([
    ["by key", byKey, () => undefined],
    ["by mouse", byMouse, () => undefined],
    ["by key, written natively", byKey, writeNatively],
    ["by mouse, written natively", byMouse, writeNatively],
  ])("picked %s", (_, pick, writeAs) => {
    async function drawWith(path: string) {
      writeAs();
      vi.mocked(gitListTracked).mockResolvedValueOnce([{ path }] as never);
      vi.mocked(forgeIssueList).mockImplementation((async (
        _: string,
        state: string,
      ) => (state === "open" ? [reference(42, "Round up")] : [])) as never);
      return draw();
    }

    it.each(["docs/notes#42", "docs/notes #42"])(
      "brings none along for a file named %s",
      async (path) => {
        const { user } = await drawWith(path);
        await user.type(box(), "@notes");
        await act(flush);
        await pick(user, /notes ?#42/);
        await act(flush);
        expect(box()).toHaveValue(`@${path} `);
        expect(forgeIssueList).toHaveBeenCalled();
        expect(forgeIssueView).not.toHaveBeenCalled();
        expect(draftOf("a").context).toEqual([]);
      },
    );

    it("brings an issue along", async () => {
      const { user } = await drawWith("docs/notes #42");
      await user.type(box(), "Fix #round");
      await act(flush);
      await pick(user, /Round up/);
      await act(flush);
      expect(box()).toHaveValue("Fix #42 ");
      expect(forgeIssueView).toHaveBeenCalledTimes(1);
      expect(draftOf("a").context).toMatchObject([{ ref: "#42" }]);
    });
  });

  it("brings none along for a number that is only typed", async () => {
    const { user } = await draw();
    await user.type(box(), "Fix #12 now");
    await act(flush);
    expect(forgeIssueView).not.toHaveBeenCalled();
    expect(draftOf("a").context).toEqual([]);
  });

  it("puts it in the draft it was picked in", async () => {
    const answerRead = slowRead();
    const { user } = await drawComposer([session("a"), session("b")]);
    await user.type(box(), "#12");
    await act(flush);
    await user.keyboard("{Enter}");
    await show(session("b"));
    await answerRead();
    expect(draftOf("a").context).toHaveLength(1);
    expect(draftOf("b")).toBeUndefined();
  });

  it("can be taken off before it is read", async () => {
    const answerRead = slowRead();
    const { user } = await draw();
    await user.type(box(), "#12");
    await act(flush);
    await user.keyboard("{Enter}");
    await press(user, "Remove #12");
    await answerRead();
    expect(draftOf("a").context).toEqual([]);
  });

  it("keeps the number and says so when it can't be read", async () => {
    vi.mocked(forgeIssueView).mockRejectedValue(new Error("no network"));
    const { user } = await draw();
    await user.type(box(), "#12");
    await act(flush);
    await user.keyboard("{Enter}");
    await act(flush);
    expect(box()).toHaveValue("#12 ");
    expect(draftOf("a").context).toEqual([]);
    expect(notice()).toMatch(/^#12 couldn't be read/);
    expect(button("Send")).not.toHaveAttribute("aria-disabled");
  });

  it("isn't there without a host to ask", async () => {
    const { user } = await drawComposer([session("a")], { provider: null });
    await user.type(box(), "#");
    await act(flush);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(forgeIssueList).not.toHaveBeenCalled();
  });

  it("opens from “Start from an issue”", async () => {
    const { user } = await drawComposer();
    setDraft(NEW, { text: "Look into" });
    await press(user, /^Start from an issue/);
    expect(box()).toHaveValue("Look into #");
    expect(options()).toHaveLength(2);
    await user.keyboard("{Enter}");
    await act(flush);
    expect(draftOf(NEW).context).toMatchObject([{ ref: "#12" }]);
    expect(forgePrView).not.toHaveBeenCalled();
  });

  it("brings the picked one along when nine newer numbers begin like its own", async () => {
    vi.mocked(forgeIssueList).mockImplementation((async (
      _: string,
      state: string,
    ) =>
      state === "open"
        ? [1, 10, 11, 12, 13, 14, 15, 16, 17, 18].map((number) =>
            number === 1
              ? {
                  ...reference(1, "Login retries twice"),
                  updatedAt: "2026-01-01T10:00:00Z",
                }
              : reference(number, `Newer ${number}`),
          )
        : []) as never);
    const { user } = await draw();
    await user.type(box(), "Fix #retries");
    await act(flush);
    await user.keyboard("{Enter}");
    await act(flush);
    expect(box()).toHaveValue("Fix #1 ");
    expect(forgeIssueView).toHaveBeenCalledWith(REPO, 1, "origin");
    expect(draftOf("a").context).toMatchObject([{ ref: "#1" }]);
  });

  it("lists the issues however many pull requests are newer", async () => {
    const pulls = Array.from({ length: 8 }, (_, index) => ({
      number: 100 + index,
      title: `Pull ${index}`,
      state: "OPEN",
      isDraft: false,
      createdAt: "2026-03-09T10:00:00Z",
    }));
    vi.mocked(forgePrList).mockImplementation((async (
      _: string,
      state: string,
    ) => (state === "open" ? pulls : [])) as never);
    const { user } = await drawComposer();
    await press(user, /^Start from an issue/);
    expect(options()).toHaveLength(2);
    await user.keyboard("{Escape}");
    await user.clear(box());
    await user.type(box(), "#");
    await act(flush);
    expect(options()).toHaveLength(8);
    vi.mocked(forgePrList).mockResolvedValue([]);
  });

  it("holds “Start from an issue” without a host to ask", async () => {
    await drawComposer([], { provider: null });
    expect(button(/^Start from an issue/)).toHaveAccessibleDescription(
      /no host that you're signed in to/,
    );
  });
});

describe("/ commands", () => {
  it("opens at the start of the box only", async () => {
    const { user } = await draw();
    await user.type(box(), "see /");
    expect(options()).toEqual([]);
    await user.clear(box());
    await user.type(box(), "/");
    await act(flush);
    expect(options().join()).toMatch(/[/]review.*[/]clear.*[/]notes/);
  });

  it("completes with Tab, and sends the command written out", async () => {
    const { user } = await draw();
    await user.type(box(), "/rev");
    await user.keyboard("{Tab}");
    expect(box()).toHaveValue("/review ");
    expect(options()).toEqual([]);
    await user.type(box(), "the cart{Enter}");
    expect(texts()[0]).toMatch(/^Review the changes in this worktree/);
    expect(texts()[0]).toMatch(/the cart$/);
  });

  it("picks with the main mouse button only", async () => {
    const { user } = await draw();
    await user.type(box(), "/rev");
    const [option] = screen.getAllByRole("option");
    for (const button of [1, 2, 3]) {
      fireEvent.mouseDown(option, { button });
      expect(box()).toHaveValue("/rev");
    }
    fireEvent.mouseDown(option);
    expect(box()).toHaveValue("/review ");
  });

  it("names a skill to the agent", async () => {
    const { user } = await draw();
    await user.type(box(), "/not");
    await act(flush);
    await user.keyboard("{Enter}");
    expect(writes()).toEqual([]);
    await user.keyboard("{Enter}");
    expect(texts()).toEqual(['Use the "notes" skill.']);
  });

  it("gives back what was typed, not what was sent", async () => {
    const { user } = await draw();
    await user.type(box(), "/review the cart{Enter}");
    await refuse("sendToSession");
    await press(user, "Send again: /review the cart");
    const [first, second] = texts();
    expect(first).toMatch(/the cart$/);
    expect(second).toBe(first);
    await refuse("sendToSession");
    await press(user, "Edit: /review the cart");
    expect(box()).toHaveValue("/review the cart");
  });

  it.each<[string, () => ReturnType<typeof draw>, string]>([
    ["a session", draw, "sendToSession"],
    ["a new one", () => drawComposer(), "createSession"],
  ])(
    "waits for the list before it sends a command: %s",
    async (_, open, command) => {
      let loaded!: (found: never) => void;
      vi.mocked(readAgentCommands).mockReturnValue(
        new Promise((resolve) => {
          loaded = resolve;
        }),
      );
      const { user } = await open();
      await user.click(box());
      await user.paste("/deploy the cart");
      await user.keyboard("{Enter}");
      expect(writes()).toEqual([]);
      expect(notice()).toBe("Your commands are still loading.");
      await act(async () => {
        loaded([
          {
            name: "deploy",
            description: "",
            prompt: "Deploy $ARGUMENTS now",
            kind: "command",
            scope: "project",
          },
        ] as never);
        await flush();
      });
      expect(notice()).toBe("");
      await user.keyboard("{Enter}");
      expect(JSON.stringify(sent(command))).toContain("Deploy the cart now");
    },
  );

  it.each<[string, () => ReturnType<typeof draw>, string]>([
    ["a session", draw, "sendToSession"],
    ["a new one", () => drawComposer(), "createSession"],
  ])(
    "says that it couldn't read the list, and sends as it stands after that: %s",
    async (_, open, command) => {
      vi.mocked(readAgentCommands).mockRejectedValue(new Error("no folder"));
      const { user } = await open();
      await user.click(box());
      await user.paste("/deploy the cart");
      await act(flush);
      await user.keyboard("{Enter}");
      expect(writes()).toEqual([]);
      expect(notice()).toMatch(/couldn't be read, so “[/]deploy” would go out/);
      // Another text is another question.
      await user.type(box(), "!{Enter}");
      expect(writes()).toEqual([]);
      await user.keyboard("{Enter}");
      expect(JSON.stringify(sent(command))).toContain("/deploy the cart!");
    },
  );

  it("takes a double click for one press", async () => {
    vi.mocked(readAgentCommands).mockRejectedValue(new Error("no folder"));
    const { user } = await draw();
    await user.click(box());
    await user.paste("/deploy the cart");
    await act(flush);
    await user.dblClick(button("Send"));
    expect(notice()).toMatch(/couldn't be read/);
    expect(writes()).toEqual([]);
  });

  it("still knows its own commands when the list can't be read", async () => {
    vi.mocked(readAgentCommands).mockRejectedValue(new Error("no folder"));
    const { user } = await draw();
    await user.click(box());
    await user.paste("/review the cart");
    await act(flush);
    await user.keyboard("{Enter}");
    expect(texts()[0]).toMatch(/^Review the changes/);
  });

  it("empties the box with /clear, picked or typed", async () => {
    const { user } = await draw();
    await user.type(box(), "/cle{Enter}");
    expect(box()).toHaveValue("");
    await user.type(box(), "/clear {Enter}");
    expect(box()).toHaveValue("");
    expect(writes()).toEqual([]);
  });

  it("sends a command nobody knows as it was typed", async () => {
    const { user } = await draw();
    await user.type(box(), "/nope now{Enter}");
    expect(texts()).toEqual(["/nope now"]);
  });

  it("prefers the user's own command of the same name", async () => {
    const mine = {
      id: "1",
      name: "review",
      description: "Mine",
      prompt: "Review it my way",
    };
    const { user } = await drawComposer([session("a")], {
      settings: {
        mcpServers: SERVERS as never,
        customCommands: [mine] as never,
      },
    });
    await user.type(box(), "/review {Enter}");
    expect(texts()).toEqual(["Review it my way"]);
  });

  it("walks the list with the arrows, round its ends", async () => {
    const { user } = await draw();
    await user.type(box(), "/");
    await act(flush);
    const selected = () => screen.getByRole("option", { selected: true });
    const first = selected().textContent;
    await user.keyboard("{ArrowUp}");
    expect(selected()).toHaveTextContent("/notes");
    expect(box()).toHaveAttribute("aria-activedescendant", selected().id);
    await user.keyboard("{ArrowDown}");
    expect(selected().textContent).toBe(first);
  });
});

describe("walking back through what was sent", () => {
  const spoken = (id: string, text: string, change = {}) =>
    turn(id, {
      prompt: { text, attachments: [], comments: [], context: [] },
      ...change,
    });
  const open = session("a", {
    turns: [
      spoken("t1", "First"),
      spoken("t2", "Second, gone back past", { hidden: true }),
      spoken("t3", "It started this itself", { trigger: "agent" }),
      spoken("t4", "Third\nin two lines"),
    ],
  });

  it("goes to the oldest and back to the draft", async () => {
    const { user } = await drawComposer([open]);
    await user.type(box(), "Mine");
    const seen: string[] = [];
    for (const key of ["Up", "Up", "Up", "Up", "Down", "Down", "Down"]) {
      await user.keyboard(`{Arrow${key}}`);
      seen.push(box().value);
    }
    expect(seen).toEqual([
      "Third\nin two lines",
      "Second, gone back past",
      "First",
      "First",
      "Second, gone back past",
      "Third\nin two lines",
      "Mine",
    ]);
  });

  it("Escape goes back to the draft", async () => {
    const { user } = await drawComposer([open]);
    await user.type(box(), "Mine{ArrowUp}{Escape}");
    expect(box()).toHaveValue("Mine");
  });

  it("moves the caret when it stands on a later line", async () => {
    const { user } = await drawComposer([open]);
    await user.type(box(), "one{Shift>}{Enter}{/Shift}two{ArrowUp}");
    expect(box()).toHaveValue("one\ntwo");
  });

  it("sends the earlier prompt and keeps the draft it covered", async () => {
    const { user } = await drawComposer([open]);
    await user.type(box(), "Mine{ArrowUp}{Enter}");
    expect(texts()).toEqual(["Third\nin two lines"]);
    expect(box()).toHaveValue("");
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("Mine");
  });

  it("becomes the draft once it is changed", async () => {
    const { user } = await drawComposer([open]);
    await user.type(box(), "{ArrowUp}{ArrowUp}!");
    expect(draftOf("a").text).toBe("Second, gone back past!");
    await user.keyboard("{Escape}");
    expect(box()).toHaveValue("Second, gone back past!");
  });

  it("keeps the draft it covered when the prompt is changed", async () => {
    const { user } = await drawComposer([open]);
    await user.type(box(), "Mine{ArrowUp}{ArrowUp}{ArrowUp}x");
    expect(box()).toHaveValue("Firstx");
    expect(unsent()).toEqual(["Mine"]);
    await user.keyboard("{Enter}");
    expect(texts()).toEqual(["Firstx"]);
    expect(box()).toHaveValue("");
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("Mine");
    expect(unsent()).toEqual([]);
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("Third\nin two lines");
  });

  it.each([
    ["it worked", answer, ""],
    ["it failed", refuse, "First"],
  ])(
    "keeps the draft above the box over a move to Edit: %s",
    async (_, settle, left) => {
      const { user } = await drawComposer([
        planSession("a", { turns: [spoken("t1", "First")] }),
      ]);
      setDraft("a", { start: { access: "edit" } });
      await user.type(box(), "Mine{ArrowUp}{Enter}");
      await settle("startEditingSession");
      expect(texts()).toEqual(left ? [] : ["First"]);
      expect(box()).toHaveValue(left);
      expect(unsent()).toEqual(["Mine"]);
    },
  );

  it("is a message, though a request is open", async () => {
    const { user } = await drawComposer([
      { ...open, phase: "waiting", requests: [approval()] },
    ]);
    await user.type(box(), "{ArrowUp}");
    expect(button("Steer")).toBeVisible();
    await user.keyboard("{Enter}");
    expect(texts()).toHaveLength(1);
  });

  it("isn't there for a new session", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Mine{ArrowUp}");
    expect(box()).toHaveValue("Mine");
  });
});

it("an entry point's issue joins as context and leaves the typed text", async () => {
  const { user } = await drawComposer();
  await user.type(box(), "Mine");
  await act(async () => {
    openNewSession(REPO, { context: [ISSUE] });
    await flush();
  });
  expect(box()).toHaveValue("Mine");
  expect(screen.getByText("#12 Login retries twice")).toBeVisible();
});
