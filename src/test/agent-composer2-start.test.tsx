import "./fixtures/agent/composer-mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspacePick } from "@/features/agent/composer/Workspace";
import type {
  NewSession,
  PageEvent,
  Permission,
  Trigger,
  Turn,
} from "@/features/agent/contract";
import { AGENTS_ID } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { useContainerStatus } from "@/lib/ai/sandbox-queries";
import type { AppSettings } from "@/lib/settings/api";
import { useUiStore } from "@/lib/stores/ui";
import { composerClient, SERVERS } from "./fixtures/agent/composer-client";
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
} from "./fixtures/agent/composer-harness";
import {
  able,
  ISSUE,
  noteOf,
  planSession,
  researchSession,
  running,
  session,
  unable,
} from "./fixtures/agent/composer-sessions";
import { callsOf, fake } from "./fixtures/agent/store-harness";
import { REPO } from "./fixtures/agent/summaries";
import { holdExitAnimations } from "./hold-exit-animations";
import { unmockedCommands } from "./setup";

// Each popup costs a good part of a second, and more on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

describe("a permission picked for Edit, once the form leaves it", () => {
  const made = () => sent("createSession")[0][0] as NewSession;
  const arm = { agent: "codex" as const, model: "", effort: "" };

  it.each([
    ["full", undefined],
    ["askAll", "askAll"],
    ["auto", "auto"],
  ] as const)("%s", async (permission, stays) => {
    const { user } = await drawComposer();
    setDraft(NEW, {
      start: { permission, compareWith: [{ ...arm, permission }] },
    });
    await press(user, "Plan");
    expect(draftOf(NEW)?.start?.permission).toBe(stays);
    expect(draftOf(NEW)?.start?.compareWith?.[0].permission).toBe(stays);
    await user.type(box(), "Do it{Enter}");
    expect(made()).toMatchObject({
      access: "plan",
      permission: stays ?? "editFreely",
    });
  });

  it("is left behind too when something else changes the level", async () => {
    const { user } = await drawComposer();
    setDraft(NEW, { start: { permission: "full", access: "plan" } });
    await user.type(box(), "Do it{Enter}");
    expect(made().permission).toBe("editFreely");
  });
});

/** Sends the form and answers what the backend would have got. */
async function started(user: UserEvent): Promise<NewSession> {
  setDraft(NEW, { text: "Do it" });
  await press(user, "Start");
  return sent("createSession")[0][0] as NewSession;
}
const pickAgent = async (user: UserEvent, name: string) => {
  await user.click(button(/^Agent and model/));
  await user.click(await screen.findByRole("combobox", { name: "Agent" }));
  await user.click(await screen.findByRole("option", { name }));
  await act(flush);
};
const askedFor = () => sent("agentCapabilities");

describe("what a new session starts with", () => {
  it("follows the defaults while nothing is picked", async () => {
    const { user } = await drawComposer();
    expect(await started(user)).toEqual({
      repoPath: "C:/repos/shop",
      prompt: { text: "Do it", attachments: [], comments: [], context: [] },
      access: "edit",
      permission: "editFreely",
      researchStyle: undefined,
      agent: "claude",
      model: "",
      effort: "",
      isolation: "host",
      workspace: { mode: "worktree", from: "main" },
      mcpServers: null,
      links: [],
      groupId: undefined,
      draftId: expect.any(String),
    });
  });

  it("takes the agent and the place from Settings", async () => {
    const { user } = await drawComposer([], {
      settings: { defaultAgent: "codex", agentIsolation: "container" },
    });
    expect(await started(user)).toMatchObject({
      agent: "codex",
      isolation: "container",
    });
  });

  it.each<[Permission[], Permission]>([
    [["askAll", "editFreely", "full"], "editFreely"],
    [["askAll", "full"], "askAll"],
  ])("with %j on offer it starts at %s", async (permissions, permission) => {
    fake.answers.agentCapabilities = able({ permissions });
    const { user } = await drawComposer();
    expect((await started(user)).permission).toBe(permission);
  });

  it.each<[Permission | undefined, Permission[], RegExp]>([
    [undefined, ["full"], /nothing as strict as “Accept edits”/],
    ["askAll", ["editFreely", "full"], /as strict as “Manual”/],
  ])(
    "with %s wanted and only %j on offer it waits for a pick",
    async (wanted, permissions, why) => {
      fake.answers.agentCapabilities = able({ permissions });
      const { user } = await drawComposer();
      setDraft(NEW, { text: "Do it", start: { permission: wanted } });
      expect(button("Start")).toHaveAccessibleDescription(why);
      expect(screen.getAllByText(why)[0]).toBeVisible();
      expect(button("Permission: Pick a permission")).toBeVisible();
      await user.type(box(), "{Enter}");
      expect(sent("createSession")).toEqual([]);
      await press(user, "Use “Never asks”");
      expect(button("Permission: Never asks")).toBeVisible();
      expect((await started(user)).permission).toBe("full");
    },
  );

  it("asks for no permission before it edits, and keeps the suggested one", async () => {
    fake.answers.agentCapabilities = able({ permissions: ["full"] });
    const { user } = await drawComposer();
    await user.click(button("Plan"));
    await act(flush);
    expect(await started(user)).toMatchObject({
      access: "plan",
      permission: "editFreely",
    });
  });

  it("sends each pick, and keeps only those in the draft", async () => {
    const { user } = await drawComposer();
    await pickAgent(user, "Codex");
    await user.keyboard("{Escape}");
    await pickIn(user, /^Permission/, /Never asks/);
    await pickIn(user, /^Where it edits/, /Current checkout/);
    await user.click(button("Tools: 3 tools"));
    await user.click(screen.getByRole("checkbox", { name: "browser" }));
    expect(draftOf(NEW).start).toEqual({
      agent: "codex",
      model: "",
      permission: "full",
      workspace: { mode: "checkout" },
      mcpServers: [AGENTS_ID, "github"],
    });
    await user.keyboard("{Escape}");
    expect(await started(user)).toMatchObject({
      agent: "codex",
      permission: "full",
      workspace: { mode: "checkout" },
      mcpServers: [AGENTS_ID, "github"],
      isolation: "host",
    });
  });

  it("starts from another branch, and offers no session branch", async () => {
    const { user } = await drawComposer();
    await user.click(
      screen.getByRole("combobox", { name: "Branch it starts from: main" }),
    );
    const names = (await screen.findAllByRole("option")).map(
      (one) => one.textContent,
    );
    expect(names).toEqual(["feature/drafts", "main", "release"]);
    await user.click(screen.getByRole("option", { name: "release" }));
    expect((await started(user)).workspace).toEqual({
      mode: "worktree",
      from: "release",
    });
  });

  it("types a model, which belongs to its agent", async () => {
    const { user } = await drawComposer();
    await user.click(button(/^Agent and model/));
    await user.type(
      await screen.findByRole("combobox", { name: "Agent model" }),
      "opus",
    );
    await user.keyboard("{Escape}{Escape}");
    await act(flush);
    expect(draftOf(NEW).start).toEqual({ agent: "claude", model: "opus" });
    await pickAgent(user, "Codex");
    expect(draftOf(NEW).start).toEqual({ agent: "codex", model: "" });
  });

  it("links the issues that came along", async () => {
    const { user } = await drawComposer();
    setDraft(NEW, { context: [ISSUE] });
    expect((await started(user)).links).toEqual([
      { type: "issue", ref: "#12", title: "Login retries twice" },
    ]);
  });

  it("drops a permission the next agent doesn't offer", async () => {
    fake.answers.agentCapabilities = able({ permissions: ["askAll"] });
    const { user } = await drawComposer();
    setDraft(NEW, { start: { permission: "full" } });
    expect((await started(user)).permission).toBe("askAll");
  });
});

