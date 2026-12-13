// The Edit history order toggle: a display-only reversal with spatial moves,
// chronological end reasons and direction-aware fold copy. Negative control:
// routing the moves back through newest-first arithmetic (visualMoveTarget's
// `reversed` forced false) turns the oldest-first move cases red.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  EditHistoryDialog,
  resetOrderBaselineForTests,
} from "@/features/history/EditHistoryDialog";
import {
  gitCommitDetails,
  gitRebaseEdit,
  gitRewriteCommits,
  gitStatus,
  gitUnpushedMessages,
} from "@/lib/git/api";
import {
  BRANCH_PUSH_ACTIVE_MESSAGE,
  BRANCH_PUSH_ELSEWHERE_MESSAGE,
  repoStatusOptions,
  usePush,
} from "@/lib/git/queries";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import type { CommitSummary, RepoStatus } from "@/lib/git/types";
import {
  type AppSettings,
  loadSettings,
  type SettingsPatch,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitUnpushedMessages: vi.fn(),
  gitRewriteCommits: vi.fn(),
  gitRebaseEdit: vi.fn(),
  gitStatus: vi.fn(),
  gitCommitDetails: vi.fn(),
  // A push started by PushHarness stays pending for the whole test.
  gitPush: vi.fn(() => new Promise(() => undefined)),
}));
// usePush keys on the repository identity; /repo-wt is another worktree of
// the same repository. Any other path never resolves.
vi.mock("@/lib/git/repo-identity", async (importOriginal) => {
  const ids = new Map([
    ["/repo", "/repo/.git"],
    ["/repo-wt", "/repo/.git"],
  ]);
  return {
    ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
    peekRepoIdentity: (path: string) => ids.get(path),
    repoIdentityStrict: (path: string) => {
      const id = ids.get(path);
      return id === undefined
        ? new Promise<string>(() => undefined)
        : Promise.resolve(id);
    },
  };
});
// Writes land through the real settings writer over an in-memory
// settings.json, so each landed snapshot reaches subscribeSettingsWritten as it
// does in the app; the mocks only decide when (and whether) a write runs.
const disk = vi.hoisted(() => {
  const state: { settings: unknown } = { settings: undefined };
  const store = {
    get: async () => structuredClone(state.settings),
    set: async (_key: string, value: unknown) => {
      state.settings = structuredClone(value);
    },
    save: async () => undefined,
  };
  return { state, store };
});
const realApi = vi.hoisted(() => ({
  saveSettingsMerged: undefined as
    | undefined
    | typeof import("@/lib/settings/api").saveSettingsMerged,
  saveSettingsPatch: undefined as
    | undefined
    | typeof import("@/lib/settings/api").saveSettingsPatch,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/api")>();
  realApi.saveSettingsMerged = actual.saveSettingsMerged;
  realApi.saveSettingsPatch = actual.saveSettingsPatch;
  return {
    ...actual,
    loadSettings: vi.fn(),
    saveSettingsMerged: vi.fn(),
    saveSettingsPatch: vi.fn(),
  };
});
vi.mock("@/lib/plugin-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugin-store")>();
  return {
    ...actual,
    memoizedStoreLoader: (file: string) =>
      file === "settings.json"
        ? async () => disk.store
        : actual.memoizedStoreLoader(file),
    reloadToleratingEmptyStore: async (
      store: Parameters<typeof actual.reloadToleratingEmptyStore>[0],
    ) =>
      (store as unknown) === disk.store
        ? undefined
        : actual.reloadToleratingEmptyStore(store),
  };
});
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/plugin-store-rollback", () => ({
  writeWithRollback: (_store: unknown, fn: () => Promise<unknown>) => fn(),
}));

type ListOrder = AppSettings["editHistoryOrder"];

const commit = (char: string, subject: string): CommitSummary => ({
  hash: char.repeat(40),
  subject,
  author: "Ada",
  authorEmail: "",
  date: "2026-11-01T10:00:00Z",
  committerDate: "2026-11-01T10:00:00Z",
  tags: [],
  isMerge: false,
});
// Newest-first, as the host passes them.
const THIRD = commit("c", "Third");
const SECOND = commit("b", "Second");
const FIRST = commit("a", "First");
const COMMITS = [THIRD, SECOND, FIRST];
const BASE = "f".repeat(40);

let stored: AppSettings;

function newClient(order: ListOrder) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  stored = { ...structuredClone(DEFAULT_SETTINGS), editHistoryOrder: order };
  client.setQueryData(settingsKeys.settings, structuredClone(stored));
  return client;
}

function renderDialog(client: QueryClient, commits = COMMITS) {
  const tree = (c: CommitSummary[]) => (
    <QueryClientProvider client={client}>
      <EditHistoryDialog
        repoPath="/repo"
        base={BASE}
        commits={c}
        emptyNote=""
        open
        onOpenChange={vi.fn()}
        onDone={vi.fn()}
      />
    </QueryClientProvider>
  );
  const view = render(tree(commits));
  return {
    unmount: view.unmount,
    rerender: (c: CommitSummary[]) => view.rerender(tree(c)),
  };
}

