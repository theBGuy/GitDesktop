// Merge dialog: a user close over an edited commit message asks before
// discarding it; while the merge runs, or while a kept failure shows, a close
// never asks (both hosts keep the rows for the same method's reopen).
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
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
import { MergePrDialog } from "@/features/pulls/MergePrDialog";
import {
  type MergeMessagePlan,
  useMergeMessageDraft,
} from "@/features/pulls/merge-message";
import { useConfirm } from "@/lib/stores/confirm";
import { unmockedCommands } from "./setup";

const TITLE = "Add retry backoff to the sync queue (#128)";
const BODY = "Cover the jitter window in tests";
const PROMPT = "Discard this draft?";

const oneRow: MergeMessagePlan = {
  state: "ready",
  defaults: {
    commits: [
      { kind: "squash", message: { title: TITLE, body: BODY }, exact: true },
    ],
    reason: null,
  },
};
const twoRows: MergeMessagePlan = {
  state: "ready",
  defaults: {
    commits: [
      { kind: "squash", message: { title: "S", body: "" }, exact: true },
      { kind: "merge", message: { title: "M", body: "" }, exact: true },
    ],
    reason: null,
  },
};

type User = ReturnType<typeof userEvent.setup>;

type HarnessProps = {
  plan: MergeMessagePlan;
  onClose: () => void;
  onConfirm: () => void;
  pending?: boolean;
  failure?: string;
};

const control = { setOpen: (_open: boolean) => undefined as void };

/** A host in the shape of both views: the draft and the delete box live here,
 *  and a close only flips `open`. */
function Harness(p: HarnessProps) {
  const [open, setOpen] = useState(true);
  const [deleteChecked, setDeleteChecked] = useState(false);
  control.setOpen = setOpen;
  const draft = useMergeMessageDraft(p.plan);
  return (
    <>
      <output data-testid="rows">{JSON.stringify(draft.rows)}</output>
      <MergePrDialog
        open={open}
        onClose={() => {
          p.onClose();
          setOpen(false);
        }}
        target={{
          kind: "remote",
          number: 42,
          host: "GitHub",
          prNoun: "pull request",
        }}
        headRefName="feat/sync"
        baseRefName="main"
        strategyLabel="Squash and merge"
        deleteBranch={{
          checked: deleteChecked,
          onChange: setDeleteChecked,
          headIsDefault: false,
          blocked: null,
        }}
        pending={p.pending ?? false}
        onConfirm={p.onConfirm}
        draft={draft}
        failure={p.failure}
      />
    </>
  );
}

function setup(props: { plan?: MergeMessagePlan } = {}) {
  const onClose = vi.fn();
  const onConfirm = vi.fn();
  const plan = props.plan ?? oneRow;
  const ui = (over: Partial<HarnessProps> = {}) => (
    <>
      <Harness plan={plan} onClose={onClose} onConfirm={onConfirm} {...over} />
      <ConfirmDialogHost />
    </>
  );
  const utils = render(ui());
  return {
    user: userEvent.setup(),
    onClose,
    onConfirm,
    rerender: (over: Partial<HarnessProps>) => utils.rerender(ui(over)),
  };
}

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null });
});

afterEach(() => useConfirm.getState().answer(false));

afterAll(() => expect(unmockedCommands).toEqual([]));

// The merge dialog sits behind the prompt, which hides it from the a11y tree.
const mergeDialog = () =>
  screen.queryByRole("dialog", {
    name: "Merge pull request #42?",
    hidden: true,
  });
const inDialog = () => within(mergeDialog() as HTMLElement);
const titleBox = (name = "Commit title") =>
  inDialog().getByRole("textbox", { name, hidden: true }) as HTMLInputElement;
const cancelButton = () =>
  inDialog().getByRole("button", { name: "Cancel", hidden: true });
// Base UI pairs the box with a hidden native input, which `hidden: true` finds too.
const deleteBox = () => {
  const box = mergeDialog()?.querySelector<HTMLElement>('[role="checkbox"]');
  if (box == null) throw new Error("no delete box");
  return box;
};
const promptDialog = () => screen.queryByRole("dialog", { name: PROMPT });
const rows = () => JSON.parse(screen.getByTestId("rows").textContent ?? "{}");

