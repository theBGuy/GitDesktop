// A dialog opened from inside a list is the list's React child, so its keydowns
// bubble to the list's handler. Arrows, Home and End pressed in it move no row
// behind it and take no focus out of it. A row's menu is no dialog: an arrow
// pressed while it fades out still moves the list.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ProjectStatusStrip } from "@/features/projects/ProjectStatusStrip";
import { ReviewHistory } from "@/features/pulls/ReviewHistory";
import type { ProjectStatusUpdate } from "@/lib/git/types";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import type { PersistedReview } from "@/lib/pulls/reviews-history";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { holdExitAnimations } from "./hold-exit-animations";
import { unmockedCommands } from "./setup";

const state = vi.hoisted(() => ({ done: [] as PersistedReview[] }));

vi.mock("@/lib/pulls/reviews-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/reviews-history")>()),
  listReviews: vi.fn(async () => state.done),
  listPartialReviews: vi.fn(async () => []),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: { provider: "github" } }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

const PICTURE = "![Shot](https://example.test/shot.png)";

function mount(children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
  return userEvent.setup();
}

/** Loads the body's picture at a size the viewer takes, and opens it. */
async function openViewer(user: ReturnType<typeof userEvent.setup>) {
  const picture = await screen.findByAltText<HTMLImageElement>("Shot");
  Object.defineProperty(picture, "naturalWidth", { value: 400 });
  Object.defineProperty(picture, "naturalHeight", { value: 300 });
  fireEvent.load(picture);
  await user.click(picture);
  const viewer = await screen.findByRole("dialog", { name: "Shot" });
  await focusSettled(viewer);
  return viewer;
}

/** Base UI moves focus into a dialog a frame after it opened. */
const focusSettled = (dialog: HTMLElement) =>
  waitFor(() =>
    expect(dialog).toContainElement(document.activeElement as HTMLElement),
  );

/** The rows that took focus from here on: a dialog that takes its focus back
 *  would hide the move from a read of the active element alone. */
function recordRowFocus() {
  const rows: (string | undefined)[] = [];
  const onFocus = (e: FocusEvent) => {
    if (e.target instanceof HTMLElement && e.target.matches("[data-row]"))
      rows.push(e.target.dataset.row);
  };
  document.addEventListener("focusin", onFocus, true);
  onTestFinished(() => document.removeEventListener("focusin", onFocus, true));
  return rows;
}

/** Presses each key in the dialog; focus stays in it after every one. */
async function pressIn(
  user: ReturnType<typeof userEvent.setup>,
  dialog: HTMLElement,
  keys: string[],
) {
  for (const key of keys) {
    await user.keyboard(`{${key}}`);
    expect(dialog, key).toContainElement(document.activeElement as HTMLElement);
  }
}

