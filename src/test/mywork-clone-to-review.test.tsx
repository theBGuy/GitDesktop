import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  ExploreCloneDialog,
  type ExploreCloneTarget,
} from "@/features/explore/ExploreCloneDialog";
import { MyWorkScreen } from "@/features/mywork/MyWorkScreen";
import { claimRepoOpen } from "@/features/repository/useOpenRepoByPath";
import { probeAndPersistVisibility } from "@/features/repository/useRepoVisibilityProbe";
import {
  forgeClone,
  forgeRepoCloneUrl,
  gitRepoOwners,
  repoOriginPath,
  validateRepo,
} from "@/lib/git/api";
import type { MyWorkItem, RepoInfo } from "@/lib/git/types";
import { LOCAL_LANDING_BUDGET_MS } from "@/lib/local-landing/deadline";
import {
  __resetReviewClonesForTests,
  isReviewCloneInFlight,
  reviewCloneKey,
} from "@/lib/local-landing/review-clones";
import { lensKey } from "@/lib/repo-lens/queries";
import { persistRepoOwners, type RecentRepo } from "@/lib/settings/api";
import { registerRepoShellWarmup, useUiStore } from "@/lib/stores/ui";
import { toastError, toastOpenLinkFailed } from "@/lib/toast";

const data = vi.hoisted(() => ({
  items: [] as MyWorkItem[],
  recents: [] as RecentRepo[],
  sources: { github: true, gitlab: true, bitbucket: false },
}));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useMyWorkSources: () => ({
    data: data.sources,
    isPending: false,
    isSuccess: true,
    isError: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
  }),
  useForgeMyWork: (provider: string) => ({
    data: {
      items: data.items.filter((i) => i.provider === provider),
      truncated: false,
    },
    isPending: false,
    isSuccess: true,
    isError: false,
    isPaused: false,
    isFetching: false,
    isPlaceholderData: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
const addRecent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: { recentRepos: data.recents } }),
  useAddRecentRepo: () => ({ mutateAsync: addRecent }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  persistRepoOwners: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeRepoCloneUrl: vi.fn(),
  forgeClone: vi.fn(),
  validateRepo: vi.fn(),
  gitRepoOwners: vi.fn(),
  repoOriginPath: vi.fn(),
}));
vi.mock("@/features/repository/useRepoVisibilityProbe", () => ({
  probeAndPersistVisibility: vi.fn(),
}));
const openRecorded = vi.hoisted(() => vi.fn());
vi.mock("@/features/repository/useOpenRepoByPath", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repository/useOpenRepoByPath")
  >()),
  useOpenRecordedRepo: () => openRecorded,
}));
// Every departure captured, with the folder it was captured from; the real
// navigator's own capture lands here too.
const minted = vi.hoisted(() => [] as { cell: unknown; at: string | null }[]);
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/repo-tabs/store")>();
  return {
    ...real,
    captureDeparture: (fromPath: string | null) => {
      const cell = real.captureDeparture(fromPath);
      minted.push({ cell, at: fromPath });
      return cell;
    },
  };
});
// The transition callback runs in a later task wherever View Transitions exist:
// held here until flushed, so a landing that reads the store before the
// navigator's deferred set is caught.
const transitions = vi.hoisted(() => {
  const queue: (() => void)[] = [];
  return {
    queue,
    flush: () => {
      for (const update of queue.splice(0)) update();
    },
  };
});
vi.mock("@/lib/view-transition", () => ({
  startViewTransition: (update: () => void) => {
    transitions.queue.push(update);
  },
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
  toastOpenLinkFailed: vi.fn(),
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

const cloneUrl = vi.mocked(forgeRepoCloneUrl);
const clone = vi.mocked(forgeClone);
const validate = vi.mocked(validateRepo);
const origin = vi.mocked(repoOriginPath);
/** An origin answering another repository than the offered item's. */
const ELSEWHERE = {
  host: "github.com",
  authority: "github.com",
  path: "someone/else",
  provider: "github",
} as const;
const owners = vi.mocked(gitRepoOwners);
const persistOwners = vi.mocked(persistRepoOwners);
const probe = vi.mocked(probeAndPersistVisibility);
const opened = vi.mocked(openUrl);
const success = vi.mocked(toast.success);
const st = () => useUiStore.getState();
const initialStore = useUiStore.getState();

const pr = (over: Partial<MyWorkItem> = {}): MyWorkItem => ({
  number: 12,
  title: "Add the widget",
  isPullRequest: true,
  isDraft: false,
  repoFullName: "acme/widgets",
  repoOwner: "acme",
  repoName: "widgets",
  host: "github.com",
  url: "https://github.com/acme/widgets/pull/12",
  updatedAt: "2026-01-02T00:00:00Z",
  provider: "github",
  reviewState: "none",
  ...over,
});

const ROOT = "C:/src/widgets";
const URL_ = "https://github.com/acme/widgets.git";
/** An unrelated recent, so the dialog's default folder is its parent. */
const OTHER: RecentRepo = {
  path: "C:/src/other",
  name: "other",
  lastOpenedAt: "2026-01-01T00:00:00Z",
  host: "github.com",
  owner: "someone",
  repoName: "other",
  provider: "github",
};
/** The row the backfill writes for the clone. */
const CLONED: RecentRepo = {
  path: ROOT,
  name: "widgets",
  lastOpenedAt: "2026-01-03T00:00:00Z",
  host: "github.com",
  owner: "acme",
  repoName: "widgets",
  provider: "github",
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });

let queryClient: QueryClient;
let unregister: () => void = () => undefined;
const closeMyWork = vi.fn();

// jsdom lays nothing out, so the virtualized list paints no row without a
// viewport: a fixed client size gives it one.
const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 } as const;
beforeAll(() => {
  for (const [k, v] of Object.entries(CLIENT_SIZE)) {
    Object.defineProperty(HTMLElement.prototype, k, {
      configurable: true,
      get: () => v,
    });
  }
});
afterAll(() => {
  for (const k of Object.keys(CLIENT_SIZE)) {
    Reflect.deleteProperty(HTMLElement.prototype, k);
  }
});

beforeEach(() => {
  __resetReviewClonesForTests();
  useUiStore.setState(initialStore, true);
  useUiStore.setState({ view: "mywork", closeMyWork });
  closeMyWork.mockReset();
  transitions.queue.splice(0);
  // The cross-repo hold settles at once; the landing still waits on the flush.
  unregister = registerRepoShellWarmup(() => ({
    settled: Promise.resolve(),
    stillCurrent: () => true,
  }));
  data.items = [pr()];
  data.recents = [OTHER];
  data.sources = { github: true, gitlab: true, bitbucket: false };
  addRecent.mockReset().mockResolvedValue(undefined);
  cloneUrl.mockReset().mockResolvedValue(URL_);
  // A fresh clone's origin answers the offered item's repository.
  origin.mockReset().mockImplementation(async () => {
    const offered = data.items[0];
    return {
      host: offered.host,
      authority: new URL(offered.url).host.toLowerCase(),
      path: offered.repoFullName,
      provider: offered.provider,
    };
  });
  clone.mockReset().mockResolvedValue(ROOT);
  validate
    .mockReset()
    .mockImplementation(
      async (p): Promise<RepoInfo> => ({ root: p, name: "widgets" }),
    );
  owners.mockReset().mockImplementation(async ([path]) => [
    {
      path,
      owner: "acme",
      host: "github.com",
      provider: "github",
      repoName: "widgets",
    },
  ]);
  persistOwners.mockReset().mockImplementation(async () => {
    data.recents = [CLONED, OTHER];
    return null;
  });
  probe.mockReset().mockResolvedValue(null);
  opened.mockReset().mockResolvedValue(undefined);
  success.mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast.warning).mockReset();
  vi.mocked(toastError).mockReset();
  vi.mocked(toastOpenLinkFailed).mockReset();
  openRecorded.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  unregister();
});

