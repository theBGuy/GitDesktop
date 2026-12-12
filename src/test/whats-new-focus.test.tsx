import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getVersion } from "@tauri-apps/api/app";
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
import { WhatsNew } from "@/features/updates/WhatsNew";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettingsMerged,
} from "@/lib/settings/api";
import { unmockedCommands } from "./setup";

// What's new opens on Got it, so a reflexive Enter dismisses it and no link in
// the notes is armed or previewed unasked.

vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn() }));

// The notes come from this changelog: one section whose first tabbable is a
// link, and one with no link at all.
vi.mock("../../CHANGELOG.md?raw", () => ({
  default: [
    "# Changelog",
    "",
    "## [9.9.9] - 2026-12-01",
    "",
    "### Fixed",
    "",
    "- See [the first note](https://example.com/one) and [the second](https://example.com/two).",
    "",
    "## [9.9.8] - 2026-11-01",
    "",
    "### Fixed",
    "",
    "- Plain notes with nothing to follow.",
    "",
  ].join("\n"),
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    fetchLinkPreviews: false,
    lastSeenVersion: "0.0.1",
  });
  vi.mocked(saveSettingsMerged).mockImplementation((settings) =>
    Promise.resolve(settings),
  );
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

async function openWhatsNew(version: string) {
  vi.mocked(getVersion).mockResolvedValue(version);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <WhatsNew />
    </QueryClientProvider>,
  );
  const popup = await screen.findByRole("dialog");
  await waitFor(() =>
    expect(popup.contains(document.activeElement)).toBe(true),
  );
  return popup;
}

describe("What's new", () => {
  it("opens on Got it with the notes in a scroll viewport and no card", async () => {
    const popup = await openWhatsNew("9.9.9");
    const linksShown = popup.querySelectorAll("a[href]");
    expect(linksShown).toHaveLength(2);
    const gotIt = screen.getByRole("button", { name: "Got it" });
    await waitFor(() => expect(gotIt).toHaveFocus());
    expect(
      linksShown[0].closest('[data-slot="scroll-area-viewport"]'),
    ).not.toBeNull();
    await flushFrames();
    expect(card()).toBeNull();
  });

  it("dismisses on a reflexive Enter", async () => {
    const user = userEvent.setup();
    await openWhatsNew("9.9.9");
    const gotIt = screen.getByRole("button", { name: "Got it" });
    await waitFor(() => expect(gotIt).toHaveFocus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("reaches the notes' last link with Shift+Tab, which opens its card", async () => {
    const user = userEvent.setup();
    const popup = await openWhatsNew("9.9.9");
    const gotIt = screen.getByRole("button", { name: "Got it" });
    await waitFor(() => expect(gotIt).toHaveFocus());
    const last = popup.querySelectorAll<HTMLAnchorElement>("a[href]")[1];
    // jsdom answers `:focus-visible` false on this keyboard path (its heuristic
    // reads the event history); a real engine matches a Tab arrival.
    const matches = Element.prototype.matches;
    vi.spyOn(last, "matches").mockImplementation(function (
      this: Element,
      selector: string,
    ) {
      return selector === ":focus-visible"
        ? true
        : matches.call(this, selector);
    });
    await user.tab({ shift: true });
    expect(last).toHaveFocus();
    expect(last.matches(":focus-visible")).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("makes overflowing link-free notes a Tab stop before Got it", async () => {
    const user = userEvent.setup();
    // jsdom lays nothing out; these stand in for notes taller than the dialog.
    const isViewport = (el: Element) =>
      el.getAttribute("data-slot") === "scroll-area-viewport";
    const size = (
      key: "scrollHeight" | "scrollWidth" | "clientHeight" | "clientWidth",
      viewportValue: number,
    ) => {
      const original = Object.getOwnPropertyDescriptor(Element.prototype, key);
      vi.spyOn(Element.prototype, key, "get").mockImplementation(function (
        this: Element,
      ) {
        return isViewport(this)
          ? viewportValue
          : (original?.get?.call(this) as number);
      });
    };
    size("scrollHeight", 1000);
    size("clientHeight", 200);
    size("scrollWidth", 400);
    size("clientWidth", 400);
    const popup = await openWhatsNew("9.9.8");
    const viewport = popup.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    if (viewport === null) throw new Error("no viewport rendered");
    await waitFor(() => expect(viewport.tabIndex).toBe(0));
    const gotIt = screen.getByRole("button", { name: "Got it" });
    await waitFor(() => expect(gotIt).toHaveFocus());
    await user.tab({ shift: true });
    expect(viewport).toHaveFocus();
  });

  it("opens on Got it when the notes hold no link", async () => {
    const popup = await openWhatsNew("9.9.8");
    expect(popup.querySelector("a[href]")).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Got it" })).toHaveFocus(),
    );
  });
});
