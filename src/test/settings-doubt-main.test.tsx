// main.tsx's own start of usage data, which runs ahead of App.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings } from "@/lib/settings/api";
import type { SettingsDoubt } from "@/lib/settings/trust";
import { DOUBTS } from "./fixtures/settings-doubt";

vi.setConfig({ testTimeout: 60_000 });

const h = vi.hoisted(() => ({
  init: vi.fn(),
  commitTheme: vi.fn(),
  settings: null as AppSettings | null,
}));
vi.mock("react-dom/client", () => ({
  createRoot: () => ({ render: () => undefined }),
}));
vi.mock("@/App.css", () => ({}));
vi.mock("@git-diff-view/react/styles/diff-view.css", () => ({}));
vi.mock("@/App.tsx", () => ({ default: () => null }));
vi.mock("@/lib/transport/install-desktop", () => ({}));
vi.mock("@/features/terminal/sessions", () => ({
  closeLeftoverTerminals: async () => undefined,
}));
vi.mock("@/features/errors/ErrorDialog", () => ({ ErrorDialog: () => null }));
vi.mock("@/lib/ai/own-folders", () => ({
  loadHomeFolder: async () => undefined,
}));
vi.mock("@/lib/analytics", () => ({
  initAnalytics: h.init,
  trackCaughtError: vi.fn(),
}));
vi.mock("@/lib/theme", async (original) => ({
  ...(await original<object>()),
  initTheme: () => undefined,
  commitTheme: h.commitTheme,
}));
vi.mock("@/lib/zoom/zoom", () => ({ initZoom: () => undefined }));
vi.mock("@/lib/settings/api", () => ({ loadSettings: async () => h.settings }));

async function launch(doubt: SettingsDoubt | null) {
  vi.resetModules();
  // The marks are the launched app's own.
  const { settingsIn } = await import("./fixtures/settings-doubt");
  h.settings = settingsIn(doubt, { analyticsEnabled: true, theme: "slate" });
  await import("@/main");
  await vi.waitFor(() => expect(h.commitTheme).toHaveBeenCalledOnce());
}

beforeEach(() => void vi.clearAllMocks());

describe("usage data at the launch", () => {
  it.each(DOUBTS)("doesn't start with %s settings", async (doubt) => {
    await launch(doubt);
    expect(h.commitTheme).toHaveBeenCalledWith("slate");
    expect(h.init).not.toHaveBeenCalled();
  });

  it("starts with the user's", async () => {
    await launch(null);
    expect(h.init.mock.calls).toEqual([[true, false]]);
  });
});
