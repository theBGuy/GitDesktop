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
import { type ReactNode, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeldFrame } from "@/components/held-frame";
import { useFileFilterStore } from "@/components/use-file-list-filter";
import type { FileVersion } from "@/features/files/view-offer";
import { CommitRangeView } from "@/features/history/CommitRangeView";
import {
  rangeCountLabel,
  rangeLines,
  rangeLineText,
} from "@/features/history/commit-range-copy";
import {
  type RangeDiff,
  rangeFileRevs,
} from "@/features/history/commit-range-revs";
import {
  CommandPalette,
  type PaletteOpener,
  readPaletteOpener,
} from "@/features/shortcuts/CommandPalette";
import {
  committedPathKind,
  forgeStatus,
  ghCommitAuthorAvatars,
  gitMergeBase,
  gitRangeFileDiff,
  gitRangeFiles,
  gitStatus,
} from "@/lib/git/api";
import { commitInHistoryOptions } from "@/lib/git/queries";
import type {
  ChangeKind,
  CommitGroup,
  CommitSummary,
  ForgeStatus,
  RangeFile,
  RepoStatus,
} from "@/lib/git/types";
import {
  dispatchShortcut,
  useAvailableActions,
  useHotkeyAction,
} from "@/lib/hotkeys/hotkeys";
import {
  type AppSettings,
  loadSettings,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { holdExitAnimations } from "./hold-exit-animations";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  committedPathKind: vi.fn(),
  forgeStatus: vi.fn(),
  ghCommitAuthorAvatars: vi.fn(),
  gitMergeBase: vi.fn(),
  gitRangeFileDiff: vi.fn(),
  gitRangeFiles: vi.fn(),
  gitStatus: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
  saveSettingsPatch: vi.fn(),
}));
// A wide row, so the rail is expanded and its field rendered.
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 900],
}));
// Prints what it was opened with.
vi.mock("@/features/files/FileViewerDialog", () => ({
  FileViewerDialog: ({
    path,
    version,
  }: {
    path: string;
    version: FileVersion;
  }) => (
    <div role="dialog" aria-label={`View ${path}`}>
      {JSON.stringify(version)}
    </div>
  ),
}));
vi.mock("@/features/history/BlameDialog", () => ({
  BlameDialog: ({ path, rev }: { path: string; rev?: string }) => (
    <div role="dialog" aria-label={`Blame ${path}`}>
      {rev}
    </div>
  ),
}));
// The stand-in pane names its file, its read, its revisions and any other prop,
// and shows the diff text it was handed.
vi.mock("@/features/diff/DiffSurfaceLazy", async () => {
  const { useReportPaneSettled } = await import(
    "@/features/diff/diff-pane-hold"
  );
  function DiffSurface({
    filePath,
    diff,
    repoPath: _repo,
    contentRevs,
    imageRevs,
    ...others
  }: {
    filePath: string;
    diff: { isEnabled: boolean; data?: { text: string } };
    repoPath: string;
    contentRevs?: { oldRev?: string; newRev?: string };
    imageRevs?: { old: string; new: string };
  }) {
    useReportPaneSettled(diff.data !== undefined);
    return (
      <pre
        data-open-file={filePath}
        data-read-enabled={diff.isEnabled}
        data-revs={JSON.stringify([
          contentRevs?.oldRev ?? null,
          contentRevs?.newRev ?? null,
          imageRevs?.old ?? null,
          imageRevs?.new ?? null,
        ])}
        data-others={Object.keys(others).join()}
      >
        {diff.data?.text}
      </pre>
    );
  }
  return { DiffSurface, DiffContent: DiffSurface };
});

Element.prototype.scrollIntoView = vi.fn();

