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
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  FIND_BAR_ATTR,
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import {
  useFindFromFilter,
  useFindScope,
} from "@/features/find/use-find-scope";
import { dispatchShortcut } from "@/lib/hotkeys/dispatch-shortcut";
import { dispatchAction } from "@/lib/hotkeys/handler-registry";
import {
  useEffectiveBindings,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { unmockedCommands } from "./setup";

// The real vendored Dialog, DropdownMenu and confirm prompt over the real
// listener, so each scope's modal level comes from React position as in the
// Stashes and File history dialogs. jsdom is not macOS: mod is Ctrl.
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

vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return false;
  },
  get isMac() {
    return false;
  },
}));

function FilterList({ name }: { name: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const findFromFilter = useFindFromFilter();
  useHotkeyAction("focus-filter", () => ref.current?.focus(), true);
  return <input ref={ref} aria-label={name} onKeyDown={findFromFilter} />;
}

/** A diff pane: a landing-free reading pane marked `diffPane`. */
function Pane({
  name,
  words,
  children,
}: {
  name: string;
  words: string;
  children?: ReactNode;
}) {
  const find = useFindScope({
    scopeKey: name,
    available: true,
    rowPad: "px-3",
    diffPane: true,
  });
  return (
    <div
      ref={find.paneRef}
      onKeyDown={find.onPaneKeyDown}
      data-testid={`${name} pane`}
    >
      {find.bar}
      <div ref={find.rootRef}>
        <div className="markdown-body">
          <p>{words}</p>
        </div>
        <button type="button">{`in ${name}`}</button>
        {children}
      </div>
    </div>
  );
}

/** A real menu in the pane. */
function PaneMenu() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger>Stash actions</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Apply</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface ScreenProps {
  menu?: boolean;
  /** A page-level popover held open under the dialog. */
  pagePopover?: boolean;
  /** No dialog: the menu, if any, sits in the page pane. */
  pageOnly?: boolean;
  /** The dialog has no list filter of its own. */
  noDialogFilter?: boolean;
}

function Screen({ menu, pagePopover, pageOnly, noDialogFilter }: ScreenProps) {
  useHotkeysListener();
  const binding = useEffectiveBindings().get("focus-filter");
  const [open, setOpen] = useState(!pageOnly);
  return (
    <>
      <span data-testid="binding">{binding ?? "unbound"}</span>
      <FilterList name="page filter" />
      <Pane name="page" words="foo page">
        {pageOnly && menu && <PaneMenu />}
      </Pane>
      {pagePopover && (
        <Popover open>
          <PopoverTrigger>Page details</PopoverTrigger>
          <PopoverContent>page popover body</PopoverContent>
        </Popover>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle className="pr-8">Stashes</DialogTitle>
          <DialogDescription>Stashed changes</DialogDescription>
          {!noDialogFilter && <FilterList name="dialog filter" />}
          <Pane name="dialog" words="foo dialog foo">
            {!pageOnly && menu && <PaneMenu />}
          </Pane>
        </DialogContent>
      </Dialog>
      <ConfirmDialogHost />
    </>
  );
}

async function renderScreen(props: ScreenProps = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <Screen {...props} />
    </QueryClientProvider>,
  );
  await screen.findByText("mod+f");
  if (!props.pageOnly) await focusInDialogOf("Stashes");
}

const MOD_F = "{Control>}f{/Control}";

const pane = (name: string) => screen.getByTestId(`${name} pane`);
// Read from the DOM, not by role: the page under a modal dialog may be hidden
// from the accessibility tree, which would hide a bar that did open there.
const barIn = (name: string) => pane(name).querySelector(`[${FIND_BAR_ATTR}]`);
const fieldIn = (name: string) =>
  within(pane(name)).getByRole("textbox", { name: "Find" });
const statusIn = (name: string) =>
  within(pane(name)).getByRole("status", { hidden: true });
const inPane = (name: string) =>
  within(pane(name)).getByRole("button", { name: `in ${name}`, hidden: true });
const dialogOpen = () => screen.queryByRole("dialog", { name: "Stashes" });

/** A popup takes focus a microtask and a frame after it opens. */
async function focusInDialogOf(title: string) {
  const dialog = screen.getByRole("dialog", { name: title });
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true),
  );
}

