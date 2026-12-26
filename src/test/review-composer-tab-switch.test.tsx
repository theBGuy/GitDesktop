// A pull request's line composer and its dragged range across a tab switch: an
// add to the review that settles while the tab is hidden, a composer opened,
// closed and moved after it, a range dragged before and after it, and a new text
// for the diff that arrives while the tab is hidden. Then where the submit
// shortcut sends a comment, by what is known of the pending ones. The drafts
// store is real, over one in-memory file.
import { multiSelectClassNames } from "@git-diff-view/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { ADDING_DISCARD_BODY } from "@/components/use-discard-guard";
import { DIFF_MEGA_LINE_CHARS } from "@/features/diff/cap-diff";
import { GitDiffView, type LineWidget } from "@/features/diff/DiffSurface";
import { useDiffRowsHeld } from "@/features/diff/editor-keep";
import {
  ADD_PENDING_REASON,
  ReviewComposer,
  type ReviewComposerProps,
} from "@/features/pulls/ReviewComposer";
import { TabPanel } from "@/features/repository/TabPanel";
import { forgePrThreadCreate, forgeStatus } from "@/lib/git/api";
import type { ForgeStatus, RemoteLens } from "@/lib/git/types";
import { SUBMIT_HINT } from "@/lib/hotkeys/binding";
import {
  addDraft,
  type ReviewDraft,
  removeDraft,
  useAddReviewDraft,
  useReviewDrafts,
} from "@/lib/pulls/review-drafts";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { CONFIRM_POPUP_ATTR, useConfirm } from "@/lib/stores/confirm";
import { toastError } from "@/lib/toast";
import { stubCanvas } from "./canvas-stub";
import { dropFocus } from "./drop-focus";
import { holdExitAnimations } from "./hold-exit-animations";
import { watchedNodes } from "./watched-nodes";

type Side = "old" | "new";
type Layout = "unified" | "split";

const file = vi.hoisted(() => ({
  /** What the plugin has in memory. */
  data: new Map<string, unknown>(),
  /** What the file holds; null = there is none. */
  disk: null as Map<string, unknown> | null,
  isUnreadable: false,
  /** The folder's repository can't be looked up. */
  isUnknown: false as false | "fails" | "is no repository",
  /** What the next save waits on; later ones pass. */
  gate: null as Promise<void> | null,
  /** What the next add's sender waits on once it is saved; later ones don't.
   *  Saves run one at a time, so only this has two adds heard out of order. */
  heard: null as Promise<void> | null,
  /** What every read waits on, for as long as it is set. */
  read: null as Promise<void> | null,
  /** What the next read alone waits on, to answer what it found at its start. */
  slow: null as Promise<void> | null,
}));
/** What the open line composer has noted on its text. */
const kept = vi.hoisted(() => ({ notes: [] as readonly string[] }));
vi.mock("@/features/diff/editor-keep", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/features/diff/editor-keep")>();
  const useKeptDraft: typeof real.useKeptDraft = (id) => {
    const draft = real.useKeptDraft(id);
    if (id === real.LINE_COMPOSER_KEEP_ID) kept.notes = draft.notes;
    return draft;
  };
  return { ...real, useKeptDraft };
});
/** The key that a repository's checkouts share. */
const identityOf = vi.hoisted(
  () => (path: string) => `${path.replace(/-worktree$/, "")}/.git`,
);
vi.mock("@/lib/plugin-store", async (importOriginal) => {
  const readFile = async () => {
    if (file.isUnreadable) throw new Error("the file is held");
    if (file.disk === null) throw new Error("no file");
    file.data = new Map(file.disk);
  };
  const store = {
    get: async (key: string) => {
      const { slow } = file;
      if (slow !== null) {
        const found = file.data.get(key);
        file.slow = null;
        await slow;
        return found;
      }
      await file.read;
      return file.data.get(key);
    },
    set: async (key: string, value: unknown) => void file.data.set(key, value),
    delete: async (key: string) => file.data.delete(key),
    entries: async () => [...file.data.entries()],
    clear: async () => file.data.clear(),
    reload: readFile,
    save: async () => {
      const wait = file.gate;
      file.gate = null;
      await wait;
      file.disk = new Map(file.data);
    },
  };
  return {
    ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
    memoizedStoreLoader: () => async () => store,
    reloadToleratingEmptyStore: async () => {
      if (file.disk === null && !file.isUnreadable) return "missing";
      await readFile();
      return "read";
    },
  };
});
vi.mock("@/lib/pulls/review-drafts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/pulls/review-drafts")>();
  const useAddReviewDraft: typeof actual.useAddReviewDraft = (...args) => {
    const add = actual.useAddReviewDraft(...args);
    const mutateAsync: typeof add.mutateAsync = async (draft) => {
      const { heard } = file;
      file.heard = null;
      await add.mutateAsync(draft);
      await heard;
    };
    return { ...add, mutateAsync };
  };
  return { ...actual, useAddReviewDraft };
});
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  // A failed lookup leaves it with the last answer.
  repoIdentity: async (path: string) =>
    file.isUnknown === "is no repository" ? path : identityOf(path),
  repoIdentityStrict: async (path: string) => {
    if (file.isUnknown === "fails") throw new Error("git didn't answer");
    return file.isUnknown ? path : identityOf(path);
  },
  repoIdentityUnmemoized: async (path: string) =>
    file.isUnknown ? path : identityOf(path),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgePrThreadCreate: vi.fn(async () => undefined),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));

beforeAll(stubCanvas);
// jsdom has no layout: the editors scroll themselves into view on focus.
Element.prototype.scrollIntoView = vi.fn();
vi.setConfig({ testTimeout: 30_000 });

/** The elements each live size observer watches; `widen` runs them. */
const watching = new Map<ResizeObserver, Set<Element>>();
let width = 500;
class WatchedResizeObserver implements ResizeObserver {
  run: ResizeObserverCallback;
  constructor(run: ResizeObserverCallback) {
    this.run = run;
  }
  observe(el: Element) {
    watching.set(this, (watching.get(this) ?? new Set()).add(el));
  }
  unobserve(el: Element) {
    watching.get(this)?.delete(el);
  }
  disconnect() {
    watching.delete(this);
  }
}
beforeAll(() => {
  vi.stubGlobal("ResizeObserver", WatchedResizeObserver);
  const measure = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      return this.classList.contains("unified-diff-table-wrapper")
        ? new DOMRect(0, 0, width, 0)
        : measure.call(this);
    },
  );
});

const REPO = "/repo";
/** Another checkout of the same repository. */
const WORKTREE = "/repo-worktree";
const PATH = "src/range.txt";
const textOf = (one: string, five = "keep 5") =>
  `${[
    `diff --git a/${PATH} b/${PATH}`,
    `--- a/${PATH}`,
    `+++ b/${PATH}`,
    "@@ -1,6 +1,6 @@",
    ` ${one}`,
    "-old 2",
    "+new 2",
    " keep 3",
    " keep 4",
    ` ${five}`,
    " keep 6",
  ].join("\n")}\n`;
const TEXT = textOf("keep 1");
/** The next text: new line 5 and its neighbours read the same. */
const NEXT = textOf("other 1");
/** A next text whose line 5 reads differently. */
const MOVED = textOf("other 1", "other 5");
/** A text whose shared lines have another number on each side. */
const SHIFTED = `${[
  `diff --git a/${PATH} b/${PATH}`,
  `--- a/${PATH}`,
  `+++ b/${PATH}`,
  "@@ -1,5 +1,6 @@",
  "+new 1",
  " keep 1",
  "-old 2",
  "+new 3",
  " keep 3",
  " keep 4",
  " keep 5",
].join("\n")}\n`;
/** The rows of `SHIFTED`, each by its old and its new line number. */
const ROWS: readonly (readonly [number | null, number | null])[] = [
  [null, 1],
  [1, 2],
  [2, null],
  [null, 3],
  [3, 4],
  [4, 5],
  [5, 6],
];
/** Split wherever the diff's host lets it be (`Shown.layout`). */
const SETTINGS = { ...DEFAULT_SETTINGS, diffViewMode: "split" as const };

let client: QueryClient;
beforeEach(() => {
  vi.clearAllMocks();
  file.data = new Map();
  file.disk = null;
  file.isUnreadable = false;
  file.isUnknown = false;
  file.gate = null;
  file.heard = null;
  file.read = null;
  file.slow = null;
  watching.clear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsKeys.settings, SETTINGS);
  vi.mocked(loadSettings).mockResolvedValue(SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    ghAvailable: true,
    authenticated: true,
    remote: { host: "github.com", owner: "o", name: "r", url: "" },
  } as unknown as ForgeStatus);
});

/** The pending drafts of pull request 7, as the review bar lists them. */
function Drafts() {
  const drafts = useReviewDrafts(REPO, "origin", 7).data ?? [];
  return (
    <ul aria-label="Drafts">
      {drafts.map((d) => (
        <li key={d.id}>{d.body}</li>
      ))}
    </ul>
  );
}

/** Whether the diff holds its rows for an editor over a newer text. */
function Hold() {
  return (
    <output aria-label="Rows">{useDiffRowsHeld() ? "held" : "live"}</output>
  );
}

interface Shown {
  active?: boolean;
  text?: string;
  number?: number;
  /** The pull request the diff's rows belong to. */
  scope?: string;
  /** Changed, the diff's host renders again with everything else the same. */
  round?: number;
  /** The layout the pane's width allows; unified unless named. */
  layout?: Layout;
  /** False draws a composer whose text no diff row keeps. */
  kept?: boolean;
  /** The composer goes by the pending comments the store holds, as the pull
   *  request's view has it; else by one that is always there. */
  counts?: boolean;
  /** The checkout the pull request is shown in. */
  repo?: string;
}

type UncountedProps = Omit<ReviewComposerProps, "draftCount">;

/** The composer of a review that is always under way. */
function OngoingComposer(props: UncountedProps) {
  return <ReviewComposer {...props} draftCount={1} />;
}

/** The composer over the pull request's own pending comments. */
function CountingComposer(props: UncountedProps) {
  const { repoPath, lens, number } = props;
  const drafts = useReviewDrafts(repoPath, lens, number);
  return <ReviewComposer {...props} draftCount={drafts.data?.length} />;
}

function diff({
  text = TEXT,
  number = 7,
  scope = "pr-7",
  layout = "unified",
  kept = true,
  counts = false,
  repo = REPO,
}: Omit<Shown, "active">) {
  const Composer = counts ? CountingComposer : OngoingComposer;
  const lineWidget: LineWidget = {
    enabled: true,
    render: ({ side, line, fromLine, onClose, rowsBehind }) =>
      kept ? (
        <>
          <Hold />
          <Composer
            repoPath={repo}
            number={number}
            path={PATH}
            side={side}
            line={line}
            fromLine={fromLine}
            provider="github"
            fileSection={text}
            canCreateThread
            lens="origin"
            onClose={onClose}
            rowsBehind={rowsBehind}
          />
        </>
      ) : (
        <textarea
          aria-label={named(
            fromLine ? `Lines ${fromLine}–${line}` : `Line ${line}`,
          )}
        />
      ),
  };
  return (
    <GitDiffView
      filePath={PATH}
      text={text}
      forceUnified={layout === "unified"}
      lineWidget={lineWidget}
      forgePatch={{ source: null, scope }}
    />
  );
}

/** Runs what React and settled promises have queued; waits for no timer. */
const flush = () => act(async () => undefined);

async function mount(start: Omit<Shown, "active"> = {}) {
  // A tab switch alone hands the diff the same element, as a quiet host does,
  // so nothing but the switch itself renders it.
  let last = { key: "", element: <span /> };
  const view = ({ active = true, ...shown }: Shown = {}) => {
    const key = JSON.stringify(shown);
    if (key !== last.key) last = { key, element: diff(shown) };
    return (
      <QueryClientProvider client={client}>
        <Drafts />
        <ConfirmDialogHost />
        <TabPanel active={active}>{last.element}</TabPanel>
      </QueryClientProvider>
    );
  };
  const { rerender } = render(view(start));
  await waitFor(() => expect(gutter(1)).toBeTruthy());
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await flush();
  return (shown: Shown) => act(async () => rerender(view(shown)));
}
type Show = Awaited<ReturnType<typeof mount>>;

