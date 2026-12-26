import { CheckIcon } from "@phosphor-icons/react";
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
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ActivityDock, ActivityStrip } from "@/features/activity/ActivityDock";
import {
  type StopResult,
  stopTerminalSession,
} from "@/features/terminal/sessions";
import { validateRepo } from "@/lib/git/api";
import type { RepoInfo } from "@/lib/git/types";
import { emitNotification } from "@/lib/notifications/emit";
import type { TaskDef } from "@/lib/scripts/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { __resetNavHistoryForTests } from "@/lib/stores/nav-history";
import { clearAllNotifications } from "@/lib/stores/notifications";
import type { ReviewTask } from "@/lib/stores/reviews";
import {
  type ActiveRun,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// jsdom lays nothing out, so it has no scrollIntoView for the list nav to call.
Element.prototype.scrollIntoView ??= () => undefined;

const h = vi.hoisted(() => ({ reviews: [] as ReviewTask[] }));

// The carry suite's mock set: git reads, settings and plugin stores, and the
// dock's open claim without the app's repo-shell warm-up.
// Its store reads the disk as soon as it loads.
vi.mock("@/features/agent/agentNumber", () => ({
  useAgentNumbers: { getState: () => ({ ensure: () => undefined }) },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  pathIsDir: vi.fn(async () => false),
  validateRepo: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: vi.fn(async (path: string) => path),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => {
  const store = {
    get: async () => undefined,
    set: async () => undefined,
    save: async () => undefined,
  };
  return {
    ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
    memoizedStoreLoader: () => async () => store,
  };
});
vi.mock("@/features/repository/useOpenRepoByPath", async () => {
  const { createOpenClaims } = await import(
    "@/features/repository/open-claims"
  );
  const { useUiStore: store } = await import("@/lib/stores/ui");
  const claims = createOpenClaims(() => store.getState().interactionEpoch);
  return {
    claimRepoOpen: claims.claim,
    reserveRepoOpenOrder: claims.reserveOrder,
  };
});
// The real task store runs; no process function may reach the PTY commands.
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
vi.mock("@/features/terminal/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/terminal/sessions")>()),
  startTerminalSession: vi.fn(() => true),
  attachTerminalSession: vi.fn(() => () => undefined),
  stopTerminalSession: vi.fn(async (): Promise<StopResult> => ({ ok: true })),
  disposeTerminalSession: vi.fn(async () => undefined),
  disposeTerminalSessionsUnder: vi.fn(async () => undefined),
  requestTerminalFocus: vi.fn(),
}));
// The review store is module-private; its hook answers the live fixtures.
vi.mock("@/lib/stores/reviews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stores/reviews")>()),
  useReviewTasks: () => h.reviews,
  cancelReview: vi.fn(),
}));

const ALPHA = "C:/repos/alpha";
const BETA = "C:/repos/beta";
const GAMMA = "C:/repos/gamma";
const st = () => useUiStore.getState();
const runs = () => useTaskRunStore.getState();

let seq = 0;
function makeRun(
  name: string,
  folder: string,
  repoName: string,
  over: Partial<ActiveRun> = {},
): ActiveRun {
  seq++;
  const task: TaskDef = {
    id: `t${seq}`,
    name,
    description: "",
    interpreter: "bash",
    source: { kind: "inline", body: "echo hi" },
    args: "",
    argDocs: [],
    confirmBeforeRun: false,
    scope: "global",
    runConfirmedIn: [],
  };
  return {
    task,
    args: "",
    token: seq,
    status: "running",
    code: null,
    folder,
    repoName,
    startedAt: 0,
    seen: true,
    ...over,
  };
}

const exited = (code: number | null) => ({
  status: "exited" as const,
  code,
  seen: false,
});

function seed(...list: ActiveRun[]) {
  act(() => {
    useTaskRunStore.setState({
      runs: Object.fromEntries(list.map((r) => [taskFolderKey(r.folder), r])),
    });
  });
}