const list = () => screen.getByRole("list");
const rowOf = (c: CommitSummary) =>
  list().querySelector<HTMLElement>(`[data-row="${c.hash}"]`) as HTMLElement;
const shownSubjects = () =>
  within(list())
    .getAllByRole("listitem")
    .map((li) => li.getAttribute("data-row"))
    .map((h) => COMMITS.find((c) => c.hash === h)?.subject);
const status = () => within(screen.getByRole("dialog")).getByRole("status");
const cachedOrder = (client: QueryClient) =>
  client.getQueryData<AppSettings>(settingsKeys.settings)?.editHistoryOrder;

// After the dialog's own initial focus, which would otherwise land later.
async function focusRow(c: CommitSummary) {
  await waitFor(() =>
    expect(document.activeElement?.hasAttribute("data-row")).toBe(true),
  );
  await act(async () => rowOf(c).focus());
}

async function setSquash(
  user: ReturnType<typeof userEvent.setup>,
  c: CommitSummary,
) {
  await user.click(
    screen.getByRole("button", { name: `Action for ${c.subject}` }),
  );
  await user.click(await screen.findByRole("menuitem", { name: /^Squash/ }));
  // The menu's explicit return focus lands on the row a microtask after the
  // popup unmounts, whatever took focus meanwhile.
  await waitFor(() => {
    expect(screen.queryByRole("menu")).toBeNull();
    expect(rowOf(c)).toHaveFocus();
  });
}

/** Runs `settings` through the real writer over the in-memory store. */
async function landOnDisk(settings: AppSettings): Promise<AppSettings> {
  const save = realApi.saveSettingsMerged;
  if (save === undefined) throw new Error("real settings writer not captured");
  disk.state.settings = structuredClone(stored);
  const committed = await save(settings);
  stored = structuredClone(disk.state.settings as AppSettings);
  return committed;
}

/** Runs the order toggle's patch through the real patch writer. */
async function landPatch(patch: SettingsPatch): Promise<AppSettings> {
  const save = realApi.saveSettingsPatch;
  if (save === undefined) throw new Error("real patch writer not captured");
  disk.state.settings = structuredClone(stored);
  const committed = await save(patch);
  stored = structuredClone(disk.state.settings as AppSettings);
  return committed;
}

/** Order writes a test holds open, settled by hand. */
type HeldWrite = {
  patch: SettingsPatch;
  resolve: () => void;
  reject: (e: Error) => void;
};
let heldWrites: HeldWrite[] = [];
function holdWrites(): HeldWrite[] {
  vi.mocked(saveSettingsPatch).mockImplementation(
    (patch) =>
      new Promise((res, rej) => {
        heldWrites.push({
          patch,
          resolve: () => res(landPatch(patch)),
          reject: rej,
        });
      }),
  );
  return heldWrites;
}

// A held write left open would settle inside the next test: landing moves the
// dialog's module-level order baseline, failing rolls the order back there.
afterEach(async () => {
  const open = heldWrites;
  heldWrites = [];
  await act(async () => {
    for (const w of open) w.reject(new Error("teardown"));
  });
});

// jsdom has no scrollIntoView; the dialog scrolls a moved or reseeded row in.
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  resetOrderBaselineForTests();
  vi.mocked(gitUnpushedMessages).mockReset();
  vi.mocked(gitUnpushedMessages).mockResolvedValue(
    COMMITS.map((c) => ({
      hash: c.hash,
      message: c.subject,
      authorDate: { epochSeconds: 1_762_000_000, offsetMinutes: 60 },
      committerDate: { epochSeconds: 1_762_000_000, offsetMinutes: 60 },
    })),
  );
  vi.mocked(loadSettings).mockReset();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  vi.mocked(saveSettingsMerged).mockReset();
  vi.mocked(saveSettingsMerged).mockImplementation(landOnDisk);
  vi.mocked(saveSettingsPatch).mockReset();
  vi.mocked(saveSettingsPatch).mockImplementation(landPatch);
  vi.mocked(gitRewriteCommits).mockReset();
  vi.mocked(gitRewriteCommits).mockResolvedValue(undefined as never);
  vi.mocked(gitRebaseEdit).mockReset();
  vi.mocked(gitRebaseEdit).mockResolvedValue(undefined as never);
  // As an unmocked command answers: the base's date reads as unread.
  vi.mocked(gitStatus).mockReset().mockRejectedValue(new Error("unmocked"));
  vi.mocked(gitCommitDetails)
    .mockReset()
    .mockRejectedValue(new Error("unmocked"));
});

