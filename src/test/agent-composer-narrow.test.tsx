import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanComposer } from "@/features/plan/PlanView";
import {
  ResearchComposer,
  ResearchView,
} from "@/features/research/ResearchView";
import {
  clearResearchFollowUpDraft,
  type ResearchRun,
  setResearchFollowUpDraft,
  useResearchStore,
} from "@/features/research/store";
import { SessionActivation } from "@/features/sessions/SessionActivation";
import { SessionComposer } from "@/features/sessions/SessionComposer";
import { type AgentSession, useSessionsStore } from "@/features/sessions/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The composers' toolbars fold by container queries jsdom never applies, so
// these tests pin the class tokens and group memberships the fold rests on;
// the layout itself is a live check.

vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/ai/sandbox-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox-queries")>()),
  useContainerStatus: () => ({ data: undefined, isError: false }),
}));
vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentSession: vi.fn(() => new Promise(() => undefined)),
  cancelAgentSession: vi.fn(async () => undefined),
  listAgentEffortLevels: vi.fn(async () => ({
    perModel: false,
    levels: ["low", "medium", "high", "xhigh"].map((level) => ({
      level,
      variant: level,
      reason: null,
    })),
    reason: null,
  })),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (path: string) => path,
  repoIdentityStrict: async (path: string) => path,
  repoIdentityUnmemoized: async (path: string) => path,
}));
vi.mock("@/lib/git/api/repo-files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api/repo-files")>()),
  readAgentCommands: async () => [],
}));
vi.mock("@/features/research/persistence", () => ({
  loadPersistedResearch: vi.fn(async () => []),
  savePersistedResearch: vi.fn(async () => undefined),
}));
vi.mock("@/features/plan/persistence", () => ({
  loadPersistedPlans: vi.fn(async () => []),
  savePersistedPlans: vi.fn(async () => undefined),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));

// jsdom implements no scrollIntoView; the composer's `/` menu calls it.
Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repos/alpha";
const start = vi.fn(async (): Promise<string | null> => "s1");
const startEnsemble = vi.fn(async (): Promise<string[]> => []);

const SESSION = {
  id: "s1",
  repoPath: REPO,
  worktreePath: "C:/wt/s1",
  branch: "gd/session/s1",
  base: "abc",
  headHash: "abc",
  claudeSessionId: "c1",
  model: "",
  effort: "",
  isolation: "worktree",
  agent: "claude",
  running: false,
  kept: false,
  turns: [],
} as unknown as AgentSession;

const RUN: ResearchRun = {
  id: "a",
  repoPath: REPO,
  agent: "opencode",
  model: "",
  effort: "",
  depth: "deep",
  sessionId: "sid-a",
  nativeSessionId: "native-a",
  origin: { topic: "Topic", depth: "deep" },
  seed: null,
  generating: false,
  stopped: false,
  text: "# Findings",
  status: "",
  segments: [],
  report: { title: "T", report: "# Findings\n\nThe cache is per repo." },
  costUsd: null,
  reportPath: null,
  error: null,
};

function mount(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>,
  );
}

const textbox = (name: string) => screen.getByRole("textbox", { name });
const agentModel = (root: HTMLElement = document.body) =>
  within(root).getByRole("combobox", { name: "Agent model" });
const agentPicker = (root: HTMLElement = document.body) =>
  within(root).getByRole("combobox", { name: "Agent" });

/** The composer box around a textarea, and its toolbar (the box's last row). */
function parts(field: HTMLElement) {
  const box = field.parentElement;
  const toolbar = box?.lastElementChild;
  if (!(box instanceof HTMLElement) || !(toolbar instanceof HTMLElement))
    throw new Error("no composer box");
  return { box, toolbar };
}

function inputGroup(model: HTMLElement) {
  const group = model.closest<HTMLElement>('[data-slot="input-group"]');
  if (!group) throw new Error("no input group");
  return group;
}

const precedes = (a: Element, b: Element) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

function expectBoxAndToolbar(field: HTMLElement) {
  const { box, toolbar } = parts(field);
  expect(box).toHaveClass("@container/composer");
  expect(toolbar).toHaveClass(
    "flex",
    "flex-wrap",
    "items-center",
    "gap-x-2",
    "gap-y-1.5",
    "border-t",
    "pt-2",
  );
  return toolbar;
}

/** The session composer's fold: one pickers group first, Options and the
 *  submit outside it. */