const rows = () => document.querySelector(".diff-tailwindcss-wrapper");
/** The gutter cell of `line` on `side`, in either layout. */
const gutter = (line: number, side: Side = "new") =>
  (document
    .querySelector(`span[data-line-${side}-num="${line}"]`)
    ?.closest(".diff-line-num") ??
    document
      .querySelector(`.diff-line-${side}-num span[data-line-num="${line}"]`)
      ?.closest(`.diff-line-${side}-num`)) as HTMLElement;
/** Presses the gutter's "+" on `line`. */
async function press(line: number, side: Side = "new") {
  fireEvent.mouseOver(gutter(line, side));
  fireEvent.mouseDown(
    gutter(line, side).querySelector(".diff-add-widget") as HTMLElement,
  );
  fireEvent.mouseUp(document);
  await flush();
}
async function drag(from: number, to: number, side: Side = "new") {
  fireEvent.mouseDown(gutter(from, side));
  fireEvent.mouseOver(gutter(to, side));
  fireEvent.mouseUp(document);
  await flush();
}
/** Clears the open composer's text and cancels it, which asks nothing then. */
async function cancel() {
  fireEvent.change(box(), { target: { value: "" } });
  fireEvent.click(button("Cancel"));
  await flush();
}
/** Re-measures unified rows as a narrower or wider pane does: the library
 *  redraws its open widget, and nothing of the diff's own renders. Only an open
 *  unified widget measures them; a split one is drawn at no width of its own. */
async function widen() {
  const measuring = [...watching].filter(([, elements]) =>
    [...elements].some((el) =>
      el.classList.contains("unified-diff-table-wrapper"),
    ),
  );
  expect(measuring, "observers of the unified rows").not.toHaveLength(0);
  width += 10;
  await act(async () => {
    for (const [observer] of measuring)
      (observer as WatchedResizeObserver).run([], observer);
  });
}
/** The new lines drawn as selected. */
const marked = () =>
  [1, 2, 3, 4, 5, 6].filter((n) =>
    gutter(n)
      .closest("tr")
      ?.querySelector(`.${multiSelectClassNames.selected}`),
  );
const composers = () =>
  [
    ...document.querySelectorAll<HTMLTextAreaElement>(
      'textarea[aria-label^="Comment on "]',
    ),
  ].map((el) => el.getAttribute("aria-label"));
const named = (lines: string) => `Comment on ${lines} · ${PATH}`;
/** Waits until the open composers are those on `lines`. */
const expectComposers = (...lines: string[]) =>
  waitFor(() => expect(composers()).toEqual(lines.map(named)));
const box = () => screen.getByRole<HTMLTextAreaElement>("textbox");
const button = (name: string) => screen.getByRole("button", { name });
const add = () => button("Add to review");
/** The open composer's text, also while a prompt covers the page. */
const written = () =>
  document.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label^="Comment on "]',
  )?.value ?? null;
const prompts = () => screen.queryAllByRole("dialog");
/** Answers the discard prompt, and waits until it has gone. */
async function answer(name: "Keep editing" | "Discard comment") {
  fireEvent.click(button(name));
  await waitFor(() => expect(prompts()).toEqual([]));
  // A confirmed discard acts a task after the prompt has gone.
  await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
}
const listed = () =>
  [...document.querySelectorAll('[aria-label="Drafts"] li')].map(
    (el) => el.textContent,
  );
const expectListed = (...drafts: string[]) =>
  waitFor(() => expect(listed()).toEqual(drafts));
const stored = (number = 7, repo = REPO) =>
  (
    file.data.get(identityOf(repo)) as Record<string, ReviewDraft[]> | undefined
  )?.[`origin#${number}`] ?? [];
/** Waits until the diff has decided to hold its rows over a newer text. */
const expectHeld = () =>
  waitFor(() =>
    expect(document.querySelector('[aria-label="Rows"]')).toHaveTextContent(
      "held",
    ),
  );
const expectDrawn = (text: string) =>
  waitFor(() => expect(rows()).toHaveTextContent(text));

/** Adds the open composer's text to the review, its save held. */
async function addHeld() {
  let land: () => void = () => undefined;
  let fail: (e: Error) => void = () => undefined;
  file.gate = new Promise<void>((resolve, reject) => {
    land = resolve;
    fail = reject;
    // The store runs one write at a time, so a save left waiting would hold
    // every later test's.
    onTestFinished(() => resolve());
  });
  await userEvent.setup().click(add());
  const sent = client.getMutationCache().getAll().at(-1);
  expect(box()).toHaveAttribute("readonly");
  /** Runs it, then waits until the composer has heard how its add ended. */
  const after = (run: () => void, status: string) => async () => {
    await act(async () => run());
    await waitFor(() => expect(sent?.state.status).toBe(status));
    await flush();
  };
  return {
    land: after(() => land(), "success"),
    fail: after(() => fail(new Error("disk full")), "error"),
  };
}

/** Types on new line 5, or in the open composer when `line` is null, and adds
 *  it to the review, the save held. */
async function sendHeld(line: number | null = 5) {
  const user = userEvent.setup();
  if (line !== null) await press(line);
  await user.type(box(), "half a thought");
  const held = await addHeld();
  await waitFor(() => expect(file.gate).toBeNull());
  return { user, ...held };
}

describe("an add to the review across a tab switch", () => {
  it("landed while hidden: the composer is gone once shown, its draft listed once", async () => {
    const show = await mount();
    const { land } = await sendHeld();
    await show({ active: false });
    expect(rows()).not.toBeVisible();
    await land();
    await expectListed("half a thought");
    await show({ active: true });
    expect(rows()).toBeVisible();
    await expectComposers();
    expect(listed()).toEqual(["half a thought"]);
    expect(stored()).toHaveLength(1);
    // The next composer starts clean.
    await press(5);
    expect(box()).toHaveValue("");
    expect(box()).not.toHaveAttribute("readonly");
  });

  it("failed while hidden: the composer is there with its text, and adds again", async () => {
    const show = await mount();
    const { user, fail } = await sendHeld();
    await show({ active: false });
    await fail();
    expect(toastError).toHaveBeenCalledTimes(1);
    await show({ active: true });
    expect(composers()).toEqual([named("Line 5")]);
    expect(box()).toHaveValue("half a thought");
    expect(box()).not.toHaveAttribute("readonly");
    expect(stored()).toEqual([]);
    await user.click(add());
    await expectComposers();
    await expectListed("half a thought");
  });

  it("landed after the show: the composer closes", async () => {
    const show = await mount();
    const { land } = await sendHeld();
    await show({ active: false });
    await show({ active: true });
    expect(box()).toHaveAttribute("readonly");
    await land();
    await expectComposers();
    await expectListed("half a thought");
  });

  it("still running after the show: a rebuild of the rows waits for it", async () => {
    const show = await mount();
    const { land } = await sendHeld();
    await show({ active: false });
    await show({ active: true });
    await show({ active: true, text: NEXT });
    await expectHeld();
    expect(rows()).not.toHaveTextContent("other 1");
    expect(composers()).toEqual([named("Line 5")]);
    await land();
    await expectDrawn("other 1");
    expect(composers()).toEqual([]);
    expect(stored()).toHaveLength(1);
  });

  it.each([
    ["shown", false],
    ["hidden", true],
  ])(
    "landed while %s, after the composer moved to another line: that one stays",
    async (_name, hides) => {
      const show = await mount();
      const { user, land } = await sendHeld();
      await press(3);
      await answer("Discard comment");
      expect(composers()).toEqual([named("Line 3")]);
      await user.type(box(), "another");
      if (hides) await show({ active: false });
      await land();
      if (hides) await show({ active: true });
      expect(composers()).toEqual([named("Line 3")]);
      expect(box()).toHaveValue("another");
      expect(box()).not.toHaveAttribute("readonly");
      await expectListed("half a thought");
    },
  );

  /** Sends on pull request 7, then hands the same composer to 8. */
  async function handedOver() {
    const show = await mount();
    const sent = await sendHeld();
    const field = box();
    await show({ number: 8 });
    expect(box()).toBe(field);
    expect(box()).not.toHaveAttribute("readonly");
    return { show, ...sent };
  }

  it("landed after the same composer came to serve another pull request: that one stays, and adds to its own review", async () => {
    const { user, land } = await handedOver();
    await land();
    expect(composers()).toEqual([named("Line 5")]);
    expect(box()).toHaveValue("half a thought");
    await expectListed("half a thought");
    await user.click(add());
    await expectComposers();
    await waitFor(() => expect(stored(8)).toHaveLength(1));
    expect(stored(7)).toHaveLength(1);
  });

  it("landed after the same composer came to serve another pull request: Cancel closes that one", async () => {
    const { user, land } = await handedOver();
    await land();
    await user.click(button("Cancel"));
    await user.click(
      await screen.findByRole("button", { name: "Discard comment" }),
    );
    await expectComposers();
    expect(stored(8)).toEqual([]);
  });

  it.each([
    ["before", true],
    ["after", false],
  ])(
    "landed %s the composer came back to its comment with other text: it stays, and adds that text",
    async (_name, early) => {
      const { show, user, land } = await handedOver();
      await user.type(box(), " and more");
      if (early) await land();
      await show({ number: 7 });
      if (!early) await land();
      await expectListed("half a thought");
      expect(composers()).toEqual([named("Line 5")]);
      expect(box()).toHaveValue("half a thought and more");
      expect(box()).not.toHaveAttribute("readonly");
      await user.click(add());
      await expectComposers();
      await expectListed("half a thought", "half a thought and more");
    },
  );

  it.each([
    ["before", true],
    ["after", false],
  ])(
    "landed %s the composer came back to its comment unedited: it closes",
    async (_name, early) => {
      const { show, land } = await handedOver();
      if (early) await land();
      await show({ number: 7 });
      if (!early) await land();
      await expectComposers();
      expect(stored(7)).toHaveLength(1);
    },
  );

  describe("two at once from one composer, of the same text", () => {
    /** Has the next add's sender hear of its save only once this runs. */
    function heldAnswer() {
      let hear: () => void = () => undefined;
      file.heard = new Promise((resolve) => {
        hear = resolve;
      });
      return () => act(async () => hear());
    }
    /** Sends on pull request 7, then on 8 while 7's still runs. */
    async function both() {
      const { show, ...first } = await handedOver();
      return { show, first, second: await addHeld() };
    }

    it("the first landing while the second runs closes its own comment, and the second saves", async () => {
      const { show, first, second } = await both();
      await show({ number: 7 });
      expect(box()).toHaveAttribute("readonly");
      await first.land();
      await expectComposers();
      await second.land();
      expect(stored(7)).toHaveLength(1);
      expect(stored(8)).toHaveLength(1);
      expect(toastError).not.toHaveBeenCalled();
    });

    it("the first landing under the second's comment leaves that one running, and closes its own once back", async () => {
      const { show, first, second } = await both();
      const field = box();
      await first.land();
      expect(box()).toBe(field);
      expect(box()).toHaveAttribute("readonly");
      await show({ number: 7 });
      await expectComposers();
      await second.land();
      expect(stored(8)).toHaveLength(1);
    });

    it("the second heard first leaves the first running, which then closes its own comment", async () => {
      const hear = heldAnswer();
      const { show, first, second } = await both();
      await show({ number: 7 });
      await first.land();
      await second.land();
      expect(composers()).toEqual([named("Line 5")]);
      expect(box()).toHaveAttribute("readonly");
      await hear();
      await expectComposers();
      expect(stored(7)).toHaveLength(1);
      expect(stored(8)).toHaveLength(1);
    });

    it("the first failing gives its comment back, and the second still closes its own", async () => {
      const { show, user, fail } = await handedOver();
      const hear = heldAnswer();
      await user.click(add());
      await show({ number: 7 });
      await fail();
      expect(toastError).toHaveBeenCalledTimes(1);
      expect(box()).toHaveValue("half a thought");
      expect(box()).not.toHaveAttribute("readonly");
      await show({ number: 8 });
      expect(box()).toHaveAttribute("readonly");
      await hear();
      await expectComposers();
      expect(stored(7)).toEqual([]);
      expect(stored(8)).toHaveLength(1);
    });
  });
});

