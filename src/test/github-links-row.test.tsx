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
import { Toaster } from "@/components/ui/sonner";
import { FolderMenuRow } from "@/features/settings/FolderMenuRow";
import {
  GITHUB_LINKS_STATUS_KEY,
  GitHubLinksRow,
} from "@/features/settings/GitHubLinksRow";
import { SettingsScreen } from "@/features/settings/SettingsScreen";
import {
  type FolderMenuStatus,
  folderMenuStatus,
  type GithubLinksStatus,
  githubLinksOpenWindowsSettings,
  githubLinksStatus,
  githubLinksTurnOff,
  githubLinksTurnOn,
} from "@/lib/git/api";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

const host = vi.hoisted(() => ({
  platform: "mac" as "windows" | "mac" | "linux",
}));

vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return host.platform === "windows";
  },
  get platform() {
    return host.platform;
  },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  folderMenuStatus: vi.fn(),
  githubLinksStatus: vi.fn(),
  githubLinksTurnOn: vi.fn(),
  githubLinksTurnOff: vi.fn(),
  githubLinksOpenWindowsSettings: vi.fn(),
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

const OFF: GithubLinksStatus = {
  state: "off",
  handler: null,
  remedy: null,
  warning: null,
  note: null,
};
const ON: GithubLinksStatus = { ...OFF, state: "on" };
const ASKS: GithubLinksStatus = { ...OFF, state: "asks" };
const TAKEN: GithubLinksStatus = {
  ...OFF,
  state: "taken",
  handler: "GitHub Desktop",
  remedy: "claim",
};
const TAKEN_IN_WINDOWS: GithubLinksStatus = {
  ...TAKEN,
  handler: "TortoiseGit",
  remedy: "windowsSettings",
};
const UNCLAIMED: GithubLinksStatus = {
  ...OFF,
  state: "unclaimed",
  remedy: "claim",
};
const DEV_BUILD = "This is a development build, so it can't open these links.";
const UNAVAILABLE: GithubLinksStatus = {
  ...OFF,
  state: "unavailable",
  warning: DEV_BUILD,
};
const TURNED_ON = { ...ON, note: "These links open in GitDesktop now." };
const TURNED_OFF = { ...OFF, note: "Turned off these links." };

const ABOUT =
  'Opens the repository in GitDesktop when you press "Open with GitHub Desktop" on github.com. GitHub may offer a download instead if you\'re signed out there or have never used GitHub Desktop.';
const USE =
  'Press "Open with GitHub Desktop" on github.com to open the repository here. GitDesktop asks before it clones or switches branches.';
const ABOUT_ON_LINUX =
  'Opens a pull request in GitDesktop when you press "Checkout with GitHub Desktop" on github.com. GitHub may offer a download instead if you\'re signed out there or have never used GitHub Desktop.';
const USE_ON_LINUX =
  'Press "Checkout with GitHub Desktop" on a pull request on github.com to open it here. GitDesktop asks before it clones or switches branches.';
const OPEN_HERE = "These links open in GitDesktop";
const WILL_ASK =
  "Windows will ask which app to use the next time you open one of these links. Choose GitDesktop, and tell Windows to always use it.";
const NO_APP = "No app opens these links now.";
const TAKES_BACK = " It takes them back each time it starts.";
const IN_WINDOWS =
  " To change that, choose GitDesktop for X-GITHUB-CLIENT in Windows Settings, under Default apps by protocol (on Windows 11, by link type).";
const UNREAD = "Couldn't check these links. registry locked";

const read = vi.mocked(githubLinksStatus);
const turnOn = vi.mocked(githubLinksTurnOn);
const turnOff = vi.mocked(githubLinksTurnOff);
const openWindows = vi.mocked(githubLinksOpenWindowsSettings);
// jsdom implements no scrollIntoView; record which element each call scrolled.
const scrollIntoView = vi.fn();
let client: QueryClient;