describe("Edit history order toggle", () => {
  it("renders newest-first by default", async () => {
    renderDialog(newClient("newest-first"));
    await screen.findByRole("dialog");
    expect(list()).toHaveAccessibleName("Commits, newest first");
    expect(shownSubjects()).toEqual(["Third", "Second", "First"]);
    expect(screen.getByRole("dialog")).toHaveTextContent("Newest on top;");
    expect(
      screen.getByRole("button", { name: "Newest first" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByRole("button", { name: "Oldest first" }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps the control clear of the close X on the title's row", async () => {
    renderDialog(newClient("newest-first"));
    const titleRow = (await screen.findByText("Edit history")).parentElement;
    expect(titleRow).toHaveClass("pr-8");
    expect(titleRow).toContainElement(
      screen.getByRole("group", { name: "Commit order" }),
    );
  });

  it("reverses the list on the click and persists the order", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    renderDialog(client);
    await user.click(screen.getByRole("button", { name: "Oldest first" }));
    expect(list()).toHaveAccessibleName("Commits, oldest first");
    expect(shownSubjects()).toEqual(["First", "Second", "Third"]);
    expect(screen.getByRole("dialog")).toHaveTextContent("Oldest on top;");
    expect(cachedOrder(client)).toBe("oldest-first");
    // The field alone: the rest of the cached snapshot never reaches disk.
    await waitFor(() =>
      expect(saveSettingsPatch).toHaveBeenCalledWith({
        editHistoryOrder: "oldest-first",
      }),
    );
    // Pressing the pressed segment keeps it and writes nothing.
    await user.click(screen.getByRole("button", { name: "Oldest first" }));
    expect(shownSubjects()).toEqual(["First", "Second", "Third"]);
    expect(saveSettingsPatch).toHaveBeenCalledTimes(1);
    expect(saveSettingsMerged).not.toHaveBeenCalled();
  });

  it("keeps a field another writer landed while the order write waited", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const writes = holdWrites();
    renderDialog(client);
    await user.click(screen.getByRole("button", { name: "Oldest first" }));
    await waitFor(() => expect(writes.length).toBe(1));
    // An opt-out lands on disk without reaching this cache.
    await act(async () => {
      await landOnDisk({ ...stored, analyticsEnabled: false });
    });
    expect(
      client.getQueryData<AppSettings>(settingsKeys.settings)?.analyticsEnabled,
    ).toBe(true);
    await act(async () => writes[0].resolve());
    await waitFor(() => expect(stored.editHistoryOrder).toBe("oldest-first"));
    expect(stored.analyticsEnabled).toBe(false);
  });

  it("keeps the patch over a settings read already running", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const writes = holdWrites();
    renderDialog(client);
    await screen.findByRole("dialog");
    // A re-read starts (another save's reconcile) and will answer the old order.
    let answerRead: ((s: AppSettings) => void) | undefined;
    vi.mocked(loadSettings).mockReturnValueOnce(
      new Promise((res) => {
        answerRead = res;
      }),
    );
    act(() => {
      void client.invalidateQueries({ queryKey: settingsKeys.settings });
    });
    await waitFor(() => expect(loadSettings).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "Oldest first" }));
    await act(async () => answerRead?.(structuredClone(stored)));
    expect(cachedOrder(client)).toBe("oldest-first");
    expect(shownSubjects()).toEqual(["First", "Second", "Third"]);
    expect(writes).toHaveLength(1);
  });

  it("restores the order on reopen", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const first = renderDialog(client);
    await user.click(screen.getByRole("button", { name: "Oldest first" }));
    await waitFor(() => expect(saveSettingsPatch).toHaveBeenCalled());
    first.unmount();
    renderDialog(client);
    expect(list()).toHaveAccessibleName("Commits, oldest first");
    expect(shownSubjects()).toEqual(["First", "Second", "Third"]);
  });

  it("rolls back only the order when the write fails", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const writes = holdWrites();
    renderDialog(client);
    await user.click(screen.getByRole("button", { name: "Oldest first" }));
    expect(shownSubjects()).toEqual(["First", "Second", "Third"]);
    // A concurrent unrelated change, still only in the cache (its own write
    // pending), lands before the failure.
    const latest = client.getQueryData<AppSettings>(settingsKeys.settings);
    if (latest === undefined) throw new Error("settings not cached");
    act(() => {
      client.setQueryData(settingsKeys.settings, {
        ...latest,
        changesViewMode: "tree",
      });
    });
    await act(async () => writes[0].reject(new Error("disk full")));
    await waitFor(() =>
      expect(shownSubjects()).toEqual(["Third", "Second", "First"]),
    );
    const after = client.getQueryData<AppSettings>(settingsKeys.settings);
    expect(after?.editHistoryOrder).toBe("newest-first");
    expect(after?.changesViewMode).toBe("tree");
    expect(loadSettings).not.toHaveBeenCalled();
  });

  it("lets a stale failure roll nothing back after a later change", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const writes = holdWrites();
    renderDialog(client);
    const press = (name: string) =>
      user.click(screen.getByRole("button", { name }));
    await press("Oldest first");
    await press("Newest first");
    await press("Oldest first");
    await waitFor(() => expect(writes.length).toBeGreaterThan(0));
    // The first change's failure lands while the third is still pending,
    // with the order back on the value the first change set.
    await act(async () => writes[0].reject(new Error("disk full")));
    expect(cachedOrder(client)).toBe("oldest-first");
    expect(shownSubjects()).toEqual(["First", "Second", "Third"]);
  });

  it("rolls back to the persisted order when every pending order write fails", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const writes = holdWrites();
    renderDialog(client);
    const press = (name: string) =>
      user.click(screen.getByRole("button", { name }));
    await press("Oldest first");
    await press("Newest first");
    await waitFor(() => expect(writes.length).toBe(2));
    await act(async () => writes[0].reject(new Error("disk full")));
    await act(async () => writes[1].reject(new Error("disk full")));
    // Not the first change's unpersisted value the second change replaced.
    expect(cachedOrder(client)).toBe("newest-first");
    expect(stored.editHistoryOrder).toBe("newest-first");
    expect(shownSubjects()).toEqual(["Third", "Second", "First"]);
  });

  it("rolls back to an earlier change that persisted", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const writes = holdWrites();
    renderDialog(client);
    const press = (name: string) =>
      user.click(screen.getByRole("button", { name }));
    await press("Oldest first");
    await press("Newest first");
    await waitFor(() => expect(writes.length).toBe(2));
    await act(async () => writes[0].resolve());
    await act(async () => writes[1].reject(new Error("disk full")));
    await waitFor(() => expect(cachedOrder(client)).toBe("oldest-first"));
    expect(stored.editHistoryOrder).toBe("oldest-first");
    expect(shownSubjects()).toEqual(["First", "Second", "Third"]);
  });

  it("keeps the latest pick while an earlier write's re-read lands its order", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const writes = holdWrites();
    renderDialog(client);
    const press = (name: string) =>
      user.click(screen.getByRole("button", { name }));
    await press("Oldest first");
    await press("Newest first");
    await waitFor(() => expect(writes.length).toBe(2));
    const newestShown = () => {
      expect(shownSubjects()).toEqual(["Third", "Second", "First"]);
      expect(
        screen.getByRole("button", { name: "Newest first" }),
      ).toHaveAttribute("aria-pressed", "true");
    };
    // The first write lands; a settings re-read then answers the order it
    // landed (its own success skips one while the second write is pending).
    await act(async () => writes[0].resolve());
    await act(async () => {
      await client.invalidateQueries({ queryKey: settingsKeys.settings });
    });
    await waitFor(() => expect(cachedOrder(client)).toBe("oldest-first"));
    newestShown();
    await act(async () => writes[1].resolve());
    await waitFor(() => expect(stored.editHistoryOrder).toBe("newest-first"));
    await waitFor(() => expect(cachedOrder(client)).toBe("newest-first"));
    newestShown();
  });

  it("rolls back to a write that landed while its re-read is still running", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const writes = holdWrites();
    renderDialog(client);
    const press = (name: string) =>
      user.click(screen.getByRole("button", { name }));
    await press("Oldest first");
    await press("Newest first");
    await waitFor(() => expect(writes.length).toBe(2));
    // The first write lands on disk; the re-read the second write's failure
    // owes it hangs.
    let failRead: ((e: Error) => void) | undefined;
    vi.mocked(loadSettings).mockReturnValueOnce(
      new Promise((_, rej) => {
        failRead = rej;
      }),
    );
    await act(async () => writes[0].resolve());
    await act(async () => writes[1].reject(new Error("disk full")));
    await waitFor(() => expect(loadSettings).toHaveBeenCalled());
    expect(cachedOrder(client)).toBe("oldest-first");
    await waitFor(() =>
      expect(shownSubjects()).toEqual(["First", "Second", "Third"]),
    );
    // The re-read failing too leaves the cache on what the disk holds.
    await act(async () => failRead?.(new Error("unreadable")));
    expect(stored.editHistoryOrder).toBe("oldest-first");
    expect(cachedOrder(client)).toBe("oldest-first");
  });

  it("keeps a pending order off disk when a whole-snapshot save lands", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const writes = holdWrites();
    renderDialog(client);
    const press = (name: string) =>
      user.click(screen.getByRole("button", { name }));
    await press("Oldest first");
    await waitFor(() => expect(writes.length).toBe(1));
    // A whole cached snapshot (a Settings Save) lands while the order write
    // waits: the order is patch-owned, so the save keeps disk's.
    const cached = client.getQueryData<AppSettings>(settingsKeys.settings);
    if (cached === undefined) throw new Error("settings not cached");
    await act(async () => {
      await landOnDisk({ ...cached, changesViewMode: "tree" });
    });
    expect(stored.editHistoryOrder).toBe("newest-first");
    expect(stored.changesViewMode).toBe("tree");
    await press("Newest first");
    await waitFor(() => expect(writes.length).toBe(2));
    await act(async () => writes[0].reject(new Error("disk full")));
    await act(async () => writes[1].reject(new Error("disk full")));
    expect(stored.editHistoryOrder).toBe("newest-first");
    expect(cachedOrder(client)).toBe("newest-first");
    await waitFor(() =>
      expect(shownSubjects()).toEqual(["Third", "Second", "First"]),
    );
  });

  it("keeps a landed order over a stale cache once the baseline is known", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    renderDialog(client);
    // A first change lands, so the baseline is known.
    await user.click(screen.getByRole("button", { name: "Oldest first" }));
    await waitFor(() => expect(stored.editHistoryOrder).toBe("oldest-first"));
    await user.click(screen.getByRole("button", { name: "Newest first" }));
    await waitFor(() => expect(stored.editHistoryOrder).toBe("newest-first"));
    // Another writer in this runtime lands oldest-first, published to the
    // dialog's baseline; this cache hasn't heard yet.
    const cached = client.getQueryData<AppSettings>(settingsKeys.settings);
    if (cached === undefined) throw new Error("settings not cached");
    expect(cached.editHistoryOrder).toBe("newest-first");
    await act(async () => {
      await landPatch({ editHistoryOrder: "oldest-first" });
    });
    // No order write is in flight; the next one fails.
    const writes = holdWrites();
    await user.click(screen.getByRole("button", { name: "Oldest first" }));
    await waitFor(() => expect(writes.length).toBe(1));
    await act(async () => writes[0].reject(new Error("disk full")));
    expect(stored.editHistoryOrder).toBe("oldest-first");
    expect(cachedOrder(client)).toBe("oldest-first");
  });

  it("lets a closed dialog's late failure roll back nothing after a reopen", async () => {
    const user = userEvent.setup();
    const client = newClient("newest-first");
    const writes = holdWrites();
    const press = (name: string) =>
      user.click(screen.getByRole("button", { name }));
    const first = renderDialog(client);
    await press("Oldest first");
    await waitFor(() => expect(writes.length).toBe(1));
    first.unmount();
    renderDialog(client);
    await press("Newest first");
    await press("Oldest first");
    // The closed dialog's change fails while the reopened one's are pending.
    await act(async () => writes[0].reject(new Error("disk full")));
    expect(cachedOrder(client)).toBe("oldest-first");
    expect(shownSubjects()).toEqual(["First", "Second", "Third"]);
  });

  it("styles the pressed segment apart from the unpressed one", async () => {
    renderDialog(newClient("newest-first"));
    for (const name of ["Newest first", "Oldest first"]) {
      const segment = await screen.findByRole("button", { name });
      expect(segment).toHaveClass(
        "h-6",
        "text-muted-foreground",
        "aria-pressed:bg-secondary",
        "aria-pressed:text-secondary-foreground",
        "aria-pressed:hover:bg-secondary",
        "hover:text-muted-foreground",
        "aria-pressed:hover:text-secondary-foreground",
        "font-normal",
        "aria-pressed:font-medium",
      );
      // The vendored hover-equal pressed fill, full-strength hover text and
      // unconditional weight are merged away.
      expect(segment).not.toHaveClass("aria-pressed:bg-muted");
      expect(segment).not.toHaveClass("hover:text-foreground");
      expect(segment).not.toHaveClass("font-medium");
    }
  });

  it("holds the toggle with a reason until settings load", async () => {
    let resolve: ((s: AppSettings) => void) | undefined;
    // Once: the save after the hold lifts re-reads through the stored value.
    vi.mocked(loadSettings).mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    stored = structuredClone(DEFAULT_SETTINGS);
    const user = userEvent.setup();
    renderDialog(client);
    const oldest = await screen.findByRole("button", { name: "Oldest first" });
    // Focusable and described, never natively disabled.
    expect(oldest).toBeEnabled();
    expect(oldest).toHaveAttribute("aria-disabled", "true");
    expect(oldest).toHaveAccessibleDescription("Loading settings…");
    expect(oldest.parentElement?.parentElement).toHaveAttribute(
      "title",
      "Loading settings…",
    );
    await act(async () => oldest.focus());
    expect(oldest).toHaveFocus();
    // A held press moves nothing.
    await act(async () => oldest.click());
    expect(oldest).toHaveAttribute("aria-pressed", "false");
    expect(shownSubjects()).toEqual(["Third", "Second", "First"]);
    await act(async () => resolve?.(structuredClone(stored)));
    await waitFor(() => expect(oldest).not.toHaveAttribute("aria-disabled"));
    expect(oldest).not.toHaveAccessibleDescription();
    expect(oldest.parentElement?.parentElement).not.toHaveAttribute("title");
    await user.click(oldest);
    expect(shownSubjects()).toEqual(["First", "Second", "Third"]);
  });

  it("says why the toggle is held when settings fail to load", async () => {
    vi.mocked(loadSettings).mockRejectedValue(new Error("unreadable"));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderDialog(client);
    const newest = await screen.findByRole("button", { name: "Newest first" });
    await waitFor(() =>
      expect(newest).toHaveAccessibleDescription("Couldn't load settings"),
    );
    expect(newest).toBeEnabled();
    expect(newest).toHaveAttribute("aria-disabled", "true");
  });

  it("keeps the roving tab stop on the same commit across a flip", async () => {
    const user = userEvent.setup();
    renderDialog(newClient("newest-first"));
    // An end row, so the stop has to follow the commit to the other end.
    await focusRow(FIRST);
    expect(shownSubjects().at(-1)).toBe("First");
    expect(rowOf(FIRST)).toHaveAttribute("tabindex", "0");
    await user.click(screen.getByRole("button", { name: "Oldest first" }));
    expect(shownSubjects()[0]).toBe("First");
    expect(rowOf(FIRST)).toHaveAttribute("tabindex", "0");
    expect(rowOf(SECOND)).toHaveAttribute("tabindex", "-1");
    expect(rowOf(THIRD)).toHaveAttribute("tabindex", "-1");
  });

  it.each([
    ["oldest-first", [FIRST, SECOND, THIRD]],
    ["newest-first", [THIRD, SECOND, FIRST]],
  ] as const)(
    "walks plain arrows down the displayed list in %s",
    async (order, shown) => {
      const user = userEvent.setup();
      renderDialog(newClient(order));
      await focusRow(shown[0]);
      await user.keyboard("{ArrowDown}");
      expect(rowOf(shown[1])).toHaveFocus();
      await user.keyboard("{ArrowDown}");
      expect(rowOf(shown[2])).toHaveFocus();
      await user.keyboard("{ArrowUp}");
      expect(rowOf(shown[1])).toHaveFocus();
    },
  );

  it("keeps the reversal across a reseed", async () => {
    const view = renderDialog(newClient("oldest-first"));
    view.rerender([SECOND, FIRST]);
    await waitFor(() => expect(shownSubjects()).toEqual(["First", "Second"]));
    expect(list().contains(document.activeElement)).toBe(true);
  });
});