const REPO = "/repo";
const DAY = 86_400_000;
/** A full id that starts with `head`: non-zero hex, as the oid guard reads. */
const oid = (head: string) => head + "abcdef1234".repeat(4).slice(head.length);
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const commit = (
  head: string,
  subject: string,
  days = 3,
  author = "Maya Chen",
): CommitSummary => ({
  hash: oid(head),
  subject,
  author,
  authorEmail: `${author.split(" ")[0].toLowerCase()}@example.com`,
  date: ago(days),
  committerDate: ago(days),
  tags: [],
  isMerge: false,
});
const NEWEST = commit("9be41d7", "Cap the ranking", 2);
const MIDDLE = commit("7d1e0b2", "Score word starts higher", 3);
const OLDEST = commit("5f83c06", "Merge the recent files", 5, "Tom Okafor");
const EXTRA_1 = commit("e02c9a4", "Remember the last ten files", 6);
const EXTRA_2 = commit("c40a9f1", "List recent files", 7);
const EXTRA_3 = commit("b1f0c2a", "Read the store once", 8);
const BASE = oid("a1b2c3d");
const HEAD = oid("d4e5f6a");

const group = (...commits: CommitSummary[]): CommitGroup => ({
  total: commits.length,
  commits,
});
const NONE = group();
const rangeOf = (over: Partial<RangeDiff> = {}): RangeDiff => ({
  kind: "range",
  from: BASE,
  to: NEWEST.hash,
  newest: NEWEST,
  oldest: OLDEST,
  selected: group(NEWEST, MIDDLE, OLDEST),
  notSelected: NONE,
  leftOut: NONE,
  authors: [
    { name: "Maya Chen", email: "maya@example.com" },
    { name: "Tom Okafor", email: "tom@example.com" },
  ],
  authorTotal: 2,
  ...over,
});
/** Another selection, which ends in another commit. */
const other = () =>
  rangeOf({
    to: MIDDLE.hash,
    newest: MIDDLE,
    selected: group(MIDDLE, OLDEST),
  });

const file = (path: string, kind: ChangeKind = "modified"): RangeFile => ({
  path,
  added: 2,
  deleted: 1,
  isBinary: false,
  binaryKind: null,
  kind,
});

/** The files each range serves, by its newest commit; a missing one never
 *  settles. */
let lists: Record<string, RangeFile[] | Promise<RangeFile[]>> = {};
let client: QueryClient;

function mount(range: RangeDiff, beside?: ReactNode) {
  // The host's shape: a focusable owner outside the frame a hold makes inert.
  const view = (r: RangeDiff, interactive: boolean) => (
    <QueryClientProvider client={client}>
      {beside}
      <div data-testid="pane" data-focus-rescue="" tabIndex={-1}>
        <HeldFrame holding={!interactive}>
          <CommitRangeView
            repoPath={REPO}
            range={r}
            filterSurface="history"
            interactive={interactive}
          />
        </HeldFrame>
      </div>
    </QueryClientProvider>
  );
  const utils = render(view(range, true));
  return {
    show: (r: RangeDiff, interactive = true) =>
      utils.rerender(view(r, interactive)),
  };
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));
const field = () =>
  screen.getByRole<HTMLInputElement>("textbox", {
    name: "Filter changed files",
  });
const rail = () => screen.getByRole("complementary");
const rendered = () =>
  Array.from(
    document.querySelectorAll<HTMLElement>("[data-path]"),
    (el) => el.dataset.path,
  );
const openPane = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-open-file]")).find(
    (el) => el.closest("[inert]") === null,
  );
const expectOpen = (path: string) =>
  waitFor(() => expect(openPane()?.dataset.openFile).toBe(path));
const header = () => document.querySelector("header");
const count = () => screen.getByRole("button", { name: /^\d+ commits$/ });
const list = () => screen.findByRole("dialog", { name: /^\d+ commits$/ });
/** The view's own focus host, inside the pane's frame. */
const host = () =>
  document.querySelector<HTMLElement>(
    '[data-testid="pane"] [tabindex="-1"].h-full',
  );
const notes = () =>
  Array.from(
    document.querySelectorAll('[class*="bg-muted/40"]'),
    (el) => el.textContent,
  );

