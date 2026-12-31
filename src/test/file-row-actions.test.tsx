import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileVersion, ViewOffer } from "@/features/files/view-offer";
import { FileRowActions } from "@/features/history/FileRowActions";
import { useFileRowDialogs } from "@/features/history/use-file-row-dialogs";
import { copyText } from "@/lib/clipboard";
import {
  committedPathKind,
  openNearestFolder,
  openWithDefault,
  openWithProgram,
  revealInExplorer,
} from "@/lib/git/api";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { unmockedCommands } from "./setup";

// `isWindows` reads the platform once, when binding.ts evaluates.
vi.hoisted(() => {
  Object.defineProperty(navigator, "platform", {
    value: "Win32",
    configurable: true,
  });
});
vi.mock("sonner", () => ({ toast: { info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn(async () => undefined) }));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  openWithProgram: vi.fn(async () => undefined),
  openWithDefault: vi.fn(async () => undefined),
  revealInExplorer: vi.fn(async () => undefined),
  committedPathKind: vi.fn(),
  openNearestFolder: vi.fn(async () => undefined),
}));
// The dialogs' own reads are not under test; each names itself.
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
vi.mock("@/features/history/FileHistoryDialog", () => ({
  FileHistoryDialog: ({ path }: { path: string }) => (
    <div role="dialog" aria-label={`History ${path}`} />
  ),
}));
vi.mock("@/features/history/BlameDialog", () => ({
  BlameDialog: ({ path, rev }: { path: string; rev?: string }) => (
    <div role="dialog" aria-label={`Blame ${path}`}>
      {rev}
    </div>
  ),
}));

const REPO = "C:/repo";
const OTHER = "C:/other";
const PATH = "src/a b/naïve.ts";
const ABS = String.raw`C:/repo\src\a b\naïve.ts`;
const EDITOR = "code.exe";
const GROUP = [
  "Show in Explorer",
  "Open in VS Code",
  "Open with default program",
];
const COPIES = ["Copy file path", "Copy relative file path"];
const HISTORY = ["View file history…", "Blame…"];

const VERSION: FileVersion = {
  rev: "abc",
  olderRev: "abc~1",
  source: "local",
  deletedIn: "commit",
};
const ready = (version = VERSION): ViewOffer => ({ kind: "ready", version });
const LOADING: ViewOffer = { kind: "held", why: "loading" };

type CommittedKind = Awaited<ReturnType<typeof committedPathKind>>;
type Props = Partial<
  Omit<ComponentProps<typeof FileRowActions>, "children" | "openDialog">
>;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** The list inside a view that draws its dialogs. */
function Rows(
  props: Omit<ComponentProps<typeof FileRowActions>, "openDialog">,
) {
  const dialogs = useFileRowDialogs(props.repoPath, () => document.body);
  return (
    <>
      <FileRowActions {...props} openDialog={dialogs.open} />
      {dialogs.drawn}
    </>
  );
}

function mount(props: Props = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (over: Props) => (
    <QueryClientProvider client={client}>
      <Rows
        repoPath={REPO}
        blameRev="abc"
        workingTree
        rowsOf="one"
        {...props}
        {...over}
      >
        <button type="button" data-path={PATH}>
          row
        </button>
        <button type="button" data-path="other.ts">
          second row
        </button>
      </Rows>
    </QueryClientProvider>
  );
  const view = render(ui({}));
  return { update: (over: Props) => view.rerender(ui(over)) };
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 5)));
const openMenu = async (name = "row") => {
  fireEvent.contextMenu(screen.getByRole("button", { name, hidden: true }));
  const menu = await screen.findByRole("menu");
  await settle();
  return menu;
};
const items = () =>
  screen.getAllByRole("menuitem").map((item) => item.textContent);
const item = (name: string) => screen.getByRole("menuitem", { name });
/** The menu's order, separators included. */
const layout = (menu: HTMLElement) =>
  Array.from(
    menu.querySelectorAll(
      '[role="menuitem"], [role="separator"], [data-slot="context-menu-label"]',
    ),
    (el) => (el.getAttribute("role") === "separator" ? "--" : el.textContent),
  );
const expectNothingOpened = () => {
  expect(openWithProgram).not.toHaveBeenCalled();
  expect(openWithDefault).not.toHaveBeenCalled();
  expect(revealInExplorer).not.toHaveBeenCalled();
};
/** A landing on another repository, as the ui store's reset applies it. */
const visit = (repoPath: string) =>
  act(() =>
    useUiStore.setState((s) => ({ repoPath, repoVisit: s.repoVisit + 1 })),
  );
const serveSettings = (over: Partial<AppSettings>) =>
  vi.mocked(loadSettings).mockResolvedValue({ ...DEFAULT_SETTINGS, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  unmockedCommands.length = 0;
  serveSettings({
    externalEditor: ` ${EDITOR} `,
    externalEditorName: "VS Code",
  });
  vi.mocked(committedPathKind).mockReset().mockResolvedValue("file");
  useUiStore.setState({ repoPath: REPO });
});

