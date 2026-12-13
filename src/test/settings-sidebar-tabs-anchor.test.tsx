import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceSection } from "@/features/settings/AppearanceSection";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/zoom/zoom", () => ({ stepZoom: vi.fn(), resetZoom: vi.fn() }));
vi.mock("@/lib/zoom/use-zoom", () => ({
  useZoom: () => ({ level: 1, max: 2, saved: 1 }),
}));

let stored: AppSettings;
// jsdom implements no scrollIntoView; record which element each call scrolled.
const scrollIntoView = vi.fn();
/** Frames scheduled and not yet run, by id. */
let frames: Map<number, FrameRequestCallback>;
let nextFrame = 0;

beforeEach(() => {
  stored = structuredClone(DEFAULT_SETTINGS);
  stored.theme = "light";
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
  frames = new Map();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    nextFrame += 1;
    frames.set(nextFrame, cb);
    return nextFrame;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  useUiStore.setState({ settingsAnchor: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  // biome-ignore lint/suspicious/noExplicitAny: removing the jsdom shim
  delete (Element.prototype as any).scrollIntoView;
});

function runFrames() {
  const pending = [...frames.values()];
  frames.clear();
  act(() => {
    for (const cb of pending) cb(0);
  });
}

async function renderSection() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <AppearanceSection />
    </QueryClientProvider>,
  );
  await screen.findByText("Light");
  return view;
}

const group = () => screen.getByRole("group", { name: "Sidebar tabs" });
const first = () => screen.getByRole("combobox", { name: "First sidebar tab" });
const scrolled = (el: Element) =>
  scrollIntoView.mock.contexts.filter((c) => c === el).length;

describe("Settings → Appearance sidebar-tabs deep link", () => {
  it("scrolls the group into view, then focuses First a frame later", async () => {
    useUiStore.setState({ settingsAnchor: "sidebar-tabs" });
    await renderSection();
    expect(scrolled(group())).toBe(1);
    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "start",
      behavior: "instant",
    });
    expect(group()).toHaveClass("scroll-mt-6");
    // Clearing the anchor re-ran the effect; the landing frame survived it.
    expect(useUiStore.getState().settingsAnchor).toBeNull();
    expect(first()).not.toHaveFocus();
    runFrames();
    expect(first()).toHaveFocus();
    expect(first()).toHaveAttribute("data-anchor-landed");
    act(() => first().blur());
    expect(first()).not.toHaveAttribute("data-anchor-landed");
  });

  it("lands when Settings is already on Appearance", async () => {
    await renderSection();
    expect(scrollIntoView).not.toHaveBeenCalled();
    act(() => {
      useUiStore.getState().openSettings("appearance", "sidebar-tabs");
    });
    expect(scrolled(group())).toBe(1);
    runFrames();
    expect(first()).toHaveFocus();
  });

  it("cancels the landing frame on unmount", async () => {
    useUiStore.setState({ settingsAnchor: "sidebar-tabs" });
    const view = await renderSection();
    const cancel = vi.mocked(window.cancelAnimationFrame);
    cancel.mockClear();
    const pending = [...frames.keys()];
    view.unmount();
    expect(
      pending.some((id) => cancel.mock.calls.some(([c]) => c === id)),
    ).toBe(true);
  });

  it("a later visit neither scrolls nor refocuses", async () => {
    useUiStore.setState({ settingsAnchor: "sidebar-tabs" });
    const view = await renderSection();
    runFrames();
    view.unmount();
    scrollIntoView.mockClear();
    await renderSection();
    runFrames();
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(first()).not.toHaveFocus();
  });
});
