import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  LONG_FORM_MAX_H,
  scrollTopShowingCaret,
} from "@/components/long-form-size";
import { MarkdownEditor } from "@/components/markdown-editor";
import { Textarea } from "@/components/ui/textarea";
import type { EditorExpand } from "@/components/use-expandable-editor";
import {
  EditTitleBodyDialog,
  useEditTitleBody,
} from "@/features/conversations/EditTitleBodyDialog";
import { FIND_MIRROR_ATTR } from "@/features/find/find-dom";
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
  /** Replaces the draft from outside, as a generated draft landing does. */
  value?: string;
  longForm?: boolean;
  fill?: boolean;
  fit?: boolean;
  searchable?: boolean;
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
    // Like the textarea, Preview sits straight in the boxless root, so it
    // is an item of the column too.
    expect(pane.parentElement).toBe(root);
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

/** What each layout's caller gets: the root's class and the input's own, which
 *  the vendored Textarea merges with its base. */
const LAYOUTS = [
  {
    name: "fill",
    props: { fill: true, textareaClassName: "min-h-32 font-mono" },
    root: "flex flex-1 flex-col gap-1.5",
    input: "min-h-24 flex-1 min-h-32 font-mono",
    wrapper: ["min-h-24", "flex-1"],
  },
  {
    name: "fit",
    props: { fit: true, longForm: true },
    root: "contents",
    input: `${LONG_FORM_CAP} min-h-24 resize-y font-mono shrink`,
    wrapper: ["min-h-24", "shrink"],
  },
  {
    name: "flow",
    props: { textareaClassName: COMPOSER_CLASS },
    root: "space-y-1.5",
    input: COMPOSER_CLASS,
    wrapper: [],
  },
];