afterEach(() => expect(unmockedCommands).toEqual([]));

describe("FileRowActions menu", () => {
  it("lists history, copies, then the labelled working-tree group", async () => {
    mount();
    const menu = await openMenu();
    expect(layout(menu)).toEqual([
      ...HISTORY,
      "--",
      ...COPIES,
      "--",
      "In your working tree",
      ...GROUP,
    ]);
    expect(
      within(
        screen.getByRole("group", { name: "In your working tree" }),
      ).getAllByRole("menuitem"),
    ).toHaveLength(3);
  });

  it("copies the absolute path in the platform's separator and the path as listed", async () => {
    // A path the disk check refuses still copies: a copy opens nothing.
    vi.mocked(committedPathKind).mockRejectedValue(new Error("refused"));
    mount();
    await openMenu();
    fireEvent.click(item("Copy file path"));
    expect(copyText).toHaveBeenCalledExactlyOnceWith(ABS, "Path copied");
    await openMenu();
    fireEvent.click(item("Copy relative file path"));
    expect(copyText).toHaveBeenLastCalledWith(PATH, "Relative path copied");
  });

  it.each([
    ["omitted", { workingTree: undefined }],
    ["false", { workingTree: false }],
    ["true over rows that are still another diff's", { rowsOf: undefined }],
  ])(
    "leaves the group out with workingTree %s, checking nothing",
    async (_name, over) => {
      mount(over);
      await openMenu();
      expect(items()).toEqual([...HISTORY, ...COPIES]);
      expect(committedPathKind).not.toHaveBeenCalled();
    },
  );

  it("falls back to the Changes menu's word for an unnamed editor", async () => {
    serveSettings({ externalEditor: EDITOR, externalEditorName: "  " });
    mount();
    await openMenu();
    expect(items()).toContain("Open in editor");
  });

  it("offers no editor item without an editor", async () => {
    serveSettings({ externalEditor: "  ", externalEditorName: "VS Code" });
    mount();
    await openMenu();
    expect(items()).toEqual([
      ...HISTORY,
      ...COPIES,
      "Show in Explorer",
      "Open with default program",
    ]);
  });
});