function focusOn(el: HTMLElement) {
  act(() => el.focus());
}

async function keys(on: HTMLElement, text: string) {
  focusOn(on);
  await userEvent.setup().keyboard(text);
}

function findInPage(raw = false) {
  act(() => {
    if (raw) dispatchAction("find-in-page");
    else dispatchShortcut("find-in-page");
  });
}

/** Opens the dialog pane's bar from inside it and waits for the field. */
async function openDialogBar() {
  focusOn(inPane("dialog"));
  findInPage();
  await waitFor(() => expect(document.activeElement).toBe(fieldIn("dialog")));
}

/** A key ends the bar's opening-focus hold, which otherwise takes a focus
 *  moved into the pane back to the field a task later, before a press lands. */
async function endOpeningHold() {
  await userEvent.setup().keyboard("{Shift}");
}

beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
});

afterEach(() => {
  for (const el of document.querySelectorAll("[data-test-drawer]")) el.remove();
  act(() => useConfirm.setState(useConfirm.getInitialState(), true));
  resetFindStoreForTests();
  setPainterForTests(null);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("a diff pane inside the topmost dialog answers", () => {
  it("find-in-page, F3 and the chord in the pane open its bar; the page scope stays silent", async () => {
    await renderScreen();

    focusOn(inPane("dialog"));
    findInPage();
    expect(barIn("dialog")).not.toBeNull();
    await keys(fieldIn("dialog"), "{Escape}");
    expect(barIn("dialog")).toBeNull();

    await keys(inPane("dialog"), "{F3}");
    expect(barIn("dialog")).not.toBeNull();
    await keys(fieldIn("dialog"), "{Escape}");

    await keys(inPane("dialog"), MOD_F);
    expect(barIn("dialog")).not.toBeNull();
    expect(barIn("page")).toBeNull();
    expect(dialogOpen()).not.toBeNull();
  });

  it("the dialog filter's second press opens the bar; the first focuses that filter", async () => {
    await renderScreen();
    const close = screen.getByRole("button", { name: "Close" });
    await keys(close, MOD_F);
    const filter = screen.getByRole("textbox", { name: "dialog filter" });
    expect(document.activeElement).toBe(filter);
    expect(barIn("dialog")).toBeNull();
    await userEvent.setup().keyboard(MOD_F);
    expect(barIn("dialog")).not.toBeNull();
    expect(barIn("page")).toBeNull();
  });

  it("a dialog with no filter of its own opens its bar on the first press, whatever the page registers", async () => {
    await renderScreen({ noDialogFilter: true });
    await keys(screen.getByRole("button", { name: "Close" }), MOD_F);
    expect(barIn("dialog")).not.toBeNull();
    expect(barIn("page")).toBeNull();
  });

  it("the page scope under the dialog answers no route, raw dispatch included", async () => {
    await renderScreen();
    focusOn(inPane("page"));
    findInPage(true);
    expect(barIn("page")).toBeNull();
    // The resolver hands the raw route to the dialog's pane instead.
    expect(barIn("dialog")).not.toBeNull();
  });

  it("finds the dialog's prose and steps it with F3", async () => {
    await renderScreen();
    await openDialogBar();
    await userEvent.setup().type(fieldIn("dialog"), "foo");
    expect(statusIn("dialog")).toHaveTextContent("1 of 2");
    await keys(inPane("dialog"), "{F3}");
    expect(statusIn("dialog")).toHaveTextContent("2 of 2");
  });
});

describe("Escape inside the dialog", () => {
  it("in the bar closes the bar and leaves the dialog; a second Escape closes the dialog", async () => {
    await renderScreen();
    await openDialogBar();
    await userEvent.setup().keyboard("{Escape}");
    expect(barIn("dialog")).toBeNull();
    expect(dialogOpen()).not.toBeNull();
    expect(document.activeElement).toBe(inPane("dialog"));

    await userEvent.setup().keyboard("{Escape}");
    await waitFor(() => expect(dialogOpen()).toBeNull());
  });

  it("in the pane with the bar open closes the bar and leaves the dialog", async () => {
    await renderScreen();
    await openDialogBar();
    // A pointer press ends the bar's opening-focus hold.
    await userEvent.setup().click(inPane("dialog"));
    expect(document.activeElement).toBe(inPane("dialog"));
    await userEvent.setup().keyboard("{Escape}");
    expect(barIn("dialog")).toBeNull();
    expect(dialogOpen()).not.toBeNull();

    await userEvent.setup().keyboard("{Escape}");
    await waitFor(() => expect(dialogOpen()).toBeNull());
  });

  it("a menu opened inside the dialog over the bar takes Escape first", async () => {
    await renderScreen({ menu: true });
    await openDialogBar();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Stash actions" }));
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(menu.contains(document.activeElement)).toBe(true),
    );
    await userEvent.setup().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(barIn("dialog")).not.toBeNull();
    expect(dialogOpen()).not.toBeNull();
  });

  // F3 pressed in an open menu opens the bar and leaves the menu open.
  it.each([
    ["the bar", () => fieldIn("dialog")],
    ["the pane", () => inPane("dialog")],
  ])(
    "with a menu left open by F3, Escape in %s closes the bar and leaves the menu and the dialog open",
    async (_, target) => {
      await renderScreen({ menu: true });
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: "Stash actions" }));
      const menu = await screen.findByRole("menu");
      await waitFor(() =>
        expect(menu.contains(document.activeElement)).toBe(true),
      );
      await userEvent.setup().keyboard("{F3}");
      await waitFor(() =>
        expect(document.activeElement).toBe(fieldIn("dialog")),
      );
      expect(menu).toBeInTheDocument();
      await endOpeningHold();
      await keys(target(), "{Escape}");
      expect(barIn("dialog")).toBeNull();
      expect(menu).toBeInTheDocument();
      expect(dialogOpen()).not.toBeNull();
      // The close returns focus to its opener, the menu; Escape there closes
      // the menu and leaves the dialog.
      expect(menu.contains(document.activeElement)).toBe(true);
      await userEvent.setup().keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(dialogOpen()).not.toBeNull();
    },
  );

  it("at page level a menu left open by F3 takes Escape in the bar first; the bar stays open", async () => {
    await renderScreen({ pageOnly: true, menu: true });
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Stash actions" }));
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(menu.contains(document.activeElement)).toBe(true),
    );
    await userEvent.setup().keyboard("{F3}");
    await waitFor(() => expect(document.activeElement).toBe(fieldIn("page")));
    expect(menu).toBeInTheDocument();
    await endOpeningHold();
    await keys(fieldIn("page"), "{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(barIn("page")).not.toBeNull();
  });

  it("the bar's opening-focus hold leaves focus to a confirm prompt opened right after it", async () => {
    await renderScreen();
    await openDialogBar();
    act(() => {
      void useConfirm.getState().ask({
        title: "Drop stash?",
        body: "Gone for good.",
        confirmLabel: "Drop",
        scope: "app",
      });
    });
    await focusInDialogOf("Drop stash?");
    // The hold re-focuses a task after the field's blur; this task runs later.
    await act(() => new Promise((r) => setTimeout(r, 0)));
    const prompt = screen.getByRole("dialog", { name: "Drop stash?" });
    expect(prompt.contains(document.activeElement)).toBe(true);
  });

  // A layer under the dialog hosting the bar never holds its Escape.
  it.each([
    ["the bar", () => fieldIn("dialog")],
    ["the pane", () => inPane("dialog")],
  ])(
    "a page-level popover left open under the dialog: Escape in %s closes the bar, not the dialog",
    async (_, target) => {
      await renderScreen({ pagePopover: true });
      const body = screen.getByText("page popover body");
      const host = (el: Element) => el.closest("[data-base-ui-portal]");
      // Precondition: the popover's portal precedes the dialog's.
      expect(
        host(body)?.compareDocumentPosition(host(pane("dialog")) as Node) ?? 0,
      ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      await openDialogBar();
      await endOpeningHold();
      await keys(target(), "{Escape}");
      expect(barIn("dialog")).toBeNull();
      expect(dialogOpen()).not.toBeNull();
    },
  );
});

