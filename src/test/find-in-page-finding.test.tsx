import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { FindingDetailView } from "@/features/security-findings/FindingDetailView";
import {
  dispatchAction,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// One object per state, so a render never re-derives from a fresh read.
const reads = vi.hoisted(() => {
  const idle = {
    data: undefined,
    isPending: false,
    isError: false,
    isPaused: false,
    isFetching: false,
    refetch: () => undefined,
  };
  return {
    listeners: new Set<() => void>(),
    idle,
    alerts: idle as Record<string, unknown>,
    codeScanning: idle as Record<string, unknown>,
  };
});

function live(pick: () => Record<string, unknown>) {
  return () =>
    useSyncExternalStore((l) => {
      reads.listeners.add(l);
      return () => reads.listeners.delete(l);
    }, pick);
}

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: { provider: "github" } }),
  forgeReady: () => true,
  forgeSupports: () => true,
}));
vi.mock("@/lib/github/security-findings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/security-findings")>()),
  useDependabotAlerts: live(() => reads.alerts),
  useCodeScanningAlerts: live(() => reads.codeScanning),
  useSecretScanningAlerts: () => reads.idle,
  useRepoAdvisories: () => reads.idle,
}));
vi.mock("@/lib/gitlab/security-findings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/gitlab/security-findings")>()),
  useGitLabFindings: () => reads.idle,
}));
vi.mock("@/lib/bitbucket/security-findings", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/bitbucket/security-findings")
  >()),
  useBitbucketFindings: () => reads.idle,
}));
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
// Windows off, so the native find-key guard never prevents a watched chord.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return false;
  },
}));

const ALERT = {
  number: 1,
  state: "open",
  summary: "Prototype unicorn in parser",
  ghsaId: "GHSA-aaaa-bbbb-cccc",
  cveId: null,
  severity: "high",
  htmlUrl: "",
  packageName: "parser",
  ecosystem: "npm",
  scope: null,
  relationship: null,
  manifestPath: "package.json",
  cvssScore: null,
  cvss: [],
  vulnerableVersionRange: null,
  firstPatchedVersion: null,
  cwes: [],
  createdAt: "",
  description: "The zebra parser trusts its input.",
  references: [],
};

const CODE_ALERT = {
  number: 2,
  state: "open",
  ruleId: "js/zebra",
  ruleName: "Zebra rule",
  severity: "error",
  securitySeverity: null,
  toolName: "CodeQL",
  toolVersion: null,
  htmlUrl: "",
  description: "The zebra rule fired.",
  path: null,
  startLine: null,
  createdAt: "",
};

const loaded = (data: unknown) => ({ ...reads.idle, data });

function set(next: Partial<Pick<typeof reads, "alerts" | "codeScanning">>) {
  Object.assign(reads, next);
  for (const l of reads.listeners) l();
}

const painted: string[][] = [];

/** A live list-filter handler, as the app's list panes mount: with it, no
 *  document fallback opens find, so only the pane arm can. */
const filterFocused = vi.fn();

function Host({ active = true }: { active?: boolean }) {
  useHotkeysListener();
  useHotkeyAction("focus-filter", filterFocused);
  return <FindingDetailView repoPath="C:/repo" active={active} />;
}

function renderView() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const field = () => screen.getByRole("textbox", { name: "Find" });
const lastPaint = () => painted.at(-1) ?? [];
const openByAction = () =>
  act(() => {
    dispatchAction("find-in-page");
  });

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ selectedFinding: { type: "alert", number: 1 } });
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(highlightsSupported).mockReturnValue(true);
  painted.length = 0;
  filterFocused.mockClear();
  setPainterForTests(() => ({
    paint: (all) => painted.push(all.map((r) => r.toString())),
    clear: vi.fn(),
  }));
  set({
    alerts: loaded({ alerts: [ALERT] }),
    codeScanning: loaded({ alerts: [CODE_ALERT] }),
  });
});

afterEach(() => {
  resetFindStoreForTests();
  setPainterForTests(null);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("find in a finding's description", () => {
  it("the row sits between the header and the scroller, inside the host div", () => {
    renderView();
    openByAction();
    const row = bar()?.parentElement as HTMLElement;
    const heading = screen.getByRole("heading", {
      name: "Prototype unicorn in parser",
    });
    expect(row.previousElementSibling?.contains(heading)).toBe(true);
    expect(row.nextElementSibling?.textContent).toContain("zebra parser");
    const host = heading.closest('[tabindex="-1"]') as HTMLElement;
    expect(host.contains(row)).toBe(true);
  });

  it("the action and the chord in the pane open it; the description paints", async () => {
    const user = renderView();
    await user.click(screen.getByText("The zebra parser trusts its input."));
    await user.keyboard("{Control>}f{/Control}");
    expect(bar()).not.toBeNull();
    expect(filterFocused).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field());
    await user.type(field(), "zebra");
    expect(lastPaint()).toEqual(["zebra"]);
  });

  it("the finding's title is not searched", async () => {
    const user = renderView();
    openByAction();
    await user.type(field(), "unicorn");
    expect(lastPaint()).toEqual([]);
  });

  it("a code-scanning finding opens nothing", () => {
    useUiStore.setState({
      selectedFinding: { type: "codeScanning", number: 2 },
    });
    renderView();
    screen.getByText("Zebra rule");
    openByAction();
    expect(bar()).toBeNull();
  });

  it("the skeleton opens nothing", () => {
    set({ alerts: { ...reads.idle, isPending: true, isFetching: true } });
    renderView();
    openByAction();
    // The skeleton draws no row, so the load shows whether that press opened.
    act(() => set({ alerts: loaded({ alerts: [ALERT] }) }));
    screen.getByText("The zebra parser trusts its input.");
    expect(bar()).toBeNull();
  });

  it("the detail unloading while the field has focus lands focus on the host div", () => {
    renderView();
    openByAction();
    expect(document.activeElement).toBe(field());
    const host = bar()?.closest('[tabindex="-1"]') as HTMLElement;
    act(() =>
      set({ alerts: { ...reads.idle, isPending: true, isFetching: true } }),
    );
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(host);
  });

  it("Retry lands focus on the host div, the find pane root", async () => {
    const pending = { ...reads.idle, isPending: true, isFetching: true };
    set({
      alerts: {
        ...reads.idle,
        isError: true,
        refetch: () => set({ alerts: pending }),
      },
    });
    const user = renderView();
    const retry = screen.getByRole("button", { name: "Retry" });
    const host = retry.closest('[tabindex="-1"]') as HTMLElement;
    await user.click(retry);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(document.activeElement).toBe(host);
    // The same node becomes the loaded finding's pane root.
    act(() => set({ alerts: loaded({ alerts: [ALERT] }) }));
    openByAction();
    expect(host.contains(bar())).toBe(true);
  });
});
