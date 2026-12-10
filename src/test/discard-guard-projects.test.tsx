// The projects dialogs (new draft, edit draft, status update): a user close of
// changed text asks before discarding it; picks by themselves never do.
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
import { type ReactNode, useState } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { NewDraftDialog } from "@/features/projects/BoardAddDialogs";
import { BoardDraftEditDialog } from "@/features/projects/BoardDraftEditDialog";
import {
  ProjectStatusUpdateDialog,
  type StatusEditorState,
} from "@/features/projects/ProjectStatusStrip";
import type { ProjectStatusUpdate } from "@/lib/git/types";
import { useConfirm } from "@/lib/stores/confirm";
import { unmockedCommands } from "./setup";

// The assignee picker's read never answers.
vi.mock("@/lib/git/api", async (importOriginal) => {
  const pending = () => new Promise(() => undefined);
  return {
    ...(await importOriginal<typeof import("@/lib/git/api")>()),
    forgeStatus: vi.fn(pending),
    forgeAssignableUsers: vi.fn(pending),
  };
});

const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function wrap(children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={client}>
      {children}
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
}

type User = ReturnType<typeof userEvent.setup>;

/** The dialog holding the labelled field, hidden ones included. */
const dialogOf = (label: string) =>
  screen
    .queryAllByRole("textbox", { name: label, hidden: true })[0]
    ?.closest('[role="dialog"]') ?? null;
const field = (label: string) =>
  screen.getAllByRole("textbox", {
    name: label,
    hidden: true,
  })[0] as HTMLInputElement;
const promptNamed = (name: string) => screen.queryByRole("dialog", { name });

/** Asks with Escape from `label`'s field, answers Keep editing, and returns the
 *  prompt's text. */
async function promptText(user: User, label: string, title: string) {
  act(() => field(label).focus());
  await user.keyboard("{Escape}");
  const prompt = await screen.findByRole("dialog", { name: title });
  const text = prompt.textContent ?? "";
  await user.click(
    within(prompt).getByRole("button", { name: "Keep editing" }),
  );
  await waitFor(() => expect(promptNamed(title)).toBeNull());
  return text;
}
/** Escape from `label`'s field, then Discard draft, until the dialog closes. */
async function discardDraft(user: User, label: string) {
  act(() => field(label).focus());
  await user.keyboard("{Escape}");
  await user.click(
    within(
      await screen.findByRole("dialog", { name: "Discard this draft?" }),
    ).getByRole("button", { name: "Discard draft" }),
  );
  await waitFor(() => expect(dialogOf(label)).toBeNull());
}
const SAVING_BODY =
  "Your changes are already being saved and will be saved anyway.";

