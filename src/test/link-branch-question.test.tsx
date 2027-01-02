// What a link's branch and file come to once its repository is on screen, from the
// hand-over on, through the real hooks, store and dialogs. The backend is a small
// repository answered at the transport, and every wait is a gate the case opens.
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
import type { ReactElement } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster } from "@/components/ui/sonner";
import { LinkBranchQuestion } from "@/features/launch/LinkBranchQuestion";
import { useLinkQuestion } from "@/features/launch/link-question";
import { useLaunchRequests } from "@/features/launch/useLaunchRequests";
import { claimRepoOpen } from "@/features/repository/useOpenRepoByPath";
import { announceApp } from "@/lib/app-announce";
import type { LaunchRequest, LinkedPath, LinkRequest } from "@/lib/git/api";
import {
  branchesOptions,
  cleanedUserWorktreesOptions,
} from "@/lib/git/queries";
import type { RemoteLens, RepoOrigin } from "@/lib/git/types";
import type { UserWorktree } from "@/lib/git/worktree";
import { LEAVE_PROMPT_ATTR } from "@/lib/hotkeys/open-modal";
import { __resetRepoTabsForTests } from "@/lib/repo-tabs/store";
import {
  type AppSettings,
  loadSettings,
  type RecentRepo,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { __resetNavHistoryForTests } from "@/lib/stores/nav-history";
import { useUiStore } from "@/lib/stores/ui";
import { useWorktreeRemovalStore } from "@/lib/stores/worktree-removal";
import { installTransport } from "@/lib/transport";
import { listSessions, openSentence } from "./branch-sessions";
import { summary } from "./fixtures/agent/summaries";

const h = vi.hoisted(() => ({
  emit: undefined as (() => void) | undefined,
  promoting: false,
  isWindows: true,
  isMac: false,
}));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return h.isWindows;
  },
  get isMac() {
    return h.isMac;
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_event: string, cb: () => void) => {
    h.emit = cb;
    return () => undefined;
  },
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: () => async () => ({
    reload: async () => undefined,
    get: async () => undefined,
    set: async () => undefined,
    save: async () => undefined,
  }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
  addRecentRepo: vi.fn(async () => undefined),
}));
vi.mock("@/lib/app-announce", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-announce")>()),
  announceApp: vi.fn(),
}));
vi.mock("@/lib/stores/worktree-removal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stores/worktree-removal")>()),
  promotionBlocksCheckout: () => h.promoting,
}));
// The reads only: the provider that claims beside them is the app's.
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: async () => undefined,
  }),
);

const ALPHA = "C:/repos/alpha";
const WIDGETS = "C:/repos/widgets";
const FORK = "C:/repos/my-fork";
const LINKED = "C:/repos/widgets-linked";
/** The same folder on Windows; another one on Linux, and on a Mac volume that tells
 *  letter case apart. */
const TWIN = "C:/repos/Widgets";
const OID = "abcdef0123456789abcdef0123456789abcdef01";
const EARLY = 700;
const TITLE = "Switch to feat/a?";
const CHANGES = "You have changes in progress";
const DIALOG_REFUSAL = "Close the open dialog, then open the link again.";
const NOTHING_IN_WIDGETS =
  "You switched repositories while the dialog was open — no branch was checked out in widgets.";
const SWITCHING =
  "GitDesktop is switching branches. Open the link again when it's done.";
const THERE = "The link points to this file:";
const FOLDER_THERE = "The link points to this folder:";
const REFUSED = "GitDesktop can't show this file:";
const MISSING = "This file isn't in the branch you have checked out:";
const OVERWRITES =
  "error: Your local changes to the following files would be overwritten by checkout:";
/** Every command that would change a repository or reach its remote. */
const WRITES = [
  "git_fetch",
  "git_fetch_remote",
  "git_checkout_branch",
  "git_checkout_remote_branch",
  "git_switch_autostash",
  "clone_repo",
];
const st = () => useUiStore.getState();

const link = (over: Partial<LinkRequest> = {}): LinkRequest => ({
  kind: "link",
  host: "github.com",
  owner: "acme",
  name: "widgets",
  url: "https://github.com/acme/widgets",
  pr: null,
  branch: "feat/a",
  filepath: null,
  ...over,
});
const row = (path: string, over: Partial<RecentRepo> = {}): RecentRepo => ({
  path,
  name: path.split("/").pop() ?? "",
  lastOpenedAt: "2026-01-01T00:00:00Z",
  host: "github.com",
  owner: "acme",
  repoName: "widgets",
  ...over,
});
const origin = (path: string): RepoOrigin => ({
  host: "github.com",
  authority: "github.com",
  path,
  provider: "github",
});
const tree = (path: string, branch: string, isMain = false): UserWorktree => ({
  path,
  branch,
  head: "",
  isMain,
  isDetached: false,
  isLocked: false,
  lockReason: "",
  lastActivityMs: null,
});
const refusal = (stderr: string) => ({
  kind: "git",
  message: `git failed: ${stderr}`,
  stderr,
});

let client: QueryClient;
let slot: unknown;
let settings: AppSettings;
let head: { name: string | null; detached: boolean; oid: string };
let entries: unknown[];
let local: string[];
/** The session each local branch is marked with. */
let marks: Record<string, string>;
/** The branches known here from each remote, and those a fetch brings. */
let known: string[];
let onRemote: string[];
let worktrees: UserWorktree[];
/** What stands at a path here; one that isn't named is missing. */
let kinds: Map<string, LinkedPath>;
let outcome: unknown;
/** What a command throws, and what it waits for first. */
let failures: Map<string, unknown>;
/** What a remote is once the user pointed it elsewhere; null fails its read. */
let repointed: Map<RemoteLens, RepoOrigin | null>;
/** A failing checkout moves to the branch first, as under a failing `post-checkout` hook. */
let landsAnyway: boolean;
let gates: Map<string, Promise<void>>;
let calls: [string, Record<string, unknown>][];
let info: ReturnType<typeof vi.spyOn>;
let success: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
const onClone = vi.fn();

const releases: (() => void)[] = [];
/** Makes `cmd` wait, or its calls for one file; the returned call answers it and everything after. */
function hold(cmd: string) {
  let open = () => undefined as void;
  gates.set(
    cmd,
    new Promise<void>((r) => {
      open = r;
    }),
  );
  releases.push(open);
  return async () => {
    gates.delete(cmd);
    open();
    await flush();
  };
}

/** Keeps a closing dialog on screen, as its fade does, until the returned call. */
function holdFade() {
  let end = () => undefined as void;
  const finished = new Promise<void>((r) => {
    end = r;
  });
  vi.spyOn(Element.prototype, "getAnimations").mockImplementation(function (
    this: Element,
  ) {
    const isClosing =
      this.getAttribute("data-slot") === "dialog-content" &&
      this.hasAttribute("data-closed");
    return isClosing ? [{ finished } as unknown as Animation] : [];
  });
  releases.push(end);
  return async () => {
    end();
    await flush();
  };
}

/** Keeps the app from giving up on a closing dialog, as it does after 500 ms
 *  (`CLOSE_SETTLE_BOUND_MS`), however slow the machine. The returned call says that it
 *  waits. */
function holdCloseLimit() {
  const real = globalThis.setTimeout;
  let isWaiting = false;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    run: () => void,
    ms?: number,
  ) => {
    if (ms !== 500) return real(run, ms);
    isWaiting = true;
    return 0;
  }) as typeof setTimeout);
  return () => isWaiting;
}

async function answer(cmd: string, args: Record<string, unknown> = {}) {
  calls.push([cmd, args]);
  const at = String(args.path ?? args.repoPath ?? "");
  const launch = slot;
  if (cmd === "take_launch_request") slot = null;
  await gates.get(cmd);
  await gates.get(`${cmd} ${args.filepath}`);
  if (failures.has(cmd)) {
    if (landsAnyway && cmd.startsWith("git_checkout"))
      head = { name: String(args.name), detached: false, oid: OID };
    throw failures.get(cmd);
  }
  switch (cmd) {
    case "take_launch_request":
      return launch;
    case "validate_repo":
      return { root: at, name: at.split("/").pop() };
    case "repo_origin_path": {
      const now = repointed.get(
        args.remote === "upstream" ? "upstream" : "origin",
      );
      if (now === null) throw refusal("fatal: No such remote");
      if (now !== undefined) return now;
      return origin(
        at === FORK && args.remote !== "upstream"
          ? "me/widgets"
          : "acme/widgets",
      );
    }
    case "git_repo_identity":
      // LINKED and TWIN are worktrees of WIDGETS.
      return `${at === LINKED || at === TWIN ? WIDGETS : at}/.git`;
    case "git_worktree_list_user":
      return worktrees;
    case "git_status":
      return { branch: head, entries };
    case "git_branches":
      return local.map((name) => ({ name, session: marks[name] ?? null }));
    case "git_remote_branches":
      return known.map((ref) => {
        const [remote, ...rest] = ref.split("/");
        return { remote, name: rest.join("/") };
      });
    case "git_fetch_remote":
      known = [...known, ...onRemote];
      return undefined;
    case "git_checkout_branch":
    case "git_checkout_remote_branch":
      head = { name: String(args.name), detached: false, oid: OID };
      return undefined;
    case "git_switch_autostash":
      return outcome;
    case "link_file":
      return kinds.get(String(args.filepath)) ?? "missing";
    default:
      throw new Error(`unanswered: ${cmd}`);
  }
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
  // A closed dialog leaves the page a frame after the commit that closed it.
  await act(async () => {
    for (let i = 0; i < 2; i++)
      await new Promise((r) => requestAnimationFrame(r));
  });
}
/** The calls of the commands named, in order, each with what it was given. */
const ran = (...cmds: string[]) => calls.filter(([cmd]) => cmds.includes(cmd));
const wrote = () => ran(...WRITES);
const said = (spy: ReturnType<typeof vi.spyOn>) =>
  spy.mock.calls.map((args: unknown[]) => args[0]);
/** Each notice, with the path under it, which stands in the code font. */
const notices = () =>
  info.mock.calls.map((args: unknown[]) => {
    const [text, options] = args as [string, { description?: unknown }?];
    if (options?.description === undefined) return text;
    const path = options.description as ReactElement<Record<string, string>>;
    expect(path.props.className.split(" ")).toContain("font-mono");
    return [text, path.props.path];
  });
const spoken = () => vi.mocked(announceApp).mock.calls.map(([text]) => text);

const question = () => screen.queryByRole("dialog", { name: /^Switch to/ });
const changes = () => screen.queryByRole("dialog", { name: CHANGES });
/** Closed, a dialog leaves the page a frame later, which can be long after the press. */
const gone = (dialog: typeof question) =>
  waitFor(() => expect(dialog()).toBeNull());
/** On screen and not on its way out, which a closing dialog still in the page is. */
const expectOpen = (dialog: typeof question) =>
  expect(dialog()).toHaveAttribute("data-open");
