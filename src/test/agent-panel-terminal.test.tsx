import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openTerminal } from "@/features/agent/panel/SidePanel";
import {
  consumeShellFocusRequest,
  useSessionShellsStore,
} from "@/features/terminal/session-shells";
import {
  cancelTerminalFocus,
  requestTerminalFocus,
  startTerminalSession,
} from "@/features/terminal/sessions";
import { git } from "./fixtures/agent/panel-fakes";
import { draw, put, resetPanel, show } from "./fixtures/agent/panel-harness";
import { CHECKOUT, session, turn } from "./fixtures/agent/panel-sessions";
import { NO_WORKSPACE, REPO } from "./fixtures/agent/summaries";

vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  ...(await import("./fixtures/agent/panel-fakes")).git,
}));
vi.mock("@/features/terminal/sessions", async (original) => ({
  ...(await original<typeof import("@/features/terminal/sessions")>()),
  startTerminalSession: vi.fn(() => true),
  requestTerminalFocus: vi.fn(),
  cancelTerminalFocus: vi.fn(),
  disposeTerminalSession: vi.fn(async () => undefined),
}));
vi.mock("@/features/terminal/LazyTerminal", () => ({
  LazyTerminal: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="terminal">{sessionId}</div>
  ),
}));
vi.mock("@/lib/ai/sandbox", async (original) => ({
  ...(await original<typeof import("@/lib/ai/sandbox")>()),
  testContainerRunning: vi.fn(async () => false),
  stopTestContainer: vi.fn(async () => undefined),
}));

const T1 = turn("t1");
const starts = vi.mocked(startTerminalSession);
const press = (id: string) => act(async () => openTerminal(id));
const terminal = () => screen.queryByTestId("terminal")?.textContent;

beforeEach(() => {
  resetPanel();
  vi.clearAllMocks();
  for (const id of ["s", "other", "parent"]) consumeShellFocusRequest(id);
  useSessionShellsStore.setState({ shells: {} });
});
afterEach(cleanup);

