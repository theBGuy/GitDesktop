import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useRef } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { CommitDetailView } from "@/features/history/CommitDetailView";
import {
  commitOnRemote,
  forgeCommitComments,
  forgeCommitDiff,
  forgeStatus,
  ghCommitAuthorAvatars,
  gitCommitDetails,
  gitCommitFileDiff,
  gitCommitFiles,
  gitLog,
  gitStatus,
  readRepoBranchRules,
} from "@/lib/git/api";
import {
  commitCommentsOptions,
  commitOnRemoteOptions,
  repoKeys,
} from "@/lib/git/queries";
import type {
  CommitCommentOut,
  CommitDetails,
  ForgeStatus,
  RepoStatus,
} from "@/lib/git/types";
import {
  dispatchAction,
  useEffectiveBindings,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  commitOnRemote: vi.fn(),
  forgeCommitComments: vi.fn(),
  forgeCommitDiff: vi.fn(),
  forgeStatus: vi.fn(),
  ghCommitAuthorAvatars: vi.fn(),
  gitCommitDetails: vi.fn(),
  gitCommitFileDiff: vi.fn(),
  gitCommitFiles: vi.fn(),
  gitLog: vi.fn(),
  gitStatus: vi.fn(),
  readRepoBranchRules: vi.fn(),
}));

vi.mock("@/features/diff/DiffSurfaceLazy", async () => {
  const { useReportPaneSettled } = await import(
    "@/features/diff/diff-pane-hold"
  );
  function DiffSurface() {
    useReportPaneSettled(true);
    return null;
  }
  return { DiffSurface, DiffContent: () => null };
});

function Host({ children }: { children: ReactNode }) {
  useHotkeysListener();
  const filter = useRef<HTMLInputElement>(null);
  useHotkeyAction("focus-filter", () => filter.current?.focus());
  const binding = useEffectiveBindings().get("focus-filter");
  return (
    <>
      <input ref={filter} aria-label="filter" />
      <span>{binding}</span>
      {children}
    </>
  );
}

const REPO = "/repo";
const FIRST = "abcdef0123".repeat(4);
const SECOND = `b${FIRST.slice(1)}`;
const ALL_ON = new Proxy({}, { get: () => true });
const details = (hash: string): CommitDetails => ({
  hash,
  subject: `subject ${hash.slice(0, 4)}`,
  body: "",
  author: "Ada",
  authorEmail: "ada@example.com",
  date: "2026-11-01T10:00:00Z",
  committerDate: "2026-11-01T10:00:00Z",
});
const WHOLE: CommitCommentOut = {
  id: "whole",
  author: "octo",
  body: "a whole-commit note",
  createdAt: "2026-01-01T00:00:00Z",
  viewerDidAuthor: false,
  path: null,
  line: null,
  startLine: null,
  position: null,
};
const list = () => screen.getByRole("group", { name: "Commit comments" });

async function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = (hash: string) => (
    <QueryClientProvider client={client}>
      <Host>
        <CommitDetailView repoPath={REPO} hash={hash} />
      </Host>
    </QueryClientProvider>
  );
  const result = render(view(FIRST));
  await screen.findByText("mod+f");
  const waitForComment = async (body: string) => {
    await screen.findByText(body);
    await waitFor(() => expect(client.isFetching()).toBe(0));
  };
  return {
    client,
    waitForComment,
    changeCommit: async () => {
      result.rerender(view(SECOND));
      await waitForComment("Next note.");
    },
  };
}