const button = (name: string) => screen.getByRole("button", { name });
/** The app holds a button by `aria-disabled`, which `toBeEnabled` doesn't look at. */
const expectFree = (name: string) => {
  expect(button(name)).toBeEnabled();
  expect(button(name)).not.toHaveAttribute("aria-disabled");
};
const statusLine = () => within(question() as HTMLElement).getByRole("status");
const pressNow = async (name: string) => {
  await userEvent.click(button(name));
  await flush();
};
/** Past the time in which a press counts as meant for something else. */
const press = (name: string) => {
  vi.advanceTimersByTime(EARLY);
  return pressNow(name);
};
/** The question's own button, not the dialog's ✕ of the same name. */
const closeButton = () =>
  within(
    document.querySelector('[data-slot="dialog-footer"]') as HTMLElement,
  ).getByRole("button", { name: "Close" });
const pressClose = async () => {
  await userEvent.click(closeButton());
  await flush();
};
const show = (path: string) =>
  act(() => st().openRepo({ root: path, name: path.split("/").pop() ?? "" }));
/** Another dialog, as the app's checks see one. */
function openDialog(attr?: string) {
  const el = document.createElement("div");
  el.className = "other-dialog";
  el.setAttribute("data-slot", "dialog-content");
  el.setAttribute("data-open", "");
  if (attr) el.setAttribute(attr, "");
  document.body.append(el);
}

function Host() {
  useLaunchRequests({ ready: true, onClone });
  const repoPath = useUiStore((s) => s.repoPath);
  return (
    <>
      <div data-repo-sidebar-tabs>
        <div role="tablist">
          <button type="button" role="tab" aria-selected="false">
            Changes
          </button>
          <button type="button" role="tab" aria-selected="true">
            History
          </button>
        </div>
      </div>
      {repoPath === ALPHA ? <input aria-label="in alpha" /> : null}
      <input aria-label="everywhere" />
      <LinkBranchQuestion />
    </>
  );
}
async function mount() {
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  await flush();
}
/** The browser hands `request` over. */
async function pressed(request: LaunchRequest = link()) {
  slot = { askedAt: Date.now(), request };
  act(() => h.emit?.());
  await flush();
}
const focused = () => document.activeElement as HTMLElement;
/** Up to the question, with nothing written yet. */
async function asked(over: Partial<LinkRequest> = {}) {
  await mount();
  await pressed(link(over));
  // The popup takes focus a frame after it opened.
  await waitFor(() => expect(question()).toHaveFocus());
  expect(wrote()).toEqual([]);
}
/** Up to the app's own question about uncommitted changes. */
async function askedAboutChanges(over: Partial<LinkRequest> = {}) {
  entries = [{ path: "new.txt" }];
  await asked(over);
  await press("Switch");
  await waitFor(() => expect(changes()).toContainElement(focused()));
}

beforeEach(async () => {
  // The one clock a press is timed by; everything else runs in real time.
  vi.useFakeTimers({ toFake: ["performance"] });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  gates = new Map();
  failures = new Map();
  repointed = new Map();
  landsAnyway = false;
  calls = [];
  slot = null;
  h.promoting = false;
  h.isWindows = true;
  h.isMac = false;
  head = { name: "main", detached: false, oid: OID };
  entries = [];
  local = ["main", "feat/a"];
  marks = {};
  known = ["origin/main"];
  onRemote = [];
  worktrees = [];
  kinds = new Map();
  outcome = { kind: "stashedOnly", unidentified: false };
  onClone.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  installTransport({
    invoke: (cmd, args) => answer(cmd, args) as Promise<never>,
  });
  await __resetRepoTabsForTests();
  settings = structuredClone(DEFAULT_SETTINGS);
  settings.recentRepos = [row(WIDGETS)];
  vi.mocked(loadSettings)
    .mockReset()
    .mockImplementation(async () => structuredClone(settings));
  vi.mocked(saveSettingsPatch)
    .mockReset()
    .mockImplementation(async (patch) => ({ ...settings, ...patch }));
  vi.mocked(announceApp).mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsKeys.settings, structuredClone(settings));
  info = vi.spyOn(toast, "info");
  success = vi.spyOn(toast, "success");
  error = vi.spyOn(toast, "error");
  act(() => {
    // Ahead of the store below, whose change would end an open question with a notice.
    useLinkQuestion.setState(useLinkQuestion.getInitialState(), true);
    useUiStore.setState(useUiStore.getInitialState(), true);
    useWorktreeRemovalStore.setState(
      useWorktreeRemovalStore.getInitialState(),
      true,
    );
    __resetNavHistoryForTests();
  });
  show(ALPHA);
});
afterEach(async () => {
  Reflect.deleteProperty(document, "startViewTransition");
  gates.clear();
  for (const open of releases.splice(0)) open();
  await flush();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const el of document.querySelectorAll(".other-dialog")) el.remove();
  // sonner would hand these to the next case's Toaster.
  toast.dismiss();
});

describe("the question", () => {
  it.each([
    [
      "a branch",
      { name: "main", detached: false, oid: OID },
      "You're on main.",
      "Stay on main",
    ],
    [
      "a branch with no commit yet",
      { name: "main", detached: false, oid: "" },
      "You're on main.",
      "Stay on main",
    ],
    [
      "a detached HEAD",
      { name: null, detached: true, oid: OID },
      "HEAD is detached at abcdef0.",
      "Stay on abcdef0",
    ],
  ])("names what it would leave: %s", async (_n, at, here, stayLabel) => {
    head = at;
    await asked();
    expect(question()).toHaveAccessibleName(TITLE);
    expect(question()).toHaveAccessibleDescription(
      `A link asked for this branch of acme/widgets. ${here} GitDesktop fetches the branch first if it isn't here yet.`,
    );
    expect(button(stayLabel)).toBeInTheDocument();
    expectFree("Switch");
    expect(statusLine()).toHaveTextContent(/^$/);
    expect(spoken()).toEqual(["Opened widgets."]);
  });

  it("isn't asked on that branch already, and adds nothing to read", async () => {
    head.name = "feat/a";
    await mount();
    await pressed();
    expect(st().repoPath).toBe(WIDGETS);
    expect(question()).toBeNull();
    expect(said(info)).toEqual([]);
  });

  it("is asked when the branch differs only in letter case", async () => {
    head.name = "Feat/A";
    await asked();
    expect(button("Stay on Feat/A")).toBeInTheDocument();
  });

  it("waits for the switch to the repository to apply", async () => {
    const updates: (() => void)[] = [];
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: (update: () => void) => {
        updates.push(update);
        return {
          ready: Promise.resolve(),
          finished: Promise.resolve(),
          skipTransition: () => undefined,
        };
      },
    });
    await mount();
    await pressed();
    expect(ran("git_status")).toEqual([]);
    act(() => updates[0]());
    await flush();
    expectOpen(question);
  });

  it.each<[string, () => void, string[]]>([
    ["the user navigated", () => st().setRepoTab("history"), []],
    ["another open came", () => void claimRepoOpen(), []],
    [
      "another repository was opened",
      () => st().openRepo({ root: ALPHA, name: "alpha" }),
      [],
    ],
    ["a dialog opened", () => openDialog(), [DIALOG_REFUSAL]],
  ])(
    "isn't asked once %s while the status was read",
    async (_n, meanwhile, says) => {
      await mount();
      const read = hold("git_status");
      await pressed(link({ filepath: "docs/a.md" }));
      act(meanwhile);
      await read();
      expect(question()).toBeNull();
      expect(said(info)).toEqual(says);
      expect(ran("link_file")).toEqual([]);
    },
  );

  it("is asked while Settings' answered question is still closing", async () => {
    await mount();
    const read = hold("git_status");
    await pressed();
    act(() => openDialog(LEAVE_PROMPT_ATTR));
    await read();
    expectOpen(question);
    expect(said(info)).toEqual([]);
  });

  it("gives way to the file when the status can't be read", async () => {
    failures.set("git_status", refusal("fatal: unreadable"));
    kinds.set("docs/a.md", "file");
    await mount();
    await pressed(link({ filepath: "docs/a.md" }));
    expect(question()).toBeNull();
    expect(said(error)).toHaveLength(1);
    expect(notices()).toEqual([[THERE, "docs/a.md"]]);
  });

  it("is the newer link's when two come in a row", async () => {
    await mount();
    const read = hold("git_status");
    await pressed(link({ branch: "feat/old" }));
    // Still looking for its clone, so nothing has moved for the first one yet.
    const found = hold("repo_origin_path");
    await pressed(link({ branch: "feat/new" }));
    await read();
    expect(question(), "the older link's").toBeNull();
    await found();
    expect(question()).toHaveAccessibleName("Switch to feat/new?");
    expect(said(info)).toEqual([]);
  });
});

describe("while a newer request is still being taken", () => {
  /** An older link whose status is read, and then a newer one on its way in. */
  async function reading() {
    await mount();
    const read = hold("git_status");
    await pressed();
    expect(ran("git_status")).toHaveLength(1);
    const taken = hold("take_launch_request");
    return { read, taken };
  }

  it("isn't asked, and the newer link's is, with no refusal", async () => {
    const { read, taken } = await reading();
    await pressed(link({ branch: "feat/b" }));
    await read();
    expect(question()).toBeNull();
    await taken();
    await waitFor(() => expect(question()).toHaveFocus());
    expect(question()).toHaveAccessibleName("Switch to feat/b?");
    expect(useLinkQuestion.getState().asked).toBe(1);
    expect(said(info)).toEqual([]);
  });

  it("is asked once that take brought nothing", async () => {
    const { read, taken } = await reading();
    act(() => h.emit?.());
    await read();
    expect(question()).toBeNull();
    await taken();
    await waitFor(() => expect(question()).toHaveFocus());
    expect(question()).toHaveAccessibleName(TITLE);
  });

  it("is asked once that one was refused, which is said", async () => {
    const { read, taken } = await reading();
    await pressed({ kind: "linkRefused", reason: "unsupported" });
    await read();
    await taken();
    await waitFor(() => expect(question()).toHaveFocus());
    expect(question()).toHaveAccessibleName(TITLE);
    expect(said(info)).toHaveLength(1);
  });

  it("isn't asked over a dialog that opened meanwhile", async () => {
    const { read, taken } = await reading();
    act(() => h.emit?.());
    await read();
    openDialog();
    await taken();
    expect(question()).toBeNull();
    expect(said(info)).toEqual([DIALOG_REFUSAL]);
  });
});

