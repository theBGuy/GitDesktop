import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { toast } from "sonner";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import {
  checkoutRunningReason,
  HeldCheckoutCaret,
  PrWorktreeCheckout,
  type PrWorktreeCheckoutHandle,
  resolveTarget,
} from "@/features/pulls/PrWorktreeCheckout";
import { PROMOTION_BLOCKS_CHECKOUT } from "@/features/repository/checkout-copy";
import {
  ghAccounts,
  ghPrCheckoutWorktree,
  isWorktreeDiverged,
  nativePrCheckout,
  nativePrCheckoutWorktree,
  type WorktreeDiverged,
} from "@/lib/git/api";
import * as api from "@/lib/git/api/pr-actions";
import {
  ghAccountsOptions,
  pendingWriteOfKind,
  useCheckoutPr,
  useCheckoutPrWorktree,
  usePendingPrWrites,
  worktreeKey,
} from "@/lib/git/queries";
import type { ForgeProvider, RemoteLens } from "@/lib/git/types";
import { listUserWorktrees, type UserWorktree } from "@/lib/git/worktree";
import { ACTIONS } from "@/lib/hotkeys/registry";
import { OFFLINE_WRITE_REASON } from "@/lib/offline-writes";
import type { PrNoun } from "@/lib/pulls/pr-state";
import { useUiStore } from "@/lib/stores/ui";
import {
  promotionBlocksCheckout,
  useIsRemovingWorktree,
  useWorktreeRemovalStore,
  type WorktreeRemoval,
} from "@/lib/stores/worktree-removal";
import { getTransport, installTransport } from "@/lib/transport";
import { unmockedCommands } from "./setup";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  // Off the real cap, so the discard label pins that it interpolates the constant.
  DIVERGED_COMMIT_CAP: 25,
  ghAccounts: vi.fn(),
  ghPrCheckoutWorktree: vi.fn(),
  nativePrCheckout: vi.fn(async () => "feat/x"),
  nativePrCheckoutWorktree: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
}));
// The fixtures are Windows paths, so absolute-path checks answer as Windows.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  isWindows: true,
}));
vi.mock("@/lib/stores/worktree-removal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stores/worktree-removal")>()),
  promotionBlocksCheckout: vi.fn(() => false),
  useIsRemovingWorktree: vi.fn(() => false),
}));
const { openWorktree, useOpenWorktree } = vi.hoisted(() => {
  const openWorktree = vi.fn(async (_path: string) => undefined);
  return {
    openWorktree,
    useOpenWorktree: vi.fn((_repoPath: string) => openWorktree),
  };
});
vi.mock("@/features/repository/useOpenRepoByPath", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repository/useOpenRepoByPath")
  >()),
  useOpenWorktree,
}));

const REPO = "C:/repos/demo";
const toastInfo = vi.spyOn(toast, "info");
const toastSuccess = vi.spyOn(toast, "success");
const toastErrorSpy = vi.spyOn(toast, "error");
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const SAVED_EDITS_LINE =
  "Edits saved to its tracked files before you confirm are discarded as well.";

function worktree(over: Partial<UserWorktree>): UserWorktree {
  return {
    path: REPO,
    branch: "main",
    head: HEAD_A,
    isMain: true,
    isDetached: false,
    isLocked: false,
    lockReason: "",
    ...over,
  } as UserWorktree;
}

function diverged(over: Partial<WorktreeDiverged> = {}): WorktreeDiverged {
  return {
    kind: "worktreeDiverged",
    path: `${REPO}-pr-7`,
    head: HEAD_A,
    commits: [{ sha: "1234567890abcdef", subject: "wip: local tweak" }],
    more: false,
    dirty: false,
    ...over,
  };
}

function Harness({
  number = 7,
  lens = "origin",
  staleReason,
  planReason,
  runningReason,
  apiRef,
  show = true,
  provider = "github",
  prNoun = "pull request",
  worktreeBranch = "feat/x",
}: {
  show?: boolean;
  number?: number;
  lens?: RemoteLens;
  staleReason?: string;
  planReason?: string;
  runningReason?: string;
  apiRef?: React.Ref<PrWorktreeCheckoutHandle>;
  provider?: ForgeProvider | null;
  prNoun?: PrNoun;
  worktreeBranch?: string | null;
}) {
  const checkout = useCheckoutPr(REPO);
  return (
    <>
      <button type="button">Elsewhere</button>
      {show && (
        <PrWorktreeCheckout
          ref={apiRef}
          repoPath={REPO}
          number={number}
          lens={lens}
          prNumber={number}
          worktreeBranch={worktreeBranch}
          provider={provider ?? undefined}
          prNoun={prNoun}
          staleReason={staleReason}
          planReason={planReason}
          runningReason={runningReason}
          pending={false}
          detailsStale={staleReason !== undefined}
        >
          <DisabledReasonButton
            variant="outline"
            size="xs"
            onClick={() =>
              void checkout.mutateAsync({ number, lens: "origin" })
            }
          >
            Checkout
          </DisabledReasonButton>
        </PrWorktreeCheckout>
      )}
      <ConfirmDialogHost />
    </>
  );
}

/** `ghVersion` seeds the cached gh-accounts answer the worktree route reads;
 *  null leaves the cache cold. */
function setup(
  props: Parameters<typeof Harness>[0] = {},
  { ghVersion = "2.98.0" }: { ghVersion?: string | null } = {},
) {
  const user = userEvent.setup();
  const client = new QueryClient({
    // Queries only: react-query mutations don't retry by default, and the
    // mutation-defaults guard passes only a bare `queries` entry.
    defaultOptions: { queries: { retry: false } },
  });
  if (ghVersion !== null)
    client.setQueryData(ghAccountsOptions().queryKey, {
      version: ghVersion,
      accounts: [],
    });
  const view = render(
    <QueryClientProvider client={client}>
      <Harness {...props} />
    </QueryClientProvider>,
  );
  const rerender = (next: Parameters<typeof Harness>[0]) =>
    view.rerender(
      <QueryClientProvider client={client}>
        <Harness {...next} />
      </QueryClientProvider>,
    );
  return { user, rerender, client };
}

const caret = (ref = "#7") =>
  screen.getByRole("button", { name: `Checkout options for ${ref}` });
const folder = () => screen.getByLabelText("Folder") as HTMLInputElement;
/** The menu holding `row` takes focus a frame after it opens; keys wait. */
const menuHoldsFocus = (row: HTMLElement) =>
  waitFor(() =>
    expect(row.closest('[role="menu"]')?.contains(document.activeElement)).toBe(
      true,
    ),
  );

async function openFromMenu(
  user: ReturnType<typeof userEvent.setup>,
  ref?: string,
) {
  await user.click(caret(ref));
  await user.click(
    await screen.findByRole("menuitem", { name: /Check out in a worktree/ }),
  );
  await waitFor(() => expect(document.activeElement).toBe(folder()));
}

/** Presses Enter under each platform's chord (Control, then Meta) and reports, per
 *  press, whether it reached the window undefaulted: the app-wide hotkey
 *  layer's view of it. */
async function chordedEntersReachWindow(
  user: ReturnType<typeof userEvent.setup>,
): Promise<boolean[]> {
  const reached: boolean[] = [];
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter") reached.push(!e.defaultPrevented);
  };
  window.addEventListener("keydown", onKey);
  try {
    await user.keyboard("{Control>}{Enter}{/Control}");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
  } finally {
    window.removeEventListener("keydown", onKey);
  }
  return reached;
}

