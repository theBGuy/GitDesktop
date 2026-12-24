// What the edits of a copy that only read start from, and what a start from a stranger's pull
// request asks first.
import "./fixtures/agent/composer-mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { AgentScreen } from "@/features/agent/AgentScreen";
import type { NewSession, SessionRecord } from "@/features/agent/contract";
import { startFromPull } from "@/features/agent/entry/start-from-pull";
import { letFilesRunPrompt } from "@/features/agent/words/pull";
import { useContainerStatus } from "@/lib/ai/sandbox-queries";
import { fetchPrHead, gitBranchTips } from "@/lib/git/api";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { composerClient } from "./fixtures/agent/composer-client";
import {
  answer,
  box,
  button,
  commitIs,
  draftOf,
  drawComposer,
  flush,
  NEW,
  notice,
  pickIn,
  press,
  refuse,
  resetComposer,
  sent,
  setDraft,
  unsent,
} from "./fixtures/agent/composer-harness";
import { plan, planSession, turn } from "./fixtures/agent/composer-sessions";
import { channelOf, emit, fake } from "./fixtures/agent/store-harness";
import {
  OTHER_REPO,
  REPO,
  summary,
  worktree,
} from "./fixtures/agent/summaries";
import { holdExitAnimations } from "./hold-exit-animations";

beforeEach(resetComposer);

const reads = turn("q", { access: "plan", items: [plan("ready")] });
/** A copy made without editing. */
const copy = (id: string, of: string) =>
  planSession(id, {
    turns: [
      turn("t1", { checkpoint: { type: "commit", hash: "1".repeat(40) } }),
      reads,
    ],
    record: { links: [{ type: "forkOf", sessionId: of }] },
  });
const owner = (record: Partial<SessionRecord> = {}) =>
  planSession("p", {
    record: { access: "edit", workspace: worktree("p"), ...record },
  });
const CONTAINER_READY = {
  data: {
    runtime: "docker",
    ready: true,
    imagePresent: true,
    imageMatches: true,
    opencodeOutdated: false,
  },
  isError: false,
} as never;
const bar = (start: string) => `On a new branch from ${start}.`;
const FROM_P = "the newest commit of “Session p”";

