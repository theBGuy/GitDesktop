import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentScreen } from "@/features/agent/AgentScreen";
import type {
  Item,
  Phase,
  SessionSummary,
  Snapshot,
} from "@/features/agent/contract";
import type { SidePanelProps } from "@/features/agent/panel/SidePanel";
import { useAgentStore } from "@/features/agent/store";
import { useGoneFolders } from "@/features/agent/store/folders";
import { TabPanel } from "@/features/repository/TabPanel";
import { writeClipboard } from "@/lib/clipboard";
import { hasEligibleHandler } from "@/lib/hotkeys/handler-registry";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import type { ActionId } from "@/lib/hotkeys/registry";
import { useUiStore } from "@/lib/stores/ui";
import { TOAST_BAR_GAP, toastClearance } from "@/lib/toast-clearance";
import {
  drawPart,
  put,
  resetScreen,
  send,
} from "./fixtures/agent/session-harness";
import {
  approval,
  edit,
  PLAN,
  prompt,
  question,
  REPORT,
  read,
  running,
  subQuestion,
  text,
  turn,
} from "./fixtures/agent/session-turns";
import { snapshot } from "./fixtures/agent/sessions";
import { callsOf, fake } from "./fixtures/agent/store-harness";
import { NO_WORKSPACE, NOW, REPO, worktree } from "./fixtures/agent/summaries";

