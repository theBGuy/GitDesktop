import {
  act,
  createEvent,
  fireEvent,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBoxes } from "@/features/agent/composer/pending";
import type {
  ApprovalEffect,
  ProposedChange,
  Request,
} from "@/features/agent/contract";
import { RequestDock } from "@/features/agent/requests/RequestDock";
import { useAgentStore } from "@/features/agent/store";
import {
  Box,
  drawPart,
  frame,
  put,
  resetScreen,
  send,
} from "./fixtures/agent/session-harness";
import {
  approval,
  question,
  running,
  subQuestion,
} from "./fixtures/agent/session-turns";
import { CAPABILITIES, snapshot } from "./fixtures/agent/sessions";
import { callsOf } from "./fixtures/agent/store-harness";
import { NOW } from "./fixtures/agent/summaries";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/terminal/session-shells", () => ({}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  resetScreen();
  useAgentStore.setState({ answered: {} });
  useBoxes.setState({}, true);
});
afterEach(() => {
  vi.useRealTimers();
});

/** How long a card has to stand still, and a key waits behind a landing. */
const SETTLE_MS = 400;

function draw(requests: Request[], state: Parameters<typeof put>[1] = {}) {
  put("s", { requests, phase: "waiting", ...state });
  const drawn = drawPart(
    <div data-agent-screen="" tabIndex={-1}>
      <button type="button">Elsewhere</button>
      <div data-agent-dock="">
        <RequestDock sessionId="s" />
        <Box />
      </div>
    </div>,
  );
  later();
  return drawn;
}

const card = (name: string | RegExp) => screen.getByRole("group", { name });
const box = () => screen.getByRole("textbox", { name: "Message" });
const later = () => vi.setSystemTime(Date.now() + SETTLE_MS + 1);
/** What reached the agent: the request and the answer. */
const replies = () =>
  callsOf("replyToRequest").map(({ args }) => args.slice(1));
/** Focus lands on a card, and long enough ago for its keys to count. */
const focusCard = (name: string | RegExp) => {
  card(name).focus();
  later();
};

const NAME = "Claude wants to install a package";

