// PR task rows (Bitbucket): a user close of an add or edit row holding typed
// text asks before discarding it, the row holds from the press of its own send
// to the settle, and focus after a close lands on the control that opened it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { PrTasksSection } from "@/features/pulls/PrTasksSection";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  forgeBbPrTaskCreate,
  forgeBbPrTaskDelete,
  forgeBbPrTaskEdit,
  forgeBbPrTaskSetState,
  forgeBbPrTasks,
} from "@/lib/git/api";
import type { PrTask } from "@/lib/git/types";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import { useConfirm } from "@/lib/stores/confirm";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeBbPrTasks: vi.fn(),
  forgeBbPrTaskCreate: vi.fn(),
  forgeBbPrTaskEdit: vi.fn(),
  forgeBbPrTaskSetState: vi.fn(),
  forgeBbPrTaskDelete: vi.fn(),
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

function task(id: string, text: string): PrTask {
  return {
    id,
    state: "UNRESOLVED",
    text,
    creator: "",
    createdOn: "2026-01-01T00:00:00Z",
    resolvedBy: null,
    commentId: null,
    url: "",
  };
}

const A = task("a", "First task");
const B = task("b", "Second task");

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const control = {
  setNumber: (_n: number) => undefined as void,
  setVisible: (_v: boolean) => undefined as void,
  setEditable: (_e: boolean) => undefined as void,
};

// Inside a real repo tab panel, whose hide and show replay effect setups.
function Host() {
  const [number, setNumber] = useState(7);
  const [visible, setVisible] = useState(true);
  const [editable, setEditable] = useState(true);
  control.setNumber = setNumber;
  control.setVisible = setVisible;
  control.setEditable = setEditable;
  return (
    <TabPanel active={visible}>
      <PrTasksSection repoPath={REPO} number={number} editable={editable} />
    </TabPanel>
  );
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <Host />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
}

const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  vi.mocked(forgeBbPrTasks).mockReset();
  vi.mocked(forgeBbPrTasks).mockResolvedValue([A, B]);
  vi.mocked(forgeBbPrTaskCreate).mockReset();
  vi.mocked(forgeBbPrTaskEdit).mockReset();
  vi.mocked(forgeBbPrTaskSetState).mockReset();
  vi.mocked(forgeBbPrTaskDelete).mockReset();
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

const draftPrompt = () =>
  screen.queryByRole("dialog", { name: "Discard this draft?" });
const changesPrompt = () =>
  screen.queryByRole("dialog", { name: "Discard your changes?" });
const addInput = () => screen.queryByPlaceholderText("Add a task…");
const editInput = () => screen.queryByPlaceholderText("Task text…");
const addButton = () => screen.getByRole("button", { name: "Add a task" });
const row = (t: PrTask) =>
  screen.getByRole("checkbox", { name: new RegExp(t.text) });
const cancelButton = () => screen.getByRole("button", { name: "Cancel" });

/** A key reaches the prompt only once it holds focus. */
async function promptTakesFocus(name: string) {
  const prompt = await screen.findByRole("dialog", { name });
  await waitFor(() =>
    expect(prompt).toContainElement(document.activeElement as HTMLElement),
  );
  return prompt;
}

async function answer(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  label: "Keep editing" | RegExp,
) {
  await promptTakesFocus(name);
  await user.click(screen.getByRole("button", { name: label }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name })).toBeNull(),
  );
}

async function openAddRow(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Add a task" }));
  return addInput() as HTMLInputElement;
}

async function openEdit(user: ReturnType<typeof userEvent.setup>, t: PrTask) {
  await user.click(
    await screen.findByRole("button", { name: `Task actions for “${t.text}”` }),
  );
  await user.click(await screen.findByRole("menuitem", { name: /^Edit…/ }));
}

