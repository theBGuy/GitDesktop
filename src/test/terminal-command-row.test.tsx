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
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsScreen } from "@/features/settings/SettingsScreen";
import { TerminalCommandRow } from "@/features/settings/TerminalCommandRow";
import {
  type TerminalCommandStatus,
  terminalCommandInstall,
  terminalCommandRemove,
  terminalCommandStatus,
} from "@/lib/git/api";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  detectTerminals: vi.fn(async () => []),
  terminalCommandStatus: vi.fn(),
  terminalCommandInstall: vi.fn(),
  terminalCommandRemove: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));
vi.mock("@/lib/automations/store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/automations/store")>();
  return {
    ...actual,
    loadAutomations: vi.fn(async () => actual.normalizeAutomations(undefined)),
  };
});
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const ABSENT: TerminalCommandStatus = {
  state: "absent",
  target: "C:\\Users\\Zoë Q\\bin\\",
  onPath: null,
  shadowedBy: null,
  warning: null,
  note: null,
};
const MANAGED: TerminalCommandStatus = {
  ...ABSENT,
  state: "managed",
  onPath: true,
};
const ADD_LINE =
  "Adds a command for your terminal: gitdesktop open opens the repository in the current folder, and gitdesktop clone with an address clones one.";
const USAGE_LINE =
  "Run gitdesktop open in a repository's folder to open it here, or gitdesktop clone with an address to clone one.";
const ON_PATH = "gitdesktop is on your PATH";
const INSTALLED = "The gitdesktop command is installed";
const SHADOWED = "A new terminal runs a different gitdesktop:";

const read = vi.mocked(terminalCommandStatus);
const install = vi.mocked(terminalCommandInstall);
const remove = vi.mocked(terminalCommandRemove);
// jsdom implements no scrollIntoView; record which element each call scrolled.
const scrollIntoView = vi.fn();
let client: QueryClient;