describe("a host session", () => {
  beforeEach(() => {
    put(session("s", [T1]), session("other", [T1]));
  });

  it("starts nothing by showing up", async () => {
    draw("s", { tab: "terminal", strict: true });
    expect(
      screen.getByText("Start a terminal in this session's folder."),
    ).toBeInTheDocument();
    await show({ id: "other" });
    await show({ tab: "changes" });
    await show({ tab: "terminal" });
    expect(starts).not.toHaveBeenCalled();
  });

  it("starts one shell for a press on its tab, and only one", async () => {
    const { user } = draw("s", { strict: true });
    await user.click(screen.getByRole("tab", { name: "Terminal" }));
    await waitFor(() => expect(starts).toHaveBeenCalledTimes(1));
    expect(starts.mock.calls[0][1]).toEqual({
      kind: "host",
      cwd: "C:/worktrees/s",
      ports: [],
    });
    const id = terminal();
    expect(requestTerminalFocus).toHaveBeenLastCalledWith(id);
    await user.click(screen.getByRole("tab", { name: "Changes" }));
    // Leaving drops what still waits for its focus.
    expect(cancelTerminalFocus).toHaveBeenCalledWith(id);
    await user.click(screen.getByRole("tab", { name: "Terminal" }));
    expect(starts).toHaveBeenCalledTimes(1);
    expect(terminal()).toBe(id);
    // A press where it already shows brings the keyboard back to it.
    vi.mocked(requestTerminalFocus).mockClear();
    await press("s");
    expect(requestTerminalFocus).toHaveBeenCalledWith(id);
  });

  it("keeps each session's own through a switch", async () => {
    await press("s");
    draw("s", { tab: "terminal" });
    const mine = terminal();
    await show({ id: "other" });
    expect(terminal()).toBeUndefined();
    await show({ id: "s" });
    expect(terminal()).toBe(mine);
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it("doesn't take focus by coming back", async () => {
    await press("s");
    draw("s", { tab: "terminal" });
    vi.mocked(requestTerminalFocus).mockClear();
    await show({ tab: "changes" });
    await show({ tab: "terminal" });
    expect(requestTerminalFocus).not.toHaveBeenCalled();
  });

  it("restarts", async () => {
    await press("s");
    const { user } = draw("s", { tab: "terminal" });
    const before = terminal();
    await user.click(screen.getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(starts).toHaveBeenCalledTimes(2));
    expect(terminal()).not.toBe(before);
  });
});

it("names where the shell runs", async () => {
  put(session("s", [T1], { workspace: CHECKOUT }));
  await press("s");
  draw("s", { tab: "terminal" });
  expect(screen.getByText("· your checkout")).toBeInTheDocument();
  expect(starts.mock.calls[0][1].cwd).toBe(REPO);
});

it("shares its parent's shell in a side chat", async () => {
  put(session("parent", [T1]));
  put(
    session("s", [T1], {
      workspace: NO_WORKSPACE,
      links: [{ type: "sideOf", sessionId: "parent" }],
    }),
  );
  await press("parent");
  draw("s", { tab: "terminal" });
  expect(terminal()).toMatch(/^parent:/);
  await press("s");
  expect(starts).toHaveBeenCalledTimes(1);
});

it("starts its own for a side chat with a worktree of its own", async () => {
  put(session("parent", [T1]));
  put(session("s", [T1], { links: [{ type: "sideOf", sessionId: "parent" }] }));
  await press("s");
  draw("s", { tab: "terminal" });
  await waitFor(() => expect(terminal()).toMatch(/^s:/));
  expect(starts.mock.calls[0][1].cwd).toBe("C:/worktrees/s");
});

describe("a container session", () => {
  beforeEach(() => put(session("s", [T1], { isolation: "container" })));

  it("starts only once its ports are chosen", async () => {
    const { user } = draw("s");
    await user.click(screen.getByRole("tab", { name: "Terminal" }));
    expect(starts).not.toHaveBeenCalled();
    const ports = await screen.findByRole("textbox", { name: /Publish ports/ });
    await user.clear(ports);
    await user.type(ports, "5173 8080");
    await user.click(screen.getByRole("button", { name: "Open shell" }));
    await waitFor(() => expect(starts).toHaveBeenCalled());
    expect(starts.mock.calls[0][1]).toMatchObject({
      kind: "container",
      ports: ["5173", "8080"],
    });
    expect(screen.getByText("· container")).toBeInTheDocument();
    expect(screen.getByText("5173 8080")).toBeInTheDocument();
  });

  it("lists its ports behind a button too, each once, for a narrow panel", async () => {
    const { user } = draw("s", { tab: "terminal" });
    const ports = await screen.findByRole("textbox", { name: /Publish ports/ });
    await user.clear(ports);
    await user.type(ports, "5173 8080 5173");
    await user.click(screen.getByRole("button", { name: "Open shell" }));
    const trigger = await screen.findByRole("button", { name: "Ports" });
    act(() => trigger.focus());
    await user.keyboard("{Enter}");
    const list = await screen.findByRole("dialog", { name: "Requested ports" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map(({ textContent }) => textContent),
    ).toEqual(["5173", "8080"]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("stops, and hands focus to what takes its place", async () => {
    const { user } = draw("s", { tab: "terminal" });
    await user.click(await screen.findByRole("button", { name: "Open shell" }));
    await user.click(await screen.findByRole("button", { name: "Stop" }));
    expect(terminal()).toBeUndefined();
    const { activeElement } = document;
    expect(screen.getByRole("group", { name: "Terminal" })).toContainElement(
      activeElement as HTMLElement,
    );
  });
});

describe("a session without a folder", () => {
  it("kept: says so and offers no start", async () => {
    put(session("s", [T1], { kept: true }));
    const { user } = draw("s");
    await user.click(screen.getByRole("tab", { name: "Terminal" }));
    expect(
      screen.getByText(
        "Keeping this session removed its folder. Resume it to use a terminal here.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    expect(starts).not.toHaveBeenCalled();
  });

  it("gone, pressed before any pane looked: starts nothing and says so", async () => {
    git.pathIsDir.mockResolvedValue(false);
    put(session("s", [T1]));
    await press("s");
    expect(starts).not.toHaveBeenCalled();
    const { user } = draw("s");
    await user.click(screen.getByRole("tab", { name: "Terminal" }));
    await screen.findByText(/This session's folder is gone/);
    expect(starts).not.toHaveBeenCalled();
  });

  const CUT = { removingSince: 1, removingBy: "keep" } as const;
  const WHY = "Keep stopped half way. Choose Keep again to finish.";
  const side = () =>
    session("s", [T1], {
      workspace: NO_WORKSPACE,
      links: [{ type: "sideOf", sessionId: "parent" }],
    });

  it("only partly there: starts nothing, and says what Changes says", async () => {
    put(session("s", [T1], CUT));
    await press("s");
    draw("s", { tab: "terminal" });
    expect(screen.getByText(WHY)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    expect(starts).not.toHaveBeenCalled();
  });

  it("only partly there: starts none in a container either", async () => {
    put(session("s", [T1], { ...CUT, isolation: "container" }));
    draw("s", { tab: "terminal" });
    expect(screen.getByText(WHY)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open shell" })).toBeNull();
  });

  it("only partly there: starts none for its side chat", async () => {
    put(session("parent", [T1], CUT), side());
    await press("s");
    draw("s", { tab: "terminal" });
    expect(
      screen.getByText(
        "The folder of the session this chat belongs to is only partly there.",
      ),
    ).toBeInTheDocument();
    expect(starts).not.toHaveBeenCalled();
  });

  it("only partly there by the time it was looked for: starts nothing", async () => {
    let there: (is: boolean) => void = () => undefined;
    git.pathIsDir.mockReturnValue(
      new Promise((resolve) => {
        there = resolve;
      }),
    );
    put(session("s", [T1]));
    await press("s");
    put(session("s", [T1], CUT));
    await act(async () => there(true));
    expect(starts).not.toHaveBeenCalled();
  });

  it("only partly there under a shell: keeps it, and holds Restart", async () => {
    put(session("s", [T1]));
    await press("s");
    put(session("s", [T1], CUT));
    const { user } = draw("s", { tab: "terminal" });
    expect(terminal()).toBeDefined();
    const restart = screen.getByRole("button", { name: "Restart" });
    expect(restart).toHaveAccessibleDescription(WHY);
    await user.click(restart);
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it("gone since the pane looked: Start says so instead", async () => {
    put(session("s", [T1]));
    const { user } = draw("s", { tab: "terminal" });
    const start = await screen.findByRole("button", { name: "Start" });
    git.pathIsDir.mockResolvedValue(false);
    await user.click(start);
    await screen.findByText(/This session's folder is gone/);
    expect(starts).not.toHaveBeenCalled();
  });

  it("gone under a shell: keeps it, and holds Restart", async () => {
    put(session("s", [T1]));
    await press("s");
    git.pathIsDir.mockResolvedValue(false);
    const { user } = draw("s", { tab: "terminal" });
    const [note] = await screen.findAllByText(/This session's folder is gone/);
    // Nothing on the page offers it for a session that wasn't kept.
    expect(note).not.toHaveTextContent("Resume");
    expect(terminal()).toBeDefined();
    const restart = screen.getByRole("button", { name: "Restart" });
    expect(restart).toHaveAccessibleDescription(
      /^This session's folder is gone/,
    );
    await user.click(restart);
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it("starts anyway when the folder can't be checked", async () => {
    git.pathIsDir.mockRejectedValue(new Error("no answer"));
    put(session("s", [T1]));
    await press("s");
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it("gone: says so, and a press starts nothing", async () => {
    git.pathIsDir.mockResolvedValue(false);
    put(session("s", [T1]));
    draw("s", { tab: "terminal" });
    await waitFor(() =>
      expect(
        screen.getByText(/This session's folder is gone/),
      ).toBeInTheDocument(),
    );
    await press("s");
    expect(starts).not.toHaveBeenCalled();
  });
});
