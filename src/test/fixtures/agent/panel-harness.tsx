// Draws the side panel over the real store, the real diff and git reads that answer what a
// test says. A test file mocks the modules itself (see `panel-fakes.ts`).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import { expect } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import type { Turn } from "@/features/agent/contract";
import {
  type PanelTab,
  type PanelTarget,
  SidePanel,
} from "@/features/agent/panel/SidePanel";
import { usePanelStore } from "@/features/agent/panel/store";
import { useAgentStore } from "@/features/agent/store";
import { useGoneFolders } from "@/features/agent/store/folders";
import type { DraftComment } from "@/features/agent/store/types";
import { TabPanel } from "@/features/repository/TabPanel";
import type { FileDiff, RangeFile } from "@/lib/git/types";
import type { AppSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { git, paneWidth, reads } from "./panel-fakes";
import { file, HEAD, patch, type session, status } from "./panel-sessions";
import { clearStorage } from "./storage";
import { REPO } from "./summaries";

// jsdom lays nothing out, so it has none.
Element.prototype.scrollIntoView ??= () => undefined;

export const PATH = "src/cart.ts";
export const LINES = [
  " export function total(a, b) {",
  "-  return a - b;",
  "+  const sum = a + b;",
  "+  return sum;",
  " }",
  " export default total;",
];
export const TEXT = patch(PATH, LINES);

export const diffOf = (
  path: string,
  text: string,
  change: Partial<FileDiff> = {},
): FileDiff => ({
  filePath: path,
  isBinary: false,
  isTruncated: false,
  text,
  ...change,
});

let client: QueryClient;

/** An empty page: no session, one changed file, a clean folder. */
export function resetPanel(settings: Partial<AppSettings> = {}) {
  clearStorage();
  usePanelStore.setState({ sessions: {} });
  useGoneFolders.setState({ paths: new Set() });
  // One left open by the last test, and its close.
  useConfirm.setState((s) => ({
    request: null,
    closesCompleted: s.closesCompleted + 1,
  }));
  useAgentStore.setState({
    summaries: {},
    open: {},
    openErrors: {},
    busy: {},
    drafts: {},
    listState: "ready",
  });
  useUiStore.setState({
    repoPath: REPO,
    repoName: "shop",
    repoTab: "agent",
    view: "repo",
  });
  paneWidth.set(470);
  Object.assign(reads, { files: [], diff: [] });
  for (const read of Object.values(git)) read.mockReset();
  answerFiles([file(PATH)]);
  git.gitRangeFileDiff.mockImplementation(
    async (_dir: string, _from: string, _to: string | null, path: string) =>
      diffOf(path, path === PATH ? TEXT : patch(path, ["-old", "+new line"])),
  );
  git.gitStatus.mockResolvedValue(status(HEAD));
  git.gitObjectsPresent.mockResolvedValue(true);
  git.pathIsDir.mockResolvedValue(true);
  // No whole files: the diff builds from its hunks alone.
  git.gitFileBase64.mockResolvedValue(null);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
  });
  client.setQueryData(settingsKeys.settings, {
    ...DEFAULT_SETTINGS,
    diffViewMode: "unified",
    ...settings,
  });
}

export const answerFiles = (files: RangeFile[]) =>
  git.gitRangeFiles.mockResolvedValue(files);

export const put = (...all: ReturnType<typeof session>[]) =>
  act(() =>
    useAgentStore.setState((s) => ({
      summaries: {
        ...s.summaries,
        ...Object.fromEntries(all.map((one) => [one.summary.id, one.summary])),
      },
      open: {
        ...s.open,
        ...Object.fromEntries(all.map((one) => [one.summary.id, one.snapshot])),
      },
    })),
  );

export const putTurns = (id: string, turns: Turn[]) =>
  act(() =>
    useAgentStore.setState((s) => ({
      open: { ...s.open, [id]: { ...s.open[id], turns } },
    })),
  );

export const drafted = (id: string): DraftComment[] =>
  useAgentStore.getState().drafts[id]?.comments ?? [];

export const putComments = (id: string, comments: DraftComment[]) =>
  act(() => useAgentStore.getState().setDraft(id, { comments }));

interface Shown {
  id: string;
  tab: PanelTab;
  target?: PanelTarget;
  closed?: boolean;
  /** Puts the panel in a repository tab: true shows that tab, false hides it. */
  active?: boolean;
}
let steer: (change: Partial<Shown>) => void = () => undefined;
/** Changes what the screen around the panel passes it. */
export const show = (change: Partial<Shown>) => act(async () => steer(change));

function Screen({ first, hideTabs }: { first: Shown; hideTabs: boolean }) {
  const [shown, setShown] = useState(first);
  steer = (change) => setShown((now) => ({ ...now, ...change }));
  const panel = shown.closed ? null : (
    <SidePanel
      sessionId={shown.id}
      tab={shown.tab}
      onTabChange={(tab) => setShown((now) => ({ ...now, tab }))}
      target={shown.target}
      maximized={false}
      onToggleMaximized={() => undefined}
      onClose={() => setShown((now) => ({ ...now, closed: true }))}
      hideTabs={hideTabs}
      renderStep={(step, turnId) => (
        <p data-testid="step">{`${step.id} in ${turnId}`}</p>
      )}
    />
  );
  return (
    <>
      <button type="button">outside</button>
      {shown.active === undefined ? (
        panel
      ) : (
        <TabPanel active={shown.active}>{panel}</TabPanel>
      )}
    </>
  );
}

export function draw(
  id: string,
  {
    strict = false,
    hideTabs = false,
    ...first
  }: Partial<Shown> & { strict?: boolean; hideTabs?: boolean } = {},
) {
  const user = userEvent.setup();
  const page = (
    <QueryClientProvider client={client}>
      <Screen first={{ id, tab: "changes", ...first }} hideTabs={hideTabs} />
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
  return { user, ...render(strict ? <StrictMode>{page}</StrictMode> : page) };
}

/** Lets a deferred build, its rows and what they report come up. */
export const settle = (ms = 30) =>
  act(() => new Promise((resolve) => setTimeout(resolve, ms)));

/** The diff's own chunk, so the first test doesn't wait for it. */
export async function loadDiff() {
  await import("@/features/diff/DiffSurface");
}

/** The diff's shown rows, once there are some. */
export async function diffRows(path = PATH) {
  await waitFor(() => {
    const box = document.querySelector(`[data-panel-diff="${path}"]`);
    expect(box?.querySelectorAll("tr[data-line]").length).toBeGreaterThan(0);
  });
  await settle();
}

export const fileRows = () =>
  [...document.querySelectorAll<HTMLElement>("[data-path]")].map(
    (row) => row.dataset.path,
  );
export const fileRow = (path: string) =>
  document.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`);
export const openFile = () =>
  document.querySelector<HTMLElement>("[data-path][aria-current]")?.dataset
    .path;

export const scopeButton = () =>
  screen.getByRole("button", { name: /^Changes shown:/ });
export const shownScope = () =>
  scopeButton().textContent?.replace("Changes shown: ", "");

export async function pickScope(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
) {
  await user.click(scopeButton());
  await user.click(await screen.findByRole("menuitemradio", { name }));
}