beforeEach(() => {
  useUiStore.setState({
    repoPath: REPO,
    selectedPr: { kind: "remote", id: "7" },
  });
  vi.mocked(ghAccounts).mockReset();
  vi.mocked(ghAccounts).mockResolvedValue({ version: "2.98.0", accounts: [] });
  vi.mocked(ghPrCheckoutWorktree).mockReset();
  vi.mocked(ghPrCheckoutWorktree).mockResolvedValue(undefined);
  vi.mocked(nativePrCheckout).mockClear();
  vi.mocked(nativePrCheckoutWorktree).mockReset();
  vi.mocked(nativePrCheckoutWorktree).mockResolvedValue(undefined);
  vi.mocked(listUserWorktrees).mockResolvedValue([worktree({})]);
  vi.mocked(openDialog).mockReset();
  openWorktree.mockClear();
  useOpenWorktree.mockClear();
  toastInfo.mockClear();
  toastSuccess.mockClear();
  toastErrorSpy.mockClear();
  vi.mocked(promotionBlocksCheckout).mockReturnValue(false);
  vi.mocked(useIsRemovingWorktree).mockReturnValue(false);
  useWorktreeRemovalStore.setState({ byRepo: {} });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("the cleanup of missing worktrees", () => {
  const cleaning = () =>
    vi.mocked(listUserWorktrees).mock.calls.filter(([, o]) => o.prune);

  const READS = [
    ["menu", async ({ user }: ReturnType<typeof setup>) => openFromMenu(user)],
    [
      "palette",
      async (_: ReturnType<typeof setup>, open?: () => void) => {
        act(() => open?.());
        await waitFor(() => expect(document.activeElement).toBe(folder()));
      },
    ],
  ] as const;

  it.each(READS)("doesn't run as the %s opens the form", async (_, open) => {
    vi.mocked(listUserWorktrees).mockClear();
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    await open(setup({ apiRef }), () => apiRef.current?.openFromPalette());
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    expect(cleaning()).toEqual([]);
  });

  /** Holds every pruning read until the returned function ends the latest. */
  function holdCleaning(rows: UserWorktree[]) {
    let clean: () => void = () => undefined;
    vi.mocked(listUserWorktrees)
      .mockClear()
      .mockImplementation(async (_repo, opts) => {
        if (opts.prune)
          await new Promise<void>((resolve) => {
            clean = resolve;
          });
        return rows;
      });
    return async () => {
      await act(() => new Promise<void>((r) => setTimeout(r, 30)));
      clean();
      await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    };
  }

  it("runs ahead of a checkout and of its forced retry, and a success only looks", async () => {
    const { user } = setup();
    await openFromMenu(user);
    const clean = holdCleaning([worktree({})]);
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(diverged());
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    expect(cleaning()).toHaveLength(1);
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
    await clean();
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
    await user.click(
      await screen.findByRole("button", { name: "Discard 1 commit and reset" }),
    );
    await waitFor(() => expect(cleaning()).toHaveLength(2));
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
    await clean();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(2);
    expect(cleaning()).toHaveLength(2);
    expect(vi.mocked(listUserWorktrees).mock.lastCall).toEqual([
      REPO,
      { prune: false },
    ]);
  });

  it("runs ahead of an update, whose folder can be gone by the press", async () => {
    vi.mocked(listUserWorktrees).mockResolvedValue([
      worktree({}),
      worktree({ path: REVIEW_TREE, branch: "feat/x", isMain: false }),
    ]);
    const { user } = setup();
    await openLoadedFromMenu(user);
    const update = await screen.findByRole("button", { name: "Update to PR" });
    const clean = holdCleaning([worktree({})]);
    await user.click(update);
    await waitFor(() => expect(cleaning()).toHaveLength(1));
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
    await clean();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
  });

  it("a pull request left while it runs is never checked out", async () => {
    const { user } = setup();
    await openFromMenu(user);
    const clean = holdCleaning([worktree({})]);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    act(() => useUiStore.setState({ selectedPr: { kind: "remote", id: "8" } }));
    await clean();
    expect(cleaning()).toHaveLength(1);
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });
});

describe("PR split checkout", () => {
  it("renders both halves, and the plain half checks out once", async () => {
    const { user } = setup();
    expect(caret()).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Checkout" }));
    expect(nativePrCheckout).toHaveBeenCalledTimes(1);
    expect(nativePrCheckout).toHaveBeenCalledWith(REPO, 7, "origin");
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("the menu item opens the popover prefilled with the PR's in-repo folder", async () => {
    const { user } = setup();
    await openFromMenu(user);
    expect(folder().value).toBe(".gitdesktop/worktrees/pr-7");
    expect(screen.getByText("feat/x")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() =>
      expect(ghPrCheckoutWorktree).toHaveBeenCalledWith(
        REPO,
        7,
        "origin",
        ".gitdesktop/worktrees/pr-7",
        false,
        undefined,
      ),
    );
  });

  it("a keyboard-only walk reaches the reset confirm and retries pinned", async () => {
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(diverged());
    const { user } = setup();
    await user.tab();
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(caret());
    await user.keyboard("{Enter}");
    const item = await screen.findByRole("menuitem", {
      name: /Check out in a worktree/,
    });
    if (document.activeElement !== item) await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(document.activeElement).toBe(item));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(folder()));
    await user.tab();
    expect(document.activeElement).toHaveAccessibleName(
      "Browse for the folder to create it in",
    );
    await user.tab();
    expect(document.activeElement).toHaveAccessibleName("Cancel");
    await user.tab();
    expect(document.activeElement).toHaveAccessibleName("Check out");
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", {
      name: "Reset this worktree to the PR?",
    });
    const confirm = within(dialog).getByRole("button", {
      name: "Discard 1 commit and reset",
    });
    // The dialog takes focus a frame after it opens; Tab only from inside it.
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    // The destructive button is reached by Tab, never focused on open.
    expect(document.activeElement).not.toBe(confirm);
    for (let i = 0; i < 4 && document.activeElement !== confirm; i++)
      await user.tab();
    expect(document.activeElement).toBe(confirm);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(2));
    expect(vi.mocked(ghPrCheckoutWorktree).mock.calls[1]).toEqual([
      REPO,
      7,
      "origin",
      ".gitdesktop/worktrees/pr-7",
      true,
      HEAD_A,
    ]);
  });

  it("a held Enter from the menu never runs the checkout", async () => {
    const { user } = setup();
    await user.click(caret());
    await menuHoldsFocus(
      await screen.findByRole("menuitem", { name: /Check out in a worktree/ }),
    );
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{Enter>5}");
    await waitFor(() => expect(document.activeElement).toBe(folder()));
    // The key still held when the field takes focus repeats onto it, and is
    // released there.
    fireEvent.keyDown(folder(), { key: "Enter", code: "Enter", repeat: true });
    await user.keyboard("{/Enter}");
    await act(async () => undefined);
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("a chorded Enter on the menu item passes through without opening", async () => {
    const { user } = setup();
    await user.click(caret());
    const item = await screen.findByRole("menuitem", {
      name: /Check out in a worktree/,
    });
    await menuHoldsFocus(item);
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(document.activeElement).toBe(item));
    const reached = await chordedEntersReachWindow(user);
    await new Promise((r) => setTimeout(r, 50));
    expect(reached).toEqual([true, true]);
    expect(screen.queryByLabelText("Folder")).toBeNull();
    expect(screen.getByRole("menuitem", { hidden: true })).toBe(item);
  });

  it("a chorded Enter in the folder field passes through without checking out", async () => {
    const { user } = setup();
    await openFromMenu(user);
    expect(await chordedEntersReachWindow(user)).toEqual([true, true]);
    await act(async () => undefined);
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("an existing worktree flips the popover to Open and Update", async () => {
    vi.mocked(listUserWorktrees).mockResolvedValue([
      worktree({}),
      // The repository's own checkout is never offered, whatever it's on.
      worktree({ path: "c:\\repos\\DEMO", branch: "feat/x", isMain: false }),
      worktree({
        path: "D:/elsewhere/demo-review",
        branch: "feat/x",
        isMain: false,
      }),
    ]);
    const { user } = setup();
    await user.click(caret());
    await user.click(
      await screen.findByRole("menuitem", { name: /Check out in a worktree/ }),
    );
    const update = await screen.findByRole("button", { name: "Update to PR" });
    expect(screen.queryByLabelText("Folder")).toBeNull();
    expect(
      screen.getByText("This pull request already has a worktree."),
    ).toBeInTheDocument();
    await user.click(update);
    await waitFor(() =>
      expect(ghPrCheckoutWorktree).toHaveBeenCalledWith(
        REPO,
        7,
        "origin",
        "D:/elsewhere/demo-review",
        false,
        undefined,
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Update to PR" })).toBeNull(),
    );
    await user.click(caret());
    await user.click(
      await screen.findByRole("menuitem", { name: /Check out in a worktree/ }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Open worktree" }),
    );
    expect(openWorktree).toHaveBeenCalledWith("D:/elsewhere/demo-review");
    // The repository whose list named that folder, which the open compares with.
    expect(new Set(useOpenWorktree.mock.calls.flat())).toEqual(new Set([REPO]));
  });

  it("a divergence names every listed commit, the cut, and the dirty tree", async () => {
    const commits = Array.from({ length: 20 }, (_, i) => ({
      sha: `${String(i).padStart(2, "0")}${"c".repeat(38)}`,
      subject: `commit ${i}`,
    }));
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(
      diverged({
        path: "C:/a/very/long/path/that/keeps/going/and/going/for/the/middle/truncation/demo-pr-7",
        commits,
        more: true,
        dirty: true,
      }),
    );
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Reset this worktree to the PR?",
    });
    expect(
      within(dialog).getByText("Reset this worktree to the PR?"),
    ).toBeInTheDocument();
    const rows = within(dialog).getAllByRole("listitem");
    expect(rows).toHaveLength(20);
    expect(rows[0]).toHaveTextContent("00ccccc");
    expect(rows[0]).toHaveTextContent("commit 0");
    expect(within(dialog).getByText("…and more")).toBeInTheDocument();
    expect(
      within(dialog).getByText("Its uncommitted changes are discarded too."),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(SAVED_EDITS_LINE)).toBeInTheDocument();
    // The label reads the (mocked) cap; the real one matches the Rust twin.
    expect(api.DIVERGED_COMMIT_CAP).toBe(20);
    await user.click(
      within(dialog).getByRole("button", {
        name: "Discard more than 25 commits and reset",
      }),
    );
    await waitFor(() => expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(2));
    expect(vi.mocked(ghPrCheckoutWorktree).mock.calls[1]?.[4]).toBe(true);
    expect(vi.mocked(ghPrCheckoutWorktree).mock.calls[1]?.[5]).toBe(HEAD_A);
  });

  it("a fresh divergence on the retry asks again over the fresh payload", async () => {
    vi.mocked(ghPrCheckoutWorktree)
      .mockRejectedValueOnce(diverged())
      .mockRejectedValueOnce(
        diverged({
          head: HEAD_B,
          commits: [
            { sha: "feedface00", subject: "newer work" },
            { sha: "deadbeef00", subject: "wip: local tweak" },
          ],
        }),
      );
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await user.click(
      await screen.findByRole("button", { name: "Discard 1 commit and reset" }),
    );
    const again = await screen.findByRole("button", {
      name: "Discard 2 commits and reset",
    });
    expect(screen.getByText("newer work")).toBeInTheDocument();
    // Never an automatic retry: the second refusal waits for an answer.
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(2);
    await user.click(again);
    await waitFor(() => expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(3));
    expect(vi.mocked(ghPrCheckoutWorktree).mock.calls[2]?.[5]).toBe(HEAD_B);
  });

  it("a cancelled confirm runs nothing and lands on the caret", async () => {
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(diverged());
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Reset this worktree to the PR?",
    });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(caret()));
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
  });

  it("a gh below 2.98 leaves the worktree flavor enabled and routes it native", async () => {
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    const { user } = setup({ apiRef }, { ghVersion: "2.94.0" });
    await user.click(caret());
    const item = await screen.findByRole("menuitem", {
      name: /Check out in a worktree/,
    });
    expect(item).not.toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveTextContent(/^Check out in a worktree…$/);
    await user.keyboard("{Escape}");
    // The palette route skips the menu; its primary is enabled the same way.
    act(() => apiRef.current?.openFromPalette());
    const primary = await screen.findByRole("button", { name: "Check out" });
    expect(primary).not.toHaveAttribute("aria-disabled", "true");
    await user.click(primary);
    await waitFor(() => expect(nativePrCheckoutWorktree).toHaveBeenCalled());
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("a cold-cache press never waits on the gh read and routes native", async () => {
    vi.mocked(ghAccounts).mockImplementation(
      () => new Promise(() => undefined),
    );
    const { user } = setup({}, { ghVersion: null });
    await openFromMenu(user);
    expect(ghAccounts).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() =>
      expect(nativePrCheckoutWorktree).toHaveBeenCalledWith(
        REPO,
        7,
        "origin",
        ".gitdesktop/worktrees/pr-7",
        false,
        undefined,
      ),
    );
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("Browse composes the picked parent with the still-derived leaf", async () => {
    vi.mocked(openDialog).mockResolvedValue("D:\\reviews");
    const { user } = setup();
    await openFromMenu(user);
    await user.click(
      screen.getByRole("button", {
        name: "Browse for the folder to create it in",
      }),
    );
    await waitFor(() => expect(folder().value).toBe("D:/reviews/pr-7"));
  });

  it("menu-route Cancel and Escape land on the caret", async () => {
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(caret()));
    await openFromMenu(user);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(caret()));
  });

  it("palette-route Cancel returns focus to where it was", async () => {
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    const { user } = setup({ apiRef });
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => elsewhere.focus());
    act(() => apiRef.current?.openFromPalette());
    await waitFor(() => expect(document.activeElement).toBe(folder()));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(elsewhere));
  });

  it("a success closes the popover and lands on the caret", async () => {
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(screen.queryByLabelText("Folder")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(caret()));
  });

  it("the popover closes when the rendered PR changes", async () => {
    const { user, rerender } = setup();
    await openFromMenu(user);
    rerender({ number: 8 });
    await waitFor(() => expect(screen.queryByLabelText("Folder")).toBeNull());
  });

  it("a held caret explains why and opens nothing", async () => {
    const { user } = setup({ staleReason: "Loading this pull request…" });
    expect(caret()).toHaveAttribute("aria-disabled", "true");
    expect(caret()).toHaveAccessibleDescription("Loading this pull request…");
    await user.click(caret());
    expect(screen.queryByRole("menuitem")).toBeNull();
  });
});

type ToastAction = { label: string; onClick: () => void };

/** The action riding the `call`-th success toast. */
function toastAction(call: number): ToastAction {
  const opts = toastSuccess.mock.calls[call]?.[1] as
    | { action?: ToastAction }
    | undefined;
  if (!opts?.action) throw new Error(`success toast ${call} has no action`);
  return opts.action;
}

const RESET_DIALOG = { name: "Reset this worktree to the PR?" };
const REVIEW_TREE = "D:/elsewhere/demo-review";

/** Opens from the menu once the worktree list has landed: the body latches
 *  the match the popover opens with. */
async function openLoadedFromMenu(
  user: ReturnType<typeof userEvent.setup>,
  ref?: string,
) {
  await user.click(caret(ref));
  const item = await screen.findByRole("menuitem", {
    name: /Check out in a worktree/,
  });
  await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
  await act(async () => undefined);
  await user.click(item);
}

