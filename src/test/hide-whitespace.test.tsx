import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import {
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import {
  DiffContent,
  DiffSurface,
  useDiffViewMode,
} from "@/features/diff/DiffSurface";
import { DiffViewer } from "@/features/diff/DiffViewer";
import { SPLIT_MIN_CONTAINER_PX } from "@/features/diff/split-threshold";
import type { StagingSide } from "@/features/diff/undecodable-note";
import {
  diffEditorOpen,
  LAYOUT_COMPOSER_HELD,
  lineComposerOpen,
  SHOW_WHITESPACE_LABEL,
  WHITESPACE_ANNOUNCEMENT,
  WHITESPACE_COMPOSER_HELD,
  WHITESPACE_HIDDEN_NOTE,
  WHITESPACE_ONLY_MESSAGE,
  WHITESPACE_SHEET_STAGING_NOTE,
  WHITESPACE_STRIP_COPY,
  whitespaceComposerOpen,
} from "@/features/diff/whitespace-mode";
import { AgentTranscript } from "@/features/sessions/AgentTranscript";
import { toDraft } from "@/features/settings/settings-form";
import {
  gitBlobSizes,
  gitBranchFileDiff,
  gitCommitDetails,
  gitCommitFileDiff,
  gitCommitFiles,
  gitDiffFile,
  gitOrphanedStashFileDiff,
  gitSessionFileDiff,
  gitStatus,
  gitSubmoduleChanges,
} from "@/lib/git/api";
import {
  classifyHeaderOnlyDiff,
  modeChangeMessage,
} from "@/lib/git/diff-split";
import {
  repoKeys,
  useBranchFileDiff,
  useCommitFileDiff,
  useFileDiff,
  useOrphanedStashFileDiff,
  usePrefetchCommit,
  usePrefetchCommitFileDiff,
  useSessionFileDiff,
} from "@/lib/git/queries";
import type { FileDiff, RepoStatus, SubmoduleChanges } from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import {
  type AppSettings,
  loadSettings,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import {
  useHideWhitespace,
  useSetHideWhitespace,
} from "@/lib/settings/hide-whitespace";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { stubCanvas } from "./canvas-stub";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
  gitDiffFile: vi.fn(),
  gitBlobSizes: vi.fn(),
  gitSessionFileDiff: vi.fn(),
  gitCommitFileDiff: vi.fn(),
  gitBranchFileDiff: vi.fn(),
  gitOrphanedStashFileDiff: vi.fn(),
  gitCommitDetails: vi.fn(),
  gitCommitFiles: vi.fn(),
  gitSubmoduleChanges: vi.fn(),
}));

vi.mock("@/features/repository/useOpenSubmoduleAsRepo", () => ({
  useOpenSubmoduleAsRepo: () => async () => true,
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));

/** The width every measured pane reports; null = not yet measured. */
const pane = vi.hoisted(() => ({ width: null as number | null }));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, pane.width],
}));

vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));

beforeAll(stubCanvas);

const TEXT =
  "diff --git a/x b/x\nindex 1111aaa..2222bbb 100644\n--- a/x\n+++ b/x\n" +
  "@@ -1 +1 @@\n-target\n+other\n";
const RENAME =
  "diff --git a/old b/x\nsimilarity index 80%\nrename from old\nrename to x\n" +
  "index 1111aaa..2222bbb 100644\n";
const diffOf = (text: string, filePath = "x"): FileDiff => ({
  filePath,
  text,
  isBinary: false,
  isTruncated: false,
});

/** The settings store the mocked api reads and writes. */
let stored: AppSettings = DEFAULT_SETTINGS;

function newClient(hide: boolean | null) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (hide !== null) {
    stored = { ...DEFAULT_SETTINGS, diffHideWhitespace: hide };
    client.setQueryData(settingsKeys.settings, stored);
  }
  return client;
}

const wrap = (client: QueryClient) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };

function changes(hide: boolean, answer: (iw: boolean) => FileDiff) {
  vi.mocked(gitDiffFile).mockImplementation(
    async (_repo, _path, _staged, _untracked, iw = false) => answer(iw),
  );
  const client = newClient(hide);
  const utils = render(<DiffViewer repoPath="/repo" />, {
    wrapper: wrap(client),
  });
  return { client, ...utils };
}

/** An answer stamped the way readViewDiff stamps one read under `hide`. */
const stamped = (diff: FileDiff, hide: boolean): FileDiff => ({
  ...diff,
  whitespaceHidden: hide,
});

function SurfaceHarness({ keep = false }: { keep?: boolean }) {
  const hide = stored.diffHideWhitespace === true;
  const diff = useQuery({
    queryKey: ["surface", hide],
    queryFn: async () => stamped(diffOf(TEXT), hide),
    placeholderData: keep ? (prev) => prev : undefined,
  });
  return <DiffSurface filePath="x" diff={diff} />;
}

const flips = () =>
  vi.mocked(saveSettingsPatch).mock.calls.map(([patch]) => patch);

beforeEach(() => {
  vi.clearAllMocks();
  stored = DEFAULT_SETTINGS;
  vi.mocked(loadSettings).mockImplementation(async () => stored);
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...patch };
    return stored;
  });
  vi.mocked(saveSettingsMerged).mockImplementation(async (settings) => {
    stored = { ...stored, ...settings };
    return stored;
  });
  pane.width = null;
  vi.mocked(gitBlobSizes).mockResolvedValue({ oldSize: null, newSize: 7 });
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "main", detached: false, oid: null, upstream: null },
    entries: [{ path: "x", staged: null, unstaged: "modified" }],
  } as unknown as RepoStatus);
  useUiStore.setState({
    selectedFile: { path: "x", staged: false, untracked: false },
  });
});

