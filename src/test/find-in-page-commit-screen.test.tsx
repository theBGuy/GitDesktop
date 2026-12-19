import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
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
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { CommitDetailView } from "@/features/history/CommitDetailView";
import {
  commitOnRemote,
  type FileBytes,
  forgeCommitComments,
  forgeCommitDiff,
  forgeStatus,
  ghCommitAuthorAvatars,
  gitCommitDetails,
  gitCommitFileDiff,
  gitCommitFiles,
  gitFileBase64,
  gitLog,
  gitStatus,
  readRepoBranchRules,
} from "@/lib/git/api";
import type {
  CommitCommentOut,
  ForgeStatus,
  RepoStatus,
} from "@/lib/git/types";
import { dispatchShortcut } from "@/lib/hotkeys/dispatch-shortcut";
import { getAvailableSnapshot } from "@/lib/hotkeys/handler-registry";
import { useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { stubCanvas } from "./canvas-stub";
import { unmockedCommands } from "./setup";

// The real commit screen: CommitDetailView with the real DiffContent rows, the
// harness `diff-drawn-report.test.tsx` uses.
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
  gitFileBase64: vi.fn(),
  gitLog: vi.fn(),
  gitStatus: vi.fn(),
  readRepoBranchRules: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, null],
}));
vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));
// Windows stays off, so the native find-key guard never prevents a chord.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return false;
  },
  get isMac() {
    return false;
  },
}));

Element.prototype.scrollIntoView = vi.fn();

const COMMIT = "abcdef0123".repeat(4);
const CODE = `diff --git a/n.txt b/n.txt\nindex 1111aaa..2222bbb 100644\n--- a/n.txt\n+++ b/n.txt\n@@ -1,3 +1,3 @@\n a\n-zzcode\n+zzcode two\n c\n`;
const MOD_F = "{Control>}f{/Control}";
const bytes = (s: string): FileBytes => ({
  base64: btoa(s),
  mime: null,
  tooLarge: false,
  size: s.length,
});

const comment = (
  id: string,
  body: string,
  at: { path: string; line: number } | null,
): CommitCommentOut => ({
  id,
  author: "octo",
  body,
  createdAt: "2026-11-01T10:00:00Z",
  viewerDidAuthor: false,
  path: at?.path ?? null,
  line: at?.line ?? null,
  startLine: null,
  position: null,
});
const INLINE = comment("c-inline", "shared zzinline words", {
  path: "n.txt",
  line: 2,
});
const LISTED = comment("c-listed", "shared zzlisted words, shared again", null);

function Host({ children }: { children: ReactNode }) {
  useHotkeysListener();
  return children;
}

function renderCommit() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(DEFAULT_SETTINGS));
  render(
    <QueryClientProvider client={client}>
      <Host>
        <CommitDetailView repoPath="/repo" hash={COMMIT} />
      </Host>
    </QueryClientProvider>,
  );
  return client;
}

const bars = () => screen.queryAllByRole("search", { name: "Find in page" });
const list = () => screen.getByRole("group", { name: "Commit comments" });
/** The listed comments' pane: the list and the bar row above it. */
const listPane = () => list().parentElement as HTMLElement;
const inListPane = (el: Element) => listPane().contains(el);
const inline = () =>
  screen.getByText(INLINE.body).closest<HTMLElement>("[data-diff-anchor]");
const fileRow = () =>
  document.querySelector<HTMLElement>('[data-path="n.txt"]') as HTMLElement;
const railField = () =>
  screen.getByRole("textbox", { name: "Filter changed files" });
const available = () => getAvailableSnapshot().has("find-in-page");
const fieldOf = (bar: HTMLElement) =>
  within(bar).getByRole("textbox", { name: "Find" });
const statusOf = (bar: HTMLElement) => within(bar).getByRole("status");

function findInPage() {
  act(() => {
    dispatchShortcut("find-in-page");
  });
}

async function press(on: HTMLElement, text: string) {
  act(() => on.focus());
  await userEvent.setup().keyboard(text);
}

async function search(bar: HTMLElement, text: string) {
  const user = userEvent.setup();
  await user.clear(fieldOf(bar));
  await user.type(fieldOf(bar), text);
}

/** Waits until the inline comment's row and the listed comment are drawn. */
async function settled() {
  await waitFor(() => expect(screen.queryByText(LISTED.body)).not.toBeNull(), {
    timeout: 10_000,
  });
  await waitFor(() => expect(inline()).not.toBeNull(), { timeout: 10_000 });
  await waitFor(() => expect(available()).toBe(true));
}