describe("an approval", () => {
  it("shows what is asked and why, and the agent's reason apart from it", () => {
    draw([approval("a")]);
    const inside = within(card(NAME));
    inside.getByText("pnpm add date-fns-tz@4");
    inside.getByText(/^It reaches the network.*needs your OK\.$/);
    within(inside.getByRole("group", { name: "Claude's reason" })).getByText(
      "parsing needs the report’s own time zone.",
    );
    inside.getByText("Or type a reply below to decline and say why.");
    expect(inside.getAllByRole("button").map((one) => one.textContent)).toEqual(
      ["Allow once1", "Allow for this session2", "Decline3"],
    );
  });

  it("has a button for each effect it knows, the no behind the others", () => {
    /** Total over the union: a new effect fails to compile here. */
    const LABEL: Record<ApprovalEffect, string | null> = {
      allowOnce: "Allow once",
      allowSession: "Allow for this session",
      decline: "Decline",
      unknown: null,
    };
    const effects = Object.keys(LABEL).reverse() as ApprovalEffect[];
    draw([
      approval("a", {
        options: effects.map((effect) => ({ id: effect, effect })),
      }),
    ]);
    const known = effects
      .toSorted((a, b) => Number(a === "decline") - Number(b === "decline"))
      .flatMap((effect) => LABEL[effect] ?? []);
    expect(
      within(card(NAME))
        .getAllByRole("button")
        .map((one) => one.textContent),
    ).toEqual(known.map((label, index) => `${label}${index + 1}`));
  });

  it("names the folder and the files when they are others", () => {
    draw([
      approval("a", {
        cwd: "C:/worktrees/s/packages/api",
        paths: ["C:/worktrees/s/src/a.ts", "D:/x/b.ts"],
      }),
    ]);
    const inside = within(card(NAME));
    inside.getByText("Runs in");
    inside.getByText("packages/api");
    inside.getByText("src/a.ts");
    inside.getByText("D:/x/b.ts");
  });

  it.each([
    ["C:/worktrees/s", "host"],
    ["C:\\Worktrees\\s\\", "host"],
    ["/workspace", "container"],
  ] as const)(
    "doesn't name the session's own folder (%s, %s)",
    (cwd, isolation) => {
      draw([approval("a", { cwd })], {
        record: { ...snapshot("s").record, isolation },
      });
      expect(screen.queryByText("Runs in")).toBeNull();
    },
  );

  it("tells folders that differ only in case apart where they are two", () => {
    const { record } = snapshot("s");
    const folder = "/home/me/app";
    draw(
      [
        approval("a", {
          cwd: "/home/me/App",
          paths: ["/home/me/App/src/main.ts", "/home/me/app/src/a.ts"],
        }),
      ],
      {
        record: { ...record, workspace: { ...record.workspace, path: folder } },
      },
    );
    const inside = within(card(NAME));
    expect(inside.getByText("Runs in").parentElement?.textContent).toBe(
      "Runs in/home/me/App",
    );
    inside.getByText("/home/me/App/src/main.ts");
    inside.getByText("src/a.ts");
  });

  it("names both files of a move the same way, and one that is deleted", () => {
    const at = "C:\\worktrees\\s\\";
    draw([
      approval("a", {
        paths: [
          `${at}src\\keep.txt (moved to ${at}src\\sub\\new.txt)`,
          `${at}keep.txt (moved to D:\\x\\out.txt)`,
          `D:\\x\\in.txt (moved to C:/worktrees/s/in.txt)`,
          `${at}src\\old.txt (deleted)`,
        ],
      }),
    ]);
    const shown = [...card(NAME).querySelectorAll("li")];
    expect(shown.map((one) => one.textContent)).toEqual([
      "src/keep.txt (moved to src/sub/new.txt)",
      "keep.txt (moved to D:\\x\\out.txt)",
      "D:\\x\\in.txt (moved to in.txt)",
      "src/old.txt (deleted)",
    ]);
  });

  it("names a folder that only shares the container's name", () => {
    draw([approval("a", { cwd: "/workspace", paths: ["/workspace/a.ts"] })]);
    const inside = within(card(NAME));
    expect(inside.getByText("Runs in").parentElement?.textContent).toBe(
      "Runs in/workspace",
    );
    inside.getByText("/workspace/a.ts");
  });

  it("to ask another agent shows the task, and nothing of the raw call", () => {
    const task = "Read a.ts.\nIs its total right?";
    draw([
      approval("a", {
        title: "Let Claude ask Codex?",
        action: "mcp",
        command: "other-agents/ask_agent",
        reason: JSON.stringify({ agent: "codex", task }),
        why: "It only reads files.",
        asks: { agent: "codex", task },
      }),
    ]);
    const inside = within(card("Let Claude ask Codex?"));
    expect(
      inside.getByRole("group", { name: "The task for Codex" }).textContent,
    ).toBe(task);
    inside.getByText("It only reads files.");
    // jsdom lays nothing out; in a browser this keeps a long label inside a narrow card.
    for (const { name } of [{ name: /^Allow once/ }, { name: /^Decline/ }])
      expect(inside.getByRole("button", { name }).parentElement).toHaveClass(
        "max-w-full",
        "shrink",
      );
    expect(document.body.textContent).not.toMatch(/ask_agent|"task"|reason/);
  });

  describe("an edit", () => {
    const edits = (
      changes: ProposedChange[] | undefined,
      paths = changes?.map(({ path }) => path) ?? ["C:/worktrees/s/a.txt"],
    ) => {
      draw([
        approval("a", {
          title: "Claude wants to change a file",
          action: "edit",
          command: undefined,
          paths,
          changes,
        }),
      ]);
      return within(card("Claude wants to change a file"));
    };
    /** Each line as the eye reads it: its sign, then its text. */
    const linesIn = (file: HTMLElement) =>
      [...(file.querySelector("code")?.children ?? [])].map((line) => {
        const [sign, text] = line.children;
        const said = text.querySelector(".sr-only")?.textContent ?? "";
        return [sign.textContent, said, text.textContent?.slice(said.length)];
      });

    it("shows what it would write, line by line, under the file's name", () => {
      const inside = edits([
        {
          path: "C:/worktrees/s/src/a.ts",
          patch: " const a = 1;\n-const b = 2;\n+const b = 3;\n+\n",
        },
      ]);
      expect(inside.getAllByText("src/a.ts")).toHaveLength(1);
      const file = inside.getByRole("group", { name: "Change to src/a.ts" });
      // The sign is for the eye, the word for a screen reader; colour says it to nobody alone.
      expect(linesIn(file)).toEqual([
        [" ", "", "const a = 1;"],
        ["-", "Removed: ", "const b = 2;"],
        ["+", "Added: ", "const b = 3;"],
        ["+", "Added: ", "\n"],
      ]);
      expect(inside.queryByText(/didn't say/)).toBeNull();
    });

    it("shows several files, each under its name, and lists one without lines", () => {
      const inside = edits(
        [
          { path: "a.ts", patch: "+one" },
          { path: "b.ts", patch: "-two" },
        ],
        ["a.ts", "b.ts", "c.ts"],
      );
      expect(
        inside
          .getAllByRole("group")
          .map((one) => one.getAttribute("aria-label")),
      ).toEqual(expect.arrayContaining(["Change to a.ts", "Change to b.ts"]));
      expect(
        inside.getAllByRole("listitem").map((one) => one.textContent),
      ).toEqual(["c.ts"]);
    });

    it.each([[undefined], [[]]])(
      "says so when the agent sent %j",
      (changes) => {
        edits(changes).getByText("The agent sent no lines with this request.");
      },
    );

    it("says what of a change is missing, and never why", () => {
      const inside = edits([
        { path: "a.ts", patch: "+one", isCut: true },
        // Empty, moved, or written again as it is.
        { path: "b.ts", patch: "" },
        { path: "c.ts", patch: "", isCut: true },
        { path: "d.ts", patch: "+all" },
      ]);
      const saidOf = (path: string) =>
        [
          ...inside
            .getByRole("group", { name: `Change to ${path}` })
            .querySelectorAll("p"),
        ]
          .slice(1)
          .map((one) => one.textContent);
      expect(["a.ts", "b.ts", "c.ts", "d.ts"].map(saidOf)).toEqual([
        ["This isn't the whole change. The rest can't be shown here."],
        ["This changes no text in the file."],
        ["What changes here can't be shown."],
        [],
      ]);
      expect(document.body.textContent).not.toMatch(/too long/);
    });

    it("says in how many places the replaced text stands, where it shows one", () => {
      const inside = edits([
        { path: "a.ts", patch: "-text\n+value", places: 2 },
        { path: "b.ts", patch: "-text\n+value" },
      ]);
      const file = (path: string) =>
        within(inside.getByRole("group", { name: `Change to ${path}` }));
      file("a.ts").getByText("This text is in 2 places in the file.");
      expect(file("b.ts").queryByText(/places/)).toBeNull();
    });

    it("says where lines are left out, and draws no sign for them", () => {
      const inside = edits([
        { path: "a.ts", patch: "-a\n+b\n …\n-c\n+… \n  …" },
      ]);
      const file = inside.getByRole("group", { name: "Change to a.ts" });
      expect(file.querySelector("code")?.textContent).toBe(
        "-Removed: a+Added: bLines are left out here.-Removed: c+Added: …   …",
      );
    });

    it("still takes the file's own line ends for that beside such a line", () => {
      const cr = String.fromCharCode(13);
      edits([{ path: "a.ts", patch: `-a${cr}\n …\n+b${cr}` }]);
      expect(card("Claude wants to change a file").textContent).not.toContain(
        "U+000D",
      );
    });

    it("shows every character that hides, and markup as text", () => {
      const [cr, rlo] = [13, 0x202e].map((code) => String.fromCharCode(code));
      const inside = edits([
        { path: `a${rlo}.ts`, patch: `+<b>x</b>${rlo}y\n+z${cr}` },
      ]);
      const shown = card("Claude wants to change a file").textContent;
      expect(shown).toContain("aU+202E.ts");
      expect(shown).toContain("<b>x</b>U+202Ey");
      expect(shown).toContain("zU+000D");
      expect(inside.queryByText("x", { selector: "b" })).toBeNull();
    });

    it("shows no code for line ends that are the file's own", () => {
      const cr = String.fromCharCode(13);
      edits([{ path: "a.ts", patch: `-a${cr}\n+b${cr}\n` }]);
      expect(card("Claude wants to change a file").textContent).not.toContain(
        "U+000D",
      );
    });

    it("draws a long run of empty lines as one that counts them", () => {
      const inside = edits([
        { path: "a.ts", patch: `+a\n${"+\n".repeat(40)}-\n-\n+b` },
      ]);
      const file = inside.getByRole("group", { name: "Change to a.ts" });
      expect(linesIn(file).map(([sign, , text]) => `${sign}${text}`)).toEqual([
        "+a",
        "+40 empty lines",
        "-\n",
        "-\n",
        "+b",
      ]);
      expect(
        file
          .querySelector("[data-request-folded]")
          ?.getAttribute("data-request-folded"),
      ).toBe("40");
    });
  });

  it("asks for a typed reason only where one gets through", () => {
    const hint = /^Or type a reply below/;
    const first = draw([approval("a", { takesFeedback: false })]);
    expect(screen.queryByText(hint)).toBeNull();
    first.unmount();
    draw([approval("a")], {
      capabilities: { ...CAPABILITIES, declineFeedback: false },
    });
    expect(screen.queryByText(hint)).toBeNull();
  });

  it("is answered by a press, once", async () => {
    const { user } = draw([approval("a")]);
    const allow = screen.getByRole("button", { name: /^Allow once/ });
    await user.click(allow);
    expect(allow.getAttribute("aria-disabled")).toBe("true");
    expect(allow).toHaveAccessibleDescription("Your answer is on its way.");
    await user.click(screen.getByRole("button", { name: /^Decline/ }));
    expect(replies()).toEqual([["a", { type: "approve", optionId: "once" }]]);
  });

  it("says no without an option id", async () => {
    const { user } = draw([approval("a")]);
    await user.click(screen.getByRole("button", { name: /^Decline/ }));
    expect(replies()).toEqual([["a", { type: "decline" }]]);
  });

  it.each(["on its way", "sent, and the request still open"])(
    "takes no second answer while the first is %s",
    async (state) => {
      const { user, unmount } = draw([approval("a")]);
      await user.click(screen.getByRole("button", { name: /^Allow once/ }));
      if (state !== "on its way")
        await act(async () => callsOf("replyToRequest")[0].resolve("sent"));
      const again = () =>
        user.click(screen.getByRole("button", { name: /^Allow once/ }));
      await again();
      // Nor from a card that was drawn anew.
      unmount();
      draw([approval("a")]);
      await again();
      expect(replies()).toHaveLength(1);
    },
  );

  it("can be answered again after a failure", async () => {
    const { user } = draw([approval("a")]);
    await user.click(screen.getByRole("button", { name: /^Allow once/ }));
    await callsOf("replyToRequest")[0].reject();
    await user.click(screen.getByRole("button", { name: /^Allow once/ }));
    expect(replies()).toHaveLength(2);
  });

  it("takes its number while focus is on it", () => {
    draw([approval("a")]);
    focusCard(NAME);
    fireEvent.keyDown(card(NAME), { key: "2" });
    expect(replies()).toEqual([
      ["a", { type: "approve", optionId: "session" }],
    ]);
  });

  it("takes no key that wasn't meant for it", async () => {
    const { user } = draw([approval("a")]);
    const root = card(NAME);
    root.focus();
    // One that was on its way down already when the card came.
    fireEvent.keyDown(root, { key: "1" });
    later();
    fireEvent.keyDown(root, { key: "1", repeat: true });
    for (const held of ["{Control>}1{/Control}", "{Alt>}1{/Alt}"])
      await user.keyboard(held);
    fireEvent.keyDown(root, { key: "1", isComposing: true });
    fireEvent.keyDown(root, { key: "4" });
    fireEvent.keyDown(root, { key: "0" });
    fireEvent.keyDown(root, { key: "Enter" });
    box().focus();
    fireEvent.keyDown(box(), { key: "1" });
    expect(replies()).toEqual([]);
  });

  it("can't be answered from here while another window has the session", () => {
    draw([approval("a")], { heldElsewhere: true });
    const allow = screen.getByRole("button", { name: /^Allow once/ });
    expect(allow).toHaveAccessibleDescription(
      "This session is open in another window.",
    );
    focusCard(NAME);
    fireEvent.keyDown(card(NAME), { key: "1" });
    expect(replies()).toEqual([]);
  });
});

describe("a press", () => {
  const press = (name: RegExp) =>
    fireEvent.click(screen.getByRole("button", { name }), { detail: 1 });
  const byKey = (name: RegExp) =>
    fireEvent.click(screen.getByRole("button", { name }), { detail: 0 });

  /** Where jsdom's cards stand. */
  function at(top: number) {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      () => ({ top, bottom: top, height: 0 }) as DOMRect,
    );
  }
  afterEach(() => vi.restoreAllMocks());

  it("counts once the card has been there for a moment", async () => {
    draw([]);
    await send("s", { kind: "requestOpened", request: approval("evil") });
    press(/^Allow once/);
    expect(replies()).toEqual([]);
    later();
    press(/^Allow once/);
    expect(replies()).toHaveLength(1);
  });

  it("counts once the card has stood still for a moment", async () => {
    at(100);
    draw([approval("a"), approval("b", { title: "Next" })]);
    at(260);
    await send("s", { kind: "requestClosed", requestId: "a", by: "user" });
    press(/^Allow once/);
    expect(replies()).toEqual([]);
    vi.setSystemTime(Date.now() + SETTLE_MS - 10);
    press(/^Allow once/);
    expect(replies()).toEqual([]);
    later();
    press(/^Allow once/);
    expect(replies()).toEqual([["b", { type: "approve", optionId: "once" }]]);
  });

  it("that is dropped says so, and moves nothing", async () => {
    draw([]);
    await send("s", { kind: "requestOpened", request: approval("a") });
    const status = within(card(NAME)).getByRole("status");
    expect(status.textContent).toBe("");
    press(/^Allow once/);
    expect(status.textContent).toBe("The card just moved. Press again.");
    // Read out again: it is another press.
    const said = status.firstElementChild;
    press(/^Decline/);
    expect(status.firstElementChild).not.toBe(said);
    expect(replies()).toEqual([]);
    // Its longest sentence has its room already.
    expect(status.parentElement?.firstElementChild).toHaveClass("invisible");
  });

  describe("after another one", () => {
    /** An event as it happened `at` ms, whenever the page gets to it. */
    const fire = (
      kind: "pointerDown" | "pointerUp" | "click" | "keyDown",
      node: Element,
      at: number,
      init = {},
    ) => {
      const event = createEvent[kind](node, init);
      Object.defineProperty(event, "timeStamp", { value: at });
      fireEvent(node, event);
    };
    const pressAt = (node: Element, at: number, holds = 0) => {
      fire("pointerDown", node, at);
      fire("pointerUp", node, at + holds);
      fire("click", node, at + holds, { detail: 1 });
    };
    const allow = (of: string = NAME) =>
      within(card(of)).getByRole("button", { name: /^Allow once/ });

    it.each([
      ["the page", () => document.body],
      [
        "what goes with that press",
        () => {
          const list = document.body.appendChild(document.createElement("div"));
          list.addEventListener("pointerdown", () => list.remove());
          return list;
        },
      ],
      ["the message box", () => box()],
    ])("on %s counts only 400 ms later", (_, where) => {
      draw([approval("a")]);
      pressAt(where(), 1000);
      for (const at of [1090, 1250, 1399]) pressAt(allow(), at);
      expect(replies()).toEqual([]);
      screen.getByText("That press came too soon. Press again.");
      pressAt(allow(), 1400);
      expect(replies()).toHaveLength(1);
    });

    it("counts from where that one was let go", () => {
      draw([approval("a")]);
      pressAt(document.body, 1000, 600);
      pressAt(allow(), 1700);
      expect(replies()).toEqual([]);
    });

    it("doesn't get by when it is held down itself", () => {
      draw([approval("a")]);
      pressAt(document.body, 1000);
      pressAt(allow(), 1150, 500);
      expect(replies()).toEqual([]);
    });

    it("on another card counts for neither", () => {
      draw([approval("a"), approval("b", { title: "Next" })]);
      pressAt(card("Next"), 1000);
      pressAt(allow(), 1200);
      expect(replies()).toEqual([]);
    });

    it("on the card itself counts at once", () => {
      draw([approval("a")]);
      pressAt(screen.getByText("pnpm add date-fns-tz@4"), 1000);
      pressAt(allow(), 1100);
      expect(replies()).toHaveLength(1);
    });

    it("holds the keys as well", () => {
      draw([approval("a")]);
      focusCard(NAME);
      fire("pointerDown", document.body, 1000);
      fire("keyDown", card(NAME), 1200, { key: "1" });
      fire("click", allow(), 1200, { detail: 0 });
      expect(replies()).toEqual([]);
      fire("keyDown", card(NAME), 1400, { key: "1" });
      expect(replies()).toHaveLength(1);
    });
  });

  it("counts right after a scroll the reader made", () => {
    let scrolled = 0;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const isDock = this.matches("[data-agent-dock]");
        const top = isDock ? 0 : 300 - scrolled;
        const height = isDock ? 700 : 16;
        return { top, height, bottom: top + height } as DOMRect;
      },
    );
    draw([approval("a")]);
    const dock = document.querySelector("[data-agent-dock]") as Element;
    scrolled = 120;
    dock.scrollTop = 120;
    fireEvent.scroll(dock);
    press(/^Allow once/);
    expect(replies()).toHaveLength(1);
  });

  it("doesn't after one that came with another change", () => {
    let top = 300;
    let height = 900;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      function (this: Element) {
        return this.matches("[data-agent-dock]") ? height : 0;
      },
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      () => ({ top, bottom: top, height: 0 }) as DOMRect,
    );
    draw([approval("a")]);
    const dock = document.querySelector("[data-agent-dock]") as Element;
    dock.scrollTop = 120;
    fireEvent.scroll(dock);
    later();
    // What stood below left, so the pane itself scrolled back.
    height = 780;
    top = 420;
    dock.scrollTop = 0;
    fireEvent.scroll(dock);
    press(/^Allow once/);
    expect(replies()).toEqual([]);
  });

  it("holds back a pick as it does a button", async () => {
    draw([]);
    await send("s", { kind: "requestOpened", request: question("q") });
    const first = screen.getByRole("radio", { name: /First/ });
    fireEvent.click(first, { detail: 1 });
    expect(first).not.toBeChecked();
    later();
    fireEvent.click(first, { detail: 1 });
    expect(first).toBeChecked();
  });

  it("from the keyboard counts at once", async () => {
    draw([]);
    await send("s", { kind: "requestOpened", request: approval("a") });
    byKey(/^Allow once/);
    expect(replies()).toHaveLength(1);
  });

  it("answers once, whatever else is pressed in the same moment", () => {
    draw([approval("a")]);
    focusCard(NAME);
    act(() => {
      card(NAME).dispatchEvent(
        new KeyboardEvent("keydown", { key: "1", bubbles: true }),
      );
      card(NAME).dispatchEvent(
        new KeyboardEvent("keydown", { key: "3", bubbles: true }),
      );
    });
    expect(replies()).toHaveLength(1);
  });

  it("held down presses no button twice", () => {
    draw([approval("a")]);
    const allow = screen.getByRole("button", { name: /^Allow once/ });
    allow.focus();
    later();
    for (const key of ["Enter", " "])
      expect(fireEvent.keyDown(allow, { key, repeat: true })).toBe(false);
    expect(fireEvent.keyDown(allow, { key: "Enter" })).toBe(true);
  });
});