describe("Changes with whitespace hidden", () => {
  it("reads with -w, shows the strip and holds every hunk write", async () => {
    changes(true, () => diffOf(TEXT));
    expect(
      await screen.findByText(WHITESPACE_STRIP_COPY.unstaged),
    ).toBeTruthy();
    expect(vi.mocked(gitDiffFile).mock.calls.map((c) => c[4])).toContain(true);
    expect(vi.mocked(gitDiffFile).mock.calls.every((c) => c[4] === true)).toBe(
      true,
    );
    // The hunk buttons ride rows jsdom never lays out; their held state and
    // reason are pinned in scripts/hide-whitespace.test.mjs.
    expect(screen.queryByText(/Drag across the line numbers to/)).toBeNull();
  });

  it("Show whitespace on the strip turns the mode off", async () => {
    const user = userEvent.setup();
    changes(true, () => diffOf(TEXT));
    const strip = await screen.findByText(WHITESPACE_STRIP_COPY.unstaged);
    expect(strip.closest('[role="status"],[aria-live]')).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show whitespace" }));
    await waitFor(() =>
      expect(flips()).toEqual([{ diffHideWhitespace: false }]),
    );
    await waitFor(() =>
      expect(vi.mocked(gitDiffFile).mock.calls.map((c) => c[4])).toContain(
        false,
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText(WHITESPACE_STRIP_COPY.unstaged)).toBeNull(),
    );
    await screen.findByText(/Drag across the line numbers to/);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("says when only whitespace changed, and brings the hunk back", async () => {
    const user = userEvent.setup();
    changes(true, (iw) => diffOf(iw ? "" : TEXT));
    expect(await screen.findByText(WHITESPACE_ONLY_MESSAGE)).toBeTruthy();
    expect(screen.queryByText("No changes to show")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show whitespace" }));
    await screen.findByText(/Drag across the line numbers to/);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("keeps No changes to show for a diff empty in both reads", async () => {
    changes(true, () => diffOf(""));
    expect(await screen.findByText("No changes to show")).toBeTruthy();
    expect(screen.queryByText(WHITESPACE_ONLY_MESSAGE)).toBeNull();
  });

  it("a rename whose content change was whitespace says so, with its ends", async () => {
    changes(true, (iw) =>
      diffOf(
        iw ? RENAME : `${RENAME}--- a/old\n+++ b/x\n@@ -1 +1 @@\n-a\n+ a\n`,
      ),
    );
    expect(await screen.findByText(WHITESPACE_ONLY_MESSAGE)).toBeTruthy();
    expect(screen.getByText("From")).toBeTruthy();
    expect(screen.getByText("To")).toBeTruthy();
    expect(screen.queryByText(/Renamed with no content changes/)).toBeNull();
  });

  it("shows no strip over the read-only fallback (a binary diff)", async () => {
    changes(true, () => ({
      ...diffOf("Binary files a/x and b/x differ\n"),
      isBinary: true,
    }));
    await screen.findByText(/Binary file/);
    expect(screen.queryByText(WHITESPACE_STRIP_COPY.unstaged)).toBeNull();
  });
});

const otherModeKey = (hide: boolean) =>
  [...repoKeys.diff("/repo", "x", false), false, hide] as const;
const gearNamed = (name: string) => screen.findByRole("button", { name });
const sheetBox = () =>
  screen.getByRole("checkbox", { name: "Hide whitespace changes" });
const radio = (name: "Unified" | "Split") =>
  screen.getByRole("radio", { name });
const modeWrites = () =>
  flips().flatMap((patch) =>
    patch.diffViewMode === undefined ? [] : [patch.diffViewMode],
  );
/** The text the element's aria-describedby points at. */
const description = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");

describe("the Diff options sheet", () => {
  it("writes each flip at once and stays open; Escape returns to the gear", async () => {
    const user = userEvent.setup();
    // The other mode's answer cached: a cold read has no hunk view yet, so
    // the staging arm (and its sheet) would swap out for the fallback.
    vi.mocked(gitDiffFile).mockImplementation(async () => diffOf(TEXT));
    const client = newClient(false);
    client.setQueryData(otherModeKey(true), {
      ...diffOf(TEXT),
      whitespaceHidden: true,
    });
    render(<DiffViewer repoPath="/repo" />, { wrapper: wrap(client) });
    const gear = await gearNamed("Diff options");
    expect(screen.queryByRole("button", { name: "Unified" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Diff view mode" })).toBeNull();
    await user.click(gear);
    expect(
      await screen.findByRole("dialog", { name: "Diff options" }),
    ).toBeTruthy();
    expect(
      screen.getByText(WHITESPACE_SHEET_STAGING_NOTE.unstaged),
    ).toBeTruthy();
    expect(description(sheetBox())).toBe(
      WHITESPACE_SHEET_STAGING_NOTE.unstaged,
    );
    expect(screen.getByRole("group", { name: "Whitespace" })).toBeTruthy();
    expect(
      screen.getByRole("radiogroup", { name: "Diff display" }),
    ).toBeTruthy();
    expect(sheetBox().getAttribute("aria-checked")).toBe("false");
    await user.click(sheetBox());
    await waitFor(() =>
      expect(flips()).toEqual([{ diffHideWhitespace: true }]),
    );
    await waitFor(() =>
      expect(sheetBox().getAttribute("aria-checked")).toBe("true"),
    );
    expect(await gearNamed("Diff options, whitespace changes hidden")).toBe(
      gear,
    );
    expect(gear.querySelector(".bg-primary")).not.toBeNull();
    await user.click(sheetBox());
    await waitFor(() =>
      expect(flips()).toEqual([
        { diffHideWhitespace: true },
        { diffHideWhitespace: false },
      ]),
    );
    expect(sheetBox()).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(gear));
  });

  it("closes on an outside click, focus back on the gear", async () => {
    const user = userEvent.setup();
    render(<SurfaceHarness />, { wrapper: wrap(newClient(false)) });
    const gear = await gearNamed("Diff options");
    await user.click(gear);
    await screen.findByRole("checkbox");
    await user.click(document.body);
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    expect(gear.isConnected).toBe(true);
  });

  it("is on every DiffSurface host; a bare DiffContent gets Diff display only", async () => {
    const user = userEvent.setup();
    newClient(false);
    const client = newClient(true);
    const { unmount } = render(<SurfaceHarness />, { wrapper: wrap(client) });
    await user.click(
      await gearNamed("Diff options, whitespace changes hidden"),
    );
    expect(sheetBox().getAttribute("aria-checked")).toBe("true");
    // The staging note is the working-tree host's alone.
    for (const note of Object.values(WHITESPACE_SHEET_STAGING_NOTE))
      expect(screen.queryByText(note)).toBeNull();
    expect(sheetBox().getAttribute("aria-describedby")).toBeNull();
    for (const status of screen.queryAllByRole("status"))
      expect(status.textContent).not.toContain(WHITESPACE_ANNOUNCEMENT.hidden);
    unmount();
    render(
      <DiffContent
        filePath="x"
        data={diffOf(TEXT)}
        isPending={false}
        isError={false}
      />,
      { wrapper: wrap(client) },
    );
    // The mode is on, yet this host shows whitespace: no dot, no claim.
    const gear = await gearNamed("Diff options");
    expect(gear.querySelector(".bg-primary")).toBeNull();
    await user.click(gear);
    expect(await screen.findByRole("radio", { name: "Unified" })).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("group", { name: "Whitespace" })).toBeNull();
    for (const note of Object.values(WHITESPACE_SHEET_STAGING_NOTE))
      expect(screen.queryByText(note)).toBeNull();
  });

  it("the staged side's note names unstaging, on each arm that stages", async () => {
    const user = userEvent.setup();
    vi.mocked(gitStatus).mockResolvedValue({
      branch: { name: "main", detached: false, oid: null, upstream: null },
      entries: [{ path: "x", staged: "modified", unstaged: null }],
    } as unknown as RepoStatus);
    useUiStore.setState({
      selectedFile: { path: "x", staged: true, untracked: false },
    });
    vi.mocked(gitDiffFile).mockImplementation(async () => diffOf(TEXT));
    const client = newClient(false);
    const { unmount } = render(<DiffViewer repoPath="/repo" />, {
      wrapper: wrap(client),
    });
    await screen.findByText(/Drag across the line numbers to/);
    await user.click(await gearNamed("Diff options"));
    expect(description(await screen.findByRole("checkbox"))).toBe(
      WHITESPACE_SHEET_STAGING_NOTE.staged,
    );
    expect(
      screen.queryByText(WHITESPACE_SHEET_STAGING_NOTE.unstaged),
    ).toBeNull();
    unmount();
    // The fallback host's whitespace-only arm, whose flip off returns to
    // staging, carries the note too.
    render(<ModeHarness keep stagingSide="staged" answer={() => WS_ONLY} />, {
      wrapper: wrap(newClient(true)),
    });
    await screen.findByText(WHITESPACE_ONLY_MESSAGE);
    await user.click(
      await gearNamed("Diff options, whitespace changes hidden"),
    );
    expect(description(await screen.findByRole("checkbox"))).toBe(
      WHITESPACE_SHEET_STAGING_NOTE.staged,
    );
  });

  it("a Changes text fallback, where staging never exists, shows no staging note", async () => {
    const user = userEvent.setup();
    changes(true, () => ({
      ...stamped(diffOf(TEXT), true),
      isTruncated: true,
    }));
    await user.click(
      await gearNamed("Diff options, whitespace changes hidden"),
    );
    const box = await screen.findByRole("checkbox");
    for (const note of Object.values(WHITESPACE_SHEET_STAGING_NOTE))
      expect(screen.queryByText(note)).toBeNull();
    expect(box.getAttribute("aria-describedby")).toBeNull();
  });

  it("Space acts once, on its release, however long it is held; Enter never", async () => {
    const user = userEvent.setup();
    render(<SurfaceHarness keep />, { wrapper: wrap(newClient(false)) });
    await user.click(await gearNamed("Diff options"));
    const box = await screen.findByRole("checkbox");
    const hold = (el: HTMLElement, key: string) => {
      fireEvent.keyDown(el, { key });
      for (let i = 0; i < 3; i++) fireEvent.keyDown(el, { key, repeat: true });
    };
    for (const el of [box, radio("Split")]) {
      hold(el, "Enter");
      fireEvent.keyUp(el, { key: "Enter" });
      hold(el, " ");
    }
    expect(flips()).toEqual([]);
    expect(modeWrites()).toEqual([]);
    fireEvent.keyUp(radio("Split"), { key: " " });
    await waitFor(() => expect(modeWrites()).toEqual(["split"]));
    fireEvent.keyUp(sheetBox(), { key: " " });
    await waitFor(() =>
      expect(flips()).toEqual([
        { diffViewMode: "split" },
        { diffHideWhitespace: true },
      ]),
    );
    expect(modeWrites()).toEqual(["split"]);
  });

  it("L1: a held key's repeat never opens the closed gear; a fresh press does", async () => {
    const user = userEvent.setup();
    render(<SurfaceHarness />, { wrapper: wrap(newClient(false)) });
    const gear = await gearNamed("Diff options");
    gear.focus();
    // A cancelled keydown is what keeps the browser from activating the
    // button, so an Enter repeat must come back default-prevented.
    expect(fireEvent.keyDown(gear, { key: "Enter", repeat: true })).toBe(false);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(fireEvent.keyDown(gear, { key: "Enter" })).toBe(true);
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("checkbox")).toBeTruthy();
  });

  it("holds the checkbox while a line composer is open in the pane", async () => {
    const user = userEvent.setup();
    const info = vi.spyOn(toast, "info");
    const { container } = render(<SurfaceHarness />, {
      wrapper: wrap(newClient(false)),
    });
    const gear = await gearNamed("Diff options");
    const scroller = container.querySelector(".overflow-auto");
    const composer = document.createElement("div");
    composer.setAttribute("data-diff-line-widget", "whitespace");
    scroller?.append(composer);
    await user.click(gear);
    const held = await screen.findByRole("checkbox");
    expect(held.getAttribute("aria-disabled")).toBe("true");
    expect(held.tabIndex).toBe(0);
    expect(description(held)).toBe(WHITESPACE_COMPOSER_HELD);
    const heldLabel = screen.getByText("Hide whitespace changes");
    const heldRow = heldLabel.closest("[title]");
    expect(heldRow?.getAttribute("title")).toBe(WHITESPACE_COMPOSER_HELD);
    expect(heldRow?.contains(held)).toBe(true);
    expect(heldLabel.classList.contains("opacity-50")).toBe(true);
    await user.click(held);
    act(() => held.focus());
    await user.keyboard(" ");
    expect(flips()).toEqual([]);
    expect(held.getAttribute("aria-checked")).toBe("false");
    // The palette route still refuses with the toast.
    act(() => void dispatchAction("toggle-hide-whitespace"));
    expect(info).toHaveBeenCalledWith(WHITESPACE_COMPOSER_HELD);
    expect(flips()).toEqual([]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    composer.remove();
    await user.click(gear);
    const free = await screen.findByRole("checkbox");
    expect(free.getAttribute("aria-disabled")).toBeNull();
    await user.click(free);
    await waitFor(() =>
      expect(flips()).toEqual([{ diffHideWhitespace: true }]),
    );
  });

  /** A stand-in line composer in the pane's scroller, as the widget renders
   *  on a host with a whitespace mode. */
  const openComposer = (container: HTMLElement) => {
    const composer = document.createElement("div");
    composer.setAttribute("data-diff-line-widget", "whitespace");
    container.querySelector(".overflow-auto")?.append(composer);
    return composer;
  };

  it("holds the layout radios and the palette flip while a line composer is open", async () => {
    const user = userEvent.setup();
    const info = vi.spyOn(toast, "info");
    const { container } = render(<SurfaceHarness />, {
      wrapper: wrap(newClient(false)),
    });
    const gear = await gearNamed("Diff options");
    const composer = openComposer(container);
    // The palette route probes at fire time.
    act(() => void dispatchAction("toggle-diff-view-mode"));
    expect(info).toHaveBeenCalledWith(LAYOUT_COMPOSER_HELD);
    expect(modeWrites()).toEqual([]);
    await user.click(gear);
    const group = await screen.findByRole("radiogroup", {
      name: "Diff display",
    });
    expect(group.getAttribute("aria-readonly")).toBe("true");
    for (const name of ["Unified", "Split"] as const) {
      const held = radio(name);
      expect(held.getAttribute("data-readonly")).not.toBeNull();
      expect(description(held)).toBe(LAYOUT_COMPOSER_HELD);
      const label = screen.getByText(name);
      expect(label.closest("[title]")?.getAttribute("title")).toBe(
        LAYOUT_COMPOSER_HELD,
      );
      expect(label.classList.contains("opacity-50")).toBe(true);
    }
    await user.click(radio("Split"));
    act(() => radio("Unified").focus());
    await user.keyboard("{ArrowDown}");
    await user.keyboard(" ");
    expect(radio("Unified").getAttribute("aria-checked")).toBe("true");
    expect(modeWrites()).toEqual([]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("radiogroup")).toBeNull());
    composer.remove();
    act(() => void dispatchAction("toggle-diff-view-mode"));
    await waitFor(() => expect(modeWrites()).toEqual(["split"]));
    await user.click(gear);
    const freed = await screen.findByRole("radiogroup");
    expect(freed.getAttribute("aria-readonly")).toBeNull();
    expect(radio("Unified").getAttribute("data-readonly")).toBeNull();
    expect(description(radio("Unified"))).toBe("");
    await user.click(radio("Unified"));
    await waitFor(() => expect(modeWrites()).toEqual(["split", "unified"]));
  });

  it("a narrow pane's reason wins on Split while a composer holds the radios", async () => {
    const user = userEvent.setup();
    pane.width = SPLIT_MIN_CONTAINER_PX - 1;
    const { container } = render(<SurfaceHarness />, {
      wrapper: wrap(newClient(false)),
    });
    const gear = await gearNamed("Diff options");
    openComposer(container);
    await user.click(gear);
    const group = await screen.findByRole("radiogroup");
    expect(group.getAttribute("aria-readonly")).toBe("true");
    expect(description(radio("Split"))).toBe("Pane too narrow for split view");
    expect(description(radio("Unified"))).toBe(LAYOUT_COMPOSER_HELD);
  });

  /** A stand-in line composer outside this host, as a hidden tab's stays
   *  mounted under <Activity>: "whitespace" on a host with a whitespace mode
   *  (a commit), "layout" on a forge PR's fixed patch. */
  const openComposerElsewhere = (
    kind: "whitespace" | "layout" = "whitespace",
  ) => {
    const composer = document.createElement("div");
    composer.setAttribute("data-diff-line-widget", kind);
    document.body.append(composer);
    return composer;
  };

  /** Both palette flips refuse with their toasts, and the open sheet holds
   *  every control, the radiogroup read-only as a whole. */
  async function expectComposerHold(
    user: ReturnType<typeof userEvent.setup>,
    gear: HTMLElement,
  ) {
    const info = vi.spyOn(toast, "info");
    act(() => void dispatchAction("toggle-diff-view-mode"));
    act(() => void dispatchAction("toggle-hide-whitespace"));
    expect(info).toHaveBeenCalledWith(LAYOUT_COMPOSER_HELD);
    expect(info).toHaveBeenCalledWith(WHITESPACE_COMPOSER_HELD);
    await user.click(gear);
    const group = await screen.findByRole("radiogroup", {
      name: "Diff display",
    });
    expect(group.getAttribute("aria-readonly")).toBe("true");
    expect(sheetBox().getAttribute("aria-disabled")).toBe("true");
    expect(description(sheetBox())).toContain(WHITESPACE_COMPOSER_HELD);
    for (const name of ["Unified", "Split"] as const)
      expect(description(radio(name))).toBe(LAYOUT_COMPOSER_HELD);
    await user.click(radio("Split"));
    await user.click(sheetBox());
    expect(modeWrites()).toEqual([]);
    expect(flips()).toEqual([]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("radiogroup")).toBeNull());
  }

  it("a composer open in another view holds a DiffSurface host's flips", async () => {
    const user = userEvent.setup();
    render(<SurfaceHarness />, { wrapper: wrap(newClient(false)) });
    const gear = await gearNamed("Diff options");
    const composer = openComposerElsewhere();
    try {
      await expectComposerHold(user, gear);
    } finally {
      composer.remove();
    }
    act(() => void dispatchAction("toggle-diff-view-mode"));
    await waitFor(() => expect(modeWrites()).toEqual(["split"]));
  });

  it("a composer open in another view holds the staging host's flips", async () => {
    const user = userEvent.setup();
    changes(false, () => diffOf(TEXT));
    await screen.findByText(/Drag across the line numbers to/);
    const gear = await gearNamed("Diff options");
    const composer = openComposerElsewhere();
    try {
      await expectComposerHold(user, gear);
    } finally {
      composer.remove();
    }
    act(() => void dispatchAction("toggle-diff-view-mode"));
    await waitFor(() => expect(modeWrites()).toEqual(["split"]));
  });

  it("a PR composer elsewhere holds only the layout flips of a DiffSurface host", async () => {
    const user = userEvent.setup();
    const info = vi.spyOn(toast, "info");
    render(<SurfaceHarness />, { wrapper: wrap(newClient(false)) });
    const gear = await gearNamed("Diff options");
    const composer = openComposerElsewhere("layout");
    try {
      act(() => void dispatchAction("toggle-diff-view-mode"));
      expect(info).toHaveBeenCalledWith(LAYOUT_COMPOSER_HELD);
      expect(modeWrites()).toEqual([]);
      await user.click(gear);
      const group = await screen.findByRole("radiogroup", {
        name: "Diff display",
      });
      expect(group.getAttribute("aria-readonly")).toBe("true");
      for (const name of ["Unified", "Split"] as const)
        expect(description(radio(name))).toBe(LAYOUT_COMPOSER_HELD);
      await user.click(radio("Split"));
      expect(modeWrites()).toEqual([]);
      const box = sheetBox();
      expect(box.getAttribute("aria-disabled")).toBeNull();
      expect(description(box)).not.toContain(WHITESPACE_COMPOSER_HELD);
      await user.click(box);
      await waitFor(() =>
        expect(flips()).toEqual([{ diffHideWhitespace: true }]),
      );
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("radiogroup")).toBeNull());
      act(() => void dispatchAction("toggle-hide-whitespace"));
      await waitFor(() =>
        expect(flips()).toEqual([
          { diffHideWhitespace: true },
          { diffHideWhitespace: false },
        ]),
      );
      expect(info).not.toHaveBeenCalledWith(WHITESPACE_COMPOSER_HELD);
    } finally {
      composer.remove();
    }
  });

  it("a PR composer elsewhere never holds the staging strip's Show whitespace", async () => {
    const user = userEvent.setup();
    const info = vi.spyOn(toast, "info");
    changes(true, () => diffOf(TEXT));
    await screen.findByText(WHITESPACE_STRIP_COPY.unstaged);
    const composer = openComposerElsewhere("layout");
    try {
      await user.click(screen.getByRole("button", { name: "Show whitespace" }));
      await waitFor(() =>
        expect(flips()).toEqual([{ diffHideWhitespace: false }]),
      );
      expect(info).not.toHaveBeenCalledWith(WHITESPACE_COMPOSER_HELD);
    } finally {
      composer.remove();
    }
  });

  it("the staging strip's Show whitespace refuses while a composer is open elsewhere", async () => {
    const user = userEvent.setup();
    const info = vi.spyOn(toast, "info");
    changes(true, () => diffOf(TEXT));
    await screen.findByText(WHITESPACE_STRIP_COPY.unstaged);
    const composer = openComposerElsewhere();
    try {
      await user.click(screen.getByRole("button", { name: "Show whitespace" }));
      expect(info).toHaveBeenCalledWith(WHITESPACE_COMPOSER_HELD);
      expect(flips()).toEqual([]);
    } finally {
      composer.remove();
    }
  });

  it("the layout radios follow the preference and write the pick", async () => {
    const user = userEvent.setup();
    render(<SurfaceHarness />, { wrapper: wrap(newClient(false)) });
    await user.click(await gearNamed("Diff options"));
    await screen.findByRole("radiogroup", { name: "Diff display" });
    // The radiogroup carries the one name; no wrapping group repeats it.
    expect(screen.queryByRole("group", { name: "Diff display" })).toBeNull();
    expect(
      [...document.querySelectorAll("[aria-labelledby]")].filter(
        (el) =>
          document.getElementById(el.getAttribute("aria-labelledby") ?? "")
            ?.textContent === "Diff display",
      ),
    ).toHaveLength(1);
    expect(radio("Unified").getAttribute("aria-checked")).toBe("true");
    expect(radio("Split").getAttribute("aria-disabled")).toBeNull();
    await user.click(radio("Split"));
    await waitFor(() => expect(modeWrites()).toEqual(["split"]));
    await waitFor(() =>
      expect(radio("Split").getAttribute("aria-checked")).toBe("true"),
    );
    await user.click(radio("Unified"));
    await waitFor(() => expect(modeWrites()).toEqual(["split", "unified"]));
    expect(screen.getByRole("radiogroup")).toBeTruthy();
  });

  it("a narrow pane holds Split with its reason and writes nothing", async () => {
    const user = userEvent.setup();
    pane.width = SPLIT_MIN_CONTAINER_PX - 1;
    const client = newClient(false);
    stored = { ...stored, diffViewMode: "split" };
    client.setQueryData(settingsKeys.settings, stored);
    const { unmount } = render(<SurfaceHarness />, { wrapper: wrap(client) });
    await user.click(await gearNamed("Diff options"));
    const group = await screen.findByRole("radiogroup");
    // Unified stays a pick, so the group as a whole isn't read-only.
    expect(group.getAttribute("aria-readonly")).toBeNull();
    const split = radio("Split");
    expect(radio("Unified").getAttribute("aria-checked")).toBe("true");
    expect(split.getAttribute("aria-checked")).toBe("false");
    expect(split.getAttribute("data-readonly")).not.toBeNull();
    expect(description(split)).toBe("Pane too narrow for split view");
    // The reason hovers on the whole option, and its label dims with it.
    const splitLabel = screen.getByText("Split");
    const splitRow = splitLabel.closest("[title]");
    expect(splitRow?.getAttribute("title")).toBe(
      "Pane too narrow for split view",
    );
    expect(splitRow?.contains(split)).toBe(true);
    expect(splitLabel.classList.contains("opacity-50")).toBe(true);
    act(() => radio("Unified").focus());
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(split);
    await user.keyboard(" ");
    await user.click(split);
    await user.click(radio("Unified"));
    expect(radio("Unified").getAttribute("aria-checked")).toBe("true");
    // The palette action isn't offered while the override stands.
    expect(dispatchAction("toggle-diff-view-mode")).toBe(false);
    expect(modeWrites()).toEqual([]);
    expect(stored.diffViewMode).toBe("split");
    unmount();
    pane.width = SPLIT_MIN_CONTAINER_PX;
    render(<SurfaceHarness />, { wrapper: wrap(client) });
    await user.click(await gearNamed("Diff options"));
    await screen.findByRole("radiogroup");
    expect(radio("Split").getAttribute("aria-checked")).toBe("true");
    expect(radio("Split").getAttribute("data-readonly")).toBeNull();
    expect(screen.getByText("Split").closest("[title]")).toBeNull();
    expect(screen.getByText("Split").classList.contains("opacity-50")).toBe(
      false,
    );
  });

  for (const host of ["read-only", "staging"] as const)
    it(`the palette flips the layout on the ${host} host, never while narrow`, async () => {
      const client = newClient(false);
      if (host === "staging") {
        vi.mocked(gitDiffFile).mockImplementation(async () => diffOf(TEXT));
        render(<DiffViewer repoPath="/repo" />, { wrapper: wrap(client) });
        await screen.findByText(/Drag across the line numbers to/);
      } else {
        render(<SurfaceHarness />, { wrapper: wrap(client) });
        await gearNamed("Diff options");
      }
      act(() => void dispatchAction("toggle-diff-view-mode"));
      await waitFor(() => expect(modeWrites()).toEqual(["split"]));
      await waitFor(() =>
        expect(
          client.getQueryData<AppSettings>(settingsKeys.settings),
        ).toMatchObject({ diffViewMode: "split" }),
      );
      act(() => void dispatchAction("toggle-diff-view-mode"));
      await waitFor(() => expect(modeWrites()).toEqual(["split", "unified"]));
    });

  it("the staging host's narrow pane doesn't offer the palette flip", async () => {
    pane.width = SPLIT_MIN_CONTAINER_PX - 1;
    vi.mocked(gitDiffFile).mockImplementation(async () => diffOf(TEXT));
    render(<DiffViewer repoPath="/repo" />, {
      wrapper: wrap(newClient(false)),
    });
    await screen.findByText(/Drag across the line numbers to/);
    expect(dispatchAction("toggle-diff-view-mode")).toBe(false);
    expect(modeWrites()).toEqual([]);
  });

  it("the staging host withholds the layout flip in Markdown preview", async () => {
    vi.mocked(gitStatus).mockResolvedValue({
      branch: { name: "main", detached: false, oid: null, upstream: null },
      entries: [{ path: "x.md", staged: null, unstaged: "modified" }],
    } as unknown as RepoStatus);
    useUiStore.setState({
      selectedFile: { path: "x.md", staged: false, untracked: false },
    });
    vi.mocked(gitDiffFile).mockImplementation(async () => diffOf(TEXT, "x.md"));
    render(<DiffViewer repoPath="/repo" />, {
      wrapper: wrap(newClient(false)),
    });
    await gearNamed("Diff options");
    act(() => void dispatchAction("toggle-markdown-preview"));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Diff options" })).toBeNull(),
    );
    expect(dispatchAction("toggle-diff-view-mode")).toBe(false);
    act(() => void dispatchAction("toggle-markdown-preview"));
    await gearNamed("Diff options");
    expect(modeWrites()).toEqual([]);
    act(() => void dispatchAction("toggle-diff-view-mode"));
    await waitFor(() => expect(modeWrites()).toEqual(["split"]));
  });

  it("refuses Raw/Preview while an editor is open in the pane's rows", async () => {
    const user = userEvent.setup();
    const info = vi.spyOn(toast, "info");
    const { container } = render(
      <DiffContent
        filePath="x.md"
        repoPath="/repo"
        previewRev="HEAD"
        data={diffOf(TEXT, "x.md")}
        isPending={false}
        isError={false}
      />,
      { wrapper: wrap(newClient(false)) },
    );
    await gearNamed("Diff options");
    const composer = openComposer(container);
    const held =
      "Finish or close the comment you're writing, then switch between Raw and Preview.";
    act(() => void dispatchAction("toggle-markdown-preview"));
    expect(info).toHaveBeenCalledWith(held);
    // Both segments hold with the reason while the editor is open.
    const preview = screen.getByRole("button", { name: "Preview" });
    await waitFor(() =>
      expect(preview).toHaveAttribute("aria-disabled", "true"),
    );
    for (const name of ["Raw", "Preview"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).toHaveAccessibleDescription(held);
    }
    await user.click(preview);
    expect(info).toHaveBeenCalledTimes(1);
    expect(preview).toHaveAttribute("aria-pressed", "false");
    expect(composer.isConnected).toBe(true);
    expect(screen.getByRole("button", { name: "Diff options" })).toBeTruthy();
    composer.remove();
    await waitFor(() => expect(preview).not.toHaveAttribute("aria-disabled"));
    await user.click(preview);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Diff options" })).toBeNull(),
    );
  });

  it("a read-only host withholds the layout flip in Markdown preview", async () => {
    render(
      <DiffContent
        filePath="x.md"
        repoPath="/repo"
        previewRev="HEAD"
        data={diffOf(TEXT, "x.md")}
        isPending={false}
        isError={false}
      />,
      { wrapper: wrap(newClient(false)) },
    );
    await gearNamed("Diff options");
    act(() => void dispatchAction("toggle-markdown-preview"));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Diff options" })).toBeNull(),
    );
    expect(dispatchAction("toggle-diff-view-mode")).toBe(false);
    act(() => void dispatchAction("toggle-markdown-preview"));
    await gearNamed("Diff options");
    expect(modeWrites()).toEqual([]);
    act(() => void dispatchAction("toggle-diff-view-mode"));
    await waitFor(() => expect(modeWrites()).toEqual(["split"]));
  });

  it("a flip off from the Changes fallback's whitespace-only arm lands focus on a pane sink", async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const plain = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holdPlain = false;
    vi.mocked(gitDiffFile).mockImplementation(
      async (_repo, _path, _staged, _untracked, iw = false) => {
        if (!iw && holdPlain) await plain;
        return diffOf(iw ? "" : TEXT);
      },
    );
    const { container } = render(<DiffViewer repoPath="/repo" />, {
      wrapper: wrap(newClient(true)),
    });
    await screen.findByText(WHITESPACE_ONLY_MESSAGE);
    await user.click(
      await gearNamed("Diff options, whitespace changes hidden"),
    );
    holdPlain = true;
    expect(description(await screen.findByRole("checkbox"))).toBe(
      WHITESPACE_SHEET_STAGING_NOTE.unstaged,
    );
    await user.click(await screen.findByRole("checkbox"));
    await waitFor(() =>
      expect(flips()).toEqual([{ diffHideWhitespace: false }]),
    );
    // The plain read is pending with no placeholder: the arm, its gear and the
    // open sheet unmount, and only the pane's sink can take focus.
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    await waitFor(() => {
      const focused = document.activeElement;
      expect(focused).not.toBe(document.body);
      expect(focused?.getAttribute("tabindex")).toBe("-1");
      expect(container.contains(focused)).toBe(true);
    });
    release();
    await screen.findByText(/Drag across the line numbers to/);
  });

  it("a flip onto the staging fallback closes the sheet and keeps focus off <body>", async () => {
    const user = userEvent.setup();
    changes(false, (iw) => diffOf(iw ? "" : TEXT));
    await screen.findByText(/Drag across the line numbers to/);
    await user.click(await gearNamed("Diff options"));
    await user.click(await screen.findByRole("checkbox"));
    expect(await screen.findByText(WHITESPACE_ONLY_MESSAGE)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    expect(
      await gearNamed("Diff options, whitespace changes hidden"),
    ).toBeTruthy();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it("opening it on the staging host warms the other mode, so a flip keeps it open", async () => {
    const user = userEvent.setup();
    const { client } = changes(false, () => diffOf(TEXT));
    await screen.findByText(/Drag across the line numbers to/);
    const gear = await gearNamed("Diff options");
    expect(client.getQueryState(otherModeKey(true))).toBeUndefined();
    await user.click(gear);
    await screen.findByRole("dialog", { name: "Diff options" });
    await waitFor(() =>
      expect(client.getQueryState(otherModeKey(true))?.status).toBe("success"),
    );
    await user.click(sheetBox());
    await screen.findByText(WHITESPACE_STRIP_COPY.unstaged);
    expect(sheetBox().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("dialog", { name: "Diff options" })).toBeTruthy();
    expect(await gearNamed("Diff options, whitespace changes hidden")).toBe(
      gear,
    );
    expect(document.activeElement).toBe(sheetBox());
  });

  it("a flip before the warm-up lands closes the sheet onto a pane sink", async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(gitDiffFile).mockImplementation(
      async (_repo, _path, _staged, _untracked, iw = false) => {
        if (iw) await held;
        return diffOf(TEXT);
      },
    );
    const { container } = render(<DiffViewer repoPath="/repo" />, {
      wrapper: wrap(newClient(false)),
    });
    await screen.findByText(/Drag across the line numbers to/);
    await user.click(await gearNamed("Diff options"));
    await user.click(await screen.findByRole("checkbox"));
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    // A pane sink takes focus, never <body>.
    await waitFor(() => {
      const focused = document.activeElement;
      expect(focused).not.toBe(document.body);
      expect(focused?.getAttribute("tabindex")).toBe("-1");
      expect(container.contains(focused)).toBe(true);
    });
    release();
    await screen.findByText(WHITESPACE_STRIP_COPY.unstaged);
  });
});