/** Replace one folder's record (or drop it, with null) the way the store does. */
function setRun(folder: string, next: ActiveRun | null) {
  act(() => {
    useTaskRunStore.setState((s) => {
      const key = taskFolderKey(folder);
      const { [key]: _, ...rest } = s.runs;
      return { runs: next ? { ...rest, [key]: next } : rest };
    });
  });
}

function review(title: string): ReviewTask {
  return {
    key: `r-${title}`,
    phase: "running",
    status: "",
    mode: "general",
    model: "m",
    local: true,
    title,
    target: {
      kind: "remote",
      repoPath: ALPHA,
      repoName: "alpha",
      lens: "origin",
      ref: "7",
    },
    seq: 1,
    error: "",
  };
}

/** Alpha open on History. */
function openAlpha() {
  act(() => {
    st().openRepo({ root: ALPHA, name: "alpha" });
    st().setRepoTab("history");
  });
}

async function mountDock() {
  act(() => st().setActivityOpen(true));
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ActivityDock />
    </QueryClientProvider>,
  );
  // The popup moves focus to its first row a task after it opens; a press made
  // before that lands would be stolen by it, which no user can be quick enough for.
  await waitFor(() =>
    expect(popup()?.contains(document.activeElement)).toBe(true),
  );
}

const body = (name: string, repo: string) =>
  screen.getByRole("button", {
    name: `Open “${name}” in ${repo} on the Tasks tab`,
  });
const queryBody = (name: string, repo: string) =>
  screen.queryByRole("button", {
    name: `Open “${name}” in ${repo} on the Tasks tab`,
  });
/** The meta line's state text: the row body's description, minus the timer. */
const meta = (button: HTMLElement) => {
  const id = button.getAttribute("aria-describedby");
  const el = id ? document.getElementById(id) : null;
  if (!el) throw new Error("no meta line");
  return el;
};
const metaText = (button: HTMLElement) =>
  meta(button).querySelector(".truncate > .truncate")?.textContent;
const bellLabel = () =>
  screen
    .getByRole("button", { name: /^Activity & notifications/ })
    .getAttribute("title");
const bell = () =>
  screen.getByRole("button", { name: /^Activity & notifications/ });
const chip = () => document.querySelector<HTMLElement>("[data-finished-chip]");
/** The path data of a bold Phosphor check icon rendered alone. */
function boldCheckPaths(): (string | null)[] {
  const { container, unmount } = render(<CheckIcon weight="bold" />);
  const paths = [...container.querySelectorAll("path")].map((p) =>
    p.getAttribute("d"),
  );
  unmount();
  return paths;
}
const follows = (a: Node, b: Node) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
const zoneCount = () =>
  screen.getByText("In progress").nextElementSibling?.textContent;
const popup = () =>
  document.querySelector<HTMLElement>('[data-slot="popover-content"]');

beforeEach(() => {
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    __resetNavHistoryForTests();
    clearAllNotifications();
    useTaskRunStore.setState(useTaskRunStore.getInitialState(), true);
  });
  h.reviews = [];
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(validateRepo).mockReset();
  vi.mocked(validateRepo).mockImplementation(
    async (path: string) =>
      ({ root: path, name: path.split("/").pop() }) as RepoInfo,
  );
});

