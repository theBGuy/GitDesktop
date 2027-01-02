// Where the focus goes when a dialog opened from a Changes row closes, with the row still there,
// moved or gone. The dialogs are the real ones, since the focus return under test is Base UI's: with
// the row gone it picks the control an earlier popup was opened from, anywhere in the app, so most
// cases open and close one first.
import { Popover } from "@base-ui/react/popover";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ViewedFile, ViewTarget } from "@/features/files/viewed-file";
import { ChangesPanel } from "@/features/repository/ChangesPanel";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  forgeStatus,
  getSecret,
  gitBlame,
  gitDefaultBranch,
  gitOpState,
  gitStashCount,
  gitStatus,
  gitWorkingLineStats,
} from "@/lib/git/api";
import type { FileEntry, RepoStatus } from "@/lib/git/types";
import { loadSettings, saveSettingsPatch } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  getSecret: vi.fn(),
  gitBlame: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitFileLog: vi.fn(async () => []),
  gitOpState: vi.fn(),
  gitStashCount: vi.fn(),
  gitStatus: vi.fn(),
  gitWorkingLineStats: vi.fn(),
}));
vi.mock("@/features/files/use-viewed-file", () => ({
  useViewedFile: (target: ViewTarget, enabled: boolean) =>
    useQuery({
      queryKey: ["viewed", target],
      enabled,
      queryFn: (): ViewedFile => ({
        kind: "text",
        text: {
          text: "one\n",
          lines: ["one"],
          lossy: false,
          encoding: "utf-8",
          bom: false,
        },
        size: 4,
        shown: { rev: target.rev, older: false },
      }),
    }),
}));
vi.mock("@/features/files/use-file-colors", () => ({
  useFileColors: ({ file }: { file: { lines: string[] } }) => ({
    runsFor: (index: number) => [{ text: file.lines[index] }],
  }),
}));

vi.setConfig({ testTimeout: 30_000 });
Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repos/demo";
const SETTINGS = { ...DEFAULT_SETTINGS, showSelectionHint: false };
const ID = "c3923d40c435babc76e203caa2a2fdc53257f12a";
const modified = (path: string): FileEntry => ({
  path,
  staged: null,
  unstaged: "modified",
});
const OTHERS = [modified("b.ts"), modified("c.ts")];
const START = [modified("a.ts"), ...OTHERS];

let entries: FileEntry[] = START;
let settings = SETTINGS;

beforeEach(() => {
  entries = START;
  settings = SETTINGS;
  vi.mocked(loadSettings).mockImplementation(async () => settings);
  vi.mocked(gitStatus).mockImplementation(
    async (): Promise<RepoStatus> => ({
      branch: { oid: ID } as RepoStatus["branch"],
      entries,
    }),
  );
  vi.mocked(forgeStatus).mockRejectedValue({ kind: "io", message: "offline" });
  vi.mocked(getSecret).mockResolvedValue(null);
  vi.mocked(gitDefaultBranch).mockResolvedValue(null);
  vi.mocked(gitOpState).mockResolvedValue({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  });
  vi.mocked(gitStashCount).mockResolvedValue(0);
  vi.mocked(gitWorkingLineStats).mockResolvedValue({
    staged: [],
    unstaged: [],
  });
  vi.mocked(gitBlame).mockResolvedValue([
    {
      lineNo: 1,
      hash: ID,
      author: "Ada",
      time: 1,
      summary: "first",
      content: "one",
    },
  ] as never);
  // A laid-out viewport (what the virtualizer reads), so the lists render rows.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(400);
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo", repoPath: REPO, repoTab: "changes" });
});
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
});

/** The panel in its tab, as the app holds it. */
function Changes() {
  const active = useUiStore((s) => s.repoTab === "changes");
  return (
    <TabPanel active={active}>
      <ChangesPanel repoPath={REPO} active={active} />
    </TabPanel>
  );
}

const rowAt = (key: string) =>
  document.querySelector<HTMLElement>(`[data-row="${key}"]`);
