import { act, screen, waitFor } from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Snapshot } from "@/features/agent/contract";
import { Timeline } from "@/features/agent/conversation/Timeline";
import { DOCKED_CONTENT_MIN_PX } from "@/features/agent/pickers/AgentPickers";
import { setPainterForTests } from "@/features/find/find-store";
import {
  dispatchAction,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import {
  drawPart,
  put,
  resetScreen,
  send,
} from "./fixtures/agent/session-harness";
import {
  prompt,
  read,
  running,
  text,
  turn,
} from "./fixtures/agent/session-turns";
import { NOW } from "./fixtures/agent/summaries";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/terminal/session-shells", () => ({}));
// jsdom can't paint a match.
vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: () => true,
}));
// Windows off, so the native find-key guard never prevents a watched chord.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return false;
  },
}));

const painted: string[][] = [];
/** The list's own filter, which the chord goes to outside the conversation. */
const toList = vi.fn();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  resetScreen();
  painted.length = 0;
  toList.mockClear();
  setPainterForTests(() => ({
    paint: (all) => painted.push(all.map((range) => range.toString())),
    clear: () => undefined,
  }));
});
afterEach(() => vi.useRealTimers());
afterAll(() => setPainterForTests(null));

function Host() {
  useHotkeysListener();
  useHotkeyAction("focus-filter", toList);
  return (
    <Timeline sessionId="s" onViewDiff={vi.fn()} onOpenSubagents={vi.fn()} />
  );
}
function draw(state: Partial<Snapshot>) {
  put("s", state);
  return drawPart(<Host />);
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const field = () => screen.getByRole("textbox", { name: "Find" });
const pane = () =>
  document.querySelector("[data-agent-timeline]") as HTMLElement;
const found = () => painted.at(-1) ?? [];
const open = () => act(async () => void dispatchAction("find-in-page"));

const TALK = [
  turn("t0", [read("src/zebra.ts"), text("x", "The zebra owns the cache.")], {
    prompt: prompt("Please find the unicorn"),
  }),
];

describe("find in a conversation", () => {
  it("stands at the top of the conversation and takes the focus", async () => {
    draw({ turns: TALK });
    await open();
    expect(pane().firstElementChild).toContainElement(bar());
    expect(field()).toHaveFocus();
  });

  it("keeps the conversation's least height with its row on top", async () => {
    draw({ turns: TALK });
    expect(pane().style.minHeight).toBe(`${DOCKED_CONTENT_MIN_PX}px`);
    await open();
    expect(pane().style.minHeight).toBe(`${DOCKED_CONTENT_MIN_PX + 40}px`);
  });

  it("searches what the agent wrote, not prompts or steps", async () => {
    const { user } = draw({ turns: TALK });
    await open();
    await user.type(field(), "zebra");
    expect(found()).toEqual(["zebra"]);
    await user.clear(field());
    await user.type(field(), "unicorn");
    expect(found()).toEqual([]);
  });

  it("counts on while the agent writes", async () => {
    const { user } = draw({
      phase: "running",
      turns: [running("t1", [text("x", "One zebra.", false)])],
    });
    await open();
    await user.type(field(), "zebra");
    expect(found()).toEqual(["zebra"]);
    const before = bar()?.textContent;
    await send("s", {
      kind: "itemDelta",
      turnId: "t1",
      itemId: "x",
      field: "text",
      text: " Another zebra.",
    });
    await waitFor(() => expect(found()).toEqual(["zebra", "zebra"]));
    expect(bar()?.textContent).not.toBe(before);
  });

  it("opens on the filter's keys inside the conversation, and closes on Escape", async () => {
    const { user } = draw({ turns: TALK });
    act(() => pane().focus());
    await user.keyboard("{Control>}f{/Control}");
    expect(field()).toHaveFocus();
    expect(toList).not.toHaveBeenCalled();
    act(() => pane().focus());
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
  });
});
