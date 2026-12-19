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
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

const TEXT =
  "diff --git a/x b/x\nindex 1111aaa..2222bbb 100644\n--- a/x\n+++ b/x\n" +
  "@@ -5,3 +5,3 @@ fn one\n l5\n-l6\n+L6\n l7\n";
const fileOf = (at: (i: number) => string) =>
  `${Array.from({ length: 10 }, (_, i) => at(i + 1)).join("\n")}\n`;
const OLD = fileOf((i) => `l${i}`);
const NEW = fileOf((i) => (i === 6 ? `L${i}` : `l${i}`));
const FULL = /Drag across the line numbers to/;
const CLEAR_CHORD = "alt+shift+c";

type AppSettings = typeof DEFAULT_SETTINGS;

/** The settings the mocked store holds: a save writes it, a load reads it. */
let stored: AppSettings = DEFAULT_SETTINGS;
let client: QueryClient;

function renderViewer({
  staged = false,
  settings = DEFAULT_SETTINGS,
}: {
  staged?: boolean;
  settings?: AppSettings;
} = {}) {
  stored = settings;
  vi.mocked(gitDiffFile).mockResolvedValue({
    filePath: "x",
    text: TEXT,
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
        ? { path: "x", staged: "modified", unstaged: null }
        : { path: "x", staged: null, unstaged: "modified" },
    ],
  } as unknown as RepoStatus);
  useUiStore.setState({
    selectedFile: { path: "x", staged, untracked: false },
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
    expect(condensed.classList.contains("hidden")).toBe(true);
    expect(condensed.classList.contains("@max-[28rem]/staging-pane:flex")).toBe(
      true,
    );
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
    expect(actions.getByTitle("1 line selected")).toBeTruthy();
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