afterEach(() => {
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    useTaskRunStore.setState(useTaskRunStore.getInitialState(), true);
  });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("a running task row", () => {
  it("names its repository when it runs in another folder, and Stop asks the store", async () => {
    openAlpha();
    const run = makeRun("build", BETA, "beta");
    seed(run);
    const stop = vi.fn(async () => undefined);
    act(() => useTaskRunStore.setState({ stop }));
    await mountDock();
    const row = body("build", "beta");
    expect(metaText(row)).toBe("Task · Running · beta");
    expect(zoneCount()).toBe("1");
    await userEvent.click(
      screen.getByRole("button", { name: "Stop “build” in beta" }),
    );
    expect(stop).toHaveBeenCalledWith(BETA, run.token);
    expect(stop).toHaveBeenCalledTimes(1);
    // The dock writes nothing itself: the row waits for the store.
    expect(metaText(body("build", "beta"))).toBe("Task · Running · beta");
  });

  it.each([
    ["the store's own spelling", ALPHA],
    ["backslashes and another case", String.raw`C:\Repos\Alpha`],
  ])("in the open folder reads no repository (%s)", async (_n, folder) => {
    openAlpha();
    seed(makeRun("build", BETA, "beta"), makeRun("lint", folder, "alpha"));
    await mountDock();
    expect(metaText(body("lint", "alpha"))).toBe("Task · Running");
    expect(zoneCount()).toBe("2");
  });

  it("keeps a long name to one line and a straight quote in its names", async () => {
    openAlpha();
    const long = `release ${"x".repeat(64)}`;
    seed(makeRun(long, BETA, "beta"), makeRun('say "hi"', GAMMA, "gamma"));
    await mountDock();
    expect(body(long, "beta").querySelector(".truncate")?.textContent).toBe(
      long,
    );
    expect(
      screen.getByRole("button", { name: 'Stop “say "hi"” in gamma' }),
    ).toBeTruthy();
  });
});

describe("task rows from same-named folders", () => {
  const CLIENT_A = "C:/client-a/app";
  const CLIENT_B = "C:/client-b/app";

  it("label each by the trailing path that tells them apart, in every name", async () => {
    openAlpha();
    seed(
      makeRun("build", CLIENT_A, "app"),
      makeRun("build", CLIENT_B, "App"),
      makeRun("lint", GAMMA, "gamma"),
    );
    await mountDock();
    expect(metaText(body("build", "client-a/app"))).toBe(
      "Task · Running · client-a/app",
    );
    expect(metaText(body("build", "client-b/app"))).toBe(
      "Task · Running · client-b/app",
    );
    for (const where of ["client-a/app", "client-b/app"])
      expect(
        screen.getByRole("button", { name: `Stop “build” in ${where}` }),
      ).toBeTruthy();
    expect(metaText(body("lint", "gamma"))).toBe("Task · Running · gamma");
  });

  it("leave the label out of the open folder's meta line, never out of its names", async () => {
    act(() => {
      st().openRepo({ root: CLIENT_A, name: "app" });
      st().setRepoTab("history");
    });
    seed(
      makeRun("build", CLIENT_A, "app", exited(1)),
      makeRun("build", CLIENT_B, "app", exited(0)),
    );
    await mountDock();
    expect(metaText(body("build", "client-a/app"))).toBe("Task · Failed · 1");
    expect(
      screen.getByRole("button", { name: "Dismiss “build” in client-a/app" }),
    ).toBeTruthy();
    expect(metaText(body("build", "client-b/app"))).toBe(
      "Task · Exited · 0 · client-b/app",
    );
  });

  it("keep the label in the open folder's meta line while Settings covers it", async () => {
    act(() => {
      st().openRepo({ root: CLIENT_A, name: "app" });
      st().setRepoTab("history");
    });
    seed(makeRun("build", CLIENT_A, "app"), makeRun("build", CLIENT_B, "app"));
    act(() => useUiStore.setState({ view: "settings" }));
    await mountDock();
    expect(metaText(body("build", "client-a/app"))).toBe(
      "Task · Running · client-a/app",
    );
  });

  it("title a clipped meta line with its text, label included, and only then", async () => {
    openAlpha();
    seed(makeRun("build", CLIENT_A, "app"), makeRun("build", CLIENT_B, "app"));
    await mountDock();
    const line = meta(body("build", "client-b/app")).querySelector(
      ".truncate > .truncate",
    ) as HTMLElement;
    fireEvent.mouseEnter(line);
    expect(line.hasAttribute("title")).toBe(false);
    Object.defineProperty(line, "scrollWidth", { value: 300 });
    Object.defineProperty(line, "clientWidth", { value: 120 });
    fireEvent.mouseEnter(line);
    expect(line.getAttribute("title")).toBe("Task · Running · client-b/app");
  });
});

