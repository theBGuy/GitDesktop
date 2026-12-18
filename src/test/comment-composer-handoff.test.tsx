// The docked composer's one-frame focus hand-offs after a collapse, an expand
// and a refused write's restore: each yields to a press or fresh key the user
// made since it armed, unless focus is lost. The real editor and settings hooks
// over a seeded cache, with the settings api mocked so a test can refuse a save.
import {
  defaultScheduler,
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, type ReactNode, type RefObject } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { MarkdownEditorHandle } from "@/components/markdown-editor";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
// Aliased: scripts/toast-clearance-adopters.test.mjs rosters every product
// `<CommentComposer` mount, and these harness mounts dock on no pane.
import { CommentComposer as Composer } from "@/features/conversations/CommentComposer";
import { trackGestures } from "@/lib/focus-handoff";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import { holdFrames } from "./hold-frames";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
}));

// jsdom lays nothing out, so it has no scrollIntoView for the editor's focus.
Element.prototype.scrollIntoView ??= () => undefined;

// What disk holds: a save writes it and a re-read returns it, so a settled
// write's re-read keeps the box as the write left it.
let stored: AppSettings = structuredClone(DEFAULT_SETTINGS);
beforeEach(() => {
  stored = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(loadSettings).mockReset();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  vi.mocked(saveSettingsPatch).mockReset();
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...structuredClone(patch) };
    return structuredClone(stored);
  });
});

