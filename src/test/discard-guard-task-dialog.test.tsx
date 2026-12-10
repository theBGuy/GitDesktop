// New task / Edit task: a user close of changed text asks before discarding
// it, the dialog's own Save and Delete close without asking, and a close during
// its own save or delete says that write carries on.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { TaskDialog } from "@/features/scripts/TaskDialog";
import { TasksPanel } from "@/features/scripts/TasksPanel";
import type { TaskDef } from "@/lib/scripts/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const REPO = "C:/repo";

const INLINE: TaskDef = {
  id: "t-inline",
  name: "Release",
  description: "Ship it",
  interpreter: "powershell",
  source: { kind: "inline", body: "echo hi" },
  args: "--fast",
  argDocs: [
    { arg: "--fast", description: "Skip checks" },
    { arg: "--dry", description: "Print only" },
  ],
  confirmBeforeRun: true,
  scope: REPO,
  runConfirmedIn: [],
} as TaskDef;
const FILE: TaskDef = {
  id: "t-file",
  name: "Build",
  description: "",
  interpreter: "node",
  source: { kind: "file", path: "scripts/build.mjs" },
  args: "",
  argDocs: [],
  confirmBeforeRun: true,
  scope: REPO,
  runConfirmedIn: [],
} as TaskDef;

