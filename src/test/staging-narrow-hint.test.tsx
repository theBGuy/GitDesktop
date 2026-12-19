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
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { DiffViewer } from "@/features/diff/DiffViewer";
import {
  type FileBytes,
  gitBlobSizes,
  gitDiffFile,
  gitFileBase64,
  gitStatus,
} from "@/lib/git/api";
import type { RepoStatus } from "@/lib/git/types";
import { formatBinding } from "@/lib/hotkeys/binding";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { stubCanvas } from "./canvas-stub";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
  gitDiffFile: vi.fn(),
  gitBlobSizes: vi.fn(),
  gitFileBase64: vi.fn(),
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));

beforeAll(stubCanvas);

const textOf = (path: string) =>
  `diff --git a/${path} b/${path}\nindex 1111aaa..2222bbb 100644\n--- a/${path}\n+++ b/${path}\n` +
  "@@ -5,3 +5,3 @@ fn one\n l5\n-l6\n+L6\n l7\n";
const fileOf = (at: (i: number) => string) =>
  `${Array.from({ length: 10 }, (_, i) => at(i + 1)).join("\n")}\n`;
const OLD = fileOf((i) => `l${i}`);
const NEW = fileOf((i) => (i === 6 ? `L${i}` : `l${i}`));
const FULL = /Drag across the line numbers to/;
/** A hidden trigger wrapper's classes: out of flow, zero size, invisible. */
const COLLAPSED = ["invisible", "absolute", "size-0", "overflow-hidden"];
const CLEAR_CHORD = "alt+shift+c";

/** Transition utilities whose property list leaves out `visibility`. */
const VISIBILITY_FREE_TRANSITIONS = new Set([
  "transition-colors",
  "transition-opacity",
  "transition-shadow",
  "transition-transform",
  "transition-none",
]);

/** Whether a collapsed wrapper, or a focusable descendant of it, can
 *  transition `visibility`: on the wrapper that delays the hide the resize close
 *  waits for, on a descendant it keeps that control tabbable meanwhile. Either
 *  a transition utility (variants included) outside the set above, or a
 *  duration with no property, since CSS's initial property is `all`. */
function transitionsVisibility(el: Element): boolean {
  const bases = Array.from(el.classList, (c) => c.split(":").at(-1) ?? c);
  const props = bases.filter((b) => /^transition(-|$)/.test(b));
  if (props.some((p) => !VISIBILITY_FREE_TRANSITIONS.has(p))) return true;
  return props.length === 0 && bases.some((b) => b.startsWith("duration-"));
}

const FOCUSABLE = "button, a[href], input, select, textarea, [tabindex]";

type AppSettings = typeof DEFAULT_SETTINGS;

/** The settings the mocked store holds: a save writes it, a load reads it. */
let stored: AppSettings = DEFAULT_SETTINGS;
let client: QueryClient;

function renderViewer({
  staged = false,
  settings = DEFAULT_SETTINGS,
  path = "x",
}: {
  staged?: boolean;
  settings?: AppSettings;
  path?: string;
} = {}) {
  stored = settings;
  vi.mocked(gitDiffFile).mockResolvedValue({
    filePath: path,
    text: textOf(path),
    isBinary: false,
    isTruncated: false,
  });
  // Staged diffs read HEAD against the index (`:0`); unstaged ones read the
  // index against the worktree (`null`).
  const oldRev = staged ? "HEAD" : ":0";
  vi.mocked(gitFileBase64).mockImplementation(
    async (_repo, rev) =>
      ({
        base64: btoa(rev === oldRev ? OLD : NEW),
        mime: null,
        tooLarge: false,
      }) as FileBytes,
  );
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "main", detached: false, oid: null, upstream: null },
    entries: [
      staged
        ? { path, staged: "modified", unstaged: null }
        : { path, staged: null, unstaged: "modified" },
    ],
  } as unknown as RepoStatus);
  useUiStore.setState({
    selectedFile: { path, staged, untracked: false },
  });
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, settings);
  return render(
    <QueryClientProvider client={client}>
      <DiffViewer repoPath="/repo" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSettings).mockImplementation(async () => stored);
  vi.mocked(saveSettingsMerged).mockImplementation(async (next) => {
    stored = next;
    return next;
  });
  vi.mocked(gitBlobSizes).mockResolvedValue({ oldSize: 7, newSize: 7 });
});