describe("keys meant for the browser", () => {
  it("press nothing as the question opens", async () => {
    await asked();
    await userEvent.keyboard("{Enter} ");
    for (const key of ["Enter", " ", "Escape"])
      fireEvent.keyDown(focused(), { key, repeat: true });
    await flush();
    expectOpen(question);
    expect(wrote()).toEqual([]);
    expect(ran("git_branches")).toEqual([]);
  });

  it("reach the three buttons by Tab, where a held Enter presses nothing", async () => {
    await asked();
    const reached = [];
    for (let i = 0; i < 3; i++) {
      await userEvent.tab();
      reached.push(focused().textContent);
    }
    expect(reached.toSorted()).toEqual(["Close", "Stay on main", "Switch"]);
    for (const name of ["Stay on main", "Switch"])
      expect(
        fireEvent.keyDown(button(name), { key: "Enter", repeat: true }),
        `${name} lets a held Enter through`,
      ).toBe(false);
  });

  it.each<[string, () => Promise<unknown>, number?]>([
    ["Escape", () => userEvent.keyboard("{Escape}")],
    ["Close", () => userEvent.click(button("Close"))],
    ["Stay", () => userEvent.click(button("Stay on main"))],
    [
      "a press outside",
      () =>
        userEvent.click(
          document.querySelector('[data-slot="dialog-overlay"]') as Element,
        ),
      EARLY,
    ],
  ])("stay on the branch with %s", async (_n, close, after = 0) => {
    kinds.set("docs/a.md", "file");
    await asked({ filepath: "docs/a.md" });
    vi.advanceTimersByTime(after);
    expect(ran("link_file")).toEqual([]);
    await close();
    await waitFor(() => expect(question()).toBeNull());
    await flush();
    expect(wrote()).toEqual([]);
    expect(ran("link_file")).toHaveLength(1);
    expect(notices()).toEqual([[THERE, "docs/a.md"]]);
  });
});

describe("a press that comes too soon", () => {
  const later = (ms: number) => vi.advanceTimersByTime(ms);
  const pressEnter = async (name: string) => {
    button(name).focus();
    await userEvent.keyboard("{Enter}");
    await flush();
  };
  const ways: [string, (name: string) => Promise<void>][] = [
    ["a click", pressNow],
    ["Enter", pressEnter],
  ];

  it.each(ways)("isn't taken by Switch: %s", async (_n, pressIt) => {
    await asked();
    await pressIt("Switch");
    later(EARLY - 1);
    await pressIt("Switch");
    expect(ran("git_branches")).toEqual([]);
    expectOpen(question);
    // Nothing shows for it either.
    expectFree("Switch");
    expect(statusLine()).toHaveTextContent(/^$/);
    later(1);
    await pressIt("Switch");
    expect(head.name).toBe("feat/a");
  });

  it.each(
    ways.flatMap(([way, pressIt]) => [
      { way, pressIt, name: "Bring changes", cmd: "git_checkout_branch" },
      { way, pressIt, name: "Stash and switch", cmd: "git_switch_autostash" },
    ]),
  )("isn't taken by $name: $way", async ({ pressIt, name, cmd }) => {
    await askedAboutChanges();
    later(EARLY - 1);
    await pressIt(name);
    expect(wrote()).toEqual([]);
    expectOpen(changes);
    later(1);
    await pressIt(name);
    expect(ran(cmd)).toHaveLength(1);
  });

  it("reaches nothing as a double click on Switch", async () => {
    entries = [{ path: "new.txt" }];
    await asked();
    await press("Switch");
    await waitFor(() => expectOpen(changes));
    later(200);
    await pressNow("Bring changes");
    expect(wrote()).toEqual([]);
    expectOpen(changes);
  });

  it("doesn't hold back Cancel", async () => {
    await askedAboutChanges();
    await pressNow("Cancel");
    await gone(changes);
  });

  it("is timed from the window's first focus, and only from that one", async () => {
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await asked();
    later(10 * EARLY);
    await pressNow("Switch");
    expect(ran("git_branches"), "without focus").toEqual([]);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    fireEvent.focus(window);
    later(EARLY - 1);
    await pressNow("Switch");
    expect(ran("git_branches"), "just focused").toEqual([]);
    fireEvent.blur(window);
    fireEvent.focus(window);
    later(1);
    await pressNow("Switch");
    expect(head.name).toBe("feat/a");
  });

  it("holds nothing for good when the window's focus was never told", async () => {
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await asked();
    vi.mocked(document.hasFocus).mockReturnValue(true);
    await pressNow("Switch");
    expect(ran("git_branches")).toEqual([]);
    await press("Switch");
    expect(head.name).toBe("feat/a");
  });

  it("closes nothing outside the question", async () => {
    await asked();
    const overlay = document.querySelector('[data-slot="dialog-overlay"]');
    await userEvent.click(overlay as Element);
    later(EARLY - 1);
    await userEvent.click(overlay as Element);
    // A closing dialog is still drawn for a moment, without this mark.
    expect(question()).toHaveAttribute("data-open");
    later(1);
    // Where the browser puts a press while a view transition runs, however late.
    await userEvent.click(document.documentElement);
    expect(question()).toHaveAttribute("data-open");
    await userEvent.click(overlay as Element);
    await waitFor(() => expect(question()).toBeNull());
  });
});

describe("Switch", () => {
  const isOver = async () => {
    await gone(question);
    expect(useLinkQuestion.getState().question).toBeNull();
  };

  it("checks out a branch that is here", async () => {
    await asked();
    await press("Switch");
    await isOver();
    expect(wrote()).toEqual([
      [
        "git_checkout_branch",
        { repoPath: WIDGETS, name: "feat/a", noGuess: true },
      ],
    ]);
    expect(spoken()).toEqual(["Opened widgets.", "Switched to feat/a."]);
    expect(said(info)).toEqual([]);
  });

  it("says that an open session has the branch, and checks nothing out", async () => {
    await asked();
    // Marked since the question came up: the press reads the list again.
    marks["feat/a"] = "s1";
    listSessions([summary("s1", { title: "Fix the login" })]);
    await press("Switch");
    await waitFor(() =>
      expect(statusLine()).toHaveTextContent(
        openSentence("feat/a", "Fix the login"),
      ),
    );
    expectOpen(question);
    expect(wrote()).toEqual([]);
    // Kept since: the next press starts over.
    listSessions([summary("s1", { kept: true })]);
    await press("Switch");
    await isOver();
    expect(ran("git_checkout_branch")).toHaveLength(1);
  });

  it("checks out a branch whose mark the list doesn't hold", async () => {
    marks["feat/a"] = "gone";
    listSessions([summary("s1")]);
    await asked();
    await press("Switch");
    await isOver();
    expect(ran("git_checkout_branch")).toHaveLength(1);
  });

  it("only closes when the branch was checked out meanwhile", async () => {
    await asked();
    head.name = "feat/a";
    await press("Switch");
    await isOver();
    expect(wrote()).toEqual([]);
  });

  it("opens the checkout that holds the branch, and looks for the file there", async () => {
    worktrees = [tree(WIDGETS, "main", true), tree(LINKED, "feat/a")];
    kinds.set("docs/a.md", "file");
    await asked({ filepath: "docs/a.md" });
    await press("Switch");
    await isOver();
    expect(st().repoPath).toBe(LINKED);
    expect(wrote()).toEqual([]);
    expect(said(success)).toEqual(["Opened worktree widgets-linked"]);
    expect(ran("link_file")).toEqual([
      ["link_file", { repoPath: LINKED, filepath: "docs/a.md", reveal: false }],
    ]);
    expect(notices(), "no word of a cancelled question").toEqual([
      [THERE, "docs/a.md"],
    ]);
  });

  it.each([
    ["another checkout on Linux", {}, TWIN, []],
    ["another checkout on macOS", { isMac: true }, TWIN, []],
    [
      "this one on Windows",
      { isWindows: true },
      WIDGETS,
      ["git_checkout_branch"],
    ],
  ])(
    "a folder that holds the branch and differs in letter case alone is %s",
    async (_n, host, repoPath, writes) => {
      Object.assign(h, { isWindows: false }, host);
      worktrees = [tree(WIDGETS, "main", true), tree(TWIN, "feat/a")];
      await asked();
      await press("Switch");
      await isOver();
      expect(st().repoPath).toBe(repoPath);
      expect(wrote().map(([cmd]) => cmd)).toEqual(writes);
    },
  );

  describe("the switch to the checkout that holds the branch, before it applies", () => {
    async function switching() {
      worktrees = [tree(WIDGETS, "main", true), tree(LINKED, "feat/a")];
      kinds.set("docs/a.md", "file");
      await asked({ filepath: "docs/a.md" });
      const updates: (() => void)[] = [];
      Object.defineProperty(document, "startViewTransition", {
        configurable: true,
        value: (update: () => void) => {
          updates.push(update);
          return {
            ready: Promise.resolve(),
            finished: Promise.resolve(),
            skipTransition: () => undefined,
          };
        },
      });
      await press("Switch");
      await isOver();
      expect(updates).toHaveLength(1);
      expect(st().repoPath).toBe(WIDGETS);
      return async () => {
        act(() => updates[0]());
        await flush();
      };
    }

    it.each<[string, () => void, string[]]>([
      ["a dialog opened", () => openDialog(), [DIALOG_REFUSAL]],
      ["the user went elsewhere", () => st().setRepoTab("history"), []],
      ["another repository was opened", () => void claimRepoOpen(), []],
    ])("ends when %s", async (_n, meanwhile, says) => {
      const apply = await switching();
      act(meanwhile);
      await apply();
      expect(st().repoPath).toBe(WIDGETS);
      expect(said(success)).toEqual([]);
      expect(ran("link_file")).toEqual([]);
      expect(said(info)).toEqual(says);
    });

    it("goes on when nothing came", async () => {
      const apply = await switching();
      await apply();
      expect(st().repoPath).toBe(LINKED);
      expect(said(success)).toEqual(["Opened worktree widgets-linked"]);
      expect(notices()).toEqual([[THERE, "docs/a.md"]]);
    });
  });

  it("stays when that checkout is being removed", async () => {
    worktrees = [tree(WIDGETS, "main", true), tree(LINKED, "feat/a")];
    await asked();
    act(() =>
      useWorktreeRemovalStore.setState({
        byRepo: { [WIDGETS]: { [LINKED]: {} } },
      } as never),
    );
    await press("Switch");
    expect(said(info)).toEqual(["This worktree is being removed."]);
    expectOpen(question);
    expectFree("Switch");
    expect(st().repoPath).toBe(WIDGETS);
  });

  it.each([
    ["origin", row(WIDGETS), WIDGETS],
    [
      "upstream",
      row(FORK, { owner: "me", isFork: true, forkParent: "acme/widgets" }),
      FORK,
    ],
  ])(
    "fetches a branch that is only on %s, then takes it from there",
    async (side, recent, repoPath) => {
      settings.recentRepos = [recent];
      local = ["main"];
      // The other remote's branch of that name is another repository's.
      known = [side === "origin" ? "upstream/feat/a" : "origin/feat/a"];
      onRemote = [`${side}/feat/a`];
      await asked();
      await press("Switch");
      await isOver();
      expect(wrote()).toEqual([
        ["git_fetch_remote", { repoPath, remote: side }],
        [
          "git_checkout_remote_branch",
          { repoPath, remote: side, name: "feat/a" },
        ],
      ]);
    },
  );

  it("doesn't fetch a branch it already has from the remote", async () => {
    local = ["main"];
    known = ["origin/feat/a"];
    await asked();
    await press("Switch");
    await isOver();
    expect(wrote().map(([cmd]) => cmd)).toEqual(["git_checkout_remote_branch"]);
  });

  it("says how far it got, keeping focus on the held button", async () => {
    local = ["main"];
    onRemote = ["origin/feat/a"];
    await asked();
    const fetched = hold("git_fetch_remote");
    const switched = hold("git_checkout_remote_branch");
    await press("Switch");
    expect(statusLine()).toHaveTextContent("Fetching acme/widgets…");
    expect(button("Switch")).toHaveFocus();
    expect(button("Switch")).toHaveAttribute("aria-disabled", "true");
    expect(button("Switch")).toHaveAccessibleDescription(
      "Fetching acme/widgets…",
    );
    await userEvent.keyboard("{Enter}");
    await fetched();
    expect(statusLine()).toHaveTextContent("Switching…");
    await switched();
    await isOver();
    expect(wrote()).toHaveLength(2);
  });

  it("says that the branch is nowhere, and fetches again at the next press", async () => {
    local = ["main"];
    await asked();
    await press("Switch");
    expect(statusLine()).toHaveTextContent(
      "GitDesktop fetched acme/widgets, but this branch didn't come with it.",
    );
    expect(
      client.getQueryState(branchesOptions(WIDGETS).queryKey)?.isInvalidated,
      "what was read before the fetch is read again",
    ).toBe(true);
    onRemote = ["origin/feat/a"];
    await press("Switch");
    await isOver();
    expect(wrote().map(([cmd]) => cmd)).toEqual([
      "git_fetch_remote",
      "git_fetch_remote",
      "git_checkout_remote_branch",
    ]);
  });

  it("says why the fetch failed, and works at the next press", async () => {
    local = ["main"];
    onRemote = ["origin/feat/a"];
    failures.set("git_fetch_remote", refusal("fatal: no route"));
    await asked();
    await press("Switch");
    expect(statusLine()).toHaveTextContent(
      /^Couldn't fetch acme\/widgets\. .*no route/,
    );
    expect(statusLine().querySelector("svg")).not.toBeNull();
    failures.clear();
    await press("Switch");
    await isOver();
    expect(said(error)).toEqual([]);
  });

  it.each([
    ["git_checkout_branch"],
    ["git_branches"],
    ["git_worktree_list_user"],
    ["git_status"],
  ])("stays with the reason when %s fails", async (cmd) => {
    await asked();
    failures.set(cmd, refusal("fatal: broken"));
    await press("Switch");
    expect(statusLine()).toHaveTextContent(/broken/);
    expectFree("Switch");
    expect(head.name).toBe("main");
    failures.clear();
    await press("Switch");
    await isOver();
    expect(said(error)).toEqual([]);
  });

  it("clears missing worktrees at the press, ahead of the checkout", async () => {
    await asked();
    const cleaning = () =>
      ran("git_worktree_list_user").filter(([, args]) => !("prune" in args));
    expect(cleaning()).toEqual([]);
    const land = hold("git_worktree_list_user");
    await press("Switch");
    expect(cleaning()).toEqual([
      ["git_worktree_list_user", { repoPath: WIDGETS }],
    ]);
    expect(ran("git_checkout_branch")).toEqual([]);
    await land();
    await isOver();
    expect(cleaning()).toHaveLength(1);
    expect(ran("git_checkout_branch")).toHaveLength(1);
  });

  describe("over a cleanup from before the press", () => {
    const cleaning = () =>
      ran("git_worktree_list_user").filter(([, args]) => !("prune" in args));
    /** Pressed while that cleanup runs; the result ends it. */
    async function pressedOver() {
      await asked();
      let land: (rows: []) => void = () => undefined;
      const before = new Promise<[]>((resolve) => {
        land = resolve;
      });
      void client.prefetchQuery({
        ...cleanedUserWorktreesOptions(WIDGETS),
        queryFn: () => before,
      });
      await press("Switch");
      expect(cleaning()).toEqual([]);
      expect(ran("git_checkout_branch")).toEqual([]);
      return () => act(async () => land([]));
    }

    it("waits for it, then sends its own", async () => {
      const land = await pressedOver();
      await land();
      await isOver();
      expect(cleaning()).toHaveLength(1);
      expect(ran("git_checkout_branch")).toHaveLength(1);
    });

    it.each<[string, () => Promise<unknown>]>([
      ["Stay", () => press("Stay on main")],
      [
        "a repository switch",
        async () => act(() => st().openRepo({ root: ALPHA, name: "alpha" })),
      ],
    ])("sends none after %s", async (_name, leave) => {
      const land = await pressedOver();
      await leave();
      await isOver();
      await land();
      await flush();
      expect(cleaning()).toEqual([]);
      expect(wrote()).toEqual([]);
    });
  });

  it("is held while a commit is being amended", async () => {
    await asked();
    act(() => useUiStore.setState({ amendingHash: OID }));
    expect(button("Switch")).toHaveAccessibleDescription(
      "Finish or stop amending to switch branches",
    );
    await press("Switch");
    expect(ran("git_branches")).toEqual([]);
    act(() => useUiStore.setState({ amendingHash: null }));
    expectFree("Switch");
  });

  it.each<[string, string[], string | null]>([
    ["at the press", ["main", "feat/a"], null],
    ["before the fetch", ["main"], "git_remote_branches"],
    ["before the checkout", ["main", "feat/a"], "git_branches"],
  ])(
    "writes nothing once a worktree is being promoted: %s",
    async (_n, branches, during) => {
      local = branches;
      await asked();
      const read = during === null ? null : hold(during);
      h.promoting = during === null;
      await press("Switch");
      h.promoting = true;
      await read?.();
      expect(wrote()).toEqual([]);
      expect(said(info)).toEqual([
        "A worktree is being promoted to your main workspace. Try again once it finishes.",
      ]);
      expectFree("Switch");
    },
  );
});