describe("add row", () => {
  // Control: the add guard's `isDirty: () => false`; red: promptTakesFocus's
  // findByRole.
  it("asks on a dirty Escape or Cancel, closes clean or whitespace-only text", async () => {
    const user = userEvent.setup();
    mount();
    const input = await openAddRow(user);
    await user.type(input, "Follow up");
    await user.keyboard("{Escape}");
    await promptTakesFocus("Discard this draft?");
    expect(addInput()).not.toBeNull();
    await answer(user, "Discard this draft?", "Keep editing");
    expect(addInput()).toHaveValue("Follow up");

    await user.click(cancelButton());
    expect(
      await screen.findByRole("dialog", { name: "Discard this draft?" }),
    ).toBeInTheDocument();
    await answer(user, "Discard this draft?", "Keep editing");

    await user.clear(addInput() as HTMLInputElement);
    await user.type(addInput() as HTMLInputElement, "   ");
    await user.click(cancelButton());
    expect(addInput()).toBeNull();
    expect(draftPrompt()).toBeNull();
  });

  // No control run.
  it("Discard closes the row and the next open starts empty", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(await openAddRow(user), "Gone soon");
    await user.click(cancelButton());
    await answer(user, "Discard this draft?", /Discard draft/);
    await waitFor(() => expect(addInput()).toBeNull());
    expect(await openAddRow(user)).toHaveValue("");
  });

  // Pin: cannot go red in jsdom (observer pending lands in the same act); the
  // control that drops the add slot stays green.
  it("holds from the press of a create to its settle", async () => {
    const user = userEvent.setup();
    const create = deferred<undefined>();
    vi.mocked(forgeBbPrTaskCreate).mockReturnValue(
      create.promise as unknown as ReturnType<typeof forgeBbPrTaskCreate>,
    );
    mount();
    const input = await openAddRow(user);
    await user.type(input, "New one");
    // Synchronous press: nothing after it has run yet.
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(input).toHaveAttribute("readonly");
    expect(cancelButton()).toHaveAttribute("aria-disabled", "true");
    expect(cancelButton()).toHaveAccessibleDescription(ACT_PENDING_REASON);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(draftPrompt()).toBeNull();
    expect(addInput()).not.toBeNull();
    await act(async () => create.resolve(undefined));
    await waitFor(() => expect(addInput()).not.toHaveAttribute("readonly"));
    // The add row stays open after its create, cleared for the next entry.
    expect(addInput()).toHaveValue("");
  });

  // Control: drop `e.repeat ||` from the Escape return; red: `draftPrompt()` null.
  it("a held Escape neither asks nor closes", async () => {
    const user = userEvent.setup();
    mount();
    const input = await openAddRow(user);
    await user.type(input, "Held");
    fireEvent.keyDown(input, { key: "Escape", repeat: true });
    expect(draftPrompt()).toBeNull();
    await user.clear(input);
    fireEvent.keyDown(input, { key: "Escape", repeat: true });
    expect(addInput()).not.toBeNull();
  });

  // Control: drop Add task's swap ref; red: the first focus-on-Add-task assertion.
  it("focus lands on Add task after a clean Cancel and after Discard", async () => {
    const user = userEvent.setup();
    mount();
    await openAddRow(user);
    await user.click(cancelButton());
    await waitFor(() => expect(document.activeElement).toBe(addButton()));

    await user.type(await openAddRow(user), "Draft");
    await user.keyboard("{Escape}");
    await answer(user, "Discard this draft?", /Discard draft/);
    await waitFor(() => expect(document.activeElement).toBe(addButton()));
  });

  // The field is the landing: the next task is typed there, and a successful
  // add clears the text, which disables Add. Controls: drop the press's focus
  // move to the field; red: the focus-on-field assertion. `reason={null}` on Add;
  // red: its aria-disabled.
  it("a mouse press on Add holds it with its reason and leaves focus in the field", async () => {
    const user = userEvent.setup();
    const create = deferred<undefined>();
    vi.mocked(forgeBbPrTaskCreate).mockReturnValue(
      create.promise as unknown as ReturnType<typeof forgeBbPrTaskCreate>,
    );
    mount();
    await user.type(await openAddRow(user), "Next one");
    const add = screen.getByRole("button", { name: "Add" });
    await user.click(add);
    expect(add).toHaveAttribute("aria-disabled", "true");
    expect(add).toHaveAccessibleDescription(ACT_PENDING_REASON);
    await act(async () => create.resolve(undefined));
    await waitFor(() => expect(addInput()).toHaveValue(""));
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(addInput());
  });
});

