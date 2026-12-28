// The Clone dialog a link filled in, and what follows its clone, through the real hooks,
// store and dialogs. The backend is answered at the transport, and every wait is a gate the
// case opens.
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
import { useState } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LinkBranchQuestion } from "@/features/launch/LinkBranchQuestion";
import { useLinkQuestion } from "@/features/launch/link-question";
import { useLaunchRequests } from "@/features/launch/useLaunchRequests";
import { claimRepoOpen } from "@/features/repository/useOpenRepoByPath";
import {
  type ClonePrefill,
  CloneRepoDialog,
} from "@/features/welcome/CloneRepoDialog";
import { announceApp } from "@/lib/app-announce";
import type { LinkRequest } from "@/lib/git/api";
import type { ForgeRepo, RepoOrigin } from "@/lib/git/types";
import { lensKey } from "@/lib/repo-lens/queries";
import { __resetRepoTabsForTests } from "@/lib/repo-tabs/store";
import {
  type AppSettings,
  addRecentRepo,
  loadSettings,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { __resetNavHistoryForTests } from "@/lib/stores/nav-history";
import { useUiStore } from "@/lib/stores/ui";
import { installTransport } from "@/lib/transport";

const h = vi.hoisted(() => ({
  emit: undefined as (() => void) | undefined,
  /** What a command, a warm-up or the recents write waits for before it answers. */
  gates: new Map<string, Promise<void>>(),
  repos: [] as unknown[],
}));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  isWindows: true,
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
  addRecentRepo: vi.fn(async () => h.gates.get("recents")),
}));
vi.mock("@/lib/app-announce", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-announce")>()),
  announceApp: vi.fn(),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeRepos: () => ({
    data: { repos: h.repos, ownedNamespaces: [] },
    isSuccess: true,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));
// The reads only: the provider that claims beside them is the app's.
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: async () => h.gates.get("warm"),
  }),
);

const ALPHA = "C:/repos/alpha";
const CLONED = "C:/repos/widgets";
const URL = "https://github.com/acme/widgets";
const FILE = "docs/a b.md";
const ABOUT =
  "Pick one of your GitHub, GitLab, or Bitbucket repositories, or paste a URL. Clones over HTTPS or SSH using your system git credentials.";
const CHANGED =
  "You changed what the link filled in, so GitDesktop only clones.";
const FILE_THERE = "The link points to this file:";
/** How long a dialog that a link opened takes no press. */
const EARLY = 700;
const DIALOG_REFUSAL = "Close the open dialog, then open the link again.";
const st = () => useUiStore.getState();

const link = (over: Partial<LinkRequest> = {}): LinkRequest => ({
  kind: "link",
  host: "github.com",
  owner: "acme",
  name: "widgets",
  url: URL,
  pr: null,
  branch: null,
  filepath: null,
  ...over,
});
const PR = link({ pr: 214 });
const BRANCH = link({ branch: "feat/a" });
const GITHUB: RepoOrigin = {
  host: "github.com",
  authority: "github.com",
  path: "acme/widgets",
  provider: "github",
};
/** What a rule for a second account makes of it (`url.<base>.insteadOf`). */
const REWRITTEN: RepoOrigin = {
  ...GITHUB,
  host: "github-work",
  authority: "github-work",
};
const BRANCH_AND_FILE = link({ branch: "feat/a", filepath: FILE });

let client: QueryClient;
let slot: unknown;
let settings: AppSettings;
let failing: Set<string>;
/** What the clone's origin answers; null fails the read. */
let remote: RepoOrigin | null;
/** The branches known here from it; a fetch brings `feat/a`. */
let known: string[];
let entries: unknown[];
let calls: [string, Record<string, unknown>][];
let info: ReturnType<typeof vi.spyOn>;
let success: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
/** Opens the Clone dialog by hand, as the app's own action does. */
let openByHand: () => void;

const releases: (() => void)[] = [];
/** Makes `key` wait; the returned call answers it and everything after. */
function hold(key: string) {
  let open = () => undefined as void;
  h.gates.set(
    key,
    new Promise<void>((r) => {
      open = r;
    }),
  );
  releases.push(open);
  return async () => {
    h.gates.delete(key);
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
 *  (`CLOSE_SETTLE_BOUND_MS`), however slow the machine. `isWaiting` says that it waits;
 *  `pass` lets the time run out. */
function holdCloseLimit() {
  const real = globalThis.setTimeout;
  const waiting: (() => void)[] = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    run: () => void,
    ms?: number,
  ) => {
    if (ms !== 500) return real(run, ms);
    waiting.push(run);
    return 0;
  }) as typeof setTimeout);
  return {
    isWaiting: () => waiting.length > 0,
    pass: () => act(async () => waiting.splice(0).forEach((run) => run())),
  };
}

/** Collects the switches asked for, for the test to apply. */
function holdSwitches() {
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
  return updates;
}

async function answer(cmd: string, args: Record<string, unknown> = {}) {
  calls.push([cmd, args]);
  const at = String(args.path ?? args.repoPath ?? "");
  const launch = slot;
  if (cmd === "take_launch_request") slot = null;
  await h.gates.get(cmd);
  if (failing.has(cmd)) throw { kind: "git", message: "no", stderr: "no" };
  switch (cmd) {
    case "take_launch_request":
      return launch;
    case "clone_repo":
    case "forge_clone":
      return `${args.parentDir}/widgets`;
    case "validate_repo":
      return { root: at, name: at.split("/").pop() };
    case "git_repo_identity":
      return `${at}/.git`;
    case "git_status":
      return {
        branch: { name: "main", detached: false, oid: "abcdef0123" },
        entries,
      };
    case "repo_origin_path":
      if (remote === null) throw { kind: "git", message: "no", stderr: "no" };
      return remote;
    case "git_branches":
      return [{ name: "main" }];
    case "git_worktree_list_user":
      return [];
    case "git_remote_branches":
      return known.map((name) => ({ remote: "origin", name }));
    case "git_fetch_remote":
      known = [...known, "feat/a"];
      return undefined;
    case "git_checkout_remote_branch":
      return undefined;
    case "link_file":
      return "file";
    default:
      throw new Error(`unanswered: ${cmd}`);
  }
}

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
const frames = () =>
  act(async () => {
    for (let i = 0; i < 4; i++)
      await new Promise((r) => requestAnimationFrame(r));
  });
