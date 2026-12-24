// The conversation of the selected session: when it counts as looked at, and how the
// keyboard gets into it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentScreen } from "@/features/agent/AgentScreen";
import type { SessionSummary } from "@/features/agent/contract";
import { Timeline } from "@/features/agent/conversation/Timeline";
import { pickSession } from "@/features/agent/list/pick";
import type { SidePanelProps } from "@/features/agent/panel/SidePanel";
import { ensureWatching, useAgentStore } from "@/features/agent/store";
import { openSession } from "@/features/agent/store/entry";
import { startNotifying } from "@/features/agent/store/news";
import { TabPanel } from "@/features/repository/TabPanel";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { useUiStore } from "@/lib/stores/ui";
import { drawPart, resetScreen } from "./fixtures/agent/session-harness";
import { running, text } from "./fixtures/agent/session-turns";
import {
  callsOf,
  channelOf,
  emit,
  fake,
  settle,
} from "./fixtures/agent/store-harness";
import {
  asking,
  NO_WORKSPACE,
  NOW,
  REPO,
  summary,
  working,
} from "./fixtures/agent/summaries";

const { size, told } = vi.hoisted(() => ({
  size: { width: 1200, set: undefined as (() => void) | undefined },
  told: vi.fn(),
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: told }));
vi.mock("@/features/terminal/session-shells", () => ({}));
vi.mock("@/features/agent/composer/Composer", async () => {
  const { Box } = await import("./fixtures/agent/session-harness");
  return { Composer: () => <Box /> };
});
vi.mock("@/features/agent/panel/SidePanel", () => ({
  openTerminal: () => undefined,
  SidePanel: ({ onToggleMaximized }: SidePanelProps) => (
    <button type="button" onClick={onToggleMaximized}>
      Maximize
    </button>
  ),
}));
vi.mock("@/lib/use-container-width", async () => {
  const { useReducer } = await import("react");
  const ref = () => undefined;
  return {
    useContainerWidth: () => {
      const [, redraw] = useReducer((n: number) => n + 1, 0);
      size.set = redraw;
      return [ref, size.width];
    },
  };
});

