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
import {
  FOLDER_MENU_STATUS_KEY,
  FolderMenuRow,
} from "@/features/settings/FolderMenuRow";
import { GitHubLinksRow } from "@/features/settings/GitHubLinksRow";
import { SettingsScreen } from "@/features/settings/SettingsScreen";
import {
  type FolderMenuStatus,
  folderMenuStatus,
  folderMenuTurnOff,
  folderMenuTurnOn,
  githubLinksStatus,
} from "@/lib/git/api";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

const host = vi.hoisted(() => ({
  platform: "windows" as "windows" | "mac" | "linux",
}));

vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get platform() {
    return host.platform;
  },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  folderMenuStatus: vi.fn(),
  folderMenuTurnOn: vi.fn(),
  folderMenuTurnOff: vi.fn(),
  githubLinksStatus: vi.fn(),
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

const OFF: FolderMenuStatus = { state: "off", warning: null };
const ON: FolderMenuStatus = { state: "on", warning: null };
const HALF =
  "The menu entry has changed. Turn this off and on again to restore it.";
const ON_HALF: FolderMenuStatus = { state: "on", warning: HALF };
const DEV_BUILD =
  "This is a development build, so it can't change your folder menus.";
const UNAVAILABLE: FolderMenuStatus = {
  state: "unavailable",
  warning: DEV_BUILD,
};

const TEXT = {
  windows: {
    off: "Adds Open in GitDesktop to the menu you get when you right-click a folder or drive in File Explorer, or the empty space inside one. On Windows 11, it's under Show more options.",
    on: "Right-click a folder or drive in File Explorer, or the empty space inside one, and choose Open in GitDesktop. On Windows 11, it's under Show more options.",
    check: "Open in GitDesktop is in your folder menus",
  },
  linux: {
    off: "Adds Open in GitDesktop to the menu you get when you right-click a folder in Dolphin, or the empty space inside one. In Thunar, it's under Send To when you right-click a folder.",
    on: "Right-click a folder in Dolphin, or the empty space inside one, and choose Open in GitDesktop. In Thunar, it's under Send To when you right-click a folder.",
    check: "Open in GitDesktop is set up for Dolphin and Thunar",
  },
};
const { off: ABOUT, on: USE, check: IS_IN } = TEXT.windows;
const UNREAD = "Couldn't check the folder menus. registry locked";

const read = vi.mocked(folderMenuStatus);
const turnOn = vi.mocked(folderMenuTurnOn);
const turnOff = vi.mocked(folderMenuTurnOff);
// jsdom implements no scrollIntoView; record which element each call scrolled.
const scrollIntoView = vi.fn();
let client: QueryClient;