/** What holds the focus, by the name its own kind goes by. */
const focused = () => {
  const el = document.activeElement;
  if (el === null || el === document.body) return "nothing";
  return (
    el.getAttribute("data-row") ??
    (el.matches("span[tabindex='-1']:empty")
      ? "above the list"
      : el.textContent)
  );
};
/** Long enough for every later claim on the focus (`DIALOG_CLAIM_MS`) to have run. */
const settle = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 600)));

/** A wait looks every 100 ms whether the dialog still has the focus. Those looks are held back from
 *  now on, for a case to run ahead of any frame. */
function holdLooks() {
  const looks: (() => void)[] = [];
  const real = window.setTimeout.bind(window);
  vi.spyOn(window, "setTimeout").mockImplementation(((
    run: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms !== 100) return real(run, ms, ...rest);
    looks.push(run);
    return 0;
  }) as unknown as typeof window.setTimeout);
  return {
    held: () => looks.length,
    run: () => {
      for (const look of looks.splice(0)) look();
    },
  };
}

async function mount({ earlier }: { earlier: boolean }) {
  const user = userEvent.setup();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, settings);
  render(
    <QueryClientProvider client={client}>
      <Popover.Root>
        <Popover.Trigger>bell</Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner>
            <Popover.Popup aria-label="Earlier popup">
              <button type="button">in it</button>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      <Changes />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(rowAt("unstaged:a.ts")).not.toBeNull());
  if (earlier) {
    await user.click(screen.getByRole("button", { name: "bell" }));
    const popup = await screen.findByLabelText("Earlier popup");
    await waitFor(() => expect(popup).toContainElement(focusedElement()));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(popup).not.toBeInTheDocument());
  }
  /** Opens `name` from a row's menu and waits until the focus is in it. */
  const open = async (name: string, key = "unstaged:a.ts") => {
    const row = rowAt(key) as HTMLElement;
    act(() => row.focus());
    await user.pointer({ keys: "[MouseRight]", target: row });
    await user.click(await screen.findByRole("menuitem", { name }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toContainElement(focusedElement()));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    return dialog;
  };
  /** The next status read, behind the dialog. */
  const reads = async (next: FileEntry[]) => {
    entries = next;
    await act(async () => {
      await client.invalidateQueries();
    });
  };
  const closed = () =>
    waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  return { user, open, reads, closed };
}
const focusedElement = () => document.activeElement as HTMLElement | null;

const DIALOGS = ["View file", "Blame…", "View file history…"];
/** Per change behind the dialog: the next read, and where the focus lands. */
const CHANGES: [string, FileEntry[], string][] = [
  ["its row unchanged", START, "unstaged:a.ts"],
  ["its file clean, others left", OTHERS, "unstaged:b.ts"],
  ["its file clean, none left", [], "above the list"],
  [
    "its file staged",
    [{ path: "a.ts", staged: "modified", unstaged: null }, ...OTHERS],
    "staged:a.ts",
  ],
  [
    "its file renamed",
    [
      { path: "z.ts", origPath: "a.ts", staged: "renamed", unstaged: null },
      ...OTHERS,
    ],
    "staged:z.ts",
  ],
];

describe.each(DIALOGS)("%s, closed with", (name) => {
  it.each(CHANGES)("%s", async (_, next, landing) => {
    const { user, open, reads, closed } = await mount({ earlier: true });
    const dialog = await open(name);
    await reads(next);
    await waitFor(() =>
      expect(rowAt("unstaged:a.ts") === null).toBe(next !== START),
    );
    expect(dialog).toContainElement(focusedElement());
    await user.keyboard("{Escape}");
    await closed();
    expect(focused()).toBe(landing);
    await settle();
    expect(focused()).toBe(landing);
  });
});

