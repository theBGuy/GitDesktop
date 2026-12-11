// New local issue: a user close of changed text asks before discarding it,
// mid-generation and mid-create included; a confirmed discard keeps nothing
// for the next open.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { toast } from "sonner";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { CreateLocalIssueDialog } from "@/features/issues/CreateLocalIssueDialog";
import { createLocalIssue } from "@/lib/issues/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/issues/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/issues/local")>()),
  createLocalIssue: vi.fn(),
}));
// The drafter is driven from the test: its running flag, and a generate that
// writes a result.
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
const OTHER = "C:/other";

type Created = Awaited<ReturnType<typeof createLocalIssue>>;
type Draft = { title: string; body: string };

function deferred() {
  let resolve: (v: Created) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<Created>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const control = {
  setOpen: (_open: boolean) => undefined as void,
  setRepo: (_repo: string) => undefined as void,
  rerender: () => undefined as void,
};

function Host({ initialDraft }: { initialDraft?: Draft }) {
  const [open, setOpen] = useState(true);
  const [repo, setRepo] = useState(REPO);
  const [, setTick] = useState(0);
  control.setOpen = setOpen;
  control.setRepo = setRepo;
  control.rerender = () => setTick((n) => n + 1);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <CreateLocalIssueDialog
        repoPath={repo}
        open={open}
        onOpenChange={setOpen}
        initialDraft={initialDraft}
      />
    </>
  );
}

function mount(initialDraft?: Draft) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host initialDraft={initialDraft} />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
}

// A spy on `ask` rides every later state object, so each test starts from the
// real one.
const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  useUiStore.setState({ repoPath: REPO, selectIssueWithAlign: vi.fn() });
  vi.mocked(createLocalIssue).mockReset();
  vi.mocked(toast.info).mockClear();
  vi.mocked(toast.success).mockClear();
  gen.generating = false;
  gen.cancel.mockReset();
  gen.generate.mockReset();
  gen.generate.mockImplementation(
    async (args: { onResult: (d: Draft) => void }) => {
      args.onResult({ title: "Drafted title", body: "Drafted body" });
    },
  );
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

const dialog = () =>
  screen.queryByRole("dialog", { name: "New local issue", hidden: true });
const promptDialog = () =>
  screen.queryByRole("dialog", { name: "Discard this draft?" });
const titleBox = () =>
  screen.getByRole("textbox", {
    name: "Title",
    hidden: true,
  }) as HTMLInputElement;
const bodyBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Description",
    hidden: true,
  }) as HTMLTextAreaElement;

type User = ReturnType<typeof userEvent.setup>;

