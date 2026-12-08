import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useLayoutEffect, useState } from "react";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { MarkdownEditor } from "@/components/markdown-editor";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useExpandableEditor } from "@/components/use-expandable-editor";
import {
  EditTitleBodyDialog,
  useEditTitleBody,
} from "@/features/conversations/EditTitleBodyDialog";
import { CreateLocalIssueDialog } from "@/features/issues/CreateLocalIssueDialog";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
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
vi.mock("@/features/issues/useGenerateIssueDraft", () => ({
  useGenerateIssueDraft: () => ({
    generate: vi.fn(async () => undefined),
    cancel: vi.fn(),
    generating: false,
  }),
}));

const REPO = "C:/repo";
const LONG_FORM_CAP = "max-h-[60vh]";
const EXPANDED_WIDTH = "sm:max-w-[min(90vw,1100px)]";

// The modifier flags of user-event's own Control chord, so the platform
// modifier is never spelled here.
const mod: KeyboardEventInit = {};
beforeAll(async () => {
  let chord: KeyboardEvent | undefined;
  const record = (e: KeyboardEvent) => {
    if (e.key === "k") chord = e;
  };
  window.addEventListener("keydown", record);
  await userEvent.setup().keyboard("{Control>}k{/Control}");
  window.removeEventListener("keydown", record);
  if (chord === undefined) throw new Error("no chord recorded");
  for (const flag of Object.getOwnPropertyNames(KeyboardEvent.prototype))
    if (flag.endsWith("Key"))
      Object.assign(mod, { [flag]: chord[flag as keyof KeyboardEvent] });
});

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  useUiStore.setState({ repoPath: REPO });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