describe("typing on the closed branch picker", () => {
  const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));
  const branchesKey = ["repo", REPO, "branches"];

  /** The picker over a list of `names`, focused; `setNames` changes the list. */
  async function draw(
    names: string[],
    {
      from = "main",
      held = null,
    }: { from?: string; held?: string | null } = {},
  ) {
    const client = composerClient();
    const [like] = client.getQueryData<object[]>(branchesKey) ?? [];
    const setNames = (next: string[]) => {
      client.setQueryData(
        branchesKey,
        next.map((name) => ({ ...like, name })),
        { updatedAt: Date.now() + 1e9 },
      );
    };
    setNames(names);
    const onPick = vi.fn();
    render(
      <QueryClientProvider client={client}>
        <WorkspacePick
          repoPath={REPO}
          value={{ mode: "worktree", from }}
          currentBranch="main"
          held={held}
          onPick={onPick}
        />
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole("combobox", { name: /it starts from/ });
    act(() => trigger.focus());
    await settle();
    return { user: userEvent.setup(), trigger, onPick, setNames };
  }
  const search = () => screen.getByPlaceholderText("Filter branches…");
  const listed = () =>
    screen.getAllByRole("option").map((row) => row.textContent);

  it.each([
    {
      list: "unchanged",
      after: null,
      key: "b",
      shown: ["beta"],
    },
    {
      list: "joined by a newer branch",
      after: ["newest", "main", "beta", "alpha", "delta"],
      key: "a",
      shown: ["main", "beta", "alpha", "delta"],
    },
    {
      list: "missing a deleted branch",
      after: ["main", "alpha", "delta"],
      key: "d",
      shown: ["delta"],
    },
  ])(
    "searches a list $list under focus, and picks nothing",
    async ({ after, key, shown }) => {
      const names = ["main", "beta", "alpha", "delta"];
      const { user, trigger, onPick, setNames } = await draw(names);
      if (after) {
        act(() => setNames(after));
        await settle();
      }
      await user.keyboard(key);
      await settle();
      expect(onPick).not.toHaveBeenCalled();
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(search()).toHaveFocus();
      expect(search()).toHaveValue(key);
      expect(listed()).toEqual(shown);
      // The whole list again: the change under focus reached the picker.
      await user.clear(search());
      await settle();
      expect(listed()).toEqual(after ?? ["main", "beta", "alpha", "delta"]);
    },
  );

  it("searches when it starts from a commit, which no row is", async () => {
    const { user, onPick } = await draw(["main", "release"], {
      from: "c".repeat(40),
    });
    await user.keyboard("r");
    await settle();
    expect(search()).toHaveValue("r");
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("option", { name: "release" })).toHaveAttribute(
      "data-highlighted",
    );
    expect(onPick).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(onPick.mock.calls).toEqual([
      [{ mode: "worktree", from: "release" }],
    ]);
  });

  it("starts a new search, first match first, for a letter typed while the list fades out", async () => {
    const { user, onPick } = await draw(["main", "beta", "domain"], {
      from: "domain",
    });
    await user.keyboard("{Enter}");
    await waitFor(() => expect(search()).toHaveFocus());
    await settle();
    await user.keyboard("dom");
    await settle();
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    await user.keyboard("i");
    await settle();
    expect(search()).toHaveValue("i");
    await user.keyboard("{ArrowDown}");
    const rows = screen.getAllByRole("option");
    expect(rows.map((one) => one.textContent)).toEqual(["main", "domain"]);
    expect(rows[0]).toHaveAttribute("data-highlighted");
    expect(onPick).not.toHaveBeenCalled();
    await act(async () => exit.release());
  });

  it("opens nothing while it is held", async () => {
    const { user, trigger, onPick } = await draw(["main", "release"], {
      held: "The session is starting.",
    });
    expect(trigger).toHaveFocus();
    await user.keyboard("r");
    await settle();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByPlaceholderText("Filter branches…")).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
  });
});