beforeEach(() => {
  vi.clearAllMocks();
  unmockedCommands.length = 0;
  useFileFilterStore.setState({ texts: {} });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  lists = { [NEWEST.hash]: [file("src/a.ts"), file("src/b.ts")] };
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(saveSettingsMerged).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(saveSettingsPatch).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: null,
    capabilities: {},
    implemented: {},
  } as unknown as ForgeStatus);
  vi.mocked(ghCommitAuthorAvatars).mockResolvedValue([]);
  vi.mocked(committedPathKind).mockResolvedValue("file");
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { oid: HEAD, name: "main" },
    entries: [],
  } as unknown as RepoStatus);
  vi.mocked(gitMergeBase).mockResolvedValue({
    mergeBase: BASE,
    compareRev: HEAD,
  });
  vi.mocked(gitRangeFiles).mockImplementation(async (_dir, _from, to) => {
    const served = await lists[to ?? ""];
    return served ?? new Promise(() => undefined);
  });
  vi.mocked(gitRangeFileDiff).mockImplementation(
    async (_dir, _from, to, path) => ({
      filePath: path,
      isBinary: false,
      isTruncated: false,
      text: `${path} at ${to?.slice(0, 7)}`,
    }),
  );
});

afterEach(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("the header", () => {
  it("says how many commits, by whom, from the first to the last, and the totals", async () => {
    mount(rangeOf());
    await expectOpen("src/a.ts");
    expect(
      screen.getByRole("heading", { level: 2, name: "3 commits" }),
    ).toBeInTheDocument();
    expect(header()).toHaveTextContent(
      "Maya Chen, Tom Okafor•5f83c06 5 days ago to 9be41d7 2 days ago+4 -2",
    );
    expect(notes()).toEqual([]);
  });

  it("counts the commits in the diff, unselected ones included and left out ones not", async () => {
    mount(
      rangeOf({
        notSelected: group(EXTRA_1, EXTRA_2),
        leftOut: group(EXTRA_3),
      }),
    );
    await expectOpen("src/a.ts");
    expect(count()).toHaveTextContent("5 commits");
  });

  it("leaves out a date that isn't one", async () => {
    const undated = { ...OLDEST, date: "soon" };
    mount(rangeOf({ oldest: undated, selected: group(NEWEST, undated) }));
    await expectOpen("src/a.ts");
    expect(header()).toHaveTextContent("5f83c06 to 9be41d7 2 days ago");
    fireEvent.click(count());
    const [, row] = within(await list()).getAllByRole("listitem");
    expect(row.textContent).toBe("5f83c06Merge the recent filesTom Okafor");
  });

  it("names one author, and keeps the count of 37 more outside the cut text", async () => {
    const { show } = mount(
      rangeOf({
        authors: [{ name: "Ada", email: "ada@example.com" }],
        authorTotal: 1,
      }),
    );
    await expectOpen("src/a.ts");
    expect(header()).toHaveTextContent("Ada•5f83c06");
    expect(header()).not.toHaveTextContent("more");
    show(
      rangeOf({
        authors: ["Ana", "Ben", "Cyd"].map((name) => ({
          name: name.repeat(60),
          email: `${name}@example.com`,
        })),
        authorTotal: 40,
      }),
    );
    const tail = screen.getByText("and 37 more");
    expect(tail.closest(".truncate")).toBeNull();
    expect(tail).toHaveClass("shrink-0", "whitespace-pre");
  });
});

describe("the lines above the files", () => {
  it("names commits the diff has and the selection doesn't", async () => {
    mount(rangeOf({ notSelected: group(EXTRA_1, EXTRA_2) }));
    await expectOpen("src/a.ts");
    expect(notes()).toEqual([
      "Also in this diff, not selected: e02c9a4 Remember the last ten files, c40a9f1 List recent files",
    ]);
  });

  it("names selected commits the diff doesn't have", async () => {
    mount(rangeOf({ leftOut: group(EXTRA_3) }));
    await expectOpen("src/a.ts");
    expect(notes()).toEqual([
      "Selected, not in this diff: b1f0c2a Read the store once",
    ]);
  });

  it("both, over an empty diff too, with the text the helpers give a host", async () => {
    lists[NEWEST.hash] = [];
    const range = rangeOf({
      notSelected: group(EXTRA_1, EXTRA_2, EXTRA_3),
      leftOut: group(EXTRA_3),
    });
    mount(range);
    await screen.findByText("These commits add up to no changes.");
    expect(count()).toHaveTextContent(rangeCountLabel(range));
    expect(notes()).toEqual(rangeLines(range).map(rangeLineText));
    expect(notes()).toEqual([
      "Also in this diff, not selected: e02c9a4 Remember the last ten files, c40a9f1 List recent files and 1 more",
      "Selected, not in this diff: b1f0c2a Read the store once",
    ]);
  });

  // What the sizes do is measured in a browser; this holds the structure.
  it("each name is cut by itself, and how many more there are never is", async () => {
    const long = (head: string) => commit(head, "x".repeat(200));
    mount(
      rangeOf({
        notSelected: {
          total: 5000,
          commits: [long("e02c9a4"), long("c40a9f1")],
        },
      }),
    );
    await expectOpen("src/a.ts");
    const tail = screen.getByText("and 4998 more");
    expect(tail.closest(".truncate")).toBeNull();
    expect(tail).toHaveClass("shrink-0", "whitespace-pre");
    const names = Array.from(
      tail.parentElement?.querySelectorAll(".truncate") ?? [],
      (el) => el.textContent,
    );
    expect(names).toEqual([
      `e02c9a4 ${"x".repeat(200)}`,
      `c40a9f1 ${"x".repeat(200)}`,
    ]);
    // Each keeps a floor: its own width, or its id and a few letters.
    const floors = tail.parentElement?.querySelectorAll("[data-text]");
    expect(floors).toHaveLength(2);
    for (const floor of floors ?? [])
      expect(floor).toHaveClass(
        "max-w-[13ch]",
        "@max-xs/range-note:max-w-[10ch]",
      );
  });
});

describe("the count's list", () => {
  const headings = (popup: HTMLElement) =>
    within(popup)
      .queryAllByRole("heading")
      .map((h) => h.textContent);
  const rows = (popup: HTMLElement) =>
    within(popup)
      .getAllByRole("listitem")
      .map((li) => li.textContent);

  it("opens from the count, takes focus to scroll, and Escape gives it back", async () => {
    const user = userEvent.setup();
    mount(rangeOf());
    await expectOpen("src/a.ts");
    expect(count()).toHaveAttribute("aria-expanded", "false");
    await act(() => count().focus());
    await user.keyboard("{Enter}");
    const popup = await list();
    expect(count()).toHaveAttribute("aria-expanded", "true");
    expect(rows(popup)).toEqual([
      "9be41d7Cap the rankingMaya Chen, 2 days ago",
      "7d1e0b2Score word starts higherMaya Chen, 3 days ago",
      "5f83c06Merge the recent filesTom Okafor, 5 days ago",
    ]);
    expect(headings(popup)).toEqual([]);
    expect(popup.querySelector("button, a, [tabindex='0']")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(popup));
    expect(popup).toHaveClass("relative", "overflow-y-auto");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(count()).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(document.activeElement).toBe(count()));
  });

  it("groups the commits when the selection and the diff differ", async () => {
    mount(
      rangeOf({
        notSelected: { total: 5000, commits: [EXTRA_1, EXTRA_2, EXTRA_3] },
        leftOut: group(EXTRA_3),
      }),
    );
    await expectOpen("src/a.ts");
    fireEvent.click(count());
    const popup = await list();
    expect(headings(popup)).toEqual([
      "3 you selected",
      "5000 you didn't select",
      "1 you selected, not in this diff",
    ]);
    const unselected = within(popup).getByRole("list", {
      name: "5000 you didn't select",
    });
    expect(within(unselected).getAllByRole("listitem")).toHaveLength(3);
    expect(within(popup).getByText("and 4997 more")).toBeInTheDocument();
  });

  it.each([
    ["unselected ones", { notSelected: group(EXTRA_1) }, "1 you didn't select"],
    [
      "left out ones",
      { leftOut: group(EXTRA_3) },
      "1 you selected, not in this diff",
    ],
  ])(
    "draws no group for a kind there is none of: %s only",
    async (_name, over, text) => {
      mount(rangeOf(over));
      await expectOpen("src/a.ts");
      fireEvent.click(count());
      expect(headings(await list())).toEqual(["3 you selected", text]);
    },
  );

  it("closes when the host holds the view, for good, with focus on the pane", async () => {
    const { show } = mount(rangeOf());
    await expectOpen("src/a.ts");
    fireEvent.click(count());
    const popup = await list();
    await waitFor(() => expect(document.activeElement).toBe(popup));
    show(rangeOf(), false);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("pane")),
    );
    show(rangeOf());
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes when another range comes, with focus on the view", async () => {
    let land: (files: RangeFile[]) => void = () => undefined;
    lists[MIDDLE.hash] = new Promise((r) => {
      land = r;
    });
    const { show } = mount(rangeOf());
    await expectOpen("src/a.ts");
    fireEvent.click(count());
    const popup = await list();
    await waitFor(() => expect(document.activeElement).toBe(popup));
    show(other());
    expect(document.activeElement).toBe(host());
    await act(async () => land([file("src/c.ts")]));
    await expectOpen("src/c.ts");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(host());
  });
});