/** Answers the reset confirm with Cancel: the confirm store outlives a test. */
async function cancelConfirm(
  user: ReturnType<typeof userEvent.setup>,
  dialog: HTMLElement,
) {
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", RESET_DIALOG)).toBeNull(),
  );
}

function withReviewTree() {
  vi.mocked(listUserWorktrees).mockResolvedValue([
    worktree({}),
    worktree({ path: REVIEW_TREE, branch: "feat/x", isMain: false }),
  ]);
}

function deferredRejection() {
  let reject!: (e: unknown) => void;
  vi.mocked(ghPrCheckoutWorktree).mockImplementationOnce(
    () =>
      new Promise((_, rej) => {
        reject = rej;
      }),
  );
  return (e: unknown) => reject(e);
}

describe("PR split checkout edges", () => {
  it("offline holds Check out with the offline reason", async () => {
    onlineManager.setOnline(false);
    try {
      const { user } = setup();
      await openFromMenu(user);
      const primary = screen.getByRole("button", { name: "Check out" });
      expect(primary).toHaveAttribute("aria-disabled", "true");
      expect(primary).toHaveAccessibleDescription(OFFLINE_WRITE_REASON);
      await user.click(primary);
      expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("offline holds Update to PR but leaves Open worktree", async () => {
    withReviewTree();
    const { user } = setup();
    await openLoadedFromMenu(user);
    await screen.findByRole("button", { name: "Update to PR" });
    act(() => onlineManager.setOnline(false));
    try {
      const update = screen.getByRole("button", { name: "Update to PR" });
      expect(update).toHaveAttribute("aria-disabled", "true");
      expect(update).toHaveAccessibleDescription(OFFLINE_WRITE_REASON);
      expect(
        screen.getByRole("button", { name: "Open worktree" }),
      ).not.toHaveAttribute("aria-disabled", "true");
    } finally {
      act(() => onlineManager.setOnline(true));
    }
  });

  it("a divergence landing after the repo moved toasts instead of asking", async () => {
    const reject = deferredRejection();
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1));
    act(() => useUiStore.setState({ repoPath: "C:/repos/other" }));
    await act(async () => reject(diverged()));
    // Leaving keeps its own copy, distinct from a dismissal's.
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith(
        "You left #7 before its worktree could be reset, so nothing was discarded.",
      ),
    );
    expect(screen.queryByRole("dialog", RESET_DIALOG)).toBeNull();
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
  });

  it("a divergence landing after the host unmounted toasts instead of asking", async () => {
    const reject = deferredRejection();
    const { user, rerender } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1));
    rerender({ show: false });
    await act(async () => reject(diverged()));
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith(
        expect.stringContaining("nothing was discarded"),
      ),
    );
    expect(screen.queryByRole("dialog", RESET_DIALOG)).toBeNull();
  });

  it("a promote claiming the repository refuses the checkout", async () => {
    vi.mocked(promotionBlocksCheckout).mockReturnValue(true);
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    expect(toastInfo).toHaveBeenCalledWith(PROMOTION_BLOCKS_CHECKOUT);
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  // Fire-time holds are a bounded matrix: run()'s per-pass block re-checks four
  // predicates (offline, promotion, removal, a running checkout) after either
  // await a condition can arise in (Update's head read, the reset confirm). Each
  // of the eight cells has one pin, "…during Update's head read…" or "…while the
  // reset confirm waits…"; a new predicate or await adds its whole row or column.
  it.each([
    [
      "a removal",
      "This worktree is being removed.",
      () =>
        useWorktreeRemovalStore.setState({
          byRepo: { [REPO]: { [REVIEW_TREE]: {} as WorktreeRemoval } },
        }),
    ],
    [
      "a promotion",
      PROMOTION_BLOCKS_CHECKOUT,
      () => vi.mocked(promotionBlocksCheckout).mockReturnValue(true),
    ],
  ])(
    "%s claimed during Update's head read refuses the write",
    async (_, reason, claim) => {
      const rows = [
        worktree({}),
        worktree({ path: REVIEW_TREE, branch: "feat/x", isMain: false }),
      ];
      let hold = false;
      const waiting: ((r: UserWorktree[]) => void)[] = [];
      vi.mocked(listUserWorktrees).mockImplementation((_repo, opts) =>
        hold && !opts.prune
          ? new Promise((res) => {
              waiting.push(res);
            })
          : Promise.resolve(rows),
      );
      const { user } = setup();
      await openLoadedFromMenu(user);
      const update = await screen.findByRole("button", {
        name: "Update to PR",
      });
      hold = true;
      await user.click(update);
      await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      act(() => claim());
      await act(async () => {
        for (const answer of waiting) answer(rows);
      });
      await waitFor(() => expect(toastInfo).toHaveBeenCalledWith(reason));
      expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
    },
  );

  it("a plain checkout started during Update's head read refuses the write", async () => {
    const rows = [
      worktree({}),
      worktree({ path: REVIEW_TREE, branch: "feat/x", isMain: false }),
    ];
    let hold = false;
    const waiting: ((r: UserWorktree[]) => void)[] = [];
    vi.mocked(listUserWorktrees).mockImplementation(() =>
      hold
        ? new Promise((res) => {
            waiting.push(res);
          })
        : Promise.resolve(rows),
    );
    let finishPlain: (() => void) | undefined;
    vi.mocked(nativePrCheckout).mockImplementationOnce(
      () =>
        new Promise((res) => {
          finishPlain = () => res("feat/x");
        }),
    );
    const { user } = setup();
    await openLoadedFromMenu(user);
    const update = await screen.findByRole("button", { name: "Update to PR" });
    hold = true;
    await user.click(update);
    await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
    // The harness's plain half carries no hold of its own, so only the
    // worktree run's fire-time read of the shared checkout kind can see it. It
    // runs from the press on: its own cleanup read is the second one waiting.
    fireEvent.click(
      screen.getByRole("button", { name: "Checkout", hidden: true }),
    );
    await waitFor(() => expect(waiting).toHaveLength(2));
    await act(async () => {
      for (const answer of waiting) answer(rows);
    });
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(nativePrCheckout).toHaveBeenCalledTimes(1);
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
    await act(async () => finishPlain?.());
  });

  it("a plain checkout started while the reset confirm waits refuses the forced retry", async () => {
    withReviewTree();
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(
      diverged({ path: REVIEW_TREE }),
    );
    let finishPlain: (() => void) | undefined;
    vi.mocked(nativePrCheckout).mockImplementationOnce(
      () =>
        new Promise((res) => {
          finishPlain = () => res("feat/x");
        }),
    );
    const { user } = setup();
    await openLoadedFromMenu(user);
    await user.click(
      await screen.findByRole("button", { name: "Update to PR" }),
    );
    const dialog = await screen.findByRole("dialog", RESET_DIALOG);
    fireEvent.click(
      screen.getByRole("button", { name: "Checkout", hidden: true }),
    );
    await waitFor(() => expect(nativePrCheckout).toHaveBeenCalledTimes(1));
    await user.click(
      within(dialog).getByRole("button", {
        name: "Discard 1 commit and reset",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", RESET_DIALOG)).toBeNull(),
    );
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
    expect(ghPrCheckoutWorktree).toHaveBeenCalledWith(
      REPO,
      7,
      "origin",
      REVIEW_TREE,
      false,
      undefined,
    );
    await act(async () => finishPlain?.());
  });

  it("a removal claimed while the reset confirm waits refuses the forced retry", async () => {
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(diverged());
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    const dialog = await screen.findByRole("dialog", RESET_DIALOG);
    act(() =>
      useWorktreeRemovalStore.setState({
        byRepo: {
          [REPO]: {
            [`${REPO}/.gitdesktop/worktrees/pr-7`]: {} as WorktreeRemoval,
          },
        },
      }),
    );
    await user.click(
      within(dialog).getByRole("button", {
        name: "Discard 1 commit and reset",
      }),
    );
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith("This worktree is being removed."),
    );
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
  });

  it("going offline during Update's head read refuses the write", async () => {
    const rows = [
      worktree({}),
      worktree({ path: REVIEW_TREE, branch: "feat/x", isMain: false }),
    ];
    let hold = false;
    const waiting: ((r: UserWorktree[]) => void)[] = [];
    vi.mocked(listUserWorktrees).mockImplementation((_repo, opts) =>
      hold && !opts.prune
        ? new Promise((res) => {
            waiting.push(res);
          })
        : Promise.resolve(rows),
    );
    const { user } = setup();
    await openLoadedFromMenu(user);
    const update = await screen.findByRole("button", { name: "Update to PR" });
    hold = true;
    await user.click(update);
    await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
    try {
      act(() => onlineManager.setOnline(false));
      await act(async () => {
        for (const answer of waiting) answer(rows);
      });
      await waitFor(() =>
        expect(toastInfo).toHaveBeenCalledWith(OFFLINE_WRITE_REASON),
      );
    } finally {
      act(() => onlineManager.setOnline(true));
    }
    // Past the reconnect: a write parked offline would fire now.
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("going offline while the reset confirm waits refuses the forced retry", async () => {
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(diverged());
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    const dialog = await screen.findByRole("dialog", RESET_DIALOG);
    try {
      act(() => onlineManager.setOnline(false));
      await user.click(
        within(dialog).getByRole("button", {
          name: "Discard 1 commit and reset",
        }),
      );
      await waitFor(() =>
        expect(toastInfo).toHaveBeenCalledWith(OFFLINE_WRITE_REASON),
      );
    } finally {
      act(() => onlineManager.setOnline(true));
    }
    // Past the reconnect: a retry parked offline would fire now.
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
  });

  it("a promotion claimed while the reset confirm waits refuses the forced retry", async () => {
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(diverged());
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    const dialog = await screen.findByRole("dialog", RESET_DIALOG);
    vi.mocked(promotionBlocksCheckout).mockReturnValue(true);
    await user.click(
      within(dialog).getByRole("button", {
        name: "Discard 1 commit and reset",
      }),
    );
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith(PROMOTION_BLOCKS_CHECKOUT),
    );
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["git's spelling", REPO, `${REPO}-pr-7`, "C:/repos/demo-pr-7"],
    ["a trailing separator", REPO, `${REPO}-pr-7`, "C:/repos/demo-pr-7/"],
    [
      "another checkout's bucket",
      "C:/repos/demo-linked",
      `${REPO}-pr-7`,
      "C:\\repos\\demo-pr-7",
    ],
  ])(
    "a removal of the create target under %s refuses it",
    async (_, bucket, removing, typed) => {
      useWorktreeRemovalStore.setState({
        byRepo: { [bucket]: { [removing]: {} as WorktreeRemoval } },
      });
      const { user } = setup();
      await openFromMenu(user);
      await user.clear(folder());
      await user.type(folder(), typed);
      await user.click(screen.getByRole("button", { name: "Check out" }));
      await waitFor(() =>
        expect(toastInfo).toHaveBeenCalledWith(
          "This worktree is being removed.",
        ),
      );
      expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
    },
  );

  it("a worktree being removed holds Open and Update with its reason", async () => {
    vi.mocked(useIsRemovingWorktree).mockReturnValue(true);
    withReviewTree();
    const { user } = setup();
    await openLoadedFromMenu(user);
    for (const name of ["Open worktree", "Update to PR"]) {
      const button = await screen.findByRole("button", { name });
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).toHaveAccessibleDescription(
        "This worktree is being removed.",
      );
    }
  });

  it("create and reset each toast their own success copy", async () => {
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "Checked out #7 in a worktree",
        expect.anything(),
      ),
    );
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(diverged());
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await user.click(
      await screen.findByRole("button", { name: "Discard 1 commit and reset" }),
    );
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "Worktree reset to the PR",
        expect.anything(),
      ),
    );
  });

  it("an update that moved the worktree says it updated", async () => {
    let head = HEAD_A;
    vi.mocked(listUserWorktrees).mockImplementation(async () => [
      worktree({}),
      worktree({ path: REVIEW_TREE, branch: "feat/x", isMain: false, head }),
    ]);
    vi.mocked(ghPrCheckoutWorktree).mockImplementation(async () => {
      head = HEAD_B;
    });
    const { user } = setup();
    await openLoadedFromMenu(user);
    await user.click(
      await screen.findByRole("button", { name: "Update to PR" }),
    );
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "Worktree updated to the PR",
        expect.anything(),
      ),
    );
  });

  it("an update that moved nothing says it was already up to date", async () => {
    // The measured case: the list the popover opened on predates local commits
    // (old head), every read after it answers the current one, and the update
    // moves nothing. Comparing against the opened-on row would claim a move.
    let reads = 0;
    vi.mocked(listUserWorktrees).mockImplementation(async () => {
      reads += 1;
      const head = reads === 1 ? HEAD_A : HEAD_B;
      return [
        worktree({}),
        worktree({ path: REVIEW_TREE, branch: "feat/x", isMain: false, head }),
      ];
    });
    const { user } = setup();
    await openLoadedFromMenu(user);
    await user.click(
      await screen.findByRole("button", { name: "Update to PR" }),
    );
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "Worktree already up to date.",
        expect.anything(),
      ),
    );
  });

  it("every success toast offers to open the worktree it wrote", async () => {
    // The default is relative, so Open comes from the row the run wrote. Its
    // branch isn't the head name, so the next open still shows the create form.
    let wrote = false;
    vi.mocked(listUserWorktrees).mockImplementation(async () =>
      wrote
        ? [
            worktree({}),
            worktree({
              path: "C:/repos/demo/.gitdesktop/worktrees/pr-7",
              branch: "pr-7",
              isMain: false,
            }),
          ]
        : [worktree({})],
    );
    vi.mocked(ghPrCheckoutWorktree).mockImplementationOnce(async () => {
      wrote = true;
    });
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(diverged());
    await openFromMenu(user);
    await user.clear(folder());
    await user.type(folder(), "E:/typed/review");
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await user.click(
      await screen.findByRole("button", { name: "Discard 1 commit and reset" }),
    );
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(2));
    expect(toastSuccess.mock.calls[0]?.[0]).toBe(
      "Checked out #7 in a worktree",
    );
    expect(toastSuccess.mock.calls[1]?.[0]).toBe("Worktree reset to the PR");
    for (const call of [0, 1])
      expect(toastAction(call).label).toBe("Open worktree");
    // The path each run wrote, pinned at success: the field moved on since.
    act(() => toastAction(0).onClick());
    expect(openWorktree).toHaveBeenLastCalledWith(
      "C:/repos/demo/.gitdesktop/worktrees/pr-7",
    );
    act(() => toastAction(1).onClick());
    expect(openWorktree).toHaveBeenLastCalledWith("E:/typed/review");
  });

  it("the update toast's action opens that worktree, unless it is leaving", async () => {
    withReviewTree();
    const { user } = setup();
    await openLoadedFromMenu(user);
    await user.click(
      await screen.findByRole("button", { name: "Update to PR" }),
    );
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    const action = toastAction(0);
    expect(action.label).toBe("Open worktree");
    // A removal can start between the toast and the click.
    act(() =>
      useWorktreeRemovalStore.setState({
        byRepo: { [REPO]: { [REVIEW_TREE]: {} as WorktreeRemoval } },
      }),
    );
    act(() => action.onClick());
    expect(openWorktree).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith("This worktree is being removed.");
    act(() => useWorktreeRemovalStore.setState({ byRepo: {} }));
    act(() => action.onClick());
    expect(openWorktree).toHaveBeenCalledWith(REVIEW_TREE);
  });

  it("Open worktree refuses a removal another checkout started", async () => {
    withReviewTree();
    const { user } = setup();
    await openLoadedFromMenu(user);
    const open = await screen.findByRole("button", { name: "Open worktree" });
    // Keyed under the other checkout's bucket, in Windows spelling: the
    // render-time hook (mocked idle) never sees it, so only the click can.
    act(() =>
      useWorktreeRemovalStore.setState({
        byRepo: {
          "C:/repos/demo-linked": {
            "d:\\elsewhere\\demo-review\\": {} as WorktreeRemoval,
          },
        },
      }),
    );
    await user.click(open);
    expect(toastInfo).toHaveBeenCalledWith("This worktree is being removed.");
    expect(openWorktree).not.toHaveBeenCalled();
  });

  it("an update joins no stale in-flight list read for its head compare", async () => {
    const fresh = [
      worktree({}),
      worktree({
        path: REVIEW_TREE,
        branch: "feat/x",
        isMain: false,
        head: HEAD_B,
      }),
    ];
    let held: ((r: UserWorktree[]) => void) | undefined;
    let holdNext = false;
    vi.mocked(listUserWorktrees).mockImplementation(() => {
      if (!holdNext) return Promise.resolve(fresh);
      holdNext = false;
      return new Promise((res) => {
        held = res;
      });
    });
    const { user, client } = setup();
    await openLoadedFromMenu(user);
    const update = await screen.findByRole("button", { name: "Update to PR" });
    // A background refetch that read the worktree before a local commit moved
    // it, still in flight when Update is pressed.
    holdNext = true;
    act(() => void client.invalidateQueries({ queryKey: worktreeKey(REPO) }));
    await waitFor(() => expect(held).toBeDefined());
    await user.click(update);
    await act(async () =>
      held?.([
        worktree({}),
        worktree({ path: REVIEW_TREE, branch: "feat/x", isMain: false }),
      ]),
    );
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    expect(toastSuccess).toHaveBeenCalledWith(
      "Worktree already up to date.",
      expect.anything(),
    );
  });

  it("the gh version is prefetched only when the menu opens, never on mount", async () => {
    const { user, client } = setup({}, { ghVersion: null });
    await act(async () => undefined);
    expect(ghAccounts).not.toHaveBeenCalled();
    await openFromMenu(user);
    await waitFor(() => expect(ghAccounts).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByLabelText("Folder")).toBeNull());
    // A prefetch leaves no observer, so an invalidated key is not re-read.
    await act(() => client.invalidateQueries({ queryKey: ["gh-accounts"] }));
    expect(ghAccounts).toHaveBeenCalledTimes(1);
  });

  it("a cold palette opening prefetches the gh version once", async () => {
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    setup({ apiRef }, { ghVersion: null });
    await act(async () => undefined);
    expect(ghAccounts).not.toHaveBeenCalled();
    act(() => apiRef.current?.openFromPalette());
    await waitFor(() => expect(document.activeElement).toBe(folder()));
    await waitFor(() => expect(ghAccounts).toHaveBeenCalledTimes(1));
  });

  it.each<[ForgeProvider | null]>([["gitlab"], ["bitbucket"], [null]])(
    "%s never reads the gh version",
    async (provider) => {
      const apiRef = createRef<PrWorktreeCheckoutHandle>();
      const { user } = setup({ apiRef, provider }, { ghVersion: null });
      await openFromMenu(user);
      await user.click(screen.getByRole("button", { name: "Check out" }));
      await waitFor(() => expect(nativePrCheckoutWorktree).toHaveBeenCalled());
      await waitFor(() => expect(document.activeElement).toBe(caret()));
      act(() => apiRef.current?.openFromPalette());
      await waitFor(() => expect(document.activeElement).toBe(folder()));
      await act(async () => undefined);
      expect(ghAccounts).not.toHaveBeenCalled();
    },
  );

  it("a padded folder meets the removal its trimmed spelling names", async () => {
    useWorktreeRemovalStore.setState({
      byRepo: { [REPO]: { [`${REPO}-pr-7`]: {} as WorktreeRemoval } },
    });
    const { user } = setup();
    await openFromMenu(user);
    await user.clear(folder());
    await user.type(folder(), " C:/repos/demo-pr-7 ");
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith("This worktree is being removed."),
    );
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("a padded folder checks out, and pins, the trimmed spelling", async () => {
    const { user } = setup();
    await openFromMenu(user);
    await user.clear(folder());
    await user.type(folder(), " E:/typed/review ");
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    expect(ghPrCheckoutWorktree).toHaveBeenCalledWith(
      REPO,
      7,
      "origin",
      "E:/typed/review",
      false,
      undefined,
    );
    act(() => toastAction(0).onClick());
    expect(openWorktree).toHaveBeenCalledWith("E:/typed/review");
  });

  it("Tab cycles inside the open popover", async () => {
    const { user } = setup();
    await openFromMenu(user);
    const names = [
      "Browse for the folder to create it in",
      "Cancel",
      "Check out",
    ];
    for (const name of names) {
      await user.tab();
      expect(document.activeElement).toHaveAccessibleName(name);
    }
    // Past the last control, the popup's focus guard hands focus back to the
    // first.
    await user.tab();
    await waitFor(() => expect(document.activeElement).toBe(folder()));
    await user.tab({ shift: true });
    await waitFor(() =>
      expect(document.activeElement).toHaveAccessibleName("Check out"),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(caret()));
  });

  it("Tab cycles inside the existing-worktree popover", async () => {
    withReviewTree();
    const { user } = setup();
    await openLoadedFromMenu(user);
    const open = await screen.findByRole("button", { name: "Open worktree" });
    await waitFor(() => expect(document.activeElement).toBe(open));
    for (const name of [
      "Update to PR",
      "Close",
      "Check out into a new folder…",
      "Open worktree",
    ]) {
      await user.tab();
      await waitFor(() =>
        expect(document.activeElement).toHaveAccessibleName(name),
      );
    }
  });

  // The trap hides the page's other controls from assistive tech, not from the
  // pointer. Found by text: `aria-hidden` sits on the button itself, which
  // leaves it no accessible name.
  const pressOutside = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(screen.getByText("Elsewhere", { selector: "button" }));

  it("a press outside still closes the popover", async () => {
    const { user } = setup();
    await openFromMenu(user);
    await pressOutside(user);
    await waitFor(() => expect(screen.queryByLabelText("Folder")).toBeNull());
  });

  it.each([
    [
      "Escape",
      (u: ReturnType<typeof userEvent.setup>) => u.keyboard("{Escape}"),
    ],
    ["a press outside", pressOutside],
    [
      "its Close button",
      (u: ReturnType<typeof userEvent.setup>) =>
        u.click(screen.getByRole("button", { name: "Close" })),
    ],
  ])(
    "closing the popover with %s mid-update retires the reset confirm",
    async (_, dismiss) => {
      withReviewTree();
      const reject = deferredRejection();
      const { user } = setup();
      await openLoadedFromMenu(user);
      await user.click(
        await screen.findByRole("button", { name: "Update to PR" }),
      );
      await waitFor(() =>
        expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1),
      );
      await dismiss(user);
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Update to PR" }),
        ).toBeNull(),
      );
      await act(async () => reject(diverged({ path: REVIEW_TREE })));
      await waitFor(() =>
        expect(toastInfo).toHaveBeenCalledWith(
          "The worktree for #7 has commits that aren't on the pull request, so nothing was updated or discarded. Choose Check out in a worktree… again to review the reset.",
        ),
      );
      expect(screen.queryByRole("dialog", RESET_DIALOG)).toBeNull();
      expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
    },
  );

  it("a run whose popover the user closed still toasts its success", async () => {
    let resolve!: () => void;
    vi.mocked(ghPrCheckoutWorktree).mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolve = res;
        }),
    );
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByLabelText("Folder")).toBeNull());
    await act(async () => resolve());
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "Checked out #7 in a worktree",
        expect.anything(),
      ),
    );
  });

  it("a malformed divergence keeps the ordinary error toast", async () => {
    // An uppercase head is a spelling the backend's forced retry refuses.
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(
      diverged({ head: "A".repeat(40) }),
    );
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(toastErrorSpy).toHaveBeenCalled());
    expect(screen.queryByRole("dialog", RESET_DIALOG)).toBeNull();
  });

  it("a lens switch closes the popover", async () => {
    const { user, rerender } = setup();
    await openFromMenu(user);
    rerender({ lens: "upstream" });
    await waitFor(() => expect(screen.queryByLabelText("Folder")).toBeNull());
  });

  it("a divergence landing after a lens switch toasts instead of asking", async () => {
    const reject = deferredRejection();
    const { user, rerender } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1));
    // The same number in the other lens is a different pull request.
    rerender({ lens: "upstream" });
    await act(async () => reject(diverged()));
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith(
        expect.stringContaining("nothing was discarded"),
      ),
    );
    expect(screen.queryByRole("dialog", RESET_DIALOG)).toBeNull();
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
  });

  it("a relative folder's toast action opens the worktree's own path", async () => {
    // "../review" resolves against the repository, C:/repos/demo.
    const created = worktree({
      path: "C:/repos/review",
      branch: "feat/x",
      isMain: false,
    });
    let wrote = false;
    vi.mocked(listUserWorktrees).mockImplementation(async () =>
      wrote ? [worktree({}), created] : [worktree({})],
    );
    vi.mocked(ghPrCheckoutWorktree).mockImplementation(async () => {
      wrote = true;
    });
    const { user } = setup();
    await openFromMenu(user);
    await user.clear(folder());
    await user.type(folder(), "../review");
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    expect(vi.mocked(ghPrCheckoutWorktree).mock.calls[0]?.[3]).toBe(
      "../review",
    );
    act(() => toastAction(0).onClick());
    expect(openWorktree).toHaveBeenLastCalledWith("C:/repos/review");
  });

  it.each([
    ["a row at the resolved folder opens it", true],
    ["no row at the resolved folder offers nothing", false],
  ])(
    "a relative folder never opens a same-named namesake: %s",
    async (_, written) => {
      // A fork PR's bare head name matches the user's own `feat/x` worktree, at
      // the very commit the PR points at, in another folder.
      const own = worktree({
        path: "C:/repos/mine",
        branch: "feat/x",
        isMain: false,
        head: HEAD_A,
      });
      const created = worktree({
        path: "C:/repos/review",
        branch: "owner/feat/x",
        isMain: false,
        head: HEAD_A,
      });
      let wrote = false;
      vi.mocked(listUserWorktrees).mockImplementation(async () =>
        wrote && written ? [worktree({}), own, created] : [worktree({}), own],
      );
      vi.mocked(ghPrCheckoutWorktree).mockImplementation(async () => {
        wrote = true;
      });
      const { user } = setup();
      // The namesake latches the existing state; its escape route reaches the
      // create form.
      await openLoadedFromMenu(user);
      await user.click(
        await screen.findByRole("button", {
          name: "Check out into a new folder…",
        }),
      );
      await waitFor(() => expect(document.activeElement).toBe(folder()));
      await user.clear(folder());
      await user.type(folder(), "../review");
      await user.click(screen.getByRole("button", { name: "Check out" }));
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
      const opts = toastSuccess.mock.calls[0]?.[1] as {
        action?: { onClick: () => void };
      };
      if (!written) {
        expect(opts.action).toBeUndefined();
        return;
      }
      act(() => opts.action?.onClick());
      expect(openWorktree).toHaveBeenLastCalledWith("C:/repos/review");
    },
  );

  it.each([
    ["C:/repos/demo", "../review", "C:/repos/review"],
    ["C:/repos/demo", "./sub/../x", "C:/repos/demo/x"],
    ["C:/repos/demo", "..\\..\\..\\..\\x", "C:/x"],
    ["//srv/share/demo", "../x", "//srv/share/x"],
    ["C:/repos/demo", "D:/abs/x", "D:/abs/x"],
    ["C:/repos/demo", "C:\\abs\\x", "C:/abs/x"],
    ["C:/repos/demo", "C:/repos/tmp/../review", "C:/repos/review"],
    ["C:/repos/demo", "C:\\repos\\tmp\\..\\review", "C:/repos/review"],
    ["C:/repos/demo", "C:/../x", "C:/x"],
    ["C:/repos/demo", "C:/a/./b/", "C:/a/b"],
    ["C:/repos/demo", "//srv/share/../x", "//srv/share/x"],
    ["C:/repos/demo", "\\\\srv\\share\\a\\..\\x", "//srv/share/x"],
    ["C:/repos/demo", "\\\\srv", "\\\\srv"],
    ["C:/repos/demo", "\\reviews", "C:/reviews"],
    ["C:/repos/demo", "/reviews", "C:/reviews"],
    ["//srv/share/demo", "/x", "//srv/share/x"],
    ["C:/repos/demo", "C:reviews", "C:reviews"],
    ["C:/repos/demo", "C:x/../y", "C:x/../y"],
  ])("resolveTarget(%s, %s) is %s", (repo, typed, want) => {
    expect(resolveTarget(repo, typed)).toBe(want);
  });

  // Off Windows a backslash is a filename character, so it is never split on.
  it.each([
    ["/repos/demo", "review\\one", "/repos/demo/review\\one"],
    ["/repos/demo", "..\\x", "/repos/demo/..\\x"],
    ["/repos/demo", "../a\\b/./c", "/repos/a\\b/c"],
    ["/repos/demo", "C:x", "/repos/demo/C:x"],
    ["/repos/demo", "/abs\\x", "/abs\\x"],
    ["/repos/demo", "/a/b/../c", "/a/c"],
    ["/repos/demo", "/../x", "/x"],
  ])("on POSIX resolveTarget(%s, %s) is %s", (repo, typed, want) => {
    expect(resolveTarget(repo, typed, false)).toBe(want);
  });

  it("a root-relative folder opens the drive's folder, not the repository's", async () => {
    const atRoot = worktree({
      path: "C:/reviews",
      branch: "owner/feat/x",
      isMain: false,
    });
    const inRepo = worktree({
      path: "C:/repos/demo/reviews",
      branch: "other",
      isMain: false,
    });
    vi.mocked(listUserWorktrees).mockResolvedValue([
      worktree({}),
      inRepo,
      atRoot,
    ]);
    const { user } = setup();
    await openFromMenu(user);
    await user.clear(folder());
    await user.type(folder(), "\\reviews");
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    act(() => toastAction(0).onClick());
    expect(openWorktree).toHaveBeenLastCalledWith("C:/reviews");
  });

  it("the existing state can switch to a new folder", async () => {
    withReviewTree();
    const { user } = setup();
    await openLoadedFromMenu(user);
    await user.click(
      await screen.findByRole("button", {
        name: "Check out into a new folder…",
      }),
    );
    await waitFor(() => expect(document.activeElement).toBe(folder()));
    expect(folder().value).toBe(".gitdesktop/worktrees/pr-7");
    expect(screen.queryByRole("button", { name: "Update to PR" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() =>
      expect(ghPrCheckoutWorktree).toHaveBeenCalledWith(
        REPO,
        7,
        "origin",
        ".gitdesktop/worktrees/pr-7",
        false,
        undefined,
      ),
    );
  });

  it("Escape and Cancel still close after switching to a new folder", async () => {
    withReviewTree();
    const { user } = setup();
    const toNewFolder = async () => {
      await openLoadedFromMenu(user);
      await user.click(
        await screen.findByRole("button", {
          name: "Check out into a new folder…",
        }),
      );
      await waitFor(() => expect(document.activeElement).toBe(folder()));
    };
    await toNewFolder();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(caret()));
    await toNewFolder();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(caret()));
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it.each([
    [
      1,
      "1 untracked file at a path the pull request tracks is overwritten too.",
    ],
    [
      3,
      "3 untracked files at paths the pull request tracks are overwritten too.",
    ],
  ])(
    "%i untracked file(s) the reset overwrites get their line",
    async (n, line) => {
      vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(
        diverged({ dirty: true, untracked: n }),
      );
      const { user } = setup();
      await openFromMenu(user);
      await user.click(screen.getByRole("button", { name: "Check out" }));
      const dialog = await screen.findByRole("dialog", RESET_DIALOG);
      expect(within(dialog).getByText(line)).toBeInTheDocument();
      const text = dialog.textContent ?? "";
      expect(text).toContain("Its uncommitted changes are discarded too.");
      expect(text.indexOf(line)).toBeGreaterThan(
        text.indexOf("Its uncommitted changes are discarded too."),
      );
      await cancelConfirm(user, dialog);
    },
  );

  it.each([
    ["zero", { untracked: 0 }],
    ["absent", {}],
  ])("an untracked count of %s adds no line", async (_, extra) => {
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce({
      ...diverged(),
      ...extra,
    });
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    const dialog = await screen.findByRole("dialog", RESET_DIALOG);
    expect(within(dialog).queryByText(/untracked/)).toBeNull();
    // Unmeasured edits saved while the confirm is open are named regardless.
    expect(
      within(dialog).queryByText("Its uncommitted changes are discarded too."),
    ).toBeNull();
    expect(within(dialog).getByText(SAVED_EDITS_LINE)).toBeInTheDocument();
    await cancelConfirm(user, dialog);
  });

  it("a relative folder no row answers toasts without an action", async () => {
    const { user } = setup();
    await openFromMenu(user);
    await user.clear(folder());
    await user.type(folder(), "../review");
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    const opts = toastSuccess.mock.calls[0]?.[1] as { action?: unknown };
    expect(opts.action).toBeUndefined();
  });

  it("a pick answering an earlier opening is dropped", async () => {
    let answer!: (picked: string) => void;
    vi.mocked(openDialog).mockImplementation(
      () =>
        new Promise((res) => {
          answer = res;
        }),
    );
    const { user } = setup();
    await openFromMenu(user);
    await user.click(
      screen.getByRole("button", {
        name: "Browse for the folder to create it in",
      }),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByLabelText("Folder")).toBeNull());
    await openFromMenu(user);
    await act(async () => answer("D:/reviews"));
    expect(folder().value).toBe(".gitdesktop/worktrees/pr-7");
  });

  /** Starts a create, closes the popover, reopens it from the palette and edits
   *  the new draft, leaving the first run in flight. */
  async function reopenOverRun(
    user: ReturnType<typeof userEvent.setup>,
    apiRef: React.RefObject<PrWorktreeCheckoutHandle | null>,
  ) {
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByLabelText("Folder")).toBeNull());
    act(() => apiRef.current?.openFromPalette());
    await waitFor(() => expect(document.activeElement).toBe(folder()));
    await user.clear(folder());
    await user.type(folder(), "E:/next/draft");
  }

  it("a run settling after a reopen leaves the new popover open", async () => {
    let settle!: () => void;
    vi.mocked(ghPrCheckoutWorktree).mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          settle = res;
        }),
    );
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    const { user } = setup({ apiRef });
    await reopenOverRun(user, apiRef);
    await act(async () => settle());
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    // Long enough for a close to finish unmounting the popup.
    await act(() => new Promise((res) => setTimeout(res, 200)));
    expect(folder().value).toBe("E:/next/draft");
  });

  it("a divergence landing after a reopen toasts instead of asking", async () => {
    const reject = deferredRejection();
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    const { user } = setup({ apiRef });
    await reopenOverRun(user, apiRef);
    await act(async () => reject(diverged()));
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith(
        expect.stringContaining("nothing was discarded"),
      ),
    );
    expect(screen.queryByRole("dialog", RESET_DIALOG)).toBeNull();
    expect(folder().value).toBe("E:/next/draft");
    expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1);
  });

  it("a divergence landing before the view catches up with a switch toasts", async () => {
    const reject = deferredRejection();
    const { user } = setup();
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() => expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(1));
    // The selection moved; the deferred view still renders #7.
    act(() => useUiStore.setState({ selectedPr: { kind: "remote", id: "8" } }));
    await act(async () => reject(diverged()));
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith(
        expect.stringContaining("nothing was discarded"),
      ),
    );
    expect(screen.queryByRole("dialog", RESET_DIALOG)).toBeNull();
  });

  it("a worktree checkout holds under the shared checkout write kind", async () => {
    let settle!: () => void;
    vi.mocked(ghPrCheckoutWorktree).mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          settle = res;
        }),
    );
    function Probe() {
      const run = useCheckoutPrWorktree(REPO);
      const running = pendingWriteOfKind(usePendingPrWrites(REPO), "checkout");
      return (
        <>
          <button
            type="button"
            onClick={() =>
              void run
                .mutateAsync({
                  number: 7,
                  lens: "origin",
                  provider: "github",
                  path: "C:/repos/demo-pr-7",
                  force: false,
                })
                .catch(() => undefined)
            }
          >
            Run
          </button>
          <output>{checkoutRunningReason(running, false) ?? "idle"}</output>
        </>
      );
    }
    const user = userEvent.setup();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(ghAccountsOptions().queryKey, {
      version: "2.98.0",
      accounts: [],
    });
    render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("idle");
    await user.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Checking out #7…"),
    );
    await act(async () => settle());
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("idle"),
    );
  });

  it("the palette registers the pinned worktree action", () => {
    expect(ACTIONS.find((a) => a.id === "pr-checkout-worktree")).toMatchObject({
      label: "Check out pull request in a worktree…",
      category: "Pull requests",
      defaultBinding: null,
    });
  });

  it("a running checkout holds the item and Check out with its reason", async () => {
    const reason = "Checking out #9…";
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    const { user } = setup({ apiRef, runningReason: reason });
    await user.click(caret());
    const item = await screen.findByRole("menuitem", {
      name: /Check out in a worktree/,
    });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveTextContent(reason);
    await user.keyboard("{Escape}");
    act(() => apiRef.current?.openFromPalette());
    const primary = await screen.findByRole("button", { name: "Check out" });
    expect(primary).toHaveAttribute("aria-disabled", "true");
    expect(primary).toHaveAccessibleDescription(reason);
    await user.click(primary);
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("a running checkout holds Update to PR with its reason", async () => {
    const reason = "Checking out #9…";
    withReviewTree();
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    const { user } = setup({ apiRef, runningReason: reason });
    await user.click(caret());
    await screen.findByRole("menuitem", { name: /Check out in a worktree/ });
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await act(async () => undefined);
    await user.keyboard("{Escape}");
    act(() => apiRef.current?.openFromPalette());
    const update = await screen.findByRole("button", { name: "Update to PR" });
    expect(update).toHaveAttribute("aria-disabled", "true");
    expect(update).toHaveAccessibleDescription(reason);
    await user.click(update);
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("the guard refuses payloads it can't act on", () => {
    expect(isWorktreeDiverged(diverged())).toBe(true);
    expect(isWorktreeDiverged(diverged({ head: "A".repeat(40) }))).toBe(false);
    expect(isWorktreeDiverged(diverged({ head: "abc" }))).toBe(false);
    expect(isWorktreeDiverged(diverged({ commits: [] }))).toBe(false);
    expect(isWorktreeDiverged({ ...diverged(), more: "yes" })).toBe(false);
    expect(isWorktreeDiverged({ ...diverged(), kind: "other" })).toBe(false);
  });

  it("a held Enter landing on Open or Update is ignored", async () => {
    withReviewTree();
    const { user } = setup();
    await openLoadedFromMenu(user);
    for (const name of ["Open worktree", "Update to PR"]) {
      const button = await screen.findByRole("button", { name });
      const held = createEvent.keyDown(button, { key: "Enter", repeat: true });
      fireEvent(button, held);
      expect(held.defaultPrevented).toBe(true);
    }
    expect(openWorktree).not.toHaveBeenCalled();
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("rows landing while the popover is open never flip its body", async () => {
    let resolve!: (rows: UserWorktree[]) => void;
    vi.mocked(listUserWorktrees).mockImplementation(
      () =>
        new Promise((res) => {
          resolve = res;
        }),
    );
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    setup({ apiRef });
    act(() => apiRef.current?.openFromPalette());
    await waitFor(() => expect(document.activeElement).toBe(folder()));
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await act(async () =>
      resolve([
        worktree({}),
        worktree({ path: REVIEW_TREE, branch: "feat/x", isMain: false }),
      ]),
    );
    expect(folder()).toBeInTheDocument();
    expect(document.activeElement).toBe(folder());
    expect(screen.queryByRole("button", { name: "Update to PR" })).toBeNull();
  });
});

describe("ghPrCheckoutWorktree wire shape", () => {
  it("sends exactly the command's camelCase argument keys", async () => {
    const previous = getTransport();
    const calls: { cmd: string; args: unknown }[] = [];
    installTransport({
      invoke: async (cmd: string, args?: unknown) => {
        calls.push({ cmd, args });
        return undefined;
      },
    } as Parameters<typeof installTransport>[0]);
    try {
      await api.ghPrCheckoutWorktree(
        REPO,
        7,
        "origin",
        "C:/repos/demo-pr-7",
        true,
        HEAD_A,
      );
    } finally {
      installTransport(previous);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe("gh_pr_checkout_worktree");
    expect(Object.keys(calls[0]?.args as object).sort()).toEqual([
      "expectedHead",
      "force",
      "lens",
      "number",
      "path",
      "repoPath",
    ]);
    expect(calls[0]?.args).toMatchObject({ force: true, expectedHead: HEAD_A });
  });
});

const DEFAULT_TARGET = ".gitdesktop/worktrees/pr-7";
const RESOLVED_DEFAULT = "C:/repos/demo/.gitdesktop/worktrees/pr-7";
const LINKED_DEFAULT = "C:/repos/main/.gitdesktop/worktrees/pr-7";
const linkedRows = () => [
  worktree({ path: "C:/repos/main", isMain: true }),
  worktree({ path: REPO, branch: "other", isMain: false }),
];
const checkOutButton = () => screen.getByRole("button", { name: "Check out" });
const fullPathRow = () =>
  document.getElementById(
    folder().getAttribute("aria-describedby") as string,
  ) as HTMLElement;

/** jsdom lays nothing out, so a clip is stubbed: content wider than its box. */
function clip(el: HTMLElement) {
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: 400 });
  Object.defineProperty(el, "clientWidth", { configurable: true, value: 100 });
}

/** The sighted text of `el`: PathText's sr-only name copy removed. */
function shownText(el: Element | null): string {
  if (!el) return "";
  const copy = el.cloneNode(true) as Element;
  for (const sr of copy.querySelectorAll(".sr-only")) sr.remove();
  return copy.textContent ?? "";
}

async function openDefault(user: ReturnType<typeof userEvent.setup>) {
  await openFromMenu(user);
  await waitFor(() => expect(folder().value).toBe(DEFAULT_TARGET));
}

/** Opens from the palette over a row read that answers only when told. */
async function openBeforeRows(): Promise<{
  user: ReturnType<typeof userEvent.setup>;
  answer: (rows: UserWorktree[]) => void;
}> {
  // Every read made before the answer settles with it.
  const waiting: ((rows: UserWorktree[]) => void)[] = [];
  vi.mocked(listUserWorktrees).mockImplementation(
    () => new Promise((res) => void waiting.push(res)),
  );
  const apiRef = createRef<PrWorktreeCheckoutHandle>();
  const { user } = setup({ apiRef });
  act(() => apiRef.current?.openFromPalette());
  await waitFor(() => expect(document.activeElement).toBe(folder()));
  await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
  return {
    user,
    answer: (rows) => {
      for (const res of waiting.splice(0)) res(rows);
    },
  };
}

describe("PR worktree default folder", () => {
  it("the Full path row resolves the folder as it is typed", async () => {
    const { user } = setup();
    await openDefault(user);
    expect(screen.getByText("Full path")).toBeInTheDocument();
    const row = fullPathRow();
    expect(shownText(row)).toBe(RESOLVED_DEFAULT);
    expect(row.querySelectorAll(".sr-only")).toHaveLength(1);
    expect(row.querySelector(".sr-only")?.textContent ?? "").toBe(
      RESOLVED_DEFAULT,
    );
    expect(row.querySelector("span.flex.min-w-0")).not.toBeNull();
    expect(row.tabIndex).toBe(-1);
    // The last column counts the name copies: an unresolvable folder shows none.
    const typedRows: [string, string, number][] = [
      ["E:/x/y", "E:/x/y", 1],
      ["../review", "C:/repos/review", 1],
      ["\\reviews", "C:/reviews", 1],
      ["C:x", "", 0],
    ];
    for (const [typed, shown, copies] of typedRows) {
      await user.clear(folder());
      await user.type(folder(), typed);
      expect(shownText(row)).toBe(shown);
      expect(row.querySelectorAll(".sr-only")).toHaveLength(copies);
      expect(row.querySelector(".sr-only")?.textContent ?? "").toBe(shown);
    }
    await user.clear(folder());
    expect(row.textContent).toBe("");
    expect(fullPathRow()).toBe(row);
  });

  it("a clipped folder value shows its tooltip, an unclipped one none", async () => {
    const { user } = setup();
    await openDefault(user);
    fireEvent.mouseEnter(folder());
    expect(folder()).not.toHaveAttribute("title");
    clip(folder());
    fireEvent.mouseEnter(folder());
    expect(folder()).toHaveAttribute("title", DEFAULT_TARGET);
  });

  it("a clipped Full path shows the whole resolved path", async () => {
    const { user } = setup();
    await openDefault(user);
    const pathText = fullPathRow().firstElementChild as HTMLElement;
    clip(pathText.firstElementChild as HTMLElement);
    fireEvent.mouseEnter(pathText);
    expect(pathText).toHaveAttribute("title", RESOLVED_DEFAULT);
  });

  it("from a linked checkout the default sits under the main worktree", async () => {
    vi.mocked(listUserWorktrees).mockResolvedValue(linkedRows());
    const { user } = setup();
    await openFromMenu(user);
    await waitFor(() => expect(folder().value).toBe(LINKED_DEFAULT));
    expect(shownText(fullPathRow())).toBe(LINKED_DEFAULT);
    expect(fullPathRow().querySelectorAll(".sr-only")).toHaveLength(1);
    expect(fullPathRow().querySelector(".sr-only")?.textContent ?? "").toBe(
      LINKED_DEFAULT,
    );
    await user.click(checkOutButton());
    await waitFor(() =>
      expect(ghPrCheckoutWorktree).toHaveBeenCalledWith(
        REPO,
        7,
        "origin",
        LINKED_DEFAULT,
        false,
        undefined,
      ),
    );
  });

  it("a removal of the resolved default refuses the create", async () => {
    useWorktreeRemovalStore.setState({
      byRepo: { [REPO]: { [RESOLVED_DEFAULT]: {} as WorktreeRemoval } },
    });
    const { user } = setup();
    await openDefault(user);
    await user.click(checkOutButton());
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith("This worktree is being removed."),
    );
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("holds the default until the rows name the main checkout", async () => {
    const { user, answer } = await openBeforeRows();
    expect(folder().value).toBe("");
    expect(folder()).toHaveAttribute(
      "placeholder",
      "Finding the main worktree…",
    );
    expect(checkOutButton()).toHaveAttribute("aria-disabled", "true");
    expect(checkOutButton()).toHaveAccessibleDescription(
      "Finding the main worktree…",
    );
    await user.keyboard("{Enter}");
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
    await act(async () => answer(linkedRows()));
    await waitFor(() => expect(folder().value).toBe(LINKED_DEFAULT));
    expect(checkOutButton()).not.toHaveAttribute("aria-disabled", "true");
  });

  it("a failed row read lets the user type a folder", async () => {
    vi.mocked(listUserWorktrees).mockRejectedValue(new Error("read failed"));
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    const { user } = setup({ apiRef });
    act(() => apiRef.current?.openFromPalette());
    await waitFor(() =>
      expect(folder()).toHaveAttribute(
        "placeholder",
        "Path for the new worktree",
      ),
    );
    expect(folder().value).toBe("");
    expect(checkOutButton()).toHaveAccessibleDescription(
      "Enter a folder for the worktree.",
    );
    await user.type(folder(), "E:/x/y");
    expect(checkOutButton()).not.toHaveAttribute("aria-disabled", "true");
  });

  it("a Browse pick before the rows answer is submittable", async () => {
    vi.mocked(openDialog).mockResolvedValue("D:\\reviews");
    const { user } = await openBeforeRows();
    await user.click(
      screen.getByRole("button", {
        name: "Browse for the folder to create it in",
      }),
    );
    await waitFor(() => expect(folder().value).toBe("D:/reviews/pr-7"));
    expect(checkOutButton()).not.toHaveAttribute("aria-disabled", "true");
  });

  it("the reset confirm names the resolved folder and retries the echo", async () => {
    vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(
      diverged({ path: DEFAULT_TARGET }),
    );
    const { user } = setup();
    await openDefault(user);
    await user.click(checkOutButton());
    const dialog = await screen.findByRole("dialog", RESET_DIALOG);
    const shown = dialog.querySelector("span.block > span.flex.min-w-0");
    expect(shownText(shown)).toBe(RESOLVED_DEFAULT);
    expect(shown?.querySelectorAll(".sr-only")).toHaveLength(1);
    expect(shown?.querySelector(".sr-only")?.textContent ?? "").toBe(
      RESOLVED_DEFAULT,
    );
    await user.click(
      within(dialog).getByRole("button", {
        name: "Discard 1 commit and reset",
      }),
    );
    await waitFor(() => expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(2));
    expect(vi.mocked(ghPrCheckoutWorktree).mock.calls[1]?.[3]).toBe(
      DEFAULT_TARGET,
    );
    expect(vi.mocked(ghPrCheckoutWorktree).mock.calls[1]?.[5]).toBe(HEAD_A);
  });
});

type Flavor = "plain" | "worktree";
type Route = "gh" | "native";

const CHECKOUT_SPIES = {
  plain: { native: nativePrCheckout },
  worktree: { gh: ghPrCheckoutWorktree, native: nativePrCheckoutWorktree },
} satisfies Record<Flavor, Partial<Record<Route, unknown>>>;

const ALL_CHECKOUT_SPIES = [
  nativePrCheckout,
  ghPrCheckoutWorktree,
  nativePrCheckoutWorktree,
];

async function pressCheckout(
  user: ReturnType<typeof userEvent.setup>,
  flavor: Flavor,
) {
  if (flavor === "plain") {
    await user.click(screen.getByRole("button", { name: "Checkout" }));
    return;
  }
  await openFromMenu(user);
  await user.click(screen.getByRole("button", { name: "Check out" }));
}

async function expectRoute(flavor: Flavor, route: Route) {
  const spies: Partial<Record<Route, (typeof ALL_CHECKOUT_SPIES)[number]>> =
    CHECKOUT_SPIES[flavor];
  const fired = spies[route];
  await waitFor(() => expect(fired).toHaveBeenCalledTimes(1));
  for (const spy of ALL_CHECKOUT_SPIES)
    if (spy !== fired) expect(spy).not.toHaveBeenCalled();
}

describe("checkout routing", () => {
  it.each<[string, ForgeProvider | null, string, Flavor, Route]>([
    ["github, cached 2.98.0", "github", "2.98.0", "plain", "native"],
    ["github, cached 2.98.0", "github", "2.98.0", "worktree", "gh"],
    ["github, cached 2.94.0", "github", "2.94.0", "plain", "native"],
    ["github, cached 2.94.0", "github", "2.94.0", "worktree", "native"],
    ["gitlab", "gitlab", "2.98.0", "plain", "native"],
    ["gitlab", "gitlab", "2.98.0", "worktree", "native"],
    ["bitbucket", "bitbucket", "2.98.0", "plain", "native"],
    ["bitbucket", "bitbucket", "2.98.0", "worktree", "native"],
    ["unknown provider", null, "2.98.0", "plain", "native"],
    ["unknown provider", null, "2.98.0", "worktree", "native"],
  ])(
    "%s (provider %s, gh %s): the %s checkout routes %s",
    async (_label, provider, ghVersion, flavor, route) => {
      const { user } = setup({ provider }, { ghVersion });
      await pressCheckout(user, flavor);
      await expectRoute(flavor, route);
      // The cache already answers: no press, and no opening, spawns gh here.
      expect(ghAccounts).not.toHaveBeenCalled();
    },
  );

  it.each<[string, string, Route]>([
    ["gh not found, or a version line that won't parse", "", "native"],
    ["an unparseable version", "garbage", "native"],
    ["a version missing its patch", "2.98", "gh"],
  ])(
    "github with %s (gh %j) routes the worktree flavor %s",
    async (_label, ghVersion, route) => {
      const { user } = setup({}, { ghVersion });
      await pressCheckout(user, "worktree");
      await expectRoute("worktree", route);
    },
  );

  it("github with a failed gh read routes the worktree flavor native", async () => {
    vi.mocked(ghAccounts).mockRejectedValue(new Error("gh exploded"));
    const { user, client } = setup({}, { ghVersion: null });
    await openFromMenu(user);
    await waitFor(() =>
      expect(client.getQueryState(ghAccountsOptions().queryKey)?.status).toBe(
        "error",
      ),
    );
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await expectRoute("worktree", "native");
  });

  it("a forced retry stays on the route its first attempt took", async () => {
    vi.mocked(ghAccounts).mockImplementation(
      () => new Promise(() => undefined),
    );
    vi.mocked(nativePrCheckoutWorktree).mockRejectedValueOnce(diverged());
    const { user, client } = setup({}, { ghVersion: null });
    await openFromMenu(user);
    await user.click(screen.getByRole("button", { name: "Check out" }));
    const dialog = await screen.findByRole("dialog", RESET_DIALOG);
    // A version landing now would route a fresh press to gh; the retry must
    // still reach the engine whose refusal measured the head.
    act(() =>
      client.setQueryData(ghAccountsOptions().queryKey, {
        version: "2.98.0",
        accounts: [],
      }),
    );
    await user.click(
      within(dialog).getByRole("button", {
        name: "Discard 1 commit and reset",
      }),
    );
    await waitFor(() =>
      expect(nativePrCheckoutWorktree).toHaveBeenCalledTimes(2),
    );
    expect(vi.mocked(nativePrCheckoutWorktree).mock.calls[1]).toEqual([
      REPO,
      7,
      "origin",
      ".gitdesktop/worktrees/pr-7",
      true,
      HEAD_A,
    ]);
    expect(ghPrCheckoutWorktree).not.toHaveBeenCalled();
  });

  it("a merge request's reset names the MR and retries native", async () => {
    vi.mocked(nativePrCheckoutWorktree).mockRejectedValueOnce(diverged());
    const { user } = setup({ provider: "gitlab", prNoun: "merge request" });
    await openFromMenu(user, "!7");
    await user.click(screen.getByRole("button", { name: "Check out" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Reset this worktree to the MR?",
    });
    expect(dialog).toHaveTextContent(
      "has commits that aren't on the merge request, so it can't fast-forward.",
    );
    await user.click(
      within(dialog).getByRole("button", {
        name: "Discard 1 commit and reset",
      }),
    );
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "Worktree reset to the MR",
        expect.anything(),
      ),
    );
    expect(vi.mocked(nativePrCheckoutWorktree).mock.calls[1]?.slice(4)).toEqual(
      [true, HEAD_A],
    );
  });

  it("a merge request's existing worktree names the MR", async () => {
    withReviewTree();
    const { user } = setup({
      provider: "gitlab",
      prNoun: "merge request",
    });
    await openLoadedFromMenu(user, "!7");
    expect(
      await screen.findByText("This merge request already has a worktree."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Update to MR" }),
    ).toBeInTheDocument();
  });

  it("a merge request's number reads !N on the caret, popover and toast", async () => {
    const { user } = setup({ provider: "gitlab", prNoun: "merge request" });
    await user.click(
      screen.getByRole("button", { name: "Checkout options for !7" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: /Check out in a worktree/ }),
    );
    expect(
      await screen.findByText("Check out !7 in a worktree"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "Checked out !7 in a worktree",
        expect.anything(),
      ),
    );
  });

  it("a merge request left before its reset names it !N", async () => {
    let reject!: (e: unknown) => void;
    vi.mocked(nativePrCheckoutWorktree).mockImplementationOnce(
      () =>
        new Promise((_, rej) => {
          reject = rej;
        }),
    );
    const { user } = setup({ provider: "gitlab", prNoun: "merge request" });
    await user.click(
      screen.getByRole("button", { name: "Checkout options for !7" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: /Check out in a worktree/ }),
    );
    await waitFor(() => expect(document.activeElement).toBe(folder()));
    await user.click(screen.getByRole("button", { name: "Check out" }));
    await waitFor(() =>
      expect(nativePrCheckoutWorktree).toHaveBeenCalledTimes(1),
    );
    act(() => useUiStore.setState({ repoPath: "C:/repos/other" }));
    await act(async () => reject(diverged()));
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith(
        "You left !7 before its worktree could be reset, so nothing was discarded.",
      ),
    );
  });

  it("a merge request's dismissed reset names it !N", async () => {
    withReviewTree();
    let reject!: (e: unknown) => void;
    vi.mocked(nativePrCheckoutWorktree).mockImplementationOnce(
      () =>
        new Promise((_, rej) => {
          reject = rej;
        }),
    );
    const { user } = setup({
      provider: "gitlab",
      prNoun: "merge request",
    });
    await user.click(
      screen.getByRole("button", { name: "Checkout options for !7" }),
    );
    const item = await screen.findByRole("menuitem", {
      name: /Check out in a worktree/,
    });
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await act(async () => undefined);
    await user.click(item);
    await user.click(
      await screen.findByRole("button", { name: "Update to MR" }),
    );
    await waitFor(() =>
      expect(nativePrCheckoutWorktree).toHaveBeenCalledTimes(1),
    );
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Update to MR" })).toBeNull(),
    );
    await act(async () => reject(diverged({ path: REVIEW_TREE })));
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith(
        "The worktree for !7 has commits that aren't on the merge request, so nothing was updated or discarded. Choose Check out in a worktree… again to review the reset.",
      ),
    );
  });

  it("the running reason and held caret read !N for a merge request", () => {
    const running = {
      kind: "checkout",
      target: 9,
      lens: "origin",
      stack: null,
      members: null,
      paused: false,
    } as const;
    expect(checkoutRunningReason(running, false, "merge request")).toBe(
      "Checking out !9…",
    );
    expect(checkoutRunningReason(running, false, "pull request")).toBe(
      "Checking out #9…",
    );
    render(
      <HeldCheckoutCaret number={7} reason="Held" prNoun="merge request" />,
    );
    expect(
      screen.getByRole("button", { name: "Checkout options for !7" }),
    ).toBeInTheDocument();
  });

  it("a native worktree checkout holds under the shared checkout write kind", async () => {
    let settle!: () => void;
    vi.mocked(nativePrCheckoutWorktree).mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          settle = res;
        }),
    );
    function Probe() {
      const run = useCheckoutPrWorktree(REPO);
      const running = pendingWriteOfKind(usePendingPrWrites(REPO), "checkout");
      return (
        <>
          <button
            type="button"
            onClick={() =>
              void run
                .mutateAsync({
                  number: 7,
                  lens: "origin",
                  provider: "bitbucket",
                  path: "C:/repos/demo-pr-7",
                  force: false,
                })
                .catch(() => undefined)
            }
          >
            Run
          </button>
          <output>{checkoutRunningReason(running, true) ?? "idle"}</output>
        </>
      );
    }
    const user = userEvent.setup();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Run" }));
    // The reason the plain half and the caret item show while it runs.
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Checking out…"),
    );
    expect(nativePrCheckoutWorktree).toHaveBeenCalledTimes(1);
    await act(async () => settle());
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("idle"),
    );
  });
});

