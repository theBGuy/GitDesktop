import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CreateReleaseDialog } from "@/features/tags/CreateReleaseDialog";
import { createAiClient } from "@/lib/ai/client";
import { GENERATE_INPUT_WAIT_MS } from "@/lib/ai/generate-inputs";
import {
  forgeStatus,
  ghReleaseGenerateNotes,
  gitBranchAhead,
  gitBranches,
  gitListTags,
  gitRemoteBranches,
  gitStatus,
  gitWorkingLineStats,
  readRepoInstructions,
} from "@/lib/git/api";
import { tagListOptions } from "@/lib/git/queries";
import type { ForgeStatus } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (path: string) => path,
}));
vi.mock("@/lib/ai/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
// The shell reads no case needs answered stay held until afterEach settles them;
// the run's own inputs are driven per case.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitListTags: vi.fn(),
  ghReleaseGenerateNotes: vi.fn(),
  gitBranchAhead: vi.fn(),
  readRepoInstructions: vi.fn(),
  gitRecentCommits: vi.fn(async () => [{ subject: "recent work" }]),
  gitStatus: vi.fn(),
  gitWorkingLineStats: vi.fn(),
  gitBranches: vi.fn(),
  gitRemoteBranches: vi.fn(),
  forgeReleaseCreate: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const REPO = "C:/repo";
const forge = (provider: string) =>
  ({
    provider,
    installed: true,
    authenticated: true,
    repo: "me/project",
    host: provider === "gitlab" ? "gitlab.com" : "github.com",
    login: "me",
    capabilities: {},
    implemented: {},
  }) as unknown as ForgeStatus;
const TAGS = [{ name: "v1.0.0" }, { name: "v1.1.0" }];

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const macrotask = () => act(() => new Promise((r) => setTimeout(r, 0)));

// Reads a case leaves unanswered, each settled by afterEach so none outlives
// its test.
const held = new Set<(e: Error) => void>();
function heldRead<T>(): Promise<T> {
  return new Promise<T>((_, reject) => {
    const settle = (e: Error) => {
      held.delete(settle);
      reject(e);
    };
    held.add(settle);
  });
}

let prompts: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  prompts = [];
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  useUiStore.setState({ repoPath: REPO, selectedTag: null });
  vi.mocked(forgeStatus).mockResolvedValue(forge("github"));
  vi.mocked(gitListTags).mockResolvedValue(TAGS as never);
  vi.mocked(readRepoInstructions).mockResolvedValue(null);
  vi.mocked(gitStatus).mockImplementation(() => heldRead());
  vi.mocked(gitWorkingLineStats).mockImplementation(() => heldRead());
  vi.mocked(gitBranches).mockImplementation(() => heldRead());
  vi.mocked(gitRemoteBranches).mockImplementation(() => heldRead());
  vi.mocked(ghReleaseGenerateNotes).mockResolvedValue({
    body: "## What's Changed\n* thing",
    name: null,
  } as never);
  vi.mocked(gitBranchAhead).mockResolvedValue([
    { subject: "Add parser" },
    { subject: "Fix crash" },
  ] as never);
  vi.mocked(createAiClient).mockResolvedValue({
    stream: (req: { system?: string; prompt: string }) => {
      prompts.push(`${req.system ?? ""}\n${req.prompt}`);
      return (async function* () {
        yield "Release notes body";
      })();
    },
    testConnection: async () => ({ ok: true }),
  } as never);
});

