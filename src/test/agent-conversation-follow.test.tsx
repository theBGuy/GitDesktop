import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Item, Snapshot, Trigger } from "@/features/agent/contract";
import { Timeline } from "@/features/agent/conversation/Timeline";
import { useRowWindow } from "@/features/agent/conversation/use-row-window";
import { close, setPainterForTests } from "@/features/find/find-store";
import { hasEligibleHandler } from "@/lib/hotkeys/handler-registry";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import type { ActionId } from "@/lib/hotkeys/registry";
import {
  drawPart,
  put,
  resetScreen,
  send,
} from "./fixtures/agent/session-harness";
import {
  approval,
  longSession,
  read,
  run,
  running,
  text,
  tool,
  turn,
} from "./fixtures/agent/session-turns";
import { NOW } from "./fixtures/agent/summaries";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/terminal/session-shells", () => ({}));
vi.mock(
  "@/features/agent/conversation/use-row-window",
  async (importOriginal) => {
    const real =
      await importOriginal<
        typeof import("@/features/agent/conversation/use-row-window")
      >();
    return { ...real, useRowWindow: vi.fn(real.useRowWindow) };
  },
);

// jsdom can't paint a match.
vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: () => true,
}));
setPainterForTests(() => ({ paint: () => undefined, clear: () => undefined }));

