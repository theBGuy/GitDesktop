// Create issue: a user close of changed text (a staged image's reference
// included) asks before discarding it; only the dialog's own send skips the
// prompt, and a confirmed discard keeps nothing for the next open.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { CreateIssueDialog } from "@/features/issues/CreateIssueDialog";
import { attachmentDiscard, attachmentStage } from "@/lib/attachments/api";
import { mintAttachmentOwner, sweepOtherOwners } from "@/lib/attachments/store";
import { forgeIssueCreate } from "@/lib/git/api";
import { lensKey } from "@/lib/repo-lens/queries";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => {
  const pending = () => new Promise(() => undefined);
  return {
    ...(await importOriginal<typeof import("@/lib/git/api")>()),
    forgeStatus: vi.fn(pending),
    gitRemoteUrl: vi.fn(pending),
    gitRemotes: vi.fn(pending),
    forgeRepoLabels: vi.fn(pending),
    forgeMilestones: vi.fn(pending),
    ghIssueTypes: vi.fn(pending),
    forgeRepoWriteAccess: vi.fn(pending),
    ghTokenScopes: vi.fn(pending),
    forgeIssueCreate: vi.fn(),
  };
});
vi.mock("@/lib/attachments/use-attachment-support", () => ({
  useAttachmentSupport: () => null,
}));
vi.mock("@/lib/attachments/api", () => ({
  attachmentStage: vi.fn(),
  attachmentDiscard: vi.fn(async () => undefined),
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
type Draft = { title: string; body: string; labels?: string[] };

const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  gen.generating = false;
  gen.generate.mockReset();
  gen.generate.mockImplementation(
    async (args: { onResult: (d: Draft) => void }) => {
      args.onResult({ title: "Drafted title", body: "Drafted body" });
    },
  );
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeIssueCreate).mockReset();
  let n = 0;
  vi.mocked(attachmentStage).mockReset();
  vi.mocked(attachmentStage).mockImplementation(async (session) => {
    n += 1;
    return {
      session: session ?? "0".repeat(32),
      name: `image-${n}.png`,
      mime: "image/png",
      size: 2,
      width: 1,
      height: 1,
    };
  });
  vi.mocked(attachmentDiscard).mockClear();
  useUiStore.setState({ repoPath: REPO, selectIssueWithAlign: vi.fn() });
  URL.createObjectURL = vi.fn(() => "blob:create-1");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  sweepOtherOwners("issue-create", mintAttachmentOwner("issues-panel"));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const control = {
  setOpen: (_open: boolean) => undefined as void,
  rerender: () => undefined as void,
};

function Host({ initialDraft }: { initialDraft?: Draft }) {
  const [open, setOpen] = useState(true);
  const [, setTick] = useState(0);
  control.setOpen = setOpen;
  control.rerender = () => setTick((n) => n + 1);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <CreateIssueDialog
        repoPath={REPO}
        lens="origin"
        open={open}
        onOpenChange={setOpen}
        host="issues-panel"
        initialDraft={initialDraft}
      />
    </>
  );
}

function mount(initialDraft?: Draft) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(lensKey(REPO), "origin");
  render(
    <QueryClientProvider client={client}>
      <Host initialDraft={initialDraft} />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
}

const dialog = () =>
  screen.queryByRole("dialog", { name: "Create issue", hidden: true });
const promptDialog = () =>
  screen.queryByRole("dialog", { name: "Discard this draft?" });
const titleBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Title",
    hidden: true,
  }) as HTMLInputElement;
const bodyBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Description",
    hidden: true,
  }) as HTMLTextAreaElement;

type User = ReturnType<typeof userEvent.setup>;