describe("edit row", () => {
  // Control: mark the edit baseline as ""; red: `changesPrompt()` null after the
  // whitespace-only Cancel.
  it("asks with the task sentence on a dirty Cancel; unchanged or whitespace-only text closes", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " more");
    await user.click(cancelButton());
    const prompt = await promptTakesFocus("Discard your changes?");
    expect(prompt).toHaveTextContent("The task keeps its current text.");
    await answer(user, "Discard your changes?", "Keep editing");
    expect(editInput()).toHaveValue("First task more");

    await user.clear(editInput() as HTMLInputElement);
    await user.type(editInput() as HTMLInputElement, "  First task  ");
    await user.click(cancelButton());
    expect(changesPrompt()).toBeNull();
    expect(editInput()).toBeNull();

    await openEdit(user, A);
    await user.click(cancelButton());
    expect(changesPrompt()).toBeNull();
    expect(editInput()).toBeNull();
  });

  // Control: drop the Edit follow-up (`startEdit(fresh)`); red: the field's
  // "Second task" value. Blur before the ask is a pin: Base UI's prompt returns
  // focus to the menu trigger without the hook.
  it("Edit on another row over a dirty edit asks; Keep editing changes nothing, Discard opens the other row", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " changed");
    await openEdit(user, B);
    await promptTakesFocus("Discard your changes?");
    await answer(user, "Discard your changes?", "Keep editing");
    // Focus goes back to the menu trigger it was asked from.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: `Task actions for “${B.text}”` }),
      ),
    );
    expect(editInput()).toHaveValue("First task changed");
    expect(row(B)).toBeInTheDocument();

    await openEdit(user, B);
    await answer(user, "Discard your changes?", /Discard changes/);
    await waitFor(() => expect(editInput()).toHaveValue("Second task"));
    expect(document.activeElement).toBe(editInput());
    expect(row(A)).toBeInTheDocument();
  });

  // No control run.
  it("Edit on another row over a clean edit opens it with no prompt", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user, A);
    await openEdit(user, B);
    await waitFor(() => expect(editInput()).toHaveValue("Second task"));
    expect(changesPrompt()).toBeNull();
  });

  // Controls: drop the Input's `readOnly`; red: the readonly assertion. Drop
  // `pending` from the Escape return; red: `changesPrompt()` null. Drop the Edit
  // item's `disabled`; red: its aria-disabled. The edit slot is a pin: cannot go
  // red in jsdom (observer pending lands in the same act).
  it("holds from the press of a save to its settle, other rows' Edit included", async () => {
    const user = userEvent.setup();
    const save = deferred<undefined>();
    vi.mocked(forgeBbPrTaskEdit).mockReturnValue(
      save.promise as unknown as ReturnType<typeof forgeBbPrTaskEdit>,
    );
    mount();
    await openEdit(user, A);
    const input = editInput() as HTMLInputElement;
    await user.type(input, " saved");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(input).toHaveAttribute("readonly");
    expect(cancelButton()).toHaveAttribute("aria-disabled", "true");
    expect(cancelButton()).toHaveAccessibleDescription(ACT_PENDING_REASON);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(changesPrompt()).toBeNull();
    expect(editInput()).not.toBeNull();
    await user.click(
      screen.getByRole("button", { name: `Task actions for “${B.text}”` }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Edit… (saving…)" }),
    ).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    await act(async () => save.resolve(undefined));
    // The save's own settle closes the row, with no prompt.
    await waitFor(() => expect(editInput()).toBeNull());
    expect(changesPrompt()).toBeNull();
  });

  // Controls: drop the row's swap ref; red: the first focus-on-row assertion.
  // Drop the row's held-Enter return; red: `not.toHaveBeenCalled()`.
  it("focus lands on the task's row after a clean Cancel and after Discard; a held Enter there toggles nothing", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user, A);
    await user.click(cancelButton());
    await waitFor(() => expect(document.activeElement).toBe(row(A)));

    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " x");
    await user.keyboard("{Escape}");
    await answer(user, "Discard your changes?", /Discard changes/);
    await waitFor(() => expect(document.activeElement).toBe(row(A)));

    vi.mocked(forgeBbPrTaskSetState).mockResolvedValue(
      undefined as unknown as Awaited<ReturnType<typeof forgeBbPrTaskSetState>>,
    );
    fireEvent.keyDown(row(A), { key: "Enter", repeat: true });
    // The write starts a task later, so let it run before asserting none did.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(forgeBbPrTaskSetState).not.toHaveBeenCalled();
    // A fresh Enter still toggles, so the check above can see a call.
    fireEvent.keyDown(row(A), { key: "Enter" });
    await waitFor(() => expect(forgeBbPrTaskSetState).toHaveBeenCalledTimes(1));
  });

  // Control: blur before the ask; red: focus back on the field.
  it("Keep editing returns focus to the field Escape was pressed in", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " y");
    await user.keyboard("{Escape}");
    await answer(user, "Discard your changes?", "Keep editing");
    await waitFor(() => expect(document.activeElement).toBe(editInput()));
  });

  // Controls: no flag on failure, or startEdit keeping the flag; red: a
  // toHaveTextContent assertion.
  it("after a failed save the prompt says only that the changes are lost; a new edit says the task keeps its text", async () => {
    const user = userEvent.setup();
    vi.mocked(forgeBbPrTaskEdit).mockRejectedValue(new Error("boom"));
    mount();
    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " failed");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(editInput()).not.toHaveAttribute("readonly"));
    await user.click(cancelButton());
    const prompt = await promptTakesFocus("Discard your changes?");
    expect(prompt).toHaveTextContent("What you've changed here will be lost.");
    expect(prompt).not.toHaveTextContent("The task keeps its current text.");
    await answer(user, "Discard your changes?", /Discard changes/);
    await waitFor(() => expect(editInput()).toBeNull());

    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " again");
    await user.click(cancelButton());
    expect(await promptTakesFocus("Discard your changes?")).toHaveTextContent(
      "The task keeps its current text.",
    );
  });

  // No control run.
  it("app closes never ask: a PR change and an unmount", async () => {
    const user = userEvent.setup();
    const view = mount();
    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " switch");
    act(() => control.setNumber(8));
    await waitFor(() => expect(editInput()).toBeNull());
    expect(changesPrompt()).toBeNull();

    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " leave");
    view.unmount();
    expect(useConfirm.getState().request).toBeNull();
  });
});