/** Each user close route, given the dialog's title field label. */
const ROUTES: {
  name: string;
  close: (user: User, label: string) => Promise<void>;
}[] = [
  {
    name: "Escape",
    close: async (user, label) => {
      act(() => field(label).focus());
      await user.keyboard("{Escape}");
    },
  },
  {
    name: "the corner X",
    close: (user, label) =>
      user.click(
        within(dialogOf(label) as HTMLElement).getByRole("button", {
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
    close: (user, label) =>
      user.click(
        within(dialogOf(label) as HTMLElement).getByRole("button", {
          name: "Cancel",
          hidden: true,
        }),
      ),
  },
];

function NewDraftHost({
  onCreate,
}: {
  onCreate: (title: string, body: string) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(true);
  // The panel's add-draft hold, which reads pending while its write runs.
  const [pending, setPending] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <NewDraftDialog
        projectTitle="Roadmap"
        noun="card"
        open={open}
        pending={pending}
        onOpenChange={setOpen}
        onCreate={async (title, body) => {
          setPending(true);
          try {
            // The panel closes the dialog on a landed write only.
            if (await onCreate(title, body)) setOpen(false);
          } finally {
            setPending(false);
          }
        }}
      />
    </>
  );
}

describe("New draft", () => {
  it.each(ROUTES)(
    "$name: unchanged closes, changed asks",
    async ({ close }) => {
      const user = userEvent.setup();
      const first = render(wrap(<NewDraftHost onCreate={vi.fn()} />));
      await close(user, "Title");
      await waitFor(() => expect(dialogOf("Title")).toBeNull());
      first.unmount();

      render(wrap(<NewDraftHost onCreate={vi.fn()} />));
      await user.type(field("Title"), "Spike idea");
      await close(user, "Title");
      const prompt = await screen.findByRole("dialog", {
        name: "Discard this draft?",
      });
      await user.click(
        within(prompt).getByRole("button", { name: "Keep editing" }),
      );
      await waitFor(() =>
        expect(promptNamed("Discard this draft?")).toBeNull(),
      );
      expect(field("Title").value).toBe("Spike idea");
      await close(user, "Title");
      await user.click(
        within(
          await screen.findByRole("dialog", { name: "Discard this draft?" }),
        ).getByRole("button", { name: "Discard draft" }),
      );
      await waitFor(() => expect(dialogOf("Title")).toBeNull());
    },
  );

  it("mod+Enter under the prompt never creates", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn(async () => true);
    render(wrap(<NewDraftHost onCreate={onCreate} />));
    await user.type(field("Title"), "Spike idea");
    act(() => field("Title").focus());
    await user.keyboard("{Escape}");
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    // The chord must reach the prompt, which it does only once focus is there.
    await waitFor(() =>
      expect(prompt).toContainElement(document.activeElement as HTMLElement),
    );
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(onCreate).not.toHaveBeenCalled();
  });

  // Control: collapse the editor while a prompt is up; the toggle's last
  // check fails.
  it("an expanded editor stays expanded through Keep editing", async () => {
    const user = userEvent.setup();
    render(wrap(<NewDraftHost onCreate={vi.fn()} />));
    const toggle = (name: RegExp) =>
      within(dialogOf("Title") as HTMLElement).getByRole("button", {
        name,
        hidden: true,
      });
    await user.type(field("Title"), "Spike idea");
    await user.click(toggle(/^Expand editor/));
    expect(toggle(/^Collapse editor/)).toBeInTheDocument();
    act(() => field("Title").focus());
    await user.keyboard("{Escape}");
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptNamed("Discard this draft?")).toBeNull());
    expect(toggle(/^Collapse editor/)).toBeInTheDocument();
    expect(field("Title").value).toBe("Spike idea");
  });

  it("a create landing under the prompt closes both; a failed one leaves both", async () => {
    const user = userEvent.setup();
    let settle: (ok: boolean) => void = () => undefined;
    const onCreate = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          settle = resolve;
        }),
    );
    render(wrap(<NewDraftHost onCreate={onCreate} />));
    await user.type(field("Title"), "Spike idea");
    await user.click(
      within(dialogOf("Title") as HTMLElement).getByRole("button", {
        name: /Add draft|Create/,
        hidden: true,
      }),
    );
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    act(() => field("Title").focus());
    await user.keyboard("{Escape}");
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    await act(async () => settle(false));
    expect(promptNamed("Discard this draft?")).not.toBeNull();
    expect(dialogOf("Title")).not.toBeNull();

    act(() => useConfirm.getState().answer(false));
    await waitFor(() => expect(promptNamed("Discard this draft?")).toBeNull());
    await user.click(
      within(dialogOf("Title") as HTMLElement).getByRole("button", {
        name: /Add draft|Create/,
        hidden: true,
      }),
    );
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    act(() => field("Title").focus());
    await user.keyboard("{Escape}");
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    await act(async () => settle(true));
    await waitFor(() => expect(dialogOf("Title")).toBeNull());
    expect(useConfirm.getState().request).toBeNull();
  });

  // Controls: drop `readOnly={submitting}` from the Title field, then from the
  // Notes MarkdownField; each first failure: that box holds the typed " more".
  it("holds the title and notes read-only while its create runs", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn(() => new Promise<boolean>(() => undefined));
    render(wrap(<NewDraftHost onCreate={onCreate} />));
    const notes = () =>
      within(dialogOf("Title") as HTMLElement).getByRole("textbox", {
        name: "Notes",
        hidden: true,
      });
    await user.type(field("Title"), "Spike idea");
    await user.type(notes(), "Body");
    await user.click(
      within(dialogOf("Title") as HTMLElement).getByRole("button", {
        name: /Add draft|Create/,
        hidden: true,
      }),
    );
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    await user.type(field("Title"), " more");
    expect(field("Title").value).toBe("Spike idea");
    await user.type(notes(), " more");
    expect(notes()).toHaveValue("Body");
  });

  // Control: drop the dialog's `sendingBody`; the second prompt keeps the plain line.
  it("says its own create still runs while it does, and the plain line before", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn(() => new Promise<boolean>(() => undefined));
    render(wrap(<NewDraftHost onCreate={onCreate} />));
    await user.type(field("Title"), "Spike idea");
    const idle = await promptText(user, "Title", "Discard this draft?");
    expect(idle).toContain("What you've entered here will be lost.");
    expect(idle).not.toContain("already being created");
    await user.click(
      within(dialogOf("Title") as HTMLElement).getByRole("button", {
        name: "Create draft",
        hidden: true,
      }),
    );
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    const sending = await promptText(user, "Title", "Discard this draft?");
    expect(sending).toContain(
      "It's already being created and will be created anyway. If that fails, this draft won't come back.",
    );
    expect(sending).not.toContain("What you've entered here will be lost.");
  });

  // Control: skip the dialog's seed reset; first failure: the title reads
  // "Spike idea".
  it("a Discard draft during its create stays discarded when the create fails", async () => {
    const user = userEvent.setup();
    let settle: (landed: boolean) => void = () => undefined;
    const onCreate = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          settle = resolve;
        }),
    );
    render(wrap(<NewDraftHost onCreate={onCreate} />));
    await user.type(field("Title"), "Spike idea");
    await user.type(field("Notes"), "Body");
    await user.click(
      within(dialogOf("Title") as HTMLElement).getByRole("button", {
        name: "Create draft",
        hidden: true,
      }),
    );
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    await discardDraft(user, "Title");
    await act(async () => settle(false));
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialogOf("Title")).not.toBeNull());
    expect(field("Title").value).toBe("");
    expect(field("Notes")).toHaveValue("");
  });

  // Control: Title and Notes back on `readOnly={pending}`; the title stays "".
  it("another draft write in flight leaves the text editable", async () => {
    const user = userEvent.setup();
    render(
      wrap(
        <NewDraftDialog
          projectTitle="Roadmap"
          noun="card"
          open
          pending
          onOpenChange={vi.fn()}
          onCreate={vi.fn(async () => undefined)}
        />,
      ),
    );
    await user.type(field("Title"), "Spike idea");
    expect(field("Title").value).toBe("Spike idea");
    await user.type(field("Notes"), "Body");
    expect(field("Notes")).toHaveValue("Body");
  });
});