const q = vi.hoisted(() => ({
  add: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("@/lib/scripts/queries", () => {
  const mutation = (fn: unknown) => () => ({
    mutateAsync: fn,
    isPending: false,
    variables: undefined,
  });
  return {
    useScripts: () => ({
      // Read at render, after the fixtures below the hoisted factory exist.
      data: { enabled: true, tasks: [INLINE, FILE] },
      isPending: false,
      isError: false,
      error: null,
    }),
    useSetTasksEnabled: mutation(vi.fn()),
    useAddTask: mutation(q.add),
    useUpdateTask: mutation(q.update),
    useRemoveTask: mutation(q.remove),
    useTaskRepoKeys: () => ({ keys: ["C:/repo"], settled: true }),
  };
});
// Both generators are driven from the test: running flags, spied cancels.
const ai = vi.hoisted(() => ({
  enabled: true,
  configured: true,
  generating: false,
  analyzing: false,
  generate: vi.fn(),
  analyze: vi.fn(),
  cancelGenerate: vi.fn(),
  cancelAnalyze: vi.fn(),
}));
vi.mock("@/features/scripts/useGenerateScript", () => ({
  useGenerateScript: () => ({
    generate: ai.generate,
    cancel: ai.cancelGenerate,
    generating: ai.generating,
  }),
}));
vi.mock("@/features/scripts/useAnalyzeScript", () => ({
  useAnalyzeScript: () => ({
    analyze: ai.analyze,
    cancel: ai.cancelAnalyze,
    analyzing: ai.analyzing,
  }),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => ai.enabled,
  useAiConfigured: () => ai.configured,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/scripts/interpreters", () => ({
  useDetectedInterpreters: () => ({ data: undefined, isSuccess: false }),
  useResolvedInterpreter: () => ({
    data: undefined,
    isLoading: false,
    isSuccess: false,
  }),
}));
// CodeMirror stands in as a textarea honoring value, onChange and readOnly.
vi.mock("@/components/code-editor", () => ({
  CodeEditor: ({
    value,
    onChange,
    readOnly,
  }: {
    value: string;
    onChange: (v: string) => void;
    readOnly?: boolean;
  }) => (
    <textarea
      aria-label="Script editor"
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => "C:/repo/scripts/picked.mjs"),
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

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const direct = {
  onOpenChange: vi.fn(),
  rerender: () => undefined as void,
};

/** TaskDialog alone, with a spied host close and a Reopen of the same target. */
function Direct({ initial }: { initial: TaskDef | "new" }) {
  const [task, setTask] = useState<TaskDef | "new" | null>(initial);
  const [, setTick] = useState(0);
  direct.rerender = () => setTick((n) => n + 1);
  const root = useRef<HTMLDivElement>(null);
  return (
    <div ref={root}>
      <button type="button" onClick={() => setTask(initial)}>
        Reopen
      </button>
      <TaskDialog
        task={task}
        open={task !== null}
        onOpenChange={(o) => {
          direct.onOpenChange(o);
          if (!o) setTask(null);
        }}
        onSave={vi.fn()}
        onDelete={async () => true}
        deletePending={false}
        savePending={false}
        isSavePending={() => false}
        otherSavePending={false}
        focusRoot={root}
      />
    </div>
  );
}

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

function mountDirect(initial: TaskDef | "new") {
  render(
    <QueryClientProvider client={client()}>
      <Direct initial={initial} />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
}

function mountPanel() {
  render(
    <QueryClientProvider client={client()}>
      <TasksPanel />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
}

const realAsk = useConfirm.getState().ask;
const openSettings = vi.fn();

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  useUiStore.setState({ repoPath: REPO, openSettings });
  openSettings.mockReset();
  direct.onOpenChange.mockReset();
  q.add.mockReset();
  q.update.mockReset();
  q.remove.mockReset();
  Object.assign(ai, {
    enabled: true,
    configured: true,
    generating: false,
    analyzing: false,
  });
  ai.generate.mockReset();
  ai.analyze.mockReset();
  ai.cancelGenerate.mockReset();
  ai.cancelAnalyze.mockReset();
  vi.mocked(toast.success).mockClear();
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

const dialog = () =>
  screen.queryByRole("dialog", { name: /^(New|Edit) task$/, hidden: true });
const inDialog = () => within(dialog() as HTMLElement);
const box = (name: string | RegExp) =>
  inDialog().getByRole("textbox", { name, hidden: true }) as
    | HTMLInputElement
    | HTMLTextAreaElement;
const nameBox = () => box("Name");
const editor = () => box("Script editor");
const button = (name: string | RegExp) =>
  inDialog().getByRole("button", { name, hidden: true });

type User = ReturnType<typeof userEvent.setup>;

const pressEscape = async (user: User) => {
  act(() => nameBox().focus());
  await user.keyboard("{Escape}");
};
const findPrompt = (name: string) => screen.findByRole("dialog", { name });
const promptGone = () =>
  waitFor(() => expect(useConfirm.getState().request).toBeNull());
const answer = async (user: User, name: string, label: string) =>
  user.click(
    within(await findPrompt(name)).getByRole("button", { name: label }),
  );

const openNewInPanel = async (user: User) => {
  await user.click(screen.getByRole("button", { name: "New task" }));
  await waitFor(() => expect(dialog()).not.toBeNull());
};
const openEditInPanel = async (user: User, task: TaskDef) => {
  await user.click(
    screen.getByRole("button", { name: `More actions for ${task.name}` }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  await waitFor(() => expect(dialog()).not.toBeNull());
};

const ROUTES: {
  name: string;
  close: (user: User) => Promise<void>;
}[] = [
  { name: "Escape", close: pressEscape },
  { name: "the corner X", close: (user) => user.click(button("Close")) },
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
  { name: "Cancel", close: (user) => user.click(button("Cancel")) },
];

describe("B1/B3: every user close route", () => {
  // Control: put back the raw `onOpenChange={onOpenChange}` on <Dialog>
  // (Cancel: `onClick={() => onOpenChange(false)}`); first failure: no
  // "Discard this draft?" dialog is found.
  it.each(ROUTES)(
    "$name over typed text asks; Discard draft closes",
    async ({ close }) => {
      const user = userEvent.setup();
      mountDirect("new");
      await user.type(nameBox(), "Half a name");
      await close(user);
      const prompt = await findPrompt("Discard this draft?");
      expect(dialog()).not.toBeNull();
      await user.click(
        within(prompt).getByRole("button", { name: "Discard draft" }),
      );
      await waitFor(() => expect(dialog()).toBeNull());
    },
  );

  // Control: make the guard's isDirty return true; first failure: the
  // dialog is still open.
  it.each(ROUTES)("$name closes unchanged text at once", async ({ close }) => {
    const user = userEvent.setup();
    mountDirect("new");
    await close(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(useConfirm.getState().request).toBeNull();
  });
});

describe("B2: what counts as changed", () => {
  // Control: mark the baseline with `argDocs: "[]"` in the seed; first
  // failure: the untouched edit is still open (it asked).
  it("an untouched inline edit with documented arguments closes at once", async () => {
    const user = userEvent.setup();
    mountDirect(INLINE);
    await waitFor(() => expect(nameBox().value).toBe("Release"));
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
  });

  // Control: mark the baseline with `path: ""` over the seed; first failure:
  // the dialog is still open.
  it("an untouched file edit closes at once", async () => {
    const user = userEvent.setup();
    mountDirect(FILE);
    await waitFor(() => expect(nameBox().value).toBe("Build"));
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
  });

  // Control: make isDirty return false; first failure: no "Discard your
  // changes?" dialog is found, in every row.
  it.each([
    {
      field: "Name",
      start: INLINE,
      act: (u: User) => u.type(nameBox(), "!"),
    },
    {
      field: "Description",
      start: INLINE,
      act: (u: User) => u.type(box(/^Description/), "!"),
    },
    {
      field: "Script file",
      start: FILE,
      act: (u: User) => u.type(box("Script file"), "x"),
    },
    {
      field: "the describe line",
      start: INLINE,
      act: (u: User) =>
        u.type(
          inDialog().getByPlaceholderText(
            "Describe what the script should do…",
          ),
          "a tool",
        ),
    },
    {
      field: "the script body",
      start: INLINE,
      act: async (u: User) => u.type(await waitFor(editor), "!"),
    },
    {
      field: "Arguments",
      start: INLINE,
      act: (u: User) => u.type(box(/^Arguments/), "!"),
    },
    {
      field: "an argument name",
      start: INLINE,
      act: (u: User) => u.type(box("Argument 1"), "x"),
    },
    {
      field: "an argument description",
      start: INLINE,
      act: (u: User) => u.type(box("Argument 2 description"), "x"),
    },
    {
      field: "a removed documented argument",
      start: INLINE,
      act: (u: User) => u.click(button("Remove argument 1")),
    },
    {
      field: "a path Choose… wrote",
      start: FILE,
      act: async (u: User) => {
        await u.click(button("Choose…"));
        await waitFor(() =>
          expect(box("Script file").value).toBe("scripts/picked.mjs"),
        );
      },
    },
  ])("$field asks with the edit prompt", async ({ start, act: change }) => {
    const user = userEvent.setup();
    mountDirect(start);
    await waitFor(() => expect(nameBox().value).toBe(start.name));
    await change(user);
    await pressEscape(user);
    const prompt = await findPrompt("Discard your changes?");
    expect(within(prompt).getByText("The task stays as it was.")).toBeVisible();
  });

  // Control: drop the `.trim()`s in argDocsText; first failure: the dialog is
  // still open (the spaced argument row asked).
  it("whitespace-only typing closes at once", async () => {
    const user = userEvent.setup();
    mountDirect(INLINE);
    await waitFor(() => expect(nameBox().value).toBe("Release"));
    await user.type(nameBox(), "   ");
    await user.type(box("Argument 1"), "  ");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
  });

  // Control: drop the `.filter` in argDocsText; first failure: the dialog is
  // still open after the empty added row.
  it("picks alone close at once: source, confirm switch, an empty added row", async () => {
    const user = userEvent.setup();
    mountDirect("new");
    await user.click(button("Inline script"));
    await user.click(
      inDialog().getByRole("switch", {
        name: "Ask for confirmation before running",
        hidden: true,
      }),
    );
    await user.click(button("Add argument"));
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
  });

  // Control: drop `name` from the isDirty values; first failure: the
  // analyzed edit closes without asking.
  it("a name Analyze filled asks", async () => {
    const user = userEvent.setup();
    ai.analyze.mockImplementation((args: { onResult: (r: unknown) => void }) =>
      args.onResult({ name: "Analyzed", description: "", argDocs: [] }),
    );
    mountDirect(FILE);
    await waitFor(() => expect(nameBox().value).toBe("Build"));
    await user.click(button(/Analyze with AI/));
    expect(nameBox().value).toBe("Analyzed");
    await pressEscape(user);
    await findPrompt("Discard your changes?");
  });
});

describe("B9/B10: a generation running at the ask", () => {
  async function startGeneration(user: User) {
    ai.generate.mockImplementation((args: { onBody: (b: string) => void }) =>
      args.onBody("echo generated"),
    );
    mountDirect("new");
    await user.click(button("Inline script"));
    await user.type(
      inDialog().getByPlaceholderText("Describe what the script should do…"),
      "print hello",
    );
    await user.click(button("Generate"));
    await waitFor(() => expect(editor().value).toBe("echo generated"));
    ai.generating = true;
    act(() => direct.rerender());
  }

  // Control: delete the guard's `onDiscard`; first failure: the first
  // `cancelGenerate` call comes after the host close (the close effect's).
  it("Discard cancels Generate and Analyze before the host close; the reopen is the seed", async () => {
    const user = userEvent.setup();
    await startGeneration(user);
    await pressEscape(user);
    await answer(user, "Discard this draft?", "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    const closeAt = direct.onOpenChange.mock.invocationCallOrder[0];
    expect(ai.cancelGenerate.mock.invocationCallOrder[0]).toBeLessThan(closeAt);
    expect(ai.cancelAnalyze.mock.invocationCallOrder[0]).toBeLessThan(closeAt);
    ai.generating = false;
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(nameBox().value).toBe("");
    expect(button("Existing file")).toBeInTheDocument();
    expect(box("Script file").value).toBe("");
  });

  // Controls: the hook's focus return (`el.focus()` in restoreFocus, P1's
  // file, not run); run here: add `scriptGen.cancel()` to isDirty; first
  // failure: `cancelGenerate` was called.
  it("Keep editing leaves the run going and focus back in the script box", async () => {
    const user = userEvent.setup();
    await startGeneration(user);
    act(() => editor().focus());
    await user.keyboard("{Escape}");
    await answer(user, "Discard this draft?", "Keep editing");
    await promptGone();
    await waitFor(() => expect(document.activeElement).toBe(editor()));
    expect(editor().value).toBe("echo generated");
    expect(dialog()).not.toBeNull();
    expect(ai.cancelGenerate).not.toHaveBeenCalled();
  });
});

describe("B8: Set up AI to generate", () => {
  const setUpAi = () => button(/Set up AI to generate/);
  async function openInline(user: User) {
    ai.configured = false;
    mountDirect("new");
    await user.click(button("Inline script"));
  }

  // Control: call `guard.requestClose()` on a clean press too; first
  // failure: `openSettings` was not called.
  it("clean, it closes and opens Settings", async () => {
    const user = userEvent.setup();
    await openInline(user);
    await user.click(setUpAi());
    await waitFor(() => expect(dialog()).toBeNull());
    expect(openSettings).toHaveBeenCalledExactlyOnceWith("ai");
  });

  // Control: drop the `openSettings("ai")` from the guard's onOpenChange
  // option; first failure: `openSettings` was not called.
  it("dirty, a confirmed Discard of its prompt goes on to Settings once", async () => {
    const user = userEvent.setup();
    await openInline(user);
    await user.type(nameBox(), "Mine");
    await user.click(setUpAi());
    expect(openSettings).not.toHaveBeenCalled();
    await answer(user, "Discard this draft?", "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(openSettings).toHaveBeenCalledExactlyOnceWith("ai");
  });

  // Control: drop `settingsAfterDiscard.current = false` from isDirty; first
  // failure: `openSettings` was called after the Escape route's Discard.
  it("Keep editing opens nothing; a later Escape and Discard does not open Settings", async () => {
    const user = userEvent.setup();
    await openInline(user);
    await user.type(nameBox(), "Mine");
    await user.click(setUpAi());
    await answer(user, "Discard this draft?", "Keep editing");
    await promptGone();
    expect(dialog()).not.toBeNull();
    await pressEscape(user);
    await answer(user, "Discard this draft?", "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(openSettings).not.toHaveBeenCalled();
  });
});

describe("B4-B7: its own save", () => {
  // Control: call `guard.requestClose()` at the top of the dialog's save();
  // first failure: `ask` was called.
  it("Save on changed text closes without asking", async () => {
    const user = userEvent.setup();
    q.update.mockResolvedValue(undefined);
    mountPanel();
    await openEditInPanel(user, INLINE);
    await user.type(nameBox(), " v2");
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await user.click(button("Save"));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(ask).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Saved "Release v2"');
  });

  // Controls: drop `readOnly={textHeld}` from Name; first failure: Name
  // reads "Ship itX". Drop `!textHeld` from generateEnabled; first failure:
  // `generate` was called by Enter. Drop both the Save hold and the host's
  // `savingRef.current.has(submitted)` refusal; first failure: `add` called
  // twice. Drop the isSavePending branch of sendingBody; first failure: the
  // creating sentence is missing.
  it("a new task's create: read-only, generators held, one write, and a close asks saying it carries on", async () => {
    const user = userEvent.setup();
    const save = deferred<void>();
    q.add.mockReturnValue(save.promise);
    mountPanel();
    await openNewInPanel(user);
    await user.type(nameBox(), "Ship it");
    await user.click(button("Inline script"));
    await user.type(await waitFor(editor), "echo 1");
    const describeBox = inDialog().getByPlaceholderText(
      "Describe what the script should do…",
    );
    await user.type(describeBox, "more");
    await user.click(button("Create task"));
    await waitFor(() => expect(q.add).toHaveBeenCalledTimes(1));

    await user.type(nameBox(), "X");
    expect(nameBox().value).toBe("Ship it");
    await user.type(editor(), "X");
    expect(editor().value).toBe("echo 1");
    await user.click(button("Create task"));
    expect(q.add).toHaveBeenCalledTimes(1);
    act(() => describeBox.focus());
    await user.keyboard("{Enter}");
    expect(ai.generate).not.toHaveBeenCalled();
    // Analyze, Generate, the scope picker and Add argument.
    expect(
      inDialog().getAllByText("Wait for the create to finish"),
    ).toHaveLength(4);

    await pressEscape(user);
    const prompt = await findPrompt("Discard this draft?");
    expect(
      within(prompt).getByText(
        "It's already being created and will be created anyway. If that fails, this draft won't come back.",
      ),
    ).toBeVisible();
    await user.click(
      within(prompt).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => save.resolve());
    expect(toast.success).toHaveBeenCalledWith('Added "Ship it"');
  });

  // Controls: drop the save arm of Analyze's reason; first failure: six
  // "Applying this change…" lines, not seven. Delete `markSaving(submitted,
  // false)` from the catch; first failure: Name still reads "Release v2".
  it("an edit's save: the ask says it saves anyway; a failure makes it editable and the next ask says the task stays as it was", async () => {
    const user = userEvent.setup();
    const save = deferred<void>();
    q.update.mockReturnValue(save.promise);
    mountPanel();
    await openEditInPanel(user, INLINE);
    await user.type(nameBox(), " v2");
    await user.click(button("Save"));
    await waitFor(() => expect(q.update).toHaveBeenCalledTimes(1));
    // Save, Analyze, Generate, the scope picker, both rows' Remove and Add
    // argument each hold with the reason.
    expect(inDialog().getAllByText("Applying this change…")).toHaveLength(7);

    await pressEscape(user);
    const prompt = await findPrompt("Discard your changes?");
    expect(
      within(prompt).getByText(
        "Your changes are already being saved and will be saved anyway.",
      ),
    ).toBeVisible();
    expect(within(prompt).queryByText("The task stays as it was.")).toBeNull();
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await promptGone();
    await act(async () => save.reject(new Error("disk full")));
    expect(dialog()).not.toBeNull();
    await user.type(nameBox(), "!");
    expect(nameBox().value).toBe("Release v2!");
    await pressEscape(user);
    expect(
      within(await findPrompt("Discard your changes?")).getByText(
        "The task stays as it was.",
      ),
    ).toBeVisible();
  });

  // Control: drop `closeEditorIf(submitted)` from saveTask; first failure: the
  // dialog stays open.
  it("a save landing under the prompt closes the dialog and withdraws the prompt", async () => {
    const user = userEvent.setup();
    const save = deferred<void>();
    q.update.mockReturnValue(save.promise);
    mountPanel();
    await openEditInPanel(user, INLINE);
    await user.type(nameBox(), " v2");
    await user.click(button("Save"));
    await pressEscape(user);
    await findPrompt("Discard your changes?");
    await act(async () => save.resolve());
    await waitFor(() => expect(dialog()).toBeNull());
    await promptGone();
  });

  // Control: pass `otherSavePending={false}` from TasksPanel; first failure:
  // the prompt reads "The task stays as it was.".
  it("a reopen while an earlier open's save of the same task runs asks with the plain fallback", async () => {
    const user = userEvent.setup();
    const save = deferred<void>();
    q.update.mockReturnValue(save.promise);
    mountPanel();
    await openEditInPanel(user, INLINE);
    await user.type(nameBox(), " v2");
    await user.click(button("Save"));
    await pressEscape(user);
    await answer(user, "Discard your changes?", "Discard changes");
    await waitFor(() => expect(dialog()).toBeNull());

    await openEditInPanel(user, INLINE);
    await user.type(nameBox(), "!");
    await pressEscape(user);
    const prompt = await findPrompt("Discard your changes?");
    expect(
      within(prompt).getByText("What you've changed here will be lost."),
    ).toBeVisible();
    expect(within(prompt).queryByText("The task stays as it was.")).toBeNull();
    expect(
      within(prompt).queryByText(
        "Your changes are already being saved and will be saved anyway.",
      ),
    ).toBeNull();
  });

  // Controls: drop the seed's close-arm clear, its open-branch clear and the
  // isDirty clear of `settingsAfterDiscard` together; first failure:
  // `openSettings` was called.
  it("Set up AI asked during a save that then lands never opens Settings later", async () => {
    const user = userEvent.setup();
    ai.configured = false;
    const save = deferred<void>();
    q.add.mockReturnValue(save.promise);
    mountPanel();
    await openNewInPanel(user);
    await user.type(nameBox(), "Ship it");
    await user.click(button("Inline script"));
    await user.type(await waitFor(editor), "echo 1");
    await user.click(button("Create task"));
    await user.click(button(/Set up AI to generate/));
    await findPrompt("Discard this draft?");
    await act(async () => save.resolve());
    await waitFor(() => expect(dialog()).toBeNull());
    await promptGone();

    await openNewInPanel(user);
    await user.type(nameBox(), "Other");
    await pressEscape(user);
    await answer(user, "Discard this draft?", "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(openSettings).not.toHaveBeenCalled();
  });
});

describe("B5/B6: path and row writers hold during its own save", () => {
  const SAVING = "Applying this change…";
  const pathBox = () => box("Script file") as HTMLInputElement;
  const scopeTrigger = () =>
    inDialog().getByRole("combobox", { name: "Available in", hidden: true });

  async function startEditSave(user: User, task: TaskDef) {
    const save = deferred<void>();
    q.update.mockReturnValue(save.promise);
    mountPanel();
    await openEditInPanel(user, task);
    await user.type(nameBox(), " v2");
    return save;
  }
  async function pressSave(user: User) {
    await user.click(button("Save"));
    await waitFor(() => expect(q.update).toHaveBeenCalledTimes(1));
  }

  // Control: drop Choose's save hold and choose()'s refusal; first failure: the
  // file dialog was opened.
  it("Choose opens no file dialog and leaves the path", async () => {
    const user = userEvent.setup();
    vi.mocked(openDialog).mockClear();
    await startEditSave(user, FILE);
    await pressSave(user);
    await user.click(button("Choose…"));
    expect(openDialog).not.toHaveBeenCalled();
    expect(pathBox().value).toBe("scripts/build.mjs");
    expect(button("Choose…")).toHaveAccessibleDescription(SAVING);
  });

  // Control: drop the scope picker's readOnly, gated open and changeScope's
  // refusal; first failure: the path was rewritten by the flip.
  it("a scope flip leaves the path", async () => {
    const user = userEvent.setup();
    await startEditSave(user, FILE);
    await pressSave(user);
    await user.click(scopeTrigger());
    const option = screen.queryByRole("option", { name: "All repositories" });
    if (option !== null) await user.click(option);
    expect(pathBox().value).toBe("scripts/build.mjs");
    expect(scopeTrigger()).toHaveAccessibleDescription(SAVING);
  });

  // Control: drop Keep relative's save hold and keepRelative()'s refusal; first
  // failure: the path went back to the relative one.
  it("Keep relative does nothing", async () => {
    const user = userEvent.setup();
    await startEditSave(user, FILE);
    await user.click(scopeTrigger());
    await user.click(
      await screen.findByRole("option", { name: "All repositories" }),
    );
    const repaired = pathBox().value;
    expect(repaired).not.toBe("scripts/build.mjs");
    await pressSave(user);
    await user.click(button("Keep relative"));
    expect(pathBox().value).toBe(repaired);
    expect(button("Keep relative")).toHaveAccessibleDescription(SAVING);
  });

  // Control: drop Remove's save hold and its click refusal; first failure: one
  // argument row is left.
  it("Remove argument leaves the row", async () => {
    const user = userEvent.setup();
    await startEditSave(user, INLINE);
    await pressSave(user);
    await user.click(button("Remove argument 1"));
    expect(box("Argument 1").value).toBe("--fast");
    expect(box("Argument 2").value).toBe("--dry");
    expect(button("Remove argument 1")).toHaveAccessibleDescription(SAVING);
  });

  // Control: drop Add argument's hold and its click refusal; first failure: a
  // third argument row was added.
  it("Add argument adds no row", async () => {
    const user = userEvent.setup();
    await startEditSave(user, INLINE);
    await pressSave(user);
    await user.click(button("Add argument"));
    expect(
      inDialog().queryByRole("textbox", { name: "Argument 3", hidden: true }),
    ).toBeNull();
    expect(button("Add argument")).toHaveAccessibleDescription(SAVING);
  });
});

describe("B4/B11: its own delete", () => {
  async function pressDelete(user: User) {
    await user.click(button("Delete…"));
    await user.click(button(/^Delete$/));
    await waitFor(() => expect(q.remove).toHaveBeenCalled());
  }

  it("Delete on changed text closes without asking", async () => {
    const user = userEvent.setup();
    q.remove.mockResolvedValue(undefined);
    mountPanel();
    await openEditInPanel(user, INLINE);
    await user.type(nameBox(), " v2");
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await pressDelete(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(ask).not.toHaveBeenCalled();
  });

  // Control: drop the delete arm of sendingBody; first failure: the deleting
  // sentence is missing.
  it("a close during it says the task is being deleted; the landing withdraws the prompt", async () => {
    const user = userEvent.setup();
    const remove = deferred<void>();
    q.remove.mockReturnValue(remove.promise);
    mountPanel();
    await openEditInPanel(user, INLINE);
    await user.type(nameBox(), " v2");
    await pressDelete(user);
    await pressEscape(user);
    const prompt = await findPrompt("Discard your changes?");
    expect(
      within(prompt).getByText("The task is already being deleted."),
    ).toBeVisible();
    expect(within(prompt).queryByText("The task stays as it was.")).toBeNull();
    expect(
      within(prompt).getByRole("button", { name: "Discard changes" }),
    ).toBeVisible();
    await act(async () => remove.resolve());
    await waitFor(() => expect(dialog()).toBeNull());
    await promptGone();
  });

  // Control: drop the `.finally` that gives the in-flight count back; first
  // failure: the second prompt still reads "The task is already being deleted.".
  it("after a failed delete the next ask is plain", async () => {
    const user = userEvent.setup();
    const remove = deferred<void>();
    q.remove.mockReturnValue(remove.promise);
    mountPanel();
    await openEditInPanel(user, INLINE);
    await user.type(nameBox(), " v2");
    await pressDelete(user);
    await act(async () => remove.reject(new Error("locked")));
    await pressEscape(user);
    const prompt = await findPrompt("Discard your changes?");
    expect(within(prompt).getByText("The task stays as it was.")).toBeVisible();
    expect(
      within(prompt).queryByText("The task is already being deleted."),
    ).toBeNull();
  });

  // Control: drop the delete arm of `textHeld`; first failure: Name has no
  // readonly attribute.
  it("its text is read-only while it runs and editable again after it fails", async () => {
    const user = userEvent.setup();
    const remove = deferred<void>();
    q.remove.mockReturnValue(remove.promise);
    mountPanel();
    await openEditInPanel(user, INLINE);
    await user.type(nameBox(), " v2");
    await pressDelete(user);
    const boxes = [
      nameBox(),
      box(/^Description/),
      box(/^Arguments/),
      box("Argument 1"),
      box("Argument 1 description"),
      editor(),
      inDialog().getByPlaceholderText("Describe what the script should do…"),
    ];
    for (const el of boxes) expect(el).toHaveAttribute("readonly");
    await user.type(nameBox(), "!");
    await user.type(editor(), "!");
    expect(nameBox().value).toBe("Release v2");
    expect(editor().value).toBe("echo hi");
    expect(button("Add argument")).toHaveAccessibleDescription(
      "Applying this change…",
    );

    await act(async () => remove.reject(new Error("locked")));
    for (const el of boxes) expect(el).not.toHaveAttribute("readonly");
    await user.type(nameBox(), "!");
    expect(nameBox().value).toBe("Release v2!");
  });

  // Control: set the Script file input back to `readOnly={savePending}`; first
  // failure: Script file has no readonly attribute.
  it("a file task's path and Choose hold while it runs", async () => {
    const user = userEvent.setup();
    vi.mocked(openDialog).mockClear();
    q.remove.mockReturnValue(new Promise(() => undefined));
    mountPanel();
    await openEditInPanel(user, FILE);
    await pressDelete(user);
    const pathBox = box("Script file") as HTMLInputElement;
    expect(pathBox).toHaveAttribute("readonly");
    await user.type(pathBox, "!");
    expect(pathBox.value).toBe("scripts/build.mjs");
    await user.click(button("Choose…"));
    expect(openDialog).not.toHaveBeenCalled();
    expect(button("Choose…")).toHaveAccessibleDescription(
      "Applying this change…",
    );
  });

  // Control: key Save's hold on `savePending` and drop `textHeld` from
  // `save()`; first failure: update was called.
  it("Save holds while it runs and is live again after it fails", async () => {
    const user = userEvent.setup();
    const remove = deferred<void>();
    q.remove.mockReturnValue(remove.promise);
    q.update.mockResolvedValue(undefined);
    mountPanel();
    await openEditInPanel(user, INLINE);
    await pressDelete(user);
    await user.click(button("Save"));
    expect(q.update).not.toHaveBeenCalled();
    expect(button("Save")).toHaveAccessibleDescription("Applying this change…");

    await act(async () => remove.reject(new Error("locked")));
    expect(button("Save")).not.toHaveAccessibleDescription(
      "Applying this change…",
    );
    await user.click(button("Save"));
    await waitFor(() => expect(q.update).toHaveBeenCalledTimes(1));
  });

  // Control: make isDirty return true while the task is deleting; first
  // failure: the dialog is still open.
  it("a clean close during it closes at once", async () => {
    const user = userEvent.setup();
    q.remove.mockReturnValue(new Promise(() => undefined));
    mountPanel();
    await openEditInPanel(user, INLINE);
    await pressDelete(user);
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(useConfirm.getState().request).toBeNull();
  });

  // Control: swap the two arms of sendingBody; first failure: the prompt
  // reads "The task is already being deleted.".
  it("with its save and its delete both running, the ask names the save", async () => {
    const user = userEvent.setup();
    q.update.mockReturnValue(new Promise(() => undefined));
    q.remove.mockReturnValue(new Promise(() => undefined));
    mountPanel();
    await openEditInPanel(user, INLINE);
    await user.type(nameBox(), " v2");
    await user.click(button("Save"));
    await pressDelete(user);
    await pressEscape(user);
    const prompt = await findPrompt("Discard your changes?");
    expect(
      within(prompt).getByText(
        "Your changes are already being saved and will be saved anyway.",
      ),
    ).toBeVisible();
  });
});