let stopNotifying: () => void;
const client = new QueryClient();
const inClient = (part: ReactNode) => (
  <QueryClientProvider client={client}>{part}</QueryClientProvider>
);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  resetScreen();
  size.width = 1200;
  told.mockClear();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  fake.answers = { watch: undefined };
  void ensureWatching();
  await settle();
  emit({ kind: "all", summaries: [] });
  emit({ kind: "all", summaries: [working("a"), working("b")] });
  stopNotifying = startNotifying();
});
afterEach(() => {
  stopNotifying();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const select = (id: string) =>
  act(async () => {
    useAgentStore.getState().setActive(id);
    await settle();
    if (!useAgentStore.getState().open[id])
      await channelOf(id).open({
        seq: 5,
        turns: [running("t1", [text("x", "A long answer", false)])],
      });
    await settle();
  });
const finishes = (id: string, change: Partial<SessionSummary> = {}) =>
  act(async () => {
    emit({
      kind: "upserted",
      summary: summary(id, {
        last: { outcome: "done", endedAt: NOW + 1, access: "edit" },
        unread: true,
        ...change,
      }),
    });
    await settle();
  });
/** The sessions that were marked as seen. */
const marked = () => callsOf("configureSession").map(({ args }) => args[0]);
const news = () => told.mock.calls.length;
const maximize = () =>
  act(() => screen.getByRole("button", { name: "Maximize" }).click());
const resize = (width: number) =>
  act(() => {
    size.width = width;
    size.set?.();
  });
const toggleChanges = () =>
  act(async () => void dispatchAction("agent-toggle-view"));

describe("an answer that arrives", () => {
  const draw = async () => {
    await select("a");
    return drawPart(<AgentScreen repoPath={REPO} />);
  };

  it("is seen while the conversation shows, beside a panel too", async () => {
    await draw();
    await finishes("a");
    expect(marked()).toEqual(["a"]);
    expect(news()).toBe(0);
  });

  it("isn't seen behind a maximized panel, and is told, until it shows", async () => {
    await draw();
    maximize();
    await finishes("a");
    expect(marked()).toEqual([]);
    expect(news()).toBe(1);
    maximize();
    expect(marked()).toEqual(["a"]);
  });

  it("isn't seen behind another pane of a narrow window", async () => {
    await draw();
    resize(700);
    await toggleChanges();
    await finishes("a");
    expect(marked()).toEqual([]);
    expect(news()).toBe(1);
    await toggleChanges();
    expect(marked()).toEqual(["a"]);
  });

  it("isn't seen when its session is picked while the panel covers it", async () => {
    await draw();
    await finishes("b");
    maximize();
    await select("b");
    expect(marked()).toEqual([]);
    maximize();
    expect(marked()).toEqual(["b"]);
  });

  it("isn't seen when that session was picked from one that no panel covers", async () => {
    emit({
      kind: "upserted",
      summary: working("a", { workspace: NO_WORKSPACE }),
    });
    await select("b");
    drawPart(<AgentScreen repoPath={REPO} />);
    maximize();
    await select("a");
    expect(screen.queryByRole("button", { name: "Maximize" })).toBeNull();
    await finishes("b");
    await select("b");
    expect(marked()).toEqual([]);
  });

  it("is seen on the way back from another tab, not while there", async () => {
    await select("a");
    const page = (active: boolean) => (
      <TabPanel active={active}>
        <AgentScreen repoPath={REPO} />
      </TabPanel>
    );
    const { rerender } = render(inClient(page(true)));
    act(() => useUiStore.setState({ repoTab: "history" }));
    rerender(inClient(page(false)));
    await finishes("a");
    expect(marked()).toEqual([]);
    expect(news()).toBe(1);
    act(() => useUiStore.setState({ repoTab: "agent" }));
    rerender(inClient(page(true)));
    expect(marked()).toEqual(["a"]);
  });
});

describe("a conversation behind another pane", () => {
  const covers = {
    "a maximized panel": async () => maximize(),
    "another pane of a narrow window": async () => {
      resize(700);
      await toggleChanges();
    },
  };
  const cover = async (by: keyof typeof covers) => {
    await select("a");
    drawPart(<AgentScreen repoPath={REPO} />);
    await covers[by]();
    expect(conversation()).not.toBeVisible();
  };
  const conversation = () =>
    document.querySelector<HTMLElement>("[data-agent-conversation]");
  const pick = (id: string) =>
    act(async () => {
      pickSession(id);
      await settle();
    });
  const both = Object.keys(covers) as (keyof typeof covers)[];

  it.each(both)("comes forward by its notification: %s", async (by) => {
    await cover(by);
    await finishes("a");
    await act(async () => void (await openSession("a")));
    expect(conversation()).toBeVisible();
    expect(marked()).toEqual(["a"]);
  });

  it.each(both)("comes forward by its row with news: %s", async (by) => {
    await cover(by);
    await pick("a");
    expect(conversation()).not.toBeVisible();
    await finishes("a");
    await pick("a");
    expect(conversation()).toBeVisible();
    expect(marked()).toEqual(["a"]);
  });

  it("comes forward by its row when it asks something", async () => {
    await cover("a maximized panel");
    await act(async () => {
      emit({ kind: "upserted", summary: asking("a") });
      await settle();
    });
    await pick("a");
    expect(conversation()).toBeVisible();
  });

  it("stays there for a side chat, which the panel shows", async () => {
    await cover("a maximized panel");
    await act(async () => {
      emit({
        kind: "upserted",
        summary: summary("chat", {
          workspace: NO_WORKSPACE,
          links: [{ type: "sideOf", sessionId: "a" }],
        }),
      });
      await settle();
    });
    await act(async () => void (await openSession("chat")));
    expect(conversation()).not.toBeVisible();
  });

  it("says in the narrow strip that it has an answer", async () => {
    await cover("another pane of a narrow window");
    const tab = () => screen.getByRole("tab", { name: /^Conversation/ });
    expect(tab()).toHaveAccessibleName("Conversation");
    await finishes("a");
    expect(tab()).toHaveAccessibleName("Conversation Unread");
    await toggleChanges();
    expect(tab()).toHaveAccessibleName("Conversation");
  });
});

describe("a session that says Not committed", () => {
  const LEFT = { notCommitted: "This turn left conflicts in 1 file." };
  const counted = () => callsOf("recountSession").map(({ args }) => args[0]);
  const wait = (ms: number) =>
    act(async () => {
      vi.advanceTimersByTime(ms);
      await settle();
    });
  const report = (...summaries: SessionSummary[]) =>
    act(async () => {
      for (const one of summaries) emit({ kind: "upserted", summary: one });
      await settle();
    });
  const draw = (active = true) =>
    inClient(
      <TabPanel active={active}>
        <AgentScreen repoPath={REPO} />
      </TabPanel>,
    );

  it("is counted again while it is on screen and at rest, and no longer", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval"],
      now: NOW,
    });
    await report(summary("a"), summary("b", LEFT));
    await select("a");
    const { rerender } = render(draw());
    await wait(60_000);
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(counted()).toEqual([]);

    await report(working("a", LEFT));
    await wait(60_000);
    expect(counted()).toEqual([]);
    await report(summary("a", LEFT));
    expect(counted()).toEqual(["a"]);
    // The terminal has the focus while the user commits there.
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await wait(14_999);
    expect(counted()).toHaveLength(1);
    await wait(1);
    expect(counted()).toHaveLength(2);
    await act(async () => {
      await callsOf("recountSession")[0].reject();
    });
    await wait(15_000);
    expect(counted()).toHaveLength(3);
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(counted()).toHaveLength(4);

    rerender(draw(false));
    await wait(60_000);
    expect(counted()).toHaveLength(4);
    rerender(draw());
    expect(counted()).toHaveLength(5);
    await select("b");
    expect(counted().slice(5)).toEqual(["b"]);
    await select("a");
    await report(summary("a"));
    const before = counted().length;
    await wait(60_000);
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(counted()).toHaveLength(before);
  });
});

describe("the conversation's scroll area", () => {
  it.each([
    [undefined, {}, "Conversation"],
    ["b", { side: { parentId: "b" } }, "Side chat"],
  ])(
    "takes the focus by Tab, under its name (%s)",
    async (asideOf, about, name) => {
      await select("a");
      act(() =>
        useAgentStore.setState(({ summaries }) => ({
          summaries: { ...summaries, a: { ...summaries.a, ...about } },
        })),
      );
      const { user } = drawPart(
        <>
          <button type="button">Before</button>
          <Timeline sessionId="a" asideOf={asideOf} />
          <button type="button">After</button>
        </>,
      );
      act(() => screen.getByRole("button", { name: "Before" }).focus());
      await user.tab();
      const column = screen.getByRole("region", { name });
      expect(column).toHaveFocus();
      expect(column).toHaveClass("overflow-y-auto");
      await user.tab();
      expect(screen.getByRole("button", { name: "After" })).toHaveFocus();
      await user.tab({ shift: true });
      expect(column).toHaveFocus();
    },
  );
});
