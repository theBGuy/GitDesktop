// The offer to make a repository of a folder that isn't one: the real open hook and the
// real dialog, from the request to the switch.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { InitFolderDialog } from "@/features/repository/InitFolderDialog";
import { offerToInit, useInitFolder } from "@/features/repository/init-folder";
import {
  claimRepoOpen,
  reserveRepoOpenOrder,
  useOpenRepoByPath,
} from "@/features/repository/useOpenRepoByPath";
import { track } from "@/lib/analytics";
import type {
  FolderCheck,
  InitFolderOptions,
  InitFolderOutcome,
} from "@/lib/git/api";
import type { RepoInfo } from "@/lib/git/types";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import type { DepartureCell, RetargetPlan } from "@/lib/repo-tabs/store";
import { useUiStore } from "@/lib/stores/ui";

const h = vi.hoisted(() => ({
  validate: vi.fn<(path: string) => Promise<RepoInfo>>(),
  check: vi.fn<(path: string) => Promise<FolderCheck>>(),
  init: vi.fn<(options: InitFolderOptions) => Promise<InitFolderOutcome>>(),
  branch: vi.fn<() => Promise<string>>(),
  addRecent: vi.fn<(row: { path: string; name: string }) => Promise<void>>(),
  openRepo:
    vi.fn<(info: RepoInfo, opts?: { onApplied?: () => void }) => void>(),
  plan: vi.fn<(from: DepartureCell | string | null) => RetargetPlan | null>(),
}));

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    loading: vi.fn(() => "checking"),
    dismiss: vi.fn(),
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: (path: string) => h.validate(path),
  gitCheckFolder: (path: string) => h.check(path),
  gitInitFolder: (options: InitFolderOptions) => h.init(options),
  gitGlobalDefaultBranch: () => h.branch(),
}));
vi.mock("@/lib/last-checkout/store", () => ({
  getLastCheckoutSnapshot: () => [],
  lastCheckoutReady: async () => undefined,
  refreshLastCheckout: async () => undefined,
  subscribeLastCheckout: () => () => undefined,
}));
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/store")>()),
  planRetarget: h.plan,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAddRecentRepo: () => ({ mutateAsync: h.addRecent }),
  useRemoveRecentRepo: () => ({ mutateAsync: vi.fn() }),
  useRelocateRecentRepo: () => ({ mutateAsync: vi.fn() }),
  useSettings: () => ({ data: undefined }),
}));
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: async () => undefined,
  }),
);

type Ready = Extract<FolderCheck, { kind: "ready" }>;
type Source = "picker" | "terminal" | "folder_menu";
const SOURCES: Source[] = ["picker", "terminal", "folder_menu"];

const FOLDER = "C:\\my files\\café notes";
const MADE: RepoInfo = { root: "C:/my files/café notes", name: "café notes" };
const SECOND = "C:\\my files\\site";
const NOT_A_REPO = { kind: "notARepo", message: "not a git repository" };
const DUBIOUS = {
  kind: "git",
  message: "detected dubious ownership in repository",
  code: 128,
  stderr: "fatal: detected dubious ownership in repository",
};

/** The store's own navigator; each case replaces it with a spy. */
const switchRepo = useUiStore.getState().openRepo;

const nameOf = (path: string) => path.split(/[\\/]/).at(-1) ?? path;
const ready = (path: string, over: Partial<Ready> = {}): Ready => ({
  kind: "ready",
  name: nameOf(path),
  folder: path,
  hasFiles: true,
  hasReadme: false,
  hasGitignore: false,
  ...over,
});

function deferred<T>() {
  const gate: {
    resolve?: (value: T) => void;
    reject?: (error: unknown) => void;
  } = {};
  const promise = new Promise<T>((resolve, reject) => {
    gate.resolve = resolve;
    gate.reject = reject;
  });
  return {
    promise,
    resolve: (value: T) => gate.resolve?.(value),
    reject: (error: unknown) => gate.reject?.(error),
  };
}

/** What a promise came to so far, so a request that never ends fails instead of hanging. */
function watch<T>(promise: Promise<T>) {
  const seen: { settled: boolean; value?: T } = { settled: false };
  void promise.then((value) => {
    seen.settled = true;
    seen.value = value;
  });
  return seen;
}
const settlesTo = <T,>(seen: { settled: boolean; value?: T }, value: T) =>
  waitFor(() => expect(seen).toEqual({ settled: true, value }));

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>
    <InitFolderDialog />
    {children}
  </QueryClientProvider>
);
/** The app's one dialog, and the open every caller uses. */
const mount = () =>
  renderHook(() => useOpenRepoByPath(), { wrapper }).result.current;

/** A terminal's or a folder menu's claim, as `openNamedFolder` makes it: any open dialog
 *  refuses it, and it remembers that. */
function terminalClaim() {
  const seen = { asked: 0, refused: false };
  const claim = reserveRepoOpenOrder().claim(() => {
    seen.asked += 1;
    seen.refused = anyOpenModal();
    return !seen.refused;
  });
  if (claim === null) throw new Error("the claim was refused");
  return { claim, seen };
}

const dialog = (path = FOLDER) =>
  screen.findByRole("dialog", {
    name: `Make "${nameOf(path)}" a repository?`,
  });
const noDialog = () =>
  waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
const button = (name: string | RegExp) => screen.getByRole("button", { name });
// A running create puts its spinner's name ahead of the label.
const createButton = () => button(/Create repository$/);
const readme = () => screen.getByRole("checkbox", { name: "Add a README" });
const press = (el: HTMLElement) => userEvent.click(el);

/** Another dialog of the app, as `anyOpenModal` sees one. */
function otherDialog() {
  const el = document.createElement("div");
  el.setAttribute("data-slot", "dialog-content");
  el.setAttribute("data-open", "");
  document.body.append(el);
  others.push(el);
  return el;
}
const others: Element[] = [];