describe("a copy made without editing", () => {
  it("starts where the session it reads is now, and sends no commit", async () => {
    const { user } = await drawComposer([copy("a", "p"), owner()]);
    expect(screen.getByText(bar(FROM_P))).toBeVisible();
    await press(user, "Start editing");
    expect(sent("startEditingSession")).toEqual([
      ["a", { mode: "worktree", from: "main" }, undefined],
    ]);
  });

  it("names it by the first 60 characters of a long title", async () => {
    const title = `${"Do exactly these steps ".repeat(8)}and stop`;
    await drawComposer([copy("a", "p"), owner({ title })]);
    const short = `${title.slice(0, 59)}…`;
    expect(
      screen.getByText(bar(`the newest commit of “${short}”`)),
    ).toBeVisible();
  });

  it("finds that session through a copy of a copy", async () => {
    await drawComposer([copy("b", "a"), copy("a", "p"), owner()]);
    expect(screen.getByText(bar(FROM_P))).toBeVisible();
  });

  it("offers no branch when Edit is picked, which would count for nothing", async () => {
    const { user } = await drawComposer([copy("a", "p"), owner()]);
    await pickIn(user, /^What the agent may do/, /^Edit/);
    expect(screen.getByText(`from ${FROM_P}`)).toBeVisible();
    expect(screen.queryByRole("combobox", { name: /starts from/ })).toBeNull();
  });

  it.each<[string, Partial<SessionRecord> | null]>([
    ["is gone", null],
    ["is kept", { kept: true }],
    ["is losing its folder", { removingSince: 1, removingBy: "keep" }],
    [
      "works in the user's checkout",
      { workspace: { mode: "checkout", path: "C:/r", branch: "", base: "" } },
    ],
  ])("starts from the branch when that session %s", async (_, record) => {
    const { user } = await drawComposer([
      copy("a", "p"),
      ...(record ? [owner(record)] : []),
    ]);
    expect(screen.getByText(bar("main"))).toBeVisible();
    await pickIn(user, /^What the agent may do/, /^Edit/);
    screen.getByRole("combobox", { name: "Branch it starts from: main" });
  });

  describe("taken into a container", () => {
    const [OLD, NEWEST] = ["a", "b"].map((one) => one.repeat(40));
    const tipIs = (tip: string | null) =>
      vi
        .mocked(gitBranchTips)
        .mockImplementation(async (_, [branch]) =>
          tip === null ? {} : ({ [branch]: tip } as Record<string, string>),
        );
    const starts = () =>
      sent("createSession").map(([one]) => (one as NewSession).workspace);
    async function taken() {
      vi.mocked(useContainerStatus).mockReturnValue(CONTAINER_READY);
      const { user } = await drawComposer([copy("a", "p"), owner()], {
        settings: { agentImageProviders: ["claude"] },
      });
      await pickIn(user, "Where to edit", "In a container, as a new session");
      await act(flush);
      return user;
    }

    it("starts at that session's newest commit, and never names its branch", async () => {
      tipIs(OLD);
      const user = await taken();
      expect(vi.mocked(gitBranchTips).mock.lastCall?.[1]).toEqual([
        "gd/session/p",
      ]);
      expect(draftOf(NEW)?.start).toMatchObject({
        isolation: "container",
        workspace: { mode: "worktree", from: OLD },
      });
      expect(
        screen.getByRole("combobox", {
          name: `What it starts from: ${FROM_P}`,
        }),
      ).toHaveTextContent(`from ${FROM_P}`);
      expect(document.body.textContent).not.toContain("gd/session/p");
      // It went on meanwhile.
      tipIs(NEWEST);
      await press(user, "Start");
      expect(starts()).toEqual([{ mode: "worktree", from: NEWEST }]);
    });

    it("starts at the picked commit once that branch is gone", async () => {
      tipIs(OLD);
      const user = await taken();
      tipIs(null);
      await press(user, "Start");
      expect(starts()).toEqual([{ mode: "worktree", from: OLD }]);
    });

    it("starts once for two presses, and not what changed after them", async () => {
      tipIs(OLD);
      const user = await taken();
      const answers: ((tips: Record<string, string>) => void)[] = [];
      vi.mocked(gitBranchTips).mockImplementation(
        () => new Promise((resolve) => answers.push(resolve)),
      );
      await press(user, "Start");
      await press(user, "Start");
      expect(answers).toHaveLength(1);
      setDraft(NEW, { text: "Something else" });
      await act(async () => {
        answers[0]({ "gd/session/p": NEWEST });
        await flush();
      });
      expect(starts()).toEqual([]);
      expect(notice()).toContain(
        "You changed this before it started. Press Start again.",
      );
    });

    it("opens nothing when that commit can't be read", async () => {
      vi.mocked(gitBranchTips).mockRejectedValue(new Error("no git"));
      await taken();
      expect(draftOf(NEW)?.start?.workspace).toBeUndefined();
      expect(vi.mocked(toast.error).mock.lastCall?.[0]).toMatch(
        /^The newest commit of “Session p” couldn't be read, so no new session was opened[.] no git/,
      );
    });
  });
});

it("starts from the branch when it is no copy", async () => {
  await drawComposer([planSession("a")]);
  expect(screen.getByText(bar("main"))).toBeVisible();
});

