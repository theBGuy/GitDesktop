import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { FileHistoryDialog } from "@/features/history/FileHistoryDialog";
import { BrowseRegistryDialog } from "@/features/settings/mcp/BrowseRegistryDialog";
import type { CommitSummary } from "@/lib/git/types";
import type { McpServer } from "@/lib/settings/api";
import {
  type RegistryCandidate,
  type RegistryPage,
  searchRegistry,
} from "@/lib/settings/mcp-registry";
import { watchHeldEnter } from "./held-enter";
import { unmockedCommands } from "./setup";

// One object for every render: the dialog derives its rows from `data`.
const reads = vi.hoisted(() => ({
  fileLog: {
    data: undefined as { pages: unknown[][] } | undefined,
    isPending: false,
    isError: false,
    isPaused: false,
    isFetching: false,
    isFetchNextPageError: false,
    isFetchingNextPage: false,
    hasNextPage: true,
    fetchNextPage: (() => undefined) as () => unknown,
  },
  diff: {
    data: undefined,
    isPending: true,
    isError: false,
    isPaused: false,
    isFetching: true,
    isPlaceholderData: false,
  },
}));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useFileLog: () => reads.fileLog,
  useCommitFileDiff: () => reads.diff,
  useCommitAuthorAvatarIndex: () => undefined,
}));

// The diff pane is beside the point; its lazy chunk would read files.
vi.mock("@/features/diff/DiffSurfaceLazy", () => ({
  DiffSurface: () => null,
}));

vi.mock("@/lib/settings/mcp-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/mcp-registry")>()),
  searchRegistry: vi.fn(),
  ghRepoStats: vi.fn(async () => ({})),
  npmWeeklyDownloadsBatch: vi.fn(async () => ({})),
}));

afterEach(cleanup);
afterAll(() => expect(unmockedCommands).toEqual([]));

const hash = (i: number) => (i + 1).toString(16).padStart(40, "a");
const summary = (i: number) =>
  ({
    hash: hash(i),
    subject: `Commit ${i}`,
    author: "Ada",
    authorEmail: "",
    date: "2026-11-01T10:00:00Z",
    committerDate: "2026-11-01T10:00:00Z",
    tags: [],
    isMerge: false,
  }) satisfies CommitSummary;

/** Flushes react-query's batched notify, so a negative assertion reads the
 *  settled render. */
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

describe("FileHistoryDialog's Load more", () => {
  it("a held Enter on Load more loads one page; a fresh press loads the next", async () => {
    const more = vi.fn();
    reads.fileLog.data = { pages: [[summary(0), summary(1)]] };
    reads.fileLog.fetchNextPage = more;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <FileHistoryDialog
          repoPath="C:/r"
          path="src/a.ts"
          open
          onOpenChange={() => undefined}
        />
      </QueryClientProvider>,
    );
    const button = await screen.findByRole("button", { name: "Load more" });
    button.focus();
    // The fake read never goes busy, so each repeat reaches an enabled button,
    // as one does once a page lands under a held key.
    const user = userEvent.setup();
    await user.keyboard("{Enter>3}");
    expect(more).toHaveBeenCalledTimes(1);
    await user.keyboard("{Enter}");
    expect(more).toHaveBeenCalledTimes(2);
  });
});

describe("BrowseRegistryDialog's Load more", () => {
  const candidate = (i: number): RegistryCandidate => ({
    server: {
      name: `server-${i}`,
      transport: "stdio",
      command: "npx",
      args: [],
      env: {},
      enabled: true,
    } as unknown as McpServer,
    registryName: `io.example/server-${i}`,
    title: `Server ${i}`,
    needsSetup: false,
    repo: null,
    npmPackage: null,
    status: "active",
    publishedAt: null,
    updatedAt: null,
  });

  it("an Enter held while a page lands asks for that page only", async () => {
    let land!: () => void;
    const second = new Promise<RegistryPage>((resolve) => {
      land = () =>
        resolve({ candidates: [candidate(2), candidate(3)], nextCursor: "c2" });
    });
    vi.mocked(searchRegistry).mockImplementation(async ({ cursor }) =>
      cursor
        ? second
        : { candidates: [candidate(0), candidate(1)], nextCursor: "c1" },
    );
    const nextPages = () =>
      vi.mocked(searchRegistry).mock.calls.filter((c) => c[0].cursor).length;
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <BrowseRegistryDialog
          existing={[]}
          allowedHosts={[]}
          onAllowHost={() => undefined}
          onAdd={() => undefined}
          onClose={() => undefined}
        />
      </QueryClientProvider>,
    );
    const button = await screen.findByRole("button", { name: "Load more" });
    button.focus();
    const hold = watchHeldEnter(button, () => land());
    try {
      await userEvent.setup({ delay: 50 }).keyboard("{Enter>6}");
    } finally {
      hold.stop();
    }
    // The busy hold rendered under the key, then a repeat reached the re-enabled
    // button.
    expect(hold.states[0]).toBe("true");
    expect(hold.liveAfterBusy()).toBe(true);
    await screen.findByText("Server 3");
    await settle();
    expect(nextPages()).toBe(1);
  });
});