beforeEach(() => {
  host.platform = "windows";
  read.mockReset().mockResolvedValue(OFF);
  turnOn.mockReset().mockResolvedValue(ON);
  turnOff.mockReset().mockResolvedValue(OFF);
  vi.mocked(githubLinksStatus).mockReset().mockResolvedValue({
    state: "off",
    handler: null,
    remedy: null,
    warning: null,
    note: null,
  });
  vi.mocked(saveSettingsMerged).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  scrollIntoView.mockReset();
  Element.prototype.scrollIntoView = scrollIntoView;
  useUiStore.setState(useUiStore.getInitialState(), true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  for (const end of unsettled.splice(0)) end();
  await settle();
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const mount = () =>
  render(
    <QueryClientProvider client={client}>
      <FolderMenuRow />
    </QueryClientProvider>,
  );
async function mountWith(status: FolderMenuStatus) {
  read.mockResolvedValue(status);
  const view = mount();
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await waitFor(() => expect(screen.queryByText("Checking…")).toBeNull());
  return view;
}
async function mountUnread() {
  read.mockRejectedValue(new Error("registry locked"));
  const view = mount();
  await screen.findByRole("button", { name: "Retry" });
  return view;
}
const group = () =>
  screen.getByRole("group", { name: '"Open in GitDesktop" in folder menus' });
/** The row's own region: a busy button's spinner has the same role. */
function lines() {
  const region = within(group())
    .getAllByRole("status")
    .find((node) => node.tagName === "DIV");
  if (region === undefined) throw new Error("no status region");
  return region;
}
const icons = () => lines().querySelectorAll("svg").length;
const buttons = () =>
  within(group())
    .queryAllByRole("button")
    .map((b) => b.textContent);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const cached = () =>
  client.getQueryData<FolderMenuStatus>(FOLDER_MENU_STATUS_KEY);
const errors = () => vi.mocked(toast.error).mock.calls.map(([text]) => text);
/** A task later, all that an answer set off has run. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 5)));
const reread = () => act(() => client.refetchQueries());

/** A promise settled by hand, for a change or a read held mid-flight. */
const unsettled: (() => void)[] = [];
function held<T = FolderMenuStatus>() {
  let land: (value: T) => void = () => undefined;
  let fail: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    land = resolve;
    fail = reject;
  });
  // A change left running would overlap those of the tests after it.
  promise.catch(() => undefined);
  unsettled.push(() => fail(new Error("the test is over")));
  return {
    promise,
    land: (value: T) => land(value),
    fail: (e: unknown) => fail(e),
  };
}

describe.each(["windows", "linux"] as const)("the states on %s", (on) => {
  beforeEach(() => {
    host.platform = on;
  });
  const text = TEXT[on];

  it("says it is checking while the first read runs, with no button", () => {
    read.mockReturnValue(held().promise);
    mount();
    expect(screen.getByText("Checking…")).toBeInTheDocument();
    expect(buttons()).toEqual([]);
    expect(lines().textContent).toBe("");
  });

  it.each([
    {
      name: "off",
      status: OFF,
      shown: ["Turn on"],
      copy: text.off,
      found: "",
      svgs: 0,
    },
    {
      name: "on",
      status: ON,
      shown: ["Turn off"],
      copy: text.on,
      found: text.check,
      svgs: 1,
    },
    {
      name: "on with a warning",
      status: ON_HALF,
      shown: ["Turn off"],
      copy: text.on,
      found: HALF,
      svgs: 1,
    },
    {
      name: "unavailable",
      status: UNAVAILABLE,
      shown: [],
      copy: DEV_BUILD,
      found: "",
      svgs: 0,
    },
  ])(
    "$name, then over a failed read, then read again",
    async ({ status, shown, copy, found, svgs }) => {
      await mountWith(status);
      const answered = () => {
        expect(lines().textContent).toBe(copy + found);
        expect(buttons()).toEqual(shown);
        expect(icons()).toBe(svgs);
      };
      answered();
      read.mockRejectedValue(new Error("registry locked"));
      await reread();
      await screen.findByRole("button", { name: "Retry" });
      expect(lines().textContent).toBe(UNREAD + copy);
      expect(icons()).toBe(0);
      // The state's button keeps its place at the edge.
      expect(buttons()).toEqual(["Retry", ...shown]);

      read.mockResolvedValue(status);
      await userEvent.setup().click(button("Retry"));
      await waitFor(answered);
      // Retry left the page under the user's focus.
      expect(group()).toHaveFocus();
    },
  );

  it("gives the reason, Turn off and Retry when nothing was ever read", async () => {
    await mountUnread();
    expect(lines().textContent).toBe(UNREAD);
    expect(lines().firstElementChild).toHaveClass("text-destructive");
    expect(buttons()).toEqual(["Turn off", "Retry"]);
  });

  it.each([
    {
      label: "Turn on",
      from: OFF,
      run: turnOn,
      after: ON_HALF,
      shown: ["Turn off"],
      text: `Couldn't turn this on. access denied${text.on}${HALF}`,
    },
    {
      label: "Turn off",
      from: ON,
      run: turnOff,
      after: ON,
      shown: ["Turn off"],
      text: `Couldn't turn this off. access denied${text.on}${text.check}`,
    },
  ])(
    "a failed $label shows the reason over what a new read says",
    async ({ label, from, run, after, shown, text: want }) => {
      await mountWith(from);
      run.mockRejectedValue(new Error("access denied"));
      read.mockResolvedValue(after);
      await userEvent.setup().click(button(label));
      await screen.findByText(/access denied/);
      expect(read).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(lines().textContent).toBe(want));
      expect(buttons()).toEqual(shown);
      expect(errors()).toEqual([]);
    },
  );
});