describe("a local branch that is gone by the time of the switch", () => {
  const GONE =
    '"feat/a" is no longer a local branch, so nothing was checked out. Try again to look for it on the remote.';
  const refused = {
    kind: "invalidArgument",
    message: `invalid argument: ${GONE}`,
  };

  it("stays in the question, whose next press looks on the remote", async () => {
    onRemote = ["origin/feat/a"];
    await asked();
    failures.set("git_checkout_branch", refused);
    await press("Switch");
    expect(statusLine()).toHaveTextContent(GONE);
    expectOpen(question);
    expect(said(error)).toEqual([]);
    local = ["main"];
    calls = [];
    await press("Switch");
    await gone(question);
    expect(
      calls
        .filter(([cmd, args]) => WRITES.includes(cmd) || "fresh" in args)
        .map(([cmd]) => cmd),
    ).toEqual([
      "repo_origin_path",
      "git_fetch_remote",
      "repo_origin_path",
      "git_checkout_remote_branch",
    ]);
    expect(ran("git_checkout_remote_branch")[0][1]).toEqual({
      repoPath: WIDGETS,
      remote: "origin",
      name: "feat/a",
    });
  });

  it.each([
    ["Bring changes", "git_checkout_branch", {}],
    [
      "Stash and switch",
      "git_switch_autostash",
      { remote: null, reapply: false },
    ],
  ])(
    "ends the question from the changes dialog: %s",
    async (name, cmd, more) => {
      await askedAboutChanges();
      failures.set(cmd, refused);
      await press(name);
      await gone(changes);
      expect(wrote()).toEqual([
        [cmd, { repoPath: WIDGETS, name: "feat/a", noGuess: true, ...more }],
      ]);
      expect(said(error)).toEqual([GONE]);
      expect(useLinkQuestion.getState().question).toBeNull();
    },
  );
});