describe("Oldest-first moves are spatial", () => {
  it("refuses at the displayed top with the oldest end's reason", async () => {
    const user = userEvent.setup();
    renderDialog(newClient("oldest-first"));
    await focusRow(FIRST);
    await user.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(status()).toHaveTextContent("Already the oldest commit");
    expect(shownSubjects()).toEqual(["First", "Second", "Third"]);
    expect(
      screen.getByRole("button", { name: "Move First up" }),
    ).toHaveAccessibleDescription("Already the oldest commit");
  });

  it("refuses at the displayed bottom with the newest end's reason", async () => {
    const user = userEvent.setup();
    renderDialog(newClient("oldest-first"));
    await focusRow(THIRD);
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(status()).toHaveTextContent("Already the newest commit");
    expect(
      screen.getByRole("button", { name: "Move Third down" }),
    ).toHaveAccessibleDescription("Already the newest commit");
  });

  it("moves down one and counts the display position", async () => {
    const user = userEvent.setup();
    renderDialog(newClient("oldest-first"));
    await focusRow(FIRST);
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(shownSubjects()).toEqual(["Second", "First", "Third"]);
    expect(status()).toHaveTextContent("Moved to 2 of 3");
    await waitFor(() => expect(rowOf(FIRST)).toHaveFocus());
  });

  it("sends the bottom row to the displayed top", async () => {
    const user = userEvent.setup();
    renderDialog(newClient("oldest-first"));
    await focusRow(THIRD);
    await user.keyboard("{Alt>}{Home}{/Alt}");
    expect(shownSubjects()).toEqual(["Third", "First", "Second"]);
    expect(status()).toHaveTextContent("Moved to 1 of 3");
    await waitFor(() => expect(rowOf(THIRD)).toHaveFocus());
  });

  it("moves a row up with its button", async () => {
    const user = userEvent.setup();
    renderDialog(newClient("oldest-first"));
    await user.click(screen.getByRole("button", { name: "Move Second up" }));
    expect(shownSubjects()).toEqual(["Second", "First", "Third"]);
    expect(status()).toHaveTextContent("Moved to 1 of 3");
  });
});