describe("a new text for the diff while its tab is hidden", () => {
  /** Opens a composer on new line 5 and types into it. */
  async function writing() {
    const show = await mount();
    const user = userEvent.setup();
    await press(5);
    await user.type(box(), "half a thought");
    return { show, user };
  }
  /** Hides the tab, and hands its diff `text` once hidden. */
  async function hideThen(show: Show, text: string) {
    await show({ active: false });
    expect(rows()).not.toBeVisible();
    await show({ active: false, text });
  }
  async function discard(user: ReturnType<typeof userEvent.setup>) {
    await user.click(button("Cancel"));
    await user.click(
      await screen.findByRole("button", { name: "Discard comment" }),
    );
  }

  it("restores a comment being written on its line, when that line reads the same", async () => {
    const { show, user } = await writing();
    await hideThen(show, NEXT);
    await expectHeld();
    await show({ text: NEXT });
    await expectDrawn("other 1");
    await expectComposers("Line 5");
    expect(box()).toHaveValue("half a thought");
    await user.type(box(), " more");
    await user.click(add());
    await expectComposers();
    await expectListed("half a thought more");
  });

  it("keeps the earlier rows under a comment being written until it closes, when its line reads differently", async () => {
    const { show, user } = await writing();
    await hideThen(show, MOVED);
    await expectHeld();
    await show({ text: MOVED });
    await expectHeld();
    expect(rows()).toHaveTextContent("keep 5");
    expect(rows()).not.toHaveTextContent("other");
    expect(composers()).toEqual([named("Line 5")]);
    expect(box()).toHaveValue("half a thought");
    await discard(user);
    await expectDrawn("other 5");
    expect(composers()).toEqual([]);
  });

  it("keeps a hold that was on when the tab hid", async () => {
    const { show, user } = await writing();
    await show({ text: MOVED });
    await expectHeld();
    for (const _round of [1, 2]) {
      await show({ active: false, text: MOVED });
      await expectHeld();
      expect(rows()).not.toHaveTextContent("other");
      await show({ text: MOVED });
      await expectHeld();
      expect(rows()).not.toHaveTextContent("other");
      expect(box()).toHaveValue("half a thought");
    }
    await discard(user);
    await expectDrawn("other 5");
    expect(composers()).toEqual([]);
  });

  it("waits for an add that still runs, then draws", async () => {
    const show = await mount();
    const { land } = await sendHeld();
    await hideThen(show, NEXT);
    await expectHeld();
    await show({ text: NEXT });
    await expectHeld();
    expect(rows()).not.toHaveTextContent("other 1");
    expect(box()).toHaveValue("half a thought");
    expect(box()).toHaveAttribute("readonly");
    await land();
    await expectDrawn("other 1");
    expect(composers()).toEqual([]);
    expect(stored()).toHaveLength(1);
  });

  it.each([
    ["before", true],
    ["after", false],
  ])(
    "an add that failed %s it came: the comment is back with its text, and adds again",
    async (_name, early) => {
      const show = await mount();
      const { user, fail } = await sendHeld();
      await show({ active: false });
      if (early) await fail();
      await show({ active: false, text: NEXT });
      await expectHeld();
      if (!early) await fail();
      expect(toastError).toHaveBeenCalledTimes(1);
      await show({ text: NEXT });
      await expectDrawn("other 1");
      await expectComposers("Line 5");
      expect(box()).toHaveValue("half a thought");
      expect(box()).not.toHaveAttribute("readonly");
      await user.click(add());
      await expectComposers();
      await expectListed("half a thought");
    },
  );

  it.each([
    ["before", true],
    ["after", false],
  ])(
    "an add that landed %s it came: the composer closes and the new text draws",
    async (_name, early) => {
      const show = await mount();
      const { land } = await sendHeld();
      await show({ active: false });
      if (early) await land();
      await show({ active: false, text: NEXT });
      await expectHeld();
      if (!early) await land();
      await show({ text: NEXT });
      await expectDrawn("other 1");
      await expectComposers();
      await expectListed("half a thought");
      expect(stored()).toHaveLength(1);
    },
  );

  it("draws once shown with no composer open", async () => {
    const show = await mount();
    await hideThen(show, MOVED);
    await show({ text: MOVED });
    await expectDrawn("other 5");
  });

  it.each([
    ["with another text", MOVED],
    ["with the same text", TEXT],
  ])(
    "another pull request's, %s: its rows carry no composer over",
    async (_name, text) => {
      const { show } = await writing();
      const line = gutter(5);
      await show({ active: false });
      await show({ active: false, text, scope: "pr-8", number: 8 });
      await show({ text, scope: "pr-8", number: 8 });
      await waitFor(() => expect(gutter(5)).not.toBe(line));
      await expectComposers();
      await press(5);
      expect(box()).toHaveValue("");
    },
  );
});

describe("a composer after its tab is hidden and shown again", () => {
  /** Mounts the diff, opens a composer on `line` if given, hides and shows. */
  async function reshown(line?: number) {
    const show = await mount();
    if (line !== undefined) await press(line);
    await show({ active: false });
    expect(rows()).not.toBeVisible();
    await show({ active: true });
    expect(rows()).toBeVisible();
    expect(composers()).toEqual(line ? [named(`Line ${line}`)] : []);
  }

  it("a + opens one, and its Cancel closes it", async () => {
    await reshown();
    await press(5);
    await expectComposers("Line 5");
    fireEvent.click(button("Cancel"));
    await expectComposers();
  });

  it("one already open closes on Cancel", async () => {
    await reshown(5);
    fireEvent.click(button("Cancel"));
    await expectComposers();
  });

  it("one already open closes on Escape", async () => {
    await reshown(5);
    fireEvent.keyDown(box(), { key: "Escape" });
    await expectComposers();
  });

  it("one already open closes once its comment is added", async () => {
    await reshown(5);
    const user = userEvent.setup();
    await user.type(box(), "a thought");
    await user.click(add());
    await expectComposers();
    await expectListed("a thought");
  });

  it("one already open moves to another line on its +", async () => {
    await reshown(5);
    await press(3);
    await expectComposers("Line 3");
  });

  it("a range dragged then opens as a range", async () => {
    await reshown();
    await drag(2, 4);
    expect(marked()).toEqual([2, 3, 4]);
    await press(3);
    await expectComposers("Lines 2–4");
  });
});

describe.each<Layout>(["unified", "split"])(
  "%s: focus in a composer a layout switch redrew, as its tab hides and shows",
  (layout) => {
    it.each([
      { what: "its field", from: () => box(), lands: () => box() },
      {
        what: "a labelled control",
        from: () => screen.getByRole("button", { name: /^Bold/ }),
        lands: () => screen.getByRole("button", { name: /^Bold/ }),
      },
      {
        what: "an unlabelled control",
        from: () => button("Cancel"),
        lands: () => screen.getByRole("group", { name: `Diff of ${PATH}` }),
      },
    ])("$what", async ({ from, lands }) => {
      const show = await mount({
        layout: layout === "split" ? "unified" : "split",
      });
      await press(5);
      fireEvent.change(box(), { target: { value: "typed words" } });
      const opened = box();
      // A box this restores takes no focus of its own on a show; a fresh one does.
      await show({ layout });
      await waitFor(() => expect(box()).not.toBe(opened));
      act(() => from().focus());
      box().setSelectionRange(5, 5);
      act(() => from().focus());
      expect(from()).toHaveFocus();
      await show({ layout, active: false });
      dropFocus();
      await show({ layout });
      await flush();
      expect(lands()).toHaveFocus();
      expect(box()).toHaveValue("typed words");
      expect(box().selectionStart).toBe(5);
    });

    const closings = [
      { before: "a hide and show", active: false },
      { before: "a layout switch", active: true },
    ].flatMap((start) => [
      { ...start, on: "its field", from: () => box() },
      { ...start, on: "Cancel", from: () => button("Cancel") },
      {
        ...start,
        on: "a labelled control",
        from: () => screen.getByRole("button", { name: /^Bold/ }),
      },
    ]);
    /** Cancels the box with focus on `from`, then hides and shows the tab:
     *  focus stays on the page's body. */
    async function expectNothingLeft(show: Show, from: () => HTMLElement) {
      act(() => from().focus());
      expect(from()).toHaveFocus();
      fireEvent.click(button("Cancel"));
      await flush();
      expect(composers()).toEqual([]);
      dropFocus();
      await show({ layout, active: false });
      await show({ layout });
      await flush();
      expect(document.body).toHaveFocus();
    }

    it.each(closings)(
      "closed on its own after $before with focus on $on, it leaves nothing for a later show to focus",
      async ({ active, from }) => {
        const other = layout === "split" ? "unified" : "split";
        const show = await mount({ layout: active ? other : layout });
        if (!active) await show({ layout, active });
        await show({ layout });
        await press(5);
        await expectNothingLeft(show, from);
      },
    );

    it.each(closings)(
      "open through $before, then closed with focus on $on, it leaves nothing for a later show to focus",
      async ({ active, from }) => {
        const other = layout === "split" ? "unified" : "split";
        const show = await mount({ layout: active ? other : layout });
        await press(5);
        const opened = box();
        if (!active) await show({ layout, active });
        await show({ layout });
        // The box that came back, not one the layout switch never took away.
        if (active) await waitFor(() => expect(box()).not.toBe(opened));
        await expectComposers("Line 5");
        await expectNothingLeft(show, from);
      },
    );
  },
);

it.each([
  { on: "Cancel", from: () => button("Cancel") },
  { on: "field", from: () => box() },
])(
  "a layout switch a running add held lands focus from the closed box's $on on the diff's group",
  async ({ from }) => {
    const show = await mount();
    await press(5);
    fireEvent.change(box(), { target: { value: "typed words" } });
    const { land } = await addHeld();
    act(() => from().focus());
    expect(from()).toHaveFocus();
    await show({ layout: "split" });
    await expectComposers("Line 5");
    expect(
      document.querySelector(".unified-diff-table-wrapper"),
    ).not.toBeNull();
    await land();
    await expectComposers();
    await waitFor(() =>
      expect(document.querySelector(".unified-diff-table-wrapper")).toBeNull(),
    );
    expect(
      screen.getByRole("group", { name: `Diff of ${PATH}` }),
    ).toHaveFocus();
  },
);

it.each<Layout>(["unified", "split"])(
  "%s: a drag under way as the tab hides ends there, and a new one works once shown",
  async (layout) => {
    const show = await mount({ layout });
    const dragging = () =>
      document.querySelector(`.${multiSelectClassNames.selecting}`);
    fireEvent.mouseDown(gutter(2));
    fireEvent.mouseOver(gutter(4));
    expect(dragging()).not.toBeNull();
    await show({ layout, active: false });
    await show({ layout });
    expect(dragging()).toBeNull();
    fireEvent.mouseUp(document);
    await flush();
    expect(marked()).toEqual([]);
    await press(3);
    await expectComposers("Line 3");
    await cancel();
    await drag(2, 4);
    expect(dragging()).toBeNull();
    expect(marked()).toEqual([2, 3, 4]);
    await press(3);
    await expectComposers("Lines 2–4");
  },
);

it("a composer that left with its rows holds no later text, and its rows are let go", async () => {
  const watched = watchedNodes();
  const show = await mount();
  await press(5);
  // Another pull request's text whose one long line draws a placeholder.
  const mega = textOf("x".repeat(DIFF_MEGA_LINE_CHARS + 1));
  await show({ text: mega, scope: "pr-8" });
  await waitFor(() => expect(rows()).toBeNull());
  expect(watched().filter((node) => !node.isConnected)).toEqual([]);
  await show({ text: NEXT, scope: "pr-8" });
  await waitFor(() => expect(rows()).toHaveTextContent("other 1"));
  expect(composers()).toEqual([]);
});