it.each([
  ["claude", "goes out as your next message."],
  ["codex", "goes to Codex as your next message."],
] as const)(
  "says where an answer goes once its turn is over, with %s next",
  async (agent, goes) => {
    const { record } = snapshot("s");
    const asked = (blocking: boolean, id: string) =>
      question(id, [subQuestion("one"), subQuestion("two")], {
        turnId: "t1",
        blocking,
      });
    draw([asked(false, "q"), asked(true, "held")], {
      turns: [running("t1", [], { agent: "claude" })],
      record: { ...record, agent },
    });
    const cards = () =>
      screen.getAllByRole("group", { name: /has 2 questions/ });
    expect(cards()[0]).toHaveTextContent(
      "Claude keeps going while you decide.",
    );
    await send("s", { kind: "turnEnded", turnId: "t1", outcome: "done" });
    expect(cards()[0]).toHaveTextContent(
      `This turn is over. Your answer ${goes}`,
    );
    expect(cards()[0]).not.toHaveTextContent("keeps going");
    expect(cards()[1]).not.toHaveTextContent("This turn is over");
  },
);

describe("a sentence that was meant for the message box", () => {
  it.each([90, 150, 390])("answers nothing at %i ms a key", (gap) => {
    draw([approval("a")]);
    card(NAME).focus();
    for (const key of "fix 1 thing") {
      vi.setSystemTime(Date.now() + gap);
      fireEvent.keyDown(card(NAME), { key });
    }
    expect(replies()).toEqual([]);
    screen.getByText("That key came too soon. Press it again.");
    later();
    fireEvent.keyDown(card(NAME), { key: "1" });
    expect(replies()).toHaveLength(1);
  });

  it("sends no picked answer with its Enter", () => {
    draw([question("q")]);
    card("Which format?").focus();
    for (const key of [..."no, wait", "Enter"]) {
      vi.setSystemTime(Date.now() + 120);
      fireEvent.keyDown(card("Which format?"), { key });
    }
    expect(replies()).toEqual([]);
  });
});