describe("the remote is asked about once more", () => {
  const SIDES: [RemoteLens, string][] = [
    ["origin", WIDGETS],
    ["upstream", FORK],
  ];
  const text = (side: RemoteLens) =>
    `Couldn't confirm that the ${side} remote is still acme/widgets, so nothing was checked out. Check the remote's address, then try again.`;
  const elsewhere = origin("evil/widgets");
  const NOT_IT: [string, RepoOrigin | null][] = [
    ["another repository", elsewhere],
    ["unreadable", null],
  ];
  /** The reads that go past the backend's cache. */
  const fresh = () =>
    ran("repo_origin_path")
      .map(([, args]) => args)
      .filter((args) => "fresh" in args);
  const inFork = () => {
    settings.recentRepos = [
      row(FORK, { owner: "me", isFork: true, forkParent: "acme/widgets" }),
    ];
    client.setQueryData(settingsKeys.settings, structuredClone(settings));
  };
  /** Up to the question, for a branch only the remote has. */
  async function askedFor(side: RemoteLens, isKnown: boolean) {
    if (side === "upstream") inFork();
    local = ["main"];
    if (isKnown) known.push(`${side}/feat/a`);
    else onRemote = [`${side}/feat/a`];
    await asked();
    expect(useLinkQuestion.getState().question?.side).toBe(side);
    expect(fresh()).toEqual([]);
  }
  /** The same, up to the app's question about changes. */
  async function askedAboutChangesFor(side: RemoteLens) {
    entries = [{ path: "new.txt" }];
    await askedFor(side, true);
    await press("Switch");
    await waitFor(() => expect(changes()).toContainElement(focused()));
    expect(fresh()).toEqual([]);
  }

  describe.each(SIDES)("%s", (side, repoPath) => {
    const read = { repoPath, remote: side, fresh: true };

    it("before the fetch and before the checkout", async () => {
      await askedFor(side, false);
      await press("Switch");
      await gone(question);
      expect(
        calls
          .filter(([cmd, args]) => WRITES.includes(cmd) || "fresh" in args)
          .map(([cmd]) => cmd),
      ).toEqual([
        "repo_origin_path",
        "git_fetch_remote",
        "repo_origin_path",
        "git_checkout_remote_branch",
      ]);
      expect(fresh()).toEqual([read, read]);
    });

    it.each(NOT_IT)("fetches nothing when it is %s", async (_n, now) => {
      await askedFor(side, false);
      repointed.set(side, now);
      await press("Switch");
      expect(wrote()).toEqual([]);
      expect(statusLine()).toHaveTextContent(text(side));
      expectOpen(question);
      // The next press starts over.
      repointed.clear();
      await press("Switch");
      await gone(question);
      expect(head.name).toBe("feat/a");
    });

    it.each(NOT_IT)(
      "checks nothing out when it is %s after the fetch",
      async (_n, now) => {
        await askedFor(side, false);
        const fetched = hold("git_fetch_remote");
        await press("Switch");
        repointed.set(side, now);
        await fetched();
        expect(wrote().map(([cmd]) => cmd)).toEqual(["git_fetch_remote"]);
        expect(statusLine()).toHaveTextContent(text(side));
        expectOpen(question);
      },
    );

    it.each(NOT_IT)(
      "checks out no branch it knows when it is %s",
      async (_n, now) => {
        await askedFor(side, true);
        repointed.set(side, now);
        await press("Switch");
        expect(wrote()).toEqual([]);
        expect(statusLine()).toHaveTextContent(text(side));
      },
    );

    describe.each([
      ["Bring changes", "git_checkout_remote_branch"],
      ["Stash and switch", "git_switch_autostash"],
    ])("%s", (name, cmd) => {
      it("goes on when it is the same", async () => {
        await askedAboutChangesFor(side);
        await press(name);
        await gone(changes);
        expect(fresh()).toEqual([read]);
        expect(wrote()).toEqual([
          [
            cmd,
            expect.objectContaining({ repoPath, remote: side, name: "feat/a" }),
          ],
        ]);
      });

      it.each(NOT_IT)("does nothing when it is %s", async (_n, now) => {
        await askedAboutChangesFor(side);
        repointed.set(side, now);
        await press(name);
        await gone(changes);
        expect(wrote()).toEqual([]);
        expect(said(error)).toEqual([text(side)]);
        expect(useLinkQuestion.getState().question).toBeNull();
      });
    });
  });

  it("refuses another host in a repository that was here, whatever its path", async () => {
    await askedFor("origin", true);
    repointed.set("origin", {
      ...origin("acme/widgets"),
      host: "github-work",
      authority: "github-work",
    });
    await press("Switch");
    expect(wrote()).toEqual([]);
    expect(statusLine()).toHaveTextContent(text("origin"));
  });

  it("not for a branch that is here, whatever its remote is now", async () => {
    repointed.set("upstream", null);
    await asked();
    repointed.set("origin", null);
    await press("Switch");
    await gone(question);
    expect(fresh()).toEqual([]);
    expect(wrote().map(([cmd]) => cmd)).toEqual(["git_checkout_branch"]);
  });

  it.each([
    ["Bring changes", "git_checkout_branch"],
    ["Stash and switch", "git_switch_autostash"],
  ])("nor by %s for one", async (name, cmd) => {
    await askedAboutChanges();
    repointed.set("origin", null);
    await press(name);
    await gone(changes);
    expect(fresh()).toEqual([]);
    expect(wrote().map(([c]) => c)).toEqual([cmd]);
  });

  describe("writes nothing", () => {
    const LEFT: [string, () => void | Promise<void>, string[]][] = [
      ["was closed", () => pressNow("Stay on main"), []],
      ["lost its repository", () => show(ALPHA), [NOTHING_IN_WIDGETS]],
    ];
    it.each(
      LEFT.flatMap(([what, leave, says]) =>
        [false, true].map(
          (isKnown) =>
            [
              isKnown ? "checkout" : "fetch",
              what,
              isKnown,
              leave,
              says,
            ] as const,
        ),
      ),
    )(
      "when the question ahead of the %s %s during the read",
      async (_n, _what, isKnown, leave, says) => {
        await askedFor("origin", isKnown);
        const read = hold("repo_origin_path");
        await press("Switch");
        expect(fresh()).toHaveLength(1);
        await leave();
        await read();
        await gone(question);
        expect(wrote()).toEqual([]);
        expect(said(info)).toEqual(says);
        expect(said(error)).toEqual([]);
      },
    );

    it.each([
      ["Bring changes", null],
      ["Bring changes", elsewhere],
      ["Stash and switch", null],
      ["Stash and switch", elsewhere],
    ])("when %s lost its repository during the read", async (name, now) => {
      await askedAboutChangesFor("origin");
      const read = hold("repo_origin_path");
      if (now !== null) repointed.set("origin", now);
      await press(name);
      show(ALPHA);
      await read();
      expect(wrote()).toEqual([]);
      expect(said(info)).toEqual([NOTHING_IN_WIDGETS]);
      expect(said(error)).toEqual([]);
    });

    it("when a commit is being amended by then", async () => {
      await askedFor("origin", true);
      const read = hold("repo_origin_path");
      await press("Switch");
      act(() => useUiStore.setState({ amendingHash: OID }));
      await read();
      expect(wrote()).toEqual([]);
      expect(said(info)).toHaveLength(1);
      expectOpen(question);
    });

    it.each(["Bring changes", "Stash and switch"])(
      "when a worktree is being promoted by then, and asks again: %s",
      async (name) => {
        await askedAboutChangesFor("origin");
        const read = hold("repo_origin_path");
        await press(name);
        h.promoting = true;
        await read();
        expect(wrote()).toEqual([]);
        expect(said(info)).toHaveLength(1);
        await waitFor(() => expect(changes()).not.toBeNull());
        h.promoting = false;
        await waitFor(() => expect(changes()).toContainElement(focused()));
        await press(name);
        await gone(changes);
        expect(wrote()).toHaveLength(1);
      },
    );
  });
});

describe("closed before it is done", () => {
  it.each([
    ["the branch lists", ["main", "feat/a"], "git_branches"],
    ["the remote's branches", ["main"], "git_remote_branches"],
  ])("writes nothing once %s were read", async (_n, branches, cmd) => {
    local = branches;
    await asked();
    const read = hold(cmd);
    await press("Switch");
    await press("Stay on main");
    await read();
    expect(wrote()).toEqual([]);
    expect(said(info)).toEqual([]);
    expect(said(error)).toEqual([]);
  });

  it("checks nothing out after a fetch that was running, and says nothing", async () => {
    local = ["main"];
    onRemote = ["origin/feat/a"];
    await asked();
    const fetched = hold("git_fetch_remote");
    await press("Switch");
    await press("Stay on main");
    await fetched();
    await flush();
    expect(wrote().map(([cmd]) => cmd)).toEqual(["git_fetch_remote"]);
    expect(said(info)).toEqual([]);
    expect(said(error)).toEqual([]);
    expect(spoken()).toEqual(["Opened widgets."]);
  });

  it.each<[string, unknown, string[], number]>([
    ["landed", null, ["Switched to feat/a."], 0],
    ["failed", refusal("fatal: broken"), [], 1],
  ])(
    "shows what a checkout that was running came to, then looks for the file: it %s",
    async (_n, failure, shows, errors) => {
      kinds.set("docs/a.md", "file");
      await asked({ filepath: "docs/a.md" });
      const switched = hold("git_checkout_branch");
      await press("Switch");
      if (failure !== null) failures.set("git_checkout_branch", failure);
      await pressClose();
      await gone(question);
      expect(ran("link_file")).toEqual([]);
      await switched();
      expect(ran("link_file")).toHaveLength(1);
      expect(said(success)).toEqual(shows);
      expect(spoken(), "a toast speaks for itself").toEqual([
        "Opened widgets.",
      ]);
      expect(said(error)).toHaveLength(errors);
    },
  );

  it("promises to stay only until the checkout runs", async () => {
    local = ["main"];
    onRemote = ["origin/feat/a"];
    await asked();
    const fetched = hold("git_fetch_remote");
    const switched = hold("git_checkout_remote_branch");
    await press("Switch");
    const stay = button("Stay on main");
    expect(statusLine()).toHaveTextContent("Fetching");
    await fetched();
    expect(statusLine()).toHaveTextContent("Switching…");
    expect(closeButton()).toBe(stay);
    expect(screen.queryByRole("button", { name: /Stay/ })).toBeNull();
    // Out of sight, the longer label keeps the width.
    expect(within(stay).getByText("Stay on main")).toHaveClass("invisible");
    failures.set("git_checkout_remote_branch", refusal("fatal: broken"));
    await switched();
    expect(button("Stay on main")).toBe(stay);
  });
});

describe("uncommitted changes", () => {
  it("bring the app's own question, with nothing written yet", async () => {
    await askedAboutChanges({ filepath: "docs/a.md" });
    await gone(question);
    expect(changes()).toHaveTextContent(
      "Bring your uncommitted changes along to feat/a, or stash them so main stays as you left it.",
    );
    expect(wrote()).toEqual([]);
    expect(ran("link_file")).toEqual([]);
  });

  it("name a detached HEAD as the branch menu does", async () => {
    head = { name: null, detached: true, oid: OID };
    await askedAboutChanges();
    expect(changes()).toHaveTextContent("so detached @ abcdef0 stays");
  });

  describe("while their question fades out", () => {
    const CHOICES: [string, string][] = [
      ["Bring changes", "git_checkout_branch"],
      ["Stash and switch", "git_switch_autostash"],
    ];

    it.each(CHOICES)("%s runs once", async (name, cmd) => {
      await askedAboutChanges();
      holdFade();
      const switched = hold(cmd);
      await press(name);
      for (const [again] of CHOICES) await press(again);
      await switched();
      expect(wrote().map(([c]) => c)).toEqual([cmd]);
      expect(said(error)).toEqual([]);
    });

    it.each(CHOICES)(
      "Cancel after %s changes nothing, the file included",
      async (name, cmd) => {
        kinds.set("docs/a.md", "file");
        await askedAboutChanges({ filepath: "docs/a.md" });
        holdFade();
        const switched = hold(cmd);
        await press(name);
        await press("Cancel");
        expect(ran("link_file")).toEqual([]);
        await switched();
        expect(ran("link_file")).toHaveLength(1);
        expect(notices()).toEqual([[THERE, "docs/a.md"]]);
      },
    );
  });

  it("are read again after a fetch", async () => {
    local = ["main"];
    onRemote = ["origin/feat/a"];
    await asked();
    const fetched = hold("git_fetch_remote");
    await press("Switch");
    entries = [{ path: "new.txt" }];
    await fetched();
    await screen.findByRole("dialog", { name: CHANGES });
    expect(wrote().map(([cmd]) => cmd)).toEqual(["git_fetch_remote"]);
  });

  it("come along with Bring changes, with no dialog on screen meanwhile", async () => {
    await askedAboutChanges();
    const switched = hold("git_checkout_branch");
    await press("Bring changes");
    await gone(changes);
    expect(question()).toBeNull();
    await switched();
    expect(head.name).toBe("feat/a");
    expect(spoken()).toEqual(["Opened widgets.", "Switched to feat/a."]);
    expect(useLinkQuestion.getState().question).toBeNull();
  });

  it("are asked about again when git won't bring them, then stashed and put back", async () => {
    outcome = { kind: "reapplied" };
    kinds.set("docs/a.md", "file");
    await askedAboutChanges({ filepath: "docs/a.md" });
    failures.set("git_checkout_branch", refusal(OVERWRITES));
    await press("Bring changes");
    expect(changes()).toHaveTextContent(
      "Bringing changes didn't work — git would overwrite them. Stash and switch instead.",
    );
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(ran("link_file")).toEqual([]);
    await press("Stash and switch");
    expect(ran("git_switch_autostash")).toEqual([
      [
        "git_switch_autostash",
        {
          repoPath: WIDGETS,
          name: "feat/a",
          remote: null,
          reapply: true,
          noGuess: true,
        },
      ],
    ]);
    expect(said(success)).toEqual([
      "Stashed, switched to feat/a, and reapplied your changes.",
    ]);
    // Ticked for this switch alone.
    expect(saveSettingsPatch).not.toHaveBeenCalled();
    expect(ran("link_file")).toHaveLength(1);
  });

  it("keep a box the user unticked when git won't bring them", async () => {
    settings.reapplyStashOnSwitch = true;
    client.setQueryData(settingsKeys.settings, structuredClone(settings));
    await askedAboutChanges();
    expect(screen.getByRole("checkbox")).toBeChecked();
    await userEvent.click(screen.getByRole("checkbox"));
    failures.set("git_checkout_branch", refusal(OVERWRITES));
    await press("Bring changes");
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });

  it("are stashed, saving a changed preference and nothing else", async () => {
    local = ["main"];
    known = ["origin/feat/a"];
    await askedAboutChanges();
    await userEvent.click(screen.getByRole("checkbox"));
    await press("Stash and switch");
    expect(ran("git_switch_autostash")[0][1]).toEqual({
      repoPath: WIDGETS,
      name: "feat/a",
      remote: "origin",
      reapply: true,
    });
    expect(vi.mocked(saveSettingsPatch).mock.calls).toEqual([
      [{ reapplyStashOnSwitch: true }],
    ]);
    expect(said(success)).toEqual([
      'Stashed changes and switched to feat/a — "Pop latest stash" restores them',
    ]);
  });

  it("stay put on Cancel, which looks for the file", async () => {
    await askedAboutChanges({ filepath: "docs/a.md" });
    await press("Cancel");
    await gone(changes);
    expect(wrote()).toEqual([]);
    expect(notices()).toEqual([[MISSING, "docs/a.md"]]);
  });

  it("keep their question when a worktree is being promoted", async () => {
    await askedAboutChanges();
    h.promoting = true;
    await press("Bring changes");
    await press("Stash and switch");
    expectOpen(changes);
    expect(wrote()).toEqual([]);
    expect(said(info)).toHaveLength(2);
  });

  it("keep their question once a commit is being amended", async () => {
    await askedAboutChanges();
    act(() => useUiStore.setState({ amendingHash: OID }));
    await press("Bring changes");
    expect(wrote()).toEqual([]);
    await press("Stash and switch");
    expect(wrote()).toEqual([]);
    expectOpen(changes);
    expect(said(info)).toEqual([
      "Finish or stop amending to switch branches",
      "Finish or stop amending to switch branches",
    ]);
  });

  it("aren't asked about over a dialog that opened in between", async () => {
    entries = [{ path: "new.txt" }];
    await asked();
    const read = hold("git_branches");
    await press("Switch");
    act(() => openDialog());
    await read();
    await waitFor(() => expect(useLinkQuestion.getState().question).toBeNull());
    expect(changes()).toBeNull();
    expect(said(info)).toEqual([DIALOG_REFUSAL]);
  });
});

