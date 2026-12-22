import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { GitDesktopAsServer } from "@/features/settings/mcp/GitDesktopAsServer";
import { copyText } from "@/lib/clipboard";
import {
  pathLauncherInstall,
  pathLauncherRemove,
  pathLauncherStatus,
} from "@/lib/git/api";
import { unmockedCommands } from "./setup";

const LAUNCHER = "C:/launcher/gitdesktop-mcp.exe";

vi.mock("@/lib/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/clipboard")>()),
  copyText: vi.fn(),
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  mcpLauncherPath: vi.fn(async () => LAUNCHER),
  mcpGlobalStatus: vi.fn(async () => ({})),
  pathLauncherStatus: vi.fn(async () => ({
    onPath: false,
    managed: false,
    warning: null,
    note: null,
  })),
  pathLauncherInstall: vi.fn(),
  pathLauncherRemove: vi.fn(),
}));

afterAll(() => expect(unmockedCommands).toEqual([]));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function openDisclosure(user: ReturnType<typeof userEvent.setup>) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <GitDesktopAsServer repoPath="C:/repo" />
    </QueryClientProvider>,
  );
  await user.click(
    screen.getByRole("button", { name: /Use GitDesktop as an MCP server/ }),
  );
  return client;
}

/** Opens the disclosure, waits for the launcher path, presses Copy. */
async function pressCopy(user = userEvent.setup()) {
  await openDisclosure(user);
  // Copy is held until the launcher path resolves into the snippet.
  await screen.findByText(new RegExp(LAUNCHER));
  await user.click(screen.getByRole("button", { name: /^Copy$/ }));
  // Let the awaited copy settle before the caller reads the button.
  await act(() => Promise.resolve());
  return user;
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("GitDesktopAsServer Copy", () => {
  it("shows Copied after a copy that landed", async () => {
    vi.mocked(copyText).mockResolvedValue(true);
    await pressCopy();
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Copied/ })).toBeTruthy();
  });

  it("never shows Copied after a copy that failed", async () => {
    vi.mocked(copyText).mockResolvedValue(false);
    await pressCopy();
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /Copied/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Copy$/ })).toBeTruthy();
  });

  it("keeps Copied for the full window after a second copy", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(copyText).mockResolvedValue(true);
    const user = await pressCopy(
      userEvent.setup({ advanceTimers: vi.advanceTimersByTime }),
    );
    await advance(1000);
    await user.click(screen.getByRole("button", { name: /^Cop(y|ied)$/ }));
    await act(() => Promise.resolve());
    expect(copyText).toHaveBeenCalledTimes(2);
    await advance(700);
    expect(screen.queryByRole("button", { name: /Copied/ })).not.toBeNull();
    await advance(900);
    expect(screen.queryByRole("button", { name: /Copied/ })).toBeNull();
  });
});

describe("GitDesktopAsServer command-line launcher", () => {
  it("says why the PATH couldn't be read, until an Add answers", async () => {
    vi.mocked(pathLauncherStatus).mockRejectedValueOnce({
      kind: "invalidArgument",
      message: "invalid argument: PATH can't be read.",
    });
    vi.mocked(pathLauncherInstall).mockResolvedValue({
      onPath: true,
      managed: true,
      target: "C:/launcher",
      warning: null,
      note: null,
    });
    const user = userEvent.setup();
    await openDisclosure(user);
    const line = await screen.findByText(
      /^Couldn't check the command-line launcher\./,
    );
    expect(line.textContent).toBe(
      "Couldn't check the command-line launcher. PATH can't be read.",
    );
    // Its reason can hold a path with nowhere to break.
    expect(line).toHaveClass("wrap-anywhere");
    expect(screen.getByText(/runnable from any terminal/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Add to PATH" }));
    await screen.findByText("gitdesktop-mcp is on your PATH");
    expect(
      screen.queryByText(/^Couldn't check the command-line launcher/),
    ).toBeNull();
  });

  it("keeps the removed state when an older status read answers late", async () => {
    const status = (installed: boolean) => ({
      onPath: installed,
      managed: installed,
      target: "C:/launcher",
      warning: null,
      note: null,
    });
    let answerLate!: (answer: ReturnType<typeof status>) => void;
    const late = new Promise<ReturnType<typeof status>>((resolve) => {
      answerLate = resolve;
    });
    vi.mocked(pathLauncherStatus)
      .mockResolvedValueOnce(status(true))
      .mockReturnValueOnce(late);
    vi.mocked(pathLauncherRemove).mockResolvedValue(status(false));
    const user = userEvent.setup();
    const client = await openDisclosure(user);
    const remove = await screen.findByRole("button", { name: "Remove" });
    const reads = vi.mocked(pathLauncherStatus).mock.calls.length;
    act(() => {
      void client.refetchQueries({ queryKey: ["path-launcher-status"] });
    });
    expect(pathLauncherStatus).toHaveBeenCalledTimes(reads + 1);

    await user.click(remove);
    await screen.findByRole("button", { name: "Add to PATH" });
    await act(async () => {
      answerLate(status(true));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByRole("button", { name: "Add to PATH" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });
});