// Negative control: compiling the plan from the displayed rows instead of the
// newest-first ones reverses the steps both cases send.
describe("Oldest-first applies the chronological plan", () => {
  async function setAction(
    user: ReturnType<typeof userEvent.setup>,
    c: CommitSummary,
    name: RegExp,
  ) {
    await user.click(
      screen.getByRole("button", { name: `Action for ${c.subject}` }),
    );
    await user.click(await screen.findByRole("menuitem", { name }));
  }
  const hashesOf = (steps: { hashes: string[] }[]) =>
    steps.map((s) => s.hashes);

  it("rewrites with the moved order, oldest first, and the drop", async () => {
    const user = userEvent.setup();
    renderDialog(newClient("oldest-first"));
    await user.click(screen.getByRole("button", { name: "Move Second up" }));
    await setAction(user, THIRD, /^Drop/);
    await user.click(screen.getByRole("button", { name: "Rewrite history" }));
    await waitFor(() => expect(gitRewriteCommits).toHaveBeenCalledTimes(1));
    const [repo, base, steps, dropped] =
      vi.mocked(gitRewriteCommits).mock.calls[0];
    expect([repo, base]).toEqual(["/repo", BASE]);
    expect(hashesOf(steps)).toEqual([[SECOND.hash], [FIRST.hash]]);
    expect(dropped).toEqual([THIRD.hash]);
    expect(gitRebaseEdit).not.toHaveBeenCalled();
  });

  it("starts the rebase with the moved order, oldest first", async () => {
    const user = userEvent.setup();
    renderDialog(newClient("oldest-first"));
    await user.click(screen.getByRole("button", { name: "Move Second up" }));
    await setAction(user, SECOND, /^Edit/);
    await user.click(screen.getByRole("button", { name: "Start rebase" }));
    await waitFor(() => expect(gitRebaseEdit).toHaveBeenCalledTimes(1));
    const [repo, base, steps, dropped] = vi.mocked(gitRebaseEdit).mock.calls[0];
    expect([repo, base]).toEqual(["/repo", BASE]);
    expect(hashesOf(steps)).toEqual([
      [SECOND.hash],
      [FIRST.hash],
      [THIRD.hash],
    ]);
    // The pause rides the Edit row's own step.
    expect(steps.map((s) => s.edit === true)).toEqual([true, false, false]);
    expect(dropped).toEqual([]);
    expect(gitRewriteCommits).not.toHaveBeenCalled();
  });
});