describe("a start from a stranger's pull request", () => {
  const PULL = { number: 12, ref: "#12", lens: "origin" } as const;
  const [PICKED, NEWEST] = ["a", "b"].map((one) => one.repeat(40));
  const FILES = [".claude/", ".mcp.json"];
  const headIs = (commit: string, runs: string[]) =>
    vi.mocked(fetchPrHead).mockResolvedValue({
      commit,
      branch: "feat",
      sameRepo: runs.length === 0,
      runs,
    });
  const starts = () =>
    sent("createSession").map(([one]) => (one as NewSession).workspace);
  const dialog = () => screen.queryByRole("dialog");
  const isGone = () => vi.waitFor(() => expect(dialog()).toBeNull());
  const TITLE = "Start from #12 and let its files run programs?";

  // A question holds the next one until it has closed, which only its host reports.
  afterEach(async () => {
    act(() => useConfirm.getState().answer(false));
    await isGone();
  });

  /** Picked, with a message in the box. */
  async function draw(picked: string[] = FILES) {
    vi.mocked(toast.info).mockClear();
    vi.mocked(toast.error).mockClear();
    headIs(PICKED, picked);
    const { user } = await drawComposer();
    render(<ConfirmDialogHost />);
    await act(() => startFromPull(REPO)(PULL));
    await user.type(box(), "Review it");
    expect(dialog()).toBeNull();
    headIs(NEWEST, FILES);
    return user;
  }
  /** The first start reads the settings again before it fetches. */
  async function start(user: UserEvent, name: string | RegExp = "Start") {
    await press(user, name);
    for (let i = 0; i < 3; i++) await act(flush);
  }
  const agree = (user: UserEvent) => press(user, "Start");

  it("names its files, and starts nothing until the user agrees", async () => {
    const user = await draw();
    await start(user);
    expect(starts()).toEqual([]);
    expect(dialog()).toHaveAccessibleName(TITLE);
    expect(dialog()).toHaveTextContent(
      "It has .claude/ and .mcp.json, and an agent that edits, or Git, can run what they say on your computer without asking you first. If you don't know the author, look through what this pull request changes before you start.",
    );
    await agree(user);
    await vi.waitFor(() =>
      expect(starts()).toEqual([{ mode: "worktree", from: NEWEST }]),
    );
  });

  it("names twelve of them at most, and how many more there are", () => {
    const names = Array.from({ length: 13 }, (_, i) => `f${i + 1}`);
    const says = (runs: string[]) => letFilesRunPrompt("#12", runs, "").body;
    expect(says(names.slice(0, 12))).toContain("f10, f11 and f12, and an");
    expect(says(names)).toContain("f11, f12 and 1 more, and an");
    expect(says(names)).not.toContain("f13");
  });

  it("names every one of a few", () => {
    const five = [".agents/", ".claude/", ".codex/", ".mcp.json", "AGENTS.md"];
    expect(letFilesRunPrompt("#12", five, "").body).toContain(
      "It has .agents/, .claude/, .codex/, .mcp.json and AGENTS.md, and an",
    );
  });

  describe("while another prompt is open", () => {
    const OTHER = "Delete branch x?";
    /** The head arrives while the focus is on that prompt's button. */
    async function overlap() {
      const user = await draw();
      let arrives = () => undefined as void;
      vi.mocked(fetchPrHead).mockReturnValue(
        new Promise((resolve) => {
          arrives = () =>
            resolve({
              commit: NEWEST,
              branch: "feat",
              sameRepo: false,
              runs: FILES,
            });
        }),
      );
      await start(user);
      let said: boolean | undefined;
      await act(async () => {
        void useConfirm
          .getState()
          .ask({ title: OTHER, body: "Gone.", confirmLabel: "Delete" })
          .then((ok) => {
            said = ok;
          });
        await flush();
      });
      act(() => button("Delete").focus());
      await act(async () => {
        arrives();
        await flush();
      });
      return { user, said: () => said };
    }

    it("waits until that one has closed, so its key answers it", async () => {
      const { user, said } = await overlap();
      expect(dialog()).toHaveAccessibleName(OTHER);
      expect(said()).toBeUndefined();
      // The second one falls into its closing.
      await user.keyboard("{Enter}{Enter}");
      expect(said()).toBe(true);
      await vi.waitFor(() => expect(dialog()).toHaveAccessibleName(TITLE));
      await act(flush);
      expect(starts()).toEqual([]);
      await agree(user);
      await vi.waitFor(() => expect(starts()).toHaveLength(1));
    });

    it("asks nothing about a draft that changed until then", async () => {
      const { user } = await overlap();
      setDraft(NEW, { text: "Something else" });
      await user.keyboard("{Enter}");
      await vi.waitFor(() =>
        expect(notice()).toBe(
          "You changed this while another question was open. Press Start again.",
        ),
      );
      await act(flush);
      expect(useConfirm.getState().request).toBeNull();
      expect(starts()).toEqual([]);
    });
  });

  it("leaves the focus in the new session's box", async () => {
    headIs(PICKED, FILES);
    commitIs("c0ffee");
    fake.answers.createSession = "fresh";
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={composerClient()}>
        <AgentScreen repoPath={REPO} />
        <ConfirmDialogHost />
      </QueryClientProvider>,
    );
    act(() => emit({ kind: "all", summaries: [summary("fresh")] }));
    await act(flush);
    await act(() => startFromPull(REPO)(PULL));
    await user.type(box(), "Review it");
    await start(user);
    // Without the wait the session would be there before the prompt is gone.
    const exit = holdExitAnimations();
    const opens = () =>
      act(async () => {
        await fake.channels.find(({ id }) => id === "fresh")?.open();
      });
    await user.click(button("Start"));
    await opens();
    await act(async () => exit.release());
    await isGone();
    await vi.waitFor(() => channelOf("fresh"));
    await opens();
    await act(flush);
    expect(
      screen.getByRole("textbox", { name: "Message to the agent" }),
    ).toHaveFocus();
  });

  it("starts nothing after a no, and keeps the message", async () => {
    const user = await draw();
    await start(user);
    await press(user, "Cancel");
    await isGone();
    expect(starts()).toEqual([]);
    expect(box()).toHaveValue("Review it");
    expect(notice()).toBe("Start stopped.");
    await start(user);
    expect(dialog()).toHaveAccessibleName(TITLE);
  });

  it("asks nothing when the commit brings no such file", async () => {
    const user = await draw();
    headIs(NEWEST, []);
    await start(user);
    expect(dialog()).toBeNull();
    expect(starts()).toEqual([{ mode: "worktree", from: NEWEST }]);
  });

  it("asks nothing for a session in a container", async () => {
    vi.mocked(useContainerStatus).mockReturnValue(CONTAINER_READY);
    const user = await draw();
    setDraft(NEW, ({ start }) => ({
      start: { ...start, isolation: "container", permission: "full" },
    }));
    await start(user);
    expect(dialog()).toBeNull();
    expect(sent("createSession")).toMatchObject([
      [
        {
          isolation: "container",
          workspace: { mode: "worktree", from: NEWEST },
        },
      ],
    ]);
  });

  it("calls GitLab's a merge request", () => {
    expect(letFilesRunPrompt("!12", FILES, "").body).toContain(
      "look through what this merge request changes",
    );
  });

  it("asks when only a commit since the pick brings them", async () => {
    const user = await draw([]);
    await start(user);
    expect(dialog()).toHaveAccessibleName(TITLE);
    expect(starts()).toEqual([]);
  });

  it("asks for a message that is sent again", async () => {
    const user = await draw();
    headIs(NEWEST, []);
    await start(user);
    await refuse("createSession");
    expect(unsent()).toEqual(["Review it"]);
    headIs(NEWEST, FILES);
    await start(user, /^Send again/);
    expect(dialog()).toHaveAccessibleName(TITLE);
    expect(starts()).toHaveLength(1);
    await press(user, "Cancel");
    await isGone();
    expect(unsent()).toEqual(["Review it"]);
    await start(user, /^Send again/);
    await agree(user);
    await vi.waitFor(() => expect(starts()).toHaveLength(2));
  });

  it("asks once and starts once for two presses", async () => {
    const user = await draw();
    const pressed = button("Start");
    await start(user);
    const fetched = vi.mocked(fetchPrHead).mock.calls.length;
    const { request } = useConfirm.getState();
    act(() => pressed.click());
    await act(flush);
    expect(fetchPrHead).toHaveBeenCalledTimes(fetched);
    expect(useConfirm.getState().request).toBe(request);
    await agree(user);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    await answer("createSession", "fresh");
    expect(starts()).toHaveLength(1);
  });

  it("doesn't start what changed while it asked", async () => {
    const user = await draw();
    await start(user);
    setDraft(NEW, { text: "Something else" });
    await agree(user);
    await vi.waitFor(() =>
      expect(notice()).toBe(
        "You changed this while you were asked. Press Start again.",
      ),
    );
    expect(starts()).toEqual([]);
  });

  it("says which repository it is about once another one is open", async () => {
    const user = await draw();
    let arrives = () => undefined as void;
    vi.mocked(fetchPrHead).mockReturnValue(
      new Promise((resolve) => {
        arrives = () =>
          resolve({
            commit: NEWEST,
            branch: "feat",
            sameRepo: false,
            runs: [".mcp.json"],
          });
      }),
    );
    await start(user);
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    await act(async () => {
      arrives();
      await flush();
    });
    expect(dialog()).toHaveAccessibleName(
      "Start from #12 in shop and let its files run programs?",
    );
    expect(dialog()).toHaveTextContent("can run what it says on your computer");
    await press(user, "Cancel");
    await isGone();
    expect(vi.mocked(toast.info).mock.calls).toEqual([
      [
        "The start from #12 stopped. Your message is still in the box for a new session in shop.",
      ],
    ]);
  });

  it("takes an answer that says nothing of its files for a failed fetch", async () => {
    const user = await draw();
    vi.mocked(fetchPrHead).mockResolvedValue({ commit: NEWEST } as never);
    await start(user);
    expect(dialog()).toBeNull();
    expect(starts()).toEqual([]);
    expect(box()).toHaveValue("Review it");
    expect(vi.mocked(toast.error).mock.lastCall?.[0]).toMatch(
      /^#12 couldn't be fetched, so no session started[.]/,
    );
  });
});