/** What jsdom has no answer for. */
const layout = { height: 1000, view: 400 };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  resetScreen();
  Object.assign(layout, { height: 1000, view: 400 });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
    () => layout.height,
  );
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(
    () => layout.view,
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const pane = () =>
  document.querySelector("[data-agent-timeline]") as HTMLElement;
const column = () => {
  const found = pane().querySelector<HTMLElement>(".overflow-y-auto");
  if (!found) throw new Error("no column");
  return found;
};
const blocks = () => [...document.querySelectorAll<HTMLElement>("[data-turn]")];
const isLive = (id: ActionId) =>
  hasEligibleHandler(id, ({ enabled }) => enabled);
const latest = () => screen.queryByRole("button", { name: "Latest" });
/** The same button behind an open viewer, which hides the page from the tree. */
const latestBehindViewer = () =>
  screen.queryByRole("button", { name: "Latest", hidden: true });

function draw(state: Partial<Snapshot>) {
  put("s", state);
  return drawPart(
    <Timeline sessionId="s" onViewDiff={vi.fn()} onOpenSubagents={vi.fn()} />,
  );
}

const TALKING = {
  phase: "running",
  turns: [turn("t0"), running("t1", [text("x", "Hello", false)])],
} satisfies Partial<Snapshot>;

/** More of the last text arrives, and the column gets longer. */
const say = async (words = " more", grows = 100) => {
  layout.height += grows;
  await send("s", {
    kind: "itemDelta",
    turnId: "t1",
    itemId: "x",
    field: "text",
    text: words,
  });
};
const scrollTo = (top: number) =>
  act(() => {
    column().scrollTop = top;
    fireEvent.scroll(column());
  });
const openFind = () => act(async () => void dispatchAction("find-in-page"));

describe("following", () => {
  it("starts at the bottom and stays there while the agent writes", async () => {
    draw(TALKING);
    expect(column().scrollTop).toBe(1000);
    await say();
    expect(column().scrollTop).toBe(1100);
    expect(latest()).toBeNull();
  });

  it("lets go when the reader scrolls up, until Latest", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true });
    const { user } = draw(TALKING);
    await scrollTo(200);
    await say();
    expect(column().scrollTop).toBe(200);
    const button = latest();
    if (!button) throw new Error("no Latest");
    button.focus();
    await user.click(button);
    expect(column().scrollTop).toBe(1100);
    // PageUp scrolls what has the focus.
    expect(document.activeElement).toBe(column());
    await say();
    expect(column().scrollTop).toBe(1200);
  });

  it("goes back down by its shortcut, while there is a way down", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true });
    draw(TALKING);
    expect(isLive("agent-jump-latest")).toBe(false);
    await scrollTo(200);
    expect(isLive("agent-jump-latest")).toBe(true);
    act(() => void dispatchAction("agent-jump-latest"));
    expect(column().scrollTop).toBe(1000);
    expect(isLive("agent-jump-latest")).toBe(false);
  });

  const start = (trigger: Trigger) =>
    send("s", { kind: "turnStarted", turn: running("t2", [], { trigger }) });

  it("jumps down for a turn the user sent, wherever they were", async () => {
    draw(TALKING);
    await scrollTo(200);
    layout.height = 1500;
    await start("user");
    expect(column().scrollTop).toBe(1500);
    expect(latest()).toBeNull();
  });

  it.each<Trigger>(["agent", "queue", "continue"])(
    "leaves a reader further up alone when a turn starts by itself (%s)",
    async (trigger) => {
      draw(TALKING);
      await scrollTo(200);
      layout.height = 1500;
      await start(trigger);
      expect(column().scrollTop).toBe(200);
      expect(latest()).not.toBeNull();
    },
  );

  it("takes a reader at the bottom along with such a turn", async () => {
    draw(TALKING);
    layout.height = 1500;
    await start("agent");
    expect(column().scrollTop).toBe(1500);
  });

  it("moves for no turn while find is open, and goes to the user's after", async () => {
    draw(TALKING);
    await scrollTo(200);
    await openFind();
    layout.height = 1500;
    await start("user");
    expect(column().scrollTop).toBe(200);
    act(() => close("escape"));
    expect(column().scrollTop).toBe(1500);
  });

  it("keeps an output open that is being read when the next turn starts", async () => {
    const output = { text: "ready", droppedBytes: 0 };
    draw({
      phase: "running",
      turns: [running("t1", [run("dev", { exitCode: 0, output })])],
    });
    await scrollTo(200);
    await start("agent");
    screen.getByText("ready");
    await scrollTo(1100);
    expect(screen.queryByText("ready")).toBeNull();
  });

  const nudges: [string, () => void][] = [
    ["wheel", () => fireEvent.wheel(column(), { deltaY: -8 })],
    [
      "touch",
      () => {
        fireEvent.touchStart(column(), { touches: [{ clientY: 100 }] });
        fireEvent.touchMove(column(), { touches: [{ clientY: 108 }] });
      },
    ],
    ["ArrowUp", () => fireEvent.keyDown(column(), { key: "ArrowUp" })],
    ["PageUp", () => fireEvent.keyDown(column(), { key: "PageUp" })],
    ["Home", () => fireEvent.keyDown(column(), { key: "Home" })],
    [
      "Shift+Space",
      () => fireEvent.keyDown(column(), { key: " ", shiftKey: true }),
    ],
  ];
  it.each(nudges)("lets go of the slowest move up (%s)", async (_, nudge) => {
    draw(TALKING);
    act(nudge);
    await say();
    expect(column().scrollTop).toBe(1000);
    // Down again to near the end isn't at the end.
    await scrollTo(650);
    await scrollTo(690);
    await say();
    expect(column().scrollTop).toBe(690);
    await scrollTo(800);
    await say();
    expect(column().scrollTop).toBe(1300);
  });

  it("stays when the column gets taller and the browser moves it up", async () => {
    draw(TALKING);
    layout.view = 600;
    await scrollTo(950);
    expect(latest()).toBeNull();
    await say();
    expect(column().scrollTop).toBe(1100);
  });

  it("stays when a card closes while text comes that isn't drawn yet", async () => {
    draw(TALKING);
    // The browser takes 200 back at once, and tells of it only after the text grew.
    Object.assign(layout, { view: 600, height: 1200 });
    await scrollTo(400);
    expect(latest()).toBeNull();
    expect(column().scrollTop).toBe(1200);
  });

  it("stays when one card takes the place of another", async () => {
    draw(TALKING);
    column().scrollTop = 800;
    await send("s", { kind: "requestOpened", request: approval("a") });
    expect(column().scrollTop).toBe(1000);
    // The same room as before by the time it is told.
    column().scrollTop = 700;
    await send(
      "s",
      { kind: "requestClosed", requestId: "a", by: "user" },
      { kind: "requestOpened", request: approval("b") },
    );
    act(() => void fireEvent.scroll(column()));
    expect(latest()).toBeNull();
    expect(column().scrollTop).toBe(1000);
  });

  it("lets go of a pointer that drags up while the text grows", async () => {
    draw(TALKING);
    fireEvent.pointerDown(column());
    layout.height = 1100;
    await scrollTo(900);
    await say();
    expect(column().scrollTop).toBe(900);
    expect(latest()).not.toBeNull();
  });

  it("lets go of a drag whose event comes after more text", async () => {
    draw(TALKING);
    fireEvent.pointerDown(column());
    column().scrollTop = 900;
    await say();
    expect(column().scrollTop).toBe(900);
    expect(latest()).not.toBeNull();
  });

  it.each<[string, () => void]>([
    ["up", () => window.dispatchEvent(new Event("pointerup"))],
    ["seen up", () => fireEvent.pointerMove(column(), { buttons: 0 })],
  ])("knows a drag is over when the pointer is %s", async (_, end) => {
    draw(TALKING);
    fireEvent.pointerDown(column());
    act(end);
    layout.height = 1100;
    await scrollTo(900);
    expect(latest()).toBeNull();
    expect(column().scrollTop).toBe(1100);
  });

  it("lets go when Tab goes to something further up", async () => {
    draw({
      phase: "running",
      turns: [
        running("t1", [tool("a", "edit", "a.ts"), text("x", "Hello", false)]),
      ],
    });
    const step = screen.getByRole("button", { name: "View diff of a.ts" });
    vi.spyOn(step, "getBoundingClientRect").mockReturnValue({
      top: -50,
    } as DOMRect);
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => step.focus());
    await say();
    expect(column().scrollTop).toBe(1000);
    expect(latest()).not.toBeNull();
  });

  it("lets go of a dragged scrollbar at its first step", async () => {
    draw(TALKING);
    await scrollTo(600);
    await scrollTo(592);
    await say();
    expect(column().scrollTop).toBe(592);
  });

  it("stays when the wheel turns a box inside it, or turns down", async () => {
    draw({
      phase: "running",
      turns: [
        running("t1", [
          run("dev", {
            status: "running",
            output: { text: "ready", droppedBytes: 0 },
          }),
          text("x", "Hello", false),
        ]),
      ],
    });
    const output = screen.getByRole("group", { name: "Output" });
    output.scrollTop = 50;
    fireEvent.wheel(output, { deltaY: -8 });
    fireEvent.wheel(column(), { deltaY: 8 });
    await say();
    expect(column().scrollTop).toBe(1100);
  });

  /** An answer's picture opened in the viewer, while the next turn writes. */
  async function openViewer() {
    const { user } = draw({
      phase: "running",
      turns: [
        turn("t0", [text("p", "![Shot](https://example.test/shot.png)")]),
        running("t1", [text("x", "Hello", false)]),
      ],
    });
    await user.click(screen.getByRole("button", { name: /^Show picture/ }));
    const picture = screen.getByAltText<HTMLImageElement>("Shot");
    Object.defineProperty(picture, "naturalWidth", { value: 400 });
    Object.defineProperty(picture, "naturalHeight", { value: 300 });
    fireEvent.load(picture);
    fireEvent.click(picture);
    const viewer = await screen.findByRole("dialog", { name: "Shot" });
    expect(column().contains(viewer)).toBe(false);
    return viewer;
  }

  it("stays when focus lands in a picture's viewer, above the column's top", async () => {
    const viewer = await openViewer();
    const control = within(viewer).getByRole("button", { name: "Close" });
    vi.spyOn(control, "getBoundingClientRect").mockReturnValue({
      top: -50,
    } as DOMRect);
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => control.focus());
    expect(control).toHaveFocus();
    expect(control.matches(":focus-visible")).toBe(true);
    expect(latestBehindViewer()).toBeNull();
    await say();
    expect(column().scrollTop).toBe(1100);
  });

  it("stays for input in a picture's viewer, whose keys reach the column through React", async () => {
    const viewer = await openViewer();
    fireEvent.keyDown(viewer, { key: "ArrowUp" });
    fireEvent.wheel(viewer, { deltaY: -8 });
    fireEvent.touchStart(viewer, { touches: [{ clientY: 100 }] });
    fireEvent.touchMove(viewer, { touches: [{ clientY: 108 }] });
    expect(latestBehindViewer()).toBeNull();
    await say();
    expect(column().scrollTop).toBe(1100);
    // The same key on the column lets go.
    act(() => void fireEvent.keyDown(column(), { key: "ArrowUp" }));
    await say();
    expect(column().scrollTop).toBe(1100);
  });

  it("stays while a press is held in a picture's viewer", async () => {
    const viewer = await openViewer();
    fireEvent.pointerDown(viewer);
    column().scrollTop = 900;
    await say();
    expect(column().scrollTop).toBe(1100);
    expect(latestBehindViewer()).toBeNull();
    fireEvent.pointerUp(viewer);
    // The same press on the column lets go.
    fireEvent.pointerDown(column());
    column().scrollTop = 900;
    await say();
    expect(column().scrollTop).toBe(900);
    expect(latestBehindViewer()).not.toBeNull();
  });

  it("holds still while find is open, and follows again after", async () => {
    draw(TALKING);
    await openFind();
    await scrollTo(200);
    await say();
    await send("s", {
      kind: "itemUpserted",
      turnId: "t1",
      item: read("a.ts"),
    });
    expect(column().scrollTop).toBe(200);
    expect(latest()).toBeNull();
    act(() => close("escape"));
    expect(column().scrollTop).toBe(1100);
  });

  it("stays let go after find when the reader had scrolled up", async () => {
    draw(TALKING);
    await scrollTo(200);
    await openFind();
    await say();
    act(() => close("escape"));
    expect(column().scrollTop).toBe(200);
    expect(latest()).not.toBeNull();
  });
});