describe("a task that finished unseen", () => {
  it.each<[string, number | null, string, string]>([
    ["exit 0", 0, "Task · Exited · 0", "text-success"],
    ["a failure", 1, "Task · Failed · 1", "text-destructive"],
    ["exit 127", 127, "Task · Failed · 127", "text-destructive"],
    [
      "a release ahead of a folder delete",
      null,
      "Task · Stopped",
      "text-destructive",
    ],
  ])("reads its result (%s) until dismissed", async (_n, code, text, tone) => {
    openAlpha();
    seed(makeRun("build", BETA, "beta", exited(code)));
    await mountDock();
    const row = body("build", "beta");
    expect(metaText(row)).toBe(`${text} · beta`);
    expect(meta(row).querySelector("svg")?.getAttribute("class")).toContain(
      tone,
    );
    expect(
      screen.queryByRole("button", { name: "Stop “build” in beta" }),
    ).toBeNull();
    expect(bellLabel()).toContain("· 1 finished");
    expect(chip()?.textContent).toBe("1");
    await userEvent.click(
      screen.getByRole("button", { name: "Dismiss “build” in beta" }),
    );
    expect(queryBody("build", "beta")).toBeNull();
    expect(bellLabel()).not.toContain("finished");
    expect(chip()).toBeNull();
  });

  it("a Stop the user pressed leaves no row once its close settles", async () => {
    openAlpha();
    const run = makeRun("build", BETA, "beta");
    seed(run);
    await mountDock();
    expect(bellLabel()).toContain("· 1 in progress");
    setRun(BETA, { ...run, ...exited(null), seen: true });
    expect(queryBody("build", "beta")).toBeNull();
    expect(screen.queryByText(/Task · Stopped/)).toBeNull();
    expect(bellLabel()).not.toContain("finished");
    expect(bellLabel()).not.toContain("in progress");
  });
});

describe("the bell's finished chip", () => {
  it("is absent while nothing finished", async () => {
    openAlpha();
    seed(makeRun("build", BETA, "beta"));
    await mountDock();
    expect(chip()).toBeNull();
  });

  it("shows an outlined check and the count, hidden from assistive tech", async () => {
    openAlpha();
    seed(makeRun("build", BETA, "beta", exited(0)));
    await mountDock();
    const el = chip();
    expect(el?.textContent).toBe("1");
    expect(el?.querySelectorAll("svg")).toHaveLength(1);
    const drawn = [...(el?.querySelectorAll("svg path") ?? [])].map((p) =>
      p.getAttribute("d"),
    );
    expect(drawn.length).toBeGreaterThan(0);
    expect(drawn).toEqual(boldCheckPaths());
    expect(el?.getAttribute("aria-hidden")).toBe("true");
    expect(el?.classList.contains("border")).toBe(true);
    expect(el?.classList.contains("text-muted-foreground")).toBe(true);
    expect(el?.classList.contains("bg-primary")).toBe(false);
    expect(bell().contains(el)).toBe(true);
  });

  it("caps the count at 99+", async () => {
    openAlpha();
    seed(
      ...Array.from({ length: 100 }, (_, i) =>
        makeRun("build", `C:/repos/r${i}`, `r${i}`, exited(0)),
      ),
    );
    await mountDock();
    expect(chip()?.textContent).toBe("99+");
  });

  it("follows the unread pill", async () => {
    openAlpha();
    await act(async () => {
      emitNotification({
        source: "actionRuns",
        outcome: "success",
        row: {
          kind: "ci-run",
          tone: "success",
          title: "CI passed",
          repoPath: BETA,
          repoName: "beta",
        },
      } as Parameters<typeof emitNotification>[0]);
      // emit delivers after its settings and override reads settle.
      await new Promise((r) => setTimeout(r, 0));
    });
    seed(makeRun("build", BETA, "beta", exited(0)));
    await mountDock();
    const pill = bell().querySelector("span.bg-primary");
    const el = chip();
    expect(pill?.textContent).toBe("1");
    expect(el).not.toBeNull();
    expect(follows(pill as Node, el as Node)).toBe(true);
  });

  it("shows beside the spinner while another task runs", async () => {
    openAlpha();
    seed(
      makeRun("build", BETA, "beta"),
      makeRun("test", GAMMA, "gamma", exited(1)),
    );
    await mountDock();
    expect(within(bell()).getByRole("status")).toBeTruthy();
    expect(chip()?.textContent).toBe("1");
  });

  it("still shows with AI features hidden", async () => {
    vi.mocked(loadSettings).mockImplementation(async () => ({
      ...structuredClone(DEFAULT_SETTINGS),
      hideAi: true,
    }));
    openAlpha();
    h.reviews = [
      { ...review("Fix things"), phase: "error", rerun: () => undefined },
    ];
    seed(makeRun("build", BETA, "beta", exited(0)));
    await mountDock();
    // A stopped automation row leaves the label only once Hide AI applies.
    await waitFor(() => expect(bellLabel()).not.toContain("stopped"));
    expect(chip()?.textContent).toBe("1");
  });
});

