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
    await screen.findByRole("dialog", { name: "Discard this draft?" });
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

  // Controls: drop `readOnly={pending}` from the Title field, then from the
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
});

function DraftEditHost() {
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
        pending={false}
        seedTitle="Saved title"
        seedBody="Saved notes"
        seedAssigneeLogins={["octocat"]}
        noun="card"
        onOpenChange={setOpen}
        onSave={vi.fn(async () => undefined)}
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
});

const STORED = {
  id: "SU_1",
  status: "ON_TRACK",
  body: "All good",
  startDate: "2026-01-05",
  targetDate: "2026-02-05",
} as unknown as ProjectStatusUpdate;

function StatusHost({ initial }: { initial: StatusEditorState }) {
  const [editor, setEditor] = useState<StatusEditorState>(initial);
  return (
    <>
      <button type="button" onClick={() => setEditor(initial)}>
        Reopen
      </button>
      <ProjectStatusUpdateDialog
        editor={editor}
        pending={false}
        paused={false}
        onOpenChange={(o) => {
          if (!o) setEditor(null);
        }}
        onSave={vi.fn(async () => undefined)}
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
