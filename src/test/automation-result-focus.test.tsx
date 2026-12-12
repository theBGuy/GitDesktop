import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { AutomationResultDialog } from "@/features/automations/AutomationResultDialog";
import {
  type AutomationRunResult,
  useAutomationResults,
} from "@/lib/automations/results";
import { DEFAULT_SETTINGS, loadSettings } from "@/lib/settings/api";
import { unmockedCommands } from "./setup";

// An automation result opens on its review's scroll viewport, so arrows scroll
// at once and no link in the review is armed or previewed unasked.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

const RESULT: AutomationRunResult = {
  schemaVersion: 1,
  id: "r1",
  repoPath: "C:/repos/demo",
  subject: "Tidy the parser",
  mode: "general",
  text: "[The spec](https://example.com/spec) says otherwise.\n\nLooks fine.",
  createdAt: "2026-12-01T00:00:00Z",
  hash: "abcdef1234567",
};

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    fetchLinkPreviews: false,
  });
  useAutomationResults.setState({ results: [RESULT], openId: RESULT.id });
});

afterEach(() => {
  vi.restoreAllMocks();
  useAutomationResults.setState({ results: [], openId: null });
});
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

describe("an automation result", () => {
  it("opens on the review's viewport; Enter keeps it open and Escape closes it", async () => {
    const user = userEvent.setup();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <AutomationResultDialog />
      </QueryClientProvider>,
    );
    const popup = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(popup.contains(document.activeElement)).toBe(true),
    );
    const viewport = popup.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    if (viewport === null) throw new Error("no viewport rendered");
    expect(viewport.querySelector("a[href]")).not.toBeNull();
    await waitFor(() => expect(viewport).toHaveFocus());
    await flushFrames();
    expect(card()).toBeNull();

    await user.keyboard("{Enter}");
    await flushFrames();
    expect(useAutomationResults.getState().openId).toBe(RESULT.id);

    await user.keyboard("{Escape}");
    expect(useAutomationResults.getState().openId).toBeNull();
  });
});
