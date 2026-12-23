import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { GitDesktopAsServer } from "@/features/settings/mcp/GitDesktopAsServer";
import { copyText } from "@/lib/clipboard";
import {
  mcpGlobalInstall,
  mcpJsonWrite,
  mcpLauncherPath,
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
  mcpJsonWrite: vi.fn(async () => ({ written: true, existed: false })),
  mcpGlobalInstall: vi.fn(async () => ({ written: true, existed: false })),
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

async function openDisclosure(
  user: ReturnType<typeof userEvent.setup>,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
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

  it("reopened, waits for the path again and never copies one that is gone", async () => {
    let gone!: (e: Error) => void;
    vi.mocked(copyText).mockResolvedValue(true);
    const user = await pressCopy();
    expect(copyText).toHaveBeenCalledTimes(1);
    vi.mocked(mcpLauncherPath).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        gone = reject;
      }),
    );
    const disclosure = screen.getByRole("button", {
      name: /Use GitDesktop as an MCP server/,
    });
    await user.click(disclosure);
    await user.click(disclosure);
    const copy = () => screen.getByRole("button", { name: /^Cop(y|ied)$/ });
    await user.click(copy());
    expect(copy(), "asking").toHaveAttribute("aria-disabled", "true");
    await act(async () => gone(new Error("the AppImage is gone")));
    expect(await screen.findAllByText(/the AppImage is gone/)).not.toEqual([]);
    await user.click(copy());
    expect(copy(), "gone").toHaveAttribute("aria-disabled", "true");
    expect(copyText).toHaveBeenCalledTimes(1);
  });

  it.each([
    { entry: "personal", shareable: false },
    { entry: "shareable", shareable: true },
  ])(
    "shows, copies, writes and installs the $entry command only while it is usable",
    async ({ shareable }) => {
      vi.mocked(copyText).mockClear().mockResolvedValue(true);
      const user = userEvent.setup();
      await openDisclosure(user);
      await screen.findByText(new RegExp(LAUNCHER));
      if (shareable)
        await user.click(
          screen.getByRole("checkbox", { name: "Shareable entry" }),
        );

      const preview = () => screen.getByText(/"mcpServers"/).textContent ?? "";
      /** Reads the preview, presses every control that emits a config, and holds
       *  what each one sent to it. The client installs always embed the path. */
      const expectEmitted = async (path: string | null, state: string) => {
        const command = shareable
          ? "${GITDESKTOP_BIN:-gitdesktop-mcp}"
          : (path ?? "…");
        const shown = preview();
        expect(JSON.parse(shown).mcpServers.gitdesktop.command, state).toBe(
          command,
        );
        vi.mocked(copyText).mockClear();
        await user.click(screen.getByRole("button", { name: /^Cop(y|ied)$/ }));
        await act(() => Promise.resolve());
        expect(vi.mocked(copyText).mock.calls, state).toEqual(
          command === "…" ? [] : [[shown]],
        );

        vi.mocked(mcpJsonWrite).mockClear();
        const write = () =>
          screen.getByRole("button", { name: "Write to .mcp.json" });
        await user.click(write());
        await act(() => Promise.resolve());
        expect(vi.mocked(mcpJsonWrite).mock.calls, state).toEqual(
          command === "…"
            ? []
            : [["C:/repo", { command, args: expect.any(Array) }, false]],
        );
        expect(write().getAttribute("aria-disabled") === "true", state).toBe(
          command === "…",
        );

        vi.mocked(mcpGlobalInstall).mockClear();
        const installs = () =>
          screen.getAllByRole("button", { name: "Install" });
        expect(installs()).toHaveLength(2);
        for (const i of [0, 1]) {
          await user.click(installs()[i]);
          await act(() => Promise.resolve());
        }
        expect(vi.mocked(mcpGlobalInstall).mock.calls, state).toEqual(
          path === null
            ? []
            : ["claude", "copilot"].map((client) => [
                client,
                path,
                expect.any(Array),
                false,
              ]),
        );
        for (const install of installs())
          expect(install.getAttribute("aria-disabled") === "true", state).toBe(
            path === null,
          );
      };
      const disclosure = screen.getByRole("button", {
        name: /Use GitDesktop as an MCP server/,
      });
      const reopen = async () => {
        await user.click(disclosure);
        await user.click(disclosure);
      };
      await expectEmitted(LAUNCHER, "answered");

      let gone!: (e: Error) => void;
      vi.mocked(mcpLauncherPath).mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          gone = reject;
        }),
      );
      await reopen();
      await expectEmitted(null, "asked again");
      await act(async () => gone(new Error("the AppImage is gone")));
      expect(await screen.findAllByText(/the AppImage is gone/)).not.toEqual(
        [],
      );
      await expectEmitted(null, "failed");

      const MOVED = "C:/moved/gitdesktop-mcp.exe";
      let found!: (path: string) => void;
      vi.mocked(mcpLauncherPath).mockReturnValueOnce(
        new Promise((resolve) => {
          found = resolve;
        }),
      );
      await reopen();
      await expectEmitted(null, "asked after a failure");
      await act(async () => found(MOVED));
      await waitFor(() =>
        expect(screen.queryByText(/the AppImage is gone/)).toBeNull(),
      );
      await expectEmitted(MOVED, "answered again");
    },
    30_000,
  );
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

  it.each([
    { managed: true, line: "gitdesktop-mcp is on your PATH" },
    {
      managed: false,
      line: "gitdesktop-mcp is on your PATH — added outside GitDesktop",
    },
  ])(
    "takes back what an earlier check found while the last one failed: managed $managed",
    async ({ managed, line }) => {
      const warning = "The launcher lost track of GitDesktop.";
      const status = {
        onPath: true,
        managed,
        target: "C:/launcher",
        warning,
        note: null,
      };
      vi.mocked(pathLauncherStatus)
        .mockResolvedValueOnce(status)
        .mockRejectedValueOnce(new Error("registry locked"))
        .mockResolvedValueOnce(status);
      const client = await openDisclosure(userEvent.setup());
      const readAgain = () =>
        act(() =>
          client.refetchQueries({ queryKey: ["path-launcher-status"] }),
        );
      const buttons = () =>
        screen
          .queryAllByRole("button", { name: /^(Remove|Add to PATH)$/ })
          .map((button) => button.textContent);
      const expectButtons = () =>
        expect(buttons()).toEqual(managed ? ["Remove"] : []);
      const failure = "Couldn't check the command-line launcher.";
      await screen.findByText(line);
      expect(screen.getByText(warning)).toBeTruthy();
      expectButtons();

      await readAgain();
      await screen.findByText(`${failure} registry locked`);
      expect(screen.queryByText(line)).toBeNull();
      expect(screen.queryByText(warning)).toBeNull();
      expect(screen.queryByText(/runnable from any terminal/)).toBeNull();
      expectButtons();

      await readAgain();
      await screen.findByText(line);
      expect(screen.getByText(warning)).toBeTruthy();
      expect(screen.queryByText(new RegExp(`^${failure}`))).toBeNull();
      expectButtons();
    },
  );

  it("leaves Remove working while the last check failed, and its result ends the notice", async () => {
    const status = (installed: boolean) => ({
      onPath: installed,
      managed: installed,
      target: "C:/launcher",
      warning: null,
      note: null,
    });
    vi.mocked(pathLauncherStatus)
      .mockResolvedValueOnce(status(true))
      .mockRejectedValueOnce(new Error("registry locked"));
    vi.mocked(pathLauncherRemove)
      .mockClear()
      .mockResolvedValueOnce(status(false));
    const user = userEvent.setup();
    const client = await openDisclosure(user);
    await screen.findByText("gitdesktop-mcp is on your PATH");
    await act(() =>
      client.refetchQueries({ queryKey: ["path-launcher-status"] }),
    );
    const failure = /^Couldn't check the command-line launcher\./;
    await screen.findByText(failure);

    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(pathLauncherRemove).toHaveBeenCalledTimes(1);
    await screen.findByRole("button", { name: "Add to PATH" });
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByText(/runnable from any terminal/)).toBeTruthy();
    expect(screen.queryByText(failure)).toBeNull();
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

  it("an Add that answers after a Remove started later changes and says nothing", async () => {
    const KEY = ["path-launcher-status"];
    const status = (installed: boolean, note: string | null = null) => ({
      onPath: installed,
      managed: installed,
      target: "C:/launcher",
      warning: null,
      note,
    });
    const said = vi.spyOn(toast, "success").mockReturnValue(0);
    let answerAdd!: (answer: ReturnType<typeof status>) => void;
    vi.mocked(pathLauncherInstall).mockReturnValueOnce(
      new Promise((resolve) => {
        answerAdd = resolve;
      }),
    );
    vi.mocked(pathLauncherRemove).mockResolvedValueOnce(
      status(false, "Removed."),
    );
    vi.mocked(pathLauncherStatus)
      .mockResolvedValueOnce(status(false))
      .mockResolvedValueOnce(status(true));
    try {
      const user = userEvent.setup();
      const client = await openDisclosure(user);
      await user.click(
        await screen.findByRole("button", { name: "Add to PATH" }),
      );
      cleanup();
      client.setQueryData(KEY, status(true));
      await openDisclosure(user, client);
      await user.click(await screen.findByRole("button", { name: "Remove" }));
      await screen.findByRole("button", { name: "Add to PATH" });

      await act(async () => {
        answerAdd(status(true, "Added."));
        // A task later, all that its answer set off has run.
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(client.getQueryData(KEY)).toEqual(status(false));
      expect(screen.getByRole("button", { name: "Add to PATH" })).toBeTruthy();
      expect(said.mock.calls).toEqual([["Removed."]]);
    } finally {
      said.mockRestore();
    }
  });
});