describe("the whitespace-only state", () => {
  const only: FileDiff = {
    ...diffOf("", "x"),
    whitespaceOnly: true,
    whitespaceHidden: true,
  };
  it("never shows under another file's path", () => {
    const { container } = render(
      <DiffContent
        filePath="y"
        data={only}
        isPending={false}
        isError={false}
      />,
      { wrapper: wrap(newClient(true)) },
    );
    expect(screen.queryByText(WHITESPACE_ONLY_MESSAGE)).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Show whitespace" }),
    ).toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });
  it("shows for its own file", () => {
    render(
      <DiffContent
        filePath="x"
        data={only}
        isPending={false}
        isError={false}
      />,
      { wrapper: wrap(newClient(true)) },
    );
    expect(screen.getByText(WHITESPACE_ONLY_MESSAGE)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Show whitespace" }),
    ).toBeTruthy();
  });
  it("a retained whitespace-only -w answer with the mode off lands like another file's", () => {
    const { container } = render(
      <DiffContent
        filePath="x"
        data={only}
        isPending={false}
        isError={false}
        whitespaceControl
      />,
      { wrapper: wrap(newClient(false)) },
    );
    expect(screen.queryByText(WHITESPACE_ONLY_MESSAGE)).toBeNull();
    expect(screen.queryByText("No changes to show")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Show whitespace" }),
    ).toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });
  it("a retained plain answer keeps painting with the mode on", () => {
    const { container } = render(
      <DiffContent
        filePath="x"
        data={stamped(diffOf(TEXT), false)}
        isPending={false}
        isError={false}
        whitespaceControl
      />,
      { wrapper: wrap(newClient(true)) },
    );
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.textContent).toContain("target");
  });
  it("a retained -w answer with hunks keeps painting with the mode off", () => {
    const { container } = render(
      <DiffContent
        filePath="x"
        data={stamped(diffOf(TEXT), true)}
        isPending={false}
        isError={false}
        whitespaceControl
      />,
      { wrapper: wrap(newClient(false)) },
    );
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.textContent).toContain("target");
  });
  it("a whitespace host's UNSTAMPED answer renders normally with the mode on", () => {
    const { container } = render(
      <DiffContent
        filePath="x"
        data={diffOf(TEXT)}
        isPending={false}
        isError={false}
        whitespaceControl
      />,
      { wrapper: wrap(newClient(true)) },
    );
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.textContent).toContain("target");
  });
  // Whitespace-only with the mode off, so only the control gate keeps it from
  // reading as stale.
  it("a host without the control never lands a whitespace-only answer with the mode off", () => {
    const { container } = render(
      <DiffContent
        filePath="x"
        data={only}
        isPending={false}
        isError={false}
      />,
      { wrapper: wrap(newClient(false)) },
    );
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });
});