beforeAll(stubCanvas);
beforeEach(() => {
  unmockedCommands.length = 0;
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "gitlab",
    installed: true,
    authenticated: true,
    repo: "octo/repo",
    host: "gitlab.com",
    login: "octo",
    capabilities: new Proxy({}, { get: () => true }),
    implemented: new Proxy({}, { get: () => true }),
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
  vi.mocked(gitCommitDetails).mockResolvedValue({
    hash: COMMIT,
    subject: "Edit notes",
    body: "",
    author: "Ada",
    authorEmail: "ada@example.com",
    date: "2026-11-01T10:00:00Z",
    committerDate: "2026-11-01T10:00:00Z",
  });
  vi.mocked(gitCommitFiles).mockResolvedValue([
    { path: "n.txt", added: 1, deleted: 1, isBinary: false, binaryKind: null },
  ]);
  vi.mocked(gitCommitFileDiff).mockImplementation(async (_r, _h, path) => ({
    filePath: path,
    text: CODE,
    isBinary: false,
    isTruncated: false,
  }));
  // Content mode reads both sides of the file.
  vi.mocked(gitFileBase64).mockImplementation(async (_r, rev) =>
    bytes(rev === COMMIT ? "a\nzzcode two\nc\n" : "a\nzzcode\nc\n"),
  );
  vi.mocked(forgeCommitComments).mockResolvedValue([INLINE, LISTED]);
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
});
afterEach(() => {
  cleanup();
  resetFindStoreForTests();
  setPainterForTests(null);
  vi.clearAllMocks();
  expect(unmockedCommands).toEqual([]);
});

describe("find on the real commit screen, listed comments beside the diff pane", () => {
  it("opens the diff pane's bar from the file list, counting the inline comment only", async () => {
    renderCommit();
    await settled();
    act(() => fileRow().focus());
    findInPage();
    const [bar] = bars();
    expect(bars()).toHaveLength(1);
    expect(inListPane(bar)).toBe(false);
    await search(bar, "shared");
    await waitFor(() => expect(statusOf(bar)).toHaveTextContent("1 of 1"));
    await search(bar, "zzlisted");
    await waitFor(() => expect(statusOf(bar)).toHaveTextContent("No matches"));
    await search(bar, "zzcode");
    await waitFor(() => expect(statusOf(bar)).toHaveTextContent("No matches"));
  }, 30_000);

  it("opens the listed pane's bar from inside it, counting the listed comment only", async () => {
    renderCommit();
    await settled();
    const listedText = screen.getByText(LISTED.body);
    const focusable =
      listedText.closest<HTMLElement>("[tabindex]") ?? (list() as HTMLElement);
    act(() => focusable.focus());
    expect(listPane().contains(document.activeElement)).toBe(true);
    findInPage();
    const [bar] = bars();
    expect(bars()).toHaveLength(1);
    expect(inListPane(bar)).toBe(true);
    await search(bar, "shared");
    await waitFor(() => expect(statusOf(bar)).toHaveTextContent("1 of 2"));
    await search(bar, "zzinline");
    await waitFor(() => expect(statusOf(bar)).toHaveTextContent("No matches"));
  }, 30_000);

  it("keeps every route on the listed pane's open bar with focus in the file list", async () => {
    renderCommit();
    await settled();
    act(() => list().focus());
    findInPage();
    const [bar] = bars();
    expect(inListPane(bar)).toBe(true);
    await search(bar, "shared");
    await waitFor(() => expect(statusOf(bar)).toHaveTextContent("1 of 2"));
    act(() => fileRow().focus());
    findInPage();
    expect(bars()).toEqual([bar]);
    expect(document.activeElement).toBe(fieldOf(bar));
    // A key ends the bar's opening-focus hold, which would otherwise take the
    // row's focus back to the field before the press lands.
    await userEvent.setup().keyboard("{Shift}");
    await press(fileRow(), "{F3}");
    expect(document.activeElement).toBe(fileRow());
    expect(bars()).toEqual([bar]);
    expect(statusOf(bar)).toHaveTextContent("2 of 2");
    await press(fileRow(), "{Shift>}{F3}{/Shift}");
    expect(statusOf(bar)).toHaveTextContent("1 of 2");
    expect(bars()).toEqual([bar]);
    // The file filter's second press: the first focuses the filter.
    await press(fileRow(), MOD_F);
    expect(document.activeElement).toBe(railField());
    await userEvent.setup().keyboard(MOD_F);
    expect(bars()).toEqual([bar]);
    expect(document.activeElement).toBe(fieldOf(bar));
  }, 30_000);
});

describe("find on the real commit screen over code-only rows", () => {
  it("offers no find in Raw view and leaves the filter chord to the file filter", async () => {
    vi.mocked(forgeCommitComments).mockResolvedValue([]);
    renderCommit();
    await screen.findByText("No comments on this commit yet.", undefined, {
      timeout: 10_000,
    });
    await waitFor(() =>
      expect(document.querySelector("[data-line-new-num]")).not.toBeNull(),
    );
    expect(document.querySelector("[data-diff-anchor]")).toBeNull();
    expect(available()).toBe(false);
    const row = document.querySelector<HTMLElement>(
      "[data-line-new-num]",
    ) as HTMLElement;
    const pane = row.closest<HTMLElement>("[tabindex='-1']") ?? row;
    await press(pane, MOD_F);
    expect(bars()).toEqual([]);
    expect(document.activeElement).toBe(railField());
  }, 30_000);
});
