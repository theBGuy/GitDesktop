import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CommitDialog } from "@/features/commit/CommitDialog";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { flushFrames } from "./popup-focus";
import { unmockedCommands } from "./setup";

// The Commit dialog's middle region: a tab stop only while it scrolls, the
// title keeping the opening focus, and the footer's clipped label titled.
// jsdom lays nothing out, so overflow is stood in for on the region.
const REPO = "C:/repo";
const REGION_NAME = "Commit message and staged files";
const status = vi.hoisted(() => ({
  entries: [{ path: "a.txt", staged: "modified", unstaged: null }],
  branch: "main",
  locked: false,
  generating: false,
  realCoAuthors: false,
}));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useRepoStatus: () => ({
    data: {
      branch: { name: status.branch, oid: "1111111" },
      entries: status.entries,
    },
  }),
  useCommit: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useWorkingLineStats: () => ({ data: undefined }),
  refuseWhilePinnedBranchPushes: () => false,
  useCommitAuthors: () => ({ data: [] }),
  useUserIdentity: () => ({ data: undefined }),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (repo: string) => `${repo}/.git`,
}));
vi.mock("@/lib/commit-options/queries", () => ({
  useCommitOptions: () => ({
    read: {
      status: "ready",
      options: { signoff: false, pushAfterCommit: false },
    },
    retry: () => undefined,
  }),
  useSaveCommitOption: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/lib/branch-rules/queries", () => ({
  useEffectiveBranchRules: () => ({}),
  useEffectiveBranchRulesSettling: () => false,
}));
vi.mock("@/lib/branch-rules/match", () => ({
  requiresPullRequest: () => status.locked,
}));
vi.mock("@/features/commit/useGenerateCommitMessage", () => ({
  useGenerateCommitMessage: () => ({
    generate: () => undefined,
    cancel: () => undefined,
    generating: status.generating,
  }),
}));
// Mocked out except where a case renders the real picker.
vi.mock("@/features/commit/CoAuthorPicker", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/features/commit/CoAuthorPicker")>();
  return {
    CoAuthorPicker: (props: Parameters<typeof real.CoAuthorPicker>[0]) =>
      status.realCoAuthors ? <real.CoAuthorPicker {...props} /> : null,
  };
});
vi.mock("@/lib/automations/runner", () => ({
  triggerAutomations: () => undefined,
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: () => undefined,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => true,
  useAiConfigured: () => true,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

/** Every ResizeObserver made, with the elements it watches. */
const observers: { fire: () => void; targets: Set<Element> }[] = [];
let regionOverflows = false;

/** The scroll region: DialogContent's direct child that scrolls. */
const isRegion = (el: Element) =>
  el.parentElement?.getAttribute("data-slot") === "dialog-content" &&
  el.classList.contains("overflow-y-auto");

beforeEach(() => {
  observers.length = 0;
  status.entries = [{ path: "a.txt", staged: "modified", unstaged: null }];
  status.branch = "main";
  status.locked = false;
  status.generating = false;
  status.realCoAuthors = false;
  regionOverflows = false;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private entry: { fire: () => void; targets: Set<Element> };
      constructor(callback: ResizeObserverCallback) {
        const entry = {
          fire: () => callback([], this as unknown as ResizeObserver),
          targets: new Set<Element>(),
        };
        this.entry = entry;
        observers.push(entry);
      }
      observe(target: Element) {
        this.entry.targets.add(target);
      }
      unobserve(target: Element) {
        this.entry.targets.delete(target);
      }
      disconnect() {
        this.entry.targets.clear();
      }
    },
  );
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      if (!isRegion(this)) return 0;
      // "Fits" is exactly full, so a `>=` overflow test would misread it.
      return regionOverflows ? 900 : 400;
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return isRegion(this) ? 400 : 0;
    },
  );
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  useUiStore.setState(useUiStore.getInitialState(), true);
  act(() => useUiStore.setState({ repoTab: "changes" }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  act(() => useUiStore.setState(useUiStore.getInitialState(), true));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

async function openDialog() {
  act(() => useUiStore.getState().openCommitDialog());
  render(
    <Providers>
      <CommitDialog repoPath={REPO} />
    </Providers>,
  );
  const popup = await screen.findByRole("dialog", { name: "Commit" });
  await waitFor(() =>
    expect(popup.contains(document.activeElement)).toBe(true),
  );
  const region = Array.from(popup.children).find(isRegion);
  if (!(region instanceof HTMLElement)) throw new Error("no scroll region");
  return { popup, region };
}

/** Runs the observer callbacks that watch the region, as a resize would. */
function resizeRegion(region: Element) {
  const watching = observers.filter((o) => o.targets.has(region));
  expect(watching.length).toBeGreaterThan(0);
  act(() => {
    for (const o of watching) o.fire();
  });
}

function expectTabStop(region: HTMLElement) {
  expect(region).toHaveAttribute("tabindex", "0");
  expect(region).toHaveAttribute("role", "group");
  expect(region).toHaveAccessibleName(REGION_NAME);
  expect(region).toHaveClass(
    "focus-visible:outline-hidden",
    "focus-visible:ring-1",
    "focus-visible:ring-ring/50",
  );
  // Unprefixed, forced colors draws its outline on the region while unfocused.
  expect(region).not.toHaveClass("outline-hidden");
}

function expectNoTabStop(region: HTMLElement) {
  expect(region).not.toHaveAttribute("tabindex");
  expect(region).not.toHaveAttribute("role");
  expect(region).not.toHaveAttribute("aria-label");
  expect(region).not.toHaveClass("focus-visible:ring-1");
  expect(region).not.toHaveClass("focus-visible:outline-hidden");
}

describe("the Commit dialog's scroll region", () => {
  it("is a tab stop only while it overflows, flipping on a resize", async () => {
    const { region } = await openDialog();
    expectNoTabStop(region);

    regionOverflows = true;
    resizeRegion(region);
    expectTabStop(region);

    regionOverflows = false;
    resizeRegion(region);
    expectNoTabStop(region);
  });

  it("opened already overflowing, it leaves the opening focus on the title", async () => {
    regionOverflows = true;
    const { region } = await openDialog();
    expectTabStop(region);
    expect(screen.getByPlaceholderText("Commit title")).toHaveFocus();
  });

  it("stays a tab stop while it holds focus, even once it stops overflowing", async () => {
    const { region } = await openDialog();
    regionOverflows = true;
    resizeRegion(region);
    act(() => region.focus());
    expect(region).toHaveFocus();

    regionOverflows = false;
    resizeRegion(region);
    expectTabStop(region);
    expect(document.activeElement).toBe(region);

    act(() => screen.getByPlaceholderText("Commit title").focus());
    expectNoTabStop(region);
  });

  it("a field inside it taking focus doesn't make it a stop", async () => {
    const { popup, region } = await openDialog();
    // Focus leaves the region's subtree first, so the field's focus is a
    // fresh event that bubbles through the region.
    act(() => popup.focus());
    expect(popup).toHaveFocus();
    const body = screen.getByPlaceholderText("Description (optional)");
    act(() => body.focus());
    expect(body).toHaveFocus();
    expectNoTabStop(region);
  });

  it("a region focused at a full close is no stop on the next open", async () => {
    regionOverflows = true;
    const { region } = await openDialog();
    act(() => region.focus());
    act(() => useUiStore.getState().closeCommitDialog());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Commit" })).toBeNull(),
    );

    regionOverflows = false;
    act(() => useUiStore.getState().openCommitDialog());
    const popup = await screen.findByRole("dialog", { name: "Commit" });
    const next = Array.from(popup.children).find(isRegion);
    if (!(next instanceof HTMLElement)) throw new Error("no scroll region");
    expectNoTabStop(next);
  });

  it("keeps a focused region a stop across a reopen mid-exit, once it fits", async () => {
    regionOverflows = true;
    const { region } = await openDialog();
    act(() => region.focus());
    act(() => {
      fireEvent.keyDown(region, { key: "Escape" });
    });
    expect(useUiStore.getState().commitDialogOpen).toBe(false);
    act(() => useUiStore.getState().openCommitDialog());
    await flushFrames();
    expect(region).toHaveFocus();

    regionOverflows = false;
    resizeRegion(region);
    expectTabStop(region);
    expect(region).toHaveFocus();
  });

  it("holds the staged list in a positioned list, inside the viewport", async () => {
    const { region } = await openDialog();
    const content = region.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"] > [data-slot="scroll-area-content"]',
    );
    if (!content) throw new Error("no observed content wrapper");
    // Base UI's Content, not a look-alike div: it observes its own size, so
    // rows added at the viewport's floor re-measure the viewport.
    expect(observers.some((o) => o.targets.has(content))).toBe(true);
    // Base UI's fit-content would stop the paths truncating.
    expect(content.style.minWidth).toBe("0px");
    const list = content.querySelector(":scope > ul");
    expect(list).toHaveClass("relative");
  });
});

describe("the Commit button's label", () => {
  it("is titled with its text only while it is clipped", async () => {
    const user = userEvent.setup();
    const { popup } = await openDialog();
    // A disabled Commit takes no pointer events, so hover the enabled one.
    await user.type(screen.getByPlaceholderText("Commit title"), "Fix");
    const label = popup.querySelector<HTMLElement>(
      '[data-slot="dialog-footer"] button span.truncate',
    );
    if (!label) throw new Error("no Commit label rendered");
    expect(label).toHaveTextContent("Commit (1) to main");
    const button = label.closest("button");
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute("aria-disabled", "true");

    await user.hover(label);
    expect(label).not.toHaveAttribute("title");
    await user.unhover(label);

    const scrollWidth = vi
      .spyOn(label, "scrollWidth", "get")
      .mockReturnValue(300);
    vi.spyOn(label, "clientWidth", "get").mockReturnValue(120);
    await user.hover(label);
    expect(label).toHaveAttribute("title", "Commit (1) to main");
    await user.unhover(label);

    scrollWidth.mockReturnValue(120);
    await user.hover(label);
    expect(label).not.toHaveAttribute("title");
  });

  it("drops a clipped label's title when the label changes under the pointer", async () => {
    const user = userEvent.setup();
    const { popup } = await openDialog();
    await user.type(screen.getByPlaceholderText("Commit title"), "Fix");
    const labelSelector = '[data-slot="dialog-footer"] button span.truncate';
    const label = popup.querySelector<HTMLElement>(labelSelector);
    if (!label) throw new Error("no Commit label rendered");
    vi.spyOn(label, "scrollWidth", "get").mockReturnValue(300);
    vi.spyOn(label, "clientWidth", "get").mockReturnValue(120);
    await user.hover(label);
    expect(label).toHaveAttribute("title", "Commit (1) to main");

    // A second file staged while the pointer rests on the button.
    status.entries = [
      ...status.entries,
      { path: "b.txt", staged: "added", unstaged: null },
    ];
    act(() => useUiStore.getState().setCommitTitle("Fix it"));
    const next = popup.querySelector<HTMLElement>(labelSelector);
    expect(next).toHaveTextContent("Commit (2) to main");
    expect(next?.getAttribute("title") ?? null).not.toBe("Commit (1) to main");
  });
});

describe("the Commit dialog's opening focus", () => {
  it("with focus already outside, a reopen during its exit lands on the title, not the overflowing region", async () => {
    regionOverflows = true;
    await openDialog();
    const title = screen.getByPlaceholderText("Commit title");
    expect(title).toHaveFocus();

    // Closed and reopened before the exit finishes: the popup and its fields
    // stay mounted, so the title's autoFocus doesn't run again.
    // The close hands focus back outside the popup (stood in for by a blur).
    act(() => useUiStore.getState().closeCommitDialog());
    act(() => title.blur());
    expect(title).not.toHaveFocus();
    act(() => useUiStore.getState().openCommitDialog());
    expect(screen.getByPlaceholderText("Commit title")).toBe(title);
    await waitFor(() => expect(title).toHaveFocus());
  });

  it("with focus still inside, a reopen during its exit leaves it on the region the user left it on", async () => {
    regionOverflows = true;
    const { region } = await openDialog();
    act(() => region.focus());
    expect(region).toHaveFocus();

    // Escape closes; through the exit focus stays in the popup, so the reopen
    // finds it inside and Base UI leaves it there.
    act(() => {
      fireEvent.keyDown(region, { key: "Escape" });
    });
    expect(useUiStore.getState().commitDialogOpen).toBe(false);
    act(() => useUiStore.getState().openCommitDialog());
    const popup = screen.getByRole("dialog", { name: "Commit" });
    expect(Array.from(popup.children).find(isRegion)).toBe(region);
    await flushFrames();
    expect(region).toHaveFocus();
  });
});

describe("the region's overflow measurement", () => {
  /** A direct child of the region, and the observers watching it. */
  function watchersOf(child: Element) {
    return observers.filter((o) => o.targets.has(child));
  }

  it("re-measures on a child's resize alone", async () => {
    const { region } = await openDialog();
    const fields = region.querySelector(":scope > .space-y-2");
    if (!fields) throw new Error("no fields block");
    const watching = watchersOf(fields);
    expect(watching.length).toBeGreaterThan(0);

    regionOverflows = true;
    act(() => {
      for (const o of watching) o.fire();
    });
    expectTabStop(region);
  });

  it("observes a child that mounts later", async () => {
    const { region } = await openDialog();
    status.locked = true;
    act(() => useUiStore.getState().setCommitTitle("Lock"));
    const banner = region.firstElementChild;
    expect(banner).toHaveTextContent("requires changes via a pull request");
    if (!banner) throw new Error("no banner");
    await waitFor(() => expect(watchersOf(banner).length).toBeGreaterThan(0));

    regionOverflows = true;
    act(() => {
      for (const o of watchersOf(banner)) o.fire();
    });
    expectTabStop(region);
  });

  it("stops observing once the region detaches", async () => {
    const observed: MutationObserver[] = [];
    const disconnected = new Set<MutationObserver>();
    const observe = MutationObserver.prototype.observe;
    vi.spyOn(MutationObserver.prototype, "observe").mockImplementation(
      function (this: MutationObserver, target, options) {
        if (target instanceof Element && isRegion(target)) observed.push(this);
        return observe.call(this, target, options);
      },
    );
    const disconnect = MutationObserver.prototype.disconnect;
    vi.spyOn(MutationObserver.prototype, "disconnect").mockImplementation(
      function (this: MutationObserver) {
        disconnected.add(this);
        return disconnect.call(this);
      },
    );
    const { region } = await openDialog();
    expect(watchersOf(region).length).toBeGreaterThan(0);
    expect(observed.length).toBeGreaterThan(0);

    act(() => useUiStore.getState().closeCommitDialog());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Commit" })).toBeNull(),
    );
    expect(watchersOf(region)).toEqual([]);
    for (const mo of observed) expect(disconnected.has(mo)).toBe(true);
  });
});