describe("the count's list, from the command palette", () => {
  const LABEL = "Show the commits in this diff";
  /** The palette as App wires it, beside a row of History's list. */
  function Palette() {
    const [open, setOpen] = useState(false);
    const openerRef = useRef<PaletteOpener | null>(null);
    useHotkeyAction("command-palette", () => {
      openerRef.current = readPaletteOpener();
      setOpen(true);
    });
    const live = useAvailableActions().has("list-diff-commits");
    return (
      <>
        <button type="button">a row in the list</button>
        <output data-testid="live">{String(live)}</output>
        <CommandPalette
          open={open}
          onOpenChange={setOpen}
          openerRef={openerRef}
        />
      </>
    );
  }
  const live = () => screen.getByTestId("live").textContent;

  it.each([
    ["a row of the list", true],
    ["nothing", false],
  ])(
    "opens with focus in it, kept as the palette goes, and Escape gives the count focus: opened from %s",
    async (_name, fromRow) => {
      const user = userEvent.setup();
      mount(rangeOf(), <Palette />);
      await expectOpen("src/a.ts");
      if (fromRow)
        act(() =>
          screen.getByRole("button", { name: "a row in the list" }).focus(),
        );
      act(() => void dispatchShortcut("command-palette"));
      const search = await screen.findByRole("textbox", {
        name: "Search commands",
      });
      await waitFor(() => expect(document.activeElement).toBe(search));
      await user.keyboard(LABEL);
      await screen.findByRole("button", { name: new RegExp(LABEL) });
      // The palette's popup outlives its close by its exit animation.
      const { release } = holdExitAnimations();
      await user.keyboard("{Enter}");
      const popup = await list();
      // Still fading: the case in which its focus return could reach the list.
      expect(search.isConnected).toBe(true);
      await act(async () => release());
      await waitFor(() => expect(search.isConnected).toBe(false));
      await act(() => new Promise((r) => setTimeout(r, 100)));
      expect(count()).toHaveAttribute("aria-expanded", "true");
      expect(document.activeElement).toBe(popup);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(popup.isConnected).toBe(false));
      await waitFor(() => expect(document.activeElement).toBe(count()));
    },
  );

  it("is offered only while the header is there and the view isn't held", async () => {
    let land: (files: RangeFile[]) => void = () => undefined;
    lists[NEWEST.hash] = new Promise((r) => {
      land = r;
    });
    const { show } = mount(rangeOf(), <Palette />);
    await screen.findByText("Loading these commits…");
    expect(live()).toBe("false");
    await act(async () => land([file("src/a.ts")]));
    await expectOpen("src/a.ts");
    expect(live()).toBe("true");
    show(rangeOf(), false);
    expect(live()).toBe("false");
    act(() => void dispatchShortcut("list-diff-commits"));
    show(rangeOf());
    expect(live()).toBe("true");
    expect(screen.queryByRole("dialog")).toBeNull();
    // An empty diff has its header too.
    lists[MIDDLE.hash] = [];
    show(other());
    await screen.findByText("These commits add up to no changes.");
    expect(live()).toBe("true");
  });

  it("isn't offered over a failed list", async () => {
    vi.mocked(gitRangeFiles).mockRejectedValueOnce({
      kind: "git",
      message: "bad object",
    });
    mount(rangeOf(), <Palette />);
    await screen.findByText("Could not load these commits");
    expect(live()).toBe("false");
  });
});

