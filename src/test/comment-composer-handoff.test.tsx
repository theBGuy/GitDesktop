// The docked composer's one-frame focus hand-offs after a collapse, an expand
// and a refused write's restore: each yields to a press or fresh key the user
// made since it armed, unless focus is lost. The real editor and settings hooks
// over a seeded cache, with the settings api mocked so a test can refuse a save.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
      />
    </>
  );
}

function renderComposer({
  collapsed,
  extra,
}: {
  collapsed: boolean;
  extra?: (handle: RefObject<MarkdownEditorHandle | null>) => ReactNode;
}) {
  stored = { ...stored, commentComposerCollapsed: collapsed };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(stored));
  const handle = createRef<MarkdownEditorHandle>();
  const view = render(
    <QueryClientProvider client={client}>
      {composerTree(handle, extra?.(handle))}
    </QueryClientProvider>,
  );
  return { handle, view };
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

  it("moves focus to the peek strip when no gesture came", async () => {
    renderComposer({ collapsed: false });
    const held = hold();
    await collapseHeld(held);
    act(() => outside().focus());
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

  it("takes focus a press left lost", async () => {
    renderComposer({ collapsed: true });
    const held = hold();
    await expandHeld(held);
    fireEvent.pointerDown(document.body);
    expect(document.activeElement).toBe(document.body);
    held.run();
    expect(document.activeElement).toBe(editor());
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