function expectSessionFold(fold: "task" | "reply", submit: string) {
  const field = textbox(
    fold === "task" ? "Describe a task for the agent" : "Reply to the agent",
  );
  const toolbar = expectBoxAndToolbar(field);
  const w = fold === "task" ? "35rem" : "25rem";
  const group = toolbar.firstElementChild as HTMLElement;
  expect(group).toHaveClass(
    `@max-[${w}]/composer:basis-full`,
    `@max-[${w}]/composer:flex-wrap`,
    `@max-[${w}]/composer:gap-y-1.5`,
  );
  const model = agentModel(group);
  expect(inputGroup(model)).toHaveClass(
    `@max-[${w}]/composer:grow`,
    `@max-[${w}]/composer:basis-28`,
  );
  if (fold === "task") expect(precedes(agentPicker(group), model)).toBe(true);
  else
    expect(
      within(group).queryByRole("combobox", { name: "Agent" }),
    ).not.toBeInTheDocument();
  const options = screen.getByRole("button", { name: "Run options" });
  const send = screen.getByRole("button", { name: submit });
  for (const control of [options, send]) {
    expect(toolbar).toContainElement(control);
    expect(group).not.toContainElement(control);
  }
  expect(precedes(field, group) && precedes(model, options)).toBe(true);
  expect(precedes(options, send)).toBe(true);
  return toolbar;
}

/** The vendored input addon carries its own `order-first`/`order-last`; every
 *  other toolbar element, the model's input group included, gains none. */
function expectNoOrder(toolbar: HTMLElement) {
  const own = [toolbar, ...toolbar.querySelectorAll("*")].filter(
    (el) => el.getAttribute("data-slot") !== "input-group-addon",
  );
  for (const el of own)
    expect(el.getAttribute("class") ?? "").not.toMatch(/(^|[\s:])order-/);
}

beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  start.mockClear();
  startEnsemble.mockClear();
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo", repoPath: REPO, repoTab: "agent" });
  useSessionsStore.setState(useSessionsStore.getInitialState(), true);
  useSessionsStore.setState({ start, startEnsemble });
  useResearchStore.setState({ runs: [], activeResearchId: null });
  clearResearchFollowUpDraft(RUN.id);
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("session composer fold", () => {
  it("the new-task toolbar groups Agent then Agent model under the 35rem fold, with Run options and Send outside", async () => {
    mount(
      <SessionComposer
        repoPath={REPO}
        session={null}
        examples={["Write unit tests"]}
      />,
    );
    await screen.findByRole("button", { name: "Send" });
    expectSessionFold("task", "Send");
  });

  it("keeps the fold with a typed draft, a twelve-line draft and an open / list", async () => {
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    await user.type(field, "Fix");
    expectSessionFold("task", "Send");
    await user.clear(field);
    await user.paste(`${"line\n".repeat(11)}line`);
    expect(field).toHaveValue(`${"line\n".repeat(11)}line`);
    expectSessionFold("task", "Send");
    await user.clear(field);
    await user.type(field, "/");
    await screen.findByRole("listbox", { name: "Slash commands" });
    expectSessionFold("task", "Send");
  });

  it("the reply toolbar groups the model alone under the 25rem fold, with Send or Stop outside", async () => {
    const view = mount(<SessionComposer repoPath={REPO} session={SESSION} />);
    await screen.findByRole("button", { name: "Send" });
    expectSessionFold("reply", "Send");
    view.unmount();
    mount(
      <SessionComposer
        repoPath={REPO}
        session={{ ...SESSION, running: true }}
      />,
    );
    await screen.findByRole("button", { name: "Stop" });
    expectSessionFold("reply", "Stop");
  });

  it("Best-of-N mode renders no pickers group", async () => {
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    await user.click(screen.getByRole("button", { name: "Run options" }));
    await user.click(await screen.findByRole("radio", { name: "Best-of-N" }));
    const { toolbar } = parts(textbox("Describe a task for the agent"));
    expect(
      screen.queryByRole("combobox", { name: "Agent model" }),
    ).not.toBeInTheDocument();
    expect(toolbar.querySelector('[class*="composer:basis-full"]')).toBeNull();
    expect(toolbar).toContainElement(
      screen.getByRole("button", { name: "Best-of-N…" }),
    );
  });

  it("a Run mode flip keeps the Options popover open and the pressed radio focused", async () => {
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    await user.click(screen.getByRole("button", { name: "Run options" }));
    const ensemble = await screen.findByRole("radio", { name: "Best-of-N" });
    await user.click(ensemble);
    await waitFor(() =>
      expect(
        screen.queryByRole("combobox", { name: "Agent" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("radio", { name: "Best-of-N" })).toHaveFocus();

    await user.click(screen.getByRole("radio", { name: "Single" }));
    await screen.findByRole("combobox", { name: "Agent" });
    expect(screen.getByRole("radio", { name: "Single" })).toHaveFocus();
    expect(
      screen.getByRole("radio", { name: "Best-of-N" }),
    ).toBeInTheDocument();
  });

  it("keeps the document order and adds no order- class under the toolbar", async () => {
    mount(<SessionComposer repoPath={REPO} session={null} />);
    await screen.findByRole("button", { name: "Send" });
    const field = textbox("Describe a task for the agent");
    const chain = [
      field,
      agentPicker(),
      agentModel(),
      screen.getByRole("button", { name: "Run options" }),
      screen.getByRole("button", { name: "Send" }),
    ];
    for (let i = 1; i < chain.length; i++)
      expect(precedes(chain[i - 1], chain[i])).toBe(true);
    expectNoOrder(parts(field).toolbar);
  });

  it("Enter starts once with the typed text, and Shift+Enter starts nothing", async () => {
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    await user.type(field, "Fix the parser");
    await user.type(field, "{Shift>}{Enter}{/Shift}");
    expect(start).not.toHaveBeenCalled();
    await user.type(field, "{Enter}");
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(start.mock.calls[0])).toContain("Fix the parser");
  });
});

/** The intro's scroll region centers safely: a taller folded toolbar can't
 *  push its heading above the scroll origin. */
function expectSafeIntro() {
  const regions = screen
    .getAllByRole("heading", { level: 2 })
    .map((h) => h.closest(".overflow-y-auto"))
    .filter((r) => r !== null);
  expect(regions).toHaveLength(1);
  expect(regions[0]).toHaveClass("justify-center-safe");
  expect(regions[0]).not.toHaveClass("justify-center");
}

describe("plan and research composer folds", () => {
  it("the plan toolbar groups Agent then Agent model under the 35rem fold, its hint on the composer's width", async () => {
    mount(
      <PlanComposer
        repoPath={REPO}
        seed={{ repoPath: REPO, issueTitle: "Rate limit the client" }}
      />,
    );
    expectSafeIntro();
    const field = textbox("Describe a task to plan");
    const toolbar = expectBoxAndToolbar(field);
    const group = toolbar.firstElementChild as HTMLElement;
    expect(group).toHaveClass(
      "@max-[35rem]/composer:basis-full",
      "@max-[35rem]/composer:flex-wrap",
      "@max-[35rem]/composer:gap-y-1.5",
    );
    const model = agentModel(group);
    expect(precedes(agentPicker(group), model)).toBe(true);
    expect(inputGroup(model)).toHaveClass(
      "@max-[35rem]/composer:grow",
      "@max-[35rem]/composer:basis-28",
    );
    for (const name of ["Run options", "Plan"]) {
      const control = within(toolbar).getByRole("button", { name });
      expect(group).not.toContainElement(control);
    }
    const hint = within(toolbar).getByText(/to plan$/);
    expect(hint).toHaveClass("@min-[42rem]/composer:inline");
    expect(hint).not.toHaveClass("sm:inline");
    expectNoOrder(toolbar);
  });

  it.each(["brainstorm", "deep"] as const)(
    "the research toolbar groups intent then the agent-and-model pair (%s)",
    async (depth) => {
      mount(
        <ResearchComposer
          repoPath={REPO}
          seed={{ repoPath: REPO, topic: "Caching", depth }}
        />,
      );
      expectSafeIntro();
      const field = textbox("Describe a topic to research");
      const toolbar = expectBoxAndToolbar(field);
      const group = toolbar.firstElementChild as HTMLElement;
      expect(group).toHaveClass(
        "@max-[44rem]/composer:basis-full",
        "@max-[44rem]/composer:flex-wrap",
        "@max-[44rem]/composer:gap-y-1.5",
      );
      const intent = within(group).getByRole("combobox", {
        name: "Research intent",
      });
      const pair = group.lastElementChild as HTMLElement;
      expect(pair).toHaveClass(
        "@max-[44rem]/composer:grow",
        "@max-[31rem]/composer:basis-full",
        "@max-[31rem]/composer:flex-wrap",
        "@max-[31rem]/composer:gap-y-1.5",
      );
      expect(pair).not.toContainElement(intent);
      const model = agentModel(pair);
      expect(precedes(agentPicker(pair), model)).toBe(true);
      expect(inputGroup(model)).toHaveClass(
        "@max-[44rem]/composer:grow",
        "@max-[44rem]/composer:basis-28",
      );
      for (const name of ["Run options", "Research"]) {
        const control = within(toolbar).getByRole("button", { name });
        expect(group).not.toContainElement(control);
      }
      const hint = within(toolbar).getByText(/to research$/);
      expect(hint).toHaveClass("@min-[54rem]/composer:inline");
      expect(hint).not.toHaveClass("sm:inline");
      expectNoOrder(toolbar);
    },
  );

  it.each([
    ["idle with Send held", false],
    ["generating", true],
  ] as const)(
    "the research follow-up groups intent and the agent label, the model box outside (%s)",
    async (_state, generating) => {
      // While generating, the draft has text, so only the generation can
      // hold Send.
      if (generating) setResearchFollowUpDraft(RUN.id, { text: "Dig deeper" });
      useResearchStore.setState({
        runs: [{ ...RUN, generating }],
        activeResearchId: "a",
      });
      mount(<ResearchView />);
      const field = textbox("Continue the research");
      expect(field).toHaveValue(generating ? "Dig deeper" : "");
      const toolbar = expectBoxAndToolbar(field);
      const group = toolbar.firstElementChild as HTMLElement;
      expect(group).toHaveClass("@max-[30rem]/composer:basis-full");
      within(group).getByRole("combobox", { name: "Research intent" });
      expect(
        group.querySelector(
          '[title="The agent can\'t change mid-conversation"]',
        ),
      ).not.toBeNull();
      const model = within(toolbar).getByRole("combobox", {
        name: "Agent model",
      });
      const box = inputGroup(model);
      expect(box.parentElement).toBe(toolbar);
      expect(box).toHaveClass(
        "@max-[30rem]/composer:grow",
        "@max-[30rem]/composer:basis-28",
      );
      const send = within(toolbar).getByRole("button", { name: "Send" });
      expect(send.matches(":disabled, [aria-disabled='true']")).toBe(true);
      expect(group).not.toContainElement(send);
      const hint = within(toolbar).getByText(/send · /);
      expect(hint).toHaveClass("@min-[39rem]/composer:inline");
      expect(hint).not.toHaveClass("sm:inline");
      expectNoOrder(toolbar);
    },
  );
});

describe("mode strip", () => {
  it("shortens two tab labels under its own container query while every name stays the full label", async () => {
    mount(<SessionActivation repoPath={REPO} />);
    expectSafeIntro();
    const list = screen.getByRole("tablist");
    expect(list.closest(".\\@container\\/agent-modes")).not.toBeNull();
    expect(list.getAttribute("class") ?? "").not.toContain("agent-modes");
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.getAttribute("class") ?? "")).not.toEqual(
      expect.arrayContaining([expect.stringContaining("agent-modes")]),
    );
    const named = [
      screen.getByRole("tab", { name: "Delegate a task" }),
      screen.getByRole("tab", { name: "Plan a task" }),
      screen.getByRole("tab", { name: "Research" }),
    ];
    expect(named).toEqual(tabs);
    for (const [tab, label, short] of [
      [named[0], "Delegate a task", "Delegate"],
      [named[1], "Plan a task", "Plan"],
    ] as const) {
      expect(tab).toHaveAttribute("title", label);
      const spans = [...tab.children];
      expect(spans).toHaveLength(2);
      expect(spans[0].tagName).toBe("SPAN");
      expect(spans[0]).toHaveTextContent(label);
      expect(spans[0].getAttribute("class")).toBe(
        "@max-[20rem]/agent-modes:sr-only",
      );
      expect(spans[1].tagName).toBe("SPAN");
      expect(spans[1]).toHaveAttribute("aria-hidden", "true");
      expect(spans[1]).toHaveTextContent(short);
      expect(spans[1].getAttribute("class")).toBe(
        "hidden @max-[20rem]/agent-modes:inline",
      );
    }
    expect(named[2]).not.toHaveAttribute("title");
    expect(named[2].querySelector("[aria-hidden]")).toBeNull();
    expect(named[2]).toHaveTextContent(/^Research$/);
  });

  it("switches mode by tab as before", async () => {
    const user = userEvent.setup();
    mount(<SessionActivation repoPath={REPO} />);
    await user.click(screen.getByRole("tab", { name: "Plan a task" }));
    await waitFor(() => textbox("Describe a task to plan"));
    await act(async () => undefined);
  });
});
