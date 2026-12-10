import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  caretLineVisible,
  LONG_FORM_MAX_H,
  scrollTopShowingCaret,
} from "@/components/long-form-size";
import { MarkdownEditor } from "@/components/markdown-editor";
import type { EditorExpand } from "@/components/use-expandable-editor";
import {
  EditTitleBodyDialog,
  useEditTitleBody,
} from "@/features/conversations/EditTitleBodyDialog";
import type { DraftAttachmentsHandle } from "@/lib/attachments/use-draft-attachments";
import { useAppForm } from "@/lib/form";
import { getCaretCoordinates } from "@/lib/textarea-caret";
import { unmockedCommands } from "./setup";

// jsdom lays nothing out, so the caret's place is the test's to give.
vi.mock("@/lib/textarea-caret", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/textarea-caret")>()),
  getCaretCoordinates: vi.fn(() => ({ top: 0, left: 0, height: 0 })),
}));

afterEach(() => vi.mocked(getCaretCoordinates).mockReset());
afterAll(() => expect(unmockedCommands).toEqual([]));

const LONG_FORM_CAP = LONG_FORM_MAX_H;
// CommentComposer's own sizing, the shape every composer passes.
const COMPOSER_CLASS = "max-h-32 min-h-12 resize-y";

function Editor({
  initial = "",
  ...props
}: {
  initial?: string;
  longForm?: boolean;
  fit?: boolean;
  textareaClassName?: string;
  attachments?: DraftAttachmentsHandle;
}) {
  const [value, setValue] = useState(initial);
  return (
    <MarkdownEditor
      aria-label="Body"
      value={value}
      onChange={setValue}
      {...props}
    />
  );
}

const textarea = () => screen.getByRole("textbox", { name: "Body" });

/** A draft holding one staged image and a status line, built as a plain
 *  handle: the chips and status line render from these fields alone. */
function stagedHandle(): DraftAttachmentsHandle {
  const h: DraftAttachmentsHandle = {
    draftKey: "issue-create|C:/repo#origin",
    owner: {},
    images: [
      {
        name: "image-1.png",
        mime: "image/png",
        size: 10,
        width: 1,
        height: 1,
        url: "blob:test-1",
      },
    ],
    gateReason: null,
    holdReason: null,
    status: { tone: "info", text: "Images upload when you submit" },
    notice: null,
    posting: 0,
    stage: vi.fn(async () => null),
    startAttach: vi.fn(() => () => true),
    appendReference: vi.fn(),
    noteBlocked: vi.fn(),
    noteEdited: vi.fn(),
    heldNoteStale: false,
    retireHeldNote: vi.fn(),
    attaching: false,
    noteSubmitHeld: vi.fn(),
    withHold: (reason) => ({ ...h, holdReason: reason ?? h.holdReason }),
  };
  return h;
}
const STAGED_DRAFT = "![image](image-1.png)";
/** The status line: the element holding the status text that isn't the
 *  sr-only live region. */
const statusLine = () =>
  screen
    .getAllByText("Images upload when you submit")
    .map((el) => el.closest("p"))
    .find((p) => p !== null);
/** Switches to Preview and returns its pane (empty draft: no Markdown render). */
async function previewPane() {
  await userEvent.click(screen.getByRole("button", { name: "Preview" }));
  const pane = screen.getByText("Nothing to preview").parentElement;
  if (!pane) throw new Error("no preview pane");
  return pane;
}