const errors = () => vi.mocked(toast.error).mock.calls;
const successes = () => vi.mocked(toast.success).mock.calls;
const opened = () => h.openRepo.mock.calls.map(([info]) => info.root);
const recorded = () => h.addRecent.mock.calls;
const MADE_ONCE = [[{ path: MADE.root, name: MADE.name }]];
const landAll = () => {
  for (const [, opts] of h.openRepo.mock.calls) opts?.onApplied?.();
};
/** Presses the action of a toast shown. */
const pressAction = ([[, options]]: [unknown, unknown?][]) =>
  act((options as { action: { onClick: () => void } }).action.onClick);
const noToast = () => {
  for (const kind of ["error", "success", "warning", "info"] as const)
    expect(vi.mocked(toast[kind]).mock.calls, kind).toEqual([]);
  expect(vi.mocked(toast)).not.toHaveBeenCalled();
};
const TEN_SECONDS = { duration: 10_000 };
const PLAIN = [
  "café notes isn't a Git repository",
  { description: undefined, ...TEN_SECONDS },
];
const CLOSE_FIRST = [
  "café notes isn't a Git repository",
  {
    description:
      "Close the open dialog, then open the folder again to make it a repository.",
    ...TEN_SECONDS,
  },
];
const OFFERS_OPEN = [
  "Created café notes.",
  {
    ...TEN_SECONDS,
    action: { label: "Open", onClick: expect.any(Function) },
  },
];

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.clearAllMocks();
  h.validate.mockReset().mockImplementation(async (path) => {
    if (path === MADE.root) return MADE;
    throw NOT_A_REPO;
  });
  h.check.mockReset().mockImplementation(async (path) => ready(path));
  h.init.mockReset().mockResolvedValue({
    kind: "created",
    root: MADE.root,
    unwritten: null,
  });
  h.branch.mockReset().mockResolvedValue("trunk");
  h.addRecent.mockReset().mockResolvedValue(undefined);
  h.openRepo.mockReset();
  h.plan.mockReset().mockReturnValue(null);
  useUiStore.setState({
    repoPath: null,
    view: "welcome",
    openRepo: h.openRepo,
  });
  useInitFolder.setState({ offer: null });
});
afterEach(() => {
  for (const el of others.splice(0)) el.remove();
});