// jsdom lays nothing out, so it has none.
beforeAll(() => {
  Element.prototype.scrollIntoView ??= () => undefined;
});

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("keys pressed in a dialog opened from a list", () => {
  it("move no saved review behind the picture viewer", async () => {
    const record = (id: string, finishedAt: number): PersistedReview => ({
      schemaVersion: 1,
      id,
      kind: "remote",
      ref: "7",
      lens: "origin",
      mode: "general",
      model: `model-${id}`,
      title: "A PR",
      text: `Findings of ${id}.\n\n${PICTURE}`,
      headSha: "abc",
      startedAt: finishedAt - 1000,
      finishedAt,
    });
    state.done = [
      record("r1", 1_700_000_300_000),
      record("r2", 1_700_000_200_000),
      record("r3", 1_700_000_100_000),
    ];
    const user = mount(
      <ReviewHistory
        repoPath="C:/repos/demo"
        lens="origin"
        prKind="remote"
        prRef="7"
      />,
    );
    await user.click(
      await screen.findByRole("button", { name: /Previous reviews/ }),
    );
    // The middle row, so that either arrow has a row to move to.
    const row = (id: string) =>
      document.querySelector(`[data-row="${id}"]`) as HTMLElement;
    await user.click(row("r2"));
    expect(row("r2")).toHaveFocus();
    const viewer = await openViewer(user);
    const rows = recordRowFocus();
    await pressIn(user, viewer, ["ArrowDown", "ArrowUp"]);
    expect(rows).toEqual([]);
  });

  it("move no status update behind the picture viewer", async () => {
    const update = (id: string, body: string): ProjectStatusUpdate => ({
      id,
      body,
      status: "ON_TRACK",
      startDate: null,
      targetDate: null,
      creator: null,
      createdAt: "2026-11-01T10:00:00Z",
      updatedAt: null,
    });
    const user = mount(
      <ProjectStatusStrip
        findKey="project"
        updates={[
          update("first", "Started."),
          update("second", PICTURE),
          update("third", "Planned."),
        ]}
        truncated={false}
        viewerLogin={null}
        ghHost={null}
        writeHeldNote={undefined}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onFocusLost={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Project status/ }));
    const items = screen.getAllByRole("listitem");
    act(() => items[1].focus());
    const stops = () => items.map((item) => item.tabIndex);
    expect(stops()).toEqual([-1, 0, -1]);
    const viewer = await openViewer(user);
    const rows = recordRowFocus();
    await pressIn(user, viewer, ["Home", "End", "ArrowDown", "ArrowUp"]);
    expect(rows).toEqual([]);
    expect(stops()).toEqual([-1, 0, -1]);
  });

  it("reach a dialog's text field, with the row behind it still active", async () => {
    const moved = vi.fn();
    function Rows() {
      const [open, setOpen] = useState(false);
      const onKeyDown = listKeyboardNav({
        items: ["a", "b"],
        activeIndex: 0,
        onActivate: moved,
        rowKey: (item) => item,
      });
      return (
        <div role="list" onKeyDown={onKeyDown}>
          <button type="button" data-row="a" onClick={() => setOpen(true)}>
            Rename a
          </button>
          <button type="button" data-row="b">
            Rename b
          </button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent>
              <DialogTitle>Rename</DialogTitle>
              <textarea aria-label="Name" defaultValue={"one\ntwo"} />
            </DialogContent>
          </Dialog>
        </div>
      );
    }
    const user = mount(<Rows />);
    const opener = screen.getByRole("button", { name: "Rename a" });
    // The list's own arrows work, so the silence below isn't a dead handler.
    fireEvent.keyDown(opener, { key: "ArrowDown" });
    expect(moved).toHaveBeenCalledTimes(1);
    moved.mockClear();
    await user.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "Rename" });
    await focusSettled(dialog);
    const field = screen.getByLabelText("Name");
    act(() => field.focus());
    const rows = recordRowFocus();
    for (const key of ["ArrowDown", "ArrowUp"]) {
      // Not prevented: the caret still moves between the field's lines.
      expect(fireEvent.keyDown(field, { key }), key).toBe(true);
      expect(field, key).toHaveFocus();
    }
    expect(moved).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
  });
});

describe("an arrow pressed while a row's menu fades out", () => {
  it("moves the list by exactly one row", async () => {
    const moves: string[] = [];
    function Rows() {
      const [active, setActive] = useState(0);
      const items = ["a", "b", "c"];
      const onKeyDown = listKeyboardNav({
        items,
        activeIndex: active,
        onActivate: (item, to) => {
          moves.push(item);
          setActive(to);
        },
        rowKey: (item) => item,
      });
      return (
        <div role="list" onKeyDown={onKeyDown}>
          {items.map((item) => (
            <ContextMenu key={item}>
              <ContextMenuTrigger
                render={<button type="button" data-row={item} />}
              >
                Row {item}
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem>Copy {item}</ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          ))}
        </div>
      );
    }
    const user = mount(<Rows />);
    const row = screen.getByRole("button", { name: "Row a" });
    act(() => row.focus());
    fireEvent.contextMenu(row);
    const menu = await screen.findByRole("menu");
    await focusSettled(menu);
    holdExitAnimations();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(menu).toHaveAttribute("data-closed"));
    expect(menu, "the fading menu still holds focus").toContainElement(
      document.activeElement as HTMLElement,
    );
    await user.keyboard("{ArrowDown}");
    expect(moves).toEqual(["b"]);
    expect(screen.getByText("Row b")).toHaveFocus();
  });
});