const more = () =>
  screen.findByRole("button", { name: "More about line staging" });
const dismiss = () => screen.getByRole("button", { name: "Don't show again" });
const isSink = (el: Element | null) =>
  el?.matches('span.sr-only[tabindex="-1"]') === true;
const nextFrame = () =>
  act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
/** Waits for More's popup and for Base UI's initial focus to land inside it,
 *  so an Escape after it exercises a real focus return. */
async function focusInDialog() {
  const dialog = await screen.findByRole("dialog");
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true),
  );
}

describe("line-staging hint in a narrow pane", () => {
  it("shows the full text once, the short sentence and a More button", async () => {
    renderViewer();
    const trigger = await more();
    expect(screen.getAllByText(FULL)).toHaveLength(1);
    const wide = screen.getByText(FULL);
    expect(wide.classList.contains("@max-[28rem]/staging-pane:hidden")).toBe(
      true,
    );
    // The condensed line shows exactly where the full text hides, under a
    // container the pane really declares.
    const condensed = trigger.parentElement as HTMLElement;
    expect(
      condensed.closest('[class~="@container/staging-pane"]'),
    ).not.toBeNull();
    // Collapsed, never display:none, so More always anchors its popup.
    expect(condensed).toHaveClass(...COLLAPSED);
    expect(condensed).toHaveClass(
      "@max-[28rem]/staging-pane:visible",
      "@max-[28rem]/staging-pane:static",
      "@max-[28rem]/staging-pane:size-auto",
    );
    expect(condensed).not.toHaveClass("hidden");
    expect(
      screen.getByText("Drag line numbers to select lines to stage."),
    ).toBeTruthy();
    expect(trigger.textContent).toBe("More");
  });

  it("opens More on the full text with focus inside it", async () => {
    const user = userEvent.setup();
    renderViewer();
    await user.click(await more());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(FULL);
    expect(dialog.textContent).toContain("Stage lines");
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    // The focus rescue finds the closing popup through this id.
    expect((await more()).getAttribute("aria-controls")).toBe(dialog.id);
  });

  it("returns focus to a laid-out More on Escape", async () => {
    const user = userEvent.setup();
    renderViewer();
    const trigger = await more();
    Object.defineProperty(trigger.parentElement, "offsetParent", {
      configurable: true,
      get: () => document.body,
    });
    await user.click(trigger);
    await focusInDialog();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await nextFrame();
    expect(document.activeElement).toBe(trigger);
  });

  it("lands focus on the strip's landing span when More's trigger is hidden", async () => {
    const user = userEvent.setup();
    renderViewer();
    const trigger = await more();
    const landing = trigger.parentElement?.parentElement;
    await user.click(trigger);
    await focusInDialog();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(landing));
    expect(landing?.getAttribute("tabindex")).toBe("-1");
  });

  it("dismisses through one labelled button with an icon form", async () => {
    renderViewer();
    await more();
    const button = dismiss();
    expect(button.getAttribute("title")).toBe("Don't show again");
    // The icon shows exactly where the text goes sr-only.
    expect(button.querySelector("svg")).toHaveClass(
      "hidden",
      "@max-[28rem]/staging-pane:block",
    );
    const text = Array.from(button.querySelectorAll("span")).find(
      (s) => s.textContent === "Don't show again",
    );
    expect(text?.classList.contains("@max-[28rem]/staging-pane:sr-only")).toBe(
      true,
    );
  });

  it("keeps the dismiss button on the strip's top line however tall the text wraps, centred in the one-line form", async () => {
    renderViewer();
    await more();
    const button = dismiss();
    const strip = button.parentElement as HTMLElement;
    expect(strip).toHaveClass(
      "items-start",
      "@max-[28rem]/staging-pane:items-center",
    );
    expect(strip).not.toHaveClass("items-center");
    expect(button.getAttribute("class") ?? "").not.toMatch(/(^|\s)self-/);
  });

  it("lands focus from the strip on the pane sink once the dismiss lands", async () => {
    renderViewer();
    await more();
    const button = dismiss();
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(saveSettingsMerged).toHaveBeenCalledTimes(1));
    expect(vi.mocked(saveSettingsMerged).mock.calls[0][0]).toMatchObject({
      showLineStageHint: false,
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Don't show/ })).toBeNull(),
    );
    expect(document.activeElement).not.toBe(document.body);
    expect(isSink(document.activeElement)).toBe(true);
  });

  it("leaves focus the user holds elsewhere alone", async () => {
    renderViewer();
    await more();
    const options = screen.getByRole("button", { name: "Diff options" });
    options.focus();
    fireEvent.click(dismiss());
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Don't show/ })).toBeNull(),
    );
    expect(document.activeElement).toBe(options);
  });

  it("never pulls focus that left another control before the write settled", async () => {
    let settle: (value: AppSettings) => void = () => undefined;
    vi.mocked(saveSettingsMerged).mockImplementation((next) =>
      new Promise<AppSettings>((resolve) => {
        settle = (value) => {
          stored = value;
          resolve(value);
        };
      }).then(() => next),
    );
    renderViewer();
    await more();
    const options = screen.getByRole("button", { name: "Diff options" });
    options.focus();
    fireEvent.click(dismiss());
    await waitFor(() => expect(saveSettingsMerged).toHaveBeenCalledTimes(1));
    options.blur();
    expect(document.activeElement).toBe(document.body);
    await act(async () =>
      settle({ ...DEFAULT_SETTINGS, showLineStageHint: false }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Don't show/ })).toBeNull(),
    );
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps the strip on a failed write and drops the held focus", async () => {
    vi.mocked(saveSettingsMerged).mockRejectedValue(new Error("disk full"));
    renderViewer();
    await more();
    const button = dismiss();
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(saveSettingsMerged).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    expect(dismiss()).toBeTruthy();
    // The strip leaving later for another reason pulls nothing off <body>.
    button.blur();
    act(() => {
      client.setQueryData(settingsKeys.settings, {
        ...DEFAULT_SETTINGS,
        showLineStageHint: false,
      });
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Don't show/ })).toBeNull(),
    );
    expect(document.activeElement).toBe(document.body);
  });

  it("says unstage on a staged diff", async () => {
    const user = userEvent.setup();
    renderViewer({ staged: true });
    const trigger = await more();
    expect(
      screen.getByText("Drag line numbers to select lines to unstage."),
    ).toBeTruthy();
    expect(screen.getByText(FULL).textContent).toContain(
      "to unstage just those lines",
    );
    await user.click(trigger);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Unstage lines");
  });
});