const { size, forge, panel, branches } = vi.hoisted(() => ({
  branches: { data: undefined as { name: string }[] | undefined },
  size: {
    width: 1200 as number | null,
    set: undefined as (() => void) | undefined,
  },
  forge: { data: undefined as unknown },
  panel: { props: undefined as unknown, terminals: [] as string[] },
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
const git = vi.hoisted(() => ({ count: vi.fn(), files: vi.fn() }));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  gitBranchAheadCount: git.count,
  gitRangeFiles: git.files,
}));
vi.mock("@/features/terminal/session-shells", () => ({}));
vi.mock("@/features/agent/composer/Composer", async () => {
  const { Box } = await import("./fixtures/agent/session-harness");
  return {
    Composer: ({ sessionId }: { sessionId: string | null }) => (
      <div data-testid={`composer ${sessionId}`}>
        <Box />
      </div>
    ),
  };
});
vi.mock("@/features/agent/panel/SidePanel", () => ({
  openTerminal: (id: string) => panel.terminals.push(id),
  SidePanel: (props: SidePanelProps) => {
    panel.props = props;
    return (
      <section aria-label={`Panel ${props.tab}`}>
        <button type="button" onClick={props.onClose}>
          Close panel
        </button>
        <button type="button" onClick={props.onToggleMaximized}>
          Maximize
        </button>
      </section>
    );
  },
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
vi.mock("@/lib/pulls/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/audit")>()),
  usePrAuditByBranch: () => new Map(),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => forge,
  useBranches: () => branches,
  useRemotes: () => ({ data: ["origin", "team/fork"] }),
  forgeFeatureReady: () => forge.data !== undefined,
}));
vi.mock("@/lib/clipboard", async (importOriginal) => {
  const copied = vi.fn(async (_: string) => undefined);
  return {
    ...(await importOriginal<typeof import("@/lib/clipboard")>()),
    writeClipboard: copied,
    copyText: copied,
  };
});
vi.mock("@/features/issues/CreateLocalIssueDialog", () => ({
  CreateLocalIssueDialog: ({
    open,
    initialDraft,
  }: {
    open: boolean;
    initialDraft?: { title: string };
  }) => (open ? <p>{`New local issue: ${initialDraft?.title}`}</p> : null),
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  resetScreen();
  // What the turns say stands until git has answered, and when it can't.
  git.count.mockRejectedValue(new Error("no"));
  git.files.mockResolvedValue([{ path: "a" }]);
  size.width = 1200;
  forge.data = undefined;
  panel.terminals.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

const isLive = (id: ActionId) =>
  hasEligibleHandler(id, ({ enabled }) => enabled);
const draw = () => drawPart(<AgentScreen repoPath={REPO} />);
const resize = (width: number) =>
  act(() => {
    size.width = width;
    size.set?.();
  });
const header = () => within(screen.getByRole("banner"));
/** Git has answered how many commits there are; Keep waits for it. */
const counted = () =>
  waitFor(() =>
    expect(screen.queryByText("Counting the session's commits.")).toBeNull(),
  );
const said = () =>
  document.querySelector('[data-agent-screen] > [role="status"]')?.textContent;
const box = () => screen.getByRole("textbox", { name: "Message" });
const tab = (name: string | RegExp) => screen.getByRole("tab", { name });
const panelProps = () => panel.props as SidePanelProps;

const NO_FOLDER = {
  record: { ...snapshot("s").record, workspace: NO_WORKSPACE },
};
const CHECKOUT = {
  record: {
    ...snapshot("s").record,
    workspace: { mode: "checkout" as const, path: REPO, branch: "", base: "b" },
  },
};
const last = (artifact?: "plan" | "report") =>
  ({
    last: { outcome: "done", access: "plan", artifact },
  }) satisfies Partial<SessionSummary>;

it("names the agent at work in the header, not the next turn's", () => {
  put(
    "s",
    { ...NO_FOLDER, phase: "running" },
    {
      agent: "codex",
      model: "gpt-x",
      workingAgent: "claude",
    },
  );
  draw();
  expect(screen.getByRole("banner")).toHaveTextContent("Claude");
  expect(screen.getByRole("banner")).not.toHaveTextContent(/Codex|gpt-x/);
  act(() =>
    useAgentStore.setState(({ summaries }) => ({
      summaries: { s: { ...summaries.s, workingAgent: undefined } },
    })),
  );
  expect(screen.getByRole("banner")).toHaveTextContent("Codex gpt-x");
});

describe("the header", () => {
  const WORKING = "The agent is still working.";
  const ELSEWHERE = "This session is open in another window.";
  type Row = [
    string,
    Partial<Snapshot>,
    Partial<SessionSummary>,
    Record<string, string | null>,
  ];
  it.each<Row>([
    [
      "a finished worktree session",
      {},
      {},
      { Open: null, Discard: null, Keep: null },
    ],
    [
      "a running one",
      { phase: "running" },
      {},
      { Open: null, Discard: WORKING, Keep: WORKING },
    ],
    [
      "one with nothing to keep",
      {},
      { changes: undefined },
      { Open: null, Discard: null, Keep: "There are no changes to keep yet." },
    ],
    [
      "one open elsewhere",
      { heldElsewhere: true },
      {},
      { Open: null, Discard: ELSEWHERE, Keep: ELSEWHERE },
    ],
    ["a kept one", {}, { kept: true }, { Delete: null, "Create PR": null }],
    ...(["keep", "discard", "resume", "halfGone", undefined] as const).map(
      (removingBy): Row => [
        `one whose folder is only partly there (${removingBy})`,
        {},
        { removingSince: NOW, removingBy, changes: undefined },
        { Open: null, Discard: null, Resume: null, Keep: null },
      ],
    ),
    [
      "a plan",
      { ...NO_FOLDER, turns: [turn("t1", [PLAN])] },
      last("plan"),
      { Copy: null, "Create issue": null, Discard: null },
    ],
    [
      "a report",
      { ...NO_FOLDER, turns: [turn("t1", [REPORT])] },
      last("report"),
      { Copy: null, "Save report": null, Discard: null },
    ],
    [
      "a report that was saved, open elsewhere",
      {
        ...NO_FOLDER,
        turns: [turn("t1", [REPORT])],
        heldElsewhere: true,
      },
      {
        ...last("report"),
        links: [{ type: "savedReport", path: "a.md" }],
      },
      { Copy: null, "Save again": ELSEWHERE, Discard: ELSEWHERE },
    ],
    ["one in the user's checkout", CHECKOUT, {}, { Discard: null }],
  ])("ends %s", async (_, state, about, actions) => {
    put("s", state, about);
    draw();
    await counted();
    const buttons = header()
      .getAllByRole("button")
      .filter((one) => one.getAttribute("aria-label") !== "Show panel");
    expect(buttons.map((one) => one.textContent)).toEqual(Object.keys(actions));
    for (const button of buttons) {
      const reason = actions[button.textContent ?? ""];
      if (reason === null)
        expect(button).not.toHaveAttribute("aria-disabled", "true");
      else expect(button).toHaveAccessibleDescription(reason);
    }
  });

  it.each([
    ["resume", "Resume"],
    ["halfGone", "Resume"],
    ["keep", "Keep"],
    [undefined, "Keep"],
  ] as const)(
    "leads out of a folder that is only partly there (%s) by %s",
    (removingBy, main) => {
      put("s", {}, { removingSince: NOW, removingBy, changes: undefined });
      draw();
      for (const name of ["Resume", "Keep"]) {
        const button = header().getByRole("button", { name });
        if (name === main) expect(button).toHaveClass("bg-primary");
        else expect(button).not.toHaveClass("bg-primary");
      }
    },
  );

  it("offers one plain Keep where the folder is only partly there", () => {
    const commit = { type: "commit" as const, hash: "b" };
    put("arm", {}, { groupId: "g" }, { active: false });
    put(
      "s",
      {
        turns: [
          turn("t1", [], { checkpoint: commit }),
          turn("t2", [], { checkpoint: commit }),
        ],
      },
      { groupId: "g", removingSince: NOW },
    );
    draw();
    expect(header().getByRole("button", { name: "Keep" })).not.toHaveAttribute(
      "aria-haspopup",
    );
  });

  it("lets a side chat that works hold Keep and Discard there, and not Resume", async () => {
    const chat = (phase: Phase) =>
      put(
        "chat",
        {
          record: { ...snapshot("chat").record, workspace: NO_WORKSPACE },
          phase,
        },
        { links: [{ type: "sideOf", sessionId: "s" }], phase },
        { active: false },
      );
    chat("running");
    put("s", {}, { removingSince: NOW });
    draw();
    const held = () =>
      ["Discard", "Resume", "Keep"].map((name) =>
        header().getByRole("button", { name }).getAttribute("aria-disabled"),
      );
    expect(held()).toEqual(["true", null, "true"]);
    chat("idle");
    await waitFor(() => expect(held()).toEqual([null, null, null]));
  });

  it.each([
    [
      "works",
      { phase: "running" as const },
      "A side chat of this session is still working. Stop it first.",
    ],
    [
      "another window holds",
      { heldElsewhere: true },
      "A side chat of this session is in use in another GitDesktop window.",
    ],
  ])("lets a side chat that %s hold Delete alone", (_, how, why) => {
    const { record } = snapshot("chat");
    put(
      "chat",
      { record: { ...record, workspace: NO_WORKSPACE } },
      { links: [{ type: "sideOf", sessionId: "s" }], ...how },
      { active: false },
    );
    put("s", {}, { kept: true });
    draw();
    expect(
      header().getByRole("button", { name: "Delete" }),
    ).toHaveAccessibleDescription(why);
    expect(isLive("agent-delete-session")).toBe(false);
    expect(isLive("agent-resume-session")).toBe(true);
    expect(
      header().getByRole("button", { name: "Create PR" }),
    ).not.toHaveAttribute("aria-disabled");
  });

  it("holds all of them while the engine is still at it, by what it does", () => {
    // As after a reload: nothing was pressed on this page.
    put(
      "s",
      {},
      { removingSince: NOW, removingBy: "keep", phase: "committing" },
    );
    draw();
    for (const name of ["Discard", "Resume", "Keep"])
      expect(
        header().getByRole("button", { name }),
      ).toHaveAccessibleDescription("Keeping…");
    expect(screen.getByRole("banner")).toHaveTextContent("Keeping");
    expect(screen.getByRole("banner")).not.toHaveTextContent("stopped");
  });

  it("puts Keep, Resume and Discard into the palette for a cut-off one", async () => {
    put("s", {}, { removingSince: NOW, changes: undefined });
    draw();
    await counted();
    for (const id of [
      "agent-keep-session",
      "agent-resume-session",
      "agent-discard-session",
    ] as const)
      expect(isLive(id)).toBe(true);
    put("s", {}, { changes: undefined });
    await waitFor(() => expect(isLive("agent-resume-session")).toBe(false));
    expect(isLive("agent-keep-session")).toBe(false);
  });

  it("offers Resume in the header and the palette once the folder was found missing", async () => {
    const commit = { type: "commit" as const, hash: "b" };
    put("s", {
      turns: [
        turn("t1", [], { checkpoint: commit }),
        turn("t2", [], { checkpoint: commit }),
      ],
    });
    draw();
    expect(isLive("agent-resume-session")).toBe(false);
    act(() => useGoneFolders.setState({ paths: new Set(["C:/worktrees/s"]) }));
    header().getByRole("button", { name: "Resume" });
    await waitFor(() => expect(isLive("agent-resume-session")).toBe(true));
    // There is nowhere to make one commit of several: Keep has no menu of ways.
    expect(header().getByRole("button", { name: "Keep" })).not.toHaveAttribute(
      "aria-haspopup",
    );
    act(() => dispatchAction("agent-resume-session"));
    await waitFor(() => expect(useAgentStore.getState().busy.s).toBe("resume"));
    act(() => useGoneFolders.setState({ paths: new Set() }));
  });

  it("says what the session is and how it does", () => {
    put(
      "s",
      { phase: "running" },
      { title: "Fix it", since: NOW - 108_000, costUsd: 0.04 },
    );
    draw();
    header().getByRole("heading", { level: 1, name: "Fix it" });
    header().getByText("gd/session/s");
    header().getByText("$0.040");
    expect(screen.getByRole("banner").textContent).toMatch(/Working, 1m 4\ds/);
  });

  it("names the agent where there is no branch", () => {
    put("s", NO_FOLDER, { agent: "codex", model: "gpt-6" });
    draw();
    header().getByText("Codex gpt-6");
    header().getByText("Read only so far");
  });

  it("offers the ways to keep several commits, and the other arms", async () => {
    const commit = { type: "commit" as const, hash: "b" };
    for (const id of ["arm-1", "arm-2"])
      put(id, {}, { groupId: "g" }, { active: false });
    put(
      "s",
      {
        turns: [
          turn("t1", [], { checkpoint: commit }),
          turn("t2", [], { checkpoint: commit }),
        ],
      },
      { groupId: "g" },
    );
    const { user } = draw();
    await user.click(header().getByRole("button", { name: "Keep" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((one) => one.textContent)).toEqual([
      "Keep as one commit",
      "Keep all 2 commits",
      "Keep and discard 2 others",
    ]);
    await user.click(items[2]);
    const asked = within(await screen.findByRole("dialog"));
    asked.getByText("Keep this one and discard 2 others?");
    asked.getByText(
      /throwing away their work[.] A session that still works stays/,
    );
    await user.click(asked.getByRole("button", { name: "Cancel" }));
    expect(callsOf("keepSession")).toEqual([]);
  });

  it("asks before every way to keep when it deletes what git ignores", async () => {
    const commit = { type: "commit" as const, hash: "b" };
    fake.ignored = async () => ({ names: ["draft.local"], more: 0 });
    put("arm", {}, { groupId: "g" }, { active: false });
    put(
      "s",
      {
        turns: [
          turn("t1", [], { checkpoint: commit }),
          turn("t2", [], { checkpoint: commit }),
        ],
      },
      { groupId: "g" },
    );
    const { user } = draw();
    const refuse = async () => {
      const asked = within(await screen.findByRole("dialog"));
      asked.getByText(/draft[.]local/);
      await user.click(asked.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };
    for (const name of [
      "Keep as one commit",
      "Keep all 2 commits",
      "Keep and discard 1 other",
    ]) {
      await user.click(header().getByRole("button", { name: "Keep" }));
      await user.click(await screen.findByRole("menuitem", { name }));
      await refuse();
    }
    for (const id of [
      "agent-keep-one-commit",
      "agent-keep-all-commits",
      "agent-keep-discard-others",
    ] as const) {
      act(() => void dispatchAction(id));
      await refuse();
    }
    expect(callsOf("keepSession")).toEqual([]);
  });

  it.each([1200, 640])(
    "opens the choices of Keep by its shortcut, on the first one, at %i px",
    async (width) => {
      size.width = width;
      git.count.mockResolvedValue(3);
      put("s", {
        turns: [turn("t1", [], { checkpoint: { type: "commit", hash: "b" } })],
      });
      const { user } = draw();
      await waitFor(() => expect(isLive("agent-keep-one-commit")).toBe(true));
      for (let times = 0; times < 2; times++) {
        act(() => void dispatchAction("agent-keep-session"));
        const one = await screen.findByRole("menuitem", {
          name: "Keep as one commit",
        });
        await waitFor(() => expect(one).toHaveFocus());
        await user.keyboard("{ArrowDown}");
        expect(
          screen.getByRole("menuitem", { name: "Keep all 3 commits" }),
        ).toHaveFocus();
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      }
    },
  );

  it("counts the commits an agent made itself, several in one turn", async () => {
    git.count.mockResolvedValue(3);
    put("s", {
      turns: [turn("t1", [], { checkpoint: { type: "commit", hash: "b" } })],
    });
    const { user } = draw();
    await waitFor(() =>
      expect(header().getByRole("button", { name: "Keep" })).toHaveAttribute(
        "aria-haspopup",
      ),
    );
    await user.click(header().getByRole("button", { name: "Keep" }));
    await screen.findByRole("menuitem", { name: "Keep all 3 commits" });
    expect(isLive("agent-keep-one-commit")).toBe(true);
    expect(isLive("agent-keep-discard-others")).toBe(false);
  });

  it("holds Keep and its shortcut until the commits are counted", async () => {
    let answer = (_: number) => undefined as void;
    git.count.mockReturnValue(
      new Promise<number>((resolve) => {
        answer = resolve;
      }),
    );
    put("s", { turns: [turn("t1")] });
    draw();
    const keep = () => header().getByRole("button", { name: "Keep" });
    expect(keep()).toHaveAccessibleDescription(
      "Counting the session's commits.",
    );
    expect(isLive("agent-keep-session")).toBe(false);
    act(() => answer(2));
    await waitFor(() => expect(keep()).toHaveAttribute("aria-haspopup"));
    expect(keep()).not.toHaveAttribute("aria-disabled", "true");
    expect(isLive("agent-keep-session")).toBe(true);
  });

  it("shows on Discard that it looks what would go", async () => {
    put("s");
    const { user } = draw();
    await user.click(header().getByRole("button", { name: "Discard" }));
    const button = header().getByRole("button", { name: "Discard" });
    expect(button).toHaveAccessibleDescription("Checking…");
    expect(button).toHaveFocus();
    await user.click(button);
    expect(callsOf("sessionHasWork")).toHaveLength(1);
    await act(() => callsOf("sessionHasWork")[0].resolve(true));
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this session?",
    });
    await user.click(within(prompt).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(button).toHaveFocus());
    expect(button).not.toHaveAttribute("aria-disabled", "true");
  });

  it("offers Keep where the turns undo each other, for the commits as they are", async () => {
    git.count.mockResolvedValue(2);
    git.files.mockResolvedValue([]);
    put("s", {}, { changes: undefined });
    draw();
    await waitFor(() => expect(isLive("agent-keep-session")).toBe(true));
    const button = header().getByRole("button", { name: "Keep" });
    expect(button).not.toHaveAttribute("aria-disabled", "true");
    expect(button).not.toHaveAttribute("aria-haspopup");
  });

  it("says that the side chats of the other arms go too, not its own", async () => {
    for (const id of ["arm-1", "arm-2"])
      put(id, {}, { groupId: "g" }, { active: false });
    for (const [id, sessionId] of [
      ["c1", "arm-1"],
      ["c2", "arm-2"],
      ["c3", "s"],
    ])
      put(
        id,
        {},
        { workspace: NO_WORKSPACE, links: [{ type: "sideOf", sessionId }] },
        { active: false },
      );
    put("s", {}, { groupId: "g" });
    const { user } = draw();
    await user.click(header().getByRole("button", { name: "Keep" }));
    await user.click(
      await screen.findByRole("menuitem", {
        name: "Keep and discard 2 others",
      }),
    );
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "throwing away their work. Their 2 side chats go too. A session that still works stays. This can't be undone.",
    );
  });

  it("says what else goes with the other arms", async () => {
    for (const id of ["arm-1", "arm-2"])
      put(
        id,
        {},
        { groupId: "g", isolation: "container", workspace: worktree(id) },
        { active: false },
      );
    put(
      "k1",
      {},
      {
        workspace: NO_WORKSPACE,
        links: [{ type: "sideOf", sessionId: "arm-1", byAgent: true }],
      },
      { active: false },
    );
    put("s", {}, { groupId: "g" });
    const { user } = draw();
    await user.click(header().getByRole("button", { name: "Keep" }));
    await user.click(
      await screen.findByRole("menuitem", {
        name: "Keep and discard 2 others",
      }),
    );
    await vi.waitFor(() => expect(callsOf("sessionSetAside")).toHaveLength(2));
    await act(async () => {
      await callsOf("sessionSetAside")[0].resolve(["C:/aside/one"]);
      await callsOf("sessionSetAside")[1].reject();
    });
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "What they asked other agents goes too. The repository one of the agents made in its folder, set aside at C:/aside/one, goes too. GitDesktop couldn't check whether the agents left repositories of their own in these sessions' folders. A session that still works stays.",
    );
  });

  describe("while it looks for what the other arms left", () => {
    async function asks() {
      for (const id of ["arm-1", "arm-2"])
        put(
          id,
          {},
          { groupId: "g", isolation: "container", workspace: worktree(id) },
          { active: false },
        );
      put("s", {}, { groupId: "g" });
      const { user } = draw();
      await user.click(header().getByRole("button", { name: "Keep" }));
      await user.click(
        await screen.findByRole("menuitem", {
          name: "Keep and discard 2 others",
        }),
      );
      await vi.waitFor(() =>
        expect(callsOf("sessionSetAside")).toHaveLength(2),
      );
    }
    const answerBoth = () =>
      act(async () => {
        for (const call of callsOf("sessionSetAside")) await call.resolve([]);
      });

    it("counts only the arms that still rest", async () => {
      await asks();
      act(() =>
        put("arm-2", { phase: "running" }, { groupId: "g" }, { active: false }),
      );
      await answerBoth();
      expect(await screen.findByRole("dialog")).toHaveTextContent(
        "Keep this one and discard 1 other?",
      );
    });

    it("asks nothing once the repository changed", async () => {
      await asks();
      const { repoPath } = useUiStore.getState();
      act(() => useUiStore.setState({ repoPath: "C:/repos/other" }));
      await answerBoth();
      expect(screen.queryByRole("dialog")).toBeNull();
      act(() => useUiStore.setState({ repoPath }));
    });
  });

  describe("the base a pull request is proposed for", () => {
    const propose = async (startedFrom?: string) => {
      branches.data = ["main", "develop", "gd/session/x"].map((name) => ({
        name,
      }));
      put(
        "s",
        {},
        { kept: true, workspace: { ...worktree("s"), startedFrom } },
      );
      const { user } = draw();
      await user.click(header().getByRole("button", { name: "Create PR" }));
      return useUiStore.getState().localPrCreate;
    };
    afterEach(() => {
      branches.data = undefined;
    });

    it("is the branch the session was started from", async () => {
      expect(await propose("develop")).toStrictEqual({
        defaultHead: "gd/session/s",
        defaultBase: "develop",
      });
    });

    it.each([
      ["origin/develop", "develop"],
      ["team/fork/main", "main"],
    ])("is the branch here of the same name for %s", async (from, base) => {
      expect(await propose(from)).toStrictEqual({
        defaultHead: "gd/session/s",
        defaultBase: base,
      });
    });

    it.each([
      ["isn't there any more", "gone"],
      ["only ends like one", "feature/main"],
      ["is one of the app's own", "gd/session/x"],
      ["isn't known", undefined],
    ])("is left to the dialog when that branch %s", async (_, from) => {
      expect(await propose(from)).toStrictEqual({
        defaultHead: "gd/session/s",
        defaultBase: undefined,
      });
    });
  });

  it("names who waits among the agents it asked", () => {
    put("s", {}, { last: { outcome: "done", access: "edit" } });
    put(
      "k",
      {},
      {
        agent: "codex",
        phase: "waiting",
        approvals: 1,
        workspace: NO_WORKSPACE,
        links: [{ type: "sideOf", sessionId: "s", byAgent: true }],
      },
      { active: false },
    );
    draw();
    expect(screen.getByRole("banner")).toHaveTextContent("Codex needs you");
  });

  it("offers Create PR and Resume while an agent it asked still works", () => {
    put("s", {}, { kept: true });
    put(
      "k",
      {},
      {
        phase: "running",
        workspace: NO_WORKSPACE,
        links: [{ type: "sideOf", sessionId: "s", byAgent: true }],
      },
      { active: false },
    );
    draw();
    expect(
      header().getByRole("button", { name: "Create PR" }),
    ).not.toHaveAttribute("aria-disabled", "true");
    expect(
      hasEligibleHandler("agent-resume-session", ({ enabled }) => enabled),
    ).toBe(true);
    expect(header().getByRole("button", { name: "Delete" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("copies a report with what was found before it", async () => {
    const early = { ...REPORT, id: "early", title: "First look" } as Item;
    put(
      "s",
      {
        ...NO_FOLDER,
        turns: [
          turn("t1", [early], { prompt: prompt("Where?") }),
          turn("t2", [REPORT]),
        ],
      },
      last("report"),
    );
    const { user } = draw();
    await user.click(header().getByRole("button", { name: "Copy" }));
    const { copyText } = await import("@/lib/clipboard");
    const copied = vi.mocked(copyText).mock.lastCall?.[0] ?? "";
    expect(copied.startsWith("# Why login retries twice\n\n")).toBe(true);
    expect(copied).toContain("> **Asked:** Where?\n\n# First look");
    expect(writeClipboard).toBe(copyText);
  });

  describe("a plan or report in a session with a worktree", () => {
    const names = () =>
      header()
        .getAllByRole("button")
        .map((one) => one.textContent)
        .filter(Boolean);
    const answer = turn("t9", [text("x", "Yes, it is.")]);
    const old = { ...PLAN, id: "o", state: "superseded" } as Item;
    it.each<[string, Snapshot["turns"], string[]]>([
      ["a plan", [turn("t1", [PLAN])], ["Create issue"]],
      ["a report", [turn("t1", [REPORT])], ["Save report"]],
      [
        "a plan before a plain answer",
        [turn("t1", [PLAN]), answer],
        ["Create issue"],
      ],
      [
        "a report before a plain answer",
        [turn("t1", [REPORT]), answer],
        ["Save report"],
      ],
      [
        "a report after a plan",
        [turn("t1", [PLAN]), turn("t2", [REPORT])],
        ["Save report"],
      ],
      ["a plan that was replaced", [turn("t1", [old])], []],
      [
        "a plan that was taken back",
        [turn("t1", [PLAN], { hidden: true })],
        [],
      ],
      ["a plan still being written", [running("t1", [PLAN])], []],
    ])("keeps its actions beside Discard and Keep: %s", (_, turns, own) => {
      put("s", { turns });
      draw();
      expect(names()).toEqual(["Open", ...own, "Discard", "Keep"]);
    });

    it("stays without one too after a plain answer", () => {
      put("s", { ...NO_FOLDER, turns: [turn("t1", [PLAN]), answer] }, last());
      draw();
      expect(names()).toEqual(["Copy", "Create issue", "Discard"]);
    });

    it("is in the narrow menu", async () => {
      size.width = 640;
      put("s", { turns: [turn("t1", [REPORT]), answer] });
      const { user } = draw();
      await user.click(header().getByRole("button", { name: "More actions" }));
      const items = await screen.findAllByRole("menuitem");
      expect(items.map((one) => one.textContent)).toEqual([
        "Save report",
        "Discard",
        "Keep",
      ]);
    });
  });

  describe("saving a report", () => {
    const save = async () => {
      put("s", { ...NO_FOLDER, turns: [turn("t1", [REPORT])] }, last("report"));
      const { user } = draw();
      const button = () =>
        header().getByRole("button", { name: "Save report" });
      await user.click(button());
      return button;
    };

    it("writes it into the repository, says where, and keeps the way", async () => {
      const told = vi.spyOn(toast, "success");
      const button = await save();
      expect(button()).toHaveAccessibleDescription("Saving the report…");
      const [call] = callsOf("saveReport");
      expect(call.args).toEqual([
        REPO,
        ".gitdesktop/research",
        "why-login-retries-twice",
        expect.stringMatching(/^# Why login retries twice\n\n/),
      ]);
      await act(() => call.resolve(".gitdesktop/research/why.md"));
      expect(told).toHaveBeenCalledWith("Saved to .gitdesktop/research/why.md");
      expect(callsOf("configureSession").map(({ args }) => args)).toEqual([
        ["s", { savedReport: ".gitdesktop/research/why.md" }],
      ]);
    });

    it("keeps no way to a file that wasn't written", async () => {
      vi.spyOn(toast, "error").mockReturnValue(1);
      await save();
      await act(() => callsOf("saveReport")[0].reject());
      expect(callsOf("configureSession")).toEqual([]);
    });
  });

  it("makes an issue of the plan that counts", async () => {
    const old = { ...PLAN, id: "o", title: "Old", state: "superseded" } as Item;
    put("s", { ...NO_FOLDER, turns: [turn("t1", [PLAN, old])] }, last("plan"));
    forge.data = { provider: "gitlab" };
    const { user } = draw();
    const open = () =>
      user.click(header().getByRole("button", { name: "Create issue" }));
    await open();
    await user.click(
      await screen.findByRole("menuitem", { name: "Local issue" }),
    );
    await screen.findByText(
      "New local issue: Keep drafts on this device until they sync",
    );
    await open();
    await user.click(
      await screen.findByRole("menuitem", { name: "GitLab issue" }),
    );
    await waitFor(() =>
      expect(useUiStore.getState().pendingIssueDraft?.title).toBe(
        "Keep drafts on this device until they sync",
      ),
    );
    expect(useUiStore.getState().repoTab).toBe("issues");
  });

  it("answers the palette exactly when its buttons do", async () => {
    const live = () =>
      (
        [
          "agent-keep-session",
          "agent-discard-session",
          "agent-resume-session",
          "agent-delete-session",
          "agent-create-pr",
        ] as const
      ).filter((id) => hasEligibleHandler(id, ({ enabled }) => enabled));
    put("s");
    draw();
    await counted();
    expect(live()).toEqual(["agent-keep-session", "agent-discard-session"]);
    act(() => put("s", { phase: "running" }));
    expect(live()).toEqual([]);
    act(() => put("s", {}, { kept: true }));
    expect(live()).toEqual([
      "agent-resume-session",
      "agent-delete-session",
      "agent-create-pr",
    ]);
    await act(async () => void dispatchAction("agent-create-pr"));
    expect(useUiStore.getState().localPrCreate).toEqual({
      defaultHead: "gd/session/s",
    });
  });
});

describe("two panes", () => {
  it("stand side by side from 900 px, one at a time below", () => {
    put("s", {}, { changes: { files: 2, additions: 1, deletions: 1 } });
    size.width = 900;
    draw();
    screen.getByRole("region", { name: "Panel changes" });
    expect(box()).toBeVisible();
    expect(screen.queryByRole("tablist")).toBeNull();
    resize(899);
    expect(screen.queryByRole("region", { name: /^Panel/ })).toBeNull();
    expect(screen.getAllByRole("tab").map((one) => one.textContent)).toEqual([
      "Conversation ",
      "Changes 2 2 files",
      "Terminal ",
    ]);
  });

  it("show the conversation alone until the width is known", () => {
    put("s");
    size.width = null;
    draw();
    expect(box()).toBeVisible();
    expect(screen.queryByRole("region", { name: /^Panel/ })).toBeNull();
  });

  it("keep the conversation while another shows, and count what asks", async () => {
    put("s", { phase: "running", turns: [running("t1")] });
    size.width = 700;
    const { user } = draw();
    const before = box();
    await user.click(tab(/^Changes/));
    expect(before.isConnected).toBe(true);
    expect(before).not.toBeVisible();
    expect(panelProps().hideTabs).toBe(true);
    await send("s", { kind: "requestOpened", request: approval("a") });
    tab("Conversation 1 needs your answer");
    await user.click(tab(/^Conversation/));
    expect(box()).toBe(before);
    expect(before).toBeVisible();
    tab("Conversation");
  });

  it("move with the arrow keys", async () => {
    put("s");
    size.width = 700;
    const { user } = draw();
    act(() => tab(/^Conversation/).focus());
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(tab(/^Changes/));
  });

  it("belong to the session: another one opens on its conversation", async () => {
    put("b", {}, {}, { active: false });
    put("a");
    size.width = 700;
    const { user, unmount } = draw();
    await user.click(tab(/^Terminal/));
    screen.getByRole("region", { name: "Panel terminal" });
    const go = (id: string) =>
      act(() => useAgentStore.setState({ activeId: id }));
    go("b");
    expect(screen.queryByRole("region", { name: /^Panel/ })).toBeNull();
    expect(box()).toBeVisible();
    await user.click(tab(/^Changes/));
    go("a");
    screen.getByRole("region", { name: "Panel terminal" });
    // The settings take the whole screen away.
    unmount();
    draw();
    screen.getByRole("region", { name: "Panel terminal" });
    go("b");
    screen.getByRole("region", { name: "Panel changes" });
  });

  it("name subagents only when there are some", () => {
    put("s", {
      turns: [
        turn("t1", [
          { type: "subagent", id: "a", name: "Explorer", status: "done" },
        ]),
      ],
    });
    size.width = 700;
    draw();
    tab("Subagents");
  });

  it("open at the diff a step names, a new target each time", async () => {
    put("s", { turns: [turn("t1", [edit("src/a.ts")])] });
    const { user } = draw();
    await user.click(screen.getByRole("button", { name: "Close panel" }));
    expect(screen.queryByRole("region", { name: /^Panel/ })).toBeNull();
    const view = screen.getByRole("button", { name: "View diff of src/a.ts" });
    await user.click(view);
    const first = panelProps().target;
    expect(first).toMatchObject({ path: "src/a.ts", turnId: "t1" });
    await user.click(view);
    expect(panelProps().target).not.toBe(first);
  });

  it("come back after a close, from the header or the keyboard", async () => {
    put("s");
    const { user } = draw();
    await user.click(screen.getByRole("button", { name: "Close panel" }));
    await user.click(header().getByRole("button", { name: "Show panel" }));
    screen.getByRole("region", { name: "Panel changes" });
    act(() => void dispatchAction("agent-toggle-view"));
    expect(screen.queryByRole("region", { name: /^Panel/ })).toBeNull();
    act(() => void dispatchAction("agent-toggle-terminal"));
    screen.getByRole("region", { name: "Panel terminal" });
    expect(panel.terminals).toEqual(["s"]);
  });

  it("show and hide the subagents by a shortcut, where there is a tab for them", async () => {
    put("s");
    const { unmount } = draw();
    act(() => void dispatchAction("agent-toggle-subagents"));
    screen.getByRole("region", { name: "Panel subagents" });
    act(() => void dispatchAction("agent-toggle-subagents"));
    expect(screen.queryByRole("region", { name: /^Panel/ })).toBeNull();
    unmount();
    size.width = 700;
    draw();
    expect(isLive("agent-toggle-subagents")).toBe(false);
  });

  it("give the message box the focus by a shortcut", () => {
    put("s");
    draw();
    act(() => screen.getByRole("button", { name: "Maximize" }).focus());
    act(() => void dispatchAction("agent-focus-composer"));
    expect(box()).toHaveFocus();
  });

  it("give way to the message box when it is asked for from behind the panel", async () => {
    put("s");
    const { user } = draw();
    const hidden = box();
    await user.click(screen.getByRole("button", { name: "Maximize" }));
    expect(hidden).not.toBeVisible();
    act(() => void dispatchAction("agent-focus-composer"));
    expect(box()).toBeVisible();
    expect(box()).toHaveFocus();
    expect(panelProps().maximized).toBe(false);
    screen.getByRole("region", { name: "Panel changes" });
    resize(700);
    await user.click(tab(/^Changes/));
    expect(hidden).not.toBeVisible();
    act(() => void dispatchAction("agent-focus-composer"));
    expect(box()).toBeVisible();
    expect(box()).toHaveFocus();
    expect(screen.queryByRole("region", { name: /^Panel/ })).toBeNull();
    // Another change of the panel takes the focus nowhere.
    await user.click(tab(/^Changes/));
    expect(tab(/^Changes/)).toHaveFocus();
  });

  it("offer no way to a message box that isn't there", () => {
    put("s");
    useAgentStore.setState({ open: {}, openErrors: { s: new Error("x") } });
    draw();
    expect(isLive("agent-focus-composer")).toBe(false);
    act(() => put("s"));
    expect(isLive("agent-focus-composer")).toBe(true);
    act(() => useAgentStore.setState({ activeId: null }));
    expect(isLive("agent-focus-composer")).toBe(true);
  });

  it("keep Stop within reach of the palette while the panel hides the box", async () => {
    put("s", { phase: "running", turns: [running("t1")] });
    const { user } = draw();
    await user.click(screen.getByRole("button", { name: "Maximize" }));
    expect(isLive("agent-stop-session")).toBe(true);
    act(() => void dispatchAction("agent-stop-session"));
    expect(callsOf("stopSession").map(({ args }) => args)).toEqual([["s"]]);
    act(() => put("s"));
    expect(isLive("agent-stop-session")).toBe(false);
  });

  it("leave a session without a folder to its conversation", () => {
    put("s", NO_FOLDER);
    draw();
    expect(screen.queryByRole("region", { name: /^Panel/ })).toBeNull();
    header().getByRole("button", { name: "Show panel" });
  });

  it("give the panel the whole width when it is maximized", async () => {
    put("s");
    const { user } = draw();
    const before = box();
    await user.click(screen.getByRole("button", { name: "Maximize" }));
    expect(panelProps().maximized).toBe(true);
    expect(before).not.toBeVisible();
    await user.click(screen.getByRole("button", { name: "Maximize" }));
    expect(box()).toBeVisible();
  });

  it("fold the header's actions into a menu when narrow", async () => {
    put("s", { phase: "running" });
    size.width = 700;
    const { user } = draw();
    header().getByRole("button", { name: "Open" });
    expect(header().queryByRole("button", { name: "Keep" })).toBeNull();
    await user.click(header().getByRole("button", { name: "More actions" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((one) => one.textContent)).toEqual([
      "Stop",
      "Discard (still working)",
      "Keep (still working)",
    ]);
    await user.click(items[0]);
    await waitFor(() => expect(callsOf("stopSession")).toHaveLength(1));
  });
});

describe("focus", () => {
  it("goes to the strip when the panel leaves with it", () => {
    put("s");
    draw();
    act(() => screen.getByRole("button", { name: "Maximize" }).focus());
    resize(700);
    expect(document.activeElement).toBe(tab("Conversation"));
  });

  it("goes to the strip when the conversation hides with it", async () => {
    put("s");
    size.width = 700;
    draw();
    act(() => box().focus());
    act(() => void dispatchAction("agent-toggle-view"));
    expect(document.activeElement).toBe(tab(/^Changes/));
  });

  it("stays put when the window narrows around it", () => {
    put("s");
    draw();
    act(() => box().focus());
    resize(700);
    expect(document.activeElement).toBe(box());
  });

  it("goes to the box when the panel closes with it", async () => {
    put("s");
    const { user } = draw();
    await user.click(screen.getByRole("button", { name: "Close panel" }));
    expect(document.activeElement).toBe(box());
  });

  it("goes to the new session's box when it was in the old one", async () => {
    put("b", {}, {}, { active: false });
    put("a");
    draw();
    act(() => box().focus());
    act(() => useAgentStore.setState({ activeId: "b" }));
    screen.getByTestId("composer b");
    expect(document.activeElement).toBe(box());
  });

  it("waits for the new session to load", async () => {
    put("a");
    draw();
    act(() => box().focus());
    act(() => useAgentStore.setState({ activeId: "b" }));
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    act(() => put("b"));
    expect(document.activeElement).toBe(box());
  });

  it("stays outside the screen when it was there", () => {
    put("b", {}, {}, { active: false });
    put("a");
    drawPart(
      <>
        <button type="button">A row</button>
        <AgentScreen repoPath={REPO} />
      </>,
    );
    const row = screen.getByRole("button", { name: "A row" });
    act(() => row.focus());
    act(() => useAgentStore.setState({ activeId: "b" }));
    expect(document.activeElement).toBe(row);
  });
});

describe("what is said aloud", () => {
  const ended = {
    kind: "turnEnded",
    turnId: "t1",
    outcome: "done",
  } as const;

  it("is a request that comes in, not one that was there", async () => {
    put("s", {
      phase: "waiting",
      turns: [running("t1")],
      requests: [approval("a")],
    });
    draw();
    expect(said()).toBe("");
    await send("s", {
      kind: "requestOpened",
      request: approval("b", { title: "Claude wants to go online" }),
    });
    expect(said()).toBe(
      "Claude wants to go online. Needs your answer. 2 requests are open.",
    );
  });

  it("names the agent that asks, with another one picked", async () => {
    const { record } = snapshot("s");
    put("s", {
      phase: "running",
      turns: [running("t1")],
      record: { ...record, agent: "codex" },
    });
    draw();
    await send("s", {
      kind: "requestOpened",
      request: question("q", [subQuestion("one"), subQuestion("two")], {
        turnId: "t1",
      }),
    });
    expect(said()).toBe("Claude has 2 questions. Needs your answer.");
  });

  it("changes for a request that asks the same again", async () => {
    put("s", { phase: "running", turns: [running("t1")] });
    draw();
    const ask = async (id: string) => {
      await send("s", {
        kind: "requestOpened",
        request: approval(id, { title: "Run this command?" }),
      });
      return said();
    };
    const first = await ask("a");
    expect(first).toBe("Run this command? Needs your answer.");
    const close = (requestId: string) =>
      send("s", { kind: "requestClosed", requestId, by: "user" });
    await close("a");
    const second = await ask("b");
    expect(second).not.toBe(first);
    expect(second?.trim()).toBe(first);
    await close("b");
    expect(await ask("c")).toBe(first);
  });

  it("is how many came at once", async () => {
    put("s", { phase: "running", turns: [running("t1")] });
    draw();
    await act(async () => {
      const both = [approval("a"), approval("b", { title: "Go online?" })];
      useAgentStore.setState((s) => ({
        open: { ...s.open, s: { ...s.open.s, requests: both } },
      }));
    });
    expect(said()).toBe(
      "2 requests need your answer. The first: Claude wants to install a package",
    );
  });

  it("is how a turn ended, once its changes are saved", async () => {
    put("s", { phase: "running", turns: [running("t1")] });
    draw();
    await send("s", ended);
    expect(said()).toBe("");
    await send(
      "s",
      { kind: "phaseChanged", phase: "committing" },
      {
        kind: "checkpointed",
        turnId: "t1",
        checkpoint: { type: "commit", hash: "b", files: 3 },
      },
    );
    expect(said()).toBe("Committed 3 files");
    await send("s", { kind: "turnStarted", turn: running("t2") });
    expect(said()).toBe("");
  });

  it("warns with the end of a turn that changed guarded files", async () => {
    put("s", { phase: "running", turns: [running("t1")] });
    draw();
    const checkpointed = {
      kind: "checkpointed",
      turnId: "t1",
      checkpoint: { type: "commit", hash: "b", files: 3 },
    } as const;
    const note = {
      kind: "itemUpserted",
      turnId: "t1",
      item: { type: "note", id: "g", code: "guardedFiles", text: "Long one." },
    } as const;
    const WARNED =
      "Committed 3 files. This turn changed files that can start programs.";
    await send("s", ended, checkpointed);
    expect(said()).toBe("Committed 3 files");
    // The engine logs it right behind the checkpoint.
    await send("s", note);
    expect(said()).toBe(WARNED);
    await send("s", { kind: "turnStarted", turn: running("t2") });
    expect(said()).toBe("");
    // Named again with other files, it isn't said again.
    await send("s", { ...note, item: { ...note.item, text: "Longer." } });
    expect(said()).toBe("");
    // And one that is there by the time the turn has settled.
    await send("s", { ...note, turnId: "t2", item: { ...note.item, id: "h" } });
    await send("s", { ...ended, turnId: "t2" });
    await send("s", { ...checkpointed, turnId: "t2" });
    expect(said()).toBe(WARNED);
  });

  it("says each warning a turn ends with, one that comes later too", async () => {
    put("s", { phase: "running", turns: [running("t1")] });
    draw();
    const note = (code: string) =>
      ({
        kind: "itemUpserted",
        turnId: "t1",
        item: { type: "note", id: code, code, text: "Long one." },
      }) as const;
    await send("s", note("unsavedNames"), ended, {
      kind: "checkpointed",
      turnId: "t1",
      checkpoint: { type: "commit", hash: "b", files: 3 },
    });
    const FIRST = "Committed 3 files. Some files couldn't be saved.";
    expect(said()).toBe(FIRST);
    await send("s", note("fresh"));
    expect(said()).toBe(FIRST);
    await send("s", note("guardedUnchecked"));
    expect(said()).toBe(
      `${FIRST} GitDesktop couldn't check the files that can start programs.`,
    );
    await send("s", note("guardedFiles"));
    expect(said()).toBe(
      `${FIRST} This turn changed files that can start programs. GitDesktop couldn't check every file that can start programs, so there may be more.`,
    );
  });

  it("is the end of a turn that saves nothing", async () => {
    put("s", { phase: "running", turns: [running("t1")] });
    draw();
    await send("s", { ...ended, outcome: "stopped" });
    await send("s", { kind: "phaseChanged", phase: "idle" });
    expect(said()).toBe("Stopped");
  });

  it("is why the queue waits", async () => {
    put("s", { turns: [turn("t1")] });
    draw();
    await send("s", {
      kind: "queueChanged",
      queue: [{ id: "q", at: NOW, prompt: prompt("Next") }],
      paused: "limit",
    });
    expect(said()).toBe("The queue waits because the agent hit a usage limit.");
  });

  it("is never what the agent writes, nor a turn that had ended", async () => {
    put("s", {
      phase: "running",
      turns: [turn("t0"), running("t1", [text("x", "Hi", false)])],
    });
    draw();
    for (let i = 0; i < 50; i++)
      await send("s", {
        kind: "itemDelta",
        turnId: "t1",
        itemId: "x",
        field: "text",
        text: ` ${i}`,
      });
    expect(said()).toBe("");
    const words = screen.getByText(/^Hi 0/);
    expect(words.closest("[aria-live], [role=status], [role=log]")).toBeNull();
  });
});

describe("sessions", () => {
  it("never mix: the other one's turns go with its header", () => {
    put(
      "b",
      { turns: [turn("t", [read("b.ts")], { prompt: prompt("Of B") })] },
      { title: "B" },
      { active: false },
    );
    put(
      "a",
      { turns: [turn("t", [read("a.ts")], { prompt: prompt("Of A") })] },
      { title: "A" },
    );
    draw();
    screen.getByText("Of A");
    act(() => useAgentStore.setState({ activeId: "b" }));
    header().getByRole("heading", { name: "B" });
    screen.getByText("Of B");
    expect(screen.queryByText("Of A")).toBeNull();
  });

  it("show the box that starts one when none is picked", () => {
    draw();
    screen.getByTestId("composer null");
    expect(screen.queryByRole("banner")).toBeNull();
  });

  it("show a frame while one loads", () => {
    put("s");
    useAgentStore.setState({ open: {} });
    draw();
    header().getByRole("heading", { level: 1 });
    screen.getByText("Loading the conversation…");
    expect(document.querySelector("[aria-busy=true]")).not.toBeNull();
  });

  it("say why one couldn't be opened, and try again", () => {
    put("s");
    useAgentStore.setState({
      open: {},
      openErrors: { s: { kind: "io", message: "The file is locked." } },
    });
    draw();
    screen.getByText("This session couldn't be opened.");
    screen.getByText("The file is locked.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    screen.getByText("Loading the conversation…");
    expect(useAgentStore.getState().openErrors).toEqual({});
  });
});

describe("a toast", () => {
  it("stays above the message box while a session shows", async () => {
    vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([
      {},
    ] as unknown as DOMRectList);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const top = this.hasAttribute("data-agent-dock")
          ? window.innerHeight - 150
          : 0;
        return new DOMRect(0, top, 600, 150);
      },
    );
    put("s", { turns: [turn("t1")] });
    const { unmount } = draw();
    expect(toastClearance()).toBe(150 + TOAST_BAR_GAP);
    unmount();
    expect(toastClearance()).toBe(0);
    vi.restoreAllMocks();
  });
});

describe("behind another tab", () => {
  it("takes no focus back when it shows again", () => {
    put("s");
    const { rerender } = render(<Tabs active />);
    act(() => screen.getByRole("button", { name: "Maximize" }).focus());
    rerender(<Tabs active={false} />);
    const other = screen.getByRole("button", { name: "Another tab" });
    act(() => other.focus());
    rerender(<Tabs active />);
    expect(document.activeElement).toBe(other);
  });
});

const client = new QueryClient();
function Tabs({ active }: { active: boolean }) {
  return (
    <QueryClientProvider client={client}>
      <button type="button">Another tab</button>
      <TabPanel active={active}>
        <AgentScreen repoPath={REPO} />
      </TabPanel>
    </QueryClientProvider>
  );
}