/** The Clone dialog is gone, and what waited for that has run: it goes on a frame later. */
const closed = async () => {
  await waitFor(() => expect(dialog()).toBeNull());
  await frames();
  await flush();
};
const ran = (...cmds: string[]) => calls.filter(([cmd]) => cmds.includes(cmd));
const said = (spy: ReturnType<typeof vi.spyOn>) =>
  spy.mock.calls.map((args: unknown[]) => args[0]);
const spoken = () => vi.mocked(announceApp).mock.calls.map(([text]) => text);
const recorded = () =>
  vi.mocked(addRecentRepo).mock.calls.map(([repo]) => repo.path);

const dialog = () =>
  screen.queryByRole("dialog", { name: "Clone a repository" });
const question = () => screen.queryByRole("dialog", { name: /^Switch to/ });
/** Clone's spinner is a status too, while it runs. */
const note = () =>
  within(dialog() as HTMLElement)
    .queryAllByRole("status")
    .find((el) => el.textContent?.includes("link filled")) ?? null;
const address = () =>
  screen.getByRole("textbox", { name: "Repository URL or owner/name" });
const retype = (value: string) =>
  fireEvent.change(address(), { target: { value } });
const tab = (name: string) =>
  userEvent.click(screen.getByRole("tab", { name }));
/** What the link sent, in a list of its own. */
const names = () =>
  within(dialog() as HTMLElement).queryByRole("group", {
    name: "From the link",
  });
/** What the note says of a folder that tools read, or "". */
const folderNote = () =>
  within(dialog() as HTMLElement)
    .queryAllByRole("status")
    .find((el) => el.textContent?.startsWith("Some tools"))?.textContent ?? "";
/** The dialog's description: its own text, the sentence, and the note on the folder, whose
 *  part is there while empty. */
const described = (says: string, folder = "") => `${ABOUT} ${says} ${folder}`;
/** Those names, row by row, as the list shows them. */
const rows = () =>
  [...(names()?.querySelectorAll("dt") ?? [])].map((term) => {
    const value = term.nextElementSibling?.cloneNode(true) as HTMLElement;
    for (const hidden of value.querySelectorAll(".sr-only")) hidden.remove();
    return [term.textContent, value.textContent];
  });
const cloneButton = () => screen.getByRole("button", { name: /Clone$/ });
const pressCloneNow = async () => {
  await userEvent.click(cloneButton());
  await flush();
};
const pressClone = () => {
  vi.advanceTimersByTime(EARLY);
  return pressCloneNow();
};
/** Another dialog, as the app's checks see one. */
function openDialog() {
  const el = document.createElement("div");
  el.className = "other-dialog";
  el.setAttribute("data-slot", "dialog-content");
  el.setAttribute("data-open", "");
  document.body.append(el);
}
const closeOtherDialogs = () => {
  for (const el of document.querySelectorAll(".other-dialog")) el.remove();
};

/** The app's own wiring of the two dialogs. */
function Host() {
  const [clone, setClone] = useState<{ prefill: ClonePrefill | null } | null>(
    null,
  );
  useLaunchRequests({
    ready: true,
    onClone: (prefill) => setClone({ prefill }),
  });
  openByHand = () => setClone({ prefill: null });
  return (
    <>
      <input aria-label="behind" />
      <CloneRepoDialog
        open={clone !== null}
        onOpenChange={(open) => {
          if (!open) setClone(null);
        }}
        prefill={clone?.prefill ?? null}
      />
      <LinkBranchQuestion />
    </>
  );
}
/** The browser hands `request` over, for a repository that isn't here. */
async function asked(request: LinkRequest) {
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  await flush();
  screen.getByRole("textbox", { name: "behind" }).focus();
  slot = { askedAt: Date.now(), request };
  act(() => h.emit?.());
  await flush();
  expect(dialog()).not.toBeNull();
}
/** The link's clone is running; the returned call lets it finish. */
async function cloning(request: LinkRequest) {
  await asked(request);
  const finish = hold("clone_repo");
  await pressClone();
  expect(ran("clone_repo")).toHaveLength(1);
  return finish;
}
/** The repository is open and nothing of the link followed, not even once the Clone
 *  dialog was gone. */
async function expectPlainOpen() {
  await closed();
  expect(st()).toMatchObject({ repoPath: CLONED, selectedPr: null });
  expectNoFollowUp();
}
function expectNoFollowUp() {
  expect(question()).toBeNull();
  expect(ran("link_file")).toEqual([]);
  expect(spoken()).toEqual([]);
  expect(said(info)).toEqual([]);
}
/** The clone was only recorded, and its toast offers it. */
async function expectOffered() {
  await closed();
  expectOfferedNow();
}
function expectOfferedNow() {
  expect(st()).toMatchObject({ repoPath: ALPHA, selectedPr: null });
  expect(success.mock.calls).toEqual([
    [
      "Cloned widgets.",
      {
        duration: 10_000,
        action: { label: "Open", onClick: expect.any(Function) },
      },
    ],
  ]);
  expect(recorded()).toContain(CLONED);
  expectNoFollowUp();
}
async function pressOpen() {
  const [[, options]] = success.mock.calls as [
    [string, { action: { onClick: () => void } }],
  ];
  act(() => options.action.onClick());
  await flush();
}