const FOLD_CASES: [ListOrder, "below" | "above", "ArrowDown" | "ArrowUp"][] = [
  ["newest-first", "below", "ArrowDown"],
  ["oldest-first", "above", "ArrowUp"],
];

describe.each(FOLD_CASES)("Fold copy in %s", (order, position, towardOlder) => {
  it("names the target and where it sits", async () => {
    const user = userEvent.setup();
    renderDialog(newClient(order));
    await setSquash(user, SECOND);
    // The older neighbor, displayed on the named side.
    const shown = shownSubjects();
    const neighbor =
      shown[shown.indexOf("Second") + (order === "oldest-first" ? -1 : 1)];
    expect(neighbor).toBe("First");
    expect(rowOf(SECOND)).toHaveTextContent('into "First"');
    await user.click(
      screen.getByRole("button", { name: `Action for ${SECOND.subject}` }),
    );
    expect(
      await screen.findByRole("menuitem", {
        name: `Squash Combine into "First" ${position}, joining the messages`,
      }),
    ).toBeInTheDocument();
  });

  it("says where the missing older commit would be for a held fold", async () => {
    const user = userEvent.setup();
    renderDialog(newClient(order));
    await setSquash(user, SECOND);
    await focusRow(SECOND);
    await user.keyboard(`{Alt>}{${towardOlder}}{/Alt}`);
    const held = `no older kept commit ${position} to combine into`;
    const at = order === "oldest-first" ? 1 : 3;
    expect(status()).toHaveTextContent(`Moved to ${at} of 3, ${held}`);
    expect(rowOf(SECOND)).toHaveTextContent(held);
    expect(rowOf(SECOND).getAttribute("aria-label")).toContain(held);
    expect(screen.getByRole("dialog")).toHaveTextContent(
      `"Second" can't be squashed — no older commit ${position} in this list is kept to combine it into.`,
    );
    await user.click(
      screen.getByRole("button", { name: `Action for ${SECOND.subject}` }),
    );
    const squash = await screen.findByRole("menuitem", { name: /^Squash/ });
    expect(squash).toHaveTextContent(
      `No older kept commit ${position} in this list to combine into`,
    );
  });

  it("speaks another row's held fold the way the footer words it", async () => {
    const user = userEvent.setup();
    renderDialog(newClient(order));
    await setSquash(user, SECOND);
    // Its leader moves to the newest end, leaving the squash the oldest row.
    await focusRow(FIRST);
    await user.keyboard(
      `{Alt>}{${order === "oldest-first" ? "End" : "Home"}}{/Alt}`,
    );
    expect(status()).toHaveTextContent(
      `Moved to ${order === "oldest-first" ? 3 : 1} of 3. "Second" can't be squashed — no older commit ${position} in this list is kept to combine it into.`,
    );
  });
});