afterEach(async () => {
  await act(async () => {
    for (const settle of [...held]) settle(new Error("test ended"));
  });
  expect(held.size).toBe(0);
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

let client = new QueryClient();

function mount() {
  const user = userEvent.setup();
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <CreateReleaseDialog
        repoPath={REPO}
        open
        onOpenChange={() => undefined}
      />
    </QueryClientProvider>,
  );
  return user;
}

const titleBox = () =>
  screen.getByRole("textbox", { name: "Title (optional)" });
const menuTrigger = () =>
  screen.getByRole("button", { name: /Generate notes/ });

function typeTag(tag: string) {
  fireEvent.change(screen.getByRole("combobox", { name: "Tag" }), {
    target: { value: tag },
  });
}

type Route = "menu" | "chord";

async function press(user: ReturnType<typeof userEvent.setup>, how: Route) {
  if (how === "menu") {
    await user.click(menuTrigger());
    await user.click(
      await screen.findByRole("menuitem", { name: /Summarize with AI/ }),
    );
  } else {
    act(() => titleBox().focus());
    await user.keyboard("{Control>}g{/Control}");
  }
}

describe("release notes: the tag list and provider are read inside the run (T5)", () => {
  async function waitsForTagList(how: Route) {
    const list = deferred<typeof TAGS>();
    vi.mocked(gitListTags).mockReturnValue(list.promise as never);
    const user = mount();
    await waitFor(() => expect(forgeStatus).toHaveBeenCalled());
    typeTag("v1.1.0");
    await press(user, how);
    await waitFor(() => expect(readRepoInstructions).toHaveBeenCalled());
    await macrotask();
    // A1
    expect(ghReleaseGenerateNotes).not.toHaveBeenCalled();
    expect(gitBranchAhead).not.toHaveBeenCalled();
    await act(async () => list.resolve(TAGS));
    await waitFor(() => expect(prompts).toHaveLength(1));
    // A2
    expect(ghReleaseGenerateNotes).toHaveBeenCalledWith(
      REPO,
      "v1.1.0",
      "v1.1.0",
      "v1.0.0",
    );
  }

  // Control `t5-presstime`: return press-time values without awaiting the
  // list; first failure A1.
  it.each<Route>(["menu", "chord"])(
    "waits for a pending tag list before reading the range (a, %s)",
    waitsForTagList,
  );

  async function readsProviderLate(how: Route) {
    const status = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(status.promise);
    const user = mount();
    await waitFor(() => expect(gitListTags).toHaveBeenCalled());
    typeTag("v1.1.0");
    await press(user, how);
    await waitFor(() => expect(readRepoInstructions).toHaveBeenCalled());
    await macrotask();
    await act(async () => status.resolve(forge("gitlab")));
    await waitFor(() => expect(prompts).toHaveLength(1));
    expect(ghReleaseGenerateNotes).not.toHaveBeenCalled();
    expect(prompts[0]).toContain("## Commits in this release");
    expect(prompts[0]).toContain("Add parser");
  }

  // Control `t5-isgithub`: a press-time `isGitHub`; first failure the
  // never-called assertion.
  it.each<Route>(["menu", "chord"])(
    "reads the provider once it answers (b, %s)",
    readsProviderLate,
  );

  async function runsAtOnceOnFailedList(how: Route) {
    vi.mocked(gitListTags).mockRejectedValue(new Error("git failed"));
    const user = mount();
    await waitFor(() => expect(forgeStatus).toHaveBeenCalled());
    await waitFor(() => expect(gitListTags).toHaveBeenCalled());
    typeTag("v1.1.0");
    await press(user, how);
    // Well inside the bound: an errored list answers at once.
    await waitFor(() => expect(prompts).toHaveLength(1), {
      timeout: GENERATE_INPUT_WAIT_MS / 5,
    });
    expect(ghReleaseGenerateNotes).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ghReleaseGenerateNotes).mock.calls[0]?.[3]).toBe("");
  }

  // Control: make an errored tag list wait out the bound in the resolver; first
  // failure the prompt waitFor.
  it.each<Route>(["menu", "chord"])(
    "runs with today's values at once when the tag list fails (c, %s)",
    runsAtOnceOnFailedList,
  );

  async function cancelsDuringWait(how: Route) {
    vi.mocked(gitListTags).mockImplementation(() => heldRead());
    const user = mount();
    await waitFor(() => expect(forgeStatus).toHaveBeenCalled());
    typeTag("v1.1.0");
    const before = screen.queryAllByRole("button", { name: "Cancel" });
    await press(user, how);
    await waitFor(() => expect(readRepoInstructions).toHaveBeenCalled());
    await macrotask();
    const stop = screen
      .getAllByRole("button", { name: "Cancel" })
      .find((b) => !before.includes(b));
    expect(stop).toBeDefined();
    await user.click(stop as HTMLElement);
    await waitFor(() => expect(menuTrigger()).toBeInTheDocument());
    await macrotask();
    expect(ghReleaseGenerateNotes).not.toHaveBeenCalled();
    expect(gitBranchAhead).not.toHaveBeenCalled();
    expect(createAiClient).not.toHaveBeenCalled();
    await user.click(menuTrigger());
    const item = await screen.findByRole("menuitem", {
      name: /Summarize with AI/,
    });
    expect(item).not.toHaveAttribute("aria-disabled", "true");
  }

  it.each<Route>(["menu", "chord"])(
    "leaves no read and no stream after Cancel during the wait (d, %s)",
    cancelsDuringWait,
  );
});