describe("the announcement", () => {
  const announced = (text: string) =>
    screen.queryAllByRole("status").filter((s) => s.textContent?.includes(text))
      .length;

  it("announces a flip once, in the staging arm's status span", async () => {
    const { client } = changes(false, () => diffOf(TEXT));
    await screen.findByText(/Drag across the line numbers to/);
    client.setQueryData(settingsKeys.settings, {
      ...stored,
      diffHideWhitespace: true,
    });
    await waitFor(() =>
      expect(announced(WHITESPACE_ANNOUNCEMENT.hidden)).toBe(1),
    );
    client.setQueryData(settingsKeys.settings, {
      ...stored,
      diffHideWhitespace: false,
    });
    await waitFor(() =>
      expect(announced(WHITESPACE_ANNOUNCEMENT.shown)).toBe(1),
    );
    expect(announced(WHITESPACE_ANNOUNCEMENT.hidden)).toBe(0);
  });

  it("L2: a flip whose diff reloads mounts the status span empty, then fills it once", async () => {
    const { client } = changes(false, () => diffOf(TEXT));
    await screen.findByText(/Drag across the line numbers to/);
    // Every text each status element held, in the order the observer saw it.
    const history = new Map<Element, string[]>();
    const record = () => {
      for (const s of screen.queryAllByRole("status")) {
        const seen = history.get(s) ?? [];
        const text = s.textContent ?? "";
        if (seen.at(-1) !== text) seen.push(text);
        history.set(s, seen);
      }
    };
    const observer = new MutationObserver(record);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    const before = new Set(screen.queryAllByRole("status"));
    act(() =>
      client.setQueryData(settingsKeys.settings, {
        ...stored,
        diffHideWhitespace: true,
      }),
    );
    await waitFor(() =>
      expect(announced(WHITESPACE_ANNOUNCEMENT.hidden)).toBe(1),
    );
    observer.disconnect();
    const [span] = screen
      .queryAllByRole("status")
      .filter((s) => s.textContent?.includes(WHITESPACE_ANNOUNCEMENT.hidden));
    // The key wasn't cached, so the arm (and its span) remounted.
    expect(before.has(span)).toBe(false);
    expect(history.get(span)).toEqual(["", WHITESPACE_ANNOUNCEMENT.hidden]);
  });

  it("announces nothing on a mount with the mode already on", async () => {
    changes(true, () => diffOf(TEXT));
    await screen.findByText(WHITESPACE_STRIP_COPY.unstaged);
    expect(announced(WHITESPACE_ANNOUNCEMENT.hidden)).toBe(0);
    expect(announced(WHITESPACE_ANNOUNCEMENT.shown)).toBe(0);
  });
});

