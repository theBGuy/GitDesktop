// New / Edit slash command: a user close of changed text asks before
// discarding it, Save never asks, and no Escape reaches Settings' own
// window listener un-prevented.
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
import { CommandsSection } from "@/features/settings/CommandsSection";
import { settingsFormOpts } from "@/features/settings/settings-form";
import { useAppForm } from "@/lib/form";
import type { CustomCommand } from "@/lib/settings/api";
import { useConfirm } from "@/lib/stores/confirm";
import { unmockedCommands } from "./setup";

afterAll(() => expect(unmockedCommands).toEqual([]));

const STORED: CustomCommand = {
  id: "c1",
  name: "ship",
  description: "Prep the branch",
  prompt: "Open a PR",
};

const harness = {
  commands: (): CustomCommand[] => [],
  stored: STORED,
};

function Harness() {
  const form = useAppForm({
    ...settingsFormOpts,
    defaultValues: {
      ...settingsFormOpts.defaultValues,
      customCommands: [harness.stored],
    },
  });
  harness.commands = () => form.state.values.customCommands ?? [];
  return <CommandsSection form={form} />;
}

// Stands in for SettingsScreen's Escape listener, with its predicate.
const settingsEscape = vi.fn();
function onWindowKeyDown(e: KeyboardEvent) {
  if (e.key === "Escape" && !e.defaultPrevented) settingsEscape();
}

// A spy on `ask` rides every later state object, so each test starts from the
// real one.
const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  harness.stored = STORED;
  settingsEscape.mockClear();
  window.addEventListener("keydown", onWindowKeyDown);
});

afterEach(() => {
  window.removeEventListener("keydown", onWindowKeyDown);
});

function mount() {
  render(
    <>
      <Harness />
      <ConfirmDialogHost />
    </>,
  );
}

type User = ReturnType<typeof userEvent.setup>;

const NEW_TITLE = "New slash command";
const EDIT_TITLE = "Edit command";

const dialog = () =>
  screen.queryByRole("dialog", {
    name: new RegExp(`^(${NEW_TITLE}|${EDIT_TITLE})$`),
    hidden: true,
  });
const field = (name: "Name" | "Description" | "Prompt") =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name,
    hidden: true,
  }) as HTMLInputElement | HTMLTextAreaElement;
const promptDialog = () =>
  screen.queryByRole("dialog", {
    name: /^Discard (this draft|your changes)\?$/,
  });

async function openNew(user: User) {
  await user.click(screen.getByRole("button", { name: /Add command/ }));
  await waitFor(() => expect(dialog()).not.toBeNull());
}

async function openEdit(user: User) {
  await user.click(screen.getByRole("button", { name: "Edit /ship" }));
  await waitFor(() => expect(dialog()).not.toBeNull());
}

const pressEscape = async (user: User) => {
  if (!(dialog() as HTMLElement).contains(document.activeElement))
    act(() => field("Name").focus());
  await user.keyboard("{Escape}");
};