describe("a checkout that landed although git reported an error", () => {
  const HOOK = "Switched to branch 'feat/a'\nlint-staged: not found";
  const SAYS = "Switched to feat/a, but git reported an error.";
  const FILE = { filepath: "docs/a.md" };
  const DIALOGS = [
    { name: "Switch", open: () => asked(FILE) },
    { name: "Bring changes", open: () => askedAboutChanges(FILE) },
  ];
  /** `name` was pressed and its checkout runs; the returned call lets it fail. */
  async function switching({ name, open }: (typeof DIALOGS)[number]) {
    landsAnyway = true;
    kinds.set("docs/a.md", "file");
    await open();
    const cmd = local.includes("feat/a")
      ? "git_checkout_branch"
      : "git_checkout_remote_branch";
    failures.set(cmd, refusal(HOOK));
    const switched = hold(cmd);
    await press(name);
    expect(ran(cmd)).toHaveLength(1);
    return switched;
  }
  /** The one error, with all that git said behind its button. */
  function expectSaid(title: string) {
    expect(error.mock.calls).toEqual([
      [
        title,
        expect.objectContaining({
          action: { label: "Details", onClick: expect.any(Function) },
        }),
      ],
    ]);
    expect(said(success)).toEqual([]);
    expect(spoken()).not.toContain("Switched to feat/a.");
  }

  it.each(
    DIALOGS.flatMap((dialog) => [
      { ...dialog, from: "here" },
      { ...dialog, from: "the remote" },
    ]),
  )(
    "ends as after a switch: $name, from $from",
    async ({ from, ...dialog }) => {
      if (from !== "here") {
        local = ["main"];
        known = ["origin/feat/a"];
      }
      const switched = await switching(dialog);
      await switched();
      await gone(question);
      await gone(changes);
      expect(useLinkQuestion.getState().question).toBeNull();
      expectSaid(SAYS);
      expect(notices()).toEqual([[THERE, "docs/a.md"]]);
    },
  );

  it("holds the next link until it is known, behind a question closed meanwhile", async () => {
    const switched = await switching(DIALOGS[0]);
    await pressClose();
    const read = hold("git_status");
    await switched();
    expect(said(error)).toEqual([]);
    expect(ran("link_file")).toEqual([]);
    await pressed(link({ branch: "feat/b" }));
    expect(said(info)).toEqual([SWITCHING]);
    info.mockClear();
    await read();
    expectSaid(SAYS);
    expect(notices()).toEqual([[THERE, "docs/a.md"]]);
  });

  it.each(DIALOGS)(
    "names the repository left meanwhile: $name",
    async (dialog) => {
      const switched = await switching(dialog);
      show(ALPHA);
      await switched();
      expectSaid("Switched to feat/a in widgets, but git reported an error.");
      expect(ran("link_file")).toEqual([]);
    },
  );

  it.each(
    DIALOGS.flatMap((dialog) => [
      { ...dialog, but: "the status can't be read" },
      { ...dialog, but: "another branch is checked out" },
      { ...dialog, but: "HEAD is detached" },
    ]),
  )("counts as failed when $but: $name", async ({ but, ...dialog }) => {
    const switched = await switching(dialog);
    if (but.startsWith("the status"))
      failures.set("git_status", refusal("fatal: broken"));
    else {
      landsAnyway = false;
      head = but.startsWith("another")
        ? { name: "feat/b", detached: false, oid: OID }
        : { name: "feat/a", detached: true, oid: OID };
    }
    await switched();
    const line = "Switched to branch 'feat/a'";
    if (dialog.name === "Switch") {
      expect(statusLine()).toHaveTextContent(line);
      expect(said(error)).toEqual([]);
      expect(ran("link_file")).toEqual([]);
    } else {
      expect(said(error)).toEqual([`git failed: ${line}`]);
      expect(useLinkQuestion.getState().question).toBeNull();
    }
  });

  it("ends the same way when the hook's own git was refused over the changes", async () => {
    kinds.set("docs/a.md", "file");
    await askedAboutChanges(FILE);
    landsAnyway = true;
    failures.set(
      "git_checkout_branch",
      refusal(`Switched to branch 'feat/a'\n${OVERWRITES}`),
    );
    await press("Bring changes");
    await gone(changes);
    expect(useLinkQuestion.getState().question).toBeNull();
    expectSaid(SAYS);
    expect(notices()).toEqual([[THERE, "docs/a.md"]]);
  });
});

/** Between the question and the one about changes, or while git runs behind neither. */
const toWorking = () =>
  act(() => {
    const { question: q, toStage } = useLinkQuestion.getState();
    if (q !== null) toStage(q, "working");
  });

describe("a second link", () => {
  const second = () => pressed(link({ branch: "feat/b" }));
  const isRefused = (text: string) => {
    expect(said(info)).toEqual([text]);
    expect(useLinkQuestion.getState().question?.branch).toBe("feat/a");
  };

  it("is refused while the question is open", async () => {
    await asked();
    await second();
    isRefused(DIALOG_REFUSAL);
  });

  it("is refused while the changes are asked about", async () => {
    await askedAboutChanges();
    await second();
    isRefused(DIALOG_REFUSAL);
  });

  it("is refused between the two", async () => {
    await asked();
    toWorking();
    await waitFor(() => expect(question()).toBeNull());
    await second();
    isRefused(SWITCHING);
  });

  it("is refused while the changes are brought along", async () => {
    await askedAboutChanges();
    const switched = hold("git_checkout_branch");
    await press("Bring changes");
    await second();
    isRefused(SWITCHING);
    await switched();
  });

  it("is refused while a checkout outlasts its question, and taken after it", async () => {
    await asked();
    const switched = hold("git_checkout_branch");
    await press("Switch");
    await pressClose();
    await gone(question);
    await second();
    expect(said(info)).toEqual([SWITCHING]);
    expect(question()).toBeNull();
    await switched();
    await second();
    expect(question()).toHaveAccessibleName("Switch to feat/b?");
    expect(said(info)).toEqual([SWITCHING]);
  });

  it("is refused while changes are brought along in a repository left since", async () => {
    await askedAboutChanges();
    const switched = hold("git_checkout_branch");
    await press("Bring changes");
    show(ALPHA);
    await second();
    expect(said(info)).toEqual([SWITCHING]);
    expect(st().repoPath).toBe(ALPHA);
    entries = [];
    await switched();
    await second();
    expect(question()).toHaveAccessibleName("Switch to feat/b?");
    expect(said(info)).toEqual([SWITCHING]);
  });

  it("is taken after a checkout that failed behind its closed question", async () => {
    await asked();
    failures.set("git_checkout_branch", refusal("fatal: broken"));
    const switched = hold("git_checkout_branch");
    await press("Switch");
    await pressClose();
    await switched();
    await second();
    expect(question()).toHaveAccessibleName("Switch to feat/b?");
  });

  it("is refused when an earlier one's switch began during its own lookup", async () => {
    await mount();
    const read = hold("validate_repo");
    await second();
    act(() => {
      useLinkQuestion.getState().ask({
        repoPath: ALPHA,
        repository: "acme/alpha",
        identity: {
          provider: "github",
          host: "github.com",
          authority: "github.com",
          repoFullName: "acme/alpha",
        },
        branch: "feat/a",
        side: "origin",
        filepath: null,
        current: { label: "main", detached: false },
      });
    });
    toWorking();
    await read();
    isRefused(SWITCHING);
    expect(st().repoPath).toBe(ALPHA);
  });
});