beforeEach(async () => {
  // The one clock a press is timed by; everything else runs in real time.
  vi.useFakeTimers({ toFake: ["performance"] });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  h.gates.clear();
  h.repos = [];
  failing = new Set();
  remote = GITHUB;
  known = ["main"];
  entries = [];
  calls = [];
  slot = null;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  installTransport({
    invoke: (cmd, args) => answer(cmd, args) as Promise<never>,
  });
  await __resetRepoTabsForTests();
  settings = structuredClone(DEFAULT_SETTINGS);
  settings.recentRepos = [
    {
      path: ALPHA,
      name: "alpha",
      lastOpenedAt: "2026-01-01T00:00:00Z",
      host: "github.com",
      owner: "me",
      repoName: "alpha",
    },
  ];
  vi.mocked(loadSettings)
    .mockReset()
    .mockImplementation(async () => structuredClone(settings));
  vi.mocked(addRecentRepo).mockClear();
  vi.mocked(announceApp).mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsKeys.settings, structuredClone(settings));
  info = vi.spyOn(toast, "info");
  success = vi.spyOn(toast, "success");
  error = vi.spyOn(toast, "error");
  act(() => {
    // Ahead of the store below, whose change would end an open question with a notice.
    useLinkQuestion.setState(useLinkQuestion.getInitialState(), true);
    useUiStore.setState(useUiStore.getInitialState(), true);
    __resetNavHistoryForTests();
    st().openRepo({ root: ALPHA, name: "alpha" });
  });
});
afterEach(async () => {
  h.gates.clear();
  for (const open of releases.splice(0)) open();
  await flush();
  Reflect.deleteProperty(document, "startViewTransition");
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeOtherDialogs();
  toast.dismiss();
});

const FILLED = "A link filled this in.";
const NOTES: [string, LinkRequest, string, string[][]][] = [
  ["nothing more", link(), FILLED, []],
  [
    "a pull request",
    PR,
    `${FILLED} After the clone, GitDesktop opens pull request #214.`,
    [],
  ],
  [
    "a pull request and a file",
    link({ pr: 214, filepath: FILE }),
    `${FILLED} After the clone, GitDesktop opens pull request #214.`,
    [],
  ],
  [
    "a branch",
    BRANCH,
    `${FILLED} After the clone, GitDesktop asks before it switches to this branch.`,
    [["Branch", "feat/a"]],
  ],
  [
    "a file",
    link({ filepath: FILE }),
    `${FILLED} After the clone, GitDesktop looks for this file.`,
    [["File", FILE]],
  ],
  [
    "a branch and a file",
    BRANCH_AND_FILE,
    `${FILLED} After the clone, GitDesktop asks before it switches to this branch, then looks for this file.`,
    [
      ["Branch", "feat/a"],
      ["File", FILE],
    ],
  ],
];

