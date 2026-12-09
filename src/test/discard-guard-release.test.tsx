// New release: a user close of a changed title or notes asks before discarding
// them; the tag and target are picks and never count on their own.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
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
  }),
}));

const REPO = "C:/repo";
const realAsk = useConfirm.getState().ask;

const control = { rerender: () => undefined as void };
/** The tag the host opens the dialog for, moved by a case and re-rendered. */
const hostState = { tag: "v1.0.0" };

function Host() {
  const [open, setOpen] = useState(true);
  const [, setTick] = useState(0);
  control.rerender = () => setTick((n) => n + 1);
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

  // Control: restore `!createHold.isRunning() &&` in isDirty; first failure:
  // no prompt is shown.
  it("a close during it asks; Keep editing keeps the draft", async () => {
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
    await pressEscape(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(dialog()).not.toBeNull();
    expect(titleBox().value).toBe("First stable");
  });

  // Control: drop the tag half of the seed's kept failure; first failure: the
  // reopened title reads "First stable".
  it("a create that fails while closed keeps its draft for that tag only", async () => {
    let reject: (e: unknown) => void = () => undefined;
    vi.mocked(forgeReleaseCreate).mockReturnValueOnce(
      new Promise((_res, rej) => {
        reject = rej;
      }),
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
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => reject(new Error("tag exists")));
    hostState.tag = "v2.0.0";
    act(() => control.rerender());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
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