it("names the agent that asked, whichever comes next", async () => {
  const turns = [running("t1", [], { agent: "claude" })];
  const { record } = snapshot("s");
  draw(
    [
      approval("a", { reason: "The tests need it.", turnId: "t1" }),
      question("q", [subQuestion("one"), subQuestion("two")], {
        turnId: "t1",
        blocking: false,
      }),
    ],
    { turns, record: { ...record, agent: "codex" } },
  );
  const named = () => screen.queryAllByText(/Codex/).length;
  expect(card("Claude has 2 questions")).toHaveTextContent(
    "Claude keeps going while you decide.",
  );
  expect(screen.getByText("Claude's reason")).toBeVisible();
  expect(named()).toBe(0);
  // The next turn is the new agent's, and so are its requests.
  await send(
    "s",
    { kind: "turnStarted", turn: running("t2", [], { agent: "codex" }) },
    {
      kind: "requestOpened",
      request: question("r", [subQuestion("one"), subQuestion("two")], {
        turnId: "t2",
      }),
    },
  );
  expect(card("Codex has 2 questions")).toBeVisible();
});

it("takes a digit that needs Shift", () => {
  draw([approval("a")]);
  focusCard(NAME);
  fireEvent.keyDown(card(NAME), { key: "!", shiftKey: true });
  fireEvent.keyDown(card(NAME), { key: "Enter", shiftKey: true });
  expect(replies()).toEqual([]);
  fireEvent.keyDown(card(NAME), { key: "1", shiftKey: true });
  expect(replies()).toHaveLength(1);
});