/** The default `toggle-editor-expand` chord, mod+shift+e. */
const chord = (target: Element, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(target, {
    key: "E",
    code: "KeyE",
    ...mod,
    shiftKey: true,
    ...init,
  });

const toggle = () => screen.getByRole("button", { name: /editor$/ });
const desc = () => screen.getByRole("textbox", { name: "Description" });
const titleBox = () => screen.getByRole("textbox", { name: "Title" });

function expectExpanded(expanded: boolean) {
  expect(toggle()).toHaveAccessibleName(
    expanded ? "Collapse editor" : "Expand editor",
  );
  expect(toggle()).not.toHaveAttribute("aria-pressed");
  expect(toggle().title).toMatch(
    expanded ? /^Collapse editor \(.+\)$/ : /^Expand editor \(.+\)$/,
  );
  const dialog = screen.getByRole("dialog");
  // No size transition in either state.
  expect(dialog).toHaveClass("transition-none");
  const root = desc().parentElement;
  const field = root?.parentElement;
  if (expanded) {
    expect(dialog).toHaveClass("h-[90vh]", "max-h-[90vh]", EXPANDED_WIDTH);
    expect(dialog).not.toHaveClass("sm:max-w-2xl", "max-h-[85vh]");
    // A 0px basis keeps the draft's length out of the field's minimum, so a
    // long draft scrolls inside the box.
    expect(desc()).toHaveClass("flex-[1_1_0px]", "min-h-24", "font-mono");
    expect(desc()).not.toHaveClass("flex-1", "h-0");
    expect(desc()).not.toHaveClass(LONG_FORM_CAP);
    // The root and field keep `min-height: auto`: no fixed or zero floor.
    expect(root).toHaveClass("flex-1");
    expect(field).toHaveClass("flex-1");
  } else {
    expect(dialog).toHaveClass("sm:max-w-2xl", "max-h-[85vh]");
    expect(dialog).not.toHaveClass("h-[90vh]", EXPANDED_WIDTH);
    expect(desc()).toHaveClass(LONG_FORM_CAP, "resize-y");
    expect(desc()).not.toHaveClass("flex-[1_1_0px]");
  }
  for (const el of [root, field])
    expect(el?.className).not.toMatch(/(^|\s)min-h-/);
}

/** Records the caret rescue's calls on `box`, still running the real ones
 *  (jsdom has no scrollIntoView). */
function recordCaretCalls(box: HTMLTextAreaElement): string[] {
  const calls: string[] = [];
  const blur = box.blur.bind(box);
  const focus = box.focus.bind(box);
  vi.spyOn(box, "blur").mockImplementation(() => {
    calls.push("blur");
    blur();
  });
  vi.spyOn(box, "focus").mockImplementation((options) => {
    calls.push("focus");
    focus(options);
  });
  box.scrollIntoView = vi.fn(() => {
    calls.push("scrollIntoView");
  });
  return calls;
}

/** Resolves after the frames already requested have run. */
const nextFrame = () =>
  act(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );

function EditHost({
  expose,
  onSave,
  belowBody,
}: {
  expose: (edit: ReturnType<typeof useEditTitleBody>) => void;
  onSave: () => Promise<void>;
  belowBody?: ReactNode;
}) {
  const edit = useEditTitleBody({ onSave, successToast: "Issue updated" });
  expose(edit);
  return (
    <EditTitleBodyDialog
      form={edit.form}
      open={edit.open}
      onOpenChange={edit.setOpen}
      title="Edit issue"
      description="Updates the issue."
      belowBody={belowBody}
    />
  );
}

function mountEdit(belowBody?: ReactNode) {
  let edit: ReturnType<typeof useEditTitleBody> | undefined;
  const onSave = vi.fn(() => Promise.resolve());
  render(
    <QueryClientProvider client={new QueryClient()}>
      <EditHost
        onSave={onSave}
        belowBody={belowBody}
        expose={(e) => {
          edit = e;
        }}
      />
    </QueryClientProvider>,
  );
  const open = () =>
    act(() => edit?.openEdit({ title: "Seven", body: "Before the edit" }));
  const close = () => act(() => edit?.setOpen(false));
  open();
  return { open, close, onSave };
}

describe("the edit dialog's expand toggle", () => {
  it("the button grows the dialog and fills it with the editor, then collapses", async () => {
    mountEdit();
    expectExpanded(false);
    await userEvent.click(toggle());
    expectExpanded(true);
    await userEvent.click(toggle());
    expectExpanded(false);
  });

  it("the chord toggles from the title field and the description", () => {
    mountEdit();
    chord(titleBox());
    expectExpanded(true);
    chord(desc());
    expectExpanded(false);
  });

  it("a held chord's auto-repeat never toggles again", () => {
    mountEdit();
    chord(desc());
    expectExpanded(true);
    expect(chord(desc(), { repeat: true })).toBe(false);
    expectExpanded(true);
  });

  it("an input-method keydown never toggles", () => {
    mountEdit();
    chord(desc(), { isComposing: true });
    expectExpanded(false);
  });

  it("a chord from a nested modal is that modal's, never a toggle", () => {
    mountEdit(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Nested</DialogTitle>
          <input aria-label="Nested field" />
        </DialogContent>
      </Dialog>,
    );
    // The nested modal hides the outer one from the accessibility tree.
    const outer = (name: string) =>
      screen.getByRole("textbox", { name, hidden: true });
    const expandedRoot = () =>
      outer("Description").classList.contains("flex-[1_1_0px]");
    chord(screen.getByRole("textbox", { name: "Nested field" }));
    expect(expandedRoot()).toBe(false);
    // Positive control: the same chord from the dialog's own field toggles.
    chord(outer("Title"));
    expect(expandedRoot()).toBe(true);
  });

  it("a press keeps the description focused with its selection", async () => {
    mountEdit();
    const box = desc() as HTMLTextAreaElement;
    await userEvent.click(box);
    box.setSelectionRange(2, 6);
    expect(box).toHaveFocus();
    await userEvent.click(toggle());
    expectExpanded(true);
    expect(box).toHaveFocus();
    expect([box.selectionStart, box.selectionEnd]).toEqual([2, 6]);
  });

  it("Escape still closes the dialog while expanded", async () => {
    mountEdit();
    chord(desc());
    expectExpanded(true);
    fireEvent.keyDown(desc(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a toggle from the description re-focuses it, then scrolls it into view", async () => {
    mountEdit();
    const box = desc() as HTMLTextAreaElement;
    await userEvent.click(box);
    box.setSelectionRange(2, 6);
    const calls = recordCaretCalls(box);
    chord(box);
    expectExpanded(true);
    // Nothing runs before the new size has laid out.
    expect(calls).toEqual([]);
    await nextFrame();
    expect(calls).toEqual(["blur", "focus", "scrollIntoView"]);
    expect(box).toHaveFocus();
    expect([box.selectionStart, box.selectionEnd]).toEqual([2, 6]);
    calls.length = 0;
    await userEvent.click(toggle());
    expectExpanded(false);
    await nextFrame();
    expect(calls).toEqual(["blur", "focus", "scrollIntoView"]);
    expect(box).toHaveFocus();
  });

  it("a toggle from another field leaves focus and the description alone", async () => {
    mountEdit();
    const calls = recordCaretCalls(desc() as HTMLTextAreaElement);
    await userEvent.click(titleBox());
    chord(titleBox());
    expectExpanded(true);
    await nextFrame();
    expect(calls).toEqual([]);
    expect(titleBox()).toHaveFocus();
  });

  it("mod+enter still saves through the composed handler while expanded", async () => {
    const { onSave } = mountEdit();
    chord(desc());
    expectExpanded(true);
    fireEvent.keyDown(desc(), { key: "Enter", code: "Enter", ...mod });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });

  it("every open starts collapsed", async () => {
    const { open, close } = mountEdit();
    await userEvent.click(toggle());
    expectExpanded(true);
    close();
    open();
    expectExpanded(false);
  });
});

describe("composeKeyDown", () => {
  it("hands every other key to the dialog's handler untouched", () => {
    const seen: [key: string, prevented: boolean, stopped: boolean][] = [];
    function Host() {
      const x = useExpandableEditor(true);
      return (
        <div
          data-testid="content"
          onKeyDown={x.composeKeyDown((e) =>
            seen.push([e.key, e.defaultPrevented, e.isPropagationStopped()]),
          )}
        />
      );
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Host />
      </QueryClientProvider>,
    );
    const content = screen.getByTestId("content");
    // fireEvent answers false when a handler prevented the default.
    expect(fireEvent.keyDown(content, { key: "Escape" })).toBe(true);
    expect(fireEvent.keyDown(content, { key: "Enter", ...mod })).toBe(true);
    expect(seen).toEqual([
      ["Escape", false, false],
      ["Enter", false, false],
    ]);
  });
});

describe("the reopen reset", () => {
  it("a reopen's first commit is already collapsed", () => {
    const commits: [open: boolean, expanded: boolean][] = [];
    function Probe({ open }: { open: boolean }) {
      const x = useExpandableEditor(open);
      useLayoutEffect(() => {
        commits.push([open, x.expanded]);
      });
      return (
        <button type="button" onClick={x.editor.toggle}>
          toggle
        </button>
      );
    }
    const client = new QueryClient();
    const ui = (open: boolean) => (
      <QueryClientProvider client={client}>
        <Probe open={open} />
      </QueryClientProvider>
    );
    const view = render(ui(true));
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    expect(commits.at(-1)).toEqual([true, true]);
    view.rerender(ui(false));
    commits.length = 0;
    view.rerender(ui(true));
    expect(commits[0]).toEqual([true, false]);
  });
});

describe("a create dialog's expand toggle", () => {
  function Host() {
    const [open, setOpen] = useState(true);
    return (
      <CreateLocalIssueDialog
        repoPath={REPO}
        open={open}
        onOpenChange={setOpen}
      />
    );
  }

  it("toggles by button and chord, the textarea taking the spare height", async () => {
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Host />
      </QueryClientProvider>,
    );
    expectExpanded(false);
    await userEvent.click(toggle());
    expectExpanded(true);
    chord(titleBox());
    expectExpanded(false);
  });
});

describe("a filling long-form editor", () => {
  function Editor() {
    const [value, setValue] = useState("");
    return (
      <MarkdownEditor
        aria-label="Body"
        value={value}
        onChange={setValue}
        longForm
        fill
      />
    );
  }

  it("drops the window cap and the drag handle, keeping its floor and font", () => {
    render(<Editor />);
    const box = screen.getByRole("textbox", { name: "Body" });
    expect(box).toHaveClass("min-h-24", "flex-1", "font-mono");
    expect(box).not.toHaveClass(LONG_FORM_CAP, "resize-y");
  });

  it("keeps the content height outside the expand path", async () => {
    render(<Editor />);
    const box = screen.getByRole("textbox", { name: "Body" });
    expect(box.parentElement).toHaveClass("flex", "flex-1", "flex-col");
    expect(box).not.toHaveClass("flex-[1_1_0px]");
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));
    const pane = screen.getByText("Nothing to preview").parentElement;
    expect(pane).toHaveClass("flex-1");
    expect(pane).not.toHaveClass("flex-[1_1_0px]");
  });

  it("cancels a pending caret rescue when the editor unmounts", () => {
    function Host({ expanded }: { expanded: boolean }) {
      const [value, setValue] = useState("Draft");
      return (
        <MarkdownEditor
          aria-label="Body"
          value={value}
          onChange={setValue}
          longForm
          fill={expanded}
          expand={{ expanded, toggle: () => undefined, hint: "" }}
        />
      );
    }
    const view = render(<Host expanded={false} />);
    screen.getByRole("textbox", { name: "Body" }).focus();
    const request = vi.spyOn(window, "requestAnimationFrame");
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    try {
      view.rerender(<Host expanded />);
      expect(request).toHaveBeenCalledTimes(1);
      const frame = request.mock.results[0]?.value;
      view.unmount();
      expect(cancel).toHaveBeenCalledWith(frame);
    } finally {
      request.mockRestore();
      cancel.mockRestore();
    }
  });

  it("an expanded Preview takes the spare height at its floor too", async () => {
    function Expanded() {
      const [value, setValue] = useState("");
      return (
        <MarkdownEditor
          aria-label="Body"
          value={value}
          onChange={setValue}
          longForm
          fill
          expand={{ expanded: true, toggle: () => undefined, hint: "" }}
        />
      );
    }
    render(<Expanded />);
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));
    const pane = screen.getByText("Nothing to preview").parentElement;
    expect(pane).toHaveClass("flex-[1_1_0px]", "min-h-24");
    expect(pane).not.toHaveClass("flex-1", "h-0");
  });
});
