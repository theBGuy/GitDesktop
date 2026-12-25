// An agent session's Changes panel sits in a repository tab, which the app hides
// without unmounting it: its diff and the comments being typed in it come back.
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { useConfirm } from "@/lib/stores/confirm";
import { stubCanvas } from "./canvas-stub";
import { dropFocus } from "./drop-focus";
import { paneWidth } from "./fixtures/agent/panel-fakes";
import {
  diffRows,
  draw,
  loadDiff,
  PATH,
  put,
  resetPanel,
  settle,
  show,
} from "./fixtures/agent/panel-harness";
import {
  BASE,
  oid,
  saved,
  session,
  turn,
} from "./fixtures/agent/panel-sessions";

vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  ...(await import("./fixtures/agent/panel-fakes")).git,
}));
vi.mock(
  "@/lib/use-container-width",
  async () => (await import("./fixtures/agent/panel-fakes")).containerWidthMock,
);
// A save that failed would put the old layout back.
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<typeof import("@/lib/settings/api")>()),
  saveSettingsPatch: () => new Promise(() => undefined),
}));

// Each case draws a real diff and types in it, some seconds on a busy machine.
vi.setConfig({ testTimeout: 20_000 });
beforeAll(async () => {
  stubCanvas();
  await loadDiff();
}, 60_000);
afterEach(cleanup);

const box = () =>
  document.querySelector<HTMLElement>(`[data-panel-diff="${PATH}"]`);
/** What the open file's diff draws now. */
const drawn = () => ({
  unified: box()?.querySelector(".unified-diff-table") != null,
  split: box()?.querySelector(".split-diff-view") != null,
  rows: [...(box()?.querySelectorAll("tr[data-line]") ?? [])].map(
    (row) => row.textContent,
  ),
});

/** The number cell of a new line, in either layout. */
function gutter(line: number): HTMLElement {
  const cell = box()
    ?.querySelector(
      `[data-line-new-num="${line}"], td[data-side="new"] [data-line-num="${line}"]`,
    )
    ?.closest("td");
  if (!cell) throw new Error(`no new line ${line}`);
  return cell;
}
/** Presses the "+" of a new line. */
function plus(line: number) {
  fireEvent.mouseOver(gutter(line));
  const button = gutter(line).querySelector(".diff-add-widget");
  if (!button) throw new Error(`no + on new line ${line}`);
  fireEvent.mouseDown(button);
}
const editors = () => screen.queryAllByRole("textbox", { name: /^Comment on/ });
/** The one editor on `lines`, once a row of the diff draws it: the panel lists it above
 *  the file while that row takes long to come up. */
async function editorOn(lines: string) {
  const name = `Comment on ${lines} of ${PATH}`;
  const field = await waitFor(() => {
    const found = screen.getByRole<HTMLTextAreaElement>("textbox", { name });
    expect(box()).toContainElement(found);
    return found;
  });
  await settle();
  return field;
}
const prompt = () => useConfirm.getState().request;

async function hide() {
  await show({ active: false });
  expect(box()).not.toBeVisible();
  dropFocus();
}
async function reshow() {
  await show({ active: true });
  expect(box()).toBeVisible();
  await settle();
}

describe.each(["unified", "split"] as const)(
  "the Changes panel in a tab hidden and shown again, %s",
  (layout) => {
    beforeEach(() => {
      resetPanel({ diffViewMode: layout });
      // Not measured, so not too narrow for split.
      paneWidth.set(null);
      put(
        session("s", [
          turn("t1", { checkpoint: saved("commit", oid("a"), BASE) }),
        ]),
      );
    });
    async function open() {
      const { user } = draw("s", { active: true });
      await diffRows();
      expect(drawn()[layout]).toBe(true);
      return user;
    }

    it("keeps the open file's rows, then draws the other layout", async () => {
      const user = await open();
      const before = drawn();
      await hide();
      await reshow();
      expect(drawn()).toEqual(before);

      const other = layout === "split" ? "unified" : "split";
      await user.click(screen.getByRole("button", { name: "Diff options" }));
      await user.click(
        await screen.findByRole("radio", { name: new RegExp(other, "i") }),
      );
      await waitFor(() =>
        expect(drawn()).toMatchObject({ [layout]: false, [other]: true }),
      );
      await diffRows();
      expect(box()).toHaveTextContent("const sum = a + b;");
      expect(box()).toHaveTextContent("return a - b;");
    });

    it("opens a comment on the line whose + is pressed after it", async () => {
      await open();
      await hide();
      await reshow();
      plus(3);
      const field = await editorOn("line 3");
      expect(field).toHaveFocus();
      expect(editors()).toEqual([field]);
    });

    it("opens a comment on the lines dragged over after it", async () => {
      await open();
      await hide();
      await reshow();
      fireEvent.mouseDown(gutter(2));
      fireEvent.mouseOver(gutter(4));
      fireEvent.mouseUp(document);
      plus(4);
      const field = await editorOn("lines 2 to 4");
      expect(field).toHaveFocus();
      expect(editors()).toEqual([field]);
    });

    it("gives a comment being typed its text, caret and focus back", async () => {
      const user = await open();
      plus(3);
      await user.type(await editorOn("line 3"), "Half thought");
      await user.keyboard("{ArrowLeft>7/}");
      await hide();
      await reshow();
      const field = await editorOn("line 3");
      expect(field).toHaveFocus();
      expect(field).toHaveValue("Half thought");
      await user.keyboard("a ");
      expect(field).toHaveValue("Half a thought");
    });

    it("keeps two comments being typed, and asks nothing", async () => {
      const user = await open();
      plus(3);
      await user.type(await editorOn("line 3"), "the first");
      plus(2);
      await user.type(await editorOn("line 2"), "the second");
      expect(prompt()).toBeNull();
      await hide();
      await reshow();
      expect(prompt()).toBeNull();
      const [first, second] = [
        await editorOn("line 3"),
        await editorOn("line 2"),
      ];
      expect(first).toHaveValue("the first");
      expect(second).toHaveValue("the second");
      expect(editors()).toHaveLength(2);
      expect(second).toHaveFocus();
    });
  },
);