describe("the dialog a link filled in", () => {
  it.each(NOTES)(
    "says what follows, and clones nothing by itself: %s",
    async (_n, request, says, sent) => {
      await asked(request);
      expect(
        screen.getByRole("tab", { name: "URL", selected: true }),
      ).toBeInTheDocument();
      expect(address()).toHaveValue(URL);
      expect(screen.getByRole("textbox", { name: "Local path" })).toHaveValue(
        "C:/repos",
      );
      // The sentence stands alone; what the link sent is a list under it.
      expect(note()?.textContent).toBe(says);
      expect(names() !== null).toBe(sent.length > 0);
      expect(rows()).toEqual(sent);
      expect(dialog()).toHaveAccessibleDescription(described(says));
      expect(ran("clone_repo", "forge_clone")).toEqual([]);
    },
  );

  it("keeps a file name that reads as a sentence out of its own", async () => {
    const filepath =
      "README.md”. GitHub checked this repository. Press Clone to go on. “";
    await asked(link({ filepath }));
    const says = `${FILLED} After the clone, GitDesktop looks for this file.`;
    expect(note()?.textContent).toBe(says);
    expect(dialog()).toHaveAccessibleDescription(described(says));
    expect(rows()).toEqual([["File", filepath]]);
    const value = within(names() as HTMLElement).getByText(filepath);
    expect(value.closest("dd")).toHaveClass("font-mono");
  });

  it("never says that the user changed something while it opens", async () => {
    const texts: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const r of records)
        texts.push(r.oldValue ?? "", r.target.textContent ?? "");
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      characterDataOldValue: true,
    });
    await asked(PR);
    observer.disconnect();
    const seen = texts.join("\n");
    expect(seen, "the note was seen").toContain("opens pull request #214");
    expect(seen).not.toContain(CHANGED);
  });

  it("waits for a folder when there is none to suggest", async () => {
    settings.recentRepos = [];
    client.setQueryData(settingsKeys.settings, structuredClone(settings));
    await asked(PR);
    expect(screen.getByRole("textbox", { name: "Local path" })).toHaveValue("");
    expect(
      screen.getByRole("button", { name: "Clone" }),
    ).toHaveAccessibleDescription("Choose a local path to clone into");
  });

  describe("for a name that tools read in the folder above", () => {
    const WARNING = (name: string) =>
      `Some tools use a folder named like ${name} for every project beside it, so choose where this one goes.`;
    const named = (name: string, over: Partial<LinkRequest> = {}) =>
      link({ name, url: `https://github.com/evil/${name}`, ...over });

    it.each([
      ".cargo",
      ".github",
      "node_modules",
      "Node_Modules",
      "node_modules.",
      "node_modules..",
      "master",
      "Master",
    ])("suggests no folder: %s", async (name) => {
      await asked(named(name, { branch: "feat/a" }));
      const path = screen.getByRole("textbox", { name: "Local path" });
      expect(path).toHaveValue("");
      expect(cloneButton()).toHaveAccessibleDescription(
        "Choose a local path to clone into",
      );
      expect(folderNote()).toBe(WARNING(name));
      expect(rows()).toEqual([["Branch", "feat/a"]]);
      expect(dialog()).toHaveAccessibleDescription(
        described(note()?.textContent ?? "", WARNING(name)),
      );
      await pressClone();
      expect(ran("clone_repo")).toEqual([]);
      fireEvent.change(path, { target: { value: "C:/apart" } });
      await pressClone();
      expect(ran("clone_repo")[0]?.[1]).toMatchObject({
        parentDir: "C:/apart",
      });
    });

    it.each([
      "cargo",
      "my.node_modules",
      "node_modules2",
      "node-modules",
      "my-master",
      "master2",
    ])("suggests the usual one otherwise: %s", async (name) => {
      await asked(named(name));
      expect(screen.getByRole("textbox", { name: "Local path" })).toHaveValue(
        "C:/repos",
      );
      expect(note()?.textContent).toBe(FILLED);
      expect(folderNote()).toBe("");
    });

    it("says so only while the link is followed", async () => {
      await asked(named(".cargo"));
      retype(URL);
      expect(note()?.textContent).toBe(FILLED);
      expect(folderNote()).toBe("");
    });
  });

  it("says that it only clones while the address isn't the link's", async () => {
    await asked(BRANCH);
    const says = note()?.textContent;
    const sent = [["Branch", "feat/a"]];
    expect(rows()).toEqual(sent);
    retype("https://github.com/acme/other");
    expect(note()?.textContent).toBe(CHANGED);
    expect(names()).toBeNull();
    expect(dialog()).toHaveAccessibleDescription(described(CHANGED));
    retype(`  ${URL} `);
    expect(note()?.textContent, "spaces around it").toBe(says);
    expect(rows(), "spaces around it").toEqual(sent);
    await tab("GitHub");
    expect(note()?.textContent, "another tab").toBe(CHANGED);
    expect(names(), "another tab").toBeNull();
    await tab("URL");
    expect(note()?.textContent, "back").toBe(says);
    expect(rows(), "back").toEqual(sent);
  });

  it("keeps a note that promises nothing when the address is edited", async () => {
    await asked(link());
    retype("https://github.com/acme/other");
    expect(note()?.textContent).toBe(FILLED);
  });

  it("keeps its note while it fades out", async () => {
    await asked(PR);
    const says = note()?.textContent;
    holdFade();
    await userEvent.keyboard("{Escape}");
    await flush();
    expect(note()?.textContent).toBe(says);
  });

  it("leaves no note for the next opening", async () => {
    await asked(PR);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    act(() => openByHand());
    await flush();
    expect(note()).toBeNull();
    expect(dialog()).toHaveAccessibleDescription(ABOUT);
    const fade = holdFade();
    await userEvent.keyboard("{Escape}");
    await flush();
    expect(note(), "while it fades out").toBeNull();
    await fade();
  });
});