describe("the level", () => {
  it.each(["Research", "Plan"])("%s gets no folder", async (level) => {
    const { user } = await drawComposer();
    await press(user, level);
    expect(noButton(/^Where it edits/)).toBe(true);
    expect(noButton(/^Permission/)).toBe(true);
    expect(await started(user)).toMatchObject({
      access: level.toLowerCase(),
      workspace: { mode: "none" },
    });
  });

  it("asks what kind of research only for Research", async () => {
    const { user } = await drawComposer();
    expect(noButton(/^Kind of research/)).toBe(true);
    await press(user, "Plan");
    expect(noButton(/^Kind of research/)).toBe(true);
    await press(user, "Research");
    expect(button("Kind of research: Brainstorm")).toBeVisible();
    await pickIn(user, /^Kind of research/, "Deep research");
    expect((await started(user)).researchStyle).toBe("deep");
  });

  it("moves with the arrow keys, one tab stop for the three", async () => {
    const { user } = await drawComposer();
    const level = (name: string) => button(name);
    act(() => level("Edit").focus());
    await user.keyboard("{ArrowRight}");
    expect(level("Research")).toHaveFocus();
    expect(level("Research")).toHaveAttribute("aria-pressed", "true");
    await user.keyboard("{ArrowRight}");
    expect(level("Plan")).toHaveFocus();
    await user.keyboard("{Alt>}{ArrowLeft}{/Alt}");
    expect(level("Plan")).toHaveFocus();
  });

  it("asks the agent again at each level", async () => {
    const { user } = await drawComposer();
    await press(user, "Plan");
    await pickAgent(user, "Codex");
    expect(askedFor()).toEqual([]);
    expect(fake.log.filter((one) => one === "agentCapabilities")).toHaveLength(
      3,
    );
  });
});

