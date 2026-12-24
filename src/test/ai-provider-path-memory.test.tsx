import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { AiProviderSection } from "@/features/settings/AiProviderSection";
import { SettingsScreen } from "@/features/settings/SettingsScreen";
import {
  type SettingsDraft,
  settingsFormOpts,
} from "@/features/settings/settings-form";
import { detectAgentCli } from "@/lib/ai/agent";
import { PROVIDER_LABELS } from "@/lib/ai/providers";
import type { AiProviderId } from "@/lib/ai/types";
import { useAppForm } from "@/lib/form";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  detectAgentCli: vi.fn(async () => ({
    found: true,
    path: null,
    version: null,
    authed: "unknown",
  })),
}));
vi.mock("@/lib/ai/models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/models")>()),
  useAvailableModels: () => ({ data: { models: [] }, isFetching: false }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/automations/store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/automations/store")>();
  return {
    ...actual,
    loadAutomations: vi.fn(async () => actual.normalizeAutomations(undefined)),
  };
});
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSecretPreview: () => ({ data: null }),
}));

afterAll(() => expect(unmockedCommands).toEqual([]));

const DRAFT: SettingsDraft = {
  ...settingsFormOpts.defaultValues,
  ai: {
    ...settingsFormOpts.defaultValues.ai,
    provider: "claude-cli",
    model: "",
    cliPath: "/bin/claude",
  },
};

function Harness() {
  const form = useAppForm({ ...settingsFormOpts, defaultValues: DRAFT });
  return <AiProviderSection form={form} seeded />;
}

function renderSection() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

function byId(id: string) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`no #${id}`);
  return el;
}
const pathField = () => byId("ai-cli-path") as HTMLInputElement;

async function pick(user: ReturnType<typeof userEvent.setup>, p: AiProviderId) {
  await user.click(byId("ai-provider"));
  await user.click(
    await screen.findByRole("option", { name: PROVIDER_LABELS[p] }),
  );
}

beforeEach(() => vi.mocked(detectAgentCli).mockClear());

describe("Settings > AI, the CLI path across provider switches", () => {
  it("clears on a switch away and comes back with its provider", async () => {
    const user = renderSection();
    expect(pathField().value).toBe("/bin/claude");

    await pick(user, "codex-cli");
    expect(pathField().value).toBe("");

    await user.type(pathField(), "/bin/codex");
    await pick(user, "claude-cli");
    expect(pathField().value).toBe("/bin/claude");

    await pick(user, "codex-cli");
    expect(pathField().value).toBe("/bin/codex");
  });
});

describe("Settings > AI, Escape in the model box", () => {
  it("closes its list and keeps the model", async () => {
    const user = renderSection();
    const model = byId("ai-model") as HTMLInputElement;
    await user.type(model, "haiku");
    expect(model).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(model).toHaveAttribute("aria-expanded", "false"),
    );
    await user.keyboard("{Escape}{Escape}");
    expect(model.value).toBe("haiku");
  });
});

function SettingsHost() {
  const view = useUiStore((s) => s.view);
  return view === "settings" ? <SettingsScreen /> : null;
}

describe("Settings > AI after a Discard", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    const stored = structuredClone(DEFAULT_SETTINGS);
    stored.ai = { ...stored.ai, ...DRAFT.ai };
    vi.mocked(loadSettings).mockImplementation(async () =>
      structuredClone(stored),
    );
    useUiStore.setState(useUiStore.getInitialState(), true);
  });

  it("forgets the paths typed in the discarded draft", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsHost />
        <ConfirmDialogHost />
      </QueryClientProvider>,
    );
    act(() => useUiStore.getState().openSettings("ai"));
    const user = userEvent.setup();
    await waitFor(() => expect(pathField().value).toBe("/bin/claude"));

    await pick(user, "codex-cli");
    await user.type(pathField(), "/bin/codex");
    await pick(user, "opencode-cli");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await user.click(
      await screen.findByRole("button", { name: "Discard changes" }),
    );
    await waitFor(() => expect(pathField().value).toBe("/bin/claude"));
    expect(screen.queryByText("You have unsaved changes")).toBeNull();

    await pick(user, "codex-cli");
    expect(pathField().value).toBe("");
  });
});
