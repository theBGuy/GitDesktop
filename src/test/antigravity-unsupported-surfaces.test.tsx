import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AboutSection } from "@/features/settings/AboutSection";
import { CliProviderConfig } from "@/features/settings/AiProviderSection";
import { type AgentInfo, detectAgentCli } from "@/lib/ai/agent";
import { createCliClient } from "@/lib/ai/cli-client";
import { PROVIDER_LABELS } from "@/lib/ai/providers";
import type { AiSettings } from "@/lib/ai/types";
import type { SystemHealth, ToolStatus } from "@/lib/system/health";
import { invoke } from "@/lib/tauri/invoke";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  detectAgentCli: vi.fn(),
}));
// health.ts reads system_health through this seam.
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(),
}));
// AboutSection imports these Tauri modules directly, past the test transport.
vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(() => Promise.resolve("0.0.0")),
  getTauriVersion: vi.fn(() => Promise.resolve("2.0.0")),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    outerPosition: () => new Promise(() => undefined),
    outerSize: () => new Promise(() => undefined),
    onMoved: () => Promise.resolve(() => undefined),
    onResized: () => Promise.resolve(() => undefined),
  }),
  currentMonitor: () => new Promise(() => undefined),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const TOO_OLD =
  'This Antigravity CLI reports version "1.4.0". GitDesktop needs agy 1.5.20 or later. Update agy, or pick another binary in Settings.';
const WINDOWS_ONLY = "Antigravity support covers Windows only in this release.";
const QUOTA = "Each run draws on your weekly Antigravity quota.";
const NOT_FOUND = "Not found — install it or set the path above.";

const AGY: AiSettings = {
  provider: "antigravity-cli",
  model: "",
  ollamaBaseUrl: "",
  openaiCompatibleBaseUrl: "",
};

function mount(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

function detects(info: Partial<AgentInfo>) {
  vi.mocked(detectAgentCli).mockResolvedValue({
    found: true,
    path: "C:/bin/agy.exe",
    version: "1.4.0",
    authed: "unknown",
    ...info,
  });
}

function healthWith(agy: Partial<ToolStatus>): SystemHealth {
  return {
    system: { os: "windows", osVersion: "10", arch: "x86_64" },
    tools: [
      {
        id: "git",
        found: true,
        path: "git",
        version: "git version 2.51.1",
        authed: "unknown",
      },
      {
        id: "antigravity",
        found: true,
        path: "C:/bin/agy.exe",
        version: "1.4.0",
        authed: "unknown",
        ...agy,
      },
    ],
  };
}

function serveHealth(health: SystemHealth) {
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === "system_health" ? health : undefined,
  );
}

async function agyRow() {
  const name = await screen.findByText("Google Antigravity CLI");
  const row = name.closest("li");
  if (!row) throw new Error("no Antigravity row");
  return row;
}

beforeEach(() => {
  vi.mocked(detectAgentCli).mockReset();
  vi.mocked(invoke).mockReset();
  vi.mocked(openUrl).mockReset();
});
afterAll(() => expect(unmockedCommands).toEqual([]));

describe("Settings > AI, the detected Antigravity CLI", () => {
  const renderConfig = () =>
    mount(
      <CliProviderConfig
        idPrefix="t"
        value={AGY}
        onChange={() => undefined}
        description="Footer copy."
      />,
    );

  it("shows the Windows-only sentence verbatim under the Found line", async () => {
    detects({ version: null, unsupported: WINDOWS_ONLY });
    const { container } = renderConfig();
    const found = await screen.findByText("Found");
    const row = screen.getByText(WINDOWS_ONLY).closest("p");
    expect(row?.textContent).toBe(WINDOWS_ONLY);
    const order = [...container.querySelectorAll("p, div.text-xs")];
    const foundAt = order.findIndex((el) => el.contains(found));
    expect(order[foundAt + 1]).toBe(row);
  });

  it("shows the too-old sentence as sent", async () => {
    detects({ unsupported: TOO_OLD });
    renderConfig();
    await screen.findByText(/Found \(1\.4\.0\)/);
    expect(screen.getByText(TOO_OLD).closest("p")?.textContent).toBe(TOO_OLD);
  });

  it("renders the quota note under the description", async () => {
    detects({ version: "1.5.32" });
    renderConfig();
    const note = await screen.findByText(QUOTA);
    expect(note.tagName).toBe("P");
    expect(note.previousElementSibling).toHaveTextContent("Footer copy.");
  });

  it("shows the Windows-only sentence for a binary that isn't there", async () => {
    detects({
      found: false,
      path: null,
      version: null,
      unsupported: WINDOWS_ONLY,
    });
    const { container } = renderConfig();
    const row = (await screen.findByText(WINDOWS_ONLY)).closest("p");
    expect(row?.textContent).toBe(WINDOWS_ONLY);
    expect(container.textContent).not.toMatch(/Found/);
  });

  it("offers no install steer beside the Windows-only sentence", async () => {
    detects({
      found: false,
      path: null,
      version: null,
      unsupported: WINDOWS_ONLY,
    });
    const first = renderConfig();
    await screen.findByText(WINDOWS_ONLY);
    expect(screen.queryByText(NOT_FOUND)).toBeNull();
    expect(first.container.querySelector("div.text-xs")).toBeNull();
    first.unmount();

    detects({ found: false, path: null, version: null, unsupported: null });
    renderConfig();
    expect(await screen.findByText(NOT_FOUND)).toBeInTheDocument();
    expect(screen.queryByText(WINDOWS_ONLY)).toBeNull();
  });
});