describe("a modal above the dialog silences its scope", () => {
  it("a confirm prompt: no route opens or steps the bar until it closes", async () => {
    await renderScreen();
    await openDialogBar();
    await userEvent.setup().type(fieldIn("dialog"), "foo");
    expect(statusIn("dialog")).toHaveTextContent("1 of 2");

    act(() => {
      void useConfirm.getState().ask({
        title: "Drop stash?",
        body: "Gone for good.",
        confirmLabel: "Drop",
        scope: "app",
      });
    });
    await screen.findByText("Drop stash?");
    await focusInDialogOf("Drop stash?");
    const prompt = screen.getByRole("dialog", { name: "Drop stash?" });
    const cancel = within(prompt).getByRole("button", { name: "Cancel" });

    await keys(cancel, "{F3}");
    expect(statusIn("dialog")).toHaveTextContent("1 of 2");
    findInPage();
    findInPage(true);
    expect(statusIn("dialog")).toHaveTextContent("1 of 2");

    await keys(cancel, "{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Drop stash?" })).toBeNull(),
    );
    expect(dialogOpen()).not.toBeNull();
    expect(barIn("dialog")).not.toBeNull();

    // Control: the prompt gone, F3 steps the bar again.
    await keys(inPane("dialog"), "{F3}");
    expect(statusIn("dialog")).toHaveTextContent("2 of 2");
  });

  it("Escape in the bar after a prompt opened over the dialog leaves the bar open", async () => {
    await renderScreen();
    await openDialogBar();
    act(() => {
      void useConfirm.getState().ask({
        title: "Drop stash?",
        body: "Gone for good.",
        confirmLabel: "Drop",
        scope: "app",
      });
    });
    await screen.findByText("Drop stash?");
    // From the DOM: the prompt may hide the dialog from the tree.
    const field = barIn("dialog")?.querySelector("input");
    if (!field) throw new Error("the dialog's bar has no field");
    fireEvent.keyDown(field, { key: "Escape", code: "Escape" });
    expect(barIn("dialog")).not.toBeNull();
  });

  it("a confirm prompt with no bar open: nothing opens one", async () => {
    await renderScreen();
    act(() => {
      void useConfirm.getState().ask({
        title: "Drop stash?",
        body: "Gone for good.",
        confirmLabel: "Drop",
        scope: "app",
      });
    });
    await focusInDialogOf("Drop stash?");
    findInPage();
    findInPage(true);
    // From the DOM: the prompt may hide the dialog from the tree.
    expect(barIn("dialog")).toBeNull();
    expect(barIn("page")).toBeNull();
  });

  it("an open drawer silences every scope", async () => {
    await renderScreen();
    const drawer = document.createElement("div");
    drawer.setAttribute("data-slot", "drawer-content");
    drawer.setAttribute("data-state", "open");
    drawer.setAttribute("data-test-drawer", "");
    document.body.append(drawer);
    focusOn(inPane("dialog"));
    findInPage(true);
    expect(barIn("dialog")).toBeNull();

    // Control: the drawer gone, the same route opens the bar.
    drawer.remove();
    findInPage(true);
    expect(barIn("dialog")).not.toBeNull();
  });
});