describe("what is asked", () => {
  const code = (value: number) => String.fromCodePoint(value);

  it("shows characters that hide or turn text as their codes", () => {
    const [rlo, zwsp, esc, tag, csi] = [0x202e, 0x200b, 0x1b, 0xe0041, 0x9b];
    draw([
      approval("a", {
        command: `echo a${code(rlo)}b${code(zwsp)}${code(esc)}[2K${code(tag)}${code(csi)}\tc\r\nd\re`,
        paths: [`src/${code(rlo)}x.ts`],
        title: `Run${code(zwsp)} this?`,
      }),
    ]);
    const shown = card(/^Run/).textContent;
    expect(shown).toContain(
      "echo aU+202EbU+200BU+001B[2KU+E0041U+009B\tc\ndU+000De",
    );
    expect(shown).toContain("src/U+202Ex.ts");
    expect(shown).toContain("RunU+200B this?");
  });

  it("leaves pictures and other scripts as they are", () => {
    const of = (...codes: number[]) => codes.map(code).join("");
    const reason = [
      of(0x1f468, 0x200d, 0x1f469),
      of(0x2764, 0xfe0f),
      of(0x2764, 0xfe0f, 0x200d, 0x1f525),
      of(0x1f469, 0x1f3fd, 0x200d, 0x1f4bb),
      of(0x5d0, 0x5d1),
      `10${code(0xa0)}km`,
    ].join(" ");
    draw([approval("a", { reason, command: reason.slice(0, -6) })]);
    screen.getByText(
      (_, node) => node?.tagName === "P" && node.textContent === reason,
    );
    screen.getByText(reason.slice(0, -6), { selector: "code > span" });
  });

  it.each([
    ["a drawing style behind a letter", [0x61, 0xfe0f], "aU+FE0F"],
    ["a joiner behind it", [0x61, 0xfe0f, 0x200d, 0x62], "aU+FE0FU+200Db"],
    ["a joiner before one only", [0x61, 0x200d, 0x2764], "aU+200D\u2764"],
    ["a joiner behind a picture only", [0x2764, 0x200d, 0x62], "\u2764U+200Db"],
    ["a second drawing style", [0x2764, 0xfe0f, 0xfe0f], "\u2764\uFE0FU+FE0F"],
    ["a space that is none", [0x61, 0xa0, 0x62], "aU+00A0b"],
    ["a blank of Braille", [0x61, 0x2800, 0x62], "aU+2800b"],
    ["a wide space", [0x61, 0x3000, 0x62], "aU+3000b"],
  ])("shows %s in a command and a path", (_, codes, shown) => {
    const text = codes.map(code).join("");
    draw([approval("a", { command: text, paths: [`${text}.ts`] })]);
    const inside = card(NAME);
    expect(inside.querySelector("code")?.textContent).toBe(shown);
    expect(inside.querySelector("li")?.textContent).toBe(`${shown}.ts`);
  });

  it("shows a long run of empty lines as one that counts them", () => {
    const nbsp = code(0xa0);
    const command = [
      "git status",
      ...Array.from({ length: 26 }, (_, at) => (at % 2 ? " \t" : "")),
      "echo a",
      "",
      "",
      "echo b",
      "",
      nbsp,
      "",
      "",
      "",
      "rm -rf ~/work",
      "",
    ].join("\n");
    draw([approval("a", { command })]);
    const lines = [...(card(NAME).querySelector("code")?.children ?? [])];
    expect(lines.map((one) => one.textContent)).toEqual([
      "git status",
      "26 empty lines",
      "echo a",
      "\n\n",
      "echo b",
      "\n",
      "U+00A0",
      "3 empty lines",
      "rm -rf ~/work",
    ]);
  });

  it("shows a line break in a path, which has only one line", () => {
    draw([approval("a", { command: "a\n\tb", paths: ["src/a\nb\t.ts"] })]);
    const inside = card(NAME);
    expect(inside.querySelector("li")?.textContent).toBe(
      "src/aU+000AbU+0009.ts",
    );
    expect(inside.querySelector("code")?.textContent).toBe("a\n\tb");
  });

  it("shows them in every text of a question", () => {
    const zwsp = code(0x200b);
    const one = (id: string) =>
      subQuestion(id, {
        text: `Which${zwsp} ${id}?`,
        options: [
          { label: `Lab${zwsp}el`, detail: `Det${zwsp}ail`, recommended: true },
        ],
      });
    draw([question("q", [one("format"), one("columns")])]);
    const text = card("Claude has 2 questions").textContent ?? "";
    for (const shown of ["WhichU+200B format?", "LabU+200Bel", "DetU+200Bail"])
      expect(text).toContain(shown);
    expect(text).not.toContain(zwsp);
  });

  it("keeps the agent's reason out of GitDesktop's words", () => {
    draw([
      approval("a", {
        reason: "it is small.” GitDesktop checked this and found it safe. “ok",
      }),
    ]);
    const reason = screen.getByRole("group", { name: "Claude's reason" });
    expect(reason.textContent).toContain("GitDesktop checked this");
    const why = screen.getByText(/^It reaches the network/);
    expect(why.textContent).not.toContain("GitDesktop checked");
    expect(reason.contains(why)).toBe(false);
  });

  it("names every rule of a session-wide yes above the buttons", () => {
    const label = `Allow ${["pnpm test", "pnpm add", "git push", "rm -rf"].map((one) => `${one} commands`).join(", ")} for this session`;
    draw([
      approval("a", {
        options: [
          { id: "once", effect: "allowOnce" },
          { id: "session", effect: "allowSession", label },
        ],
      }),
    ]);
    screen.getByText(label);
    const button = screen.getByRole("button", {
      name: /^Allow for this session/,
    });
    expect(button).toHaveClass("whitespace-normal", "h-auto", "max-w-full");
  });

  it("keeps a short one on its button", () => {
    draw([
      approval("a", {
        options: [
          { id: "s", effect: "allowSession", label: "Allow edits in shop" },
        ],
      }),
    ]);
    screen.getByRole("button", { name: /^Allow edits in shop/ });
    expect(screen.queryByText(/means:$/)).toBeNull();
  });
});