describe("the repository changed", () => {
  const away = () => st().openRepo({ root: ALPHA, name: "alpha" });
  const ways: [string, () => void, string][] = [
    ["switched away", away, NOTHING_IN_WIDGETS],
    [
      "closed",
      () => st().closeRepo(),
      "You closed the repository while the dialog was open — no branch was checked out in widgets.",
    ],
    [
      "switched away and back at once",
      () => {
        away();
        st().openRepo({ root: WIDGETS, name: "widgets" });
      },
      "You switched repositories while the dialog was open — no branch was checked out.",
    ],
  ];

  it.each(ways)("ends the question: %s", async (_n, change, says) => {
    await asked({ filepath: "docs/a.md" });
    act(change);
    await gone(question);
    await flush();
    expect(said(info)).toEqual([says]);
    expect(wrote()).toEqual([]);
    expect(ran("link_file")).toEqual([]);
  });

  it.each(ways)("ends the one about changes: %s", async (_n, change, says) => {
    await askedAboutChanges({ filepath: "docs/a.md" });
    act(change);
    await gone(changes);
    await flush();
    expect(said(info)).toEqual([says]);
    expect(wrote()).toEqual([]);
    expect(ran("link_file")).toEqual([]);
  });

  it.each(ways)("ends the gap between them: %s", async (_n, change, says) => {
    await asked({ filepath: "docs/a.md" });
    toWorking();
    act(change);
    await flush();
    expect(said(info)).toEqual([says]);
    expect(useLinkQuestion.getState().question).toBeNull();
    expect(ran("link_file")).toEqual([]);
  });

  it.each([
    ["Linux", false],
    ["macOS", true],
  ])(
    "ends the question at a folder that differs in letter case alone, on %s",
    async (_n, isMac) => {
      Object.assign(h, { isWindows: false, isMac });
      await asked({ filepath: "docs/a.md" });
      show(TWIN);
      await gone(question);
      await flush();
      expect(said(info)).toEqual([NOTHING_IN_WIDGETS]);
      expect(wrote()).toEqual([]);
      expect(ran("link_file")).toEqual([]);
    },
  );

  it("keeps it through another spelling of the same folder, on Windows", async () => {
    await asked();
    act(() => st().openRepo({ root: "C:\\repos\\Widgets", name: "Widgets" }));
    await flush();
    expectOpen(question);
    expect(said(info)).toEqual([]);
  });

  it("checks nothing out after a fetch that was running", async () => {
    local = ["main"];
    onRemote = ["origin/feat/a"];
    await asked();
    const fetched = hold("git_fetch_remote");
    await press("Switch");
    act(away);
    await fetched();
    expect(wrote().map(([cmd]) => cmd)).toEqual(["git_fetch_remote"]);
    expect(said(info)).toEqual([NOTHING_IN_WIDGETS]);
  });

  it.each<[string, () => Promise<void>, string]>([
    [
      "the checkout",
      async () => {
        await asked({ filepath: "docs/a.md" });
        hold("git_checkout_branch");
        await press("Switch");
      },
      "Switched to feat/a in widgets.",
    ],
    [
      "bringing changes",
      async () => {
        await askedAboutChanges({ filepath: "docs/a.md" });
        hold("git_checkout_branch");
        await press("Bring changes");
      },
      "Switched to feat/a in widgets.",
    ],
    [
      "stashing",
      async () => {
        await askedAboutChanges({ filepath: "docs/a.md" });
        hold("git_switch_autostash");
        await press("Stash and switch");
      },
      'Stashed changes and switched to feat/a in widgets — "Pop latest stash" restores them',
    ],
  ])(
    "leaves the report to git while it runs: %s",
    async (_n, start, report) => {
      await start();
      act(away);
      await flush();
      expect(said(info)).toEqual([]);
      expect(useLinkQuestion.getState().question).toBeNull();
      gates.clear();
      for (const open of releases.splice(0)) open();
      await flush();
      expect(said(success)).toEqual([report]);
      expect(said(info)).toEqual([]);
      expect(ran("link_file")).toEqual([]);
    },
  );

  it.each<[string, string, string[], number]>([
    ["failed", "fatal: broken", [], 1],
    [
      "was refused over the changes",
      OVERWRITES,
      [
        "You switched repositories before the checkout finished — no branch was checked out in widgets.",
      ],
      0,
    ],
  ])(
    "names the repository left when bringing changes %s",
    async (_n, stderr, says, errors) => {
      await askedAboutChanges();
      const switched = hold("git_checkout_branch");
      failures.set("git_checkout_branch", refusal(stderr));
      await press("Bring changes");
      act(away);
      await switched();
      await gone(changes);
      expect(said(info)).toEqual(says);
      expect(said(error)).toHaveLength(errors);
      if (errors > 0)
        expect(JSON.stringify(error.mock.calls)).toContain("In widgets");
    },
  );

  it.each<[string, object, string]>([
    [
      "landed",
      {
        kind: "reapplyConflicted",
        stderr: "boom",
        conflicted: false,
        stashSha: null,
        holdsStaged: false,
        unidentified: true,
      },
      "Switch in widgets finished — your",
    ],
    [
      "failed",
      {
        kind: "opFailedStashKept",
        stderr: "boom",
        inProgress: false,
        holdsStaged: false,
        restored: false,
        unidentified: true,
      },
      "Couldn't switch to feat/a in widgets — your",
    ],
  ])(
    "names it once when a stash can't be told apart: the switch %s",
    async (_n, unknown, lead) => {
      outcome = unknown;
      await askedAboutChanges();
      render(<Toaster />);
      const switched = hold("git_switch_autostash");
      await press("Stash and switch");
      act(away);
      await switched();
      expect(
        await screen.findByText(
          `${lead} changes are in the stash list, but GitDesktop couldn't tell which stash is yours. Check the list before you pop one.`,
        ),
      ).toBeInTheDocument();
    },
  );

  it("names it when a stash was put back too", async () => {
    outcome = { kind: "opFailedRestored", stderr: "fatal: broken" };
    await askedAboutChanges();
    const switched = hold("git_switch_autostash");
    await press("Stash and switch");
    act(away);
    await switched();
    expect(JSON.stringify(error.mock.calls)).toContain(
      "In widgets · Your changes are back where they were.",
    );
  });

  it.each<[string, () => void, string]>([
    ["still there", () => undefined, ""],
    ["left", away, "In widgets · "],
  ])(
    "says that a stash was lost while one was put back: %s",
    async (_n, change, origin) => {
      outcome = {
        kind: "opFailedRestored",
        stderr: "fatal: broken",
        lostStash: "0123456789abcdef0123456789abcdef01234567",
      };
      await askedAboutChanges();
      const switched = hold("git_switch_autostash");
      await press("Stash and switch");
      act(change);
      await switched();
      expect(
        error.mock.calls.map((call: [string, { description?: string }?]) => [
          call[0],
          call[1]?.description,
        ]),
      ).toEqual([
        ["broken", `${origin}Your changes are back where they were.`],
        [
          `${origin}A stash (0123456) is no longer in the stash list and couldn't be put back there. Recover it under View stashes → Recoverable.`,
          undefined,
        ],
      ]);
    },
  );

  it.each<[string, object, string]>([
    [
      "the switch landed",
      { kind: "stashedOnly", unidentified: true },
      "Switched to feat/a. Your",
    ],
    [
      "the switch failed",
      {
        kind: "opFailedStashKept",
        stderr: "fatal: broken",
        inProgress: false,
        holdsStaged: true,
        restored: false,
        unidentified: true,
      },
      "Couldn't switch to feat/a — your",
    ],
  ])(
    "asks to check the stash before a pop when it can't be told apart: %s",
    async (_n, unknown, lead) => {
      outcome = unknown;
      await askedAboutChanges();
      render(<Toaster />);
      await press("Stash and switch");
      expect(
        await screen.findByText(
          `${lead} changes are in the stash list, but GitDesktop couldn't tell which stash is yours. Check the list before you pop one.`,
        ),
      ).toBeInTheDocument();
      expect(said(success)).toEqual([]);
    },
  );
});

describe("focus after it closed", () => {
  const selectedTab = () => screen.getByRole("tab", { selected: true });

  it("goes back to what had it in the repository on screen", async () => {
    show(WIDGETS);
    await mount();
    screen.getByLabelText("everywhere").focus();
    await pressed();
    await waitFor(() => expect(question()).toHaveFocus());
    await press("Stay on main");
    await waitFor(() =>
      expect(screen.getByLabelText("everywhere")).toHaveFocus(),
    );
  });

  it("goes to the selected sidebar tab once a worktree with the branch took over", async () => {
    worktrees = [tree(WIDGETS, "main", true), tree(LINKED, "feat/a")];
    show(WIDGETS);
    await mount();
    screen.getByLabelText("everywhere").focus();
    await pressed();
    await waitFor(() => expect(question()).toHaveFocus());
    // The switch applies while the question still fades out.
    const faded = holdFade();
    const isWaiting = holdCloseLimit();
    await press("Switch");
    expect(st().repoPath).toBe(LINKED);
    expect(isWaiting()).toBe(true);
    expect(selectedTab()).not.toHaveFocus();
    await faded();
    await gone(question);
    await waitFor(() => expect(selectedTab()).toHaveFocus());
  });

  it("goes to the selected sidebar tab from a field of another repository", async () => {
    await mount();
    screen.getByLabelText("everywhere").focus();
    await pressed();
    await waitFor(() => expect(question()).toHaveFocus());
    await press("Stay on main");
    await waitFor(() => expect(selectedTab()).toHaveFocus());
  });

  it("goes to the selected sidebar tab when that is gone", async () => {
    await mount();
    screen.getByLabelText("in alpha").focus();
    await pressed();
    await waitFor(() => expect(question()).toHaveFocus());
    expect(screen.queryByLabelText("in alpha")).toBeNull();
    await press("Stay on main");
    await waitFor(() => expect(selectedTab()).toHaveFocus());
  });

  it("goes there when that was hidden since", async () => {
    show(WIDGETS);
    await mount();
    const field = screen.getByLabelText("everywhere");
    field.focus();
    await pressed();
    await waitFor(() => expect(question()).toHaveFocus());
    field.style.display = "none";
    await press("Stay on main");
    await waitFor(() => expect(selectedTab()).toHaveFocus());
  });

  it("goes past a sidebar that isn't on screen", async () => {
    render(
      <div data-repo-sidebar-tabs style={{ display: "none" }}>
        <button type="button" role="tab" aria-selected="true">
          Hidden
        </button>
      </div>,
    );
    await asked();
    await press("Stay on main");
    await waitFor(() => expect(selectedTab()).toHaveFocus());
  });

  it("goes there after the changes dialog too", async () => {
    await askedAboutChanges();
    await press("Cancel");
    await waitFor(() => expect(selectedTab()).toHaveFocus());
  });
});