describe("a Stop that is still stopping", () => {
  const REASON = "Stopping the task and the programs it started";

  /** The registry's close for the next stop, settled by the test. */
  function heldClose() {
    let settle: (r: StopResult) => void = () => undefined;
    vi.mocked(stopTerminalSession).mockClear();
    vi.mocked(stopTerminalSession).mockImplementationOnce(
      () =>
        new Promise<StopResult>((r) => {
          settle = r;
        }),
    );
    return async (r: StopResult) => {
      await act(async () => settle(r));
    };
  }

  it("holds the pressed row's button, keeps its focus, and leaves the other row's Stop", async () => {
    openAlpha();
    const build = makeRun("build", BETA, "beta");
    seed(build, makeRun("test", GAMMA, "gamma"));
    const realStop = runs().stop;
    const stop = vi.fn(realStop);
    act(() => useTaskRunStore.setState({ stop }));
    const settle = heldClose();
    await mountDock();
    const button = screen.getByRole("button", { name: "Stop “build” in beta" });
    act(() => button.focus());
    await userEvent.keyboard("{Enter}");
    expect(stop).toHaveBeenCalledTimes(1);

    expect(
      screen.getByRole("button", { name: "Stopping “build” in beta" }),
    ).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const described = button.getAttribute("aria-describedby") ?? "";
    expect(
      described
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent),
    ).toContain(REASON);
    expect(
      button.querySelector(":scope > span > span:not([aria-hidden])")
        ?.textContent,
    ).toBe("Stopping…");
    expect(metaText(body("build", "beta"))).toBe("Task · Running · beta");
    expect(
      screen
        .getByRole("button", { name: "Stop “test” in gamma" })
        .getAttribute("aria-disabled"),
    ).toBeNull();

    await userEvent.click(button);
    await userEvent.keyboard("{Enter}");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stopTerminalSession).toHaveBeenCalledTimes(1);

    // The close's settle marks the pressed run exited and seen; the exit
    // event that follows changes nothing.
    await settle({ ok: true });
    expect(queryBody("build", "beta")).toBeNull();
    act(() => runs().markExited(BETA, build.token, null));
    expect(document.activeElement).toBe(body("test", "gamma"));
  });

  it("gives the Stop back when the close fails", async () => {
    const error = vi.spyOn(toast, "error");
    openAlpha();
    seed(makeRun("build", BETA, "beta"));
    const settle = heldClose();
    await mountDock();
    const button = screen.getByRole("button", { name: "Stop “build” in beta" });
    act(() => button.focus());
    await userEvent.keyboard("{Enter}");
    expect(button.getAttribute("aria-label")).toBe("Stopping “build” in beta");
    await settle({ ok: false, error: { kind: "io", message: "close failed" } });
    expect(button.getAttribute("aria-label")).toBe("Stop “build” in beta");
    expect(button.getAttribute("aria-disabled")).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe("Couldn't stop “build”");
    error.mockRestore();
  });
});