describe("long-form description editors size to the window", () => {
  it("a long-form editor grows and resizes to the window-relative cap", async () => {
    render(<Editor longForm />);
    expect(textarea()).toHaveClass(
      LONG_FORM_CAP,
      "min-h-24",
      "resize-y",
      "font-mono",
    );
    expect(textarea()).not.toHaveClass("max-h-72");
    const pane = await previewPane();
    expect(pane).toHaveClass(LONG_FORM_CAP, "min-h-24");
    expect(pane).not.toHaveClass("max-h-72");
  });

  it("a caller's own class rides beside the long-form sizing", () => {
    render(<Editor longForm textareaClassName="ph-no-capture" />);
    expect(textarea()).toHaveClass("ph-no-capture", LONG_FORM_CAP, "resize-y");
  });

  it("a composer keeps its own cap and Preview's fixed one", async () => {
    render(<Editor textareaClassName={COMPOSER_CLASS} />);
    expect(textarea()).toHaveClass("max-h-32", "min-h-12", "resize-y");
    expect(textarea()).not.toHaveClass(LONG_FORM_CAP);
    expect(textarea()).not.toHaveClass("font-mono");
    // A composer keeps its own box: only a fitting editor flattens.
    const root = textarea().parentElement;
    expect(root).toHaveClass("space-y-1.5");
    expect(root).not.toHaveClass("contents");
    expect(textarea()).not.toHaveClass("shrink");
    const pane = await previewPane();
    expect(pane).toHaveClass("max-h-72", "min-h-24");
    expect(pane).not.toHaveClass(LONG_FORM_CAP);
  });

  it("a fitting editor flattens into its column, only the input shrinking", async () => {
    render(<Editor longForm fit />);
    const root = textarea().parentElement;
    expect(root?.className).toBe("contents");
    const [tabs, toolbar] = [...(root?.children ?? [])];
    expect(tabs).toContainElement(
      screen.getByRole("button", { name: "Preview" }),
    );
    expect(toolbar).toContainElement(
      screen.getByRole("button", { name: /^Bold/ }),
    );
    for (const row of [tabs, toolbar])
      expect(row).toHaveClass("mb-1.5", "shrink-0");
    expect(textarea()).toHaveClass(
      LONG_FORM_CAP,
      "min-h-24",
      "resize-y",
      "shrink",
    );
    const pane = await previewPane();
    expect(pane).toHaveClass("shrink", LONG_FORM_CAP, "min-h-24");
    expect(screen.getByRole("button", { name: "Preview" }).parentElement).toBe(
      tabs,
    );
  });

  it("a fitting editor's chips and status line space themselves and never shrink", () => {
    render(
      <Editor
        longForm
        fit
        initial={STAGED_DRAFT}
        attachments={stagedHandle()}
      />,
    );
    const chips = screen.getByRole("list", { name: "Attached images" });
    expect(chips).toHaveClass("flex", "flex-wrap", "mt-1.5", "shrink-0");
    expect(statusLine()).toHaveClass("flex", "text-xs", "mt-1.5", "shrink-0");
  });

  it("a flowing editor's chips and status line keep their own classes", () => {
    render(
      <Editor longForm initial={STAGED_DRAFT} attachments={stagedHandle()} />,
    );
    const chips = screen.getByRole("list", { name: "Attached images" });
    expect(chips.className).toBe("flex flex-wrap gap-1.5");
    expect(statusLine()?.className).toBe("flex items-start gap-1.5 text-xs");
  });
});

/** A bound long-form MarkdownField labelled "Description". */
function FieldHost({ expand }: { expand?: EditorExpand }) {
  const form = useAppForm({ defaultValues: { body: "" } });
  return (
    <form.AppField name="body">
      {(field) => (
        <field.MarkdownField label="Description" longForm expand={expand} />
      )}
    </form.AppField>
  );
}

describe("a MarkdownField's label", () => {
  const expand = (expanded: boolean): EditorExpand => ({
    expanded,
    toggle: () => undefined,
    hint: "",
  });
  const label = () => screen.getByText("Description");

  it("never shrinks while the field fits", () => {
    render(<FieldHost expand={expand(false)} />);
    expect(label()).toHaveClass("shrink-0");
    expect(label().parentElement).toHaveClass("contents");
  });

  it("keeps its own classes while the field flows or fills", () => {
    const view = render(<FieldHost />);
    expect(label()).not.toHaveClass("shrink-0");
    expect(label().parentElement?.className).toBe("space-y-2");
    view.rerender(<FieldHost expand={expand(true)} />);
    expect(label()).not.toHaveClass("shrink-0");
    expect(label().parentElement).not.toHaveClass("contents");
  });
});