describe.each(SOURCES)("a folder named by the %s", (source) => {
  /** Opens FOLDER with a claim of the source's own kind. */
  function request(beforeSwitch?: () => Promise<void>) {
    const open = mount();
    const onApplied = vi.fn();
    const terminal = source === "picker" ? null : terminalClaim();
    const seen = watch(
      open(FOLDER, source, terminal?.claim ?? claimRepoOpen(), {
        onApplied,
        beforeSwitch,
      }),
    );
    return { seen, onApplied, terminal };
  }

  it("is offered, made and opened", async () => {
    const { seen, onApplied, terminal } = request();
    const popup = await dialog();
    await waitFor(() => expect(popup).toHaveTextContent('"trunk" branch'));
    expect(h.init).not.toHaveBeenCalled();
    await press(createButton());
    await settlesTo(seen, true);
    expect(h.check.mock.calls).toEqual([[FOLDER]]);
    expect(h.init.mock.calls).toEqual([
      [
        {
          path: FOLDER,
          folder: FOLDER,
          defaultBranch: "trunk",
          readme: false,
          gitignore: null,
        },
      ],
    ]);
    expect(opened()).toEqual([MADE.root]);
    expect(terminal?.seen.refused ?? false).toBe(false);
    expect(track).not.toHaveBeenCalled();
    landAll();
    expect(vi.mocked(track).mock.calls).toEqual([
      [{ name: "repo_opened", properties: { source } }],
    ]);
    expect(onApplied.mock.calls).toEqual([[MADE]]);
    expect(successes()).toEqual([["Created café notes"]]);
    expect(errors()).toEqual([]);
    await noDialog();
  });

  it.each([
    ["Cancel", () => press(button("Cancel"))],
    ["Escape", () => userEvent.keyboard("{Escape}")],
    ["the close button", () => press(button("Close"))],
  ])("is left alone after %s", async (_how, close) => {
    const { seen, terminal } = request();
    const popup = await dialog();
    await waitFor(() =>
      expect(popup.contains(document.activeElement)).toBe(true),
    );
    await close();
    await settlesTo(seen, false);
    await noDialog();
    expect(h.init).not.toHaveBeenCalled();
    expect(opened()).toEqual([]);
    expect(h.addRecent).not.toHaveBeenCalled();
    if (terminal !== null)
      expect(terminal.seen).toEqual({ asked: 1, refused: false });
    noToast();
  });

  it("waits for the request's last wait before it is offered", async () => {
    const last = deferred<void>();
    const beforeSwitch = vi.fn(() => last.promise);
    const { seen, terminal } = request(beforeSwitch);
    await waitFor(() => expect(beforeSwitch).toHaveBeenCalledTimes(1));
    await flush();
    expect(h.check).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(terminal?.seen.asked ?? 0).toBe(0);
    last.resolve();
    await dialog();
    expect(terminal?.seen ?? { asked: 1, refused: false }).toEqual({
      asked: 1,
      refused: false,
    });
    expect(seen.settled).toBe(false);
    noToast();
  });

  it("is only named when a newer request comes during that wait", async () => {
    const last = deferred<void>();
    const beforeSwitch = vi.fn(() => last.promise);
    const { seen } = request(beforeSwitch);
    await waitFor(() => expect(beforeSwitch).toHaveBeenCalledTimes(1));
    claimRepoOpen();
    last.resolve();
    await settlesTo(seen, false);
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(errors()).toEqual([PLAIN]);
    expect(beforeSwitch).toHaveBeenCalledTimes(1);
  });

  it("waits for the request's last wait before it switches", async () => {
    const last = deferred<void>();
    const beforeSwitch = vi
      .fn(() => last.promise)
      .mockResolvedValueOnce(undefined);
    const { seen } = request(beforeSwitch);
    await dialog();
    expect(beforeSwitch).toHaveBeenCalledTimes(1);
    await press(createButton());
    await waitFor(() => expect(beforeSwitch).toHaveBeenCalledTimes(2));
    await flush();
    expect(h.openRepo).not.toHaveBeenCalled();
    last.resolve();
    await settlesTo(seen, true);
    expect(opened()).toEqual([MADE.root]);
  });

  it("is only named when the request no longer stands", async () => {
    const checked = deferred<FolderCheck>();
    h.check.mockImplementationOnce(() => checked.promise);
    const { seen } = request();
    await flush();
    claimRepoOpen();
    checked.resolve(ready(FOLDER));
    await settlesTo(seen, false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(errors()).toEqual([PLAIN]);
  });

  it("is not offered over another dialog, and the claim isn't asked", async () => {
    const checked = deferred<FolderCheck>();
    h.check.mockImplementationOnce(() => checked.promise);
    const { seen, terminal } = request();
    await flush();
    otherDialog();
    checked.resolve(ready(FOLDER));
    await settlesTo(seen, false);
    expect(errors()).toEqual([CLOSE_FIRST]);
    if (terminal !== null)
      expect(terminal.seen).toEqual({ asked: 0, refused: false });
  });
});

describe("what the repository is made with", () => {
  it("takes both choices", async () => {
    mount()(FOLDER, "picker");
    await dialog();
    await press(readme());
    await press(screen.getByRole("combobox", { name: /Git ignore/ }));
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "None",
      "Node",
      "Python",
      "Rust",
      "Go",
    ]);
    await press(screen.getByRole("option", { name: "Rust" }));
    await press(createButton());
    await waitFor(() => expect(h.init).toHaveBeenCalled());
    expect(h.init.mock.calls[0]?.[0]).toMatchObject({
      readme: true,
      gitignore: "Rust",
    });
  });

  it.each(["", "  "])("starts on main while Settings says %j", async (set) => {
    h.branch.mockResolvedValue(set);
    mount()(FOLDER, "picker");
    const popup = await dialog();
    expect(popup).toHaveTextContent(
      'It starts on the "main" branch (change in Settings).',
    );
    await press(createButton());
    await waitFor(() => expect(h.init).toHaveBeenCalled());
    expect(h.init.mock.calls[0]?.[0].defaultBranch).toBe("main");
  });

  it("says when a chosen file couldn't be written, and still opens", async () => {
    h.init.mockResolvedValueOnce({
      kind: "created",
      root: MADE.root,
      unwritten: "README.md: access is denied",
    });
    const seen = watch(mount()(FOLDER, "picker"));
    await dialog();
    await press(createButton());
    await settlesTo(seen, true);
    expect(vi.mocked(toast.warning).mock.calls).toEqual([
      [
        "Created café notes, but a file couldn't be written",
        { description: "README.md: access is denied" },
      ],
    ]);
    expect(opened()).toEqual([MADE.root]);
  });
});