function renderScreen() {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <MyWorkScreen />
    </QueryClientProvider>
  );
  const result = render(tree());
  const input = screen.getByRole("combobox", { name: "Filter your work" });
  input.focus();
  return {
    input,
    unmount: result.unmount,
    rerender: () => result.rerender(tree()),
  };
}

/** Enter on the `index`th row from the filter box. */
function press(input: HTMLElement, index = 0, init: object = {}) {
  for (let i = 0; i <= index; i++) {
    fireEvent.keyDown(input, { key: "ArrowDown" });
  }
  fireEvent.keyDown(input, { key: "Enter", ...init });
}

const dialog = () => screen.queryByRole("dialog");
const button = (name: string) => screen.getByRole("button", { name });
const row = (i = 0) =>
  document.querySelectorAll<HTMLElement>("[data-my-work-url]")[i];
/** The footer's Close while cloning, named apart from the dialog's X. */
const footerClose = () =>
  screen.getByRole("button", { name: "Close, the clone continues" });

async function startClone(input: HTMLElement) {
  press(input);
  await waitFor(() => expect(dialog()).not.toBeNull());
  fireEvent.click(button("Clone and open"));
  await settle();
}

describe("Clone to review", () => {
  it("a pull request with no clone opens the dialog: no browser page, no claim", async () => {
    const { input } = renderScreen();
    const before = claimRepoOpen();
    expect(
      screen.getByRole("img", {
        name: "Not a local repository — offers to clone it for review",
      }),
    ).toBeInTheDocument();
    press(input);
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(before()).toBe(true);
    expect(screen.getByText("Clone to review")).toBeInTheDocument();
    expect(screen.getByText("acme/widgets #12")).toBeInTheDocument();
    expect(screen.getByText("Add the widget", { selector: "p span" }));
    expect(button("Open on github.com")).toBeInTheDocument();
    expect(button("Cancel")).toBeInTheDocument();
    expect(screen.getByLabelText("Local path")).toHaveValue("C:/src");
    expect(opened).not.toHaveBeenCalled();
    expect(cloneUrl).not.toHaveBeenCalled();
  });

  it("an issue with no clone still opens in the browser", async () => {
    data.items = [
      pr({
        isPullRequest: false,
        url: "https://github.com/acme/widgets/issues/12",
      }),
    ];
    const { input } = renderScreen();
    press(input);
    await settle();
    expect(dialog()).toBeNull();
    expect(opened).toHaveBeenCalledWith(data.items[0].url);
  });

  it("a GitLab fork clone of the item's repository never offers the dialog", async () => {
    data.items = [
      pr({
        provider: "gitlab",
        host: "gitlab.example.com",
        repoFullName: "group/app",
        repoOwner: "group",
        repoName: "app",
        url: "https://gitlab.example.com/group/app/-/merge_requests/12",
      }),
    ];
    data.recents = [
      {
        ...OTHER,
        host: "gitlab.example.com",
        provider: "gitlab",
        owner: "me",
        repoName: "app",
        isFork: true,
        forkParent: "group/app",
      },
    ];
    const { input } = renderScreen();
    press(input);
    await settle();
    expect(dialog()).toBeNull();
    expect(opened).toHaveBeenCalledWith(data.items[0].url);
  });

  it("lands on the pull request in one navigation once the clone finishes", async () => {
    const { input } = renderScreen();
    await startClone(input);
    expect(cloneUrl).toHaveBeenCalledWith(
      "github",
      "github.com",
      "acme/widgets",
      "github.com",
    );
    expect(clone).toHaveBeenCalledWith(
      "github",
      URL_,
      "C:/src",
      "widgets",
      false,
    );
    expect(addRecent).toHaveBeenCalledWith({ path: ROOT, name: "widgets" });
    expect(persistOwners).toHaveBeenCalledWith([
      expect.objectContaining({ path: ROOT, owner: "acme" }),
    ]);
    expect(probe).toHaveBeenCalledWith(ROOT);
    // Nothing lands before the transition applies.
    expect(st().view).toBe("mywork");
    expect(st().selectedPr).toBeNull();
    act(() => transitions.flush());
    expect(st().view).toBe("repo");
    expect(st().repoPath).toBe(ROOT);
    expect(st().repoTab).toBe("pulls");
    expect(st().selectedPr).toEqual({ kind: "remote", id: "12" });
    expect(queryClient.getQueryData(lensKey(ROOT))).toBe("origin");
    expect(success).not.toHaveBeenCalled();
  });

  it("T3: the landing carries the departure captured at the submit", async () => {
    useUiStore.setState({ repoPath: "C:/src/other", repoName: "other" });
    const spy = vi.fn(st().openPr);
    useUiStore.setState({ openPr: spy });
    const run = deferred<string>();
    clone.mockReturnValue(run.promise);
    const { input } = renderScreen();
    const before = minted.length;
    await startClone(input);
    const atSubmit = minted.slice(before);
    expect(spy).not.toHaveBeenCalled();
    run.resolve(ROOT);
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
    // The real claim captures as well, so the handed cell is one of those.
    const departure = spy.mock.calls[0][0].departure;
    expect(atSubmit.map((m) => m.cell)).toContain(departure);
    expect(atSubmit.find((m) => m.cell === departure)?.at).toBe("C:/src/other");
    act(() => transitions.flush());
    expect(st().repoPath).toBe(ROOT);
  });

  it("reads a GitLab subgroup's address from the forge and clones it unchanged", async () => {
    const gitlabUrl = "https://gitlab.example.com/group/sub/app.git";
    cloneUrl.mockResolvedValue(gitlabUrl);
    data.items = [
      pr({
        provider: "gitlab",
        host: "gitlab.example.com",
        repoFullName: "group/sub/app",
        repoOwner: "sub",
        repoName: "app",
        url: "https://gitlab.example.com/group/sub/app/-/merge_requests/12",
      }),
    ];
    const { input } = renderScreen();
    await startClone(input);
    expect(cloneUrl).toHaveBeenCalledWith(
      "gitlab",
      "gitlab.example.com",
      "group/sub/app",
      "gitlab.example.com",
    );
    expect(clone).toHaveBeenCalledWith(
      "gitlab",
      gitlabUrl,
      "C:/src",
      "app",
      false,
    );
  });

  it("asks a ported GitHub host by its authority", async () => {
    data.items = [
      pr({
        host: "ghe.example.com",
        url: "https://ghe.example.com:8443/acme/widgets/pull/12",
      }),
    ];
    const { input } = renderScreen();
    await startClone(input);
    expect(cloneUrl).toHaveBeenCalledWith(
      "github",
      "ghe.example.com:8443",
      "acme/widgets",
      "ghe.example.com:8443",
    );
  });

  it("asks a ported GitLab instance by its host, the answer held to the item's authority", async () => {
    data.items = [
      pr({
        provider: "gitlab",
        host: "gitlab.example.com",
        repoFullName: "group/app",
        repoOwner: "group",
        repoName: "app",
        url: "https://gitlab.example.com:8443/group/app/-/merge_requests/12",
      }),
    ];
    const { input } = renderScreen();
    await startClone(input);
    expect(cloneUrl).toHaveBeenCalledWith(
      "gitlab",
      "gitlab.example.com",
      "group/app",
      "gitlab.example.com:8443",
    );
  });

  it("Cancel and Escape close only the dialog, back on the originating row", async () => {
    const { input } = renderScreen();
    press(input);
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input).toHaveAttribute("aria-activedescendant", row().id);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.keyDown(dialog() as HTMLElement, { key: "Escape" });
    await waitFor(() => expect(dialog()).toBeNull());
    expect(closeMyWork).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("a failure while open shows in place, and a second submit retries", async () => {
    const failure = { kind: "git", message: "fatal: destination exists\nmore" };
    clone.mockRejectedValueOnce(failure);
    const { input } = renderScreen();
    await startClone(input);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "destination exists",
    );
    expect(dialog()).not.toBeNull();
    expect(screen.getByLabelText("Local path")).toHaveValue("C:/src");
    expect(toastError).not.toHaveBeenCalled();
    fireEvent.click(button("Clone and open"));
    await settle();
    expect(clone).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  describe("dismissed mid-clone", () => {
    it("Escape closes the dialog without cancelling or leaving My work", async () => {
      const run = deferred<string>();
      clone.mockReturnValue(run.promise);
      const { input } = renderScreen();
      await startClone(input);
      expect(footerClose()).toBeInTheDocument();
      fireEvent.keyDown(dialog() as HTMLElement, { key: "Escape" });
      await waitFor(() => expect(dialog()).toBeNull());
      expect(closeMyWork).not.toHaveBeenCalled();
      // The row is pending, and a second press starts and reopens nothing.
      expect(row()).toHaveAttribute("aria-busy", "true");
      press(input);
      fireEvent.keyDown(input, { key: "Enter" });
      await settle();
      expect(dialog()).toBeNull();
      expect(clone).toHaveBeenCalledTimes(1);
      run.resolve(ROOT);
      await settle();
      act(() => transitions.flush());
      expect(st().view).toBe("mywork");
      expect(success).toHaveBeenCalledWith(
        "Cloned acme/widgets.",
        expect.objectContaining({
          duration: 10_000,
          action: expect.objectContaining({ label: "Open #12" }),
        }),
      );
      expect(probe).toHaveBeenCalledWith(ROOT);
    });

    it("a second pull request of the same repository starts nothing", async () => {
      data.items = [
        pr(),
        pr({ number: 13, url: "https://github.com/acme/widgets/pull/13" }),
      ];
      clone.mockReturnValue(deferred<string>().promise);
      const { input } = renderScreen();
      await startClone(input);
      fireEvent.click(footerClose());
      await waitFor(() => expect(dialog()).toBeNull());
      expect(row(1)).toHaveAttribute("aria-busy", "true");
      fireEvent.click(row(1), { detail: 1 });
      await settle();
      expect(dialog()).toBeNull();
      expect(clone).toHaveBeenCalledTimes(1);
    });

    it("Open on the host opens the browser and leaves the clone running", async () => {
      const run = deferred<string>();
      clone.mockReturnValue(run.promise);
      const { input } = renderScreen();
      await startClone(input);
      fireEvent.click(button("Open on github.com"));
      await waitFor(() => expect(dialog()).toBeNull());
      expect(opened).toHaveBeenCalledWith(data.items[0].url);
      run.resolve(ROOT);
      await settle();
      expect(success).toHaveBeenCalledTimes(1);
      expect(st().view).toBe("mywork");
    });

    it("a failure after the dismissal takes the toast", async () => {
      const run = deferred<string>();
      clone.mockReturnValue(run.promise);
      const { input } = renderScreen();
      await startClone(input);
      fireEvent.click(footerClose());
      await waitFor(() => expect(dialog()).toBeNull());
      const failure = { kind: "git", message: "fatal: nope" };
      run.reject(failure);
      await settle();
      expect(toastError).toHaveBeenCalledWith(failure);
      expect(dialog()).toBeNull();
    });

    it("My work closed mid-clone, then the clone fails: the toast reports it", async () => {
      const run = deferred<string>();
      clone.mockReturnValue(run.promise);
      const { input, unmount } = renderScreen();
      await startClone(input);
      unmount();
      const failure = { kind: "git", message: "fatal: gone" };
      run.reject(failure);
      await settle();
      expect(toastError).toHaveBeenCalledWith(failure);
    });

    it("finished, backfill still pending: Enter opens no dialog until the row is written", async () => {
      const write = deferred<void>();
      persistOwners.mockImplementation(async () => {
        await write.promise;
        data.recents = [CLONED, OTHER];
        return null;
      });
      const { input } = renderScreen();
      press(input);
      await waitFor(() => expect(dialog()).not.toBeNull());
      fireEvent.click(button("Clone and open"));
      await waitFor(() => expect(persistOwners).toHaveBeenCalled());
      fireEvent.click(footerClose());
      await waitFor(() => expect(dialog()).toBeNull());
      fireEvent.keyDown(input, { key: "Enter" });
      await settle();
      expect(dialog()).toBeNull();
      expect(row()).toHaveAttribute("aria-busy", "true");
      write.resolve();
      await settle();
      expect(row()).toHaveAttribute("aria-busy", "false");
      expect(screen.queryByRole("img", { name: /offers to clone/ })).toBeNull();
      validate.mockClear();
      fireEvent.keyDown(input, { key: "Enter" });
      await settle();
      expect(dialog()).toBeNull();
      expect(validate).toHaveBeenCalledWith(ROOT);
    });

    it("the key holds until the owners write lands; a visibility probe failing after it still releases", async () => {
      const write = deferred<void>();
      persistOwners.mockImplementation(async () => {
        await write.promise;
        data.recents = [CLONED, OTHER];
        return null;
      });
      probe.mockRejectedValue(new Error("visibility read failed"));
      const invalidated: number[] = [];
      const { input } = renderScreen();
      const spy = vi
        .spyOn(queryClient, "invalidateQueries")
        .mockImplementation(async () => {
          invalidated.push(persistOwners.mock.results.length);
        });
      press(input);
      await waitFor(() => expect(dialog()).not.toBeNull());
      fireEvent.click(button("Clone and open"));
      await waitFor(() => expect(persistOwners).toHaveBeenCalled());
      fireEvent.click(footerClose());
      await settle();
      // Still held, and the probe waits on the write.
      expect(row()).toHaveAttribute("aria-busy", "true");
      expect(probe).not.toHaveBeenCalled();
      expect(invalidated).toEqual([]);
      expect(success).not.toHaveBeenCalled();
      write.resolve();
      await settle();
      expect(probe).toHaveBeenCalledWith(ROOT);
      expect(invalidated.length).toBeGreaterThan(0);
      expect(row()).toHaveAttribute("aria-busy", "false");
      expect(success).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });
  });

  it("a clone whose origin answers another repository opens the item in the browser", async () => {
    origin.mockResolvedValue(ELSEWHERE);
    const { input } = renderScreen();
    await startClone(input);
    await settle();
    act(() => transitions.flush());
    expect(origin).toHaveBeenCalledWith(ROOT);
    expect(st().view).toBe("mywork");
    expect(st().selectedPr).toBeNull();
    expect(opened).toHaveBeenCalledWith(data.items[0].url);
    expect(toast.error).toHaveBeenCalledWith(
      `GitDesktop couldn't confirm that the clone at ${ROOT} is acme/widgets, so #12 opened in your browser.`,
    );
  });

  it("L6: an unconfirmed clone whose browser fails to open shows only the error", async () => {
    origin.mockResolvedValue(ELSEWHERE);
    const failure = new Error("no browser");
    opened.mockRejectedValue(failure);
    const { input } = renderScreen();
    await startClone(input);
    await settle();
    expect(opened).toHaveBeenCalledWith(data.items[0].url);
    expect(toastOpenLinkFailed).toHaveBeenCalledTimes(1);
    expect(toastOpenLinkFailed).toHaveBeenCalledWith(
      failure,
      data.items[0].url,
    );
    expect(toastError).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalledWith(
      expect.stringContaining("opened in your browser"),
    );
  });

  describe("the finished-clone toast's action", () => {
    async function finishDismissed() {
      const run = deferred<string>();
      clone.mockReturnValue(run.promise);
      const view = renderScreen();
      await startClone(view.input);
      fireEvent.click(footerClose());
      await waitFor(() => expect(dialog()).toBeNull());
      run.resolve(ROOT);
      await settle();
      const action = success.mock.calls[0]?.[1]?.action as unknown as {
        onClick: () => void;
      };
      return { action, ...view };
    }

    it("opens the pinned folder from another repository, recents emptied", async () => {
      const { action, unmount } = await finishDismissed();
      unmount();
      useUiStore.setState({
        view: "repo",
        repoPath: "C:/src/other",
        repoName: "other",
      });
      data.recents = [];
      validate.mockClear();
      action.onClick();
      await settle();
      expect(validate).toHaveBeenCalledWith(ROOT);
      act(() => transitions.flush());
      expect(st().repoPath).toBe(ROOT);
      expect(st().selectedPr).toEqual({ kind: "remote", id: "12" });
    });

    it("T4: the toast's landing carries the departure captured at its press", async () => {
      const { action, unmount } = await finishDismissed();
      unmount();
      useUiStore.setState({
        view: "repo",
        repoPath: "C:/src/other",
        repoName: "other",
      });
      const spy = vi.fn(st().openPr);
      useUiStore.setState({ openPr: spy });
      const before = minted.length;
      action.onClick();
      const atPress = minted.slice(before);
      await settle();
      expect(spy).toHaveBeenCalledTimes(1);
      const departure = spy.mock.calls[0][0].departure;
      expect(atPress.map((m) => m.cell)).toContain(departure);
      expect(atPress.find((m) => m.cell === departure)?.at).toBe(
        "C:/src/other",
      );
      act(() => transitions.flush());
      expect(st().repoPath).toBe(ROOT);
    });

    it("a pinned folder whose origin answers another repository opens the item in the browser", async () => {
      const { action } = await finishDismissed();
      origin.mockResolvedValue(ELSEWHERE);
      opened.mockClear();
      action.onClick();
      await settle();
      act(() => transitions.flush());
      expect(st().selectedPr).toBeNull();
      expect(opened).toHaveBeenCalledWith(data.items[0].url);
      expect(toast.error).toHaveBeenCalledWith(
        `GitDesktop couldn't confirm that the clone at ${ROOT} is acme/widgets, so #12 opened in your browser.`,
      );
    });

    it("a folder check that never answers lands in the browser within the budget", async () => {
      const { action } = await finishDismissed();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        validate.mockReturnValue(new Promise<RepoInfo>(() => undefined));
        origin.mockClear();
        opened.mockClear();
        action.onClick();
        await act(() => vi.advanceTimersByTimeAsync(LOCAL_LANDING_BUDGET_MS));
        await settle();
        expect(opened).toHaveBeenCalledWith(data.items[0].url);
        expect(origin).not.toHaveBeenCalled();
        expect(toast.error).toHaveBeenCalledWith(
          expect.stringContaining("GitDesktop couldn't confirm"),
        );
        expect(st().selectedPr).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("the folder check and the origin proof spend one budget", async () => {
      const { action } = await finishDismissed();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        validate.mockImplementation(
          (p) =>
            new Promise<RepoInfo>((res) =>
              setTimeout(() => res({ root: p, name: "widgets" }), 1000),
            ),
        );
        origin.mockReturnValue(new Promise(() => undefined));
        opened.mockClear();
        action.onClick();
        await act(() => vi.advanceTimersByTimeAsync(1000));
        expect(origin).toHaveBeenCalledWith(ROOT);
        expect(opened).not.toHaveBeenCalled();
        await act(() =>
          vi.advanceTimersByTimeAsync(LOCAL_LANDING_BUDGET_MS - 1000),
        );
        await settle();
        expect(opened).toHaveBeenCalledWith(data.items[0].url);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a folder failure after a newer open toasts nothing", async () => {
      const { action } = await finishDismissed();
      const check = deferred<RepoInfo>();
      validate.mockReturnValue(check.promise);
      action.onClick();
      act(() => {
        claimRepoOpen();
      });
      check.reject({ kind: "notARepo", message: "not a repo" });
      await settle();
      expect(toast.error).not.toHaveBeenCalled();
      expect(toastError).not.toHaveBeenCalled();
    });

    it("a pinned folder that stopped being a repository names it and goes nowhere", async () => {
      const { action } = await finishDismissed();
      validate.mockRejectedValue({ kind: "notARepo", message: "not a repo" });
      action.onClick();
      await settle();
      act(() => transitions.flush());
      expect(toast.error).toHaveBeenCalledWith(
        `${ROOT} is no longer a git repository.`,
      );
      expect(st().view).toBe("mywork");
    });

    it("any other folder failure takes the generic toast", async () => {
      const { action } = await finishDismissed();
      const failure = new Error("ipc down");
      validate.mockRejectedValue(failure);
      action.onClick();
      await settle();
      expect(toastError).toHaveBeenCalledWith(failure);
      expect(toast.error).not.toHaveBeenCalled();
    });
  });
});

describe("Clone to review: the dialog's edges", () => {
  it("a clone that appears in recents while the dialog is open opens the row instead of cloning again", async () => {
    const { input, rerender } = renderScreen();
    press(input);
    await waitFor(() => expect(dialog()).not.toBeNull());
    data.recents = [CLONED, OTHER];
    rerender();
    fireEvent.click(button("Clone and open"));
    await settle();
    expect(dialog()).toBeNull();
    expect(cloneUrl).not.toHaveBeenCalled();
    expect(clone).not.toHaveBeenCalled();
    expect(validate).toHaveBeenCalledWith(ROOT);
    act(() => transitions.flush());
    expect(st().repoPath).toBe(ROOT);
    expect(st().selectedPr).toEqual({ kind: "remote", id: "12" });
  });

  it("a recents write that fails keeps the clone, lands, warns and releases the key", async () => {
    addRecent.mockRejectedValue({ kind: "io", message: "settings locked" });
    // No recents row is written, so the row stays a clone offer and its busy
    // mark reads the key alone.
    persistOwners.mockResolvedValue(null);
    const { input } = renderScreen();
    await startClone(input);
    expect(toast.warning).toHaveBeenCalledWith(
      "Cloned acme/widgets, but couldn't add it to recent repositories.",
      { description: expect.stringContaining("settings locked") },
    );
    act(() => transitions.flush());
    expect(st().repoPath).toBe(ROOT);
    expect(st().selectedPr).toEqual({ kind: "remote", id: "12" });
    expect(isReviewCloneInFlight(reviewCloneKey(pr()))).toBe(false);
    expect(row()).not.toHaveAttribute("aria-busy", "true");
  });

  it("keys a run by the item URL's authority, port included, and the full path", () => {
    const ported = pr({
      host: "ghe.example.com",
      url: "https://ghe.example.com:8443/acme/widgets/pull/12",
    });
    const plain = pr({
      host: "ghe.example.com",
      url: "https://ghe.example.com/acme/widgets/pull/12",
    });
    expect(reviewCloneKey(ported)).toBe(
      "github|ghe.example.com:8443|acme/widgets",
    );
    expect(reviewCloneKey(ported)).not.toBe(reviewCloneKey(plain));
    expect(
      reviewCloneKey(
        pr({
          repoFullName: "Acme/Sub/Widgets",
          url: "https://GitHub.com/Acme/Sub/Widgets/pull/12",
        }),
      ),
    ).toBe("github|github.com|acme/sub/widgets");
  });

  it("closing hands focus to the filter box, not the kind tab a mouse open left focused", async () => {
    const { input } = renderScreen();
    const tab = screen.getByRole("tab", { name: /Pull requests/ });
    tab.focus();
    fireEvent.click(row(), { detail: 1 });
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("a clone superseded while its dialog is still open closes the dialog", async () => {
    const run = deferred<string>();
    clone.mockReturnValue(run.promise);
    const { input } = renderScreen();
    await startClone(input);
    expect(dialog()).not.toBeNull();
    act(() => {
      claimRepoOpen();
    });
    run.resolve(ROOT);
    await settle();
    await waitFor(() => expect(dialog()).toBeNull());
    expect(success).toHaveBeenCalledTimes(1);
    expect(st().view).toBe("mywork");
  });

  it("through the origin proof the dialog still shows the running clone", async () => {
    // Fake time moves only while the event loop runs, so a stalled runner never
    // spends the proof's budget before the proof answers.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const proof = deferred<Awaited<ReturnType<typeof repoOriginPath>>>();
      origin.mockReturnValue(proof.promise);
      const { input } = renderScreen();
      await startClone(input);
      expect(origin).toHaveBeenCalledWith(ROOT);
      // Still the running clone's dialog, its submit held: no idle form offers
      // a second clone into the same folder.
      expect(footerClose()).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Clone and open/ }),
      ).toHaveAttribute("aria-disabled", "true");
      expect(clone).toHaveBeenCalledTimes(1);
      proof.resolve({ ...ELSEWHERE, path: "acme/widgets" });
      await settle();
      act(() => transitions.flush());
      expect(st().selectedPr).toEqual({ kind: "remote", id: "12" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a dismissal during the origin proof offers the landing in the toast", async () => {
    const proof = deferred<Awaited<ReturnType<typeof repoOriginPath>>>();
    origin.mockReturnValue(proof.promise);
    const { input } = renderScreen();
    await startClone(input);
    fireEvent.click(footerClose());
    await waitFor(() => expect(dialog()).toBeNull());
    proof.resolve({ ...ELSEWHERE, path: "acme/widgets" });
    await settle();
    act(() => transitions.flush());
    expect(st().view).toBe("mywork");
    expect(success).toHaveBeenCalledWith(
      "Cloned acme/widgets.",
      expect.objectContaining({
        action: expect.objectContaining({ label: "Open #12" }),
      }),
    );
  });

  it("a long repository path truncates with an only-when-clipped title", async () => {
    const { input } = renderScreen();
    press(input);
    await waitFor(() => expect(dialog()).not.toBeNull());
    const line = screen.getByText("acme/widgets #12");
    expect(line).toHaveClass("min-w-0", "truncate");
    expect(line).not.toHaveClass("shrink-0");
    fireEvent.mouseEnter(line);
    expect(line).not.toHaveAttribute("title");
    Object.defineProperty(line, "scrollWidth", { value: 2000 });
    fireEvent.mouseEnter(line);
    expect(line).toHaveAttribute("title", "acme/widgets #12");
  });

  it("while cloning, the footer Close is named apart from the X", async () => {
    clone.mockReturnValue(deferred<string>().promise);
    const { input } = renderScreen();
    await startClone(input);
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(1);
    expect(footerClose()).toHaveTextContent(/^Close$/);
  });

  it("while cloning, the submit, Choose… and Clone submodules each say why they're held", async () => {
    const reason =
      "Cloning and opening the pull request. Close this dialog and the clone carries on; if it succeeds, a notice offers to open it.";
    clone.mockReturnValue(deferred<string>().promise);
    const { input } = renderScreen();
    press(input);
    await waitFor(() => expect(dialog()).not.toBeNull());
    const held = () => [
      screen.getByRole("button", { name: /Clone and open/ }),
      button("Choose…"),
      screen.getByRole("checkbox", { name: "Clone submodules" }),
    ];
    for (const control of held()) {
      expect(control).not.toHaveAccessibleDescription(reason);
      expect(control).not.toHaveAttribute("aria-disabled", "true");
    }
    fireEvent.click(button("Clone and open"));
    await settle();
    for (const control of held()) {
      expect(control).toHaveAccessibleDescription(reason);
      expect(control).toHaveAttribute("aria-disabled", "true");
    }
    // Close stays a working control.
    expect(footerClose()).not.toHaveAttribute("aria-disabled");
    expect(footerClose()).toBeEnabled();
  });

  it("while cloning, Clone submodules keeps the value the clone was started with", async () => {
    const user = userEvent.setup();
    clone.mockReturnValue(deferred<string>().promise);
    const { input } = renderScreen();
    press(input);
    await waitFor(() => expect(dialog()).not.toBeNull());
    const box = () =>
      screen.getByRole("checkbox", { name: "Clone submodules" });
    fireEvent.click(box());
    expect(box()).toHaveAttribute("aria-checked", "true");
    fireEvent.click(button("Clone and open"));
    await settle();
    expect(clone).toHaveBeenCalledWith(
      "github",
      URL_,
      "C:/src",
      "widgets",
      true,
    );
    fireEvent.click(box().closest("label") as HTMLElement);
    await settle();
    expect(box()).toHaveAttribute("aria-checked", "true");
    // Reached as a keyboard user would: a natively disabled box leaves the tab
    // order, so `.focus()` would prove nothing about the hold.
    button("Choose…").focus();
    await user.tab();
    expect(box()).toHaveFocus();
    await user.keyboard(" ");
    await settle();
    expect(box()).toHaveAttribute("aria-checked", "true");
  });

  it("a review submit pressed from the keyboard is never natively disabled", async () => {
    const user = userEvent.setup();
    const run = deferred<string>();
    clone.mockReturnValue(run.promise);
    const { input } = renderScreen();
    press(input);
    await waitFor(() => expect(dialog()).not.toBeNull());
    const submit = screen.getByRole("button", { name: /Clone and open/ });
    // jsdom never blurs a disabled element, so focus alone can't show the drop:
    // every change to the button's own `disabled` attribute is recorded, so one
    // added and removed again between two reads still counts.
    const records: MutationRecord[] = [];
    const observer = new MutationObserver((batch) => records.push(...batch));
    observer.observe(submit, {
      attributes: true,
      attributeFilter: ["disabled"],
      attributeOldValue: true,
    });
    submit.focus();
    await user.keyboard("{Enter}");
    await settle();
    expect(clone).toHaveBeenCalledTimes(1);
    // The same node throughout, so the observer saw every change of it.
    expect(submit.isConnected).toBe(true);
    expect(submit).toHaveAttribute("aria-disabled", "true");
    run.resolve(ROOT);
    await settle();
    records.push(...observer.takeRecords());
    observer.disconnect();
    expect(records.map((r) => r.attributeName)).toEqual([]);
  });

  it("a landing clone's dialog keeps its held form through the exit", async () => {
    const { input } = renderScreen();
    press(input);
    await waitFor(() => expect(dialog()).not.toBeNull());
    const frames = recordClosingFrames();
    fireEvent.click(button("Clone and open"));
    await settle();
    await waitFor(() => expect(dialog()).toBeNull());
    frames.stop();
    expect(frames.seen.length).toBeGreaterThan(0);
    expect(frames.seen).not.toContainEqual(
      expect.objectContaining({ cloning: false }),
    );
    expect(frames.seen).not.toContainEqual(
      expect.objectContaining({ submitEnabled: true }),
    );
    act(() => transitions.flush());
    expect(st().selectedPr).toEqual({ kind: "remote", id: "12" });
  });

  it("Cancel on an idle dialog never shows the running clone", async () => {
    const { input } = renderScreen();
    press(input);
    await waitFor(() => expect(dialog()).not.toBeNull());
    const frames = recordClosingFrames();
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(dialog()).toBeNull());
    frames.stop();
    expect(frames.seen.length).toBeGreaterThan(0);
    expect(frames.seen).not.toContainEqual(
      expect.objectContaining({ cloning: true }),
    );
  });

  it("the exit keeps the title and the destination line", async () => {
    const { input } = renderScreen();
    press(input);
    await waitFor(() => expect(dialog()).not.toBeNull());
    const frames = recordClosingFrames();
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(dialog()).toBeNull());
    frames.stop();
    expect(frames.seen.length).toBeGreaterThan(0);
    for (const frame of frames.seen) {
      expect(frame.text).toContain("Clone to review");
      expect(frame.text).toContain("Clones into");
    }
  });
});

/**
 * What the dialog shows on each DOM change while it plays its exit (Base UI's
 * `data-closed`): the held "cloning" footer, or the idle one.
 */
function recordClosingFrames() {
  const seen: { cloning: boolean; submitEnabled: boolean; text: string }[] = [];
  const observer = new MutationObserver(() => {
    const popup = dialog();
    if (!popup?.hasAttribute("data-closed")) return;
    const submit = [...popup.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Clone and open",
    );
    seen.push({
      cloning:
        popup.querySelector('[aria-label="Close, the clone continues"]') !==
        null,
      submitEnabled:
        submit !== undefined &&
        !submit.disabled &&
        submit.getAttribute("aria-disabled") !== "true",
      text: popup.textContent ?? "",
    });
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
  });
  return { seen, stop: () => observer.disconnect() };
}

describe("Explore's clone dialog without a review", () => {
  it("keeps its title, buttons, held Cancel, toast failure and one recorded open", async () => {
    const onOpenChange = vi.fn();
    const run = deferred<string>();
    clone.mockReturnValue(run.promise);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ExploreCloneDialog
          target={{ provider: "github", cloneUrl: URL_, name: "widgets" }}
          onOpenChange={onOpenChange}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(screen.getByText("Clone widgets")).toBeInTheDocument();
    expect(screen.queryByText("Clone to review")).toBeNull();
    expect(screen.queryByRole("button", { name: /Open on/ })).toBeNull();
    fireEvent.click(button("Clone"));
    await settle();
    expect(button("Cancel")).toHaveAttribute("aria-disabled", "true");
    expect(button("Cancel")).toHaveAccessibleDescription(
      "Cloning the repository…",
    );
    run.resolve(ROOT);
    await settle();
    expect(clone).toHaveBeenCalledWith(
      "github",
      URL_,
      "C:/src",
      "widgets",
      false,
    );
    expect(openRecorded).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    const failure = { kind: "git", message: "fatal: x" };
    clone.mockRejectedValueOnce(failure);
    fireEvent.click(button("Clone"));
    await settle();
    expect(toastError).toHaveBeenCalledWith(failure);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("its Choose… sits directly in the destination row", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ExploreCloneDialog
          target={{ provider: "github", cloneUrl: URL_, name: "widgets" }}
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(button("Choose…").parentElement).toHaveClass("flex", "items-end");
  });

  it("its exit keeps the repository's name and the destination line", async () => {
    const tree = (target: ExploreCloneTarget | null) => (
      <QueryClientProvider client={queryClient}>
        <ExploreCloneDialog target={target} onOpenChange={vi.fn()} />
      </QueryClientProvider>
    );
    queryClient = new QueryClient();
    const view = render(
      tree({ provider: "github", cloneUrl: URL_, name: "widgets" }),
    );
    await waitFor(() => expect(screen.getByText("Clones into")).toBeTruthy());
    const frames = recordClosingFrames();
    view.rerender(tree(null));
    await waitFor(() => expect(dialog()).toBeNull());
    frames.stop();
    expect(frames.seen.length).toBeGreaterThan(0);
    for (const frame of frames.seen) {
      expect(frame.text).toContain("Clone widgets");
      expect(frame.text).toContain("Clones into");
    }
  });
});