/** One usePush binding per file: the usePush scan reads a second `const push`
 *  as a use of the first. */
function PushHarness({
  branch,
  path,
}: {
  branch: "main" | "dev";
  path: string;
}) {
  const push = usePush(path);
  return (
    <button
      type="button"
      onClick={() => {
        if (branch === "main")
          void push.mutateAsync({ setUpstream: false, branch: "main" });
        else void push.mutateAsync({ setUpstream: false, branch: "dev" });
      }}
    >
      start {branch} in {path}
    </button>
  );
}

/** Starts a push of `branch` from `path` in the dialog's cache, left pending. */
async function startPush(
  client: QueryClient,
  branch: "main" | "dev",
  path = "/repo",
) {
  const before = client.getMutationCache().findAll({ status: "pending" });
  render(
    <QueryClientProvider client={client}>
      <PushHarness branch={branch} path={path} />
    </QueryClientProvider>,
  );
  // The identity must land first: a push filed without it is path-keyed.
  await waitFor(() =>
    expect(
      client.getQueryData(repoIdentityQueryOptions(path).queryKey),
    ).toBeDefined(),
  );
  // Not user-event: the open modal dialog makes the page behind it inert.
  fireEvent.click(
    screen.getByRole("button", { name: `start ${branch} in ${path}` }),
  );
  await waitFor(() =>
    expect(
      client.getMutationCache().findAll({ status: "pending" }),
    ).toHaveLength(before.length + 1),
  );
}