describe("a dragged range across tab switches", () => {
  /** Hides and shows the tab `times` times, the new lines drawn as selected
   *  being `lines` throughout. A hide makes the library redraw them from what
   *  it holds, so a highlight merely left on the rows goes with the next one. */
  async function expectMarked(show: Show, lines: number[], times = 3) {
    expect(marked()).toEqual(lines);
    for (let n = 0; n < times; n++) {
      await show({ active: false });
      expect(rows()).not.toBeVisible();
      expect(marked()).toEqual(lines);
      await show({ active: true });
      expect(rows()).toBeVisible();
      expect(marked()).toEqual(lines);
    }
  }

  it.each([1, 2, 3])(
    "stays highlighted through %i, and a + inside it comments on the whole range",
    async (times) => {
      const show = await mount();
      await drag(2, 4);
      await expectMarked(show, [2, 3, 4], times);
      await press(3);
      await expectComposers("Lines 2–4");
      const user = userEvent.setup();
      await user.type(box(), "all three");
      await user.click(add());
      await expectComposers();
      expect(stored()).toEqual([
        expect.objectContaining({ startLine: 2, line: 4, side: "new" }),
      ]);
    },
  );

  it("stays highlighted under its open composer, until that closes", async () => {
    const show = await mount();
    const user = userEvent.setup();
    await drag(2, 4);
    await press(3);
    await user.type(box(), "all three");
    await expectMarked(show, [2, 3, 4]);
    expect(composers()).toEqual([named("Lines 2–4")]);
    expect(box()).toHaveValue("all three");
    await user.clear(box());
    await user.click(button("Cancel"));
    await expectComposers();
    await waitFor(() => expect(marked()).toEqual([]));
    await expectMarked(show, [], 2);
    await press(3);
    await expectComposers("Line 3");
  });

  it("made beside an open composer, moves no comment being written to it", async () => {
    const show = await mount();
    await press(5);
    await userEvent.setup().type(box(), "half a thought");
    await drag(2, 4);
    await show({ active: false });
    await show({ active: true });
    await show({ round: 1 });
    expect(composers()).toEqual([named("Line 5")]);
    await show({ text: NEXT });
    await expectDrawn("other 1");
    expect(composers()).toEqual([named("Line 5")]);
    expect(box()).toHaveValue("half a thought");
  });

  it("goes with a composer whose add landed while hidden", async () => {
    const show = await mount();
    await drag(4, 6);
    const { land } = await sendHeld();
    expect(composers()).toEqual([named("Lines 4–6")]);
    await show({ active: false });
    await land();
    await show({ active: true });
    await expectComposers();
    await waitFor(() => expect(marked()).toEqual([]));
    await expectMarked(show, [], 2);
  });

  it("a + on a line never dragged highlights nothing", async () => {
    const show = await mount();
    await press(3);
    expect(composers()).toEqual([named("Line 3")]);
    await expectMarked(show, [], 2);
    expect(composers()).toEqual([named("Line 3")]);
    await userEvent.setup().click(button("Cancel"));
    await expectComposers();
    await expectMarked(show, [], 2);
  });

  it("is dropped by a + outside it", async () => {
    const show = await mount();
    await drag(2, 4);
    await expectMarked(show, [2, 3, 4], 1);
    await press(5);
    await expectComposers("Line 5");
    // A render of the host's own redraws the open composer.
    await show({ round: 1 });
    expect(composers()).toEqual([named("Line 5")]);
    await expectMarked(show, [], 2);
    expect(composers()).toEqual([named("Line 5")]);
    await press(3);
    await expectComposers("Line 3");
  });

  it("is dropped by a + outside it while its composer is open", async () => {
    const show = await mount();
    await drag(2, 4);
    await press(3);
    await expectComposers("Lines 2–4");
    await press(6);
    await show({ round: 1 });
    expect(composers()).toEqual([named("Line 6")]);
    expect(marked()).toEqual([]);
  });

  it.each([
    ["while shown", true],
    ["while hidden", false],
  ])("is dropped when the rows are replaced %s", async (_name, active) => {
    const show = await mount();
    await drag(2, 4);
    await show({ active: false });
    await show({ active, text: NEXT });
    await show({ active: true, text: NEXT });
    await expectDrawn("other 1");
    expect(marked()).toEqual([]);
    await press(3);
    await expectComposers("Line 3");
  });
});

