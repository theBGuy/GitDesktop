// Text marked in a session's conversation, and the button that asks about it.
import "./fixtures/agent/composer-mocks";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentStore } from "@/features/agent/store";
import { sideDraftKey } from "@/features/agent/store/drafts";
import { useSideChats } from "@/features/agent/store/side";
import { dispatchAction } from "@/lib/hotkeys/handler-registry";
import { draftOf, flush } from "./fixtures/agent/composer-harness";
import { session, turn } from "./fixtures/agent/composer-sessions";
import {
  chat,
  chatRow,
  drawSide,
  newBox,
  openAll,
  pane,
  resetSide,
  said,
} from "./fixtures/agent/side-harness";
import { summary } from "./fixtures/agent/summaries";

vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 1200],
}));
vi.mock("@/features/agent/panel/ChangesPane", () => ({
  ChangesPane: () => <p>Changes of the session</p>,
}));
vi.mock("@/features/agent/panel/TerminalPane", () => ({
  openTerminal: () => undefined,
  TerminalPane: () => null,
}));
vi.mock("@/lib/pulls/audit", async (original) => ({
  ...(await original<object>()),
  usePrAuditByBranch: () => new Map(),
}));

/** Tells every observer of a new layout. */
const observers = new Set<() => void>();
vi.stubGlobal(
  "ResizeObserver",
  class {
    tell: () => void;
    constructor(tell: () => void) {
      this.tell = tell;
    }
    observe = () => observers.add(this.tell);
    unobserve = () => undefined;
    disconnect = () => observers.delete(this.tell);
  },
);
const relayout = () =>
  act(async () => {
    for (const tell of observers) tell();
    await flush();
  });

const KEY = sideDraftKey("a");
const LONG = `${"é".repeat(7999)}${String.fromCodePoint(0x1f600)} and more`;

beforeEach(async () => {
  document.getSelection()?.removeAllRanges();
  await resetSide();
  layout({ top: 100, bottom: 500 }, { top: 200, bottom: 220 });
});

/** Where the column stands, and the marked lines in it. */
function layout(
  column: { top: number; bottom: number },
  line: { top: number; bottom: number },
) {
  const box = ({ top, bottom }: typeof column, right = 600) =>
    ({
      top,
      bottom,
      left: 0,
      right,
      width: right,
      height: bottom - top,
    }) as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    box(column, 800),
  );
  Range.prototype.getClientRects = () => [box(line)] as unknown as DOMRectList;
}

const draw = (change = {}) =>
  drawSide(
    [{ ...summary("a"), ...change }],
    [
      session("a", {
        turns: [
          turn("t1", { items: [said("The wrapper counts both.")] }),
          turn("t2", { items: [said("A test holds it."), said(LONG)] }),
        ],
      }),
    ],
  );

const wordsIn = (text: string): Node => {
  const found = document.evaluate(
    `//*[@data-agent-column]//text()[contains(., "${text}")]`,
    document,
    null,
    XPathResult.FIRST_ORDERED_NODE_TYPE,
  ).singleNodeValue;
  if (!found) throw new Error(`no ${text}`);
  return found;
};
/** Marks from one place to another; the browser tells of it a task later. */
const mark = async (from: Node, at: number, to: Node, end: number) => {
  document.getSelection()?.setBaseAndExtent(from, at, to, end);
  await act(async () => {
    fireEvent(document, new Event("selectionchange"));
    await flush();
  });
};
const letGo = (how: "pointerup" | "keyup" = "pointerup") =>
  act(async () => {
    fireEvent(document, new Event(how));
    await flush();
  });
const ask = () => screen.queryByRole("button", { name: "Ask in a side chat" });

