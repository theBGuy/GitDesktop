// What a permission is called, and that the line under it is about the agent it is for.
import "./fixtures/agent/composer-mocks";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { checkoutHold } from "@/features/agent/composer/isolation";
import { detailOf } from "@/features/agent/composer/Permission";
import type { Agent, Permission, Workspace } from "@/features/agent/contract";
import { PERMISSION_LABEL } from "@/features/agent/words/copy";
import { permissionHelp } from "@/features/agent/words/timeline";
import names from "../../src-tauri/src/live/fixtures/permission-names.json";
import {
  answer,
  button,
  draftOf,
  drawComposer,
  flush,
  NEW,
  pickIn,
  press,
  resetComposer,
  sent,
  setDraft,
  writes,
} from "./fixtures/agent/composer-harness";
import {
  able,
  planSession,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import { callsOf, fake } from "./fixtures/agent/store-harness";
import { worktree } from "./fixtures/agent/summaries";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const CLAUDE =
  "Edits files in its folder freely, and runs common file commands there, such as mkdir, mv and rm. Asks before other commands and anything beyond.";
const CODEX_ALONE = "Edits files and runs commands freely inside its sandbox.";
const CODEX_UNGUARDED = `${CODEX_ALONE} It also changes files that can start programs, such as Git hooks in .husky, without asking.`;
const CODEX = `${CODEX_ALONE} Asks when one has to leave it.`;
const IN_CHECKOUT =
  "In your current checkout, Codex also changes files that can start programs, such as Git hooks in .husky, without asking.";
const ON_BRANCH =
  "Edit works on its own branch, so your files stay as they are.";

const AGENTS = [
  ["claude", CLAUDE],
  ["codex", CODEX],
] as const;
const CHECKOUT: Workspace = {
  mode: "checkout",
  path: "C:/repos/shop",
  branch: "",
  base: "c0ffee",
};

/** The text of the menu's row for “Accept edits”. */
async function acceptEditsRow(user: UserEvent) {
  await user.click(button("Permission: Accept edits"));
  const menu = await screen.findByRole("menu");
  return within(menu).getByRole("menuitemradio", { name: /^Accept edits/ })
    .textContent;
}
const form = (agent: Agent) =>
  drawComposer([], { settings: { defaultAgent: agent as "claude" } });
const bar = () => screen.getByRole("group", { name: "The plan is ready" });
const arms = () =>
  within(
    screen.getByRole("region", { name: "Agents to compare" }),
  ).getAllByRole("listitem");

it("has the names the engine has, no fewer and no more", () => {
  const { unknown, ...known } = PERMISSION_LABEL;
  expect(known).toEqual(names);
  expect(unknown).toBe("Permission unknown");
});

describe("the menu", () => {
  it("has one name and one line for each, the strictest first", async () => {
    fake.answers.agentCapabilities = able({
      permissions: ["askAll", "editFreely", "auto", "full"],
    });
    const { user } = await form("claude");
    await user.click(button("Permission: Accept edits"));
    const rows = await screen.findAllByRole("menuitemradio");
    expect(rows.map((one) => one.textContent)).toEqual([
      "ManualAsks before each edit and command, except simple commands that only read.",
      `Accept edits${CLAUDE}`,
      "AutoEdits files in its folder freely and checks riskier steps itself in your place. It can still ask, and your own Claude settings count too.",
      "Never asksIt can reach everything on this computer and never asks.",
    ]);
  });

  it.each(AGENTS)("is about %s in a new session", async (agent, line) => {
    const { user } = await form(agent);
    expect(await acceptEditsRow(user)).toBe(`Accept edits${line}`);
  });

  it.each(AGENTS)("is about %s in a session", async (agent, line) => {
    const { user } = await drawComposer([session("a", { record: { agent } })]);
    expect(await acceptEditsRow(user)).toBe(`Accept edits${line}`);
  });

  it("says what Codex can write in the current checkout", async () => {
    const { user } = await drawComposer([
      session("a", { record: { agent: "codex", workspace: CHECKOUT } }),
    ]);
    expect(await acceptEditsRow(user)).toBe(
      `Accept edits${CODEX} ${IN_CHECKOUT}`,
    );
  });

  it("goes by the place that is picked for a move to Edit", async () => {
    const { user } = await drawComposer([
      planSession("a", { record: { agent: "codex" } }),
    ]);
    setDraft("a", {
      start: { access: "edit", workspace: { mode: "checkout" } },
    });
    await act(flush);
    expect(await acceptEditsRow(user)).toBe(
      `Accept edits${CODEX} ${IN_CHECKOUT}`,
    );
  });

  it("promises no question of a Codex that can't ask", async () => {
    fake.answers.agentCapabilities = able({ approvals: false });
    const { user } = await form("codex");
    expect(screen.getByText(`${ON_BRANCH} ${CODEX_UNGUARDED}`)).toBeVisible();
    expect(await acceptEditsRow(user)).toBe(`Accept edits${CODEX_UNGUARDED}`);
  });

  it("shortens only the unknown one in a session's row", async () => {
    await drawComposer([session("a", { record: { permission: "unknown" } })]);
    expect(button("Permission: Unknown")).toBeVisible();
  });
});

describe("the line under the form", () => {
  it.each(AGENTS)("is about %s", async (agent, line) => {
    await form(agent);
    expect(screen.getByText(`${ON_BRANCH} ${line}`)).toBeVisible();
  });

  it.each([
    ["claude", CLAUDE],
    ["codex", `${CODEX} ${IN_CHECKOUT}`],
  ] as const)("in the current checkout with %s", async (agent, line) => {
    await form(agent);
    setDraft(NEW, { start: { workspace: { mode: "checkout" } } });
    await act(flush);
    expect(
      screen.getByText(`Edit works in your own files. ${line}`),
    ).toBeVisible();
  });
});

describe("the bar of a ready plan", () => {
  it.each(AGENTS)("is about %s", async (agent, line) => {
    await drawComposer([planSession("a", { record: { agent } })]);
    expect(
      within(bar()).getByText(`Permission: Accept edits. ${line}`),
    ).toBeVisible();
  });

  it("knows where Codex edits, and whether it can ask", async () => {
    fake.answers.agentCapabilities = able({ approvals: false });
    await drawComposer([
      planSession("a", { record: { agent: "codex", workspace: CHECKOUT } }),
    ]);
    expect(
      within(bar()).getByText(
        `Permission: Accept edits. ${CODEX_ALONE} ${IN_CHECKOUT}`,
      ),
    ).toBeVisible();
  });
});

describe("the current checkout, among the places to edit a plan in", () => {
  const WARNING =
    "Codex can change files that start programs there, such as Git hooks in .husky, without asking.";
  async function places(record: Parameters<typeof planSession>[1]) {
    fake.answers.agentCapabilities = able({
      permissions: ["askAll", "editFreely", "auto", "full"],
    });
    const { user } = await drawComposer([planSession("a", record)]);
    await user.click(button("Where to edit"));
    const menu = within(await screen.findByRole("menu"));
    return {
      checkout: menu.getByRole("menuitem", { name: "In my current checkout" }),
      worktree: menu.getByRole("menuitem", { name: "In a new worktree" }),
    };
  }

  it.each(["editFreely", "auto"] as const)(
    "says what Codex can write there at %s",
    async (permission) => {
      const { checkout, worktree } = await places({
        record: { agent: "codex", permission },
      });
      expect(within(checkout).getByText(WARNING)).toBeVisible();
      expect(checkout).toHaveAccessibleDescription(WARNING);
      expect(checkout).not.toHaveAttribute("aria-disabled", "true");
      expect(worktree).toHaveTextContent(/^In a new worktree$/);
    },
  );

  it.each<[Agent, Permission]>([
    ["claude", "editFreely"],
    ["claude", "auto"],
    ["codex", "askAll"],
    ["codex", "full"],
  ])("says nothing about %s at %s", async (agent, permission) => {
    const { checkout } = await places({ record: { agent, permission } });
    expect(checkout).toHaveTextContent(/^In my current checkout$/);
    expect(checkout).not.toHaveAttribute("aria-describedby");
  });

  it("gives only the reason while it is held", async () => {
    const { checkout } = await places({
      record: { agent: "codex", isolation: "container" },
    });
    const reason = checkoutHold("container", "checkout") ?? "";
    expect(checkout).toHaveAttribute("aria-disabled", "true");
    expect(checkout).toHaveAccessibleDescription(reason);
    expect(checkout).toHaveTextContent(`In my current checkout${reason}`);
    expect(within(checkout).queryByText(WARNING)).toBeNull();
  });
});

describe("Edit picked for the next message of a plan", () => {
  const picked = async (agent: Agent, mode: "checkout" | "worktree") => {
    await drawComposer([planSession("a", { record: { agent } })]);
    setDraft("a", {
      start: {
        access: "edit",
        workspace: mode === "checkout" ? { mode } : { mode, from: "main" },
      },
    });
    await act(flush);
    return screen.queryByText(IN_CHECKOUT);
  };

  it("says what Codex changes in the current checkout, before it is sent", async () => {
    expect(await picked("codex", "checkout")).toBeVisible();
  });

  it.each([
    ["codex", "worktree"],
    ["claude", "checkout"],
  ] as const)("adds nothing for %s in a %s", async (agent, mode) => {
    expect(await picked(agent, mode)).toBeNull();
  });
});

describe("a plan handed to Codex, which starts at the press", () => {
  async function handOver(record: object, permissions?: Permission[]) {
    const { user } = await drawComposer([planSession("a", { record })]);
    if (permissions) fake.answers.agentCapabilities = able({ permissions });
    await pickIn(user, "Use another agent", "Codex");
    return user;
  }
  const line = () => within(bar()).queryByText(`${CODEX} ${IN_CHECKOUT}`);

  it("asks first in the current checkout, and starts at the second press", async () => {
    const user = await handOver({ workspace: CHECKOUT });
    expect(writes()).toEqual([]);
    expect(line()).toBeVisible();
    await press(user, "Start editing with Codex");
    expect(writes()).toEqual(["startEditingSession"]);
  });

  it("starts at once in the session's own worktree", async () => {
    await handOver({ workspace: worktree("a") });
    expect(writes()).toEqual(["startEditingSession"]);
  });

  it("starts at once in the current checkout where each edit asks", async () => {
    await handOver({ workspace: CHECKOUT, permission: "askAll" });
    expect(writes()).toEqual(["startEditingSession"]);
  });

  it("says what a stricter level means with Codex", async () => {
    await handOver({ workspace: CHECKOUT, permission: "full" }, [
      "askAll",
      "editFreely",
    ]);
    expect(writes()).toEqual([]);
    expect(line()).toBeVisible();
  });

  it("says it beside a note of Codex's, by what Codex can do", async () => {
    const { user } = await drawComposer([planSession("a")]);
    fake.answers.agentCapabilities = able({
      approvals: false,
      notes: [{ feature: "editFreely", text: "Not quite." }],
    });
    await pickIn(user, "Use another agent", "Codex");
    expect(writes()).toEqual([]);
    expect(within(bar()).getByText("Not quite.")).toBeVisible();
    expect(within(bar()).getByText(CODEX_UNGUARDED)).toBeVisible();
    expect(
      within(bar()).getByText(`Permission: Accept edits. ${CLAUDE}`),
    ).toBeVisible();
  });

  it("names each looser level in front of its line, once", async () => {
    await handOver({ workspace: CHECKOUT, permission: "askAll" }, [
      "editFreely",
      "full",
    ]);
    expect(writes()).toEqual([]);
    for (const text of [
      `“Accept edits”: ${CODEX} ${IN_CHECKOUT}`,
      "“Never asks”: It can reach everything on this computer and never asks.",
    ])
      expect(within(bar()).getAllByText(text)).toHaveLength(1);
    expect(within(bar()).queryByText(IN_CHECKOUT)).toBeNull();
  });
});

describe("agents to compare", () => {
  it("have a line of their own where the agent is another one", async () => {
    const { user } = await form("claude");
    await press(user, /^Send the same task to several agents/);
    const arm = { model: "", effort: "" };
    setDraft(NEW, {
      start: {
        compareWith: [
          { ...arm, agent: "codex" },
          { ...arm, agent: "claude" },
        ],
      },
    });
    await act(flush);
    const [main, other, same] = arms();
    expect(within(other).getByText(CODEX)).toBeVisible();
    for (const one of [main, same])
      expect(within(one).queryByText(/^Edits files/)).toBeNull();
    expect(screen.getByText(`${ON_BRANCH} ${CLAUDE}`)).toBeVisible();
  });

  it("have one for another level of the same agent", async () => {
    const { user } = await form("claude");
    await press(user, /^Send the same task to several agents/);
    const arm = { agent: "claude", model: "", effort: "" } as const;
    setDraft(NEW, {
      start: { compareWith: [{ ...arm, permission: "askAll" }, arm] },
    });
    await act(flush);
    const [, other, same] = arms();
    expect(within(other).getByText(/^Asks before each edit/)).toBeVisible();
    expect(within(same).queryByText(/^(Asks|Edits)/)).toBeNull();
  });

  it("have one while the main choice still has a question", async () => {
    fake.answers.agentCapabilities = able({ permissions: ["full"] });
    const { user } = await form("claude");
    await press(user, /^Send the same task to several agents/);
    setDraft(NEW, {
      start: {
        permission: "auto",
        compareWith: [
          { agent: "claude", model: "", effort: "", permission: "full" },
        ],
      },
    });
    await act(flush);
    expect(screen.getAllByText(/nothing as strict as “Auto”/)[0]).toBeVisible();
    expect(
      within(arms()[1]).getByText(/^It can reach everything/),
    ).toBeVisible();
  });

  it("say what theirs can do, not what the main one can", async () => {
    delete fake.answers.agentCapabilities;
    const { user } = await form("claude");
    await answer("agentCapabilities", able());
    await press(user, /^Send the same task to several agents/);
    await answer("agentCapabilities", able({ approvals: false }));
    expect(within(arms()[1]).getByText(CODEX_UNGUARDED)).toBeVisible();
  });
});

describe("the other lines", () => {
  const at = {
    isolation: "host",
    workspace: "worktree",
    approvals: true,
  } as const;

  it.each(["copilot", "opencode", "antigravity"] as const)(
    "of %s name no exception",
    (agent) => {
      expect(permissionHelp("askAll", { ...at, agent })).toBe(
        "Asks before each edit and command.",
      );
      expect(permissionHelp("editFreely", { ...at, agent })).toBe(
        "Edits files in its folder freely. Asks before commands and anything beyond.",
      );
    },
  );

  it("of Codex at Auto name its reviewer, and the current checkout", () => {
    const line =
      "Like Accept edits, but Codex's own reviewer answers in your place. Your own Codex settings count too.";
    const codex = { ...at, agent: "codex" } as const;
    expect(permissionHelp("auto", codex)).toBe(line);
    expect(permissionHelp("auto", { ...codex, workspace: "checkout" })).toBe(
      `${line} ${IN_CHECKOUT}`,
    );
    expect(permissionHelp("askAll", { ...codex, workspace: "checkout" })).toBe(
      "Asks before each edit and command, except simple commands that only read.",
    );
  });

  it("don't repeat a name that says it all", () => {
    const place = { ...at, agent: "claude", isolation: "unknown" } as const;
    expect(permissionHelp("full", place)).toBe("It never asks.");
    expect(detailOf("full", place)).toBeUndefined();
  });
});

describe("a session at Auto whose model can't run at it", () => {
  const CANT = "This model can't run at Auto.";
  const offer = able({
    permissions: ["askAll", "editFreely", "auto", "full"],
    autoModels: ["default"],
  });
  const at = { permission: "auto", model: "haiku" } as const;

  it("still says Auto, and why it can't, and offers the others", async () => {
    const { user } = await drawComposer([
      session("a", { record: at, capabilities: offer }),
    ]);
    expect(screen.getByText(CANT)).toBeVisible();
    await user.click(button(/^Permission: Auto/));
    const rows = await screen.findAllByRole("menuitemradio");
    expect(rows).toHaveLength(3);
  });

  it("says nothing with a model that can", async () => {
    await drawComposer([
      session("a", { record: { ...at, model: "" }, capabilities: offer }),
    ]);
    expect(button("Permission: Auto")).toBeVisible();
    expect(screen.queryByText(CANT)).toBeNull();
  });

  it("moves to Edit at the stricter level", async () => {
    fake.answers.agentCapabilities = offer;
    await drawComposer([planSession("a", { record: at })]);
    expect(
      within(bar()).getByText(`Permission: Accept edits. ${CLAUDE}`),
    ).toBeVisible();
  });
});

describe("another agent for a session at Auto", () => {
  const CANT = "This model can't run at Auto.";
  const codex = { agent: "codex", permission: "auto" } as const;
  const offer = able({
    permissions: ["askAll", "editFreely", "auto", "full"],
    autoModels: ["default"],
  });
  /** Claude had a turn here with this model before Codex took over. */
  async function toClaude(model: string) {
    const turns = [turn("t0", { model }), turn("t1", { agent: "codex" })];
    fake.answers.agentCapabilities = offer;
    const { user } = await drawComposer([
      session("a", { record: codex, turns, capabilities: offer }),
    ]);
    await user.click(button(/^Agent and model/));
    await user.click(await screen.findByRole("combobox", { name: "Agent" }));
    await user.click(await screen.findByRole("option", { name: /Claude/ }));
    await act(flush);
  }

  it("keeps Auto with a model that has it", async () => {
    await toClaude("");
    expect(sent("configureSession")).toEqual([
      ["a", { agent: "claude", model: "", effort: "" }],
    ]);
  });

  it("asks first where the model it had here doesn't", async () => {
    await toClaude("haiku");
    expect(sent("configureSession")).toEqual([]);
    expect(screen.getByText(/^Claude doesn't offer “Auto”/)).toBeVisible();
    expect(screen.getByText(CANT)).toBeVisible();
  });

  it("asks the same before it edits a plan with it", async () => {
    fake.answers.agentCapabilities = offer;
    const [ready] = planSession("b").turns;
    const { user } = await drawComposer([
      planSession("a", {
        record: codex,
        turns: [
          turn("t0", { access: "plan", model: "haiku" }),
          { ...ready, agent: "codex" },
        ],
      }),
    ]);
    await pickIn(user, "Use another agent", "Claude");
    expect(writes()).toEqual([]);
    expect(within(bar()).getByText(CANT)).toBeVisible();
    await press(user, "Start editing with Claude");
    expect(sent("configureSession")[0]).toEqual([
      "a",
      { agent: "claude", permission: "editFreely" },
    ]);
  });
});

describe("“Accept edits” pressed while it stands in for “Auto”", () => {
  const LEVELS: Permission[] = ["askAll", "editFreely", "auto", "full"];
  const offer = able({ permissions: LEVELS, autoModels: ["default"] });

  it("counts in the form, whatever the model can do later", async () => {
    fake.answers.agentCapabilities = offer;
    const { user } = await form("claude");
    setDraft(NEW, { start: { permission: "auto", model: "haiku" } });
    await act(flush);
    await pickIn(user, /^Permission: Accept edits/, /^Accept edits/);
    setDraft(NEW, ({ start }) => ({ start: { ...start, model: "" } }));
    await act(flush);
    expect(button("Permission: Accept edits")).toBeVisible();
    expect(draftOf(NEW)?.start?.permission).toBe("editFreely");
  });

  it("counts for the message that moves a session to Edit", async () => {
    fake.answers.agentCapabilities = offer;
    const { user } = await drawComposer([
      planSession("a", { record: { permission: "auto", model: "haiku" } }),
    ]);
    setDraft("a", { start: { access: "edit" } });
    await act(flush);
    await pickIn(user, /^Permission: Accept edits/, /^Accept edits/);
    expect(draftOf("a")?.start?.permission).toBe("editFreely");
    expect(screen.queryByText(/goes on at the stricter/)).toBeNull();
  });

  it("changes nothing for a session that runs at it", async () => {
    const { user } = await drawComposer([session("a")]);
    await pickIn(user, /^Permission: Accept edits/, /^Accept edits/);
    expect(writes()).toEqual([]);
  });
});

describe("why a move to Edit leaves Auto", () => {
  const LOSS =
    "At Edit, Claude doesn't offer “Auto”. This session goes on at the stricter “Accept edits”.";
  const without = (text: string, autoPending = false) =>
    able({
      permissions: ["askAll", "editFreely", "full"],
      notes: [{ feature: "auto", text }],
      autoPending,
    });
  const CANT = "This model can't run at Auto.";
  const CHECKING = "Claude is still being asked.";
  const UNREAD = "Claude couldn't be asked.";

  it.each([
    [CHECKING, without(CHECKING, true)],
    [UNREAD, without(UNREAD)],
    [
      CANT,
      able({
        permissions: ["askAll", "editFreely", "auto", "full"],
        autoModels: ["default"],
      }),
    ],
  ])("is said behind it: %s", async (why, said) => {
    fake.answers.agentCapabilities = said;
    await drawComposer([
      planSession("a", { record: { permission: "auto", model: "haiku" } }),
    ]);
    expect(within(bar()).getByText(`${LOSS} ${why}`)).toBeVisible();
    setDraft("a", { start: { access: "edit" } });
    await act(flush);
    expect(screen.getByText(`${LOSS} ${why}`)).toBeVisible();
  });
});

describe("a look at Claude's models", () => {
  const TEXT = "About Auto.";
  const said = (autoPending: boolean) =>
    able({
      permissions: ["askAll", "editFreely", "full"],
      notes: [{ feature: "auto", text: TEXT }],
      autoPending,
    });

  it("is no news while it runs", async () => {
    fake.answers.agentCapabilities = said(true);
    const { user } = await form("claude");
    await user.click(button("Permission: Accept edits"));
    await screen.findByRole("menu");
    expect(screen.queryByText(TEXT)).toBeNull();
  });

  it("is news once it failed", async () => {
    fake.answers.agentCapabilities = said(false);
    const { user } = await form("claude");
    await user.click(button("Permission: Accept edits, new note"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText(TEXT)).toBeVisible();
  });

  it("leaves the row under the keyboard where it was when it ends", async () => {
    fake.answers.agentCapabilities = said(true);
    const { user } = await form("claude");
    // The next answer takes its time.
    delete fake.answers.agentCapabilities;
    button("Permission: Accept edits").focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{End}");
    const row = () =>
      screen.getByRole("menuitemradio", { name: /^Never asks/ });
    expect(row()).toHaveFocus();
    await waitFor(() => expect(callsOf("agentCapabilities")).toHaveLength(1), {
      timeout: 5000,
    });
    await answer(
      "agentCapabilities",
      able({
        permissions: ["askAll", "editFreely", "auto", "full"],
        autoModels: ["default"],
      }),
    );
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(4);
    expect(row()).toHaveFocus();
    await user.keyboard("{Enter}");
    await act(flush);
    expect(draftOf(NEW)?.start?.permission).toBe("full");
  });
});

describe("the form at a stricter level than the one picked", () => {
  const CANT = "This model can't run at Auto.";
  const CHECKING = "Claude is still being asked.";
  const UNREAD = "Claude couldn't be asked.";
  const LEVELS: Permission[] = ["askAll", "editFreely", "auto", "full"];
  const offer = able({ permissions: LEVELS, autoModels: ["default"] });
  const without = (text: string, autoPending: boolean) =>
    able({
      permissions: ["askAll", "editFreely", "full"],
      notes: [{ feature: "auto", text }],
      autoPending,
    });

  it.each([
    [CANT, offer],
    [CHECKING, without(CHECKING, true)],
    [UNREAD, without(UNREAD, false)],
  ])("says once why: %s", async (why, said) => {
    fake.answers.agentCapabilities = said;
    const { user } = await form("claude");
    expect(screen.queryByText(why)).toBeNull();
    setDraft(NEW, { start: { permission: "auto", model: "haiku" } });
    await act(flush);
    expect(button(/^Permission: Accept edits/)).toBeVisible();
    expect(screen.getAllByText(why)).toHaveLength(1);
    await press(user, "Plan");
    expect(screen.queryByText(why)).toBeNull();
  });

  it("says nothing with a level the model has", async () => {
    fake.answers.agentCapabilities = offer;
    await form("claude");
    setDraft(NEW, { start: { permission: "auto" } });
    await act(flush);
    expect(button("Permission: Auto")).toBeVisible();
    expect(screen.queryByText(CANT)).toBeNull();
  });
});

describe("a note of several levels", () => {
  const SHARED = "On Windows some commands can go online.";
  const OWN = "Only at Manual.";
  const OTHER = "It reads its own settings.";
  const said = (...more: { feature: string; text: string }[]) =>
    able({
      permissions: ["askAll", "editFreely", "auto", "full"],
      notes: [
        ...["askAll", "editFreely", "auto"].map((feature) => ({
          feature,
          text: SHARED,
        })),
        { feature: "askAll", text: OWN },
        ...more,
      ],
    });

  it("stands once at the end of the menu, and is no news", async () => {
    fake.answers.agentCapabilities = said();
    const { user } = await form("codex");
    // The form says it with the level in force.
    expect(screen.getAllByText(SHARED)).toHaveLength(1);
    await user.click(button("Permission: Accept edits"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("About Codex here")).toBeVisible();
    expect(within(menu).getAllByText(SHARED)).toHaveLength(1);
    expect(menu).toHaveAccessibleDescription(SHARED);
    const [manual, ...others] = within(menu).getAllByRole("menuitemradio");
    expect(within(manual).getByText(OWN)).toBeVisible();
    for (const one of [manual, ...others])
      expect(within(one).queryByText(SHARED)).toBeNull();
  });

  it("stands beside the agent's other notes, which stay news", async () => {
    const capabilities = said({ feature: "reads", text: OTHER });
    const { user } = await drawComposer([
      session("a", {
        record: { agent: "codex" },
        turns: [turn("t1", { agent: "codex" })],
        capabilities,
      }),
    ]);
    await user.click(button("Permission: Accept edits, new note"));
    const menu = await screen.findByRole("menu");
    expect(menu).toHaveAccessibleDescription(`${OTHER} ${SHARED}`);
    await user.keyboard("{Escape}");
    expect(button("Permission: Accept edits")).toBeVisible();
  });
});
