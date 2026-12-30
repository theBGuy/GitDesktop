import "./fixtures/agent/composer-mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspacePick } from "@/features/agent/composer/Workspace";
import type {
  Access,
  Agent,
  NewSession,
  Permission,
  Snapshot,
} from "@/features/agent/contract";
import { AGENTS_ID } from "@/features/agent/contract";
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
import { channelOf, fake, settle } from "./fixtures/agent/store-harness";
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

  const WEAK = "Codex doesn't ask about commands that its rules allow.";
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

  it("says that a first command is slow in the menu only, where a sandbox sets up", async () => {
    const SLOW = "The first command can take a minute.";
    const OTHER = "Some more about it.";
    const capabilities = able({
      permissions: ["askAll", "editFreely", "full"],
      notes: [
        { feature: "firstCommand", text: SLOW },
        { feature: "somethingNew", text: OTHER },
      ],
    });
    fake.answers.agentCapabilities = capabilities;
    const { user } = await drawComposer();
    /** What stands beside the box, and then in the menu of this name. */
    const look = async (menu: RegExp) => {
      expect(screen.queryByText(SLOW)).toBeNull();
      await user.click(button(menu));
      expect(await screen.findByText(OTHER)).toBeVisible();
      return screen.queryAllByText(SLOW).length;
    };
    const close = async () => {
      await user.keyboard("{Escape}");
      await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };
    for (const [name, says] of [
      [/^Accept edits/, 1],
      [/^Never asks/, 0],
      [/^Manual/, 1],
    ] as const) {
      await pickIn(user, /^Permission/, name);
      await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(await look(/^Permission/)).toBe(says);
      await close();
    }
    await press(user, "Plan");
    expect(await look(/^Notes/)).toBe(0);
    await close();
    await show(session("slow", { capabilities }));
    expect(await look(/^Permission/)).toBe(1);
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
  const waits = (...nextTurn: string[]) =>
    happens("a", { kind: "nextTurnChanged", nextTurn });
  /** What was sent, once the engine has said which of it waits. */
  async function changed(nextTurn: string[]) {
    await isRecorded();
    await waits(...nextTurn);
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

    await user.click(button(/^Agent and model/));
    const input = await screen.findByRole("combobox", { name: "Agent model" });
    expect(input).toHaveValue("opus");
    await user.clear(input);
    expect(sent("configureSession")).toHaveLength(1);
    await user.keyboard("{Escape}{Escape}");
    await act(flush);
    expect(sent("configureSession").slice(1)).toEqual([["a", { model: "" }]]);
    await changed([]);
    expect(screen.queryByText(MARK)).toBeNull();
  });

  it("no model, once, when it was cleared before its box closes", async () => {
    const { user } = await drawComposer([busy({ model: "opus" })]);
    await user.click(button(/^Agent and model/));
    const input = await screen.findByRole("combobox", { name: "Agent model" });
    expect(input).toHaveValue("opus");
    await user.clear(input);
    expect(sent("configureSession")).toEqual([]);
    await user.keyboard("{Escape}{Escape}");
    await act(flush);
    expect(sent("configureSession")).toEqual([["a", { model: "" }]]);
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

  describe("the mark", () => {
    const marks = () => screen.queryAllByText(MARK);
    /** The control each mark stands behind. */
    const marked = () =>
      marks().map((mark) =>
        screen
          .getAllByRole("button")
          .findLast(
            (one) =>
              one.compareDocumentPosition(mark) &
              Node.DOCUMENT_POSITION_FOLLOWING,
          ),
      );
    const research = { ...researchSession("a"), phase: "running" as const };

    it.each<[string, Snapshot, RegExp]>([
      ["access", busy(), /^What the agent may do/],
      ["researchStyle", research, /^Kind of research/],
      ["model", busy(), /^Agent and model/],
      ["effort", busy(), /^Agent and model/],
      ["mcpServers", busy(), /^Agent and model/],
      ["permission", busy(), /^Permission/],
    ])(
      "stands beside the control of %s while the engine says it waits",
      async (field, open, control) => {
        await drawComposer([{ ...open, nextTurn: [field] }]);
        expect(marked()).toEqual([button(control)]);
        await waits();
        expect(marks()).toEqual([]);
        await waits(field);
        expect(marked()).toEqual([button(control)]);
      },
    );

    it("stands once for the agent's own button, beside each other one", async () => {
      await drawComposer([busy()]);
      await waits("model", "effort", "permission", "access", "mcpServers");
      expect(marked()).toEqual([
        button(/^What the agent may do/),
        button(/^Agent and model/),
        button(/^Permission/),
      ]);
    });

    it("stands beside the kind of research and the agent's button at once", async () => {
      await drawComposer([research]);
      await waits("researchStyle", "mcpServers");
      expect(marked()).toEqual([
        button(/^Kind of research/),
        button(/^Agent and model/),
      ]);
      await waits("mcpServers");
      expect(marked()).toEqual([button(/^Agent and model/)]);
      await waits();
      expect(marks()).toEqual([]);
    });

    it("stands beside no permission of a session that only reads", async () => {
      await drawComposer([{ ...research, nextTurn: ["permission"] }]);
      expect(marks()).toEqual([]);
    });

    it("stays with its session while another one is shown", async () => {
      await drawComposer([busy(), session("b")]);
      await waits("permission");
      expect(marked()).toEqual([button(/^Permission/)]);
      await show(session("b"));
      expect(marks()).toEqual([]);
      await show(busy());
      expect(marked()).toEqual([button(/^Permission/)]);
      await waits();
      expect(marks()).toEqual([]);
    });

    it("neither comes nor goes with a change's answer, or with a turn", async () => {
      const { user } = await drawComposer([busy()]);
      await pickIn(user, "Permission: Accept edits", /Never asks/);
      await isRecorded();
      const told = ["permission"];
      await answer("configureSession", { now: [], nextTurn: told });
      expect(marks()).toEqual([]);
      await waits(...told);
      await pickIn(user, "Permission: Never asks", /Manual/);
      await isRecorded();
      await answer("configureSession", { now: told, nextTurn: [] });
      const next = { ...running("t2"), permission: "askAll" as const };
      await happens("a", { kind: "turnStarted", turn: next });
      expect(marked()).toEqual([button(/^Permission/)]);
    });

    /** The controls in their order on the page: the fields each one's mark speaks for, the
     *  levels it is there at, and the field that hides its mark while it waits itself. */
    const CONTROLS: {
      name: string;
      fields: string[];
      levels: Access[];
      hiddenBy?: string;
    }[] = [
      {
        name: "What the agent may do",
        fields: ["access"],
        levels: ["research", "plan", "edit"],
      },
      {
        name: "Kind of research",
        fields: ["researchStyle"],
        levels: ["research"],
      },
      {
        name: "Agent and model",
        fields: ["model", "effort", "mcpServers"],
        levels: ["research", "plan", "edit"],
        hiddenBy: "agent",
      },
      { name: "Permission", fields: ["permission"], levels: ["edit"] },
    ];
    const FIELDS = [
      "agent",
      "model",
      "effort",
      "permission",
      "researchStyle",
      "access",
      "mcpServers",
    ];
    const SUBSETS = FIELDS.reduce<string[][]>(
      (all, field) => [...all, ...all.map((one) => [...one, field])],
      [[]],
    );
    const due = (level: Access, waiting: string[]) =>
      CONTROLS.filter(
        ({ fields, levels, hiddenBy }) =>
          levels.includes(level) &&
          fields.some((one) => waiting.includes(one)) &&
          !waiting.some((one) => one === hiddenBy),
      ).map(({ name }) => name);
    /** `marked`, by name. It asks for no roles: a walk reads it hundreds of times. */
    const markedNames = () =>
      marks().map((mark) => {
        const label = [...document.querySelectorAll("button")]
          .findLast(
            (one) =>
              one.compareDocumentPosition(mark) &
              Node.DOCUMENT_POSITION_FOLLOWING,
          )
          ?.getAttribute("aria-label");
        return CONTROLS.find(({ name }) => label?.startsWith(name))?.name;
      });
    /** `waits` without its pause for popups and queries, which no list needs. */
    const nowWaits = (nextTurn: string[]) =>
      act(async () => {
        channelOf("a").emit({ kind: "nextTurnChanged", nextTurn });
        await settle();
      });
    const toLevel = (access: Access) =>
      happens("a", { kind: "sessionPatched", patch: { access } });

    it.each(["research", "plan", "edit"] as const)(
      "stands where it should for every list there can be, at %s",
      async (level) => {
        await drawComposer([busy({ access: level })]);
        for (const { name, levels } of CONTROLS)
          expect(noButton(new RegExp(`^${name}`)), name).toBe(
            !levels.includes(level),
          );
        for (const waiting of [...SUBSETS, ...SUBSETS.toReversed()]) {
          await nowWaits(waiting);
          expect(markedNames(), `${level}: [${waiting.join(", ")}]`).toEqual(
            due(level, waiting),
          );
        }
      },
      // 256 lists take over a second here, and a busy runner is several times slower.
      30_000,
    );

    it("follows the level, there and back, without a new list", async () => {
      await drawComposer([busy()]);
      const waiting = ["permission", "researchStyle"];
      await waits(...waiting);
      const walk: [Access, string[]][] = [
        ["edit", ["Permission"]],
        ["plan", []],
        ["research", ["Kind of research"]],
        ["plan", []],
        ["edit", ["Permission"]],
      ];
      for (const [level, names] of walk) {
        await toLevel(level);
        expect(markedNames(), `${level}: [${waiting.join(", ")}]`).toEqual(
          names,
        );
      }
    });

    it("is back once the agent is, while its model still waits", async () => {
      const toAgent = (agent: Agent) =>
        happens("a", { kind: "sessionPatched", patch: { agent } });
      const taken = /Codex takes over when Claude has finished/;
      await drawComposer([busy()]);
      await waits("model");
      expect(marked()).toEqual([button(/^Agent and model/)]);
      // The record is a moment ahead of the list, each way.
      await toAgent("codex");
      expect(marks()).toEqual([]);
      await waits("agent", "model");
      expect(marks()).toEqual([]);
      expect(notice()).toMatch(taken);
      await toAgent("claude");
      expect(marks()).toEqual([]);
      await waits("model");
      expect(marked()).toEqual([button(/^Agent and model/)]);
      expect(notice()).not.toMatch(taken);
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