describe("release notes: a range edit during the run drops its notes", () => {
  const notesBox = () => screen.getByRole("textbox", { name: "Release notes" });

  /** A new tag with its target picker shown, the branch list answered. */
  async function mountNewTag() {
    vi.mocked(gitBranches).mockResolvedValue(
      ["main", "dev"].map((name) => ({ name })) as never,
    );
    const user = mount();
    await waitFor(() => expect(gitListTags).toHaveBeenCalled());
    typeTag("v2.0.0");
    fireEvent.blur(screen.getByRole("combobox", { name: "Tag" }));
    await screen.findByRole("button", { name: /Choose a target/ });
    return user;
  }

  /** Holds the run's own settings read, the AI run's first await. */
  function holdRunSettings() {
    const settings = deferred<typeof DEFAULT_SETTINGS>();
    vi.mocked(loadSettings).mockReturnValueOnce(settings.promise);
    return settings;
  }

  async function pickTarget(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: /Choose a target/ }));
    await user.click(await screen.findByRole("button", { name: "dev" }));
  }

  /** Past the stream and its settle. */
  async function runEnded() {
    await waitFor(() => expect(prompts).toHaveLength(1));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Generate notes/ }),
      ).toBeInTheDocument(),
    );
    await macrotask();
  }

  // The positive twin: with no edit the notes land, so A1 below reads a drop.
  it("keeps AI notes when the range stands", async () => {
    const user = await mountNewTag();
    await press(user, "menu");
    await waitFor(() => expect(notesBox()).toHaveValue("Release notes body"));
  });

  // Control: drop the target clause of `sameRunRange`; first failure A1.
  it("drops AI notes after a target pick", async () => {
    const user = await mountNewTag();
    const settings = holdRunSettings();
    await press(user, "menu");
    await pickTarget(user);
    await act(async () => settings.resolve(DEFAULT_SETTINGS));
    await runEnded();
    // A1
    expect(notesBox()).toHaveValue("");
  });

  // Control: drop the previous-tag clause of `sameRunRange`; first failure A1.
  it("drops AI notes after a previous-tag edit", async () => {
    const user = await mountNewTag();
    const settings = holdRunSettings();
    await press(user, "menu");
    fireEvent.change(screen.getByPlaceholderText("Automatic"), {
      target: { value: "v1.0.0" },
    });
    await act(async () => settings.resolve(DEFAULT_SETTINGS));
    await runEnded();
    // A1
    expect(notesBox()).toHaveValue("");
  });

  // Control: drop the target clause of `sameRunRange`; first failure A1.
  it("drops From-GitHub notes after a target pick", async () => {
    const notes = deferred<{ body: string; name: string | null }>();
    vi.mocked(ghReleaseGenerateNotes).mockReturnValue(notes.promise as never);
    const user = await mountNewTag();
    await user.click(menuTrigger());
    await user.click(
      await screen.findByRole("menuitem", { name: /From GitHub/ }),
    );
    await waitFor(() => expect(ghReleaseGenerateNotes).toHaveBeenCalled());
    await pickTarget(user);
    await act(async () =>
      notes.resolve({ body: "## What's Changed\n* thing", name: null }),
    );
    await macrotask();
    // A1
    expect(notesBox()).toHaveValue("");
  });

  /** Moves the cached tag list as a refresh would, adding `name`. Beside
   *  v1.0.0 and v1.1.0, v1.2.0 becomes v2.0.0's automatic previous tag and
   *  v0.9.0 leaves it where it was. */
  function refreshTags(name: string) {
    act(() => {
      client.setQueryData(tagListOptions(REPO).queryKey, [...TAGS, { name }]);
    });
  }

  /** A stream that answers only once released. */
  function holdStream() {
    const gate = deferred<void>();
    vi.mocked(createAiClient).mockResolvedValue({
      stream: (req: { system?: string; prompt: string }) => {
        prompts.push(`${req.system ?? ""}\n${req.prompt}`);
        return (async function* () {
          await gate.promise;
          yield "Release notes body";
        })();
      },
      testConnection: async () => ({ ok: true }),
    } as never);
    return gate;
  }

  async function aiAcrossRefresh(added: string) {
    const gate = holdStream();
    const user = await mountNewTag();
    await press(user, "menu");
    await waitFor(() => expect(prompts).toHaveLength(1));
    refreshTags(added);
    await act(async () => gate.resolve());
    await runEnded();
  }

  // Control: drop the previous-tag clause of `sameRunRange`; first failure A1.
  it("drops AI notes once a tag-list refresh moves the previous tag", async () => {
    await aiAcrossRefresh("v1.2.0");
    // A1
    expect(notesBox()).toHaveValue("");
  });

  it("keeps AI notes across a tag-list refresh that leaves the range", async () => {
    await aiAcrossRefresh("v0.9.0");
    expect(notesBox()).toHaveValue("Release notes body");
  });

  async function githubAcrossRefresh(added: string) {
    const notes = deferred<{ body: string; name: string | null }>();
    vi.mocked(ghReleaseGenerateNotes).mockReturnValue(notes.promise as never);
    const user = await mountNewTag();
    await user.click(menuTrigger());
    await user.click(
      await screen.findByRole("menuitem", { name: /From GitHub/ }),
    );
    await waitFor(() => expect(ghReleaseGenerateNotes).toHaveBeenCalled());
    // The request carried the range the dialog showed at the press.
    expect(vi.mocked(ghReleaseGenerateNotes).mock.calls[0]?.[3]).toBe("v1.1.0");
    refreshTags(added);
    await act(async () =>
      notes.resolve({ body: "## What's Changed\n* thing", name: null }),
    );
    await macrotask();
  }

  // Control: as above; first failure A1.
  it("drops From-GitHub notes once a tag-list refresh moves the previous tag", async () => {
    await githubAcrossRefresh("v1.2.0");
    // A1
    expect(notesBox()).toHaveValue("");
  });

  it("keeps From-GitHub notes across a tag-list refresh that leaves the range", async () => {
    await githubAcrossRefresh("v0.9.0");
    // They land in Preview, which hides the box from the accessibility tree.
    expect(
      screen.getByRole("textbox", { name: "Release notes", hidden: true }),
    ).toHaveValue("## What's Changed\n* thing");
  });
});
