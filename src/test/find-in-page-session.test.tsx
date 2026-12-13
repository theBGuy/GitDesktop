import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { SessionConversation } from "@/features/sessions/SessionConversation";
import type { AgentSession, SessionTurn } from "@/features/sessions/store";
import type { TranscriptSegment } from "@/lib/ai/agent";
import {
  dispatchAction,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));

// Windows off, so the native find-key guard never prevents a watched chord.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return false;
  },
}));

// The sessions store hydrates from disk on first use.
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));

// The real composer renders below the conversation; its container probe is
// stubbed so it spawns nothing.
vi.mock("@/lib/ai/sandbox-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox-queries")>()),
  useContainerStatus: () => ({ data: undefined, isError: false }),
}));

vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (path: string) => path,
  repoIdentityStrict: async (path: string) => path,
}));
vi.mock("@/lib/git/api/repo-files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api/repo-files")>()),
  readAgentCommands: async () => [],
}));

// jsdom implements no scrollIntoView; the composer's `/` menu calls it.
Element.prototype.scrollIntoView ??= () => undefined;

const painted: string[][] = [];

function turn(prompt: string, segments: TranscriptSegment[]): SessionTurn {
  return {
    prompt,
    narration: segments.map((s) => (s.type === "text" ? s.text : "")).join(""),
    status: "done",
    statusText: "",
    segments,
    commitHash: null,
    costUsd: null,
    error: null,
  };
}

function session(turns: SessionTurn[], id = "s1"): AgentSession {
  return {
    id,
    repoPath: "C:/repo",
    worktreePath: "C:/repo-wt",
    branch: "gd/session/s1",
    base: "abc",
    headHash: "abc",
    claudeSessionId: "c1",
    model: "",
    effort: "",
    isolation: "worktree",
    agent: "claude",
    running: false,
    kept: false,
    turns,
  } as AgentSession;
}

/** The session mid-stream: running, its last turn still running. */
function streaming(turns: SessionTurn[]): AgentSession {
  const last = turns.at(-1) as SessionTurn;
  return {
    ...session([...turns.slice(0, -1), { ...last, status: "running" }]),
    running: true,
  };
}

const TURNS = [
  turn("Please find the unicorn", [
    { type: "text", text: "The zebra module owns the cache." },
    { type: "tool", tool: "read", target: "src/zebra.ts" },
    { type: "note", text: "a quokka note" },
  ]),
];

/** A live list-filter handler, as SessionList mounts: with it, no document
 *  fallback opens find, so only the pane arm can. */
const filterFocused = vi.fn();

function Host({ s }: { s: AgentSession }) {
  useHotkeysListener();
  useHotkeyAction("focus-filter", filterFocused);
  return <SessionConversation session={s} repoPath="C:/repo" terminalOpen />;
}

function renderSession(s = session(TURNS)) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <Host s={s} />
    </QueryClientProvider>,
  );
  const rerender = (next: AgentSession) =>
    view.rerender(
      <QueryClientProvider client={client}>
        <Host s={next} />
      </QueryClientProvider>,
    );
  return { user: userEvent.setup(), rerender };
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const field = () => screen.getByRole("textbox", { name: "Find" });
const prompt = () =>
  screen.getByRole("textbox", { name: "Reply to the agent" });
const lastPaint = () => painted.at(-1) ?? [];

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(highlightsSupported).mockReturnValue(true);
  painted.length = 0;
  filterFocused.mockClear();
  setPainterForTests(() => ({
    paint: (all) => painted.push(all.map((r) => r.toString())),
    clear: vi.fn(),
  }));
});