describe("a file's revisions", () => {
  const { to } = rangeOf();
  const both: (string | null)[] = [BASE, to, BASE, to];
  const EXPECTED: Record<ChangeKind, (string | null)[]> = {
    added: [null, to, BASE, to],
    deleted: [BASE, null, BASE, to],
    modified: both,
    renamed: both,
    copied: both,
    typechange: both,
    conflicted: both,
    untracked: both,
  };

  it.each(Object.entries(EXPECTED))(
    "%s: a side without the file has no content revision, an image keeps both",
    (kind, expected) => {
      const { contentRevs, imageRevs } = rangeFileRevs(
        rangeOf(),
        kind as ChangeKind,
      );
      expect([
        contentRevs.oldRev ?? null,
        contentRevs.newRev ?? null,
        imageRevs.old,
        imageRevs.new,
      ]).toEqual(expected);
    },
  );

  it("reach the pane for the row's own kind, a range from the first commit included", async () => {
    const user = userEvent.setup();
    lists[NEWEST.hash] = [
      file("added.png", "added"),
      file("gone.ts", "deleted"),
    ];
    const { show } = mount(rangeOf());
    await expectOpen("added.png");
    const revs = () => JSON.parse(openPane()?.dataset.revs ?? "[]");
    expect(revs()).toEqual(EXPECTED.added);
    // No line comments, no staging: the diff takes nothing else.
    expect(openPane()?.dataset.others).toBe("");
    await user.click(screen.getByRole("button", { name: /^gone\.ts/ }));
    await expectOpen("gone.ts");
    expect(revs()).toEqual(EXPECTED.deleted);

    show(rangeOf({ from: "" }));
    await expectOpen("added.png");
    expect(revs()).toEqual([null, to, `${OLDEST.hash}~1`, to]);
    expect(gitRangeFiles).toHaveBeenLastCalledWith(REPO, "", to);
    await waitFor(() =>
      expect(vi.mocked(gitRangeFileDiff).mock.lastCall?.slice(0, 4)).toEqual([
        REPO,
        "",
        to,
        "added.png",
      ]),
    );
  });
});

