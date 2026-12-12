// Create Jira issue: a user close of changed text asks before discarding it;
// only the dialog's own send skips the prompt, and a confirmed discard keeps
// nothing for the next open.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { toast } from "sonner";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { CreateJiraIssueDialog } from "@/features/issues/CreateJiraIssueDialog";
import { jiraIssueCreate, jiraIssueTypes } from "@/lib/jira/api";
import type { JiraLink } from "@/lib/jira/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraIssueTypes: vi.fn(),
  jiraIssueCreate: vi.fn(),
}));
const gen = vi.hoisted(() => ({
  generating: false,
  generate: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock("@/features/issues/useGenerateIssueDraft", () => ({
  useGenerateIssueDraft: () => ({
    generate: gen.generate,
    cancel: gen.cancel,
    generating: gen.generating,
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

const REPO = "C:/repo";
const LINK: JiraLink = {
  siteHost: "acme.atlassian.net",
  projectKey: "PROJ",
  projectName: "Project",
};
const realAsk = useConfirm.getState().ask;

const control = { rerender: () => undefined as void };
/** What the host hands the dialog, moved by a case and re-rendered. */
const hostState = { repo: REPO, link: LINK };

function Host() {
  const [open, setOpen] = useState(true);
  const [, setTick] = useState(0);
  control.rerender = () => setTick((n) => n + 1);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <CreateJiraIssueDialog
        repoPath={hostState.repo}
        link={hostState.link}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  hostState.repo = REPO;
  hostState.link = LINK;
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  gen.generating = false;
  gen.generate.mockReset();
  gen.generate.mockImplementation(
    async (args: {
      onResult: (d: { title: string; body: string }) => void;
    }) => {
      args.onResult({ title: "Drafted summary", body: "Drafted body" });
    },
  );
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(jiraIssueTypes).mockReset();
  vi.mocked(jiraIssueTypes).mockResolvedValue([
    { id: "10001", name: "Task", iconUrl: "", subtask: false },
  ]);
  vi.mocked(jiraIssueCreate).mockReset();
  useUiStore.setState({
    repoPath: REPO,
    selectIssue: vi.fn(),
    selectIssueWithAlign: vi.fn(),
  });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const dialog = () =>
  screen.queryByRole("dialog", { name: "Create Jira issue", hidden: true });
const promptDialog = () =>
  screen.queryByRole("dialog", { name: "Discard this draft?" });
const summaryBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Summary",
    hidden: true,
  }) as HTMLInputElement;
const descriptionBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Description",
    hidden: true,
  });

type User = ReturnType<typeof userEvent.setup>;

const ROUTES: { name: string; close: (user: User) => Promise<void> }[] = [
  {
    name: "Escape",
    close: async (user) => {
      act(() => summaryBox().focus());
      await user.keyboard("{Escape}");
    },
  },
  {
    name: "the corner X",
    close: (user) =>
      user.click(
        within(dialog() as HTMLElement).getByRole("button", {
          name: "Close",
          hidden: true,
        }),
      ),
  },
  {
    name: "a backdrop click",
    close: (user) => {
      const el = document.querySelector<HTMLElement>(
        '[data-slot="dialog-overlay"]',
      );
      if (el === null) throw new Error("no backdrop");
      return user.click(el);
    },
  },
  {
    name: "Cancel",
    close: (user) =>
      user.click(
        within(dialog() as HTMLElement).getByRole("button", {
          name: "Cancel",
          hidden: true,
        }),
      ),
  },
];

const pressEscape = async (user: User) => {
  act(() => summaryBox().focus());
  await user.keyboard("{Escape}");
};

describe("the four close routes", () => {
  it.each(ROUTES)(
    "$name closes unchanged text without asking",
    async ({ close }) => {
      const user = userEvent.setup();
      mount();
      await close(user);
      await waitFor(() => expect(dialog()).toBeNull());
      expect(promptDialog()).toBeNull();
    },
  );

  it.each(ROUTES)("$name over changed text asks", async ({ close }) => {
    const user = userEvent.setup();
    mount();
    await user.type(summaryBox(), "Login fails");
    await close(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(summaryBox().value).toBe("Login fails");

    await close(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox().value).toBe("");
  });
});

describe("a create that lands", () => {
  it("a created Jira issue opens with the align armed", async () => {
    const user = userEvent.setup();
    vi.mocked(jiraIssueCreate).mockResolvedValueOnce({
      key: "PROJ-9",
      url: "https://acme.atlassian.net/browse/PROJ-9",
    } as Awaited<ReturnType<typeof jiraIssueCreate>>);
    mount();
    const type = within(dialog() as HTMLElement).getByRole("combobox", {
      name: "Issue type",
      hidden: true,
    });
    await waitFor(() => expect(type).toHaveTextContent("Task"));
    await user.type(summaryBox(), "Filed once");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Create issue",
        hidden: true,
      }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    const { selectIssue, selectIssueWithAlign } = useUiStore.getState();
    expect(selectIssueWithAlign).toHaveBeenCalledWith({
      kind: "jira",
      id: "PROJ-9",
    });
    expect(selectIssue).not.toHaveBeenCalled();
  });
});

describe("what counts as changed", () => {
  it("whitespace-only typing closes without asking", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(summaryBox(), "   ");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });
});

/** Fills the summary and presses Create; the create runs until `reject`. */
async function submitPending(user: User, summary: string) {
  let reject: (e: unknown) => void = () => undefined;
  vi.mocked(jiraIssueCreate).mockReturnValueOnce(
    new Promise((_res, rej) => {
      reject = rej;
    }),
  );
  const type = within(dialog() as HTMLElement).getByRole("combobox", {
    name: "Issue type",
    hidden: true,
  });
  await waitFor(() => expect(type).toHaveTextContent("Task"));
  await user.type(summaryBox(), summary);
  await user.click(
    within(dialog() as HTMLElement).getByRole("button", {
      name: "Create issue",
      hidden: true,
    }),
  );
  await waitFor(() => expect(jiraIssueCreate).toHaveBeenCalled());
  return { reject: (e: unknown) => reject(e) };
}

const reopenDialog = async (user: User) => {
  await user.click(screen.getByRole("button", { name: "Reopen" }));
  await waitFor(() => expect(dialog()).not.toBeNull());
};

describe("a kept draft", () => {
  // Control: return false from isDirty while `generating`; first failure: no
  // prompt is shown.
  it("asks while it generates", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(summaryBox(), "Typed while drafting");
    gen.generating = true;
    act(() => control.rerender());
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    expect(dialog()).not.toBeNull();
  });

  // Control: read the seed's own-send arm off `create.isPending`; first
  // failure: the reopened summary is empty.
  it("keeps a draft whose create still runs across a repo round trip", async () => {
    const user = userEvent.setup();
    mount();
    await submitPending(user, "Filed once");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
    hostState.repo = "C:/other";
    act(() => control.rerender());
    hostState.repo = REPO;
    act(() => control.rerender());
    await reopenDialog(user);
    expect(summaryBox().value).toBe("Filed once");
  });

  // Control: drop the link half of the seed's `sameDraft`; first failure: the
  // reopened summary reads "Filed then failed".
  it("drops a draft whose create failed while closed once the repo links another project", async () => {
    const user = userEvent.setup();
    vi.mocked(toast.error).mockClear();
    mount();
    const create = await submitPending(user, "Filed then failed");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    hostState.link = { ...LINK, projectKey: "OTHER", projectName: "Other" };
    act(() => control.rerender());
    await act(async () => create.reject(new Error("Summary is required")));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await reopenDialog(user);
    expect(summaryBox().value).toBe("");
  });

  it("closes without asking while its create runs, and asks once it failed", async () => {
    const user = userEvent.setup();
    let reject: (e: unknown) => void = () => undefined;
    vi.mocked(jiraIssueCreate).mockReturnValueOnce(
      new Promise((_res, rej) => {
        reject = rej;
      }),
    );
    mount();
    const type = within(dialog() as HTMLElement).getByRole("combobox", {
      name: "Issue type",
      hidden: true,
    });
    await waitFor(() => expect(type).toHaveTextContent("Task"));
    await user.type(summaryBox(), "Filed once");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Create issue",
        hidden: true,
      }),
    );
    await waitFor(() => expect(jiraIssueCreate).toHaveBeenCalled());
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox().value).toBe("Filed once");

    await act(async () => reject(new Error("400")));
    await waitFor(() => expect(summaryBox()).not.toHaveAttribute("readonly"));
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });

  // Control: drop `failedWhileClosedRef` from the seed's `keptSend`; first failure: the
  // reopened summary is empty.
  it("keeps a draft whose create fails while closed, and says so in a toast", async () => {
    const user = userEvent.setup();
    vi.mocked(toast.error).mockClear();
    let reject: (e: unknown) => void = () => undefined;
    vi.mocked(jiraIssueCreate).mockReturnValueOnce(
      new Promise((_res, rej) => {
        reject = rej;
      }),
    );
    mount();
    const type = within(dialog() as HTMLElement).getByRole("combobox", {
      name: "Issue type",
      hidden: true,
    });
    await waitFor(() => expect(type).toHaveTextContent("Task"));
    await user.type(summaryBox(), "Filed then failed");
    await user.type(descriptionBox(), "Steps to reproduce");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Create issue",
        hidden: true,
      }),
    );
    await waitFor(() => expect(jiraIssueCreate).toHaveBeenCalled());
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();

    await act(async () => reject(new Error("Summary is required")));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox().value).toBe("Filed then failed");
    expect(descriptionBox()).toHaveValue("Steps to reproduce");
    // As in the GitHub dialog, the reopen shows no inline failure.
    expect(
      within(dialog() as HTMLElement).queryByText("Summary is required"),
    ).toBeNull();
    // The kept latch is spent: the next close of the changed draft asks, and
    // the open after it is blank.
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox().value).toBe("");
  });

  // Control: drop the link half of the guard's exemption; first failure: no
  // prompt is shown.
  it("asks on a close during its create once the repo links another project", async () => {
    const user = userEvent.setup();
    mount();
    await submitPending(user, "Filed once");
    hostState.link = { ...LINK, projectKey: "OTHER", projectName: "Other" };
    act(() => control.rerender());
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });

  // Control: drop the dialog's `sendingBody`; the prompt keeps the plain line.
  it("says its create still runs when it asks after a relink", async () => {
    const user = userEvent.setup();
    mount();
    await submitPending(user, "Filed once");
    hostState.link = { ...LINK, projectKey: "OTHER", projectName: "Other" };
    act(() => control.rerender());
    await pressEscape(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    expect(prompt).toHaveTextContent(
      "It's already being created and will be created anyway. If that fails, this draft won't come back.",
    );
    expect(prompt).not.toHaveTextContent(
      "What you've entered here will be lost.",
    );
  });
});

