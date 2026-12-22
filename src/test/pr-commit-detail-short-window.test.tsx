import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { offlinePendingMessage } from "@/features/conversations/remote-section-state";
import { PrCommitDetail } from "@/features/pulls/PrCommitDetail";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
} from "@/lib/detail-column";
import {
  forgeCommitComments,
  forgeCommitFirstParent,
  forgePrCommitDiff,
  forgeStatus,
  gitObjectsPresent,
} from "@/lib/git/api";
import type { ForgeStatus, PrCommitOut } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { stubCanvas } from "./canvas-stub";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeCommitComments: vi.fn(),
  forgeCommitFirstParent: vi.fn(),
  forgePrCommitDiff: vi.fn(),
  forgeStatus: vi.fn(),
  gitObjectsPresent: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, null],
}));
// Records every edge reveal, the real one still running.
const reveals = vi.hoisted((): unknown[][] => []);
vi.mock("@/features/find/find-dom", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/features/find/find-dom")>();
  return {
    ...real,
    revealElementEdge: (...args: Parameters<typeof real.revealElementEdge>) => {
      reveals.push(args);
      real.revealElementEdge(...args);
    },
  };
});

Element.prototype.scrollIntoView = vi.fn();

beforeAll(stubCanvas);
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** Non-zero hex, so the oid-width guard never reads a zero run. */
const COMMIT = "abcdef0123".repeat(4);
const commit: PrCommitOut = {
  oid: COMMIT,
  headline: "Add a line",
  date: "2026-11-01T10:00:00Z",
  author: "Ada",
  messageBody: "",
};
/** A subject that wraps to many lines in a narrow pane. */
const LONG_SUBJECT = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
const ALL_ON = new Proxy({}, { get: () => true });
const classes = (el: Element | null | undefined) =>
  (el?.getAttribute("class") ?? "").split(/\s+/);