describe("the file list's states", () => {
  it("another range's files never show under this header, nor does their diff", async () => {
    let land: (files: RangeFile[]) => void = () => undefined;
    lists[MIDDLE.hash] = new Promise((r) => {
      land = r;
    });
    const { show } = mount(rangeOf());
    await expectOpen("src/a.ts");
    await act(() =>
      document.querySelector<HTMLElement>('[data-path="src/b.ts"]')?.focus(),
    );
    show(other());
    expect(rendered()).toEqual([]);
    expect(document.querySelector("[data-open-file]")).toBeNull();
    expect(header()).toBeNull();
    expect(screen.getByText("Loading these commits…")).toHaveAttribute(
      "role",
      "status",
    );
    expect(document.activeElement).toBe(host());
    await act(async () => land([file("src/c.ts")]));
    await expectOpen("src/c.ts");
    expect(rendered()).toEqual(["src/c.ts"]);
    expect(count()).toHaveTextContent("2 commits");
  });

  it("a range whose files are already read shows none of the last one's diff", async () => {
    const { show } = mount(rangeOf());
    await waitFor(() =>
      expect(openPane()).toHaveTextContent("src/a.ts at 9be41d7"),
    );
    client.setQueryData(
      ["repo", REPO, "range", BASE, MIDDLE.hash, "files"],
      [file("src/a.ts")],
    );
    let land: () => void = () => undefined;
    vi.mocked(gitRangeFileDiff).mockImplementation(
      (_dir, _from, to, path) =>
        new Promise((r) => {
          land = () =>
            r({
              filePath: path,
              isBinary: false,
              isTruncated: false,
              text: `${path} at ${to?.slice(0, 7)}`,
            });
        }),
    );
    show(other());
    expect(count()).toHaveTextContent("2 commits");
    expect(document.body).not.toHaveTextContent("src/a.ts at 9be41d7");
    await settle();
    expect(document.body).not.toHaveTextContent("src/a.ts at 9be41d7");
    expect(document.querySelector("main")).toHaveAttribute("aria-busy", "true");
    await act(async () => land());
    await waitFor(() =>
      expect(openPane()).toHaveTextContent("src/a.ts at 7d1e0b2"),
    );
  });

  it("only a list that answered empty says there are no changes", async () => {
    lists[NEWEST.hash] = [];
    const { show } = mount(rangeOf());
    await screen.findByText("These commits add up to no changes.");
    expect(header()).toHaveTextContent("3 commits");
    expect(screen.queryByRole("complementary")).toBeNull();
    show(other());
    expect(
      screen.queryByText("These commits add up to no changes."),
    ).toBeNull();
    expect(screen.getByText("Loading these commits…")).toBeInTheDocument();
  });

  it("a failed list says why, and Retry reads again with focus kept on the view", async () => {
    const user = userEvent.setup();
    vi.mocked(gitRangeFiles).mockRejectedValueOnce({
      kind: "git",
      message: "bad object",
    });
    mount(rangeOf());
    await screen.findByText("Could not load these commits");
    expect(header()).toBeNull();
    expect(screen.getByText(/bad object/)).toBeInTheDocument();
    let land: (files: RangeFile[]) => void = () => undefined;
    lists[NEWEST.hash] = new Promise((r) => {
      land = r;
    });
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Loading these commits…");
    expect(document.activeElement).toBe(host());
    await act(async () => land([file("src/a.ts")]));
    await expectOpen("src/a.ts");
    expect(gitRangeFiles).toHaveBeenCalledTimes(2);
  });

  it("a failed refresh keeps the rows under a notice", async () => {
    mount(rangeOf());
    await expectOpen("src/a.ts");
    vi.mocked(gitRangeFiles).mockRejectedValue({ kind: "git", message: "no" });
    await act(() =>
      client.refetchQueries({ queryKey: ["repo", REPO, "range"] }),
    );
    expect(await screen.findByRole("button", { name: /Retry/ })).toBeVisible();
    expect(rendered()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(count()).toHaveTextContent("3 commits");
  });
});

describe("the file menu", () => {
  it.each([
    ["in HEAD's history", NEWEST.hash, true],
    ["on another line of work", BASE, false],
  ])("a newest commit %s", async (_name, mergeBase, shown) => {
    vi.mocked(gitMergeBase).mockResolvedValue({ mergeBase, compareRev: HEAD });
    mount(rangeOf());
    await expectOpen("src/a.ts");
    // The menu reads at the right-click whether the commit is in this history: the
    // answer first, then the render that react-query's next task brings it to.
    const { queryKey } = commitInHistoryOptions(REPO, NEWEST.hash, HEAD);
    await waitFor(() => expect(client.getQueryData(queryKey)).toBe(shown));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    fireEvent.contextMenu(
      document.querySelector('[data-path="src/a.ts"]') as Element,
    );
    const blame = await screen.findByRole("menuitem", { name: "Blame…" });
    if (shown)
      await screen.findByRole("menuitem", { name: "Show in Explorer" });
    else expect(committedPathKind).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("menuitem", { name: "Show in Explorer" }) !== null,
    ).toBe(shown);
    fireEvent.click(blame);
    expect(
      await screen.findByRole("dialog", { name: "Blame src/a.ts" }),
    ).toHaveTextContent(NEWEST.hash);
  });

  it.each([
    ["the first commit's parent", BASE, BASE],
    ["nothing, from the repository's first commit", "", null],
  ])(
    "views a file at the newest commit, over %s",
    async (_name, from, olderRev) => {
      mount(rangeOf({ from }));
      await expectOpen("src/a.ts");
      fireEvent.contextMenu(
        document.querySelector('[data-path="src/a.ts"]') as Element,
      );
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "View file" }),
      );
      const dialog = await screen.findByRole("dialog", {
        name: "View src/a.ts",
      });
      expect(JSON.parse(dialog.textContent ?? "")).toEqual({
        rev: NEWEST.hash,
        olderRev,
        source: "local",
        deletedIn: "changes",
      });
    },
  );
});