describe("a fitting editor keeps the caret line in view as it shrinks", () => {
  it("scrolls the least that shows the caret line", () => {
    // A 50px view scrolled to 100: lines above, below and inside it.
    expect(scrollTopShowingCaret(100, 50, 80, 20)).toBe(80);
    expect(scrollTopShowingCaret(100, 50, 140, 20)).toBe(110);
    expect(scrollTopShowingCaret(100, 50, 120, 20)).toBe(100);
    expect(scrollTopShowingCaret(100, 50, 130, 20)).toBe(100);
    expect(scrollTopShowingCaret(100, 50, 100, 20)).toBe(100);
  });

  it("counts a caret line visible only when it lies wholly in the view", () => {
    expect(caretLineVisible(100, 50, 100, 20)).toBe(true);
    expect(caretLineVisible(100, 50, 130, 20)).toBe(true);
    expect(caretLineVisible(100, 50, 90, 20)).toBe(false);
    expect(caretLineVisible(100, 50, 140, 20)).toBe(false);
  });

  /** Observers built during the test, with the elements each observes. */
  const observers: {
    callback: ResizeObserverCallback;
    targets: Element[];
    disconnected: boolean;
  }[] = [];
  let height = 300;
  afterEach(() => {
    observers.length = 0;
    height = 300;
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLTextAreaElement.prototype, "clientHeight");
  });

  /** Renders the editor with a controlled box height and a recorded
   *  `scrollTop`, returning the writes and the textarea's observer. */
  function setup(fit: boolean, caretTop = 400, initial = "") {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        entry: (typeof observers)[number];
        constructor(callback: ResizeObserverCallback) {
          this.entry = { callback, targets: [], disconnected: false };
          observers.push(this.entry);
        }
        observe(target: Element) {
          this.entry.targets.push(target);
        }
        unobserve = () => undefined;
        disconnect() {
          this.entry.disconnected = true;
        }
      },
    );
    Object.defineProperty(HTMLTextAreaElement.prototype, "clientHeight", {
      configurable: true,
      get: () => height,
    });
    vi.mocked(getCaretCoordinates).mockReturnValue({
      top: caretTop,
      left: 0,
      height: 20,
    });
    const view = render(<Editor longForm fit={fit} initial={initial} />);
    const box = textarea() as HTMLTextAreaElement;
    let scroll = 200;
    const writes: number[] = [];
    Object.defineProperty(box, "scrollTop", {
      configurable: true,
      get: () => scroll,
      set: (v: number) => {
        writes.push(v);
        scroll = v;
      },
    });
    const observed = () =>
      observers.filter((o) => o.targets.includes(box) && !o.disconnected);
    const resize = (to: number) => {
      height = to;
      for (const o of observed()) o.callback([], {} as ResizeObserver);
    };
    return { view, box, writes, observed, resize };
  }

  it("scrolls a focused box whose height drops to its caret line", () => {
    const { box, writes, resize } = setup(true);
    box.focus();
    resize(100);
    // The line spans 400-420; a 100px view shows it from 320.
    expect(writes).toEqual([320]);
  });

  it("leaves a caret line the user scrolled away from out of view", () => {
    // Scrolled to 200 in a 300px view: a line above it, then one below it.
    for (const caretTop of [100, 600]) {
      const { view, box, writes, resize } = setup(true, caretTop);
      box.focus();
      resize(100);
      expect(writes).toEqual([]);
      view.unmount();
    }
  });

  it("measures the caret at the selection's moving end", () => {
    const { box, resize } = setup(true, 400, "abcdef");
    box.focus();
    box.setSelectionRange(1, 4, "backward");
    resize(200);
    expect(vi.mocked(getCaretCoordinates)).toHaveBeenLastCalledWith(box, 1);
    box.setSelectionRange(1, 4, "forward");
    resize(100);
    expect(vi.mocked(getCaretCoordinates)).toHaveBeenLastCalledWith(box, 4);
  });

  it("leaves an unfocused box's scroll alone", () => {
    const { writes, resize } = setup(true);
    resize(100);
    expect(writes).toEqual([]);
  });

  it("leaves the scroll alone when the box grows or hides", () => {
    const { box, writes, resize } = setup(true);
    box.focus();
    resize(400);
    resize(0);
    expect(writes).toEqual([]);
  });

  it("observes nothing without fit, and stops when fit ends", () => {
    const flow = setup(false);
    expect(flow.observed()).toEqual([]);
    flow.view.unmount();
    const fitting = setup(true);
    expect(fitting.observed()).toHaveLength(1);
    fitting.view.rerender(<Editor longForm fit={false} />);
    expect(fitting.observed()).toEqual([]);
  });
});

function DialogHost({
  expose,
}: {
  expose: (edit: ReturnType<typeof useEditTitleBody>) => void;
}) {
  const edit = useEditTitleBody({
    onSave: () => Promise.resolve(),
    successToast: "Issue updated",
  });
  expose(edit);
  return (
    <EditTitleBodyDialog
      form={edit.form}
      open={edit.open}
      onOpenChange={edit.setOpen}
      title="Edit issue"
      description="Updates the issue."
    />
  );
}

describe("the edit dialog matches the create dialogs", () => {
  it("opens as wide as a create dialog, with a long-form description in a scrolling body", () => {
    let edit: ReturnType<typeof useEditTitleBody> | undefined;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DialogHost
          expose={(e) => {
            edit = e;
          }}
        />
      </QueryClientProvider>,
    );
    act(() => edit?.openEdit({ title: "Seven", body: "Before" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass("sm:max-w-2xl", "max-h-[85vh]", "flex-col");
    const desc = screen.getByRole("textbox", { name: "Description" });
    expect(desc).toHaveClass(LONG_FORM_CAP, "resize-y", "font-mono");
    // The fields scroll inside the dialog; Save stays outside the scroller.
    const scroller = desc.closest(".overflow-y-auto");
    expect(scroller).not.toBeNull();
    expect(scroller).toContainElement(
      screen.getByRole("textbox", { name: "Title" }),
    );
    expect(scroller).not.toContainElement(
      screen.getByRole("button", { name: "Save" }),
    );
  });
});