beforeEach(() => {
  host.platform = "mac";
  read.mockReset().mockResolvedValue(OFF);
  turnOn.mockReset().mockResolvedValue(TURNED_ON);
  turnOff.mockReset().mockResolvedValue(TURNED_OFF);
  openWindows.mockReset().mockResolvedValue(undefined);
  vi.mocked(saveSettingsMerged).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  scrollIntoView.mockClear();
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
      <GitHubLinksRow />
    </QueryClientProvider>,
  );
async function mountWith(status: GithubLinksStatus) {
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
  screen.getByRole("group", { name: '"Open with GitHub Desktop" links' });
/** The row's own region: a busy button's spinner has the same role. */
function lines() {
  const region = within(group())
    .getAllByRole("status")
    .find((node) => node.tagName === "DIV");
  if (region === undefined) throw new Error("no status region");
  return region;
}
const icons = () => lines().querySelectorAll("svg").length;
/** The warning's text has the warning icon beside it, as its own flex item. */
function expectWarningIcon(warning: string) {
  const text = within(lines()).getByText(warning);
  expect(text.previousElementSibling?.tagName, "its icon").toBe("svg");
  expect(text.parentElement).toHaveClass("flex", "text-warning");
}
const buttons = () =>
  within(group())
    .queryAllByRole("button")
    .map((b) => b.textContent);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const cached = () =>
  client.getQueryData<GithubLinksStatus>(GITHUB_LINKS_STATUS_KEY);
const successes = () => vi.mocked(toast.success).mock.calls;
const errors = () => vi.mocked(toast.error).mock.calls.map(([text]) => text);
/** A task later, all that an answer set off has run. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 5)));
const reread = () => act(() => client.refetchQueries());

/** A promise settled by hand, for an action or a read held mid-flight. */
const unsettled: (() => void)[] = [];
function held<T = GithubLinksStatus>() {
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

describe("the row's states", () => {
  it("says it is checking while the first read runs, with no button", () => {
    read.mockReturnValue(held().promise);
    mount();
    expect(screen.getByText("Checking…")).toBeInTheDocument();
    expect(buttons()).toEqual([]);
    expect(lines().textContent).toBe("");
  });

  it.each([
    { status: OFF, shown: ["Turn on"], text: ABOUT, svgs: 0 },
    { status: ON, shown: ["Turn off"], text: USE + OPEN_HERE, svgs: 1 },
    { status: ASKS, shown: ["Turn off"], text: USE + WILL_ASK, svgs: 1 },
    { status: UNAVAILABLE, shown: [], text: DEV_BUILD, svgs: 0 },
    {
      status: { ...UNAVAILABLE, warning: null },
      shown: [],
      text: "This build can't open these links.",
      svgs: 0,
    },
  ])(
    "$status.state, warning $status.warning",
    async ({ status, shown, text, svgs }) => {
      await mountWith(status);
      expect(lines().textContent).toBe(text);
      expect(buttons()).toEqual(shown);
      expect(icons()).toBe(svgs);
      expect(group()).toHaveAttribute("tabindex", "-1");
    },
  );

  it.each([
    { on: "windows", about: ABOUT, use: USE },
    { on: "mac", about: ABOUT, use: USE },
    { on: "linux", about: ABOUT_ON_LINUX, use: USE_ON_LINUX },
  ] as const)(
    "names the button that GitHub shows: $on",
    async ({ on, about, use }) => {
      host.platform = on;
      for (const [status, text] of [
        [OFF, about],
        [ON, use + OPEN_HERE],
        [UNCLAIMED, use + NO_APP],
      ] as const) {
        const view = await mountWith(status);
        expect(lines().textContent, status.state).toBe(text);
        view.unmount();
      }
    },
  );

  it("draws the asks line as a warning, and the success line as a success", async () => {
    const view = await mountWith(ASKS);
    expectWarningIcon(WILL_ASK);
    view.unmount();
    await mountWith(ON);
    expect(within(lines()).getByText(OPEN_HERE).parentElement).toHaveClass(
      "text-success",
    );
  });

  const LONG = "x".repeat(200);
  it.each([
    { handler: "GitHub Desktop", name: "GitHub Desktop", back: TAKES_BACK },
    { handler: " GitHub Desktop ", name: "GitHub Desktop", back: TAKES_BACK },
    { handler: "TortoiseGit", name: "TortoiseGit", back: "" },
    { handler: "github desktop", name: "github desktop", back: "" },
    { handler: LONG, name: LONG, back: "" },
    { handler: "   ", name: "another app", back: "" },
    { handler: null, name: "another app", back: "" },
  ])(
    "taken by $handler: names it, and offers what the remedy allows",
    async ({ handler, name, back }) => {
      for (const { remedy, tail, second } of [
        { remedy: "claim", tail: back, second: ["Use GitDesktop again"] },
        {
          remedy: "windowsSettings",
          tail: IN_WINDOWS,
          second: ["Open Windows Settings"],
        },
        { remedy: null, tail: "", second: [] },
      ] as const) {
        const view = await mountWith({ ...TAKEN, handler, remedy });
        const line = `These links open in ${name} now.${tail}`;
        expect(lines().textContent, `remedy ${remedy}`).toBe(USE + line);
        expect(buttons(), `remedy ${remedy}`).toEqual(["Turn off", ...second]);
        expect(icons()).toBe(1);
        expectWarningIcon(line);
        view.unmount();
        client.clear();
      }
    },
  );

  it("on Windows never says that GitHub Desktop takes them back", async () => {
    host.platform = "windows";
    await mountWith(TAKEN);
    expect(lines().textContent).toBe(
      `${USE}These links open in GitHub Desktop now.`,
    );
    expect(buttons()).toEqual(["Turn off", "Use GitDesktop again"]);
  });

  it.each([
    { remedy: "claim", second: ["Use GitDesktop again"] },
    { remedy: "windowsSettings", second: ["Open Windows Settings"] },
    { remedy: null, second: [] },
  ] as const)(
    "unclaimed says the same under remedy $remedy",
    async ({ remedy, second }) => {
      await mountWith({ ...UNCLAIMED, remedy });
      expect(lines().textContent).toBe(USE + NO_APP);
      expectWarningIcon(NO_APP);
      expect(buttons()).toEqual(["Turn off", ...second]);
    },
  );

  it.each([
    { status: ON, text: USE + OPEN_HERE, svgs: 2 },
    { status: OFF, text: ABOUT, svgs: 1 },
    {
      status: TAKEN,
      text: `${USE}These links open in GitHub Desktop now.${TAKES_BACK}`,
      svgs: 2,
    },
  ])(
    "adds a warning under the lines of $status.state",
    async ({ status, text, svgs }) => {
      const warning = "GitDesktop couldn't read its own record.";
      await mountWith({ ...status, warning });
      expect(lines().textContent).toBe(text + warning);
      expectWarningIcon(warning);
      expect(icons()).toBe(svgs);
      // A name or a reason may be long and unbroken.
      expect(lines()).toHaveClass("wrap-anywhere");
    },
  );

  it("reads again each time it opens, over the last answer", async () => {
    const view = await mountWith(ON);
    view.unmount();
    const again = held();
    read.mockReturnValue(again.promise);
    mount();
    expect(read).toHaveBeenCalledTimes(2);
    expect(lines().textContent).toBe(USE + OPEN_HERE);
    expect(screen.queryByText("Checking…")).toBeNull();
    await act(async () => again.land(UNCLAIMED));
    await screen.findByText(NO_APP);
  });
});

describe("a failed read", () => {
  it("gives the reason, Turn off and Retry", async () => {
    await mountUnread();
    expect(lines().textContent).toBe(UNREAD);
    expect(buttons()).toEqual(["Turn off", "Retry"]);
    read.mockResolvedValue(ON);
    await userEvent.setup().click(button("Retry"));
    await screen.findByText(OPEN_HERE);
    expect(read).toHaveBeenCalledTimes(2);
    expect(buttons()).toEqual(["Turn off"]);
    // Retry left the page under the user's focus.
    expect(group()).toHaveFocus();
  });

  it("leaves Turn off working, under the same focus", async () => {
    await mountUnread();
    await userEvent.setup().click(button("Turn off"));
    await screen.findByText(ABOUT);
    expect(turnOff).toHaveBeenCalledTimes(1);
    expect(lines().textContent).toBe(TURNED_OFF.note + ABOUT);
    expect(buttons()).toEqual(["Turn on"]);
    expect(button("Turn on")).toHaveFocus();
  });

  it("stays beside the reason when Turn off fails too", async () => {
    await mountUnread();
    turnOff.mockRejectedValue(new Error("access denied"));
    await userEvent.setup().click(button("Turn off"));
    await screen.findByText(/access denied/);
    expect(lines().textContent).toBe(
      `${UNREAD}Couldn't turn off these links. access denied`,
    );
    expect(buttons()).toEqual(["Turn off", "Retry"]);
  });

  describe("read again", () => {
    /** As the window gets focus: the read starts over, with no answer yet. */
    async function readAgain() {
      const again = held();
      read.mockReturnValue(again.promise);
      act(
        () =>
          void client.invalidateQueries({ queryKey: GITHUB_LINKS_STATUS_KEY }),
      );
      await settle();
      expect(client.isFetching(), "still reading").toBe(1);
      return again;
    }

    it("holds its line and buttons still until that ends", async () => {
      await mountUnread();
      const nodes = [button("Turn off"), button("Retry")];
      nodes[0].focus();
      const again = await readAgain();
      expect(buttons()).toEqual(["Turn off", "Retry"]);
      expect([button("Turn off"), button("Retry")]).toEqual(nodes);
      expect(nodes[0]).toHaveFocus();
      expect(lines().textContent).toBe(UNREAD);
      expect(screen.getByText("Checking…")).toBeInTheDocument();
      await act(async () => again.fail(new Error("access denied")));
      await settle();
      expect(lines().textContent).toBe(
        "Couldn't check these links. access denied",
      );
      expect(buttons()).toEqual(["Turn off", "Retry"]);
      const last = await readAgain();
      await act(async () => last.land(ON));
      await screen.findByText(OPEN_HERE);
      expect(lines().textContent).toBe(USE + OPEN_HERE);
      expect(buttons()).toEqual(["Turn off"]);
      expect(screen.queryByText("Checking…")).toBeNull();
    });

    it("can be turned off meanwhile", async () => {
      await mountUnread();
      const again = await readAgain();
      const turning = held();
      turnOff.mockReturnValue(turning.promise);
      await userEvent.setup().click(button("Turn off"));
      expect(buttons()).toEqual(["Turning off…", "Retry"]);
      expect(screen.queryByText("Checking…")).toBeNull();
      await act(async () => turning.land(TURNED_OFF));
      await screen.findByText(ABOUT);
      await act(async () => again.land(ON));
      await settle();
      expect(cached()).toEqual(OFF);
      expect(lines().textContent).toBe(TURNED_OFF.note + ABOUT);
      expect(buttons()).toEqual(["Turn on"]);
    });

    it("offers both in a row opened meanwhile", async () => {
      const view = await mountUnread();
      await readAgain();
      view.unmount();
      mount();
      expect(buttons()).toEqual(["Turn off", "Retry"]);
      expect(lines().textContent).toBe("");
      expect(screen.getByText("Checking…")).toBeInTheDocument();
    });
  });

  it("a read begun before a failed Turn off isn't the one that answers", async () => {
    await mountUnread();
    const turning = held();
    turnOff.mockReturnValue(turning.promise);
    await userEvent.setup().click(button("Turn off"));
    const early = held();
    read.mockReturnValue(early.promise);
    act(() => void client.refetchQueries());
    expect(client.isFetching(), "the early read is in flight").toBe(1);
    expect(buttons()).toEqual(["Turning off…", "Retry"]);
    read.mockResolvedValue(UNCLAIMED);
    await act(async () => turning.fail(new Error("access denied")));
    await screen.findByText(NO_APP);
    await act(async () => early.land(ON));
    await settle();
    expect(cached()).toEqual(UNCLAIMED);
  });

  it.each([
    { name: "off", status: OFF, copy: ABOUT },
    { name: "on", status: ON, copy: USE },
    { name: "on with a warning", status: { ...ON, warning: "W." }, copy: USE },
    { name: "asks", status: ASKS, copy: USE },
    { name: "taken", status: TAKEN, copy: USE },
    { name: "taken, in Windows", status: TAKEN_IN_WINDOWS, copy: USE },
    { name: "unclaimed", status: UNCLAIMED, copy: USE },
    { name: "unavailable", status: UNAVAILABLE, copy: DEV_BUILD },
  ])(
    "after an answer takes back what that one found until the next one: $name",
    async ({ status, copy }) => {
      await mountWith(status);
      const before = [lines().textContent, icons(), buttons()];
      read.mockRejectedValue(new Error("registry locked"));
      await reread();
      await screen.findByRole("button", { name: "Retry" });
      expect(lines().textContent).toBe(UNREAD + copy);
      expect(icons()).toBe(0);
      expect(buttons()).toEqual(["Retry", ...(before[2] as string[])]);

      read.mockResolvedValue(status);
      await userEvent.setup().click(button("Retry"));
      await waitFor(() =>
        expect([lines().textContent, icons(), buttons()]).toEqual(before),
      );
      expect(group()).toHaveFocus();
    },
  );
});

const CASES = [
  {
    label: "Turn on",
    from: OFF,
    run: turnOn,
    busyLabel: "Turning on…",
    others: [],
    reason: "Turning on these links…",
    failure: "Couldn't turn on these links.",
  },
  {
    label: "Turn off",
    from: TAKEN,
    run: turnOff,
    busyLabel: "Turning off…",
    others: ["Use GitDesktop again"],
    reason: "Turning off these links…",
    failure: "Couldn't turn off these links.",
  },
  {
    label: "Use GitDesktop again",
    from: TAKEN,
    run: turnOn,
    busyLabel: "Switching…",
    others: ["Turn off"],
    reason: "Switching these links to GitDesktop…",
    failure: "Couldn't switch these links to GitDesktop.",
  },
  {
    label: "Open Windows Settings",
    from: TAKEN_IN_WINDOWS,
    run: openWindows,
    busyLabel: "Opening…",
    others: ["Turn off"],
    reason: "Opening Windows Settings…",
    failure: "Couldn't open Windows Settings.",
  },
];

describe("any press", () => {
  it.each(CASES)(
    "$label holds every button with its reason and runs once",
    async ({ label, from, run, busyLabel, others, reason }) => {
      const user = userEvent.setup();
      run.mockReturnValue(held<never>().promise);
      await mountWith(from);
      const text = lines().textContent;
      await user.click(button(label));
      // The spinner puts its own label ahead of the words.
      const pressed = button(new RegExp(`${busyLabel}$`));
      expect(pressed.querySelector("svg")).toHaveAttribute(
        "data-icon",
        "inline-start",
      );
      const all = [pressed, ...others.map((name) => button(name))];
      for (const b of all) await user.click(b);
      expect(
        [turnOn, turnOff, openWindows].map((fn) => fn.mock.calls.length),
      ).toEqual([turnOn, turnOff, openWindows].map((fn) => +(fn === run)));
      for (const b of all) {
        expect(b).toHaveAttribute("aria-disabled", "true");
        expect(b).toHaveAccessibleDescription(reason);
      }
      expect(lines().textContent).toBe(text);
    },
  );

  it.each(CASES)(
    "$label holds Retry as well",
    async ({ label, from, run, reason }) => {
      const user = userEvent.setup();
      run.mockReturnValue(held<never>().promise);
      await mountWith(from);
      read.mockRejectedValue(new Error("registry locked"));
      await reread();
      await screen.findByRole("button", { name: "Retry" });
      await user.click(button(label));
      expect(button("Retry")).toHaveAccessibleDescription(reason);
      await user.click(button("Retry"));
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it.each(
    CASES.flatMap((c) => [
      { ...c, how: "an AppError", error: { kind: "io", message: "no access" } },
      { ...c, how: "an Error", error: new Error("no access") },
    ]),
  )(
    "$label that fails with $how says why in place, and tries again",
    async ({ label, from, run, failure, error }) => {
      const user = userEvent.setup();
      run.mockRejectedValueOnce(error);
      await mountWith(from);
      const text = lines().textContent;
      await user.click(button(label));
      const line = await screen.findByText(`${failure} no access`);
      expect(line).toHaveClass("text-destructive");
      expect(lines().textContent).toBe(`${failure} no access${text}`);
      expect(errors()).toEqual([]);
      expect(button(label)).toHaveFocus();

      // The same answer again, at a later time, leaves the reason up.
      await settle();
      await reread();
      await settle();
      expect(lines().textContent).toBe(`${failure} no access${text}`);

      run.mockReturnValue(held<never>().promise);
      await user.click(button(label));
      expect(run).toHaveBeenCalledTimes(2);
      expect(lines().textContent).toBe(text);
    },
  );

  it.each(CASES)(
    "$label's reason goes once an answer has another state",
    async ({ label, from, run, failure }) => {
      run.mockRejectedValue(new Error("no access"));
      await mountWith(from);
      await userEvent.setup().click(button(label));
      await screen.findByText(`${failure} no access`);
      read.mockResolvedValue(ON);
      await reread();
      await screen.findByText(OPEN_HERE);
      expect(lines().textContent).toBe(USE + OPEN_HERE);
    },
  );

  it.each(CASES)(
    "$label that fails once the row is gone is one toast",
    async ({ label, from, run, failure }) => {
      const user = userEvent.setup();
      const running = held<never>();
      run.mockReturnValue(running.promise);
      const view = await mountWith(from);
      await user.click(button(label));
      view.unmount();
      await act(async () => running.fail(new Error("no access")));
      await settle();
      expect(errors()).toEqual([`${failure} no access`]);
      // Back on the row, a second press is possible.
      await mountWith(from);
      expect(screen.queryByText(/no access/)).toBeNull();
      await user.click(button(label));
      expect(run).toHaveBeenCalledTimes(2);
    },
  );
});

describe("turning them on and off", () => {
  it("swaps the button under the same focus and says what it came to in the row", async () => {
    const user = userEvent.setup();
    await mountWith(OFF);
    const node = button("Turn on");
    await user.click(node);
    await screen.findByText(OPEN_HERE);
    expect(button("Turn off")).toBe(node);
    expect(node).toHaveFocus();
    expect(cached()).toEqual(ON);
    // The line with the check mark is the whole of it.
    expect(lines().textContent).toBe(USE + OPEN_HERE);

    await user.click(node);
    await screen.findByText(ABOUT);
    expect(button("Turn on")).toBe(node);
    expect(node).toHaveFocus();
    expect(cached()).toEqual(OFF);
    expect(lines().textContent).toBe(TURNED_OFF.note + ABOUT);
    expect(successes()).toEqual([]);
    expect(read, "a success reads nothing").toHaveBeenCalledTimes(1);
  });

  describe("what turning off came to", () => {
    async function turnedOff() {
      const view = await mountWith(ON);
      await userEvent.setup().click(button("Turn off"));
      await screen.findByText(TURNED_OFF.note);
      return view;
    }

    it.each([
      { how: "the same", answer: { ...OFF }, text: ABOUT },
      {
        how: "another",
        answer: { ...OFF, warning: "W." },
        text: `${ABOUT}W.`,
      },
    ])(
      "stays over a failed read and goes at the next answer: $how",
      async ({ answer, text }) => {
        await turnedOff();
        await settle();
        read.mockRejectedValue(new Error("registry locked"));
        await reread();
        await screen.findByRole("button", { name: "Retry" });
        expect(lines().textContent).toBe(UNREAD + TURNED_OFF.note + ABOUT);
        read.mockResolvedValue(answer);
        await reread();
        await waitFor(() => expect(lines().textContent).toBe(text));
      },
    );

    it("outlasts the read that its own press cancelled", async () => {
      await mountWith(ON);
      const stale = held();
      read.mockReturnValue(stale.promise);
      act(() => void client.refetchQueries());
      expect(client.isFetching(), "the stale read is in flight").toBe(1);
      await userEvent.setup().click(button("Turn off"));
      await screen.findByText(TURNED_OFF.note);
      await act(async () => stale.land({ ...OFF }));
      await settle();
      expect(buttons(), "no longer busy").toEqual(["Turn on"]);
      expect(lines().textContent).toBe(TURNED_OFF.note + ABOUT);
    });

    it("goes at the next press", async () => {
      await turnedOff();
      turnOn.mockReturnValue(held().promise);
      await userEvent.setup().click(button("Turn on"));
      expect(lines().textContent).toBe(ABOUT);
    });

    it("goes when the row closes", async () => {
      const view = await turnedOff();
      view.unmount();
      await mountWith(OFF);
      expect(lines().textContent).toBe(ABOUT);
      expect(successes()).toEqual([]);
    });

    it("is a toast once the row is gone", async () => {
      const turning = held();
      turnOff.mockReturnValue(turning.promise);
      const view = await mountWith(ON);
      await userEvent.setup().click(button("Turn off"));
      view.unmount();
      await act(async () => turning.land(TURNED_OFF));
      await settle();
      expect(successes()).toEqual([[TURNED_OFF.note]]);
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
      run.mockResolvedValue({ ...from, note: null } as never);
      await user.click(button(label));
      await settle();
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      // An answer nobody pressed for moves nothing.
      await reread();
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
    },
  );

  it("Retry brings the row into view with what it found", async () => {
    await mountUnread();
    read.mockResolvedValue(TAKEN);
    const seen: (string | null)[] = [];
    scrollIntoView.mockImplementation(() => seen.push(lines().textContent));
    await userEvent.setup().click(button("Retry"));
    await settle();
    expect(seen).toEqual([lines().textContent]);
    expect(seen[0]).toContain("GitHub Desktop now.");
  });

  it("lets only three buttons go under the label", async () => {
    await mountWith(TAKEN_IN_WINDOWS);
    const line = () =>
      screen.getByText('"Open with GitHub Desktop" links').parentElement;
    expect(line()).not.toHaveClass("flex-wrap");
    read.mockRejectedValue(new Error("registry locked"));
    await reread();
    await screen.findByRole("button", { name: "Retry" });
    expect(buttons()).toHaveLength(3);
    expect(line()).toHaveClass("flex-wrap");
    expect(line()?.firstElementChild).toHaveClass("min-w-48", "flex-1");
    expect(line()?.lastElementChild).toHaveClass("ml-auto");
  });

  it.each([
    { answer: ASKS, text: USE + WILL_ASK, shown: ["Turn off"] },
    {
      answer: TAKEN_IN_WINDOWS,
      text: `${USE}These links open in TortoiseGit now.${IN_WINDOWS}`,
      shown: ["Turn off", "Open Windows Settings"],
    },
  ])(
    "Turn on that answers $answer.state is no failure and no toast",
    async ({ answer, text, shown }) => {
      turnOn.mockResolvedValue(answer);
      await mountWith(OFF);
      await userEvent.setup().click(button("Turn on"));
      await waitFor(() => expect(buttons()).toEqual(shown));
      expect(toast.success).not.toHaveBeenCalled();
      expect(errors()).toEqual([]);
      expect(lines().textContent).toBe(text);
      expect(button("Turn off")).toHaveFocus();
    },
  );

  it.each([
    { label: "Turn off", from: ON, run: turnOff },
    { label: "Turn on", from: OFF, run: turnOn },
  ])(
    "a double click's second click never presses $label",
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

  it("an Enter still held after Turn on doesn't press Turn off", async () => {
    const user = userEvent.setup();
    await mountWith(OFF);
    button("Turn on").focus();
    await user.keyboard("{Enter}");
    await screen.findByText(OPEN_HERE);
    const target = button("Turn off");
    expect(target).toHaveFocus();
    const free = fireEvent.keyDown(target, { key: "Enter", repeat: true });
    expect(free).toBe(false);
    expect(turnOff).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(turnOff).toHaveBeenCalledTimes(1);
    await screen.findByText(ABOUT);
  });

  it("Use GitDesktop again leaves, and the row takes its focus", async () => {
    await mountWith(TAKEN);
    await userEvent.setup().click(button("Use GitDesktop again"));
    await screen.findByText(OPEN_HERE);
    expect(buttons()).toEqual(["Turn off"]);
    expect(group()).toHaveFocus();
    expect(lines().textContent).toBe(USE + OPEN_HERE);
    expect(successes()).toEqual([]);
  });

  it("a change that leaves no button lands focus on the row", async () => {
    turnOff.mockResolvedValue(UNAVAILABLE);
    await mountWith(ON);
    await userEvent.setup().click(button("Turn off"));
    await screen.findByText(DEV_BUILD);
    expect(buttons()).toEqual([]);
    expect(group()).toHaveFocus();
  });

  it("a re-read that changes the buttons moves no focus from elsewhere", async () => {
    await mountWith(TAKEN);
    act(() => button("Turn off").focus());
    read.mockResolvedValue(ON);
    await reread();
    await screen.findByText(OPEN_HERE);
    expect(button("Turn off")).toHaveFocus();
    act(() => button("Turn off").blur());
    read.mockResolvedValue(UNAVAILABLE);
    await reread();
    await screen.findByText(DEV_BUILD);
    expect(document.body).toHaveFocus();
  });

  it("keeps its lines and buttons while a re-read answers in the middle", async () => {
    const turning = held();
    turnOn.mockReturnValue(turning.promise);
    await mountWith(OFF);
    await userEvent.setup().click(button("Turn on"));
    read.mockResolvedValue(UNCLAIMED);
    await reread();
    await settle();
    expect(cached()).toEqual(UNCLAIMED);
    expect(buttons()).toEqual(["Turning on…"]);
    expect(lines().textContent).toBe(ABOUT);
    await act(async () => turning.land(TURNED_ON));
    await screen.findByText(OPEN_HERE);
  });

  it("a status read begun before the write can't land over its result", async () => {
    await mountWith(OFF);
    const stale = held();
    read.mockReturnValue(stale.promise);
    act(() => void client.refetchQueries());
    expect(client.isFetching(), "the stale read is in flight").toBe(1);
    await userEvent.setup().click(button("Turn on"));
    await screen.findByText(OPEN_HERE);
    await act(async () => stale.land(OFF));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(cached()).toEqual(ON);
    expect(buttons()).toEqual(["Turn off"]);
  });

  it("a failed Turn on shows what the links are after it", async () => {
    await mountWith(OFF);
    turnOn.mockRejectedValue(new Error("access denied"));
    read.mockResolvedValue(UNCLAIMED);
    await userEvent.setup().click(button("Turn on"));
    await screen.findByText("Couldn't turn on these links. access denied");
    expect(buttons()).toEqual(["Turn off", "Use GitDesktop again"]);
    expect(lines().textContent).toBe(
      `Couldn't turn on these links. access denied${USE}${NO_APP}`,
    );
  });

  it("a row that leaves while a failure is read again gets the toast", async () => {
    const view = await mountWith(OFF);
    turnOn.mockRejectedValue(new Error("access denied"));
    const after = held();
    read.mockReturnValue(after.promise);
    await userEvent.setup().click(button("Turn on"));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    view.unmount();
    await act(async () => after.land(OFF));
    await waitFor(() =>
      expect(errors()).toEqual(["Couldn't turn on these links. access denied"]),
    );
  });

  describe("a change that ends after another was started", () => {
    /** One system: what a change does to it when it runs is what every read says since.
     *  Each press is in a row opened for it, and the one before closes. */
    function backend(holds: GithubLinksStatus) {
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
        await settle();
        await userEvent.setup().click(button(label));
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
      "Turn on": { run: turnOn, after: ON, answer: TURNED_ON },
      "Turn off": { run: turnOff, after: OFF, answer: TURNED_OFF },
      "Use GitDesktop again": { run: turnOn, after: ON, answer: TURNED_ON },
    };
    function expectRow(status: GithubLinksStatus, said = "") {
      const isOn = status.state === "on";
      expect(cached()).toEqual(status);
      expect(lines().textContent).toBe(said + (isOn ? USE + OPEN_HERE : ABOUT));
      expect(buttons()).toEqual([isOn ? "Turn off" : "Turn on"]);
      expect(errors()).toEqual([]);
      expect(successes()).toEqual([]);
    }

    it.each([
      { ran: "older, newer", answered: "older, newer" },
      { ran: "older, newer", answered: "newer, older" },
      { ran: "newer, older", answered: "older, newer" },
      { ran: "newer, older", answered: "newer, older" },
    ])(
      "shows what the system holds: ran $ran, answered $answered",
      async ({ ran, answered }) => {
        const { press } = backend(TAKEN);
        const older = await press("Use GitDesktop again");
        const newer = await press("Turn off");
        const inOrder = (order: string) =>
          order === "older, newer" ? [older, newer] : [newer, older];
        for (const change of inOrder(ran)) change.run();
        for (const change of inOrder(answered)) await change.answer();
        // What turning off came to stays only while it is so, and until a newer read.
        if (ran === "newer, older") expectRow(ON);
        else expectRow(OFF, answered === ran ? TURNED_OFF.note : "");
        expect(button(/^Turn o/)).toHaveFocus();
        expect(read).toHaveBeenCalledTimes(2);
      },
    );

    it("takes the newer one's note away when it fails", async () => {
      const { press } = backend(TAKEN);
      const older = await press("Use GitDesktop again");
      const newer = await press("Turn off");
      newer.run();
      await newer.answer();
      expectRow(OFF, TURNED_OFF.note);
      await older.fail();
      expect(read).toHaveBeenCalledTimes(2);
      expectRow(OFF);
    });

    it("leaves the newer one without a note when no read followed it", async () => {
      const { press, close } = backend(TAKEN);
      const older = await press("Use GitDesktop again");
      const newer = await press("Turn off");
      newer.run();
      await older.fail();
      expect(cached()).toEqual(OFF);
      close();
      await newer.answer();
      expect(read).toHaveBeenCalledOnce();
      expect(successes()).toEqual([]);
    });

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
      expectRow(ON, "Couldn't turn on these links. no access");
      await older.answer();
      expect(read).toHaveBeenCalledTimes(2);
      expectRow(ON, "Couldn't turn on these links. no access");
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
});

describe("Open Windows Settings", () => {
  it("changes nothing here and keeps focus", async () => {
    await mountWith(TAKEN_IN_WINDOWS);
    await userEvent.setup().click(button("Open Windows Settings"));
    await settle();
    expect(openWindows).toHaveBeenCalledTimes(1);
    expect(cached()).toEqual(TAKEN_IN_WINDOWS);
    expect(read).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(errors()).toEqual([]);
    expect(button("Open Windows Settings")).toHaveFocus();

    // The choice made there arrives with the next read.
    read.mockResolvedValue(ON);
    await reread();
    await screen.findByText(OPEN_HERE);
    expect(buttons()).toEqual(["Turn off"]);
    expect(group()).toHaveFocus();
  });

  it("a failure reads nothing", async () => {
    openWindows.mockRejectedValue(new Error("no such page"));
    await mountWith(TAKEN_IN_WINDOWS);
    await userEvent.setup().click(button("Open Windows Settings"));
    await screen.findByText("Couldn't open Windows Settings. no such page");
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("a Turn off still running from before the row reopened lands after it", async () => {
    const user = userEvent.setup();
    const turning = held();
    turnOff.mockReturnValue(turning.promise);
    const view = await mountWith(TAKEN_IN_WINDOWS);
    await user.click(button("Turn off"));
    view.unmount();
    await mountWith(TAKEN_IN_WINDOWS);
    await user.click(button("Open Windows Settings"));
    await settle();
    await act(async () => turning.land(TURNED_OFF));
    await settle();
    expect(cached()).toEqual(OFF);
    expect(buttons()).toEqual(["Turn on"]);
    expect(successes()).toEqual([[TURNED_OFF.note]]);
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
    useUiStore.setState({ settingsAnchor: "github-links" });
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
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      block: "start",
      behavior: "instant",
    });
    expect(useUiStore.getState().settingsAnchor).toBeNull();
    expect(group()).not.toHaveFocus();
    runFrames();
    expect(scrollIntoView.mock.contexts).toEqual([group(), group()]);
    expect(group()).toHaveFocus();
    expect(group()).toHaveAttribute("data-anchor-landed");
    act(() => button("Turn on").focus());
    expect(group()).not.toHaveAttribute("data-anchor-landed");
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
        if (how === "answers") first.land(TAKEN);
        else first.fail(new Error("registry locked"));
      });
      await screen.findByRole("button", { name: "Turn off" });
      expect(scrollIntoView).toHaveBeenCalledTimes(3);
      expect(scrollIntoView.mock.contexts[2]).toBe(group());
      expect(group()).toHaveFocus();
      // Later answers leave the view where the user has it.
      read.mockResolvedValue(ON);
      await reread();
      await screen.findByText(OPEN_HERE);
      expect(scrollIntoView).toHaveBeenCalledTimes(3);
    },
  );

  it("doesn't scroll at the answer once focus moved off", async () => {
    const first = held();
    read.mockReturnValue(first.promise);
    mount();
    runFrames();
    act(() => group().blur());
    await act(async () => first.land(TAKEN));
    await screen.findByRole("button", { name: "Turn off" });
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it.each(["answers", "fails"])(
    "stays in view when the read of the row above %s after the landing",
    async (how) => {
      host.platform = "linux";
      const above = held<FolderMenuStatus>();
      vi.mocked(folderMenuStatus).mockReturnValueOnce(above.promise);
      render(
        <QueryClientProvider client={client}>
          <FolderMenuRow />
          <GitHubLinksRow />
        </QueryClientProvider>,
      );
      await screen.findByText(ABOUT_ON_LINUX);
      runFrames();
      expect(group()).toHaveFocus();
      const seen: number[] = [];
      scrollIntoView.mockClear().mockImplementation(() => {
        seen.push(screen.queryAllByRole("button").length);
      });
      await act(async () => {
        if (how === "answers") above.land({ state: "off", warning: null });
        else above.fail(new Error("no access"));
      });
      await settle();
      expect(scrollIntoView.mock.contexts).toEqual([group()]);
      expect(scrollIntoView).toHaveBeenCalledWith({
        block: "start",
        behavior: "instant",
      });
      expect(seen, "once the row above has grown").toEqual([
        how === "answers" ? 2 : 3,
      ]);
      expect(group()).toHaveAttribute("data-anchor-landed");
      scrollIntoView.mockReset();
    },
  );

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
});

it("keeps the focus it takes from a notice's button, and the ring with it", async () => {
  const { toast: real } =
    await vi.importActual<typeof import("sonner")>("sonner");
  render(
    <QueryClientProvider client={client}>
      <input aria-label="in the panel" />
      <GitHubLinksRow />
      <Toaster />
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: "Turn on" });
  const before = screen.getByRole("textbox", { name: "in the panel" });
  act(() => {
    before.focus();
    real.info("The links are off.", {
      action: {
        label: "Open Settings",
        onClick: () =>
          useUiStore.getState().openSettings("general", "github-links"),
      },
    });
  });
  const open = await screen.findByRole("button", { name: "Open Settings" });
  act(() => open.focus());
  await userEvent.setup().keyboard("{Enter}");
  await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(2));
  expect(group()).toHaveFocus();
  expect(group()).toHaveAttribute("data-anchor-landed");
  // The toaster hands focus back when its last notice leaves, too.
  await waitFor(() =>
    expect(screen.queryByText("The links are off.")).toBeNull(),
  );
  expect(group()).toHaveFocus();
  act(() => before.focus());
  expect(group()).not.toHaveAttribute("data-anchor-landed");
});

it("ends Settings → General with Hide AI on, and Turn on leaves nothing to save", async () => {
  vi.mocked(loadSettings).mockResolvedValue({
    ...structuredClone(DEFAULT_SETTINGS),
    hideAi: true,
  });
  act(() => useUiStore.getState().openSettings("general", "github-links"));
  render(
    <QueryClientProvider client={client}>
      <SettingsScreen />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "AI" })).toBeNull(),
  );
  await waitFor(() => expect(group()).toHaveFocus());
  const section = group().closest("section");
  expect(section?.lastElementChild).toContainElement(group());
  await userEvent
    .setup()
    .click(await screen.findByRole("button", { name: "Turn on" }));
  await screen.findByText(OPEN_HERE);
  expect(screen.queryByText("You have unsaved changes")).toBeNull();
  expect(saveSettingsMerged).not.toHaveBeenCalled();
});