const ROUTES: {
  name: string;
  backdrop?: boolean;
  close: (user: User) => Promise<void>;
}[] = [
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
    backdrop: true,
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

describe("the four close routes", () => {
  it.each(ROUTES)(
    "$name closes unchanged text without asking",
    async ({ close }) => {
      const user = userEvent.setup();
      mount();
      const ask = vi.spyOn(useConfirm.getState(), "ask");
      await close(user);
      await waitFor(() => expect(dialog()).toBeNull());
      expect(ask).not.toHaveBeenCalled();
    },
  );

  it.each(ROUTES)(
    "$name over changed text asks; Keep editing keeps it, Discard draft closes",
    async ({ close, backdrop }) => {
      const user = userEvent.setup();
      mount();
      await user.type(titleBox(), "Half a title");
      await close(user);
      const prompt = await screen.findByRole("dialog", {
        name: "Discard this draft?",
      });
      expect(
        within(prompt).getByText("What you've entered here will be lost."),
      ).toBeInTheDocument();
      expect(dialog()).not.toBeNull();

      await user.click(
        within(prompt).getByRole("button", { name: "Keep editing" }),
      );
      await waitFor(() => expect(promptDialog()).toBeNull());
      expect(dialog()).not.toBeNull();
      expect(titleBox().value).toBe("Half a title");
      // jsdom blurs to <body> on a backdrop click, so only the keyboard and
      // button routes can show focus back inside.
      if (!backdrop)
        await waitFor(() =>
          expect(
            (dialog() as HTMLElement).contains(document.activeElement),
          ).toBe(true),
        );

      await close(user);
      await user.click(
        within(
          await screen.findByRole("dialog", { name: "Discard this draft?" }),
        ).getByRole("button", { name: "Discard draft" }),
      );
      await waitFor(() => expect(dialog()).toBeNull());
      await user.click(screen.getByRole("button", { name: "Reopen" }));
      await waitFor(() => expect(dialog()).not.toBeNull());
      expect(titleBox().value).toBe("");
    },
  );
});

describe("what counts as changed", () => {
  it("whitespace-only typing closes without asking", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(titleBox(), "   ");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });

  it("text only Generate wrote asks", async () => {
    const user = userEvent.setup();
    mount({ title: "", body: "rough notes" });
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Draft with AI",
      }),
    );
    await waitFor(() => expect(titleBox().value).toBe("Drafted title"));
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });

  // Control: delete the `mark` beside the seed; the untouched plan draft asks.
  it("an untouched plan draft closes without asking; one edit asks", async () => {
    const user = userEvent.setup();
    mount({ title: "Plan title", body: "Plan steps" });
    await waitFor(() => expect(titleBox().value).toBe("Plan title"));
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();

    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(titleBox().value).toBe("Plan title"));
    await user.type(bodyBox(), "!");
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });
});

describe("a draft still generating", () => {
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
});

describe("its own create", () => {
  // Control: drop `readOnly={isSubmitting}` from the description's
  // MarkdownField; first failure: the description reads "Body more".
  it("holds the description read-only while it runs", async () => {
    const user = userEvent.setup();
    vi.mocked(createLocalIssue).mockReturnValueOnce(
      new Promise(() => undefined),
    );
    mount();
    await user.type(titleBox(), "Ship it");
    await user.type(bodyBox(), "Body");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: /Create local issue$/,
      }),
    );
    await waitFor(() => expect(createLocalIssue).toHaveBeenCalled());
    await user.type(bodyBox(), " more");
    expect(bodyBox()).toHaveValue("Body");
  });
});

