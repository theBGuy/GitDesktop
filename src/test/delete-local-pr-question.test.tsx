// What the two delete questions of a local pull request say, in the row's menu and behind the
// palette action, over the same records.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PullRequestsPanel } from "@/features/pulls/PullRequestsPanel";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import {
  type LocalPr,
  listLocalPrs,
  type PendingMerge,
  type PendingUpdate,
} from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  gitRemotes: vi.fn(() => new Promise(() => undefined)),
  gitBranchMergeStates: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
}));

const REPO = "C:/repos/demo";
const update: PendingUpdate = {
  base: "main",
  head: "feat",
  worktreePath: "C:/data/wt/gd-resolve-1",
  worktreeId: "1",
  opId: "op-1",
  journalRepo: REPO,
  startedAt: "2026-11-02T00:00:00.000Z",
};
const merge: PendingMerge = { ...update, strategy: "squash", message: "m" };
const comments = [1, 2, 3].map((n) => ({
  id: `c${n}`,
  body: "x",
  createdAt: "2026-11-01T00:00:00.000Z",
}));
const END = " The branches are not affected.";
const LAST = " This cannot be undone.";
const PAUSED =
  " Its merge is paused on conflicts. That work is kept: you find it under “Show” at the top of this list.";
const UPDATE = "its unfinished conflict resolution, with the changes in it";

const CASES: [string, Partial<LocalPr>, string][] = [
  ["plain", {}, `Permanently deletes "A "b" c".${END}${LAST}`],
  [
    "one comment",
    { comments: comments.slice(0, 1) },
    `Permanently deletes "A "b" c" and its 1 comment.${END}${LAST}`,
  ],
  [
    "an update",
    { pendingUpdate: update },
    `Permanently deletes "A "b" c" and ${UPDATE}.${END}${LAST}`,
  ],
  [
    "an update with comments",
    { pendingUpdate: update, comments },
    `Permanently deletes "A "b" c", its 3 comments and ${UPDATE}.${END}${LAST}`,
  ],
  [
    "a paused merge",
    { pendingMerge: merge },
    `Permanently deletes "A "b" c".${PAUSED}${END}${LAST}`,
  ],
  [
    "closed, with an update",
    { status: "closed", pendingUpdate: update },
    `Permanently deletes "A "b" c".${END}${LAST}`,
  ],
  [
    "a malformed paused merge",
    { pendingMerge: { worktreePath: 7 } as unknown as PendingMerge },
    `Permanently deletes "A "b" c".${END}${LAST}`,
  ],
];

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
});
afterEach(cleanup);

async function mountWith(over: Partial<LocalPr>) {
  const pr: LocalPr = {
    id: "p",
    title: 'A "b" c',
    body: "",
    base: "main",
    head: "feat",
    status: "open",
    approved: false,
    labels: [],
    comments: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    ...over,
  };
  vi.mocked(listLocalPrs).mockResolvedValue([pr]);
  const { listFilters } = useUiStore.getInitialState();
  useUiStore.setState({
    repoPath: REPO,
    repoTab: "pulls",
    selectedPr: { kind: "local", id: "p" },
    listFilters: {
      ...listFilters,
      prState: pr.status === "open" ? "open" : "unmerged",
    },
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <PullRequestsPanel repoPath={REPO} />
    </QueryClientProvider>,
  );
  return screen.findByRole("button", { name: /A "b" c/ });
}

const asked = async () =>
  expect(
    await screen.findByRole("dialog", {
      name: "Delete this local pull request?",
    }),
  );

it.each(CASES)("the row's menu: %s", async (_, over, words) => {
  const row = await mountWith(over);
  fireEvent.contextMenu(row);
  await userEvent.click(
    await screen.findByRole("menuitem", { name: "Delete" }),
  );
  (await asked()).toHaveAccessibleDescription(words);
});

it.each(CASES)("the palette action: %s", async (_, over, words) => {
  await mountWith(over);
  act(() => {
    dispatchAction("pr-delete");
  });
  (await asked()).toHaveAccessibleDescription(words);
});