/** Lets a write started a task later (or a deferred close) run. */
const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** Hides the section's tab panel, then shows it again with the same props. */
function hideAndShow() {
  act(() => control.setVisible(false));
  act(() => control.setVisible(true));
}

/**
 * Waits for PR 8's list to render, then lets effects run: the section draws
 * nothing while it loads, and the mock lists the same task ids for both PRs.
 */
async function newPrListShows() {
  await waitFor(() => expect(forgeBbPrTasks).toHaveBeenCalledWith(REPO, 8));
  // B: an edit row left open on A would draw A as its field, not a checkbox.
  await screen.findByRole("checkbox", { name: new RegExp(B.text) });
  await flush();
}

describe("a tab panel re-show (AC-A1)", () => {
  // Control: the reset effect without its `resetFor` check; red: the add
  // field's value after the re-show. Control: the reset effect without
  // `setAdding(false)`; red: the add field's absence on PR 8's list.
  it("keeps an open add row and its text; a PR change still resets it", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(await openAddRow(user), "Keep me");
    hideAndShow();
    await flush();
    expect(addInput()).toHaveValue("Keep me");
    expect(draftPrompt()).toBeNull();

    act(() => control.setNumber(8));
    await newPrListShows();
    expect(addInput()).toBeNull();
    expect(draftPrompt()).toBeNull();
    expect(await openAddRow(user)).toHaveValue("");
  });

  // Control: as above; red: the edit field's value after the re-show. Control:
  // the reset effect without `setEditingId(null)`; red: the edit field's
  // absence on PR 8's list.
  it("keeps an open edit row and its text; a PR change still resets it", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " kept");
    hideAndShow();
    await flush();
    expect(editInput()).toHaveValue("First task kept");

    act(() => control.setNumber(8));
    await newPrListShows();
    expect(editInput()).toBeNull();
    expect(changesPrompt()).toBeNull();
  });

  // Control: as above; red: the add row's waitFor (the re-show closed it).
  // Controls: `submitEdit` calling closeEdit() before its await, `submitAdd`
  // clearing addText before its await; red: the hidden row's field before the
  // settle. The hidden panel keeps its DOM, so its field is still queryable.
  it("a save or a create that settles while hidden lands as it would on screen", async () => {
    const user = userEvent.setup();
    const save = deferred<undefined>();
    vi.mocked(forgeBbPrTaskEdit).mockReturnValue(
      save.promise as unknown as ReturnType<typeof forgeBbPrTaskEdit>,
    );
    mount();
    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " saved");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    act(() => control.setVisible(false));
    await waitFor(() => expect(forgeBbPrTaskEdit).toHaveBeenCalledTimes(1));
    expect(vi.mocked(forgeBbPrTaskEdit).mock.calls[0]).toContain(
      "First task saved",
    );
    expect(editInput()).toHaveValue("First task saved");
    await act(async () => save.resolve(undefined));
    act(() => control.setVisible(true));
    await waitFor(() => expect(editInput()).toBeNull());
    expect(changesPrompt()).toBeNull();

    const create = deferred<undefined>();
    vi.mocked(forgeBbPrTaskCreate).mockReturnValue(
      create.promise as unknown as ReturnType<typeof forgeBbPrTaskCreate>,
    );
    await user.type(await openAddRow(user), "Hidden add");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    act(() => control.setVisible(false));
    await waitFor(() => expect(forgeBbPrTaskCreate).toHaveBeenCalledTimes(1));
    expect(vi.mocked(forgeBbPrTaskCreate).mock.calls[0]).toContain(
      "Hidden add",
    );
    expect(addInput()).toHaveValue("Hidden add");
    await act(async () => create.resolve(undefined));
    act(() => control.setVisible(true));
    await waitFor(() => expect(addInput()).not.toHaveAttribute("readonly"));
    expect(addInput()).toHaveValue("");
  });
});