describe("the view-diff hooks key and read by the mode", () => {
  const answer = async () => diffOf(TEXT);
  const cases = [
    [
      "useFileDiff",
      gitDiffFile,
      () => useFileDiff("/r", { path: "x", staged: false, untracked: false }),
    ],
    [
      "useSessionFileDiff",
      gitSessionFileDiff,
      () => useSessionFileDiff("/r", "x", "b", true, false),
    ],
    [
      "useCommitFileDiff",
      gitCommitFileDiff,
      () => useCommitFileDiff("/r", "h", "x"),
    ],
    [
      "useBranchFileDiff",
      gitBranchFileDiff,
      () => useBranchFileDiff("/r", "a", "b", "x"),
    ],
    [
      "useOrphanedStashFileDiff",
      gitOrphanedStashFileDiff,
      () => useOrphanedStashFileDiff("/r", "s", "x"),
    ],
  ] as const;
  for (const [name, api, hook] of cases)
    for (const hide of [true, false])
      it(`${name} with the mode ${hide ? "on" : "off"}`, async () => {
        const fn = api as unknown as Mock<() => Promise<FileDiff>>;
        fn.mockImplementation(answer);
        const client = newClient(hide);
        const { result } = renderHook(hook, { wrapper: wrap(client) });
        await waitFor(() => expect(result.current.isSuccess).toBe(true));
        expect(fn.mock.calls).toHaveLength(1);
        expect((fn.mock.calls[0] as unknown[]).at(-1)).toBe(hide);
        const keys = client
          .getQueryCache()
          .getAll()
          .map((q) => q.queryKey)
          .filter((k) => k[0] !== "settings");
        expect(keys.some((k) => k.at(-1) === hide)).toBe(true);
      });

  it("a hover prefetch warms the key the view will read", async () => {
    vi.mocked(gitCommitFileDiff).mockImplementation(answer);
    const client = newClient(true);
    const { result } = renderHook(() => usePrefetchCommitFileDiff("/r"), {
      wrapper: wrap(client),
    });
    await result.current("h", "x");
    expect(vi.mocked(gitCommitFileDiff).mock.calls[0]?.at(-1)).toBe(true);
    const keys = client
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(keys.some((k) => k.includes("h") && k.at(-1) === true)).toBe(true);
  });
});

describe("the setting", () => {
  it("stays out of the Settings screen's draft", () => {
    expect("diffHideWhitespace" in toDraft(DEFAULT_SETTINGS)).toBe(false);
  });

  it("the setter: guards, no read cancelled, field-only write, scoped restore", async () => {
    const empty = newClient(null);
    const bare = renderHook(() => useSetHideWhitespace(), {
      wrapper: wrap(empty),
    });
    bare.result.current(true);
    expect(flips()).toEqual([]);

    const client = newClient(false);
    const { result } = renderHook(() => useSetHideWhitespace(), {
      wrapper: wrap(client),
    });
    result.current(false);
    expect(flips()).toEqual([]);

    // A running settings read may be another view's refresh: the flip leaves
    // it running, and the writer's hold keeps the field when it lands.
    const observer = renderHook(() => useHideWhitespace(), {
      wrapper: wrap(client),
    });
    const settingsReads = () =>
      client.isFetching({ queryKey: settingsKeys.settings });
    let landRead: (s: AppSettings) => void = () => undefined;
    vi.mocked(loadSettings).mockImplementationOnce(
      () =>
        new Promise<AppSettings>((resolve) => {
          landRead = resolve;
        }),
    );
    void client.refetchQueries({ queryKey: settingsKeys.settings });
    expect(settingsReads()).toBe(1);
    // The write is held too, so its success re-read can't replace the read.
    let landWrite: () => void = () => undefined;
    vi.mocked(saveSettingsPatch).mockImplementationOnce(
      (patch) =>
        new Promise<AppSettings>((resolve) => {
          landWrite = () => {
            stored = { ...stored, ...patch };
            resolve(stored);
          };
        }),
    );
    const cancel = vi.spyOn(client, "cancelQueries");
    result.current(true);
    expect(cancel).not.toHaveBeenCalled();
    expect(
      client.getQueryData<AppSettings>(settingsKeys.settings)
        ?.diffHideWhitespace,
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(settingsReads()).toBe(1);
    const marker = !stored.diffFileListCollapsed;
    landRead({ ...stored, diffFileListCollapsed: marker });
    await waitFor(() =>
      expect(
        client.getQueryData<AppSettings>(settingsKeys.settings)
          ?.diffFileListCollapsed,
      ).toBe(marker),
    );
    expect(
      client.getQueryData<AppSettings>(settingsKeys.settings)
        ?.diffHideWhitespace,
    ).toBe(true);
    landWrite();
    // Exactly one write so far, so neither guarded call above wrote.
    await waitFor(() =>
      expect(flips()).toEqual([{ diffHideWhitespace: true }]),
    );
    await waitFor(() => expect(stored.diffHideWhitespace).toBe(true));
    // The write's success re-read lands before the observer leaves, so no
    // read is running under the steps below.
    await waitFor(() =>
      expect(
        client.getQueryData<AppSettings>(settingsKeys.settings)
          ?.diffFileListCollapsed,
      ).toBe(stored.diffFileListCollapsed),
    );
    await waitFor(() => expect(settingsReads()).toBe(0));
    observer.unmount();

    vi.mocked(saveSettingsPatch).mockRejectedValueOnce(new Error("disk"));
    const before = client.getQueryData<AppSettings>(settingsKeys.settings);
    result.current(false);
    // Another field written between the flip and the rejection survives the
    // rollback, which restores the whitespace field alone.
    const other = !before?.diffFileListCollapsed;
    client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
      s === undefined ? s : { ...s, diffFileListCollapsed: other },
    );
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    await waitFor(() =>
      expect(client.getQueryData<AppSettings>(settingsKeys.settings)).toEqual({
        ...before,
        diffFileListCollapsed: other,
      }),
    );

    let rejectFirst: (e: Error) => void = () => undefined;
    vi.mocked(saveSettingsPatch).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectFirst = reject;
        }),
    );
    result.current(false);
    result.current(true);
    result.current(false);
    await waitFor(() => expect(flips()).toHaveLength(5));
    await waitFor(() => expect(stored.diffHideWhitespace).toBe(false));
    rejectFirst(new Error("late"));
    await new Promise((r) => setTimeout(r, 0));
    // A superseded flip's failure toasts and restores nothing.
    expect(toastError).toHaveBeenCalledTimes(2);
    expect(
      client.getQueryData<AppSettings>(settingsKeys.settings)
        ?.diffHideWhitespace,
    ).toBe(false);
  });

  /** Holds each write until the test settles it, in flip order. */
  function heldWrites() {
    const held: {
      resolve: (s: AppSettings) => void;
      reject: (e: Error) => void;
    }[] = [];
    vi.mocked(saveSettingsPatch).mockImplementation(
      () =>
        new Promise<AppSettings>((resolve, reject) => {
          held.push({ resolve, reject });
        }),
    );
    return held;
  }

  const cached = (client: QueryClient) =>
    client.getQueryData<AppSettings>(settingsKeys.settings)?.diffHideWhitespace;

  /** Holds every settings read; `land()` answers the latest with disk, and
   *  `startedOver` keeps the cached value each read started over. */
  function heldReads(client: QueryClient) {
    let answer: (() => void) | undefined;
    const startedOver: (boolean | undefined)[] = [];
    vi.mocked(loadSettings).mockImplementation(() => {
      startedOver.push(cached(client));
      return new Promise<AppSettings>((resolve) => {
        answer = () => resolve(stored);
      });
    });
    return { land: () => answer?.(), startedOver };
  }

  // Kills: a failure that skips the restore, one that restores a superseded
  // flip's value, and one that re-reads the settings.
  it("the setter: the latest of three failing flips restores the settled value and re-reads nothing", async () => {
    const client = newClient(false);
    const held = heldWrites();
    // A mounted settings observer, so a re-read is a real settings read.
    const { result } = renderHook(
      () => ({ set: useSetHideWhitespace(), shown: useHideWhitespace() }),
      { wrapper: wrap(client) },
    );
    result.current.set(true);
    result.current.set(false);
    result.current.set(true);
    await waitFor(() => expect(held).toHaveLength(3));
    expect(cached(client)).toBe(true);

    const reads = heldReads(client);
    const before = vi.mocked(loadSettings).mock.calls.length;
    held[0]?.reject(new Error("first"));
    await new Promise((r) => setTimeout(r, 0));
    held[1]?.reject(new Error("second"));
    await new Promise((r) => setTimeout(r, 0));
    // Superseded rejections toast, but neither restore nor re-read.
    expect(toastError).toHaveBeenCalledTimes(2);
    expect(cached(client)).toBe(true);
    expect(vi.mocked(loadSettings).mock.calls.length).toBe(before);

    held[2]?.reject(new Error("third"));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(3));
    // The failure's own restore: the settled value (disk's), never the latest
    // flip's optimistic `true`.
    expect(cached(client)).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    // No settings read started over the restore or the optimistic `true`.
    expect(reads.startedOver).toEqual([]);
    expect(vi.mocked(loadSettings).mock.calls.length).toBe(before);
    expect(toastError).toHaveBeenCalledTimes(3);
    expect(result.current.shown).toBe(false);
  });

  // Kills: a failure that restores the latest call's previous value instead of
  // the settled one, which a success between the flips has moved.
  it("the setter: a latest failure whose value a success already settled restores nothing", async () => {
    const client = newClient(false);
    const held = heldWrites();
    // A mounted settings observer, so a re-read is a real settings read.
    const { result } = renderHook(
      () => ({ set: useSetHideWhitespace(), shown: useHideWhitespace() }),
      { wrapper: wrap(client) },
    );
    result.current.set(true);
    result.current.set(false);
    result.current.set(true);
    await waitFor(() => expect(held).toHaveLength(3));
    // The first write lands on disk.
    stored = { ...stored, diffHideWhitespace: true };
    held[0]?.resolve(stored);
    await new Promise((r) => setTimeout(r, 0));
    held[1]?.reject(new Error("second"));
    await new Promise((r) => setTimeout(r, 0));

    const reads = heldReads(client);
    const entry = () => client.getQueryState(settingsKeys.settings);
    const before = client.getQueryData<AppSettings>(settingsKeys.settings);
    const updatedAt = entry()?.dataUpdatedAt;
    held[2]?.reject(new Error("third"));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    // The re-read is held, so any write now is a restore. Structural sharing
    // keeps the reference of an equal copy, so the write stamp is what shows
    // the failure wrote nothing, not even the settled `true` again.
    expect(entry()?.dataUpdatedAt).toBe(updatedAt);
    expect(client.getQueryData<AppSettings>(settingsKeys.settings)).toBe(
      before,
    );
    expect(cached(client)).toBe(true);
    await act(async () => reads.land());
    expect(cached(client)).toBe(true);
    expect(result.current.shown).toBe(true);
  });

  it("the setter: a successful write advances the settled value", async () => {
    const client = newClient(false);
    const held = heldWrites();
    const { result } = renderHook(() => useSetHideWhitespace(), {
      wrapper: wrap(client),
    });
    result.current(true);
    result.current(false);
    await waitFor(() => expect(held).toHaveLength(2));

    held[0]?.resolve({ ...stored, diffHideWhitespace: true });
    // The settings chain lands writes in flip order: drain the success first.
    await new Promise((r) => setTimeout(r, 0));
    // The older success keeps the newer flip's optimistic value cached.
    expect(cached(client)).toBe(false);
    held[1]?.reject(new Error("second"));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(cached(client)).toBe(true));
  });
});