describe("the file rail", () => {
  it("filters the rows, keeps the open file, and the arrows walk the matches", async () => {
    const user = userEvent.setup();
    lists[NEWEST.hash] = ["src/a.ts", "lib/b.ts", "src/c.md", "lib/d.ts"].map(
      (path) => file(path),
    );
    mount(rangeOf());
    await expectOpen("src/a.ts");
    await user.type(field(), "lib");
    expect(rendered()).toEqual(["lib/b.ts", "lib/d.ts"]);
    expect(openPane()?.dataset.openFile).toBe("src/a.ts");
    expect(openPane()?.dataset.readEnabled).toBe("true");
    expect(header()).toHaveTextContent("+8 -4");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toHaveAttribute("data-path", "lib/b.ts");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toHaveAttribute("data-path", "lib/d.ts");
    await expectOpen("lib/d.ts");
    expect(rail().querySelector("[aria-current]")).toHaveAttribute(
      "data-path",
      "lib/d.ts",
    );
  });

  it("folds in the tree, and switches back to the list", async () => {
    let stored: AppSettings = { ...DEFAULT_SETTINGS, fileListViewMode: "tree" };
    vi.mocked(loadSettings).mockImplementation(async () => stored);
    vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
      stored = { ...stored, ...patch };
      return stored;
    });
    lists[NEWEST.hash] = ["z.ts", "b/y.ts", "a/x.ts"].map((p) => file(p));
    const user = userEvent.setup();
    mount(rangeOf());
    await expectOpen("a/x.ts");
    const shown = () =>
      Array.from(
        rail().querySelectorAll<HTMLElement>("[data-tree-dir],[data-path]"),
        (el) => el.dataset.treeDir ?? el.dataset.path,
      );
    expect(shown()).toEqual(["a", "a/x.ts", "b", "b/y.ts", "z.ts"]);
    await act(() =>
      rail().querySelector<HTMLElement>('[data-tree-dir="a"]')?.focus(),
    );
    await user.keyboard("{ArrowLeft}");
    expect(shown()).toEqual(["a", "b", "b/y.ts", "z.ts"]);
    await user.click(
      screen.getByRole("button", { name: "Directory tree view" }),
    );
    await waitFor(() => expect(shown()).toEqual(["z.ts", "b/y.ts", "a/x.ts"]));
  });
});
