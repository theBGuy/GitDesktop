// The ways into the one composer from outside the Agent tab.
import "./fixtures/agent/composer-mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentScreen } from "@/features/agent/AgentScreen";
import {
  PlanIssueButton,
  SolveIssueButton,
} from "@/features/agent/entry/IssueButtons";
import { useAgentStore } from "@/features/agent/store";
import { openNewSession, useBoxRequest } from "@/features/agent/store/entry";
import { TabPanel } from "@/features/repository/TabPanel";
import { type AgentKind, kindProvider } from "@/lib/ai/agent";
import type { AppSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { composerClient } from "./fixtures/agent/composer-client";
import {
  box,
  commitIs,
  draftOf,
  flush,
  NEW,
  resetComposer,
  setDraft,
  writes,
} from "./fixtures/agent/composer-harness";
import { REPO } from "./fixtures/agent/summaries";

const KINDS: AgentKind[] = [
  "claude",
  "codex",
  "copilot",
  "opencode",
  "antigravity",
];
const TITLE = "Totals are off by one";
const BODY = "Steps: open the report.";
const COMMENTS = [{ author: "ana", body: "It is the other report." }];
const SENTENCE = "Investigate this issue and fix it.";

beforeEach(async () => {
  Element.prototype.scrollTo ??= () => undefined;
  await resetComposer();
  useUiStore.setState({ repoTab: "issues" });
});

/** The issue view and the Agent tab, one of them on screen, as RepositoryView has it. */
function Tabs({ number, reason }: { number?: number; reason?: string }) {
  const tab = useUiStore((s) => s.repoTab);
  const issue = {
    title: TITLE,
    body: BODY,
    comments: COMMENTS,
    number,
    disabledReason: reason,
  };
  return (
    <>
      <TabPanel active={tab === "issues"}>
        <PlanIssueButton {...issue} />
        <SolveIssueButton {...issue} />
      </TabPanel>
      <TabPanel active={tab === "agent"}>
        <AgentScreen repoPath={REPO} />
      </TabPanel>
    </>
  );
}

async function draw({
  found = true,
  atPath,
  oid = "abc123",
  settings = {},
  ...props
}: {
  /** Null = the first agent hasn't answered, and the others aren't there. */
  found?: boolean | null;
  /** Whether Claude is at the program path in Settings. The others aren't there then. */
  atPath?: boolean;
  oid?: string | null;
  settings?: Partial<AppSettings>;
  number?: number;
  reason?: string;
} = {}) {
  const cliPath = "C:/tools/claude.exe";
  const { ai } = DEFAULT_SETTINGS;
  const client = composerClient({
    ...(atPath !== undefined && {
      ai: { ...ai, provider: "claude-cli" as const, cliPath },
    }),
    ...settings,
  });
  const fresh = { updatedAt: Date.now() + 1e9 };
  client.setQueryData(
    ["agent-detect", "claude-cli", cliPath],
    { found: atPath },
    fresh,
  );
  for (const kind of found === null ? KINDS.slice(1) : KINDS)
    client.setQueryData(
      ["agent-detect", kindProvider(kind), ""],
      { found: (atPath === undefined || kind === "claude") && found === true },
      fresh,
    );
  client.setQueryData(
    ["repo", REPO, "status"],
    { branch: { oid }, entries: [] },
    fresh,
  );
  commitIs(oid);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={client}>
      <Tabs {...props} />
    </QueryClientProvider>,
  );
  await act(flush);
  return user;
}
const issue = (ref?: string) => ({
  type: "issue",
  title: TITLE,
  body: `${BODY}\n\nana: It is the other report.`,
  ref,
});

