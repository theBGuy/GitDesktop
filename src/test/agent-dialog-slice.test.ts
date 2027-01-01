import { describe, expect, it, vi } from "vitest";
import type { AgentDialog } from "@/features/agent/store/dialogs";
import { fake, loadList, settle } from "./fixtures/agent/store-harness";
import { OTHER_REPO, REPO } from "./fixtures/agent/summaries";

const toasts = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toasts }));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/agent/agentNumber", () => ({
  useAgentNumbers: { getState: () => ({ ensure: () => undefined }) },
}));
vi.mock("@/features/terminal/session-shells", () => ({
  releaseFolder: vi.fn(),
  endSessionShell: vi.fn(),
}));

const KEEP: AgentDialog = { kind: "keep", id: "a", repoPath: REPO };
const PUSH: AgentDialog = { kind: "push", id: "a", repoPath: REPO };
const LEAD = "Keep this session";

/** What waits goes on a task after the close that it waited for. */
const tasks = async () => {
  for (let i = 0; i < 3; i++) await new Promise((next) => setTimeout(next));
  await settle();
};

async function load() {
  const page = await loadList();
  // The page before it can have left with a dialog open.
  vi.clearAllMocks();
  const dialogs = await import("@/features/agent/store/dialogs");
  const { openAgentDialog } = await import(
    "@/features/agent/store/prompt-closed"
  );
  return {
    ...page,
    ...dialogs,
    openAgentDialog,
    shown: () => dialogs.useAgentDialogs.getState().dialog,
    open: async (wanted = KEEP, lead: string | null = LEAD) => {
      const opening = await openAgentDialog(wanted, lead);
      if (!opening) throw new Error("nothing opened");
      return opening;
    },
    /** As the host does once it has faded. */
    close: async (opening: AgentDialog) => {
      dialogs.closeAgentDialog(opening);
      dialogs.noteDialogClosed(opening);
      await tasks();
    },
  };
}

describe("opening a dialog", () => {
  it("opens one dialog for two presses", async () => {
    const page = await load();
    const first = page.openAgentDialog(KEEP, LEAD);
    const second = page.openAgentDialog(PUSH, "Push 1 commit");
    const opening = await first;
    expect(page.shown()).toBe(opening);
    expect(opening).toEqual(KEEP);
    await page.close(opening as AgentDialog);
    expect(page.shown()).toBeNull();
    expect(await second).toBeNull();
  });

  it("waits for an open prompt, and opens one for two presses that waited", async () => {
    const page = await load();
    const { ask, answer, noteCloseCompleted } = page.useConfirm.getState();
    const asked = ask({ title: "Go?", body: "", confirmLabel: "Go" });
    const presses = [
      page.openAgentDialog(KEEP, LEAD),
      page.openAgentDialog(PUSH, "Push 1 commit"),
    ];
    await tasks();
    expect(page.shown()).toBeNull();
    answer(true);
    await asked;
    await tasks();
    expect(page.shown()).toBeNull();
    noteCloseCompleted();
    await tasks();
    expect(page.shown()).toEqual(KEEP);
    expect(await Promise.all(presses)).toEqual([KEEP, null]);
  });

  it.each(["the repository changed", "the press no longer holds"])(
    "opens nothing after a wait in which %s",
    async (why) => {
      const page = await load();
      const { ask, answer, noteCloseCompleted } = page.useConfirm.getState();
      const isMoved = why === "the repository changed";
      void ask({ title: "Go?", body: "", confirmLabel: "Go", scope: "app" });
      const press = page.openAgentDialog(KEEP, LEAD, () => isMoved);
      if (isMoved) await page.goTo(OTHER_REPO);
      answer(false);
      noteCloseCompleted();
      await tasks();
      expect(await press).toBeNull();
      expect(page.shown()).toBeNull();
      expect(toasts.info).not.toHaveBeenCalled();
    },
  );

  it("makes each opening one of its own", async () => {
    const page = await load();
    const first = await page.open();
    await page.close(first);
    const second = await page.open();
    expect(second).not.toBe(first);
    page.closeAgentDialog(first);
    page.setDialogSubmitting(first, true);
    expect(page.useAgentDialogs.getState()).toMatchObject({
      dialog: second,
      isSubmitting: false,
    });
    expect(page.takesText(first)).toBe(false);
    expect(page.takesText(second)).toBe(true);
    page.setDialogSubmitting(second, true);
    expect(page.takesText(second)).toBe(false);
  });
});