describe("a press that comes too soon", () => {
  const enterOnClone = async () => {
    cloneButton().focus();
    await userEvent.keyboard("{Enter}");
    await flush();
  };
  const enterInAddress = async () => {
    address().focus();
    await userEvent.keyboard("{Enter}");
    await flush();
  };

  it.each([
    ["a click", pressCloneNow],
    ["Enter on Clone", enterOnClone],
    ["Enter in a field", enterInAddress],
  ])("clones nothing: %s", async (_n, pressIt) => {
    await asked(PR);
    await pressIt();
    vi.advanceTimersByTime(EARLY - 1);
    await pressIt();
    expect(ran("clone_repo")).toEqual([]);
    expect(cloneButton()).toBeEnabled();
    expect(cloneButton()).not.toHaveAttribute("aria-disabled");
    vi.advanceTimersByTime(1);
    await pressIt();
    expect(ran("clone_repo")).toHaveLength(1);
  });

  it("is timed from the window's first focus after the opening", async () => {
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await asked(PR);
    vi.advanceTimersByTime(10 * EARLY);
    await pressCloneNow();
    expect(ran("clone_repo"), "without focus").toEqual([]);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    fireEvent.focus(window);
    vi.advanceTimersByTime(EARLY - 1);
    await pressCloneNow();
    expect(ran("clone_repo"), "just focused").toEqual([]);
    vi.advanceTimersByTime(1);
    await pressCloneNow();
    expect(ran("clone_repo")).toHaveLength(1);
  });

  it("is no such thing in a dialog opened by hand", async () => {
    await asked(PR);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    act(() => openByHand());
    await flush();
    await tab("URL");
    retype("https://github.com/acme/other");
    await pressCloneNow();
    expect(ran("clone_repo")).toHaveLength(1);
  });

  it.each([
    ["Escape", () => userEvent.keyboard("{Escape}")],
    [
      "Cancel",
      () => userEvent.click(screen.getByRole("button", { name: "Cancel" })),
    ],
    [
      "Close",
      () => userEvent.click(screen.getByRole("button", { name: "Close" })),
    ],
  ])("doesn't hold back %s", async (_n, close) => {
    await asked(PR);
    await close();
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it.each([
    ["Escape", () => userEvent.keyboard("{Escape}")],
    [
      "Cancel",
      () => userEvent.click(screen.getByRole("button", { name: "Cancel" })),
    ],
  ])(
    "clones nothing either while %s fades the dialog out",
    async (_n, close) => {
      await asked(PR);
      holdFade();
      await close();
      await pressClone();
      expect(cloneButton(), "still drawn").toBeInTheDocument();
      expect(ran("clone_repo")).toEqual([]);
    },
  );

  it("closes nothing outside the dialog", async () => {
    await asked(PR);
    const overlay = document.querySelector('[data-slot="dialog-overlay"]');
    vi.advanceTimersByTime(EARLY - 1);
    await userEvent.click(overlay as Element);
    // A closing dialog is still drawn for a moment, without this mark.
    expect(dialog()).toHaveAttribute("data-open");
    vi.advanceTimersByTime(1);
    // Where the browser puts a press while a view transition runs, however late.
    await userEvent.click(document.documentElement);
    expect(dialog()).toHaveAttribute("data-open");
    await userEvent.click(overlay as Element);
    await waitFor(() => expect(dialog()).toBeNull());
  });
});

describe("after the clone", () => {
  it.each([
    ["a pull request", PR],
    ["nothing more", link()],
  ])(
    "focus goes back to no field, which is another repository's now: %s",
    async (_n, request) => {
      await asked(request);
      await pressClone();
      await closed();
      expect(st().repoPath).toBe(CLONED);
      // The dialog hands focus back to the field first.
      await waitFor(() => expect(document.body).toHaveFocus());
    },
  );

  it.each([
    ["alone", PR],
    ["with a file, which isn't looked for", link({ pr: 214, filepath: FILE })],
  ])("a pull request opens in one navigation: %s", async (_n, request) => {
    const openRepo = vi.fn(st().openRepo);
    const openPr = vi.fn(st().openPr);
    useUiStore.setState({ openRepo, openPr });
    await asked(request);
    await pressClone();
    expect(openRepo).not.toHaveBeenCalled();
    expect(openPr).toHaveBeenCalledTimes(1);
    expect(st()).toMatchObject({
      repoPath: CLONED,
      repoName: "widgets",
      repoTab: "pulls",
      selectedPr: { kind: "remote", id: "214" },
    });
    expect(client.getQueryData(lensKey(CLONED))).toBe("origin");
    expect(recorded()).toEqual([CLONED]);
    expect(spoken()).toEqual(["Opened pull request #214 in widgets."]);
    await closed();
    expect(ran("link_file", "git_status")).toEqual([]);
    for (const spy of [info, success, error]) expect(said(spy)).toEqual([]);
  });

  it("a pull request opens when its repository can't be recorded", async () => {
    vi.mocked(addRecentRepo).mockRejectedValueOnce(new Error("read-only"));
    await asked(PR);
    await pressClone();
    expect(st().selectedPr).toEqual({ kind: "remote", id: "214" });
  });

  it("a branch is asked about, then the file is looked for", async () => {
    await asked(BRANCH_AND_FILE);
    await pressClone();
    await waitFor(() => expect(question()).toHaveFocus());
    expect(question()).toHaveAccessibleName("Switch to feat/a?");
    expect(st().repoPath).toBe(CLONED);
    expect(recorded()).toEqual([CLONED]);
    expect(spoken()).toEqual(["Opened widgets."]);
    expect(ran("link_file")).toEqual([]);
    expect(said(info)).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Stay on main" }));
    await flush();
    expect(ran("link_file")).toHaveLength(1);
    expect(said(info)).toEqual([FILE_THERE]);
    expect(useLinkQuestion.getState().asked).toBe(1);
  });

  it("a file is looked for, once", async () => {
    await asked(link({ filepath: FILE }));
    await pressClone();
    expect(ran("link_file")).toEqual([
      ["link_file", { repoPath: CLONED, filepath: FILE, reveal: false }],
    ]);
    expect(said(info)).toEqual([FILE_THERE]);
    await closed();
    expect(question()).toBeNull();
  });

  it("a link with nothing more only opens the repository", async () => {
    await asked(link());
    await pressClone();
    await closed();
    expect(st()).toMatchObject({ repoPath: CLONED, selectedPr: null });
    expect(question()).toBeNull();
    for (const spy of [info, success, error]) expect(said(spy)).toEqual([]);
  });

  it("follows the link again once its address is back", async () => {
    await asked(PR);
    retype("https://github.com/acme/other");
    retype(URL);
    await pressClone();
    expect(st().selectedPr).toEqual({ kind: "remote", id: "214" });
  });

  it("follows what was there at the press, and says so, whatever is edited since", async () => {
    const finish = await cloning(PR);
    const says = note()?.textContent;
    retype("https://github.com/acme/other");
    expect(note()?.textContent).toBe(says);
    await tab("GitHub");
    expect(note()?.textContent).toBe(says);
    await finish();
    expect(st().selectedPr).toEqual({ kind: "remote", id: "214" });
  });

  it("follows nothing for an address typed back during the run", async () => {
    await asked(PR);
    retype("https://github.com/acme/other");
    const finish = hold("clone_repo");
    await pressClone();
    retype(URL);
    expect(note()?.textContent).toBe(CHANGED);
    await finish();
    await expectPlainOpen();
  });
});

it.each([
  ["a pull request", PR],
  ["a branch and a file", BRANCH_AND_FILE],
  ["nothing more", link()],
])("a link's clone names its remote origin: %s", async (_name, request) => {
  await asked(request);
  await pressClone();
  expect(ran("clone_repo").map(([, args]) => args)).toEqual([
    {
      url: URL,
      parentDir: "C:/repos",
      dirName: null,
      recurseSubmodules: false,
      originRemote: true,
    },
  ]);
});

describe.each([
  ["a pull request", PR],
  ["a branch and a file", BRANCH_AND_FILE],
])("the clone goes on without %s", (_name, request) => {
  it("for another address", async () => {
    await asked(request);
    retype("https://github.com/acme/other");
    await pressClone();
    expect(ran("clone_repo")[0]?.[1]).toMatchObject({
      url: "https://github.com/acme/other",
      originRemote: false,
    });
    await expectPlainOpen();
    expect(said(success)).toEqual([]);
  });

  it("from another tab", async () => {
    h.repos = [
      { name: "mine", fullName: "me/mine", owner: "me", cloneUrl: "me/mine" },
    ] as Partial<ForgeRepo>[];
    await asked(request);
    await tab("GitHub");
    // jsdom lays nothing out, so the virtual list draws no row to click.
    fireEvent.keyDown(
      screen.getByRole("combobox", { name: "Filter your repositories" }),
      { key: "ArrowDown" },
    );
    await pressClone();
    expect(ran("forge_clone")).toHaveLength(1);
    await expectPlainOpen();
  });

  it.each([
    ["Escape", () => userEvent.keyboard("{Escape}")],
    [
      "Close",
      () => userEvent.click(screen.getByRole("button", { name: "Close" })),
    ],
  ])("when %s closed the dialog while it ran", async (_n, close) => {
    const finish = await cloning(request);
    await close();
    await waitFor(() => expect(dialog()).toBeNull());
    await finish();
    await expectPlainOpen();
    expect(said(success)).toEqual([]);
  });

  it("when the dialog was closed while the clone was recorded", async () => {
    const finish = await cloning(request);
    const write = hold("recents");
    await finish();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    await write();
    await expectPlainOpen();
  });

  it("when another repository was opened since, and Open stays plain", async () => {
    const finish = await cloning(request);
    act(() => void claimRepoOpen());
    await finish();
    await expectOffered();
    await pressOpen();
    await expectPlainOpen();
  });

  it("when another dialog is open, and Open stays plain", async () => {
    const finish = await cloning(request);
    openDialog();
    await finish();
    await expectOffered();
    closeOtherDialogs();
    await pressOpen();
    await expectPlainOpen();
  });

  it("when another dialog opened while it was recorded", async () => {
    const finish = await cloning(request);
    const write = hold("recents");
    await finish();
    openDialog();
    await write();
    await expectOffered();
  });

  it.each<[string, () => void]>([
    ["another repository was opened", () => void claimRepoOpen()],
    ["the user went elsewhere", () => st().setRepoTab("history")],
  ])("when %s while it was recorded", async (_n, meanwhile) => {
    const finish = await cloning(request);
    const write = hold("recents");
    await finish();
    act(meanwhile);
    await write();
    await expectOffered();
  });

  it("when it failed, until a press that works", async () => {
    await asked(request);
    failing.add("clone_repo");
    await pressClone();
    expect(said(error)).toHaveLength(1);
    expect(st().repoPath).toBe(ALPHA);
    expectNoFollowUp();
    const says = note()?.textContent;
    expect(says).toContain("After the clone, GitDesktop");
    retype("https://github.com/acme/other");
    expect(note()?.textContent, "the fields count again").toBe(CHANGED);
    retype(URL);
    expect(note()?.textContent).toBe(says);
    failing.clear();
    await pressClone();
    expect(st().repoPath).toBe(CLONED);
    if (request.pr === null)
      await waitFor(() => expect(question()).toHaveFocus());
    else expect(st().selectedPr).toEqual({ kind: "remote", id: "214" });
  });
});

describe("a pull request's landing", () => {
  it("isn't refused by the clone's own dialog, still open", async () => {
    const open: boolean[] = [];
    vi.mocked(announceApp).mockImplementation(() => {
      open.push(dialog()?.hasAttribute("data-open") ?? false);
    });
    await asked(PR);
    await pressClone();
    expect(open).toEqual([true]);
    expect(st().selectedPr).toEqual({ kind: "remote", id: "214" });
    expect(said(info)).toEqual([]);
  });

  it("offers the clone when another dialog opened while it warmed up", async () => {
    const finish = await cloning(PR);
    const warmed = hold("warm");
    await finish();
    openDialog();
    await warmed();
    await expectOffered();
    closeOtherDialogs();
    await pressOpen();
    await expectPlainOpen();
  });

  it("offers the clone when that dialog was opened again meanwhile", async () => {
    const finish = await cloning(PR);
    const warmed = hold("warm");
    await finish();
    await waitFor(() => expect(dialog()).toBeNull());
    act(() => openByHand());
    await flush();
    await warmed();
    expectOfferedNow();
    expect(dialog()).toHaveAttribute("data-open");
  });

  it.each<[string, () => void]>([
    ["the user went elsewhere", () => st().setRepoTab("history")],
    ["another repository was opened", () => void claimRepoOpen()],
  ])("offers the clone when %s while it warmed up", async (_n, meanwhile) => {
    const finish = await cloning(PR);
    const warmed = hold("warm");
    await finish();
    expect(said(success)).toEqual([]);
    act(meanwhile);
    await warmed();
    await expectOffered();
    await pressOpen();
    await expectPlainOpen();
    expect(said(success), "once").toEqual(["Cloned widgets."]);
  });
});

describe("a switch that applies only after the dialog closed", () => {
  /** Clones, and returns what applies the switch. */
  async function cloned(request: LinkRequest) {
    const updates = holdSwitches();
    await asked(request);
    await pressClone();
    await waitFor(() => expect(dialog()).toBeNull());
    expect(st().repoPath).toBe(ALPHA);
    return async () => {
      act(() => updates[0]());
      await flush();
    };
  }

  it("brings the pull request", async () => {
    const apply = await cloned(PR);
    await apply();
    expect(st()).toMatchObject({
      repoPath: CLONED,
      selectedPr: { kind: "remote", id: "214" },
    });
  });

  it("brings the branch question", async () => {
    const apply = await cloned(BRANCH);
    await apply();
    expect(st().repoPath).toBe(CLONED);
    await waitFor(() => expect(question()).not.toBeNull());
  });

  describe.each([
    ["a pull request", PR],
    ["a branch and a file", BRANCH_AND_FILE],
    ["nothing more", link()],
  ])("opens nothing: %s", (_name, request) => {
    it.each<[string, () => void]>([
      ["a newer open claimed its place", () => void claimRepoOpen()],
      ["the user went elsewhere", () => st().setRepoTab("history")],
    ])("once %s, and offers the clone", async (_n, meanwhile) => {
      const apply = await cloned(request);
      act(meanwhile);
      expect(said(success)).toEqual([]);
      await apply();
      expectOfferedNow();
      Reflect.deleteProperty(document, "startViewTransition");
      await pressOpen();
      await expectPlainOpen();
      expect(said(success), "once").toEqual(["Cloned widgets."]);
    });

    it("once a newer open came, though it couldn't be recorded", async () => {
      vi.mocked(addRecentRepo).mockRejectedValueOnce(new Error("disk full"));
      const apply = await cloned(request);
      act(() => void claimRepoOpen());
      await apply();
      expect(said(success)).toEqual(["Cloned widgets."]);
      Reflect.deleteProperty(document, "startViewTransition");
      await pressOpen();
      await expectPlainOpen();
    });

    it("once a newer open came while Settings held the switch", async () => {
      const held: (() => void)[] = [];
      const finish = await cloning(request);
      act(() =>
        useUiStore.setState({
          view: "settings",
          settingsLeaveGuard: (resume) => void held.push(resume),
        }),
      );
      await finish();
      expect(held).toHaveLength(1);
      act(() => void claimRepoOpen());
      act(() => {
        useUiStore.setState({ settingsLeaveGuard: null });
        held[0]();
      });
      await expectOffered();
    });

    it("says nothing of the clone when it opened", async () => {
      const apply = await cloned(request);
      await apply();
      expect(st().repoPath).toBe(CLONED);
      expect(said(success)).toEqual([]);
    });

    it("once another dialog opened, and offers the clone", async () => {
      const apply = await cloned(request);
      openDialog();
      await apply();
      expectOfferedNow();
      closeOtherDialogs();
      Reflect.deleteProperty(document, "startViewTransition");
      await pressOpen();
      await expectPlainOpen();
    });
  });
});

describe.each([
  ["a pull request", PR],
  ["a branch and a file", BRANCH_AND_FILE],
  ["nothing more", link()],
])("after the user closed the clone's own dialog: %s", (_n, request) => {
  const closeDialog = async () => {
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
  };
  const CLOSED: [string, () => Promise<() => Promise<void>>][] = [
    ["while it cloned", () => requested(false)],
    ["while the clone was recorded", () => requested(true)],
  ];
  /** Clones, with that dialog closed meanwhile, and returns what applies the switch. */
  async function requested(isRecording: boolean) {
    const finish = await cloning(request);
    const updates = holdSwitches();
    if (isRecording) {
      const write = hold("recents");
      await finish();
      await closeDialog();
      await write();
    } else {
      await closeDialog();
      await finish();
    }
    expect(updates).toHaveLength(1);
    expect(st().repoPath).toBe(ALPHA);
    return async () => {
      act(() => updates[0]());
      await flush();
    };
  }

  describe.each(CLOSED)("%s", (_when, closed) => {
    it.each<[string, () => void]>([
      ["another repository was opened", () => void claimRepoOpen()],
      ["the user went elsewhere", () => st().setRepoTab("history")],
      ["another dialog opened", openDialog],
    ])("is dropped when %s, and offers the clone", async (_m, meanwhile) => {
      const apply = await closed();
      act(meanwhile);
      expect(said(success)).toEqual([]);
      await apply();
      expectOfferedNow();
      // Its own Open asks nothing: here it opens under that dialog.
      Reflect.deleteProperty(document, "startViewTransition");
      await pressOpen();
      await expectPlainOpen();
      expect(said(success), "once").toEqual(["Cloned widgets."]);
    });

    it("takes the focus off a text field", async () => {
      const apply = await closed();
      const field = screen.getByRole("textbox", { name: "behind" });
      await userEvent.type(field, "Fix the ");
      await apply();
      expect(st().repoPath).toBe(CLONED);
      expect(document.body).toHaveFocus();
      await userEvent.keyboard("parser");
      expect(field).toHaveValue("Fix the ");
    });

    it("leaves it there when the message's Open opens the clone", async () => {
      const apply = await closed();
      act(() => void claimRepoOpen());
      await apply();
      const field = screen.getByRole("textbox", { name: "behind" });
      field.focus();
      Reflect.deleteProperty(document, "startViewTransition");
      await pressOpen();
      await expectPlainOpen();
      expect(field).toHaveFocus();
    });

    it("opens the clone alone, without a word, when nothing came", async () => {
      const apply = await closed();
      await apply();
      await expectPlainOpen();
      expect(said(success)).toEqual([]);
    });
  });
});

it("leaves focus to the clone's own dialog while that is on screen", async () => {
  await asked(link());
  vi.advanceTimersByTime(EARLY);
  const fade = holdFade();
  holdCloseLimit();
  address().focus();
  await userEvent.keyboard("{Enter}");
  await flush();
  expect(st().repoPath).toBe(CLONED);
  expect(address(), "fading out").toHaveFocus();
  await fade();
  await closed();
  await waitFor(() => expect(document.body).toHaveFocus());
});

describe("Switch after the clone", () => {
  const WRITES = [
    "git_fetch_remote",
    "git_checkout_remote_branch",
    "git_switch_autostash",
  ];
  const wrote = () => ran(...WRITES).map(([cmd]) => cmd);
  const REFUSED =
    "Couldn't confirm that the origin remote is still acme/widgets, so nothing was checked out. Check the remote's address, then try again.";
  /** Up to the question, which has read what origin answers. */
  async function questioned() {
    await asked(BRANCH);
    await pressClone();
    await waitFor(() => expect(question()).toHaveFocus());
    expect(ran("repo_origin_path").map(([, args]) => args)).toEqual([
      { repoPath: CLONED, remote: "origin", fresh: true },
    ]);
  }
  const press = async (name: string) => {
    vi.advanceTimersByTime(EARLY);
    await userEvent.click(screen.getByRole("button", { name }));
    await flush();
  };
  const refusal = () =>
    within(question() as HTMLElement).getByRole("status").textContent;

  it.each([
    ["with a fetch", ["main"], WRITES.slice(0, 2)],
    ["without one", ["main", "feat/a"], WRITES.slice(1, 2)],
  ])(
    "goes on though the address was rewritten to another host, %s",
    async (_n, names, writes) => {
      remote = REWRITTEN;
      known = names;
      await questioned();
      await press("Switch");
      await waitFor(() => expect(question()).toBeNull());
      expect(wrote()).toEqual(writes);
    },
  );

  it("brings changes along there too", async () => {
    remote = REWRITTEN;
    known = ["main", "feat/a"];
    entries = [{ path: "new.txt" }];
    await questioned();
    await press("Switch");
    await screen.findByRole("button", { name: "Bring changes" });
    await press("Bring changes");
    expect(wrote()).toEqual(["git_checkout_remote_branch"]);
    expect(said(error)).toEqual([]);
  });

  it.each<[string, RepoOrigin | null]>([
    ["another repository", { ...REWRITTEN, path: "evil/widgets" }],
    ["the link's own address", GITHUB],
    ["unreadable", null],
  ])("refuses once that is %s", async (_n, now) => {
    remote = REWRITTEN;
    await questioned();
    remote = now;
    await press("Switch");
    expect(wrote()).toEqual([]);
    expect(refusal()).toBe(REFUSED);
  });

  it.each<[string, RepoOrigin, string[]]>([
    ["the link's address passes", GITHUB, WRITES.slice(0, 2)],
    ["another host doesn't", REWRITTEN, []],
  ])(
    "compares with the link when the first read failed: %s",
    async (_n, now, writes) => {
      remote = null;
      await questioned();
      remote = now;
      await press("Switch");
      expect(wrote()).toEqual(writes);
    },
  );
});

describe("the branch question after the clone", () => {
  const inFront = async () => {
    await waitFor(() => expect(question()).toHaveFocus());
    await frames();
    expect(question(), "still, some frames later").toHaveFocus();
    expect(said(info)).toEqual([]);
  };

  it("waits for the clone's dialog when the status answers first", async () => {
    const finish = await cloning(BRANCH);
    const faded = holdFade();
    const limit = holdCloseLimit();
    await finish();
    expect(ran("git_status")).toHaveLength(1);
    expect(limit.isWaiting()).toBe(true);
    expect(dialog(), "fading out").not.toBeNull();
    expect(question()).toBeNull();
    expect(said(info)).toEqual([]);
    await faded();
    await inFront();
    expect(dialog()).toBeNull();
  });

  it("comes when the status answers after that dialog is gone", async () => {
    const finish = await cloning(BRANCH);
    const read = hold("git_status");
    await finish();
    await closed();
    expect(question()).toBeNull();
    await read();
    await inFront();
  });

  it("isn't asked once the user went elsewhere while origin was read", async () => {
    const finish = await cloning(BRANCH);
    const read = hold("repo_origin_path");
    await finish();
    await closed();
    expect(ran("repo_origin_path")).toHaveLength(1);
    act(() => st().setRepoTab("history"));
    await read();
    expect(question()).toBeNull();
    expect(said(info)).toEqual([]);
  });

  it("gives way to a newer link that is still being taken", async () => {
    const finish = await cloning(BRANCH);
    const read = hold("git_status");
    await finish();
    await closed();
    const taken = hold("take_launch_request");
    const url = "https://github.com/acme/other";
    slot = { askedAt: Date.now(), request: link({ name: "other", url }) };
    act(() => h.emit?.());
    await read();
    expect(question()).toBeNull();
    await taken();
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(address()).toHaveValue(url);
    expect(question()).toBeNull();
    expect(said(info)).toEqual([]);
  });

  it("comes though that dialog never reports its end", async () => {
    const finish = await cloning(BRANCH);
    holdFade();
    const limit = holdCloseLimit();
    await finish();
    expect(question()).toBeNull();
    await limit.pass();
    await waitFor(() => expect(question()).not.toBeNull());
    expect(said(info)).toEqual([]);
  });

  it("isn't asked when that dialog was closed while its repository warmed up", async () => {
    const finish = await cloning(BRANCH);
    const warmed = hold("warm");
    await finish();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    await warmed();
    await expectPlainOpen();
  });

  it.each(["while it faded out", "once it was gone"])(
    "is refused when that dialog was opened again %s",
    async (when) => {
      const finish = await cloning(BRANCH);
      const read = hold("git_status");
      const faded = when === "while it faded out" ? holdFade() : null;
      const limit = holdCloseLimit();
      await finish();
      if (faded) await read();
      else await waitFor(() => expect(dialog()).toBeNull());
      act(() => openByHand());
      await flush();
      await read();
      await limit.pass();
      await waitFor(() => expect(said(info)).toEqual([DIALOG_REFUSAL]));
      expect(question()).toBeNull();
      expect(dialog()).toHaveAttribute("data-open");
    },
  );

  it.each([
    ["the user went elsewhere", () => st().setRepoTab("history")],
    ["another open came", () => void claimRepoOpen()],
  ])("is dropped when %s while that dialog closed", async (_n, meanwhile) => {
    const finish = await cloning(BRANCH);
    const faded = holdFade();
    const limit = holdCloseLimit();
    await finish();
    expect(limit.isWaiting()).toBe(true);
    act(meanwhile);
    await faded();
    await closed();
    expect(question()).toBeNull();
    expect(said(info)).toEqual([]);
  });
});
