// "Amend last commit" over a running commit: HEAD is about to change, so the amend
// is refused at the request, at the confirm and right before it lands.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAmendWithConfirm } from "@/features/history/useAmendCommit";
import { EMPTY_BRANCH_RULES } from "@/lib/branch-rules/types";
import {
  gitCommit,
  gitCommitDetails,
  gitStatus,
  gitUnpushedCount,
} from "@/lib/git/api";
import { useCommit } from "@/lib/git/queries";
import type { RepoStatus } from "@/lib/git/types";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitCommit: vi.fn(),
  gitCommitDetails: vi.fn(),
  gitStatus: vi.fn(),
  gitUnpushedCount: vi.fn(),
}));
vi.mock("@/lib/branch-rules/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/branch-rules/queries")>()),
  useEffectiveBranchRules: () => EMPTY_BRANCH_RULES,
  useEffectiveBranchRulesSettling: () => false,
}));

const REPO = "/repo-a";
const REPO_B = "/repo-b";
const HASH = "abcdef0123".repeat(4);
const RUNNING = "A commit is still running — try again when it finishes.";
const WAITING =
  "A failed commit's message is waiting for Generate to finish. Try again after that.";
const DETAILS = {
  hash: HASH,
  subject: "Add the thing",
  body: "",
  author: "Ann",
  authorEmail: "ann@example.com",
  date: "2026-11-07T23:58:04+01:00",
  committerDate: "2026-11-07T23:58:04+01:00",
};

/** `ahead` 0 is a pushed HEAD, whose amend asks first; 1 amends at once. */
const status = (ahead: number) =>
  ({
    branch: {
      name: "main",
      detached: false,
      oid: HASH,
      upstream: "origin/main",
      ahead,
      behind: 0,
      upstreamGone: false,
    },
    entries: [],
  }) as unknown as RepoStatus;

function Harness() {
  const { requestAmend, forcePushDialog } = useAmendWithConfirm(REPO);
  const here = useCommit(REPO);
  const elsewhere = useCommit(REPO_B);
  return (
    <>
      <button type="button" onClick={() => requestAmend(HASH)}>
        Amend
      </button>
      <button type="button" onClick={() => void forcePushDialog.onConfirm()}>
        Confirm
      </button>
      <button
        type="button"
        onClick={() => void here.mutateAsync({ title: "Next" })}
      >
        Commit here
      </button>
      <button
        type="button"
        onClick={() => void elsewhere.mutateAsync({ title: "Next" })}
      >
        Commit elsewhere
      </button>
      <output data-testid="open">{String(forcePushDialog.open)}</output>
      <output data-testid="upstream">{forcePushDialog.upstream ?? ""}</output>
    </>
  );
}

const press = (name: string) =>
  userEvent.click(screen.getByRole("button", { name }));
const open = () => screen.getByTestId("open").textContent;

/** Rendered with its status read, unless `ahead` is null: then it never lands. */
async function renderHarness(ahead: number | null) {
  vi.mocked(gitStatus).mockImplementation(() =>
    ahead === null
      ? new Promise(() => undefined)
      : Promise.resolve(status(ahead)),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(DEFAULT_SETTINGS));
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  if (ahead !== null)
    await waitFor(() =>
      expect(screen.getByTestId("upstream").textContent).toBe("origin/main"),
    );
}

let toastError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  toastError = vi.spyOn(toast, "error");
  vi.mocked(gitCommit).mockImplementation(() => new Promise(() => undefined));
  vi.mocked(gitCommitDetails).mockResolvedValue(DETAILS);
  vi.mocked(gitUnpushedCount).mockResolvedValue({
    count: 1,
    basis: "remotes",
    defaultBranch: null,
    headOid: HASH,
  });
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
});

afterEach(() => {
  toastError.mockRestore();
  act(() => useUiStore.setState(useUiStore.getInitialState(), true));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function expectRefused(why = RUNNING) {
  expect(toastError.mock.calls).toEqual([[why]]);
  expect(useUiStore.getState()).toMatchObject({
    amendingHash: null,
    commitTitle: "",
  });
}

it("refuses the request, ahead of an unread status", async () => {
  await renderHarness(null);
  await press("Commit here");
  await press("Amend");
  expectRefused();
  expect(gitCommitDetails).not.toHaveBeenCalled();
});

it("refuses the confirm when the commit started under the open dialog", async () => {
  await renderHarness(0);
  await press("Amend");
  expect(open()).toBe("true");
  await press("Commit here");
  await press("Confirm");
  expectRefused();
  expect(open()).toBe("false");
  expect(gitCommitDetails).not.toHaveBeenCalled();
});

it("refuses the landing when the commit started while the message loaded", async () => {
  let load!: () => void;
  vi.mocked(gitCommitDetails).mockImplementation(
    () =>
      new Promise((resolve) => {
        load = () => resolve(DETAILS);
      }),
  );
  await renderHarness(1);
  await press("Amend");
  expect(toastError).not.toHaveBeenCalled();
  await press("Commit here");
  await act(async () => load());
  expectRefused();
});

it("amends while a commit runs in another repository", async () => {
  await renderHarness(1);
  await press("Commit elsewhere");
  await press("Amend");
  await waitFor(() =>
    expect(useUiStore.getState()).toMatchObject({
      amendingHash: HASH,
      commitTitle: "Add the thing",
    }),
  );
  expect(toastError).not.toHaveBeenCalled();
});

it("refuses while a commit is filed with none running, and not after", async () => {
  await renderHarness(1);
  let id = 0;
  act(() => {
    id = useUiStore.getState().filePendingCommit(REPO, null);
  });
  await press("Amend");
  expectRefused(WAITING);
  expect(gitCommitDetails).not.toHaveBeenCalled();
  act(() => useUiStore.getState().dropPendingCommit(id));
  await press("Amend");
  await waitFor(() => expect(useUiStore.getState().amendingHash).toBe(HASH));
});

it("names the running commit while its own message is filed", async () => {
  await renderHarness(1);
  act(() => void useUiStore.getState().filePendingCommit(REPO, null));
  await press("Commit here");
  await press("Amend");
  expectRefused();
});

it("amends while another repository's failed message waits", async () => {
  await renderHarness(1);
  act(() => void useUiStore.getState().filePendingCommit(REPO_B, null));
  await press("Amend");
  await waitFor(() => expect(useUiStore.getState().amendingHash).toBe(HASH));
  expect(toastError).not.toHaveBeenCalled();
});