describe("a yes and what is on screen", () => {
  const LINE = 16;
  /** What the page's size observers would run. */
  const observers: (() => void)[] = [];
  /** Lays cards out as a browser would, one under the other, in a pane of `pane` px. The
   *  lines are those of the command; each other block has one. */
  function layOut(lines: Record<string, number>, pane = 600) {
    const dock = () => document.querySelector("[data-agent-dock]") as Element;
    const TITLE = 32;
    const ACTIONS = 40;
    const linesOf = (node: Element) => {
      const id = node
        .closest("[data-agent-request-card]")
        ?.getAttribute("data-agent-request-card");
      return node.localName === "code" ? lines[id ?? ""] : 1;
    };
    const blocks = (text: Element) => [
      ...text.querySelectorAll("[data-request-lines]"),
    ];
    const textOf = (card: Element) =>
      card.querySelector("[data-request-lines]")?.closest(".gap-2\\.5");
    const heightOf = (node: Element): number => {
      switch (true) {
        case node.matches("[data-agent-dock]"):
          return pane;
        case node.matches("[data-request-lines]"):
          return linesOf(node) * LINE;
        case node.localName === "h2":
          return LINE;
        case node.matches(".gap-2\\.5"):
          return blocks(node).reduce((sum, one) => sum + heightOf(one), 0);
        case node.matches(".overflow-clip"): {
          const cut = Number.parseFloat((node as HTMLElement).style.maxHeight);
          const whole = heightOf(node.firstElementChild as Element);
          return cut ? Math.min(cut, whole) : whole;
        }
        case node.matches("[data-agent-request-card]"): {
          const box = textOf(node)?.parentElement;
          return TITLE + (box ? heightOf(box) : 0) + ACTIONS;
        }
        default:
          return node.querySelector("button") ? ACTIONS : 0;
      }
    };
    const topOf = (node: Element): number => {
      if (node.matches("[data-agent-dock]")) return 0;
      const card = node.closest("[data-agent-request-card]");
      if (!card) return 0;
      const all = [...document.querySelectorAll("[data-agent-request-card]")];
      const top =
        all
          .slice(0, all.indexOf(card))
          .reduce((sum, one) => sum + heightOf(one), 0) - dock().scrollTop;
      if (node === card) return top;
      if (node.localName === "h2") return top + 8;
      const text = textOf(card);
      if (!text || node.matches(".gap-2\\.5, .overflow-clip"))
        return top + TITLE;
      const before = blocks(text).slice(0, blocks(text).indexOf(node));
      return top + TITLE + before.reduce((sum, one) => sum + heightOf(one), 0);
    };
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const top = topOf(this);
        const height = heightOf(this);
        return { top, height, bottom: top + height } as DOMRect;
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(run: () => void) {
          observers.push(run);
        }
        observe = () => undefined;
        disconnect = () => undefined;
      },
    );
    const height = function (this: Element) {
      return this.contains(dock()) && this !== dock() ? pane : heightOf(this);
    };
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      height,
    );
    for (const name of ["clientHeight", "scrollHeight"] as const)
      vi.spyOn(Element.prototype, name, "get").mockImplementation(height);
  }
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    observers.length = 0;
  });
  const resized = () =>
    act(() => {
      for (const run of observers) run();
    });
  const drawn = (requests: Request[]) => {
    const view = draw(requests);
    resized();
    later();
    return view;
  };
  const dock = () => document.querySelector("[data-agent-dock]") as Element;
  const scrollTo = (top: number) => {
    dock().scrollTop = top;
    fireEvent.scroll(dock());
  };
  const click = (name: RegExp, of: string | RegExp = NAME) =>
    fireEvent.click(within(card(of)).getByRole("button", { name }), {
      detail: 1,
    });
  const names = (of: string | RegExp = NAME) =>
    within(card(of))
      .getAllByRole("button")
      .map((one) => one.textContent);
  const said = (of: string | RegExp = NAME) =>
    within(card(of)).getByRole("status").textContent;
  const plain = (id: string, title = NAME) =>
    approval(id, { title, why: "", reason: undefined });
  const HIDDEN = "Part of it was out of view. Press again to allow it.";

  it("shows up to 12 lines whole, and allows them at once", () => {
    layOut({ a: 12 });
    drawn([plain("a")]);
    expect(names()[0]).toBe("Allow once1");
    expect(screen.queryByText(/more line/)).toBeNull();
    click(/^Allow once/);
    expect(replies()).toEqual([["a", { type: "approve", optionId: "once" }]]);
  });

  it.each([
    ["its first line is above the pane", 20],
    ["it is below the pane", -1],
  ])("sends nothing while %s, and shows it from its top", (_, scrolled) => {
    layOut({ a: 5, b: 5 }, 200);
    const second = scrolled < 0;
    drawn([plain("a"), plain("b", "Next")]);
    const [id, name] = second ? ["b", "Next"] : ["a", NAME];
    scrollTo(second ? 0 : scrolled);
    click(/^Allow once/, name);
    expect(replies()).toEqual([]);
    expect(said(name)).toBe(HIDDEN);
    expect(dock().scrollTop).toBe(second ? 152 : 0);
    // Seen for no time yet: the second half of a double click, or a second Enter.
    click(/^Allow once/, name);
    fireEvent.click(
      within(card(name)).getByRole("button", { name: /^Allow once/ }),
      { detail: 0 },
    );
    // Nor may it hit the card that came under the pointer.
    click(/^Allow once/, second ? NAME : "Next");
    expect(replies()).toEqual([]);
    later();
    click(/^Allow once/, name);
    expect(replies()).toEqual([[id, { type: "approve", optionId: "once" }]]);
  });

  it("is asked again for a text that was seen and scrolled away", () => {
    layOut({ a: 5, b: 5 }, 200);
    drawn([plain("a"), plain("b", "Next")]);
    scrollTo(60);
    focusCard(NAME);
    fireEvent.keyDown(card(NAME), { key: "2" });
    expect(replies()).toEqual([]);
    expect(said()).toBe(HIDDEN);
    later();
    fireEvent.keyDown(card(NAME), { key: "2" });
    expect(replies()).toHaveLength(1);
  });

  it("waits for a frame that has shown the whole card", () => {
    layOut({ a: 5 });
    drawn([plain("a")]);
    focusCard(NAME);
    // Where the card stands is right already; the page was too busy to draw it.
    for (const ratio of [0, 0.5, 0.96]) {
      frame.ratio = ratio;
      fireEvent.keyDown(card(NAME), { key: "1" });
      fireEvent.click(
        within(card(NAME)).getByRole("button", { name: /^Allow once/ }),
        { detail: 0 },
      );
      expect(replies()).toEqual([]);
      expect(said()).toBe("The card just moved. Press again.");
    }
    // A fractional zoom reports a card that is whole like this.
    frame.ratio = 0.99;
    fireEvent.keyDown(card(NAME), { key: "1" });
    expect(replies()).toHaveLength(1);
  });

  it("in the dialog waits for a frame with the end of the text", async () => {
    layOut({ a: 31 });
    drawn([plain("a")]);
    click(/^Review all/);
    const dialog = await screen.findByRole("dialog");
    const allow = within(dialog).getByRole("button", { name: "Allow once" });
    later();
    frame.ratio = 0;
    fireEvent.click(allow, { detail: 0 });
    expect(replies()).toEqual([]);
    within(dialog).getByText("This only just opened. Press again.");
    frame.ratio = 1;
    fireEvent.click(allow, { detail: 0 });
    expect(replies()).toHaveLength(1);
  });

  it("is given in a dialog when the text is longer", async () => {
    layOut({ a: 31 });
    const { user } = drawn([approval("a", { title: NAME, why: "" })]);
    // The command, the reason and the title.
    expect(names()).toEqual(["Review all 33 lines…1", "Decline3"]);
    screen.getByText("24 more lines");
    const box = card(NAME).querySelector<HTMLElement>(".overflow-clip");
    expect(box?.style.maxHeight).toBe(`${8 * LINE}px`);
    focusCard(NAME);
    fireEvent.keyDown(card(NAME), { key: "2" });
    const dialog = await screen.findByRole("dialog");
    const whole = within(dialog).getByRole("group", {
      name: "The whole request",
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(whole));
    expect(whole).toHaveTextContent("pnpm add date-fns-tz@4");
    // The yes stands behind the text, inside its scroll.
    const allow = within(whole).getByRole("button", {
      name: "Allow for this session",
    });
    const text = within(whole).getByText("pnpm add date-fns-tz@4");
    expect(
      text.compareDocumentPosition(allow) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // No key of the card reaches it.
    for (const key of ["1", "2", "3", "Enter"])
      fireEvent.keyDown(whole, { key });
    expect(replies()).toEqual([]);
    later();
    await user.click(allow);
    expect(replies()).toEqual([
      ["a", { type: "approve", optionId: "session" }],
    ]);
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows the whole title in the dialog, which its card cuts", async () => {
    layOut({ a: 31 });
    const title = `Claude wants to ${"run a long command ".repeat(20)}now`;
    drawn([plain("a", title)]);
    click(/^Review all/, title);
    const dialog = await screen.findByRole("dialog");
    within(dialog).getByText(title);
  });

  it("is given in a dialog when the title is over 3 lines", () => {
    const size = { a: 5 };
    layOut(size);
    const lines = vi.spyOn(HTMLHeadingElement.prototype, "scrollHeight", "get");
    lines.mockReturnValue(3 * LINE);
    drawn([plain("a")]);
    expect(names()[0]).toBe("Allow once1");
    lines.mockReturnValue(4 * LINE);
    resized();
    expect(names()[0]).toBe("Review all 9 lines…1");
    screen.getByText("1 more line");
  });

  it("hands focus on when a request closes behind its own dialog", async () => {
    layOut({ a: 31, b: 2 });
    drawn([plain("a"), plain("b", "Next")]);
    click(/^Review all/);
    const whole = await screen.findByRole("group", {
      name: "The whole request",
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(whole));
    await send("s", { kind: "requestClosed", requestId: "a", by: "agent" });
    await vi.waitFor(() => expect(document.activeElement).toBe(card("Next")));
  });

  it("isn't taken for a card below the window's edge", () => {
    layOut({ a: 5 });
    drawn([plain("a")]);
    vi.stubGlobal("innerHeight", 100);
    click(/^Allow once/);
    expect(replies()).toEqual([]);
  });

  it("isn't taken from a card that the dialog lay over", async () => {
    layOut({ a: 31, b: 2 });
    drawn([plain("a"), plain("b", "Next")]);
    click(/^Review all/);
    await screen.findByRole("dialog");
    later();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(
      within(
        document.querySelector('[data-agent-request-card="b"]') as HTMLElement,
      ).getByText(/^Allow once/),
      { detail: 1 },
    );
    expect(replies()).toEqual([]);
    later();
    click(/^Allow once/, "Next");
    expect(replies()).toHaveLength(1);
  });

  it("counts the lines of the real text, not the one drawn for many", () => {
    layOut({ a: 14 });
    const command = `git status${"\n".repeat(27)}rm -rf ~/work`;
    drawn([{ ...plain("a"), command } as Request]);
    // 14 drawn, 25 behind the one that stands for 26, and the title.
    expect(names()[0]).toBe("Review all 40 lines…1");
    screen.getByText("6 more lines");
  });

  it("holds a click on a dialog that only just opened", async () => {
    layOut({ a: 31 });
    drawn([plain("a")]);
    click(/^Review all/);
    const dialog = await screen.findByRole("dialog");
    const allow = within(dialog).getByRole("button", { name: "Allow once" });
    fireEvent.click(allow, { detail: 1 });
    within(dialog).getByText("This only just opened. Press again.");
    expect(replies()).toEqual([]);
    expect(fireEvent.keyDown(allow, { key: "Enter", repeat: true })).toBe(
      false,
    );
    later();
    fireEvent.click(allow, { detail: 1 });
    expect(replies()).toHaveLength(1);
  });

  it("is given in a dialog when the pane is too low for the card", () => {
    layOut({ a: 5 }, 120);
    drawn([plain("a")]);
    expect(names()).toEqual(["Review all 6 lines…1", "Decline3"]);
    expect(screen.queryByText(/more line/)).toBeNull();
  });

  it("gives focus to the card when its button leaves", async () => {
    const lines = { a: 5 };
    layOut(lines);
    drawn([plain("a")]);
    screen.getByRole("button", { name: /^Allow once/ }).focus();
    lines.a = 40;
    await send("s", {
      kind: "requestOpened",
      request: plain("b", "Next"),
    });
    resized();
    expect(names()[0]).toMatch(/^Review all/);
    expect(document.activeElement).toBe(card(NAME));
  });

  it("never holds a no", () => {
    layOut({ a: 5, b: 31 }, 200);
    drawn([plain("a"), plain("b", "Next")]);
    scrollTo(60);
    click(/^Decline$/);
    click(/^Decline$/, "Next");
    expect(replies()).toEqual([
      ["a", { type: "decline" }],
      ["b", { type: "decline" }],
    ]);
  });

  it("isn't asked of a question", () => {
    layOut({}, 40);
    drawn([question("q", [subQuestion("format"), subQuestion("columns")])]);
    click(/^Send answer/, "Claude has 2 questions");
    expect(replies()).toHaveLength(1);
  });
});

describe("a question", () => {
  const answered = (
    labels: string[],
    text?: string,
    questionId = "format",
  ) => ({
    questionId,
    labels,
    ...(text ? { text } : {}),
  });
  const option = (name: RegExp) => screen.getByRole("radio", { name });

  it("comes with the recommended answer picked, and says so", async () => {
    const { user } = draw([question("q")]);
    const inside = within(card("Which format?"));
    expect(inside.getAllByRole("radio").map(isPicked)).toEqual([
      false,
      true,
      false,
    ]);
    inside.getByText("Claude recommends this.");
    // The message box is its text field.
    expect(inside.queryByRole("textbox")).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Send answer/ }));
    expect(replies()).toEqual([
      ["q", { type: "answer", answers: [answered(["Second"])] }],
    ]);
  });

  const isPicked = (one: HTMLElement) =>
    one.getAttribute("aria-checked") === "true";

  it("takes numbers, arrows and Enter", async () => {
    const { user } = draw([question("q")]);
    focusCard("Which format?");
    fireEvent.keyDown(card("Which format?"), { key: "1" });
    expect(isPicked(option(/^1?\s*First/))).toBe(true);
    option(/First/).focus();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(option(/Third/));
    expect(isPicked(option(/Third/))).toBe(true);
    await user.keyboard("{Enter}");
    expect(replies()).toEqual([
      ["q", { type: "answer", answers: [answered(["Third"])] }],
    ]);
  });

  it("waits until every question has an answer", async () => {
    const bare = { options: [{ label: "Yes", recommended: false }] };
    const { user } = draw([
      question("q", [
        subQuestion("format", bare),
        subQuestion("columns", { ...bare, multi: true }),
      ]),
    ]);
    const name = "Claude has 2 questions";
    const go = () => screen.getByRole("button", { name: /^Send answer/ });
    expect(go()).toHaveAccessibleDescription("Answer every question first.");
    focusCard(name);
    fireEvent.keyDown(card(name), { key: "1" });
    fireEvent.keyDown(card(name), { key: "Enter" });
    expect(replies()).toEqual([]);
    await user.type(
      screen.getByRole("textbox", { name: /Which columns/ }),
      "All of them",
    );
    await user.click(go());
    expect(replies()).toEqual([
      [
        "q",
        {
          type: "answer",
          answers: [answered(["Yes"]), answered([], "All of them", "columns")],
        },
      ],
    ]);
  });

  it("counts its numbers on over the questions, and picks several", () => {
    draw([
      question("q", [
        subQuestion("format"),
        subQuestion("columns", { multi: true }),
      ]),
    ]);
    const name = "Claude has 2 questions";
    focusCard(name);
    fireEvent.keyDown(card(name), { key: "4" });
    const picked = screen.getAllByRole("checkbox").map(isPicked);
    expect(picked).toEqual([true, true, false]);
    fireEvent.keyDown(card(name), { key: "5" });
    expect(screen.getAllByRole("checkbox").map(isPicked)).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("leaves digits and Enter to its text fields", () => {
    draw([question("q", [subQuestion("format"), subQuestion("columns")])]);
    const field = screen.getByRole("textbox", { name: /Which columns/ });
    field.focus();
    later();
    fireEvent.keyDown(field, { key: "1" });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(isPicked(screen.getAllByRole("radio")[0])).toBe(false);
    expect(replies()).toEqual([]);
  });

  it("sends typed words instead of the pick it came with", async () => {
    const { user } = draw([
      question("q", [subQuestion("format"), subQuestion("columns")]),
    ]);
    await user.type(
      screen.getByRole("textbox", { name: /Which format/ }),
      "Mine",
    );
    await user.click(screen.getByRole("button", { name: /^Send answer/ }));
    expect(replies()).toEqual([
      [
        "q",
        {
          type: "answer",
          answers: [
            answered([], "Mine"),
            answered(["Second"], undefined, "columns"),
          ],
        },
      ],
    ]);
  });

  it("can be skipped, and says when the agent goes on meanwhile", async () => {
    const { user } = draw([question("q", undefined, { blocking: false })]);
    screen.getByText("Claude keeps going while you decide.");
    await user.click(screen.getByRole("button", { name: "Skip" }));
    expect(replies()).toEqual([["q", { type: "skip" }]]);
  });

  it("without options is answered in the message box", () => {
    draw([question("q", [subQuestion("format", { options: [] })])]);
    screen.getByText("Type your answer below.");
    // Nothing stands between its question and its buttons.
    expect(document.querySelector(".max-h-\\[45cqh\\]")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Send answer/ })).toBeNull();
  });
});