function DraftEditHost({
  pending = false,
  onSave = vi.fn(async () => undefined),
}: {
  pending?: boolean;
  onSave?: () => Promise<void>;
}) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <BoardDraftEditDialog
        repoPath="C:/repo"
        lens="origin"
        open={open}
        pending={pending}
        seedTitle="Saved title"
        seedBody="Saved notes"
        seedAssigneeLogins={["octocat"]}
        noun="card"
        onOpenChange={setOpen}
        onSave={onSave}
      />
    </>
  );
}

describe("Edit draft", () => {
  it.each(ROUTES)(
    "$name: the untouched seed closes, an edit asks",
    async ({ close }) => {
      const user = userEvent.setup();
      render(wrap(<DraftEditHost />));
      await waitFor(() => expect(field("Title").value).toBe("Saved title"));
      await close(user, "Title");
      await waitFor(() => expect(dialogOf("Title")).toBeNull());

      await user.click(screen.getByRole("button", { name: "Reopen" }));
      await waitFor(() => expect(field("Title").value).toBe("Saved title"));
      await user.type(field("Notes"), " and more");
      await close(user, "Title");
      const prompt = await screen.findByRole("dialog", {
        name: "Discard your changes?",
      });
      expect(
        within(prompt).getByText(
          "The draft item keeps its saved title and description.",
        ),
      ).toBeInTheDocument();
      await user.click(
        within(prompt).getByRole("button", { name: "Discard changes" }),
      );
      await waitFor(() => expect(dialogOf("Title")).toBeNull());
      await user.click(screen.getByRole("button", { name: "Reopen" }));
      await waitFor(() => expect(field("Notes").value).toBe("Saved notes"));
    },
  );

  // Controls: Title, then Notes, back on `readOnly={pending}`; the first case's
  // matching check fails on the seed alone.
  it("another card write leaves the text editable; its own save holds it", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => new Promise<void>(() => undefined));
    const first = render(wrap(<DraftEditHost pending onSave={onSave} />));
    await waitFor(() => expect(field("Title").value).toBe("Saved title"));
    await user.type(field("Title"), "!");
    expect(field("Title").value).toBe("Saved title!");
    await user.type(field("Notes"), "!");
    expect(field("Notes").value).toBe("Saved notes!");
    first.unmount();

    render(wrap(<DraftEditHost onSave={onSave} />));
    await waitFor(() => expect(field("Title").value).toBe("Saved title"));
    await user.click(
      within(dialogOf("Title") as HTMLElement).getByRole("button", {
        name: "Save draft",
        hidden: true,
      }),
    );
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await user.type(field("Title"), " more");
    expect(field("Title").value).toBe("Saved title");
    await user.type(field("Notes"), " more");
    expect(field("Notes").value).toBe("Saved notes");
  });

  // Control: drop the dialog's `sendingBody`; the second prompt keeps the plain line.
  it("says its own save still runs while it does, and the plain line before", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => new Promise<void>(() => undefined));
    render(wrap(<DraftEditHost onSave={onSave} />));
    await waitFor(() => expect(field("Title").value).toBe("Saved title"));
    await user.type(field("Title"), "!");
    const keeps = "The draft item keeps its saved title and description.";
    const idle = await promptText(user, "Title", "Discard your changes?");
    expect(idle).toContain(keeps);
    expect(idle).not.toContain(SAVING_BODY);
    await user.click(
      within(dialogOf("Title") as HTMLElement).getByRole("button", {
        name: "Save draft",
        hidden: true,
      }),
    );
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const sending = await promptText(user, "Title", "Discard your changes?");
    expect(sending).toContain(SAVING_BODY);
    expect(sending).not.toContain(keeps);
  });
});

