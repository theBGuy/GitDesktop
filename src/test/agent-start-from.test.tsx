// What the edits of a copy that only read start from.
import "./fixtures/agent/composer-mocks";
import { act, screen } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NewSession, SessionRecord } from "@/features/agent/contract";
import { useContainerStatus } from "@/lib/ai/sandbox-queries";
import { gitBranchTips } from "@/lib/git/api";
import {
  draftOf,
  drawComposer,
  flush,
  NEW,
  notice,
  pickIn,
  press,
  resetComposer,
  sent,
  setDraft,
} from "./fixtures/agent/composer-harness";
import { plan, planSession, turn } from "./fixtures/agent/composer-sessions";
import { worktree } from "./fixtures/agent/summaries";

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
      vi.mocked(useContainerStatus).mockReturnValue({
        data: {
          runtime: "docker",
          ready: true,
          imagePresent: true,
          imageMatches: true,
          opencodeOutdated: false,
        },
        isError: false,
      } as never);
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