describe("an issue's buttons", () => {
  it.each([
    ["Plan", "plan", ""],
    ["Solve with agent", "edit", SENTENCE],
  ])(
    "%s fills an empty box, starts nothing and gives it the focus",
    async (name, access, text) => {
      const user = await draw({ number: 12 });
      await user.click(screen.getByRole("button", { name }));
      await act(flush);
      expect(useUiStore.getState().repoTab).toBe("agent");
      expect(draftOf(NEW)).toMatchObject({ text, context: [issue("#12")] });
      expect(draftOf(NEW)?.start).toEqual({ access });
      expect(box()).toHaveValue(text);
      expect(box()).toHaveFocus();
      expect(writes()).toEqual([]);
    },
  );

  it.each([
    ["Plan", "plan"],
    ["Solve with agent", "edit"],
  ])(
    "%s leaves typed text as it is and only adds the issue",
    async (name, access) => {
      const typed = "  My own words,\n  as I left them ";
      setDraft(NEW, { text: typed });
      const user = await draw();
      await user.click(screen.getByRole("button", { name }));
      await act(flush);
      expect(draftOf(NEW)?.text).toBe(typed);
      expect(draftOf(NEW)?.context).toEqual([issue()]);
      expect(draftOf(NEW)?.start).toEqual({ access });
      expect(box()).toHaveFocus();
    },
  );

  it.each([
    [
      "files",
      {
        attachments: [{ id: "f", name: "a.txt", mime: "text/plain", bytes: 1 }],
      },
    ],
    [
      "comments",
      {
        comments: [
          {
            path: "a.ts",
            line: 1,
            side: "new" as const,
            excerpt: "x",
            text: "why?",
          },
        ],
      },
    ],
  ])(
    "Solve suggests no sentence for a box that holds %s",
    async (_, content) => {
      setDraft(NEW, content);
      const user = await draw({ number: 12 });
      await user.click(
        screen.getByRole("button", { name: "Solve with agent" }),
      );
      await act(flush);
      expect(draftOf(NEW)).toMatchObject({
        ...content,
        text: "",
        context: [issue("#12")],
      });
    },
  );

  it("takes the suggested sentence back with the next issue", async () => {
    const user = await draw({ number: 12 });
    await user.click(screen.getByRole("button", { name: "Solve with agent" }));
    act(() => useUiStore.setState({ repoTab: "issues" }));
    await user.click(screen.getByRole("button", { name: "Plan" }));
    expect(draftOf(NEW)?.text).toBe("");
    expect(draftOf(NEW)?.context).toEqual([issue("#12")]);
  });

  it("wait with their reason while the issue loads", async () => {
    const user = await draw({ reason: "This issue is still loading." });
    const plan = screen.getByRole("button", { name: "Plan" });
    expect(plan).toHaveAccessibleDescription(/This issue is still loading\./);
    await user.click(plan);
    expect(useUiStore.getState().repoTab).toBe("issues");
    expect(draftOf(NEW)).toBeUndefined();
  });

  it("aren't there with the AI features hidden", async () => {
    await draw({ settings: { hideAi: true } });
    expect(screen.queryByRole("button", { name: "Plan" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Solve/ })).toBeNull();
  });
});

describe("the focus after a request for a new session", () => {
  const beside = () => {
    const button = document.body.appendChild(document.createElement("button"));
    act(() => button.focus());
    return button;
  };

  it("goes to the box from a control beside it, once per request", async () => {
    await draw();
    act(() => useUiStore.setState({ repoTab: "agent" }));
    const button = beside();
    act(() => openNewSession(REPO, { start: { access: "research" } }));
    expect(box()).toHaveFocus();
    act(() => button.focus());
    setDraft(NEW, { text: "x" });
    expect(button).toHaveFocus();
    act(() => openNewSession(REPO));
    expect(box()).toHaveFocus();
    button.remove();
  });

  it("isn't taken for another repository, whose landing is still on its way", async () => {
    const { openAgentTab } = useUiStore.getState();
    const landing = vi.fn();
    await draw();
    act(() => useUiStore.setState({ repoTab: "agent", openAgentTab: landing }));
    const button = beside();
    act(() => openNewSession("C:/repos/docs"));
    expect(landing).toHaveBeenCalledOnce();
    expect(button).toHaveFocus();
    button.remove();
    useUiStore.setState({ openAgentTab });
  });
});

describe("a request for the focus that isn't answered", () => {
  const waits = () => useBoxRequest.getState().box;

  it("is over once it was, also for a screen drawn anew", async () => {
    await draw();
    act(() => useUiStore.setState({ repoTab: "agent" }));
    act(() => openNewSession(REPO));
    expect(box()).toHaveFocus();
    expect(waits()).toBeNull();
  });

  it("is none while unsaved settings keep the landing away", async () => {
    // "Keep editing": the guard never goes on with the move.
    const guard = vi.fn();
    await draw();
    act(() =>
      useUiStore.setState({ view: "settings", settingsLeaveGuard: guard }),
    );
    act(() => openNewSession(REPO));
    expect(guard).toHaveBeenCalledOnce();
    expect(waits()).toBeNull();
    // "Discard" goes on with it. The focus is elsewhere, so only the request moves it.
    const button = document.body.appendChild(document.createElement("button"));
    act(() => button.focus());
    await act(async () => {
      useUiStore.setState({ settingsLeaveGuard: null });
      guard.mock.calls[0][0]();
      await flush();
    });
    expect(useUiStore.getState().repoTab).toBe("agent");
    expect(box()).toHaveFocus();
    button.remove();
  });

  it.each<[string, () => void]>([
    ["a session", () => useAgentStore.setState({ activeId: "s" })],
    [
      "another repository",
      () => useUiStore.setState({ repoPath: "C:/repos/docs" }),
    ],
    ["another tab", () => useUiStore.setState({ repoTab: "issues" })],
    ["another view", () => useUiStore.setState({ view: "help" })],
  ])("ends with the way to %s", (_, go) => {
    // No screen is drawn yet that could answer it.
    openNewSession(REPO);
    expect(waits()).toEqual({ repoPath: REPO });
    act(go);
    expect(waits()).toBeNull();
  });
});