const viewOptions = () => screen.getByRole("button", { name: /Diff options/ });

describe("a flip served from the cache (Changes)", () => {
  const sink = (container: HTMLElement) =>
    container.querySelector(".relative.h-full > span[tabindex='-1']");

  it("Show whitespace keeps the staging view and lands on the pane's sink", async () => {
    const user = userEvent.setup();
    vi.mocked(gitDiffFile).mockImplementation(async () => diffOf(TEXT));
    const client = newClient(true);
    client.setQueryData(otherModeKey(false), diffOf(TEXT));
    const { container } = render(<DiffViewer repoPath="/repo" />, {
      wrapper: wrap(client),
    });
    await screen.findByText(WHITESPACE_STRIP_COPY.unstaged);
    const gear = viewOptions();
    await user.click(screen.getByRole("button", { name: "Show whitespace" }));
    await waitFor(() =>
      expect(screen.queryByText(WHITESPACE_STRIP_COPY.unstaged)).toBeNull(),
    );
    expect(gear.isConnected).toBe(true);
    expect(viewOptions()).toBe(gear);
    expect(sink(container)).not.toBeNull();
    expect(document.activeElement).toBe(sink(container));
  });

  it("a flip on with the -w answer cached keeps the view and the focus", async () => {
    vi.mocked(gitDiffFile).mockImplementation(async () => diffOf(TEXT));
    const client = newClient(false);
    client.setQueryData(otherModeKey(true), {
      ...diffOf(TEXT),
      whitespaceHidden: true,
    });
    render(<DiffViewer repoPath="/repo" />, { wrapper: wrap(client) });
    await screen.findByText(/Drag across the line numbers to/);
    const gear = viewOptions();
    act(() => gear.focus());
    act(() =>
      client.setQueryData(settingsKeys.settings, {
        ...stored,
        diffHideWhitespace: true,
      }),
    );
    await screen.findByText(WHITESPACE_STRIP_COPY.unstaged);
    expect(viewOptions()).toBe(gear);
    expect(document.activeElement).toBe(gear);
  });
});

const WS_ONLY: FileDiff = {
  ...diffOf(""),
  whitespaceOnly: true,
  whitespaceHidden: true,
};

function ModeHarness({
  keep,
  answer,
  stagingSide,
}: {
  keep: boolean;
  answer: (hide: boolean) => FileDiff | Promise<FileDiff>;
  stagingSide?: StagingSide;
}) {
  const hide = useHideWhitespace();
  const diff = useQuery({
    queryKey: ["mode-surface", hide],
    queryFn: async () => answer(hide),
    placeholderData: keep ? (prev) => prev : undefined,
  });
  return <DiffSurface filePath="x" diff={diff} stagingSide={stagingSide} />;
}

async function flipFromGear(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Diff options" }));
  await user.click(await screen.findByRole("checkbox"));
}

describe("flipping from the sheet of a read-only host", () => {
  for (const seeded of [false, true])
    it(`on into a whitespace-only file keeps the sheet open on its arm (${seeded ? "pre-seeded" : "cold"})`, async () => {
      const user = userEvent.setup();
      const client = newClient(false);
      if (seeded) client.setQueryData(["mode-surface", true], WS_ONLY);
      render(
        <ModeHarness
          keep
          answer={(hide) => (hide ? WS_ONLY : stamped(diffOf(TEXT), false))}
        />,
        { wrapper: wrap(client) },
      );
      const gear = await screen.findByRole("button", { name: "Diff options" });
      await flipFromGear(user);
      expect(await screen.findByText(WHITESPACE_ONLY_MESSAGE)).toBeTruthy();
      expect(
        screen.getByRole("button", {
          name: "Diff options, whitespace changes hidden",
        }),
      ).toBe(gear);
      const box = sheetBox();
      expect(box.getAttribute("aria-checked")).toBe("true");
      expect(document.activeElement).toBe(box);
    });

  it("off from the whitespace-only arm keeps the sheet through the blank arm", async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const plain = new Promise<void>((r) => {
      release = r;
    });
    const client = newClient(true);
    render(
      <ModeHarness
        keep
        answer={(hide) =>
          hide ? WS_ONLY : plain.then(() => stamped(diffOf(TEXT), false))
        }
      />,
      { wrapper: wrap(client) },
    );
    await screen.findByText(WHITESPACE_ONLY_MESSAGE);
    const gear = screen.getByRole("button", {
      name: "Diff options, whitespace changes hidden",
    });
    await user.click(gear);
    const box = await screen.findByRole("checkbox");
    await user.click(box);
    await waitFor(() =>
      expect(flips()).toEqual([{ diffHideWhitespace: false }]),
    );
    await waitFor(() =>
      expect(screen.queryByText(WHITESPACE_ONLY_MESSAGE)).toBeNull(),
    );
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: "Diff options" })).toBe(gear);
    expect(sheetBox()).toBe(box);
    expect(document.activeElement).toBe(box);
    // The stale answer blanks the body until the plain one lands.
    act(() => release());
    await waitFor(() =>
      expect(document.querySelector(".overflow-auto")).not.toBeNull(),
    );
    expect(screen.getByRole("button", { name: "Diff options" })).toBe(gear);
    expect(document.activeElement).toBe(box);
  });

  // A host whose read has no placeholder (the Changes fallback is one) shows
  // the limit of the mount continuity: a pending read takes the toolbar, and
  // the sheet with it, so the flip still lands but the sheet has closed.
  it("without a placeholder, the cold read closes the sheet and the flip lands", async () => {
    const user = userEvent.setup();
    render(
      <ModeHarness
        keep={false}
        answer={(hide) => stamped(diffOf(TEXT), hide)}
      />,
      { wrapper: wrap(newClient(false)) },
    );
    await flipFromGear(user);
    await screen.findByRole("button", {
      name: "Diff options, whitespace changes hidden",
    });
    expect(flips()).toEqual([{ diffHideWhitespace: true }]);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});

describe("a submodule row with the mode on", () => {
  it("mounts no gear and no strip, and reads no -w diff", async () => {
    const sub = "vendor/sub";
    const head = "b".repeat(40);
    const status = {
      branch: { name: "main", detached: false, oid: null, upstream: null },
      entries: [
        {
          path: sub,
          staged: null,
          unstaged: "modified",
          submodule: {
            commitChanged: false,
            trackedModified: false,
            untracked: true,
          },
        },
      ],
    } as unknown as RepoStatus;
    vi.mocked(gitStatus).mockResolvedValue(status);
    vi.mocked(gitDiffFile).mockImplementation(async () => diffOf(TEXT, sub));
    vi.mocked(gitSubmoduleChanges).mockResolvedValue({
      path: sub,
      staged: false,
      checkout: "ok",
      reason: null,
      branch: "main",
      detached: false,
      head,
      fromSha: head,
      toSha: head,
      rangeKnown: true,
      ahead: [],
      aheadCount: 0,
      behind: [],
      behindCount: 0,
      files: [{ path: "f0.txt", staged: null, unstaged: "untracked" }],
      filesTotal: 1,
    } as unknown as SubmoduleChanges);
    const client = newClient(true);
    client.setQueryData(repoKeys.status("/repo"), status);
    useUiStore.setState({
      selectedFile: { path: sub, staged: false, untracked: false },
    });
    render(<DiffViewer repoPath="/repo" />, { wrapper: wrap(client) });
    expect(await screen.findByText("Untracked files inside")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Diff options/ })).toBeNull();
    for (const copy of Object.values(WHITESPACE_STRIP_COPY))
      expect(screen.queryByText(copy)).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Show whitespace" }),
    ).toBeNull();
    expect(
      vi.mocked(gitDiffFile).mock.calls.some((c) => c.at(-1) === true),
    ).toBe(false);
  });
});