const pressEdit = (user: User, name = "Edit commit message") =>
  user.click(inDialog().getByRole("button", { name, hidden: true }));

/** Opens the one row and appends to its title. */
async function editTitle(user: User, extra = " v2") {
  await pressEdit(user);
  await user.type(titleBox(), extra);
}

// A key reaches the prompt only once it holds focus: before that it lands on
// the dialog behind, whose guard vetoes an Escape.
const promptTakesFocus = async () => {
  const prompt = await screen.findByRole("dialog", { name: PROMPT });
  await waitFor(() =>
    expect(prompt).toContainElement(document.activeElement as HTMLElement),
  );
  return prompt;
};

const ROUTES: {
  name: string;
  backdrop?: boolean;
  /** The element focus returns to after Keep editing, when it is checked. */
  returnTo?: () => HTMLElement;
  close: (user: User) => Promise<void>;
}[] = [
  {
    name: "Escape",
    returnTo: () => titleBox(),
    close: async (user) => {
      const field =
        inDialog().queryByRole("textbox", {
          name: "Commit title",
          hidden: true,
        }) ?? cancelButton();
      act(() => field.focus());
      await user.keyboard("{Escape}");
    },
  },
  {
    name: "the corner X",
    close: (user) =>
      user.click(
        inDialog().getByRole("button", { name: "Close", hidden: true }),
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
    returnTo: cancelButton,
    close: (user) => user.click(cancelButton()),
  },
];

describe("the four close routes (AC-M1, AC-M5)", () => {
  // Control: `isDirty: () => false`; first failure: findByRole(PROMPT).
  it.each(ROUTES)(
    "$name over an edited title asks; Keep editing keeps the dialog, the text and the delete box",
    async ({ close, backdrop, returnTo }) => {
      const { user, onClose } = setup();
      await user.click(deleteBox());
      expect(deleteBox()).toBeChecked();
      await editTitle(user);
      await close(user);
      const prompt = await screen.findByRole("dialog", { name: PROMPT });
      expect(
        within(prompt).getByRole("button", { name: "Discard draft" }),
      ).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();

      await promptTakesFocus();
      await user.click(
        within(prompt).getByRole("button", { name: "Keep editing" }),
      );
      await waitFor(() => expect(promptDialog()).toBeNull());
      expect(mergeDialog()).not.toBeNull();
      expect(titleBox()).toHaveValue(`${TITLE} v2`);
      expect(deleteBox()).toBeChecked();
      expect(onClose).not.toHaveBeenCalled();
      // AC-M5 focus. Control: move focus to the confirm before the guard asks
      // (around the Dialog's onOpenChange for Escape, in Cancel's press);
      // first failure: this assertion. jsdom blurs to <body> on a backdrop or X
      // click, so only the key and Cancel routes show focus coming back.
      if (returnTo !== undefined && !backdrop)
        await waitFor(() => expect(document.activeElement).toBe(returnTo()));
    },
  );

  it.each(ROUTES)(
    "$name with no open row closes without asking",
    async ({ close }) => {
      const { user, onClose } = setup();
      const ask = vi.spyOn(useConfirm.getState(), "ask");
      await user.click(deleteBox());
      await close(user);
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(ask).not.toHaveBeenCalled();
      ask.mockRestore();
    },
  );
});

describe("what counts as edited (AC-M1, AC-M7)", () => {
  it("an open, untouched row closes without asking", async () => {
    const { user, onClose } = setup();
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await pressEdit(user);
    await user.click(cancelButton());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(ask).not.toHaveBeenCalled();
    ask.mockRestore();
  });

  it("a title typed back to its default closes without asking", async () => {
    const { user, onClose } = setup();
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await pressEdit(user);
    await user.clear(titleBox());
    await user.type(titleBox(), `  ${TITLE} `);
    act(() => titleBox().focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(ask).not.toHaveBeenCalled();
    ask.mockRestore();
  });

  // The edit stays owned while a newer default catches up to it: only
  // `rowChanged` reads it as unchanged. Control: compare `titleOwned ||
  // bodyOwned` instead of `rowChanged`; first failure: the `onClose` wait.
  it("a title a newer default caught up to closes without asking", async () => {
    const { user, onClose, rerender } = setup();
    await editTitle(user);
    const caughtUp: MergeMessagePlan = {
      state: "ready",
      defaults: {
        commits: [
          {
            kind: "squash",
            message: { title: `${TITLE} v2`, body: BODY },
            exact: true,
          },
        ],
        reason: null,
      },
    };
    rerender({ plan: caughtUp });
    await waitFor(() =>
      expect(rows().squash.baseline.title).toBe(`${TITLE} v2`),
    );
    expect(rows().squash.titleOwned).toBe(true);
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    act(() => titleBox().focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(ask).not.toHaveBeenCalled();
    ask.mockRestore();
  });

  // Control: `isDirty` reads only `draft.rows.squash`; first failure:
  // findByRole(PROMPT).
  it("a two-row plan asks when only the merge row is edited", async () => {
    const { user, onClose } = setup({ plan: twoRows });
    await pressEdit(user, "Edit squash commit message");
    await pressEdit(user, "Edit merge commit message");
    await user.type(titleBox("Merge commit title"), "!");
    await user.click(cancelButton());
    await screen.findByRole("dialog", { name: PROMPT });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("keep-arms: no prompt (AC-M2, AC-M3)", () => {
  // Control: drop the `!pending` term; first failure: the `onClose` wait.
  it("while the merge is pending an edited close goes through at once", async () => {
    const { user, onClose, rerender } = setup();
    await editTitle(user);
    rerender({ pending: true });
    expect(titleBox()).toHaveAttribute("readonly");
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    act(() => titleBox().focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(ask).not.toHaveBeenCalled();
    // The dialog only closes: the rows stay with the host for the reopen.
    expect(rows().squash.title).toBe(`${TITLE} v2`);
    ask.mockRestore();
  });

  // Control: drop the `failure === undefined` term; first failure: the
  // `onClose` wait.
  it("while a kept failure shows an edited close goes through at once", async () => {
    const { user, onClose, rerender } = setup();
    await editTitle(user);
    rerender({ failure: "405 Method Not Allowed" });
    expect(inDialog().getByRole("alert")).toHaveTextContent(
      "Your edited message is still here.",
    );
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await user.click(cancelButton());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(ask).not.toHaveBeenCalled();
    ask.mockRestore();
  });
});

describe("the answer (AC-M4, AC-M6, AC-M7)", () => {
  // Control: `onOpenChange: (next) => { if (!next) { onClose(); onClose(); } }`;
  // first failure: `toHaveBeenCalledTimes(1)`.
  it("Discard calls onClose once and leaves the rows to the host", async () => {
    const { user, onClose } = setup();
    await editTitle(user);
    await user.click(cancelButton());
    const prompt = await promptTakesFocus();
    await user.click(
      within(prompt).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    await waitFor(() => expect(mergeDialog()).toBeNull());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(rows().squash.title).toBe(`${TITLE} v2`);
  });

  // Control: pass `open: true` to the guard; first failure:
  // `expect(promptDialog()).toBeNull()`.
  it("a parent-side close under the prompt withdraws it and calls no onClose", async () => {
    const { user, onClose } = setup();
    await editTitle(user);
    await user.click(cancelButton());
    await promptTakesFocus();
    act(() => control.setOpen(false));
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(useConfirm.getState().request).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  // In-test positive control: the same chord on the title merges.
  it("Ctrl+Enter under the prompt merges nothing", async () => {
    const { user, onConfirm } = setup();
    await editTitle(user);
    act(() => titleBox().focus());
    await user.keyboard("{Escape}");
    const prompt = await promptTakesFocus();
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(onConfirm).not.toHaveBeenCalled();
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    act(() => titleBox().focus());
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
