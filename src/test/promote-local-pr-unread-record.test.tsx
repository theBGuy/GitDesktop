// Publish over the real local pull request store and its file: what it does when the file has
// no record to read.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PromoteLocalPrDialog } from "@/features/pulls/PromoteLocalPrDialog";
import { gitBranches } from "@/lib/git/api";
import type { Branch } from "@/lib/git/types";
import { type LocalPr, listLocalPrs, reloadLocalPrs } from "@/lib/pulls/local";
import { usePrCreateStore } from "@/lib/stores/pr-create";
import { useUiStore } from "@/lib/stores/ui";
import { putFile } from "./fixtures/settings-disk";
import { unmockedCommands } from "./setup";

// The create's push api is spied, never imported: only useCreatePr may name it
// (scripts/publish-hold-routes.test.mjs).
const forgePrCreate = vi.hoisted(() => vi.fn());
const lock = vi.hoisted(() => ({
  taken: 0,
  /** The file's reads and saves while the lock was held. */
  inside: { reads: 0, saves: 0 },
  /** The lock is free once this settles. */
  held: Promise.resolve() as Promise<void>,
}));

vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (_file: string, fn: () => Promise<unknown>) => {
    lock.taken++;
    await lock.held;
    const before = seen();
    try {
      return await fn();
    } finally {
      const { reads, saves } = seen();
      lock.inside.reads += reads - before.reads;
      lock.inside.saves += saves - before.saves;
    }
  },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranches: vi.fn(),
  // Never answered: the noun stays "pull request" and nothing gates on it.
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  forgePrCreate,
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (repo: string) => repo,
  repoIdentityUnmemoized: async (repo: string) => repo,
}));
// The notice of a kept damaged file is the store's own toast.
vi.mock("@/lib/store-set-aside-notice", () => ({
  noticeStoreSetAside: vi.fn(),
}));

const REPO = "C:/repo";
const PR: LocalPr = {
  id: "pr-1",
  title: "Feature",
  body: "",
  base: "main",
  head: "feat",
  status: "open",
  approved: true,
  approvedCommit: "e".repeat(40),
  labels: [],
  comments: [],
  createdAt: "2026-11-01T00:00:00Z",
};
const STORED = JSON.stringify({ [REPO]: [PR] });
const UNREADABLE =
  "This pull request's saved record couldn't be read, so nothing was merged, updated or published. Try again. If that doesn't help, edit the title or description, which saves the record again.";
const file = putFile("local-prs.json", STORED);
/** Every read and save of the file so far, under the lock or not. */
const seen = () => ({
  reads: file.reads,
  saves: file.writes.filter((write) => write === "save").length,
});

const publishButton = () =>
  // Unanchored: the running spinner leads the name with its own label.
  screen.getByRole("button", { name: /Publish to / });

/** Presses Publish, and has the file become `text` between the press and the write. */
async function pressPublish(text: string | null) {
  let free!: () => void;
  lock.held = new Promise((resolve) => {
    free = resolve;
  });
  const error = vi.spyOn(toast, "error").mockImplementation(() => "");
  const onOpenChange = vi.fn();
  const user = userEvent.setup();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <PromoteLocalPrDialog
        repoPath={REPO}
        pr={PR}
        open
        onOpenChange={onOpenChange}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(gitBranches).toHaveBeenCalled());
  await user.click(publishButton());
  await waitFor(() => expect(lock.taken).toBe(1));
  file.text = text;
  await act(async () => free());
  return { error, onOpenChange, user };
}

const row = (name: string) =>
  ({ name, isCurrent: false, archived: false, keepLocal: false }) as Branch;
const statuses = async () => (await listLocalPrs(REPO)).map((p) => p.status);

beforeEach(async () => {
  vi.clearAllMocks();
  useUiStore.setState({ repoPath: REPO });
  usePrCreateStore.setState({ byRepo: {} });
  vi.mocked(gitBranches).mockResolvedValue([row("main"), row("feat")]);
  // Its number can't be read, so the run ends at the create.
  forgePrCreate.mockResolvedValue({ number: 0, url: "" });
  vi.spyOn(toast, "warning").mockImplementation(() => "");
  file.text = STORED;
  await reloadLocalPrs();
  file.reads = 0;
  file.writes = [];
  lock.inside = { reads: 0, saves: 0 };
  lock.taken = 0;
  lock.held = Promise.resolve();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("PromoteLocalPrDialog over a record file it can't read", () => {
  it.each([
    ["empty", ""],
    ["missing", null],
    ["damaged", STORED.slice(0, -3)],
  ])(
    "a file that is %s publishes nothing and changes no status, says why, and Publish works once it can be read",
    async (name, text) => {
      const { error, onOpenChange, user } = await pressPublish(text);
      await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
      expect(error.mock.calls[0][0]).toBe(UNREADABLE);
      expect(forgePrCreate).not.toHaveBeenCalled();
      expect(await statuses()).toEqual(["open"]);
      expect(onOpenChange).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(publishButton()).not.toHaveAttribute("aria-disabled"),
      );

      if (name === "damaged") {
        // The first look put a readable file there, without the approval.
        const [saved] = JSON.parse(file.text ?? "")[REPO] as LocalPr[];
        expect(saved).toMatchObject({ status: "open", approved: false });
      } else {
        expect(file.text).toBe(text);
        file.text = STORED;
      }
      expect(lock.taken).toBe(1);
      await user.click(publishButton());
      await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
      expect(await statuses()).toEqual(["closed"]);
      expect(error).toHaveBeenCalledTimes(1);
      // The close reads the file and writes it under one lock: between two, another window
      // could close the record and leave the file cut off.
      expect(lock.taken).toBe(2);
      expect(seen().saves).toBeGreaterThan(0);
      expect(lock.inside).toEqual(seen());
    },
  );

  it.each<[string, Partial<LocalPr>, string]>([
    [
      "merged",
      { status: "merged" },
      "This pull request was merged, so it can't be published.",
    ],
    [
      "closed",
      { status: "closed" },
      "This pull request is no longer open, so it wasn't published.",
    ],
  ])(
    "a file that is empty for a moment, and then has the record %s, refuses it for that",
    async (_name, over, refusal) => {
      const theirs = JSON.stringify({ [REPO]: [{ ...PR, ...over }] });
      const reads = file.reads;
      const { error } = await pressPublish("");
      await waitFor(() => expect(file.reads).toBe(reads + 1), { interval: 1 });
      file.text = theirs;
      await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
      expect(error.mock.calls[0][0]).toBe(refusal);
      expect(forgePrCreate).not.toHaveBeenCalled();
      expect(file.text).toBe(theirs);
    },
  );
});