it.each(
  CHANGES.map(
    ([change, next, landing], i) =>
      [DIALOGS[i % DIALOGS.length], change, next, landing] as const,
  ),
)(
  "%s without an earlier popup, closed with %s",
  async (name, _, next, landing) => {
    const { user, open, reads, closed } = await mount({ earlier: false });
    await open(name);
    await reads(next);
    await waitFor(() =>
      expect(rowAt("unstaged:a.ts") === null).toBe(next !== START),
    );
    await user.keyboard("{Escape}");
    await closed();
    await settle();
    expect(focused()).toBe(landing);
  },
);

it.each(DIALOGS)("%s, closed by its button once the row left", async (name) => {
  const { user, open, reads, closed } = await mount({ earlier: true });
  const dialog = await open(name);
  await reads(OTHERS);
  await waitFor(() => expect(rowAt("unstaged:a.ts")).toBeNull());
  await user.click(within(dialog).getByRole("button", { name: "Close" }));
  await closed();
  await settle();
  expect(focused()).toBe("unstaged:b.ts");
});

it("a new file under the old name of a renamed one keeps the focus", async () => {
  const { user, open, reads, closed } = await mount({ earlier: true });
  await open("Blame…");
  await reads([
    { path: "z.ts", origPath: "a.ts", staged: "renamed", unstaged: null },
    { path: "a.ts", staged: "added", unstaged: null },
  ]);
  await waitFor(() => expect(rowAt("unstaged:a.ts")).toBeNull());
  await user.keyboard("{Escape}");
  await closed();
  await settle();
  expect(focused()).toBe("staged:a.ts");
});

const staged = (path: string): FileEntry => ({
  path,
  staged: "modified",
  unstaged: null,
});

// Without one the focus is still lost when the tab comes back, which a late landing would take.
it.each([
  ["clean", "with", OTHERS, true],
  ["clean", "without", OTHERS, false],
  ["staged", "with", [staged("a.ts"), ...OTHERS], true],
  ["staged", "without", [staged("a.ts"), ...OTHERS], false],
])(
  "a commit chosen in Blame moves no focus in the panel it hides, its file %s, %s an earlier popup",
  async (_, __, next, earlier) => {
    const { user, open, reads, closed } = await mount({ earlier });
    const dialog = await open("Blame…");
    await reads(next);
    await waitFor(() => expect(rowAt("unstaged:a.ts")).toBeNull());
    const moves: string[] = [];
    const heard = (e: FocusEvent) => {
      const at = e.target as Element;
      if (at.matches("[data-row], span[tabindex='-1']:empty"))
        moves.push(at.getAttribute("data-row") ?? "above the list");
    };
    document.addEventListener("focusin", heard);
    await user.click(
      await within(dialog).findByRole("button", { name: /^View commit/ }),
    );
    await closed();
    expect(useUiStore.getState().repoTab).toBe("history");
    await settle();
    // Nor when the tab is shown again.
    act(() => useUiStore.setState({ repoTab: "changes" }));
    await settle();
    document.removeEventListener("focusin", heard);
    expect(rowAt("unstaged:b.ts")).toBeVisible();
    expect(moves).toEqual([]);
    // Nor is a move told of that nobody was there to see.
    expect(screen.queryByText(/has no unstaged changes left/)).toBeNull();
  },
);

/** Blame on a.ts, opened while the focus is on its row's Stage button. */
async function openFromStageButton() {
  const panel = await mount({ earlier: true });
  const row = rowAt("unstaged:a.ts") as HTMLElement;
  const button = within(row).getByRole("button", { name: "Stage a.ts" });
  act(() => button.focus());
  fireEvent.contextMenu(row);
  await panel.user.click(
    await screen.findByRole("menuitem", { name: "Blame…" }),
  );
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(dialog).toContainElement(focusedElement()));
  return { ...panel, button, dialog };
}

it("focus that came back to the row's own Stage button stays there", async () => {
  const { user, reads, closed, button } = await openFromStageButton();
  await reads(START);
  await user.keyboard("{Escape}");
  await closed();
  await settle();
  expect(document.activeElement).toBe(button);
});