/** Drags one added line: a primary press and release on its number cell. */
async function selectAddedLine(container: HTMLElement) {
  const row = await waitFor(() => {
    const found = Array.from(container.querySelectorAll("tr")).find(
      (tr) =>
        tr.querySelector(".diff-line-num") && tr.textContent?.includes("L6"),
    );
    expect(found).toBeTruthy();
    return found as HTMLTableRowElement;
  });
  const cell = row.querySelector(".diff-line-num") as HTMLElement;
  fireEvent.mouseDown(cell, { button: 0 });
  fireEvent.mouseUp(cell, { button: 0 });
  // The visible count; its sr-only status twin carries the same text.
  await screen.findByTitle("1 line selected");
}

const controlsOf = (clear: HTMLElement) =>
  clear.closest<HTMLElement>('span[tabindex="-1"]');

/** Records the observers made while it is installed. */
class RecordingResizeObserver {
  static made: RecordingResizeObserver[] = [];
  callback: ResizeObserverCallback;
  observed: Element[] = [];
  disconnected = false;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    RecordingResizeObserver.made.push(this);
  }
  observe = (el: Element) => {
    this.observed.push(el);
  };
  unobserve = () => undefined;
  disconnect = () => {
    this.disconnected = true;
  };
}

/** Lays `wrap` out (jsdom reports every `offsetParent` as null, a hidden
 *  box) and returns the resize that hides it: the box goes display:none,
 *  `during` runs (an engine that blurs the node it hid), and the wrapper's
 *  observer delivers its notification, as the browser does after layout. */
