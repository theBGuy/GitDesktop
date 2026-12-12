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
import { card, flushFrames, openedPopup } from "./popup-focus";
import { unmockedCommands } from "./setup";

// An automation result opens on its review's scroll viewport, so arrows scroll
// at once and no link in the review is armed or previewed unasked.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

const openExternalUrl = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/lib/open-external-url", () => ({ openExternalUrl }));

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

const OTHER: AutomationRunResult = {
  ...RESULT,
  id: "r2",
  subject: "Split the lexer",
};

beforeEach(() => {
  openExternalUrl.mockClear();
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

function renderDialog() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <AutomationResultDialog />
    </QueryClientProvider>,
  );
}

function viewportIn(popup: HTMLElement) {
  const viewport = popup.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  );
  if (viewport === null) throw new Error("no viewport rendered");
  return viewport;
}

/** Opens the first of two results whose bodies render the same Markdown, the
 *  viewport holding a 300px offset (jsdom keeps none of its own). */
async function openWithTwoResults() {
  useAutomationResults.setState({ results: [RESULT, OTHER] });
  renderDialog();
  const popup = await screen.findByRole("dialog");
  const viewport = viewportIn(popup);
  await waitFor(() => expect(viewport).toHaveFocus());
  let offset = 300;
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => offset,
    set: (v: number) => {
      offset = v;
    },
  });
  return { popup, viewport };
}

describe("an automation result", () => {
  it("routes a link press to the opener the Enter case spies on", async () => {
    const user = userEvent.setup();
    renderDialog();
    await openedPopup();
    await user.click(screen.getByRole("link", { name: "The spec" }));
    await waitFor(() =>
      expect(openExternalUrl).toHaveBeenCalledWith("https://example.com/spec"),
    );
  });

  it("opens another result at its top, focus left where it was", async () => {
    const { popup, viewport } = await openWithTwoResults();

    act(() => useAutomationResults.getState().setOpen(OTHER.id));
    expect(popup).toHaveTextContent("Split the lexer");
    expect(popup.querySelector('[data-slot="scroll-area-viewport"]')).toBe(
      viewport,
    );
    expect(viewport.scrollTop).toBe(0);
    expect(viewport).toHaveFocus();
  });

  it("moves focus from a body link to the viewport when the result switches", async () => {
    const { popup, viewport } = await openWithTwoResults();
    const link = screen.getByRole("link", { name: "The spec" });
    act(() => link.focus());
    expect(link).toHaveFocus();

    act(() => useAutomationResults.getState().setOpen(OTHER.id));
    expect(popup).toHaveTextContent("Split the lexer");
    expect(viewport.scrollTop).toBe(0);
    expect(viewport).toHaveFocus();
  });

  it("moves focus to the viewport when the switch removes the focused link", async () => {
    const plain: AutomationRunResult = {
      ...RESULT,
      id: "r3",
      subject: "Rename the flag",
      text: "Looks fine.",
    };
    const { popup, viewport } = await openWithTwoResults();
    useAutomationResults.setState({
      results: [...useAutomationResults.getState().results, plain],
    });
    const link = screen.getByRole("link", { name: "The spec" });
    act(() => link.focus());
    expect(link).toHaveFocus();

    act(() => useAutomationResults.getState().setOpen(plain.id));
    expect(popup).toHaveTextContent("Rename the flag");
    expect(link.isConnected).toBe(false);
    expect(viewport.scrollTop).toBe(0);
    expect(viewport).toHaveFocus();
  });

  it("leaves an opening dialog's focus to its initial focus on a switch", async () => {
    useAutomationResults.setState({ results: [RESULT, OTHER] });
    renderDialog();
    // Read synchronously: Base UI's initial focus lands a microtask plus one
    // frame after the open, so nothing has moved focus yet.
    const popup = screen.getByRole("dialog");
    const viewport = viewportIn(popup);
    expect(document.body).toHaveFocus();

    act(() => useAutomationResults.getState().setOpen(OTHER.id));
    expect(popup).toHaveTextContent("Split the lexer");
    expect(document.body).toHaveFocus();
    await waitFor(() => expect(viewport).toHaveFocus());
  });

  it("leaves focus on Close when the result switches", async () => {
    const { viewport } = await openWithTwoResults();
    const close = screen.getByRole("button", { name: "Close" });
    act(() => close.focus());
    expect(close).toHaveFocus();

    act(() => useAutomationResults.getState().setOpen(OTHER.id));
    expect(viewport.scrollTop).toBe(0);
    expect(close).toHaveFocus();
  });

  it("drops the previous result's hover title when the result switches", async () => {
    const user = userEvent.setup();
    const { popup } = await openWithTwoResults();
    const selector = '[data-slot="dialog-description"]';
    const line = popup.querySelector<HTMLElement>(selector);
    if (line === null) throw new Error("no description rendered");
    vi.spyOn(line, "scrollHeight", "get").mockReturnValue(120);
    vi.spyOn(line, "clientHeight", "get").mockReturnValue(60);
    await user.hover(line);
    expect(line.getAttribute("title")).toContain("Tidy the parser");

    act(() => useAutomationResults.getState().setOpen(OTHER.id));
    const next = popup.querySelector<HTMLElement>(selector);
    expect(next).toHaveTextContent("Split the lexer");
    expect(next).not.toHaveAttribute("title");
  });

  it("opens on the review's viewport; Enter keeps it open and Escape closes it", async () => {
    const user = userEvent.setup();
    renderDialog();
    const popup = await openedPopup();
    const viewport = viewportIn(popup);
    expect(viewport.querySelector("a[href]")).not.toBeNull();
    await waitFor(() => expect(viewport).toHaveFocus());
    await flushFrames();
    expect(card()).toBeNull();

    await user.keyboard("{Enter}");
    await flushFrames();
    expect(useAutomationResults.getState().openId).toBe(RESULT.id);
    expect(openExternalUrl).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(useAutomationResults.getState().openId).toBeNull();
  });

  it("titles its clamped header line with the full text only while it is clipped", async () => {
    const user = userEvent.setup();
    renderDialog();
    const popup = await screen.findByRole("dialog");
    const line = popup.querySelector<HTMLElement>(
      '[data-slot="dialog-description"]',
    );
    if (line === null) throw new Error("no description rendered");
    expect(line).toHaveTextContent("Tidy the parser");
    // The stubbed overflow below stands in for this clamp's.
    expect(line).toHaveClass("line-clamp-3");

    // jsdom lays nothing out, so the clamp's overflow is stood in for.
    await user.hover(line);
    expect(line).not.toHaveAttribute("title");
    await user.unhover(line);

    const scrollHeight = vi
      .spyOn(line, "scrollHeight", "get")
      .mockReturnValue(120);
    vi.spyOn(line, "clientHeight", "get").mockReturnValue(60);
    await user.hover(line);
    expect(line.getAttribute("title")).toContain("abcdef1 · Tidy the parser");
    await user.unhover(line);

    // Once it fits again, the next hover drops the title it set.
    scrollHeight.mockReturnValue(60);
    await user.hover(line);
    expect(line).not.toHaveAttribute("title");
  });
});