describe("a row outside the drawn window or the view", () => {
  const MANY = Array.from({ length: 300 }, (_, i) => modified(`f${i}.ts`));
  let offsets = new WeakMap<Element, number>();

  beforeEach(() => {
    // Rows of one height in a scroller that keeps the offset written to it.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.hasAttribute("data-index") ? 28 : 800;
      },
    );
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(
      10_000,
    );
    offsets = new WeakMap();
    vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(
      function (this: HTMLElement) {
        return offsets.get(this) ?? 0;
      },
    );
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value(this: HTMLElement, to?: ScrollToOptions) {
        offsets.set(this, to?.top ?? 0);
        this.dispatchEvent(new Event("scroll"));
      },
    });
  });

  /** z.ts unstaged behind Blame: its row goes from the top to the far end. */
  const unstageFar = async () => {
    entries = [staged("z.ts"), modified("a.ts"), ...MANY];
    const panel = await mount({ earlier: true });
    act(() =>
      useUiStore
        .getState()
        .selectFile({ path: "a.ts", staged: false, untracked: false }),
    );
    const dialog = await panel.open("Blame…", "staged:z.ts");
    await panel.reads([modified("a.ts"), ...MANY, modified("z.ts")]);
    await waitFor(() => expect(rowAt("staged:z.ts")).toBeNull());
    expect(rowAt("unstaged:z.ts")).toBeNull();
    return { ...panel, dialog };
  };
  /** The other way round, from a list scrolled to its end. The open file is down there too: it
   *  holds the tab stop, which would otherwise keep the first row mounted. */
  const stageFar = async () => {
    entries = [modified("a.ts"), ...MANY, modified("z.ts")];
    const panel = await mount({ earlier: true });
    act(() =>
      useUiStore
        .getState()
        .selectFile({ path: "f299.ts", staged: false, untracked: false }),
    );
    await waitFor(() => expect(rowAt("unstaged:z.ts")).not.toBeNull());
    await panel.open("Blame…", "unstaged:z.ts");
    return panel;
  };
  const STAGED_FAR = [staged("z.ts"), modified("a.ts"), ...MANY];

  /** Blame on z.ts with the cursor on a folder that gets another key behind it, while z.ts goes
   *  to the far end. Opened without the focus, which would take the cursor off the folder. */
  const rekeyFolder = async () => {
    settings = { ...SETTINGS, changesViewMode: "tree" };
    entries = [
      staged("z.ts"),
      modified("d/one.ts"),
      modified("d/two.ts"),
      modified("a.ts"),
    ];
    const panel = await mount({ earlier: false });
    const folder = () => rowAt("folder:unstaged:d") as HTMLElement;
    // Folded and opened again: the cursor is on it, and its chain can grow.
    await panel.user.click(folder());
    await panel.user.click(folder());
    fireEvent.contextMenu(rowAt("staged:z.ts") as HTMLElement);
    await panel.user.click(
      await screen.findByRole("menuitem", { name: "Blame…" }),
    );
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toContainElement(focusedElement()));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await within(dialog).findByRole("button", { name: /^View commit/ });
    const looks = holdLooks();
    await panel.reads([
      modified("d/e/one.ts"),
      modified("a.ts"),
      ...MANY,
      modified("z.ts"),
    ]);
    await waitFor(() => expect(rowAt("folder:unstaged:d/e")).not.toBeNull());
    await waitFor(() => expect(looks.held()).toBeGreaterThan(0));
    expect(rowAt("unstaged:z.ts")).toBeNull();
    return { ...panel, dialog, looks };
  };

  it("keeps the focus from a folder that waits for the same dialog", async () => {
    const { looks } = await rekeyFolder();
    await act(async () => {
      fireEvent.keyDown(focusedElement() as HTMLElement, { key: "Escape" });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(focused()).toBe("nothing");
    act(() => looks.run());
    await settle();
    expect(focused()).toBe("unstaged:z.ts");
  });

  // jsdom focuses a hidden row, which a browser refuses; the cursor's folder is always mounted, so
  // its wait arms no claim here.
  it("leaves the focus alone when a commit chosen in Blame hides the panel", async () => {
    const { user, dialog, closed, looks } = await rekeyFolder();
    const moves: (string | null)[] = [];
    const heard = (e: FocusEvent) => {
      const row = (e.target as Element).closest("[data-row]");
      if (row) moves.push(row.getAttribute("data-row"));
    };
    document.addEventListener("focusin", heard);
    await user.click(
      within(dialog).getByRole("button", { name: /^View commit/ }),
    );
    await closed();
    expect(useUiStore.getState().repoTab).toBe("history");
    act(() => looks.run());
    await settle();
    act(() => useUiStore.setState({ repoTab: "changes" }));
    await settle();
    document.removeEventListener("focusin", heard);
    expect(rowAt("folder:unstaged:d/e")).toBeVisible();
    expect(moves).toEqual([]);
  });

  /** What a reveal reads: the list as a scroller, and each row's box in it, worked out from its
   *  place. Answers every offset written to the list from then on. */
  const layOut = () => {
    const list = screen.getByRole("listbox", { hidden: true });
    list.style.overflowY = "auto";
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const row = this.closest<HTMLElement>("[data-index]");
        if (!row) return new DOMRect(0, 100, 400, 800);
        const from = Number(
          /translateY[(]([0-9.]+)px/.exec(row.style.transform)?.[1],
        );
        return new DOMRect(0, 100 + from - list.scrollTop, 400, 28);
      },
    );
    const written: number[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(
      function (this: HTMLElement, top: number) {
        if (this !== list) return;
        written.push(top);
        offsets.set(list, top);
        list.dispatchEvent(new Event("scroll"));
      },
    );
    return { list, written };
  };
  /** Whether all of the row is in the list's visible part. */
  const showsWhole = (key: string) => {
    const box = rowAt(key)?.getBoundingClientRect();
    return box !== undefined && box.top >= 100 && box.bottom <= 900;
  };
  const show = (path: string) =>
    act(() =>
      useUiStore
        .getState()
        .selectFile({ path, staged: false, untracked: false }),
    );

  it("is brought back into view when it is the file's own and still there", async () => {
    entries = [modified("a.ts"), modified("c.ts")];
    const { user, open, reads, closed } = await mount({ earlier: true });
    show("c.ts");
    await open("Blame…");
    const { list } = layOut();
    await reads([modified("a.ts"), ...MANY, modified("c.ts")]);
    // The list goes along with the open file; the row stays mounted above the view.
    await waitFor(() => expect(list.scrollTop).toBeGreaterThan(1_000));
    expect(showsWhole("unstaged:a.ts")).toBe(false);
    await user.keyboard("{Escape}");
    await closed();
    await settle();
    expect(focused()).toBe("unstaged:a.ts");
    expect(showsWhole("unstaged:a.ts")).toBe(true);
  });

  it("scrolls nothing for the file's own row in view", async () => {
    entries = [modified("a.ts"), ...MANY];
    const { user, open, closed } = await mount({ earlier: true });
    show("f150.ts");
    await waitFor(() => expect(rowAt("unstaged:f150.ts")).not.toBeNull());
    await open("Blame…", "unstaged:f150.ts");
    const { list, written } = layOut();
    const { scrollTop } = list;
    expect(scrollTop).toBeGreaterThan(1_000);
    expect(showsWhole("unstaged:f150.ts")).toBe(true);
    await user.keyboard("{Escape}");
    await closed();
    await settle();
    expect(focused()).toBe("unstaged:f150.ts");
    // The reveal got to the list and asked for the offset it had.
    expect(new Set(written)).toEqual(new Set([scrollTop]));
    expect(list.scrollTop).toBe(scrollTop);
  });

  it("takes the focus at the far end of the list", async () => {
    const { user, closed } = await unstageFar();
    await user.keyboard("{Escape}");
    await closed();
    await waitFor(() => expect(focused()).toBe("unstaged:z.ts"));
    await settle();
    expect(focused()).toBe("unstaged:z.ts");
  });

  it("takes the focus at the top of a list that is scrolled down", async () => {
    const { user, reads, closed } = await stageFar();
    await reads(STAGED_FAR);
    await waitFor(() => expect(rowAt("unstaged:z.ts")).toBeNull());
    expect(rowAt("staged:z.ts")).toBeNull();
    await user.keyboard("{Escape}");
    await closed();
    await waitFor(() => expect(focused()).toBe("staged:z.ts"));
    await settle();
    expect(focused()).toBe("staged:z.ts");
  });

  it("keeps the focus from the next-file plan while it is on its way", async () => {
    const { reads } = await stageFar();
    const looks = holdLooks();
    await reads(STAGED_FAR);
    await waitFor(() => expect(rowAt("unstaged:z.ts")).toBeNull());
    await waitFor(() => expect(looks.held()).toBeGreaterThan(0));
    await act(async () => {
      fireEvent.keyDown(focusedElement() as HTMLElement, { key: "Escape" });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(focused()).toBe("nothing");
    act(() => looks.run());
    await settle();
    expect(focused()).toBe("staged:z.ts");
  });

  it("ignores an Enter held since the Close button once it has the focus", async () => {
    const { user, dialog, closed } = await unstageFar();
    act(() => within(dialog).getByRole("button", { name: "Close" }).focus());
    await user.keyboard("{Enter>}");
    await closed();
    await waitFor(() => expect(focused()).toBe("unstaged:z.ts"));
    const press = (repeat: boolean) =>
      fireEvent.keyDown(focusedElement() as HTMLElement, {
        key: "Enter",
        repeat,
      });
    press(true);
    press(true);
    expect(useUiStore.getState().selectedFile?.path).toBe("a.ts");
    // A fresh one is the row's own again.
    press(false);
    expect(useUiStore.getState().selectedFile?.path).toBe("z.ts");
  });
});

describe("a file whose row is listed but hidden gives the focus to the tab stop", () => {
  // The open file's row, which none of the other rules would pick.
  const showC = () =>
    act(() =>
      useUiStore
        .getState()
        .selectFile({ path: "c.ts", staged: false, untracked: false }),
    );

  it("staged into a folded folder", async () => {
    settings = { ...SETTINGS, changesViewMode: "tree" };
    entries = [staged("d/s.ts"), modified("d/x.ts"), ...START];
    const { user, open, reads, closed } = await mount({ earlier: true });
    await user.click(rowAt("folder:staged:d") as HTMLElement);
    await waitFor(() => expect(rowAt("staged:d/s.ts")).toBeNull());
    showC();
    await open("Blame…", "unstaged:d/x.ts");
    await reads([staged("d/s.ts"), staged("d/x.ts"), ...START]);
    await waitFor(() => expect(rowAt("unstaged:d/x.ts")).toBeNull());
    expect(rowAt("staged:d/x.ts")).toBeNull();
    await user.keyboard("{Escape}");
    await closed();
    await settle();
    expect(focused()).toBe("unstaged:c.ts");
  });

  it("staged while the filter shows only what isn't", async () => {
    const { user, open, reads, closed } = await mount({ earlier: true });
    act(() =>
      useUiStore.getState().setListFilter(REPO, "changesKinds", ["excluded"]),
    );
    showC();
    await open("Blame…");
    await reads([staged("a.ts"), ...OTHERS]);
    await waitFor(() => expect(rowAt("unstaged:a.ts")).toBeNull());
    expect(rowAt("staged:a.ts")).toBeNull();
    await user.keyboard("{Escape}");
    await closed();
    await settle();
    expect(focused()).toBe("unstaged:c.ts");
  });

  it("folded away as a failed write brings the tree back", async () => {
    settings = { ...SETTINGS, changesViewMode: "tree" };
    entries = [modified("d/x.ts"), ...START];
    let refuse: (e: Error) => void = () => undefined;
    vi.mocked(saveSettingsPatch).mockImplementation(
      () =>
        new Promise((_, reject) => {
          refuse = reject;
        }),
    );
    const { user, open, closed } = await mount({ earlier: true });
    await user.click(rowAt("folder:unstaged:d") as HTMLElement);
    await waitFor(() => expect(rowAt("unstaged:d/x.ts")).toBeNull());
    await user.click(
      screen.getByRole("button", { name: "Directory tree view" }),
    );
    await waitFor(() => expect(rowAt("unstaged:d/x.ts")).not.toBeNull());
    await open("Blame…", "unstaged:d/x.ts");
    // No settings read lands, so the tree comes back by the restore.
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    await act(async () => refuse(new Error("disk")));
    await waitFor(() => expect(rowAt("unstaged:d/x.ts")).toBeNull());
    await user.keyboard("{Escape}");
    await closed();
    await settle();
    // The restore parked the cursor there.
    expect(focused()).toBe("folder:unstaged:d");
  });
});

describe("an Enter still held from the Close button", () => {
  it("doesn't press the toggle of a folded section it lands on", async () => {
    entries = [staged("s.ts"), ...START];
    const { user, open, reads, closed } = await mount({ earlier: true });
    const toggle = () =>
      document.querySelector('[data-section-toggle="staged"]') as HTMLElement;
    await user.click(toggle());
    const dialog = await open("Blame…");
    await reads([staged("a.ts"), staged("s.ts"), ...OTHERS]);
    await waitFor(() => expect(rowAt("unstaged:a.ts")).toBeNull());
    const clicked = vi.fn();
    toggle().addEventListener("click", clicked);
    act(() => within(dialog).getByRole("button", { name: "Close" }).focus());
    await user.keyboard("{Enter>4/}");
    await closed();
    await settle();
    expect(document.activeElement).toBe(toggle());
    expect(clicked).not.toHaveBeenCalled();
  });

  it("doesn't select the row it lands on", async () => {
    const { user, open, reads, closed } = await mount({ earlier: true });
    act(() =>
      useUiStore
        .getState()
        .selectFile({ path: "c.ts", staged: false, untracked: false }),
    );
    const dialog = await open("Blame…");
    await reads([staged("a.ts"), ...OTHERS]);
    await waitFor(() => expect(rowAt("unstaged:a.ts")).toBeNull());
    act(() => within(dialog).getByRole("button", { name: "Close" }).focus());
    await user.keyboard("{Enter>4/}");
    await closed();
    await settle();
    expect(focused()).toBe("staged:a.ts");
    expect(useUiStore.getState().selectedFile?.path).toBe("c.ts");
  });

  it("doesn't press the row's own Stage button that it comes back to", async () => {
    const { user, closed, button, dialog } = await openFromStageButton();
    // Ahead of React, so that nothing is staged.
    const clicked = vi.fn((e: Event) => e.stopPropagation());
    button.addEventListener("click", clicked);
    act(() => within(dialog).getByRole("button", { name: "Close" }).focus());
    await user.keyboard("{Enter>4/}");
    await closed();
    await settle();
    expect(document.activeElement).toBe(button);
    expect(clicked).not.toHaveBeenCalled();
    // A fresh one is the button's own again.
    await user.keyboard("{Enter}");
    expect(clicked).toHaveBeenCalledOnce();
  });

  it("doesn't select the unchanged row that it comes back to", async () => {
    const { user, open, closed } = await mount({ earlier: true });
    act(() =>
      useUiStore
        .getState()
        .selectFile({ path: "c.ts", staged: false, untracked: false }),
    );
    const dialog = await open("Blame…");
    act(() => within(dialog).getByRole("button", { name: "Close" }).focus());
    await user.keyboard("{Enter>4/}");
    await closed();
    await settle();
    expect(focused()).toBe("unstaged:a.ts");
    expect(useUiStore.getState().selectedFile?.path).toBe("c.ts");
  });
});