const ROUTES: {
  name: string;
  backdrop?: boolean;
  close: (user: User) => Promise<void>;
}[] = [
  { name: "Escape", close: pressEscape },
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
    name: "a backdrop press",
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

// A key reaches the prompt only once it holds focus: before that it lands on
// the dialog behind, whose guard vetoes an Escape.
const promptTakesFocus = async () => {
  const prompt = await screen.findByRole("dialog", {
    name: /^Discard (this draft|your changes)\?$/,
  });
  await waitFor(() =>
    expect(prompt).toContainElement(document.activeElement as HTMLElement),
  );
  return prompt;
};

describe("the close routes (A1, A3)", () => {
  // Control: make `isDirty` return true; first failure: the dialog is still
  // open.
  it.each(ROUTES)(
    "$name closes an untouched new command without asking",
    async ({ close }) => {
      const user = userEvent.setup();
      mount();
      await openNew(user);
      const ask = vi.spyOn(useConfirm.getState(), "ask");
      await close(user);
      await waitFor(() => expect(dialog()).toBeNull());
      expect(ask).not.toHaveBeenCalled();
    },
  );

  // Controls: Escape, X and backdrop: set the Dialog's `onOpenChange` back to
  // the raw `(o) => { if (!o) onClose(); }`; first failure: no prompt is
  // found. Cancel: set its `onClick` back to `onClose`; same first failure.
  it.each(ROUTES)(
    "$name over a typed name asks; Keep editing keeps it, Discard draft closes",
    async ({ close }) => {
      const user = userEvent.setup();
      mount();
      await openNew(user);
      await user.type(field("Name"), "deploy");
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
      expect(field("Name").value).toBe("deploy");

      await close(user);
      await user.click(
        within(
          await screen.findByRole("dialog", { name: "Discard this draft?" }),
        ).getByRole("button", { name: "Discard draft" }),
      );
      await waitFor(() => expect(dialog()).toBeNull());
      expect(harness.commands()).toEqual([STORED]);
    },
  );
});

describe("what counts as changed (A2)", () => {
  // Control: compare untrimmed values in `isDirty`; first failure: a prompt
  // is shown, so the dialog is still open.
  it("whitespace-only typing closes without asking", async () => {
    const user = userEvent.setup();
    mount();
    await openNew(user);
    await user.type(field("Name"), "   ");
    await user.type(field("Description"), "  ");
    await user.type(field("Prompt"), " ");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });

  // Control: drop the field from DRAFT_FIELDS; first failure: no prompt is
  // found for that field's row.
  it.each(["Name", "Description", "Prompt"] as const)(
    "typing in %s alone asks",
    async (label) => {
      const user = userEvent.setup();
      mount();
      await openNew(user);
      await user.type(field(label), "x");
      await pressEscape(user);
      await screen.findByRole("dialog", { name: "Discard this draft?" });
      expect(dialog()).not.toBeNull();
    },
  );

  // Control: compare with EMPTY_COMMAND instead of the mount's seed; first
  // failure: the untouched edit asks, so the dialog is still open.
  it("an untouched edit closes; one changed field asks with the edit prompt", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user);
    expect(field("Prompt").value).toBe("Open a PR");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();

    await openEdit(user);
    await user.type(field("Description"), " now");
    await pressEscape(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard your changes?",
    });
    expect(
      within(prompt).getByText("The command stays as it was."),
    ).toBeInTheDocument();
    expect(
      within(prompt).getByRole("button", { name: "Discard changes" }),
    ).toBeInTheDocument();
  });
});

describe("a stored command with a missing or non-string field (B1)", () => {
  const CASES: { name: string; stored: CustomCommand }[] = [
    {
      name: "no description",
      stored: { id: "c1", name: "ship", prompt: "Open a PR" } as CustomCommand,
    },
    {
      name: "a non-string description",
      stored: {
        ...STORED,
        description: 42 as unknown as string,
      },
    },
  ];

  // Control: seed from the stored command as loaded (`initial ?? …`), so
  // `isDirty` trims it: Cancel throws a TypeError and the dialog stays open.
  it.each(CASES)(
    "with $name, an untouched Cancel closes and an edited one asks",
    async ({ stored }) => {
      harness.stored = stored;
      const user = userEvent.setup();
      mount();
      await openEdit(user);
      expect(field("Description").value).toBe("");
      const ask = vi.spyOn(useConfirm.getState(), "ask");
      const cancel = () =>
        user.click(
          within(dialog() as HTMLElement).getByRole("button", {
            name: "Cancel",
            hidden: true,
          }),
        );
      await cancel();
      await waitFor(() => expect(dialog()).toBeNull());
      expect(ask).not.toHaveBeenCalled();

      await openEdit(user);
      await user.type(field("Prompt"), " now");
      await cancel();
      await screen.findByRole("dialog", { name: "Discard your changes?" });
      expect(dialog()).not.toBeNull();
    },
  );

  // Control: seed from the stored command as loaded (`initial ?? …`); the
  // saved command lacks the empty description.
  it("Save writes a string for the missing field", async () => {
    harness.stored = CASES[0].stored;
    const user = userEvent.setup();
    mount();
    await openEdit(user);
    await user.type(field("Prompt"), " now");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Save command",
        hidden: true,
      }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    expect(harness.commands()).toEqual([
      { id: "c1", name: "ship", description: "", prompt: "Open a PR now" },
    ]);
  });
});