describe("About, the Antigravity row", () => {
  it("says Not supported with the too-old sentence, and offers no download", async () => {
    serveHealth(healthWith({ unsupported: TOO_OLD }));
    mount(<AboutSection />);
    const row = await agyRow();
    expect(within(row).getByText("Not supported")).toBeInTheDocument();
    expect(within(row).getByText(TOO_OLD).textContent).toBe(TOO_OLD);
    expect(within(row).queryByRole("button")).toBeNull();
  });

  it("offers Install for a missing agy, opening the CLI docs", async () => {
    serveHealth(healthWith({ found: false, path: null, version: null }));
    mount(<AboutSection />);
    const row = await agyRow();
    expect(within(row).getByText("Not found")).toBeInTheDocument();
    expect(
      within(row).getByText(
        "Keyless agent sessions, review and generation via your Google account.",
      ),
    ).toBeInTheDocument();
    await userEvent.click(within(row).getByRole("button", { name: /Install/ }));
    await waitFor(() =>
      expect(openUrl).toHaveBeenCalledWith(
        "https://antigravity.google/docs/cli",
      ),
    );
  });

  it("shows the sentence and offers no Install", async () => {
    serveHealth(
      healthWith({
        found: false,
        path: null,
        version: null,
        unsupported: WINDOWS_ONLY,
      }),
    );
    mount(<AboutSection />);
    const row = await agyRow();
    expect(within(row).getByText(WINDOWS_ONLY)).toBeInTheDocument();
    expect(within(row).getByText("Not supported")).toBeInTheDocument();
    expect(within(row).queryByText("Not found")).toBeNull();
    expect(
      within(row).getByText(
        "Keyless agent sessions, review and generation via your Google account.",
      ),
    ).toBeInTheDocument();
    expect(within(row).queryByRole("button")).toBeNull();
  });
});

describe("Settings > AI, Test connection for Antigravity", () => {
  const test = () => createCliClient(AGY).testConnection();

  it("fails with the sentence as sent", async () => {
    detects({ unsupported: TOO_OLD });
    expect(await test()).toStrictEqual({ ok: false, message: TOO_OLD });
  });

  it("answers with the sentence for a binary that isn't there", async () => {
    detects({
      found: false,
      path: null,
      version: null,
      unsupported: WINDOWS_ONLY,
    });
    expect(await test()).toStrictEqual({ ok: false, message: WINDOWS_ONLY });
  });
});

describe("Settings > AI, Test connection when the CLI's version can't be read", () => {
  const unreadVersion = (label: string) =>
    `GitDesktop could not read the ${label} CLI's version. Check its path in Settings, then try again.`;
  const test = (provider: AiSettings["provider"]) =>
    createCliClient({ ...AGY, provider }).testConnection();

  it("fails for Antigravity found with no version", async () => {
    detects({ version: null });
    expect(await test("antigravity-cli")).toStrictEqual({
      ok: false,
      message: unreadVersion(PROVIDER_LABELS["antigravity-cli"]),
    });
  });

  it("fails for opencode found with no version", async () => {
    detects({ path: "C:/bin/opencode.exe", version: null });
    expect(await test("opencode-cli")).toStrictEqual({
      ok: false,
      message: unreadVersion(PROVIDER_LABELS["opencode-cli"]),
    });
  });

  it("passes for Antigravity found with a version", async () => {
    detects({ version: "1.5.20" });
    expect(await test("antigravity-cli")).toStrictEqual({ ok: true });
  });

  it("passes for Claude found with no version, which no run depends on", async () => {
    detects({ path: "C:/bin/claude.exe", version: null });
    expect(await test("claude-cli")).toStrictEqual({ ok: true });
  });
});