describe("under the prompt", () => {
  // A key reaches the prompt only once it holds focus: before that it lands on
  // the dialog behind, whose guard vetoes an Escape and whose own key handlers
  // see any other key.
  const promptTakesFocus = async () => {
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await waitFor(() =>
      expect(prompt).toContainElement(document.activeElement as HTMLElement),
    );
  };

  it("the generate chord never runs", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(titleBox(), "Notes");
    await pressEscape(user);
    await promptTakesFocus();
    await user.keyboard("{Control>}g{/Control}");
    expect(gen.generate).not.toHaveBeenCalled();
  });

  it("Escape closes the prompt only, and asks nothing more", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(titleBox(), "Keep me");
    await pressEscape(user);
    await promptTakesFocus();
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(dialog()).not.toBeNull();
    expect(titleBox().value).toBe("Keep me");
    expect(ask).not.toHaveBeenCalled();
  });

  // Controls: restore `!createHold.isRunning() &&` in isDirty; first failure:
  // no prompt is shown. Drop the dialog's `sendingBody`; first failure: the
  // in-flight body is missing.
  it("a close during its create asks, saying the create carries on; Discard closes and the create still lands", async () => {
    const user = userEvent.setup();
    const create = deferred();
    vi.mocked(createLocalIssue).mockReturnValueOnce(create.promise);
    mount();
    await user.type(titleBox(), "Ship it");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: /Create local issue$/,
      }),
    );
    await waitFor(() => expect(createLocalIssue).toHaveBeenCalled());
    await pressEscape(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    expect(
      within(prompt).getByText(
        "It's already being created and will be created anyway. If that fails, this draft won't come back.",
      ),
    ).toBeInTheDocument();
    expect(
      within(prompt).queryByText("What you've entered here will be lost."),
    ).toBeNull();
    expect(dialog()).not.toBeNull();
    await user.click(
      within(prompt).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => {
      create.resolve({
        id: "L1",
        title: "Ship it",
        body: "",
        status: "open",
        labels: [],
        comments: [],
        createdAt: new Date().toISOString(),
      } as unknown as Created);
    });
    expect(toast.success).toHaveBeenCalledWith(
      "Created local issue: Ship it",
      expect.anything(),
    );
    expect(dialog()).toBeNull();
    expect(useConfirm.getState().request).toBeNull();
  });

  // Control: drop the seed's discarded check (`else if (discarded)` arm);
  // first failure: the reopened title reads "Ship it".
  it("a Discard draft mid-create stays discarded when that create then fails", async () => {
    const user = userEvent.setup();
    const create = deferred();
    vi.mocked(createLocalIssue).mockReturnValueOnce(create.promise);
    mount();
    await user.type(titleBox(), "Ship it");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: /Create local issue$/,
      }),
    );
    await waitFor(() => expect(createLocalIssue).toHaveBeenCalled());
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => create.reject(new Error("disk full")));
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
  });

  // Control: drop the catch's `failedWhileClosedRef.current = true`; first
  // failure: the reopened title is empty.
  it("a create that fails after a close that did not ask keeps the draft for the next open", async () => {
    const user = userEvent.setup();
    const create = deferred();
    vi.mocked(createLocalIssue).mockReturnValueOnce(create.promise);
    mount();
    await user.type(titleBox(), "Ship it");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: /Create local issue$/,
      }),
    );
    await waitFor(() => expect(createLocalIssue).toHaveBeenCalled());
    // An app-made close: the host drops the dialog without asking.
    act(() => control.setOpen(false));
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => create.reject(new Error("disk full")));
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("Ship it");
    // The kept draft is spent: the next close asks, and the open after it is
    // blank.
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
  });

  // Control: drop `!created &&` from the catch's keep; first failure: the
  // reopened title reads "Ship it".
  it("a throw after the create landed while closed reopens a fresh draft", async () => {
    const user = userEvent.setup();
    const create = deferred();
    vi.mocked(createLocalIssue).mockReturnValueOnce(create.promise);
    vi.mocked(toast.success).mockImplementationOnce(() => {
      throw new Error("toast down");
    });
    mount();
    await user.type(titleBox(), "Ship it");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: /Create local issue$/,
      }),
    );
    await waitFor(() => expect(createLocalIssue).toHaveBeenCalled());
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => {
      create.resolve({
        id: "L1",
        title: "Ship it",
        body: "",
        status: "open",
        labels: [],
        comments: [],
        createdAt: new Date().toISOString(),
      } as unknown as Created);
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
  });

  // Control: drop the success arm's `onOpenChange(false)`; first failure: the
  // dialog stays open.
  it("a create that lands under the prompt withdraws it and closes the dialog", async () => {
    const user = userEvent.setup();
    const create = deferred();
    vi.mocked(createLocalIssue).mockReturnValueOnce(create.promise);
    mount();
    await user.type(titleBox(), "Ship it");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: /Create local issue$/,
      }),
    );
    await waitFor(() => expect(createLocalIssue).toHaveBeenCalled());
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    await act(async () => {
      create.resolve({
        id: "L1",
        title: "Ship it",
        body: "",
        status: "open",
        labels: [],
        comments: [],
        createdAt: new Date().toISOString(),
      } as unknown as Created);
    });
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(useConfirm.getState().request).toBeNull();
  });

  it("a repo switch closes the dialog, withdraws the prompt and adds no notice", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(titleBox(), "Mid-thought");
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    act(() => {
      useUiStore.setState({ repoPath: OTHER });
      control.setRepo(OTHER);
    });
    await waitFor(() => expect(dialog()).toBeNull());
    expect(useConfirm.getState().request).toBeNull();
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(toast.info).not.toHaveBeenCalled();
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
    mount({ title: "", body: "rough notes" });
    await user.type(titleBox(), "Typed");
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
});