it("lets nothing the agent writes be drawn outside its column", () => {
  draw(TALKING);
  // jsdom paints nothing; in a browser this holds a `position: fixed` in.
  expect(column()).toHaveClass("contain-paint");
});

describe("a long turn", () => {
  const steps = (count: number) =>
    Array.from({ length: count }, (_, index) => run(`step ${index}`));
  const rows = () => [
    ...document.querySelectorAll<HTMLElement>("[data-timeline-row]"),
  ];
  const earlier = () =>
    screen.queryByRole("button", { name: "Show earlier steps" });

  it("draws its newest two hundred steps, and as many more in place", async () => {
    const { user } = draw({ turns: [turn("t1", steps(500))] });
    expect(rows()).toHaveLength(200);
    screen.getByText("Showing the newest 200 of 500 steps.");
    const first = rows()[0];
    expect(first.textContent).toContain("step 300");
    vi.spyOn(first, "getBoundingClientRect").mockImplementation(
      () => ({ top: rows()[0] === first ? 0 : 3000 }) as DOMRect,
    );
    await scrollTo(0);
    await user.click(earlier() as HTMLElement);
    expect(rows()).toHaveLength(400);
    expect(column().scrollTop).toBe(3000);
    expect(document.activeElement).toBe(rows()[0]);
    await user.click(earlier() as HTMLElement);
    expect(rows()).toHaveLength(500);
    expect(earlier()).toBeNull();
  });

  const grow = async (from: number, count: number) =>
    send(
      "s",
      ...steps(from + count)
        .slice(from)
        .map((item) => ({ kind: "itemUpserted", turnId: "t1", item }) as const),
    );

  it("lets its oldest steps go while it grows, not under a reader", async () => {
    draw({ phase: "running", turns: [running("t1", steps(250))] });
    expect(rows()).toHaveLength(200);
    await grow(250, 60);
    expect(rows()).toHaveLength(200);
    expect(rows().at(-1)?.textContent).toContain("step 309");
    await scrollTo(200);
    await grow(310, 100);
    expect(rows()).toHaveLength(300);
  });

  it("draws every step for find", async () => {
    // Find opens where there is prose to search.
    const items = [...steps(499), text("x", "Hello")];
    draw({ turns: [turn("t1", items)] });
    await openFind();
    expect(rows()).toHaveLength(500);
  });

  it("keeps the steps that were asked for when the first one joins a group", async () => {
    const reads = Array.from({ length: 3 }, (_, index) =>
      tool(`r${index}`, "search", "x", {
        status: index === 1 ? "running" : "done",
      }),
    );
    // Alone on a row while it runs, the group behind it takes it in once it settles.
    const { user } = draw({
      phase: "running",
      turns: [running("t1", [...steps(9), ...reads, ...steps(500).slice(101)])],
    });
    await user.click(earlier() as HTMLElement);
    const top = rows()[0].dataset.timelineRow;
    expect(top).toBe("r1");
    const before = rows().length;
    await send("s", {
      kind: "itemUpserted",
      turnId: "t1",
      item: { ...reads[1], status: "done" } as Item,
    });
    expect(rows()[0].dataset.timelineRow).toBe("quiet:r0");
    expect(rows().length).toBeGreaterThanOrEqual(before);
  });

  it("counts steps, of which a row can hold many", async () => {
    const reads = Array.from({ length: 5 }, (_, index) => read(`${index}.ts`));
    draw({
      turns: [turn("t1", [...steps(20), ...reads, ...steps(219).slice(20)])],
    });
    expect(rows()).toHaveLength(200);
    screen.getByText("Showing the newest 204 of 224 steps.");
  });
});

