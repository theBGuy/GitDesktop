import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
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
import { DebugJobDialog } from "@/features/actions/DebugJobDialog";
import { forgeJobLogs, type RunJob } from "@/lib/github/actions";
import { DEFAULT_SETTINGS, loadSettings } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import { unmockedCommands } from "./setup";

// Debug with AI opens on Close every time: neither a running analysis's Cancel
// nor a link in a finished diagnosis is armed or previewed unasked.

// The model call is the one seam replaced: `run` starts generating as the real
// hook does and holds until the test finishes it, so the dialog's own
// runDebug (settings, then logs, then run) drives the footer.
const stream = vi.hoisted(() => ({
  runs: 0,
  finish: (_text: string): void => {
    throw new Error("no analysis is running");
  },
}));

vi.mock("@/lib/ai/stream", () => ({
  useAiTextStream: () => {
    const [generating, setGenerating] = useState(false);
    const [text, setText] = useState("");
    return {
      run: () => {
        stream.runs++;
        setGenerating(true);
        return new Promise<boolean>((resolve) => {
          stream.finish = (t: string) => {
            setText(t);
            setGenerating(false);
            resolve(true);
          };
        });
      },
      cancel: () => undefined,
      reset: () => setText(""),
      generating,
      text,
      status: "",
    };
  },
}));

vi.mock("@/lib/github/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/actions")>()),
  forgeJobLogs: vi.fn(),
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

const JOB: RunJob = {
  id: "11",
  name: "build",
  status: "completed",
  conclusion: "failure",
  startedAt: "2026-12-01T00:00:00Z",
  completedAt: "2026-12-01T00:01:00Z",
  url: "https://example.com/job/11",
  steps: [],
};

const DIAGNOSIS =
  "[The failing step](https://example.com/step) exits non-zero.\n\nFix the path.";

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    fetchLinkPreviews: false,
    // Without a review model runDebug never starts.
    reviewAi: {
      ...DEFAULT_SETTINGS.reviewAi,
      provider: "anthropic",
      model: "review-model",
    },
  });
  vi.mocked(forgeJobLogs).mockResolvedValue("step failed");
  stream.runs = 0;
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => expect(unmockedCommands).toEqual([]));

const card = () => document.querySelector('[data-slot="hover-card-content"]');

async function flushFrames() {
  for (let i = 0; i < 2; i++) {
    await act(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
  }
}

/** Mounted closed, so the analysis is already running when the dialog opens:
 *  closing never cancels it, and a reopen resumes it. The settings are read
 *  first, as in the app: the dialog starts its analysis on mount only when the
 *  review model is already known. */
async function renderRunning() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await client.prefetchQuery({
    queryKey: settingsKeys.settings,
    queryFn: loadSettings,
    networkMode: "always",
  });
  const tree = (o: boolean): ReactNode => (
    <QueryClientProvider client={client}>
      <DebugJobDialog
        repoPath="C:/repos/demo"
        workflowName="CI"
        job={JOB}
        open={o}
        onOpenChange={vi.fn()}
      />
    </QueryClientProvider>
  );
  const view = render(tree(false));
  await waitFor(() => expect(stream.runs).toBe(1));
  expect(forgeJobLogs).toHaveBeenCalledWith("C:/repos/demo", JOB);
  return {
    open: () => view.rerender(tree(true)),
    close: () => view.rerender(tree(false)),
  };
}

/** The footer's Close, not the dialog's X, which carries the same name. */
function footerClose() {
  const close = screen.getAllByRole("button", { name: "Close" })[0];
  expect(close.closest('[data-slot="dialog-close"]')).toBeNull();
  return close;
}

async function openedDialog() {
  const popup = await screen.findByRole("dialog");
  await waitFor(() =>
    expect(popup.contains(document.activeElement)).toBe(true),
  );
  return popup;
}

describe("Debug with AI", () => {
  it("opens on Close while analyzing, and keeps it when the analysis ends", async () => {
    const { open } = await renderRunning();
    open();
    const popup = await openedDialog();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    const close = footerClose();
    await waitFor(() => expect(close).toHaveFocus());

    act(() => stream.finish(DIAGNOSIS));
    await screen.findByRole("button", { name: "Copy all" });
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(popup.querySelector("a[href]")).not.toBeNull();
    expect(footerClose()).toBe(close);
    expect(close).toHaveFocus();
  });

  it("opens on Close again when a finished diagnosis is reopened", async () => {
    // As in the app: opened while analyzing, closed, finished while hidden.
    const { open, close: hide } = await renderRunning();
    open();
    await openedDialog();
    await waitFor(() => expect(footerClose()).toHaveFocus());
    hide();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => stream.finish(DIAGNOSIS));
    open();
    const popup = await openedDialog();
    expect(popup.querySelector("a[href]")).not.toBeNull();
    const close = footerClose();
    await waitFor(() => expect(close).toHaveFocus());
    await flushFrames();
    expect(card()).toBeNull();
  });
});