describe("marked text", () => {
  it("is asked about once the pointer is up, in the box for a new question", async () => {
    const { user } = await draw();
    const words = wordsIn("The wrapper");
    await mark(words, 4, words, 11);
    expect(ask()).toBeNull();
    await letGo();
    const button = ask();
    if (!button) throw new Error("no button");
    // The press doesn't take the selection away.
    expect(fireEvent.mouseDown(button)).toBe(false);
    await user.click(button);
    await openAll();
    expect(draftOf(KEY).context).toEqual([
      { type: "quote", title: "From the conversation", body: "wrapper" },
    ]);
    expect(newBox()).toHaveFocus();
    expect(ask()).toBeNull();
  });

  it("can span two turns, and is cut between two characters", async () => {
    const { user } = await draw();
    const [from, to] = [wordsIn("The wrapper"), wordsIn("and more")];
    await mark(from, 0, to, LONG.length);
    await letGo("keyup");
    await user.click(ask() as HTMLElement);
    const { body } = draftOf(KEY).context[0];
    expect(body).toMatch(/^The wrapper counts both/);
    expect(body.length).toBeLessThanOrEqual(8000);
    draftOf(KEY).context.length = 0;
    await mark(to, 0, to, LONG.length);
    await letGo();
    await user.click(ask() as HTMLElement);
    expect(draftOf(KEY).context.at(-1)?.body).toBe("é".repeat(7999));
  });

  it("gets a chip of its own each time", async () => {
    const { user } = await draw();
    const words = wordsIn("The wrapper");
    for (const [from, to] of [
      [0, 3],
      [4, 11],
    ]) {
      await mark(words, from, words, to);
      await letGo();
      await user.click(ask() as HTMLElement);
    }
    expect(draftOf(KEY).context.map(({ title }) => title)).toEqual([
      "From the conversation",
      "From the conversation (2)",
    ]);
  });

  it("has no button when it reaches out of the conversation", async () => {
    await draw();
    const outside = screen.getByText("Changes of the session").firstChild;
    await mark(wordsIn("A test"), 0, outside as Node, 7);
    await letGo();
    expect(ask()).toBeNull();
    // Nothing of what follows is marked when it ends at its start.
    const dock = document.querySelector("[data-agent-dock]") as Node;
    await mark(wordsIn("A test"), 0, dock, 0);
    await letGo();
    expect(ask()).not.toBeNull();
  });

  it("loses it with a click that collapses it, and with a scroll", async () => {
    await draw();
    const words = wordsIn("The wrapper");
    await mark(words, 0, words, 11);
    await letGo();
    expect(ask()).not.toBeNull();
    await mark(words, 5, words, 5);
    expect(ask()).toBeNull();
    await letGo();
    expect(ask()).toBeNull();
    await mark(words, 0, words, 11);
    await letGo();
    const column = document.querySelector("[data-agent-column]") as Element;
    Object.defineProperty(column, "scrollHeight", { value: 0 });
    fireEvent.scroll(column);
    expect(ask()).toBeNull();
    // Nor does the next key bring it back.
    await letGo("keyup");
    expect(ask()).toBeNull();
  });

  const column = () =>
    document.querySelector("[data-agent-column]") as HTMLElement;
  const place = () => document.querySelector<HTMLElement>("[data-ask-aside]");

  it("is placed again when the text is laid out anew", async () => {
    await draw();
    const words = wordsIn("The wrapper");
    await mark(words, 0, words, 11);
    await letGo();
    expect(place()).toHaveStyle({ top: "124px" });
    layout({ top: 100, bottom: 500 }, { top: 260, bottom: 280 });
    // However slow this runs, the scroll comes right behind the layout.
    const clock = vi.spyOn(performance, "now").mockReturnValue(5000);
    await relayout();
    expect(place()).toHaveStyle({ top: "184px" });
    // The column keeps its place in the text with a scroll of its own.
    layout({ top: 100, bottom: 500 }, { top: 240, bottom: 260 });
    fireEvent.scroll(column());
    expect(place()).toHaveStyle({ top: "164px" });
    clock.mockRestore();
    layout({ top: 100, bottom: 500 }, { top: 20, bottom: 40 });
    await relayout();
    expect(place()).toBeNull();
    layout({ top: 100, bottom: 500 }, { top: 200, bottom: 220 });
    await relayout();
    expect(place()).toHaveStyle({ top: "124px" });
  });

  it("leaves the text to the action after a scroll, while it stands marked", async () => {
    await draw();
    const words = wordsIn("The wrapper");
    await mark(words, 4, words, 11);
    await letGo();
    fireEvent.scroll(column());
    expect(ask()).toBeNull();
    act(() => dispatchAction("agent-side-chat"));
    expect(draftOf(KEY).context[0].body).toBe("wrapper");
    await mark(words, 0, words, 0);
    act(() => dispatchAction("agent-side-chat"));
    expect(draftOf(KEY).context).toHaveLength(1);
  });

  it("waits while the last question is on its way", async () => {
    const { user } = await draw();
    act(() => useSideChats.setState({ asking: { a: true } }));
    const words = wordsIn("The wrapper");
    await mark(words, 4, words, 11);
    await letGo();
    const HOLD = "Your last question is still on its way.";
    expect(ask()).toHaveAccessibleDescription(HOLD);
    await user.click(ask() as HTMLElement);
    act(() => dispatchAction("agent-side-chat"));
    expect(toast.info).toHaveBeenCalledWith(HOLD);
    expect(draftOf(KEY)).toBeUndefined();
    act(() => useSideChats.setState({ asking: {} }));
    expect(ask()).toHaveAccessibleDescription("");
  });

  it("gives the focus to the column when it leaves with it", async () => {
    await draw();
    const words = wordsIn("The wrapper");
    await mark(words, 0, words, 11);
    await letGo();
    act(() => ask()?.focus());
    expect(ask()).toHaveFocus();
    fireEvent.scroll(column());
    expect(ask()).toBeNull();
    expect(column()).toHaveFocus();
  });

  it("goes along while new text moves the column", async () => {
    await draw();
    const words = wordsIn("The wrapper");
    await mark(words, 0, words, 11);
    await letGo();
    const column = document.querySelector("[data-agent-column]") as Element;
    Object.defineProperty(column, "scrollHeight", {
      value: 40,
      configurable: true,
    });
    layout({ top: 100, bottom: 500 }, { top: 160, bottom: 180 });
    fireEvent.scroll(column);
    expect(document.querySelector("[data-ask-aside]")).toHaveStyle({
      top: "84px",
    });
  });

  it.each([
    ["below the last line", { top: 200, bottom: 220 }, "text", "124px"],
    [
      "above the first when there is no room",
      { top: 300, bottom: 490 },
      "text",
      "170px",
    ],
    [
      "in a row of its own when all is marked",
      { top: 40, bottom: 700 },
      "row",
      "",
    ],
  ])("never covers it: %s", async (_, line, kind, top) => {
    await draw();
    layout({ top: 100, bottom: 500 }, line);
    const words = wordsIn("The wrapper");
    await mark(words, 0, words, 11);
    await letGo();
    const place = document.querySelector<HTMLElement>("[data-ask-aside]");
    expect(place?.dataset.askAside).toBe(kind);
    expect(place?.style.top).toBe(top);
  });

  it("is what the action asks about, from the palette too", async () => {
    await draw();
    const words = wordsIn("The wrapper");
    await mark(words, 4, words, 11);
    await letGo();
    const palette = document.createElement("div");
    palette.setAttribute("role", "dialog");
    palette.innerHTML = '<input aria-label="Search commands">';
    document.body.append(palette);
    const field = palette.firstElementChild as HTMLInputElement;
    act(() => field.focus());
    // The field took the selection.
    await mark(words, 0, words, 0);
    fireEvent.click(field);
    setTimeout(() => act(() => dispatchAction("agent-side-chat")));
    await waitFor(() => expect(draftOf(KEY)?.context).toHaveLength(1));
    expect(draftOf(KEY).context[0].body).toBe("wrapper");
    palette.remove();
  });

  it("is held with the reason while the session is kept", async () => {
    await draw({ kept: true });
    const words = wordsIn("The wrapper");
    await mark(words, 0, words, 11);
    await letGo();
    expect(ask()).toHaveAccessibleDescription(
      "This session is kept. Resume it to ask here.",
    );
  });

  it("has no button in a side chat", async () => {
    await drawSide(
      [summary("a"), chatRow("c", "a")],
      [session("a"), chat("c")],
    );
    await act(async () => {
      useAgentStore.getState().setActive("c");
      await flush();
    });
    await openAll();
    const words = document.evaluate(
      './/text()[contains(., "Answer of c")]',
      pane(),
      null,
      XPathResult.FIRST_ORDERED_NODE_TYPE,
    ).singleNodeValue as Node;
    await mark(words, 0, words, 6);
    await letGo();
    expect(ask()).toBeNull();
  });
});