// The comments pane's 16rem floor is this host's opt-in (its column scrolls),
// as it is History's (commit-comments-pane-cap.test.tsx).
// jsdom lays nothing out, so this pins the class chain a real Chromium
// measured: on a 600 px window the composer's Comment button sat under the PR
// footer, and the comments list shrank below its own padding.
describe("the PR commit view on a short window", () => {
  // Control: start the rescue ref at the mount's frame; red: focus on <body>.
  // Control: land on the host's first button (Back); red: the host check.
  it("takes focus when it opens in place of the row that held it", async () => {
    vi.mocked(gitObjectsPresent).mockResolvedValue(false);
    vi.mocked(forgeCommitFirstParent).mockResolvedValue(null);
    vi.mocked(forgePrCommitDiff).mockResolvedValue("");
    vi.mocked(forgeCommitComments).mockResolvedValue([]);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
    const view = (drilled: boolean) => (
      <QueryClientProvider client={client}>
        {drilled ? (
          <PrCommitDetail
            repoPath="/repo"
            number={7}
            commit={commit}
            onBack={() => undefined}
            canCommentCommits={false}
            remoteLabel="GitHub"
            lens="origin"
          />
        ) : (
          <button type="button">Row</button>
        )}
      </QueryClientProvider>
    );
    // An arrow from a landed row opens the next commit and unmounts the row.
    const { rerender, container } = render(view(false));
    act(() => screen.getByRole("button", { name: "Row" }).focus());
    rerender(view(true));
    // The drill-in's own focus host, never Back or another control inside it.
    expect(document.activeElement).toBe(container.firstElementChild);
    client.clear();
  });

  // Control: give either arm a `contents` box in place of its floor; red: the class
  // assertion. The column scrolls past the arm's floor, so the centered placeholder
  // never shrinks under the header and paints over it.
  it.each([
    ["error", "Could not load this commit's changes"],
    ["offline", offlinePendingMessage("this commit's changes")],
  ] as const)(
    "keeps the %s arm on the content arm's floor below the header",
    async (arm, message) => {
      vi.mocked(gitObjectsPresent).mockResolvedValue(false);
      vi.mocked(forgeCommitFirstParent).mockResolvedValue(null);
      vi.mocked(forgeCommitComments).mockResolvedValue([]);
      if (arm === "error")
        vi.mocked(forgePrCommitDiff).mockRejectedValue(new Error("boom"));
      else vi.mocked(forgePrCommitDiff).mockResolvedValue("");
      if (arm === "offline") onlineManager.setOnline(false);
      try {
        const client = jumpClient();
        render(jumpView(client, { ...commit, headline: LONG_SUBJECT }));
        const text = await screen.findByText(message, undefined, {
          timeout: 10_000,
        });
        const column = columnOf(text);
        let body: HTMLElement = text;
        while (body.parentElement && body.parentElement !== column)
          body = body.parentElement;
        expect(body.parentElement).toBe(column);
        expect(classes(body)).toEqual(
          expect.arrayContaining(DETAIL_BODY_MIN_CLASS.split(" ")),
        );
        expect(body).not.toContainElement(
          screen.getByRole("heading", { level: 2 }),
        );
        client.clear();
      } finally {
        onlineManager.setOnline(true);
      }
    },
    30_000,
  );

  it("leaves focus that sits elsewhere when it opens", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => outside.focus());
    render(
      <QueryClientProvider client={client}>
        <PrCommitDetail
          repoPath="/repo"
          number={7}
          commit={commit}
          onBack={() => undefined}
          canCommentCommits={false}
          remoteLabel="GitHub"
          lens="origin"
        />
      </QueryClientProvider>,
    );
    expect(document.activeElement).toBe(outside);
    outside.remove();
    client.clear();
  });

  it("scrolls the diff-and-comments column instead of spilling the composer", async () => {
    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
    vi.mocked(forgeStatus).mockResolvedValue({
      provider: "github",
      installed: true,
      authenticated: true,
      repo: "octo/repo",
      host: "github.com",
      login: "octo",
      capabilities: ALL_ON,
      implemented: ALL_ON,
    } as unknown as ForgeStatus);
    vi.mocked(gitObjectsPresent).mockResolvedValue(false);
    vi.mocked(forgeCommitFirstParent).mockResolvedValue(null);
    vi.mocked(forgePrCommitDiff).mockResolvedValue(
      "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1,2 @@\n one\n+two\n",
    );
    vi.mocked(forgeCommitComments).mockResolvedValue([]);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
    render(
      <QueryClientProvider client={client}>
        <PrCommitDetail
          repoPath="/repo"
          number={7}
          commit={commit}
          onBack={() => undefined}
          canCommentCommits
          remoteLabel="GitHub"
          lens="origin"
        />
      </QueryClientProvider>,
    );
    const list = await waitFor(
      () => {
        const el = document.querySelector('[aria-label="Commit comments"]');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      },
      { timeout: 10_000 },
    );
    const pane = list.parentElement;
    const column = pane?.parentElement;
    // The one scroll region for the diff and the comments together.
    expect(column?.tagName).toBe("MAIN");
    expect(classes(column)).toEqual(
      expect.arrayContaining(["flex-1", "flex-col", "overflow-y-auto"]),
    );
    // Find's close lands focus here without a tab stop or a ring of its own.
    expect(column?.getAttribute("tabindex")).toBe("-1");
    expect(classes(column)).toContain("outline-none");
    // The diff keeps a usable floor instead of collapsing to a sliver.
    const diff = column?.firstElementChild;
    expect(classes(diff)).toEqual(
      expect.arrayContaining(["min-h-40", "flex-1"]),
    );
    expect(classes(diff)).not.toContain("min-h-0");
    // The pane's cap never drops below a list line plus the composer.
    expect(classes(pane)).toEqual(
      expect.arrayContaining(["max-h-[max(45%,16rem)]", "shrink-0"]),
    );
    expect(classes(pane)).not.toContain("max-h-[45%]");
    // The list keeps one line visible rather than shrinking into its padding.
    expect(classes(list)).toEqual(
      expect.arrayContaining(["min-h-10", "overflow-y-auto"]),
    );
    // The composer the short window spilled: its Comment button renders inside
    // the scroll column, so scrolling it reaches the button.
    const submit = await screen.findByRole("button", { name: "Comment" });
    expect(submit.closest("main")).toBe(column);
    client.clear();
  }, 30_000);

  it("caps a long subject at two lines that scroll, the whole subject kept and keyboard-reachable", async () => {
    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
    vi.mocked(forgeStatus).mockResolvedValue({
      provider: "github",
      installed: true,
      authenticated: true,
      repo: "octo/repo",
      host: "github.com",
      login: "octo",
      capabilities: ALL_ON,
      implemented: ALL_ON,
    } as unknown as ForgeStatus);
    vi.mocked(gitObjectsPresent).mockResolvedValue(false);
    vi.mocked(forgeCommitFirstParent).mockResolvedValue(null);
    vi.mocked(forgePrCommitDiff).mockResolvedValue(
      "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1,2 @@\n one\n+two\n",
    );
    vi.mocked(forgeCommitComments).mockResolvedValue([]);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
    render(
      <QueryClientProvider client={client}>
        <PrCommitDetail
          repoPath="/repo"
          number={7}
          commit={{ ...commit, headline: LONG_SUBJECT }}
          onBack={() => undefined}
          canCommentCommits={false}
          remoteLabel="GitHub"
          lens="origin"
        />
      </QueryClientProvider>,
    );
    const heading = screen.getByRole("heading", { level: 2 });
    expect(heading).toHaveTextContent(LONG_SUBJECT);
    // Two text-sm lines, then it scrolls, so the header above the diff and
    // comments column stays bounded however long the subject runs.
    expect(classes(heading)).toEqual(
      expect.arrayContaining([
        "max-h-10",
        "overflow-y-auto",
        "text-sm",
        "break-words",
      ]),
    );
    expect(heading).toHaveAttribute("tabindex", "0");
    // It sits in the header, outside the diff-and-comments scroller.
    expect(heading.closest("header")).not.toBeNull();
    expect(heading.closest("main")).toBeNull();
    client.clear();
  }, 30_000);

  it("keeps the subject and message scroll across a tab hide and show", async () => {
    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
    vi.mocked(forgeStatus).mockResolvedValue({
      provider: "github",
      installed: true,
      authenticated: true,
      repo: "octo/repo",
      host: "github.com",
      login: "octo",
      capabilities: ALL_ON,
      implemented: ALL_ON,
    } as unknown as ForgeStatus);
    vi.mocked(gitObjectsPresent).mockResolvedValue(false);
    vi.mocked(forgeCommitFirstParent).mockResolvedValue(null);
    vi.mocked(forgePrCommitDiff).mockResolvedValue(
      "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1,2 @@\n one\n+two\n",
    );
    vi.mocked(forgeCommitComments).mockResolvedValue([]);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
    const body = LONG_SUBJECT.replaceAll(" ", "\n");
    const shownCommit = {
      ...commit,
      headline: LONG_SUBJECT,
      messageBody: body,
    };
    // Inside a repository tab's panel, which a tab switch hides and shows.
    const view = (active: boolean) => (
      <QueryClientProvider client={client}>
        <TabPanel active={active}>
          <PrCommitDetail
            repoPath="/repo"
            number={7}
            commit={shownCommit}
            onBack={() => undefined}
            canCommentCommits={false}
            remoteLabel="GitHub"
            lens="origin"
          />
        </TabPanel>
      </QueryClientProvider>
    );
    const { rerender } = render(view(true));
    const scrollers = () => {
      const heading = screen.getByRole("heading", { level: 2 });
      const message = heading.parentElement?.querySelector("pre");
      expect(message).toHaveTextContent(body.split("\n")[0]);
      return [heading, message as HTMLElement];
    };
    // jsdom lays nothing out, so each scroller carries its own scroll offset.
    const shown = scrollers();
    for (const el of shown)
      Object.defineProperty(el, "scrollTop", { value: 30, writable: true });
    rerender(view(false));
    await act(async () => undefined);
    rerender(view(true));
    await act(async () => undefined);
    // The same nodes, at the scroll they were left at (toEqual compares DOM
    // nodes by structure, so identity is checked per node).
    const live = scrollers();
    for (const [i, el] of live.entries()) expect(el).toBe(shown[i]);
    expect(live.map((el) => el.scrollTop)).toEqual([30, 30]);
    client.clear();
  }, 30_000);

  // A tall header (two-line subject, long message) shared one floored box with
  // the rail and diff; scrolling header and arms as one column gives the rail
  // and diff their own floor below it.
  it("scrolls the header and the rail row as one column, the row on its own floor", async () => {
    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
    vi.mocked(forgeStatus).mockResolvedValue({
      provider: "github",
      installed: true,
      authenticated: true,
      repo: "octo/repo",
      host: "github.com",
      login: "octo",
      capabilities: ALL_ON,
      implemented: ALL_ON,
    } as unknown as ForgeStatus);
    vi.mocked(gitObjectsPresent).mockResolvedValue(false);
    vi.mocked(forgeCommitFirstParent).mockResolvedValue(null);
    vi.mocked(forgePrCommitDiff).mockResolvedValue(
      "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1,2 @@\n one\n+two\n",
    );
    vi.mocked(forgeCommitComments).mockResolvedValue([]);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
    const { container } = render(
      <QueryClientProvider client={client}>
        <PrCommitDetail
          repoPath="/repo"
          number={7}
          commit={{
            ...commit,
            headline: LONG_SUBJECT,
            messageBody: LONG_SUBJECT.replaceAll(" ", "\n"),
          }}
          onBack={() => undefined}
          canCommentCommits={false}
          remoteLabel="GitHub"
          lens="origin"
        />
      </QueryClientProvider>,
    );
    const rail = await waitFor(
      () => {
        const el = document.querySelector('[aria-label="Changed files"]');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      },
      { timeout: 10_000 },
    );
    const root = container.firstElementChild as HTMLElement;
    // The rail's filter status stays first in the drill-in's own host, then the
    // pinned back row, then the scrolling column.
    expect(root.children).toHaveLength(3);
    expect(root.children[0]).toHaveAttribute("data-file-filter-status");
    const column = root.children[2] as HTMLElement;
    expect(classes(column).sort()).toEqual(
      DETAIL_SCROLL_CLASS.split(" ").sort(),
    );
    const heading = screen.getByRole("heading", { level: 2 });
    const back = screen.getByRole("button", { name: "Back to commits" });
    for (const el of [heading, rail]) expect(column).toContainElement(el);
    // The way back never scrolls away: its row sits outside every scroll column
    // and never gives up height.
    const row = root.children[1] as HTMLElement;
    expect(row).toContainElement(back);
    expect(classes(row)).toEqual(
      expect.arrayContaining(["shrink-0", "border-b", "px-4", "py-2"]),
    );
    expect(back.closest(`.${DETAIL_SCROLL_CLASS.split(" ").join(".")}`)).toBe(
      null,
    );
    expect(back.closest("header")).toBeNull();
    // The rail's row sits in the column's floored body, the header above it.
    let body: HTMLElement = rail;
    while (body.parentElement && body.parentElement !== column)
      body = body.parentElement;
    expect(body.parentElement).toBe(column);
    expect(classes(body)).toEqual(
      expect.arrayContaining(DETAIL_BODY_MIN_CLASS.split(" ")),
    );
    expect(body).not.toContainElement(heading);
    expect(body).not.toContainElement(back);
    client.clear();
  }, 30_000);
  it("a comment's file link opens its file on the file's row and shows the diff", async () => {
    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
    vi.mocked(forgeStatus).mockResolvedValue({
      provider: "github",
      installed: true,
      authenticated: true,
      repo: "octo/repo",
      host: "github.com",
      login: "octo",
      capabilities: ALL_ON,
      implemented: ALL_ON,
    } as unknown as ForgeStatus);
    vi.mocked(gitObjectsPresent).mockResolvedValue(false);
    vi.mocked(forgeCommitFirstParent).mockResolvedValue(null);
    vi.mocked(forgePrCommitDiff).mockResolvedValue(
      [
        "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1,2 @@\n one\n+two\n",
        "diff --git a/g.txt b/g.txt\n--- a/g.txt\n+++ b/g.txt\n@@ -1 +1,2 @@\n one\n+two\n",
      ].join(""),
    );
    vi.mocked(forgeCommitComments).mockResolvedValue([
      {
        id: "line",
        author: "octo",
        body: "a line note",
        createdAt: "2026-01-01T00:00:00Z",
        viewerDidAuthor: false,
        path: "g.txt",
        line: 2,
        startLine: null,
        position: null,
      },
    ]);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
    render(
      <QueryClientProvider client={client}>
        <PrCommitDetail
          repoPath="/repo"
          number={7}
          commit={commit}
          onBack={() => undefined}
          canCommentCommits={false}
          remoteLabel="GitHub"
          lens="origin"
        />
      </QueryClientProvider>,
    );
    const link = await screen.findByTitle(
      /^Open g[.]txt.* in the diff$/,
      undefined,
      { timeout: 10_000 },
    );
    // jsdom applies no stylesheet: the column is the one vertical scroller,
    // so every reveal must stop at it.
    const column = columnOf(link);
    column.style.overflowY = "auto";
    reveals.length = 0;
    act(() => link.focus());
    act(() => link.click());
    // Like a rail pick: the picked file's row holds focus.
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-path")).toBe("g.txt"),
    );
    const row = document.activeElement as HTMLElement;
    expect(row.getAttribute("aria-current")).toBe("true");
    const diffBox = reveals.find(
      ([el, , edge]) =>
        edge === "start" &&
        el instanceof HTMLElement &&
        el.classList.contains("min-h-40"),
    );
    expect(diffBox).toBeDefined();
    expect(diffBox?.[1]).toBe(column);
    expect(reveals).toContainEqual([row, column, "start"]);
    client.clear();
  }, 30_000);

  // Control: drop the land callback's live commit check; red: the reveals.
  it("a file jump armed on one commit doesn't land once another commit shows", async () => {
    stubJumpReads();
    const client = jumpClient();
    // The other commit answered first, so the switch below paints at once.
    const { rerender } = render(jumpView(client, OTHER));
    await screen.findByRole("heading", { name: OTHER.headline });
    await waitFor(() =>
      expect(document.querySelector('[data-path="g.txt"]')).not.toBeNull(),
    );
    rerender(jumpView(client, commit));
    await screen.findByRole("heading", { name: commit.headline });
    const link = await jumpLink();
    reveals.length = 0;
    act(() => link.focus());
    act(() => link.click());
    // The pick committed and its frame is owed; the shown commit changes
    // before that frame.
    rerender(jumpView(client, OTHER));
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(reveals).toEqual([]);
    expect(document.activeElement?.getAttribute("data-path")).toBeNull();
    client.clear();
  }, 30_000);

  // Control: drop the axis from jumpKey and the commit's key; red: the
  // reveals.
  it.each([
    ["repository", { repoPath: "/repo-worktree" }],
    ["pull request", { number: 9 }],
  ] as const)(
    "a file jump armed in one %s doesn't land once another shows the same commit",
    async (_axis, other) => {
      stubJumpReads();
      const client = jumpClient();
      // The other view answered first, so the switch below paints at once.
      const { rerender } = render(jumpView(client, commit, other));
      await screen.findByRole("heading", { name: commit.headline });
      await waitFor(() =>
        expect(document.querySelector('[data-path="g.txt"]')).not.toBeNull(),
      );
      rerender(jumpView(client, commit));
      const link = await jumpLink();
      await waitFor(() =>
        expect(document.querySelector('[data-path="g.txt"]')).not.toBeNull(),
      );
      reveals.length = 0;
      act(() => link.focus());
      act(() => link.click());
      // The pick committed and its frame is owed; the other view, which keeps
      // the picked file, shows before that frame.
      rerender(jumpView(client, commit, other));
      await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
      expect(document.querySelector('[data-path="g.txt"]')).not.toBeNull();
      expect(reveals).toEqual([]);
      expect(document.activeElement?.getAttribute("data-path")).toBeNull();
      client.clear();
    },
    30_000,
  );

  // Control: reveal on a yielded claim (`if (!diff) return;`); red: the
  // reveals and the focus.
  it("a file jump the user moved on from before its frame moves no scroller", async () => {
    stubJumpReads();
    const client = jumpClient();
    render(jumpView(client, commit));
    const link = await jumpLink();
    await waitFor(() =>
      expect(document.querySelector('[data-path="g.txt"]')).not.toBeNull(),
    );
    reveals.length = 0;
    act(() => link.focus());
    act(() => link.click());
    // A press before the frame: the claim yields to it.
    const back = screen.getByRole("button", { name: "Back to commits" });
    fireEvent.pointerDown(back);
    act(() => back.focus());
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(reveals).toEqual([]);
    expect(document.activeElement).toBe(back);
    client.clear();
  }, 30_000);
});

