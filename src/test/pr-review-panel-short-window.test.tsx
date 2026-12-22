import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { PrReviewPanel } from "@/features/pulls/PrReviewPanel";
import { TabPanel } from "@/features/repository/TabPanel";
import { SHORT_PANE_HOST_CLASS } from "@/lib/detail-column";
import type { PersistedReview } from "@/lib/pulls/reviews-history";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { scrollAreaViewport } from "@/lib/stores/list-scroll";
import { type ReviewContext, useReviewRun } from "@/lib/stores/reviews";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/stores/reviews", () => ({
  useReviewRun: vi.fn(),
  reviewRunSeq: vi.fn(),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSecretPreview: () => ({ data: { length: 8, masked: "hidden" } }),
}));
const SAVED = vi.hoisted((): { records: unknown[] } => ({ records: [] }));
vi.mock("@/lib/pulls/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/queries")>()),
  useReviewHistory: () => ({ data: SAVED.records }),
  useReviewPartials: () => ({ data: [] }),
  useExternalReviews: () => ({ data: undefined }),
  useReviewerNotes: () => ({ data: undefined }),
  useDeleteReview: () => ({ mutateAsync: vi.fn() }),
  useClearReviews: () => ({ mutateAsync: vi.fn() }),
  useUpdateReviewText: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: { provider: "github" } }),
  usePendingRepoWrites: () => [],
}));
vi.mock("@/lib/ai/models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/models")>()),
  useAvailableModels: () => ({ data: { models: [] }, isFetching: false }),
}));
vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  detectAgentCli: vi.fn(async () => ({ found: true, authed: "authed" })),
}));
vi.mock("@/lib/pulls/reviews-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/reviews-history")>()),
  getLatestPartialReview: vi.fn(async () => null),
}));

const LIVE = "The live review of the parser.";
/** Far past the 256 px cap: one paragraph per line. */
const SAVED_TEXT = Array.from(
  { length: 60 },
  (_, i) => `Saved finding ${i}.`,
).join("\n\n");
const saved: PersistedReview = {
  schemaVersion: 1,
  id: "s1",
  kind: "remote",
  ref: "7",
  mode: "general",
  model: "model-b",
  title: "Review",
  text: SAVED_TEXT,
  thoughts: "Thinking about the parser first.",
  headSha: "abc",
  startedAt: 1_700_000_000_000,
  finishedAt: 1_700_000_001_000,
};
const context: ReviewContext = {
  repoPath: "C:/repos/demo",
  lens: "origin",
  title: "Review",
  body: "",
  commitSubjects: [],
  loadDiff: async () => ({ text: "", truncated: false, files: [] }),
};
const classes = (el: Element | null | undefined) =>
  (el?.getAttribute("class") ?? "").split(/\s+/);

// Comments stripped, so a commented-out variant doesn't count as defined.
const CSS = readFileSync(join(process.cwd(), "src", "App.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
/** Whether a stylesheet defines the short-pane variant as a `pane` container
 *  under 40rem tall. */
const definesShortPane = (css: string) =>
  /@custom-variant\s+short-pane\s*\{\s*@container\s+pane\s+\(\s*height\s*<\s*40rem\s*\)\s*\{\s*@slot\s*;\s*\}\s*\}/.test(
    css,
  );

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  SAVED.records = [saved];
  vi.mocked(useReviewRun).mockImplementation(() => ({
    generate: vi.fn(),
    cancel: vi.fn(),
    reset: vi.fn(),
    dismissQueued: vi.fn(),
    queuedMode: undefined,
    generating: false,
    text: LIVE,
    status: "",
    mode: "general",
    model: "model-a",
    deltaState: undefined,
    truncatedCoverage: undefined,
    phase: "done",
    error: "",
    thoughts: "",
    notices: [],
    startedAt: 1_700_000_000_000,
    endedAt: undefined,
    recordId: undefined,
    timedOut: false,
  }));
});
afterEach(cleanup);
afterAll(() => expect(unmockedCommands).toEqual([]));