const STORED = {
  id: "SU_1",
  status: "ON_TRACK",
  body: "All good",
  startDate: "2026-01-05",
  targetDate: "2026-02-05",
} as unknown as ProjectStatusUpdate;

function StatusHost({
  initial,
  pending = false,
  onSave = vi.fn(async () => undefined),
}: {
  initial: StatusEditorState;
  pending?: boolean;
  onSave?: () => Promise<void>;
}) {
  const [editor, setEditor] = useState<StatusEditorState>(initial);
  return (
    <>
      <button type="button" onClick={() => setEditor(initial)}>
        Reopen
      </button>
      <ProjectStatusUpdateDialog
        editor={editor}
        pending={pending}
        paused={false}
        onOpenChange={(o) => {
          if (!o) setEditor(null);
        }}
        onSave={onSave}
      />
    </>
  );
}

describe("Status update", () => {
  it.each(ROUTES)("$name: a new note asks for the draft", async ({ close }) => {
    const user = userEvent.setup();
    render(wrap(<StatusHost initial={{ mode: "create" }} />));
    await close(user, "Note");
    await waitFor(() => expect(dialogOf("Note")).toBeNull());

    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialogOf("Note")).not.toBeNull());
    await user.type(field("Note"), "Slipping a week");
    await close(user, "Note");
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialogOf("Note")).toBeNull());
  });

  it("an edit of a stored update: the untouched note closes, a changed one asks", async () => {
    const user = userEvent.setup();
    render(wrap(<StatusHost initial={{ mode: "edit", update: STORED }} />));
    await waitFor(() => expect(field("Note").value).toBe("All good"));
    act(() => field("Note").focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialogOf("Note")).toBeNull());

    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(field("Note").value).toBe("All good"));
    await user.type(field("Note"), "!");
    act(() => field("Note").focus());
    await user.keyboard("{Escape}");
    const prompt = await screen.findByRole("dialog", {
      name: "Discard your changes?",
    });
    expect(
      within(prompt).getByText("The status update stays as it was."),
    ).toBeInTheDocument();
  });

  // Control: count the status pick in the dialog's isDirty; each close asks.
  it.each([
    ["a new update", { mode: "create" }, "Discard this draft?"],
    [
      "an edit of a stored update",
      { mode: "edit", update: STORED },
      "Discard your changes?",
    ],
  ] as const)(
    "%s: a status and a date picked with the note untouched close without asking",
    async (_, initial, promptName) => {
      const user = userEvent.setup();
      render(wrap(<StatusHost initial={initial} />));
      const status = () =>
        screen.getByRole("combobox", { name: "Status", hidden: true });
      await user.click(status());
      await user.click(await screen.findByRole("option", { name: "At risk" }));
      await waitFor(() => expect(status()).toHaveTextContent("At risk"));
      fireEvent.input(screen.getByLabelText("Start date"), {
        target: { value: "2026-03-02" },
      });
      act(() => field("Note").focus());
      await user.keyboard("{Escape}");
      await waitFor(() => expect(dialogOf("Note")).toBeNull());
      expect(promptNamed(promptName)).toBeNull();
    },
  );

  // Control: the Note back on `readOnly={pending || submitting}`; the first
  // case's check fails on the stored note alone.
  it("a closed-over write leaves the note editable; its own save holds it", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => new Promise<void>(() => undefined));
    const edit = { mode: "edit", update: STORED } as const;
    const first = render(
      wrap(<StatusHost initial={edit} pending onSave={onSave} />),
    );
    await waitFor(() => expect(field("Note").value).toBe("All good"));
    await user.type(field("Note"), "!");
    expect(field("Note").value).toBe("All good!");
    first.unmount();

    render(wrap(<StatusHost initial={edit} onSave={onSave} />));
    await waitFor(() => expect(field("Note").value).toBe("All good"));
    await user.click(
      within(dialogOf("Note") as HTMLElement).getByRole("button", {
        name: "Save update",
        hidden: true,
      }),
    );
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await user.type(field("Note"), " more");
    expect(field("Note").value).toBe("All good");
  });

  // Control: drop the dialog's `sendingBody`; the second prompt keeps the plain line.
  it("a post says it still runs while it does, and the plain line before", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => new Promise<void>(() => undefined));
    render(wrap(<StatusHost initial={{ mode: "create" }} onSave={onSave} />));
    await user.type(field("Note"), "Slipping a week");
    const lost = "What you've entered here will be lost.";
    const idle = await promptText(user, "Note", "Discard this draft?");
    expect(idle).toContain(lost);
    expect(idle).not.toContain("already being posted");
    const status = () =>
      screen.getByRole("combobox", { name: "Status", hidden: true });
    await user.click(status());
    await user.click(await screen.findByRole("option", { name: "Complete" }));
    await waitFor(() => expect(status()).toHaveTextContent("Complete"));
    await user.click(
      within(dialogOf("Note") as HTMLElement).getByRole("button", {
        name: "Post update",
        hidden: true,
      }),
    );
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const sending = await promptText(user, "Note", "Discard this draft?");
    expect(sending).toContain(
      "It's already being posted and will be posted anyway. If that fails, this draft won't come back.",
    );
    expect(sending).not.toContain(lost);
  });

  // The panel's save catches a failure and settles without closing, which a
  // plain settle models. Control: skip the dialog's seed reset; first failure:
  // the note reads "Slipping a week".
  it("a Discard draft during its post stays discarded when the post fails", async () => {
    const user = userEvent.setup();
    let finish: () => void = () => undefined;
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    render(wrap(<StatusHost initial={{ mode: "create" }} onSave={onSave} />));
    await user.type(field("Note"), "Slipping a week");
    const status = () =>
      screen.getByRole("combobox", { name: "Status", hidden: true });
    await user.click(status());
    await user.click(await screen.findByRole("option", { name: "Complete" }));
    await waitFor(() => expect(status()).toHaveTextContent("Complete"));
    await user.click(
      within(dialogOf("Note") as HTMLElement).getByRole("button", {
        name: "Post update",
        hidden: true,
      }),
    );
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await discardDraft(user, "Note");
    await act(async () => finish());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialogOf("Note")).not.toBeNull());
    expect(field("Note").value).toBe("");
  });

  // Control: drop the dialog's `sendingBody`; the prompt keeps the plain line.
  it("an edit says its own save still runs while it does", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => new Promise<void>(() => undefined));
    const edit = { mode: "edit", update: STORED } as const;
    render(wrap(<StatusHost initial={edit} onSave={onSave} />));
    await waitFor(() => expect(field("Note").value).toBe("All good"));
    await user.type(field("Note"), "!");
    await user.click(
      within(dialogOf("Note") as HTMLElement).getByRole("button", {
        name: "Save update",
        hidden: true,
      }),
    );
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const text = await promptText(user, "Note", "Discard your changes?");
    expect(text).toContain(SAVING_BODY);
    expect(text).not.toContain("The status update stays as it was.");
  });

  it("whitespace in the note closes without asking", async () => {
    const user = userEvent.setup();
    render(wrap(<StatusHost initial={{ mode: "create" }} />));
    await user.type(field("Note"), "   ");
    act(() => field("Note").focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialogOf("Note")).toBeNull());
    expect(promptNamed("Discard this draft?")).toBeNull();
  });
});