describe("an open comment's lines", () => {
  const drawnLayout = () =>
    document.querySelector(".unified-diff-table") ? "unified" : "split";
  /** Each number cell drawn as selected: a unified row's pair, or a split
   *  side's own number. */
  const lit = () =>
    [...document.querySelectorAll(`.${multiSelectClassNames.selected}`)]
      .map((td) => {
        const of = (name: string) =>
          td.querySelector(`span[data-line-${name}]`)?.textContent ?? "-";
        if (td.matches(".diff-line-num"))
          return `${of("old-num")}/${of("new-num")}`;
        const side = td.className.match(/diff-line-(old|new)-num/)?.[1];
        return side ? `${side} ${of("num")}` : null;
      })
      .filter((cell) => cell !== null)
      .sort();
  /** The gutter cells of the row the composer is drawn under. */
  const under = () => {
    const slot = document
      .querySelector("[data-diff-line-widget]")
      ?.closest("tr[data-state=widget]");
    const index = slot?.getAttribute("data-line")?.replace("-widget", "");
    return document.querySelector(`tr[data-line="${index}"]`);
  };
  /** The side of the split cell the composer is drawn in; null in unified,
   *  whose one cell is both sides'. */
  const cellSide = () =>
    document
      .querySelector("[data-diff-line-widget]")
      ?.closest("td")
      ?.className.match(/diff-line-widget-(old|new)-content/)?.[1] ?? null;
  const expectUnder = (line: number, side: Side = "new") =>
    expect(under()).toBe(gutter(line, side).closest("tr"));

  /** What lands between a composer's opening and its close, one tab switch
   *  to three, in one order and back. */
  async function disturb(
    show: Show,
    layout: Layout,
    side: Side,
    check: () => void,
  ) {
    let round = 0;
    const across = () => drag(1, 4, side);
    const beside = () => drag(5, 6, side);
    const redraw = () => show({ layout, round: ++round });
    const again = async () => {
      await show({ layout, round, active: false });
      await show({ layout, round });
    };
    const measured = layout === "unified" ? [widen] : [];
    const steps = [
      across,
      ...measured,
      redraw,
      again,
      beside,
      redraw,
      ...measured,
      again,
      again,
    ];
    for (const step of [...steps, ...steps.reverse()]) {
      await step();
      check();
    }
  }

  interface Case {
    layout: Layout;
    side: Side;
    dragged: [number, number] | null;
    /** The line and side of the "+"; the dragged side's unless named. */
    plus: [number, Side?];
  }
  const CASES: Case[] = [
    { layout: "unified", side: "new", dragged: null, plus: [3] },
    { layout: "unified", side: "new", dragged: [2, 4], plus: [3] },
    { layout: "unified", side: "old", dragged: null, plus: [2] },
    // A line both sides share takes its "+" on the new one.
    { layout: "unified", side: "old", dragged: [2, 4], plus: [3, "new"] },
    { layout: "split", side: "new", dragged: null, plus: [3] },
    { layout: "split", side: "new", dragged: [2, 4], plus: [3] },
    { layout: "split", side: "old", dragged: null, plus: [3] },
    { layout: "split", side: "old", dragged: [2, 4], plus: [3] },
  ];
  it.each(
    CASES.map((of) => ({
      ...of,
      through:
        of.layout === "unified"
          ? "drags, redraws, width changes and tab switches"
          : "drags, redraws and tab switches",
    })),
  )(
    "$layout, $side side, dragged $dragged: stay through $through, and are what it submits",
    async ({ layout, side, dragged, plus: [at, on = side] }) => {
      const show = await mount({ layout });
      if (dragged) await drag(...dragged, side);
      await press(at, on);
      const lines = dragged ? "Lines 2–4" : `Line ${at}`;
      fireEvent.change(box(), { target: { value: "mine" } });
      const field = box();
      await disturb(show, layout, on, () => {
        expect(composers()).toEqual([named(lines)]);
        expect(box()).toBe(field);
        expect(box()).toHaveValue("mine");
        expectUnder(at, on);
      });
      fireEvent.click(add());
      await expectListed("mine");
      const [draft] = stored();
      expect([draft.side, draft.startLine, draft.line]).toEqual(
        dragged ? [side, 2, 4] : [side, undefined, at],
      );
    },
  );

  it.each([2, 3, 4])(
    "an add running in a range composer opened on line %i runs through three tab switches, and saves once",
    async (line) => {
      const show = await mount();
      await drag(2, 4);
      await press(line);
      const { land } = await sendHeld(null);
      const field = box();
      for (const _round of [1, 2, 3]) {
        await show({ active: false });
        await show({ active: true });
        await widen();
        expect(composers()).toEqual([named("Lines 2–4")]);
        expect(box()).toBe(field);
        expect(box()).toHaveAttribute("readonly");
        expectUnder(line);
        fireEvent.click(add());
        await flush();
      }
      await land();
      await expectComposers();
      await expectListed("half a thought");
      expect(stored()).toHaveLength(1);
      expect(marked()).toEqual([]);
    },
  );

  it("a + inside a range restored by a tab switch keeps it highlighted", async () => {
    const show = await mount();
    await drag(2, 4);
    await show({ active: false });
    await show({ active: true });
    await press(3);
    expect(composers()).toEqual([named("Lines 2–4")]);
    expect(marked()).toEqual([2, 3, 4]);
  });

  it("a composer the library closed by itself takes its range along, and a + on its line opens on that line alone", async () => {
    const show = await mount({ kept: false });
    await drag(2, 4);
    await press(3);
    expect(composers()).toEqual([named("Lines 2–4")]);
    await show({ kept: false, active: false });
    await show({ kept: false });
    await expectComposers();
    expect(marked()).toEqual([]);
    await press(3);
    expect(composers()).toEqual([named("Line 3")]);
    expect(marked()).toEqual([]);
  });

  it("unified: a + on an old line between dragged new ones takes that line alone", async () => {
    await mount();
    await drag(1, 4);
    expect(lit()).toEqual(["-/2", "1/1", "3/3", "4/4"]);
    await press(2, "old");
    expect(composers()).toEqual([named("Line 2")]);
    expect(lit()).toEqual([]);
    fireEvent.change(box(), { target: { value: "gone" } });
    fireEvent.click(add());
    await expectListed("gone");
    expect(stored()[0]).toMatchObject({ side: "old", line: 2 });
  });

  it("unified: a + on a shared line takes a range dragged on the old side", async () => {
    await mount();
    await drag(2, 4, "old");
    await press(3);
    expect(composers()).toEqual([named("Lines 2–4")]);
    expect(lit()).toEqual(["2/-", "3/3", "4/4"]);
    expectUnder(3);
  });

  it("split: a + on one side never takes a range dragged on the other", async () => {
    await mount({ layout: "split" });
    await drag(3, 5);
    await press(4, "old");
    expect(composers()).toEqual([named("Line 4")]);
    expect(lit()).toEqual([]);
  });

  it("a + on the open composer's line leaves it and a newer drag, which outlasts it", async () => {
    await mount();
    await drag(2, 3);
    await press(3);
    fireEvent.change(box(), { target: { value: "mine" } });
    const field = box();
    await drag(3, 5);
    await press(3);
    expect(composers()).toEqual([named("Lines 2–3")]);
    expect(box()).toBe(field);
    expect(marked()).toEqual([3, 4, 5]);
    await cancel();
    expect(composers()).toEqual([]);
    expect(marked()).toEqual([3, 4, 5]);
    await press(4);
    expect(composers()).toEqual([named("Lines 3–5")]);
  });

  it("a + on a unified row leaves the comment split opened on its old line", async () => {
    const show = await mount({ layout: "split" });
    await press(3, "old");
    fireEvent.change(box(), { target: { value: "mine" } });
    await show({ layout: "unified" });
    await waitFor(() => expect(drawnLayout()).toBe("unified"));
    await press(3);
    await show({ layout: "unified", round: 1 });
    expect(composers()).toEqual([named("Line 3")]);
    expect(box()).toHaveValue("mine");
    fireEvent.click(add());
    await expectListed("mine");
    expect(stored()[0]).toMatchObject({ side: "old", line: 3 });
  });

  it("a drag under way as the composer closes completes", async () => {
    await mount();
    const { land } = await sendHeld();
    fireEvent.mouseDown(gutter(2));
    await land();
    await expectComposers();
    fireEvent.mouseOver(gutter(4));
    fireEvent.mouseUp(document);
    await flush();
    expect(marked()).toEqual([2, 3, 4]);
    await press(3);
    expect(composers()).toEqual([named("Lines 2–4")]);
  });

  it("a kept composer comes back with its range highlighted after a rebuild of the rows", async () => {
    const show = await mount();
    await drag(3, 5);
    await press(4);
    fireEvent.change(box(), { target: { value: "mine" } });
    await show({ text: NEXT });
    await expectDrawn("other 1");
    await expectComposers("Lines 3–5");
    expect(box()).toHaveValue("mine");
    expectUnder(4);
    await waitFor(() => expect(marked()).toEqual([3, 4, 5]));
  });

  it.each([
    ["another pull request's rows of the same text", { scope: "pr-8" }],
    ["a new text", { text: NEXT }],
  ])("a drag's highlight and range go with %s", async (_name, next) => {
    const show = await mount();
    await drag(2, 4);
    await show(next);
    if ("text" in next) await expectDrawn("other 1");
    await waitFor(() => expect(marked()).toEqual([]));
    await press(3);
    expect(composers()).toEqual([named("Line 3")]);
  });

  // --- A "+" while a comment is being written ------------------------------

  const type = (text: string) =>
    fireEvent.change(box(), { target: { value: text } });

  interface InRange {
    layout: Layout;
    side: Side;
    on: [number, Side];
    others: [number, Side][];
  }
  const IN_RANGE: InRange[] = [
    {
      layout: "unified",
      side: "new",
      on: [3, "new"],
      others: [
        [4, "new"],
        [2, "new"],
      ],
    },
    {
      layout: "split",
      side: "new",
      on: [3, "new"],
      others: [
        [4, "new"],
        [2, "new"],
      ],
    },
    {
      layout: "split",
      side: "old",
      on: [3, "old"],
      others: [
        [4, "old"],
        [2, "old"],
      ],
    },
    // A unified "+" names old lines 3 and 4 by their new numbers, 4 and 5; old
    // line 2 is a deleted one, with no other name.
    {
      layout: "unified",
      side: "old",
      on: [4, "new"],
      others: [
        [5, "new"],
        [2, "old"],
      ],
    },
    {
      layout: "unified",
      side: "old",
      on: [2, "old"],
      others: [
        [5, "new"],
        [4, "new"],
      ],
    },
  ];
  it.each(IN_RANGE)(
    "$layout, $side side, opened on $on: a + on another line of its range keeps the text and asks nothing",
    async ({ layout, side, on, others }) => {
      await mount({ layout, text: side === "old" ? SHIFTED : TEXT });
      await drag(2, 4, side);
      await press(...on);
      type("mine");
      const field = box();
      const drawn = lit();
      expect(drawn).not.toEqual([]);
      const pressOthers = async () => {
        for (const other of others) {
          await press(...other);
          expect(written()).toBe("mine");
          expect(prompts()).toEqual([]);
          expect(composers()).toEqual([named("Lines 2–4")]);
          expect(box()).toBe(field);
          expectUnder(...on);
          expect(lit()).toEqual(drawn);
        }
      };
      await pressOthers();
      // So does one once the same lines are dragged again.
      await drag(2, 4, side);
      await pressOthers();
    },
  );

  describe.each<Layout>(["unified", "split"])(
    "%s: a + on a line of another comment",
    (layout) => {
      /** Presses "+" as a mouse does: the browser then focuses the button. */
      async function click(line: number) {
        fireEvent.mouseOver(gutter(line));
        await userEvent.setup({ pointerEventsCheck: 0 }).pointer({
          keys: "[MouseLeft]",
          target: gutter(line).querySelector(".diff-add-widget") as HTMLElement,
        });
        await flush();
      }

      it("asks, and the box, its text and a newer drag stay until the answer", async () => {
        await mount({ layout });
        await press(3);
        type("mine");
        const field = box();
        await drag(5, 6);
        const expectKept = () => {
          expect(written()).toBe("mine");
          expect(composers()).toEqual([named("Line 3")]);
          expect(field).toBeInTheDocument();
          expectUnder(3);
          expect(marked()).toEqual([5, 6]);
        };
        // The prompt takes focus a frame after it opens, and hands back only
        // what it took.
        const promptFocused = () =>
          waitFor(() =>
            expect(prompts()[0]?.contains(document.activeElement)).toBe(true),
          );
        // Focus the press finds elsewhere still ends in the text field.
        button("Cancel").focus();
        await click(1);
        expectKept();
        expect(prompts()).toHaveLength(1);
        expect(prompts()[0]).toHaveTextContent("Discard this comment?");
        expect(prompts()[0]).toHaveTextContent(
          "What you've written will be lost.",
        );
        await promptFocused();
        await answer("Keep editing");
        await waitFor(() => expect(field).toHaveFocus());
        expectKept();
        await click(1);
        await promptFocused();
        await answer("Discard comment");
        expect(composers()).toEqual([named("Line 1")]);
        expect(box()).toHaveValue("");
        expect(box()).toHaveFocus();
        expectUnder(1);
        expect(marked()).toEqual([]);
        // The next press finds an empty box.
        await click(6);
        expect(prompts()).toEqual([]);
        expect(composers()).toEqual([named("Line 6")]);
      });

      it("pressed again as the prompt closes: asks again after Keep editing, and takes the later line after Discard comment", async () => {
        await mount({ layout });
        await press(3);
        type("mine");
        await press(1);
        fireEvent.click(button("Keep editing"));
        await flush();
        await press(5);
        await waitFor(() => expect(prompts()).toHaveLength(1));
        expect(composers()).toEqual([named("Line 3")]);
        expect(written()).toBe("mine");
        const exit = holdExitAnimations();
        fireEvent.click(button("Discard comment"));
        await flush();
        await press(6);
        expect(composers()).toEqual([named("Line 3")]);
        await act(async () => exit.release());
        await expectComposers("Line 6");
        await waitFor(() => expect(prompts()).toEqual([]));
        expect(box()).toHaveValue("");
        expectUnder(6);
      });

      it("inside a newer drag, a confirmed discard opens on that range", async () => {
        await mount({ layout });
        await press(1);
        type("mine");
        await drag(3, 5);
        await press(4);
        expect(marked()).toEqual([3, 4, 5]);
        expect(composers()).toEqual([named("Line 1")]);
        await answer("Discard comment");
        expect(composers()).toEqual([named("Lines 3–5")]);
        expect(box()).toHaveValue("");
        expectUnder(4);
        expect(marked()).toEqual([3, 4, 5]);
        type("theirs");
        fireEvent.click(add());
        await expectListed("theirs");
        expect(stored()).toEqual([
          expect.objectContaining({ startLine: 3, line: 5, side: "new" }),
        ]);
      });

      it.each(["", " \n  "])(
        "moves a box holding %j at once, asking nothing",
        async (text) => {
          await mount({ layout });
          await press(3);
          type(text);
          await press(5);
          expect(prompts()).toEqual([]);
          expect(composers()).toEqual([named("Line 5")]);
          expect(box()).toHaveValue("");
        },
      );

      it("says an add still running goes on, and closes with the box once it lands", async () => {
        await mount({ layout });
        const { land } = await sendHeld();
        await press(3);
        expect(prompts()).toHaveLength(1);
        expect(prompts()[0]).toHaveTextContent(ADDING_DISCARD_BODY);
        expect(composers()).toEqual([named("Line 5")]);
        await land();
        await waitFor(() => expect(prompts()).toEqual([]));
        await flush();
        expect(composers()).toEqual([]);
        expect(marked()).toEqual([]);
        expect(stored()).toHaveLength(1);
      });

      const other = layout === "split" ? "unified" : "split";
      const REPLACED = [
        { by: "a new build of the rows", next: { layout, text: NEXT } },
        { by: "a layout switch", next: { layout: other } },
      ] as const;
      const expectReplaced = (next: Shown) =>
        next.text === undefined
          ? waitFor(() => expect(drawnLayout()).toBe(next.layout))
          : expectDrawn("other 1");
      /** The two prompts over a comment on line 5. */
      const ASKS = [
        { asks: 'the "+" question', ask: () => press(3) },
        {
          asks: "the box's own Escape prompt",
          ask: async () => {
            fireEvent.keyDown(box(), { key: "Escape" });
            await flush();
          },
        },
      ] as const;
      const boxNow = () =>
        document.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label^="Comment on "]',
        );
      const promptFocused = () =>
        waitFor(() =>
          expect(prompts()[0]?.contains(document.activeElement)).toBe(true),
        );
      /** Writes on line 5 with the caret at the start, then asks. */
      async function askOver(ask: () => Promise<void>) {
        const show = await mount({ layout });
        await press(5);
        type("mine");
        const field = box();
        field.focus();
        field.setSelectionRange(0, 0);
        await ask();
        await promptFocused();
        return { show, field };
      }
      /** A new box in place of `field` holds focus, its caret after the text. */
      function expectRefocused(field: HTMLElement) {
        const now = boxNow();
        expect(now).not.toBeNull();
        expect(now).not.toBe(field);
        expect(now).toHaveFocus();
        expect(now).toHaveValue("mine");
        expect([now?.selectionStart, now?.selectionEnd]).toEqual([4, 4]);
      }

      it.each(
        ASKS.flatMap((of) =>
          REPLACED.flatMap(({ by, next }) =>
            [false, true].map((held) => ({ ...of, by, next, held })),
          ),
        ),
      )(
        "$by under $asks puts focus in the new box, its exit held: $held",
        async ({ ask, next, held }) => {
          const { show, field } = await askOver(ask);
          const exit = held ? holdExitAnimations() : null;
          await show(next);
          await expectReplaced(next);
          expectRefocused(field);
          if (exit !== null) {
            expect(prompts()).toHaveLength(1);
            await act(async () => exit.release());
          }
          await waitFor(() => expect(prompts()).toEqual([]));
          await flush();
          expectRefocused(field);
        },
      );

      it.each(REPLACED)(
        "$by while a confirmed prompt still closes puts focus in the new box",
        async ({ next }) => {
          const { show, field } = await askOver(() => press(3));
          const exit = holdExitAnimations();
          fireEvent.click(button("Discard comment"));
          await flush();
          await show(next);
          await expectReplaced(next);
          expectRefocused(field);
          await act(async () => exit.release());
          await waitFor(() => expect(prompts()).toEqual([]));
          await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
          expectRefocused(field);
        },
      );

      it("rows replaced under a prompt asked while another still closed over focus: the new box has focus", async () => {
        const { show, field } = await askOver(() => press(3));
        const exit = holdExitAnimations();
        fireEvent.click(button("Keep editing"));
        await flush();
        expect(prompts()[0].contains(document.activeElement)).toBe(true);
        fireEvent.click(screen.getByText("Cancel"));
        await flush();
        expect(useConfirm.getState().request).not.toBeNull();
        await show({ layout, text: NEXT });
        await expectDrawn("other 1");
        expectRefocused(field);
        await act(async () => exit.release());
        await waitFor(() => expect(prompts()).toEqual([]));
        expectRefocused(field);
      });

      it("rows replaced twice while one prompt closes: the last box has focus", async () => {
        const { show, field } = await askOver(() => press(3));
        const exit = holdExitAnimations();
        await show({ layout, text: NEXT });
        await expectDrawn("other 1");
        const second = boxNow() as HTMLElement;
        await show({ layout: other, text: NEXT });
        await waitFor(() => expect(drawnLayout()).toBe(other));
        expect(boxNow()).not.toBe(field);
        expectRefocused(second);
        await act(async () => exit.release());
        await waitFor(() => expect(prompts()).toEqual([]));
        expectRefocused(second);
      });

      it.each(ASKS)(
        "another pull request's rows under $asks put focus on the diff's group",
        async ({ ask }) => {
          const { show } = await askOver(ask);
          await show({ layout, scope: "pr-8", number: 8 });
          const group = document.querySelector(
            `[role="group"][aria-label="Diff of ${PATH}"]`,
          );
          expect(group).toHaveFocus();
          await waitFor(() => expect(prompts()).toEqual([]));
          await flush();
          expect(composers()).toEqual([]);
          expect(group).toHaveFocus();
        },
      );

      it("rows replaced under a prompt its Cancel asked put focus on the diff's group", async () => {
        const { show } = await askOver(async () => {
          button("Cancel").focus();
          fireEvent.click(button("Cancel"));
          await flush();
        });
        await show({ layout, text: NEXT });
        await expectDrawn("other 1");
        await waitFor(() => expect(prompts()).toEqual([]));
        await flush();
        expect(boxNow()).toHaveValue("mine");
        expect(
          screen.getByRole("group", { name: `Diff of ${PATH}` }),
        ).toHaveFocus();
      });

      const promptPopup = () =>
        document.querySelector(`[${CONFIRM_POPUP_ATTR}]`);
      /** An input outside the diff, in an element of `role` when given. */
      function outsideInput(role: string | null = null) {
        const elsewhere = document.createElement("div");
        if (role !== null) elsewhere.setAttribute("role", role);
        document.body.append(elsewhere);
        onTestFinished(() => elsewhere.remove());
        return elsewhere.appendChild(document.createElement("input"));
      }
      it.each([
        { where: "the page", role: null },
        { where: "another dialog", role: "dialog" },
      ])(
        "focus moved to $where while the prompt closes stays there as the rows are replaced",
        async ({ role }) => {
          const { show } = await askOver(() => press(3));
          const field = outsideInput(role);
          const exit = holdExitAnimations();
          fireEvent.click(button("Keep editing"));
          await flush();
          field.focus();
          await show({ layout, text: NEXT });
          await expectDrawn("other 1");
          expect(boxNow()).toHaveValue("mine");
          expect(field).toHaveFocus();
          await act(async () => exit.release());
          await waitFor(() => expect(promptPopup()).toBeNull());
          await flush();
          expect(field).toHaveFocus();
        },
      );

      it("focus in another dialog opened over the unanswered prompt stays there as the rows are replaced", async () => {
        const { show } = await askOver(() => press(3));
        const field = outsideInput("dialog");
        field.focus();
        expect(field).toHaveFocus();
        await show({ layout, text: NEXT });
        await expectDrawn("other 1");
        expect(boxNow()).toHaveValue("mine");
        expect(field).toHaveFocus();
        await waitFor(() => expect(promptPopup()).toBeNull());
        await flush();
        expect(field).toHaveFocus();
      });

      it.each(
        [
          {
            closes: 'an add landing under the "+" question',
            openAndClose: async () => {
              const { land } = await sendHeld();
              await press(3);
              await promptFocused();
              await land();
            },
          },
          {
            closes: "an add landing with focus in its field",
            openAndClose: async () => {
              const { land } = await sendHeld();
              box().focus();
              await land();
            },
          },
          {
            closes: "Escape while empty",
            openAndClose: async () => {
              await press(5);
              box().focus();
              fireEvent.keyDown(box(), { key: "Escape" });
              await flush();
            },
          },
        ].flatMap((of) => REPLACED.map((by) => ({ ...of, ...by }))),
      )(
        "after a box closed by $closes, $by leaves focus outside the next box on its line",
        async ({ openAndClose, next }) => {
          const show = await mount({ layout });
          await openAndClose();
          await expectComposers();
          await waitFor(() => expect(prompts()).toEqual([]));
          await flush();
          await press(5);
          type("mine");
          const field = box();
          const outside = outsideInput();
          outside.focus();
          await show(next);
          await expectReplaced(next);
          expect(boxNow()).not.toBe(field);
          expect(boxNow()).toHaveValue("mine");
          expect(outside).toHaveFocus();
        },
      );

      const askElsewhere = () => {
        // The store outlives the test, and so would a prompt left up in it.
        onTestFinished(() =>
          act(async () => useConfirm.getState().answer(false)),
        );
        return act(async () => {
          void useConfirm
            .getState()
            .ask({ title: "Other", body: "Body.", confirmLabel: "Go" });
        });
      };
      it.each([
        { over: "the box", ask: askElsewhere },
        {
          over: "the box's own prompt",
          ask: async () => {
            await ASKS[1].ask();
            await promptFocused();
            await askElsewhere();
          },
        },
      ])(
        "rows replaced under another caller's prompt over $over leave focus in it",
        async ({ ask }) => {
          const { show, field } = await askOver(ask);
          expect(prompts()[0]).toHaveTextContent("Other");
          await show({ layout, text: NEXT });
          await expectDrawn("other 1");
          expect(boxNow()).not.toBe(field);
          expect(boxNow()).toHaveValue("mine");
          expect(prompts()).toHaveLength(1);
          expect(prompts()[0].contains(document.activeElement)).toBe(true);
          await act(async () => useConfirm.getState().answer(false));
          await waitFor(() => expect(prompts()).toEqual([]));
        },
      );

      /** The question went, the box did not, and the next "+" asks afresh. */
      async function expectWithdrawn() {
        await waitFor(() => expect(prompts()).toEqual([]));
        await flush();
        expect(composers()).toEqual([named("Line 5")]);
        expect(box()).toHaveValue("mine");
        expectUnder(5);
        await press(6);
        expect(prompts()).toHaveLength(1);
        expect(written()).toBe("mine");
        await answer("Discard comment");
        expect(composers()).toEqual([named("Line 6")]);
        expect(box()).toHaveValue("");
        expectUnder(6);
      }

      it.each(REPLACED)(
        "$by withdraws the prompt, and keeps the box",
        async ({ next }) => {
          const show = await mount({ layout });
          await press(5);
          type("mine");
          await press(3);
          expect(prompts()).toHaveLength(1);
          await show(next);
          await expectReplaced(next);
          await expectWithdrawn();
        },
      );

      it.each(REPLACED)(
        "$by while a confirmed prompt still closes voids the answer, also for a + pressed since",
        async ({ next }) => {
          const show = await mount({ layout });
          await press(5);
          type("mine");
          await press(3);
          const exit = holdExitAnimations();
          fireEvent.click(button("Discard comment"));
          await flush();
          await show(next);
          await expectReplaced(next);
          await press(1);
          expect(composers()).toEqual([named("Line 5")]);
          expect(written()).toBe("mine");
          await act(async () => exit.release());
          await answer("Keep editing");
          await expectWithdrawn();
        },
      );

      it("another pull request's rows of the same text withdraw the prompt", async () => {
        const show = await mount({ layout });
        await press(5);
        type("mine");
        await press(3);
        expect(prompts()).toHaveLength(1);
        await show({ layout, scope: "pr-8", number: 8 });
        await waitFor(() => expect(prompts()).toEqual([]));
        await flush();
        expect(composers()).toEqual([]);
      });

      it("a tab hidden under the prompt withdraws it, and keeps the box", async () => {
        const show = await mount({ layout });
        await press(5);
        type("mine");
        await press(3);
        await show({ layout, active: false });
        await waitFor(() => expect(prompts()).toEqual([]));
        await show({ layout });
        expect(composers()).toEqual([named("Line 5")]);
        expect(box()).toHaveValue("mine");
      });

      it("shows one prompt when the composer's own is up", async () => {
        await mount({ layout });
        await press(5);
        type("mine");
        fireEvent.keyDown(box(), { key: "Escape" });
        await flush();
        expect(prompts()).toHaveLength(1);
        const own = useConfirm.getState().request;
        expect(own).not.toBeNull();
        await press(3);
        expect(prompts()).toHaveLength(1);
        // The answer below is to the "+", not to the composer's own question.
        expect(useConfirm.getState().request).not.toBeNull();
        expect(useConfirm.getState().request).not.toBe(own);
        expect(composers()).toEqual([named("Line 5")]);
        expect(written()).toBe("mine");
        await answer("Discard comment");
        expect(composers()).toEqual([named("Line 3")]);
        expect(box()).toHaveValue("");
      });
    },
  );

  it("a + on a shared row's other side, then unified under the prompt: the old side's comment stays whole", async () => {
    const show = await mount({ layout: "split" });
    await drag(2, 4, "old");
    await press(3, "old");
    type("mine");
    await press(3, "new");
    expect(prompts()).toHaveLength(1);
    await show({ layout: "unified" });
    await waitFor(() => expect(drawnLayout()).toBe("unified"));
    await waitFor(() => expect(prompts()).toEqual([]));
    await flush();
    expect(composers()).toEqual([named("Lines 2–4")]);
    expect(box()).toHaveValue("mine");
    expectUnder(3);
    expect(lit()).toEqual(["2/-", "3/3", "4/4"]);
    fireEvent.click(add());
    await expectListed("mine");
    expect(stored()).toEqual([
      expect.objectContaining({ startLine: 2, line: 4, side: "old" }),
    ]);
  });

  it.each<Layout>(["unified", "split"])(
    "%s: a drag still held as another pull request's rows of the same text come selects nothing there",
    async (layout) => {
      const show = await mount({ layout });
      const line = gutter(3);
      fireEvent.mouseDown(gutter(2));
      fireEvent.mouseOver(gutter(4));
      await show({ layout, scope: "pr-8", number: 8 });
      // The same view: only the record moved.
      expect(gutter(3)).toBe(line);
      fireEvent.mouseUp(document);
      await flush();
      expect(marked()).toEqual([]);
      await press(3);
      expect(composers()).toEqual([named("Line 3")]);
    },
  );

  // --- Scripted sequences against a model ---------------------------------

  interface Range {
    side: Side;
    from: number;
    to: number;
  }
  /** What the diff should show: the open comment, and the last drag no "+"
   *  has taken or dropped since. */
  interface Model {
    layout: Layout;
    open: { side: Side; line: number; range: Range; text: string } | null;
    selected: Range | null;
  }
  const numberOn = (row: number, side: Side) =>
    ROWS[row][side === "old" ? 0 : 1];
  const holds = (r: Range, n: number | null) =>
    n !== null && n >= r.from && n <= r.to;
  const highlighted = ({ open, selected }: Model) =>
    selected ??
    (open !== null && open.range.from !== open.range.to ? open.range : null);
  /** The gutter cells that draw `highlighted`: a line both sides share is
   *  drawn on both. */
  function litOf(model: Model) {
    const range = highlighted(model);
    if (range === null) return [];
    const rowsIn = ROWS.filter((_, row) =>
      holds(range, numberOn(row, range.side)),
    );
    return (
      model.layout === "unified"
        ? rowsIn.map(([o, n]) => `${o ?? "-"}/${n ?? "-"}`)
        : rowsIn.flatMap(([o, n]) =>
            o !== null && n !== null
              ? [`old ${o}`, `new ${n}`]
              : [`${range.side} ${o ?? n}`],
          )
    ).sort();
  }
  const labelOf = ({ from, to }: Range) =>
    named(from === to ? `Line ${to}` : `Lines ${from}–${to}`);

  /** A repeatable stream of numbers in [0, 1), from a seed (mulberry32). */
  function seeded(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const STEPS = 14;
  it.each(
    Array.from({ length: 24 }, (_, seed) => ({
      seed,
      start: (seed % 2 === 0 ? "unified" : "split") as Layout,
    })),
  )("hold through sequence $seed, started $start", async ({ seed, start }) => {
    const random = seeded(seed + 1);
    const pick = <T,>(of: readonly T[]) => of[Math.floor(random() * of.length)];
    const show = await mount({ layout: start, text: SHIFTED });
    const model: Model = { layout: start, open: null, selected: null };
    const done: string[] = [];
    let round = 0;
    let notes = 0;
    let field: HTMLTextAreaElement | null = null;

    /** A row and the side its "+" and its drags speak for. */
    const cell = (row: number, side: Side) => {
      const own =
        numberOn(row, side) === null ? (side === "old" ? "new" : "old") : side;
      return model.layout === "unified" && ROWS[row][1] !== null ? "new" : own;
    };
    const at = (row: number, side: Side) => {
      const own = cell(row, side);
      return { side: own, line: numberOn(row, own) as number };
    };
    /** `line`'s number on `to`, where a row speaks for both sides. */
    const across = (from: { side: Side; line: number }, to: Side) => {
      if (from.side === to) return from.line;
      if (model.layout === "split") return null;
      const row = ROWS.findIndex(
        (_, i) => numberOn(i, from.side) === from.line,
      );
      return numberOn(row, to);
    };

    async function dragRows(a: number, b: number, side: Side) {
      const from = at(a, side);
      const over = numberOn(b, from.side);
      done.push(
        `drag ${from.side} ${from.line} to ${over ?? "a row without one"}`,
      );
      fireEvent.mouseDown(gutter(from.line, from.side));
      if (over !== null) fireEvent.mouseOver(gutter(over, from.side));
      fireEvent.mouseUp(document);
      await flush();
      const to = over ?? from.line;
      model.selected = {
        side: from.side,
        from: Math.min(from.line, to),
        to: Math.max(from.line, to),
      };
    }
    async function plus(target: { side: Side; line: number }) {
      done.push(`+ on ${target.side} ${target.line}`);
      const { open } = model;
      const lines = highlighted(model);
      const range =
        lines !== null && holds(lines, across(target, lines.side))
          ? lines
          : { side: target.side, from: target.line, to: target.line };
      await press(target.line, target.side);
      const same =
        open !== null &&
        (across(target, open.side) === open.line ||
          labelOf(range) + range.side ===
            labelOf(open.range) + open.range.side);
      const asks = open !== null && !same && open.text.trim() !== "";
      const at = `seed ${seed}, ${start}: ${done.join(", ")}`;
      expect(prompts(), at).toHaveLength(asks ? 1 : 0);
      if (same) return;
      if (asks) {
        expect(written(), at).toBe(open.text);
        const keeps = random() < 0.5;
        done.push(keeps ? "keep" : "discard");
        await answer(keeps ? "Keep editing" : "Discard comment");
        if (keeps) return;
      }
      expect(written(), at).toBe("");
      const text = pick([`note ${++notes}`, `note ${notes}`, "", "  "]);
      model.open = { ...target, range, text };
      model.selected = null;
      fireEvent.change(box(), { target: { value: text } });
      field = box();
    }
    /** A row in the highlighted lines (`inside`), or outside them. */
    const rowWhere = (inside: boolean) => {
      const range = highlighted(model);
      const rows = ROWS.map((_, row) => row).filter(
        (row) =>
          (range !== null && holds(range, numberOn(row, range.side))) ===
          inside,
      );
      return rows.length > 0 ? pick(rows) : null;
    };
    const shown = () => ({ layout: model.layout, round, text: SHIFTED });
    async function toOtherLayout() {
      model.layout = model.layout === "split" ? "unified" : "split";
      done.push(`to ${model.layout}`);
      await show(shown());
      await waitFor(() => expect(drawnLayout()).toBe(model.layout));
      await flush();
      // The other layout draws rows of its own, so the box is a new one.
      field = model.open === null ? null : box();
    }
    const plusOnOpen = () => {
      if (model.open === null) return undefined;
      const { side, line } = model.open;
      const row = ROWS.findIndex((_, i) => numberOn(i, side) === line);
      return plus(at(row, side));
    };
    const steps: Record<string, () => Promise<unknown> | undefined> = {
      drag: () =>
        dragRows(
          pick([0, 1, 2, 3, 4, 5, 6]),
          pick([0, 1, 2, 3, 4, 5, 6]),
          pick(["old", "new"]),
        ),
      "drag across": () => {
        if (model.open === null) return undefined;
        const { side, line } = model.open;
        const row = ROWS.findIndex((_, i) => numberOn(i, side) === line);
        return dragRows(Math.max(row - 1, 0), Math.min(row + 1, 6), side);
      },
      "+ inside": () => {
        const row = rowWhere(true);
        const side = highlighted(model)?.side ?? "new";
        return row === null ? undefined : plus(at(row, side));
      },
      "+ outside": () => {
        const row = rowWhere(false);
        return row === null ? undefined : plus(at(row, pick(["old", "new"])));
      },
      "+ on the open line": () => plusOnOpen(),
      // Rare by chance: a unified "+" names a shared line by its new number,
      // here over old lines dragged, or over a comment split opened on one.
      "+ across sides": async () => {
        if (model.layout === "unified") {
          await dragRows(2, pick([4, 5, 6]), "old");
          await plus(at(pick([4, 5, 6]), "old"));
        } else {
          await plus(at(pick([1, 4, 5, 6]), "old"));
          await toOtherLayout();
          await plusOnOpen();
        }
      },
      cancel: () => {
        if (model.open === null) return undefined;
        done.push("cancel");
        model.open = null;
        field = null;
        return cancel();
      },
      "tab switch": async () => {
        done.push("tab switch");
        await show({ ...shown(), active: false });
        await show(shown());
      },
      redraw: () => {
        done.push("redraw");
        round++;
        return show(shown());
      },
      width: () => {
        if (model.open === null || model.layout === "split") return undefined;
        done.push("width");
        return widen();
      },
      layout: () => toOtherLayout(),
    };

    while (done.length < STEPS) {
      const step = steps[pick(Object.keys(steps))]();
      if (step === undefined) continue;
      await step;
      const { open } = model;
      const now = {
        composers: composers(),
        text: open === null ? null : (box()?.value ?? null),
        sameBox: open === null || box() === field,
        under:
          open === null
            ? null
            : under() === gutter(open.line, open.side).closest("tr"),
        side: cellSide(),
        lit: lit(),
      };
      expect(now, `seed ${seed}, ${start}: ${done.join(", ")}`).toEqual({
        composers: open === null ? [] : [labelOf(open.range)],
        text: open === null ? null : open.text,
        sameBox: true,
        under: open === null ? null : true,
        side: open === null || model.layout === "unified" ? null : open.side,
        lit: litOf(model),
      });
    }

    if (model.open === null) await plus(at(4, pick(["old", "new"])));
    const { range } = model.open as unknown as NonNullable<Model["open"]>;
    fireEvent.change(box(), { target: { value: "sent" } });
    fireEvent.click(add());
    await expectListed("sent");
    const [draft] = stored();
    expect(
      [draft.side, draft.startLine, draft.line],
      `seed ${seed}, ${start}: ${done.join(", ")}`,
    ).toEqual([
      range.side,
      range.from === range.to ? undefined : range.from,
      range.to,
    ]);
  });
});