async function showComment() {
  const { waitForComment, changeCommit } = await mount();
  await waitForComment(WHOLE.body);
  return changeCommit;
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const openByAction = () =>
  act(() => {
    dispatchAction("find-in-page");
  });

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(highlightsSupported).mockReturnValue(true);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "gitlab",
    installed: true,
    authenticated: true,
    repo: "octo/repo",
    host: "gitlab.com",
    login: "octo",
    capabilities: ALL_ON,
    implemented: ALL_ON,
  } as unknown as ForgeStatus);
  vi.mocked(commitOnRemote).mockResolvedValue(true);
  vi.mocked(forgeCommitDiff).mockResolvedValue("");
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(ghCommitAuthorAvatars).mockResolvedValue([]);
  vi.mocked(gitLog).mockResolvedValue([]);
  vi.mocked(gitStatus).mockResolvedValue({
    branch: null,
    entries: [],
  } as unknown as RepoStatus);
  vi.mocked(gitCommitDetails).mockImplementation(async (_r, h) => details(h));
  vi.mocked(gitCommitFiles).mockResolvedValue([]);
  vi.mocked(gitCommitFileDiff).mockResolvedValue({
    filePath: "x",
    text: "",
    isBinary: false,
    isTruncated: false,
  });
  vi.mocked(forgeCommitComments).mockImplementation(async (_repo, sha) =>
    sha === FIRST ? [WHOLE] : [{ ...WHOLE, id: "next", body: "Next note." }],
  );
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
});

afterEach(() => {
  cleanup();
  resetFindStoreForTests();
  setPainterForTests(null);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("find in a commit's listed comments", () => {
  it("opens over a listed comment", async () => {
    await showComment();
    openByAction();
    await waitFor(() => expect(bar()).not.toBeNull());
  });

  it("draws the bar's row above the list", async () => {
    await showComment();
    openByAction();
    const search = await screen.findByRole("search", { name: "Find in page" });
    const row = search.parentElement;
    expect(row).toBe(list().parentElement?.firstElementChild);
    expect(row?.nextElementSibling).toBe(list());
  });

  it("opens on F3 pressed outside the pane", async () => {
    await showComment();
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "F3", code: "F3" });
    await waitFor(() => expect(bar()).not.toBeNull());
  });

  it("opens nothing on a commit with no comments", async () => {
    vi.mocked(forgeCommitComments).mockResolvedValueOnce([]);
    const { changeCommit } = await mount();
    await screen.findByText("No comments on this commit yet.");
    openByAction();
    expect(bar()).toBeNull();
    await changeCommit();
    openByAction();
    await waitFor(() => expect(bar()).not.toBeNull());
  });

  it("opens nothing while the comments are loading", async () => {
    let answer: () => void;
    const pending = new Promise<CommitCommentOut[]>((resolve) => {
      answer = () => resolve([WHOLE]);
    });
    vi.mocked(forgeCommitComments).mockReturnValueOnce(pending);
    const { waitForComment } = await mount();
    await screen.findByText(/Loading comments/);
    openByAction();
    expect(bar()).toBeNull();
    await act(async () => answer());
    await waitForComment(WHOLE.body);
    openByAction();
    await waitFor(() => expect(bar()).not.toBeNull());
  });

  it("closes when another commit is shown", async () => {
    const changeCommit = await showComment();
    openByAction();
    expect(bar()).not.toBeNull();
    await changeCommit();
    expect(bar()).toBeNull();
  });

  it("closes on a scope key change between cached commits", async () => {
    const { client, waitForComment, changeCommit } = await mount();
    await waitForComment(WHOLE.body);
    // A placeholder detail, file list or remote verdict also disables find.
    client.setQueryData(repoKeys.commitDetails(REPO, SECOND), details(SECOND));
    client.setQueryData(repoKeys.commitFiles(REPO, SECOND), []);
    await Promise.all([
      client.fetchQuery(commitOnRemoteOptions(REPO, SECOND)),
      client.fetchQuery(commitCommentsOptions(REPO, SECOND, "origin")),
    ]);
    openByAction();
    expect(bar()).not.toBeNull();
    await changeCommit();
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("closes on Escape pressed in the pane", async () => {
    await showComment();
    openByAction();
    expect(bar()).not.toBeNull();
    const control = list();
    act(() => control.focus());
    expect(document.activeElement).toBe(control);
    fireEvent.keyDown(control, { key: "Escape", code: "Escape" });
    expect(bar()).toBeNull();
  });

  it("opens on the filter chord pressed in the pane", async () => {
    await showComment();
    const user = userEvent.setup();
    const chord = "{Control>}f{/Control}";
    act(() => list().focus());
    await user.keyboard(chord);
    expect(bar()).not.toBeNull();
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement).toBe(document.body);
    await user.keyboard(chord);
    expect(document.activeElement).toBe(screen.getByLabelText("filter"));
    expect(bar()).toBeNull();
  });
});