describe("while the agent hasn't said what it can do", () => {
  it("holds the picks that depend on it, and Start", async () => {
    delete fake.answers.agentCapabilities;
    const { user } = await drawComposer();
    const wait = "Checking what Claude can do here.";
    expect(button("Start")).toHaveAccessibleDescription(wait);
    expect(button(/^Permission/)).toHaveAccessibleDescription(wait);
    expect(button(/^Tools/)).toHaveAccessibleDescription(wait);
    await user.type(box(), "Do it{Enter}");
    expect(sent("createSession")).toEqual([]);
    expect(notice()).toBe(wait);
    await answer("agentCapabilities", able());
    expect(button("Start")).not.toHaveAttribute("aria-disabled");
    await user.type(box(), "{Enter}");
    expect(sent("createSession")).toHaveLength(1);
  });

  it("says why it can't, and tries again", async () => {
    delete fake.answers.agentCapabilities;
    const { user } = await drawComposer();
    await refuse("agentCapabilities");
    expect(
      screen.getAllByText(/The agent couldn't be checked/)[0],
    ).toBeVisible();
    await press(user, "Try again");
    await answer("agentCapabilities", able());
    expect(button("Start")).not.toHaveAttribute("aria-disabled");
  });
});

describe("what the agent can't do", () => {
  it("lists exactly the permissions it offers", async () => {
    fake.answers.agentCapabilities = able({ permissions: ["askAll", "full"] });
    const { user } = await drawComposer();
    await user.click(button(/^Permission/));
    const rows = await screen.findAllByRole("menuitemradio");
    expect(rows.map((one) => one.textContent)).toEqual([
      "ManualAsks before each edit and command, except simple commands that only read.",
      "Never asksIt can reach everything on this computer and never asks.",
    ]);
  });

  const WEAK = "On Windows, Codex can't keep every command offline.";
  const weak = () => able({ notes: [{ feature: "editFreely", text: WEAK }] });

  it("says where a permission falls short, in the form and in its menu", async () => {
    fake.answers.agentCapabilities = weak();
    const { user } = await drawComposer();
    expect(screen.getByText(WEAK)).toBeVisible();
    await user.click(button(/^Permission/));
    const rows = await screen.findAllByRole("menuitemradio");
    expect(rows.filter((one) => one.textContent?.includes(WEAK))).toHaveLength(
      1,
    );
    await user.click(rows[0]);
    await vi.waitFor(() => expect(screen.queryByText(WEAK)).toBeNull());
    await press(user, "Plan");
    expect(screen.queryByText(WEAK)).toBeNull();
  });

  it("says that a first command is slow in the form only, where a sandbox runs it", async () => {
    const SLOW = "Codex's first command in a folder can take a minute.";
    const capabilities = able({
      permissions: ["askAll", "editFreely", "full"],
      notes: [{ feature: "firstCommand", text: SLOW }],
    });
    fake.answers.agentCapabilities = capabilities;
    const { user } = await drawComposer();
    expect(screen.getByText(SLOW)).toBeVisible();
    for (const [name, says] of [
      [/^Never asks/, false],
      [/^Manual/, true],
    ] as const) {
      await user.click(button(/^Permission/));
      await user.click(await screen.findByRole("menuitemradio", { name }));
      await vi.waitFor(() =>
        expect(screen.queryAllByText(SLOW)).toHaveLength(says ? 1 : 0),
      );
    }
    await press(user, "Plan");
    expect(screen.queryByText(SLOW)).toBeNull();
    await show(session("slow", { capabilities }));
    expect(screen.queryByText(SLOW)).toBeNull();
  });

  it("says it in a session at Edit, and not while it only reads", async () => {
    await drawComposer([session("a", { capabilities: weak() })]);
    expect(screen.getByText(WEAK)).toBeVisible();
    await show(planSession("b", { capabilities: weak() }));
    expect(screen.queryByText(WEAK)).toBeNull();
  });

  it("asks again when it couldn't say what Edit offers", async () => {
    delete fake.answers.agentCapabilities;
    const { user } = await drawComposer([planSession("a")]);
    await refuse("agentCapabilities");
    await pickIn(user, /^What the agent may do/, /^Edit/);
    await refuse("agentCapabilities");
    expect(button(/^Permission/)).toHaveAccessibleDescription(
      /^The agent couldn't be checked/,
    );
    await press(user, "Try again");
    await answer("agentCapabilities", weak());
    expect(button(/^Permission/)).not.toHaveAttribute("aria-disabled");
    expect(screen.getByText(WEAK)).toBeVisible();
  });

  it("has a note in place of the tools", async () => {
    fake.answers.agentCapabilities = unable(["mcp"]);
    await drawComposer();
    expect(noButton(/^Tools/)).toBe(true);
    expect(screen.getByText(noteOf("mcp"))).toBeVisible();
  });

  it("keeps the repository's other default servers at the first tick", async () => {
    const http = (id: string, change = {}) => ({
      ...SERVERS[0],
      id,
      name: id,
      transport: "http",
      ...change,
    });
    const mcpServers = [
      ...SERVERS,
      http("docs"),
      http("here", { enabled: false, repoOverrides: { [REPO]: "on" } }),
      http("away", { repoOverrides: { [REPO]: "off" } }),
      http("asked", { enabled: false }),
    ];
    const { user } = await drawComposer([], {
      settings: { mcpServers } as never,
    });
    await press(user, /^Send the same task to several agents/);
    await user.click(screen.getAllByRole("combobox", { name: "Agent" })[0]);
    await user.click(await screen.findByRole("option", { name: "Codex" }));
    await act(flush);
    await user.click(button("Tools: 3 tools"));
    const list = await screen.findByRole("dialog");
    expect(within(list).queryByRole("checkbox", { name: "docs" })).toBeNull();
    await user.click(within(list).getByRole("checkbox", { name: "browser" }));
    const others = [AGENTS_ID, "github", "docs", "here"];
    expect(draftOf(NEW).start?.mcpServers).toEqual(others);
    await user.click(within(list).getByRole("checkbox", { name: "database" }));
    expect(draftOf(NEW).start?.mcpServers).toEqual([...others, "database"]);
  });

  it.each<[string, boolean, string]>([
    ["its own words", true, noteOf("attachments")],
    ["plain ones", false, "Claude can't read files here."],
  ])("says in %s that it takes no files", async (_, said, text) => {
    fake.answers.agentCapabilities = unable(["attachments"], said);
    await drawComposer();
    expect(button("Attach files")).toHaveAccessibleDescription(text);
  });
});

describe("a container", () => {
  const status = (change: object) =>
    vi.mocked(useContainerStatus).mockReturnValue({
      data: {
        runtime: "docker",
        ready: true,
        imagePresent: true,
        imageMatches: true,
        opencodeOutdated: false,
        ...change,
      },
      isError: false,
    } as never);
  const settings: Partial<AppSettings> = {
    agentIsolation: "container",
    agentImageProviders: ["claude"],
  };

  it("holds Start until its image is built, and leads to Settings", async () => {
    status({ imagePresent: false });
    const openSettings = vi.spyOn(useUiStore.getState(), "openSettings");
    useUiStore.setState({ openSettings });
    openSettings.mockImplementation(() => undefined);
    const { user } = await drawComposer([], { settings });
    expect(button("Start")).toHaveAccessibleDescription(
      "Docker is ready, but the agent image isn't built yet.",
    );
    await press(user, "Set up in Settings…");
    expect(openSettings).toHaveBeenCalledWith("ai", "agent-sandbox");
  });

  it("only warns about an image that may be too old", async () => {
    status({ imageMatches: false });
    await drawComposer([], { settings });
    expect(screen.getByText(/older than your settings/)).toBeVisible();
    expect(button("Start")).not.toHaveAttribute("aria-disabled");
  });

  it("holds an agent that runs on this computer only", async () => {
    status({});
    await drawComposer([], {
      settings: { ...settings, defaultAgent: "antigravity" },
    });
    expect(button("Start")).toHaveAccessibleDescription(
      "Antigravity runs on this computer only, not in a container.",
    );
  });

  it("says when a session leaves the container Settings asks for", async () => {
    status({});
    const { user } = await drawComposer([], { settings });
    await pickIn(user, /^Where it runs/, "This computer");
    expect(screen.getByText(/runs on this computer instead/)).toBeVisible();
  });
});

describe("the ways in below the form", () => {
  it("keeps a row's arrow at its right edge, and only its words wrap", async () => {
    await drawComposer();
    const row = button(/^Send the same task to several agents/);
    expect(row).not.toHaveClass("flex-wrap");
    const [icon, words, arrow, ...more] = row.children;
    expect([icon.tagName, arrow.tagName, more]).toEqual(["svg", "svg", []]);
    // Its second line begins where the first does.
    expect(words).toHaveClass("flex-1", "flex-wrap", "justify-between");
    expect(words).toHaveTextContent(/several agents.*keep the best/);
  });

  it.each([
    [[], "This repository has no host that you're signed in to."],
    [["origin"], "GitDesktop is still checking this repository's host."],
  ])(
    "say about a repository with the remotes %j that %s",
    async (remotes, why) => {
      await drawComposer([], { provider: "unasked", remotes });
      expect(button(/^Start from an issue/)).toHaveAccessibleDescription(
        new RegExp(`${why.replaceAll(".", "[.]")}$`),
      );
    },
  );

  it("offers a pull request only to a caller that can start from one", async () => {
    const { unmount } = await drawComposer();
    expect(noButton(/^Start from a pull request/)).toBe(true);
    unmount();
    const onStartFromPull = vi.fn();
    await drawComposer([], { onStartFromPull });
    expect(button(/^Start from a pull request/)).toBeVisible();
  });
});

describe("changing a session", () => {
  const busy = (record: object = {}, turns = [running("t1")]) =>
    session("a", { phase: "running", turns, record });
  const MARK = "from the next turn";
  /** The session's record has a change before its answer comes. */
  const isRecorded = () =>
    happens("a", {
      kind: "sessionPatched",
      patch: sent("configureSession").at(-1)?.[1] as object,
    });
  /** What changed, and whether its control says it waits. */
  async function changed(nextTurn: string[]) {
    await isRecorded();
    await answer("configureSession", { now: [], nextTurn });
    return sent("configureSession").at(-1);
  }

  it("the permission", async () => {
    const { user } = await drawComposer([busy()]);
    await pickIn(user, "Permission: Accept edits", /Never asks/);
    expect(await changed(["permission"])).toEqual([
      "a",
      { permission: "full" },
    ]);
    expect(screen.getByText(MARK)).toBeVisible();
  });

  it("still waits when the session is opened again, until its next turn", async () => {
    const { user } = await drawComposer([busy(), session("b")]);
    await pickIn(user, "Permission: Accept edits", /Never asks/);
    await changed(["permission"]);
    await show(session("b"));
    expect(screen.queryByText(MARK)).toBeNull();
    cleanup();
    await drawComposer([busy()]);
    expect(screen.getByText(MARK)).toBeVisible();
    await happens("a", {
      kind: "turnStarted",
      turn: { ...running("t2"), permission: "full" },
    });
    expect(screen.queryByText(MARK)).toBeNull();
  });

  it("the agent", async () => {
    const { user } = await drawComposer([busy()]);
    await pickAgent(user, "Codex");
    expect(await changed(["agent"])).toEqual(["a", { agent: "codex" }]);
    expect(screen.queryByText(MARK)).toBeNull();
  });

  it.each<[Permission[], Permission, RegExp]>([
    [["askAll", "full"], "askAll", /goes on at the stricter “Manual”/],
    [["askAll", "editFreely"], "editFreely", /the stricter “Accept edits”/],
  ])(
    "the agent, when it offers %j: says so first and takes %s along",
    async (permissions, permission, said) => {
      const { user } = await drawComposer([busy({ permission: "auto" })]);
      fake.answers.agentCapabilities = able({
        permissions,
        notes: [{ feature: permission, text: "Not quite." }],
      });
      await pickAgent(user, "Codex");
      expect(sent("configureSession")).toEqual([]);
      expect(screen.getByText(said)).toBeVisible();
      expect(screen.getByText("Not quite.")).toBeVisible();
      await press(user, "Switch to Codex");
      expect(await changed(["agent"])).toEqual([
        "a",
        { agent: "codex", permission },
      ]);
    },
  );

  it("no agent that offers only something looser, until that is picked", async () => {
    const { user } = await drawComposer([busy({ permission: "askAll" })]);
    fake.answers.agentCapabilities = able({
      permissions: ["editFreely", "full"],
    });
    await pickAgent(user, "Codex");
    expect(screen.getByText(/It runs at a looser level only if/)).toBeVisible();
    expect(noButton("Switch to Codex")).toBe(true);
    expect(sent("configureSession")).toEqual([]);
    await press(user, "Switch to Codex. Use “Accept edits”");
    expect(await changed(["agent"])).toEqual([
      "a",
      { agent: "codex", permission: "editFreely" },
    ]);
  });

  it("no agent, when the question is left", async () => {
    const { user } = await drawComposer([busy({ permission: "auto" })]);
    fake.answers.agentCapabilities = able({ permissions: ["askAll"] });
    await pickAgent(user, "Codex");
    await user.keyboard("{Escape}");
    await act(flush);
    await user.click(button(/^Agent and model/));
    expect(noButton("Switch to Codex")).toBe(true);
    expect(sent("configureSession")).toEqual([]);
  });

  it("no agent that couldn't be checked", async () => {
    const { user } = await drawComposer([busy()]);
    delete fake.answers.agentCapabilities;
    await pickAgent(user, "Codex");
    expect(screen.getByText("Checking what Codex can do here.")).toBeVisible();
    await user.keyboard("{Escape}");
    await refuse("agentCapabilities");
    expect(notice()).toMatch(/^Codex couldn't be checked, so the agent wasn't/);
    expect(sent("configureSession")).toEqual([]);
  });

  it("the model, once, when its box closes", async () => {
    const { user } = await drawComposer([busy()]);
    await user.click(button(/^Agent and model/));
    await user.type(
      await screen.findByRole("combobox", { name: "Agent model" }),
      "opus",
    );
    expect(sent("configureSession")).toEqual([]);
    await user.keyboard("{Escape}{Escape}");
    await act(flush);
    expect(await changed(["model"])).toEqual(["a", { model: "opus" }]);
    expect(sent("configureSession")).toHaveLength(1);
    expect(screen.getByText(MARK)).toBeVisible();
  });

  it("the effort", async () => {
    const { user } = await drawComposer([busy()]);
    await user.click(button(/^Agent and model/));
    await user.click(
      await screen.findByRole("combobox", { name: "Reasoning effort" }),
    );
    await user.click(await screen.findByRole("option", { name: "High" }));
    await act(flush);
    expect(await changed(["effort"])).toEqual(["a", { effort: "high" }]);
    expect(screen.getByText(MARK)).toBeInTheDocument();
  });

  it("the tools", async () => {
    const { user } = await drawComposer([busy({ mcpServers: ["github"] })]);
    await user.click(button(/^Agent and model/));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("checkbox", { name: "browser" }));
    expect(await changed(["mcpServers"])).toEqual([
      "a",
      { mcpServers: ["github", "browser"] },
    ]);
    expect(screen.getByText(MARK)).toBeInTheDocument();
  });

  it("the kind of research", async () => {
    const { user } = await drawComposer([
      { ...researchSession("a"), phase: "running" },
    ]);
    await pickIn(user, "Kind of research: Deep research", "Brainstorm");
    expect(await changed(["researchStyle"])).toEqual([
      "a",
      { researchStyle: "brainstorm" },
    ]);
    expect(screen.getByText(MARK)).toBeVisible();
  });

  it("the level, between the two that only read", async () => {
    const { user } = await drawComposer([researchSession("a")]);
    await pickIn(user, /^What the agent may do/, /^Plan/);
    expect(await changed([])).toEqual(["a", { access: "plan" }]);
    expect(screen.queryByText(MARK)).toBeNull();
  });

  it("to Edit without a new folder when it has one", async () => {
    const { user } = await drawComposer([
      session("a", { record: { access: "plan" } }),
    ]);
    await pickIn(user, /^What the agent may do/, /^Edit/);
    expect(await changed([])).toEqual(["a", { access: "edit" }]);
    expect(noButton(/^Where it edits/)).toBe(true);
  });

  it("not to Edit while the agent works, with the reason", async () => {
    const { user } = await drawComposer([
      planSession("a", { phase: "running", turns: [running("t1")] }),
    ]);
    await user.click(button(/^What the agent may do/));
    const edit = await screen.findByRole("menuitemradio", { name: /^Edit/ });
    expect(edit).toHaveAttribute("aria-disabled", "true");
    expect(edit).toHaveTextContent("Edit (still working)");
  });

  it("loses the mark once the next turn starts", async () => {
    const { user } = await drawComposer([busy()]);
    await pickIn(user, "Permission: Accept edits", /Never asks/);
    await changed(["permission"]);
    await happens("a", {
      kind: "turnStarted",
      turn: { ...running("t2"), permission: "full" },
    });
    expect(screen.queryByText(MARK)).toBeNull();
  });

  it.each<[string, Permission, number]>([
    ["marks what waits for the one after", "editFreely", 1],
    ["marks nothing that turn has already", "full", 0],
  ])(
    "a turn that starts before the answer comes: %s",
    async (_, permission, marks) => {
      const { user } = await drawComposer([busy()]);
      await pickIn(user, "Permission: Accept edits", /Never asks/);
      await happens("a", {
        kind: "turnStarted",
        turn: { ...running("t2"), permission },
      });
      await changed(["permission"]);
      expect(screen.queryAllByText(MARK)).toHaveLength(marks);
    },
  );

  describe("the mark", () => {
    const MANUAL = { permission: "askAll" } as const;
    /** A number = how many marks stand there then. */
    type Step =
      | number
      | PageEvent
      | (() => PageEvent)
      | [
          "now" | "nextTurn" | "unsure",
          "Manual" | "Accept edits" | "Never asks",
        ];
    /** One of the user's has what the session's record holds, unless `has` says what its
     *  message was sent with. */
    const begins =
      (
        id: string,
        trigger: Trigger = "user",
        has: Partial<Turn> = trigger === "agent" ? MANUAL : {},
      ) =>
      (): PageEvent => {
        const { model, effort, permission } =
          useAgentStore.getState().open.a.record;
        const at = { model, effort, permission, ...has };
        return {
          kind: "turnStarted",
          turn: { ...running(id), trigger, ...at },
        };
      };
    const ends = (turnId: string): PageEvent => ({
      kind: "turnEnded",
      turnId,
      outcome: "done",
    });
    /** In a session whose turn started at Manual. */
    async function after(steps: Step[]) {
      const { user } = await drawComposer([busy({ permission: "auto" }, [])]);
      await happens("a", begins("t1", "user", MANUAL)());
      for (const step of steps) {
        if (typeof step === "number") {
          expect(marks()).toBe(step);
          continue;
        }
        if (!Array.isArray(step)) {
          await happens("a", typeof step === "function" ? step() : step);
          continue;
        }
        const [when, label] = step;
        await pickIn(user, /^Permission: /, new RegExp(`^${label}`));
        await isRecorded();
        await answer("configureSession", {
          now: [],
          nextTurn: [],
          [when === "unsure" ? "nextTurn" : when]: ["permission"],
          ...(when === "unsure" && { unsure: true }),
        });
      }
      return user;
    }
    /** Picks a level whose answer takes long, and hands back a way to give it. */
    async function pickSlowly(user: UserEvent, label: string) {
      await pickIn(user, /^Permission: /, new RegExp(`^${label}`));
      await isRecorded();
      const call = callsOf("configureSession").at(-1);
      return (told: object) =>
        act(async () => {
          await call?.resolve({ now: [], nextTurn: [], ...told });
          await flush();
        });
    }
    const marks = () => screen.queryAllByText(MARK).length;
    /** It runs once the agent's own turn ends, at the level from before. */
    const waitsBehind: Step[] = [
      ends("t1"),
      begins("t2", "agent"),
      begins("t3", "user", MANUAL),
    ];
    /** Whether the last mark stands beside the permission's control. */
    const isPermissions = () =>
      screen
        .getAllByText(MARK)
        .at(-1)
        ?.compareDocumentPosition(button(/^Permission: /)) ===
      Node.DOCUMENT_POSITION_PRECEDING;
    const pickEffort = async (user: UserEvent, name: string) => {
      await user.click(button(/^Agent and model/));
      await user.click(
        await screen.findByRole("combobox", { name: "Reasoning effort" }),
      );
      await user.click(await screen.findByRole("option", { name }));
      await act(flush);
      await changed(["effort"]);
      await user.keyboard("{Escape}");
      await act(flush);
    };

    it.each<[string, Step[], number]>([
      [
        "stands through the turns the agent begins itself",
        [["nextTurn", "Never asks"], begins("t2", "agent"), ends("t2")],
        1,
      ],
      [
        "stands through the second of them",
        [
          ["nextTurn", "Never asks"],
          begins("t2", "agent"),
          ends("t2"),
          begins("t3", "agent"),
        ],
        1,
      ],
      [
        "stands though such a turn's record holds what waits",
        [
          ["nextTurn", "Never asks"],
          begins("t2", "agent", { permission: "full" }),
          ["nextTurn", "Manual"],
          ["nextTurn", "Never asks"],
        ],
        1,
      ],
      [
        "comes for a pick made during such a turn, and stands after it",
        [
          ends("t1"),
          begins("t2", "agent"),
          ["nextTurn", "Never asks"],
          ends("t2"),
          begins("t3", "agent"),
        ],
        1,
      ],
      [
        "of such a pick goes with the user's next turn",
        [
          ends("t1"),
          begins("t2", "agent"),
          ["nextTurn", "Never asks"],
          ends("t2"),
          1,
          begins("t3"),
        ],
        0,
      ],
      [
        "stands while the user's turn waits behind the agent's own",
        [["nextTurn", "Never asks"], begins("t2", "agent"), begins("t3")],
        1,
      ],
      [
        "goes once that turn's time comes",
        [
          ["nextTurn", "Never asks"],
          begins("t2", "agent"),
          begins("t3"),
          1,
          ends("t2"),
        ],
        0,
      ],
      [
        "comes back when the user's turn never ran",
        [
          ["nextTurn", "Never asks"],
          begins("t2"),
          { kind: "rewound", toTurnId: "t1", restoredFiles: false },
          begins("t3", "agent"),
        ],
        1,
      ],
      [
        "comes for the level the turn started at, after another came into force",
        [
          ["now", "Never asks"],
          ["nextTurn", "Manual"],
        ],
        1,
      ],
      [
        "comes for no level that came into force since the turn started",
        [
          ["now", "Never asks"],
          ["nextTurn", "Manual"],
          1,
          ["nextTurn", "Never asks"],
        ],
        0,
      ],
      [
        "forgets what came into force once another turn began",
        [
          ["now", "Never asks"],
          ["nextTurn", "Manual"],
          begins("t2"),
          ["nextTurn", "Never asks"],
        ],
        1,
      ],
      [
        "counts what came into force in the agent's own turn",
        [begins("t2", "agent"), ["now", "Never asks"], ["nextTurn", "Manual"]],
        1,
      ],
      [
        "comes in the agent's own turn, which can have more than the page heard of",
        [begins("t2", "agent", { permission: "full" }), ["nextTurn", "Manual"]],
        1,
      ],
      [
        "goes when the pick is taken back",
        [["nextTurn", "Never asks"], 1, ["nextTurn", "Manual"]],
        0,
      ],
      [
        "stands when a pick is taken back that can be in force in part",
        [
          ["unsure", "Never asks"],
          ["nextTurn", "Manual"],
        ],
        1,
      ],
      [
        "stands when the way back can be in force in part",
        [
          ["nextTurn", "Never asks"],
          ["unsure", "Manual"],
        ],
        1,
      ],
      [
        "stands through every later pick of that turn",
        [
          ["unsure", "Never asks"],
          ["nextTurn", "Manual"],
          ["nextTurn", "Never asks"],
          ["nextTurn", "Manual"],
        ],
        1,
      ],
      [
        "goes, after such a pick, with the user's next turn, which is sure again",
        [
          ["unsure", "Never asks"],
          begins("t2"),
          ["nextTurn", "Manual"],
          1,
          ["nextTurn", "Never asks"],
        ],
        0,
      ],
      [
        "goes, after such a pick, when a later one is in force at once",
        [["unsure", "Never asks"], 1, ["now", "Manual"]],
        0,
      ],
      [
        "goes when a later change is in force at once",
        [["nextTurn", "Never asks"], 1, ["now", "Manual"]],
        0,
      ],
      [
        "comes for a change made between two turns",
        [ends("t1"), ["nextTurn", "Never asks"]],
        1,
      ],
      [
        "of such a change stands through the agent's own turn",
        [ends("t1"), ["nextTurn", "Never asks"], begins("t2", "agent")],
        1,
      ],
      [
        "of such a change goes with the user's next turn",
        [ends("t1"), ["nextTurn", "Never asks"], 1, begins("t2")],
        0,
      ],
      [
        "stands through a turn whose message was sent before the pick",
        [...waitsBehind, ["nextTurn", "Never asks"], ends("t2")],
        1,
      ],
      [
        "goes with the one after that",
        [
          ...waitsBehind,
          ["nextTurn", "Never asks"],
          ends("t2"),
          ends("t3"),
          1,
          begins("t4"),
        ],
        0,
      ],
      [
        "stands though that turn is recorded only after the pick",
        [
          ends("t1"),
          begins("t2", "agent"),
          ["nextTurn", "Never asks"],
          begins("t3", "user", MANUAL),
          ends("t2"),
        ],
        1,
      ],
      [
        "goes with the one after that too",
        [
          ends("t1"),
          begins("t2", "agent"),
          ["nextTurn", "Never asks"],
          begins("t3", "user", MANUAL),
          ends("t2"),
          ends("t3"),
          1,
          begins("t4"),
        ],
        0,
      ],
      [
        "goes when the pick is taken back while such a turn runs",
        [
          ...waitsBehind,
          ["nextTurn", "Never asks"],
          ends("t2"),
          1,
          ["nextTurn", "Manual"],
        ],
        0,
      ],
      [
        "stands when another level is picked while such a turn runs",
        [
          ...waitsBehind,
          ["nextTurn", "Never asks"],
          ends("t2"),
          ["nextTurn", "Accept edits"],
        ],
        1,
      ],
      [
        "of that level goes with the user's next turn",
        [
          ...waitsBehind,
          ["nextTurn", "Never asks"],
          ends("t2"),
          ["nextTurn", "Accept edits"],
          ends("t3"),
          1,
          begins("t4"),
        ],
        0,
      ],
      [
        "stands after the way back between two turns, when neither change is sure",
        [ends("t1"), ["unsure", "Never asks"], ["unsure", "Manual"]],
        1,
      ],
      [
        "stands then through the agent's own turn",
        [
          ends("t1"),
          ["unsure", "Never asks"],
          ["unsure", "Manual"],
          begins("t2", "agent"),
          ends("t2"),
        ],
        1,
      ],
      [
        "goes then with the user's next turn",
        [
          ends("t1"),
          ["unsure", "Never asks"],
          ["unsure", "Manual"],
          begins("t2", "agent"),
          ends("t2"),
          1,
          begins("t3"),
        ],
        0,
      ],
    ])("%s", async (_, steps, expected) => {
      await after(steps);
      expect(marks()).toBe(expected);
    });

    it.each<[string, object, number]>([
      ["goes", {}, 0],
      ["stands, once a change can be in force in part,", { unsure: true }, 1],
    ])("%s when the model is set back", async (_, unsure, expected) => {
      const { user } = await drawComposer([busy()]);
      const type = async (keys: string, patch: object, answered: object) => {
        await user.click(button(/^Agent and model/));
        const input = await screen.findByRole("combobox", {
          name: "Agent model",
        });
        await user.clear(input);
        if (keys) await user.type(input, keys);
        await user.keyboard("{Escape}{Escape}");
        await act(flush);
        expect(sent("configureSession").at(-1)).toEqual(["a", patch]);
        await happens("a", { kind: "sessionPatched", patch });
        const told = { now: [], nextTurn: ["model"], ...answered };
        await answer("configureSession", told);
      };
      await type("opus", { model: "opus" }, unsure);
      expect(marks()).toBe(1);
      await type("", { model: "" }, {});
      expect(marks()).toBe(expected);
      await happens("a", begins("t2")());
      expect(marks()).toBe(0);
    });

    it("of a model stands through a turn whose message was sent before", async () => {
      const { user } = await drawComposer([busy()]);
      await happens("a", ends("t1"), begins("t2", "agent")());
      await user.click(button(/^Agent and model/));
      const input = await screen.findByRole("combobox", {
        name: "Agent model",
      });
      await user.type(input, "opus");
      await user.keyboard("{Escape}{Escape}");
      await act(flush);
      expect(await changed(["model"])).toEqual(["a", { model: "opus" }]);
      await happens("a", begins("t3", "user", { model: "" })(), ends("t2"));
      expect(marks()).toBe(1);
      await happens("a", ends("t3"), begins("t4")());
      expect(marks()).toBe(0);
    });

    it("stands only for what the turn that began doesn't have", async () => {
      const { user } = await drawComposer([busy()]);
      await happens("a", ends("t1"), begins("t2", "agent")());
      await pickEffort(user, "High");
      await pickIn(user, /^Permission: /, /^Never asks/);
      await changed(["permission"]);
      expect(marks()).toBe(2);
      await happens("a", begins("t3", "user", MANUAL)(), ends("t2"));
      expect(marks()).toBe(1);
      expect(isPermissions()).toBe(true);
      // Another pick leaves the one that waits, and doesn't bring the other back.
      await pickIn(user, /^What the agent may do/, /^Plan/);
      await changed([]);
      await pickIn(user, /^What the agent may do/, /^Edit/);
      await changed([]);
      expect(marks()).toBe(1);
      expect(isPermissions()).toBe(true);
      await pickEffort(user, "Low");
      expect(marks()).toBe(2);
      await happens("a", ends("t3"), begins("t4")());
      expect(marks()).toBe(0);
    });

    it.each(["Manual", "Accept edits"])(
      "stands after a late answer about a level that %s was picked over",
      async (stricter) => {
        // Its turn started at Accept edits.
        const { user } = await drawComposer([busy()]);
        const answerLate = await pickSlowly(user, "Never asks");
        const nextTurn = ["agent", "model", "effort"];
        await pickAgent(user, "Codex");
        await changed(nextTurn);
        await user.keyboard("{Escape}");
        await act(flush);
        await pickIn(user, /^Permission: /, new RegExp(`^${stricter}`));
        await changed(["permission"]);
        await answerLate({ now: ["permission"] });
        expect(marks()).toBe(1);
        await pickAgent(user, "Claude");
        await changed(nextTurn);
        // Nothing is sure about that turn any more, so the way back ends no mark: not the
        // agent's, and not the permission's below.
        expect(marks()).toBe(2);
        expect(isPermissions()).toBe(true);
        await user.keyboard("{Escape}");
        await act(flush);
        await pickIn(user, /^Permission: /, /^Never asks/);
        await changed(["permission"]);
        expect(marks()).toBe(2);
        await happens("a", begins("t2")());
        expect(marks()).toBe(0);
      },
    );

    it("comes for a level whose late answer is from before the turn that runs", async () => {
      const { user } = await drawComposer([busy()]);
      await happens("a", ends("t1"));
      const answerLate = await pickSlowly(user, "Manual");
      await pickIn(user, /^Permission: /, /^Never asks/);
      await changed(["permission"]);
      await happens("a", begins("t2")());
      expect(marks()).toBe(0);
      await answerLate({ now: ["permission"] });
      await pickIn(user, /^Permission: /, /^Manual/);
      await changed(["permission"]);
      expect(marks()).toBe(1);
      await happens("a", ends("t2"), begins("t3")());
      expect(marks()).toBe(0);
    });

    it("of a newer pick stands after a late answer that the older one waits", async () => {
      const user = await after([]);
      // The level the running turn started at.
      const answerLate = await pickSlowly(user, "Manual");
      await pickIn(user, /^Permission: /, /^Never asks/);
      await changed(["permission"]);
      expect(marks()).toBe(1);
      await answerLate({ nextTurn: ["permission"] });
      expect(marks()).toBe(1);
      await happens("a", begins("t2")());
      expect(marks()).toBe(0);
    });

    it.each<[string, object, number]>([
      ["goes", {}, 0],
      ["stands, once a change can be in force in part,", { unsure: true }, 1],
    ])("%s when the agent is set back", async (_, unsure, expected) => {
      const works = { ...running("t1"), model: "opus", effort: "high" };
      const { user } = await drawComposer([
        busy({ model: "opus", effort: "high" }, [works]),
      ]);
      await pickAgent(user, "Codex");
      const codex = { agent: "codex", model: "", effort: "" } as const;
      await happens("a", { kind: "sessionPatched", patch: codex });
      const nextTurn = ["agent", "model", "effort"];
      await answer("configureSession", { now: [], nextTurn, ...unsure });
      await user.keyboard("{Escape}");
      await act(flush);
      await pickAgent(user, "Claude");
      const claude = {
        agent: "claude",
        model: "opus",
        effort: "high",
      } as const;
      expect(sent("configureSession").at(-1)).toEqual(["a", claude]);
      await happens("a", { kind: "sessionPatched", patch: claude });
      await answer("configureSession", { now: [], nextTurn });
      expect(marks()).toBe(expected);
    });

    it.each<Trigger>([
      "user",
      "queue",
      "continue",
      "goal",
      "schedule",
      "asked",
      "unknown",
    ])("goes with a turn begun by: %s", async (trigger) => {
      await after([["nextTurn", "Never asks"]]);
      expect(marks()).toBe(1);
      await happens("a", begins("t2", trigger)());
      expect(marks()).toBe(0);
    });

    it("stands after the session was opened again during the agent's own turn", async () => {
      await after([["nextTurn", "Never asks"]]);
      cleanup();
      await happens("a", ends("t1"), begins("t2", "agent")());
      await drawComposer([busy()]);
      expect(marks()).toBe(1);
      await happens("a", ends("t2"), begins("t3")());
      expect(marks()).toBe(0);
    });

    it("of the tools and of the kind of research stands as long", async () => {
      const { user } = await drawComposer([
        { ...researchSession("a"), phase: "running" },
      ]);
      await pickIn(user, "Kind of research: Deep research", "Brainstorm");
      await changed(["researchStyle"]);
      await user.click(button(/^Agent and model/));
      const dialog = await screen.findByRole("dialog");
      await user.click(
        within(dialog).getByRole("checkbox", { name: "browser" }),
      );
      await changed(["mcpServers"]);
      expect(marks()).toBe(2);
      // Its record has the research of the session, not what it runs with.
      const own = { ...running("t2"), researchStyle: "brainstorm" as const };
      await happens("a", {
        kind: "turnStarted",
        turn: { ...own, trigger: "agent" },
      });
      expect(marks()).toBe(2);
      // No turn says which tools it has, so theirs goes with any of the user's.
      const { researchStyle: _, ...without } = own;
      await happens("a", ends("t2"), {
        kind: "turnStarted",
        turn: { ...without, id: "t3" },
      });
      expect(marks()).toBe(1);
      await happens("a", ends("t3"), {
        kind: "turnStarted",
        turn: { ...own, id: "t4" },
      });
      expect(marks()).toBe(0);
    });
  });

  it("asks for what Edit offers once the level went there", async () => {
    fake.answers.agentCapabilities = able({ permissions: ["askAll"] });
    const { user } = await drawComposer([planSession("a")]);
    await pickIn(user, /^What the agent may do/, /^Edit/);
    await user.click(button(/^Permission/));
    expect(await screen.findAllByRole("menuitemradio")).toHaveLength(1);
  });
});