afterEach(() => {
  resetFindStoreForTests();
  setPainterForTests(null);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("find in an agent session's conversation", () => {
  it("the row is the pane root's first child, above the scroller and the composer", async () => {
    renderSession();
    act(() => {
      dispatchAction("find-in-page");
    });
    const row = bar()?.parentElement as HTMLElement;
    const pane = row.parentElement as HTMLElement;
    expect(pane.firstElementChild).toBe(row);
    expect(pane).toHaveAttribute("tabindex", "-1");
    expect(pane.contains(prompt())).toBe(true);
    const scroller = row.nextElementSibling as HTMLElement;
    expect(scroller.textContent).toContain("zebra module");
    expect(document.activeElement).toBe(field());
  });

  it("the filter chord in the prompt box opens find, and the agent's prose paints", async () => {
    const { user } = renderSession();
    await user.click(prompt());
    await user.keyboard("{Control>}f{/Control}");
    expect(bar()).not.toBeNull();
    expect(filterFocused).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field());
    await user.type(field(), "zebra");
    expect(lastPaint()).toEqual(["zebra"]);
  });

  it("the prompt, tool rows and notes are not searched", async () => {
    const { user, rerender } = renderSession();
    act(() => {
      dispatchAction("find-in-page");
    });
    await user.type(field(), "unicorn");
    expect(lastPaint()).toEqual([]);
    await user.clear(field());
    await user.type(field(), "quokka");
    expect(lastPaint()).toEqual([]);
    // Control: the same word in the agent's prose is found.
    rerender(
      session([
        turn("Please find the unicorn", [
          { type: "text", text: "A unicorn and a quokka." },
        ]),
      ]),
    );
    await waitFor(() => expect(lastPaint()).toEqual(["quokka"]));
  });

  it("Escape that closes the real composer's / menu leaves the bar open", async () => {
    const { user } = renderSession();
    act(() => {
      dispatchAction("find-in-page");
    });
    await user.click(prompt());
    await user.keyboard("/");
    expect(prompt()).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{Escape}");
    expect(prompt()).toHaveAttribute("aria-expanded", "false");
    expect(bar()).not.toBeNull();
    // Control: with the menu closed the same key closes the bar.
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
  });

  it("a text segment streamed in under the open bar re-counts", async () => {
    const { user, rerender } = renderSession(streaming(TURNS));
    act(() => {
      dispatchAction("find-in-page");
    });
    await user.type(field(), "zebra");
    expect(lastPaint()).toEqual(["zebra"]);
    const paints = painted.length;
    const countBefore = bar()?.textContent;
    rerender(
      streaming([
        turn("Please find the unicorn", [
          ...(TURNS[0].segments ?? []),
          { type: "text", text: " Another zebra appears." },
        ]),
      ]),
    );
    await waitFor(() => expect(lastPaint()).toEqual(["zebra", "zebra"]));
    expect(painted.length).toBeGreaterThan(paints);
    expect(bar()?.textContent).not.toBe(countBefore);
  });

  it("output streamed in under the open bar does not move the reader; closing resumes following", async () => {
    const { user, rerender } = renderSession(streaming(TURNS));
    act(() => {
      dispatchAction("find-in-page");
    });
    const row = bar()?.parentElement as HTMLElement;
    const scroller = row.nextElementSibling?.firstElementChild as HTMLElement;
    let top = 300;
    let height = 1000;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => height,
    });
    const grow = (text: string) => {
      height += 200;
      rerender(
        streaming([
          turn("Please find the unicorn", [
            ...(TURNS[0].segments ?? []),
            { type: "text", text },
          ]),
        ]),
      );
    };
    grow(" More.");
    expect(top).toBe(300);
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    // Control: with the bar closed the next delta follows to the bottom.
    grow(" More and more.");
    expect(top).toBe(height);
  });

  it("streaming that ends under the open bar: closing brings the reader to the final reply", async () => {
    const { user, rerender } = renderSession(streaming(TURNS));
    act(() => {
      dispatchAction("find-in-page");
    });
    const row = bar()?.parentElement as HTMLElement;
    const scroller = row.nextElementSibling?.firstElementChild as HTMLElement;
    let top = 300;
    let height = 1000;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => height,
    });
    height += 400;
    const done = [
      turn("Please find the unicorn", [
        ...(TURNS[0].segments ?? []),
        { type: "text", text: " The final reply." },
      ]),
    ];
    rerender(session(done));
    expect(top).toBe(300);
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    // No delta follows the close: the close itself resumes following.
    expect(top).toBe(height);
    expect(screen.queryByRole("button", { name: "Latest" })).toBeNull();
  });

  it("a reader not following when the bar opened stays put when it closes", async () => {
    const { user, rerender } = renderSession(streaming(TURNS));
    const scroller = document.querySelector(".overflow-y-auto") as HTMLElement;
    let top = 100;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => 2000,
    });
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      get: () => 500,
    });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    act(() => {
      dispatchAction("find-in-page");
    });
    rerender(session(TURNS));
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(top).toBe(100);
  });

  it("a reveal that reaches the bottom never re-arms following for a reader who wasn't", async () => {
    const { user, rerender } = renderSession(streaming(TURNS));
    const scroller = document.querySelector(".overflow-y-auto") as HTMLElement;
    let top = 100;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => 2000,
    });
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      get: () => 500,
    });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    act(() => {
      dispatchAction("find-in-page");
    });
    // A match revealed at the bottom of the column.
    top = 1500;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    rerender(session(TURNS));
    expect(top).toBe(1500);
    expect(screen.getByRole("button", { name: "Latest" })).toBeInTheDocument();
  });

  // The bar's row takes 40px: removing it grows the viewport, and the browser
  // clamps a scroll at the old bottom, which fires a scroll event of its own.
  const clampedColumn = (start: number) => {
    const scroller = document.querySelector(".overflow-y-auto") as HTMLElement;
    const view = () => (bar() ? 500 : 540);
    const state = { top: start };
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => Math.min(state.top, 2000 - view()),
      set: (v: number) => {
        state.top = v;
      },
    });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => 2000,
    });
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      get: view,
    });
    const scroll = (to?: number) => {
      if (to !== undefined) state.top = to;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
    };
    return { scroller, state, scroll };
  };

  it("the scroll the bar's removal fires never re-arms following for a reader who wasn't", async () => {
    const { user, rerender } = renderSession(streaming(TURNS));
    const { state, scroll } = clampedColumn(100);
    scroll();
    act(() => {
      dispatchAction("find-in-page");
    });
    // The reader scrolls to the bottom under the open bar.
    scroll(1500);
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    // The removal's clamp: 1500 becomes the new bottom, 1460.
    scroll();
    rerender(session(TURNS));
    expect(state.top).toBe(1500);
    expect(screen.getByRole("button", { name: "Latest" })).toBeInTheDocument();
    // Control: a scroll of the reader's own after the close still counts.
    scroll(1400);
    scroll(1460);
    expect(screen.queryByRole("button", { name: "Latest" })).toBeNull();
  });

  it("Latest clicked under the open bar is the reader's choice: closing follows", async () => {
    const { user, rerender } = renderSession(streaming(TURNS));
    const { scroller, state, scroll } = clampedColumn(100);
    scroller.scrollTo = ((opts: ScrollToOptions) => {
      state.top = opts.top ?? state.top;
    }) as typeof scroller.scrollTo;
    scroll();
    act(() => {
      dispatchAction("find-in-page");
    });
    await user.click(screen.getByRole("button", { name: "Latest" }));
    act(() => {
      scroller.dispatchEvent(new Event("scrollend"));
    });
    // A match revealed above, under the bar.
    scroll(300);
    await user.click(field());
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(state.top).toBe(2000);
    scroll();
    expect(screen.queryByRole("button", { name: "Latest" })).toBeNull();
    // The next delta follows.
    state.top = 0;
    rerender(session(TURNS));
    expect(state.top).toBe(2000);
  });

  // The pane root holds the scroller's wrapper; Latest leaves with its click.
  const scrolledUp = () => {
    const { scroller, state, scroll } = clampedColumn(100);
    scroller.scrollTo = ((opts: ScrollToOptions) => {
      state.top = opts.top ?? state.top;
    }) as typeof scroller.scrollTo;
    scroll();
    return scroller.parentElement?.parentElement as HTMLElement;
  };

  it("Latest clicked with find open keeps focus in the pane, so Escape still closes the bar", async () => {
    const { user } = renderSession(streaming(TURNS));
    const pane = scrolledUp();
    act(() => {
      dispatchAction("find-in-page");
    });
    await user.type(field(), "zebra");
    await user.click(screen.getByRole("button", { name: "Latest" }));
    expect(document.activeElement).toBe(pane);
    expect(pane).toHaveAttribute("tabindex", "-1");
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
  });

  it("Latest clicked with find closed leaves focus on the pane root", async () => {
    const { user } = renderSession(streaming(TURNS));
    const pane = scrolledUp();
    await user.click(screen.getByRole("button", { name: "Latest" }));
    expect(document.activeElement).toBe(pane);
    expect(document.activeElement).not.toBe(document.body);
  });
});
