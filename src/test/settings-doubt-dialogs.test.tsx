// Debug with AI is refused before a log is read; Test connection, where the user is choosing
// the provider, still asks.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DebugJobDialog } from "@/features/actions/DebugJobDialog";
import { AiProviderSection } from "@/features/settings/AiProviderSection";
import { settingsFormOpts, toDraft } from "@/features/settings/settings-form";
import { createAiClient } from "@/lib/ai/client";
import { useAppForm } from "@/lib/form";
import { forgeJobLogs, type RunJob } from "@/lib/github/actions";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import type { SettingsDoubt } from "@/lib/settings/trust";
import { DOUBTS, sentence, settingsIn } from "./fixtures/settings-doubt";

const run = vi.hoisted(() => vi.fn(async () => null));
vi.mock("@/lib/ai/stream", () => ({
  useAiTextStream: () => ({
    run,
    cancel: () => undefined,
    reset: () => undefined,
    generating: false,
    text: "",
    status: "",
  }),
}));
vi.mock("@/lib/github/actions", async (original) => ({
  ...(await original<object>()),
  forgeJobLogs: vi.fn(async () => "step failed"),
}));
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<object>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/ai/client", async (original) => ({
  ...(await original<object>()),
  createAiClient: vi.fn(async () => ({
    testConnection: async () => ({ ok: true }),
  })),
}));
vi.mock("@/lib/ai/models", async (original) => ({
  ...(await original<object>()),
  useAvailableModels: () => ({ data: { models: [] }, isFetching: false }),
}));
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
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

function clientWith(settings: AppSettings) {
  vi.mocked(loadSettings).mockResolvedValue(settings);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
  });
  client.setQueryData(settingsKeys.settings, settings);
  for (const { provider } of [settings.ai, settings.reviewAi])
    client.setQueryData(settingsKeys.secret(provider), {
      length: 7,
      masked: "sk-…",
    });
  return client;
}

function debug(doubt: SettingsDoubt | null) {
  render(
    <QueryClientProvider client={clientWith(settingsIn(doubt))}>
      <DebugJobDialog
        repoPath="C:/repos/shop"
        workflowName="CI"
        job={JOB}
        open
        onOpenChange={() => undefined}
      />
    </QueryClientProvider>,
  );
}

function Provider({ settings }: { settings: AppSettings }) {
  const form = useAppForm({
    ...settingsFormOpts,
    defaultValues: toDraft(settings),
  });
  return <AiProviderSection form={form} seeded />;
}

beforeEach(() => void vi.clearAllMocks());

describe("Debug with AI", () => {
  it.each(DOUBTS)("reads no log with %s settings", async (doubt) => {
    debug(doubt);
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(sentence(doubt));
    expect(screen.getByText(/Click Analyze/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Analyze" }));
    expect(toast.error).toHaveBeenCalledTimes(2);
    expect(forgeJobLogs).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("asks the review model with the user's settings", async () => {
    debug(null);
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(vi.mocked(run).mock.calls[0]).toEqual([
      settingsIn(null).reviewAi,
      expect.objectContaining({ repoPath: "C:/repos/shop" }),
    ]);
  });
});

it.each(DOUBTS)("Test connection asks with %s settings", async (doubt) => {
  const settings = settingsIn(doubt);
  render(
    <QueryClientProvider client={clientWith(settings)}>
      <Provider settings={settings} />
    </QueryClientProvider>,
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Test connection" }),
  );
  await waitFor(() => expect(createAiClient).toHaveBeenCalledOnce());
  expect(toast.error).not.toHaveBeenCalled();
});