describe("the announcement, on then quickly off", () => {
  it("never says hidden while the mode is off", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(gitDiffFile).mockImplementation(
      async (_repo, _path, _staged, _untracked, iw = false) => {
        if (iw) await held;
        return diffOf(TEXT);
      },
    );
    const client = newClient(false);
    render(<DiffViewer repoPath="/repo" />, { wrapper: wrap(client) });
    await screen.findByText(/Drag across the line numbers to/);
    const seen: string[] = [];
    const observer = new MutationObserver(() => {
      for (const s of screen.queryAllByRole("status"))
        seen.push(s.textContent ?? "");
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    act(() =>
      client.setQueryData(settingsKeys.settings, {
        ...stored,
        diffHideWhitespace: true,
      }),
    );
    await waitFor(() =>
      expect(vi.mocked(gitDiffFile).mock.calls.some((c) => c[4] === true)).toBe(
        true,
      ),
    );
    act(() =>
      client.setQueryData(settingsKeys.settings, {
        ...stored,
        diffHideWhitespace: false,
      }),
    );
    await screen.findByText(/Drag across the line numbers to/);
    await act(async () => release());
    await act(async () => undefined);
    observer.disconnect();
    expect(seen.some((t) => t.includes(WHITESPACE_ANNOUNCEMENT.hidden))).toBe(
      false,
    );
    const statuses = screen.queryAllByRole("status");
    expect(
      statuses.some((s) =>
        s.textContent?.includes(WHITESPACE_ANNOUNCEMENT.hidden),
      ),
    ).toBe(false);
    expect(
      statuses.filter((s) =>
        s.textContent?.includes(WHITESPACE_ANNOUNCEMENT.shown),
      ).length,
    ).toBeLessThanOrEqual(1);
  });
});

describe("a mode change and the commit prefetch under the mode", () => {
  it("a -w mode-only header says its mode sentence once, above the button", () => {
    const text = "diff --git a/x b/x\nold mode 100644\nnew mode 100755\n";
    const header = classifyHeaderOnlyDiff(text);
    expect(header?.kind).toBe("mode");
    const sentence = header === null ? null : modeChangeMessage(header);
    if (sentence === null) throw new Error("no mode sentence");
    render(
      <DiffContent
        filePath="x"
        data={{ ...diffOf(text), whitespaceOnly: true, whitespaceHidden: true }}
        isPending={false}
        isError={false}
      />,
      { wrapper: wrap(newClient(true)) },
    );
    expect(screen.getByText(WHITESPACE_ONLY_MESSAGE)).toBeTruthy();
    const lines = screen.getAllByText(sentence);
    expect(lines).toHaveLength(1);
    const button = screen.getByRole("button", { name: "Show whitespace" });
    expect(
      lines[0].compareDocumentPosition(button) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  for (const hide of [true, false])
    it(`usePrefetchCommit warms the first file's diff with the mode ${hide ? "on" : "off"}`, async () => {
      vi.mocked(gitCommitDetails).mockResolvedValue({} as never);
      vi.mocked(gitCommitFiles).mockResolvedValue([{ path: "x" }] as never);
      vi.mocked(gitCommitFileDiff).mockImplementation(async () => diffOf(TEXT));
      const client = newClient(hide);
      const { result } = renderHook(() => usePrefetchCommit("/r", false), {
        wrapper: wrap(client),
      });
      await result.current("h");
      await waitFor(() =>
        expect(vi.mocked(gitCommitFileDiff).mock.calls[0]?.at(-1)).toBe(hide),
      );
      expect(
        client
          .getQueryCache()
          .getAll()
          .some((q) => q.queryKey.includes("h") && q.queryKey.at(-1) === hide),
      ).toBe(true);
    });
});

describe("the layout action off a laid-out diff", () => {
  it("is withheld on a read-only host's whitespace-only arm", async () => {
    render(<ModeHarness keep answer={() => WS_ONLY} />, {
      wrapper: wrap(newClient(true)),
    });
    await screen.findByText(WHITESPACE_ONLY_MESSAGE);
    expect(dispatchAction("toggle-diff-view-mode")).toBe(false);
    expect(modeWrites()).toEqual([]);
  });

  it("is withheld on the Changes fallback's whitespace-only arm", async () => {
    changes(true, (iw) => diffOf(iw ? "" : TEXT));
    await screen.findByText(WHITESPACE_ONLY_MESSAGE);
    expect(dispatchAction("toggle-diff-view-mode")).toBe(false);
    expect(modeWrites()).toEqual([]);
  });

  it("the Changes text fallback's DiffContent registration answers the palette", async () => {
    changes(false, () => ({
      ...stamped(diffOf(TEXT), false),
      isTruncated: true,
    }));
    await gearNamed("Diff options");
    act(() => void dispatchAction("toggle-diff-view-mode"));
    await waitFor(() => expect(modeWrites()).toEqual(["split"]));
    await waitFor(() => expect(stored.diffViewMode).toBe("split"));
    expect(modeWrites()).toEqual(["split"]);
  });
});

describe("an agent transcript's inline diff", () => {
  /** An edit step answering `answer` per read, opened, with the mode `hide`. */
  async function openStep(
    user: ReturnType<typeof userEvent.setup>,
    answer: (iw: boolean) => FileDiff,
    hide = true,
  ) {
    vi.mocked(gitSessionFileDiff).mockImplementation(
      async (...args: unknown[]) => answer(args.at(-1) === true),
    );
    render(
      <AgentTranscript
        segments={[{ type: "tool", tool: "edit", target: "/repo/x" }]}
        baseDir="/repo"
        editDiffBase="b"
      />,
      { wrapper: wrap(newClient(hide)) },
    );
    await user.click(screen.getByRole("button", { expanded: false }));
  }
  const whitespaceOnly = (iw: boolean) => diffOf(iw ? "" : TEXT);
  const content = () => diffOf(TEXT);
  const host = () => document.querySelector("[data-transcript-diff]");

  it("says whitespace is hidden above a diff with content, and only then", async () => {
    const user = userEvent.setup();
    await openStep(user, content);
    const note = await screen.findByText(WHITESPACE_HIDDEN_NOTE, {
      exact: false,
    });
    expect(note.textContent).toBe(
      `${WHITESPACE_HIDDEN_NOTE} ${SHOW_WHITESPACE_LABEL}`,
    );
    expect(
      within(note).getByRole("button", { name: SHOW_WHITESPACE_LABEL }),
    ).toBeTruthy();
    const scroller = host()?.querySelector(".max-h-96");
    expect(scroller?.contains(note)).toBe(false);
    expect(
      note.compareDocumentPosition(scroller as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("adds nothing with the mode off", async () => {
    const user = userEvent.setup();
    await openStep(user, content, false);
    await waitFor(() =>
      expect(vi.mocked(gitSessionFileDiff)).toHaveBeenCalled(),
    );
    await waitFor(() =>
      expect(host()?.querySelector(".max-h-96 p")).toBeNull(),
    );
    expect(screen.queryByText(WHITESPACE_HIDDEN_NOTE, { exact: false })).toBe(
      null,
    );
    expect(screen.queryByRole("button", { name: SHOW_WHITESPACE_LABEL })).toBe(
      null,
    );
  });

  it.each([
    ["binary", () => ({ ...diffOf(""), isBinary: true }), /Binary file/],
    ["empty", () => diffOf(""), /No changes to show/],
    [
      "header-only",
      () => diffOf("diff --git a/x b/x\nold mode 100644\nnew mode 100755\n"),
      /now executable/,
    ],
    ["whitespace-only", whitespaceOnly, new RegExp(WHITESPACE_ONLY_MESSAGE)],
  ] as const)("the %s arm carries no hidden note", async (_, answer, arm) => {
    const user = userEvent.setup();
    await openStep(user, answer);
    await screen.findByText(arm);
    expect(screen.queryByText(WHITESPACE_HIDDEN_NOTE, { exact: false })).toBe(
      null,
    );
  });

  it.each([
    ["the hidden note's", content],
    ["the whitespace-only arm's", whitespaceOnly],
  ] as const)(
    "%s Show whitespace flips with focus on the host",
    async (_, answer) => {
      const user = userEvent.setup();
      await openStep(user, answer);
      const show = await screen.findByRole("button", {
        name: SHOW_WHITESPACE_LABEL,
      });
      await user.click(show);
      await waitFor(() =>
        expect(flips()).toEqual([{ diffHideWhitespace: false }]),
      );
      expect(document.activeElement).toBe(host());
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: SHOW_WHITESPACE_LABEL }),
        ).toBeNull(),
      );
      expect(document.activeElement).toBe(host());
    },
  );

  it.each([
    ["the hidden note's", content],
    ["the whitespace-only arm's", whitespaceOnly],
  ] as const)(
    "%s Show whitespace refuses while a composer on a whitespace diff is open",
    async (_, answer) => {
      const user = userEvent.setup();
      const info = vi.spyOn(toast, "info");
      await openStep(user, answer);
      const show = await screen.findByRole("button", {
        name: SHOW_WHITESPACE_LABEL,
      });
      const composer = document.createElement("div");
      composer.setAttribute("data-diff-line-widget", "whitespace");
      document.body.append(composer);
      try {
        await user.click(show);
        expect(info).toHaveBeenCalledWith(WHITESPACE_COMPOSER_HELD);
        expect(flips()).toEqual([]);
      } finally {
        composer.remove();
      }
    },
  );

  it.each([
    ["the hidden note's", content],
    ["the whitespace-only arm's", whitespaceOnly],
  ] as const)(
    "%s Show whitespace flips past a composer on a PR's fixed patch",
    async (_, answer) => {
      const user = userEvent.setup();
      const info = vi.spyOn(toast, "info");
      await openStep(user, answer);
      const show = await screen.findByRole("button", {
        name: SHOW_WHITESPACE_LABEL,
      });
      const composer = document.createElement("div");
      composer.setAttribute("data-diff-line-widget", "layout");
      document.body.append(composer);
      try {
        await user.click(show);
        await waitFor(() =>
          expect(flips()).toEqual([{ diffHideWhitespace: false }]),
        );
        expect(info).not.toHaveBeenCalledWith(WHITESPACE_COMPOSER_HELD);
      } finally {
        composer.remove();
      }
    },
  );

  // Each mode's read draws its own rows: `hiddenrow` under -w, `shownrow` off.
  const modeText = (word: string) =>
    "diff --git a/x b/x\nindex 1111aaa..2222bbb 100644\n--- a/x\n+++ b/x\n" +
    `@@ -1 +1 @@\n-${word} old\n+${word} new\n`;
  /** A read gated per mode: each answers once its gate opens. */
  function gatedReads() {
    const gates = new Map<boolean, () => void>();
    const opened = new Map<boolean, Promise<void>>();
    for (const iw of [true, false])
      opened.set(
        iw,
        new Promise<void>((resolve) => {
          gates.set(iw, resolve);
        }),
      );
    vi.mocked(gitSessionFileDiff).mockImplementation(
      async (...args: unknown[]) => {
        const iw = args.at(-1) === true;
        await opened.get(iw);
        return diffOf(modeText(iw ? "hiddenrow" : "shownrow"));
      },
    );
    return (iw: boolean) => act(() => gates.get(iw)?.());
  }
  /** What a painted frame shows wrong: a loading line, no rows or both, or a
   *  hidden note that disagrees with the rows under it. */
  const paintedWrong = () => {
    const rows = host()?.querySelector(".max-h-96")?.textContent ?? "";
    if (rows.includes("Loading diff")) return "loading";
    const hidden = rows.includes("hiddenrow");
    if (hidden === rows.includes("shownrow"))
      return `rows: ${hidden ? "both" : "none"}`;
    const note =
      screen.queryByText(WHITESPACE_HIDDEN_NOTE, { exact: false }) !== null;
    if (hidden === note) return null;
    return note ? "note over the shown rows" : "hidden rows without the note";
  };
  /** Every state still painted once its task's microtasks drained. */
  const watchPainted = () => {
    const painted: string[] = [];
    const observer = new MutationObserver(() => {
      let hops = 0;
      const atTaskEnd = () => {
        if (++hops < 2000) {
          queueMicrotask(atTaskEnd);
          return;
        }
        const bad = paintedWrong();
        if (bad !== null) painted.push(bad);
      };
      queueMicrotask(atTaskEnd);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
    return { painted, stop: () => observer.disconnect() };
  };
  /** Opens the step with the mode on and its -w rows painted. */
  async function openHidden(user: ReturnType<typeof userEvent.setup>) {
    const release = gatedReads();
    const client = newClient(true);
    render(
      <AgentTranscript
        segments={[{ type: "tool", tool: "edit", target: "/repo/x" }]}
        baseDir="/repo"
        editDiffBase="b"
      />,
      { wrapper: wrap(client) },
    );
    await user.click(screen.getByRole("button", { expanded: false }));
    return { client, release };
  }
  const settled = () => act(() => new Promise((r) => setTimeout(r, 50)));

  it("a flip to an uncached mode keeps the step's rows and note until its read lands; a first open loads", async () => {
    const user = userEvent.setup();
    const { release } = await openHidden(user);
    expect(await screen.findByText("Loading diff…")).toBeTruthy();
    release(true);
    await waitFor(() => expect(paintedWrong()).toBeNull());
    const watch = watchPainted();
    await user.click(
      await screen.findByRole("button", { name: SHOW_WHITESPACE_LABEL }),
    );
    await waitFor(() =>
      expect(flips()).toEqual([{ diffHideWhitespace: false }]),
    );
    await waitFor(() =>
      expect(vi.mocked(gitSessionFileDiff).mock.calls.at(-1)?.at(-1)).toBe(
        false,
      ),
    );
    await settled();
    expect(paintedWrong()).toBeNull();
    expect(
      screen.queryByText(WHITESPACE_HIDDEN_NOTE, { exact: false }),
    ).not.toBeNull();
    release(false);
    await waitFor(() =>
      expect(host()?.querySelector(".max-h-96")?.textContent).toContain(
        "shownrow",
      ),
    );
    await settled();
    watch.stop();
    expect(watch.painted).toEqual([]);
    expect(paintedWrong()).toBeNull();
  });

  it("a flip served from the cache changes the rows and the note in one commit", async () => {
    const user = userEvent.setup();
    const { client, release } = await openHidden(user);
    release(true);
    release(false);
    await user.click(
      await screen.findByRole("button", { name: SHOW_WHITESPACE_LABEL }),
    );
    await waitFor(() =>
      expect(host()?.querySelector(".max-h-96")?.textContent).toContain(
        "shownrow",
      ),
    );
    // Both modes are cached now: back on, then Show whitespace again.
    const watch = watchPainted();
    stored = { ...stored, diffHideWhitespace: true };
    act(() => client.setQueryData(settingsKeys.settings, stored));
    await waitFor(() =>
      expect(host()?.querySelector(".max-h-96")?.textContent).toContain(
        "hiddenrow",
      ),
    );
    await settled();
    await user.click(
      await screen.findByRole("button", { name: SHOW_WHITESPACE_LABEL }),
    );
    await waitFor(() =>
      expect(host()?.querySelector(".max-h-96")?.textContent).toContain(
        "shownrow",
      ),
    );
    await settled();
    watch.stop();
    expect(watch.painted).toEqual([]);
    expect(paintedWrong()).toBeNull();
  });
});

/** A stand-in for an editor marked inside (or outside) a diff anchor row. */
function standIn(marker: string, anchor: "layout" | "whitespace" | null) {
  const editor = document.createElement("div");
  editor.setAttribute(
    marker,
    marker === "data-diff-line-widget" ? "layout" : "",
  );
  if (anchor === null) {
    document.body.append(editor);
    return editor;
  }
  const row = document.createElement("div");
  row.setAttribute("data-diff-anchor", anchor);
  row.append(editor);
  document.body.append(row);
  return row;
}

describe("the in-diff editor probe", () => {
  it.each([
    ["a line composer", "data-diff-line-widget", null],
    ["a comment edit in a layout row", "data-thread-editing", "layout"],
    ["a comment edit in a whitespace row", "data-thread-editing", "whitespace"],
    ["a reply or draft edit in a layout row", "data-diff-editor", "layout"],
    [
      "a reply or draft edit in a whitespace row",
      "data-diff-editor",
      "whitespace",
    ],
  ] as const)("counts %s, and stops once it closes", (_, marker, anchor) => {
    const node = standIn(marker, anchor);
    try {
      expect(diffEditorOpen()).toBe(true);
      expect(diffEditorOpen(document)).toBe(true);
      expect(lineComposerOpen()).toBe(true);
    } finally {
      node.remove();
    }
    expect(diffEditorOpen()).toBe(false);
    expect(lineComposerOpen()).toBe(false);
  });

  it.each(["data-thread-editing", "data-diff-editor"])(
    "never counts %s outside any diff anchor",
    (marker) => {
      const node = standIn(marker, null);
      try {
        expect(diffEditorOpen()).toBe(false);
        expect(lineComposerOpen()).toBe(false);
      } finally {
        node.remove();
      }
    },
  );

  it("answers for its own root only, and while either of two editors is open", () => {
    const one = standIn("data-diff-editor", "layout");
    const two = standIn("data-thread-editing", "layout");
    const other = document.createElement("div");
    document.body.append(other);
    try {
      expect(diffEditorOpen(one)).toBe(true);
      expect(diffEditorOpen(other)).toBe(false);
      one.remove();
      expect(lineComposerOpen()).toBe(true);
      two.remove();
      expect(lineComposerOpen()).toBe(false);
    } finally {
      for (const n of [one, two, other]) n.remove();
    }
  });

  it("leaves the whitespace probe as it was over layout rows", () => {
    for (const marker of ["data-thread-editing", "data-diff-editor"]) {
      const node = standIn(marker, "layout");
      try {
        expect(whitespaceComposerOpen()).toBe(false);
      } finally {
        node.remove();
      }
    }
    // A listed comment's edit sits in no anchor row: its row is pinned to the
    // list, so no flip waits on it.
    const editing = document.createElement("div");
    editing.setAttribute("data-thread-editing", "");
    document.body.append(editing);
    try {
      expect(whitespaceComposerOpen()).toBe(false);
    } finally {
      editing.remove();
    }
  });
});

describe("an editor open in a diff anchor holds the layout writers", () => {
  it.each([
    ["a reply or draft edit", "data-diff-editor", "layout"],
    ["a reply or draft edit", "data-diff-editor", "whitespace"],
    ["a comment edit", "data-thread-editing", "layout"],
    ["a comment edit", "data-thread-editing", "whitespace"],
  ] as const)(
    "%s in a %s row holds the palette flip and the radios",
    async (_, marker, anchor) => {
      const user = userEvent.setup();
      const info = vi.spyOn(toast, "info");
      render(<SurfaceHarness />, { wrapper: wrap(newClient(false)) });
      const gear = await gearNamed("Diff options");
      const node = standIn(marker, anchor);
      try {
        act(() => void dispatchAction("toggle-diff-view-mode"));
        expect(info).toHaveBeenCalledWith(LAYOUT_COMPOSER_HELD);
        expect(modeWrites()).toEqual([]);
        await user.click(gear);
        const group = await screen.findByRole("radiogroup", {
          name: "Diff display",
        });
        expect(group.getAttribute("aria-readonly")).toBe("true");
        for (const name of ["Unified", "Split"] as const)
          expect(description(radio(name))).toBe(LAYOUT_COMPOSER_HELD);
        await user.click(radio("Split"));
        expect(modeWrites()).toEqual([]);
        await user.keyboard("{Escape}");
        await waitFor(() =>
          expect(screen.queryByRole("radiogroup")).toBeNull(),
        );
      } finally {
        node.remove();
      }
      act(() => void dispatchAction("toggle-diff-view-mode"));
      await waitFor(() => expect(modeWrites()).toEqual(["split"]));
    },
  );

  it("a layout row's editor leaves the whitespace checkbox free", async () => {
    const user = userEvent.setup();
    render(<SurfaceHarness />, { wrapper: wrap(newClient(false)) });
    const gear = await gearNamed("Diff options");
    const node = standIn("data-diff-editor", "layout");
    try {
      await user.click(gear);
      const box = await screen.findByRole("checkbox");
      expect(box.getAttribute("aria-disabled")).toBeNull();
      await user.click(box);
      await waitFor(() =>
        expect(flips()).toEqual([{ diffHideWhitespace: true }]),
      );
    } finally {
      node.remove();
    }
  });
});

describe("the view mode writer", () => {
  // Kills: a whole-snapshot save of the view mode, a failure that keeps the
  // refused mode cached, and one that re-reads the settings.
  it("flips only diffViewMode and restores it when the write fails", async () => {
    const client = newClient(false);
    const { result } = renderHook(() => useDiffViewMode(false), {
      wrapper: wrap(client),
    });
    vi.mocked(saveSettingsPatch).mockRejectedValueOnce(new Error("disk"));
    // Any settings read never lands, so unified comes back by the restore.
    const startedOver: (string | undefined)[] = [];
    vi.mocked(loadSettings).mockImplementation(() => {
      startedOver.push(
        client.getQueryData<AppSettings>(settingsKeys.settings)?.diffViewMode,
      );
      return new Promise(() => undefined);
    });
    act(() => {
      result.current.write("split");
    });
    expect(
      client.getQueryData<AppSettings>(settingsKeys.settings)?.diffViewMode,
    ).toBe("split");
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(flips()).toEqual([{ diffViewMode: "split" }]);
    expect(saveSettingsMerged).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.effective).toBe("unified"));
    expect(
      client.getQueryData<AppSettings>(settingsKeys.settings)?.diffViewMode,
    ).toBe("unified");
    expect(startedOver).toEqual([]);
  });
});
