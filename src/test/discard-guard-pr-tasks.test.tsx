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
import {
  forgeBbPrTaskCreate,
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

const control = { setNumber: (_n: number) => undefined as void };

function Host() {
  const [number, setNumber] = useState(7);
  control.setNumber = setNumber;
  return <PrTasksSection repoPath={REPO} number={number} editable />;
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
