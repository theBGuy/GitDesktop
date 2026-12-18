// New release: a user close of a changed title or notes asks before discarding
// them; the tag and target are picks and never count on their own.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { toast } from "sonner";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { CreateReleaseDialog } from "@/features/tags/CreateReleaseDialog";
import { startInputWait } from "@/lib/ai/generate-inputs";
import { forgeReleaseCreate, ghReleaseGenerateNotes } from "@/lib/git/api";
import type { GeneratedNotes } from "@/lib/git/types";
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
  gitStatus: vi.fn(() => new Promise(() => undefined)),
  gitWorkingLineStats: vi.fn(() => new Promise(() => undefined)),
  gitBranches: vi.fn(() => new Promise(() => undefined)),
  gitRemoteBranches: vi.fn(() => new Promise(() => undefined)),
  gitRecentCommits: vi.fn(() => new Promise(() => undefined)),
  gitListTags: vi.fn(() => new Promise(() => undefined)),
  forgeReleaseCreate: vi.fn(),
  ghReleaseGenerateNotes: vi.fn(),
}));
// The AI drafter is driven from the test: its running flag, and a generate
// that writes a result.
const gen = vi.hoisted(() => ({
  generating: false,
  generate: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock("@/features/tags/useGenerateReleaseNotes", () => ({
  useGenerateReleaseNotes: () => ({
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
const realAsk = useConfirm.getState().ask;

const control = {
  rerender: () => undefined as void,
  /** A host-side close, which never asks. */
  close: () => undefined as void,
};
/** The tag the host opens the dialog for, moved by a case and re-rendered. */
const hostState = { tag: "v1.0.0" };

function Host() {
  const [open, setOpen] = useState(true);
  const [, setTick] = useState(0);
  control.rerender = () => setTick((n) => n + 1);
  control.close = () => setOpen(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <CreateReleaseDialog
        repoPath={REPO}
        open={open}
        onOpenChange={setOpen}
        initialTag={hostState.tag}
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
  hostState.tag = "v1.0.0";
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  useUiStore.setState({ repoPath: REPO, selectedTag: { tag: "v1.0.0" } });
  vi.mocked(forgeReleaseCreate).mockReset();
  vi.mocked(ghReleaseGenerateNotes).mockReset();
  gen.generating = false;
  gen.generate.mockReset();
  gen.cancel.mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const dialog = () =>
  screen.queryByRole("dialog", { name: /^Release v/, hidden: true });
const promptDialog = () =>
  screen.queryByRole("dialog", { name: "Discard this draft?" });
const titleBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Title (optional)",
    hidden: true,
  }) as HTMLInputElement;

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

describe("the four close routes", () => {
  it.each(ROUTES)(
    "$name: unchanged closes, changed asks",
    async ({ close }) => {
      const user = userEvent.setup();
      mount();
      await close(user);
      await waitFor(() => expect(dialog()).toBeNull());
      expect(promptDialog()).toBeNull();

      await user.click(screen.getByRole("button", { name: "Reopen" }));
      await waitFor(() => expect(dialog()).not.toBeNull());
      await user.type(titleBox(), "First stable");
      await close(user);
      const prompt = await screen.findByRole("dialog", {
        name: "Discard this draft?",
      });
      await user.click(
        within(prompt).getByRole("button", { name: "Keep editing" }),
      );
      await waitFor(() => expect(promptDialog()).toBeNull());
      expect(titleBox().value).toBe("First stable");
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

  it("whitespace in the title closes without asking", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(titleBox(), "   ");
    act(() => titleBox().focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });
});

async function pressEscape(user: User) {
  act(() => titleBox().focus());
  await user.keyboard("{Escape}");
}

async function pickGenerator(user: User, item: string) {
  await user.click(
    within(dialog() as HTMLElement).getByRole("button", {
      name: "Generate notes",
      hidden: true,
    }),
  );
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

// Control: return false from isDirty while either generator runs; each close
// below shows no prompt.
describe("notes still generating", () => {
  it("AI notes: asks while they generate", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(titleBox(), "Typed while drafting");
    gen.generating = true;
    act(() => control.rerender());
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    expect(dialog()).not.toBeNull();
  });

  it("GitHub notes: asks while they're fetched", async () => {
    const user = userEvent.setup();
    let answer: (notes: GeneratedNotes) => void = () => undefined;
    vi.mocked(ghReleaseGenerateNotes).mockReturnValueOnce(
      new Promise<GeneratedNotes>((resolve) => {
        answer = resolve;
      }),
    );
    mount();
    await user.type(titleBox(), "Typed while fetching");
    await pickGenerator(user, "From GitHub (commits & PRs)");
    await waitFor(() =>
      expect(ghReleaseGenerateNotes).toHaveBeenCalledTimes(1),
    );
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    expect(dialog()).not.toBeNull();
    await act(async () => answer({ name: "", body: "GitHub notes" }));
  });
});

describe("its own create", () => {
  // Control: drop `readOnly={isSubmitting}` from the notes editor; first
  // failure: the notes read "Notes more".
  it("holds the notes read-only while it runs", async () => {
    vi.mocked(forgeReleaseCreate).mockReturnValueOnce(
      new Promise(() => undefined),
    );
    const user = userEvent.setup();
    mount();
    const notes = within(dialog() as HTMLElement).getByRole("textbox", {
      name: "Release notes",
      hidden: true,
    });
    await user.type(notes, "Notes");
    const submit = (dialog() as HTMLElement).querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    if (submit === null) throw new Error("no submit");
    await user.click(submit);
    await waitFor(() => expect(forgeReleaseCreate).toHaveBeenCalled());
    await user.type(notes, " more");
    expect(notes).toHaveValue("Notes");
  });

  // Controls: restore `!createHold.isRunning() &&` in isDirty; first failure:
  // no prompt is shown. Drop the dialog's `sendingBody`; first failure: the
  // in-flight body is missing.
  it.each([
    [
      "Publish release",
      false,
      "It's already being published and will be published anyway. If that fails, this draft won't come back.",
    ],
    [
      "Save draft",
      true,
      "It's already being saved and will be saved anyway. If that fails, this draft won't come back.",
    ],
  ] as const)(
    "%s: a close during it asks, saying it carries on; Keep editing keeps the draft",
    async (_, asDraft, body) => {
      vi.mocked(forgeReleaseCreate).mockReturnValueOnce(
        new Promise(() => undefined),
      );
      const user = userEvent.setup();
      mount();
      await user.type(titleBox(), "First stable");
      if (asDraft)
        await user.click(
          within(dialog() as HTMLElement).getByRole("checkbox", {
            name: "Save as draft",
            hidden: true,
          }),
        );
      const submit = (dialog() as HTMLElement).querySelector<HTMLButtonElement>(
        'button[type="submit"]',
      );
      if (submit === null) throw new Error("no submit");
      await user.click(submit);
      await waitFor(() => expect(forgeReleaseCreate).toHaveBeenCalled());
      await pressEscape(user);
      const prompt = await screen.findByRole("dialog", {
        name: "Discard this draft?",
      });
      expect(within(prompt).getByText(body)).toBeInTheDocument();
      await user.click(
        within(prompt).getByRole("button", { name: "Keep editing" }),
      );
      await waitFor(() => expect(promptDialog()).toBeNull());
      expect(dialog()).not.toBeNull();
      expect(titleBox().value).toBe("First stable");
    },
  );

  // Control: read the toggle's live value in place of `sentDraftRef.current`;
  // first failure: the body says "saved".
  it("words the body by the toggle the create was sent with", async () => {
    vi.mocked(forgeReleaseCreate).mockReturnValueOnce(
      new Promise(() => undefined),
    );
    const user = userEvent.setup();
    mount();
    await user.type(titleBox(), "First stable");
    const submit = (dialog() as HTMLElement).querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    if (submit === null) throw new Error("no submit");
    await user.click(submit);
    await waitFor(() => expect(forgeReleaseCreate).toHaveBeenCalled());
    const toggle = within(dialog() as HTMLElement).getByRole("checkbox", {
      name: "Save as draft",
      hidden: true,
    });
    await user.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    await pressEscape(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    expect(prompt).toHaveTextContent("already being published");
    expect(prompt).not.toHaveTextContent("already being saved");
  });

  // A create on a deferred, submitted with "First stable" typed; returns its
  // rejection.
  async function startFailingCreate(user: User) {
    let reject: (e: unknown) => void = () => undefined;
    vi.mocked(forgeReleaseCreate).mockReturnValueOnce(
      new Promise((_res, rej) => {
        reject = rej;
      }),
    );
    mount();
    await user.type(titleBox(), "First stable");
    const submit = (dialog() as HTMLElement).querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    if (submit === null) throw new Error("no submit");
    await user.click(submit);
    await waitFor(() => expect(forgeReleaseCreate).toHaveBeenCalled());
    return (e: unknown) => reject(e);
  }

  async function reopen(user: User) {
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
  }

  // Control: drop the tag half of the seed's kept failure; first failure: the
  // reopened title reads "First stable".
  it("a create that fails while closed keeps its draft for that tag only", async () => {
    const user = userEvent.setup();
    const reject = await startFailingCreate(user);
    act(() => control.close());
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
    await act(async () => reject(new Error("tag exists")));
    hostState.tag = "v2.0.0";
    act(() => control.rerender());
    await reopen(user);
    expect(titleBox().value).toBe("");
  });

  // Control: read the seed's discarded marker as false; first failure: the
  // reopened title reads "First stable".
  it("a Discard draft during it stays discarded when that create then fails", async () => {
    const user = userEvent.setup();
    const reject = await startFailingCreate(user);
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => reject(new Error("tag exists")));
    expect(toast.error).toHaveBeenCalled();
    await reopen(user);
    expect(titleBox().value).toBe("");
  });

  // Control: drop the catch's `failedWhileClosedRef.current = { tag: submitTag }`;
  // first failure: the reopened title is empty.
  it("a close that didn't ask during it keeps the draft when that create fails", async () => {
    const user = userEvent.setup();
    const reject = await startFailingCreate(user);
    act(() => control.close());
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => reject(new Error("tag exists")));
    expect(toast.error).toHaveBeenCalled();
    await reopen(user);
    expect(titleBox().value).toBe("First stable");
  });
});

// The mocked AI drafter, its run held on a deferred: it resolves the run's
// inputs (so its range is the form's), writes partial notes, and settles when
// the case says.
function heldAiRun(partial: string) {
  const run = { finish: (_final: string | null) => undefined as void };
  gen.generate.mockImplementationOnce(
    async (opts: {
      inputs: (wait: ReturnType<typeof startInputWait>["wait"]) => unknown;
      onResult: (body: string) => void;
    }) => {
      const ended = new AbortController();
      ended.abort();
      await opts.inputs(startInputWait(ended.signal).wait);
      opts.onResult(partial);
      return new Promise<string | null>((resolve) => {
        run.finish = resolve;
      });
    },
  );
  return run;
}

const notesBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Release notes",
    hidden: true,
  });

async function startAiRun(user: User, partial: string) {
  const run = heldAiRun(partial);
  const calls = gen.generate.mock.calls.length;
  await pickGenerator(user, "Summarize with AI");
  await waitFor(() => expect(gen.generate).toHaveBeenCalledTimes(calls + 1));
  await act(async () => undefined);
  gen.generating = true;
  act(() => control.rerender());
  return run;
}

async function settleAiRun(
  run: { finish: (f: string | null) => void },
  final: string | null,
) {
  gen.generating = false;
  await act(async () => run.finish(final));
  act(() => control.rerender());
}

async function discardDraft(user: User) {
  await pressEscape(user);
  await user.click(
    within(
      await screen.findByRole("dialog", { name: "Discard this draft?" }),
    ).getByRole("button", { name: "Discard draft" }),
  );
  await waitFor(() => expect(dialog()).toBeNull());
}

const readyToasts = () =>
  vi
    .mocked(toast.success)
    .mock.calls.filter(([title]) => title === "Release notes ready");

describe("Discard draft during a generation", () => {
  // Control: drop `discardedRunRef.current = opts.generating;` from the hook's
  // `discard`; first failure: the "Release notes ready" toast fired.
  it("AI notes: cancels the run, whose settle while closed toasts nothing", async () => {
    const user = userEvent.setup();
    mount();
    const run = await startAiRun(user, "Drafted notes");
    await discardDraft(user);
    expect(gen.cancel).toHaveBeenCalledTimes(1);
    await settleAiRun(run, "Drafted notes");
    expect(readyToasts()).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(notesBox()).toHaveValue("");
    expect(titleBox().value).toBe("");
  });

  // Control: read the seed's discarded marker as false AND drop the hook
  // `discard`'s flag arming; first failure: the reopened notes read "Drafted
  // notes".
  it("AI notes: a reopen while the run still reports generating reseeds", async () => {
    const user = userEvent.setup();
    mount();
    const run = await startAiRun(user, "Drafted notes");
    await discardDraft(user);
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(notesBox()).toHaveValue("");
    await settleAiRun(run, "Drafted notes");
    expect(notesBox()).toHaveValue("");
    expect(readyToasts()).toEqual([]);
  });

  // A Discard before the drafter reports generating arms no swallow, so the
  // settle latches and toasts. Control: drop the seed's `consumeSkipSeed()`
  // on a discarded reopen; first failure: the ready toast is never dismissed.
  it("AI notes: a settle the Discard couldn't swallow is drained by the reopen", async () => {
    const user = userEvent.setup();
    mount();
    const run = heldAiRun("Drafted notes");
    await pickGenerator(user, "Summarize with AI");
    await waitFor(() => expect(gen.generate).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    await discardDraft(user);
    vi.mocked(toast.success).mockReturnValueOnce("ready-1");
    await settleAiRun(run, "Drafted notes");
    expect(readyToasts()).toHaveLength(1);
    const dismissed = vi.mocked(toast.dismiss).mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(notesBox()).toHaveValue("");
    expect(vi.mocked(toast.dismiss).mock.calls.slice(dismissed)).toEqual([
      ["ready-1"],
    ]);
    // A drained latch skips no later seed: a host close over typed text
    // reopens fresh.
    await user.type(titleBox(), "Typed after");
    act(() => control.close());
    await waitFor(() => expect(dialog()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
  });

  // Holds the From GitHub fetch on a deferred; returns its answer.
  async function startGithubRun(user: User) {
    let answer: (notes: GeneratedNotes) => void = () => undefined;
    vi.mocked(ghReleaseGenerateNotes).mockReturnValueOnce(
      new Promise<GeneratedNotes>((resolve) => {
        answer = resolve;
      }),
    );
    await user.type(titleBox(), "Typed while fetching");
    await pickGenerator(user, "From GitHub (commits & PRs)");
    await waitFor(() =>
      expect(ghReleaseGenerateNotes).toHaveBeenCalledTimes(1),
    );
    return (notes: GeneratedNotes) => answer(notes);
  }

  // Control: drop `ghRunIdentityRef.current = null;` from `onDiscard`; first
  // failure: the notes read "GitHub notes".
  it("From GitHub: an answer after the reopen leaves the fresh form alone", async () => {
    const user = userEvent.setup();
    mount();
    const answer = await startGithubRun(user);
    await discardDraft(user);
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
    await act(async () =>
      answer({ name: "GitHub name", body: "GitHub notes" }),
    );
    expect(notesBox()).toHaveValue("");
    expect(titleBox().value).toBe("");
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  // Control: drop `ghRunIdentityRef.current = null;` from `onDiscard`; first
  // failure: the "Release notes ready" toast fired.
  it("From GitHub: an answer while closed is dropped, and each later open reseeds", async () => {
    const user = userEvent.setup();
    mount();
    const answer = await startGithubRun(user);
    await discardDraft(user);
    await act(async () =>
      answer({ name: "GitHub name", body: "GitHub notes" }),
    );
    expect(readyToasts()).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(notesBox()).toHaveValue("");
    expect(titleBox().value).toBe("");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(notesBox()).toHaveValue("");
  });
});

describe("a tag switch during a generation", () => {
  // Control: replace the tag-switch handler's `surface.discard()` with
  // `aiNotes.cancel()`; first failure: the "Release notes ready" toast fired.
  it("cancels the run, whose settle toasts nothing and holds no seed off", async () => {
    const user = userEvent.setup();
    mount();
    const run = await startAiRun(user, "Drafted notes");
    hostState.tag = "v2.0.0";
    act(() => control.rerender());
    expect(gen.cancel).toHaveBeenCalledTimes(1);
    act(() => control.close());
    await waitFor(() => expect(dialog()).toBeNull());
    await settleAiRun(run, "Drafted notes");
    expect(readyToasts()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(notesBox()).toHaveValue("");
  });

  // Control: put back the second swallow flag (the tag-switch handler arming
  // `tagSwitchAbortRef` and the settle returning on it before
  // `noteRunSettled`); first failure: the second run's notes are gone on reopen.
  it("after a Discard draft, leaves no swallow armed for the next run", async () => {
    const user = userEvent.setup();
    mount();
    const first = await startAiRun(user, "Drafted notes");
    await discardDraft(user);
    hostState.tag = "v2.0.0";
    act(() => control.rerender());
    await settleAiRun(first, "Drafted notes");
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(notesBox()).toHaveValue("");
    const second = await startAiRun(user, "Second notes");
    act(() => control.close());
    await waitFor(() => expect(dialog()).toBeNull());
    await settleAiRun(second, "Second notes");
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(notesBox()).toHaveValue("Second notes");
    expect(readyToasts()).toHaveLength(1);
  });
});

describe("text only Generate wrote", () => {
  it("AI notes in an untouched draft ask", async () => {
    const user = userEvent.setup();
    gen.generate.mockImplementation(
      async (opts: {
        inputs: (wait: ReturnType<typeof startInputWait>["wait"]) => unknown;
        onResult: (body: string) => void;
      }) => {
        // An ended wait answers every input from cache (here: none) at once.
        const ended = new AbortController();
        ended.abort();
        await opts.inputs(startInputWait(ended.signal).wait);
        opts.onResult("Drafted notes");
        return "Drafted notes";
      },
    );
    mount();
    await pickGenerator(user, "Summarize with AI");
    await waitFor(() => expect(gen.generate).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    expect(titleBox().value).toBe("");
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });
});

describe("Preview of notes the AI is still writing", () => {
  const FENCE = "```";
  const partial = `Intro.\n\n${FENCE}mermaid\nflowchart LR\n  A --> B\n${FENCE}\n`;
  const preview = () =>
    (dialog() as HTMLElement).querySelector(".markdown-body") as HTMLElement;

  // Control: drop `streaming={aiNotes.generating}` from the notes editor;
  // first failure: the diagram's note shows while the run still writes.
  it("holds a diagram fence as code until the run settles", async () => {
    const user = userEvent.setup();
    mount();
    const run = await startAiRun(user, partial);
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Preview",
        hidden: true,
      }),
    );
    expect(preview().querySelector("pre[data-mermaid-source]")).not.toBeNull();
    expect(preview().querySelector("[data-mermaid-note]")).toBeNull();
    // No palette tokens in this document: a finished text settles at once as
    // a diagram that couldn't be drawn, which is the hold's end made visible.
    await settleAiRun(run, partial);
    await waitFor(() =>
      expect(preview().querySelector("[data-mermaid-note]")).not.toBeNull(),
    );
  });
});
