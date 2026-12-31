// View file from the real row menu into the real dialog: what it is opened
// with, and where focus goes. jsdom lays nothing out, so nothing here scrolls.
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FileVersion, ViewOffer } from "@/features/files/view-offer";
import type { ViewedFile, ViewTarget } from "@/features/files/viewed-file";
import { FileRowActions } from "@/features/history/FileRowActions";
import { useFileRowDialogs } from "@/features/history/use-file-row-dialogs";
import { gitBlame } from "@/lib/git/api";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/features/files/use-viewed-file", () => ({
  useViewedFile: (target: ViewTarget, enabled: boolean) =>
    useQuery({
      queryKey: ["viewed", target],
      queryFn: () => read(target) as Promise<ViewedFile>,
      enabled,
    }),
}));
vi.mock("@/features/files/use-file-colors", () => ({
  useFileColors: ({ file }: { file: { lines: readonly string[] } }) => ({
    runsFor: (index: number) => [{ text: file.lines[index] }],
  }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBlame: vi.fn(),
}));

vi.setConfig({ testTimeout: 20_000 });

const REPO = "C:/repo";
const PATH = "src/cap-diff.ts";
const VERSION: FileVersion = {
  rev: "abcdef0123".repeat(4),
  olderRev: `${"abcdef0123".repeat(4)}~1`,
  source: "local",
  deletedIn: "commit",
};
const OFFER: ViewOffer = { kind: "ready", version: VERSION };
const FILE: ViewedFile = {
  kind: "text",
  text: {
    text: "one\ntwo\n",
    lines: ["one", "two"],
    lossy: false,
    encoding: "utf-8",
    bom: false,
  },
  size: 8,
  shown: { rev: VERSION.rev, older: false },
};

const undo: (() => void)[] = [];
/** A viewport tall enough for the virtual list to draw its rows. */
function layOut() {
  const define = (proto: object, key: string, desc: PropertyDescriptor) => {
    const original = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    undo.push(() => {
      if (original) Object.defineProperty(proto, key, original);
      else Reflect.deleteProperty(proto, key);
    });
  };
  define(Element.prototype, "scrollTo", { value: () => undefined });
  define(Element.prototype, "scrollIntoView", { value: () => undefined });
  define(HTMLElement.prototype, "clientHeight", { get: () => 600 });
  define(HTMLElement.prototype, "clientWidth", { get: () => 900 });
  define(HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      return this.hasAttribute("data-index") ? 18 : 600;
    },
  });
  define(HTMLElement.prototype, "offsetWidth", { get: () => 900 });
}

beforeEach(() => {
  vi.clearAllMocks();
  unmockedCommands.length = 0;
  layOut();
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitBlame).mockResolvedValue([]);
  read.mockResolvedValue(FILE);
  useUiStore.setState({ repoPath: REPO });
});
afterEach(() => {
  for (const u of undo.splice(0).reverse()) u();
  expect(unmockedCommands).toEqual([]);
});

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

function mount(view: ViewOffer = OFFER) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Rows
        repoPath={REPO}
        view={view}
        blameRev={VERSION.rev ?? undefined}
        rowsOf="one"
      >
        <button type="button" data-path={PATH}>
          row
        </button>
      </Rows>
    </QueryClientProvider>,
  );
}

/** Right-clicks the focused row and picks `name`, as a user does. */
async function pick(name: string) {
  const user = userEvent.setup();
  const row = screen.getByRole("button", { name: "row" });
  act(() => row.focus());
  await user.pointer({ keys: "[MouseRight]", target: row });
  await user.click(await screen.findByRole("menuitem", { name }));
  return user;
}
/** The file's text; the chunk that draws it can take a while on a cold run. */
const text = () =>
  screen.findByRole(
    "list",
    { name: /^Text of cap-diff[.]ts/ },
    { timeout: 10_000 },
  );
const closed = () =>
  waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
  });

it("opens the clicked row at its version, with focus on the text", async () => {
  mount();
  await pick("View file");
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByRole("heading")).toHaveTextContent(
    "cap-diff.ts @ abcdef0",
  );
  const list = await text();
  await waitFor(() => expect(document.activeElement).toBe(list));
  expect(within(dialog).getByText("two")).toBeInTheDocument();
  const { deletedIn: _words, ...asked } = VERSION;
  expect(read).toHaveBeenCalledExactlyOnceWith({
    repoPath: REPO,
    path: PATH,
    ...asked,
  });
});

it("gives a late read's text the focus, never the menu, the row or the page", async () => {
  // Once the dialog's chunk is in, as on every open but the first, the text comes
  // in one commit with the frame around it.
  mount();
  await pick("View file");
  await text();
  cleanup();

  let land!: (file: ViewedFile) => void;
  read.mockReturnValue(
    new Promise<ViewedFile>((resolve) => {
      land = resolve;
    }),
  );
  mount();
  await pick("View file");
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true),
  );
  await act(async () => land(FILE));
  const list = await text();
  await waitFor(() => expect(document.activeElement).toBe(list));
});

it("Escape closes it and gives focus back where Blame's dialog does", async () => {
  mount();
  const focusAfter = async (name: string) => {
    const user = await pick(name);
    const dialog = await screen.findByRole("dialog");
    if (name === "View file") await text();
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    await user.keyboard("{Escape}");
    await closed();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    return document.activeElement;
  };
  const afterBlame = await focusAfter("Blame…");
  const afterView = await focusAfter("View file");
  expect(afterView).toBe(afterBlame);
  expect(afterView).toBe(screen.getByRole("button", { name: "row" }));
});

it("follows a switch of repository out of the way", async () => {
  mount();
  await pick("View file");
  await text();
  act(() => useUiStore.setState((s) => ({ repoVisit: s.repoVisit + 2 })));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each([
  ["", false],
  [", after a read that failed", true],
])(
  "opens a file deleted since the last reading at its committed version%s",
  async (_, fails) => {
    const working: FileVersion = {
      rev: null,
      olderRev: "HEAD",
      source: "local",
      deletedIn: "workingTree",
    };
    read.mockResolvedValue({ ...FILE, shown: { rev: null, older: false } });
    mount({ kind: "ready", version: working });
    const user = await pick("View file");
    await text();
    await user.keyboard("{Escape}");
    await closed();
    if (fails) read.mockRejectedValueOnce(new Error("in use"));
    read.mockResolvedValue({
      ...FILE,
      text: {
        text: "old\n",
        lines: ["old"],
        lossy: false,
        encoding: "utf-8",
        bom: false,
      },
      shown: { rev: "HEAD", older: true },
    });
    await pick("View file");
    if (fails) {
      const retry = await screen.findByRole("button", {
        name: "Retry loading this file",
      });
      // The text read before is still what there is to show.
      await text();
      fireEvent.click(retry);
    }
    expect(await screen.findByText("old")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toHaveTextContent("cap-diff.ts @ HEAD");
  },
);
