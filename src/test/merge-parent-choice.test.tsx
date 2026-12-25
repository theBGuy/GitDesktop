import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHERRY_PICK_ALREADY_APPLIED } from "@/features/history/commit-confirms";
import {
  MergeParentDialog,
  type MergePickTarget,
} from "@/features/history/HistoryDialogs";
import { gitCherryPick, gitCommitParents, gitRevert } from "@/lib/git/api";
import { useUiStore } from "@/lib/stores/ui";
import { toastErrorWithNote } from "@/lib/toast";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitCherryPick: vi.fn(),
  gitCommitParents: vi.fn(),
  gitRevert: vi.fn(),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastErrorWithNote: vi.fn(),
}));

const REPO_A = "C:/repo-a";
const REPO_B = "C:/repo-b";
/** Non-zero hex, so the oid-width guard never reads a zero run. */
const MERGE = "abcdef0123".repeat(4);
const TARGET: MergePickTarget = { hash: MERGE, op: "revert" };

beforeEach(() => {
  unmockedCommands.length = 0;
  vi.mocked(gitCommitParents).mockImplementation(async (_repo, hash) => [
    { hash: `1${hash.slice(1)}`, subject: "first parent" },
    { hash: `2${hash.slice(1)}`, subject: "second parent" },
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => useUiStore.setState(useUiStore.getInitialState(), true));
  expect(unmockedCommands).toEqual([]);
});

const parent = (n: number) =>
  screen.getByRole("radio", { name: new RegExp(`^Parent ${n} `) });

/** The dialog as an unkeyed host mounts it: one instance across a switch. */
function dialogs() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (repo: string, target: MergePickTarget | null) => (
    <QueryClientProvider client={client}>
      <MergeParentDialog
        repoPath={repo}
        target={target}
        openedIn={target ? repo : null}
        onClose={() => undefined}
      />
    </QueryClientProvider>
  );
}

it("a host's switch guard never carries the chosen parent into another repository", async () => {
  const dialog = dialogs();
  const user = userEvent.setup();
  const { rerender } = render(dialog(REPO_A, TARGET));
  await screen.findByText("second parent");
  expect(parent(1).getAttribute("aria-checked")).toBe("true");
  await user.click(parent(2));
  expect(parent(2).getAttribute("aria-checked")).toBe("true");

  // The host's repository-switch guard clears the target without a close.
  rerender(dialog(REPO_A, null));
  rerender(dialog(REPO_B, TARGET));
  await screen.findByText("second parent");
  expect(vi.mocked(gitCommitParents)).toHaveBeenCalledWith(REPO_B, MERGE);
  expect(parent(1).getAttribute("aria-checked")).toBe("true");
  expect(parent(2).getAttribute("aria-checked")).toBe("false");
});

/** Runs `op` on the merge in A, leaves it unsettled and opens B's dialog. */
async function leaveMidRun(op: MergePickTarget["op"]) {
  let settle!: (applied: boolean) => void;
  let fail!: (e: unknown) => void;
  const run = () =>
    new Promise<boolean>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
  vi.mocked(gitCherryPick).mockReset().mockImplementationOnce(run);
  vi.mocked(gitRevert)
    .mockReset()
    .mockImplementationOnce(async () => void (await run()));
  const dialog = dialogs();
  const target: MergePickTarget = { hash: MERGE, op };
  const confirm = () =>
    screen.getByRole("button", {
      // The spinner's label joins the name while it runs.
      name: op === "revert" ? /Revert commit$/ : /Cherry-pick commit$/,
    });
  useUiStore.setState({ repoPath: REPO_A });
  const { rerender } = render(dialog(REPO_A, target));
  await screen.findByText("second parent");
  await userEvent.click(confirm());
  await waitFor(() =>
    expect(confirm()).toHaveAttribute("aria-disabled", "true"),
  );
  act(() => useUiStore.setState({ repoPath: REPO_B }));
  rerender(dialog(REPO_A, null));
  rerender(dialog(REPO_B, target));
  await screen.findByText("second parent");
  return {
    confirm,
    back: () => {
      act(() => useUiStore.setState({ repoPath: REPO_A }));
      rerender(dialog(REPO_B, null));
      rerender(dialog(REPO_A, target));
    },
    settle: (applied: boolean) => act(async () => settle(applied)),
    fail: (e: unknown) => act(async () => fail(e)),
  };
}

it.each(["revert", "cherry-pick"] as const)(
  "a %s running in the repository left holds nothing in the next",
  async (op) => {
    const { confirm } = await leaveMidRun(op);
    expect(confirm()).not.toHaveAttribute("aria-disabled", "true");
    expect(confirm().querySelector("svg")).toBeNull();
    await userEvent.click(confirm());
    expect(
      vi.mocked(op === "revert" ? gitRevert : gitCherryPick).mock.lastCall?.[0],
    ).toBe(REPO_B);
  },
);

it.each(["revert", "cherry-pick"] as const)(
  "coming back mid-%s finds the dialog held until it settles",
  async (op) => {
    const { confirm, back, settle } = await leaveMidRun(op);
    back();
    await waitFor(() =>
      expect(confirm()).toHaveAttribute("aria-disabled", "true"),
    );
    expect(confirm().querySelector("svg")).not.toBeNull();
    await userEvent.click(confirm());
    const command = vi.mocked(op === "revert" ? gitRevert : gitCherryPick);
    expect(command).toHaveBeenCalledTimes(1);
    await settle(true);
    await waitFor(() =>
      expect(confirm()).not.toHaveAttribute("aria-disabled", "true"),
    );
  },
);

it("a pick that settles after the switch names its repository", async () => {
  const success = vi.spyOn(toast, "success");
  const { settle } = await leaveMidRun("cherry-pick");
  await settle(true);
  expect(success.mock.calls).toEqual([["Cherry-picked abcdef0 in repo-a"]]);
});

// Control: drop the away part of the revert's line; red: the away row.
it.each([
  ["away", "Reverted abcdef0 in repo-a"],
  ["back home", "Reverted abcdef0"],
])("a merge revert settled with the user %s says %s", async (where, line) => {
  const success = vi.spyOn(toast, "success").mockClear();
  const { settle, back } = await leaveMidRun("revert");
  if (where === "back home") back();
  await settle(true);
  expect(success.mock.calls).toEqual([[line]]);
});

it("a pick already applied notes the repository left", async () => {
  const info = vi.spyOn(toast, "info");
  const { settle } = await leaveMidRun("cherry-pick");
  await settle(false);
  expect(info.mock.calls).toEqual([
    [CHERRY_PICK_ALREADY_APPLIED, { description: "In repo-a" }],
  ]);
});

it("a revert that fails after the switch notes the repository left", async () => {
  const error = { kind: "git", message: "boom" };
  const success = vi.spyOn(toast, "success").mockClear();
  const { fail } = await leaveMidRun("revert");
  await fail(error);
  expect(success).not.toHaveBeenCalled();
  expect(vi.mocked(toastErrorWithNote).mock.calls).toEqual([
    [error, "In repo-a"],
  ]);
});