describe("the locked banner", () => {
  it("lets a long branch name wrap inside the region", async () => {
    status.branch = "feature/".concat("x".repeat(120));
    status.locked = true;
    const { region } = await openDialog();
    const name = Array.from(region.querySelectorAll("span")).find(
      (s) => s.textContent === status.branch,
    );
    if (!name) throw new Error("no branch name rendered");
    expect(name).toHaveClass("wrap-anywhere");
    expect(name.parentElement).toHaveClass("min-w-0", "flex-1");
  });
});

describe("the opening focus while a generation runs", () => {
  it("lands on the popup, not the footer's Cancel", async () => {
    status.generating = true;
    const { popup } = await openDialog();
    expect(screen.getByPlaceholderText("Commit title")).toBeDisabled();
    await flushFrames();
    expect(screen.getByRole("button", { name: /Cancel/ })).not.toHaveFocus();
    expect(popup).toHaveFocus();
  });
});

describe("a co-author chip", () => {
  it("truncates a long name and keeps its Remove in the row", async () => {
    status.realCoAuthors = true;
    const name = "N".repeat(160);
    await openDialog();
    act(() =>
      useUiStore
        .getState()
        .setCommitCoAuthors([{ name, email: "n@example.com" }]),
    );
    const remove = await screen.findByRole("button", {
      name: `Remove co-author ${name}`,
    });
    const chip = remove.parentElement;
    expect(chip).toHaveClass("min-w-0", "max-w-full");
    const label = Array.from(chip?.children ?? []).find(
      (c) => c.textContent === name,
    );
    expect(label).toHaveClass("truncate");
  });
});