// jsdom evaluates no container query, so the variant's tokens are the check. In
// a real short panel those classes drop the header's, the saved review's and
// the output's own scrollers, so the panel's find root scrolls as one column.
describe("the AI review panel when the panel is short", () => {
  it("defines the short-pane variant once, on the pane container under 40rem", () => {
    expect(definesShortPane(CSS)).toBe(true);
    expect(CSS.match(/@custom-variant\s+short-pane\b/g)).toHaveLength(1);
    // The window-height variant it replaced is gone.
    expect(CSS).not.toMatch(/@media\s*\(\s*max-height:\s*48rem\s*\)/);
    // Without its container query the variant is gone.
    const without = CSS.split("\n")
      .filter((line) => !line.includes("@container pane"))
      .join("\n");
    expect(definesShortPane(without)).toBe(false);
  });

  it("scrolls as one when short and keeps each cap at full height", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <PrReviewPanel
          context={context}
          prKind="remote"
          prRef="7"
          stale={false}
        />
      </QueryClientProvider>,
    );
    const live = await screen.findByText(LIVE);
    fireEvent.click(screen.getByRole("button", { name: /Previous reviews/ }));
    const row = document.querySelector<HTMLElement>('[data-row="s1"]');
    expect(row).not.toBeNull();
    fireEvent.click(row as HTMLElement);
    const finding = await screen.findByText("Saved finding 59.");
    // Its thoughts open inside the same box, adding to its height.
    fireEvent.click(screen.getByRole("button", { name: "Thought process" }));
    const thoughts = screen.getByText("Thinking about the parser first.");

    // The header: shrinks and scrolls at full height, kept whole when short.
    const header = document.querySelector("[data-confirm-host]");
    expect(header).toContainElement(finding);
    expect(classes(header)).toEqual(
      expect.arrayContaining([
        "min-h-24",
        "overflow-y-auto",
        "short-pane:shrink-0",
        "short-pane:overflow-visible",
      ]),
    );

    // The expanded saved review: capped at full height, uncapped when short.
    const review = finding.closest(".max-h-64");
    expect(header).toContainElement(review as HTMLElement);
    expect(review).toContainElement(thoughts);
    expect(classes(review)).toEqual(
      expect.arrayContaining([
        "max-h-64",
        "overflow-y-auto",
        "short-pane:max-h-none",
        "short-pane:overflow-visible",
      ]),
    );

    // The live output: fills the rest at full height, natural height when short.
    const output = live.closest('[data-slot="scroll-area"]');
    expect(classes(output)).toEqual(
      expect.arrayContaining([
        "min-h-24",
        "flex-1",
        "overflow-hidden",
        "short-pane:flex-none",
      ]),
    );

    // Both sit in the find root, which is the scroller left when short.
    const root = header?.parentElement;
    expect(root).toContainElement(output as HTMLElement);
    expect(classes(root)).toEqual(
      expect.arrayContaining(["min-h-0", "flex-1", "overflow-y-auto"]),
    );

    // The panel body is the `pane` container those tokens query, its height
    // set by the column's flex, never by its content.
    const body = root?.parentElement;
    expect(SHORT_PANE_HOST_CLASS.split(" ")).toEqual([
      "[container-type:size]",
      "[container-name:pane]",
    ]);
    expect(classes(body)).toEqual(
      expect.arrayContaining([
        "flex",
        "flex-col",
        "min-h-64",
        "flex-1",
        ...SHORT_PANE_HOST_CLASS.split(" "),
      ]),
    );

    // The trim box: its full-height cap, and a lower one when short so Save fits.
    fireEvent.click(
      screen.getByRole("button", { name: "Trim before re-running" }),
    );
    const trim = screen.getByRole("textbox", {
      name: "Edit the previous review's findings",
    });
    expect(header).toContainElement(trim);
    expect(classes(trim)).toEqual(
      expect.arrayContaining([
        "max-h-72",
        "min-h-24",
        "resize-y",
        "short-pane:max-h-40",
      ]),
    );
    client.clear();
  }, 30_000);
});