describe("closing a dialog", () => {
  it("counts a close once, when it has completed", async () => {
    const page = await load();
    const opening = await page.open();
    const closes = () => page.useAgentDialogs.getState().closes;
    page.noteDialogClosed(opening);
    expect(closes()).toBe(0);
    page.closeAgentDialog(opening);
    expect(closes()).toBe(0);
    page.noteDialogClosed(opening);
    page.noteDialogClosed(opening);
    expect(closes()).toBe(1);
  });

  it("closes on a repository switch and says so", async () => {
    const page = await load();
    await page.open();
    await page.goTo(OTHER_REPO);
    expect(page.shown()).toBeNull();
    expect(toasts.info.mock.calls).toEqual([
      [
        "Didn't keep this session in shop — you switched repositories while the dialog was open.",
      ],
    ]);
  });

  it("says what was closed when the repository was", async () => {
    const page = await load();
    const opening = await page.open(PUSH, "Push 1 commit");
    page.setDialogLead(opening, "Push 3 commits");
    await page.goTo(null);
    expect(toasts.info.mock.calls).toEqual([
      ["Didn't push 3 commits in shop — you closed the repository."],
    ]);
  });

  it("says nothing of a Keep that is already running", async () => {
    const page = await load();
    const opening = await page.open();
    page.setDialogSubmitting(opening, true);
    await page.goTo(OTHER_REPO);
    expect(page.useAgentDialogs.getState()).toMatchObject({
      dialog: null,
      isSubmitting: false,
    });
    expect(toasts.info).not.toHaveBeenCalled();
  });

  it("closes one without a lead without a word", async () => {
    const page = await load();
    await page.open(
      { kind: "rename", id: "a", repoPath: REPO, branch: "fix/cart" },
      null,
    );
    await page.goTo(OTHER_REPO);
    expect(page.shown()).toBeNull();
    expect(toasts.info).not.toHaveBeenCalled();
  });

  it("stays while the same repository is only spelled another way", async () => {
    const page = await load();
    const opening = await page.open();
    await page.goTo(REPO.toUpperCase());
    expect(page.shown()).toBe(opening);
  });
});

describe("a question beside a dialog", () => {
  it("a Discard question waits for the dialog", async () => {
    const page = await load();
    fake.answers = { sessionHasWork: true };
    const asked = () => page.useConfirm.getState().request;
    const opening = await page.open();
    void page.actions.discard("a");
    await tasks();
    expect(asked()).toBeNull();
    page.closeAgentDialog(opening);
    await tasks();
    // It still fades, and its focus return is to come.
    expect(asked()).toBeNull();
    page.noteDialogClosed(opening);
    await vi.waitFor(() => expect(asked()).not.toBeNull());
  });
});

describe("the owner of a press", () => {
  it("holds the session until its work has ended, whatever became of it", async () => {
    const { actions, get } = await load();
    let end: (value: string) => void = () => undefined;
    const press = actions.ownBusy(
      "a",
      "keep",
      () =>
        new Promise<string>((resolve) => {
          end = resolve;
        }),
    );
    expect(get().busy).toEqual({ a: "keep" });
    const beside = vi.fn(async () => "b");
    expect(await actions.ownBusy("a", "keep", beside)).toBeUndefined();
    expect(beside).not.toHaveBeenCalled();
    expect(get().busy).toEqual({ a: "keep" });
    end("done");
    expect(await press).toBe("done");
    expect(get().busy).toEqual({});

    const failure = new Error("no");
    await expect(
      actions.ownBusy("a", "keep", () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    expect(get().busy).toEqual({});
    expect(toasts.error).not.toHaveBeenCalled();
  });
});