let frames: ReturnType<typeof holdFrames> | undefined;
afterEach(() => {
  try {
    frames?.run();
  } finally {
    frames?.restore();
    frames = undefined;
  }
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function hold() {
  frames = holdFrames();
  return frames;
}

/** A save the test rejects by hand; the rejecter first waits for the save to
 *  have started. */
function rejectNextSave() {
  let reject: ((e: Error) => void) | null = null;
  vi.mocked(saveSettingsPatch).mockImplementationOnce(
    () =>
      new Promise((_resolve, r) => {
        reject = r;
      }),
  );
  return async () => {
    await waitFor(() => expect(reject).not.toBeNull());
    await act(async () => reject?.(new Error("disk")));
  };
}

function composerTree(
  handle: RefObject<MarkdownEditorHandle | null>,
  extra?: ReactNode,
  leadingActions?: ReactNode,
) {
  return (
    <>
      <button type="button">Outside</button>
      {extra}
      <Composer
        ref={handle}
        value="a draft"
        onChange={() => undefined}
        onSubmit={() => undefined}
        submitLabel="Comment"
        ariaLabel="Leave a comment"
        placeholder="Leave a comment…"
        leadingActions={leadingActions}
      />
    </>
  );
}

function renderComposer({
  collapsed,
  extra,
  leadingActions,
}: {
  collapsed: boolean;
  extra?: (handle: RefObject<MarkdownEditorHandle | null>) => ReactNode;
  leadingActions?: ReactNode;
}) {
  stored = { ...stored, commentComposerCollapsed: collapsed };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(stored));
  const handle = createRef<MarkdownEditorHandle>();
  const view = render(
    <QueryClientProvider client={client}>
      {composerTree(handle, extra?.(handle), leadingActions)}
    </QueryClientProvider>,
  );
  return { handle, view, client };
}

const outside = () => screen.getByRole("button", { name: "Outside" });
const editor = () => screen.getByRole("textbox", { name: "Leave a comment" });
const caret = () =>
  screen.getByRole("button", { name: "Collapse the comment box" });
const peek = () => screen.getByRole("button", { expanded: false });
const expanded = () => expect(caret()).toBeInTheDocument();
const collapsed = () => expect(peek()).toBeInTheDocument();

/** A press: the pointer event the counter sees, then the focus it moves. */
function press(el: HTMLElement) {
  fireEvent.pointerDown(el);
  act(() => el.focus());
}

/** Holds react-query's notifications, so a cache write reaches no view until
 *  `release`; the default scheduler is back once `release` returns. */
function holdNotifies() {
  const notifies: (() => void)[] = [];
  notifyManager.setScheduler((cb) => {
    notifies.push(cb);
  });
  return {
    count: () => notifies.length,
    release: async () => {
      try {
        await act(async () => {
          while (notifies.length > 0) notifies.shift()?.();
        });
      } finally {
        notifyManager.setScheduler(defaultScheduler);
      }
    },
  };
}

/** Presses `button` with the flip it writes held from the view, presses
 *  Outside while the view still shows `before`, then lets the flip render. */
async function pressThenMoveBeforeCommit(
  button: HTMLElement,
  before: () => void,
  committed: () => void,
) {
  const notifies = holdNotifies();
  try {
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    expect(notifies.count()).toBeGreaterThan(0);
    before();
    press(outside());
  } finally {
    await notifies.release();
  }
  await waitFor(committed);
}

/** Presses the caret and waits for the peek strip with its frame held. */
async function collapseHeld(held: ReturnType<typeof holdFrames>) {
  const button = caret();
  fireEvent.pointerDown(button);
  fireEvent.click(button);
  await waitFor(collapsed);
  expect(held.count()).toBe(1);
}

/** Presses the peek strip and waits for the editor with its frame held. */
async function expandHeld(held: ReturnType<typeof holdFrames>) {
  const button = peek();
  fireEvent.pointerDown(button);
  fireEvent.click(button);
  await waitFor(expanded);
  expect(held.count()).toBe(1);
}

describe("the collapse hand-off", () => {
  it("leaves focus a press moved before its frame", async () => {
    renderComposer({ collapsed: false });
    const held = hold();
    await collapseHeld(held);
    press(outside());
    held.run();
    expect(document.activeElement).toBe(outside());
  });

  // One frame only: a landing deferred to a later frame would miss it.
  it("moves focus to the peek strip when no gesture came", async () => {
    renderComposer({ collapsed: false });
    const held = hold();
    await collapseHeld(held);
    act(() => outside().focus());
    held.runOldest();
    expect(document.activeElement).toBe(peek());
  });

  // The baseline is the press that asked, so a press made before the flip
  // renders still counts against the claim.
  it("leaves focus a press moved before the collapse rendered", async () => {
    renderComposer({ collapsed: false });
    act(() => editor().focus());
    const held = hold();
    await pressThenMoveBeforeCommit(caret(), expanded, collapsed);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(outside());
  });
});

// The toggle command, as a shortcut or a palette pick (which returns focus to
// its opener first), claims for the strip from inside the box, from lost focus
// or from a closing popup. Run with focus elsewhere, it takes focus for the
// strip only when focus is lost as its frame lands (a control the user moved
// to after the command, which the commit hid or unmounted).
describe("a collapse by the toggle command", () => {
  const toggleBox = () =>
    act(() => {
      dispatchAction("toggle-comment-composer");
    });

  /** Runs the command with focus outside and the flip held from the view,
   *  runs `move` while the box still shows expanded, then lets it collapse. */
  async function toggleThenMoveBeforeCommit(move: () => void) {
    act(() => outside().focus());
    const notifies = holdNotifies();
    try {
      toggleBox();
      expect(notifies.count()).toBeGreaterThan(0);
      expanded();
      move();
    } finally {
      await notifies.release();
    }
    await waitFor(collapsed);
  }

  /** The collapse commit's blur of the hidden editor, as Chromium runs it:
   *  jsdom ignores `blur()` on an element under `display: none`, so the test
   *  lifts the `hidden` ancestor around it and puts it back. */
  function blurHiddenFocus() {
    const active = document.activeElement;
    const box = active?.closest("[hidden]");
    if (!(active instanceof HTMLElement) || !(box instanceof HTMLElement))
      throw new Error("focus is not inside a hidden box");
    act(() => {
      box.hidden = false;
      active.blur();
      box.hidden = true;
    });
  }

  // The commit hides the editor the press focused, dropping focus to <body>.
  it("moves focus a press put in the editor before the commit to the peek strip", async () => {
    renderComposer({ collapsed: false });
    const blur = vi.spyOn(editor(), "blur");
    const held = hold();
    await toggleThenMoveBeforeCommit(() => press(editor()));
    expect(blur).toHaveBeenCalled();
    blurHiddenFocus();
    expect(document.activeElement).toBe(document.body);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(peek());
  });

  // Focus left on the hidden editor is lost though it is still connected (a
  // browser that keeps it there until its next style pass).
  it("moves focus left on the hidden editor to the peek strip", async () => {
    renderComposer({ collapsed: false });
    const held = hold();
    const textarea = editor();
    await toggleThenMoveBeforeCommit(() => press(textarea));
    expect(document.activeElement).toBe(textarea);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(peek());
  });

  // The commit unmounts the control a key moved focus to.
  it.each([
    ["the caret", () => caret()],
    ["the submit", () => screen.getByRole("button", { name: "Comment" })],
  ])(
    "moves focus a key put on %s before the commit to the peek strip",
    async (_what, control) => {
      renderComposer({ collapsed: false });
      const held = hold();
      await toggleThenMoveBeforeCommit(() => {
        const target = control();
        fireEvent.keyDown(window, { key: "Tab" });
        act(() => target.focus());
        expect(document.activeElement).toBe(target);
      });
      expect(held.count()).toBe(1);
      held.run();
      expect(document.activeElement).toBe(peek());
    },
  );

  it("returns focus a press put in the editor when the save is refused before the frame", async () => {
    renderComposer({ collapsed: false });
    const reject = rejectNextSave();
    const held = hold();
    await toggleThenMoveBeforeCommit(() => press(editor()));
    blurHiddenFocus();
    expect(document.activeElement).toBe(document.body);
    await reject();
    await waitFor(expanded);
    expect(held.count()).toBe(2);
    held.run();
    expect(document.activeElement).toBe(editor());
  });

  // The frame claims only focus that is lost when it lands.
  it("leaves focus moved outside after the commit stranded it, before the frame", async () => {
    renderComposer({ collapsed: false });
    const held = hold();
    await toggleThenMoveBeforeCommit(() => press(editor()));
    blurHiddenFocus();
    expect(document.activeElement).toBe(document.body);
    act(() => outside().focus());
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(outside());
  });

  it("leaves focus a key put on a composer action that survives the collapse", async () => {
    renderComposer({
      collapsed: false,
      leadingActions: <button type="button">Close issue</button>,
    });
    const held = hold();
    const action = screen.getByRole("button", { name: "Close issue" });
    await toggleThenMoveBeforeCommit(() => {
      fireEvent.keyDown(window, { key: "Tab" });
      act(() => action.focus());
    });
    expect(document.activeElement).toBe(action);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(action);
  });

  // Preview can render a focusable inline SVG; the stand-in is appended to
  // the editor's box, which React leaves alone. jsdom gives a MathML element
  // no blur, so that namespace has no case here.
  it("calls blur on an SVG focused in the editor's box and moves focus to the peek strip", async () => {
    renderComposer({ collapsed: false });
    const box = document.getElementById(
      caret().getAttribute("aria-controls") ?? "",
    );
    if (box === null) throw new Error("no editor box");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("tabindex", "0");
    box.append(svg);
    act(() => svg.focus());
    expect(document.activeElement).toBe(svg);
    const blur = vi.spyOn(svg, "blur");
    const held = hold();
    toggleBox();
    await waitFor(collapsed);
    expect(blur).toHaveBeenCalled();
    held.run();
    expect(document.activeElement).toBe(peek());
  });

  it("leaves focus on a control outside the composer", async () => {
    renderComposer({ collapsed: false });
    const held = hold();
    act(() => outside().focus());
    toggleBox();
    await waitFor(collapsed);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(outside());
  });

  // A palette picked with no opener to return to dispatches while its input,
  // inside the closing popup, still holds focus.
  it("moves focus from a closing popup to the peek strip", async () => {
    renderComposer({
      collapsed: false,
      extra: () => (
        <div role="dialog" data-closed="">
          <input aria-label="Search commands" />
        </div>
      ),
    });
    const held = hold();
    act(() => screen.getByRole("textbox", { name: "Search commands" }).focus());
    toggleBox();
    await waitFor(collapsed);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(peek());
  });

  it("leaves focus in a popup that stays open", async () => {
    renderComposer({
      collapsed: false,
      extra: () => (
        <div role="dialog">
          <input aria-label="Search commands" />
        </div>
      ),
    });
    const held = hold();
    const input = screen.getByRole("textbox", { name: "Search commands" });
    act(() => input.focus());
    toggleBox();
    await waitFor(collapsed);
    held.run();
    expect(document.activeElement).toBe(input);
  });

  // The collapse's commit records a "none" frame, which claims only focus lost
  // when it lands, so the expand's frame it replaced no longer arms an editor
  // restore while focus is live outside.
  it("leaves focus outside when a collapse over a pending expand is refused", async () => {
    renderComposer({ collapsed: true });
    const held = hold();
    await expandHeld(held);
    act(() => outside().focus());
    const reject = rejectNextSave();
    toggleBox();
    await waitFor(collapsed);
    await reject();
    await waitFor(expanded);
    expect(held.count()).toBe(2);
    held.run();
    expect(document.activeElement).toBe(outside());
  });

  it("claims nothing against a pending expand's frame", async () => {
    renderComposer({ collapsed: true });
    const held = hold();
    await expandHeld(held);
    // The editor is hidden by the time the frames run, so jsdom would refuse
    // its focus anyway: the spy shows the expand's callback never ran.
    const editorFocus = vi.spyOn(editor(), "focus");
    act(() => outside().focus());
    toggleBox();
    await waitFor(collapsed);
    expect(held.count()).toBe(2);
    held.run();
    expect(editorFocus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(outside());
  });

  // The collapse's own count is the baseline its restore inherits, so keys
  // made while the save runs still count against the restore's claim.
  it("leaves focus a key moved onto a composer action before the save failed", async () => {
    renderComposer({
      collapsed: false,
      leadingActions: <button type="button">Close issue</button>,
    });
    const reject = rejectNextSave();
    const held = hold();
    act(() => outside().focus());
    toggleBox();
    await waitFor(collapsed);
    const action = screen.getByRole("button", { name: "Close issue" });
    fireEvent.keyDown(window, { key: "Tab" });
    act(() => action.focus());
    await reject();
    await waitFor(expanded);
    // The collapse's frame and the restore's: the restore armed, then yields.
    expect(held.count()).toBe(2);
    held.run();
    expect(document.activeElement).toBe(action);
  });

  it("leaves focus outside when a collapse that claimed nothing is refused", async () => {
    renderComposer({ collapsed: false });
    const reject = rejectNextSave();
    const held = hold();
    act(() => outside().focus());
    toggleBox();
    await waitFor(collapsed);
    await reject();
    await waitFor(expanded);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(outside());
  });

  // With no settings cached the write declines; a record armed earlier and
  // never committed must not ride the next collapse's commit.
  it("drops a record still armed when the write declines", async () => {
    const { client } = renderComposer({ collapsed: false });
    vi.mocked(saveSettingsPatch).mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    const held = hold();
    act(() => editor().focus());
    await act(async () => {
      dispatchAction("toggle-comment-composer");
      void client.resetQueries({ queryKey: settingsKeys.settings });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(client.getQueryData(settingsKeys.settings)).toBeUndefined();
    expanded();
    toggleBox();
    act(() =>
      client.setQueryData(settingsKeys.settings, {
        ...stored,
        commentComposerCollapsed: true,
      }),
    );
    await waitFor(collapsed);
    expect(held.count()).toBe(0);
  });

  it("moves focus from the editor to the peek strip", async () => {
    renderComposer({ collapsed: false });
    const held = hold();
    act(() => editor().focus());
    toggleBox();
    await waitFor(collapsed);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(peek());
  });

  it("moves lost focus to the peek strip", async () => {
    renderComposer({ collapsed: false });
    const held = hold();
    expect(document.activeElement).toBe(document.body);
    toggleBox();
    await waitFor(collapsed);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(peek());
  });
});

describe("the expand hand-off", () => {
  it("leaves focus a press moved before its frame", async () => {
    renderComposer({ collapsed: true });
    const held = hold();
    await expandHeld(held);
    press(outside());
    held.run();
    expect(document.activeElement).toBe(outside());
  });

  // One frame only: a landing deferred to a later frame would miss it.
  it("takes focus a press left lost", async () => {
    renderComposer({ collapsed: true });
    const held = hold();
    await expandHeld(held);
    fireEvent.pointerDown(document.body);
    expect(document.activeElement).toBe(document.body);
    held.runOldest();
    expect(document.activeElement).toBe(editor());
  });

  // The baseline is the press that asked, so a press made before the flip
  // renders still counts against the claim.
  it("leaves focus a press moved before the expand rendered", async () => {
    renderComposer({ collapsed: true });
    const held = hold();
    await pressThenMoveBeforeCommit(peek(), collapsed, expanded);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(outside());
  });

  it.each(["Shift", "Control", "Alt", "Meta", "AltGraph"])(
    "counts a bare %s as no gesture",
    async (key) => {
      renderComposer({ collapsed: true });
      const held = hold();
      await expandHeld(held);
      fireEvent.keyDown(window, { key });
      act(() => outside().focus());
      held.run();
      expect(document.activeElement).toBe(editor());
    },
  );

  it("counts an auto-repeat key as no gesture", async () => {
    renderComposer({ collapsed: true });
    const held = hold();
    await expandHeld(held);
    fireEvent.keyDown(window, { key: "a", repeat: true });
    act(() => outside().focus());
    held.run();
    expect(document.activeElement).toBe(editor());
  });

  // The composer's hook is the second holder: an extra stop of the first
  // holder must not take the listeners it still needs.
  it("keeps counting for a holder after another holder's stop runs twice", async () => {
    const stop = trackGestures();
    renderComposer({ collapsed: true });
    stop();
    stop();
    const held = hold();
    await expandHeld(held);
    press(outside());
    held.run();
    expect(document.activeElement).toBe(outside());
  });

  it("counts a fresh key as a gesture", async () => {
    renderComposer({ collapsed: true });
    const held = hold();
    await expandHeld(held);
    fireEvent.keyDown(window, { key: "Tab" });
    act(() => outside().focus());
    held.run();
    expect(document.activeElement).toBe(outside());
  });
});

// Preview only switches the editor's mode: it lands whatever the user did
// since the arm, and takes no focus.
describe("an expand to Preview", () => {
  it.each([
    ["no gesture", false],
    ["a press", true],
  ] as const)(
    "shows Preview after %s and leaves focus where it is",
    async (_what, pressed) => {
      const { handle } = renderComposer({ collapsed: true });
      const held = hold();
      act(() => outside().focus());
      act(() => handle.current?.showPreview());
      await waitFor(expanded);
      expect(held.count()).toBe(1);
      if (pressed) press(outside());
      held.run();
      expect(
        screen.getByRole("button", { name: "Preview", pressed: true }),
      ).toBeInTheDocument();
      expect(document.activeElement).toBe(outside());
    },
  );

  // A pending Preview frame claims no focus, so it never puts focus on its
  // way into the composer.
  it("leaves focus outside when the expand is refused before its frame", async () => {
    const { handle } = renderComposer({ collapsed: true });
    const reject = rejectNextSave();
    const held = hold();
    act(() => outside().focus());
    act(() => handle.current?.showPreview());
    await waitFor(expanded);
    expect(held.count()).toBe(1);
    await reject();
    await waitFor(collapsed);
    held.run();
    expect(document.activeElement).toBe(outside());
  });
});

describe("a refused collapse's restore", () => {
  /** Collapses from the focused editor with the save held, runs `beforeReject`
   *  with the collapse's frame still held, refuses the save and waits for the
   *  restored box. */
  async function collapseThenFail(beforeReject?: () => void) {
    renderComposer({ collapsed: false });
    const reject = rejectNextSave();
    act(() => editor().focus());
    const held = hold();
    await collapseHeld(held);
    beforeReject?.();
    await reject();
    await waitFor(expanded);
    return held;
  }

  // A programmatic move is no gesture; the restored editor takes focus back.
  // Focus is outside the composer before the refusal, so only the pending
  // strip frame can arm the restore.
  it("returns focus to the editor when no gesture came", async () => {
    const held = await collapseThenFail(() => {
      act(() => outside().focus());
      expect(document.activeElement).toBe(outside());
    });
    expect(held.count()).toBe(2);
    held.run();
    expect(document.activeElement).toBe(editor());
  });

  it("leaves focus a press moved before the save failed", async () => {
    const held = await collapseThenFail(() => press(outside()));
    expect(held.count()).toBe(2);
    held.run();
    expect(document.activeElement).toBe(outside());
  });

  it("leaves focus a press moved before its frame", async () => {
    const held = await collapseThenFail();
    expect(held.count()).toBe(2);
    press(outside());
    held.run();
    expect(document.activeElement).toBe(outside());
  });

  it("claims nothing once the user moved on", async () => {
    renderComposer({ collapsed: false });
    const reject = rejectNextSave();
    act(() => editor().focus());
    const held = hold();
    await collapseHeld(held);
    held.run();
    expect(document.activeElement).toBe(peek());
    act(() => outside().focus());
    await reject();
    await waitFor(expanded);
    expect(held.count()).toBe(0);
    expect(document.activeElement).toBe(outside());
  });
});

describe("a refused expand's restore", () => {
  it("returns focus to the peek strip when no gesture came", async () => {
    renderComposer({ collapsed: true });
    const reject = rejectNextSave();
    act(() => peek().focus());
    const held = hold();
    await expandHeld(held);
    // Outside the composer before the refusal: only the pending editor frame
    // can arm the restore.
    act(() => outside().focus());
    expect(document.activeElement).toBe(outside());
    await reject();
    await waitFor(collapsed);
    expect(held.count()).toBe(2);
    held.run();
    expect(document.activeElement).toBe(peek());
  });

  // The Preview expand's commit records that its frame claims no focus, so
  // the strip frame it replaced no longer arms a strip restore.
  it("leaves focus outside when a Preview expand over a pending collapse is refused", async () => {
    const { handle } = renderComposer({ collapsed: false });
    act(() => editor().focus());
    const held = hold();
    await collapseHeld(held);
    act(() => outside().focus());
    const reject = rejectNextSave();
    act(() => handle.current?.showPreview());
    await waitFor(expanded);
    await reject();
    await waitFor(collapsed);
    expect(held.count()).toBe(2);
    held.run();
    expect(document.activeElement).toBe(outside());
  });
});

describe("the gesture listeners", () => {
  it("hold one capture pair between composers and drop it with the last", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    try {
      const counted = (calls: unknown[][], type: string) =>
        calls.filter(
          ([t, , options]) =>
            t === type &&
            (options === true ||
              (typeof options === "object" &&
                options !== null &&
                (options as AddEventListenerOptions).capture === true)),
        );
      const second = createRef<MarkdownEditorHandle>();
      const view = renderComposer({
        collapsed: false,
        extra: () => composerTree(second),
      }).view;
      for (const type of ["pointerdown", "keydown"]) {
        expect(counted(add.mock.calls, type), type).toHaveLength(1);
        expect(counted(remove.mock.calls, type), type).toHaveLength(0);
      }
      view.unmount();
      for (const type of ["pointerdown", "keydown"]) {
        const removed = counted(remove.mock.calls, type);
        expect(removed, type).toHaveLength(1);
        expect(removed[0]?.[1], type).toBe(
          counted(add.mock.calls, type)[0]?.[1],
        );
      }
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });
});

describe("an expand from a menu pick", () => {
  it("takes focus back from a focus return that came with no gesture", async () => {
    renderComposer({
      collapsed: true,
      extra: (handle) => (
        <>
          <button type="button" onClick={() => handle.current?.focus()}>
            Quote
          </button>
          <button type="button">Trigger</button>
        </>
      ),
    });
    const held = hold();
    const quote = screen.getByRole("button", { name: "Quote" });
    fireEvent.pointerDown(quote);
    fireEvent.click(quote);
    await waitFor(expanded);
    expect(held.count()).toBe(1);
    // Base UI's close-time focus return, which no gesture precedes.
    act(() => screen.getByRole("button", { name: "Trigger" }).focus());
    held.run();
    expect(document.activeElement).toBe(editor());
  });

  /** A real menu whose item quotes into the collapsed box; returns its
   *  trigger. */
  function renderMenu() {
    renderComposer({
      collapsed: true,
      extra: (handle) => (
        <DropdownMenu>
          <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onClick={() => handle.current?.focus()}>
              Quote reply
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    });
    return screen.getByRole("button", { name: "Actions" });
  }

  /** Every element focus moves to until `stop`. */
  function recordFocus() {
    const seen: Element[] = [];
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof Element) seen.push(e.target);
    };
    document.addEventListener("focusin", onFocusIn);
    return {
      seen,
      stop: () => document.removeEventListener("focusin", onFocusIn),
    };
  }

  it.each(["pointer", "Enter"] as const)(
    "lands in the editor after a %s pick",
    async (how) => {
      const user = userEvent.setup();
      const trigger = renderMenu();
      await user.click(trigger);
      const menu = await screen.findByRole("menu");
      await waitFor(() =>
        expect(menu.contains(document.activeElement)).toBe(true),
      );
      const log = recordFocus();
      try {
        if (how === "pointer")
          await user.click(
            screen.getByRole("menuitem", { name: "Quote reply" }),
          );
        else {
          const item = screen.getByRole("menuitem", { name: "Quote reply" });
          await user.keyboard("{ArrowDown}");
          await waitFor(() => expect(document.activeElement).toBe(item));
          log.seen.length = 0;
          await user.keyboard("{Enter}");
        }
        await waitFor(() => expect(document.activeElement).toBe(editor()));
        await waitFor(() =>
          expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
        );
      } finally {
        log.stop();
      }
      // In jsdom the hand-off's frame lands before the menu's focus return,
      // which then leaves the moved focus alone (without the hand-off, focus
      // ends on the trigger); the stand-in case above carries the other order.
      expect(log.seen.at(-1)).toBe(editor());
    },
  );
});