describe("Discard draft during a generation", () => {
  // Holds the drafter's run after it wrote a draft; settles when told.
  function heldRun() {
    const run = { finish: (_ok: boolean) => undefined as void };
    gen.generate.mockImplementationOnce(
      async (args: {
        onResult: (d: { title: string; body: string }) => void;
      }) => {
        args.onResult({ title: "Drafted title", body: "Drafted body" });
        return new Promise<boolean>((resolve) => {
          run.finish = resolve;
        });
      },
    );
    return run;
  }

  async function startRun(user: User) {
    const run = heldRun();
    mount();
    await user.type(summaryBox(), "Typed");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Draft with AI",
        hidden: true,
      }),
    );
    await waitFor(() => expect(gen.generate).toHaveBeenCalled());
    gen.generating = true;
    act(() => control.rerender());
    return run;
  }

  async function settleRun(run: { finish: (ok: boolean) => void }) {
    gen.generating = false;
    await act(async () => run.finish(true));
    act(() => control.rerender());
  }

  const readyToasts = () =>
    vi
      .mocked(toast.success)
      .mock.calls.filter(([title]) => title === "Issue draft ready");

  // Control: drop both the flag arming and `opts.cancel()` from the hook's
  // `discard`; first failure: `cancel` was called 0 times.
  it("cancels the run, whose settle while closed toasts nothing; the reopen is fresh", async () => {
    const user = userEvent.setup();
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    gen.cancel.mockClear();
    const run = await startRun(user);
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    expect(gen.cancel).toHaveBeenCalledTimes(1);
    await settleRun(run);
    expect(readyToasts()).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
    await reopenDialog(user);
    expect(summaryBox().value).toBe("");
  });

  // Control: read the seed's discarded marker as false AND drop the hook
  // `discard`'s flag arming; first failure: the reopened box reads "Drafted title"
  // or "Typed".
  it("a reopen while the run still reports generating reseeds", async () => {
    const user = userEvent.setup();
    vi.mocked(toast.success).mockClear();
    const run = await startRun(user);
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await reopenDialog(user);
    expect(summaryBox().value).toBe("");
    await settleRun(run);
    expect(summaryBox().value).toBe("");
    expect(readyToasts()).toEqual([]);
  });

  // Control: read the seed's discarded marker as false; first failure: the
  // reopened summary reads "Filed once".
  it("after a relink during its create, Discard draft, and a relink back, the reopen is fresh", async () => {
    const user = userEvent.setup();
    mount();
    await submitPending(user, "Filed once");
    hostState.link = { ...LINK, projectKey: "OTHER", projectName: "Other" };
    act(() => control.rerender());
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    hostState.link = LINK;
    act(() => control.rerender());
    await reopenDialog(user);
    expect(summaryBox().value).toBe("");
  });
});