describe("what the lines look like", () => {
  it("a warning has its icon, the check line is a success, a reason is muted", async () => {
    let view = await mountWith(ON_HALF);
    const warning = within(lines()).getByText(HALF);
    expect(warning.previousElementSibling?.tagName).toBe("svg");
    expect(warning.parentElement).toHaveClass("flex", "text-warning");
    // A path in it may be long and unbroken.
    expect(lines()).toHaveClass("wrap-anywhere");
    view.unmount();
    view = await mountWith(ON);
    expect(within(lines()).getByText(IS_IN).parentElement).toHaveClass(
      "text-success",
    );
    view.unmount();
    await mountWith(UNAVAILABLE);
    expect(within(lines()).getByText(DEV_BUILD)).toHaveClass(
      "text-muted-foreground",
    );
  });
});

it("draws nothing and reads nothing on a Mac", async () => {
  host.platform = "mac";
  const { container } = mount();
  await settle();
  expect(container).toBeEmptyDOMElement();
  expect(read).not.toHaveBeenCalled();
});

describe("a read that runs again", () => {
  it("keeps the last answer up in a row opened again", async () => {
    const view = await mountWith(ON);
    view.unmount();
    const again = held();
    read.mockReturnValue(again.promise);
    mount();
    expect(read).toHaveBeenCalledTimes(2);
    expect(lines().textContent).toBe(USE + IS_IN);
    expect(screen.queryByText("Checking…")).toBeNull();
    await act(async () => again.land(OFF));
    await screen.findByText(ABOUT);
  });

  /** The read starts over, with no answer yet. */
  async function readAgain() {
    const again = held();
    read.mockReturnValue(again.promise);
    act(
      () => void client.invalidateQueries({ queryKey: FOLDER_MENU_STATUS_KEY }),
    );
    await settle();
    expect(client.isFetching(), "still reading").toBe(1);
    return again;
  }

  it("after a failure holds the line and the buttons still until it ends", async () => {
    await mountUnread();
    const nodes = [button("Turn off"), button("Retry")];
    nodes[0].focus();
    const again = await readAgain();
    expect([button("Turn off"), button("Retry")]).toEqual(nodes);
    expect(nodes[0]).toHaveFocus();
    expect(lines().textContent).toBe(UNREAD);
    expect(screen.getByText("Checking…")).toBeInTheDocument();
    await act(async () => again.fail(new Error("access denied")));
    await settle();
    expect(lines().textContent).toBe(
      "Couldn't check the folder menus. access denied",
    );
    const last = await readAgain();
    await act(async () => last.land(ON));
    await screen.findByText(IS_IN);
    expect(lines().textContent).toBe(USE + IS_IN);
    expect(buttons()).toEqual(["Turn off"]);
  });

  it("after a failure doesn't stand in the way of Turn off", async () => {
    await mountUnread();
    const again = await readAgain();
    const turning = held();
    turnOff.mockReturnValue(turning.promise);
    await userEvent.setup().click(button("Turn off"));
    expect(buttons()).toEqual(["Turning off…", "Retry"]);
    expect(screen.queryByText("Checking…")).toBeNull();
    await act(async () => turning.land(OFF));
    await screen.findByText(ABOUT);
    await act(async () => again.land(ON));
    await settle();
    expect(cached()).toEqual(OFF);
    expect(lines().textContent).toBe(ABOUT);
    expect(buttons()).toEqual(["Turn on"]);
    expect(button("Turn on")).toHaveFocus();
  });

  it("begun before a failed Turn off isn't the one that answers", async () => {
    await mountUnread();
    const turning = held();
    turnOff.mockReturnValue(turning.promise);
    await userEvent.setup().click(button("Turn off"));
    const early = held();
    read.mockReturnValue(early.promise);
    act(() => void client.refetchQueries());
    expect(client.isFetching(), "the early read is in flight").toBe(1);
    read.mockResolvedValue(ON_HALF);
    await act(async () => turning.fail(new Error("access denied")));
    await screen.findByText(HALF);
    await act(async () => early.land(OFF));
    await settle();
    expect(cached()).toEqual(ON_HALF);
  });

  it("begun before a write can't land over its answer", async () => {
    await mountWith(OFF);
    const stale = held();
    read.mockReturnValue(stale.promise);
    act(() => void client.refetchQueries());
    expect(client.isFetching(), "the stale read is in flight").toBe(1);
    await userEvent.setup().click(button("Turn on"));
    await screen.findByText(IS_IN);
    await act(async () => stale.land(OFF));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await settle();
    expect(cached()).toEqual(ON);
    expect(buttons()).toEqual(["Turn off"]);
  });

  it("in the middle of a press changes nothing on screen", async () => {
    const turning = held();
    turnOn.mockReturnValue(turning.promise);
    await mountWith(OFF);
    await userEvent.setup().click(button("Turn on"));
    read.mockResolvedValue(ON_HALF);
    await reread();
    await settle();
    expect(cached()).toEqual(ON_HALF);
    expect(buttons()).toEqual(["Turning on…"]);
    expect(lines().textContent).toBe(ABOUT);
    await act(async () => turning.land(ON));
    await screen.findByText(IS_IN);
  });

  it("moves no focus from elsewhere when it takes the button away", async () => {
    await mountWith(ON);
    read.mockResolvedValue(UNAVAILABLE);
    await reread();
    await screen.findByText(DEV_BUILD);
    expect(document.body).toHaveFocus();
  });
});

