import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  MODEL_INPUT_SIZE_MAX,
  MODEL_INPUT_SIZE_MIN,
  ModelPicker,
  modelInputSize,
} from "@/features/agent/pickers/AgentPickers";

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  listAgentModels: vi.fn(async () => []),
}));

const MEDIUM_ID = "gemini-4-hydrogen-medium";

describe("model input size", () => {
  it("fits a whole Antigravity model id", () => {
    expect(modelInputSize(MEDIUM_ID)).toBeGreaterThanOrEqual(MEDIUM_ID.length);
  });

  it("holds the floor for an empty value", () => {
    expect(modelInputSize("")).toBe(MODEL_INPUT_SIZE_MIN);
    expect(MODEL_INPUT_SIZE_MIN).toBeGreaterThanOrEqual("Default model".length);
  });

  it("stops at the ceiling for a very long id", () => {
    expect(modelInputSize("x".repeat(60))).toBe(MODEL_INPUT_SIZE_MAX);
  });

  it("renders the input sized to the model id", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ModelPicker
          value={MEDIUM_ID}
          onChange={() => undefined}
          agent="antigravity"
        />
      </QueryClientProvider>,
    );
    const input = screen.getByRole("combobox", { name: "Agent model" });
    expect(Number(input.getAttribute("size"))).toBeGreaterThanOrEqual(
      MEDIUM_ID.length,
    );
    // jsdom lays nothing out, so the width cap is read from the group's class.
    expect(input.closest("[data-slot=input-group]")).toHaveClass("max-w-64");
  });
});