describe("a searchable editor", () => {
  const merged = (className: string) => {
    const { container, unmount } = render(<Textarea className={className} />);
    const out = container.querySelector("textarea")?.className;
    unmount();
    return out;
  };

  it.each(LAYOUTS)(
    "is opt-in: any other keeps its bare input ($name)",
    async ({ props, root, input }) => {
      const shown = merged(input);
      const concealed = merged(`${input} hidden`);
      const { container } = render(<Editor {...props} />);
      const box = textarea();
      const parent = container.firstElementChild;
      expect(box.parentElement).toBe(parent);
      expect(parent?.className).toBe(root);
      expect([...(parent?.children ?? [])].map((el) => el.localName)).toEqual([
        "div",
        "div",
        "textarea",
      ]);
      expect(box.className).toBe(shown);
      expect(container.querySelector(`[${FIND_MIRROR_ATTR}]`)).toBeNull();
      await previewPane();
      expect(box).toBeInTheDocument();
      expect(box.className).toBe(concealed);
    },
  );

  it.each(LAYOUTS)(
    "keeps its input across Preview, in a wrapper sized for the column ($name)",
    async ({ props, root, wrapper }) => {
      const { container } = render(<Editor {...props} searchable />);
      const box = textarea();
      const around = box.parentElement;
      expect(around?.parentElement?.className).toBe(root);
      expect(box.previousElementSibling).toHaveAttribute(FIND_MIRROR_ATTR);
      expect(around).toHaveClass("relative", "flex", "flex-col", ...wrapper);
      expect(around).not.toHaveAttribute("hidden");
      await previewPane();
      expect(around).toHaveAttribute("hidden");
      await userEvent.click(screen.getByRole("button", { name: "Write" }));
      expect(textarea()).toBe(box);
      expect(around).not.toHaveAttribute("hidden");
      expect(container.querySelectorAll("textarea")).toHaveLength(1);
    },
  );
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

  /** Observers built during the test, with the elements each observes. */
  const observers: {
    callback: ResizeObserverCallback;
    targets: Element[];
    disconnected: boolean;
  }[] = [];
  let height = 300;
  const width = 600;
  afterEach(() => {
    observers.length = 0;
    height = 300;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLTextAreaElement.prototype, "clientHeight");
    Reflect.deleteProperty(HTMLTextAreaElement.prototype, "clientWidth");
  });

  /** Renders the editor with a controlled box size and a recorded
   *  `scrollTop` (200 at the start), returning the writes, the textarea's
   *  observer and the user's acts. jsdom places the box at 0,0 with no
   *  border, so a press's client point is its padding-box point. */
  function setup(fit: boolean, caretTop = 400, initial = "") {
    // A release is judged a task later; `release` runs that task.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
    Object.defineProperty(HTMLTextAreaElement.prototype, "clientWidth", {
      configurable: true,
      get: () => width,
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
    const type = () => box.dispatchEvent(new Event("input", { bubbles: true }));
    const key = (k: string) =>
      box.dispatchEvent(
        new KeyboardEvent("keydown", { key: k, bubbles: true }),
      );
    const wheel = () =>
      box.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
    const press = (
      clientX: number,
      clientY: number,
      button = 0,
      pointerId = 1,
    ) =>
      box.dispatchEvent(
        new PointerEvent("pointerdown", {
          clientX,
          clientY,
          button,
          pointerId,
          bubbles: true,
        }),
      );
    /** The box scrolls under a drag, which writes no keeper scroll. */
    const scrolled = (to: number) => {
      scroll = to;
    };
    /** Dispatches a release and, unless `settle` is false, runs the task
     *  that judges it. */
    const release = (
      kind = "pointerup",
      on: Element = box,
      pointerId = 1,
      settle = true,
    ) => {
      on.dispatchEvent(new PointerEvent(kind, { pointerId, bubbles: true }));
      if (settle) vi.runOnlyPendingTimers();
    };
    /** Lands a draft through the controlled value; the keeper must not
     *  restart for it. */
    const draft = (text: string) => {
      const kept = observed();
      view.rerender(
        <Editor longForm fit={fit} initial={initial} value={text} />,
      );
      expect(box.value).toBe(text);
      expect(observed()).toEqual(kept);
    };
    return {
      view,
      box,
      writes,
      observed,
      resize,
      type,
      key,
      wheel,
      press,
      scrolled,
      release,
      draft,
    };
  }

  it("keeps the caret line in view after typing", () => {
    const { box, writes, resize, type } = setup(true);
    box.focus();
    type();
    resize(100);
    // The line spans 400-420; a 100px view shows it from 320.
    expect(writes).toEqual([320]);
  });

  it("keeps it after a caret key that follows a wheel", () => {
    const { box, writes, resize, wheel, key } = setup(true);
    box.focus();
    wheel();
    key("ArrowDown");
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("leaves the scroll alone after a wheel, a bare modifier included", () => {
    const { box, writes, resize, type, wheel, key } = setup(true);
    box.focus();
    type();
    wheel();
    key("Shift");
    resize(100);
    expect(writes).toEqual([]);
  });

  it("tells a scrollbar press from a press in the text", () => {
    const { box, writes, resize, type, press } = setup(true, 400, "abcdef");
    box.focus();
    // Each press follows a caret act it must overrule. The vertical
    // scrollbar, past the client width:
    type();
    press(width + 4, 10);
    resize(250);
    // the horizontal scrollbar, past the client height:
    type();
    press(10, height + 4);
    resize(200);
    // a middle press in the text, which starts autoscroll.
    type();
    press(10, 10, 1);
    resize(150);
    expect(writes).toEqual([]);
    // A press in the text that moves the caret.
    press(10, 10);
    box.setSelectionRange(3, 3);
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("reads an overlay-thumb drag as a scroll at its release", () => {
    const { box, writes, resize, type, press, scrolled, release } = setup(true);
    box.focus();
    type();
    // An overlay thumb sits inside the client width: the press reads as
    // text until the release finds the box scrolled and the selection kept.
    press(width - 4, 10);
    scrolled(260);
    release();
    resize(100);
    expect(writes).toEqual([]);
  });

  it("reads an overlay-thumb drag as a scroll when the box drops mid-drag", () => {
    const { box, writes, resize, type, press, scrolled } = setup(true);
    box.focus();
    type();
    press(width - 4, 10);
    scrolled(260);
    resize(100);
    expect(writes).toEqual([]);
  });

  it("keeps the caret after a text drag that selects as it scrolls", () => {
    const { box, writes, resize, press, scrolled, release } = setup(
      true,
      400,
      "abcdef",
    );
    box.focus();
    press(10, 10);
    box.setSelectionRange(2, 5);
    scrolled(260);
    release();
    resize(100);
    // The line spans 400-420; a 100px view from 260 shows it from 320.
    expect(writes).toEqual([320]);
  });

  it("ends a press at its release, inside the box or outside it", () => {
    // A click that keeps the selection, then a scroll the layout clamps:
    // once the press has ended, the clamp is no thumb drag.
    const ends: [string, Element | undefined][] = [
      ["pointerup", undefined],
      ["pointerup", document.body],
    ];
    for (const [kind, on] of ends) {
      const { view, box, writes, resize, type, press, scrolled, release } =
        setup(true);
      box.focus();
      type();
      press(10, 10);
      release(kind, on ?? box);
      scrolled(150);
      resize(100);
      expect(writes).toEqual([320]);
      view.unmount();
      height = 300;
    }
  });

  it("leaves the intent from before a press that moved nothing", () => {
    // An overlay thumb clicked without a drag, after a wheel away.
    const { box, writes, resize, wheel, press, release } = setup(true);
    box.focus();
    wheel();
    press(width - 4, 10);
    release();
    resize(100);
    expect(writes).toEqual([]);
  });

  it("keeps the caret after a click that moved the selection", () => {
    const { box, writes, resize, wheel, press, release } = setup(
      true,
      400,
      "abcdef",
    );
    box.focus();
    wheel();
    press(10, 10);
    box.setSelectionRange(3, 3);
    release();
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("keeps the caret after a drag that only turned the selection around", () => {
    // A backward re-drag over a forward selection, autoscrolling: the ends
    // stay put, the active end moves.
    const { box, writes, resize, wheel, press, scrolled, release } = setup(
      true,
      400,
      "abcdef",
    );
    box.focus();
    box.setSelectionRange(1, 4, "forward");
    wheel();
    press(10, 10);
    box.setSelectionRange(1, 4, "backward");
    scrolled(260);
    release();
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("keeps the caret after a drag that began before a mid-press drop", () => {
    // The drop reads the press before it moved anything, so the wheel's act
    // stands; the selection the drag then makes is a caret act at release.
    const { box, writes, resize, wheel, press, release } = setup(
      true,
      400,
      "abcdef",
    );
    box.focus();
    wheel();
    press(10, 10);
    resize(200);
    expect(writes).toEqual([]);
    box.setSelectionRange(3, 3);
    release();
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("reads no caret act from a value set under a held press", () => {
    // A generated draft lands while a thumb is held after a wheel away.
    const { box, writes, resize, wheel, press, release, draft } = setup(
      true,
      400,
      "abcdef",
    );
    box.focus();
    wheel();
    press(width - 4, 10);
    resize(200);
    expect(writes).toEqual([]);
    draft("a generated draft");
    release();
    resize(100);
    expect(writes).toEqual([]);
  });

  it("keeps a caret verdict a drop made before a value set under the press", () => {
    const { box, writes, resize, wheel, press, release, draft } = setup(
      true,
      400,
      "abcdef",
    );
    box.focus();
    wheel();
    press(10, 10);
    box.setSelectionRange(3, 3);
    // 400-420 shows from 220 in a 200px view, then from 320 in a 100px one.
    resize(200);
    expect(writes).toEqual([220]);
    draft("a generated draft");
    release();
    resize(100);
    expect(writes).toEqual([220, 320]);
  });

  it("judges a selection move made after a value set under the same press", () => {
    const { box, writes, resize, wheel, press, release, draft } = setup(
      true,
      400,
      "abcdef",
    );
    box.focus();
    wheel();
    press(10, 10);
    draft("a generated draft");
    resize(200);
    expect(writes).toEqual([]);
    box.setSelectionRange(2, 2);
    release();
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("ends a press only at its own pointer's release", () => {
    // A touch lifting elsewhere mid-drag leaves the mouse drag judged.
    const { box, writes, resize, wheel, press, release } = setup(
      true,
      400,
      "abcdef",
    );
    box.focus();
    wheel();
    press(10, 10, 0, 7);
    release("pointerup", document.body, 1);
    box.setSelectionRange(3, 3);
    release("pointerup", box, 7);
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("judges a release after the browser applies its selection change", () => {
    // A click inside a selection kept in view after a wheel: Chromium
    // collapses the range only after the release event.
    const { box, writes, resize, wheel, press, release } = setup(
      true,
      400,
      "abcdef",
    );
    box.focus();
    box.setSelectionRange(1, 5);
    wheel();
    press(10, 10);
    release("pointerup", box, 1, false);
    box.setSelectionRange(3, 3);
    vi.runOnlyPendingTimers();
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("reads a cancelled press as a view act", () => {
    // The browser took the gesture over (a touch pan).
    const { box, writes, resize, key, press, release } = setup(true);
    box.focus();
    key("ArrowDown");
    press(10, 10);
    release("pointercancel", box, 1, false);
    resize(100);
    expect(writes).toEqual([]);
  });

  it("reads the scroll at the release, not a clamp in the gap after it", () => {
    const { box, writes, resize, type, press, scrolled, release } = setup(true);
    box.focus();
    type();
    press(10, 10);
    release("pointerup", box, 1, false);
    // The box grows and the layout clamps its scroll before the verdict.
    resize(400);
    scrolled(150);
    vi.runOnlyPendingTimers();
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("reads no scroll from a drop in the gap after the release", () => {
    const { box, writes, resize, type, press, scrolled, release } = setup(true);
    box.focus();
    type();
    press(10, 10);
    release("pointerup", box, 1, false);
    // The box shrinks before the verdict, and the layout clamps its scroll.
    scrolled(150);
    resize(200);
    // 400-420 shows from 220 in a 200px view, then from 320 in a 100px one.
    expect(writes).toEqual([220]);
    vi.runOnlyPendingTimers();
    resize(100);
    expect(writes).toEqual([220, 320]);
  });

  it("judges a drag made after a value set under the press, with no read between", () => {
    const { box, writes, resize, wheel, press, release, draft } = setup(
      true,
      400,
      "abcdef",
    );
    box.focus();
    wheel();
    press(10, 10);
    draft("a generated draft");
    box.setSelectionRange(2, 2);
    release();
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("lets a later caret act overrule a press whose release went unseen", () => {
    const { box, writes, resize, press, scrolled, key } = setup(true);
    box.focus();
    press(width - 4, 10);
    scrolled(260);
    key("ArrowDown");
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("leaves the scroll alone when a wheel and a drop land in one frame", () => {
    const { box, writes, resize, type, wheel } = setup(true);
    box.focus();
    type();
    wheel();
    resize(100);
    expect(writes).toEqual([]);
  });

  it("measures the caret line once per qualifying drop and never per act", () => {
    const { box, resize, type, key, wheel, press } = setup(true, 400, "ab");
    box.focus();
    const mirror = vi.mocked(getCaretCoordinates);
    mirror.mockClear();
    type();
    key("ArrowLeft");
    wheel();
    press(10, 10);
    type();
    expect(mirror).not.toHaveBeenCalled();
    resize(200);
    expect(mirror).toHaveBeenCalledTimes(1);
    resize(100);
    expect(mirror).toHaveBeenCalledTimes(2);
    // A box that grows or hides measures nothing.
    resize(300);
    resize(0);
    expect(mirror).toHaveBeenCalledTimes(2);
  });

  it("leaves the scroll alone while unfocused or before any act", () => {
    const unfocused = setup(true);
    unfocused.type();
    unfocused.resize(100);
    expect(unfocused.writes).toEqual([]);
    unfocused.view.unmount();
    height = 300;
    const idle = setup(true);
    idle.box.focus();
    idle.resize(100);
    expect(idle.writes).toEqual([]);
  });

  it("keeps the caret across a fit toggle made from the focused box", () => {
    const { view, box, writes, resize } = setup(true);
    box.focus();
    // Expanding and collapsing again re-arms the keeper with focus held.
    view.rerender(<Editor longForm fit={false} />);
    view.rerender(<Editor longForm fit />);
    resize(100);
    expect(writes).toEqual([320]);
  });

  it("starts with no act when the box is unfocused at a fit toggle", () => {
    const { view, box, writes, resize } = setup(true);
    view.rerender(<Editor longForm fit={false} />);
    view.rerender(<Editor longForm fit />);
    box.focus();
    resize(100);
    expect(writes).toEqual([]);
  });

  it("keeps the caret through successive drops under a held press", () => {
    // A held press in the text (the resize grip over unscrolled text): the
    // keeper's own scroll at the first drop is no thumb drag at the second.
    const { box, writes, resize, type, press } = setup(true);
    box.focus();
    type();
    press(10, 10);
    resize(100);
    resize(60);
    // 400-420 shows from 320 in a 100px view, then from 360 in a 60px one.
    expect(writes).toEqual([320, 360]);
  });

  it("measures the caret at the selection's moving end", () => {
    const { box, resize, type } = setup(true, 400, "abcdef");
    box.focus();
    type();
    box.setSelectionRange(1, 4, "backward");
    resize(200);
    expect(vi.mocked(getCaretCoordinates)).toHaveBeenLastCalledWith(box, 1);
    box.setSelectionRange(1, 4, "forward");
    resize(100);
    expect(vi.mocked(getCaretCoordinates)).toHaveBeenLastCalledWith(box, 4);
  });

  it("leaves the scroll alone when the box grows or hides", () => {
    const { box, writes, resize, type } = setup(true);
    box.focus();
    type();
    resize(400);
    resize(0);
    expect(writes).toEqual([]);
  });

  it("removes every listener and its observer when fit ends", () => {
    const added = vi.spyOn(EventTarget.prototype, "addEventListener");
    const removed = vi.spyOn(EventTarget.prototype, "removeEventListener");
    // jsdom gives the window its own listener methods.
    const winAdded = vi.spyOn(window, "addEventListener");
    const winRemoved = vi.spyOn(window, "removeEventListener");
    const types = new Set([
      "keydown",
      "input",
      "pointerdown",
      "wheel",
      "pointerup",
      "pointercancel",
    ]);
    try {
      const { view, box, observed, press, release } = setup(true);
      // A press in the text leaves its release watched on the window, and a
      // release leaves its judgement pending a task.
      press(10, 10);
      release("pointerup", box, 1, false);
      expect(vi.getTimerCount()).toBe(1);
      type Spy = { mock: { calls: unknown[][]; contexts: unknown[] } };
      // The DOM pairs a removal by its capture flag alone, read from a
      // boolean or an options object.
      const capture = (o: unknown) =>
        typeof o === "boolean"
          ? o
          : Boolean((o as { capture?: boolean } | undefined)?.capture);
      const pairs = (...spies: Spy[]) =>
        spies
          .flatMap((spy) =>
            spy.mock.calls.map(
              (call, i) =>
                [
                  spy.mock.contexts[i],
                  call[0],
                  call[1],
                  capture(call[2]),
                ] as const,
            ),
          )
          .filter(
            ([target, type]) =>
              (target === box || target === window) &&
              types.has(type as string),
          );
      const mine = pairs(added, winAdded);
      expect(mine.map(([, type]) => type).sort()).toEqual([
        "input",
        "keydown",
        "pointercancel",
        "pointerdown",
        "pointerup",
        "wheel",
      ]);
      // Only the cleanup's removals count: a press ends any earlier one first.
      removed.mockClear();
      winRemoved.mockClear();
      view.rerender(<Editor longForm fit={false} />);
      const gone = pairs(removed, winRemoved);
      for (const pair of mine) expect(gone).toContainEqual(pair);
      expect(observed()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      added.mockRestore();
      removed.mockRestore();
      winAdded.mockRestore();
      winRemoved.mockRestore();
    }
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