describe("what stands in the way of a first session", () => {
  const show = () => act(() => useUiStore.setState({ repoTab: "agent" }));
  const NO_AGENT = /^No agent was found on this computer/;
  const NO_COMMIT = /^Make a first commit/;

  it("says that no agent is installed, and leads to Settings", async () => {
    const { openSettings } = useUiStore.getState();
    const opened = vi.fn();
    useUiStore.setState({ openSettings: opened });
    const user = await draw({ found: false });
    show();
    expect(screen.getByText(NO_AGENT)).toHaveTextContent(
      "Install Claude, Codex, Copilot, opencode or Antigravity to start a session.",
    );
    expect(box()).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(opened).toHaveBeenCalledWith("ai");
    useUiStore.setState({ openSettings });
  });

  it.each([
    ["one is there", { found: true }],
    ["one hasn't answered", { found: null }],
    [
      "they run in a container",
      { found: false, settings: { agentIsolation: "container" as const } },
    ],
  ])("says nothing when %s", async (_, options) => {
    await draw(options);
    show();
    expect(screen.queryByText(NO_AGENT)).toBeNull();
  });

  it.each([
    ["shows for one that is only at the path in Settings", true, false],
    ["doesn't for one that a session finds without it", false, true],
  ])("%s", async (_, atPath, found) => {
    await draw({ atPath, found });
    show();
    expect(screen.queryAllByText(NO_AGENT)).toHaveLength(found ? 0 : 1);
  });

  it("asks for an agent on this computer at a level that only reads", async () => {
    setDraft(NEW, { start: { access: "plan" } });
    await draw({ found: false, settings: { agentIsolation: "container" } });
    show();
    expect(screen.getByText(NO_AGENT)).toBeInTheDocument();
  });

  it("offers the current checkout where nothing is committed yet", async () => {
    const user = await draw({ oid: null });
    show();
    expect(screen.getByText(NO_COMMIT)).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Use the current checkout" }),
    );
    expect(draftOf(NEW)?.start).toEqual({ workspace: { mode: "checkout" } });
    expect(screen.queryByText(NO_COMMIT)).toBeNull();
  });

  it("holds Start with the same reason, until another place is picked", async () => {
    setDraft(NEW, { text: "Do it" });
    const user = await draw({ oid: null });
    show();
    await act(flush);
    const start = screen.getByRole("button", { name: "Start" });
    expect(start).toHaveAccessibleDescription(NO_COMMIT);
    await user.click(start);
    await user.type(box(), "{Enter}");
    expect(writes()).toEqual([]);
    await user.click(
      screen.getByRole("button", { name: "Use the current checkout" }),
    );
    await user.click(start);
    await act(flush);
    expect(writes()).toEqual(["createSession"]);
  });

  it("doesn't hold a start from a branch that has commits", async () => {
    setDraft(NEW, {
      text: "Do it",
      start: { workspace: { mode: "worktree", from: "release" } },
    });
    await draw({ oid: null });
    show();
    await act(flush);
    expect(screen.queryByText(NO_COMMIT)).toBeNull();
    expect(screen.getByRole("button", { name: "Start" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("takes one agent to the checkout when several were to compare", async () => {
    setDraft(NEW, {
      start: { compareWith: [{ agent: "codex", model: "", effort: "" }] },
    });
    const user = await draw({ oid: null });
    show();
    await user.click(
      screen.getByRole("button", { name: "Use the current checkout" }),
    );
    expect(draftOf(NEW)?.start).toEqual({ workspace: { mode: "checkout" } });
    expect(screen.queryByText(NO_COMMIT)).toBeNull();
  });

  it("says nothing about commits to a session that only reads", async () => {
    setDraft(NEW, { start: { access: "plan" } });
    await draw({ oid: null });
    show();
    expect(screen.queryByText(NO_COMMIT)).toBeNull();
  });
});