describe("Edit history while the branch pushes", () => {
  const HEAD_STATUS = {
    branch: {
      name: "main",
      detached: false,
      oid: THIRD.hash,
      upstream: "origin/main",
      ahead: 3,
      behind: 0,
      upstreamGone: false,
      upstreamRemote: "origin",
      upstreamBranch: "main",
      pushNameMismatch: false,
      upstreamIsRemoteDefault: true,
      pushRemote: "origin",
      pushBranch: "main",
    },
    entries: [],
  } satisfies RepoStatus;
  const EDITED = "2025-10-01 10:00:00 +01:00";

  let info: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.mocked(gitStatus).mockResolvedValue(HEAD_STATUS);
    useUiStore.setState({ repoPath: "/repo" });
    useConfirm.setState({ request: null, requestHold: null });
    info = vi.spyOn(toast, "info");
  });
  afterEach(() => info.mockRestore());

  function clientOnMain() {
    const client = newClient("newest-first");
    client.setQueryData(repoStatusOptions("/repo").queryKey, HEAD_STATUS);
    return client;
  }

  /** The oldest commit's author date edited: with the base's date unread, the
   *  plan asks before it runs. */
  async function renderDatedPlan(client: QueryClient) {
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={client}>
        <EditHistoryDialog
          repoPath="/repo"
          base={BASE}
          commits={COMMITS}
          emptyNote=""
          open
          onOpenChange={vi.fn()}
          onDone={vi.fn()}
          initialDatesFor={FIRST.hash}
        />
      </QueryClientProvider>,
    );
    const field = within(
      await screen.findByRole("group", { name: "Dates for First" }),
    ).getByLabelText("Author date");
    await user.clear(field);
    await user.type(field, EDITED);
    const primary = screen.getByRole("button", { name: "Rewrite history" });
    await waitFor(() => expect(primary).not.toHaveAttribute("aria-disabled"));
    return { user, primary, field };
  }

  for (const [where, path, message] of [
    ["this checkout", "/repo", BRANCH_PUSH_ACTIVE_MESSAGE],
    ["another worktree", "/repo-wt", BRANCH_PUSH_ELSEWHERE_MESSAGE],
  ] as const)
    it(`a push of the branch in ${where} refuses and keeps the plan`, async () => {
      const user = userEvent.setup();
      const client = clientOnMain();
      renderDialog(client);
      await user.click(screen.getByRole("button", { name: "Move Second up" }));
      await startPush(client, "main", path);
      await user.click(screen.getByRole("button", { name: "Rewrite history" }));
      expect(info).toHaveBeenCalledWith(message);
      expect(gitRewriteCommits).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      expect(shownSubjects()).toEqual(["Second", "Third", "First"]);
    });

  // Control: drop the check before the ask; the prompt opens first.
  it("refuses before the out-of-order prompt opens", async () => {
    const client = clientOnMain();
    const { user, primary, field } = await renderDatedPlan(client);
    await startPush(client, "main");
    await user.click(primary);
    expect(info).toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE);
    expect(useConfirm.getState().request).toBeNull();
    expect(gitRewriteCommits).not.toHaveBeenCalled();
    expect(field).toHaveValue(EDITED);
  });

  // Control: drop the check after the ask; the confirmed rewrite is sent.
  it("refuses a push that started while the prompt was open", async () => {
    const client = clientOnMain();
    const { user, primary, field } = await renderDatedPlan(client);
    await user.click(primary);
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    expect(info).not.toHaveBeenCalled();
    await startPush(client, "main");
    act(() => useConfirm.getState().answer(true));
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE),
    );
    expect(gitRewriteCommits).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(field).toHaveValue(EDITED);
  });

  it("a push of another branch lets the rewrite run", async () => {
    const user = userEvent.setup();
    const client = clientOnMain();
    renderDialog(client);
    await user.click(screen.getByRole("button", { name: "Move Second up" }));
    await startPush(client, "dev", "/repo-wt");
    await user.click(screen.getByRole("button", { name: "Rewrite history" }));
    await waitFor(() => expect(gitRewriteCommits).toHaveBeenCalledTimes(1));
    expect(info).not.toHaveBeenCalled();
  });
});