describe("the arrows cross review and task rows", () => {
  it("moves focus row to row, from an action button too, and Enter opens", async () => {
    openAlpha();
    h.reviews = [review("Fix things")];
    seed(makeRun("build", BETA, "beta"), makeRun("test", GAMMA, "gamma"));
    await mountDock();
    const reviewRow = screen.getByRole("group", {
      name: "Review · Fix things",
    });
    const first = body("build", "beta");
    const second = body("test", "gamma");
    act(() => reviewRow.focus());
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowUp" });
    expect(document.activeElement).toBe(reviewRow);
    const stopFirst = screen.getByRole("button", {
      name: "Stop “build” in beta",
    });
    act(() => stopFirst.focus());
    fireEvent.keyDown(stopFirst, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    act(() => first.focus());
    await userEvent.tab();
    expect(document.activeElement).toBe(stopFirst);
    act(() => first.focus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(st().repoPath).toBe(BETA));
    expect(st().repoTab).toBe("tasks");
    expect(st().navHistory.segments.map((s) => s.repoPath)).toEqual([
      ALPHA,
      BETA,
    ]);
  });
});

describe("focus never falls to the page while the popover is open", () => {
  it("lands on the next row after a Dismiss, and a held Enter there opens nothing", async () => {
    openAlpha();
    seed(
      makeRun("build", BETA, "beta", exited(1)),
      makeRun("test", GAMMA, "gamma", exited(0)),
    );
    await mountDock();
    const dismiss = screen.getByRole("button", {
      name: "Dismiss “build” in beta",
    });
    act(() => dismiss.focus());
    await userEvent.keyboard("{Enter}");
    expect(queryBody("build", "beta")).toBeNull();
    const next = body("test", "gamma");
    expect(document.activeElement).toBe(next);
    expect(st().activityOpen).toBe(true);
    expect(fireEvent.keyDown(next, { key: "Enter", repeat: true })).toBe(false);
    expect(validateRepo).not.toHaveBeenCalled();
    expect(st().repoPath).toBe(ALPHA);
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(st().repoPath).toBe(GAMMA));
    expect(validateRepo).toHaveBeenCalledWith(GAMMA);
  });

  it("lands on the popup when the only row is dismissed", async () => {
    openAlpha();
    seed(makeRun("build", BETA, "beta", exited(1)));
    await mountDock();
    await userEvent.click(
      screen.getByRole("button", { name: "Dismiss “build” in beta" }),
    );
    expect(queryBody("build", "beta")).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(popup());
  });

  it("keeps the action node when a run exits unseen under it", async () => {
    openAlpha();
    const run = makeRun("build", BETA, "beta");
    seed(run);
    await mountDock();
    const button = screen.getByRole("button", { name: "Stop “build” in beta" });
    act(() => button.focus());
    setRun(BETA, { ...run, ...exited(null) });
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-label")).toBe("Dismiss “build” in beta");
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(
      false,
    );
  });

  it.each([
    ["a neighbour", true],
    ["no neighbour", false],
  ])("after a pressed Stop's close settles, with %s", async (_n, two) => {
    openAlpha();
    const build = makeRun("build", BETA, "beta");
    seed(build, ...(two ? [makeRun("test", GAMMA, "gamma")] : []));
    await mountDock();
    act(() =>
      screen.getByRole("button", { name: "Stop “build” in beta" }).focus(),
    );
    await userEvent.keyboard("{Enter}");
    // The close's settle, through the real store: a pressed Stop is seen.
    await waitFor(() => expect(queryBody("build", "beta")).toBeNull());
    expect(document.activeElement).toBe(two ? body("test", "gamma") : popup());
    expect(st().activityOpen).toBe(true);
  });

  it("lands on the neighbour when a focused row's run is removed", async () => {
    openAlpha();
    seed(makeRun("build", BETA, "beta"), makeRun("test", GAMMA, "gamma"));
    await mountDock();
    act(() => body("build", "beta").focus());
    setRun(BETA, null);
    expect(document.activeElement).toBe(body("test", "gamma"));
  });

  it("keeps the row and its focus across a rerun in the same folder", async () => {
    openAlpha();
    const run = makeRun("build", BETA, "beta", exited(1));
    seed(run);
    await mountDock();
    const button = screen.getByRole("button", {
      name: "Dismiss “build” in beta",
    });
    act(() => button.focus());
    setRun(BETA, makeRun("build", BETA, "beta"));
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-label")).toBe("Stop “build” in beta");
  });
});