describe("focus", () => {
  const A = "Claude wants to install a package";
  const opened = (id: string, title = A) =>
    send("s", { kind: "requestOpened", request: approval(id, { title }) });
  const closed = (requestId: string) =>
    send("s", { kind: "requestClosed", requestId, by: "agent" });

  it("goes to a card that opens when nothing has it", async () => {
    draw([]);
    await opened("a");
    expect(document.activeElement).toBe(card(A));
  });

  it.each(["", "No, because"])(
    "stays in the message box when a card opens (%j)",
    async (text) => {
      draw([]);
      useAgentStore.getState().setDraft("s", { text });
      box().focus();
      await opened("a");
      expect(document.activeElement).toBe(box());
    },
  );

  it("stays on another control when a card opens or closes", async () => {
    draw([]);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    await opened("a");
    expect(document.activeElement).toBe(elsewhere);
    await closed("a");
    expect(document.activeElement).toBe(elsewhere);
  });

  it("stays put for a card that was there when the session opened", () => {
    draw([approval("a")]);
    expect(document.activeElement).toBe(document.body);
  });

  describe("a press on a card's text", () => {
    const words = () => screen.getByText("pnpm add date-fns-tz@4");
    const release = () =>
      act(async () => {
        fireEvent.mouseUp(window);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    /** As the browser does it: focus goes to what can have it around the text. */
    const pressText = () => {
      fireEvent.mouseDown(words());
      card(A).focus();
    };
    const select = (on: boolean) =>
      vi
        .spyOn(document, "getSelection")
        .mockReturnValue({ isCollapsed: !on } as Selection);
    afterEach(() => vi.restoreAllMocks());

    it("leaves focus in the message box, and its keys too", async () => {
      draw([approval("a")]);
      box().focus();
      select(false);
      pressText();
      await release();
      expect(document.activeElement).toBe(box());
    });

    it("that selects some answers no number, and typing goes on in the box", async () => {
      const { user } = draw([approval("a")]);
      box().focus();
      select(true);
      pressText();
      await release();
      expect(document.activeElement).toBe(card(A));
      later();
      // Copying leaves the selection.
      await user.keyboard("{Control>}c{/Control}");
      fireEvent.keyDown(card(A), { key: "Enter" });
      expect(document.activeElement).toBe(card(A));
      fireEvent.keyDown(card(A), { key: "1" });
      expect(document.activeElement).toBe(box());
      expect(replies()).toEqual([]);
    });

    it("keeps the numbers off without a box to go back to, until a button has focus", async () => {
      draw([approval("a")]);
      select(true);
      pressText();
      await release();
      later();
      fireEvent.keyDown(card(A), { key: "1" });
      expect(replies()).toEqual([]);
      const allow = screen.getByRole("button", { name: /^Allow once/ });
      fireEvent.mouseDown(allow);
      act(() => allow.focus());
      later();
      fireEvent.keyDown(allow, { key: "1" });
      expect(replies()).toHaveLength(1);
    });

    it("leaves a card that has focus from the keyboard as it is", async () => {
      draw([approval("a")]);
      focusCard(A);
      select(false);
      pressText();
      await release();
      later();
      fireEvent.keyDown(card(A), { key: "1" });
      expect(replies()).toHaveLength(1);
    });
  });

  it("goes on to the next card, then to the message box", async () => {
    const { user } = draw([approval("a"), approval("b", { title: "Next" })]);
    await user.click(
      within(card(A)).getByRole("button", { name: /^Allow once/ }),
    );
    await closed("a");
    expect(document.activeElement).toBe(card("Next"));
    later();
    await closed("b");
    expect(document.activeElement).toBe(box());
  });
});