beforeEach(() => {
  read.mockReset().mockResolvedValue(ABSENT);
  install.mockReset().mockResolvedValue(MANAGED);
  remove.mockReset().mockResolvedValue(ABSENT);
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
  useUiStore.setState(useUiStore.getInitialState(), true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const mount = () =>
  render(
    <QueryClientProvider client={client}>
      <TerminalCommandRow />
    </QueryClientProvider>,
  );
async function mountWith(status: TerminalCommandStatus) {
  read.mockResolvedValue(status);
  const view = mount();
  await waitFor(() => expect(screen.queryByText("Checking…")).toBeNull());
  return view;
}
const group = () => screen.getByRole("group", { name: "Terminal command" });
const lines = () => within(group()).getByRole("status");
/** The warning's text has the warning icon beside it, as its own flex item. */
function expectWarningIcon(warning: string) {
  const text = within(lines()).getByText(warning);
  expect(text.previousElementSibling?.tagName, "its icon").toBe("svg");
  expect(text.parentElement).toHaveClass("flex");
}
const buttons = () =>
  within(group())
    .queryAllByRole("button")
    .map((b) => b.textContent);
const button = (name: RegExp) => screen.getByRole("button", { name });

/** A promise settled by hand, for an action or a read held mid-flight. */
function held() {
  let land: (s: TerminalCommandStatus) => void = () => undefined;
  const promise = new Promise<TerminalCommandStatus>((resolve) => {
    land = resolve;
  });
  return { promise, land: (s: TerminalCommandStatus) => land(s) };
}

describe("the row's states", () => {
  it("says it is checking while the first read runs, with no button", () => {
    read.mockReturnValue(held().promise);
    mount();
    expect(screen.getByText("Checking…")).toBeInTheDocument();
    expect(buttons()).toEqual([]);
    expect(lines().textContent).toBe("");
  });

  it("absent offers Add to PATH", async () => {
    await mountWith(ABSENT);
    expect(buttons()).toEqual(["Add to PATH"]);
    expect(lines().textContent).toBe(ADD_LINE);
    expect(group()).toHaveAttribute("tabindex", "-1");
  });

  it.each([
    { onPath: true, warning: null, line: ON_PATH },
    {
      onPath: true,
      warning: "The command has lost track of GitDesktop.",
      line: INSTALLED,
    },
    {
      onPath: false,
      warning: "~/.local/bin isn't on your PATH.",
      line: INSTALLED,
    },
    { onPath: null, warning: null, line: INSTALLED },
  ])(
    "managed claims the PATH only when all is well: onPath $onPath, warning $warning",
    async ({ onPath, warning, line }) => {
      await mountWith({ ...MANAGED, onPath, warning });
      expect(lines().textContent).toBe(USAGE_LINE + line + (warning ?? ""));
      // One icon at most: the check, or the one beside the warning.
      expect(lines().querySelectorAll("svg")).toHaveLength(
        warning !== null || line === ON_PATH ? 1 : 0,
      );
      if (warning !== null) expectWarningIcon(warning);
      expect(buttons()).toEqual(["Remove"]);
    },
  );

  it("packaged has the usage line and no button", async () => {
    await mountWith({ ...MANAGED, state: "packaged" });
    expect(lines().textContent).toBe(
      `${USAGE_LINE}Comes with your Linux package`,
    );
    expect(buttons()).toEqual([]);
  });

  it.each([
    {
      warning: "This is a development build.",
      line: "This is a development build.",
    },
    { warning: null, line: "This build can't add the terminal command." },
  ])("unavailable says why once: $line", async ({ warning, line }) => {
    await mountWith({ ...ABSENT, state: "unavailable", warning });
    expect(lines().textContent).toBe(line);
    expect(buttons()).toEqual([]);
  });

  it.each([
    { status: ABSENT, label: "Add to PATH", copy: ADD_LINE },
    // Its folder is on PATH, yet a new terminal finds the other one first.
    { status: MANAGED, label: "Remove", copy: USAGE_LINE + INSTALLED },
  ])(
    "names the command that shadows ours beside $label",
    async ({ status, label, copy }) => {
      const path = "/opt/other tools/gitdesktop";
      const warning = "PATH is very long.";
      await mountWith({ ...status, shadowedBy: path, warning });
      const text = lines().textContent ?? "";
      expect(text.startsWith(copy + SHADOWED)).toBe(true);
      expect(text.endsWith(path + warning)).toBe(true);
      // One warning icon per line, no check.
      expect(lines().querySelectorAll("svg")).toHaveLength(2);
      expectWarningIcon(warning);
      expect(within(lines()).getByText(path)).toBeInTheDocument();
      expect(buttons()).toEqual([label]);
    },
  );

  it("a command that shadows ours takes back the PATH claim on its own", async () => {
    const path = "/opt/other tools/gitdesktop";
    await mountWith({ ...MANAGED, shadowedBy: path });
    expect(screen.queryByText(ON_PATH)).toBeNull();
    const text = lines().textContent ?? "";
    expect(text.startsWith(USAGE_LINE + INSTALLED + SHADOWED)).toBe(true);
  });

  it("reopened, says it is checking only over an installed command off the PATH", async () => {
    const offPath = { ...MANAGED, onPath: false, warning: "It isn't on PATH." };
    for (const { status, checking } of [
      { status: offPath, checking: true },
      { status: MANAGED, checking: false },
      { status: { ...MANAGED, onPath: null }, checking: false },
      { status: { ...ABSENT, onPath: false }, checking: false },
    ]) {
      const first = await mountWith(status);
      const [text, shown] = [lines().textContent, buttons()];
      first.unmount();
      const again = held();
      read.mockReturnValue(again.promise);
      const second = mount();
      const label = `${status.state}, onPath ${status.onPath}`;
      expect(client.isFetching(), label).toBe(1);
      expect(screen.queryAllByText("Checking…"), label).toHaveLength(
        checking ? 1 : 0,
      );
      // The last answer stays as it was meanwhile.
      expect(lines().textContent).toBe(text);
      expect(buttons()).toEqual(shown);
      await act(async () => again.land(MANAGED));
      expect(await screen.findByText(ON_PATH)).toBeInTheDocument();
      expect(screen.queryByText("Checking…")).toBeNull();
      second.unmount();
      client.clear();
    }
  });

  it("prints a warning under an absent command", async () => {
    await mountWith({ ...ABSENT, warning: "PATH is very long." });
    expect(lines().textContent).toBe(`${ADD_LINE}PATH is very long.`);
    expectWarningIcon("PATH is very long.");
  });

  it.each([ABSENT, MANAGED, { ...MANAGED, state: "packaged" as const }])(
    "sets the words to type apart from the sentence: $state",
    async (status) => {
      await mountWith(status);
      const typed = [...lines().querySelectorAll("code")];
      expect(typed.map((node) => node.textContent)).toEqual([
        "gitdesktop open",
        "gitdesktop clone",
      ]);
      for (const node of typed) expect(node).toHaveClass("text-foreground");
    },
  );
});

describe("a failed read", () => {
  it("gives the reason and Retry, and no state copy", async () => {
    read.mockRejectedValue(new Error("registry locked"));
    const user = userEvent.setup();
    mount();
    await waitFor(() => expect(screen.queryByText("Checking…")).toBeNull());
    expect(screen.queryByRole("button", { name: "Add to PATH" })).toBeNull();
    expect(lines().textContent).toBe(
      "Couldn't check the terminal command. registry locked",
    );
    read.mockResolvedValue(MANAGED);
    await user.click(button(/Retry/));
    expect(await screen.findByText(ON_PATH)).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
    expect(buttons()).toEqual(["Remove"]);
    // Retry left the page under the user's focus.
    expect(group()).toHaveFocus();
  });

  it("keeps an earlier answer under the notice", async () => {
    await mountWith(MANAGED);
    read.mockRejectedValue(new Error("registry locked"));
    await act(() => client.refetchQueries());
    await screen.findByRole("button", { name: "Retry" });
    expect(lines().textContent).toBe(
      `Couldn't check the terminal command. registry locked${USAGE_LINE}${ON_PATH}`,
    );
    expect(buttons()).toEqual(["Retry", "Remove"]);
  });
});

describe("Add and Remove", () => {
  it("holds with a reason, then swaps to Remove under the same focus", async () => {
    const user = userEvent.setup();
    const adding = held();
    install.mockReturnValue(adding.promise);
    await mountWith(ABSENT);
    await user.click(button(/Add to PATH/));
    const busy = button(/Adding…/);
    expect(busy.querySelector("svg")).toHaveAttribute(
      "data-icon",
      "inline-start",
    );
    expect(busy).toHaveAttribute("aria-disabled", "true");
    expect(busy).toHaveAccessibleDescription("Adding gitdesktop to your PATH…");
    await user.click(busy);
    expect(install).toHaveBeenCalledTimes(1);

    const note = "Added. Open a new terminal to use it.";
    await act(async () => adding.land({ ...MANAGED, note }));
    expect(await screen.findByText(ON_PATH)).toBeInTheDocument();
    expect(button(/Remove/)).toHaveFocus();
    expect(vi.mocked(toast.success).mock.calls).toEqual([[note]]);
    expect(client.getQueryData(["terminal-command-status"])).toEqual(MANAGED);

    await user.click(button(/Remove/));
    expect(await screen.findByText(/^Adds a command/)).toBeInTheDocument();
    expect(button(/Add to PATH/)).toHaveFocus();
    // No note, no toast.
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("an Enter still held after Add doesn't press Remove", async () => {
    const user = userEvent.setup();
    await mountWith(ABSENT);
    button(/Add to PATH/).focus();
    await user.keyboard("{Enter}");
    await screen.findByText(ON_PATH);
    await waitFor(() => expect(button(/Remove/)).toHaveFocus());
    const target = button(/Remove/);
    const free = fireEvent.keyDown(target, { key: "Enter", repeat: true });
    expect(free).toBe(false);
    // A browser activates a button on an Enter keydown left unprevented.
    if (free) fireEvent.click(target);
    expect(remove).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("a removal that leaves no button lands focus on the row", async () => {
    const user = userEvent.setup();
    remove.mockResolvedValue({ ...MANAGED, state: "packaged" });
    await mountWith(MANAGED);
    await user.click(button(/Remove/));
    await screen.findByText("Comes with your Linux package");
    await waitFor(() => expect(buttons()).toEqual([]));
    expect(group()).toHaveFocus();
  });

  it("a status read begun before the write can't land over its result", async () => {
    const user = userEvent.setup();
    await mountWith(ABSENT);
    const stale = held();
    read.mockReturnValue(stale.promise);
    act(() => void client.refetchQueries());
    expect(client.isFetching(), "the stale read is in flight").toBe(1);
    await user.click(button(/Add to PATH/));
    await screen.findByText(ON_PATH);
    await act(async () => stale.land(ABSENT));
    // The cache answers before the row re-renders, so it is what can't race.
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(client.getQueryData(["terminal-command-status"])).toEqual(MANAGED);
    expect(buttons()).toEqual(["Remove"]);
  });

  it("a failed Add says why in place, and the same button tries again", async () => {
    const user = userEvent.setup();
    install.mockRejectedValueOnce({ kind: "io", message: "access denied" });
    await mountWith(ABSENT);
    await user.click(button(/Add to PATH/));
    const line = await screen.findByText(
      /^Couldn't add gitdesktop to your PATH\. .*access denied/,
    );
    expect(lines()).toContainElement(line);
    expect(toast.error).not.toHaveBeenCalled();
    expect(button(/Add to PATH/)).toHaveFocus();

    const adding = held();
    install.mockReturnValue(adding.promise);
    await user.click(button(/Add to PATH/));
    expect(install).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/^Couldn't add/)).toBeNull();
    await act(async () => adding.land(MANAGED));
    expect(await screen.findByText(ON_PATH)).toBeInTheDocument();
  });

  it.each([
    {
      label: /Add to PATH/,
      from: ABSENT,
      action: install,
      failure: "Couldn't add gitdesktop to your PATH.",
    },
    {
      label: /Remove/,
      from: MANAGED,
      action: remove,
      failure: "Couldn't remove gitdesktop from your PATH.",
    },
  ])(
    "$failure is one toast once the row is gone",
    async ({ label, from, action, failure }) => {
      const user = userEvent.setup();
      let fail: (e: Error) => void = () => undefined;
      action.mockReturnValue(
        new Promise((_, reject) => {
          fail = reject;
        }),
      );
      const view = await mountWith(from);
      await user.click(button(label));
      view.unmount();
      await act(async () => fail(new Error("access denied")));
      expect(vi.mocked(toast.error).mock.calls.map(([text]) => text)).toEqual([
        `${failure} access denied`,
      ]);
      // Back on the row, a second press is possible.
      await mountWith(from);
      expect(button(label)).toBeEnabled();
    },
  );

  it("a status read begun before a failed action doesn't take its line away", async () => {
    const user = userEvent.setup();
    let fail: (e: Error) => void = () => undefined;
    install.mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    await mountWith(ABSENT);
    const early = held();
    read.mockReturnValue(early.promise);
    act(() => void client.refetchQueries());
    expect(client.isFetching(), "the early read is in flight").toBe(1);
    await user.click(button(/Add to PATH/));
    await act(async () => fail(new Error("access denied")));
    const line = "Couldn't add gitdesktop to your PATH. access denied";
    expect(screen.getByText(line)).toBeInTheDocument();
    // The next answer's timestamp must differ from the first's.
    await act(() => new Promise((r) => setTimeout(r, 5)));
    await act(async () => early.land(ABSENT));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(button(/Add to PATH/)).toBeEnabled();
    // Its path may be long and unbroken.
    expect(lines()).toHaveClass("wrap-anywhere");
  });

  it("a failed Remove's line goes when a newer status arrives", async () => {
    const user = userEvent.setup();
    remove.mockRejectedValue(new Error("file in use"));
    await mountWith(MANAGED);
    await user.click(button(/Remove/));
    await screen.findByText(
      "Couldn't remove gitdesktop from your PATH. file in use",
    );
    expect(buttons()).toEqual(["Remove"]);
    // The next answer's timestamp must differ from the first's.
    await act(() => new Promise((r) => setTimeout(r, 5)));
    await act(() => client.refetchQueries());
    await waitFor(() =>
      expect(screen.queryByText(/^Couldn't remove/)).toBeNull(),
    );
  });
});

describe("the deep link", () => {
  let frames: Map<number, FrameRequestCallback>;
  beforeEach(() => {
    let next = 0;
    frames = new Map();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      next += 1;
      frames.set(next, cb);
      return next;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    useUiStore.setState({ settingsAnchor: "terminal-command" });
  });

  it("scrolls to the row, then focuses the group a frame later", async () => {
    await mountWith(ABSENT);
    expect(scrollIntoView.mock.contexts).toEqual([group()]);
    expect(useUiStore.getState().settingsAnchor).toBeNull();
    expect(group()).not.toHaveFocus();
    act(() => {
      for (const cb of [...frames.values()]) cb(0);
    });
    expect(group()).toHaveFocus();
    expect(group()).toHaveAttribute("data-anchor-landed");
    act(() => button(/Add to PATH/).focus());
    expect(group()).not.toHaveAttribute("data-anchor-landed");
  });

  it("cancels the landing frame on unmount", async () => {
    const view = await mountWith(ABSENT);
    const cancel = vi.mocked(window.cancelAnimationFrame);
    cancel.mockClear();
    const pending = [...frames.keys()];
    view.unmount();
    expect(
      pending.some((id) => cancel.mock.calls.some(([c]) => c === id)),
    ).toBe(true);
  });
});

it("shows in Settings with Hide AI on, and Add leaves nothing to save", async () => {
  vi.mocked(loadSettings).mockResolvedValue({
    ...structuredClone(DEFAULT_SETTINGS),
    hideAi: true,
  });
  const user = userEvent.setup();
  act(() => useUiStore.getState().openSettings("terminal", "terminal-command"));
  render(
    <QueryClientProvider client={client}>
      <SettingsScreen />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(group()).toHaveFocus());
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "AI" })).toBeNull(),
  );
  await user.click(await screen.findByRole("button", { name: "Add to PATH" }));
  expect(await screen.findByText(ON_PATH)).toBeInTheDocument();
  expect(screen.queryByText("You have unsaved changes")).toBeNull();
});
