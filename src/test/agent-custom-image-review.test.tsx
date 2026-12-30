import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSandboxField } from "@/features/settings/AgentSandboxField";
import {
  type CustomImageStatus,
  customImageStatus,
  detectContainerSandbox,
} from "@/lib/ai/sandbox";
import { NODE_VERSIONS } from "@/lib/settings/api";

vi.mock("@/lib/ai/sandbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox")>()),
  detectContainerSandbox: vi.fn(),
  customImageStatus: vi.fn(),
}));

async function openReview(status: CustomImageStatus) {
  vi.mocked(customImageStatus).mockResolvedValue(status);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AgentSandboxField
        value="container"
        onChange={() => undefined}
        nodeVersion={NODE_VERSIONS[0]}
        onNodeVersion={() => undefined}
        providers={["claude"]}
        onProviders={() => undefined}
        repoPath="/repo"
      />
    </QueryClientProvider>,
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "View Dockerfile" }),
  );
  return screen.findByRole("dialog");
}

beforeEach(() => {
  vi.mocked(detectContainerSandbox).mockResolvedValue({
    runtime: "docker",
    ready: true,
    imagePresent: true,
    imageMatches: true,
    opencodeOutdated: false,
  });
});

describe("Settings > AI, the review of an agent Dockerfile that can't be used", () => {
  it("shows the reason alone when the file couldn't be read", async () => {
    const error = "Couldn't read .gitdesktop/agent.Dockerfile: it's too large.";
    const dialog = await openReview({
      state: "invalid",
      dockerfile: null,
      error,
    });
    expect(within(dialog).getByText(error)).toBeInTheDocument();
    expect(dialog.querySelector("pre")).toBeNull();
  });

  it("shows the reason above the text when it could", async () => {
    const error = "The first instruction must be the managed base image.";
    const dialog = await openReview({
      state: "invalid",
      dockerfile: "FROM alpine",
      error,
    });
    expect(within(dialog).getByText(error)).toBeInTheDocument();
    expect(dialog.querySelector("pre")?.textContent).toBe("FROM alpine");
  });
});