// Controls: drop the scope-change reset; red: the find root's 0 after the
// switch. Reset on every mount too; red: the mount's writes. Drop the header's
// and the output's resets; red: their 0s after the switch.
describe("the AI review panel's scrollers across review scopes", () => {
  it("opens another pull request's review at the top, while a mount and a tab show keep the offsets", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = (prRef: string, active = true) => (
      <QueryClientProvider client={client}>
        <TabPanel active={active}>
          <PrReviewPanel
            context={context}
            prKind="remote"
            prRef={prRef}
            stale={false}
          />
        </TabPanel>
      </QueryClientProvider>
    );
    // Every offset write to the find root from the mount on: a mount that
    // reset it would write one before any offset could be read back.
    const writes: number[] = [];
    const real = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollTop",
    );
    const set = vi
      .spyOn(Element.prototype, "scrollTop", "set")
      .mockImplementation(function (this: Element, v: number) {
        if (this.querySelector(":scope > [data-confirm-host]")) writes.push(v);
        real?.set?.call(this, v);
      });
    let rerender: ReturnType<typeof render>["rerender"];
    try {
      rerender = render(view("7")).rerender;
      await screen.findByText(LIVE);
    } finally {
      set.mockRestore();
    }
    expect(writes, "the mount wrote no offset").toEqual([]);
    const root = document.querySelector("[data-confirm-host]")
      ?.parentElement as HTMLElement;
    expect(classes(root)).toContain("overflow-y-auto");
    // At full height the header and the output scroll on their own too.
    const header = root.querySelector(
      ":scope > [data-confirm-host]",
    ) as HTMLElement;
    const output = scrollAreaViewport(
      screen.getByText(LIVE).closest('[data-slot="scroll-area"]'),
    ) as HTMLElement;
    expect(root).toContainElement(output);
    const scrollers = [root, header, output];
    const offsets = () => scrollers.map((el) => el.scrollTop);
    // jsdom keeps an offset on each node, as if the user had scrolled.
    for (const [i, el] of scrollers.entries())
      Object.defineProperty(el, "scrollTop", {
        value: 400 + 100 * i,
        writable: true,
        configurable: true,
      });
    rerender(view("7"));
    expect(offsets()).toEqual([400, 500, 600]);
    // A tab hide and show of the same review keeps the place.
    rerender(view("7", false));
    await act(async () => undefined);
    rerender(view("7", true));
    await act(async () => undefined);
    expect(document.querySelector("[data-confirm-host]")).toBe(header);
    expect(offsets()).toEqual([400, 500, 600]);
    // Another pull request's review opens at the top of every scroller.
    rerender(view("8"));
    await act(async () => undefined);
    expect(document.querySelector("[data-confirm-host]")).toBe(header);
    expect(scrollAreaViewport(output.parentElement)).toBe(output);
    expect(offsets()).toEqual([0, 0, 0]);
    client.clear();
  }, 30_000);
});

/** Stubs `el` as a vertical scroller: a `client` px box over `content` px. */
function scroller(el: HTMLElement, client: number, content: number) {
  Object.defineProperties(el, {
    clientHeight: { value: client, configurable: true },
    scrollHeight: { value: content, configurable: true },
    clientTop: { value: 0, configurable: true },
    scrollTop: { value: 0, writable: true, configurable: true },
  });
}

/** The pull request's column: a 350 px scroller at the viewport's top. */
const COLUMN_HEIGHT = 350;

/** The panel inside a clipping outer column `column`: the panel's find root
 *  a 600 px scroller 100 px down the column's content, so the column's fold cuts
 *  it, the header a 300 px box at the root's top, and the live Copy 700 px down
 *  the header's content, which moves with the header's offset only while it
 *  scrolls. Offsets read outer column first. */
async function panelWithCopy(view: (prRef: string) => ReactNode) {
  const rendered = render(view("7"));
  await screen.findByText(LIVE);
  const column = screen.getByTestId("column");
  const header = document.querySelector("[data-confirm-host]") as HTMLElement;
  const root = header.parentElement as HTMLElement;
  const copy = screen.getByRole("button", { name: "Copy" });
  expect(header).toContainElement(copy);
  expect(column).toContainElement(root);
  column.style.overflowY = "auto";
  scroller(column, COLUMN_HEIGHT, 2000);
  root.style.overflowY = "auto";
  scroller(root, 600, 2000);
  scroller(header, 300, 1000);
  const headerScrolls = () => header.style.overflowY === "auto";
  const rootTop = () => 100 - column.scrollTop;
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this === column)
        return DOMRect.fromRect({ y: 0, height: COLUMN_HEIGHT });
      if (this === root) return DOMRect.fromRect({ y: rootTop(), height: 600 });
      if (this === header)
        return DOMRect.fromRect({
          y: rootTop() - root.scrollTop,
          height: 300,
        });
      if (this === copy)
        return DOMRect.fromRect({
          y:
            rootTop() +
            700 -
            root.scrollTop -
            (headerScrolls() ? header.scrollTop : 0),
          height: 20,
        });
      return DOMRect.fromRect();
    });
  onTestFinished(() => rect.mockRestore());
  const offsets = () => [column.scrollTop, root.scrollTop, header.scrollTop];
  /** Copy's box lies whole inside the column's and the find root's scrollports. */
  const copyShown = () => {
    const box = copy.getBoundingClientRect();
    const rootBox = root.getBoundingClientRect();
    return (
      box.top >= 0 &&
      box.bottom <= COLUMN_HEIGHT &&
      box.top >= rootBox.top &&
      box.bottom <= rootBox.top + 600
    );
  };
  return { ...rendered, header, root, copy, offsets, copyShown };
}