function laidOutWrap(wrap: HTMLElement) {
  const observers = RecordingResizeObserver.made.filter((o) =>
    o.observed.includes(wrap),
  );
  expect(observers).toHaveLength(1);
  const [observer] = observers;
  let laidOut = true;
  Object.defineProperty(wrap, "offsetParent", {
    configurable: true,
    get: () => (laidOut ? document.body : null),
  });
  const notify = () =>
    observer.callback(
      [{ target: wrap } as unknown as ResizeObserverEntry],
      observer as unknown as ResizeObserver,
    );
  act(notify);
  return (during?: () => void) =>
    act(() => {
      laidOut = false;
      during?.();
      notify();
    });
}

/** The language picker's wrapper in the toolbar, once the picker renders. */
async function pickerWrap(container: HTMLElement) {
  return waitFor(() => {
    const wrap = container.querySelector<HTMLElement>(
      '[class~="@md/staging-pane:visible"]',
    );
    expect(wrap?.querySelector("button")).toBeTruthy();
    return wrap as HTMLElement;
  });
}

describe("a resize that hides a popover's trigger", () => {
  beforeEach(() => {
    RecordingResizeObserver.made = [];
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("closes More at the widen that hides it, lands focus from the popup on the strip and shows the full text", async () => {
    const user = userEvent.setup();
    renderViewer();
    const trigger = await more();
    const wrap = trigger.parentElement as HTMLElement;
    const landing = wrap.parentElement;
    const widen = laidOutWrap(wrap);
    await user.click(trigger);
    await focusInDialog();
    widen();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(landing);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await nextFrame();
    expect(document.activeElement).toBe(landing);
    // The pane's width alone picks the form: nothing holds the condensed line.
    expect(screen.getByText(FULL).className).toBe(
      "@max-[28rem]/staging-pane:hidden",
    );
    expect(wrap.className).not.toMatch(/popup-open/);
  });

  it("lands focus from a focused More at the widen that hides it", async () => {
    renderViewer();
    const trigger = await more();
    const widen = laidOutWrap(trigger.parentElement as HTMLElement);
    trigger.focus();
    widen();
    expect(document.activeElement).toBe(trigger.parentElement?.parentElement);
  });

  it("lands focus an engine blurred to <body> as the widen hid More", async () => {
    renderViewer();
    const trigger = await more();
    const widen = laidOutWrap(trigger.parentElement as HTMLElement);
    trigger.focus();
    widen(() => trigger.blur());
    expect(document.activeElement).toBe(trigger.parentElement?.parentElement);
  });

  it("keeps every collapsed wrapper and its controls off any visibility transition", async () => {
    const { container } = renderViewer({ path: "x.ts" });
    await pickerWrap(container);
    await more();
    const wraps = Array.from(
      container.querySelectorAll<HTMLElement>(
        COLLAPSED.map((c) => `[class~="${c}"]`).join(""),
      ),
    );
    // The language picker's wrapper and More's condensed line.
    expect(wraps).toHaveLength(2);
    const controls = wraps.flatMap((w) => [
      w,
      ...w.querySelectorAll(FOCUSABLE),
    ]);
    expect(controls.length).toBeGreaterThanOrEqual(4);
    expect(controls.filter(transitionsVisibility)).toEqual([]);
  });

  it("leaves focus on the strip's dismiss alone at the widen that hides More", async () => {
    renderViewer();
    const trigger = await more();
    const widen = laidOutWrap(trigger.parentElement as HTMLElement);
    const button = dismiss();
    button.focus();
    widen();
    expect(document.activeElement).toBe(button);
  });

  it("closes the language picker at the narrowing that hides it, landing focus from its popup on the toolbar", async () => {
    const user = userEvent.setup();
    const { container } = renderViewer({ path: "x.ts" });
    const wrap = await pickerWrap(container);
    const landing = wrap.closest('[tabindex="-1"]');
    expect(landing).not.toBeNull();
    expect(wrap).toHaveClass(
      ...COLLAPSED,
      "@md/staging-pane:visible",
      "@md/staging-pane:static",
      "@md/staging-pane:size-auto",
      "@md/staging-pane:overflow-visible",
    );
    expect(wrap).not.toHaveClass("hidden");
    const narrow = laidOutWrap(wrap);
    const trigger = within(wrap).getByRole("button");
    await user.click(trigger);
    await focusInDialog();
    const search = screen.getByPlaceholderText("Search languages…");
    await user.type(search, "rust");
    expect(search).toHaveValue("rust");
    narrow();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(landing);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await nextFrame();
    expect(document.activeElement).toBe(landing);
    expect(wrap.className).not.toMatch(/popup-open/);
    // That close bypassed the picker's own onOpenChange; the reopen still
    // starts on an empty search.
    await user.click(trigger);
    expect(await screen.findByPlaceholderText("Search languages…")).toHaveValue(
      "",
    );
  });

  it("lands focus from the focused picker trigger at the narrowing that hides it", async () => {
    const { container } = renderViewer({ path: "x.ts" });
    const wrap = await pickerWrap(container);
    const narrow = laidOutWrap(wrap);
    within(wrap).getByRole("button").focus();
    narrow();
    expect(document.activeElement).toBe(wrap.closest('[tabindex="-1"]'));
  });

  it("leaves focus on the strip's dismiss alone at the narrowing that hides the picker", async () => {
    const { container } = renderViewer({ path: "x.ts" });
    const wrap = await pickerWrap(container);
    const narrow = laidOutWrap(wrap);
    const button = dismiss();
    button.focus();
    narrow();
    expect(document.activeElement).toBe(button);
  });
});

describe("line-selection row in a narrow pane", () => {
  it("lets the count truncate and folds the path only while selecting", async () => {
    const { container } = renderViewer();
    const options = await screen.findByRole("button", { name: "Diff options" });
    const idle = controlsOf(options);
    expect(idle?.classList.contains("shrink-0")).toBe(true);
    const path = idle?.previousElementSibling;
    expect(path?.classList.contains("@max-[28rem]/staging-pane:hidden")).toBe(
      false,
    );

    await selectAddedLine(container);
    const clear = screen.getByRole("button", { name: "Clear" });
    const controls = controlsOf(clear);
    expect(controls?.classList.contains("min-w-0")).toBe(true);
    expect(controls?.classList.contains("shrink-0")).toBe(false);
    expect(
      controls?.previousElementSibling?.classList.contains(
        "@max-[28rem]/staging-pane:hidden",
      ),
    ).toBe(true);
    const actions = within(controls as HTMLElement);
    expect(actions.getByTitle("1 line selected")).toHaveClass(
      "min-w-0",
      "truncate",
    );
    expect(actions.getByRole("button", { name: "Stage" })).toBeTruthy();
    expect(actions.getByRole("button", { name: "Discard…" })).toBeTruthy();
  });

  it("names Clear exactly, with an icon form and an unbound title", async () => {
    const { container } = renderViewer();
    await selectAddedLine(container);
    const clear = screen.getByRole("button", { name: "Clear" });
    expect(clear.getAttribute("title")).toBe("Clear selection");
    expect(clear.hasAttribute("aria-keyshortcuts")).toBe(false);
    // The icon shows exactly where the text goes sr-only.
    expect(clear.querySelector("svg")).toHaveClass(
      "hidden",
      "@max-[28rem]/staging-pane:block",
    );
    expect(clear.classList.contains("@max-[28rem]/staging-pane:w-6")).toBe(
      true,
    );
    const text = Array.from(clear.querySelectorAll("span")).find(
      (s) => s.textContent === "Clear",
    );
    expect(text?.classList.contains("@max-[28rem]/staging-pane:sr-only")).toBe(
      true,
    );
  });

  it("shows Clear's chord in its title while bound", async () => {
    const { container } = renderViewer({
      settings: {
        ...DEFAULT_SETTINGS,
        hotkeys: { "clear-line-selection": CLEAR_CHORD },
      },
    });
    await selectAddedLine(container);
    const clear = screen.getByRole("button", { name: "Clear" });
    expect(clear.getAttribute("title")).toBe(
      `Clear selection (${formatBinding(CLEAR_CHORD)})`,
    );
    expect(clear.getAttribute("aria-keyshortcuts")).toBeTruthy();
  });

  it("clears from a focused Clear and lands focus on the pane sink", async () => {
    const { container } = renderViewer();
    await selectAddedLine(container);
    const clear = screen.getByRole("button", { name: "Clear" });
    clear.focus();
    fireEvent.click(clear);
    await waitFor(() =>
      expect(screen.queryByTitle("1 line selected")).toBeNull(),
    );
    await waitFor(() => expect(isSink(document.activeElement)).toBe(true));
  });
});