describe("where the submit shortcut sends a comment", () => {
  const counts = { counts: true };
  const single = () => button("Add single comment");
  const review = () =>
    screen.getByRole("button", { name: /^(Start a review|Add to review)$/ });
  const chord = "{Control>}{Enter}{/Control}";
  /** The shortcut's hint sits on the button it would press. */
  const expectHintOn = async (which: "single" | "review") => {
    const [on, off] = which === "single" ? [single, review] : [review, single];
    await waitFor(() => expect(on()).toHaveAttribute("title", SUBMIT_HINT));
    expect(off()).not.toHaveAttribute("title");
  };
  const posted = () => vi.mocked(forgePrThreadCreate).mock.calls.length;
  const settled = () => waitFor(() => expect(client.isFetching()).toBe(0));
  /** Has every read of the pending comments wait until it is let go. */
  function holdReads() {
    let land: () => void = () => undefined;
    let fail: (e: Error) => void = () => undefined;
    file.read = new Promise<void>((resolve, reject) => {
      land = resolve;
      fail = reject;
      onTestFinished(() => resolve());
    });
    const end = (run: () => void) => async () => {
      await act(async () => run());
      await settled();
    };
    return {
      land: end(() => land()),
      fail: end(() => fail(new Error("held"))),
    };
  }
  const reread = () =>
    act(async () => {
      void client.invalidateQueries({
        predicate: ({ queryKey }) => queryKey.includes("review-drafts"),
      });
    });
  /** Takes every pending comment out of the store, and has it read again. */
  async function emptyReview() {
    file.read = null;
    for (const { id } of stored()) await removeDraft(REPO, "origin", 7, id);
    await reread();
    await settled();
    await expectListed();
  }

  /** An add of a comment on new line 5 that failed. */
  async function failedAdd() {
    const show = await mount(counts);
    const user = userEvent.setup();
    await press(5);
    await user.type(box(), "for the review");
    let fail: (e: Error) => void = () => undefined;
    file.gate = new Promise<void>((_, reject) => {
      fail = reject;
    });
    await user.click(review());
    await waitFor(() => expect(file.gate).toBeNull());
    await act(async () => fail(new Error("disk full")));
    await waitFor(() => expect(box()).not.toHaveAttribute("readonly"));
    await settled();
    expect(review()).toHaveAccessibleName("Start a review");
    return { show, user };
  }

  it.each([
    ["the rows are drawn again", false],
    ["its tab was hidden and the rows are drawn again", true],
  ])(
    "a comment whose add failed still goes to the review after %s",
    async (_name, hides) => {
      const { show, user } = await failedAdd();
      const before = box();
      if (hides) {
        await show({ ...counts, active: false });
        await show({ ...counts, active: true });
      }
      await show({ ...counts, layout: "split" });
      await waitFor(() => expect(box()).not.toBe(before));
      expect(box()).toHaveValue("for the review");
      expect(review()).toHaveAccessibleName("Start a review");
      await expectHintOn("review");
      box().focus();
      await user.keyboard(chord);
      await expectListed("for the review");
      expect(posted()).toBe(0);
    },
  );

  it("a comment whose add failed twice is noted once, also after the rows are drawn again", async () => {
    const { show, user } = await failedAdd();
    expect(kept.notes).toHaveLength(1);
    let fail: (e: Error) => void = () => undefined;
    file.gate = new Promise<void>((_, reject) => {
      fail = reject;
    });
    await user.click(review());
    await waitFor(() => expect(file.gate).toBeNull());
    await act(async () => fail(new Error("disk full")));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(box()).not.toHaveAttribute("readonly"));
    await settled();
    expect(kept.notes).toHaveLength(1);
    const before = box();
    await show({ ...counts, layout: "split" });
    await waitFor(() => expect(box()).not.toBe(before));
    expect(box()).toHaveValue("for the review");
    expect(kept.notes).toHaveLength(1);
    await expectHintOn("review");
    box().focus();
    await user.keyboard(chord);
    await expectListed("for the review");
    expect(posted()).toBe(0);
  });

  it("a new comment on the line of a cancelled one posts by itself", async () => {
    const { user } = await failedAdd();
    await user.click(button("Cancel"));
    await answer("Discard comment");
    await press(5);
    await expectHintOn("single");
    await user.type(box(), `by itself${chord}`);
    await waitFor(() => expect(posted()).toBe(1));
    expect(stored()).toEqual([]);
  });

  it("a new comment on the line of one that landed posts by itself once the review is empty", async () => {
    const { user } = await failedAdd();
    await user.click(review());
    await expectComposers();
    await expectListed("for the review");
    await emptyReview();
    await press(5);
    await expectHintOn("single");
    await user.type(box(), `by itself${chord}`);
    await waitFor(() => expect(posted()).toBe(1));
  });

  /** A first comment on line 5 on its way to the review, over a list read as
   *  empty, and a second one being written on line 3. */
  async function secondComment() {
    await mount(counts);
    const user = userEvent.setup();
    await press(5);
    await user.type(box(), "first");
    let land: () => void = () => undefined;
    file.gate = new Promise<void>((resolve) => {
      land = resolve;
      onTestFinished(() => resolve());
    });
    await user.click(review());
    await waitFor(() => expect(file.gate).toBeNull());
    await press(3);
    await answer("Discard comment");
    await expectComposers("Line 3");
    await user.type(box(), "second");
    return { user, land: () => act(async () => land()) };
  }
  /** Presses the shortcut in the open composer. */
  async function submit(user: ReturnType<typeof userEvent.setup>) {
    box().focus();
    await user.keyboard(chord);
    await flush();
  }
  /** The comments went to the review, and nothing was posted. */
  async function expectReview(...drafts: string[]) {
    await waitFor(() => expect(stored().map((d) => d.body)).toEqual(drafts));
    await expectListed(...drafts);
    expect(posted()).toBe(0);
  }

  it("while an add is being written, to the review", async () => {
    const { user, land } = await secondComment();
    await submit(user);
    await land();
    await expectReview("first", "second");
  });

  it("while the list is read again after an add, to the review", async () => {
    const { user, land } = await secondComment();
    const reads = holdReads();
    // The add reads too, so its save is let go first and the re-read held.
    await land();
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(client.isFetching()).toBe(1);
    expect(listed()).toEqual([]);
    await submit(user);
    file.read = null;
    await reads.land();
    await expectReview("first", "second");
  });

  it("after that read failed, to the review", async () => {
    const { user, land } = await secondComment();
    const reads = holdReads();
    await land();
    await waitFor(() => expect(client.isMutating()).toBe(0));
    await reads.fail();
    expect(listed()).toEqual([]);
    file.read = null;
    await submit(user);
    await expectReview("first", "second");
  });

  it("a list that another checkout read as empty is read again after an add", async () => {
    const there = { ...counts, repo: WORKTREE };
    const show = await mount(there);
    const user = userEvent.setup();
    await press(5);
    await expectHintOn("single");
    await user.click(button("Cancel"));
    await expectComposers();
    await show(counts);
    await press(5);
    await user.type(box(), "first");
    await user.click(review());
    await expectComposers();
    await expectListed("first");
    const reads = holdReads();
    await show(there);
    await press(3);
    expect(review()).toHaveAccessibleName("Start a review");
    await reads.land();
    expect(review()).toHaveAccessibleName("Add to review");
    await expectHintOn("review");
    await emptyReview();
    await expectHintOn("single");
  });

  it("after a first read that began before the add and found nothing, to the review", async () => {
    await mount({ ...counts, number: 8 });
    const user = userEvent.setup();
    let answer: () => void = () => undefined;
    file.slow = new Promise<void>((resolve) => {
      answer = resolve;
      onTestFinished(() => resolve());
    });
    await press(5);
    await user.type(box(), "first");
    expect(file.slow).toBeNull();
    await user.click(review());
    await expectComposers();
    expect(stored(8)).toHaveLength(1);
    await press(3);
    await act(async () => answer());
    await settled();
    await expectHintOn("review");
    expect(review()).toHaveAccessibleName("Add to review");
    const read = client.getQueryState([
      ...["repo", REPO, "pr", "origin", 8],
      "review-drafts",
    ]);
    expect(read).toMatchObject({ status: "success", errorUpdateCount: 0 });
    await user.type(box(), `second${chord}`);
    await waitFor(() => expect(stored(8)).toHaveLength(2));
    expect(posted()).toBe(0);
  });

  it("a plain read of an empty list changes no label", async () => {
    await mount(counts);
    await press(5);
    await expectHintOn("single");
    const reads = holdReads();
    await reread();
    expect(client.isFetching()).toBe(1);
    expect(review()).toHaveAccessibleName("Start a review");
    await reads.land();
    expect(review()).toHaveAccessibleName("Start a review");
    await expectHintOn("single");
  });

  it.each<[string, RemoteLens, number]>([
    ["another pull request", "origin", 8],
    ["the same number in the other lens", "upstream", 7],
  ])("during an add for %s, by itself", async (_name, lens, number) => {
    await mount(counts);
    await press(5);
    await expectHintOn("single");
    const { result } = renderHook(() => useAddReviewDraft(REPO, lens, number), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    let land: () => void = () => undefined;
    file.gate = new Promise<void>((resolve) => {
      land = resolve;
      onTestFinished(() => resolve());
    });
    const sent = result.current.mutateAsync({
      id: "other",
      path: PATH,
      line: 5,
      side: "new",
      body: "elsewhere",
      createdAt: "2026-11-01T10:00:00Z",
    });
    await waitFor(() => expect(file.gate).toBeNull());
    await flush();
    expect(client.isMutating()).toBe(1);
    await expectHintOn("single");
    await userEvent.setup().type(box(), `by itself${chord}`);
    // The store answers behind every write of the app's.
    await act(async () => {
      land();
      await sent;
    });
    await waitFor(() => expect(posted()).toBe(1));
    expect(stored()).toEqual([]);
  });

  const elsewhere: ReviewDraft = {
    id: "other",
    path: PATH,
    line: 6,
    side: "new",
    body: "elsewhere",
    createdAt: "2026-11-01T10:00:00Z",
  };
  /** A comment written on line 5 over a list that was read as empty. */
  async function overAnEmptyList() {
    const show = await mount(counts);
    const user = userEvent.setup();
    await press(5);
    await user.type(box(), "mine");
    await expectHintOn("single");
    return { show, user };
  }
  /** Has the next save wait until it is let go. */
  function holdSave() {
    let land: () => void = () => undefined;
    let fail: (e: Error) => void = () => undefined;
    file.gate = new Promise<void>((resolve, reject) => {
      land = resolve;
      fail = reject;
      onTestFinished(() => resolve());
    });
    return {
      land: () => act(async () => land()),
      fail: () => act(async () => fail(new Error("disk full"))),
    };
  }

  it("while an add from another checkout is being written, to the review", async () => {
    const { user } = await overAnEmptyList();
    const save = holdSave();
    const sent = addDraft(WORKTREE, "origin", 7, elsewhere);
    await waitFor(() => expect(file.gate).toBeNull());
    await submit(user);
    await save.land();
    await sent;
    await expectReview("elsewhere", "mine");
    await expectComposers();
  });

  it("while an add from another checkout has yet to reach the store, to the review", async () => {
    const { user } = await overAnEmptyList();
    let answer: () => void = () => undefined;
    file.slow = new Promise<void>((resolve) => {
      answer = resolve;
      onTestFinished(() => resolve());
    });
    const sent = addDraft(WORKTREE, "origin", 7, elsewhere);
    await waitFor(() => expect(file.slow).toBeNull());
    await submit(user);
    expect(stored()).toEqual([]);
    await act(async () => answer());
    await sent;
    await expectReview("elsewhere", "mine");
  });

  it("while the last comment is being deleted, to the review when the deletion fails", async () => {
    await addDraft(REPO, "origin", 7, elsewhere);
    const save = holdSave();
    const gone = removeDraft(REPO, "origin", 7, elsewhere.id).catch(
      () => "failed",
    );
    await waitFor(() => expect(file.gate).toBeNull());
    const { user } = await overAnEmptyList();
    await submit(user);
    await save.fail();
    expect(await gone).toBe("failed");
    await expectReview("elsewhere", "mine");
  });

  it("with a folder whose lookup fails, to the review", async () => {
    const { user } = await overAnEmptyList();
    file.isUnknown = "fails";
    await submit(user);
    await expectComposers();
    expect(posted()).toBe(0);
    expect(stored().map((d) => d.body)).toEqual(["mine"]);
  });

  it.each([
    ["a file that can't be read", { isUnreadable: true }],
    ["a folder that is no repository", { isUnknown: "is no repository" }],
  ] as const)(
    "with %s, not in public: the comment stays, meant for the review",
    async (_name, trouble) => {
      const { user } = await overAnEmptyList();
      Object.assign(file, trouble);
      await submit(user);
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(posted()).toBe(0);
      expect([...file.data.keys()]).not.toContain(REPO);
      await waitFor(() => expect(box()).not.toHaveAttribute("readonly"));
      expect(box()).toHaveValue("mine");
      await expectHintOn("review");
      Object.assign(file, { isUnreadable: false, isUnknown: false });
      await submit(user);
      await expectReview("mine");
    },
  );

  it("with a comment that another process put into the file, to the review", async () => {
    const { user } = await overAnEmptyList();
    file.disk = new Map([[identityOf(REPO), { "origin#7": [elsewhere] }]]);
    await submit(user);
    await expectReview("elsewhere", "mine");
  });

  it("over a store that holds none, once by itself, and the composer closes", async () => {
    const { user } = await overAnEmptyList();
    const reads = holdReads();
    await submit(user);
    expect(box()).toHaveAttribute("readonly");
    expect(single()).toHaveAccessibleDescription(ADD_PENDING_REASON);
    expect(review()).toHaveAccessibleDescription(ADD_PENDING_REASON);
    await submit(user);
    file.read = null;
    await reads.land();
    await expectComposers();
    expect(posted()).toBe(1);
    expect(forgePrThreadCreate).toHaveBeenCalledWith(
      REPO,
      expect.objectContaining({ number: 7, line: 5, body: "mine" }),
      "origin",
    );
    expect(stored()).toEqual([]);
  });

  it.each([
    ["shown", false],
    ["hidden before the first one comes back", true],
  ])(
    "the composer handed to another pull request while the store is asked, %s: nothing is sent, and the text is there on the way back",
    async (_name, hides) => {
      const { show, user } = await overAnEmptyList();
      const reads = holdReads();
      await submit(user);
      await show({ ...counts, number: 8 });
      expect(box()).not.toHaveAttribute("readonly");
      if (hides) {
        await show({ ...counts, number: 8, active: false });
        await show({ ...counts, active: false });
      }
      file.read = null;
      await reads.land();
      await flush();
      expect(posted()).toBe(0);
      await show(counts);
      expect(box()).toHaveValue("mine");
      expect(box()).not.toHaveAttribute("readonly");
      expect([...stored(7), ...stored(8)]).toEqual([]);
      await submit(user);
      await waitFor(() => expect(posted()).toBe(1));
      expect(forgePrThreadCreate).toHaveBeenCalledWith(
        REPO,
        expect.objectContaining({ number: 7, body: "mine" }),
        "origin",
      );
    },
  );

  it.each([
    ["and back under a hidden tab", true],
    ["under a hidden tab", false],
  ])("handed to another repository %s, to neither", async (_name, returns) => {
    // Without a diff, so every render of the hidden tab reaches the composer.
    const view = (repoPath: string, active: boolean) => (
      <QueryClientProvider client={client}>
        <TabPanel active={active}>
          <CountingComposer
            repoPath={repoPath}
            number={7}
            path={PATH}
            side="new"
            line={5}
            provider="github"
            fileSection={TEXT}
            canCreateThread
            lens="origin"
            onClose={() => undefined}
          />
        </TabPanel>
      </QueryClientProvider>
    );
    const { rerender } = render(view(REPO, true));
    const show = (repoPath: string, active: boolean) =>
      act(async () => rerender(view(repoPath, active)));
    await settled();
    const user = userEvent.setup();
    await user.type(box(), "mine");
    await expectHintOn("single");
    const reads = holdReads();
    await submit(user);
    expect(box()).toHaveAttribute("readonly");
    if (returns) await show("/other", true);
    await show("/other", false);
    if (returns) await show(REPO, false);
    file.read = null;
    await reads.land();
    await flush();
    expect(posted()).toBe(0);
    await show(REPO, true);
    expect(box()).toHaveValue("mine");
    expect(box()).not.toHaveAttribute("readonly");
    expect([...stored(), ...stored(7, "/other")]).toEqual([]);
  });

  /** The shortcut pressed on line 5, and the store held at its question. */
  async function asked() {
    const { show, user } = await overAnEmptyList();
    const reads = holdReads();
    await submit(user);
    return {
      show,
      user,
      /** Lets the store answer. */
      tell: () => {
        file.read = null;
        return reads.land();
      },
    };
  }
  /** The comment on line 5 was posted once, and nothing went to the review. */
  async function expectPosted() {
    await waitFor(() => expect(posted()).toBe(1));
    await flush();
    expect(forgePrThreadCreate).toHaveBeenCalledExactlyOnceWith(
      REPO,
      expect.objectContaining({ number: 7, line: 5, body: "mine" }),
      "origin",
    );
    expect(stored()).toEqual([]);
  }

  it("under a discard prompt left unanswered, in public, and the prompt names no place", async () => {
    const { user, tell } = await asked();
    await user.keyboard("{Escape}");
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0]).toHaveTextContent(ADDING_DISCARD_BODY);
    expect(prompts()[0]).not.toHaveTextContent(/review|public|pull request/i);
    await tell();
    await expectPosted();
  });

  it("discarded on Escape while the store is asked, in public", async () => {
    const { user, tell } = await asked();
    await user.keyboard("{Escape}");
    await answer("Discard comment");
    await expectComposers();
    expect(posted()).toBe(0);
    await tell();
    await expectPosted();
  });

  it("discarded on Escape while the store is asked, to the review when the store holds a comment", async () => {
    const { user, tell } = await asked();
    await user.keyboard("{Escape}");
    await answer("Discard comment");
    await expectComposers();
    file.data.set(identityOf(REPO), { "origin#7": [elsewhere] });
    file.disk = new Map(file.data);
    await tell();
    await expectReview("elsewhere", "mine");
  });

  it("under a tab hidden while the store is asked, in public, and the composer is gone once shown", async () => {
    const { show, tell } = await asked();
    await show({ ...counts, active: false });
    await tell();
    await expectPosted();
    await show(counts);
    await expectComposers();
    await expectPosted();
  });

  describe("left for another line while the store is asked", () => {
    async function leave() {
      const { user, tell } = await asked();
      await press(3);
      await answer("Discard comment");
      await expectComposers("Line 3");
      await user.type(box(), "next");
      return tell;
    }
    async function expectNextUntouched() {
      await expectComposers("Line 3");
      expect(box()).toHaveValue("next");
      expect(box()).not.toHaveAttribute("readonly");
      await expectHintOn("single");
    }

    it("in public, and that line's composer stays with its text", async () => {
      const tell = await leave();
      await tell();
      await expectPosted();
      await expectNextUntouched();
    });

    it("a failed post says so once, and changes nothing about that line's composer", async () => {
      vi.mocked(forgePrThreadCreate).mockRejectedValueOnce(new Error("held"));
      const tell = await leave();
      await tell();
      await waitFor(() => expect(toastError).toHaveBeenCalled());
      await settled();
      expect(toastError).toHaveBeenCalledTimes(1);
      await expectPosted();
      await expectNextUntouched();
    });
  });
});