describe("Save (A4)", () => {
  // Control: make Save's button call `guard.requestClose` before `save`;
  // first failure: `ask` was called.
  it("closes a changed command without asking and stages it", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user);
    await user.type(field("Description"), " now");
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Save command",
        hidden: true,
      }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    expect(ask).not.toHaveBeenCalled();
    expect(harness.commands()).toEqual([
      { ...STORED, description: "Prep the branch now" },
    ]);
  });
});

describe("a confirmed Discard (A5)", () => {
  // Control: have Discard save first (call `save()` in the guard's
  // `onOpenChange` option); first failure: `customCommands` holds the
  // changed prompt.
  it("keeps the stored command, and its next open shows the stored values", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user);
    await user.clear(field("Prompt"));
    await user.type(field("Prompt"), "Something else");
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard your changes?" }),
      ).getByRole("button", { name: "Discard changes" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    expect(harness.commands()).toEqual([STORED]);

    await openEdit(user);
    expect(field("Name").value).toBe("ship");
    expect(field("Description").value).toBe("Prep the branch");
    expect(field("Prompt").value).toBe("Open a PR");
  });

  // Control: set the Dialog's `onOpenChange` back to the raw close; first
  // failure: no prompt is found. The empty reopen rests on the keyed mount.
  it("leaves the next Add command empty", async () => {
    const user = userEvent.setup();
    mount();
    await openNew(user);
    await user.type(field("Name"), "draft");
    await pressEscape(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await openNew(user);
    expect(field("Name").value).toBe("");
    expect(field("Description").value).toBe("");
    expect(field("Prompt").value).toBe("");
  });
});

describe("Keep editing (A6)", () => {
  // Control: set the Dialog's `onOpenChange` back to the raw close; first
  // failure: no prompt is found. The refocus itself is the hook's
  // (`restoreFocus`'s `el.focus()`); without it focus stays where the
  // prompt's close returned it, so the activeElement assertion fails.
  it("returns focus to the field that had it when the guard asked", async () => {
    const user = userEvent.setup();
    mount();
    await openNew(user);
    await user.type(field("Prompt"), "Review it");
    expect(document.activeElement).toBe(field("Prompt"));
    await user.keyboard("{Escape}");
    const prompt = await promptTakesFocus();
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(field("Prompt")));
    expect(field("Prompt").value).toBe("Review it");
  });
});

describe("Settings' Escape listener (A7)", () => {
  // Control: set the Dialog's `onOpenChange` back to the raw close; first
  // failure: no prompt is found. The veto's preventDefault is the hook's
  // (`details.event.preventDefault()`); without it `settingsEscape` is called.
  it("never sees a vetoed Escape", async () => {
    const user = userEvent.setup();
    mount();
    await openNew(user);
    await user.type(field("Name"), "deploy");
    await user.keyboard("{Escape}");
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    expect(dialog()).not.toBeNull();
    expect(settingsEscape).not.toHaveBeenCalled();
  });

  // Control: make `isDirty` return true; first failure: the dialog is still
  // open. The clean close's preventDefault is Base UI's own dismissal.
  it("never sees an Escape that closes a clean dialog", async () => {
    const user = userEvent.setup();
    mount();
    await openNew(user);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(settingsEscape).not.toHaveBeenCalled();
  });

  // Control: set the Dialog's `onOpenChange` back to the raw close; first
  // failure: no prompt is found.
  it("never sees an Escape pressed in the prompt, which closes only the prompt", async () => {
    const user = userEvent.setup();
    mount();
    await openNew(user);
    await user.type(field("Name"), "deploy");
    await user.keyboard("{Escape}");
    await promptTakesFocus();
    settingsEscape.mockClear();
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(dialog()).not.toBeNull();
    expect(field("Name").value).toBe("deploy");
    expect(ask).not.toHaveBeenCalled();
    expect(settingsEscape).not.toHaveBeenCalled();
  });
});