describe("a focused control in the AI review panel after its own scrolls", () => {
  // Controls: drop the scope reset's keep-in-view step; red: the header's 0.
  // Reveal only up to the find root; red: the column's 0.
  it("reveals a Copy kept across reviews once another review's reset hid it", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = (prRef: string) => (
      <QueryClientProvider client={client}>
        <div data-testid="column">
          <PrReviewPanel
            context={context}
            prKind="remote"
            prRef={prRef}
            stale={false}
          />
        </div>
      </QueryClientProvider>
    );
    const { rerender, header, copy, offsets, copyShown } =
      await panelWithCopy(view);
    header.style.overflowY = "auto";
    header.scrollTop = 500;
    act(() => copy.focus());
    expect(copyShown()).toBe(true);
    rerender(view("8"));
    await act(async () => undefined);
    expect(copy).toHaveFocus();
    // The header reset to its top, then moved the least that shows Copy in its
    // own box (100-400), which left it at 378-398, past the column's fold: the
    // column moves the rest.
    expect(offsets()).toEqual([
      398 + 2 - COLUMN_HEIGHT,
      0,
      100 + 700 + 20 + 2 - 400,
    ]);
    expect(copyShown()).toBe(true);
    const box = copy.getBoundingClientRect();
    expect(box.bottom).toBeLessThanOrEqual(
      header.getBoundingClientRect().bottom,
    );
    client.clear();
  }, 30_000);

  // Controls: drop the mode switch's keep-in-view step; red: each switch's 0.
  // Run it on every resize; red: the in-mode resize's offsets. Reveal only up
  // to the find root; red: the column's 0.
  it("keeps a focused Copy in view across a switch between the short and full-height modes", async () => {
    const observed: { target: Element; fire: () => void }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(target: Element) {
          observed.push({
            target,
            fire: () => this.callback([], this as unknown as ResizeObserver),
          });
        }
        unobserve = () => undefined;
        disconnect = () => undefined;
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = (prRef: string) => (
      <QueryClientProvider client={client}>
        <div data-testid="column">
          <PrReviewPanel
            context={context}
            prKind="remote"
            prRef={prRef}
            stale={false}
          />
        </div>
      </QueryClientProvider>
    );
    // Mounted short: jsdom computes the header's overflow as visible.
    const { header, root, copy, offsets, copyShown } =
      await panelWithCopy(view);
    const pane = root.parentElement as HTMLElement;
    expect(observed.some((o) => o.target === pane)).toBe(true);
    const resize = () =>
      act(() => {
        for (const o of observed) if (o.target === pane) o.fire();
      });
    act(() => copy.focus());
    // A resize within the short mode moves nothing, Copy hidden or not.
    resize();
    expect(offsets()).toEqual([0, 0, 0]);
    // Short to full height: the header scrolls again and shows Copy in its own
    // box (100-400), at 378-398, past the column's fold, which moves the rest.
    header.style.overflowY = "auto";
    resize();
    expect(offsets()).toEqual([
      398 + 2 - COLUMN_HEIGHT,
      0,
      100 + 700 + 20 + 2 - 400,
    ]);
    expect(copyShown()).toBe(true);
    // Full height to short: Copy drops to 750-770 in the find root (50-650),
    // which brings it to 628-648, past the column's fold again.
    header.style.overflowY = "visible";
    resize();
    expect(root.scrollTop).toBe(770 + 2 - 650);
    expect(offsets()[0]).toBe(50 + 648 + 2 - COLUMN_HEIGHT);
    expect(copyShown()).toBe(true);
    expect(copy).toHaveFocus();
    client.clear();
  }, 30_000);
});