const OTHER: PrCommitOut = {
  ...commit,
  oid: "bcdef01234".repeat(4),
  headline: "Fix another line",
};

/** The drill-in's own scrolling column around `el`. */
function columnOf(el: Element) {
  const column = el.closest(
    DETAIL_SCROLL_CLASS.split(" ")
      .map((c) => `.${CSS.escape(c)}`)
      .join(""),
  );
  expect(column).not.toBeNull();
  return column as HTMLElement;
}

/** Two files, and a line comment on g.txt whose link jumps to it. */
function stubJumpReads() {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    installed: true,
    authenticated: true,
    repo: "octo/repo",
    host: "github.com",
    login: "octo",
    capabilities: ALL_ON,
    implemented: ALL_ON,
  } as unknown as ForgeStatus);
  vi.mocked(gitObjectsPresent).mockResolvedValue(false);
  vi.mocked(forgeCommitFirstParent).mockResolvedValue(null);
  vi.mocked(forgePrCommitDiff).mockResolvedValue(
    [
      "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1,2 @@\n one\n+two\n",
      "diff --git a/g.txt b/g.txt\n--- a/g.txt\n+++ b/g.txt\n@@ -1 +1,2 @@\n one\n+two\n",
    ].join(""),
  );
  vi.mocked(forgeCommitComments).mockResolvedValue([
    {
      id: "line",
      author: "octo",
      body: "a line note",
      createdAt: "2026-01-01T00:00:00Z",
      viewerDidAuthor: false,
      path: "g.txt",
      line: 2,
      startLine: null,
      position: null,
    },
  ]);
}

function jumpClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
  return client;
}

const jumpView = (
  client: QueryClient,
  shown: PrCommitOut,
  { repoPath = "/repo", number = 7 } = {},
) => (
  <QueryClientProvider client={client}>
    <PrCommitDetail
      repoPath={repoPath}
      number={number}
      commit={shown}
      onBack={() => undefined}
      canCommentCommits={false}
      remoteLabel="GitHub"
      lens="origin"
    />
  </QueryClientProvider>
);

const jumpLink = () =>
  screen.findByTitle(/^Open g[.]txt.* in the diff$/, undefined, {
    timeout: 10_000,
  });