describe("View file", () => {
  it("leads the menu, and opens the clicked row at the list's version", async () => {
    mount({ view: ready() });
    const menu = await openMenu("second row");
    expect(layout(menu).slice(0, 4)).toEqual(["View file", ...HISTORY, "--"]);
    fireEvent.click(item("View file"));
    expect(
      await screen.findByRole("dialog", { name: "View other.ts" }),
    ).toHaveTextContent(JSON.stringify(VERSION));
  });

  it("is absent without an offer, and one that lands late waits for the next opening", async () => {
    const { update } = mount();
    await openMenu();
    expect(items()).not.toContain("View file");
    update({ view: ready() });
    expect(items()).not.toContain("View file");
    await openMenu();
    expect(items()[0]).toBe("View file");
  });

  it.each([
    ["loading", "View file (still loading)"],
    ["offline", "View file (you're offline)"],
    ["unknown", "View file (version not known)"],
  ] as const)("held while %s, its label says why", async (why, label) => {
    mount({ view: { kind: "held", why } });
    await openMenu();
    expect(items()[0]).toBe(label);
    expect(item(label)).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(item(label));
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a held one turns live in the open menu once the same rows have a version", async () => {
    const { update } = mount({ view: LOADING });
    await openMenu();
    update({ view: { kind: "held", why: "offline" } });
    expect(items()[0]).toBe("View file (you're offline)");
    update({ view: ready() });
    expect(item("View file")).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(item("View file"));
    expect(
      await screen.findByRole("dialog", { name: `View ${PATH}` }),
    ).toHaveTextContent(JSON.stringify(VERSION));
  });

  it.each([
    ["another diff's", "one", "two"],
    ["another diff's, still loading", "one", undefined],
    ["unnamed at the click", undefined, undefined],
  ])("a held one stays held when the rows are %s", async (_name, at, now) => {
    const { update } = mount({ view: LOADING, rowsOf: at });
    await openMenu();
    update({ view: ready(), rowsOf: now });
    await settle();
    expect(items()[0]).toBe("View file (still loading)");
    expect(item("View file (still loading)")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it.each([
    ["offers another version", ready({ ...VERSION, rev: "later" })],
    ["is loading", LOADING],
    ["offers none", undefined],
  ])(
    "a ready one opens the version clicked though the list now %s",
    async (_name, view) => {
      const { update } = mount({ view: ready() });
      await openMenu();
      update({ view, rowsOf: "two" });
      fireEvent.click(item("View file"));
      const dialog = await screen.findByRole("dialog", {
        name: `View ${PATH}`,
      });
      expect(dialog).toHaveTextContent(JSON.stringify(VERSION));
      update({ view: ready({ ...VERSION, rev: "last" }) });
      expect(dialog).toHaveTextContent(JSON.stringify(VERSION));
    },
  );
});

describe("the check on open", () => {
  it.each(["pending", "failed", "file"] as const)(
    "%s: the label claims the file and every item is live",
    async (answer) => {
      vi.mocked(committedPathKind).mockImplementation(() => {
        if (answer === "pending") return new Promise(() => undefined);
        if (answer === "failed") return Promise.reject(new Error("refused"));
        return Promise.resolve(answer);
      });
      mount();
      const menu = await openMenu();
      expect(committedPathKind).toHaveBeenCalledExactlyOnceWith(REPO, PATH);
      expect(layout(menu)).toContain("In your working tree");
      for (const name of GROUP) {
        expect(item(name)).not.toHaveAttribute("aria-disabled", "true");
        expect(item(name)).not.toHaveAttribute("aria-describedby");
      }
    },
  );

  it("missing: the label says so and describes each held item", async () => {
    vi.mocked(committedPathKind).mockResolvedValue("missing");
    mount();
    await openMenu();
    await screen.findByText("Not in your working tree");
    for (const name of GROUP) {
      expect(item(name)).toHaveAttribute("aria-disabled", "true");
      expect(item(name)).toHaveAccessibleDescription(
        "Not in your working tree",
      );
      fireEvent.click(item(name));
    }
    await settle();
    expect(committedPathKind).toHaveBeenCalledTimes(1);
    expectNothingOpened();
    for (const name of COPIES)
      expect(item(name)).not.toHaveAttribute("aria-disabled", "true");
  });

  it.each(["dir", "symlink"] as const)(
    "%s: Show in Explorer only",
    async (kind) => {
      vi.mocked(committedPathKind).mockResolvedValue(kind);
      mount();
      await openMenu();
      await waitFor(() =>
        expect(items()).toEqual([...HISTORY, ...COPIES, "Show in Explorer"]),
      );
    },
  );

  it("runs again on each open, never reusing the last answer", async () => {
    vi.mocked(committedPathKind).mockResolvedValueOnce("missing");
    mount();
    await openMenu();
    await screen.findByText("Not in your working tree");
    fireEvent.click(item("Copy file path"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    vi.mocked(committedPathKind).mockReturnValueOnce(
      new Promise(() => undefined),
    );
    await openMenu();
    expect(committedPathKind).toHaveBeenCalledTimes(2);
    expect(screen.getByText("In your working tree")).toBeInTheDocument();
  });

  it("a row clicked while the menu is open is checked as itself", async () => {
    vi.mocked(committedPathKind).mockImplementation(async (_repo, path) =>
      path === PATH ? "missing" : "file",
    );
    mount();
    await openMenu();
    await screen.findByText("Not in your working tree");
    await openMenu("second row");
    expect(committedPathKind).toHaveBeenLastCalledWith(REPO, "other.ts");
    expect(screen.getByText("In your working tree")).toBeInTheDocument();
  });
});

describe("the click", () => {
  /** Opens the menu over a file, then answers the click's own check. */
  async function press(name: string, answer: () => Promise<CommittedKind>) {
    mount();
    await openMenu();
    vi.mocked(committedPathKind).mockClear();
    vi.mocked(committedPathKind).mockImplementationOnce(answer);
    fireEvent.click(item(name));
    await settle();
    expect(committedPathKind).toHaveBeenCalledExactlyOnceWith(REPO, PATH);
  }

  it("a file opens", async () => {
    await press("Open in VS Code", async () => "file");
    expect(openWithProgram).toHaveBeenCalledExactlyOnceWith(EDITOR, ABS);
    await openMenu();
    fireEvent.click(item("Open with default program"));
    await settle();
    expect(openWithDefault).toHaveBeenCalledExactlyOnceWith(ABS);
    expect(revealInExplorer).not.toHaveBeenCalled();
  });

  it.each(GROUP)(
    "%s: a file gone since the menu opened says so",
    async (name) => {
      await press(name, async () => "missing");
      expect(toast.info).toHaveBeenCalledExactlyOnceWith(
        `${PATH} isn't in your working tree.`,
      );
      expectNothingOpened();
    },
  );

  it.each(GROUP)(
    "%s: a failed check toasts and opens nothing",
    async (name) => {
      const refused = new Error("invalid file path");
      await press(name, () => Promise.reject(refused));
      expect(toastError).toHaveBeenCalledExactlyOnceWith(refused);
      expectNothingOpened();
    },
  );

  it.each(GROUP)(
    "%s: nothing opens while the check is unanswered",
    async (name) => {
      const answer = deferred<CommittedKind>();
      await press(name, () => answer.promise);
      expectNothingOpened();
      await act(async () => answer.resolve("missing"));
      expectNothingOpened();
    },
  );

  it.each(GROUP)("%s: a folder is revealed, never launched", async (name) => {
    await press(name, async () => "dir");
    expect(revealInExplorer).toHaveBeenCalledExactlyOnceWith(ABS);
    expect(openWithProgram).not.toHaveBeenCalled();
    expect(openWithDefault).not.toHaveBeenCalled();
  });

  it.each(GROUP)(
    "%s: a link's folder is shown, and nothing follows the link",
    async (name) => {
      await press(name, async () => "symlink");
      expect(openNearestFolder).toHaveBeenCalledExactlyOnceWith(REPO, PATH);
      expectNothingOpened();
    },
  );

  it.each(GROUP)(
    "%s: a switch during the check opens nothing",
    async (name) => {
      const answer = deferred<CommittedKind>();
      await press(name, () => answer.promise);
      visit(OTHER);
      await act(async () => answer.resolve("file"));
      expectNothingOpened();
    },
  );
});

describe("a menu that outlives its rows", () => {
  it("drops the group once the rows are another diff's, and keeps it out when those settle", async () => {
    const { update } = mount();
    await openMenu();
    expect(items()).toContain("Show in Explorer");
    update({ rowsOf: undefined });
    expect(items()).toEqual([...HISTORY, ...COPIES]);
    update({ rowsOf: "two" });
    expect(items()).toEqual([...HISTORY, ...COPIES]);
  });

  it("a row clicked on the previous list gets no group when the next one settles", async () => {
    const { update } = mount({ rowsOf: undefined });
    await openMenu();
    update({ rowsOf: "two" });
    await settle();
    expect(items()).toEqual([...HISTORY, ...COPIES]);
    expect(committedPathKind).not.toHaveBeenCalled();
  });

  it("keeps its items when the answer lands late, and offers the group on the next opening", async () => {
    const { update } = mount({ workingTree: false });
    await openMenu();
    update({ workingTree: true });
    await settle();
    expect(items()).toEqual([...HISTORY, ...COPIES]);
    await openMenu();
    expect(items()).toContain("Show in Explorer");
  });

  it("a blame revision that lands late waits for the next opening", async () => {
    const { update } = mount({ blameRev: undefined });
    await openMenu();
    expect(items()).toEqual([HISTORY[0], ...COPIES, ...GROUP]);
    update({ blameRev: "late" });
    expect(items()).toEqual([HISTORY[0], ...COPIES, ...GROUP]);
    await openMenu();
    expect(items()).toEqual([...HISTORY, ...COPIES, ...GROUP]);
  });

  it.each([undefined, "later"])(
    "Blame opens at the right-click's revision though the list's is now %s",
    async (blameRev) => {
      const { update } = mount();
      await openMenu();
      update({ blameRev });
      expect(item("Blame…")).not.toHaveAttribute("aria-disabled", "true");
      fireEvent.click(item("Blame…"));
      const dialog = await screen.findByRole("dialog", {
        name: `Blame ${PATH}`,
      });
      expect(dialog).toHaveTextContent(/^abc$/);
      update({ blameRev: "last" });
      expect(dialog).toHaveTextContent(/^abc$/);
    },
  );

  it("loses the group with a checkout", async () => {
    const { update } = mount();
    await openMenu();
    update({ workingTree: false });
    expect(items()).toEqual([...HISTORY, ...COPIES]);
  });

  it("a switch away and back closes the menu and brings nothing back", async () => {
    const { update } = mount();
    await openMenu();
    visit(OTHER);
    update({ repoPath: OTHER });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    visit(REPO);
    update({ repoPath: REPO });
    await settle();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each([
    ["View file", `View ${PATH}`],
    ["View file history…", `History ${PATH}`],
    ["Blame…", `Blame ${PATH}`],
  ])("a switch closes the dialog %s opened, for good", async (name, dialog) => {
    const { update } = mount({ view: ready() });
    await openMenu();
    fireEvent.click(item(name));
    await screen.findByRole("dialog", { name: dialog });
    visit(OTHER);
    update({ repoPath: OTHER });
    expect(screen.queryByRole("dialog")).toBeNull();
    visit(REPO);
    update({ repoPath: REPO });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["View file", `View ${PATH}`],
    ["Blame…", `Blame ${PATH}`],
  ])(
    "a switch away and back between two renders still closes the dialog %s opened",
    async (name, dialog) => {
      mount({ view: ready() });
      await openMenu();
      fireEvent.click(item(name));
      await screen.findByRole("dialog", { name: dialog });
      act(() => useUiStore.setState((s) => ({ repoVisit: s.repoVisit + 2 })));
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );
});