describe("Enter in the field (AC-A3)", () => {
  // Control: drop `!e.repeat &&` from the field's Enter; red: the call count
  // after the repeat.
  it("a held Enter's repeats never send, after a failed send included; a fresh Enter sends", async () => {
    const user = userEvent.setup();
    vi.mocked(forgeBbPrTaskCreate).mockRejectedValueOnce(new Error("boom"));
    mount();
    const input = await openAddRow(user);
    await user.type(input, "Retry me");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(forgeBbPrTaskCreate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));

    fireEvent.keyDown(input, { key: "Enter", repeat: true });
    await flush();
    expect(forgeBbPrTaskCreate).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(forgeBbPrTaskCreate).toHaveBeenCalledTimes(2));
  });
});

describe("Edit… over a dirty edit when the pull request closes (AC-A4)", () => {
  // Control: drop the `!editable` close in the render-time adjustment; red: the
  // prompt's absence. The Discard continuation's `editableRef` re-check is now a
  // backstop pin: the close withdraws the prompt before it can answer.
  it("withdraws the prompt and opens no editor", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " dirty");
    await openEdit(user, B);
    await promptTakesFocus("Discard your changes?");
    act(() => control.setEditable(false));
    await waitFor(() => expect(changesPrompt()).toBeNull());
    await flush();
    expect(editInput()).toBeNull();
    expect(row(A)).toHaveAttribute("aria-disabled", "true");
    expect(row(B)).toHaveAttribute("aria-disabled", "true");
  });
});