describe("a long session", () => {
  it("draws its newest thirty turns, and thirty more in place", async () => {
    const { user } = draw(longSession("s"));
    expect(blocks()).toHaveLength(30);
    screen.getByText("Showing the newest 30 of 200 turns.");
    const first = blocks()[0];
    // The turns that come in above push it down by 3000.
    vi.spyOn(first, "getBoundingClientRect").mockImplementation(
      () => ({ top: blocks()[0] === first ? 10 : 3010 }) as DOMRect,
    );
    await scrollTo(0);
    await user.click(
      screen.getByRole("button", { name: "Show earlier messages" }),
    );
    expect(blocks()).toHaveLength(60);
    expect(column().scrollTop).toBe(3000);
    expect(document.activeElement).toBe(blocks()[0]);
  });

  it("draws every turn for find, and keeps them", async () => {
    draw(longSession("s", 60));
    await openFind();
    expect(blocks()).toHaveLength(60);
    act(() => close("escape"));
    expect(blocks()).toHaveLength(60);
    expect(
      screen.queryByRole("button", { name: "Show earlier messages" }),
    ).toBeNull();
  });

  it("keeps a turn once it was drawn", async () => {
    draw(longSession("s", 30));
    await send("s", { kind: "turnStarted", turn: running("next") });
    expect(blocks()).toHaveLength(31);
  });

  it("changes nothing but the turn that streams", async () => {
    draw(longSession("s"));
    vi.mocked(useRowWindow).mockClear();
    const changed: MutationRecord[] = [];
    const observer = new MutationObserver((records) => {
      changed.push(...records);
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    for (let i = 0; i < 50; i++)
      await send("s", {
        kind: "itemDelta",
        turnId: "t199",
        itemId: "t199/b",
        field: "text",
        text: ` word${i}`,
      });
    changed.push(...observer.takeRecords());
    observer.disconnect();
    const last = blocks().at(-1);
    expect(last?.textContent).toContain("word49");
    const outside = changed.filter(({ target }) => !last?.contains(target));
    expect(changed.length).toBeGreaterThan(0);
    expect(outside).toEqual([]);
    // Nor works on another one, which the page wouldn't show.
    const drawn = vi
      .mocked(useRowWindow)
      .mock.calls.flatMap(([list]) =>
        list.map(({ key }) => key.replace("quiet:", "").split("/")[0]),
      );
    expect([...new Set(drawn)]).toEqual(["t199"]);
  });
});

describe("focus", () => {
  it("goes with a step that joins a group", async () => {
    const long = "x".repeat(90);
    const going = tool("c", "search", long, { status: "running" });
    draw({
      phase: "running",
      turns: [running("t1", [read("a"), read("b"), going])],
    });
    screen.getByRole("button", { name: /Searching/ }).focus();
    await send("s", {
      kind: "itemUpserted",
      turnId: "t1",
      item: { ...going, status: "done" } as Item,
    });
    expect(document.activeElement).toBe(
      screen.getByRole("button", {
        name: "Read a and 1 more and searched once",
      }),
    );
  });

  it("goes with an edit that folds into several, reached from the one beside it", async () => {
    const edits = ["a", "b"].map((one) => tool(one, "edit", `${one}.ts`));
    draw({ phase: "running", turns: [running("t1", edits)] });
    for (const name of ["View diff of b.ts", "View diff of a.ts"])
      await act(async () => screen.getByRole("button", { name }).focus());
    await send("s", {
      kind: "itemUpserted",
      turnId: "t1",
      item: tool("c", "edit", "c.ts"),
    });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Edited 3 files" }),
    );
  });

  it("stays where the reader put it", async () => {
    draw({
      phase: "running",
      turns: [running("t1", [run("x", { status: "running" })])],
    });
    screen.getByRole("button", { name: /Running/ }).focus();
    act(() => pane().focus());
    await send("s", {
      kind: "itemUpserted",
      turnId: "t1",
      item: read("a.ts"),
    });
    expect(document.activeElement).toBe(pane());
  });
});