describe("the file", () => {
  const FILE = "docs/ä b/c.md";
  const fileOnly = () => pressed(link({ branch: null, filepath: FILE }));

  it.each<[string, LinkedPath, boolean, string]>([
    ["there", "file", false, THERE],
    ["a folder", "folder", false, FOLDER_THERE],
    ["refused", "refused", false, REFUSED],
    ["missing", "missing", false, MISSING],
    [
      "missing on a detached HEAD",
      "missing",
      true,
      "This file isn't in the commit you have checked out:",
    ],
  ])("is pointed to: %s", async (_n, kind, detached, says) => {
    kinds.set(FILE, kind);
    head.detached = detached;
    await mount();
    await fileOnly();
    expect(notices()).toEqual([[says, FILE]]);
    expect(info.mock.calls[0][1]).toMatchObject({
      id: expect.stringMatching(/^link-notice-/),
      duration: 10_000,
      action:
        kind === "file" || kind === "folder"
          ? { label: "Show in folder" }
          : undefined,
    });
    expect(ran("link_file")).toEqual([
      ["link_file", { repoPath: WIDGETS, filepath: FILE, reveal: false }],
    ]);
  });

  it("is named whole, however long its path is", async () => {
    const long = `${"deep/".repeat(60)}😀${"c".repeat(89)}.md`;
    await mount();
    await pressed(link({ branch: null, filepath: long }));
    kinds.set(long, "file");
    await pressed(link({ branch: null, filepath: long }));
    expect(notices()).toEqual([
      [MISSING, long],
      [THERE, long],
    ]);
  });

  describe("when a newer link's file is looked up", () => {
    const OLD = "docs/old.md";
    const NEW = "docs/new.md";
    /** Each ends its question with a lookup of `OLD`, whose place no newer link's own
     *  check reads. */
    const ROUTES: [string, () => Promise<void>][] = [
      ["after Stay", () => press("Stay on main")],
      [
        "after the checkout that holds the branch opened",
        async () => {
          worktrees = [tree(WIDGETS, "main", true), tree(LINKED, "feat/a")];
          await press("Switch");
          expect(st().repoPath).toBe(LINKED);
        },
      ],
    ];
    const ANSWERS: [string, () => void][] = [
      ["is there", () => void kinds.set(OLD, "file")],
      ["is refused", () => void kinds.set(OLD, "refused")],
      [
        "can't be looked up",
        () => void failures.set("link_file", refusal("no")),
      ],
    ];

    it.each(
      ROUTES.flatMap(([route, end]) =>
        ANSWERS.map(([what, answers]) => ({ route, end, what, answers })),
      ),
    )(
      "says nothing late of the older one, which $what: $route",
      async ({ end, answers }) => {
        kinds.set(NEW, "file");
        await asked({ filepath: OLD });
        const older = hold(`link_file ${OLD}`);
        const newer = hold(`link_file ${NEW}`);
        await end();
        await gone(question);
        await pressed(link({ branch: null, filepath: NEW }));
        expect(ran("link_file").map(([, args]) => args.filepath)).toEqual([
          OLD,
          NEW,
        ]);
        await newer();
        answers();
        await older();
        expect(notices()).toEqual([[THERE, NEW]]);
        expect(said(error)).toEqual([]);
      },
    );

    it("says nothing of the older one, whose worktree opens only after the newer one came", async () => {
      worktrees = [tree(WIDGETS, "main", true), tree(LINKED, "feat/a")];
      kinds.set(OLD, "file");
      kinds.set(NEW, "file");
      await asked({ filepath: OLD });
      const updates: (() => void)[] = [];
      Object.defineProperty(document, "startViewTransition", {
        configurable: true,
        value: (update: () => void) => {
          updates.push(update);
          return {
            ready: Promise.resolve(),
            finished: Promise.resolve(),
            skipTransition: () => undefined,
          };
        },
      });
      await press("Switch");
      await gone(question);
      expect(updates).toHaveLength(1);
      await pressed(link({ branch: null, filepath: NEW }));
      expect(updates).toHaveLength(2);
      act(() => updates[0]());
      await flush();
      expect(st().repoPath).toBe(WIDGETS);
      expect(said(success)).toEqual([]);
      expect(ran("link_file")).toEqual([]);
      act(() => updates[1]());
      await flush();
      expect(notices()).toEqual([[THERE, NEW]]);
    });

    it("says nothing of the older one while it waits, then speaks of the newer", async () => {
      kinds.set(OLD, "file");
      kinds.set(NEW, "file");
      await asked({ filepath: OLD });
      const older = hold(`link_file ${OLD}`);
      const newer = hold(`link_file ${NEW}`);
      await press("Stay on main");
      await gone(question);
      await pressed(link({ branch: null, filepath: NEW }));
      await older();
      expect(notices()).toEqual([]);
      await newer();
      expect(notices()).toEqual([[THERE, NEW]]);
    });

    it("says nothing late of the older one, once its branch was read", async () => {
      kinds.set(NEW, "file");
      await asked({ filepath: OLD });
      const read = hold("git_status");
      await press("Stay on main");
      await gone(question);
      await pressed(link({ branch: null, filepath: NEW }));
      await read();
      expect(notices()).toEqual([[THERE, NEW]]);
    });
  });

  it.each<[string, () => Promise<void>, string]>([
    [
      "is turned away",
      () => pressed({ kind: "linkRefused", reason: "off" }),
      '"Open with GitHub Desktop" links are turned off in GitDesktop.',
    ],
    [
      "meets an open dialog",
      () => {
        openDialog();
        return pressed();
      },
      DIALOG_REFUSAL,
    ],
  ])(
    "isn't spoken of once a newer link %s during its lookup",
    async (_n, newer, says) => {
      kinds.set(FILE, "file");
      await mount();
      const answered = hold("link_file");
      await fileOnly();
      await newer();
      expect(notices()).toEqual([says]);
      await answered();
      expect(notices()).toEqual([says]);
    },
  );

  it("reports a lookup that failed", async () => {
    failures.set("link_file", refusal("fatal: outside"));
    await mount();
    await fileOnly();
    expect(said(info)).toEqual([]);
    expect(said(error)).toHaveLength(1);
  });

  it.each([
    ["the user navigated", () => st().setRepoTab("history")],
    ["another open came", () => void claimRepoOpen()],
    [
      "another repository was opened",
      () => st().openRepo({ root: ALPHA, name: "alpha" }),
    ],
  ])("isn't spoken of once %s during its lookup", async (_n, meanwhile) => {
    kinds.set(FILE, "file");
    await mount();
    const found = hold("link_file");
    await fileOnly();
    act(meanwhile);
    await found();
    expect(said(info)).toEqual([]);
  });

  describe("Show in folder", () => {
    const showInFolder = () => screen.findByText("Show in folder");
    /** Each notice as a screen reader reads it. */
    const onScreen = () =>
      [...document.querySelectorAll("[data-sonner-toast]")].map((el) =>
        ["[data-title]", "[data-description]"].map((part) => {
          const read = el.querySelector(part)?.cloneNode(true) as
            | Element
            | undefined;
          for (const hidden of read?.querySelectorAll("[aria-hidden]") ?? [])
            hidden.remove();
          return read?.textContent;
        }),
      );
    /** Past the 200 ms after which sonner drops a pressed notice by its id. */
    const settle = () =>
      act(async () => {
        await new Promise((r) => setTimeout(r, 350));
      });
    beforeEach(async () => {
      kinds.set(FILE, "file");
      render(<Toaster />);
      await mount();
      await fileOnly();
      await showInFolder();
      calls = [];
    });
    afterEach(async () => {
      act(() => void toast.dismiss());
      await settle();
    });

    it("shows it in the repository it was found in, once, and closes", async () => {
      show(ALPHA);
      const pressedButton = await showInFolder();
      fireEvent.click(pressedButton);
      fireEvent.click(pressedButton);
      await settle();
      expect(ran("link_file")).toEqual([
        ["link_file", { repoPath: WIDGETS, filepath: FILE, reveal: true }],
      ]);
      await waitFor(() => expect(onScreen()).toEqual([]));
    });

    it("has the whole path for a screen reader, cut only for the eye", () => {
      expect(onScreen()).toEqual([[THERE, FILE]]);
      const shown = [
        ...document.querySelectorAll("[data-description] [aria-hidden]"),
      ].map((el) => el.textContent);
      expect(shown).toEqual(["docs/ä b", "/c.md"]);
    });

    it("says when it is refused by then", async () => {
      kinds.set(FILE, "refused");
      fireEvent.click(await showInFolder());
      await settle();
      expect(onScreen()).toEqual([[REFUSED, FILE]]);
      expect(screen.queryByText("Show in folder")).toBeNull();
    });

    it("answers late to no newer link's notice", async () => {
      kinds.clear();
      const answered = hold(`link_file ${FILE}`);
      fireEvent.click(await showInFolder());
      kinds.set("docs/new", "folder");
      await pressed(link({ branch: null, filepath: "docs/new" }));
      await screen.findByText(FOLDER_THERE);
      await answered();
      await settle();
      expect(onScreen()).toEqual([[FOLDER_THERE, "docs/new"]]);
    });

    it.each<[LinkedPath, string]>([
      ["missing", MISSING],
      ["refused", REFUSED],
    ])(
      "answers while a newer link's file is looked up, which then has the last word: %s",
      async (kind, says) => {
        kinds.set(FILE, kind);
        kinds.set("docs/new", "folder");
        const answered = hold("link_file docs/new");
        await pressed(link({ branch: null, filepath: "docs/new" }));
        expect(onScreen(), "not taken down").toEqual([[THERE, FILE]]);
        fireEvent.click(await showInFolder());
        await settle();
        expect(onScreen()).toEqual([[says, FILE]]);
        await answered();
        await screen.findByText(FOLDER_THERE);
        expect(onScreen()).toEqual([[FOLDER_THERE, "docs/new"]]);
      },
    );

    it("leaves one notice for two refused links", async () => {
      for (const filepath of [".git/config", ".git/hooks"]) {
        kinds.set(filepath, "refused");
        await pressed(link({ branch: null, filepath }));
      }
      await screen.findByText(REFUSED);
      expect(onScreen()).toEqual([[REFUSED, ".git/hooks"]]);
      expect(screen.queryByText("Show in folder")).toBeNull();
    });

    it("says when it is gone by then, in words that stay", async () => {
      kinds.clear();
      fireEvent.click(await showInFolder());
      await settle();
      expect(onScreen()).toEqual([[MISSING, FILE]]);
      expect(screen.queryByText("Show in folder")).toBeNull();
    });

    it.each<[LinkedPath, string]>([
      [
        "missing",
        "This file isn't in the branch you have checked out in widgets:",
      ],
      ["refused", "GitDesktop can't show this file in widgets:"],
    ])(
      "names its repository once another one is on screen: %s",
      async (kind, says) => {
        kinds.set(FILE, kind);
        show(ALPHA);
        fireEvent.click(await showInFolder());
        await settle();
        expect(onScreen()).toEqual([[says, FILE]]);
      },
    );

    it("leaves no path under the next notice", async () => {
      openDialog();
      await pressed();
      expect(onScreen()).toEqual([[DIALOG_REFUSAL, undefined]]);
    });

    it("reports a failure", async () => {
      failures.set("link_file", refusal("fatal: outside"));
      fireEvent.click(await showInFolder());
      await settle();
      expect(said(error)).toHaveLength(1);
    });
  });
});