const CASES = [
  {
    label: "Turn on",
    from: OFF,
    run: turnOn,
    busyLabel: "Turning on…",
    reason: "Turning this on…",
    failure: "Couldn't turn this on.",
    toasted: `Couldn't turn on "Open in GitDesktop" in folder menus. no access`,
    text: ABOUT,
  },
  {
    label: "Turn off",
    from: ON,
    run: turnOff,
    busyLabel: "Turning off…",
    reason: "Turning this off…",
    failure: "Couldn't turn this off.",
    toasted: `Couldn't turn off "Open in GitDesktop" in folder menus. no access`,
    text: USE + IS_IN,
  },
];

describe("a press", () => {
  it("swaps the button under the same focus and reads nothing", async () => {
    const user = userEvent.setup();
    await mountWith(OFF);
    const node = button("Turn on");
    await user.click(node);
    await screen.findByText(IS_IN);
    expect(button("Turn off")).toBe(node);
    expect(node).toHaveFocus();
    expect(cached()).toEqual(ON);
    await user.click(node);
    await screen.findByText(ABOUT);
    expect(button("Turn on")).toBe(node);
    expect(node).toHaveFocus();
    expect(lines().textContent).toBe(ABOUT);
    expect(read).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each(CASES)(
    "$label holds every button with its reason and runs once",
    async ({ label, from, run, busyLabel, reason, text }) => {
      const user = userEvent.setup();
      run.mockReturnValue(held<never>().promise);
      await mountWith(from);
      read.mockRejectedValue(new Error("registry locked"));
      await reread();
      await screen.findByRole("button", { name: "Retry" });
      await user.click(button(label));
      // The spinner puts its own label ahead of the words.
      const pressed = button(new RegExp(`${busyLabel}$`));
      for (const b of [pressed, button("Retry")]) {
        await user.click(b);
        expect(b).toHaveAttribute("aria-disabled", "true");
        expect(b).toHaveAccessibleDescription(reason);
      }
      expect(run).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(2);
      expect(lines().textContent).toBe(UNREAD + text.replace(IS_IN, ""));
    },
  );

  it.each(
    CASES.flatMap((c) => [
      { ...c, how: "an AppError", error: { kind: "io", message: "no access" } },
      { ...c, how: "an Error", error: new Error("no access") },
    ]),
  )(
    "$label that fails with $how keeps its reason until a press or another state",
    async ({ label, from, run, failure, error, text }) => {
      const user = userEvent.setup();
      run.mockRejectedValueOnce(error);
      await mountWith(from);
      await user.click(button(label));
      const line = await screen.findByText(`${failure} no access`);
      expect(line).toHaveClass("text-destructive");
      expect(button(label)).toHaveFocus();
      await settle();
      await reread();
      await settle();
      expect(lines().textContent).toBe(`${failure} no access${text}`);

      run.mockRejectedValueOnce(error);
      await user.click(button(label));
      await screen.findByText(`${failure} no access`);
      read.mockResolvedValue(UNAVAILABLE);
      await reread();
      await waitFor(() => expect(lines().textContent).toBe(DEV_BUILD));

      expect(run).toHaveBeenCalledTimes(2);
    },
  );

  it.each(CASES)(
    "$label takes the earlier failure's line away at once",
    async ({ label, from, run, busyLabel, failure, text }) => {
      const user = userEvent.setup();
      run.mockRejectedValueOnce(new Error("no access"));
      await mountWith(from);
      await user.click(button(label));
      await screen.findByText(`${failure} no access`);
      const second = held();
      run.mockReturnValue(second.promise);
      await user.click(button(label));
      expect(buttons()).toEqual([busyLabel]);
      expect(lines().textContent).toBe(text);
      await act(async () => second.land(from));
      await settle();
    },
  );

  it.each(CASES)(
    "$label that fails once the row is gone is one toast that names it",
    async ({ label, from, run, toasted }) => {
      const running = held<never>();
      run.mockReturnValue(running.promise);
      const view = await mountWith(from);
      await userEvent.setup().click(button(label));
      view.unmount();
      await act(async () => running.fail(new Error("no access")));
      await settle();
      expect(errors()).toEqual([toasted]);
      await mountWith(from);
      expect(screen.queryByText(/no access/)).toBeNull();
    },
  );

  it("Turn off that fails over a failed read says both", async () => {
    await mountUnread();
    turnOff.mockRejectedValue(new Error("access denied"));
    await userEvent.setup().click(button("Turn off"));
    await screen.findByText(/access denied/);
    expect(lines().textContent).toBe(
      `${UNREAD}Couldn't turn this off. access denied`,
    );
    expect(buttons()).toEqual(["Turn off", "Retry"]);
  });

  describe("that ends after another was started", () => {
    /** One system: what a change does to it when it runs is what every read says since.
     *  Each press is in a row opened for it, and the one before closes. */
    function backend(holds: FolderMenuStatus) {
      const system = { holds, isReadable: true };
      read.mockImplementation(async () => {
        if (!system.isReadable) throw new Error("registry locked");
        return system.holds;
      });
      let view: ReturnType<typeof mount> | null = null;
      async function press(label: keyof typeof RESULTS) {
        const { run, after, answer } = RESULTS[label];
        const call = held();
        run.mockReturnValueOnce(call.promise);
        view?.unmount();
        view = mount();
        // Waits for this button, not for "Checking…" to go: a row opened again first draws the
        // last answer, which can have the other button.
        const target = await screen.findByRole("button", { name: label });
        await userEvent.setup().click(target);
        read.mockClear();
        return {
          run: () => {
            system.holds = after;
          },
          answer: async () => {
            await act(async () => call.land(answer));
            await settle();
          },
          fail: async () => {
            await act(async () => call.fail(new Error("no access")));
            await settle();
          },
        };
      }
      return { system, press, close: () => view?.unmount() };
    }
    const RESULTS = {
      "Turn on": { run: turnOn, after: ON, answer: ON },
      "Turn off": { run: turnOff, after: OFF, answer: OFF },
    };
    function expectRow(status: FolderMenuStatus, said = "") {
      const isOn = status.state === "on";
      const shown = isOn ? "Turn off" : "Turn on";
      expect(cached()).toEqual(status);
      expect(lines().textContent).toBe(said + (isOn ? USE + IS_IN : ABOUT));
      expect(buttons()).toEqual([shown]);
      expect(button(shown)).toHaveFocus();
      expect(errors()).toEqual([]);
      expect(toast.success).not.toHaveBeenCalled();
    }

    it.each([
      { ran: "older, newer", answered: "older, newer" },
      { ran: "older, newer", answered: "newer, older" },
      { ran: "newer, older", answered: "older, newer" },
      { ran: "newer, older", answered: "newer, older" },
    ])(
      "shows what the system holds: ran $ran, answered $answered",
      async ({ ran, answered }) => {
        const { system, press } = backend(OFF);
        // An entry that can't be read offers Turn off, whatever is there.
        system.isReadable = false;
        const older = await press("Turn off");
        system.isReadable = true;
        const newer = await press("Turn on");
        const inOrder = (order: string) =>
          order === "older, newer" ? [older, newer] : [newer, older];
        for (const change of inOrder(ran)) change.run();
        for (const change of inOrder(answered)) await change.answer();
        expectRow(ran === "older, newer" ? ON : OFF);
        expect(read).toHaveBeenCalledTimes(2);
      },
    );

    it("shows what the system holds after three, whatever their order", async () => {
      const { press } = backend(OFF);
      const a = await press("Turn on");
      const b = await press("Turn on");
      b.run();
      const c = await press("Turn off");
      c.run();
      a.run();
      for (const change of [b, a, c]) await change.answer();
      expect(read).toHaveBeenCalledTimes(3);
      expectRow(ON);
    });

    it.each(["fails", "succeeds"])(
      "is silent before the newer one answers, and ends nothing: it %s",
      async (how) => {
        const { system, press } = backend(OFF);
        const older = await press("Turn on");
        const newer = await press("Turn on");
        if (how === "succeeds") {
          older.run();
          await older.answer();
        } else await older.fail();
        expect(errors()).toEqual([]);
        expect(read).toHaveBeenCalledOnce();
        expect(cached()).toEqual(system.holds);
        expect(lines().textContent).toBe(ABOUT);
        const running = button(/Turning on…$/);
        expect(running).toHaveAttribute("aria-disabled", "true");
        expect(running).toHaveFocus();
        newer.run();
        await newer.answer();
        expect(read).toHaveBeenCalledTimes(2);
        expectRow(ON);
      },
    );

    it("is silent when it fails after the newer one answered", async () => {
      const { press } = backend(OFF);
      const older = await press("Turn on");
      const newer = await press("Turn on");
      newer.run();
      await newer.answer();
      expectRow(ON);
      await older.fail();
      expect(read).toHaveBeenCalledTimes(2);
      expectRow(ON);
    });

    it("shows what it left behind when it failed after the newer one", async () => {
      const { system, press } = backend(OFF);
      const older = await press("Turn on");
      const newer = await press("Turn on");
      newer.run();
      await newer.answer();
      expectRow(ON);
      system.holds = OFF;
      await older.fail();
      expectRow(OFF);
    });

    it("leaves the newer one to report its own failure, over a new read", async () => {
      const { press } = backend(OFF);
      const older = await press("Turn on");
      const newer = await press("Turn on");
      older.run();
      await newer.fail();
      expect(read).toHaveBeenCalledOnce();
      expectRow(ON, "Couldn't turn this on. no access");
      await older.answer();
      expect(read).toHaveBeenCalledTimes(2);
      expectRow(ON, "Couldn't turn this on. no access");
    });

    it("overlaps nothing once it only reads again", async () => {
      const { press } = backend(OFF);
      const older = await press("Turn on");
      const again = held();
      read.mockReturnValueOnce(again.promise);
      await older.fail();
      expect(client.isFetching(), "still reading").toBe(1);
      const newer = await press("Turn on");
      await act(async () => again.land(OFF));
      await settle();
      expect(errors()).toEqual([]);
      newer.run();
      await newer.answer();
      expect(read).not.toHaveBeenCalled();
      expectRow(ON);
    });

    it("overlaps nothing once it failed", async () => {
      const { press } = backend(OFF);
      await (await press("Turn on")).fail();
      const next = await press("Turn on");
      next.run();
      await next.answer();
      expect(read).not.toHaveBeenCalled();
      expectRow(ON);
    });
  });

  it.each(CASES)(
    "$label brings the whole row into view once it ended, well or not",
    async ({ label, from, run }) => {
      const user = userEvent.setup();
      await mountWith(from);
      const running = held<never>();
      run.mockReturnValue(running.promise);
      const seen: (string | null)[] = [];
      scrollIntoView.mockImplementation(() => seen.push(lines().textContent));
      await user.click(button(label));
      expect(scrollIntoView, "while it runs").not.toHaveBeenCalled();
      await act(async () => running.fail(new Error("no access")));
      await settle();
      expect(scrollIntoView.mock.calls).toEqual([
        [{ block: "nearest", behavior: "instant" }],
      ]);
      expect(scrollIntoView.mock.contexts).toEqual([group()]);
      expect(seen[0], "with the line it added").toContain("no access");
      run.mockResolvedValue(from);
      await user.click(button(label));
      await settle();
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      // An answer nobody pressed for moves nothing.
      await reread();
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
    },
  );

  it("on Retry brings the row into view with what it found", async () => {
    await mountUnread();
    read.mockResolvedValue(ON_HALF);
    const seen: (string | null)[] = [];
    scrollIntoView.mockImplementation(() => seen.push(lines().textContent));
    await userEvent.setup().click(button("Retry"));
    await settle();
    expect(seen).toEqual([USE + HALF]);
  });

  it.each(CASES)(
    "that is a double click's second never runs $label",
    async ({ label, from, run }) => {
      await mountWith(from);
      fireEvent.click(button(label), { detail: 2 });
      expect(run).toHaveBeenCalledTimes(0);
      fireEvent.click(button(label), { detail: 1 });
      expect(run).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(buttons()).not.toEqual([label]));
      await settle();
    },
  );

  it("of an Enter still held after Turn on doesn't run Turn off", async () => {
    const user = userEvent.setup();
    await mountWith(OFF);
    button("Turn on").focus();
    await user.keyboard("{Enter}");
    await screen.findByText(IS_IN);
    const target = button("Turn off");
    expect(target).toHaveFocus();
    expect(fireEvent.keyDown(target, { key: "Enter", repeat: true })).toBe(
      false,
    );
    expect(turnOff).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(turnOff).toHaveBeenCalledTimes(1);
    await screen.findByText(ABOUT);
  });

  it("of an Enter still held doesn't press Retry again", async () => {
    await mountUnread();
    const target = button("Retry");
    expect(fireEvent.keyDown(target, { key: "Enter", repeat: true })).toBe(
      false,
    );
    expect(fireEvent.keyDown(target, { key: "Enter" })).toBe(true);
  });

  it("that leaves no button lands focus on the row", async () => {
    turnOff.mockResolvedValue(UNAVAILABLE);
    await mountWith(ON);
    await userEvent.setup().click(button("Turn off"));
    await screen.findByText(DEV_BUILD);
    expect(buttons()).toEqual([]);
    expect(group()).toHaveFocus();
  });
});

describe("the deep link", () => {
  const START = { block: "start", behavior: "instant" };
  const RING = "data-anchor-landed";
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
    useUiStore.setState({ settingsAnchor: "folder-menus" });
  });
  const runFrames = () =>
    act(() => {
      for (const [id, cb] of [...frames]) {
        frames.delete(id);
        cb(0);
      }
    });

  it("scrolls to the row, then scrolls again and focuses it a frame later", async () => {
    await mountWith(OFF);
    expect(scrollIntoView.mock.contexts).toEqual([group()]);
    expect(scrollIntoView).toHaveBeenLastCalledWith(START);
    expect(useUiStore.getState().settingsAnchor).toBeNull();
    expect(group()).not.toHaveFocus();
    runFrames();
    expect(scrollIntoView.mock.contexts).toEqual([group(), group()]);
    expect(group()).toHaveFocus();
    expect(group()).toHaveAttribute(RING);
    act(() => button("Turn on").focus());
    expect(group()).not.toHaveAttribute(RING);
  });

  it("keeps the landing's ring while another window is in front", async () => {
    await mountWith(OFF);
    runFrames();
    // The browser blurs the element then, and leaves it the active one.
    fireEvent.blur(group());
    expect(group()).toHaveFocus();
    expect(group()).toHaveAttribute(RING);
  });

  it.each(["answers", "fails"])(
    "scrolls once more when the first read %s after the landing",
    async (how) => {
      const first = held();
      read.mockReturnValue(first.promise);
      mount();
      runFrames();
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      await act(async () => {
        if (how === "answers") first.land(ON);
        else first.fail(new Error("registry locked"));
      });
      await screen.findByRole("button", { name: "Turn off" });
      expect(scrollIntoView).toHaveBeenCalledTimes(3);
      expect(scrollIntoView.mock.contexts[2]).toBe(group());
      // Later answers leave the view where the user has it.
      read.mockResolvedValue(ON_HALF);
      await reread();
      await screen.findByText(HALF);
      expect(scrollIntoView).toHaveBeenCalledTimes(3);
    },
  );

  it("doesn't scroll at the answer once focus moved off", async () => {
    const first = held();
    read.mockReturnValue(first.promise);
    mount();
    runFrames();
    act(() => group().blur());
    await act(async () => first.land(ON));
    await screen.findByRole("button", { name: "Turn off" });
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it("a later visit without the link neither scrolls nor focuses", async () => {
    const view = await mountWith(OFF);
    runFrames();
    view.unmount();
    scrollIntoView.mockClear();
    await mountWith(OFF);
    runFrames();
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(group()).not.toHaveFocus();
  });

  it("cancels the landing frame on unmount", async () => {
    const view = await mountWith(OFF);
    const cancel = vi.mocked(window.cancelAnimationFrame);
    cancel.mockClear();
    const pending = [...frames.keys()];
    view.unmount();
    expect(
      pending.some((id) => cancel.mock.calls.some(([c]) => c === id)),
    ).toBe(true);
  });

  it("lands on its own row alone, and a second one moves focus and ring there", async () => {
    render(
      <QueryClientProvider client={client}>
        <FolderMenuRow />
        <GitHubLinksRow />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Turn on" })).toHaveLength(
        2,
      ),
    );
    const links = screen.getByRole("group", {
      name: '"Open with GitHub Desktop" links',
    });
    const rings = () => [group(), links].map((g) => g.hasAttribute(RING));
    runFrames();
    expect(scrollIntoView.mock.contexts).toEqual([group(), group()]);
    expect(group()).toHaveFocus();
    expect(rings()).toEqual([true, false]);

    scrollIntoView.mockClear();
    act(() => useUiStore.setState({ settingsAnchor: "github-links" }));
    runFrames();
    expect(scrollIntoView.mock.contexts).toEqual([links, links]);
    expect(links).toHaveFocus();
    expect(rings()).toEqual([false, true]);

    act(() => useUiStore.setState({ settingsAnchor: "folder-menus" }));
    runFrames();
    expect(group()).toHaveFocus();
    expect(rings()).toEqual([true, false]);
  });
});

it("stands right above the links in Settings → General, and Turn on leaves nothing to save", async () => {
  vi.mocked(loadSettings).mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
  act(() => useUiStore.getState().openSettings("general", "folder-menus"));
  render(
    <QueryClientProvider client={client}>
      <SettingsScreen />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(group()).toHaveFocus());
  expect(group().closest("section")?.lastElementChild).toBe(
    group().parentElement?.nextElementSibling,
  );
  await userEvent
    .setup()
    .click(await within(group()).findByRole("button", { name: "Turn on" }));
  await screen.findByText(IS_IN);
  expect(screen.queryByText("You have unsaved changes")).toBeNull();
  expect(saveSettingsMerged).not.toHaveBeenCalled();
});