const ROUTES: { name: string; close: (user: User) => Promise<void> }[] = [
  {
    name: "Escape",
    close: async (user) => {
      act(() => titleBox().focus());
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
  act(() => titleBox().focus());
  await user.keyboard("{Escape}");
};

async function discard(user: User) {
  await user.click(
    within(
      await screen.findByRole("dialog", { name: "Discard this draft?" }),
    ).getByRole("button", { name: "Discard draft" }),
  );
}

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
    await user.type(titleBox(), "Broken build");
    await close(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(titleBox().value).toBe("Broken build");

    await close(user);
    await discard(user);
    await waitFor(() => expect(dialog()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
  });
});

describe("what counts as changed", () => {
  it("whitespace-only typing closes without asking", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(bodyBox(), "  ");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });

  it("text only Generate wrote asks", async () => {
    const user = userEvent.setup();
    mount({ title: "", body: "notes" });
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Draft with AI",
        hidden: true,
      }),
    );
    await waitFor(() => expect(titleBox().value).toBe("Drafted title"));
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });

  // Control: delete the `mark` beside the seed; the untouched duplicate asks.
  it("an untouched duplicate closes without asking; one edit asks", async () => {
    const user = userEvent.setup();
    mount({ title: "Copy of #4", body: "Steps", labels: ["bug"] });
    await waitFor(() => expect(titleBox().value).toBe("Copy of #4"));
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();

    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(titleBox().value).toBe("Copy of #4"));
    await user.type(titleBox(), "!");
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });

  it("a staged image asks, and Keep editing leaves it staged", async () => {
    const user = userEvent.setup();
    mount();
    fireEvent.paste(bodyBox(), {
      clipboardData: {
        files: [
          new File([new Uint8Array([1, 2])], "shot.png", { type: "image/png" }),
        ],
        types: ["Files"],
        getData: () => "",
      },
    });
    await waitFor(() => expect(bodyBox().value).toContain("](image-1.png)"));
    await pressEscape(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(bodyBox().value).toContain("](image-1.png)");
    expect(attachmentDiscard).not.toHaveBeenCalled();
  });
});

describe("a kept draft", () => {
  // Control: return false from isDirty while `generating`; first failure: no
  // prompt is shown.
  it("asks while it generates", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(titleBox(), "Typed while drafting");
    gen.generating = true;
    act(() => control.rerender());
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    expect(dialog()).not.toBeNull();
  });

  // Control: drop the own-create keep from isDirty; first failure: the first
  // close asks.
  it("closes without asking while its create runs, and asks once it failed", async () => {
    const user = userEvent.setup();
    let reject: (e: unknown) => void = () => undefined;
    vi.mocked(forgeIssueCreate).mockReturnValueOnce(
      new Promise((_res, rej) => {
        reject = rej;
      }),
    );
    mount();
    await user.type(titleBox(), "Filed once");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: /Create issue$/,
        hidden: true,
      }),
    );
    await waitFor(() => expect(forgeIssueCreate).toHaveBeenCalled());
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("Filed once");

    await act(async () => reject(new Error("offline")));
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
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

  async function startRun(user: User, beforeRun?: () => Promise<void>) {
    const run = heldRun();
    // No opener draft: its new-request arm would reset the reopen by itself.
    mount();
    await user.type(titleBox(), "Typed");
    await beforeRun?.();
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
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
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
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
    await settleRun(run);
    expect(titleBox().value).toBe("");
    expect(readyToasts()).toEqual([]);
  });

  // Control: drop `!discardedRef.current && ` from the close-edge image read;
  // first failure: `attachmentDiscard` is never called.
  it("ends a staged image at the close while the run still reports generating", async () => {
    const user = userEvent.setup();
    vi.mocked(attachmentDiscard).mockClear();
    // Staged before the run: the description is read-only while it drafts.
    await startRun(user, async () => {
      fireEvent.paste(bodyBox(), {
        clipboardData: {
          files: [
            new File([new Uint8Array([1, 2])], "shot.png", {
              type: "image/png",
            }),
          ],
          types: ["Files"],
          getData: () => "",
        },
      });
      await waitFor(() => expect(bodyBox().value).toContain("](image-1.png)"));
    });
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(attachmentDiscard).toHaveBeenCalled());
  });
});