describe("existing-worktree match", () => {
  const withTrees = (...branches: string[]) =>
    vi
      .mocked(listUserWorktrees)
      .mockResolvedValue([
        worktree({}),
        ...branches.map((branch, i) =>
          worktree({ path: `D:/elsewhere/tree-${i}`, branch, isMain: false }),
        ),
      ]);

  it("recognizes a worktree by the branch the plan names, beside the user's bare namesake", async () => {
    withTrees("feat/x", "alice/feat/x");
    const { user } = setup({ worktreeBranch: "alice/feat/x" });
    await openLoadedFromMenu(user);
    expect(
      await screen.findByRole("button", { name: /^Update to/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("alice/feat/x", { selector: "code" }),
    ).toBeInTheDocument();
  });

  it("opens nothing before the plan has answered, then finds its worktree", async () => {
    withTrees("feat/x", "alice/feat/x");
    const planReason = "Checking which branch is checked out…";
    const apiRef = createRef<PrWorktreeCheckoutHandle>();
    const { user, rerender } = setup({
      worktreeBranch: null,
      planReason,
      apiRef,
    });
    expect(caret()).toHaveAttribute("aria-disabled", "true");
    expect(caret()).toHaveAccessibleDescription(planReason);
    await user.click(caret());
    expect(screen.queryByRole("menuitem")).toBeNull();
    act(() => apiRef.current?.openFromPalette());
    expect(screen.queryByLabelText("Folder")).toBeNull();
    rerender({ worktreeBranch: "alice/feat/x", apiRef });
    await openLoadedFromMenu(user);
    expect(
      await screen.findByRole("button", { name: /^Update to/ }),
    ).toBeInTheDocument();
  });

  it("holds the open menu's item when the plan is asked for again", async () => {
    const planReason = "Checking which branch is checked out…";
    const { user, rerender } = setup();
    await user.click(caret());
    const item = await screen.findByRole("menuitem", {
      name: /Check out in a worktree/,
    });
    expect(item).not.toHaveAttribute("aria-disabled", "true");
    rerender({ planReason, worktreeBranch: null });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveTextContent(planReason);
  });

  /** Presses the item and returns with the menu still closing, so the caller's
   *  next render lands inside the wait. */
  async function pressItem(user: ReturnType<typeof userEvent.setup>) {
    await user.click(caret());
    const item = await screen.findByRole("menuitem", {
      name: /Check out in a worktree/,
    });
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await act(async () => undefined);
    expect(item).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(item);
    expect(screen.queryByRole("dialog")).toBeNull();
  }

  // Control for both: call the pressed render's openPopover after the wait.
  it("opens nothing when the plan is asked for again while the menu closes", async () => {
    withTrees("feat/x");
    const { user, rerender } = setup();
    await pressItem(user);
    rerender({
      planReason: "Checking which branch is checked out…",
      worktreeBranch: null,
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // Past the menu's close, where the popover would have opened.
    await act(() => new Promise((r) => setTimeout(r, 200)));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens on the worktree the plan names once the menu has closed", async () => {
    withTrees("feat/x", "alice/feat/x");
    const { user, rerender } = setup();
    await pressItem(user);
    rerender({ worktreeBranch: "alice/feat/x" });
    const open = await screen.findByRole("button", { name: "Open worktree" });
    expect(
      screen.getByText("alice/feat/x", { selector: "code" }),
    ).toBeInTheDocument();
    await user.click(open);
    expect(openWorktree).toHaveBeenCalledWith("D:/elsewhere/tree-1");
  });

  it("never presents the user's own worktree on the bare name as the pull request's", async () => {
    withTrees("feat/x");
    const { user } = setup({ worktreeBranch: "alice/feat/x" });
    await openLoadedFromMenu(user);
    await waitFor(() => expect(document.activeElement).toBe(folder()));
    expect(screen.queryByRole("button", { name: /^Update to/ })).toBeNull();
    // The form names the branch the worktree will be on.
    expect(
      screen.getByText("alice/feat/x", { selector: "code" }),
    ).toBeInTheDocument();
  });

  it.each([
    ["pull request", "#7", "Checks out PR #7 in its own folder"],
    ["merge request", "!7", "Checks out MR !7 in its own folder"],
  ] as const)(
    "without a plan opens the create form and names the %s by number",
    async (prNoun, ref, sentence) => {
      withTrees("feat/x", "alice/feat/x");
      const { user } = setup({ worktreeBranch: null, prNoun });
      await openLoadedFromMenu(user, ref);
      await waitFor(() => expect(document.activeElement).toBe(folder()));
      expect(screen.queryByRole("button", { name: /^Update to/ })).toBeNull();
      expect(screen.getByText(new RegExp(`^${sentence}`))).toBeInTheDocument();
    },
  );
});

describe("native checkout wire shapes", () => {
  async function capture(send: () => Promise<unknown>) {
    const previous = getTransport();
    const calls: { cmd: string; args: unknown }[] = [];
    installTransport({
      invoke: async (cmd: string, args?: unknown) => {
        calls.push({ cmd, args });
        return undefined;
      },
    } as Parameters<typeof installTransport>[0]);
    try {
      await send();
    } finally {
      installTransport(previous);
    }
    expect(calls).toHaveLength(1);
    return calls[0] as { cmd: string; args: object };
  }

  it("the plain checkout sends its command's camelCase keys", async () => {
    const call = await capture(() => api.nativePrCheckout(REPO, 7, "origin"));
    expect(call.cmd).toBe("native_pr_checkout");
    expect(Object.keys(call.args).sort()).toEqual([
      "lens",
      "number",
      "repoPath",
    ]);
  });

  it("the plan sends its command's camelCase keys, the head's included", async () => {
    const head = {
      headRefName: "feat/x",
      crossRepository: true,
      headRepositoryOwner: "alice",
      headRepository: "alice/demo",
      originRepository: null,
    };
    const call = await capture(() =>
      api.gitPrCheckoutPlan(REPO, 7, "upstream", head),
    );
    expect(call).toEqual({
      cmd: "pr_checkout_plan",
      args: { repoPath: REPO, number: 7, lens: "upstream", head },
    });
  });

  it("the worktree checkout sends its command's camelCase keys", async () => {
    const call = await capture(() =>
      api.nativePrCheckoutWorktree(
        REPO,
        7,
        "origin",
        "C:/repos/demo-pr-7",
        true,
        HEAD_A,
      ),
    );
    expect(call.cmd).toBe("native_pr_checkout_worktree");
    expect(Object.keys(call.args).sort()).toEqual([
      "expectedHead",
      "force",
      "lens",
      "number",
      "path",
      "repoPath",
    ]);
    expect(call.args).toMatchObject({ force: true, expectedHead: HEAD_A });
  });
});

// Controls: drop the away part of any copy, or report through toastError; red: that
// away row.
describe.each([
  ["home", "", undefined],
  ["away", " in demo", "In demo"],
])("a worktree checkout that settles with the user %s", (where, away, note) => {
  it.each([
    ["create", `Checked out #7${away} in a worktree`],
    ["update", `Worktree updated to the PR${away}`],
    ["current", `Worktree already up to date${away}.`],
    ["reset", `Worktree reset to the PR${away}`],
    ["failure", null],
  ])("%s", async (kind, line) => {
    let landed = false;
    if (kind === "update" || kind === "current")
      vi.mocked(listUserWorktrees).mockImplementation(async () => [
        worktree({}),
        worktree({
          path: REVIEW_TREE,
          branch: "feat/x",
          isMain: false,
          head: kind === "update" && landed ? HEAD_B : HEAD_A,
        }),
      ]);
    if (kind === "reset")
      vi.mocked(ghPrCheckoutWorktree).mockRejectedValueOnce(diverged());
    const { user } = setup();
    let settle!: () => void;
    vi.mocked(ghPrCheckoutWorktree).mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          settle = () => {
            landed = true;
            if (kind === "failure") reject({ kind: "git", message: "boom" });
            else resolve(undefined);
          };
        }),
    );
    if (kind === "update" || kind === "current") {
      await openLoadedFromMenu(user);
      await user.click(
        await screen.findByRole("button", { name: "Update to PR" }),
      );
    } else {
      await openFromMenu(user);
      await user.click(screen.getByRole("button", { name: "Check out" }));
    }
    if (kind === "reset")
      await user.click(
        await screen.findByRole("button", {
          name: "Discard 1 commit and reset",
        }),
      );
    await waitFor(() =>
      expect(ghPrCheckoutWorktree).toHaveBeenCalledTimes(
        kind === "reset" ? 2 : 1,
      ),
    );
    if (where === "away")
      act(() => useUiStore.setState({ repoPath: "C:/other" }));
    await act(async () => settle());
    if (line === null) {
      await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledTimes(1));
      expect(toastErrorSpy.mock.calls[0][1]?.description).toBe(note);
      expect(toastSuccess).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
      expect(toastSuccess.mock.calls[0][0]).toBe(line);
    }
  });
});