describe("a pull request that stops being open (F1)", () => {
  // Control: drop the `!editable` close in the render-time adjustment; red: the
  // add field's absence.
  it("closes an open add row with its text, asks nothing, sends nothing, and stays closed if editable again", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(await openAddRow(user), "Too late");
    act(() => control.setEditable(false));
    expect(addInput()).toBeNull();
    expect(draftPrompt()).toBeNull();
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
    await flush();
    expect(forgeBbPrTaskCreate).not.toHaveBeenCalled();

    act(() => control.setEditable(true));
    await flush();
    expect(addInput()).toBeNull();
    expect(await openAddRow(user)).toHaveValue("");
  });

  // Control: as above; red: the edit field's absence.
  it("closes an open edit row with its text, asks nothing, and stays closed if editable again", async () => {
    const user = userEvent.setup();
    mount();
    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " too late");
    act(() => control.setEditable(false));
    expect(editInput()).toBeNull();
    expect(changesPrompt()).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(row(A)).toHaveAttribute("aria-disabled", "true");
    await flush();
    expect(forgeBbPrTaskEdit).not.toHaveBeenCalled();

    act(() => control.setEditable(true));
    await flush();
    expect(editInput()).toBeNull();
    await openEdit(user, A);
    expect(editInput()).toHaveValue("First task");
  });

  // Control: as above; red: the add field's absence after the show.
  it("a hidden tab's open row is closed on its show", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(await openAddRow(user), "Hidden draft");
    act(() => control.setVisible(false));
    act(() => control.setEditable(false));
    act(() => control.setVisible(true));
    expect(addInput()).toBeNull();
    await flush();
    expect(addInput()).toBeNull();
    expect(draftPrompt()).toBeNull();
  });

  // Control: as above; red: the edit field's absence after the flip. The
  // settle half is a pin: it neither throws nor reopens the row either way.
  it("a save in flight when it closes settles without reopening the row", async () => {
    const user = userEvent.setup();
    const save = deferred<undefined>();
    vi.mocked(forgeBbPrTaskEdit).mockReturnValue(
      save.promise as unknown as ReturnType<typeof forgeBbPrTaskEdit>,
    );
    mount();
    await openEdit(user, A);
    await user.type(editInput() as HTMLInputElement, " sent");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    act(() => control.setEditable(false));
    expect(editInput()).toBeNull();
    await act(async () => save.reject(new Error("closed")));
    await flush();
    expect(editInput()).toBeNull();
    expect(changesPrompt()).toBeNull();
    expect(forgeBbPrTaskEdit).toHaveBeenCalledTimes(1);
  });

  const deletePrompt = () =>
    screen.queryByRole("dialog", { name: "Delete task?" });
  async function openDelete(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      await screen.findByRole("button", {
        name: `Task actions for “${A.text}”`,
      }),
    );
    await user.click(await screen.findByRole("menuitem", { name: /^Delete…/ }));
    await screen.findByRole("dialog", { name: "Delete task?" });
  }

  // Control: drop `setDeletingId(null)` from the render-time adjustment; red:
  // the confirm's absence after the flip.
  it("closes the delete confirm, sends nothing, and keeps it closed if editable again", async () => {
    const user = userEvent.setup();
    mount();
    await openDelete(user);
    act(() => control.setEditable(false));
    await waitFor(() => expect(deletePrompt()).toBeNull());
    await flush();
    expect(forgeBbPrTaskDelete).not.toHaveBeenCalled();

    act(() => control.setEditable(true));
    await flush();
    expect(deletePrompt()).toBeNull();
    expect(forgeBbPrTaskDelete).not.toHaveBeenCalled();
  });

  // Control: as above; red: the confirm's absence after the show.
  it("a hidden tab's open delete confirm is closed on its show", async () => {
    const user = userEvent.setup();
    mount();
    await openDelete(user);
    act(() => control.setVisible(false));
    act(() => control.setEditable(false));
    act(() => control.setVisible(true));
    await flush();
    await waitFor(() => expect(deletePrompt()).toBeNull());
    expect(forgeBbPrTaskDelete).not.toHaveBeenCalled();
  });
});