describe("a row click validates the folder before it opens", () => {
  const MISSING =
    "The folder for beta is missing or is no longer a Git repository, so nothing was opened.";

  async function clickBeta(folder = BETA) {
    openAlpha();
    seed(makeRun("build", folder, "beta"));
    await mountDock();
    await userEvent.click(body("build", "beta"));
  }

  it.each<[string, () => Promise<RepoInfo>]>([
    [
      "answers not a repository",
      async () =>
        Promise.reject({ kind: "notARepo", message: "not a git repository" }),
    ],
    [
      "answers an enclosing root",
      async () => ({ root: "C:/repos", name: "repos" }) as RepoInfo,
    ],
  ])("refuses when validate %s", async (_n, answer) => {
    const info = vi.spyOn(toast, "info");
    vi.mocked(validateRepo).mockImplementation(answer);
    await clickBeta();
    await waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    expect(info.mock.calls[0][0]).toBe(MISSING);
    expect(st().repoPath).toBe(ALPHA);
    act(() => st().setActivityOpen(true));
    expect(body("build", "beta")).toBeTruthy();
    info.mockRestore();
  });

  it.each<[string, unknown]>([
    ["a git failure", { kind: "git", message: "fatal: unsafe repository" }],
    ["a thrown non-error", new Error("bridge down")],
  ])(
    "says what went wrong when validate fails with %s",
    async (_n, failure) => {
      const info = vi.spyOn(toast, "info");
      const error = vi.spyOn(toast, "error");
      vi.mocked(validateRepo).mockImplementation(async () =>
        Promise.reject(failure),
      );
      await clickBeta();
      await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
      expect(error.mock.calls[0][0]).not.toContain("so nothing was opened");
      expect(info).not.toHaveBeenCalled();
      expect(st().repoPath).toBe(ALPHA);
      info.mockRestore();
      error.mockRestore();
    },
  );

  it("T9: lands with the departure captured at the click", async () => {
    const spy = vi.fn(st().openRepoView);
    useUiStore.setState({ openRepoView: spy });
    let resolve: (v: RepoInfo) => void = () => undefined;
    vi.mocked(validateRepo).mockImplementation(
      () =>
        new Promise<RepoInfo>((r) => {
          resolve = r;
        }),
    );
    openAlpha();
    seed(makeRun("build", BETA, "beta"));
    await mountDock();
    const before = minted.length;
    await userEvent.click(body("build", "beta"));
    const atClick = minted.slice(before);
    expect(atClick.map((m) => m.at)).toEqual([ALPHA]);
    expect(spy).not.toHaveBeenCalled();
    await act(async () => {
      resolve({ root: BETA, name: "beta" } as RepoInfo);
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy.mock.calls[0][0].departure).toBe(atClick[0].cell);
    await waitFor(() => expect(st().repoPath).toBe(BETA));
  });

  it("lands on validate's root in another spelling", async () => {
    const root = String.raw`C:\Repos\Beta`;
    vi.mocked(validateRepo).mockImplementation(
      async () => ({ root, name: "beta" }) as RepoInfo,
    );
    await clickBeta();
    await waitFor(() => expect(st().repoPath).toBe(root));
    expect(st().repoTab).toBe("tasks");
  });

  it("keeps the store's spelling when the run's folder is the open one", async () => {
    openAlpha();
    seed(makeRun("build", String.raw`C:\Repos\Alpha`, "alpha"));
    await mountDock();
    await userEvent.click(body("build", "alpha"));
    await waitFor(() => expect(st().repoTab).toBe("tasks"));
    expect(st().repoPath).toBe(ALPHA);
  });

  it("lands nothing once the user moved on", async () => {
    const info = vi.spyOn(toast, "info");
    let resolve: (v: RepoInfo) => void = () => undefined;
    vi.mocked(validateRepo).mockImplementation(
      () =>
        new Promise<RepoInfo>((r) => {
          resolve = r;
        }),
    );
    await clickBeta();
    act(() => st().setRepoTab("history"));
    await act(async () => {
      resolve({ root: BETA, name: "beta" } as RepoInfo);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(st().repoTab).toBe("history");
    expect(st().repoPath).toBe(ALPHA);
    expect(info).not.toHaveBeenCalled();
    info.mockRestore();
  });
});

describe("the bottom strip shows for tasks alone", () => {
  function mountStrip() {
    return render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <ActivityStrip />
      </QueryClientProvider>,
    );
  }
  const VIEWS: [string, () => void][] = [
    ["welcome", () => undefined],
    [
      "settings",
      () => {
        st().openRepo({ root: ALPHA, name: "alpha" });
        useUiStore.setState({ view: "settings" });
      },
    ],
    [
      "help",
      () => {
        st().openRepo({ root: ALPHA, name: "alpha" });
        useUiStore.setState({ view: "help" });
      },
    ],
  ];

  it("puts the finished chip before the caret, and none while nothing finished", () => {
    seed(makeRun("build", BETA, "beta"));
    const running = mountStrip();
    expect(chip()).toBeNull();
    running.unmount();

    seed(makeRun("build", BETA, "beta", exited(0)));
    mountStrip();
    const el = chip();
    const caret = bell().lastElementChild;
    expect(el?.textContent).toBe("1");
    expect(caret?.tagName.toLowerCase()).toBe("svg");
    expect(el?.contains(caret as Node)).toBe(false);
    expect(follows(el as Node, caret as Node)).toBe(true);
  });

  describe.each([
    ["AI shown", false],
    ["AI hidden", true],
  ])("%s", (_n, hideAi) => {
    beforeEach(() => {
      vi.mocked(loadSettings).mockImplementation(async () => ({
        ...structuredClone(DEFAULT_SETTINGS),
        hideAi,
      }));
    });

    it.each(VIEWS)("on %s", async (_v, enter) => {
      act(enter);
      seed(makeRun("build", BETA, "beta"));
      const { unmount } = mountStrip();
      await waitFor(() => expect(loadSettings).toHaveBeenCalled());
      const bell = screen.getByRole("button", {
        name: /^Activity & notifications/,
      });
      expect(bell.getAttribute("title")).toBe(
        "Activity & notifications · 1 in progress",
      );
      await userEvent.click(bell);
      expect(body("build", "beta")).toBeTruthy();
      unmount();
      act(() => st().setActivityOpen(false));

      seed(makeRun("build", BETA, "beta", exited(1)));
      const finished = mountStrip();
      expect(
        screen
          .getByRole("button", { name: /^Activity & notifications/ })
          .getAttribute("title"),
      ).toBe("Activity & notifications · 1 finished");
      finished.unmount();

      seed();
      const empty = mountStrip();
      expect(empty.container.innerHTML).toBe("");
      expect(within(empty.container).queryByRole("button")).toBeNull();
    });
  });
});