describe("the dialog", () => {
  const FILES =
    " Your files stay as they are and show up in Changes, except the ones Git ignores. Nothing is committed until you commit.";
  const BRANCH = 'It starts on the "trunk" branch (change in Settings).';

  it.each([
    { hasFiles: true, says: `${FOLDER} isn't a Git repository yet.${FILES}` },
    { hasFiles: false, says: `${FOLDER} isn't a Git repository yet.` },
  ])("describes a folder with files: $hasFiles", async ({ hasFiles, says }) => {
    h.check.mockResolvedValueOnce(ready(FOLDER, { hasFiles }));
    mount()(FOLDER, "picker");
    const popup = await dialog();
    await waitFor(() => expect(popup).toHaveTextContent("trunk"));
    const described = document.getElementById(
      popup.getAttribute("aria-describedby") ?? "",
    );
    const paragraphs = [...(described?.querySelectorAll("p") ?? [])];
    expect(paragraphs.map((p) => p.textContent)).toEqual([says, BRANCH]);
  });

  it.each([
    { hasReadme: false, hasGitignore: false },
    { hasReadme: true, hasGitignore: false },
    { hasReadme: false, hasGitignore: true },
    { hasReadme: true, hasGitignore: true },
  ])("asks only for files the folder lacks: %j", async (has) => {
    h.check.mockResolvedValueOnce(ready(FOLDER, has));
    mount()(FOLDER, "picker");
    const inside = within(await dialog());
    expect(inside.queryAllByRole("checkbox")).toHaveLength(
      has.hasReadme ? 0 : 1,
    );
    expect(inside.queryAllByRole("combobox")).toHaveLength(
      has.hasGitignore ? 0 : 1,
    );
    if (!has.hasReadme) expect(readme()).not.toBeChecked();
    if (!has.hasGitignore)
      expect(inside.getByRole("combobox")).toHaveTextContent("None");
  });

  it("scrolls the path and the choices between a title and buttons that stay", async () => {
    const long = `C:\\${"x".repeat(197)}`;
    mount()(long, "picker");
    const popup = await dialog(long);
    expect(popup).toHaveClass("flex", "flex-col", "max-h-[85vh]");
    const body = readme().closest<HTMLElement>(".overflow-y-auto");
    expect(body).toHaveClass("min-h-0", "flex-1");
    expect(body?.closest("form")).toHaveClass("flex", "min-h-0", "flex-col");
    expect(body).not.toContainElement(within(popup).getByRole("heading"));
    expect(within(popup).getByRole("heading")).toHaveClass("pr-8");
    expect(body).toContainElement(within(popup).getByText(/isn't a Git/));
    for (const name of [/Create repository$/, "Cancel", "Close"])
      expect(body).not.toContainElement(button(name));
    // Tab reaches the fields inside, which scroll it.
    expect(body).not.toHaveAttribute("tabindex");
  });

  it("lets a keyboard scroll it when no field is inside", async () => {
    h.check.mockResolvedValueOnce(
      ready(FOLDER, { hasReadme: true, hasGitignore: true }),
    );
    mount()(FOLDER, "picker");
    const popup = await dialog();
    const body = within(popup).getByRole("group", {
      name: `Make "${nameOf(FOLDER)}" a repository?`,
    });
    expect(body).toHaveClass("overflow-y-auto");
    expect(body).toHaveAttribute("tabindex", "0");
    expect(body).toContainElement(within(popup).getByText(/isn't a Git/));
  });

  it.each([
    {
      has: { hasReadme: false, hasGitignore: false },
      first: "the README box",
      find: () => readme(),
    },
    {
      has: { hasReadme: true, hasGitignore: false },
      first: "the select",
      find: () => screen.getByRole("combobox", { name: /Git ignore/ }),
    },
    {
      has: { hasReadme: true, hasGitignore: true },
      first: "Cancel",
      find: () => button("Cancel"),
    },
  ])("opens with the focus on $first", async ({ has, find }) => {
    h.check.mockResolvedValueOnce(ready(FOLDER, has));
    mount()(FOLDER, "picker");
    await dialog();
    await waitFor(() => expect(find()).toHaveFocus());
  });

  it("wraps a path with nowhere to break", async () => {
    const long = `C:\\${"x".repeat(197)}`;
    expect(long).toHaveLength(200);
    mount()(long, "picker");
    const popup = await dialog(long);
    expect(within(popup).getByRole("heading")).toHaveClass("wrap-anywhere");
    const line = within(popup).getByText(new RegExp("^C:.x{197} isn't a Git"));
    expect(line.parentElement).toHaveClass("wrap-anywhere");
  });

  it("holds its button with a reason while it runs, and makes one repository", async () => {
    const made = deferred<InitFolderOutcome>();
    h.init.mockImplementationOnce(() => made.promise);
    const seen = watch(mount()(FOLDER, "picker"));
    await dialog();
    await userEvent.dblClick(createButton());
    await waitFor(() =>
      expect(createButton()).toHaveAttribute("aria-disabled", "true"),
    );
    expect(createButton()).toHaveAccessibleDescription(
      "Creating the repository…",
    );
    expect(document.activeElement).toBe(createButton());
    await userEvent.keyboard("{Enter}");
    made.resolve({ kind: "created", root: MADE.root, unwritten: null });
    await settlesTo(seen, true);
    expect(h.init).toHaveBeenCalledTimes(1);
  });

  it("isn't answered by an Enter still held from the press that asked", async () => {
    mount()(FOLDER, "picker");
    await dialog();
    for (const el of [readme(), createButton(), button("Cancel")]) {
      act(() => el.focus());
      // Unhandled, the browser turns the keydown into a press.
      expect(fireEvent.keyDown(el, { key: "Enter", repeat: true })).toBe(false);
    }
    await flush();
    expect(h.init).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeNull();
    act(() => readme().focus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(h.init).toHaveBeenCalledTimes(1));
  });
});

it("offers a folder with an image's name, picked in the folder dialog", async () => {
  const path = "C:\\my files\\shot.png";
  mount()(path, "picker");
  expect(await dialog(path)).toHaveTextContent(path);
});

describe("a request that something else overtakes", () => {
  it("still makes the repository, and offers to open it", async () => {
    const seen = watch(mount()(FOLDER, "picker"));
    await dialog();
    claimRepoOpen();
    await press(createButton());
    await settlesTo(seen, false);
    expect(h.init).toHaveBeenCalledTimes(1);
    expect(opened()).toEqual([]);
    expect(recorded()).toEqual(MADE_ONCE);
    expect(successes()).toEqual([OFFERS_OPEN]);
    pressAction(successes());
    await waitFor(() => expect(opened()).toEqual([MADE.root]));
  });

  it("gives way to a newer offer, which starts with nothing chosen", async () => {
    const open = mount();
    const first = watch(open(FOLDER, "picker"));
    await dialog();
    await press(readme());
    expect(readme()).toBeChecked();
    const second = watch(open(SECOND, "picker"));
    await dialog(SECOND);
    await settlesTo(first, false);
    expect(readme()).not.toBeChecked();
    expect(second.settled).toBe(false);
    await press(createButton());
    await waitFor(() => expect(h.init).toHaveBeenCalled());
    expect(h.init.mock.calls.map(([o]) => [o.path, o.readme])).toEqual([
      [SECOND, false],
    ]);
  });

  it("sends the folder of the offer pressed, not of an earlier one for the path", async () => {
    const open = mount();
    h.check
      .mockResolvedValueOnce(ready(FOLDER, { folder: "D:\\first" }))
      .mockResolvedValueOnce(ready(FOLDER, { folder: "D:\\second" }));
    const first = watch(open(FOLDER, "picker"));
    await dialog();
    const second = watch(open(FOLDER, "picker"));
    await settlesTo(first, false);
    await dialog();
    await press(createButton());
    await settlesTo(second, true);
    expect(h.init.mock.calls.map(([o]) => [o.path, o.folder])).toEqual([
      [FOLDER, "D:\\second"],
    ]);
  });

  it("starts a terminal's newer offer, whose claim doesn't see the waiting one", async () => {
    const open = mount();
    const first = watch(open(FOLDER, "picker"));
    await dialog();
    const { claim, seen } = terminalClaim();
    const second = watch(open(SECOND, "terminal", claim));
    await dialog(SECOND);
    await settlesTo(first, false);
    expect(seen).toEqual({ asked: 1, refused: false });
    expect(second.settled).toBe(false);
    noToast();
  });

  it("leaves a newer offer up when its own check answers last", async () => {
    const open = mount();
    const checked = deferred<FolderCheck>();
    h.check.mockImplementationOnce(() => checked.promise);
    const slow = watch(open(FOLDER, "picker"));
    await flush();
    const newer = watch(open(SECOND, "picker"));
    await dialog(SECOND);
    await press(readme());
    checked.resolve(ready(FOLDER));
    await settlesTo(slow, false);
    await flush();
    expect(errors()).toEqual([PLAIN]);
    expect(newer.settled).toBe(false);
    await dialog(SECOND);
    expect(readme()).toBeChecked();
    expect(document.activeElement).toBe(readme());
    await userEvent.keyboard("{Escape}");
    await settlesTo(newer, false);
  });

  it.each([
    ["the repository", { repoPath: "C:/elsewhere" }],
    ["the view", { view: "settings" as const }],
  ])("closes with nothing made when %s changes", async (_what, move) => {
    const seen = watch(mount()(FOLDER, "picker"));
    await dialog();
    act(() => useUiStore.setState(move));
    await settlesTo(seen, false);
    await noDialog();
    expect(h.init).not.toHaveBeenCalled();
    noToast();
  });

  it("offers to open the repository after a switch made while it runs", async () => {
    const made = deferred<InitFolderOutcome>();
    h.init.mockImplementationOnce(() => made.promise);
    const seen = watch(mount()(FOLDER, "picker"));
    await dialog();
    await press(createButton());
    act(() => switchRepo({ root: "C:/second", name: "second" }));
    expect(useUiStore.getState().repoPath).toBe("C:/second");
    await noDialog();
    expect(seen.settled).toBe(false);
    made.resolve({ kind: "created", root: MADE.root, unwritten: null });
    await settlesTo(seen, false);
    expect(opened()).toEqual([]);
    expect(useUiStore.getState().repoPath).toBe("C:/second");
    expect(recorded()).toEqual(MADE_ONCE);
    expect(successes()).toEqual([OFFERS_OPEN]);
  });

  it.each(SOURCES)(
    "stays put when a dialog opens during the recents write (%s)",
    async (source) => {
      const writing = deferred<void>();
      h.addRecent.mockImplementationOnce(() => writing.promise);
      const terminal = source === "picker" ? null : terminalClaim();
      const claim = terminal?.claim ?? claimRepoOpen();
      const seen = watch(mount()(FOLDER, source, claim));
      await dialog();
      await press(createButton());
      await waitFor(() => expect(recorded()).toEqual(MADE_ONCE));
      await noDialog();
      otherDialog();
      writing.resolve();
      await settlesTo(seen, false);
      expect(opened()).toEqual([]);
      expect(recorded()).toEqual(MADE_ONCE);
      expect(successes()).toEqual([OFFERS_OPEN]);
      expect(errors()).toEqual([]);
      // Asked for the offer alone: a refusal here would have the terminal say so too.
      if (terminal !== null)
        expect(terminal.seen).toEqual({ asked: 1, refused: false });
    },
  );

  // The path is set without a navigation, which would retire the claim: this shows only
  // which tab a claim that still stands departs from.
  it("opens from the tab on screen at the request, not at the end", async () => {
    const made = deferred<InitFolderOutcome>();
    h.init.mockImplementationOnce(() => made.promise);
    const open = mount();
    act(() => useUiStore.setState({ repoPath: "C:/first" }));
    const claim = claimRepoOpen();
    const seen = watch(open(FOLDER, "picker", claim));
    await dialog();
    await press(createButton());
    act(() => useUiStore.setState({ repoPath: "C:/second" }));
    await noDialog();
    expect(seen.settled).toBe(false);
    made.resolve({ kind: "created", root: MADE.root, unwritten: null });
    await settlesTo(seen, true);
    expect(opened()).toEqual([MADE.root]);
    expect(h.plan.mock.calls.map(([from]) => from)).toEqual([
      expect.objectContaining({ path: "C:/first" }),
    ]);
  });
});

describe("an offer closed by hand while it runs", () => {
  async function closedWhileRunning() {
    const made = deferred<InitFolderOutcome>();
    h.init.mockImplementationOnce(() => made.promise);
    const open = mount();
    const seen = watch(open(FOLDER, "picker"));
    await dialog();
    await press(createButton());
    await press(button("Cancel"));
    await noDialog();
    expect(seen.settled).toBe(false);
    return { made, seen, open };
  }
  const CREATED: InitFolderOutcome = {
    kind: "created",
    root: MADE.root,
    unwritten: null,
  };

  it("opens the repository made", async () => {
    const { made, seen } = await closedWhileRunning();
    made.resolve(CREATED);
    await settlesTo(seen, true);
    expect(opened()).toEqual([MADE.root]);
    expect(successes()).toEqual([["Created café notes"]]);
  });

  it("offers Open when another dialog is open by then", async () => {
    const { made, seen } = await closedWhileRunning();
    otherDialog();
    made.resolve(CREATED);
    await settlesTo(seen, false);
    expect(opened()).toEqual([]);
    expect(recorded()).toEqual(MADE_ONCE);
    expect(successes()).toEqual([OFFERS_OPEN]);
  });

  it("says why the folder was refused", async () => {
    const { made, seen } = await closedWhileRunning();
    made.resolve({ kind: "refused", check: { kind: "missing" } });
    await settlesTo(seen, false);
    expect(errors()).toEqual([
      [
        `There's nothing at ${FOLDER}`,
        {
          description:
            "The folder may have been moved or deleted, or its drive isn't connected.",
          ...TEN_SECONDS,
        },
      ],
    ]);
  });

  it("says why it failed", async () => {
    const { made, seen } = await closedWhileRunning();
    made.reject({ kind: "io", message: "the disk is full" });
    await settlesTo(seen, false);
    expect(errors().map(([title]) => title)).toEqual(["the disk is full"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("leaves room for a new offer, which its result doesn't close", async () => {
    const { made, seen, open } = await closedWhileRunning();
    const next = watch(open(SECOND, "picker"));
    await dialog(SECOND);
    expect(createButton()).not.toHaveAttribute("aria-disabled");
    made.resolve(CREATED);
    await settlesTo(seen, false);
    expect(successes()).toEqual([OFFERS_OPEN]);
    expect(next.settled).toBe(false);
    await dialog(SECOND);
  });
});

it("counts a running offer on screen as another open dialog", async () => {
  h.init.mockImplementationOnce(() => new Promise(() => undefined));
  const open = mount();
  const running = watch(open(SECOND, "picker"));
  await dialog(SECOND);
  await press(createButton());
  const isCurrent = vi.fn(() => true);
  await expect(offerToInit(FOLDER, isCurrent)).resolves.toBeNull();
  expect(isCurrent).not.toHaveBeenCalled();
  expect(errors()).toEqual([CLOSE_FIRST]);
  expect(running.settled).toBe(false);
  await dialog(SECOND);
});

describe("how making it can end otherwise", () => {
  async function pressed() {
    const seen = watch(mount()(FOLDER, "picker"));
    await dialog();
    await press(createButton());
    return seen;
  }

  it("names a repository that was made but can't be opened", async () => {
    h.validate.mockImplementation(async (path) => {
      throw path === MADE.root ? DUBIOUS : NOT_A_REPO;
    });
    const seen = await pressed();
    await settlesTo(seen, false);
    await noDialog();
    expect(errors()).toEqual([
      [
        "Created café notes, but it couldn't be opened",
        expect.objectContaining({
          description: expect.stringContaining("dubious ownership"),
        }),
      ],
    ]);
    expect(successes()).toEqual([]);
    expect(opened()).toEqual([]);
  });

  it("opens a repository somebody made meanwhile, as one it didn't make", async () => {
    h.init.mockResolvedValueOnce({
      kind: "refused",
      check: { kind: "repository", root: MADE.root },
    });
    const seen = await pressed();
    await settlesTo(seen, true);
    expect(opened()).toEqual([MADE.root]);
    noToast();
  });

  it("closes over a folder refused by the second look", async () => {
    h.init.mockResolvedValueOnce({
      kind: "refused",
      check: { kind: "drive" },
    });
    const seen = await pressed();
    await settlesTo(seen, false);
    await noDialog();
    expect(errors()).toEqual([
      [
        "café notes isn't a Git repository",
        {
          description:
            "It's a whole drive. Choose a folder on it to make a repository.",
          ...TEN_SECONDS,
        },
      ],
    ]);
  });

  it("closes when the path leads to another folder by then", async () => {
    h.init.mockResolvedValueOnce({
      kind: "refused",
      check: ready(FOLDER, { folder: "D:\\elsewhere" }),
    });
    const seen = watch(mount()(FOLDER, "picker"));
    await dialog();
    await userEvent.dblClick(createButton());
    await settlesTo(seen, false);
    await noDialog();
    expect(h.init).toHaveBeenCalledTimes(1);
    expect(opened()).toEqual([]);
    expect(errors()).toEqual([
      [
        "café notes leads to another folder now",
        {
          description:
            "Nothing was made. It now leads to D:\\elsewhere. If that's the folder you want, open it again.",
          ...TEN_SECONDS,
        },
      ],
    ]);
  });

  it("stays open after a failure, for another try", async () => {
    h.init.mockRejectedValueOnce({ kind: "io", message: "the disk is full" });
    const seen = await pressed();
    await waitFor(() => expect(errors()).toHaveLength(1));
    expect(errors()[0]?.[0]).toBe("the disk is full");
    await dialog();
    expect(seen.settled).toBe(false);
    await waitFor(() =>
      expect(createButton()).not.toHaveAttribute("aria-disabled"),
    );
    await press(createButton());
    await settlesTo(seen, true);
    expect(h.init).toHaveBeenCalledTimes(2);
    expect(opened()).toEqual([MADE.root]);
  });
});

describe("a folder that gets no offer", () => {
  const isCurrent = vi.fn(() => true);
  /** The refusal's toast: what it says, and its button. */
  const refusal = async (check: FolderCheck, path = FOLDER) => {
    h.check.mockResolvedValueOnce(check);
    render(<InitFolderDialog />, { wrapper });
    await expect(offerToInit(path, isCurrent)).resolves.toBeNull();
    expect(isCurrent).not.toHaveBeenCalled();
    expect(useInitFolder.getState().offer).toBeNull();
    expect(errors()).toHaveLength(1);
    const [title, options] = errors()[0] ?? [];
    expect(options?.duration).toBe(10_000);
    const action = options?.action as
      | { label: string; onClick: () => void }
      | undefined;
    // A button sits under the text, which it would squeeze from beside it.
    expect(options?.classNames).toEqual(
      action && {
        toast: expect.stringMatching(/\bflex-wrap\b/),
        content: expect.stringMatching(/\bbasis-/),
      },
    );
    return { said: [title, options?.description], action };
  };
  /** What a refusal without a button says. */
  const refusedAs = async (check: FolderCheck, path = FOLDER) => {
    const { said, action } = await refusal(check, path);
    expect(action).toBeUndefined();
    return said;
  };
  const TITLE = "café notes isn't a Git repository";
  const AT = "C:\\my files";
  const broken = {
    kind: "broken",
    at: AT,
    above: false,
    isFile: false,
    missingTarget: null,
    worktreeOf: null,
    ownerThere: false,
  } as const;

  it.each<[string, FolderCheck, string]>([
    [
      "home",
      { kind: "home", above: false },
      "It's your home folder. Choose a folder inside it to make a repository.",
    ],
    [
      "above home",
      { kind: "home", above: true },
      "Your home folder is inside it. Choose a smaller folder to make a repository.",
    ],
    [
      "drive",
      { kind: "drive" },
      "It's a whole drive. Choose a folder on it to make a repository.",
    ],
    [
      "a worktree its repository dropped",
      {
        ...broken,
        isFile: true,
        worktreeOf: "C:\\code\\shop",
        ownerThere: true,
      },
      "It was a worktree of C:\\code\\shop, but that repository no longer lists it. Open that repository instead.",
    ],
    [
      "above: a worktree its repository dropped",
      {
        ...broken,
        above: true,
        isFile: true,
        worktreeOf: "C:\\code\\shop",
        ownerThere: true,
      },
      "The folder above it, C:\\my files, was a worktree of C:\\code\\shop, but that repository no longer lists it. Open that repository instead.",
    ],
    [
      "a damaged bare repository",
      { kind: "damagedBare" },
      "It looks like a bare Git repository that Git can't read. It may be damaged.",
    ],
    [
      "a lost target",
      { ...broken, isFile: true, missingTarget: "C:\\gone" },
      "Its .git file points to C:\\gone, which isn't there.",
    ],
    [
      "a bad .git file",
      { ...broken, isFile: true },
      "Its .git file is there, but Git can't use it.",
    ],
    [
      "a bad .git folder",
      broken,
      "Its .git folder is there, but Git can't read it. The repository may be damaged.",
    ],
    [
      "above: a lost target",
      { ...broken, above: true, isFile: true, missingTarget: "C:\\gone" },
      "The .git file of the folder above it, C:\\my files, points to C:\\gone, which isn't there.",
    ],
    [
      "above: a bad .git file",
      { ...broken, above: true, isFile: true },
      "The folder above it, C:\\my files, has a .git file that Git can't use.",
    ],
    [
      "above: a bad .git folder",
      { ...broken, above: true },
      "The folder above it, C:\\my files, has a .git folder that Git can't read. That repository may be damaged.",
    ],
  ])("%s", async (_name, check, description) => {
    expect(await refusedAs(check)).toEqual([TITLE, description]);
  });

  const lost = {
    ...broken,
    isFile: true,
    missingTarget: "C:\\code\\shop\\.git\\worktrees\\x",
    worktreeOf: "C:\\code\\shop",
  } as const;

  /** Presses the button over a clipboard that answers as `write` does. */
  async function copy(
    action: { onClick: () => void } | undefined,
    write: () => Promise<void> = () => Promise.resolve(),
  ) {
    const writeText = vi.fn<(text: string) => Promise<void>>(write);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    onTestFinished(() => void vi.unstubAllGlobals());
    await act(async () => action?.onClick());
    return writeText.mock.calls;
  }
  const COMMAND = 'git worktree repair "C:/my files"';

  it.each<[string, FolderCheck, string]>([
    [
      "a lost worktree",
      lost,
      "It's a worktree of a repository that is no longer at C:\\code\\shop. If that repository moved, copy the repair command and run it in its new folder before you open its branch menu or Worktrees…, which can make Git forget this worktree.",
    ],
    [
      "above: a lost worktree",
      { ...lost, above: true },
      "The folder above it, my files, is a worktree of a repository that is no longer at C:\\code\\shop. If that repository moved, copy the repair command and run it in its new folder before you open its branch menu or Worktrees…, which can make Git forget that worktree.",
    ],
  ])("%s, with a button for its command", async (_name, check, description) => {
    const { said, action } = await refusal(check);
    expect(said).toEqual([TITLE, description]);
    expect(action?.label).toBe("Copy command");
    expect(await copy(action)).toEqual([[COMMAND]]);
    expect(successes()).toEqual([
      ["Command copied. Run it in the repository's new folder."],
    ]);
    expect(errors()).toHaveLength(1);
  });

  it("shows the command when it can't be copied", async () => {
    const { action } = await refusal(lost);
    await copy(action, () => Promise.reject(new Error("denied")));
    expect(errors().slice(1)).toEqual([
      [
        "Could not copy to clipboard",
        {
          description: COMMAND,
          ...TEN_SECONDS,
          classNames: { description: "whitespace-pre-wrap" },
        },
      ],
    ]);
    expect(successes()).toEqual([]);
  });

  it.each([
    ["a share", "\\\\nas\\code\\my feat", "//nas/code/my feat"],
    ["one %", "C:\\100% done", "C:/100% done"],
    ["a unix path", "/home/me/my feat", "/home/me/my feat"],
  ])("copies the command for %s", async (_name, at, sent) => {
    const { action } = await refusal({ ...lost, at });
    expect(await copy(action)).toEqual([[`git worktree repair "${sent}"`]]);
  });

  it.each([
    ["$", "/home/me/a$b"],
    ["a backtick", "/home/me/a`b"],
    ["a quote", '/home/me/a"b'],
    ["a curly quote", `C:\\a${String.fromCharCode(0x201d)}b`],
    ["!", "C:\\wow!"],
    ["a variable of cmd", "C:\\%OS%\\feat"],
    ["a last backslash on unix", "/home/me/feat\\"],
    ["a line break", "/home/me/a\nb"],
  ])("gives no command for a folder's name with %s", async (_name, at) => {
    const check = { ...lost, at, worktreeOf: "/code/shop" };
    expect(await refusedAs(check)).toEqual([
      TITLE,
      "It's a worktree of a repository that is no longer at /code/shop. If that repository moved, run git worktree repair in its new folder, with the worktree's path, before you open its branch menu or Worktrees…, which can make Git forget this worktree.",
    ]);
    vi.mocked(toast.error).mockClear();
    expect(await refusedAs({ ...check, above: true })).toEqual([
      TITLE,
      `The folder above it, ${at}, is a worktree of a repository that is no longer at /code/shop. If that repository moved, run git worktree repair in its new folder, with the worktree's path, before you open its branch menu or Worktrees…, which can make Git forget that worktree.`,
    ]);
  });

  it.each([
    [["api"], 1, "It holds another repository: api.", "that one", "it"],
    [
      ["api", "site"],
      2,
      "It holds other repositories: api and site.",
      "one of those",
      "them",
    ],
    [
      ["api", "site", "tools/cli"],
      3,
      "It holds other repositories: api, site and tools/cli.",
      "one of those",
      "them",
    ],
    [
      ["api", "site", "tools/cli"],
      7,
      "It holds other repositories: api, site, tools/cli and 4 more.",
      "one of those",
      "them",
    ],
  ])("holding %j of %i", async (names, total, holds, which, them) => {
    const check = { kind: "holdsRepositories", names, total } as const;
    expect(await refusedAs({ ...check, openable: true })).toEqual([
      TITLE,
      `${holds} Open ${which} instead, or leave ${them} out with a .gitignore file.`,
    ]);
    vi.mocked(toast.error).mockClear();
    expect(await refusedAs({ ...check, openable: false })).toEqual([
      TITLE,
      `${holds} Choose a different folder, or leave ${them} out with a .gitignore file.`,
    ]);
  });

  it("missing", async () => {
    expect(await refusedAs({ kind: "missing" })).toEqual([
      `There's nothing at ${FOLDER}`,
      "The folder may have been moved or deleted, or its drive isn't connected.",
    ]);
  });

  it("a file", async () => {
    expect(
      await refusedAs({ kind: "notAFolder" }, "/home/me/notes.txt"),
    ).toEqual(["notes.txt is a file, not a folder", undefined]);
  });

  it.each([
    ["C:\\", "C:\\"],
    ["d:", "d:"],
    ["/", "/"],
    ["\\\\nas\\share", "\\\\nas\\share"],
    ["\\\\nas\\share\\site\\", "site"],
    ["C:\\my files\\", "my files"],
  ])("%s is called %s", async (path, name) => {
    expect((await refusedAs({ kind: "drive" }, path))[0]).toBe(
      `${name} isn't a Git repository`,
    );
  });
});

describe("the check itself", () => {
  it("goes on with the open when the folder is a repository after all", async () => {
    h.check.mockResolvedValueOnce({ kind: "repository", root: MADE.root });
    await expect(mount()(FOLDER, "picker")).resolves.toBe(true);
    expect(opened()).toEqual([MADE.root]);
    noToast();
  });

  it("says when that repository can't be opened", async () => {
    h.check.mockResolvedValueOnce({ kind: "repository", root: "C:/lost" });
    h.validate.mockRejectedValue(DUBIOUS);
    await expect(offerToInit(FOLDER, () => true)).resolves.toBeNull();
    expect(errors()).toEqual([
      [
        "Couldn't open café notes",
        expect.objectContaining({
          description: expect.stringContaining("dubious ownership"),
        }),
      ],
    ]);
  });

  it("says when the folder couldn't be checked", async () => {
    h.check.mockRejectedValueOnce({ kind: "io", message: "access is denied" });
    await expect(offerToInit(FOLDER, () => true)).resolves.toBeNull();
    expect(errors()).toEqual([
      [
        "Couldn't check café notes",
        expect.objectContaining({ description: "access is denied" }),
      ],
    ]);
  });

  it.each([
    { ms: 500, says: [] },
    { ms: 501, says: [["Checking café notes…"]] },
  ])("shows it runs past half a second: $ms ms", async ({ ms, says }) => {
    vi.useFakeTimers();
    try {
      const checked = deferred<FolderCheck>();
      h.check.mockImplementationOnce(() => checked.promise);
      const answer = offerToInit(FOLDER, () => true);
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(vi.mocked(toast.loading).mock.calls).toEqual(says);
      expect(toast.dismiss).not.toHaveBeenCalled();
      checked.resolve({ kind: "drive" });
      await answer;
      expect(vi.mocked(toast.dismiss).mock.calls).toEqual(
        says.length === 0 ? [] : [["checking"]],
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(vi.mocked(toast.loading).mock.calls).toEqual(says);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("a recents row keeps Locate and Remove, and Locate keeps its own message", async () => {
  await expect(mount()(FOLDER, "recent")).resolves.toBe(false);
  expect(errors()).toEqual([
    [
      `${FOLDER} is no longer a git repository.`,
      {
        ...TEN_SECONDS,
        action: { label: "Locate…", onClick: expect.any(Function) },
        cancel: { label: "Remove", onClick: expect.any(Function) },
      },
    ],
  ]);
  vi.mocked(pickFolder).mockResolvedValueOnce(SECOND);
  const shown = [...errors()];
  vi.mocked(toast.error).mockClear();
  pressAction(shown);
  await waitFor(() =>
    expect(errors()).toEqual([[`${SECOND} is not a git repository.`]]),
  );
  expect(h.check).not.toHaveBeenCalled();
  expect(useInitFolder.getState().offer).toBeNull();
});
